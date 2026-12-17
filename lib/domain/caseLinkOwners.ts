import {
	advancedEntryActionsUnder,
	isUnplacedSessionGuard,
	menuEmittedAdvancedUnder,
	unplacedSessionGuardBlocksUnder,
} from "./advancedEntryDatums";
import {
	formLinkMayNotRunUnder,
	guardedLinkDatumsUnder,
	otherwiseMayRunUnder,
} from "./afterSubmit";
import {
	answerOver,
	partAnswer,
	partAnswerBy,
	partsAnswerBy,
	partsAnswerWithLookup,
} from "./answers";
import {
	registrationMintsOwnCaseId,
	rootBasicSubcaseCreates,
} from "./basicCaseSlots";
import type { BlueprintDoc } from "./blueprint";
import {
	type CaseTypeFlow,
	caseEffectLayout,
	type DirectCaseTypes,
	formSelectsSeveralCases,
	joinCaseTypes,
	type RelevantCaseGroup,
	walkCaseTypeFlow,
} from "./caseEffectLayout";
import {
	orderCaseSelections,
	orderSelectionIndex,
} from "./caseSelectionIdentity";
import {
	analyzeCaseOperationTargetOrderUnder,
	type CaseOperationTargetOrder,
	caseConditionByAnswer,
	caseOperationTargetsProvablyDistinct,
	disjointCaseOperationConditions,
	fieldsOutsideRepeats,
	generatedCreate,
	type KnownTarget,
	scalarTextFields,
	targetsOpeningChoice,
} from "./caseTargetOrder";
import { caseOperationLinkTypes } from "./caseTypeFormula";
import {
	copiedIdExpression,
	copiedIdOperand,
	idParts,
	substringBounds,
	wrappedId,
} from "./copiedIdExpression";
import { allocatedCaseKey, entrySelections } from "./entryDatumSupplies";
import { literal as literalValue, term } from "./expression/builders";
import { visitAssignmentOutputs } from "./expression/typeChecker";
import { type Expression, isConditionArm } from "./expression/types";
import { expressionChildren } from "./expression/walk";
import { FUNCTION_REGISTRY } from "./expressionFunctions";
import { formContentUuid, implicitFormSelectionId } from "./formEntryCases";
import { firstModuleListingForm } from "./formMembership";
import {
	type CaseOperation,
	caseOperationProtectsAuthoredKey,
	caseOperationRunsPerSelectedCase,
	type Form,
	type FormLinkDatumName,
	formLinkEntries,
	orderedCaseOperations,
} from "./forms";
import {
	documentScope,
	type LinkScope,
	scopeAnswer,
	scopeAnswerBy,
} from "./linkScope";
import {
	menuWithInheritedCaseSettings,
	routeContainsForm,
} from "./listedForms";
import {
	effectiveCaseSearchConfig,
	isOwnerOnlyCaseSearchConfig,
	moduleShowsFormsInMenuAbove,
} from "./modules";
import { declaresAndroid } from "./platforms";
import { recordFromEntries } from "./records";
import {
	canReturn,
	caseFrames,
	type FrameChoice,
	firstSupplier,
	frameChoices,
	keptCases,
	type ReturnIndex,
	type RouteParts,
} from "./retainedCaseChoices";
import { generatedCaseTypes } from "./saveToCaseActions";
import { searchConditionOf } from "./searchConditions";
import { isDeeplySettled, recordEditOf, recordKeyOf } from "./settled";
import { formSubmissionLayout } from "./submissionLayout";
import type { Uuid } from "./uuid";
import { USERCASE_CASE_TYPE } from "./workerRecordTarget";

function directChoice(op: CaseOperation): boolean {
	return (
		targetsOpeningChoice(op) ||
		(op.placement?.kind === "save-to-case" &&
			op.placement.keepTargetId === true &&
			op.target?.kind === "expression")
	);
}

/** A link can address a case created here or one the worker selected.
 * The changes to that ID before and after the link determine the type
 * on which a subsequent read can find the connection. */
export function linkTypesDependOnLayout(
	operations: readonly CaseOperation[],
): boolean {
	return operations.some((op) => {
		// A lone create cannot change type in another block. Where
		// another block can address it, count it even if it has no links.
		if (!op.links?.length)
			return (
				operations.length > 1 && (op.action === "create" || op.action === "own")
			);
		return (
			operations.length > 1 ||
			op.action === "own" ||
			op.target?.kind === "op" ||
			op.target?.kind === "session" ||
			directChoice(op)
		);
	});
}

/** A menu command does not supply its forms with a selected case. */
const destinations = partAnswer("form link destinations", (form: Form) => {
	// HQ reverses the regular links, then pushes Otherwise on top.
	// On Android that puts the fallback before unconditional links.
	const entries = formLinkEntries(form);
	const fallback = entries.at(-1);
	const ordered =
		fallback?.role === "otherwise"
			? [fallback, ...entries.slice(0, -1)]
			: entries;
	return ordered.flatMap(({ link, role }) => {
		if (link.target.type === "module") return [];
		const condition = "condition" in link ? link.condition : undefined;
		if (condition?.kind === "match-none") return [];
		return [
			{
				target: link.target,
				datums: link.datums,
				otherwise: role === "otherwise",
				link,
			},
		];
	});
});

function hasAutomaticCarry(form: Form): boolean {
	return (
		(form.formLinks !== undefined || form.otherwise?.kind === "link") &&
		destinations(form).some((link) => !link.datums)
	);
}

/** Authored routes, independent of any chain index. A field edit keeps
 * every form summary and an edit to one form keeps all the others. */
const formRoutes = partAnswer("form routes", (form: Form) => {
	const links = destinations(form);
	return {
		links,
		canChange: form.caseOperations?.some(
			(op) =>
				op.action === "create" ||
				op.action === "update" ||
				op.retype ||
				op.retypeExpression,
		),
		usesOtherwise:
			links.some((link) => link.otherwise) ||
			(form.otherwise?.kind === "destination" &&
				form.otherwise.destination === "previous"),
	};
});

const sharedEntries = partAnswer(
	"shared form entries",
	(forms: BlueprintDoc["forms"]) => {
		const shared = new Map<Uuid, Uuid[]>();
		for (const entry of Object.values(forms)) {
			if (!entry.shadowOf) continue;
			const source = entry.shadowOf.form;
			const entries = shared.get(source) ?? [];
			entries.push(entry.uuid);
			shared.set(source, entries);
		}
		return shared;
	},
);

interface Routes {
	readonly incoming: ReadonlyMap<Uuid, readonly Uuid[]>;
	readonly waiting: ReadonlyMap<Uuid, ReadonlySet<Uuid>>;
	readonly returns: ReturnIndex;
	readonly additional: boolean;
}

/** A second round checks only forms with an Otherwise route. */
const otherwiseSources = partAnswer(
	"forms with an Otherwise route",
	(forms: BlueprintDoc["forms"]) =>
		Object.entries(forms).filter(([, form]) => formRoutes(form).usesOtherwise),
);

/** A graph and its return index hold only IDs. Neither the destinations
 * nor the menu and Previous rules read names, purpose text or badges.
 * Compare every other property by identity, including any added later. */
function sameRouteInputs<T extends object>(before: T, after: T) {
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	for (const key of keys) {
		if (key === "name" || key === "purpose" || key === "badge") continue;
		if (
			Object.hasOwn(before, key) !== Object.hasOwn(after, key) ||
			before[key as keyof T] !== after[key as keyof T]
		)
			return false;
	}
	return true;
}

/** A shallow snapshot keeps the rows, never the original dictionary:
 * holding that dictionary would keep its predecessor key alive in turn.
 * Settlement guarantees identical keys in identical order on a small edit. */
function routeRows<T extends object>(name: string) {
	type Rows = Readonly<Record<string, T>>;
	return partsAnswerWithLookup<{ rows: Rows }, Rows>(
		name,
		{ rows: true },
		({ rows }) => ({ rows: recordKeyOf(rows) }),
		({ rows }, kept) => {
			const edit = recordEditOf(rows);
			if (edit) {
				const previous = kept({ rows: edit.previous });
				if (
					previous &&
					edit.changed.every((key) => sameRouteInputs(previous[key], rows[key]))
				)
					return previous;
			}
			return isDeeplySettled(rows)
				? recordFromEntries(Object.entries(rows))
				: rows;
		},
	);
}

const routeForms = routeRows<Form>("route forms");
const routeMenus = routeRows<BlueprintDoc["modules"][Uuid]>("route menus");

/** The only route decision that can depend on a chain index is whether
 * Otherwise can run. Resolve it before building the graph. Two rounds with
 * the same decisions, or a field edit preserving those decisions, share it. */
const entryRoutes = scopeAnswer("case link routes", (scope: LinkScope) => {
	const { doc } = scope;
	const forms = routeForms({ rows: doc.forms });
	const modules = routeMenus({ rows: doc.modules });
	const skipped = new Set<Form>();
	if (declaresAndroid(doc))
		for (const [key, form] of otherwiseSources(doc.forms))
			if (!otherwiseMayRunUnder(scope, form)) skipped.add(forms[key]);
	const { formOrder, moduleOrder, appSettings, caseTypes } = doc;
	return routeGraph(
		{ forms, modules, formOrder, moduleOrder, appSettings, caseTypes },
		skipped,
	);
});

const routeGraph = partsAnswerBy(
	"case route graph",
	{
		forms: true,
		formOrder: true,
		modules: true,
		moduleOrder: true,
		appSettings: true,
		caseTypes: true,
	},
	(skipped: ReadonlySet<Form>) => [...skipped],
	deriveEntryRoutes,
);

function deriveEntryRoutes(
	doc: RouteParts,
	skipped: ReadonlySet<Form>,
): Routes {
	const routes = {
		incoming: new Map<Uuid, Uuid[]>(),
		waiting: new Map<Uuid, Set<Uuid>>(),
		additional: Object.values(doc.modules).some(
			(m) => m.caseListConfig?.additionalCaseTypes?.length,
		),
	};
	function add(groups: Map<Uuid, Uuid[]>, key: Uuid, entry: Uuid) {
		const group = groups.get(key);
		if (group) group.push(entry);
		else groups.set(key, [entry]);
	}
	const android = declaresAndroid(doc);
	const successors = new Map<Uuid, Uuid[]>();
	function waitFor(earlier: Uuid, target: Uuid) {
		const waiting = routes.waiting.get(earlier) ?? new Set<Uuid>();
		if (waiting.has(target)) return false;
		waiting.add(target);
		routes.waiting.set(earlier, waiting);
		return true;
	}
	let canChange = routes.additional;
	for (const entry of Object.values(doc.forms)) {
		if (!android) continue;
		const { links, canChange: changes } = formRoutes(entry);
		if (changes) canChange = true;
		if (!links.length) continue;
		const submitted: Uuid[] = [];
		for (const { target, otherwise } of links) {
			if (otherwise && skipped.has(entry)) continue;
			const id = target.type === "form" ? target.formUuid : entry.uuid;
			add(routes.incoming, id, entry.uuid);
			for (const earlier of submitted) waitFor(earlier, id);
			submitted.push(id);
			add(successors, entry.uuid, id);
		}
	}
	const returns = caseFrames(
		doc,
		android
			? {
					skipped,
					considerAll: canChange || routes.incoming.size > 0,
					linked: new Set(routes.incoming.keys()),
					add: (target, source) => {
						add(routes.incoming, target, source);
						add(successors, source, target);
					},
				}
			: undefined,
	);
	// A nested submission can change a waiting ID even when the set of
	// types normally offered by its list does not change. Keep the reverse
	// dependency for edits. Actual ID matching stays in interveningTypes.
	const pending = new Set(routes.waiting.keys());
	for (const earlier of pending) {
		pending.delete(earlier);
		for (const next of successors.get(earlier) ?? [])
			for (const target of routes.waiting.get(earlier) ?? [])
				if (waitFor(next, target)) pending.add(next);
	}
	return { ...routes, returns };
}

function hasAndroidCarry(doc: BlueprintDoc, entry: Uuid) {
	const form = doc.forms[entry];
	if (!form || !declaresAndroid(doc)) return false;
	const routes = entryRoutes(documentScope(doc));
	return (
		routes.waiting.has(entry) ||
		canReturn(routes.returns, entry) ||
		hasAutomaticCarry(form) ||
		(form.formLinks !== undefined && destinations(form).length > 1)
	);
}

