import type { OrganizationLevel } from "@/lib/domain";
import { resolveCommCareDatePattern } from "@/lib/domain/dateFormats";
import {
	isMatchAll,
	term as termExpression,
} from "@/lib/domain/expression/builders";
import { choiceValue } from "@/lib/domain/expression/choiceValue";
import {
	activeRowScope,
	type ExpressionContext,
	pushRowScope,
	readsProjectSearchResults,
	withProjectedNode,
} from "@/lib/domain/expression/context";
import {
	DISTANCE_UNITS,
	type DistanceUnit,
	distanceToMeters,
	METERS_PER_DISTANCE_UNIT,
} from "@/lib/domain/expression/distance";
import { GEOPOINT_PROPERTY_PATTERN } from "@/lib/domain/expression/geopoint";
import {
	branchesMixCoercedDays,
	coercedValueRefusal,
	comparisonOperands,
	comparisonPlan,
	type InstantComparisonKind,
	type InstantOperand,
	type InstantOperandMemo,
	instantOperand,
} from "@/lib/domain/expression/instantOperand";
import {
	canonicalizeRelationPath,
	normalizeRelationEvaluationScopes,
} from "@/lib/domain/expression/normalizeRelationEvaluationScopes";
import { isSearchPromptConstraint } from "@/lib/domain/expression/profiles";
import { countedSearchAnswer } from "@/lib/domain/expression/ruleSets";
import { simplifyForEmission } from "@/lib/domain/expression/simplify";
import {
	coreNumericOrdering,
	expressionRowScope,
	scalarDataType,
	typeOf,
} from "@/lib/domain/expression/typeChecker";
import {
	type CallFunction,
	type DatumRef,
	type Expression,
	formPositionField,
	type ItextUnit,
	isExpression,
	isQueriedChoiceSlot,
	isRelationPath,
	isSearchChoiceSlot,
	type PropertyRef,
	type RelationPath,
	restoredCasePosition,
	type SessionContextField,
	submittedAnswerOperand,
	type Term,
} from "@/lib/domain/expression/types";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { Uuid } from "@/lib/domain/uuid";
import { matchModeRunsOnDevice } from "../../csql/matchModes";
import {
	type ComparisonContext,
	type RewriteControl,
	rewriteWithheld,
} from "../../emissionRewrites";
import type { LookupWireNaming } from "../../lookup/naming";
import { lookupReadSteps } from "../../lookup/read";
import {
	ABSENT_CAPABLE_SESSION_CONTEXT_FIELDS,
	CASE_LIST_LOOKUP_COUNT_DATA_NAME,
	CASE_LIST_SEARCH_TEXT_DATA_NAME,
} from "../../sessionContext";
import { USERCASE_CASE_SELECTOR } from "../../usercaseWire";
import { GROUPS_INSTANCE, workerGroupFieldSteps } from "../../workerGroupsWire";
import {
	type CaptureUrlTarget,
	captureUrlCalculate,
} from "../../xform/captureUrlNode";
import {
	type FormNodeProjection,
	formBindCoordinate,
} from "../formNodeProjection";
import { w } from "./builders";
import {
	emptiableRows,
	guardAbsentNode,
	guardChecklistPair,
	guardNodeSetConsumer,
	guardValue,
} from "./emptyRows";
import { formReadToWire, placeBindingWithheld } from "./formReads";
import { normalizeGeopoint, validGeopointCenter } from "./geopoint";
import {
	locationsInstance,
	lookupInstance,
	searchInputInstance,
	selectedCasesInstance,
	sessionInstance,
} from "./instances";
import {
	datetimeCoerceValue,
	deviceInstantText,
	type InstantEmission,
	instantOperandWire,
	mayHoldInstantText,
	storedDatetimeValue,
} from "./instant";
import {
	buildAncestorJoinNodeset,
	buildSubcaseJoinNodeset,
	caseById,
	caseNodes,
	casePropertyStep,
	DEFAULT_INSTANCE_ROOT,
	descendOnDeviceCaseAnchor,
	type InstanceRoot,
	immediateRelationPresence,
	type OnDeviceCaseAnchor,
	onDeviceAnchorCaseId,
	ROOT_ON_DEVICE_CASE_ANCHOR,
} from "./rowScope";
import type { WireComparison, WireExpr, WirePath, WireStep } from "./tree";

export type SearchInputInstanceId = `search-input:${string}`;
export type WireTarget =
	| "xform"
	| "suite"
	| "hq-json"
	| "csql-runtime"
	| "preview";

export interface WireTermBindings {
	/** The form node at which a case operation’s expression is written. */
	readonly caseOperationTargetPath?: readonly string[];
	/** Concrete Preview answers and generated case-operation nodes outside the authored graph. */
	readonly formFields?: ReadonlyMap<Uuid, WireExpr>;
	/** The target of a Hidden Value that computes the current capture's link. */
	readonly attachmentTarget?: CaptureUrlTarget;
	readonly previewAttachmentPrefix?: string;
	readonly formRepeatPositions?: ReadonlyMap<
		Uuid,
		{ readonly relative: WirePath; readonly absolute: WirePath }
	>;
	readonly formCaseProperty?: (caseType: string, property: string) => WireExpr;
	readonly operationIds?: ReadonlyMap<Uuid, WireExpr>;
	/** The generated iteration row's ID, at the expression's own XForm node. */
	readonly selectedCaseRowId?: WireExpr;
	readonly operationIdAt?: (
		uuid: Uuid,
		context: ExpressionContext,
	) => WireExpr | undefined;
	readonly rootCaseIdWireExpr?: WireExpr;
	readonly caseProperty?: (
		property: PropertyRef,
		root: InstanceRoot,
		scope: "root" | "related",
	) => WireExpr | undefined;
	readonly emitSelfProperty?: (property: PropertyRef) => WireExpr;
	readonly userPropertySlugs?: ReadonlyMap<Uuid, string>;
	/** Preview can supply its existing identity fallback when no restored worker
	 * record exists. Returning undefined preserves the native record selector. */
	readonly workerProperty?: (property: string) => WireExpr | undefined;
	readonly searchInputNames?: ReadonlyMap<Uuid, string>;
	readonly searchInputInstanceId?: SearchInputInstanceId;
	readonly searchAnswerInstances?: ReadonlyMap<Uuid, SearchInputInstanceId>;
	readonly searchResultInstances?: ReadonlyMap<Uuid, `results:${string}`>;
	readonly searchResultInstance?: Exclude<InstanceRoot, "casedb">;
	readonly datumId?: (datum: DatumRef) => string | undefined;
	/** The value a read of the session datum `id` takes in place of
	 *  `instance('commcaresession')/session/data/<id>`: a stack `<create>`
	 *  evaluates every datum in the linking form's session, so a function
	 *  datum carries an earlier datum of its own frame by that datum's value
	 *  (HQ's `workflow.py::_replace_session_references_in_stack`). */
	readonly sessionDatumValue?: (id: string) => WireExpr;
	readonly itextId?: (unit: ItextUnit) => string | undefined;
	readonly locationPropertySlugs?: ReadonlyMap<Uuid, string>;
	readonly organizationLevels?: Readonly<Record<string, OrganizationLevel>>;
	readonly lookup?: {
		readonly naming: LookupWireNaming;
		readonly instanceScope: "xform" | "suite";
		readonly rowScope?: {
			readonly tableId: LookupTableId;
			readonly caseAnchor: OnDeviceCaseAnchor;
		};
	};
}
export interface WireBuildContext {
	readonly target: WireTarget;
	readonly types: ExpressionContext;
	readonly form?: FormNodeProjection;
	readonly root?: InstanceRoot;
	readonly anchor?: OnDeviceCaseAnchor;
	readonly bindings?: WireTermBindings;
	readonly overrides?: ReadonlyMap<Expression, WireExpr>;
	/** Rewrites the print leaves out or reports (`emissionRewrites.ts`).
	 *  Absent, every rewrite stands and nothing is reported. */
	readonly rewrites?: RewriteControl;
}
type Context = WireBuildContext &
	ComparisonContext & {
		readonly anchor: OnDeviceCaseAnchor;
		readonly bindings: WireTermBindings;
		/** Physical steps below the last referenceable node of a generated bind. */
		readonly sourceSuffix?: readonly string[];
		/** Inside an operand of a comparison by day (a casedb system date against
		 * a day-aligned operand): a `datetime-coerce` there is Core's `date()`. It
		 * reaches only the operand's own branches, never their conditions. */
		readonly dayComparison?: true;
		/** A preceding count in an AND proved the Search instance has rows. */
		readonly hasSearchAnswer?: true;
		/** The operands this lowering has classified, per typing context, so an
		 * expression met again (a `switch` subject, a side `in` or `between`
		 * shares) is classified once. */
		readonly instants: WeakMap<ExpressionContext, InstantOperandMemo>;
	};
