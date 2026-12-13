// lib/preview/engine/displayConditionEvaluation.ts
//
// Client-side execution of module/form navigation display conditions
// at navigation render, the preview counterpart of the wire's
// `<menu relevant>` / `<command relevant>` attributes. The text is the
// suite's own: the SAME emitters `compiler.ts` writes those attributes with
// (`lib/commcare/suite/displayConditions.ts`), serialized at the Preview
// target and evaluated over the instances the device holds at that menu:
// the session (with the chosen case under its datum), the device's cases,
// and the lookup fixtures under their suite ids. A form condition's read of
// the chosen case is therefore the suite's casedb walk keyed on
// `session/data/<datum>`, never a value Preview substitutes.
//
// An item off the menu (`hiddenFromMenu`) is `hidden` before its condition is
// read: no menu lists it on either runtime, and the condition applies only
// once it is back on the menu. Every other condition is evaluated exactly as
// stored (`displayConditionForEmission`), with no clause absorbed.
//
// Three-valued visibility: `shown` / `hidden` are evaluated results;
// `pending` means the condition reads lookup data or device cases Preview is
// still loading, so the caller renders a placeholder, never a guess. With
// loaded data, unavailable lookup identities and any other checker-gated
// impossibility throw loudly (a bug surface, never a silently-shown item).

import {
	entryDatumIdResolver,
	entryDatumIds,
	type FormLinkProjectionContext,
	formFrameChildren,
	formLinkProjectionContext,
	selectedCaseSessionDatum,
} from "@/lib/commcare/formLinkProjection";
import {
	type DisplayConditionCarrier,
	emitFormDisplayConditionForSuite,
	emitModuleDisplayCondition,
	menuBadgeExpression,
} from "@/lib/commcare/suite/displayConditions";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import type { BlueprintDoc, CaseType, Uuid } from "@/lib/domain";
import { displayConditionForEmission } from "@/lib/domain/expression";
import type { ExpressionContext } from "@/lib/domain/expression/context";
import type { DatumRef, Expression } from "@/lib/domain/expression/types";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { toBoolean, xpathToString } from "../xpath/coerce";
import { evaluate } from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import type { XPathInstance } from "../xpath/runtimeValues";
import { dayNumberEpochOf, type EvalContext } from "../xpath/types";
import { expressionReadsCaseDatabase } from "./expressionCaseReads";
import {
	awaitsPreviewIdentity,
	type PreviewSearchSessionValues,
} from "./identity";
import {
	type PreviewLookupData,
	predicateLookupsCovered,
} from "./lookupEvaluation";
import type { PreviewLookupStatus } from "./useLookupPreviewData";
import {
	type CaseDatabaseSnapshot,
	caseDatabaseXPathInstance,
	commcareSessionXPathInstance,
	lookupXPathInstances,
} from "./xpathInstances";

export type NavigationItemVisibility = "shown" | "hidden" | "pending";

/** The device's cases a navigation condition may read. */
export interface NavigationDeviceCases {
	/** The worker's device snapshot, or `null` while it loads. */
	readonly snapshot: CaseDatabaseSnapshot | null;
	/** The app's case types, which give the snapshot's stored values their
	 * device spelling (`caseDatabaseXPathInstance`). */
	readonly caseTypes: readonly CaseType[];
}

/** The case a case-first form menu was reached with, under the session datum
 * its form selects it as (`navigationSelectedCase`), and the session the
 * menu holds once it is chosen. */
export interface NavigationSelectedCase {
	/** The case the menu actually holds, before the form command. */
	readonly datumId: string;
	readonly caseId: string;
	/** The command's own case reference can name a later, unchosen case. */
	readonly commandDatumId: string;
	/** The ids the form's entry prints its datums under. */
	readonly datumIds?: (ref: DatumRef) => string | undefined;
	/** `session/data` before the case was chosen: the cases chosen in
	 * earlier menus (`entrySessionData.ts::caseListStepSession`). */
	readonly sessionData?: Readonly<Record<string, string>>;
}

interface VisibilityArgs {
	readonly condition: Expression | undefined;
	readonly types: ExpressionContext;
	/** The item is off the menu: hidden whatever its condition says. */
	readonly hiddenFromMenu?: boolean;
	readonly session: PreviewSearchSessionValues;
	readonly lookup: PreviewLookupStatus;
	/** Absent where the caller holds no device cases; a condition that reads
	 * them is then `pending`, as it is while they load. */
	readonly deviceCases?: NavigationDeviceCases;
}

/**
 * Module conditions gate the home screen's module list. They run before any
 * case selection, so they read the session, the device's cases (a worker
 * property is the worker's own case) and the lookup fixtures.
 */
