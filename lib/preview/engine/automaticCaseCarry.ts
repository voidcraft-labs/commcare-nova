import "server-only";
import { sql } from "kysely";
import type { OperationEffectRecord } from "@/lib/case-store";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { projectPreviousTask } from "@/lib/commcare";
import {
	type EntryDatumId,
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
import { copiedIdExpression } from "@/lib/domain/caseLinkOwners";
import {
	entryDatumCaseId,
	entryNewCaseKeyNumbering,
} from "@/lib/domain/entryCaseIdentity";
import {
	entrySelectionSettings,
	formContentUuid,
} from "@/lib/domain/formEntryCases";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { effectivePostSubmit, moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { previewPlatformRules } from "../platform";
import type { DeviceReceiptRange } from "./deviceJournal";
import { evaluateAfterSubmit, frameChoiceEntry } from "./formLinkEvaluation";
import type {
	FormOpeningAudience,
	FormOpeningProjection,
} from "./formOpeningSnapshot";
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

interface SubmittedEntry {
	readonly app: string;
	readonly form: Uuid;
	readonly key: string;
	readonly operations: readonly OperationEffectRecord[];
}

/** The entry allocates a child ID even if its create never runs. A Save
 * to Case block can create the case by reading that same datum. Require
 * the exact ID and an executed create that uses this allocation. A Text
 * answer can have the same spelling, as can an unrelated restored row. */
function submittedChildIds(
	doc: BlueprintDoc,
	entry: SubmittedEntry,
	rows: readonly EntryDatumId[],
) {
	const ids = new Map<string, { value: string }>();
	if (!entry.operations.length) return ids;
	const key = entryNewCaseKeyNumbering();
	const allocated = new Map<string, string>();
	const suppliers = new Map<Uuid, string>();
	for (const row of rows) {
		const ref = row.refs[0];
		if (ref?.kind !== "new-child-case") continue;
		const value = entryDatumCaseId(entry.app, entry.key, key(ref));
		if (!row.scalar || !row.caseCreationOperationUuid) continue;
		allocated.set(row.id, value);
		suppliers.set(row.caseCreationOperationUuid, row.id);
	}
	if (!allocated.size) return ids;
	const datumId = entryDatumIdResolver(rows);
	const form = doc.forms[formContentUuid(doc, entry.form)];
	// An id-of can only read an earlier create. Follow exact copies in
	// operation order, all the way back to the child that allocated the ID.
	for (const operation of form.caseOperations ?? []) {
		if (
			operation.action !== "create" ||
			operation.forEach ||
			operation.target.kind !== "new" ||
			!operation.target.expr
		)
			continue;
		const copy = copiedIdExpression(operation.target.expr);
		const id =
			copy?.kind === "id-of"
				? suppliers.get(copy.opUuid)
				: copy?.kind === "term" &&
						copy.term.kind === "session-datum" &&
						copy.term.datum.kind === "new-child-case"
					? datumId(copy.term.datum)
					: undefined;
		if (id) suppliers.set(operation.uuid, id);
	}
	for (const effect of entry.operations) {
		if (effect.action !== "create" || effect.executed !== true) continue;
		const id = suppliers.get(effect.operationUuid);
		if (id && effect.caseId && allocated.get(id) === effect.caseId)
			ids.set(id, { value: effect.caseId });
	}
	return ids;
}

/** An App Test has already evaluated the link on the server. Its submitted
 * operation and the browser's receipt must identify the same child. */
export function carriesSubmittedChild(
	doc: BlueprintDoc,
	entry: SubmittedEntry & { readonly module: Uuid },
	caseId: string,
): boolean {
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const rows = entryDatumIds(doc, ctx, entry.module, entry.form);
	for (const { value } of submittedChildIds(doc, entry, rows).values())
		if (value === caseId) return true;
	return false;
}

/** A device patch can include many records. Check the tip of this worker's
 * journal before interpreting its submitted IDs through the committed link. */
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
			readonly rechecks?: ReadonlyMap<Uuid, string>;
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
			sql<readonly OperationEffectRecord[]>`jsonb_path_query_array(result,
				'$.operations[*] ? (@.iteration == 0 && @.selection == 0)')`.as(
				"operations",
			),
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
		safePersistedSequence(receipt.app_mutation_seq, "app mutation sequence") !==
			audience.revision
	)
		return;

	const source = doc.forms[receipt.form_uuid];
	if (!source) return;
	const submittedEntry: SubmittedEntry = {
		app: audience.app,
		form: source.uuid,
		key: receipt.entry_key,
		operations: receipt.operations,
	};
	const keepsResult =
		previewPlatformRules(audience.device.platform).automaticChoiceRewind ===
		"keep-result";
	const replay = (routeMenuUuid: Uuid, sessionDatums: SubmittedIds) =>
		previousMenu &&
		evaluateAfterSubmit({
			input: {
				doc,
				formUuid: source.uuid,
				routeMenuUuid,
				session: previousMenu.session,
				usercase: {},
				sessionDatums,
			},
			canReplay: (predicate) => readsOnlySubmittedIds(predicate, sessionDatums),
		}).at(-1);
	if (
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
		// Otherwise too. A condition can read a child ID even when
		// Previous keeps only the earlier choices on this route.
		const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
		const rows = entryDatumIds(doc, ctx, audience.module, source.uuid);
		const ids = submittedChildIds(doc, submittedEntry, rows);
		const own = ownFormChoice(doc, source.uuid);
		for (const row of rows) {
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

	// Only an independent picker can take a submitted ID. A survey may
	// create a child but has no primary. Never invent one for Previous.
	const menu = moduleUuidOfForm(doc, receipt.form_uuid);
	const registration = source.type === "registration";
	const primaryId = source.type === "survey" ? undefined : receipt.primaryId;
	if (
		!menu ||
		(CASE_LOADING_FORM_TYPES.has(source.type) && !primaryId) ||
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
	// A link can supply this choice by name or as the implicit menu case.
	const restart =
		keepsResult || !primaryId
			? undefined
			: {
					choices: new Map<Uuid, string>(),
					rechecks: new Map([[own.uuid, primaryId]]),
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
	if (!source.formLinks?.length) {
		if (!primaryId || registration) return;
		return previousTaskCaseCarry(
			doc,
			source.uuid,
			audience.module,
			audience.form,
			primaryId,
			previousMenu,
		);
	}
	// HQ matches declared case types in physical datum order. A child
	// can still supply its ID after the submitted blocks change its type.
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const rows = entryDatumIds(doc, ctx, menu, source.uuid);
	const ids = submittedChildIds(doc, submittedEntry, rows);
	const submitted = ownFormChoice(doc, source.uuid);
	const primary =
		!primaryId || (!registration && submitted?.source.kind !== "choose")
			? undefined
			: rows.find(
					(row) =>
						row.scalar &&
						row.refs.some((ref) =>
							registration
								? ref.kind === "new-case"
								: ref.kind === "form-selection" &&
									ref.selection === submitted?.uuid,
						),
				);
	if (primary && primaryId) ids.set(primary.id, { value: primaryId });
	if (!ids.size && keepsResult) return;

	let possible = formLinkEntries(source).filter(
		(entry) =>
			entry.role === "otherwise" || entry.link.condition?.kind !== "match-none",
	);
	const [entry] = possible;
	// Built-in Otherwise is not a link. HQ negates only the links with
	// predicates, so a false link beside an unguarded one can still put
	// Previous above that unguarded link. Replay the complete dispatch.
	let certain =
		possible.length === 1 &&
		source.otherwise?.kind !== "destination" &&
		entry.link.datums === undefined &&
		(entry.role === "otherwise" ||
			!entry.link.condition ||
			entry.link.condition.kind === "match-all");
	if (!certain && keepsResult) {
		// The device journal holds the exact submitted IDs. When that is
		// everything the dispatch reads, replay the same projected stack
		// and authorize only the command on top, including Otherwise.
		if (!previousMenu) return;
		const top = replay(menu, ids);
		if (top?.kind === "otherwise" && top.destination === "previous") {
			// Only after proving the fallback won can we use the same
			// saved menu choice as a direct Previous. Earlier pickers
			// require the exact signed prefix above.
			if (!primary || !primaryId || receipt.previousChoicesDigest) return;
			return previousTaskCaseCarry(
				doc,
				source.uuid,
				audience.module,
				audience.form,
				primaryId,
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
	// even a restart needs an exact form and a matched datum.
	const shared = !certain && !implicit && sharedMenuChoice(doc, audience.form);
	let target: ResolvedFormLinkTarget | undefined;
	let sharedRestart: typeof restart;
	for (const { link } of possible) {
		const route = resolveFormLinkTarget(doc, source.uuid, link.target, menu);
		if (route?.type !== "form" || route.moduleUuid !== audience.module)
			continue;
		if (
			shared &&
			shared.menu === route.moduleUuid &&
			shared.selection === own.uuid
		)
			sharedRestart = restart;
		if (route.formUuid !== audience.form) continue;
		if (link.datums === undefined) {
			target = route;
			continue;
		}
		// A manual assignment can copy the submitted ID directly. Its
		// held-case guard checks type and ID, so even a closed case can
		// reach this list. Never infer a copy from equal string values.
		if (!restart || !implicit || !primary || link.datums.length !== 1) continue;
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
	if (!target || !ids.size) return sharedRestart;

	const { matched } = matchFrameToSource(
		targetFrameChildren(doc, ctx, target),
		entryFrameDatums(doc, ctx, menu, source.uuid),
	);
	const sources = new Map(matched.map(({ id, sourceId }) => [id, sourceId]));
	// The implicit menu case is bound directly. Named choices can each
	// receive the same ID, but only where their exact datum matched.
	const destinations = implicit
		? entryDatumIds(doc, ctx, audience.module, audience.form)
		: formLinkTargetDatumIds(doc, ctx, target);
	const allowed = new Set(
		formCaseSelections(doc, audience.form)
			.filter((row) => row.source.kind === "choose" && !row.source.under)
			.map((row) => row.uuid),
	);
	const choices = new Map<Uuid, string>();
	const rechecks = sharedRestart?.rechecks ?? new Map<Uuid, string>();
	for (const row of destinations) {
		const sourceId = sources.get(row.id);
		if (!row.scalar || !sourceId) continue;
		const caseId = ids.get(sourceId)?.value;
		if (!caseId) continue;
		const ref = row.refs.find((ref) => ref.kind === "form-selection");
		if (!ref || !allowed.has(ref.selection)) continue;
		// Web Apps rechecks the menu case and each new case, even on
		// a certain link. Android keeps the matched ID after closure.
		const created = registration || sourceId !== primary?.id;
		if (!certain || (!keepsResult && (created || implicit))) {
			// Several independent pickers can match the same new case.
			// Stop at the first one whose list rejects that exact ID.
			if (created || ref.selection === own.uuid)
				rechecks.set(ref.selection, caseId);
			continue;
		}
		if (!implicit) choices.set(ref.selection, caseId);
		else if (ref.selection === own.uuid) return { bound: caseId, choices };
	}
	return { choices, rechecks };
}