const comparison: Record<
	"eq" | "neq" | "lt" | "lte" | "gt" | "gte",
	WireComparison
> = { eq: "=", neq: "!=", lt: "<", lte: "<=", gt: ">", gte: ">=" };
export function sessionContextPath(field: SessionContextField): WirePath {
	return w.instance(sessionInstance(), [
		w.step("session"),
		w.step("context"),
		w.step(field),
	]);
}

/** Lower admitted domain expressions once. Serializers own every lexical choice. */
export function toWire(expr: Expression, ctx: WireBuildContext): WireExpr {
	if (expr.kind === "call" && expr.fn === "device-datetime-default") {
		const slot = ctx.types.slot;
		if (
			expr.args.length !== 1 ||
			ctx.types.ruleSet !== "form" ||
			slot.entity !== "field" ||
			slot.slot !== "default_value"
		)
			throw new Error(
				"The device's starting value needs a Date and time bind.",
			);
		expr = expr.args[0];
	}
	const { normalized, context } = prepareWire(expr, ctx);
	// Core parses each itemset expression with XPathReference.getPathExpr.
	if (isQueriedChoiceSlot(ctx.types.slot.slot)) {
		const path = emitExpression(normalized, context, "nodes");
		if (path.k !== "path")
			throw new Error(
				"A choice source and each value read from it must identify nodes.",
			);
		return path;
	}
	return emitExpression(normalized, context);
}
/** `toWire` for a consumer that reads the expression as a node-set: a
 * detail's `nodeset`, which Core evaluates as the rows it lists. A read of an
 * instance built from its rows alone stays bare there, as it does inside
 * `count`, since Core counts an empty instance's rows as none and the value
 * guard's `''` branch is no node-set. */
export function toWireNodes(expr: Expression, ctx: WireBuildContext): WireExpr {
	const { normalized, context } = prepareWire(expr, ctx);
	return emitExpression(normalized, context, "nodes");
}
/**
 * A date and time written to a case, as the text CommCare HQ stores
 * (`instant.ts::storedDatetimeValue`): `expr` classified leaf by leaf in its
 * slot, each leaf printed as `toWire` prints it. `clock` names the node that
 * reads a typed leaf holding `now()` once.
 */
export function storedDatetimeWire(
	expr: Expression,
	ctx: WireBuildContext,
	clock?: (leaf: Expression) => WireExpr | undefined,
): WireExpr {
	const { normalized, context } = prepareWire(expr, ctx);
	return storedDatetimeValue(
		instantOperand(normalized, context.types, { memo: instantMemo(context) }),
		instantEmission(context),
		clock,
	);
}
/**
 * A value cast into a node bound `xsd:dateTime` as it starts (a question's
 * starting value, a preload among them, or a Hidden Value's default), as
 * `toWire` prints it, read through `instant.ts::deviceInstantText` where it
 * can hold date-and-time text: Core casts the starting value through its
 * date-and-time parse, which keeps the written date, so CommCare HQ's UTC
 * text would open a day away wherever the device's date for the moment is
 * not the UTC one, and saving the form unchanged would move the case's value
 * by that day. A typed value is cast as it is.
 */
export function startingDatetimeWire(
	expr: Expression,
	ctx: WireBuildContext,
): WireExpr {
	if (expr.kind === "call" && expr.fn === "device-datetime-default")
		return toWire(expr, ctx);
	const { normalized, context } = prepareWire(expr, ctx);
	return deviceTemporalValue(normalized, context);
}
/** The context `toWire` emits in, and the expression normalized in it. */
function suppliedSearchChoiceInstance(
	supplier: Uuid | undefined,
	types: ExpressionContext,
): SearchInputInstanceId | undefined {
	const name =
		supplier === undefined
			? undefined
			: types.searchChoiceSuppliers?.get(supplier);
	return name === undefined ? undefined : `search-input:results:${name}`;
}

function prepareWire(
	expr: Expression,
	ctx: WireBuildContext,
): { readonly normalized: Expression; readonly context: Context } {
	const bindings = ctx.bindings ?? {};
	const target = bindings.caseOperationTargetPath;
	// The writer knows the complete path even during layout discovery,
	// when the projection names only the authored part of that path.
	const bind =
		target !== undefined && ctx.form !== undefined
			? formBindCoordinate(ctx.form, target)
			: undefined;
	if (target !== undefined && bind === undefined)
		throw new Error("The case bind is outside the supplied form projection.");
	const sourceNode =
		bind?.sourceNode ??
		(ctx.types.profile.scope === "submission"
			? (ctx.types.sourceNode ?? ctx.form?.graph.root)
			: undefined);
	const context: Context = {
		...ctx,
		sourceSuffix: bind?.sourceSuffix,
		types:
			sourceNode === undefined
				? ctx.types
				: { ...ctx.types, sourceNode, contextNode: sourceNode },
		instants: new WeakMap(),
		root: ctx.root ?? caseRow(ctx.types)?.root ?? DEFAULT_INSTANCE_ROOT,
		anchor: ctx.anchor ?? ROOT_ON_DEVICE_CASE_ANCHOR,
		bindings: {
			...bindings,
			userPropertySlugs:
				bindings.userPropertySlugs ?? ctx.types.facts.userPropertySlugs,
			searchInputNames:
				bindings.searchInputNames ??
				new Map(
					ctx.types.profile.searchInputs.map((input) => [
						input.uuid,
						input.name,
					]),
				),
			organizationLevels:
				bindings.organizationLevels ?? ctx.types.facts.organizationLevels,
			locationPropertySlugs:
				bindings.locationPropertySlugs ??
				new Map(
					[...ctx.types.facts.locationProperties].map(([uuid, property]) => [
						uuid,
						property.slug,
					]),
				),
		},
	};
	const overrides =
		ctx.overrides === undefined ? undefined : new Map(ctx.overrides);
	const queries = ctx.rewrites?.comparisonQueries;
	const normalized = normalizeRelationEvaluationScopes(
		expr,
		relationScope(context),
		overrides === undefined && queries === undefined
			? undefined
			: (original, replacement) => {
					const override = overrides?.get(original);
					if (override !== undefined) overrides?.set(replacement, override);
					const query = queries?.get(original);
					if (query) queries?.set(replacement, query);
				},
	);
	return { normalized, context: { ...context, overrides } };
}
/**
 * `expr` as `toWire` prints it for a reader that parses it as a date and time
 * (`format-date`, `date()`, a cast into a date-and-time node), read through
 * `instant.ts::deviceInstantText` where a leaf can hold date-and-time text
 * with a written offset, so the parse reads the moment in the device's own
 * date and clock. A form literal is typed by its shape, as a comparison
 * types it.
 */
function deviceTemporalValue(expr: Expression, ctx: Context): WireExpr {
	const value = emitExpression(expr, ctx);
	const operand = instantOperand(expr, ctx.types, {
		memo: instantMemo(ctx),
		...(ctx.types.ruleSet === "form" ? { literals: "shaped" as const } : {}),
	});
	return mayHoldInstantText(operand) ? deviceInstantText(value) : value;
}
/** The classification memo of the context `ctx` types in. */
function instantMemo(ctx: Context): InstantOperandMemo {
	let memo = ctx.instants.get(ctx.types);
	if (memo === undefined) {
		memo = new WeakMap();
		ctx.instants.set(ctx.types, memo);
	}
	return memo;
}

/** Legacy table lookups explicitly capture their one containing case row.
 * Other lexical rows never reach past the active frame. */
function caseRow(types: ExpressionContext) {
	const row = activeRowScope(types);
	return row?.kind === "case"
		? row
		: row?.kind === "table"
			? row.capturedCase
			: undefined;
}
function relationScope(ctx: Context) {
	const row = caseRow(ctx.types);
	return {
		caseTypes: ctx.types.facts.caseTypes,
		...(row?.caseType === undefined ? {} : { currentCaseType: row.caseType }),
	};
}