export function moduleDisplayVisibility(
	args: VisibilityArgs,
): NavigationItemVisibility {
	return conditionVisibility(args, (carrier, naming) =>
		emitModuleDisplayCondition(carrier, args.types, naming),
	);
}

/**
 * Form conditions gate the case-list screen's post-selection form menu
 * (including whether a form chosen before the case opens) and the module
 * screen's forms-first list. A read of the chosen case walks the device's cases from
 * `session/data/<datum>`, which holds `selectedCase`, and a read of a case
 * chosen in an earlier menu walks them from that menu's datum, which the
 * menu's session holds beside it; the forms-first flow chooses none (the
 * validator already rejects property reads there).
 */
export function formDisplayVisibility(
	args: VisibilityArgs & {
		readonly selectedCase?: NavigationSelectedCase | undefined;
	},
): NavigationItemVisibility {
	return conditionVisibility(
		args,
		(carrier, naming) =>
			emitFormDisplayConditionForSuite(
				carrier,
				args.types,
				naming,
				args.selectedCase?.commandDatumId,
				args.selectedCase?.datumIds,
			),
		args.selectedCase === undefined
			? {}
			: {
					...args.selectedCase.sessionData,
					[args.selectedCase.datumId]: args.selectedCase.caseId,
				},
	);
}

/** The part of the entry already on the menu when Core lists the form.
 * Both the menu and a signed Previous read this same prefix. */
export function formMenuFrame(
	doc: BlueprintDoc,
	ctx: FormLinkProjectionContext,
	module: Uuid,
	form: Uuid,
) {
	const frame = formFrameChildren(doc, ctx, module, form);
	const command = frame.findIndex(
		(child) =>
			child.type === "command" &&
			ctx.commandTargets.get(child)?.formUuid === form,
	);
	if (command < 0) return;
	const prefix = frame.slice(0, command);
	const choices = prefix.flatMap((child) =>
		child.type === "datum" &&
		child.datum.requiresSelection &&
		!child.datum.query
			? [child.datum]
			: [],
	);
	return { prefix, choices };
}

/** The suite prints a form's last selected case in its display condition
 * and badge. Core's session only contains choices reached so far. A second
 * picker after the command has no value when the menu lists the form. */
export function navigationSelectedCase(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	formUuid: Uuid,
	caseId: string,
	/** `session/data` at the module's case list step, which the menu keeps
	 * once its case is chosen. */
	sessionData?: Readonly<Record<string, string>>,
): NavigationSelectedCase | undefined {
	let context = projectionContexts.get(doc);
	if (context === undefined) {
		context = formLinkProjectionContext(doc, { entryMetadataOnly: true });
		projectionContexts.set(doc, context);
	}
	const datum = selectedCaseSessionDatum(doc, context, moduleUuid, formUuid);
	if (datum === undefined) return undefined;
	const ids = entryDatumIds(doc, context, moduleUuid, formUuid);
	const selections = entrySelectionSettings(doc.forms[formUuid]);
	const held =
		selections && selections.length > 1
			? formMenuFrame(doc, context, moduleUuid, formUuid)?.choices.filter(
					(choice) => choice.selectionSourceModuleUuid === moduleUuid,
				)
			: undefined;
	return {
		datumId: held?.length === 1 ? held[0].id : datum.id,
		caseId,
		commandDatumId: datum.id,
		datumIds: entryDatumIdResolver(ids),
		...(sessionData === undefined ? {} : { sessionData }),
	};
}

/** One projection per document: a menu asks once per form it lists. */
const projectionContexts = new WeakMap<
	BlueprintDoc,
	ReturnType<typeof formLinkProjectionContext>
>();

function conditionVisibility(
	args: VisibilityArgs,
	emit: (
		carrier: DisplayConditionCarrier,
		naming: PreviewLookupData["naming"] | undefined,
	) => WireExpr | undefined,
	sessionData: Readonly<Record<string, string>> = {},
): NavigationItemVisibility {
	if (args.hiddenFromMenu === true) return "hidden";
	// The emitters' own decision: an absent condition, or one whose root is
	// always, is simply shown, matching the absent wire attribute. Every
	// other condition is evaluated as stored.
	const effective = displayConditionForEmission(args.condition);
	if (effective === undefined) return "shown";
	const value = navigationValue(
		args,
		effective,
		(naming) => emit({ displayCondition: effective }, naming),
		sessionData,
	);
	if (value === undefined) return "pending";
	return toBoolean(value) ? "shown" : "hidden";
}

/** A calculation is evaluated on the menu's existing frame, before any datums
 * of the form it might open. Undefined means the device data is still loading. */
