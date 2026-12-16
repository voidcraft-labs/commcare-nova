import "server-only";
import { sql } from "kysely";
import type { OperationEffectRecord } from "@/lib/case-store";
import { getCaseStoreDatabase } from "@/lib/case-store/postgres/connection";
import { projectPreviousTask } from "@/lib/commcare";
import {
	type EntryDatumId,
	entryDatumIdResolver,
	entryDatumIds,
	entrySelectionDatumSources,
	type FormLinkProjectionContext,
	type FrameChild,
	firstMenuSuppliesForm,
	formLinkProjectionContext,
	formLinkTargetDatumIds,
} from "@/lib/commcare/formLinkProjection";
import { wireChildren } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	caseSelectionCanFlowBetweenModules,
	formLinkEntries,
	type ResolvedFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import { copiedIdExpression } from "@/lib/domain/copiedIdExpression";
import {
	entryDatumCaseId,
	entryNewCaseKeyNumbering,
} from "@/lib/domain/entryCaseIdentity";
import {
	entrySelectionSettings,
	formContentUuid,
} from "@/lib/domain/formEntryCases";
import { formRouteUuids } from "@/lib/domain/listedForms";
import { moduleParent } from "@/lib/domain/moduleHierarchy";
import { effectivePostSubmit, moduleUuidOfForm } from "@/lib/domain/postSubmit";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { safePersistedSequence } from "@/lib/utils/persistedSequence";
import { previewMenuCaseContext, previewMenuSourceOf } from "../menuProjection";
import { previewPlatformRules } from "../platform";
import {
	caseListActionReturns,
	selectionsAfterRegistrationReturn,
} from "./caseListRegisterAction";
import type { DeviceReceiptRange } from "./deviceJournal";
import { entrySelectionsById } from "./entrySessionData";
import {
	type AfterSubmitFrameChoice,
	builtInFrame,
	frameChoiceEntry,
	linkedCaseSources,
	replayAfterSubmit,
	sessionDatumId,
} from "./formLinkEvaluation";
import type {
	FormOpeningAudience,
	FormOpeningProjection,
} from "./formOpeningSnapshot";
import { firstMenuSelections, screenOfFrame } from "./frameLanding";
import { canQueueLinks, pendingFormLink } from "./pendingLinks";
import {
	mayReturnToPrevious,
	menuChoiceCarry,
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
	readonly suppliedCaseIds?: ReadonlyMap<Uuid, string>;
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
	// A condition sees the allocated ID even if the create was skipped.
	// Carrying the record itself needs a separate, executed create.
	const created = new Map<string, { value: string }>();
	const allocated = new Map<string, { value: string }>();
	const key = entryNewCaseKeyNumbering();
	const suppliers = new Map<Uuid, string>();
	for (const row of rows) {
		const ref = row.refs[0];
		if (ref?.kind !== "new-child-case") continue;
		const allocation = key(ref);
		if (!row.scalar || !row.caseCreationOperationUuid) continue;
		const value =
			entry.suppliedCaseIds?.get(row.caseCreationOperationUuid) ??
			entryDatumCaseId(entry.app, entry.key, allocation);
		allocated.set(row.id, { value });
		suppliers.set(row.caseCreationOperationUuid, row.id);
	}
	if (!allocated.size) return { allocated, created };
	const datumId = entryDatumIdResolver(rows);
	const form = doc.forms[formContentUuid(doc, entry.form)];
	// Follow exact copies through the same expressions as case type inference.
	// An id-of can only read an earlier create, so one ordered pass suffices.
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
		if (id && effect.caseId && allocated.get(id)?.value === effect.caseId)
			created.set(id, { value: effect.caseId });
	}
	return { allocated, created };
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
	for (const { value } of submittedChildIds(doc, entry, rows).created.values())
		if (value === caseId) return true;
	return false;
}