export function wireLiteral(value: string | number | boolean | null): WireExpr {
	return typeof value === "number"
		? w.num(value)
		: w.str(value === null ? "" : String(value));
}
export function clearLookupRowScope(
	bindings: WireTermBindings,
): WireTermBindings {
	return bindings.lookup?.rowScope === undefined
		? bindings
		: {
				...bindings,
				lookup: {
					naming: bindings.lookup.naming,
					instanceScope: bindings.lookup.instanceScope,
				},
			};
}
function origin(ctx: Context): WireExpr | undefined {
	const row = ctx.bindings.lookup?.rowScope;
	return row === undefined
		? ctx.anchor.kind === "root"
			? ctx.bindings.rootCaseIdWireExpr
			: undefined
		: onDeviceAnchorCaseId(
				row.caseAnchor,
				ctx.root,
				ctx.bindings.rootCaseIdWireExpr,
			);
}
function filterPath(path: WirePath, filter: WireExpr): WirePath {
	const last = path.steps.at(-1);
	if (last === undefined)
		throw new Error("A filtered wire path needs a final step.");
	return w.path(path.root, [
		...path.steps.slice(0, -1),
		{ ...last, predicates: [...last.predicates, filter] },
	]);
}
function related(
	via: RelationPath,
	ctx: Context,
): { via: RelationPath; context: Context } {
	const relation = canonicalizeRelationPath(via, relationScope(ctx));
	return {
		via: relation.via,
		context: {
			...ctx,
			...(ctx.rewrites?.observeComparison && {
				comparisonRelations: [...(ctx.comparisonRelations ?? []), relation.via],
			}),
			// A self count emits its condition inline. Only a traversal puts
			// relative paths and their types in a new candidate row.
			...(relation.via.kind !== "self" && {
				types: pushRowScope(ctx.types, {
					kind: "case",
					root:
						ctx.root === "casedb" || ctx.root === "results"
							? ctx.root
							: "results:inline",
					...(relation.destinationCaseType === undefined
						? {}
						: { caseType: relation.destinationCaseType }),
				}),
				anchor: descendOnDeviceCaseAnchor(ctx.anchor, relation.via),
				bindings: {
					...clearLookupRowScope(ctx.bindings),
					emitSelfProperty: undefined,
				},
			}),
		},
	};
}

function datumPath(datum: DatumRef, ctx: Context): WireExpr {
	const id = ctx.bindings.datumId?.(datum);
	if (id === undefined)
		throw new Error(
			`The '${datum.kind}' session datum has no emitted id in this expression context.`,
		);
	if (ctx.bindings.sessionDatumValue !== undefined)
		return ctx.bindings.sessionDatumValue(id);
	return w.instance(sessionInstance(), [
		w.step("session"),
		w.step("data"),
		w.step(id),
	]);
}

function workerProperty(property: string): WireExpr {
	return w.expansion(
		"worker",
		w.append(USERCASE_CASE_SELECTOR, [w.step(property)]),
	);
}

function locationSteps(
	input: Extract<Term, { kind: "location-field" }>,
	ctx: Context,
): readonly WireStep[] {
	const field = input.field;
	if (typeof field === "string")
		return [field === "id" || field === "type" ? w.attr(field) : w.step(field)];
	if ("level" in field) {
		const level = ctx.bindings.organizationLevels?.[field.level];
		if (level === undefined)
			throw new Error(
				`Organization level '${field.level}' has no emitted location attribute.`,
			);
		return [w.attr(`${level.code}_id`)];
	}
	const slug = ctx.bindings.locationPropertySlugs?.get(field.property);
	if (slug === undefined)
		throw new Error(
			`Location property '${field.property}' has no emitted field name.`,
		);
	return [w.step("location_data"), w.step(slug)];
}

/** A projection appends relative row steps. Outer selected-case callbacks
 * must never intercept this explicitly selected row. */
function rowLeafSteps(input: Term, ctx: Context): readonly WireStep[] {
	switch (input.kind) {
		case "prop":
			if (input.via !== undefined && input.via.kind !== "self")
				throw new Error(
					"A projected property cannot traverse another relation.",
				);
			return [casePropertyStep(input.property)];
		case "choice-row-node":
			if (input.detail === "children") return [w.wildcard()];
			if (input.detail === "search-field-name") return [w.attr("name")];
			return [
				input.detail
					? w.attr(
							input.detail === "record-type"
								? "case_type"
								: input.detail === "group-key"
									? "key"
									: "relationship",
						)
					: w.self(),
			];
		case "restored-links":
			return [
				w.step("index"),
				input.identifier ? w.step(input.identifier) : w.wildcard(),
				...(input.detail
					? [
							w.attr(
								input.detail === "record-type" ? "case_type" : "relationship",
							),
						]
					: []),
			];
		case "restored-property":
			return [
				...(input.parentRow ? [w.parent()] : []),
				input.attribute ? w.attr(input.name) : w.step(input.name),
			];
		case "search-result-field":
			return [w.step(input.name)];
		case "case-row-type":
			return [w.attr("case_type")];
		case "case-index":
			return [w.step("index"), w.step(input.identifier)];
		case "table-column": {
			const lookup = ctx.bindings.lookup;
			if (lookup === undefined)
				throw new Error(
					"A projected table column needs the Project lookup naming catalog.",
				);
			const path = lookupReadSteps(
				lookup.naming.tableFor(input.tableId),
				input.columnId,
			);
			if (input.lookupRowParentDepth) {
				const source = ctx.types.projectedLookupColumn;
				if (
					!source ||
					source.tableId !== input.tableId ||
					source.parentRowDepth !== input.lookupRowParentDepth
				)
					throw new Error(
						"A sibling lookup path needs the row that supplied its selected value.",
					);
				return [
					...Array.from({ length: source.parentRowDepth }, () => w.parent()),
					...path,
				];
			}
			return input.relativeToValue ? path.slice(-1) : path;
		}
		case "worker-group-field":
			return workerGroupFieldSteps(input.field);
		case "location-field":
			return locationSteps(input, ctx);
		default:
			throw new Error(`The '${input.kind}' term is not a projected row value.`);
	}
}

