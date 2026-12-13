import "server-only";
import { sql } from "kysely";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { projectPreviousTask } from "@/lib/commcare";
import {
	entryDatumIdResolver,
	entryDatumIds,
	entryFrameDatums,
	formLinkProjectionContext,
	formLinkTargetDatumIds,
	matchFrameToSource,
	projectFormLinkSessionExpression,
	targetFrameChildren,
} from "@/lib/commcare/formLinkProjection";
import { wireChildren } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	formLinkEntries,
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
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { previewPlatformRules } from "../platform";
import type { DeviceReceiptRange } from "./deviceJournal";
import { frameChoiceEntry, replayAfterSubmit } from "./formLinkEvaluation";
import type {
	FormOpeningAudience,
	FormOpeningProjection,
} from "./formOpeningSnapshot";
import { canQueueLinks, pendingFormLink } from "./pendingLinks";
import {
	mayReturnToPrevious,
	type PreviousTaskMenuData,
	previousTaskCaseCarry,
	sharedMenuChoice,
} from "./previousTask";
import { openingCarryScope, previousChoicesDigest } from "./signedFormOpening";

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

type SubmittedIds = ReadonlyMap<string, { readonly value: string }>;

// HQ's own case_id can read back as a case property. Only the exact
// session path needs no case database and proves a direct copy.
function sessionDatumId(node: WireExpr): string | undefined {
	const path = node.k === "expansion" && node.of === "case" ? node.expr : node;
	if (
		path.k === "path" &&
		path.root.k === "instance" &&
		path.root.decl.id === "commcaresession" &&
		path.steps.length === 3 &&
		path.steps.every(
			(step) => step.axis === "child" && step.predicates.length === 0,
		) &&
		path.steps[0].name === "session" &&
		path.steps[1].name === "data"
	)
		return path.steps[2].name;
}