/** A menu frame can keep its own case, a structural parent's choice or
 * the case held before the first command. The latter also survives Back
 * on Android. A fresh Home or menu has no such datum. */
function retainedMenuCase(
	doc: BlueprintDoc,
	ctx: FormLinkProjectionContext,
	audience: FormOpeningAudience,
	data: PreviousTaskMenuData,
	children: readonly FrameChild[],
	value: (id: string) => string | undefined,
) {
	const { module, form } = audience;
	const own = ownFormChoice(doc, form);
	if (
		own?.source.kind !== "choose" ||
		entrySelectionSettings(doc.forms[form]) !== undefined
	)
		return;
	const landing = screenOfFrame(ctx, children);
	const supplier = data.firstMenuSupplier ?? module;
	const root = landing.firstMenuCases?.find(
		(row) =>
			row.moduleUuid === supplier &&
			(supplier === module || row.consumers.includes(module)) &&
			firstMenuSuppliesForm(doc, module, form, supplier, true),
	);
	const parent = moduleParent(doc, module);
	const held = new Map<Uuid, string>();
	for (const child of children) {
		if (child.type !== "datum") continue;
		const row = child.datum;
		if (
			!row.requiresSelection ||
			row.query ||
			row.maximum !== undefined ||
			!row.selectionSourceModuleUuid
		)
			continue;
		const id = value(row.id);
		if (id) held.set(row.selectionSourceModuleUuid, id);
	}
	let bound = root && value(root.datumId);
	if (!bound) {
		if (
			data.firstMenuSupplier ||
			landing.formUuid ||
			landing.screen.kind !== "menu"
		)
			return;
		const screen = landing.screen.moduleUuid;
		if (screen === module) bound = held.get(module);
		if (
			!bound &&
			parent &&
			(screen === module || screen === parent) &&
			caseSelectionCanFlowBetweenModules(
				doc.modules[parent],
				doc.modules[module],
			)
		)
			bound = held.get(parent);
	}
	if (!bound) return;
	const visible = menuChoiceCarry(
		doc,
		module,
		form,
		own.uuid,
		bound,
		data,
		true,
	);
	if (visible) return { bound, parents: held, choices: visible.choices };
}

/** A list button can open an ordinary registration. Only that launch
 * installs a return to the new case. Project it from the signed host
 * and the creation IDs this entry actually submitted. */