function term(input: Term, ctx: Context): WireExpr {
	const { bindings, root, anchor } = ctx;
	switch (input.kind) {
		case "literal":
			return wireLiteral(input.value);
		case "form-case": {
			if (bindings.formCaseProperty === undefined)
				throw new Error(
					"Selected form record is unavailable in this expression context.",
				);
			return w.expansion(
				"case",
				bindings.formCaseProperty(input.caseType, input.property),
			);
		}
		case "field":
		case "form-node":
		case "repeat-row": {
			const result =
				input.kind === "field" &&
				!ctx.types.inFormStepTest &&
				input.role === undefined &&
				!input.rootWildcard &&
				input.spelling !== "relative" &&
				input.filters === undefined
					? bindings.formFields?.get(input.uuid)
					: undefined;
			// A Save to Case block's binding reads its own repeat's answer from
			// `current()`; an absolute read's relocation there can be withheld.
			if (
				result !== undefined &&
				!(
					result.k === "path" &&
					result.root.k === "current" &&
					ctx.form !== undefined &&
					placeBindingWithheld(input, ctx.types, ctx.form, ctx.rewrites)
				)
			)
				return result;
			if (ctx.form === undefined)
				throw new Error(
					"A form read reached wire emission without the owning form-node projection.",
				);
			return formReadToWire(
				input,
				ctx.types,
				ctx.form,
				(expression, types) => emitExpression(expression, { ...ctx, types }),
				ctx.rewrites,
				ctx.sourceSuffix,
			);
		}
		case "choice":
			return w.str(choiceValue(input, ctx.types.facts.options));
		case "capture-link": {
			// Case writers lower a direct link in their own placement. An authored
			// Hidden Value keeps its role and path and lowers here.
			const slot = ctx.types.slot;
			if (
				slot.entity !== "field" ||
				slot.slot !== "calculate" ||
				ctx.form === undefined
			)
				throw new Error(
					"A capture link reached expression emission outside a Hidden Value calculation.",
				);
			const capture = formReadToWire(
				{ kind: "field", uuid: input.field, spelling: input.spelling },
				ctx.types,
				ctx.form,
				(expression, types) => emitExpression(expression, { ...ctx, types }),
				ctx.rewrites,
			);
			if (
				ctx.target === "preview" &&
				bindings.previewAttachmentPrefix !== undefined
			)
				return captureUrlCalculate(capture, {
					previewAttachmentPrefix: bindings.previewAttachmentPrefix,
				});
			if (bindings.attachmentTarget === undefined) return w.str("");
			return captureUrlCalculate(
				capture,
				bindings.attachmentTarget,
				ctx.types.form?.dataRootName,
			);
		}

		case "case-type":
			return w.str(input.caseType);
		case "search-field-nodes": {
			const instance = searchInputInstance(
				suppliedSearchChoiceInstance(input.supplier, ctx.types) ??
					bindings.searchInputInstanceId ??
					"search-input:results",
			);
			return w.instance(
				input.legacySearchInstance
					? {
							...instance,
							id: "search-input",
							src: "jr://instance/search-input",
						}
					: instance,
				[w.step("input"), input.anyChild ? w.wildcard() : w.step("field")],
			);
		}
		case "choice-row-node":
		case "restored-links":
			return w.context(rowLeafSteps(input, ctx));
		case "restored-property":
			return w.context(rowLeafSteps(input, ctx));
		case "search-result-field":
			return w.context([w.step(input.name)]);
		case "case-row-type":
			return w.context([w.attr("case_type")]);
		case "case-index":
			return w.context([w.step("index"), w.step(input.identifier)]);
		case "selected-case-row-id": {
			if (bindings.selectedCaseRowId === undefined)
				throw new Error("The form change has no selected case iteration.");
			return bindings.selectedCaseRowId;
		}
		case "session-datum":
			return datumPath(input.datum, ctx);
		case "location-level": {
			const level = bindings.organizationLevels?.[input.levelUuid];
			if (level === undefined)
				throw new Error(
					`Organization level '${input.levelUuid}' has no emitted code.`,
				);
			return w.str(level.code);
		}
		case "worker-group-field":
			return w.context(workerGroupFieldSteps(input.field));
		case "location-field":
			return w.context(locationSteps(input, ctx));
		case "prop": {
			if (input.listedCase)
				return w.append(w.current(), [casePropertyStep(input.property)]);
			const self = input.via === undefined || input.via.kind === "self";
			if (self && bindings.emitSelfProperty !== undefined)
				return bindings.emitSelfProperty(input);
			if (input.readReached && input.via?.kind === "ancestor") {
				// The walk starts at the case the slot reads: a case list's row
				// (`current()`), or, in a form, the case its menu chose
				// (`rootCaseIdWireExpr`), since a form bind's `current()` is
				// its own node and holds no index.
				if (bindings.lookup?.rowScope?.caseAnchor.kind === "unaddressable")
					throw new Error(
						`Case property '${input.property}' is read inside a lookup-row filter whose case cannot be addressed from current(). Validation should reject this shape before emission.`,
					);
				return w.append(
					buildAncestorJoinNodeset(
						input.via.via.map(({ identifier }) => ({ identifier })),
						root,
						origin(ctx),
					),
					[casePropertyStep(input.property)],
				);
			}
			const anchored = bindings.caseProperty?.(
				input,
				root,
				anchor.kind === "root" ? "root" : "related",
			);
			if (anchored !== undefined) return anchored;
			const leaf = casePropertyStep(input.property);
			const row = bindings.lookup?.rowScope;
			if (self && row !== undefined) {
				switch (row.caseAnchor.kind) {
					case "root":
						return w.append(
							bindings.rootCaseIdWireExpr === undefined
								? w.current()
								: caseById(bindings.rootCaseIdWireExpr, root),
							[leaf],
						);
					case "ancestor":
						return w.append(
							buildAncestorJoinNodeset(
								row.caseAnchor.via,
								root,
								bindings.rootCaseIdWireExpr,
							),
							[leaf],
						);
					case "unaddressable":
						throw new Error(
							`Case property '${input.property}' is read inside a lookup-row filter whose case cannot be addressed from current(). Validation should reject this shape before emission.`,
						);
				}
			}
			if (self) return w.context([leaf]);
			const via = input.via;
			if (via === undefined || via.kind === "self") return w.context([leaf]);
			switch (via.kind) {
				case "ancestor":
					return w.append(
						buildAncestorJoinNodeset(via.via, root, origin(ctx)),
						[leaf],
					);
				case "subcase":
					return w.append(
						buildSubcaseJoinNodeset(
							via.identifier,
							root,
							via.ofCaseType,
							origin(ctx),
						),
						[leaf],
					);
				case "any-relation":
					throw new Error(
						"An any-relation scalar read reached wire lowering before relation normalization. CommCare Core does not implement XPath union.",
					);
				default: {
					const exhaustive: never = via;
					return exhaustive;
				}
			}
		}
		case "input": {
			const { slot } = ctx.types;
			if (input.originalSearchContext) return w.current();
			// The native query manager sets the current node to this answer.
			// Preview's evaluators read the same node from their answer instance.
			if (
				input.relativeToAnswer &&
				ctx.target !== "preview" &&
				input.supplier === undefined &&
				slot.entity === "module" &&
				slot.slot === "search_input_validation_rule" &&
				slot.member.searchInputUuid === input.searchInputUuid &&
				activeRowScope(ctx.types) === undefined &&
				ctx.types.projectedNode === undefined
			)
				return w.context();
			if (
				ctx.types.profile.searchInputs.some(
					(field) => field.uuid === input.searchInputUuid && field.matchingOnly,
				)
			)
				throw new Error(
					"A parent Search field cannot supply a formula answer.",
				);
			const name = bindings.searchInputNames?.get(input.searchInputUuid);
			if (name === undefined)
				throw new Error(
					`Search input identity '${input.searchInputUuid}' has no current runtime-name binding.`,
				);
			const id =
				bindings.searchAnswerInstances?.get(input.searchInputUuid) ??
				suppliedSearchChoiceInstance(input.supplier, ctx.types) ??
				bindings.searchInputInstanceId ??
				"search-input:results";
			const instance = searchInputInstance(id);
			const path = w.instance(
				input.legacySearchInstance
					? {
							...instance,
							id: "search-input",
							src: "jr://instance/search-input",
						}
					: instance,
				[
					w.step("input"),
					w.step("field", [w.eq(w.context([w.attr("name")]), w.str(name))]),
				],
			);
			// A QueryPrompt parses the whole binding as a node path. Preserve
			// the instance reference, including the legacy Search answer alias.
			return isSearchChoiceSlot(ctx.types.slot.slot)
				? path
				: w.expansion("search", path);
		}
		case "session-user":
			if (input.source === "worker-record")
				return (
					bindings.workerProperty?.(input.field) ?? workerProperty(input.field)
				);
			return w.instance(sessionInstance(), [
				w.step("session"),
				w.step("user"),
				w.step("data"),
				w.step(input.field),
			]);
		case "session-user-property": {
			const slug = bindings.userPropertySlugs?.get(input.userPropertyUuid);
			if (slug === undefined)
				throw new Error(
					`Worker-information property '${input.userPropertyUuid}' has no current saved-name binding.`,
				);
			if (input.source === "worker-record")
				return bindings.workerProperty?.(slug) ?? workerProperty(slug);
			return w.instance(sessionInstance(), [
				w.step("session"),
				w.step("user"),
				w.step("data"),
				w.step(slug),
			]);
		}
		case "session-context": {
			const read = sessionContextPath(input.field);
			return (
				ABSENT_CAPABLE_SESSION_CONTEXT_FIELDS as readonly string[]
			).includes(input.field) &&
				!rewriteWithheld(ctx.rewrites, "absent-session-value-guard")
				? guardAbsentNode(read)
				: read;
		}
		case "session-context-nodes":
			return w.instance(sessionInstance(), [
				w.step("session"),
				w.step("context"),
				w.wildcard(),
			]);
		case "fixed-location":
			return w.str(input.locationUuid);
		case "owner-location-at-level": {
			const levels = bindings.organizationLevels;
			const destination = levels?.[input.levelUuid];
			if (levels === undefined || destination === undefined)
				throw new Error(
					`Organization level '${input.levelUuid}' is not available in this expression context.`,
				);
			let source =
				destination.parentLevelUuid === undefined
					? undefined
					: levels[destination.parentLevelUuid];
			const seen = new Set([destination.uuid]);
			while (source !== undefined && !source.caseFlow.ownsCases) {
				if (seen.has(source.uuid)) break;
				seen.add(source.uuid);
				source =
					source.parentLevelUuid === undefined
						? undefined
						: levels[source.parentLevelUuid];
			}
			if (source === undefined || !source.caseFlow.ownsCases)
				throw new Error(
					`Organization level '${destination.name}' has no case-owning ancestor for an owner reverse hop.`,
				);
			const owner = term(
				{ kind: "prop", caseType: input.ownerCaseType, property: "owner_id" },
				ctx,
			);
			/* Bare: with no places, Core refuses this read when the form opens,
			 * so a transfer never writes a blank owner, and never after the
			 * worker filled the form and the case block is turned away. */
			return {
				...w.instance(locationsInstance(), [
					w.step("locations"),
					w.step("location", [
						w.eq(w.context([w.attr("type")]), w.str(destination.code)),
						w.eq(w.context([w.attr(`${source.code}_id`)]), owner),
					]),
					w.attr("id"),
				]),
				refusesEmpty: true,
			};
		}
		case "table-column": {
			if (input.relativeToValue || input.lookupRowParentDepth)
				return w.context(rowLeafSteps(input, ctx));
			const lookup = bindings.lookup;
			const row = activeRowScope(ctx.types);
			if (lookup === undefined || row?.kind !== "table")
				throw new Error(
					"A lookup-table column term needs an explicit fixture-row scope before wire emission.",
				);
			if (row.tableId !== input.tableId)
				throw new Error(
					`Lookup column reads table '${input.tableId}' inside the row scope of '${row.tableId}'.`,
				);
			return w.context(
				lookupReadSteps(lookup.naming.tableFor(input.tableId), input.columnId),
			);
		}
	}
}