/** Basic browse includes the other types on both platforms. An Advanced
 * manual datum lists just its own type. After standalone Search Android
 * keeps the result. Formplayer replays it against that narrower list. */
function additionalTypes(scope: LinkScope, entry: Uuid) {
	const { doc } = scope;
	let advanced: boolean | undefined;
	return (menu: Uuid) => {
		const source = menuWithInheritedCaseSettings(doc, menu);
		const others = source?.caseListConfig?.additionalCaseTypes;
		if (!source || !others?.length) return [];
		if (advanced === undefined) {
			const owner = firstModuleListingForm(doc.formOrder, entry);
			const module = owner === undefined ? undefined : doc.modules[owner];
			advanced =
				module !== undefined && menuEmittedAdvancedUnder(scope, module.uuid);
		}
		if (!advanced) return others;
		if (
			!declaresAndroid(doc) ||
			moduleShowsFormsInMenuAbove(source) ||
			isOwnerOnlyCaseSearchConfig(source.caseSearchConfig)
		)
			return [];
		const search = effectiveCaseSearchConfig(source);
		return search &&
			!search.formsReadSearch &&
			search.resultRecordTypes !== "primary-only" &&
			search.searchButtonDisplayCondition?.kind !== "match-none" &&
			searchConditionOf(source.caseListConfig)?.kind !== "match-none"
			? others
			: [];
	};
}

type SelectionId = "session" | "waiting" | `selection:${Uuid}`;
type FrameId = SelectionId | Uuid;

/** The original form and each entry that shares its case changes. */
export function caseLinkEntriesOf(doc: BlueprintDoc, form: Uuid) {
	return caseLinkEntriesOfUnder(documentScope(doc), form);
}

/** `caseLinkEntriesOf` under `scope`. */
export function caseLinkEntriesOfUnder(scope: LinkScope, form: Uuid) {
	return [form, ...(sharedEntries(scope.doc.forms).get(form) ?? [])];
}

export function hasCarryingEntry(doc: BlueprintDoc, form: Uuid) {
	return (
		declaresAndroid(doc) &&
		caseLinkEntriesOf(doc, form).some(
			(id) =>
				hasAutomaticCarry(doc.forms[id]) ||
				(hasAndroidCarry(doc, id) &&
					doc.forms[form].caseOperations?.some(
						(op) => op.action !== "own" || op.placement || op.links?.length,
					)),
		)
	);
}

type AliasOrigin = { identity: string; operation: Uuid };

/** If an ID might name the selected case, keep both paths. A later
 * change on that ID replaces an earlier type only on the matching path,
 * and only if its conditions allow it. Mark the assigning operation so a
 * later change can recognize both the ID and its prerequisites. The
 * separator NUL cannot occur in a case type. */
function possibleChange(
	before: ReadonlySet<string>,
	after: ReadonlySet<string>,
	operation: Uuid,
	origins: ReadonlyMap<string, AliasOrigin>,
	maySkip: (prior: Uuid) => boolean,
) {
	const origin = origins.get(operation);
	if (!origin) return joinCaseTypes(before, after);
	const result = new Set<string>();
	for (const type of before) {
		const separator = type.indexOf("\0");
		const prior =
			separator < 0 ? undefined : origins.get(type.slice(0, separator));
		if (
			!prior ||
			prior.identity !== origin.identity ||
			maySkip(prior.operation)
		)
			result.add(type);
	}
	for (const type of after)
		result.add(type.includes("\0") ? type : `${operation}\0${type}`);
	return result;
}

function observedTypes(
	types: ReadonlySet<string>,
	forget?: ReadonlySet<string>,
) {
	const result = new Set<string>();
	for (const type of types) {
		const separator = type.indexOf("\0");
		result.add(
			separator > 0 && (!forget || forget.has(type.slice(0, separator)))
				? type.slice(separator + 1)
				: type,
		);
	}
	return result;
}

interface Allocation {
	readonly operationUuid: Uuid;
	readonly caseType: string;
	readonly own: boolean;
	readonly index: number;
}

/** Only root opens get an ID in the entry. A Basic child gets one even
 * when its creation is disabled. Another block can use that same ID. */
function frameAllocations(
	scope: LinkScope,
	entry: Uuid,
	operations: readonly CaseOperation[],
): readonly Allocation[] {
	const { doc } = scope;
	if (
		!operations.some(
			(op) =>
				generatedCreate(op) &&
				!op.forEach &&
				(op.action !== "own" ||
					doc.forms[formContentUuid(doc, entry)]?.type === "registration"),
		)
	)
		return [];
	const owner = firstModuleListingForm(doc.formOrder, entry);
	const menu = owner === undefined ? undefined : doc.modules[owner];
	if (!menu) return [];
	if (menuEmittedAdvancedUnder(scope, menu.uuid))
		return advancedEntryActionsUnder(scope, entry).opens.flatMap(
			(open, index) => (open.repeat ? [] : [{ ...open, index }]),
		);
	const own = operations.find((op) => op.action === "own");
	const registration =
		own && menu.caseType && registrationMintsOwnCaseId(doc, entry)
			? [
					{
						operationUuid: own.uuid,
						caseType: menu.caseType,
						own: true,
						index: 0,
					},
				]
			: [];
	return [
		...registration,
		...rootBasicSubcaseCreates(doc, entry).map((child) => ({
			...child,
			index: child.index + registration.length,
			own: false,
		})),
	];
}

function frameId(choice: FrameChoice): FrameId {
	return choice.list === undefined ? choice.uuid : `selection:${choice.uuid}`;
}

type Carried = ReadonlyMap<Uuid, ReadonlySet<string>>;

/** Conditions in the source whose expressions need the very links they
 * govern. Until they bind, allow both outcomes. Operation IDs are local
 * to a form. No such assumptions are made about a completed document. */
export interface UnboundCaseConditions {
	readonly groups: ReadonlySet<Uuid>;
	readonly changes?: ReadonlyMap<Uuid, ReadonlySet<Uuid>>;
	readonly retypes?: ReadonlyMap<Uuid, ReadonlySet<Uuid>>;
}

interface Binding {
	from?: FrameId;
	literal?: string;
	guard?: string;
	choice: Uuid;
}

// Even a form with no supplied choices can write a case by its ID.
interface QueuedForm {
	target: Uuid;
	bindings: Binding[];
	otherwise: boolean;
	checked: boolean;
	optional: boolean;
	requiredGuards?: readonly string[];
}

interface Handoff extends Binding {
	opening?: boolean;
	target: Uuid;
	earlier?: QueuedForm[];
}

function namesChoice(name: FormLinkDatumName, choice: FrameChoice) {
	return name.kind === "form-selection"
		? name.selection === choice.uuid
		: name.module === choice.list;
}

/** A link binds a case when its frame is queued. An explicit assignment
 * checks the type then, before any earlier frame has submitted changes.
 * Automatic links consume the destination key, not the matched key. */
function handoffs(
	scope: LinkScope,
	entry: Uuid,
	choices: FrameChoice[],
	allocations: readonly Allocation[],
	returns: ReturnIndex,
) {
	const { doc } = scope;
	const links: Handoff[] = [];
	const queued: QueuedForm[] = [];
	let fallback: QueuedForm | undefined;
	for (const link of destinations(doc.forms[entry])) {
		if (link.otherwise && !otherwiseMayRunUnder(scope, doc.forms[entry]))
			continue;
		const dest = link.target;
		if (
			dest.type === "form" &&
			!routeContainsForm(doc, dest.moduleUuid, dest.formUuid)
		)
			continue;
		const target = dest.type === "form" ? dest.formUuid : entry;
		let unused = choices;
		const supplied: Binding[] = [];
		const guarded = guardedLinkDatumsUnder(scope, entry, link.link);
		const checks: string[] = [];
		for (const choice of frameChoices(scope, target)) {
			let from: FrameId | undefined;
			let literal: string | undefined;
			if (link.datums) {
				const assignment = link.datums.find((d) => namesChoice(d.name, choice));
				if (!assignment) continue;
				const value = copiedIdExpression(assignment.xpath);
				if (
					value?.kind === "term" &&
					value.term.kind === "literal" &&
					typeof value.term.value === "string"
				)
					literal = value.term.value;
				if (value?.kind === "term" && value.term.kind === "session-datum") {
					const ref = value.term.datum;
					if (ref.kind === "form-selection" || ref.kind === "selected-case") {
						const match = choices.find((other) => namesChoice(ref, other));
						if (match) from = frameId(match);
					} else from = allocatedId(value, allocations);
				}
				if (
					guarded.includes(assignment) &&
					(literal !== undefined || from !== undefined)
				)
					checks.push(JSON.stringify([choice.caseType, literal, from]));
			} else {
				const match = unused.find(
					(other) => other.caseType === choice.caseType,
				);
				if (!match) continue;
				unused = unused.filter((other) => other.key !== choice.key);
				from = frameId(match);
			}
			const binding = {
				from,
				literal,
				choice: choice.uuid,
				guard: link.datums ? choice.caseType : undefined,
			};
			supplied.push(binding);
		}
		const checked = formLinkMayNotRunUnder(scope, entry, link.link);
		// Every case check runs at dispatch, before the first destination
		// can change the case. Reaching this form proves the same check
		// passed on earlier links, but says nothing about extra conditions.
		const earlier = queued.flatMap((frame) => {
			if (frame === fallback && checked) return [];
			if (frame.requiredGuards?.every((key) => checks.includes(key)))
				return [{ ...frame, optional: false }];
			return [frame];
		});
		for (const binding of supplied) links.push({ ...binding, target, earlier });
		const condition =
			"condition" in link.link ? link.link.condition : undefined;
		const conditional =
			condition !== undefined && condition.kind !== "match-all";
		const frame = {
			target,
			bindings: supplied,
			otherwise: link.otherwise,
			checked,
			optional: conditional || guarded.length > 0,
			requiredGuards:
				!conditional && checks.length === guarded.length ? checks : undefined,
		};
		queued.push(frame);
		if (link.otherwise) fallback = frame;
	}

	for (const { source, target, choice, opening } of keptCases(
		scope,
		returns,
		entry,
	))
		links.push({ from: frameId(source), target, choice, opening });
	const targets = new Map<Uuid, Handoff[]>();
	for (const link of links) {
		const group = targets.get(link.target) ?? [];
		group.push(link);
		targets.set(link.target, group);
	}
	return { targets, queued };
}

/** Bind a source once, even when it feeds several route components.
 * Unresolved conditions change the transfer of types, never the bindings. */
const sourceBindings = scopeAnswerBy(
	"case link source bindings",
	(entry: Uuid) => entry,
	(scope: LinkScope, entry: Uuid) => {
		const { doc } = scope;
		const routes = entryRoutes(scope);
		const form = doc.forms[entry];
		if (!form || !declaresAndroid(doc)) return;
		const content = formContentUuid(doc, entry);
		const parent = doc.forms[content];
		if (!parent || parent.shadowOf) return;
		const operations = orderedCaseOperations(parent);
		const allocations = frameAllocations(scope, entry, operations);
		// Automatic matching consumes selections before newly allocated IDs,
		// in entry order and under their original declared types.
		const choices = [...frameChoices(scope, entry)];
		for (const { operationUuid, caseType, index } of allocations)
			choices.push({
				uuid: operationUuid,
				caseType,
				key: allocatedCaseKey(caseType, index),
			});
		if (
			!choices.length &&
			!form.formLinks?.length &&
			!routes.waiting.has(entry)
		)
			return;
		const owner = firstModuleListingForm(doc.formOrder, content);
		return {
			...handoffs(scope, entry, choices, allocations, routes.returns),
			choices,
			operations,
			allocations,
			content,
			moduleType:
				owner === undefined ? undefined : doc.modules[owner]?.caseType,
		};
	},
);

/** Authored order is shared by the uncarried start, propagation, and the
 * final link rows. A what-if placement or operation list never enters it. */
const linkOrder = scopeAnswerBy(
	"case link target order",
	(form: Uuid) => form,
	(scope: LinkScope, form: Uuid): Order =>
		analyzeCaseOperationTargetOrderUnder(
			scope,
			form,
			orderedCaseOperations(scope.doc.forms[form]),
		),
);

/** Apply this entry's changes to all possible opening types, or just
 * the type already bound to one particular waiting case. */
