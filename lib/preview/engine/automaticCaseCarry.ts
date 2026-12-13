import "server-only";
import { sql } from "kysely";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { projectPreviousTask } from "@/lib/commcare";
import {
	entryDatumIds,
	entryFrameDatums,
	formLinkProjectionContext,
	formLinkTargetDatumIds,
	matchFrameToSource,
	targetFrameChildren,
} from "@/lib/commcare/formLinkProjection";
import { wireChildren } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type Form,
	formLinkEntries,
	guardedLinkDatums,
	type ResolvedFormLinkTarget,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { effectivePostSubmit, moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { previewPlatformRules } from "../platform";
import type { DeviceReceiptRange } from "./deviceJournal";
import { evaluateAfterSubmit, frameChoiceEntry } from "./formLinkEvaluation";
import type {
	FormOpeningAudience,
	FormOpeningProjection,
} from "./formOpeningSnapshot";
import {
	type PreviousTaskMenuData,
	previousTaskCaseCarry,
	sharedMenuChoice,
} from "./previousTask";
import { openingCarryScope, previousChoicesDigest } from "./signedFormOpening";

/** HQ's built-in fallback uses the same frame as a direct Previous. A
 * conditional link may have failed, but an unguarded true condition makes
 * the fallback's negation false for every submission. */
function mayReturnToPrevious(doc: BlueprintDoc, source: Form): boolean {
	if (!source.formLinks)
		return effectivePostSubmit(doc, source.uuid) === "previous";
	return (
		source.otherwise?.kind === "destination" &&
		source.otherwise.destination === "previous" &&
		!source.formLinks.some(
			(link) =>
				link.condition?.kind === "match-all" &&
				guardedLinkDatums(doc, source.uuid, link).length === 0,
		)
	);
}

// Replay only operations whose value follows from the operands. A clock,
// fresh draw, lookup, worker setting or case property can have changed by
// the next opening. The destination list still applies in that situation.
const receiptFunctions: ReadonlySet<string> = new Set([
	"true",
	"false",
	"not",
	"boolean",
	"if",
	"string",
	"number",
	"count",
	"string-length",
	"starts-with",
	"ends-with",
	"contains",
	"substr",
	"normalize-space",
	"concat",
	"selected",
	"count-selected",
	"selected-at",
]);

function readsOnlySubmittedId(node: WireExpr, id: string): boolean {
	switch (node.k) {
		case "str":
		case "num":
			return true;
		case "expansion":
			// HQ's own case_id can read back as a case property. Only
			// the exact same session path needs no case database.
			return (
				node.of === "case" &&
				node.expr.k === "path" &&
				readsOnlySubmittedId(node.expr, id)
			);
		case "path":
			return (
				node.root.k === "instance" &&
				node.root.decl.id === "commcaresession" &&
				node.steps.length === 3 &&
				node.steps.every(
					(step, index) =>
						step.axis === "child" &&
						step.predicates.length === 0 &&
						step.name === ["session", "data", id][index],
				)
			);
		case "call":
			return (
				receiptFunctions.has(node.fn) &&
				node.args.every((arg) => readsOnlySubmittedId(arg, id))
			);
		case "cmp":
		case "arith":
		case "and":
		case "or":
		case "neg":
		case "paren":
			return wireChildren(node).every((child) =>
				readsOnlySubmittedId(child, id),
			);
		default:
			return false;
	}
}

/** A device patch can include many records. Only the primary ID names the
 * case the form selected or registered. Check the tip of this worker's
 * journal before interpreting that ID through the committed link. */
export async function verifiedAutomaticCaseCarry(
	doc: BlueprintDoc,
	audience: FormOpeningAudience,
	range: DeviceReceiptRange,
	previousMenu: PreviousTaskMenuData | undefined,
	initialChoices?: FormOpeningProjection["choices"],
): Promise<
	| {
			readonly bound?: string;
			/** Can restart only this list, never supply a selection. */
			readonly recheck?: FormOpeningProjection["choices"][number];
			readonly choices: ReadonlyMap<Uuid, string>;
	  }
	| undefined
> {
	if (!range.generation || range.last === audience.entry) return;
	const scope = openingCarryScope({
		...audience,
		journalGeneration: range.generation,
	});
	const db = await getCaseStoreDatabase();
	const receipt = await db
		.selectFrom("form_submission_intents")
		.select([
			"entry_key",
			"form_uuid",
			"app_mutation_seq",
			sql<string | null>`result->>'previousChoicesDigest'`.as(
				"previousChoicesDigest",
			),
			sql<string | null>`result->>'blueprintDigest'`.as("blueprintDigest"),
			sql<boolean>`result->'recordSelection' is null`.as("scalar"),
			sql<
				string | null
			>`case when result->'primaryCaseIds' = jsonb_build_array(result->'primaryCaseIds'->>0)
				then result->'primaryCaseIds'->>0 end`.as("primaryId"),
		])
		.where("app_id", "=", audience.app)
		.where("project_id", "=", audience.project)
		.where("created_by", "=", audience.actor)
		.where(sql<string>`result->>'openingCarryScope'`, "=", scope)
		.where("device_journal_order", "is not", null)
		.orderBy("device_journal_order", "desc")
		.limit(1)
		.executeTakeFirst();
	if (
		!receipt?.scalar ||
		receipt.blueprintDigest !== audience.blueprintDigest ||
		receipt.entry_key !== range.last ||
		Number(receipt.app_mutation_seq) !== audience.revision
	)
		return;

	const source = doc.forms[receipt.form_uuid];
	if (!source) return;
	const keepsResult =
		previewPlatformRules(audience.device.platform).automaticChoiceRewind ===
		"keep-result";
	if (receipt.previousChoicesDigest) {
		// Even a form without a primary case can return to a later picker.
		// Only the exact ordered prefix from this form's signed walk on this
		// route can reopen it past the choices already made.
		if (
			!keepsResult ||
			source.uuid !== audience.form ||
			source.formLinks?.length ||
			effectivePostSubmit(doc, source.uuid) !== "previous" ||
			!initialChoices?.length ||
			previousChoicesDigest(audience.module, initialChoices) !==
				receipt.previousChoicesDigest
		)
			return;
		const choices = new Map(
			initialChoices.map(({ selection, caseId }) => [selection, caseId]),
		);
		return choices.size === initialChoices.length ? { choices } : undefined;
	}

	// Only an independent picker can take the submitted primary ID. A
	// registration supplies its new case through a link, never Previous.
	const menu = moduleUuidOfForm(doc, receipt.form_uuid);
	const registration =
		source.type === "registration" && Boolean(source.formLinks?.length);
	if (
		!receipt.primaryId ||
		!menu ||
		(!registration && !CASE_LOADING_FORM_TYPES.has(source.type)) ||
		!CASE_LOADING_FORM_TYPES.has(doc.forms[audience.form].type)
	)
		return;
	const own = ownFormChoice(doc, audience.form);
	if (own?.source.kind !== "choose" || own.source.under) return;
	// A scalar receipt omits the source menu. A second possible route
	// leaves even the list to restart uncertain.
	if (formRouteUuids(doc, menu, source.uuid).length !== 1) return;
	const implicit =
		entrySelectionSettings(doc.forms[audience.form]) === undefined;
	// A link can supply this exact choice either by name or as the
	// implicit case of a menu that automatically opens its only match.
	const restart = keepsResult
		? undefined
		: {
				choices: new Map<Uuid, string>(),
				recheck: { selection: own.uuid, caseId: receipt.primaryId },
			};
	// Previous may keep the command and pop a later picker. Web Apps
	// rechecks the retained primary wherever it appears in that walk.
	if (
		restart &&
		!implicit &&
		source.uuid === audience.form &&
		menu === audience.module &&
		mayReturnToPrevious(doc, source)
	) {
		const { destination, retainedSelections } = projectPreviousTask(
			doc,
			source.uuid,
		);
		if (
			destination.kind === "record-selection" &&
			destination.formUuid === audience.form &&
			destination.moduleUuid === audience.module &&
			retainedSelections.some(
				(row) =>
					row.cardinality === "one" &&
					row.selectionUuids?.length === 1 &&
					row.selectionUuids[0] === own.uuid,
			)
		)
			return restart;
	}
	if (!source.formLinks?.length)
		return previousTaskCaseCarry(
			doc,
			source.uuid,
			audience.module,
			audience.form,
			receipt.primaryId,
			previousMenu,
		);
	// HQ matches declared case types in physical datum order. Only the
	// submitted selection or a registration's own creation names the primary.
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const submitted = ownFormChoice(doc, source.uuid);
	const primary =
		!registration && submitted?.source.kind !== "choose"
			? undefined
			: entryDatumIds(doc, ctx, menu, source.uuid).find(
					(row) =>
						row.scalar &&
						row.refs.some((ref) =>
							registration
								? ref.kind === "new-case"
								: ref.kind === "form-selection" &&
									ref.selection === submitted?.uuid,
						),
				);

	let possible = formLinkEntries(source).filter(
		(entry) =>
			entry.role === "otherwise" || entry.link.condition?.kind !== "match-none",
	);
	const [entry] = possible;
	let certain =
		possible.length === 1 &&
		entry.link.datums === undefined &&
		(entry.role === "otherwise" ||
			!entry.link.condition ||
			entry.link.condition.kind === "match-all");
	if (!certain && !restart) {
		// The device journal holds the exact selected ID. When that is
		// everything the dispatch reads, replay the same projected stack
		// and authorize only the command on top, including Otherwise.
		if (!primary || !previousMenu) return;
		const top = evaluateAfterSubmit({
			input: {
				doc,
				formUuid: source.uuid,
				routeMenuUuid: menu,
				session: previousMenu.session,
				usercase: {},
				sessionDatums: new Map([[primary.id, { value: receipt.primaryId }]]),
			},
			canReplay: (predicate) => readsOnlySubmittedId(predicate, primary.id),
		}).at(-1);
		const confirmed = top && frameChoiceEntry(top);
		if (!confirmed || confirmed.link.datums !== undefined) return;
		possible = [confirmed];
		certain = true;
	}
	// A receipt omits the result of link conditions. A possible link
	// can restart a shared list before either command. Beyond that list,
	// even a restart needs an exact form and a matched primary datum.
	const shared = !certain && !implicit && sharedMenuChoice(doc, audience.form);
	let target: ResolvedFormLinkTarget | undefined;
	for (const { link } of possible) {
		const route = resolveFormLinkTarget(doc, source.uuid, link.target, menu);
		if (route?.type !== "form" || route.moduleUuid !== audience.module)
			continue;
		if (
			shared &&
			shared.menu === route.moduleUuid &&
			shared.selection === own.uuid
		)
			return restart;
		if (route.formUuid === audience.form && link.datums === undefined) {
			target = route;
			break;
		}
	}
	if (!target) return;

	if (!primary) return;
	const { matched } = matchFrameToSource(
		targetFrameChildren(doc, ctx, target),
		entryFrameDatums(doc, ctx, menu, source.uuid),
	);
	const ids = new Set(
		matched.filter((row) => row.sourceId === primary.id).map((row) => row.id),
	);
	// The implicit menu case is bound directly. Named choices can each
	// receive the same primary ID, but only where their exact datum matched.
	const destinations = implicit
		? entryDatumIds(doc, ctx, audience.module, audience.form)
		: formLinkTargetDatumIds(doc, ctx, target);
	const allowed = new Set(
		formCaseSelections(doc, audience.form)
			.filter((row) => row.source.kind === "choose" && !row.source.under)
			.map((row) => row.uuid),
	);
	const choices = new Map<Uuid, string>();
	for (const row of destinations) {
		if (!row.scalar || !ids.has(row.id)) continue;
		const ref = row.refs.find((ref) => ref.kind === "form-selection");
		if (!ref || !allowed.has(ref.selection)) continue;
		// Web Apps must recheck even a certain registration link. Android
		// keeps the matched new-case ID even if the form just closed it.
		if (!certain || (registration && !keepsResult)) {
			if (ref.selection === own.uuid) return restart;
			continue;
		}
		if (!implicit) choices.set(ref.selection, receipt.primaryId);
		else if (ref.selection === own.uuid)
			return { bound: receipt.primaryId, choices };
	}
	return { choices };
}