function operand(input: Expression | Term, ctx: Context): WireExpr {
	return isExpression(input)
		? emitExpression(input, ctx)
		: guardRows(term(input, ctx), ctx);
}

/** A value read of rows that may be empty, guarded (`emptyRows.ts::guardValue`)
 *  unless the print withholds `empty-rows-guard`. */
function guardRows(read: WireExpr, ctx: Context): WireExpr {
	if (emptiableRows(read) === undefined) return read;
	return rewriteWithheld(ctx.rewrites, "empty-rows-guard")
		? read
		: guardValue(read);
}

function queryContext(expression: Expression, ctx: Context): Context {
	if (
		(expression.kind === "worker-groups" || expression.kind === "locations") &&
		expression.rootOnly
	) {
		return {
			...ctx,
			...(ctx.rewrites?.observeComparison && {
				comparisonProjection: expression,
			}),
			types: withProjectedNode(ctx.types, expression),
			anchor: { kind: "unaddressable" },
			bindings: clearLookupRowScope(ctx.bindings),
		};
	}
	const query = ctx.rewrites?.comparisonQueries?.get(expression);
	const row = expressionRowScope(query ?? expression, ctx.types);
	if (row === undefined)
		throw new Error(
			`The '${expression.kind}' expression has no typed row scope.`,
		);
	// Typing distinguishes the device database from query results. The wire also
	// needs the particular completed query on every join within those rows.
	const source = expression.kind === "project" ? expression.of : expression;
	let root: InstanceRoot | undefined =
		row.kind === "case" ? row.root : undefined;
	if (source.kind === "cases" && source.source === "search-results") {
		root =
			source.supplier === undefined
				? (ctx.bindings.searchResultInstance ?? "results:inline")
				: ctx.bindings.searchResultInstances?.get(source.supplier);
		if (root === undefined)
			throw new Error(
				"The form entry is missing the search that supplies these cases.",
			);
	}
	return {
		...ctx,
		types: pushRowScope(ctx.types, row),
		...(root === undefined ? {} : { root }),
		anchor: { kind: "unaddressable" },
		bindings: {
			...clearLookupRowScope(ctx.bindings),
			emitSelfProperty: undefined,
			caseProperty: undefined,
			rootCaseIdWireExpr: undefined,
		},
	};
}

/** One side of a comparison, emitted once in each spelling it is used in,
 * so `in`, `between` and `switch` share it across their comparisons. */
interface ComparisonSide {
	readonly expression: Expression;
	readonly operand: InstantOperand;
	bare?: WireExpr;
	day?: WireExpr;
	lowered?: WireExpr;
}
function comparisonSide(
	expression: Expression,
	ctx: Context,
	operand: InstantOperand = instantOperand(expression, ctx.types, {
		memo: instantMemo(ctx),
	}),
): ComparisonSide {
	return { expression, operand };
}
function instantEmission(ctx: Context): InstantEmission {
	return {
		value: (expression) => emitExpression(expression, ctx),
		condition: (condition) =>
			emitExpression(
				normalizeRelationEvaluationScopes(condition, relationScope(ctx)),
				ctx,
			),
		switchTests: (expression) => switchTests(expression, ctx),
	};
}
/** A comparison as a device must run it: two moments in integer
 * microseconds, two days, or as written (`instantOperand.ts::comparisonPlan`). */
function compareSides(
	kind: InstantComparisonKind,
	left: ComparisonSide,
	right: ComparisonSide,
	ctx: Context,
): WireExpr {
	const plan = comparisonPlan(kind, left.operand, right.operand);
	const wire = (side: ComparisonSide): WireExpr => {
		switch (plan) {
			case "lowered":
				side.lowered ??= instantOperandWire(side.operand, instantEmission(ctx));
				return side.lowered;
			case "day":
				side.day ??= emitExpression(side.expression, {
					...ctx,
					dayComparison: true,
				});
				return side.day;
			case "bare":
				side.bare ??= emitExpression(side.expression, ctx);
				return side.bare;
		}
	};
	const result = w.cmp(comparison[kind], wire(left), wire(right));
	ctx.rewrites?.observeComparison?.(result, plan === "lowered", ctx);
	return result;
}
/** A `datetime-coerce` printed as a value (`instant.ts::datetimeCoerceValue`),
 * where `instantOperand.ts::coercedValueRefusal`, the checker's own test,
 * finds one value a device prints for it. */
function coercedValue(operand: InstantOperand, ctx: Context): WireExpr {
	const refusal = coercedValueRefusal(operand);
	if (refusal !== undefined)
		throw new Error(
			refusal.kind === "mixed-days"
				? "A date and time coerced from branches some of which a device keeps as a day reached the emitter. The checker should refuse it (branch-values) before emission."
				: "A date and time coerced from a value that names no moment reached the emitter. The checker should refuse it (unreadable-datetime) before emission.",
		);
	return datetimeCoerceValue(operand, instantEmission(ctx));
}

/** Throws where a value-giving node's branches give a day in some and a date
 * and time in another on a device (`instantOperand.ts::branchesMixCoercedDays`,
 * the checker's own test). */
function refuseMixedDays(branches: readonly Expression[], ctx: Context): void {
	if (branchesMixCoercedDays(branches, ctx.types))
		throw new Error(
			"A value whose branches give a day in some and a date and time in another reached the emitter. The checker should refuse it (branch-values) before emission.",
		);
}

/** Each case's test of a `switch`, its subject emitted once. */
function switchTests(
	expr: Extract<Expression, { kind: "switch" }>,
	ctx: Context,
): readonly WireExpr[] {
	const on = comparisonSide(expr.on, ctx);
	return expr.cases.map((entry) =>
		compareSides(
			"eq",
			on,
			comparisonSide(termExpression(entry.when), ctx),
			ctx,
		),
	);
}

/** How the enclosing expression consumes a lowered value: Core unpacks a
 * `value`, and reads `nodes` as the node-set itself (`count`, a node-set
 * argument that needs no guard, a branch passed through to either). */
type Use = "value" | "nodes";

/** How each node-set argument Core reads whole (`expressionFunctions.ts`,
 * `manyArguments`) takes an instance read. `value`: the guarded read, whose
 * `''` these functions read as they read an empty set: `join`, `concat`,
 * `join-chunked` and `checklist` read one empty string; `min` and `max`
 * read it as NaN, their answer for no values; `distinct-values` and
 * `index-of` split it into no values (`FunctionUtils.getSequence` →
 * `DataUtil.splitOnSpaces`). `jointly`: `weighted-checklist` reads its pair
 * as node-sets only when both are (`emptyRows.ts::guardChecklistPair`): two
 * paths are guarded together, reading what Core reads for two empty sets, no
 * flags and so no weight; a path beside a value takes the `''` guard. A constant: the argument stays bare and the call
 * is guarded (`emptyRows.ts::guardNodeSetConsumer`), reading that constant
 * when there are no rows, since `sum` refuses anything but a node-set.
 * `nodes`: the argument stays bare, since Core refuses `position` of an
 * empty set too (`XPathPositionFunc.evalBody`) and never reads `depend`'s
 * later arguments. */
const NODE_SET_ARGUMENT: Partial<
	Record<string, "value" | "nodes" | "jointly" | { readonly empty: WireExpr }>
> = {
	join: "value",
	"join-chunked": "value",
	checklist: "value",
	min: "value",
	max: "value",
	"distinct-values": "value",
	"index-of": "value",
	"weighted-checklist": "jointly",
	sum: { empty: w.num(0) },
	position: "nodes",
	depend: "nodes",
};