function automaticSource(
	scope: LinkScope,
	entry: Uuid,
	unbound?: UnboundCaseConditions,
) {
	const plan = sourceBindings(scope, entry);
	if (!plan) return;
	const { choices, operations, allocations, content, moduleType } = plan;
	const additional = additionalTypes(scope, entry);
	const after = (incoming: Carried, queued?: QueuedChoice) => {
		const final = new Map<FrameId, ReadonlySet<string>>();
		if (queued && queued.choice === undefined)
			final.set("waiting", queued.types);
		for (const choice of choices)
			final.set(
				frameId(choice),
				queued && choice.uuid === queued.choice
					? queued.types
					: choice.list === undefined
						? new Set<string>()
						: new Set([
								choice.caseType,
								...additional(choice.list),
								...(incoming.get(choice.uuid) ?? []),
							]),
			);
		if (!operations.length) return final;
		linkedCaseTypes(
			scope,
			content,
			operations,
			moduleType,
			linkOrder(scope, content),
			{ final, incoming, entryUuid: entry, allocations, queued },
			unbound,
		);
		return final;
	};
	return { ...plan, after };
}

interface QueuedChoice {
	choice?: Uuid;
	literal?: string;
	separate: ReadonlySet<SelectionId>;
	discover?: Set<string | undefined>;
	types: ReadonlySet<string>;
}

type Carry = NonNullable<ReturnType<typeof automaticSource>>;

/** The types that earlier forms can supply before any change in this
 * form runs. A later guard can restore the same final type even when
 * an edit changes which types receive a property write. */
export function automaticCarriedTypes(
	doc: BlueprintDoc,
	entry: Uuid,
	unbound?: UnboundCaseConditions,
): Carried | undefined {
	return automaticCarriedTypesUnder(documentScope(doc), entry, unbound);
}

/** `automaticCarriedTypes` under `scope`. */
export function automaticCarriedTypesUnder(
	scope: LinkScope,
	entry: Uuid,
	unbound?: UnboundCaseConditions,
): Carried | undefined {
	const { doc } = scope;
	if (!declaresAndroid(doc)) return;
	const routes = entryRoutes(scope);
	const carried = routes.incoming.has(entry)
		? carriedTypes(scope, entry, routes, unbound)
		: undefined;
	if (!routes.additional) return carried;
	const additional = additionalTypes(scope, entry);
	let joined: Map<Uuid, ReadonlySet<string>> | undefined;
	for (const row of orderCaseSelections(doc, entry)) {
		if (row.source.kind !== "choose") continue;
		const others = additional(row.source.module);
		if (!others.length) continue;
		joined ??= new Map(carried);
		joined.set(
			row.uuid,
			new Set([row.caseType, ...others, ...(carried?.get(row.uuid) ?? [])]),
		);
	}
	return joined ?? carried;
}

function queuedId(queued: QueuedChoice): SelectionId {
	return queued.choice === undefined ? "waiting" : `selection:${queued.choice}`;
}

function isAllocation(id?: FrameId): id is Uuid {
	return (
		id !== undefined &&
		id !== "waiting" &&
		id !== "session" &&
		!id.startsWith("selection:")
	);
}

type WaitingOrigin = Pick<Binding, "literal" | "from">;

/** Compare assignments at dispatch, before any of the forms can change
 * the case. Even when a different case supplies each choice, a saved
 * update by ID can still reach the case waiting for a later form. */
function waitingAssignments(
	frame: QueuedForm,
	current: WaitingOrigin,
	opening: ReadonlySet<string>,
	submitted: ReadonlyMap<FrameId, ReadonlySet<string>>,
	fresh: boolean,
	distinct?: ReadonlySet<SelectionId>,
) {
	const separate = new Set<SelectionId>();
	const matches: Uuid[] = [];
	let assigned = false;
	for (const { from, literal, guard, choice } of frame.bindings) {
		const same =
			(from !== undefined && from === current.from) ||
			(literal !== undefined && literal === current.literal);
		if (same && guard && !opening.has(guard)) return [];
		const offered = guard ? new Set([guard]) : from && submitted.get(from);
		if (
			!same &&
			((literal !== undefined && current.literal !== literal) ||
				(from !== undefined &&
					(isAllocation(from) || fresh || distinct?.has(from))) ||
				offered?.isDisjointFrom(opening))
		) {
			separate.add(`selection:${choice}`);
			continue;
		}
		matches.push(choice);
		if (same) assigned = true;
	}
	const alternatives: Pick<QueuedChoice, "choice" | "separate">[] = matches.map(
		(choice) => ({ choice, separate }),
	);
	if (!assigned) {
		const others = new Set(separate);
		for (const choice of matches) others.add(`selection:${choice}`);
		alternatives.push({ separate: others });
	}
	return alternatives;
}

/** A nested link can queue several forms above the waiting one. Propagate
 * each form's results to its next sibling before returning to its caller.
 * A cycle revisits a caller only when a new type can reach it. */
function interveningTypes(
	steps: readonly QueuedForm[],
	waiting: WaitingOrigin,
	initial: ReadonlySet<string>,
	final: ReadonlyMap<FrameId, ReadonlySet<string>>,
	source: (entry: Uuid) => Carry | undefined,
) {
	type Follow = () => void;
	interface Path {
		types: Set<string>;
		callers: Set<Follow>;
	}
	const result = new Set<string>();
	const pending = new Set<Follow>();
	const paths = new Map<string, Path>();
	const fresh = isAllocation(waiting.from);
	// Keep one path per literal this queue can address. For a picker,
	// undefined covers all other IDs. A change to visit-1 can never
	// supply a subsequent lookup of visit-2 with its new type.
	const ids = new Set([waiting.literal]);
	const discover = waiting.literal === undefined && !fresh ? ids : undefined;
	const follow = (
		frames: readonly QueuedForm[],
		current: WaitingOrigin,
		opening: ReadonlySet<string>,
		submitted: ReadonlyMap<FrameId, ReadonlySet<string>>,
		distinct?: ReadonlySet<SelectionId>,
	): Path => {
		const path: Path = {
			types: new Set(frames.length ? [] : opening),
			callers: new Set(),
		};
		if (!frames.length || !opening.size) return path;
		const run = () => {
			const reached = new Set(opening);
			const fallback = new Set(frames[0].otherwise ? opening : []);
			for (const frame of frames) {
				for (const { literal } of frame.bindings)
					if (literal !== undefined) discover?.add(literal);
				const alternatives = waitingAssignments(
					frame,
					current,
					opening,
					submitted,
					fresh,
					distinct,
				);
				const via = source(frame.target);
				if (!via || !alternatives.length) continue;
				// Otherwise can precede an unconditional destination, but
				// never one whose own condition or case check succeeded.
				const groups = frame.otherwise
					? [fallback]
					: frame.checked
						? [reached]
						: [reached, fallback];
				for (const group of groups) {
					const arrived = [...group];
					// Earlier types survive only on paths that can skip this
					// destination or whose update leaves the record alone.
					if (!frame.optional) group.clear();
					for (const { choice, separate } of alternatives) {
						for (const type of arrived) {
							const key = JSON.stringify([
								frame.target,
								choice,
								current.literal,
								[...separate],
								type,
							]);
							let next = paths.get(key);
							if (!next) {
								const record = {
									choice,
									separate,
									literal: current.literal,
									discover,
									types: new Set([type]),
								};
								const saved = via.after(new Map(), record);
								const id = queuedId(record);
								next = follow(
									via.queued,
									{ from: id, literal: current.literal },
									saved.get(id) ?? new Set(),
									saved,
									separate,
								);
								paths.set(key, next);
							}
							next.callers.add(run);
							for (const changed of next.types) group.add(changed);
						}
					}
				}
			}
			const before = path.types.size;
			for (const type of reached) path.types.add(type);
			for (const type of fallback) path.types.add(type);
			if (path.types.size !== before)
				for (const caller of path.callers) pending.add(caller);
		};
		pending.add(run);
		return path;
	};
	for (const literal of ids) {
		const path = follow(steps, { from: waiting.from, literal }, initial, final);
		for (const run of pending) {
			pending.delete(run);
			run();
		}
		for (const type of path.types) result.add(type);
	}
	return result;
}

/** The types earlier forms carry into `entry`'s choices. An unresolved
 * group in the source can change which type Android passes on, so only a
 * walk with no `unbound` conditions is a function of the scope alone,
 * and only it is an answer (`carriedAt`). */
function carriedTypes(
	scope: LinkScope,
	entry: Uuid,
	routes: Routes,
	unbound?: UnboundCaseConditions,
): Carried {
	return unbound
		? walkCarriedTypes(scope, entry, routes, unbound)
		: carriedAt(scope, entry);
}

interface PartVisit {
	readonly entry: Uuid;
	readonly sources: readonly Uuid[];
	next: number;
}

/** The app's routes (`Routes.incoming`) in parts that carry into each
 * other one way only: two entries share a part exactly where each reaches
 * the other along routes, so no part takes types from a part it carries
 * into. Each entry a route reaches or leaves points to the same array
 * as every other member of its part. One Tarjan walk per route graph. */
const linkParts = answerOver(
	"case link parts",
	({ incoming }: Routes): ReadonlyMap<Uuid, readonly Uuid[]> => {
		const partOf = new Map<Uuid, Uuid[]>();
		const order = new Map<Uuid, number>();
		const low = new Map<Uuid, number>();
		const open: Uuid[] = [];
		const onOpen = new Set<Uuid>();
		const visits: PartVisit[] = [];
		const visit = (entry: Uuid) => {
			low.set(entry, order.size);
			order.set(entry, order.size);
			open.push(entry);
			onOpen.add(entry);
			visits.push({ entry, sources: incoming.get(entry) ?? [], next: 0 });
		};
		const lower = (entry: Uuid, to: number) => {
			if (to < (low.get(entry) ?? to)) low.set(entry, to);
		};
		for (const start of incoming.keys()) {
			if (order.has(start)) continue;
			visit(start);
			while (visits.length) {
				const top = visits[visits.length - 1];
				if (top.next < top.sources.length) {
					const source = top.sources[top.next++];
					const seen = order.get(source);
					if (seen === undefined) visit(source);
					else if (onOpen.has(source)) lower(top.entry, seen);
					continue;
				}
				visits.pop();
				const reached = low.get(top.entry) ?? 0;
				if (visits.length) lower(visits[visits.length - 1].entry, reached);
				if (reached !== order.get(top.entry)) continue;
				const members: Uuid[] = [];
				for (let member = open.pop(); member !== undefined; ) {
					onOpen.delete(member);
					members.push(member);
					partOf.set(member, members);
					member = member === top.entry ? undefined : open.pop();
				}
			}
		}
		return partOf;
	},
);

/** Each part is a strongly connected component of the route graph.
 * Links can fail to bind a choice, so start from every member, including
 * ones a walk along bound links from the first member would miss. The
 * worklist only adds types. Sources in other parts already have their
 * settled inputs, and no other part can take inputs back from this one. */
function carriedAt(scope: LinkScope, entry: Uuid): Carried {
	const part = linkParts(entryRoutes(scope)).get(entry);
	return (part && carriedInPart(scope, part).get(entry)) ?? new Map();
}

const carriedInPart = scopeAnswerBy(
	"carried case types by route component",
	(part: readonly Uuid[]) => [part],
	(scope: LinkScope, part: readonly Uuid[]): ReadonlyMap<Uuid, Carried> => {
		const routes = entryRoutes(scope);
		const members = new Set(part);
		const carries = new Map<Uuid, Carry | undefined>();
		const carryOf = (at: Uuid) => {
			if (!carries.has(at)) carries.set(at, automaticSource(scope, at));
			return carries.get(at);
		};
		const outgoing = new Map<Uuid, Handoff[]>();
		const settled = new Map<Uuid, Carried>();
		for (const target of part)
			for (const source of bindRoutesInto(target, routes, carryOf, outgoing))
				if (!members.has(source) && !settled.has(source))
					settled.set(source, carriedAt(scope, source));
		return propagateCarriedTypes(scope, routes, outgoing, carryOf, settled);
	},
);

/** Adds to `outgoing` every link a source's carry binds into `target`,
 * and returns the sources that bind one. */
function bindRoutesInto(
	target: Uuid,
	routes: Routes,
	carryOf: (entry: Uuid) => Carry | undefined,
	outgoing: Map<Uuid, Handoff[]>,
): Uuid[] {
	const bound: Uuid[] = [];
	for (const source of new Set(routes.incoming.get(target))) {
		const carry = carryOf(source);
		if (!carry) continue;
		const bindings = carry.targets.get(target);
		if (!bindings) continue;
		const links = outgoing.get(source) ?? [];
		links.push(...bindings);
		outgoing.set(source, links);
		bound.push(source);
	}
	return bound;
}