function readsOnlySubmittedIds(node: WireExpr, ids: SubmittedIds): boolean {
	switch (node.k) {
		case "str":
		case "num":
			return true;
		case "expansion":
		case "path": {
			const id = sessionDatumId(node);
			return id !== undefined && ids.has(id);
		}
		case "call":
			return (
				receiptFunctions.has(node.fn) &&
				node.args.every((arg) => readsOnlySubmittedIds(arg, ids))
			);
		case "cmp":
		case "arith":
		case "and":
		case "or":
		case "neg":
		case "paren":
			return wireChildren(node).every((child) =>
				readsOnlySubmittedIds(child, ids),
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
			/** Can restart only the matched lists, never supply a selection. */
			readonly rechecks?: ReadonlyMap<Uuid, ReadonlySet<string>>;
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
	const journal = db
		.selectFrom("form_submission_intents")
		.select([
			"entry_key",
			"device_journal_order",
			"form_uuid",
			"app_mutation_seq",
			sql<string | null>`result->>'previousChoicesDigest'`.as(
				"previousChoicesDigest",
			),
			sql<string | null>`result->>'blueprintDigest'`.as("blueprintDigest"),
			sql<string | null>`result->>'openingPathDigest'`.as("openingPathDigest"),
			sql<Uuid | null>`result->>'openingModuleUuid'`.as("openingMenu"),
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
		.orderBy("device_journal_order", "desc");
	const keepsResult =
		previewPlatformRules(audience.device.platform).automaticChoiceRewind ===
		"keep-result";
	const tip = await journal.limit(1).executeTakeFirst();
	type Receipt = NonNullable<typeof tip>;
	const current = (row: Receipt) =>
		row.scalar &&
		row.blueprintDigest === audience.blueprintDigest &&
		safePersistedSequence(row.app_mutation_seq, "app mutation sequence") ===
			audience.revision;
	if (!tip || tip.entry_key !== range.last || !current(tip)) return;
	const ownerOf = (row: Receipt) => {
		const owner = moduleUuidOfForm(doc, row.form_uuid);
		if (!owner) return;
		const routes = formRouteUuids(doc, owner, row.form_uuid);
		const menu = row.openingMenu ?? (routes.length === 1 ? owner : undefined);
		return menu && routes.includes(menu) ? menu : undefined;
	};
	// A direct link needs only the tip. Read earlier receipts in small
	// batches only while matching an actual intervening submission.
	async function* backwards(latest: Receipt) {
		yield latest;
		if (latest.entry_key === range.first) return;
		let before = latest.device_journal_order;
		while (before !== null) {
			const earlier: Receipt[] = await journal
				.where("device_journal_order", "<", before)
				.limit(16)
				.execute();
			if (!earlier.length) return;
			for (const row of earlier) {
				yield row;
				if (row.entry_key === range.first) return;
			}
			if (earlier.length < 16) return;
			before = earlier[earlier.length - 1].device_journal_order;
		}
	}
	const pending =
		keepsResult &&
		previousMenu &&
		canQueueLinks(doc) &&
		range.first !== range.last
			? await pendingFormLink(doc, backwards(tip), (row) => {
					if (!current(row) || row.entry_key === audience.entry) return;
					const source = doc.forms[row.form_uuid];
					const routeMenuUuid = ownerOf(row);
					if (!source || !routeMenuUuid) return;
					const ctx = formLinkProjectionContext(doc, {
						entryMetadataOnly: true,
					});
					const primary = primaryDatum(doc, routeMenuUuid, source.uuid, ctx);
					const sessionDatums = new Map<string, { value: string }>();
					if (primary && row.primaryId)
						sessionDatums.set(primary.id, { value: row.primaryId });
					const input = {
						doc,
						formUuid: source.uuid,
						routeMenuUuid,
						session: previousMenu.session,
						usercase: {},
						sessionDatums,
					};
					const frames = replayAfterSubmit({
						input,
						canReplay: (predicate) =>
							readsOnlySubmittedIds(predicate, sessionDatums),
					});
					return frames && { input, frames };
				})
			: undefined;
	const receipt = pending?.receipt ?? tip;
	const source = doc.forms[receipt.form_uuid];
	if (!source) return;
	const replay = (routeMenuUuid: Uuid, sessionDatums: SubmittedIds) =>
		previousMenu &&
		replayAfterSubmit({
			input: {
				doc,
				formUuid: source.uuid,
				routeMenuUuid,
				session: previousMenu.session,
				usercase: {},
				sessionDatums,
			},
			canReplay: (predicate) => readsOnlySubmittedIds(predicate, sessionDatums),
		})?.at(-1);
	if (
		!pending &&
		receipt.previousChoicesDigest &&
		keepsResult &&
		source.uuid === audience.form &&
		initialChoices?.length &&
		previousChoicesDigest(audience.module, initialChoices) ===
			receipt.previousChoicesDigest
	) {
		// Even a form without a primary case can return to a later picker.
		// Only the exact ordered prefix from this form's signed walk on this
		// route can reopen it past the choices already made.
		const choices = new Map(
			initialChoices.map(({ selection, caseId }) => [selection, caseId]),
		);
		if (choices.size !== initialChoices.length) return;
		if (effectivePostSubmit(doc, source.uuid) === "previous")
			return { choices };
		// A dependent chooser or a survey can reach Previous through
		// Otherwise too. Replay with the signed prefix on its actual route.
		const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
		const ids = new Map<string, { value: string }>();
		const own = ownFormChoice(doc, source.uuid);
		for (const row of entryDatumIds(doc, ctx, audience.module, source.uuid)) {
			if (!row.scalar) continue;
			for (const ref of row.refs) {
				if (ref.kind !== "form-selection") continue;
				const value =
					choices.get(ref.selection) ??
					(CASE_LOADING_FORM_TYPES.has(source.type) &&
					own?.source.kind === "choose" &&
					own.uuid === ref.selection
						? receipt.primaryId
						: undefined);
				if (value) ids.set(row.id, { value });
			}
		}
		const top = replay(audience.module, ids);
		if (top?.kind === "otherwise" && top.destination === "previous")
			return { choices };
	}
	if (receipt.previousChoicesDigest && !source.formLinks) return;

	// Only an independent picker can take the submitted primary ID. A
	// registration supplies its new case through a link, never Previous.
	const menu = ownerOf(receipt);
	const registration =
		source.type === "registration" && Boolean(source.formLinks?.length);
	if (
		!receipt.primaryId ||
		!menu ||
		(!registration && !CASE_LOADING_FORM_TYPES.has(source.type))
	)
		return;
	const own = ownFormChoice(doc, audience.form);
	const implicit =
		entrySelectionSettings(doc.forms[audience.form]) === undefined;
	// A survey or registration has no own picker, but its named choices
	// can still receive an automatic datum.
	const independent = own?.source.kind === "choose" && !own.source.under;
	if (implicit && !independent) return;
	// A link can supply this choice by name or as the implicit menu case.
	const restart =
		keepsResult || !independent
			? undefined
			: {
					choices: new Map<Uuid, string>(),
					rechecks: new Map([[own.uuid, new Set([receipt.primaryId])]]),
				};
	// Previous may keep the command and pop a later picker. Web Apps
	// rechecks the retained primary wherever it appears in that walk.
	if (
		restart &&
		own &&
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
	const primary = primaryDatum(doc, menu, source.uuid, ctx);

	let possible = pending
		? [pending.entry]
		: formLinkEntries(source).filter(
				(entry) =>
					entry.role === "otherwise" ||
					entry.link.condition?.kind !== "match-none",
			);
	const [entry] = possible;
	// Built-in Otherwise is not a link. HQ negates only the links with
	// predicates, so a false link beside an unguarded one can still put
	// Previous above that unguarded link. Replay the complete dispatch.
	let certain =
		!!pending ||
		(possible.length === 1 &&
			source.otherwise?.kind !== "destination" &&
			entry.link.datums === undefined &&
			(entry.role === "otherwise" ||
				!entry.link.condition ||
				entry.link.condition.kind === "match-all"));
	if (!certain && keepsResult) {
		// The device journal holds the exact selected ID. When that is
		// everything the dispatch reads, replay the same projected stack
		// and authorize only the command on top, including Otherwise.
		if (!primary || !previousMenu) return;
		const top = replay(
			menu,
			new Map([[primary.id, { value: receipt.primaryId }]]),
		);
		if (top?.kind === "otherwise" && top.destination === "previous") {
			// Only after proving the fallback won can we use the same
			// saved menu choice as a direct Previous. Earlier pickers
			// require the exact signed prefix above.
			if (receipt.previousChoicesDigest) return;
			return previousTaskCaseCarry(
				doc,
				source.uuid,
				audience.module,
				audience.form,
				receipt.primaryId,
				previousMenu,
				top,
			);
		}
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
			shared.selection === own?.uuid
		)
			return restart;
		if (route.formUuid !== audience.form) continue;
		if (link.datums === undefined) {
			target = route;
			continue;
		}
		// A manual assignment can copy the submitted ID directly. Its
		// held-case guard checks type and ID, so even a closed case can
		// reach this list. Never infer a copy from equal string values.
		if (!restart || !implicit || !primary || !own || link.datums.length !== 1)
			continue;
		const [{ name, xpath }] = link.datums;
		if (
			xpath.kind !== "term" ||
			(xpath.term.kind !== "session-datum" && xpath.term.kind !== "form-case")
		)
			continue;
		const value = projectFormLinkSessionExpression(
			doc,
			ctx,
			source.uuid,
			xpath,
			{
				entity: "form",
				uuid: source.uuid,
				slot: "form_link_datum_xpath",
				member: { linkUuid: link.uuid, datum: name },
			},
		);
		if (sessionDatumId(value) !== primary.id) continue;
		const destinations = formLinkTargetDatumIds(doc, ctx, route);
		const id = entryDatumIdResolver(destinations)(name);
		if (
			destinations.length === 1 &&
			destinations[0].scalar &&
			id &&
			entryDatumIdResolver(
				entryDatumIds(doc, ctx, audience.module, audience.form),
			)({ kind: "form-selection", selection: own.uuid }) === id
		)
			return restart;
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
	const rechecks = new Map<Uuid, Set<string>>();
	for (const row of destinations) {
		if (!row.scalar || !ids.has(row.id)) continue;
		const ref = row.refs.find((ref) => ref.kind === "form-selection");
		if (!ref || !allowed.has(ref.selection)) continue;
		// Each named list can ask for a replacement, even on a survey
		// without a primary case. Only its own matched ID can restart it.
		if (!certain || (!keepsResult && (registration || implicit))) {
			rechecks.set(ref.selection, new Set([receipt.primaryId]));
			continue;
		}
		if (!implicit) choices.set(ref.selection, receipt.primaryId);
		else if (ref.selection === own?.uuid)
			return { bound: receipt.primaryId, choices };
	}
	return { choices, rechecks };
}

function primaryDatum(
	doc: BlueprintDoc,
	menu: Uuid,
	form: Uuid,
	ctx: ReturnType<typeof formLinkProjectionContext>,
) {
	const registration = doc.forms[form].type === "registration";
	if (!registration && !CASE_LOADING_FORM_TYPES.has(doc.forms[form].type))
		return;
	const submitted = ownFormChoice(doc, form);
	if (!registration && submitted?.source.kind !== "choose") return;
	return entryDatumIds(doc, ctx, menu, form).find(
		(row) =>
			row.scalar &&
			row.refs.some((ref) =>
				registration
					? ref.kind === "new-case"
					: ref.kind === "form-selection" && ref.selection === submitted?.uuid,
			),
	);
}