function emitCall(
	fn: Exclude<CallFunction, "normalize-space" | "device-datetime-default">,
	callArgs: readonly Expression[],
	ctx: Context,
	use: Use,
): WireExpr {
	const spec = FUNCTION_REGISTRY.get(fn);
	const many = spec?.manyArguments?.(callArgs.length);
	const passThrough = spec?.passThrough?.(callArgs.length);
	const argument = NODE_SET_ARGUMENT[fn] ?? "nodes";
	const guarded: number[] = [];
	const args = callArgs.map((arg, index) => {
		if (many?.has(index) === true) {
			if (argument === "value") return emitExpression(arg, ctx);
			if (argument !== "nodes" && argument !== "jointly") guarded.push(index);
			return emitExpression(arg, ctx, "nodes");
		}
		return emitExpression(
			arg,
			ctx,
			passThrough?.has(index) === true ? use : "value",
		);
	});
	if (argument === "jointly" && many !== undefined && many.size > 0) {
		const at = [...many];
		const withSets = (sets: readonly WireExpr[]) =>
			w.call(
				fn,
				args.map((arg, index) => {
					const position = at.indexOf(index);
					return position < 0 ? arg : (sets[position] ?? arg);
				}),
			);
		let guards = false;
		const checked = guardChecklistPair(
			at.flatMap((index) => args[index] ?? []),
			withSets,
			withSets(at.map(() => w.str(""))),
			() => {
				guards = true;
			},
		);
		return guards && rewriteWithheld(ctx.rewrites, "empty-rows-guard")
			? w.call(fn, args)
			: checked;
	}
	if (fn === "replace") return w.authoredPattern(fn, args);
	if (typeof argument === "string") return w.call(fn, args);
	// Each guarded argument wraps the call built from the ones inside it, so
	// every argument's rows are counted and each branch counts only its own.
	let guards = false;
	const onGuard = () => {
		guards = true;
	};
	const guardFrom = (at: number, built: readonly WireExpr[]): WireExpr => {
		const index = guarded[at];
		const nodes = index === undefined ? undefined : built[index];
		if (index === undefined || nodes === undefined) return w.call(fn, built);
		return guardNodeSetConsumer(
			nodes,
			(inner) =>
				guardFrom(
					at + 1,
					built.map((arg, position) => (position === index ? inner : arg)),
				),
			argument.empty,
			undefined,
			onGuard,
		);
	};
	const consumed = guardFrom(0, args);
	return guards && rewriteWithheld(ctx.rewrites, "empty-rows-guard")
		? w.call(fn, args)
		: consumed;
}

function emitExpression(
	expr: Expression,
	ctx: Context,
	use: Use = "value",
): WireExpr {
	const lowered = lowerExpression(expr, ctx, use);
	if (ctx.hasSearchAnswer && expr.kind === "term" && expr.term.kind === "input")
		return lowered;
	return use === "value" ? guardRows(lowered, ctx) : lowered;
}