/** Find sources first, then propagate submitted types forward until
 * no new opening type reaches any choice in this part of the app. The walk
 * for a group still unbound (`unbound`). */
function walkCarriedTypes(
	scope: LinkScope,
	entry: Uuid,
	routes: Routes,
	unbound: UnboundCaseConditions,
): Carried {
	const carries = new Map<Uuid, Carry | undefined>();
	const carryOf = (at: Uuid) => {
		if (!carries.has(at)) carries.set(at, automaticSource(scope, at, unbound));
		return carries.get(at);
	};
	const outgoing = new Map<Uuid, Handoff[]>();
	const entries = new Set([entry]);
	for (const target of entries)
		for (const source of bindRoutesInto(target, routes, carryOf, outgoing))
			entries.add(source);
	return (
		propagateCarriedTypes(scope, routes, outgoing, carryOf, new Map()).get(
			entry,
		) ?? new Map<Uuid, Set<string>>()
	);
}

/** Propagates submitted types along `outgoing` until no new opening type
 * reaches any choice. A source in `settled` passes on what reaches it there
 * and takes nothing more; every other source takes what this propagation
 * delivers to it. Returns the types delivered to each target. */
function propagateCarriedTypes(
	scope: LinkScope,
	routes: Routes,
	outgoing: ReadonlyMap<Uuid, readonly Handoff[]>,
	carryOf: (entry: Uuid) => Carry | undefined,
	settled: ReadonlyMap<Uuid, Carried>,
): Map<Uuid, Map<Uuid, Set<string>>> {
	const incoming = new Map<Uuid, Map<Uuid, Set<string>>>();
	const pending = new Set([...outgoing.keys()].reverse());
	for (const source of pending) {
		pending.delete(source);
		const carry = carryOf(source);
		if (!carry) continue;
		const reaching: Carried =
			settled.get(source) ?? incoming.get(source) ?? new Map();
		const final = carry.after(reaching);
		for (const {
			from,
			target,
			choice,
			guard,
			earlier,
			literal,
			opening,
		} of outgoing.get(source) ?? []) {
			const root = opening
				? carry.choices.find((row) => frameId(row) === from)
				: undefined;
			const delivered = new Set(
				root?.list
					? [
							...(source === firstSupplier(routes.returns)
								? [root.caseType, ...additionalTypes(scope, source)(root.list)]
								: []),
							...(reaching.get(root.uuid) ?? []),
						]
					: guard
						? [guard]
						: from === undefined
							? []
							: final.get(from),
			);
			const reached = earlier?.length
				? interveningTypes(
						earlier,
						{ literal, from },
						delivered,
						final,
						carryOf,
					)
				: delivered;
			const inputs = incoming.get(target) ?? new Map<Uuid, Set<string>>();
			const types = inputs.get(choice) ?? new Set<string>();
			const before = types.size;
			for (const type of reached) types.add(type);
			if (types.size === before) continue;
			inputs.set(choice, types);
			incoming.set(target, inputs);
			if (outgoing.has(target) && !settled.has(target)) pending.add(target);
		}
	}
	return incoming;
}

/** The one XForm always reads its original selection IDs. An entry can
 * replace any one of them with a calculation that reads an earlier ID.
 * A calculation with several outputs can address any of those records.
 * null means an arbitrary restored ID, checked for existence alone. */
type Origins = ReadonlySet<SelectionId> | null;

/** A bare answer names the same case wherever its supplying row is in
 * scope. A wildcard can miss an answer change, and a filter or a formula
 * can return a different value at each use. */
function caseAddresses(doc: BlueprintDoc, formUuid: Uuid) {
	let parents: ReadonlyMap<Uuid, Uuid> | undefined;
	const answerScope = (answer: Uuid) => {
		parents ??= formSubmissionLayout(doc, formUuid).parents;
		let row = parents.get(answer);
		while (row && row !== formUuid && doc.fields[row]?.kind !== "repeat")
			row = parents.get(row);
		return row;
	};
	const address = (value: Expression, repeat?: Uuid) => {
		if (value.kind !== "term") return;
		const term = value.term;
		if (term.kind === "literal" && typeof term.value === "string" && term.value)
			return { identity: `literal:${term.value}`, scope: formUuid };
		if (term.kind !== "field" || term.role || term.filters || term.rootWildcard)
			return;
		const scope = answerScope(term.uuid);
		if (!scope) return;
		if (scope !== formUuid) {
			let row = repeat;
			while (row && row !== scope) row = parents?.get(row);
			if (!row) return;
		}
		return { identity: `field:${term.uuid}`, scope };
	};
	return { address, answerScope };
}

/** Match an unwrapped ID to the operation that allocated it. */
function allocatedId(
	value: Expression,
	allocations: readonly Allocation[],
): Uuid | undefined {
	if (value.kind === "id-of") return value.opUuid;
	if (value.kind !== "term" || value.term.kind !== "session-datum") return;
	const ref = value.term.datum;
	if (ref.kind === "new-case")
		return allocations.find((open) => open.own)?.operationUuid;
	if (ref.kind !== "new-child-case") return;
	return allocations.find(
		(open) =>
			!open.own &&
			open.caseType === ref.caseType &&
			(!ref.operation || open.operationUuid === ref.operation),
	)?.operationUuid;
}

/** A root create takes its ID while starting answers are still running.
 * An update, close or repeated create reads the settled calculation. */
function allocatedIdSources(
	doc: BlueprintDoc,
	formUuid: Uuid,
	allocations: readonly Allocation[],
	pendingGroups?: ReadonlySet<Uuid>,
) {
	const capturesOnOpen = (op: CaseOperation) =>
		op.action === "create" &&
		!op.forEach &&
		!(
			caseOperationRunsPerSelectedCase(op) &&
			formSelectsSeveralCases(doc, formUuid)
		);
	const suppliedBy = (node: Expression) => allocatedId(node, allocations);
	// Core reads a skipped answer as empty. Relevance follows the submitted
	// value's ancestors. Outside a repeat even its only row can be absent.
	let parents: ReadonlyMap<Uuid, Uuid> | undefined;
	const mayBeAbsent = (answer: Uuid, context?: Uuid) => {
		parents ??= formSubmissionLayout(doc, formUuid).parents;
		let at: Uuid | undefined = answer;
		let row = context;
		while (at && at !== formUuid) {
			const field = doc.fields[at];
			if (!field || pendingGroups?.has(at)) return true;
			if (
				"relevant" in field &&
				field.relevant &&
				field.relevant.kind !== "match-all"
			)
				return true;
			if (field.kind === "repeat") {
				while (row && row !== at) row = parents.get(row);
				if (!row) return true;
			}
			at = parents.get(at);
		}
		return at !== formUuid;
	};
	const copiedCreateId = (op: CaseOperation, value: Expression) => {
		let copy = copiedIdExpression(value);
		let context = op.forEach?.repeat;
		let visited: Set<Uuid> | undefined;
		while (copy?.kind === "term" && copy.term.kind === "field") {
			const { uuid, role, filters, rootWildcard } = copy.term;
			const field = doc.fields[uuid];
			// A starting answer can be replaced. Only an unchanged text
			// calculation proves a second address is the same case.
			if (
				capturesOnOpen(op) ||
				role ||
				filters ||
				rootWildcard ||
				field?.kind !== "hidden" ||
				mayBeAbsent(uuid, context) ||
				(field.answerType &&
					field.answerType !== "text" &&
					field.answerType !== "untyped") ||
				!field.calculate ||
				visited?.has(uuid)
			)
				return;
			visited ??= new Set();
			visited.add(uuid);
			context = uuid;
			copy = copiedIdExpression(field.calculate);
		}
		return copy && suppliedBy(copy);
	};
	return {
		fields: doc.fields,
		capturesOnOpen,
		suppliedBy,
		mayBeAbsent,
		copiedCreateId,
	};
}

// Nested entries can read one choice through their own menu or the
// containing menu. Match the entry's references before following any
// calculated choice. A shared form body uses its original menu aliases.
function menuAliases(doc: BlueprintDoc, form: Uuid) {
	const owner = firstModuleListingForm(doc.formOrder, form);
	const menu = owner === undefined ? undefined : doc.modules[owner];
	if (!menu?.parentModuleUuid) return;
	const aliases = new Map<Uuid, Uuid[]>();
	for (const row of entrySelections(doc, {
		kind: "form",
		module: menu.uuid,
		form,
	})) {
		const choice = row.refs.find((ref) => ref.kind === "form-selection");
		const names = row.refs.flatMap((ref) =>
			ref.kind === "selected-case" && ref.module !== row.module
				? [ref.module]
				: [],
		);
		if (names.length)
			aliases.set(
				choice?.selection ?? implicitFormSelectionId(form, row.module),
				names,
			);
	}
	return aliases;
}