function registeredMenuCase(
	doc: BlueprintDoc,
	ctx: FormLinkProjectionContext,
	audience: FormOpeningAudience,
	data: PreviousTaskMenuData,
	source: Uuid,
	menu: Uuid,
	host: Uuid,
	ids: SubmittedIds,
) {
	const created = (id: string, type: string) => {
		const value = ids.get(id)?.value;
		const row =
			value &&
			data.caseDatabase.rows.find(
				(item) => item.case_id === value && item.case_type === type,
			);
		return row ? { caseId: row.case_id, caseName: row.case_name } : undefined;
	};
	const result = caseListActionReturns(
		doc,
		source,
		{ hostModuleUuid: host },
		(id, type) => created(id, type)?.caseId,
	).at(-1);
	if (!result?.registeredDatumId) return;
	const { landing, hostModuleUuid, caseType, registeredDatumId } = result;
	const registered = created(registeredDatumId, caseType);
	if (!registered || landing.endsOnSearchOf) return;
	const rows = entryDatumIds(doc, ctx, menu, source);
	const selections: Record<string, PreviewMenuCaseSelection> = {};
	for (const step of entrySelectionDatumSources(doc, ctx, menu, source)) {
		const caseId = ids.get(step.id)?.value;
		if (caseId)
			selections[step.moduleUuid] = {
				caseType: step.caseType,
				cases: [{ caseId }],
			};
	}
	const held = selectionsAfterRegistrationReturn(
		selections,
		landing,
		hostModuleUuid,
		caseType,
		registered,
		selections[menu],
		(operation, type) => {
			const datum = rows.find(
				(row) => row.caseCreationOperationUuid === operation,
			);
			return datum && created(datum.id, type);
		},
	);
	const own = ownFormChoice(doc, audience.form);
	// The list can put the new case on Home as well as in the menu it
	// opens. Back keeps Home's bindings, including other consumers.
	const home =
		data.firstMenuSupplier &&
		firstMenuSuppliesForm(
			doc,
			audience.module,
			audience.form,
			data.firstMenuSupplier,
			true,
		)
			? firstMenuSelections(
					landing.firstMenuCases,
					held,
					previewPlatformRules(audience.device.platform),
				)
			: undefined;
	const kept = previewMenuCaseContext(
		previewMenuSourceOf(doc),
		audience.module,
		home ?? held,
	).selectedCase;
	if (
		own?.source.kind !== "choose" ||
		!kept ||
		kept.cases.length !== 1 ||
		kept.firstMenuSupplier !== data.firstMenuSupplier
	)
		return;
	const bound = kept.cases[0].caseId;
	const visible = menuChoiceCarry(
		doc,
		audience.module,
		audience.form,
		own.uuid,
		bound,
		data,
		true,
	);
	if (!visible) return;
	const parents = new Map<Uuid, string>();
	for (const [module, row] of Object.entries(home ?? held))
		if (row.cases.length === 1)
			parents.set(module as Uuid, row.cases[0].caseId);
	return { bound, parents, choices: visible.choices };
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
			readonly parents?: ReadonlyMap<Uuid, string>;
			/** The receipt proves the whole ordered prefix, even if the
			 * worker chose a child through Search outside the parent list. */
			readonly previousPrefix?: true;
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
			sql<readonly (string | null)[] | null>`result->'openingSelections'`.as(
				"openingSelections",
			),
			sql<readonly [string, string][] | null>`result->'linkGuardTypes'`.as(
				"linkGuardTypes",
			),
			sql<boolean>`result->'recordSelection' is null`.as("scalar"),
			sql<Uuid | null>`result->>'openingModuleUuid'`.as("openingMenu"),
			sql<Uuid | null>`result->>'registrationHost'`.as("registrationHost"),
			sql<[Uuid, string][] | null>`result->'suppliedCaseIds'`.as(
				"suppliedCaseIds",
			),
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

	const entryOf = (row: Receipt): SubmittedEntry => ({
		app: audience.app,
		form: row.form_uuid,
		key: row.entry_key,
		operations: row.operations,
		suppliedCaseIds: new Map(row.suppliedCaseIds),
	});
	const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
	const supplied = (row: Receipt, menu: Uuid) => {
		const rows = entryDatumIds(doc, ctx, menu, row.form_uuid);
		const { created: ids, allocated } = submittedChildIds(
			doc,
			entryOf(row),
			rows,
		);
		const openingChoices = new Map<Uuid, string>();
		if (row.openingSelections) {
			const ordered = entrySelectionDatumSources(doc, ctx, menu, row.form_uuid);
			const scalar = new Set(
				rows.filter((item) => item.scalar).map((item) => item.id),
			);
			if (ordered.length === row.openingSelections.length)
				for (const [index, { id, selectionUuid }] of ordered.entries()) {
					const value = row.openingSelections[index];
					if (!value || !scalar.has(id)) continue;
					ids.set(id, { value });
					if (selectionUuid) openingChoices.set(selectionUuid, value);
				}
		}
		const primary = primaryDatum(doc, menu, row.form_uuid, ctx);
		if (primary && row.primaryId) ids.set(primary.id, { value: row.primaryId });
		return { ids, allocated, primary, openingChoices };
	};
	const replayable =
		(sessionDatums: SubmittedIds, saved: SubmittedIds) =>
		(value: WireExpr, use: "condition" | "assignment") => {
			if (use === "condition")
				return readsOnlySubmittedIds(value, sessionDatums);
			const from = sessionDatumId(value);
			return from !== undefined && saved.has(from);
		};
	const pending =
		keepsResult &&
		previousMenu &&
		canQueueLinks(doc) &&
		range.first !== range.last
			? await pendingFormLink(doc, backwards(tip), (row) => {
					if (
						!current(row) ||
						row.entry_key === audience.entry ||
						row.registrationHost
					)
						return;
					const source = doc.forms[row.form_uuid];
					const routeMenuUuid = ownerOf(row);
					if (!source || !routeMenuUuid) return;
					const { ids, allocated } = supplied(row, routeMenuUuid);
					const sessionDatums = new Map([...allocated, ...ids]);
					// Only the generated held-case guards can read these rows.
					// Use the ID and type at the time the link was pushed. A
					// later form can change the type before the link is popped.
					const types = row.linkGuardTypes && new Map(row.linkGuardTypes);
					const cases =
						types &&
						previousMenu.caseDatabase.rows.flatMap((current) => {
							const type = types.get(current.case_id);
							return type === undefined
								? []
								: [{ ...current, case_type: type }];
						});
					if (cases && cases.length !== types?.size) return;
					const input = {
						doc,
						entryKey: row.entry_key,
						formUuid: source.uuid,
						routeMenuUuid,
						session: previousMenu.session,
						...(cases && { caseDatabase: { rows: cases, indices: [] } }),
						usercase: {},
						sessionDatums,
					};
					const frames = replayAfterSubmit({
						input,
						canReplay: replayable(sessionDatums, ids),
					});
					return frames && { input, frames };
				})
			: undefined;
	const receipt = pending?.receipt ?? tip;
	const source = doc.forms[receipt.form_uuid];
	if (!source) return;
	const replay = (
		routeMenuUuid: Uuid,
		sessionDatums: SubmittedIds,
		saved: SubmittedIds,
	) =>
		previousMenu &&
		replayAfterSubmit({
			input: {
				doc,
				formUuid: source.uuid,
				routeMenuUuid,
				session: previousMenu.session,
				caseDatabase: previousMenu.caseDatabase,
				usercase: {},
				sessionDatums,
			},
			canReplay: replayable(sessionDatums, saved),
		})?.at(-1);
	if (
		!pending &&
		receipt.previousChoicesDigest &&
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
		// On Web Apps a refused earlier choice can only restart its
		// picker. The worker still has to choose an eligible case.
		if (!keepsResult)
			return {
				choices: new Map<Uuid, string>(),
				rechecks: new Map(
					initialChoices.map(({ selection, caseId }) => [
						selection,
						new Set([caseId]),
					]),
				),
			};
		if (effectivePostSubmit(doc, source.uuid) === "previous")
			return { choices, previousPrefix: true };
		// A dependent chooser or a survey can reach Previous through
		// Otherwise too. A condition can read a child ID even when
		// Previous keeps only the earlier choices on this route.
		const rows = entryDatumIds(doc, ctx, audience.module, source.uuid);
		const { allocated: ids, ids: created } = supplied(receipt, audience.module);
		for (const [key, value] of created) ids.set(key, value);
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
				if (value) {
					ids.set(row.id, { value });
					created.set(row.id, { value });
				}
			}
		}
		const top = replay(audience.module, ids, created);
		if (top?.kind === "otherwise" && top.destination === "previous")
			return { choices, previousPrefix: true };
	}
	if (receipt.previousChoicesDigest && !source.formLinks) return;

	// A survey may create a child but has no primary. Never invent one
	// for Previous. Use the signed route even for a scalar submission.
	const menu = ownerOf(receipt);
	const registration = source.type === "registration";
	const primaryId = source.type === "survey" ? undefined : receipt.primaryId;
	if (!menu || (CASE_LOADING_FORM_TYPES.has(source.type) && !primaryId)) return;
	const own = ownFormChoice(doc, audience.form);
	const implicit =
		entrySelectionSettings(doc.forms[audience.form]) === undefined;
	// A survey or registration has no own picker, but its named choices
	// can still receive an automatic datum.
	if (implicit && own?.source.kind !== "choose") return;
	// A link can supply this choice by name or as the implicit menu case.
	const restart =
		keepsResult ||
		own?.source.kind !== "choose" ||
		!primaryId ||
		own.source.under
			? undefined
			: {
					choices: new Map<Uuid, string>(),
					rechecks: new Map([[own.uuid, new Set([primaryId])]]),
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
			menu,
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
	const { primary, ids, allocated, openingChoices } = supplied(receipt, menu);
	if (receipt.registrationHost && previousMenu && implicit)
		return registeredMenuCase(
			doc,
			ctx,
			audience,
			previousMenu,
			source.uuid,
			menu,
			receipt.registrationHost,
			ids,
		);
	const menuCarry = (destination: Parameters<typeof builtInFrame>[1]) => {
		if (!keepsResult || !implicit || !previousMenu) return;
		const children = builtInFrame(
			{
				doc,
				formUuid: source.uuid,
				routeMenuUuid: menu,
				session: previousMenu.session,
				usercase: {},
				sessionDatums: ids,
			},
			destination,
			ctx,
		);
		return (
			children &&
			retainedMenuCase(
				doc,
				ctx,
				audience,
				previousMenu,
				children,
				(id) => ids.get(id)?.value,
			)
		);
	};
	const previousCarry = (
		fallback?: Extract<AfterSubmitFrameChoice, { kind: "otherwise" }>,
	) => {
		if (
			receipt.previousChoicesDigest ||
			receipt.registrationHost ||
			previousMenu?.firstMenuSupplier ||
			menu !== audience.module
		)
			return;
		// A registration's newly created case cannot supply its menu
		// picker. Android can keep the exact choice from the signed walk.
		const submitted =
			!registration && primaryId && (!fallback || primary)
				? primaryId
				: undefined;
		const signed = keepsResult && previousMenu ? openingChoices : undefined;
		if (!submitted && !signed?.size) return;
		return previousTaskCaseCarry(
			doc,
			source.uuid,
			audience.module,
			audience.form,
			submitted,
			previousMenu,
			fallback,
			signed,
		);
	};
	if (!source.formLinks?.length) {
		const destination = effectivePostSubmit(doc, source.uuid);
		const retained = destination && menuCarry(destination);
		if (retained) return retained;
		return previousCarry();
	}
	// HQ matches declared case types in physical datum order. A child
	// can still supply its ID after the submitted blocks change its type.
	if (!ids.size && keepsResult) return;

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
		if (!previousMenu) return;
		const top = replay(menu, new Map([...allocated, ...ids]), ids);
		if (top?.kind === "otherwise") {
			const retained = menuCarry(top.destination);
			if (retained || previousMenu.firstMenuSupplier) return retained;
		}
		if (top?.kind === "otherwise" && top.destination === "previous") {
			// Only after proving the fallback won can we use the same
			// saved menu choice as a direct Previous. Earlier pickers
			// require the exact signed prefix above.
			return previousCarry(top);
		}
		const confirmed = top && frameChoiceEntry(top);
		if (!confirmed) return;
		possible = [confirmed];
		certain = true;
	}
	// A receipt omits the result of link conditions. A possible link
	// can restart a shared list before either command. Beyond that list,
	// even a restart needs an exact form and a matched datum.
	const shared =
		!certain &&
		!implicit &&
		sharedMenuChoice(doc, audience.form, audience.module);
	let target: ResolvedFormLinkTarget | undefined;
	let sharedRestart: typeof restart;
	const sources = new Map<string, Set<string>>();
	const match = (id: string, from: string) => {
		const copies = sources.get(id) ?? new Set<string>();
		copies.add(from);
		sources.set(id, copies);
	};
	for (const candidate of possible) {
		const {
			target: route,
			children,
			sources: matched,
		} = linkedCaseSources(doc, ctx, menu, source.uuid, candidate);
		const direct =
			route.type === "form" &&
			route.moduleUuid === audience.module &&
			route.formUuid === audience.form;
		if (
			certain &&
			keepsResult &&
			implicit &&
			previousMenu &&
			(!direct || previousMenu.firstMenuSupplier)
		) {
			const held = retainedMenuCase(
				doc,
				ctx,
				audience,
				previousMenu,
				children,
				(id) => {
					const from = matched.get(id);
					return from && ids.get(from)?.value;
				},
			);
			if (held || previousMenu.firstMenuSupplier) return held;
		}
		if (route.type !== "form" || route.moduleUuid !== audience.module) continue;
		if (
			shared &&
			shared.menu === route.moduleUuid &&
			shared.selection === own?.uuid
		)
			sharedRestart = restart;
		if (!direct) continue;
		target = route;
		for (const [id, from] of matched) match(id, from);
	}
	if (!target || !ids.size) return sharedRestart;
	// The implicit menu case is bound directly. Named choices can each
	// receive the same ID, but only where their exact datum matched.
	const implicitPath = implicit
		? entrySelectionDatumSources(doc, ctx, audience.module, audience.form)
		: [];
	const destinations = implicit
		? entryDatumIds(doc, ctx, audience.module, audience.form)
		: formLinkTargetDatumIds(doc, ctx, target);
	const allowed = new Set(
		formCaseSelections(doc, audience.form)
			.filter((row) => row.source.kind === "choose")
			.map((row) => row.uuid),
	);
	const choices = new Map<Uuid, string>();
	const rechecks = sharedRestart?.rechecks ?? new Map<Uuid, Set<string>>();
	// Bind a Basic list to the parent choices this link actually supplied.
	// A second parent index on the child is not evidence of that choice.
	const parents = new Map<Uuid, string>();
	if (implicit && certain && keepsResult) {
		for (const { id, moduleUuid } of implicitPath.slice(0, -1)) {
			for (const from of sources.get(id) ?? []) {
				const value = ids.get(from)?.value;
				if (value) parents.set(moduleUuid, value);
			}
		}
	}
	for (const row of destinations) {
		if (!row.scalar) continue;
		const selection = implicit
			? row.id === implicitPath.at(-1)?.id
				? own?.uuid
				: undefined
			: row.refs.find((ref) => ref.kind === "form-selection")?.selection;
		if (!selection || !allowed.has(selection)) continue;
		for (const sourceId of sources.get(row.id) ?? []) {
			const caseId = ids.get(sourceId)?.value;
			if (!caseId) continue;
			// Web Apps rechecks the menu case and each new case, even on
			// a certain link. Android keeps the matched ID after closure.
			const created = registration || sourceId !== primary?.id;
			if (!certain || (!keepsResult && (created || implicit))) {
				// The submitted primary can fill an earlier picker too.
				// Stop at the first list that rejects its exact ID.
				const candidates = rechecks.get(selection) ?? new Set<string>();
				candidates.add(caseId);
				rechecks.set(selection, candidates);
				continue;
			}
			if (!implicit) choices.set(selection, caseId);
			else return { bound: caseId, choices, parents };
		}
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
	const routed =
		!registration && doc.modules[menu]?.formsFromMenu
			? entrySelectionsById(doc, form, menu)
			: undefined;
	return entryDatumIds(doc, ctx, menu, form).find(
		(row) =>
			row.scalar &&
			row.refs.some((ref) =>
				registration
					? ref.kind === "new-case"
					: ref.kind === "form-selection" &&
						(routed?.get(ref.selection)?.uuid ?? ref.selection) ===
							submitted?.uuid,
			),
	);
}