function lowerExpression(expr: Expression, ctx: Context, use: Use): WireExpr {
	const overridden = ctx.overrides?.get(expr);
	if (overridden !== undefined) return overridden;
	if (
		ctx.dayComparison === true &&
		expr.kind !== "datetime-coerce" &&
		expr.kind !== "if" &&
		expr.kind !== "coalesce" &&
		expr.kind !== "switch"
	)
		return lowerExpression(expr, { ...ctx, dayComparison: undefined }, use);
	const plain: Context =
		ctx.dayComparison === true ? { ...ctx, dayComparison: undefined } : ctx;
	const emit = (input: Expression) => emitExpression(input, ctx);
	const val = emit;
	const pred = emit;
	switch (expr.kind) {
		case "negate":
			return w.neg(emit(expr.value));
		case "call": {
			if (expr.fn === "device-datetime-default")
				throw new Error(
					"The device's starting value needs a Date and time bind.",
				);
			const repeat = formPositionField(expr);
			const positioned =
				repeat === undefined
					? undefined
					: ctx.bindings.formRepeatPositions?.get(repeat.uuid);
			if (positioned !== undefined)
				return w.call("position", [
					repeat?.spelling === "absolute"
						? positioned.absolute
						: positioned.relative,
				]);
			const slot = ctx.types.slot;
			if (
				expr.fn === "string" &&
				submittedAnswerOperand(expr) !== undefined &&
				slot.entity === "module" &&
				slot.slot === "case_list_column_expression" &&
				slot.member.branch === "search-result"
			)
				return w.call("string", [emitExpression(expr.args[0], ctx, "nodes")]);
			return expr.fn === "normalize-space"
				? w.call("replace", [
						w.call("replace", [
							emit(expr.args[0]),
							w.str("[ \\t\\r\\n]+"),
							w.str(" "),
						]),
						w.str("^ | $"),
						w.str(""),
					])
				: emitCall(expr.fn, expr.args, ctx, use);
		}
		case "here":
			return w.call("here");
		case "case-list-lookup-count": {
			const nodes = (predicates: readonly WireExpr[] = []) =>
				w.instance(sessionInstance(), [
					w.step("session"),
					w.step("data"),
					w.step(CASE_LIST_LOOKUP_COUNT_DATA_NAME, predicates),
				]);
			const result = rewriteWithheld(
				ctx.rewrites,
				"lookup-count-singleton-index",
			)
				? nodes()
				: nodes([w.num(1)]);
			// Neither an absent count nor an unexpected second supplier is a number.
			return w.call("if", [
				w.eq(w.call("count", [nodes()]), w.num(1)),
				w.call("number", [result]),
				w.str(""),
			]);
		}
		case "case-list-lookup-counts":
			return w.instance(sessionInstance(), [
				w.step("session"),
				w.step("data"),
				w.step(
					CASE_LIST_LOOKUP_COUNT_DATA_NAME,
					expr.position === undefined ? [] : [w.num(expr.position)],
				),
			]);
		case "case-list-search-text": {
			// `if(count(P) > 0, P[1], '')`: Android can leave the same text on
			// two frame steps, where a bare read of `P` throws.
			const nodes = (predicates: readonly WireExpr[] = []) =>
				w.instance(sessionInstance(), [
					w.step("session"),
					w.step("data"),
					w.step(CASE_LIST_SEARCH_TEXT_DATA_NAME, predicates),
				]);
			return rewriteWithheld(ctx.rewrites, "absent-session-value-guard")
				? nodes()
				: guardAbsentNode(nodes([w.num(1)]), nodes());
		}
		case "detail-language":
			return { k: "detail-language-var" };
		case "case-text":
			return { k: "case-text-variable", textUuid: expr.textUuid };
		case "itext": {
			const id = ctx.bindings.itextId?.(expr.unit);
			if (id === undefined)
				throw new Error(
					`The translation unit for field '${expr.unit.field}' has no emitted text id.`,
				);
			return w.call("jr:itext", [w.str(id)]);
		}
		case "choice-name": {
			const path = ctx.form?.path({ kind: "field", uuid: expr.field });
			if (path === undefined)
				throw new Error(
					`Choice field '${expr.field}' has no emitted form path.`,
				);
			return w.call("jr:choice-name", [
				emit(expr.value),
				w.str(path.toXPath()),
			]);
		}
		case "cases": {
			const child = queryContext(expr, ctx);
			const position = restoredCasePosition(expr);
			const explicitWholeRoster =
				expr.source === "search-results" &&
				expr.includeRelatedSearchRows &&
				!expr.currentSearchResultRow &&
				!expr.where.length &&
				position === undefined &&
				ctx.types.slot.slot === "case_list_column_expression" &&
				ctx.types.slot.member.branch === "search-result";
			return caseNodes(child.root, [
				...(expr.source === "search-results" &&
				!expr.includeRelatedSearchRows &&
				!readsProjectSearchResults(ctx.types, expr.supplier)
					? [
							w.not(
								w.eq(
									w.context([w.step("commcare_is_related_case")]),
									w.call("true"),
								),
							),
						]
					: []),
				...(explicitWholeRoster ? [w.call("true")] : []),
				...expr.where.map((where) => emitExpression(where, child)),
				...(position === undefined ? [] : [w.num(position)]),
			]);
		}
		case "table-rows": {
			const lookup = ctx.bindings.lookup;
			if (lookup === undefined)
				throw new Error(
					"A lookup-row query needs the Project lookup naming catalog.",
				);
			const table = lookup.naming.tableFor(expr.tableId);
			const child = queryContext(expr, ctx);
			const predicates = expr.where.map((where) =>
				emitExpression(where, child),
			);
			return w.instance(
				lookupInstance(expr.tableId, lookup.naming, lookup.instanceScope),
				[
					w.step(table.listElementName),
					expr.anyChildRow
						? w.wildcard(predicates)
						: w.step(table.rowElementName, predicates),
				],
			);
		}
		case "worker-groups": {
			const child = queryContext(expr, ctx);
			const filters = expr.where.map((where) => emitExpression(where, child));
			if (expr.rootOnly)
				return w.instance(GROUPS_INSTANCE, [w.step("groups", filters)]);
			return w.instance(GROUPS_INSTANCE, [
				w.step("groups"),
				w.step("group", filters),
			]);
		}
		case "locations": {
			const child = queryContext(expr, ctx);
			const filters = expr.where.map((where) => emitExpression(where, child));
			if (expr.rootOnly)
				return w.instance(locationsInstance(), [w.step("locations", filters)]);
			return w.instance(locationsInstance(), [
				w.step("locations"),
				w.step("location", filters),
			]);
		}
		case "selected-cases": {
			const id = ctx.bindings.datumId?.({
				kind: "selected-case",
				module: expr.module,
			});
			if (id === undefined)
				throw new Error(
					`The selected cases for module '${expr.module}' have no emitted datum id.`,
				);
			return w.instance(selectedCasesInstance(id), [
				w.step("results"),
				w.step("value"),
			]);
		}
		case "filtered-nodes": {
			const base = emitExpression(expr.of, ctx, "nodes");
			const step = base.k === "path" ? base.steps.at(-1) : undefined;
			if (base.k !== "path" || !step)
				throw new Error("A choice filter needs a named path step.");
			const selected = {
				...ctx,
				...(ctx.rewrites?.observeComparison && {
					comparisonProjection: expr.of,
				}),
				types: withProjectedNode(ctx.types, expr.of),
				anchor: { kind: "unaddressable" } as const,
			};
			return {
				...base,
				steps: [
					...base.steps.slice(0, -1),
					{
						...step,
						predicates: [
							...step.predicates,
							...expr.where.map((p) => emitExpression(p, selected)),
						],
					},
				],
			};
		}
		case "project": {
			const base = emitExpression(expr.of, ctx, "nodes");
			if (base.k !== "path")
				throw new Error(
					"A row projection must lower from a selected node-set path.",
				);
			return w.append(
				base,
				rowLeafSteps(expr.value, queryContext(expr.of, ctx)),
			);
		}
		case "value-list":
			throw new Error(
				"A CSQL value list cannot be emitted as on-device XPath.",
			);
		case "term": {
			const input = expr.term;
			// A reached read walks its links to whatever case each reaches, of any type: no
			// declared destination to canonicalize it toward.
			if (
				input.kind !== "prop" ||
				input.via === undefined ||
				input.via.kind === "self" ||
				input.readReached
			)
				return term(input, ctx);
			const scope = relationScope(ctx);
			const relation = canonicalizeRelationPath(input.via, {
				...scope,
				currentCaseType: scope.currentCaseType ?? input.caseType,
			});
			return term({ ...input, via: relation.via }, ctx);
		}
		case "today":
			if (expr.clock === "project-space")
				throw new Error(
					"The project space’s day is read on the search server.",
				);
			return w.call("today");
		case "now":
			return expr.clock === undefined
				? w.call(expr.kind)
				: w.form([
						"meta",
						expr.clock === "form-start" ? "timeStart" : "timeEnd",
					]);
		case "acting-user":
			return w.form(["meta", "userID"]);
		case "unowned":
			return w.str("-");
		case "id-of": {
			const result =
				ctx.bindings.operationIdAt?.(expr.opUuid, ctx.types) ??
				ctx.bindings.operationIds?.get(expr.opUuid);
			if (result === undefined)
				throw new Error(
					`Operation '${expr.opUuid}' has no case-id XPath binding in this expression context.`,
				);
			return result;
		}
		case "date-coerce":
			return w.call("date", [
				expr.deviceReading
					? emit(expr.value)
					: deviceTemporalValue(expr.value, ctx),
			]);
		case "datetime-coerce":
			if (ctx.dayComparison === true)
				return w.call("date", [emitExpression(expr.value, plain)]);
			return coercedValue(
				instantOperand(expr, ctx.types, { memo: instantMemo(ctx) }),
				ctx,
			);
		case "double":
			return w.call("double", [emit(expr.value)]);
		case "arith": {
			const left = emit(expr.left),
				right = emit(expr.right);
			return expr.op === "quotient"
				? w.call("if", [
						w.eq(right, w.num(0)),
						w.div(left, right),
						w.div(w.sub(left, w.mod(left, right)), right),
					])
				: w.arith(expr.op, left, right);
		}
		case "concat":
			return w.call("concat", expr.parts.map(emit));
		case "coalesce":
			refuseMixedDays(expr.values, ctx);
			// Core unpacks every value but the last, which it returns as it evaluates.
			return w.call(
				"coalesce",
				expr.values.map((value, index) =>
					emitExpression(
						value,
						ctx,
						index === expr.values.length - 1 ? use : "value",
					),
				),
			);
		case "if":
			refuseMixedDays([expr.then, expr.else], ctx);
			return w.call("if", [
				emitExpression(
					normalizeRelationEvaluationScopes(expr.cond, relationScope(plain)),
					plain,
				),
				emitExpression(expr.then, ctx, use),
				emitExpression(expr.else, ctx, use),
			]);
		case "switch": {
			refuseMixedDays(
				[...expr.cases.map((entry) => entry.then), expr.fallback],
				ctx,
			);
			const tests = switchTests(expr, plain);
			let result = emitExpression(expr.fallback, ctx, use);
			for (let index = expr.cases.length - 1; index >= 0; index--) {
				const entry = expr.cases[index];
				const test = tests[index];
				if (entry === undefined || test === undefined)
					throw new Error("A switch case has no test in its emitted chain.");
				result = w.call("if", [
					test,
					emitExpression(entry.then, ctx, use),
					result,
				]);
			}
			return result;
		}
		case "format-date":
			return w.call("format-date", [
				deviceTemporalValue(expr.date, ctx),
				typeof expr.pattern === "string"
					? w.str(resolveCommCareDatePattern(expr.pattern))
					: emit(expr.pattern),
			]);
		case "date-add": {
			if (typeof expr.interval !== "string")
				throw new Error(
					"A calculated date shift interval can only run in Search.",
				);
			if (expr.interval === "months" || expr.interval === "years")
				throw new Error(
					`Calendar-relative date-add interval '${expr.interval}' cannot run faithfully in JavaRosa's on-device XPath evaluator.`,
				);
			if (scalarDataType(typeOf(expr.date, ctx.types)?.data) === "datetime")
				throw new Error(
					"A date-add with a structurally datetime-typed base cannot use JavaRosa's epoch-day fallback because it would discard the time-of-day.",
				);
			const quantity = emit(expr.quantity);
			const scaled =
				expr.interval === "seconds"
					? w.div(quantity, w.num(86400))
					: expr.interval === "minutes"
						? w.div(quantity, w.num(1440))
						: expr.interval === "hours"
							? w.div(quantity, w.num(24))
							: expr.interval === "weeks"
								? w.mul(quantity, w.num(7))
								: quantity;
			return w.call("date", [
				w.call("floor", [w.add(emit(expr.date), scaled)]),
			]);
		}
		case "count":
			return isRelationPath(expr.via)
				? count(expr.via, expr.where, ctx)
				: w.call("count", [emitExpression(expr.via, ctx, "nodes")]);
		case "table-lookup": {
			const lookup = ctx.bindings.lookup;
			if (lookup === undefined)
				throw new Error(
					"A lookup-table expression reached wire emission without its Project lookup naming catalog.",
				);
			const table = lookup.naming.tableFor(expr.tableId);
			// Withheld, the row filter prints as stored: a `true()` filter
			// included, which the simplified print drops.
			const asStored = rewriteWithheld(
				ctx.rewrites,
				"filter-identities-dropped",
			);
			const where = asStored ? expr.where : simplifyForEmission(expr.where);
			const whereContext = {
				...ctx,
				types: pushRowScope(ctx.types, {
					kind: "table",
					root: "table",
					tableId: expr.tableId,
					...(caseRow(ctx.types) === undefined
						? {}
						: { capturedCase: caseRow(ctx.types) }),
				}),
				bindings: {
					...ctx.bindings,
					lookup: {
						...lookup,
						rowScope: { tableId: expr.tableId, caseAnchor: ctx.anchor },
					},
				},
			};
			const filters =
				!asStored && isMatchAll(where)
					? []
					: [
							emitExpression(
								normalizeRelationEvaluationScopes(where, relationScope(ctx)),
								whereContext,
							),
						];
			return w.instance(
				lookupInstance(expr.tableId, lookup.naming, lookup.instanceScope),
				[
					w.step(table.listElementName),
					w.step(table.rowElementName, [...filters, w.num(1)]),
					...lookupReadSteps(table, expr.resultColumnId),
				],
			);
		}
		case "match-all":
			return w.call("true");
		case "match-none":
			return w.call("false");
		case "and": {
			if (!isSearchPromptConstraint(ctx.types.slot.slot))
				return w.and(...expr.clauses.map(pred));
			// XPathBoolExpr short-circuits from left to right. After a
			// positive field count, reads of the same instance already
			// have the protection of the empty-rows guard. This keeps
			// saved quote checks in their native spelling.
			let scope = ctx;
			const clauses: WireExpr[] = [];
			for (const clause of expr.clauses) {
				clauses.push(emitExpression(clause, scope));
				if (!scope.hasSearchAnswer && countedSearchAnswer(clause))
					scope = { ...scope, hasSearchAnswer: true };
			}
			return w.and(...clauses);
		}
		case "or":
			return w.or(...expr.clauses.map(pred));
		case "not": {
			const blank = expr.clause;
			if (blank.kind !== "is-blank" || blank.spelling === undefined)
				return w.not(pred(blank));
			const value = val(blank.left);
			const filled = w.ne(w.call("string", [value]), w.str(""));
			return blank.spelling === "present-and-not-empty"
				? w.and(w.gt(w.call("count", [value]), w.num(0)), filled)
				: filled;
		}
		case "eq":
		case "neq":
		case "lt":
		case "lte":
		case "gt":
		case "gte": {
			if (expr.heldCoreComparison || coreNumericOrdering(expr, ctx.types)) {
				const result = w.cmp(
					comparison[expr.kind],
					val(expr.left),
					val(expr.right),
				);
				ctx.rewrites?.observeComparison?.(result, false, ctx);
				return result;
			}
			const { left, right } = comparisonOperands(expr, ctx.types, {
				memo: instantMemo(ctx),
			});
			return compareSides(
				expr.kind,
				comparisonSide(expr.left, ctx, left),
				comparisonSide(expr.right, ctx, right),
				ctx,
			);
		}
		case "is-blank": {
			const leaf = val(expr.left);
			const value = w.call("string", [leaf]);
			if (expr.spelling === "present-and-not-empty")
				return w.not(
					w.and(
						w.gt(w.call("count", [leaf]), w.num(0)),
						w.ne(value, w.str("")),
					),
				);
			return expr.spelling === "string-equals-empty"
				? w.eq(value, w.str(""))
				: w.eq(w.call("string-length", [value]), w.num(0));
		}
		case "in": {
			const left = comparisonSide(expr.left, ctx);
			return w.or(
				...expr.values.map((item) =>
					compareSides(
						"eq",
						left,
						comparisonSide(termExpression(item), ctx),
						ctx,
					),
				),
			);
		}
		case "between": {
			const left = comparisonSide(expr.left, ctx);
			const clauses: WireExpr[] = [];
			if (expr.lower !== undefined)
				clauses.push(
					compareSides(
						expr.lowerInclusive ? "gte" : "gt",
						left,
						comparisonSide(expr.lower, ctx),
						ctx,
					),
				);
			if (expr.upper !== undefined)
				clauses.push(
					compareSides(
						expr.upperInclusive ? "lte" : "lt",
						left,
						comparisonSide(expr.upper, ctx),
						ctx,
					),
				);
			if (clauses.length === 0)
				throw new Error(
					"'between' has no bounds; the schema's at-least-one-bound refinement was bypassed.",
				);
			return w.and(...clauses);
		}
		case "match": {
			if (!matchModeRunsOnDevice(expr.mode))
				throw new Error(
					`The '${expr.mode}' match mode is a case-search function that CommCare Core's on-device XPath evaluator does not register.`,
				);
			return w.call("starts-with", [
				operand(expr.property, ctx),
				val(expr.value),
			]);
		}
		case "multi-select-contains": {
			const parts = expr.values.map((item) =>
				w.call("selected", [operand(expr.property, ctx), operand(item, ctx)]),
			);
			return expr.quantifier === "any" ? w.or(...parts) : w.and(...parts);
		}
		case "matches-pattern":
			return w.authoredPattern("regex", [
				val(expr.left),
				typeof expr.pattern === "string"
					? w.str(expr.pattern)
					: emit(expr.pattern),
			]);
		case "when-input-present":
			return w.call("if", [
				w.call("count", [term(expr.input, ctx)]),
				pred(expr.clause),
				w.call("true"),
			]);
		case "exists":
		case "missing": {
			const relation = related(expr.via, ctx);
			const where =
				expr.where === undefined
					? undefined
					: emitExpression(expr.where, relation.context);
			if (relation.via.kind === "self" && where === undefined)
				return w.call(expr.kind === "exists" ? "true" : "false");
			const presence =
				relation.via.kind === "self"
					? (where ?? w.call("true"))
					: immediateRelationPresence(
							relation.via,
							where,
							ctx.root,
							origin(ctx),
						);
			return expr.kind === "exists" ? presence : w.not(presence);
		}
		case "within-distance": {
			const property = term(expr.property, ctx),
				raw = val(expr.center),
				center = normalizeGeopoint(raw);
			const latitude = w.call("double", [
				w.call("selected-at", [property, w.num(0)]),
			]);
			const longitude = w.call("double", [
				w.call("selected-at", [property, w.num(1)]),
			]);
			const distance = w.call("distance", [property, center]);
			return w.and(
				w.call("regex", [property, w.str(GEOPOINT_PROPERTY_PATTERN)]),
				validGeopointCenter(raw, center),
				w.gte(latitude, w.num(-90)),
				w.lte(latitude, w.num(90)),
				w.gte(longitude, w.num(-180)),
				w.lte(longitude, w.num(180)),
				w.gte(distance, w.num(0)),
				w.lte(distance, metersBound(expr.distance, expr.unit, emit)),
			);
		}
		default: {
			const exhaustive: never = expr;
			throw new Error(
				`Unknown expression reached wire emission: ${String(exhaustive)}.`,
			);
		}
	}
}
/**
 * A `within-distance` radius in meters. A fixed radius and unit are one
 * number; a runtime radius is `number(<d>)` and a runtime unit a factor
 * chosen among HQ's nine units (`es/queries.py::DISTANCE_UNITS`), ending in
 * `0 div 0`, so an invalid radius or unit makes the comparison false where
 * HQ's search answers `match-none()`: both find nothing.
 */