function openingChoices(
	scope: LinkScope,
	formUuid: Uuid,
	moduleType: string | undefined,
	operations: readonly CaseOperation[],
	entry: Uuid,
	incoming?: Carried,
	unbound?: UnboundCaseConditions,
	allocated = allocatedIdSources(
		scope.doc,
		formUuid,
		frameAllocations(scope, entry, operations),
		unbound?.groups,
	),
	carriedChoices?: readonly Uuid[],
	queued?: QueuedChoice,
) {
	const { doc } = scope;
	const targets = new Map<Uuid, SelectionId>();
	const types = new Map<SelectionId, ReadonlySet<string>>();
	const identities = new Map<SelectionId, KnownTarget>();
	if (queued) {
		const id = queuedId(queued);
		if (id === "waiting") types.set(id, queued.types);
		if (queued.literal !== undefined)
			identities.set(id, {
				kind: "expression",
				expr: term(literalValue(queued.literal)),
			});
	}
	const keyed = new Map<Uuid, CaseOperation>();
	const selected = new Map<Uuid, SelectionId>();
	const menus = new Map<Uuid, SelectionId>();
	const { address, answerScope } = caseAddresses(doc, formUuid);
	const directIds = new Map<string, SelectionId>();
	const carried = incoming ?? automaticCarriedTypesUnder(scope, entry, unbound);
	const carriedIds = carriedChoices?.length
		? new Set(carriedChoices.map<SelectionId>((uuid) => `selection:${uuid}`))
		: undefined;
	const otherTypes = additionalTypes(scope, entry);
	let worker: SelectionId | undefined;
	let session: SelectionId | undefined;
	let anyType: Set<string> | undefined;
	const choiceText = new Map<SelectionId, IdText>();
	const workerId = (uuid: Uuid) => {
		if (!worker) {
			worker = `selection:${uuid}`;
			types.set(worker, new Set([USERCASE_CASE_TYPE]));
			choiceText.set(worker, wholeIdText(uuid));
		}
		return worker;
	};
	const choiceId = (value: Expression, inForm: boolean) => {
		if (value.kind !== "term") return;
		const term = value.term;
		let id: SelectionId | undefined;
		if (term.kind === "session-datum") {
			const ref = term.datum;
			if (ref.kind === "form-selection") id = selected.get(ref.selection);
			if (ref.kind === "selected-case") id = menus.get(ref.module);
			// The implicit menu chain omits its generated worker load.
			if (
				ref.kind === "worker-record" ||
				(ref.kind === "form-selection" && !id)
			) {
				const uuid = implicitFormSelectionId(formUuid, "worker-record");
				if (ref.kind === "worker-record" || ref.selection === uuid)
					id = workerId(uuid);
			}
		} else if (
			inForm &&
			(term.kind === "selected-case-row-id" ||
				(term.kind === "form-case" &&
					term.property === "case_id" &&
					term.caseType === moduleType) ||
				(term.kind === "prop" &&
					term.property === "case_id" &&
					!term.listedCase &&
					(term.caseType ?? moduleType) === moduleType &&
					(!term.via || term.via.kind === "self")))
		)
			id = session;
		return id;
	};
	const wrappedChoices = new Map<
		SelectionId,
		{ prefix: number; suffix: number; source: SelectionId }
	>();
	for (const uuid of carriedChoices ?? [])
		choiceText.set(`selection:${uuid}`, wholeIdText(uuid));
	const calculate = (value: Expression, inForm: boolean) => {
		const ids = new Set<SelectionId>();
		let open = false;
		const collect = (expression: Expression): void =>
			visitAssignmentOutputs(
				expression,
				[],
				(output) => {
					const copy = copiedIdOperand(output);
					if (copy) return collect(copy);
					const bounds = substringBounds(output);
					if (bounds) {
						const id = choiceId(bounds.text, inForm);
						const previous = id && wrappedChoices.get(id);
						if (
							previous &&
							previous.prefix === bounds.prefix &&
							previous.suffix === bounds.suffix
						) {
							ids.add(previous.source);
							return;
						}
					}
					if (output.kind === "concat") {
						const parts = idParts(output);
						if (!parts.length) return;
						if (parts.length === 1) return collect(parts[0]);
					}
					// A blank ID fails entry or submission, so this branch
					// cannot give the connection another owner.
					if (
						output.kind === "term" &&
						output.term.kind === "literal" &&
						(output.term.value === "" || output.term.value === null)
					)
						return;
					const id = choiceId(output, inForm);
					if (id === undefined) open = true;
					else ids.add(id);
				},
				"reachable",
			);
		collect(value);
		// A calculation can recover an ID that another choice embedded
		// in longer text. Apply the same rules as for a generated ID.
		const text =
			open || choiceText.size
				? calculatedIdText(value, (node) => {
						const origin = choiceId(node, inForm);
						return origin && (choiceText.get(origin) ?? independentChoice);
					})
				: undefined;
		return { ids, open, text };
	};
	const bind = (
		id: SelectionId,
		calculation: ReturnType<typeof calculate> | null,
		identity?: KnownTarget,
		repeat?: Uuid,
	) => {
		const ids = calculation?.ids;
		const open = calculation?.open ?? true;
		if (!open && ids?.size === 1) return [...ids][0];
		if (identity?.kind === "expression") {
			const key = address(identity.expr, repeat);
			if (key) {
				const earlier = directIds.get(key.identity);
				if (earlier) return earlier;
				directIds.set(key.identity, id);
			}
		}
		if (calculation?.text) {
			choiceText.set(id, calculation.text);
			// A transform may return an earlier ID without always doing so.
			// Add its possible types only after checking for an exact copy.
			for (const uuid of calculation.text.matches) {
				const source: SelectionId = `selection:${uuid}`;
				calculation.ids.add(source);
				if (carriedIds?.has(source)) carriedIds.add(id);
			}
		}
		if (identity) identities.set(id, identity);
		if (open) {
			anyType ??= new Set([
				...(doc.caseTypes ?? []).map((type) => type.name),
				...Object.values(doc.modules).flatMap((menu) =>
					menu.caseType ? [menu.caseType] : [],
				),
			]);
			if (!ids?.size) {
				types.set(id, anyType);
				return id;
			}
		}
		// A fallback ID can reach the catalog, while another branch can
		// supply a worker record even when no menu lists workers.
		const possible = new Set(open ? anyType : undefined);
		for (const source of ids ?? [])
			for (const type of types.get(source) ?? []) possible.add(type);
		types.set(id, possible);
		return id;
	};
	const aliases = menuAliases(doc, entry);
	for (const row of orderCaseSelections(doc, entry)) {
		const source = row.source;
		let id: SelectionId = `selection:${row.uuid}`;
		if (source.kind === "choose") {
			menus.set(source.module, id);
			for (const alias of aliases?.get(row.uuid) ?? []) menus.set(alias, id);
			types.set(
				id,
				queued && row.uuid === queued.choice
					? queued.types
					: new Set([
							row.caseType,
							...otherTypes(source.module),
							...(carried?.get(row.uuid) ?? []),
						]),
			);
		} else if (source.kind === "worker-record") {
			id = workerId(row.uuid);
		} else if (source.kind === "expression") {
			id = bind(id, calculate(source.value, false), {
				kind: "expression",
				expr: source.value,
			});
			if (source.value.kind === "concat") {
				const inner = wrappedId(source.value);
				const original = inner && choiceId(inner.middle, false);
				if (inner && original && (inner.prefix || inner.suffix))
					wrappedChoices.set(id, {
						prefix: inner.prefix,
						suffix: inner.suffix,
						source: original,
					});
			}
		} else id = bind(id, null);
		selected.set(row.uuid, id);
	}
	// A menu reference in the shared questions names the parent's choice,
	// even when the entry used another list to supply it.
	const original = orderCaseSelections(doc, formUuid);
	const originalAliases =
		entry === formUuid ? aliases : menuAliases(doc, formUuid);
	menus.clear();
	for (const row of original) {
		const id = selected.get(row.uuid);
		if (!id || row.source.kind !== "choose") continue;
		menus.set(row.source.module, id);
		for (const alias of originalAliases?.get(row.uuid) ?? [])
			menus.set(alias, id);
	}
	const own = orderSelectionIndex(doc, formUuid, { kind: "session" });
	if (own !== undefined) session = selected.get(original[own].uuid);
	else if (entry === formUuid && moduleType !== undefined) {
		const owner = firstModuleListingForm(doc.formOrder, formUuid);
		const menu = owner === undefined ? undefined : doc.modules[owner];
		session = "session";
		types.set(
			session,
			new Set([moduleType, ...(menu ? otherTypes(menu.uuid) : [])]),
		);
	}
	const lookups = new Map<Uuid, Origins>();
	const lookupIds = new Map<Uuid, SelectionId>();
	const supplied = new Map<Uuid, SelectionId>();
	const created = new Map<SelectionId, CaseOperation>();
	const captured = new Map<Uuid, SelectionId>();
	const createId = (op: CaseOperation, value: Expression | undefined) => {
		const id: SelectionId = `selection:${op.uuid}`;
		if (!value) {
			keyed.set(op.uuid, op);
			return bind(id, null, { kind: "op", opUuid: op.uuid });
		}
		const copied = allocated.copiedCreateId(op, value);
		if (copied) return supplied.get(copied);
		// A root create captures the answer when the form opens. Later
		// changes through that create use its captured ID, but reading the
		// question again can give a different ID. Both kinds of repeat
		// calculate the create's ID from the live answer instead.
		if (
			value.kind === "term" &&
			value.term.kind === "field" &&
			allocated.capturesOnOpen(op)
		) {
			// A Text default runs once. Case Management assignments follow
			// every authored create, so all successful captures of this
			// answer agree. A Hidden Value can recalculate between them.
			const field = value.term.uuid;
			if (doc.fields[field]?.kind === "text" && address(value)) {
				const earlier = captured.get(field);
				if (earlier) return earlier;
				captured.set(field, id);
			}
			return bind(id, null);
		}
		return bind(
			id,
			calculate(value, true),
			{ kind: "expression", expr: value },
			op.forEach?.repeat,
		);
	};
	for (const op of operations) {
		if (op.action === "own" || op.target?.kind === "session") {
			if (session && doc.forms[formUuid].type !== "registration")
				targets.set(op.uuid, session);
		} else if (op.target?.kind === "new" && !generatedCreate(op)) {
			// A supplied ID or a retry with the same authored key can
			// overwrite an existing case. Later changes through the create
			// retain the ID that the create supplied.
			const id = createId(op, op.target.expr);
			if (id !== undefined) {
				supplied.set(op.uuid, id);
				if (id === `selection:${op.uuid}`) created.set(id, op);
			}
		} else if (op.target?.kind === "expression") {
			const calculation = calculate(op.target.expr, true);
			if (directChoice(op)) {
				const copied = allocated.copiedCreateId(op, op.target.expr);
				if (copied) {
					const captured = supplied.get(copied);
					if (captured) targets.set(op.uuid, captured);
					continue;
				}
				targets.set(
					op.uuid,
					bind(
						`selection:${op.uuid}`,
						calculation,
						op.target,
						op.forEach?.repeat,
					),
				);
			} else {
				// The filter reads the opening snapshot. The ID still
				// follows later changes. Intern a stable key just as for a
				// direct write and track a calculation's possible aliases.
				lookups.set(op.uuid, calculation.open ? null : calculation.ids);
				lookupIds.set(
					op.uuid,
					bind(
						`selection:${op.uuid}`,
						calculation,
						op.target,
						op.forEach?.repeat,
					),
				);
			}
		}
	}
	const choice = (op: CaseOperation) =>
		op.target?.kind === "op"
			? supplied.get(op.target.opUuid)
			: (supplied.get(op.uuid) ??
				targets.get(op.uuid) ??
				lookupIds.get(op.uuid));
	return {
		targets,
		carriedIds,
		types,
		choice,
		lookups,
		lookupIds,
		selected,
		identities,
		queued,
		keyed,
		created,
		allocated,
		address,
		answerScope,
	};
}

/** Opening choices for a directly addressed case, before any change
 * executes. Even a single calculated choice can differ from its label.
 * Check one entry for a finding, or all entries for the app's links.
 * The gate supplies planned operations before the first publish. */
export function caseEntryTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	entryUuid?: Uuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid],
	),
): ReadonlyMap<Uuid, ReadonlySet<string>> {
	const scope = documentScope(doc);
	const menu = firstModuleListingForm(doc.formOrder, formUuid);
	const moduleType =
		menu === undefined ? undefined : doc.modules[menu]?.caseType;
	const result = new Map<Uuid, Set<string>>();
	const entries =
		entryUuid === undefined
			? caseLinkEntriesOfUnder(scope, formUuid)
			: [entryUuid];
	for (const entry of entries) {
		const { targets, types } = openingChoices(
			scope,
			formUuid,
			moduleType,
			operations,
			entry,
		);
		for (const [uuid, target] of targets) {
			const choices = result.get(uuid) ?? new Set<string>();
			for (const type of types.get(target) ?? []) choices.add(type);
			result.set(uuid, choices);
		}
	}
	return result;
}

type Order = Pick<
	CaseOperationTargetOrder,
	"directTargetTypes" | "typeChangesMet" | "guards" | "expressionSnapshotTypes"
>;

/** A calculation can copy an ID, keep only part of it, or embed it in
 * a longer string. A later calculation can recover any of those sources.
 * Concatenation alone cannot shorten a complete ID. */
interface IdText {
	readonly sources: ReadonlySet<Uuid>;
	readonly matches: ReadonlySet<Uuid>;
	readonly fragments: ReadonlySet<Uuid>;
	readonly nonempty: boolean;
	readonly containsWhole: boolean;
}

const independentChoice: IdText = {
	sources: new Set(),
	matches: new Set(),
	fragments: new Set(),
	nonempty: true,
	containsWhole: false,
};

function wholeIdText(id: Uuid): IdText {
	const source = new Set([id]);
	return {
		sources: source,
		matches: source,
		fragments: new Set(),
		nonempty: true,
		containsWhole: true,
	};
}

function calculatedIdText(
	value: Expression,
	sourceOf: (node: Expression) => IdText | undefined,
): IdText {
	const sources = new Set<Uuid>();
	const matches = new Set<Uuid>();
	const fragments = new Set<Uuid>();
	let nonempty = true;
	let containsWhole = true;
	visitAssignmentOutputs(
		value,
		[],
		(output) => {
			if (output.kind === "concat") {
				const parts = idParts(output).map((part) =>
					calculatedIdText(part, sourceOf),
				);
				const required = parts.filter((part) => part.nonempty).length;
				const whole = parts.some((part) => part.containsWhole);
				if (!required) nonempty = false;
				if (!whole) containsWhole = false;
				for (const part of parts) {
					for (const id of part.sources) sources.add(id);
					// A whole ID matches only if all other parts can be empty.
					if (required === (part.nonempty ? 1 : 0))
						for (const id of part.matches) matches.add(id);
					// A fragment could reconstruct the ID together with other
					// text, unless a whole ID already takes up all the space.
					if (!whole)
						for (const id of part.fragments) {
							fragments.add(id);
							matches.add(id);
						}
				}
				return;
			}
			const operand = copiedIdOperand(output);
			const copy = operand
				? calculatedIdText(operand, sourceOf)
				: sourceOf(output);
			if (copy) {
				for (const id of copy.sources) sources.add(id);
				for (const id of copy.matches) matches.add(id);
				for (const id of copy.fragments) fragments.add(id);
				if (!copy.nonempty) nonempty = false;
				if (!copy.containsWhole) containsWhole = false;
				return;
			}
			containsWhole = false;
			if (
				output.kind === "term" &&
				output.term.kind === "literal" &&
				output.term.value !== "" &&
				output.term.value !== null
			)
				return;
			nonempty = false;
			// A scalar transform such as substr can return a partial ID or
			// remove the prefix an earlier create added to it.
			const transformed = (text: IdText | undefined) => {
				for (const id of text?.sources ?? []) {
					sources.add(id);
					fragments.add(id);
					matches.add(id);
				}
			};
			// Recurse through returned values. A condition, an unreachable
			// fallback or a character position supplies no ID text.
			if (isConditionArm(output)) return;
			if (output.kind === "call") {
				const result = FUNCTION_REGISTRY.get(output.fn)?.returnType;
				// An existing case can be called "42". Even a numeric
				// conversion can yield its original ID when read as text.
				if (result === "boolean") return;
				if (
					output.fn === "substr" ||
					output.fn === "selected-at" ||
					output.fn === "substring-before" ||
					output.fn === "substring-after"
				) {
					const text = output.args[0];
					if (text) transformed(calculatedIdText(text, sourceOf));
					return;
				}
			}
			for (const child of expressionChildren(output))
				if (
					child.kind === "expression" &&
					child.role.kind !== "form-step-filter" &&
					child.role.slot !== "where"
				)
					transformed(calculatedIdText(child.value, sourceOf));
		},
		"reachable",
	);
	return { sources, matches, fragments, nonempty, containsWhole };
}