export function navigationBadgeValue(
	args: Omit<VisibilityArgs, "condition"> & {
		readonly expression: Expression;
		readonly selectedCase?: NavigationSelectedCase | undefined;
	},
): string | undefined {
	const selected = args.selectedCase;
	const sessionData = selected
		? { ...selected.sessionData, [selected.datumId]: selected.caseId }
		: {};
	const value = navigationValue(
		args,
		args.expression,
		(naming) =>
			menuBadgeExpression(
				args.expression,
				args.types,
				naming,
				selected?.commandDatumId,
				selected?.datumIds,
			),
		sessionData,
	);
	return value === undefined ? undefined : xpathToString(value);
}

function navigationValue(
	args: Omit<VisibilityArgs, "condition">,
	effective: Expression,
	emit: (
		naming: PreviewLookupData["naming"] | undefined,
	) => WireExpr | undefined,
	sessionData: Readonly<Record<string, string>>,
) {
	if (awaitsPreviewIdentity(args.session)) return undefined;

	/* A carrier-bearing condition is decidable only over a snapshot that
	 * COVERS its identities: a bare "data exists" test is not enough,
	 * because the stale-while-revalidate snapshot predates a validly
	 * committed reference to a new table/column. Loading, a failed
	 * fetch, the first-render idle tick, and the stale-coverage window
	 * all render the placeholder, never a guess, never a crash for a
	 * transient; a COVERED snapshot with a broken identity still throws
	 * loudly below (a genuine validator bypass). */
	const data = args.lookup.kind === "data" ? args.lookup.data : undefined;
	if (!predicateLookupsCovered(effective, data)) return undefined;
	const snapshot = args.deviceCases?.snapshot ?? null;
	if (snapshot === null && expressionReadsCaseDatabase(effective))
		return undefined;

	const wire = emit(data?.naming);
	if (wire === undefined) return true;
	const instances = new Map<string, XPathInstance>([
		[
			"commcaresession",
			commcareSessionXPathInstance(args.session, sessionData),
		],
		...lookupInstances(data, args.session.fixtureIteration),
	]);
	if (snapshot !== null && args.deviceCases !== undefined)
		instances.set(
			"casedb",
			caseDatabaseInstance(snapshot, args.deviceCases.caseTypes),
		);
	return evaluate(
		serializeWire(wire, { target: "preview" }).text,
		navigationEvalContext(instances, args.session),
	);
}

/* A menu evaluates every item's condition on each render over the same
 * snapshot and fixture capture, so their instances are built once each. */
const caseDatabaseInstances = new WeakMap<
	CaseDatabaseSnapshot,
	WeakMap<readonly CaseType[], XPathInstance>
>();

function caseDatabaseInstance(
	snapshot: CaseDatabaseSnapshot,
	caseTypes: readonly CaseType[],
): XPathInstance {
	let byTypes = caseDatabaseInstances.get(snapshot);
	if (byTypes === undefined) {
		byTypes = new WeakMap();
		caseDatabaseInstances.set(snapshot, byTypes);
	}
	let instance = byTypes.get(caseTypes);
	if (instance === undefined) {
		instance = caseDatabaseXPathInstance(snapshot, caseTypes);
		byTypes.set(caseTypes, instance);
	}
	return instance;
}

const fixtureInstances = {
	"dense-id-spans": new WeakMap<
		PreviewLookupData,
		ReadonlyMap<string, XPathInstance>
	>(),
	"covering-index": new WeakMap<
		PreviewLookupData,
		ReadonlyMap<string, XPathInstance>
	>(),
};

function lookupInstances(
	data: PreviewLookupData | undefined,
	fixtureIteration: PreviewSearchSessionValues["fixtureIteration"],
): ReadonlyMap<string, XPathInstance> {
	if (data === undefined) return new Map();
	const cache = fixtureInstances[fixtureIteration ?? "covering-index"];
	let instances = cache.get(data);
	if (!instances) {
		instances = lookupXPathInstances(data, {
			includeFixtureAliases: true,
			fixtureIteration,
		});
		cache.set(data, instances);
	}
	return instances;
}

/** A menu has no form instance and no context node: only the named
 * instances the device holds when it builds the menu, counting day numbers
 * from its platform's epoch. */
function navigationEvalContext(
	instances: ReadonlyMap<string, XPathInstance>,
	session: PreviewSearchSessionValues,
): EvalContext {
	return {
		contextPath: "",
		position: 1,
		getValue: () => undefined,
		resolveXPathInstance: (instanceId) => instances.get(instanceId),
		invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
		dayNumberEpoch: dayNumberEpochOf(session),
	};
}