function metersBound(
	distance: number | Expression,
	unit: DistanceUnit | Expression,
	emit: (input: Expression) => WireExpr,
): WireExpr {
	if (typeof distance === "number" && typeof unit === "string")
		return w.num(distanceToMeters(distance, unit));
	const radius =
		typeof distance === "number"
			? w.num(distance)
			: w.call("number", [emit(distance)]);
	if (typeof unit === "string")
		return w.mul(radius, w.num(METERS_PER_DISTANCE_UNIT[unit]));
	const read = emit(unit);
	let factor: WireExpr = w.div(w.num(0), w.num(0));
	for (let index = DISTANCE_UNITS.length - 1; index >= 0; index--) {
		const name = DISTANCE_UNITS[index];
		if (name === undefined) continue;
		factor = w.call("if", [
			w.eq(read, w.str(name)),
			w.num(METERS_PER_DISTANCE_UNIT[name]),
			factor,
		]);
	}
	return w.mul(radius, factor);
}
function count(
	via: RelationPath,
	where: Expression | undefined,
	ctx: Context,
): WireExpr {
	const relation = related(via, ctx);
	const child = relation.context;
	const filter =
		where === undefined
			? undefined
			: emitExpression(
					normalizeRelationEvaluationScopes(where, relationScope(child)),
					child,
				);
	const asCount = (condition: WireExpr) =>
		w.call("if", [condition, w.num(1), w.num(0)]);
	if (relation.via.kind === "self")
		return filter === undefined ? w.num(1) : asCount(filter);
	if (relation.via.kind === "ancestor")
		return asCount(
			immediateRelationPresence(relation.via, filter, ctx.root, origin(ctx)),
		);
	const anchorId = origin(ctx) ?? onDeviceAnchorCaseId(ctx.anchor, ctx.root);
	if (anchorId === undefined)
		throw new Error(
			"A child-case count is nested under a relation scope that CommCare Core cannot name. Validation should reject it before wire emission.",
		);
	const nodes = buildSubcaseJoinNodeset(
		relation.via.identifier,
		ctx.root,
		relation.via.ofCaseType,
		anchorId,
	);
	const subcaseCount = w.call("count", [
		filter === undefined ? nodes : filterPath(nodes, filter),
	]);
	if (relation.via.kind === "subcase") return subcaseCount;
	const ancestor: RelationPath = {
		kind: "ancestor",
		via: [
			{
				identifier: relation.via.identifier,
				throughCaseType: relation.via.ofCaseType,
			},
		],
	};
	const ancestorContext = {
		...child,
		anchor: descendOnDeviceCaseAnchor(ctx.anchor, ancestor),
	};
	const ancestorFilter =
		where === undefined
			? undefined
			: emitExpression(
					normalizeRelationEvaluationScopes(where, relationScope(child)),
					ancestorContext,
				);
	return w.add(
		asCount(
			immediateRelationPresence(
				ancestor,
				ancestorFilter,
				ctx.root,
				origin(ctx),
			),
		),
		subcaseCount,
	);
}