/** A create or another raw ID can choose an earlier generated ID on just one branch.
 * Only a returned ID can identify that fresh case. A test of the ID
 * in a condition, for example, gives no other create access to it. */
function generatedIdAlternatives(
	operations: readonly CaseOperation[],
	choice: ReturnType<typeof openingChoices>["choice"],
	freshIds: ReadonlyMap<Uuid, Uuid>,
	{
		fields,
		capturesOnOpen,
		suppliedBy,
		mayBeAbsent,
	}: ReturnType<typeof allocatedIdSources>,
) {
	const created = new Map<Uuid, IdText>();
	for (const [op, id] of freshIds) created.set(op, wholeIdText(id));
	const alternatives = new Map<Uuid | SelectionId, Set<Uuid | SelectionId>>();
	if (!freshIds.size) return alternatives;
	// Starting answers can see earlier assignments before calculations
	// settle. At submission a calculation supersedes its starting answer.
	const starting = new Map<Uuid, IdText | undefined>();
	const settled = new Map<Uuid, IdText | undefined>();
	const sourceOf = (
		node: Expression,
		opening: boolean,
		context?: Uuid,
	): IdText | undefined => {
		const supplied = suppliedBy(node);
		if (supplied !== undefined) return created.get(supplied);
		if (node.kind !== "term" || node.term.kind !== "field" || node.term.role)
			return;
		const { uuid, filters, rootWildcard } = node.term;
		const text = answerText(uuid, opening);
		return text && (filters || rootWildcard || mayBeAbsent(uuid, context))
			? { ...text, nonempty: false, containsWhole: false }
			: text;
	};
	function answerText(uuid: Uuid, opening: boolean): IdText | undefined {
		const field = fields[uuid];
		if (!field) return;
		const cache = opening ? starting : settled;
		if (cache.has(uuid)) return cache.get(uuid);
		// A starting answer can read itself or an answer not yet assigned.
		cache.set(uuid, undefined);
		const calc = field.kind === "hidden" && field.calculate;
		const initial =
			(opening || !calc) && "default_value" in field && field.default_value;
		let text = calc
			? calculatedIdText(calc, (part) => sourceOf(part, opening, uuid))
			: undefined;
		if (initial) {
			const seed = calculatedIdText(initial, (part) =>
				sourceOf(part, true, uuid),
			);
			text = text
				? {
						sources: text.sources.union(seed.sources),
						matches: text.matches.union(seed.matches),
						fragments: text.fragments.union(seed.fragments),
						nonempty: false,
						containsWhole: false,
					}
				: seed;
		}
		// An editable answer can disappear from a concatenation.
		if (text && (opening || !calc))
			text = { ...text, nonempty: false, containsWhole: false };
		cache.set(uuid, text);
		return text;
	}
	const add = (id: Uuid | SelectionId, other: Uuid | SelectionId) => {
		const ids = alternatives.get(id) ?? new Set<Uuid | SelectionId>();
		ids.add(other);
		alternatives.set(id, ids);
	};
	for (const op of operations) {
		if (
			(op.target?.kind !== "new" &&
				!(op.target?.kind === "expression" && directChoice(op))) ||
			!op.target.expr
		)
			continue;
		const id = choice(op);
		if (id === undefined) continue;
		const opening = capturesOnOpen(op);
		const text = calculatedIdText(op.target.expr, (node) =>
			sourceOf(node, opening, op.forEach?.repeat),
		);
		created.set(op.uuid, text);
		for (const source of text.matches) {
			add(id, source);
			add(source, id);
		}
	}
	return alternatives;
}

/** An ID from one choice can equal an independent choice whenever their
 * opening types overlap. Only a typed lookup filters on the snapshot the
 * form reads. */
function openingAliases(
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	opening: ReturnType<typeof openingChoices>,
	consumers: ReadonlyMap<Uuid | SelectionId, unknown>,
	order: Order,
	generated: {
		freshIds: ReadonlyMap<Uuid, Uuid>;
		freshId: (op: CaseOperation) => Uuid | undefined;
		freshRow: (op: CaseOperation) => Uuid | undefined;
	},
) {
	const possible = new Map<Uuid, (Uuid | SelectionId)[]>();
	const origins = new Map<string, AliasOrigin>();
	const local = new Map<Uuid, Set<string>>();
	const remember = (operation: Uuid, identity: string, repeat?: Uuid) => {
		origins.set(operation, { identity, operation });
		if (!repeat) return;
		const changes = local.get(repeat) ?? new Set<string>();
		changes.add(operation);
		local.set(repeat, changes);
	};
	const keyRow = (create: CaseOperation) => {
		const target = create.target;
		if (target?.kind !== "new" || !target.shareKeyAcrossRows || !target.idFrom)
			return create.forEach?.repeat;
		// A shared key belongs to its outer answer's row, or to the
		// whole form when that answer stands outside every repeat.
		const row = opening.answerScope(target.idFrom);
		return row === formUuid ? undefined : row;
	};
	const { types, choice, lookups, selected, identities, keyed } = opening;
	const stable = new Set(selected.values());
	const alternatives = generatedIdAlternatives(
		operations,
		choice,
		generated.freshIds,
		opening.allocated,
	);
	const related = (id: Uuid | SelectionId) =>
		[...(alternatives.get(id) ?? [])].filter((other) => consumers.has(other));
	for (const operation of operations) {
		const fresh = generated.freshId(operation);
		if (fresh) {
			const aliases = related(fresh);
			if (aliases.length) {
				possible.set(operation.uuid, aliases);
				remember(operation.uuid, fresh, generated.freshRow(operation));
			}
			continue;
		}
		const id = choice(operation);
		const from = id === undefined ? lookups.get(operation.uuid) : [id];
		if (from === undefined) continue;
		const identity =
			id !== undefined
				? identities.get(id)
				: operation.target?.kind === "expression"
					? operation.target
					: undefined;
		const snapshot =
			operation.target?.kind === "expression" && !directChoice(operation)
				? (order.expressionSnapshotTypes.get(operation.uuid)?.target ??
					operation.caseType)
				: undefined;
		const aliases = id === undefined ? [] : related(id);
		for (const [other, initial] of types) {
			if (other === id || !consumers.has(other)) continue;
			const queued = opening.queued;
			if (queued && other === queuedId(queued)) {
				if (id && queued.separate.has(id)) continue;
				if (
					identity?.kind === "expression" &&
					identity.expr.kind === "term" &&
					identity.expr.term.kind === "literal" &&
					typeof identity.expr.term.value === "string"
				) {
					queued.discover?.add(identity.expr.term.value);
					if (queued.literal !== identity.expr.term.value) continue;
				}
			}
			if (snapshot && !initial.has(snapshot)) continue;
			const candidate = identities.get(other);
			if (
				identity &&
				candidate &&
				caseOperationTargetsProvablyDistinct(identity, candidate, keyed)
			)
				continue;
			if (
				!from ||
				[...from].some((source) => {
					const opening = types.get(source);
					if (!opening) return true;
					return snapshot
						? opening.has(snapshot)
						: !opening.isDisjointFrom(initial);
				})
			)
				aliases.push(other);
		}
		// An empty list also records a decision. The general order proof
		// cannot reintroduce an alias this entry's opening types ruled out.
		possible.set(operation.uuid, aliases);
		if (!aliases.length) continue;
		const key =
			identity?.kind === "expression"
				? opening.address(identity.expr, operation.forEach?.repeat)
				: undefined;
		if (key) {
			remember(
				operation.uuid,
				key.identity,
				key.scope === formUuid ? undefined : key.scope,
			);
		} else if (id) {
			const create = opening.created.get(id);
			if (!create && !stable.has(id)) continue;
			remember(operation.uuid, id, create && keyRow(create));
		}
	}
	const leaveRow = (repeat: Uuid, current: DirectCaseTypes) => {
		const forget = local.get(repeat);
		if (!forget) return;
		for (const [key, values] of current)
			if (values) current.set(key, observedTypes(values, forget));
	};
	return { possible, origins, leaveRow: local.size ? leaveRow : undefined };
}

type DirectLinkEffect = {
	readonly incoming: ReadonlySet<string>;
};

/** A Case Management action or a Save to Case block can write the
 * same case Android passed in. Both must fit the record that opens. */
function canWriteOpeningCase(op: CaseOperation): boolean {
	return (
		!!op.writes?.length &&
		(op.action === "own" || op.target?.kind === "session" || directChoice(op))
	);
}

/** A form link can supply another type even if the receiving form
 * writes no index. Avoid tracing a form that has no incoming route. */
export function savedWriteTypesDependOnLayout(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
): boolean {
	if (linkTypesDependOnLayout(operations)) return true;
	if (!declaresAndroid(doc) || !operations.some(canWriteOpeningCase))
		return false;
	const shared = sharedEntries(doc.forms);
	const { incoming, additional } = entryRoutes(documentScope(doc));
	return (
		additional ||
		incoming.has(formUuid) ||
		(shared.get(formUuid)?.some((entry) => incoming.has(entry)) ?? false)
	);
}

/** A direct link can still run after a conditional change was skipped.
 * Keep the types that can actually reach the change separate from the
 * types that determined the shape of its generated update. */
export function directLinkEffects(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	order: Order,
	entryUuid = formUuid,
	operations: readonly CaseOperation[] = orderedCaseOperations(
		doc.forms[formUuid],
	),
): ReadonlyMap<Uuid, DirectLinkEffect> {
	const scope = documentScope(doc);
	const effects = new Map<Uuid, DirectLinkEffect>();
	const incoming = operations.some(canWriteOpeningCase)
		? automaticCarriedTypesUnder(scope, entryUuid)
		: undefined;
	// An ordinary handoff of the declared type adds no destination.
	const carriedChoices = incoming?.size
		? orderCaseSelections(doc, entryUuid).flatMap((row) => {
				const types = incoming.get(row.uuid);
				return types && (types.size > 1 || !types.has(row.caseType))
					? [row.uuid]
					: [];
			})
		: [];
	if (carriedChoices.length || linkTypesDependOnLayout(operations))
		linkedCaseTypes(scope, formUuid, operations, moduleType, order, {
			effects,
			incoming,
			carriedChoices,
			entryUuid,
		});
	return effects;
}

/** Until a type condition binds, its provisional value always runs the
 * change. The skipped branch can have a distinct generated guard. */
function linkOutcomes(
	change: CaseOperation,
	before: string | ReadonlySet<string>,
	unresolved?: ReadonlySet<Uuid>,
	guards?: ReadonlySet<Uuid>,
): ReadonlySet<string> {
	const after = caseOperationLinkTypes(change, before, guards);
	if (
		!unresolved?.has(change.uuid) ||
		(change.action !== "create" && change.action !== "update")
	)
		return after;
	const skipped = caseOperationLinkTypes(
		{ ...change, retypeCondition: { kind: "match-none" as const } },
		before,
		guards,
	);
	return new Set([...after, ...skipped]);
}

/** The type at a link depends on which earlier changes have to run for
 * the link to run. Follow each ID once per distinct set of prerequisites
 * on its links. The first link's UUID identifies that set in the walk. */
function linkedCaseTypes(
	scope: LinkScope,
	formUuid: Uuid,
	operations: readonly CaseOperation[],
	moduleType: string | undefined,
	order: Order,
	submission:
		| {
				effects?: Map<Uuid, DirectLinkEffect>;
				incoming?: Carried;
				carriedChoices?: readonly Uuid[];
				entryUuid: Uuid;
		  }
		| {
				final: Map<FrameId, ReadonlySet<string>>;
				incoming: Carried;
				allocations: readonly Allocation[];
				queued?: QueuedChoice;
				entryUuid: Uuid;
		  },
	unbound?: UnboundCaseConditions,
): ReadonlyMap<Uuid, CaseTypeFlow> {
	const { doc } = scope;
	const observed = new Map<Uuid, CaseTypeFlow>();
	const carry = "final" in submission ? submission : undefined;
	const allocations =
		carry?.allocations ??
		frameAllocations(scope, submission.entryUuid, operations);
	// Case Management appends its root opens after the authored blocks.
	// The session allocates their IDs before either kind of block runs.
	const opens = new Set(
		allocations.map((allocation) => allocation.operationUuid),
	);
	const layout = caseEffectLayout(
		doc,
		formUuid,
		operations,
		[...opens],
		true,
		undefined,
		unbound?.groups,
	);
	if (!layout) return observed;
	const sessionGuardBlocks = unplacedSessionGuardBlocksUnder(
		scope,
		formUuid,
		operations,
	);
	const form = doc.forms[formUuid];
	// Only Save to Case can generate a type assignment. An Advanced
	// close attached to a load closes the selected ID without an update.
	const blockType = (operation: CaseOperation) => {
		if (operation.placement && operation.placement.kind !== "save-to-case")
			return;
		const placed =
			operation.placement !== undefined ||
			sessionGuardBlocks.has(operation.uuid);
		if (operation.action === "own")
			return placed || operation.links?.length ? moduleType : undefined;
		if (!placed && isUnplacedSessionGuard(operation)) return;
		return operation.caseType;
	};
	const own =
		form.type === "registration"
			? operations.find((op) => op.action === "own")?.uuid
			: undefined;
	type Id = Uuid | SelectionId;
	const producers = new Map<Id, CaseOperation>();
	// An exact id-of can create again under a generated ID. Keep that
	// identity local to its original row, distinct from all opening IDs.
	const freshIds = new Map<Uuid, Uuid>();
	const allocated = allocatedIdSources(
		doc,
		formUuid,
		allocations,
		unbound?.groups,
	);
	const conditional = new Map<Uuid, Expression>();
	const pendingChanges = unbound?.changes?.get(formUuid);
	const pendingRetypes = unbound?.retypes?.get(formUuid);
	for (const id of opens) freshIds.set(id, id);
	for (const op of operations) {
		producers.set(op.uuid, op);
		if (op.uuid === own || (op.action === "create" && generatedCreate(op)))
			freshIds.set(op.uuid, op.uuid);
		else if (
			(op.target?.kind === "new" ||
				(op.target?.kind === "expression" && directChoice(op))) &&
			op.target.expr
		) {
			const copied = allocated.copiedCreateId(op, op.target.expr);
			const source = copied && freshIds.get(copied);
			if (source) freshIds.set(op.uuid, source);
		}
		const condition =
			op.uuid === own && opens.has(op.uuid) ? form.openCondition : op.condition;
		if (condition && condition.kind !== "match-all")
			conditional.set(op.uuid, condition);
	}
	const freshId = (op: CaseOperation) =>
		freshIds.get(op.target?.kind === "op" ? op.target.opUuid : op.uuid);
	// Selected cases and authored IDs can recur in other rows. Only a
	// generated ID is confined to the row in which it was allocated.
	const freshRow = (operation: CaseOperation | undefined) => {
		if (!operation?.forEach) return;
		const id = freshId(operation);
		return id === undefined ? undefined : producers.get(id)?.forEach?.repeat;
	};
	// Only generated blocks can inherit a wrapper. Both kinds of block
	// can sit inside groups. Test a group's skipped path at its exit,
	// never between siblings that ran together in that group.
	const wrappers = new Map<Uuid, ReadonlySet<string>>();
	const prerequisites = new Map<Id, ReadonlySet<string>>();
	const conditions = new Map<Id, Expression[]>();
	const byAnswer = caseConditionByAnswer(doc, formUuid);
	walkCaseTypeFlow(layout, new Map(), (_, operation, position, ancestors) => {
		if (!ancestors.length && !conditional.size && !pendingChanges) return;
		const required = new Set<string>();
		const tests: Expression[] = [];
		const row = freshRow(operation);
		if (position === "generated" && (conditional.size > 0 || pendingChanges)) {
			const inherited = order.guards.get(operation.uuid) ?? [];
			for (const id of [...inherited, operation.uuid]) {
				const condition = conditional.get(id);
				if (pendingChanges?.has(id)) required.add(id);
				else if (condition) {
					tests.push(condition);
					required.add(
						byAnswer(condition, operation.forEach?.repeat, row) ?? id,
					);
				}
			}
			if (required.size) wrappers.set(operation.uuid, new Set(required));
		}
		for (const ancestor of ancestors) {
			if (!ancestor.condition) continue;
			tests.push(ancestor.condition);
			const key = byAnswer(ancestor.condition, ancestor.fieldUuid, row);
			// A compound test can rule out a change without reducing to
			// one answer. A writer outside this group cannot share that fact.
			required.add(key ?? `group:${ancestor.fieldUuid}`);
		}
		if (required.size) prerequisites.set(operation.uuid, required);
		if (tests.length) conditions.set(operation.uuid, tests);
	});
	const requiresGroup = (id: Id, group: RelevantCaseGroup) => {
		if (!group.condition) return false;
		const key = byAnswer(
			group.condition,
			group.fieldUuid,
			freshRow(producers.get(id)),
		);
		return key !== undefined && prerequisites.get(id)?.has(key) === true;
	};
	const effects = "effects" in submission ? submission.effects : undefined;
	const opening = openingChoices(
		scope,
		formUuid,
		moduleType,
		operations,
		submission.entryUuid,
		submission.incoming,
		unbound,
		allocated,
		"carriedChoices" in submission ? submission.carriedChoices : undefined,
		carry?.queued,
	);
	const several = formSelectsSeveralCases(doc, formUuid);
	const { choice, types, carriedIds } = opening;
	const lookupType = (op: CaseOperation) =>
		opening.lookups.has(op.uuid)
			? (order.expressionSnapshotTypes.get(op.uuid)?.target ?? op.caseType)
			: undefined;
	// A mandatory typed lookup of a raw ID must find a case or submission
	// fails. It constrains the opening snapshot before any changes run.
	// A group, repeat or condition can skip that lookup.
	if (opening.lookupIds.size && !several) {
		for (const node of layout) {
			if (node.kind !== "generated") continue;
			for (const op of node.operations) {
				const id = opening.lookupIds.get(op.uuid);
				if (
					!id ||
					opening.lookups.get(op.uuid) !== null ||
					wrappers.has(op.uuid) ||
					op.forEach
				)
					continue;
				const snapshot = lookupType(op);
				if (snapshot) types.set(id, new Set([snapshot]));
			}
		}
	}
	const address = (op: CaseOperation): Id | undefined =>
		choice(op) ??
		freshId(op) ??
		(op.target?.kind === "op" ? op.target.opUuid : undefined);
	const consumers = new Map<Id, Map<string, Id>>();
	if (carry)
		for (const id of carry.final.keys())
			consumers.set(id, new Map([["[]", id]]));
	const representative = new Map<Uuid, Id>();
	const held = new Map<Id, CaseOperation[]>();
	const snapshots = new Map<Id, string>();
	// Count every create under its final type. To walk an ancestor by
	// one name, that name must also cover cases born without a link.
	const affectsLinks = (op: CaseOperation) =>
		op.links?.length || op.action === "create" || op.uuid === own;
	const observedIds = new Set(operations.filter(affectsLinks).map(address));
	for (const op of operations) {
		const target = address(op);
		if (carry || target === undefined) continue;
		// A saved calculation can return a carried choice directly or via
		// another calculation. A typed lookup still filters the opening ID.
		const direct = opening.targets.get(op.uuid);
		if (!observedIds.has(target) && !(direct && carriedIds?.has(direct)))
			continue;
		if (!effects && !affectsLinks(op)) continue;
		const groups = consumers.get(target) ?? new Map<string, Id>();
		// A typed lookup and a direct write can use the same ID and
		// condition. Only the lookup requires its type at form opening.
		const snapshot = lookupType(op);
		const key = JSON.stringify([
			snapshot,
			[...(prerequisites.get(op.uuid) ?? [])].sort(),
		]);
		const first = groups.get(key) ?? op.uuid;
		if (snapshot) snapshots.set(first, snapshot);
		groups.set(key, first);
		consumers.set(target, groups);
		representative.set(op.uuid, first);
		if (!effects) {
			const writers = held.get(first) ?? [];
			writers.push(op);
			held.set(first, writers);
		}
	}
	// Follow possible aliases when a type changes, including a last change
	// before a form link and one in a previous row of a repeat. A typed
	// lookup reads the opening snapshot. A raw ID has no such filter.
	const { possible, origins, leaveRow } = openingAliases(
		formUuid,
		operations,
		opening,
		consumers,
		order,
		{ freshIds, freshId, freshRow },
	);
	// Root answers are fixed across repeat rows. A row-local answer can
	// change between one use of the selected ID and the next.
	let answers: ReturnType<typeof scalarTextFields> | undefined;
	const always = [{ kind: "match-all" } as const];
	const disjoint = (when: Expression, first: Id) => {
		if (when.kind === "match-none") return true;
		// A positioned change takes its condition from its groups. A
		// generated one can also depend on another change having run.
		const required = (carry ? undefined : conditions.get(first)) ?? always;
		answers ??= scalarTextFields(doc, fieldsOutsideRepeats(doc, formUuid));
		const fields = answers;
		return required.some((test) =>
			disjointCaseOperationConditions(when, test, fields),
		);
	};
	const canReach = (operation: CaseOperation, first: Id) => {
		const required = snapshots.get(first);
		if (required) {
			const snapshot = lookupType(operation);
			if (snapshot && snapshot !== required) return false;
			const id = choice(operation);
			if (id && types.get(id)?.has(required) === false) return false;
		}
		return !conditions
			.get(operation.uuid)
			?.some((when) => disjoint(when, first));
	};
	const flow: DirectCaseTypes = new Map();
	// A type change later in the submission preserves a case's indexes.
	// Start each writer empty. An optional group or a repeat with zero
	// rows cannot supply that connection until the writer actually runs.
	for (const writers of held.values())
		for (const writer of writers) flow.set(writer, new Set());
	const retain = (
		current: DirectCaseTypes,
		writer: CaseOperation,
		values: ReadonlySet<string>,
	) => {
		if (current.has(writer))
			current.set(writer, joinCaseTypes(current.get(writer), values));
	};
	const finished = new Map<Uuid, CaseTypeFlow>();
	const finish = (writer: CaseOperation, values: CaseTypeFlow) => {
		if (values?.size)
			finished.set(
				writer.uuid,
				joinCaseTypes(finished.get(writer.uuid), observedTypes(values)),
			);
	};
	const start = (
		current: DirectCaseTypes,
		id: Id,
		types: ReadonlySet<string>,
	) => {
		for (const first of consumers.get(id)?.values() ?? []) {
			// Apply the lookup before the walk. Earlier changes in this form
			// can still retype the case before the saved property reaches it.
			const snapshot = snapshots.get(first);
			if (!snapshot) current.set(first, types);
			else if (types.has(snapshot)) current.set(first, new Set([snapshot]));
		}
	};
	for (const [id, initial] of carry?.final ?? types) start(flow, id, initial);
	if (!carry) for (const id of opens) start(flow, id, new Set());
	if (own && !opens.has(own) && moduleType !== undefined)
		start(flow, own, new Set([moduleType]));
	walkCaseTypeFlow(
		layout,
		flow,
		(current, operation) => {
			if (
				operation.action === "create" &&
				consumers.has(operation.uuid) &&
				!opens.has(operation.uuid)
			) {
				const types = linkOutcomes(
					operation,
					operation.caseType,
					pendingRetypes,
				);
				start(current, operation.uuid, types);
				retain(current, operation, types);
				observed.set(operation.uuid, types);
				return;
			}
			const id = address(operation);
			const groups = id === undefined ? undefined : consumers.get(id);
			const otherIds = possible.get(operation.uuid);
			if (!groups && !otherIds?.length) return;
			const ownGroup = representative.get(operation.uuid);
			// A calculation can reach the very same ID by a different path.
			// Keep those possible types even when a named target has one origin.
			const met = order.typeChangesMet.get(operation.uuid);
			const aliases =
				met &&
				new Set(
					met.changes.flatMap((uuid) => {
						const change = producers.get(uuid);
						// Only explicit reuse can reach a fresh ID. The walk
						// already applied those changes in submission order.
						if (
							change?.caseType === undefined ||
							freshId(change) !== undefined ||
							freshId(operation) !== undefined ||
							address(change) === id ||
							(choice(operation) !== undefined && possible.has(uuid))
						)
							return [];
						return [
							...linkOutcomes(
								change,
								change.caseType,
								pendingRetypes,
								sessionGuardBlocks,
							),
						].filter((type) => type !== "");
					}),
				);
			const includeAliases = (types: ReadonlySet<string>) =>
				aliases?.size ? new Set([...types, ...aliases]) : types;
			const { implicitType, guardCaseType } = generatedCaseTypes(
				operation,
				form.type,
				blockType(operation),
				{
					severalOwn: several,
					sharesClose:
						!several && form.type === "close" && !form.ownClosePlacement,
					producer:
						operation.target?.kind === "op"
							? producers.get(operation.target.opUuid)
							: undefined,
					severalTypes: order.directTargetTypes.has(operation.uuid),
				},
			);
			const entered = ownGroup && current.get(ownGroup);
			const incoming = entered && observedTypes(includeAliases(entered));
			if (effects && incoming && operation.action !== "create") {
				const prior = effects.get(operation.uuid);
				effects.set(operation.uuid, {
					incoming: prior
						? new Set([...prior.incoming, ...incoming])
						: incoming,
				});
			}
			// A link alone observes the type of this ID for just its own
			// condition. Only a type change needs to advance the other groups.
			const guarded = guardCaseType !== undefined;
			const created =
				operation.action === "create"
					? linkOutcomes(operation, operation.caseType, pendingRetypes)
					: operation.uuid === own && opens.has(operation.uuid) && moduleType
						? new Set([moduleType])
						: undefined;
			if (
				!created &&
				operation.retype === undefined &&
				operation.retypeExpression === undefined &&
				!guarded &&
				implicitType === undefined
			) {
				if (entered) retain(current, operation, includeAliases(entered));
				if (incoming)
					observed.set(
						operation.uuid,
						joinCaseTypes(observed.get(operation.uuid), incoming),
					);
				return;
			}
			const required = wrappers.get(operation.uuid);
			// A change that inherits only its create's condition always
			// follows that create. A different operation, possibly in a
			// previous row, proves nothing about this row's condition.
			const producer =
				operation.target?.kind === "op" ? operation.target.opUuid : undefined;
			const maySkip = (first: Id, prior?: Uuid) =>
				required !== undefined &&
				[...required].some(
					(id) =>
						(carry || !prerequisites.get(first)?.has(id)) &&
						(!prior ||
							prior !== producer ||
							!prerequisites.get(prior)?.has(id)),
				);
			// A saved close or own change always guards with the original
			// form's type. Only an update or create can specify another
			// guard result, including a calculation.
			const fixed =
				guarded && operation.action === "update"
					? undefined
					: (guardCaseType ?? implicitType);
			// A key guard refuses a retype of a known authored ID. Only the
			// skipped branch can submit, including any type its guard writes.
			const selected = choice(operation);
			const protectedKey =
				selected !== undefined &&
				opening.identities.get(selected)?.kind === "op" &&
				caseOperationProtectsAuthoredKey(operation);
			const pendingRetype = pendingRetypes?.has(operation.uuid);
			if (
				protectedKey &&
				!pendingRetype &&
				(!operation.retypeCondition ||
					operation.retypeCondition.kind === "match-all")
			)
				return;
			const skipped =
				protectedKey && operation.action === "update"
					? { ...operation, retypeCondition: { kind: "match-none" as const } }
					: undefined;
			const outcome = (before: ReadonlySet<string>, first: Id) => {
				// A type assignment can have a separate condition even
				// when the containing change always runs. Read that condition
				// under the same facts as the connection being followed.
				if (
					!protectedKey &&
					!pendingRetype &&
					!carry &&
					(operation.action === "update" || operation.action === "create") &&
					operation.retypeCondition &&
					operation.retypeCondition.kind !== "match-all" &&
					operation.retypeCondition.kind !== "match-none"
				) {
					const condition = operation.retypeCondition;
					const key = byAnswer(
						condition,
						operation.forEach?.repeat,
						freshRow(operation),
					);
					const forced =
						key !== undefined && prerequisites.get(first)?.has(key);
					if (forced || disjoint(condition, first))
						return caseOperationLinkTypes(
							{
								...operation,
								retypeCondition: forced
									? { kind: "match-all" as const }
									: { kind: "match-none" as const },
							},
							operation.action === "create" ? operation.caseType : before,
							sessionGuardBlocks,
						);
				}
				if (created) return created;
				if (fixed !== undefined) return new Set([fixed]);
				return skipped
					? caseOperationLinkTypes(skipped, before, sessionGuardBlocks)
					: linkOutcomes(operation, before, pendingRetypes, sessionGuardBlocks);
			};
			const advance = (
				first: Id,
				change: (types: ReadonlySet<string>) => CaseTypeFlow,
			) => {
				if (!canReach(operation, first)) return;
				const before = current.get(first);
				if (before) current.set(first, change(before));
				for (const writer of held.get(first) ?? []) {
					const existing = current.get(writer);
					if (existing?.size) current.set(writer, change(existing));
				}
			};
			for (const other of otherIds ?? [])
				for (const first of consumers.get(other)?.values() ?? [])
					advance(first, (before) =>
						possibleChange(
							before,
							outcome(before, first),
							operation.uuid,
							origins,
							(prior) => maySkip(first, prior),
						),
					);
			for (const first of groups?.values() ?? []) {
				const before = current.get(first);
				if (!before) continue;
				const after = outcome(includeAliases(before), first);
				if (ownGroup === first)
					observed.set(
						operation.uuid,
						joinCaseTypes(observed.get(operation.uuid), observedTypes(after)),
					);
				// A conversion can be skipped if it depends on another create
				// or condition the later link does not require.
				advance(first, (prior) => {
					const changed =
						prior === before ? after : outcome(includeAliases(prior), first);
					return maySkip(first) ? joinCaseTypes(prior, changed) : changed;
				});
				if (ownGroup === first) retain(current, operation, after);
			}
		},
		(key, group) =>
			requiresGroup(typeof key === "string" ? key : key.uuid, group),
		(repeat, current) => {
			leaveRow?.(repeat, current);
			// A fresh ID allocated by this row cannot be retyped in a later
			// row. Keep its final type before advancing the repeat.
			for (const [key, values] of current)
				if (typeof key !== "string" && freshRow(key) === repeat) {
					finish(key, values);
					current.set(key, new Set());
				}
		},
	);
	for (const [key, values] of flow)
		if (typeof key !== "string") finish(key, values);
	for (const [uuid, values] of finished) observed.set(uuid, values);
	if (carry)
		for (const id of carry.final.keys()) {
			const after = flow.get(id);
			if (after) carry.final.set(id, observedTypes(after));
		}
	return observed;
}

/** A direct link can inherit conditions that narrow the types reaching it.
 * The live catalog and the reader follow the same submission order. */
export function caseOperationsWithLinkTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
	unbound?: UnboundCaseConditions,
) {
	return caseOperationsWithLinkTypesUnder(
		documentScope(doc),
		formUuid,
		moduleType,
		directTargetTypes,
		unbound,
	);
}

/** Whether the link types of `form`'s case operations depend on the
 *  layout, so a route analysis decides them: some operation links or
 *  creates a case, and some type can change in another block. */
function linkTypesNeedRoutes(
	form: Form,
	operations: readonly CaseOperation[],
): boolean {
	return (
		operations.some((op) => op.links?.length || createsCaseIn(form, op)) &&
		linkTypesDependOnLayout(operations)
	);
}

function createsCaseIn(form: Form, op: CaseOperation): boolean {
	return (
		op.action === "create" ||
		(op.action === "own" && form.type === "registration")
	);
}

/** Form-local rows survive field edits, changes to other forms and every
 * round of the solve. Undefined means a route decides at least one row. */
const localLinkRows = partAnswerBy(
	"form operation links independent of routes",
	(moduleType: string | undefined) => moduleType,
	(form: Form, moduleType: string | undefined) => {
		const operations = orderedCaseOperations(form);
		return linkTypesNeedRoutes(form, operations)
			? undefined
			: [...withLinkTypes(form, operations, moduleType, new Map())];
	},
);

export function layoutFreeLinkTypes(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleType: string | undefined,
) {
	return localLinkRows(doc.forms[formUuid], moduleType) ?? [];
}

/** The catalog, link facts and all rounds ask for the same rows. A
 * route-dependent form only needs a new walk when its own scope changes. */
const linkRows = scopeAnswerBy(
	"form operation links on routes",
	(form: Uuid, moduleType: string | undefined) => [form, moduleType],
	(scope: LinkScope, form: Uuid, moduleType: string | undefined) => [
		...operationsWithLinkTypes(scope, form, moduleType, true),
	],
);

/** `caseOperationsWithLinkTypes` under `scope`. */
export function caseOperationsWithLinkTypesUnder(
	scope: LinkScope,
	formUuid: Uuid,
	moduleType: string | undefined,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
	unbound?: UnboundCaseConditions,
) {
	if (!directTargetTypes && !unbound)
		return (
			localLinkRows(scope.doc.forms[formUuid], moduleType) ??
			linkRows(scope, formUuid, moduleType)
		);
	return operationsWithLinkTypes(
		scope,
		formUuid,
		moduleType,
		true,
		directTargetTypes,
		unbound,
	);
}

/** `caseOperationsWithLinkTypesUnder`'s rows where no earlier form carries a
 *  case into any entry of the form: each entry is the form or a shared entry
 *  of it, and its choices open on their own types. No route is read, so the
 *  first assumption of the link scope solve
 *  (`advancedModule.ts::linkSolution`) is made from these. */
export function uncarriedLinkTypes(
	scope: LinkScope,
	formUuid: Uuid,
	moduleType: string | undefined,
) {
	return (
		localLinkRows(scope.doc.forms[formUuid], moduleType) ??
		operationsWithLinkTypes(scope, formUuid, moduleType, false)
	);
}

function* operationsWithLinkTypes(
	scope: LinkScope,
	formUuid: Uuid,
	moduleType: string | undefined,
	carried: boolean,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
	unbound?: UnboundCaseConditions,
) {
	const form = scope.doc.forms[formUuid];
	const operations = orderedCaseOperations(form);
	const observed = new Map<Uuid, CaseTypeFlow>();
	// A create without a link still counts when checking a parent path.
	// With only ordinary updates there is no connection to trace here.
	// Saved properties have their own analysis in directLinkEffects.
	if (linkTypesNeedRoutes(form, operations)) {
		const order = linkOrder(scope, formUuid);
		const entries = caseLinkEntriesOfUnder(scope, formUuid);
		for (const entryUuid of entries) {
			const route = linkedCaseTypes(
				scope,
				formUuid,
				operations,
				moduleType,
				order,
				carried ? { entryUuid } : { entryUuid, incoming: new Map() },
				unbound,
			);
			for (const [uuid, types] of route)
				observed.set(uuid, joinCaseTypes(observed.get(uuid), types));
		}
	}
	yield* withLinkTypes(
		form,
		operations,
		moduleType,
		observed,
		directTargetTypes,
		unbound,
	);
}

/** Each of `operations` with the types it links: what the route analysis
 *  `observed`, or its declared type's link outcomes. */
function* withLinkTypes(
	form: Form,
	operations: readonly CaseOperation[],
	moduleType: string | undefined,
	observed: ReadonlyMap<Uuid, CaseTypeFlow>,
	directTargetTypes?: ReadonlyMap<Uuid, ReadonlySet<string>>,
	unbound?: UnboundCaseConditions,
) {
	for (const operation of operations) {
		const declared =
			operation.action === "own" ? moduleType : operation.caseType;
		const initial = directTargetTypes?.get(operation.uuid) ?? declared;
		if (initial === undefined) continue;
		const types =
			observed.get(operation.uuid) ??
			linkOutcomes(operation, initial, unbound?.retypes?.get(form.uuid));
		yield {
			operation,
			declared,
			creating: createsCaseIn(form, operation),
			types,
		};
	}
}
