/**
 * Typed case-operation to cx2 XForm emission.
 *
 * Operations live in the authored XForm source (not the local-CCZ-only
 * FormActions splice) so HQ upload and local compilation see the same blocks.
 * Each multiplicity scope gets one `nova_operations` group, a data element
 * with a label-less `<group ref>` control, so HQ's form builder keeps it and
 * every block inside it; each authored operation is a Save to Case block
 * beneath it. Repeated operations are physically spliced into the referenced
 * repeat template, making one case block per iteration without inferring
 * multiplicity from visual placement. Every generated name comes from the
 * form's plan of generated nodes (`generatedNodes.ts`).
 *
 * HQ's form builder imposes two structural rules per parent, and the
 * controls follow them: a parent's controls name its control-bearing data
 * children in data order, and each control sits inside its data parent's
 * control. No block has a control.
 */

import { type Element, isTag } from "domhandler";
import { findOne } from "domutils";
import {
	planFormCaseWire,
	type SaveToCaseBlock,
	saveToCaseBlocks,
} from "@/lib/commcare/casePlacementPlan";
import { XML_ELEMENT_NAME_REGEX } from "@/lib/commcare/constants";
import {
	el,
	type WireElementContext,
	type WireElementSpec,
	xel,
} from "@/lib/commcare/elementBuilders";
import type { FormLinkProjectionContext } from "@/lib/commcare/formLinkProjection";
import {
	validatePropertyName,
	validateXFormPath,
} from "@/lib/commcare/identifierValidation";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	type PlacementSubject,
	placementSubjectKey,
	planBasicSubcases,
	planPlacements,
} from "@/lib/commcare/placement";
import { USERCASE_ID_FUNCTION } from "@/lib/commcare/usercaseWire";
import {
	type CaptureUrlTarget,
	captureUrlCalculate,
	captureUrlNodePath,
} from "@/lib/commcare/xform/captureUrlNode";
import { descendFormPathIntoField } from "@/lib/commcare/xform/formPath";
import { saveToCaseActions } from "@/lib/commcare/xform/saveToCaseActions";
import {
	analyzeCaseOperationTargetOrder,
	caseOperationConditionalGuardUuids,
	caseOperationsInSubmissionOrder,
} from "@/lib/doc/caseOperationOrder";
import {
	AUTHORED_CASE_ID_VERSION,
	authoredCaseIdPrefix,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	type CaseOperation,
	type CaseOperationWrite,
	type CaseTarget,
	caseIdScopeWithOrigin,
	caseOperationRunsPerSelectedCase,
	caseSelectionCardinality,
	caseWriteValueField,
	effectiveCaseTypes,
	formCaseWriteViews,
	isCaseScalarTextProperty,
	isViewAt,
	linkRequiresTypeGuard,
	MAX_AUTHORED_CASE_KEY_LENGTH,
	MAX_CASE_SCALAR_TEXT_LENGTH,
	moduleUuidOfForm,
	operationTarget,
	orderedCaseOperations,
	orderHeldCaseChangeSiblings,
	organizationLevelsOf,
	type Uuid,
	userPropertySlugsByUuid,
} from "@/lib/domain";
import {
	caseSlotFacts,
	ownOrCreateBlockShape,
	type SaveToCaseBlockSegment,
} from "@/lib/domain/basicCaseSlots";
import { CASE_SCALAR_BOUNDARY_CODE_UNIT_PATTERN } from "@/lib/domain/caseScalarText";
import { caseWriteCalendarDayRead } from "@/lib/domain/caseWriteViews";
import { copiesRestoredCalendarDay } from "@/lib/domain/expression/chosenCase";
import type {
	Expression,
	FormExpressionSlotRef,
	PropertyRef,
} from "@/lib/domain/expression/types";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { fieldValueType, writesMoment } from "@/lib/domain/fieldValueType";
import {
	fixedRetypeGuardType,
	guardTypeExpressionOf,
	savedSkippedGuardType,
} from "@/lib/domain/forms";
import { submissionLayout } from "@/lib/domain/submissionLayout";
import { caseTypeHopMap } from "../caseTypeDepths";
import { w } from "../xpath/wire/builders";
import { toWire, type WireTermBindings } from "../xpath/wire/fromExpression";
import {
	type InstanceSink,
	joinedSelectedCaseIds,
	sessionInstance,
} from "../xpath/wire/instances";
import { typedInstantValue } from "../xpath/wire/instant";
import {
	buildAncestorJoinNodeset,
	caseById,
	casePropertyStep,
	type InstanceRoot,
} from "../xpath/wire/rowScope";
import type { WireExpr, WirePath } from "../xpath/wire/tree";
import {
	type CountPlacementRowNames,
	countPlacementRowPieces,
} from "./countPlacementRow";
import { datetimeCaseValue, datetimeCaseValuePath } from "./datetimeCaseValue";
import { appendChildren, prependChildren, relinkSiblings } from "./domSplice";
import { formCasePropertyRead } from "./formCaseRead";
import type { FormExpressionEmission } from "./formExpressions";
import { FormPath, originalContextWirePath } from "./formPath";
import {
	type GeneratedNodePlan,
	type GuardKind,
	operationGuardKinds,
	trimmedValuePath,
	writesFixedTextColumn,
} from "./generatedNodes";

const CASE_TRANSACTION_XMLNS = "http://commcarehq.org/case/transaction/v2";
const SESSION_CASE_ID = sessionDatum("case_id");
const META_TIME_END = w.form(["meta", "timeEnd"]);
const META_USER_ID = w.form(["meta", "userID"]);

/**
 * On-device half of the shared authored-key identity contract. Invalid keys
 * calculate to the empty id, which Core and HQ both reject atomically; the
 * Preview executor uses `deriveAuthoredCaseId` to surface the same failure
 * before submission. `prefix` is the scope's own unless a caller names the
 * one a source already holds.
 */
export function authoredCaseIdCalculation(
	scope: Parameters<typeof authoredCaseIdPrefix>[0],
	keyExpression: WireExpr,
	prefix: string = authoredCaseIdPrefix(scope),
): WireExpr {
	const length = w.call("string-length", [keyExpression]);
	return w.call("if", [
		w.and(
			w.gt(length, w.num(0)),
			w.lte(length, w.num(MAX_AUTHORED_CASE_KEY_LENGTH)),
		),
		w.call("concat", [w.str(prefix), keyExpression]),
		w.str(""),
	]);
}

/** Normalize fixed-column case text like Java String.trim. */
export function caseScalarTextValueCalculation(
	valueExpression: WireExpr,
): WireExpr {
	return w.call("replace", [
		valueExpression,
		w.str(CASE_SCALAR_BOUNDARY_CODE_UNIT_PATTERN),
		w.str(""),
	]);
}

/** Runtime validity predicate for one fixed-column case scalar. */
export function caseScalarTextValueGuard(
	valueExpression: WireExpr,
	blank: "allow" | "reject",
): WireExpr {
	const length = w.call("string-length", [valueExpression]);
	const within = w.lte(length, w.num(MAX_CASE_SCALAR_TEXT_LENGTH));
	return blank === "allow" ? within : w.and(w.gt(length, w.num(0)), within);
}
function sessionDatum(id: string): WireExpr {
	return w.instance(sessionInstance(), [
		w.step("session"),
		w.step("data"),
		w.step(id),
	]);
}

export interface FieldLocation {
	readonly path: FormPath;
	readonly repeat: Uuid | undefined;
}

interface OperationLocation {
	readonly operation: CaseOperation;
	readonly repeat: Uuid | undefined;
	/** Authored multiplicity scope before the selected-case inner iteration. */
	readonly authoredParentPath: FormPath;
	/** The element the operation's `nova_operations` group stands in. */
	readonly parentPath: FormPath;
	readonly casePath: FormPath;
	readonly selectedCaseIdPath?: FormPath;
}

/** One `nova_operations` or `nova_subcases` group and the controls it holds. */
interface GeneratedGroup {
	readonly parentPath: FormPath;
	readonly name: string;
	readonly path: FormPath;
	readonly children: Element[];
	readonly controls: Element[];
}

type CaseOperationSiblingPlacement =
	| { readonly placement: "prepend" | "append" }
	| { readonly placement: "before"; readonly sibling: string };

export type CaseOperationDataChild = {
	readonly parentPath: FormPath;
	readonly element: Element;
} & (
	| { readonly placement?: "prepend" | "append" }
	| { readonly placement: "before"; readonly sibling: string }
	| { readonly placement: "replace"; readonly following: readonly Element[] }
);

export type CaseOperationBodyChild = {
	/** Undefined means the form body itself. */
	readonly parentPath?: FormPath;
	/**
	 * The adopted root group can stand between its existing controls.
	 */
	readonly element: Element;
} & (
	| { readonly placement: "prepend" | "append" }
	| { readonly placement: "before"; readonly sibling: string }
);

/** Identity and address of a case transaction written into the XForm source. */
export interface CaseOperationSite {
	readonly operation: Uuid;
	readonly casePath: FormPath;
	readonly creates: boolean;
	/** The link path of a separate managed update to an ancestor. */
	readonly via?: string[];
	readonly part?: "own-close";
}

/** The physical selection repeat produced by the case block emitter. */
export interface SelectedCaseOperationScope {
	readonly parent: FormPath;
	readonly row: FormPath;
	readonly ids: FormPath;
	readonly count: FormPath;
	readonly id: FormPath;
	readonly index: FormPath;
	/** The root model-iteration placement exposes the established row count. */
	readonly currentIndex?: FormPath;
	readonly instance: string;
	/** The name of the selected-cases group, and the field it stands in:
	 *  none at the form's root (`Form.caseChangeGroups`' `group` and
	 *  `parent`). */
	readonly container: string;
	readonly parentField?: Uuid;
	/** The groups of the row in the order they are printed, each with the
	 *  names of its children in the order they are printed. */
	readonly rowGroups: readonly {
		readonly group: string;
		readonly children: readonly string[];
	}[];
}

export interface CaseOperationsEmission {
	readonly operations: readonly CaseOperationSite[];
	readonly selections: readonly SelectedCaseOperationScope[];
	readonly dataChildren: readonly CaseOperationDataChild[];
	readonly binds: readonly Element[];
	readonly setvalues: readonly Element[];
	readonly bodyChildren: readonly CaseOperationBodyChild[];
}

/**
 * The case type a registration form creates. `NO_CASE_TYPE` refuses a module
 * that holds a registration form and names no case type, so every document
 * that reaches emission names one here.
 */
function registrationCaseType(moduleCaseType: string | undefined): string {
	if (moduleCaseType === undefined || moduleCaseType === "") {
		throw new Error(
			"buildCaseOperations reached a registration form whose module names no case type. The validator's NO_CASE_TYPE refuses that module, so check that the caller passes the module's case type.",
		);
	}
	return moduleCaseType;
}

/** A Save to Case block: the role and case type HQ's form builder reads it by,
 * and a `<case>` whose children carry the transaction namespace by default. */
function saveToCaseBlock(
	name: string,
	caseType: string | undefined,
	children: Element[],
): Element {
	return el(
		name,
		{
			"vellum:role": "SaveToCase",
			...(caseType !== undefined && { "vellum:case_type": caseType }),
		},
		[
			el(
				"case",
				{
					case_id: "",
					date_modified: "",
					user_id: "",
					xmlns: CASE_TRANSACTION_XMLNS,
				},
				children,
			),
		],
	);
}

function emptyIndexBind(path: FormPath, context: WireElementContext): Element {
	return xel(
		"bind",
		{ xpath: { nodeset: path.toWire(), calculate: w.str("") } },
		context,
	);
}

/** The `@date_modified` and `@user_id` binds every block carries. */
function caseMetaBinds(
	casePath: FormPath,
	context: WireElementContext,
	overrides?: {
		readonly modifiedAt?: WireExpr;
		readonly modifiedBy?: WireExpr;
		readonly blankModifier?: true;
	},
): Element[] {
	return [
		xel(
			"bind",
			{
				attributes: { type: "xsd:dateTime" },
				xpath: {
					nodeset: casePath.attr("date_modified").toWire(),
					calculate: overrides?.modifiedAt ?? META_TIME_END,
				},
			},
			context,
		),
		xel(
			"bind",
			{
				xpath: {
					nodeset: casePath.attr("user_id").toWire(),
					...(overrides?.blankModifier && overrides.modifiedBy === undefined
						? {}
						: { calculate: overrides?.modifiedBy ?? META_USER_ID }),
				},
			},
			context,
		),
	];
}

/**
 * The Save to Case blocks the form's source holds: every subject the form's
 * placements put in Save to Case (`casePlacementPlan.ts::saveToCaseBlocks`,
 * the list `planFormCaseWire` holds), at its held or allocated path. The one exception is the own case of a
 * several-case form that saves nothing: its block would carry no row, so the
 * source holds none, as it holds no shared update without an answer to share.
 */
export function writtenSaveToCaseBlocks(
	doc: BlueprintDoc,
	formUuid: Uuid,
	attachmentTarget: CaptureUrlTarget | null,
): readonly SaveToCaseBlock[] {
	const form = doc.forms[formUuid];
	return saveToCaseBlocks(doc, formUuid).filter((block) => {
		if (block.subject.kind !== "operation") return true;
		const { operationUuid } = block.subject;
		const operation = orderedCaseOperations(form).find(
			(candidate) => candidate.uuid === operationUuid,
		);
		if (operation?.action !== "own") return true;
		if (
			!saveToCaseBlockShape(doc, formUuid, block.subject).includes(
				"selected-cases",
			)
		)
			return true;
		return (
			sharedOwnRows(doc, formUuid, operation, attachmentTarget).length > 0 ||
			(operation.links ?? []).length > 0
		);
	});
}

/**
 * Whether the form's source holds a Save to Case block: some placement of
 * the form is `save-to-case` and its block is written
 * (`writtenSaveToCaseBlocks`). HQ's form builder keeps a Save to Case
 * block's case binds only under the plan privilege `save_to_case`
 * (`views/formdesigner.py::_get_vellum_plugins` loads Vellum's `saveToCase`
 * plugin only then), so publish asks for that privilege for each form this
 * answers for (`planPrivileges.ts`).
 *
 * `linkContext` carries the attachment target the emitter is handed
 * (`expandDoc`'s), since a capture saved as a link is a write only where
 * there is a link to write.
 */
export function formEmitsSaveToCase(
	doc: BlueprintDoc,
	formUuid: Uuid,
	linkContext: Pick<FormLinkProjectionContext, "attachmentTarget">,
): boolean {
	if (doc.forms[formUuid] === undefined) return false;
	return (
		writtenSaveToCaseBlocks(doc, formUuid, linkContext.attachmentTarget)
			.length > 0
	);
}

/**
 * One element of the path from a Save to Case block's scope (the form root
 * or its repeat's row) to the block: the selected-cases repeat and its row
 * where the block runs once per selected case, the scope's
 * `nova_operations` group, the one-row repeat of a root create keyed by an
 * answer, the group carrying the condition of a conditional update or
 * close, and the block itself.
 */
export type { SaveToCaseBlockSegment } from "@/lib/domain/basicCaseSlots";

/**
 * The elements a Save to Case block for `subject` stands under, in order,
 * as `buildCaseOperations` writes them. A held placement whose path has
 * another number of segments no longer names where the block now stands.
 *
 * An operation of a several-case form that works on the loaded cases runs
 * once per selected case; a create keyed by an answer at the root stands in
 * a one-row repeat, the one place HQ's form builder keeps a create's id as a
 * live bind (`Vellum/src/saveToCase.js`); a conditional update or close
 * carries its condition on a group, because the builder writes no bind for
 * a block's own node, and a create carries it on its `case`. The own case of
 * a several-case form is one shared update, in a group present only while
 * some answer is. An own close that takes a block of its own is a
 * close-only block in a condition group, whose relevance is the close
 * condition. In a several-case form that block stands in each selected
 * case's row, so it closes every selected case, and it stands outside a
 * condition group only where the form closes them with no condition.
 */
export function saveToCaseBlockShape(
	doc: BlueprintDoc,
	formUuid: Uuid,
	subject: PlacementSubject,
): readonly SaveToCaseBlockSegment[] {
	const form = doc.forms[formUuid];
	const severalCases = formSelectsSeveralCases(doc, formUuid);
	if (subject.kind === "own-close")
		return severalCases
			? closesUnderCondition(form)
				? [
						"selected-cases",
						"selected-case",
						"operations",
						"condition",
						"block",
					]
				: ["selected-cases", "selected-case", "operations", "block"]
			: ["operations", "condition", "block"];
	const operations = orderedCaseOperations(form);
	const operation = operations.find(
		(candidate) => candidate.uuid === subject.operationUuid,
	);
	if (operation === undefined)
		throw new Error(
			`Nova was asked for the Save to Case block of case change ${subject.operationUuid}, which form ${formUuid} does not hold.`,
		);
	if (operation.action === "own" || operation.action === "create")
		return ownOrCreateBlockShape(caseSlotFacts(doc, formUuid), operation);
	const inherited = caseOperationConditionalGuardUuids(
		doc,
		formUuid,
		operations,
	).get(operation.uuid);
	const conditional =
		operation.condition !== undefined ||
		[...(inherited ?? [])].some(
			(uuid) =>
				operations.find((candidate) => candidate.uuid === uuid)?.condition !==
				undefined,
		);
	return [
		...(severalCases && caseOperationRunsPerSelectedCase(operation)
			? (["selected-cases", "selected-case"] as const)
			: []),
		"operations",
		...(conditional ? (["condition"] as const) : []),
		"block",
	];
}

/** The condition `form` closes its own case under, or `undefined` where it
 *  closes it every time it closes it: no condition, or one that matches
 *  every submission. */
function closesUnderCondition(
	form: { readonly closeCondition?: Expression } | undefined,
): Expression | undefined {
	const condition = form?.closeCondition;
	return condition === undefined || condition.kind === "match-all"
		? undefined
		: condition;
}

/** Whether `formUuid` is a follow-up or close form whose menu selects
 *  several cases. */
function formSelectsSeveralCases(doc: BlueprintDoc, formUuid: Uuid): boolean {
	const form = doc.forms[formUuid];
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const mod = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	return (
		form !== undefined &&
		CASE_LOADING_FORM_TYPES.has(form.type) &&
		mod !== undefined &&
		caseSelectionCardinality(mod) === "multiple"
	);
}

/** The element names a block's path gives each of its shape's segments. */
function blockNames(
	doc: BlueprintDoc,
	formUuid: Uuid,
	block: SaveToCaseBlock,
): ReadonlyMap<SaveToCaseBlockSegment, string> {
	const shape = saveToCaseBlockShape(doc, formUuid, block.subject);
	if (shape.length !== block.path.length)
		throw new Error(
			`The Save to Case path ${block.path.join("/")} of form ${formUuid} has ${block.path.length} elements where its block stands under ${shape.length}. The placement keeps a held path only while its shape matches.`,
		);
	return new Map(shape.map((segment, index) => [segment, block.path[index]]));
}

/** One row of the shared update a several-case form writes to every
 *  selected case. */
interface SharedOwnRow {
	readonly property: string;
	readonly value: Expression;
	readonly condition?: Expression;
	readonly slot: FormExpressionSlotRef;
	/** A date-and-time question's answer saved to a `date` property, read as
	 *  it is rather than through its moment's sibling (`writesMoment`). */
	readonly day?: true;
}

/**
 * The rows of the own case's shared update in a several-case form: its
 * name, its owner and each write, a capture's link withheld where there is
 * no target to build it against. Rows that read a question bare stand in
 * the order of the questions they read, the rest after them in the order
 * the operation holds them.
 */
function sharedOwnRows(
	doc: BlueprintDoc,
	formUuid: Uuid,
	own: CaseOperation,
	attachmentTarget: CaptureUrlTarget | null,
): readonly SharedOwnRow[] {
	const member = { operationUuid: own.uuid };
	const rows: SharedOwnRow[] = [
		...(own.name === undefined
			? []
			: [
					{
						property: "case_name",
						value: own.name,
						slot: {
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_name",
							member,
						} as const,
					},
				]),
		...(own.owner === undefined
			? []
			: [
					{
						property: "owner_id",
						value: own.owner,
						slot: {
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_owner",
							member,
						} as const,
					},
				]),
		...(own.writes ?? []).map((write) => ({
			property: write.property,
			value: write.value,
			...(write.condition !== undefined && { condition: write.condition }),
			...(savesDay(doc, formUuid, own, write) && {
				day: true as const,
			}),
			slot: {
				entity: "form",
				uuid: formUuid,
				slot: "case_operation_write_value",
				member: { operationUuid: own.uuid, property: write.property },
			} as const,
		})),
	].filter(
		(row) =>
			attachmentTarget !== null ||
			caseWriteValueField(row.value)?.link !== true,
	);
	const position = new Map(
		[...collectFieldLocations(doc, formUuid).keys()].map((uuid, index) => [
			uuid,
			index,
		]),
	);
	const rank = (row: SharedOwnRow): number => {
		const source = caseWriteValueField(row.value);
		return source === undefined
			? Number.POSITIVE_INFINITY
			: (position.get(source.field) ?? Number.POSITIVE_INFINITY);
	};
	return rows
		.map((row, index) => ({ row, index }))
		.sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
		.map(({ row }) => row);
}

/** Whether `operation`'s `write` saves a date-and-time
 *  question's answer to a `date` property (`writesMoment`): no sibling. */
function savesDay(
	doc: BlueprintDoc,
	formUuid: Uuid,
	operation: CaseOperation,
	write: CaseOperationWrite,
): boolean {
	const source = caseWriteValueField(write.value);
	const field = source === undefined ? undefined : doc.fields[source.field];
	if (source === undefined || field === undefined || source.link) return false;
	const views = formCaseWriteViews(doc, formUuid).get(source.field) ?? [];
	const view = views.find((one) =>
		isViewAt(
			one,
			{
				operationUuid: operation.uuid,
				slot: "write",
				...(write.via !== undefined && { via: write.via }),
			},
			write.property,
		),
	);
	const caseTypes = effectiveCaseTypes(doc);
	return (
		view !== undefined &&
		fieldValueType(field, caseTypes, views) === "datetime" &&
		!writesMoment(field, caseTypes, views, view)
	);
}

/**
 * The generated sibling a shared row reads for a question it saves as it
 * is: a capture's link, the trimmed value of a case name or an external id,
 * or a date and time as text, where the form's plan of generated nodes holds
 * one. The shared update reads the nodes the basic update reads, as it did
 * when it was the field writes' projection, so its bytes stay those every
 * several-case form holds. A row that reads none prints its value.
 */
function sharedRowSibling(
	generatedNodes: GeneratedNodePlan,
	fields: ReadonlyMap<Uuid, FieldLocation>,
	row: Pick<SharedOwnRow, "property" | "value" | "day">,
): FormPath | undefined {
	const source = caseWriteValueField(row.value);
	if (source === undefined) return undefined;
	const location = fields.get(source.field);
	if (location === undefined) return undefined;
	const holds = (purpose: "url" | "trimmed" | "datetime") =>
		generatedNodes.nodes.some(
			(node) => node.purpose === purpose && node.owner === source.field,
		);
	if (source.link)
		return holds("url")
			? captureUrlNodePath(generatedNodes, source.field, location.path)
			: undefined;
	if (sharedRowReadsTrimmedNode(generatedNodes, row.property, source.field))
		return trimmedValuePath(generatedNodes, source.field, location.path);
	if (row.day !== true && holds("datetime"))
		return datetimeCaseValuePath(generatedNodes, source.field, location.path);
	return undefined;
}

function sharedRowReadsTrimmedNode(
	generated: GeneratedNodePlan,
	property: string,
	field: Uuid,
): boolean {
	return (
		isCaseScalarTextProperty(property) &&
		generated.nodes.some(
			(node) => node.purpose === "trimmed" && node.owner === field,
		)
	);
}

/** Physical dependencies shared by the several-case update and Preview. */
export function sharedCaseUpdateLeaves(
	doc: BlueprintDoc,
	formUuid: Uuid,
	own: CaseOperation,
	generated: GeneratedNodePlan,
): {
	readonly sharedTrimmedProperties: ReadonlySet<string>;
	readonly sharedOwnerFollowsUserId: boolean;
} {
	const rows = sharedOwnRows(doc, formUuid, own, null);
	const userId = rows.findIndex((row) => row.property === "userid");
	const owner = rows.findIndex((row) => row.property === "owner_id");
	return {
		sharedOwnerFollowsUserId: userId >= 0 && owner > userId,
		sharedTrimmedProperties: new Set(
			rows.flatMap((row) => {
				const source = caseWriteValueField(row.value);
				return source !== undefined &&
					!source.link &&
					sharedRowReadsTrimmedNode(generated, row.property, source.field)
					? [row.property]
					: [];
			}),
		),
	};
}

/**
 * The generated siblings the form's case changes read, by data path: each
 * node a basic or an advanced action names (`planFormCaseWire`'s actions,
 * an advanced open action's owner node among them) and each a
 * several-case form's shared update reads. The XForm builder writes a
 * capture's link node and a date and time's text node only where one of
 * them reads it.
 */
export function caseWriteSiblingPaths(
	doc: BlueprintDoc,
	formUuid: Uuid,
	generatedNodes: GeneratedNodePlan,
	attachmentTarget: CaptureUrlTarget | null,
): ReadonlySet<string> {
	const plan = planFormCaseWire(doc, formUuid, { attachmentTarget });
	const paths = new Set<string>();
	const named =
		plan.kind === "advanced"
			? [
					...plan.actions.load_update_cases.flatMap((load) =>
						Object.values(load.case_properties),
					),
					...plan.actions.open_cases.flatMap((open) => [
						open.name_update.question_path,
						...Object.values(open.case_properties),
					]),
				]
			: [
					plan.actions.open_case.name_update.question_path,
					...Object.values(plan.actions.update_case.update),
					...Object.values(plan.actions.usercase_update.update),
					...plan.actions.subcases.flatMap((subcase) => [
						subcase.name_update.question_path,
						...Object.values(subcase.case_properties),
					]),
				];
	for (const entry of named) {
		const path =
			entry === null || typeof entry === "string" ? entry : entry.question_path;
		if (path) paths.add(path);
	}
	const own = orderedCaseOperations(doc.forms[formUuid]).find(
		(operation) => operation.action === "own",
	);
	if (
		own !== undefined &&
		writtenSaveToCaseBlocks(doc, formUuid, attachmentTarget).some(
			(block) =>
				block.subject.kind === "operation" &&
				block.subject.operationUuid === own.uuid &&
				saveToCaseBlockShape(doc, formUuid, block.subject).includes(
					"selected-cases",
				),
		)
	) {
		const fields = collectFieldLocations(doc, formUuid);
		for (const row of sharedOwnRows(doc, formUuid, own, attachmentTarget)) {
			const sibling = sharedRowSibling(generatedNodes, fields, row);
			if (sibling !== undefined) paths.add(sibling.toXPath());
		}
	}
	return paths;
}

/** The generated nodes of a selected-cases iteration in the count placement:
 * the wrapper's ids and count, and each row's id and index. */
type SelectedCountPlacement = CountPlacementRowNames;

/** The count placement's names for the selected-cases iteration named
 * `name`, spelled as a query repeat's (`queryRepeatNames.ts`). Nothing
 * authored shares either namespace: the wrapper holds only `item` beside
 * them, and the row only its operations group. */
function selectedCountPlacementNames(name: string): SelectedCountPlacement {
	return {
		ids: `nova_query_ids_${name}`,
		count: `nova_query_count_${name}`,
		id: `nova_query_id_${name}`,
		index: `nova_query_index_${name}`,
	};
}

/** Build every Save to Case block of one form. Pure: returned DOM nodes are
 * orphaned until `attachCaseOperationData` places them in the primary
 * instance tree.
 *
 * The blocks are the form's Save to Case placements
 * (`writtenSaveToCaseBlocks`), each at its held or allocated path, written
 * in four runs: the operations in array order (the own case's block first
 * in the root group, as the array holds it), a several-case form's shared
 * update of every selected case, the extension children a field writes
 * (in `nova_subcases`, beside HQ's inert subcase), and the own close where
 * it takes a block of its own.
 *
 * Each block's binds are written in the order HQ's form builder writes a
 * Save to Case block's (`saveToCase.js::getBindList`): a create's id when it
 * stands in a repeat, the Open Case Condition, the create rows, the update
 * rows, the index rows, `@date_modified`, `@user_id`, and the id of a block
 * that does not create.
 *
 * A create keyed by an answer writes its id under the prefix
 * `keyedCaseIdPrefixes` holds for its operation, where it holds one, and
 * under the prefix the document derives otherwise. */
export function buildCaseOperations(
	doc: BlueprintDoc,
	formUuid: Uuid,
	generatedNodes: GeneratedNodePlan,
	moduleCaseType: string | undefined,
	instances: InstanceSink,
	expressions: FormExpressionEmission,
	lookupNaming?: LookupWireNaming,
	selectedCaseIdRef: WireExpr = SESSION_CASE_ID,
	selectedCasesInstanceId?: string,
	attachmentTarget: CaptureUrlTarget | null = null,
	places?: CaseOperationPlaces,
	keyedCaseIdPrefixes?: ReadonlyMap<Uuid, string>,
	observe?: WireElementContext["observe"],
): CaseOperationsEmission | null {
	const form = doc.forms[formUuid];
	const context: WireElementContext = {
		mode: { target: "xform", constraint: false },
		instances,
		observe,
	};
	const written = writtenSaveToCaseBlocks(doc, formUuid, attachmentTarget);
	if (written.length === 0) return null;
	const plan = planFormCaseWire(doc, formUuid, { attachmentTarget });
	const { placements } = planPlacements(doc, formUuid);
	const basicSubcases = planBasicSubcases(doc, formUuid);
	const registration = form.type === "registration";

	const operations = caseOperationsInSubmissionOrder(
		doc,
		formUuid,
		orderedCaseOperations(form),
		new Map(
			[...placements].flatMap(([uuid, planned]) =>
				uuid === "own-close" ? [] : [[uuid, planned.placement]],
			),
		),
	);
	const blockOf = new Map<Uuid | "own-close", SaveToCaseBlock>();
	for (const block of written)
		blockOf.set(
			block.subject.kind === "own-close"
				? "own-close"
				: block.subject.operationUuid,
			block,
		);

	const fields = collectFieldLocations(doc, formUuid);
	const caseTypes = effectiveCaseTypes(doc);

	/** One selected-cases iteration. At the form root it is model iteration
	 * (`@ids`, `@count`, the row's `@id`); inside a repeat it is the count
	 * placement (`countPlacement`), whose row id is a child node. */
	interface SelectedScope {
		readonly authoredParentPath: FormPath;
		readonly name: string;
		readonly containerPath: FormPath;
		readonly itemPath: FormPath;
		readonly idPath: FormPath;
		readonly countPlacement?: SelectedCountPlacement;
	}
	const selectedScopes = new Map<string, SelectedScope>();
	const selectedScopeAt = (
		authoredParentPath: FormPath,
		name: string,
		insideRepeat: boolean,
	): SelectedScope => {
		const containerPath = authoredParentPath.child(name);
		const key = containerPath.toXPath();
		const known = selectedScopes.get(key);
		if (known !== undefined) return known;
		const itemPath = containerPath.queryBoundIteration();
		const countPlacement = insideRepeat
			? selectedCountPlacementNames(name)
			: undefined;
		const scope = {
			authoredParentPath,
			name,
			containerPath,
			itemPath,
			idPath:
				countPlacement === undefined
					? itemPath.attr("id")
					: itemPath.child(countPlacement.id),
			...(countPlacement !== undefined && { countPlacement }),
		};
		selectedScopes.set(key, scope);
		return scope;
	};
	const newGroup = (parentPath: FormPath, name: string): GeneratedGroup => ({
		parentPath,
		name,
		path: parentPath.child(name),
		children: [],
		controls: [],
	});
	const operationGroups = new Map<string, GeneratedGroup>();
	const operationsGroupAt = (
		parentPath: FormPath,
		name: string,
	): GeneratedGroup => {
		const key = parentPath.child(name).toXPath();
		let group = operationGroups.get(key);
		if (group === undefined) {
			group = newGroup(parentPath, name);
			operationGroups.set(key, group);
		}
		return group;
	};
	const subcaseGroups = new Map<string, GeneratedGroup>();
	const subcasesGroupAt = (
		parentPath: FormPath,
		name: string,
	): GeneratedGroup => {
		const key = parentPath.child(name).toXPath();
		let group = subcaseGroups.get(key);
		if (group === undefined) {
			group = newGroup(parentPath, name);
			subcaseGroups.set(key, group);
		}
		return group;
	};
	/** A group inside `group` holding `children`, its control among `group`'s. */
	const appendGroup = (
		group: GeneratedGroup,
		name: string,
		children: Element[],
	): void => {
		group.children.push(el(name, {}, children));
		group.controls.push(
			xel(
				"group",
				{ xpath: { ref: group.path.child(name).toWire() } },
				context,
			),
		);
	};

	/** Where a block stands: its scope, its selected-cases row, its group,
	 *  its keyed row and condition group, and its `case`. */
	interface BlockSite {
		readonly selected?: SelectedScope;
		readonly group: GeneratedGroup;
		readonly keyed?: string;
		readonly condition?: string;
		readonly name: string;
		readonly authoredPath?: FormPath;
	}
	const siteOf = (block: SaveToCaseBlock): BlockSite => {
		if (block.authoredPath !== undefined) {
			const group = operationsGroupAt(
				block.scope,
				generatedNodes.operations(block.scope),
			);
			return {
				group,
				name: block.authoredPath.segments().at(-1)?.name ?? "",
				authoredPath: block.authoredPath,
			};
		}
		const names = blockNames(doc, formUuid, block);
		const selectedName = names.get("selected-cases");
		const held = placements.get(placementSubjectKey(block.subject))?.placement;
		const selected =
			selectedName === undefined
				? undefined
				: selectedScopeAt(
						block.scope,
						selectedName,
						held?.kind === "save-to-case" && held.repeat !== undefined,
					);
		const parentPath = selected?.itemPath ?? block.scope;
		const operationsName = names.get("operations") as string;
		const name = names.get("block") as string;
		const keyed = names.get("keyed");
		const condition = names.get("condition");
		// A held path that names the scope's `nova_subcases` group (where a
		// published app keeps an extension child) is written verbatim in that
		// group, which stands after the scope's authored children, as it did
		// when the app was published. No unheld block is placed there.
		const keptInSubcases =
			selected === undefined &&
			block.held &&
			operationsName === generatedNodes.subcases(block.scope);
		return {
			...(selected !== undefined && { selected }),
			group: keptInSubcases
				? subcasesGroupAt(parentPath, operationsName)
				: operationsGroupAt(parentPath, operationsName),
			...(keyed !== undefined && { keyed }),
			...(condition !== undefined && { condition }),
			name,
		};
	};

	const binds: Element[] = [];
	const setvalues: Element[] = [];
	const authoredBlocks: CaseOperationDataChild[] = [];
	const priorCreates = new Map<Uuid, OperationLocation>();
	// A create HQ's build writes (the own case of a registration, a basic
	// subcase outside a repeat) has the session datum its entry mints the id
	// into, from the moment the form opens.
	const basicCreateIds = new Map<Uuid, WireExpr>(
		plan.datums.map((datum) => [datum.operationUuid, sessionDatum(datum.id)]),
	);
	const operationByUuid = new Map(
		operations.map((operation) => [operation.uuid, operation]),
	);
	const ownOperation = operations.find(
		(operation) => operation.action === "own",
	);
	/** The id of the case a registration creates, read at `targetPath`: the
	 *  session datum its entry mints where Case Management creates it, else
	 *  its own Save to Case block's id, which stands before every reader. */
	const ownCreateIdAt = (targetPath: FormPath): WireExpr => {
		const minted =
			ownOperation === undefined
				? undefined
				: basicCreateIds.get(ownOperation.uuid);
		if (minted !== undefined) return minted;
		const block =
			ownOperation === undefined
				? undefined
				: priorCreates.get(ownOperation.uuid);
		if (block === undefined)
			throw new Error(
				`Nova was asked for the id of the case registration form ${formUuid} creates, which neither Case Management nor a Save to Case block creates.`,
			);
		return originalContextWirePath(targetPath, block.casePath.attr("case_id"));
	};
	const {
		guards: inheritedGuardUuids,
		expressionSnapshotTypes,
		directTargetTypes,
	} = analyzeCaseOperationTargetOrder(doc, formUuid, operations, placements);
	const byOperationUuid = new Map(
		operations.map((operation) => [operation.uuid, operation]),
	);
	const userPropertySlugs = userPropertySlugsByUuid(doc);
	const organizationLevels = organizationLevelsOf(doc);
	const ownClose = placements.get("own-close");

	/** Bindings of an expression evaluated at `targetPath`, in `repeat`. */
	const bindingsAt = (
		targetPath: FormPath,
		repeat: Uuid | undefined,
		selectedCaseRef: WireExpr,
	): WireTermBindings => ({
		caseOperationTargetPath: targetPath
			.segments()
			.map(({ kind, name }) => (kind === "attribute" ? `@${name}` : name)),
		formFields: bindFieldPaths(fields, repeat, targetPath),
		formRepeatPositions: bindEnclosingRepeatPaths(doc, fields, targetPath),
		operationIds: bindOperationPaths(priorCreates, basicCreateIds, targetPath),
		rootCaseIdWireExpr: selectedCaseRef,
		...(selectedCaseRef.k === "path" &&
			selectedCaseRef.root.k === "current" && {
				selectedCaseRowId: selectedCaseRef,
			}),
		caseProperty: formCasePropertyResolver(moduleCaseType, selectedCaseRef),
		datumId: expressions.datumId,
		userPropertySlugs,
		organizationLevels,
		...(lookupNaming !== undefined && {
			lookup: { naming: lookupNaming, instanceScope: "xform" },
		}),
	});
	/** Records where a slot's expression is printed: the first place the
	 *  emitter prints it whole, the node its text stands in. */
	const notePlace = (
		slot: FormExpressionSlotRef,
		bindings: WireTermBindings,
	): void => {
		const key = caseOperationPlaceKey(slot);
		if (places !== undefined && !places.has(key)) places.set(key, bindings);
	};
	const printAt = (
		expression: Expression,
		slot: FormExpressionSlotRef,
		bindings: WireTermBindings,
	): WireExpr => {
		notePlace(slot, bindings);
		return toWire(expression, {
			target: "xform",
			types: expressions.context(slot),
			form: expressions.projection,
			bindings,
		});
	};
	/** A capture's link, read where the row stands. */
	const captureLinkAt = (
		fieldUuid: Uuid,
		bindings: WireTermBindings,
	): WireExpr | undefined => {
		if (attachmentTarget === null) return undefined;
		const capture = bindings.formFields?.get(fieldUuid);
		if (capture === undefined)
			throw new Error(
				`A case change of form ${formUuid} saves the link of capture ${fieldUuid}, which the form does not hold.`,
			);
		return captureUrlCalculate(capture, attachmentTarget, form.dataRootName);
	};
	const closeConditionSlot: FormExpressionSlotRef = {
		entity: "form",
		uuid: formUuid,
		slot: "form_close_condition",
	};
	/** The form's read of its own case and the cases above it
	 * (`formCaseRead.ts`), from the session's case: the one case-operation
	 * slot that is form logic, the own close's condition, reads the case as
	 * the form's own binds do. No operation slot reads a row through it. */
	const ownCaseRead = formCasePropertyRead({
		formType: form.type,
		caseTypeHops: caseTypeHopMap(doc, moduleCaseType),
		moduleCaseType,
		selectedCaseId: selectedCaseIdRef,
	});
	/** The own close's condition, printed with the bindings of its place and
	 *  the form's read of its case. */
	const printOwnClose = (
		condition: Expression,
		bindings: WireTermBindings,
	): WireExpr =>
		printAt(condition, closeConditionSlot, {
			...bindings,
			formCaseProperty: ownCaseRead,
		});
	/** The own close's condition, or `undefined` where it closes every time. */
	const ownCloseCondition = (): Expression | undefined =>
		closesUnderCondition(form);

	// The children a field writes in a several-case form that keep the bytes
	// beside HQ's subcase (`nova_operations/nova_subcase_<n>` in the
	// selected-case row), so their locations are known before any operation
	// that names them.
	const keptChildren = new Map(
		basicSubcases
			.filter((subcase) => subcase.inSource)
			.map((subcase) => [subcase.operationUuid, subcase]),
	);
	/** Where a kept child's block stands: the selected-case row's operations
	 *  group, whose site the block's path names. */
	const keptChildSite = (
		block: SaveToCaseBlock,
	): {
		readonly group: GeneratedGroup;
		readonly name: string;
		readonly selected: SelectedScope;
	} => {
		const site = siteOf(block);
		if (site.selected === undefined)
			throw new Error(
				`The child case a question of form ${formUuid} saves to is kept beside CommCare HQ's subcase outside a row of the selected cases. Only a form whose menu selects several cases keeps one, and there it runs once per selected case.`,
			);
		return { group: site.group, name: site.name, selected: site.selected };
	};
	const keptChildLocations = new Map<Uuid, OperationLocation>();
	for (const [uuid] of keptChildren) {
		const block = blockOf.get(uuid);
		const operation = operationByUuid.get(uuid);
		if (block === undefined || operation === undefined) continue;
		const site = keptChildSite(block);
		keptChildLocations.set(uuid, {
			operation,
			repeat: operation.forEach?.repeat,
			authoredParentPath: block.scope,
			parentPath: site.selected.itemPath,
			casePath: site.group.path.child(site.name).child("case"),
			selectedCaseIdPath: site.selected.idPath,
		});
	}
	const severalOwn = operations.find(
		(operation) =>
			operation.action === "own" &&
			blockOf.has(operation.uuid) &&
			saveToCaseBlockShape(doc, formUuid, {
				kind: "operation",
				operationUuid: operation.uuid,
			}).includes("selected-cases"),
	);

	const operationSites: CaseOperationSite[] = [...keptChildLocations].map(
		([operation, { casePath }]) => ({ operation, casePath, creates: true }),
	);

	for (const [operationIndex, operation] of operations.entries()) {
		for (const [uuid, location] of keptChildLocations)
			if (
				operations.findIndex((candidate) => candidate.uuid === uuid) <
				operationIndex
			)
				priorCreates.set(uuid, location);
		const block = blockOf.get(operation.uuid);
		if (
			block === undefined ||
			keptChildren.has(operation.uuid) ||
			operation === severalOwn
		)
			continue;
		const own = operation.action === "own";
		const caseType = own
			? registrationCaseType(moduleCaseType)
			: operation.caseType;
		const target = operationTarget(operation, form.type);
		const { create, close: closesHere } = saveToCaseActions(
			operation,
			form.type,
			ownClose?.sharesWith === operation.uuid &&
				placements.get(operation.uuid)?.placement.kind === "save-to-case",
		);
		const repeat = operation.forEach?.repeat;
		const site = siteOf(block);
		const { group } = site;
		const authoredParentPath = block.scope;
		const blockParentPath =
			site.keyed === undefined ? group.path : group.path.child(site.keyed);

		const relevancePredicates: {
			readonly expression: Expression;
			readonly slot: FormExpressionSlotRef;
		}[] = [
			...[...(inheritedGuardUuids.get(operation.uuid) ?? [])].flatMap(
				(uuid) => {
					const condition = operationByUuid.get(uuid)?.condition;
					return condition === undefined
						? []
						: [
								{
									expression: condition,
									slot: {
										entity: "form",
										uuid: formUuid,
										slot: "case_operation_condition",
										member: { operationUuid: uuid },
									} as const,
								},
							];
				},
			),
			...(operation.condition !== undefined
				? [
						{
							expression: operation.condition,
							slot: {
								entity: "form",
								uuid: formUuid,
								slot: "case_operation_condition",
								member: { operationUuid: operation.uuid },
							} as const,
						},
					]
				: own &&
						registration &&
						form.openCondition !== undefined &&
						form.openCondition.kind !== "match-all"
					? [
							{
								expression: form.openCondition,
								slot: {
									entity: "form",
									uuid: formUuid,
									slot: "form_open_condition",
								} as const,
							},
						]
					: []),
		];
		const conditional = relevancePredicates.length > 0;
		// A conditional update or close stands in the condition group its path
		// names; a conditional create carries its condition on its `case`, and
		// its guards stand in the group the plan of generated nodes names.
		const conditionPath =
			site.condition !== undefined
				? group.path.child(site.condition)
				: conditional && create && !own
					? group.path.child(generatedNodes.condition(operation.uuid))
					: undefined;
		const casePath =
			site.authoredPath !== undefined
				? site.authoredPath.child("case")
				: conditionPath !== undefined && !create
					? conditionPath.child(site.name).child("case")
					: blockParentPath.child(site.name).child("case");
		const location: OperationLocation = {
			operation,
			repeat,
			authoredParentPath,
			parentPath: site.selected?.itemPath ?? authoredParentPath,
			casePath,
			...(site.selected !== undefined && {
				selectedCaseIdPath: site.selected.idPath,
			}),
		};
		operationSites.push({
			operation: operation.uuid,
			casePath,
			creates: create,
		});
		const operationSnapshotTypes = expressionSnapshotTypes.get(operation.uuid);
		const caseIdPath = casePath.attr("case_id");
		const selectedCaseRef = (targetPath: FormPath): WireExpr =>
			location.selectedCaseIdPath === undefined
				? selectedCaseIdRef
				: originalContextWirePath(targetPath, location.selectedCaseIdPath);
		const operationBindings = (targetPath: FormPath): WireTermBindings =>
			bindingsAt(targetPath, repeat, selectedCaseRef(targetPath));
		const emitExpression = (
			expression: Expression,
			targetPath: FormPath,
			slot: FormExpressionSlotRef,
		): WireExpr => printAt(expression, slot, operationBindings(targetPath));
		const ownSlot = (
			slot:
				| "case_operation_target_expression"
				| "case_operation_condition"
				| "case_operation_close_condition"
				| "case_operation_name"
				| "case_operation_owner"
				| "case_operation_modified_at"
				| "case_operation_modified_by"
				| "case_operation_type_condition"
				| "case_operation_type_expression"
				| "case_operation_retype_expression"
				| "case_operation_retype_condition"
				| "case_operation_owner_condition"
				| "case_operation_later_owner"
				| "case_operation_later_owner_condition"
				| "case_operation_rename_condition"
				| "case_operation_rename",
		): FormExpressionSlotRef => ({
			entity: "form",
			uuid: formUuid,
			slot,
			member: { operationUuid: operation.uuid },
		});
		const targetExpression = (expression: Expression, targetPath: FormPath) =>
			emitExpression(
				expression,
				targetPath,
				ownSlot("case_operation_target_expression"),
			);
		const relevanceAt = (targetPath: FormPath): WireExpr =>
			w.and(
				...relevancePredicates.map(({ expression, slot }) =>
					emitExpression(expression, targetPath, slot),
				),
			);
		/** A typed leaf of a date-and-time write that reads the clock, read
		 *  once into a Hidden Value of the operation's group, with no control
		 *  and no `type`, whose calculate is the leaf's typed text; the row
		 *  reads that node through `current()`. Every other leaf reads none. */
		let clockReads = 0;
		const clockNode = (
			leaf: Expression,
			readerPath: FormPath,
			slot: FormExpressionSlotRef,
		): WireExpr | undefined => {
			if (!holdsClockRead(leaf)) return undefined;
			clockReads += 1;
			const name = generatedNodes.instant(operation.uuid, clockReads);
			const nodePath = group.path.child(name);
			group.children.push(el(name, {}));
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: nodePath.toWire(),
							calculate: typedInstantValue(
								emitExpression(leaf, nodePath, slot),
							),
						},
					},
					context,
				),
			);
			return originalContextWirePath(readerPath, nodePath);
		};

		// A rename is the own case's name on a form that loads it.
		const rename = own
			? create
				? undefined
				: operation.name
			: operation.rename;
		const typeCalculation =
			operation.action === "create" ? operation.typeCalculation : undefined;
		const typeChoice =
			operation.action === "create" ? operation.typeChoice : undefined;
		const typeExpression =
			operation.action === "create" ? operation.typeExpression : undefined;
		const createScalars =
			operation.placement?.kind === "save-to-case"
				? operation.placement.createScalars
				: undefined;
		const omitCreateOwner =
			createScalars?.omitOwner && operation.owner === undefined;
		const computedType =
			typeChoice !== undefined ||
			typeCalculation !== undefined ||
			typeExpression !== undefined;
		const writes = (operation.writes ?? []).filter((write) => {
			if (write.via !== undefined)
				throw new Error(
					`A Save to Case block of form ${formUuid} reached a write through a case above another. The validator's CASE_WRITE_VIA_INVALID refuses that write outside Case Management.`,
				);
			return (
				attachmentTarget !== null ||
				caseWriteValueField(write.value)?.link !== true
			);
		});
		const links = operation.links ?? [];
		const requiredScalarTextPaths: FormPath[] = [];
		const conditionalTextPaths: {
			path: FormPath;
			condition: Expression;
			slot:
				| "case_operation_owner_condition"
				| "case_operation_later_owner_condition"
				| "case_operation_rename_condition";
		}[] = [];
		const optionalScalarTextPaths: FormPath[] = [];
		const keepLaterOwnerTextAfterWrites =
			operation.ownerAfterCreate?.keepOwnerTextAfterWrites === true;
		const savedPosition =
			operation.placement?.kind === "save-to-case"
				? operation.placement
				: undefined;
		const nativeOwner =
			operation.ownerAfterCreate?.nativeUpdate ??
			(operation.action === "update" && operation.owner !== undefined
				? savedPosition?.nativeOwnerUpdate
				: undefined);
		const renameIndex = savedPosition?.renameIndex ?? 0;
		const retypeIndex =
			savedPosition?.retypeIndex ?? (rename === undefined ? 0 : 1);
		const placeUpdateFacets = (
			leaves: Element[],
			rename: Element | undefined,
			retype: Element | undefined,
			owner: Element | undefined,
		) => {
			const facets = [
				[renameIndex, rename],
				[retypeIndex, retype],
				[nativeOwner?.position, owner],
			] as const;
			const placed = facets
				.filter(
					(one): one is readonly [number, Element] =>
						one[0] !== undefined && one[1] !== undefined,
				)
				.sort(([left], [right]) => left - right);
			for (const [index, leaf] of placed) leaves.splice(index, 0, leaf);
			return leaves;
		};
		const updateChildren: Element[] = [];
		if (
			(!create && operation.owner !== undefined && nativeOwner === undefined) ||
			(operation.ownerAfterCreate !== undefined &&
				nativeOwner === undefined &&
				!keepLaterOwnerTextAfterWrites)
		) {
			updateChildren.push(el("owner_id", {}));
		}
		for (const write of writes) updateChildren.push(el(write.property, {}));
		if (keepLaterOwnerTextAfterWrites && nativeOwner === undefined)
			updateChildren.push(el("owner_id", {}));
		placeUpdateFacets(
			updateChildren,
			rename === undefined ? undefined : el("case_name", {}),
			operation.retype !== undefined || operation.retypeExpression !== undefined
				? el("case_type", {})
				: undefined,
			nativeOwner === undefined ? undefined : el("owner_id", {}),
		);

		const caseChildren: Element[] = [];
		if (create) {
			// Vellum's canonical SaveToCase data order.
			caseChildren.push(
				el("create", {}, [
					el("case_type", {}),
					el("case_name", {}),
					...(omitCreateOwner ? [] : [el("owner_id", {})]),
				]),
			);
		}
		const producer =
			operation.target?.kind === "op"
				? byOperationUuid.get(operation.target.opUuid)
				: undefined;
		const directCaseTypeVaries =
			(producer?.action === "create" &&
				(producer.typeExpression !== undefined ||
					producer.typeChoice !== undefined)) ||
			directTargetTypes.has(operation.uuid);
		const omitsEmptyUpdate =
			(operation.action === "close" &&
				operation.closeCondition !== undefined) ||
			(operation.placement?.kind === "save-to-case" &&
				operation.placement.noImplicitUpdate) ||
			(directCaseTypeVaries && (closesHere || links.length > 0));
		const needsUpdate =
			updateChildren.length > 0 || (!create && !omitsEmptyUpdate);
		// HQ's parser treats an empty <update/> as absent when the block also has a
		// close/index action, so an empty node alone cannot normalize its server
		// sort key. Give an otherwise-empty non-create update an idempotent
		// case_type assignment instead: Core loads the case before applying it,
		// closing the index-only missing-case NPE, and both runtimes retain the
		// declared type while classifying every non-create block as update-first.
		const usesTypeOrderingGuard =
			needsUpdate && !create && updateChildren.length === 0;
		if (usesTypeOrderingGuard) updateChildren.push(el("case_type", {}));
		if (needsUpdate) {
			caseChildren.push(el("update", {}, updateChildren));
		}
		if (closesHere) caseChildren.push(el("close", {}));
		if (links.length > 0 || savedPosition?.emptyIndex) {
			caseChildren.push(
				el(
					"index",
					{},
					links.map((link) =>
						el(link.identifier, {
							case_type: link.targetType,
							relationship: link.relationship,
						}),
					),
				),
			);
		}

		const blockBinds: Element[] = [];
		if (create) {
			const keyed = target.kind === "new" && target.idFrom !== undefined;
			const idValue =
				target.kind === "new" && target.idFrom !== undefined
					? authoredCaseIdCalculation(
							caseIdScopeWithOrigin(
								{
									appId: doc.appId,
									formUuid,
									operationUuid: operation.uuid,
									caseType,
								},
								operation.placement?.kind === "save-to-case"
									? operation.placement.keyedCaseOrigin
									: undefined,
							),
							boundFieldPath(fields, target.idFrom, repeat, caseIdPath),
							keyedCaseIdPrefixes?.get(operation.uuid),
						)
					: target.kind === "new" && target.expr !== undefined
						? emitExpression(
								target.expr,
								caseIdPath,
								ownSlot("case_operation_target_expression"),
							)
						: w.call("uuid");
			// HQ's form builder keeps a create's id as a bind inside a repeat and
			// as a load-time setvalue outside one (`saveToCase.js::getSetValues`),
			// so a root create keyed by an answer stands in its one-row repeat.
			// The selected-cases iteration is a repeat too: one create per case.
			if (repeat === undefined && site.selected === undefined && !keyed) {
				setvalues.push(
					xel(
						"setvalue",
						{
							attributes: { event: "xforms-ready" },
							xpath: { ref: caseIdPath.toWire(), value: idValue },
						},
						context,
					),
				);
			} else {
				blockBinds.push(
					xel(
						"bind",
						{ xpath: { nodeset: caseIdPath.toWire(), calculate: idValue } },
						context,
					),
				);
			}
			// A create's condition is its Open Case Condition.
			if (conditional) {
				blockBinds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: casePath.toWire(),
								relevant: relevanceAt(casePath),
							},
						},
						context,
					),
				);
			}
			const createPath = casePath.child("create");
			const typePath = createPath.child("case_type");
			const createType =
				typeExpression === undefined
					? undefined
					: emitExpression(
							typeExpression,
							typePath,
							ownSlot("case_operation_type_expression"),
						);
			blockBinds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: typePath.toWire(),
							calculate:
								// Group recognizable calculated forms so the reader
								// keeps their typed expression and HQ's form builder
								// keeps them in its expression mode: it opens a raw
								// quoted literal in its named-case-type control. A
								// fixed type the builder saved with a blank label is
								// a `caseType` with its `editorCaseType`, not this.
								(createType?.k === "str" ||
								(createType?.k === "call" &&
									((createType.fn === "concat" &&
										createType.args.every(({ k }) => k === "str")) ||
										(createType.fn === "if" &&
											createType.args[1]?.k === "str" &&
											createType.args[2]?.k === "str")))
									? w.paren(createType)
									: createType) ??
								(typeChoice !== undefined
									? w.call("if", [
											emitExpression(
												typeChoice.condition,
												createPath.child("case_type"),
												ownSlot("case_operation_type_condition"),
											),
											w.str(caseType),
											w.str(typeChoice.otherwise),
										])
									: typeCalculation === undefined
										? w.str(caseType)
										: w.call(
												"concat",
												typeCalculation.parts.map(({ term }) =>
													w.str(term.value),
												),
											)),
						},
					},
					context,
				),
			);
			const namePath = createPath.child("case_name");
			requiredScalarTextPaths.push(namePath);
			if (operation.name !== undefined) {
				const value = emitExpression(
					operation.name,
					namePath,
					ownSlot("case_operation_name"),
				);
				const trimmed = createScalars?.nameFromTrimmedAnswer
					? sharedRowSibling(generatedNodes, fields, {
							property: "case_name",
							value: operation.name,
						})
					: undefined;
				blockBinds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: namePath.toWire(),
								calculate:
									trimmed?.toWire() ??
									((operation.action === "create" && operation.keepNameText) ||
									createScalars?.rawName
										? value
										: caseScalarTextValueCalculation(value)),
							},
						},
						context,
					),
				);
			}
			if (!omitCreateOwner) {
				const ownerPath = createPath.child("owner_id");
				const ownerCondition = operation.ownerCondition;
				if (ownerCondition === undefined)
					requiredScalarTextPaths.push(ownerPath);
				else
					conditionalTextPaths.push({
						path: ownerPath,
						condition: ownerCondition,
						slot: "case_operation_owner_condition",
					});
				const ownerValue =
					operation.owner === undefined
						? META_USER_ID
						: emitExpression(
								operation.owner,
								ownerPath,
								ownSlot("case_operation_owner"),
							);
				blockBinds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: ownerPath.toWire(),
								...(ownerCondition !== undefined && {
									relevant: emitExpression(
										ownerCondition,
										ownerPath,
										ownSlot("case_operation_owner_condition"),
									),
								}),
								calculate: createScalars?.rawOwner
									? ownerValue
									: caseScalarTextValueCalculation(ownerValue),
							},
						},
						context,
					),
				);
			}
		}

		if (needsUpdate) {
			const updatePath = casePath.child("update");
			const firstUpdateBind = blockBinds.length;
			let renameBind: Element | undefined;
			let retypeBind: Element | undefined;
			if (rename !== undefined) {
				const renamePath = updatePath.child("case_name");
				const saved =
					operation.placement?.kind === "save-to-case"
						? operation.placement
						: undefined;
				const renameCondition = operation.renameCondition;
				if (!saved?.noRenameGuard) {
					if (renameCondition === undefined)
						requiredScalarTextPaths.push(renamePath);
					else
						conditionalTextPaths.push({
							path: renamePath,
							condition: renameCondition,
							slot: "case_operation_rename_condition",
						});
				}
				const value = emitExpression(
					rename,
					renamePath,
					ownSlot(own ? "case_operation_name" : "case_operation_rename"),
				);
				let relevant =
					renameCondition === undefined
						? undefined
						: emitExpression(
								renameCondition,
								renamePath,
								ownSlot("case_operation_rename_condition"),
							);
				if (
					saved?.renameRequiresPresentAnswer &&
					caseWriteValueField(rename)?.link === false
				) {
					const present = w.gt(w.call("count", [value]), w.num(0));
					relevant =
						relevant === undefined ? present : w.and(present, relevant);
				}
				renameBind = xel(
					"bind",
					{
						xpath: {
							nodeset: renamePath.toWire(),
							...(relevant !== undefined && { relevant }),
							calculate: saved?.rawRename
								? value
								: caseScalarTextValueCalculation(value),
						},
					},
					context,
				);
			}
			if (
				operation.retype !== undefined ||
				operation.retypeExpression !== undefined ||
				usesTypeOrderingGuard
			) {
				const typePath = updatePath.child("case_type");
				retypeBind = xel(
					"bind",
					{
						xpath: {
							nodeset: typePath.toWire(),
							...(operation.retypeCondition !== undefined && {
								relevant: emitExpression(
									operation.retypeCondition,
									typePath,
									ownSlot("case_operation_retype_condition"),
								),
							}),
							calculate:
								operation.retypeExpression === undefined
									? w.str(operation.retype ?? caseType)
									: emitExpression(
											operation.retypeExpression,
											typePath,
											ownSlot("case_operation_retype_expression"),
										),
						},
					},
					context,
				);
			}
			let laterOwnerBind: Element | undefined;
			const later = operation.ownerAfterCreate;
			const owner = create ? later?.value : operation.owner;
			if (owner !== undefined) {
				const ownerPath = updatePath.child("owner_id");
				const ownerCondition = create
					? later?.condition
					: operation.ownerCondition;
				const slot = create
					? "case_operation_later_owner_condition"
					: "case_operation_owner_condition";
				if (nativeOwner === undefined || nativeOwner.guarded) {
					if (ownerCondition === undefined)
						requiredScalarTextPaths.push(ownerPath);
					else if (!keepLaterOwnerTextAfterWrites)
						conditionalTextPaths.push({
							path: ownerPath,
							condition: ownerCondition,
							slot,
						});
				}
				const value = emitExpression(
					owner,
					ownerPath,
					ownSlot(
						create ? "case_operation_later_owner" : "case_operation_owner",
					),
				);
				let ownerRelevant =
					ownerCondition === undefined
						? undefined
						: emitExpression(ownerCondition, ownerPath, ownSlot(slot));
				if (
					!create &&
					savedPosition?.nativeOwnerUpdate?.requiresPresentAnswer &&
					caseWriteValueField(owner)?.link === false
				) {
					const present = w.gt(w.call("count", [value]), w.num(0));
					ownerRelevant =
						ownerRelevant === undefined
							? present
							: w.and(present, ownerRelevant);
				}
				const bind = xel(
					"bind",
					{
						xpath: {
							nodeset: ownerPath.toWire(),
							...(ownerRelevant !== undefined && { relevant: ownerRelevant }),
							calculate:
								keepLaterOwnerTextAfterWrites || nativeOwner?.raw
									? value
									: caseScalarTextValueCalculation(value),
						},
					},
					context,
				);
				if (keepLaterOwnerTextAfterWrites || nativeOwner !== undefined)
					laterOwnerBind = bind;
				else blockBinds.push(bind);
			}
			for (const write of writes) {
				const writePath = updatePath.child(write.property);
				const attributes: NonNullable<WireElementSpec<"bind">["xpath"]> = {
					nodeset: writePath.toWire(),
				};
				const destination = caseTypes
					.find((type) => type.name === (operation.retype ?? caseType))
					?.properties.find((property) => property.name === write.property);
				if (write.condition !== undefined) {
					attributes.relevant = emitExpression(write.condition, writePath, {
						entity: "form",
						uuid: formUuid,
						slot: "case_operation_write_condition",
						member: { operationUuid: operation.uuid, property: write.property },
					});
				}
				const calendarDay = caseWriteCalendarDayRead(doc, write.value);
				const answerValue = calendarDay ?? write.value;
				const link = caseWriteValueField(answerValue);
				// A question's answer saved as it is to the form's own case or the
				// worker's record, on a form that updates it, saves nothing while
				// the question is not answered, as HQ's basic update writes it
				// (`xform.py::XFormCaseBlock.add_case_updates`, `count(path) > 0`),
				// so the write means the same in either place.
				if (
					link !== undefined &&
					!link.link &&
					(write.requiresPresentAnswer ||
						(!create && (own || target.kind === "worker-record")))
				) {
					const answer = emitExpression(answerValue, writePath, {
						entity: "form",
						uuid: formUuid,
						slot: "case_operation_write_value",
						member: {
							operationUuid: operation.uuid,
							property: write.property,
						},
					});
					const present = w.gt(w.call("count", [answer]), w.num(0));
					attributes.relevant =
						attributes.relevant === undefined
							? present
							: w.and(present, attributes.relevant);
				}
				let value: WireExpr;
				if (link?.link === true) {
					// A capture's link is built over the capture's own node: no
					// sibling, and no upload question named as a row's source.
					value =
						captureLinkAt(link.field, operationBindings(writePath)) ??
						w.str("");
				} else {
					const valueSlot: FormExpressionSlotRef = {
						entity: "form",
						uuid: formUuid,
						slot: "case_operation_write_value",
						member: {
							operationUuid: operation.uuid,
							property: write.property,
						},
					};
					// HQ's form builder writes a row's bind with no `type`, so a
					// datetime leaf stays untyped, and the value is the text CommCare
					// HQ stores for its moment. A typed leaf that reads the clock is
					// read once into a node of its own, which the row reads.
					const sourceField = link && doc.fields[link.field];
					const sourceType =
						sourceField &&
						fieldValueType(
							sourceField,
							caseTypes,
							formCaseWriteViews(doc, formUuid).get(sourceField.uuid) ?? [],
						);
					const savesInstant =
						calendarDay === undefined &&
						!copiesRestoredCalendarDay(write.value) &&
						!write.untypedAnswer &&
						(destination?.data_type === "datetime" ||
							(destination?.data_type === "text" && sourceType === "datetime"));
					if (savesInstant) notePlace(valueSlot, operationBindings(writePath));
					value = savesInstant
						? datetimeCaseValue(
								write.value,
								{
									target: "xform",
									types: expressions.context(valueSlot),
									form: expressions.projection,
									bindings: operationBindings(writePath),
								},
								(leaf) => clockNode(leaf, writePath, valueSlot),
							)
						: emitExpression(answerValue, writePath, valueSlot);
				}
				// `external_id`, `location_id` and `hq_user_id` (HQ's copy into the
				// external id) are fixed text columns whatever their declared type,
				// so its value is normalized and checked by the text guard, which
				// `operationGuardKinds` gives every operation that writes it.
				if (writesFixedTextColumn(write) && write.nativeScalar !== "raw") {
					if (write.nativeScalar === undefined)
						optionalScalarTextPaths.push(writePath);
					attributes.calculate = caseScalarTextValueCalculation(value);
				} else {
					attributes.calculate = value;
				}
				blockBinds.push(xel("bind", { xpath: attributes }, context));
			}
			if (laterOwnerBind !== undefined && nativeOwner === undefined)
				blockBinds.push(laterOwnerBind);
			blockBinds.push(
				...placeUpdateFacets(
					blockBinds.splice(firstUpdateBind),
					renameBind,
					retypeBind,
					nativeOwner === undefined ? undefined : laterOwnerBind,
				),
			);
		}
		if (closesHere) {
			const condition = own ? ownCloseCondition() : operation.closeCondition;
			if (condition !== undefined) {
				const closePath = casePath.child("close");
				blockBinds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: closePath.toWire(),
								relevant: own
									? printOwnClose(condition, operationBindings(closePath))
									: emitExpression(
											condition,
											closePath,
											ownSlot("case_operation_close_condition"),
										),
							},
						},
						context,
					),
				);
			}
		}

		const guardCaseIdPath = (kind: GuardKind): FormPath =>
			(site.authoredPath?.parent() ?? conditionPath ?? group.path)
				.child(generatedNodes.guard(operation.uuid, kind))
				.child("case")
				.attr("case_id");
		// Core treats a link's `case_type` as metadata and never checks the
		// referenced row. A typed selector keeps a mismatched id out of the
		// index, and the type guard addresses the operation's own case only
		// when every selector resolved; otherwise its case id is blank and the
		// atomic submission fails cleanly. Targeting the operation case avoids
		// modifying the linked case merely to validate its type.
		const typeTests: WireExpr[] = [];
		if (links.length > 0) {
			const indexPath = casePath.child("index");
			for (const [linkIndex, link] of links.entries()) {
				const linkPath = indexPath.child(link.identifier);
				if (link.target === null) {
					if (link.nativeIndex === "empty")
						blockBinds.push(emptyIndexBind(linkPath, context));
					continue;
				}
				const linkExpression = (expression: Expression, targetPath: FormPath) =>
					emitExpression(expression, targetPath, {
						entity: "form",
						uuid: formUuid,
						slot: "case_operation_link_target_expression",
						member: {
							operationUuid: operation.uuid,
							identifier: link.identifier,
						},
					});
				const linkSnapshotType =
					operationSnapshotTypes?.links.get(linkIndex) ?? link.targetType;
				blockBinds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: linkPath.toWire(),
								calculate:
									link.keepTargetId && link.target.kind === "expression"
										? linkExpression(link.target.expr, linkPath)
										: emitTarget(
												link.target,
												linkPath,
												repeat,
												fields,
												priorCreates,
												basicCreateIds,
												linkExpression,
												linkSnapshotType,
												selectedCaseRef(linkPath),
											),
							},
						},
						context,
					),
				);
				if (linkRequiresTypeGuard(link)) {
					const guardIdPath = guardCaseIdPath("type");
					const linked = emitTarget(
						link.target,
						guardIdPath,
						repeat,
						fields,
						priorCreates,
						basicCreateIds,
						linkExpression,
						linkSnapshotType,
						selectedCaseRef(guardIdPath),
					);
					const id = originalContextWirePath(guardIdPath, caseIdPath);
					typeTests.push(
						w.and(
							w.gt(w.call("count", [linked]), w.num(0)),
							w.ne(w.call("string", [linked]), id),
						),
					);
				}
			}
		}

		const attributed = (
			value: Expression | undefined,
			attribute: "date_modified" | "user_id",
		) =>
			value === undefined
				? undefined
				: emitExpression(
						value,
						casePath.attr(attribute),
						ownSlot(
							attribute === "date_modified"
								? "case_operation_modified_at"
								: "case_operation_modified_by",
						),
					);
		blockBinds.push(
			...caseMetaBinds(casePath, context, {
				modifiedAt: attributed(operation.modifiedAt, "date_modified"),
				modifiedBy: attributed(operation.modifiedBy, "user_id"),
				blankModifier: savedPosition?.blankModifier,
			}),
		);
		if (!create) {
			blockBinds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: caseIdPath.toWire(),
							calculate:
								operation.placement?.kind === "save-to-case" &&
								(operation.placement.directSelectionId ||
									operation.placement.keepTargetId) &&
								target.kind === "expression"
									? targetExpression(target.expr, caseIdPath)
									: emitTarget(
											target,
											caseIdPath,
											repeat,
											fields,
											priorCreates,
											basicCreateIds,
											targetExpression,
											operationSnapshotTypes?.target ?? caseType,
											selectedCaseRef(caseIdPath),
										),
						},
					},
					context,
				),
			);
		}

		// Each guard is an update-only block after its operation's block that
		// writes the case's own type to itself, with an id that is the
		// operation's case when its check holds and blank otherwise. A blank
		// id refuses the whole submission on Core and HQ, which apply a form's
		// blocks atomically, so the operation's effect rolls back with it. Every
		// read of the operation's block goes through `current()`, which HQ's
		// form builder does not take for an unknown question.
		const guardType = operation.retype ?? caseType;
		const computedGuardTypePath =
			operation.retypeExpression !== undefined
				? casePath.child("update").child("case_type")
				: operation.retype === undefined &&
						(typeExpression !== undefined ||
							(typeChoice && !typeChoice.reapplyPrimaryAtEnd))
					? casePath.child("create").child("case_type")
					: undefined;
		const guards: Element[] = [];
		const guardBinds: Element[] = [];
		for (const kind of operationGuardKinds(operation)) {
			const idPath = guardCaseIdPath(kind);
			const guardCasePath = idPath.parent();
			const guardTypePath = guardCasePath.child("update").child("case_type");
			const id = originalContextWirePath(idPath, caseIdPath);
			const changedType =
				computedGuardTypePath === undefined
					? w.str(guardType)
					: originalContextWirePath(guardTypePath, computedGuardTypePath);
			const fixedGuardType = fixedRetypeGuardType(operation, kind);
			const guardTypeExpression = guardTypeExpressionOf(operation, kind);
			const skippedType = savedSkippedGuardType(operation, kind);
			const typeInGuard =
				guardTypeExpression !== undefined
					? emitExpression(guardTypeExpression, guardTypePath, {
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_guard_type_expression",
							member: { operationUuid: operation.uuid, guard: kind },
						})
					: fixedGuardType !== undefined
						? w.str(fixedGuardType)
						: operation.retypeCondition === undefined
							? changedType
							: w.call("if", [
									emitExpression(
										operation.retypeCondition,
										guardTypePath,
										ownSlot("case_operation_retype_condition"),
									),
									changedType,
									create && skippedType === undefined
										? originalContextWirePath(
												guardTypePath,
												casePath.child("create").child("case_type"),
											)
										: w.str(skippedType ?? caseType),
								]);
			let check: WireExpr;
			if (kind === "type") {
				check = w.and(...typeTests);
			} else if (kind === "retype") {
				// A deterministic authored-key id is type-stable. Allowing an update
				// to retype it would make a later retry of its create definition
				// invoke Core and HQ's implicit create-over-existing retype path.
				// The check also covers session and expression targets whose
				// provenance is unknowable at authoring time.
				const hasKey = w.call("starts-with", [
					id,
					w.str(`${AUTHORED_CASE_ID_VERSION}:`),
				]);
				check =
					operation.retypeCondition === undefined
						? w.not(hasKey)
						: w.or(
								w.not(hasKey),
								w.not(
									emitExpression(
										operation.retypeCondition,
										idPath,
										ownSlot("case_operation_retype_condition"),
									),
								),
							);
			} else {
				// Core trims fixed-column values and caps them at 255 UTF-16 code
				// units, while Nova also requires every authored facet to stay
				// nonblank. The calculates above give Core, HQ and the submission
				// executor one normalized value; this check fails the submission
				// before an invalid value can diverge.
				check = w.and(
					...conditionalTextPaths.map(({ condition, path, slot }) =>
						w.or(
							w.not(emitExpression(condition, idPath, ownSlot(slot))),
							caseScalarTextValueGuard(
								originalContextWirePath(idPath, path),
								"reject",
							),
						),
					),
					...requiredScalarTextPaths.map((path) =>
						caseScalarTextValueGuard(
							originalContextWirePath(idPath, path),
							"reject",
						),
					),
					...optionalScalarTextPaths.map((path) =>
						caseScalarTextValueGuard(
							originalContextWirePath(idPath, path),
							"allow",
						),
					),
				);
			}
			guards.push(
				saveToCaseBlock(
					generatedNodes.guard(operation.uuid, kind),
					typeChoice === undefined ||
						typeChoice.reapplyPrimaryAtEnd ||
						(kind === "text" && typeChoice.keepPrimaryGuardLabel)
						? guardType
						: "",
					[el("update", {}, [el("case_type", {})])],
				),
			);
			guardBinds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: guardTypePath.toWire(),
							calculate: typeInGuard,
						},
					},
					context,
				),
				...caseMetaBinds(guardCasePath, context),
				xel(
					"bind",
					{
						xpath: {
							nodeset: idPath.toWire(),
							calculate: w.call("if", [check, id, w.str("")]),
						},
					},
					context,
				),
			);
		}

		// Order inside the group: the block (in its one-row repeat after that
		// repeat's count node, for a keyed root create), then its condition
		// group, which holds the guards and, for an update or close, the block
		// itself; an operation with no condition has its guards follow its
		// block. HQ's form builder keeps a create's condition as its Open Case
		// Condition and no condition on an update's or close's block, and a
		// guard that ran while its operation did not would fail the submission.
		// The block's type label: blank where the create calculates its type, and
		// a label the block was saved with where its type comes from elsewhere
		// (the case it changes, or a create's own calculation, which HQ's form
		// builder reads in place of the label).
		const editorCaseType =
			operation.placement?.kind === "save-to-case"
				? operation.placement.editorCaseType
				: undefined;
		const caseBlock = saveToCaseBlock(
			site.name,
			editorCaseType ?? (computedType ? "" : caseType),
			caseChildren,
		);
		if (site.authoredPath !== undefined) {
			authoredBlocks.push({
				parentPath: site.authoredPath.parent(),
				placement: "replace",
				element: caseBlock,
				following: guards,
			});
			binds.push(...blockBinds, ...guardBinds);
			if (create) priorCreates.set(operation.uuid, location);
			continue;
		}
		if (site.keyed !== undefined) {
			const countName = generatedNodes.keyedCount(operation.uuid);
			const countPath = group.path.child(countName);
			group.children.push(
				el(countName, {}),
				el(site.keyed, { "jr:template": "" }, [caseBlock]),
			);
			group.controls.push(
				el("group", {}, [
					xel(
						"repeat",
						{
							attributes: { "jr:noAddRemove": "true()" },
							xpath: {
								nodeset: group.path.child(site.keyed).toWire(),
								"jr:count": countPath.toWire(),
							},
						},
						context,
					),
				]),
			);
			binds.push(
				xel(
					"bind",
					{
						attributes: { type: "xsd:int" },
						xpath: { nodeset: countPath.toWire(), calculate: w.num(1) },
					},
					context,
				),
			);
		}
		const conditionBind = (path: FormPath): Element =>
			xel(
				"bind",
				{ xpath: { nodeset: path.toWire(), relevant: relevanceAt(path) } },
				context,
			);
		if (conditionPath !== undefined && !create) {
			binds.push(conditionBind(conditionPath), ...blockBinds, ...guardBinds);
			appendGroup(group, conditionPath.segments().at(-1)?.name ?? "", [
				caseBlock,
				...guards,
			]);
		} else {
			if (site.keyed === undefined) group.children.push(caseBlock);
			binds.push(...blockBinds);
			if (conditionPath !== undefined && guards.length > 0) {
				binds.push(conditionBind(conditionPath));
				appendGroup(group, conditionPath.segments().at(-1)?.name ?? "", guards);
			} else {
				group.children.push(...guards);
			}
			binds.push(...guardBinds);
		}
		if (create) priorCreates.set(operation.uuid, location);
	}
	for (const [uuid, location] of keptChildLocations)
		priorCreates.set(uuid, location);

	// The own case of a several-case form is one shared answer applied to
	// every selected case: HQ's basic update has one case to write, so the
	// source carries one block in the selected-case iteration, after the
	// operations that work on each case. Its group is present only while
	// some shared answer is, and each row only while its answer is, so a
	// blank answer leaves every case's value alone.
	if (severalOwn !== undefined) {
		const block = blockOf.get(severalOwn.uuid);
		if (block === undefined)
			throw new Error(
				`The own case of form ${formUuid} lost its Save to Case block between two reads of one plan.`,
			);
		const site = siteOf(block);
		const { group } = site;
		const selected = site.selected;
		if (selected === undefined || site.condition === undefined)
			throw new Error(
				`The shared update of form ${formUuid} reached emission outside the selected-case iteration. Its block shape always holds both.`,
			);
		const conditionPath = group.path.child(site.condition);
		const casePath = conditionPath.child(site.name).child("case");
		operationSites.push({
			operation: severalOwn.uuid,
			casePath,
			creates: false,
		});
		const updatePath = casePath.child("update");
		const selectedRef = (targetPath: FormPath) =>
			originalContextWirePath(targetPath, selected.idPath);
		const rows = sharedOwnRows(doc, formUuid, severalOwn, attachmentTarget).map(
			(row) => {
				const property = validatePropertyName(row.property);
				const rowPath = updatePath.child(property);
				const bindings = bindingsAt(rowPath, undefined, selectedRef(rowPath));
				const sibling = sharedRowSibling(generatedNodes, fields, row);
				const link = caseWriteValueField(row.value);
				const bare =
					sibling !== undefined || (link !== undefined && !link.link);
				const readSource = (at: WireTermBindings) =>
					sibling !== undefined
						? sibling.toWire()
						: link?.link === true
							? (captureLinkAt(link.field, at) ?? w.str(""))
							: printAt(row.value, row.slot, at);
				const presenceOf = (value: WireExpr) =>
					bare
						? w.and(
								w.gt(w.call("count", [value]), w.num(0)),
								w.ne(w.call("string", [value]), w.str("")),
							)
						: w.ne(w.call("string", [value]), w.str(""));
				const source = readSource(bindings);
				const present = presenceOf(source);
				const presentAtGroup = presenceOf(
					readSource(
						bindingsAt(conditionPath, undefined, selectedRef(conditionPath)),
					),
				);
				const relevant =
					row.condition === undefined
						? present
						: w.and(
								present,
								printAt(
									row.condition,
									{
										entity: "form",
										uuid: formUuid,
										slot: "case_operation_write_condition",
										member: {
											operationUuid: severalOwn.uuid,
											property: row.property,
										},
									},
									bindings,
								),
							);
				return { property, source, presentAtGroup, relevant };
			},
		);
		// The own case's links index each selected case: they stand however
		// the answers do, so a block with a link is always present.
		const links = severalOwn.links ?? [];
		const indexPath = casePath.child("index");
		appendGroup(group, site.condition, [
			saveToCaseBlock(site.name, moduleCaseType, [
				el(
					"update",
					{},
					rows.length === 0
						? [el("case_type", {})]
						: rows.map((row) => el(row.property, {})),
				),
				...(links.length === 0
					? []
					: [
							el(
								"index",
								{},
								links.map((link) =>
									el(link.identifier, {
										case_type: link.targetType,
										relationship: link.relationship,
									}),
								),
							),
						]),
			]),
		]);
		if (links.length === 0)
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: conditionPath.toWire(),
							relevant: w.or(...rows.map((row) => row.presentAtGroup)),
						},
					},
					context,
				),
			);
		if (rows.length === 0)
			// HQ's parser reads an empty `<update/>` beside an index as absent;
			// the case's own type, written to itself, keeps the block an update.
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: updatePath.child("case_type").toWire(),
							calculate: w.str(registrationCaseType(moduleCaseType)),
						},
					},
					context,
				),
			);
		for (const link of links) {
			const linkPath = indexPath.child(link.identifier);
			if (link.target === null) {
				if (link.nativeIndex === "empty")
					binds.push(emptyIndexBind(linkPath, context));
				continue;
			}
			const bindings = bindingsAt(linkPath, undefined, selectedRef(linkPath));
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: linkPath.toWire(),
							calculate: emitTarget(
								link.target,
								linkPath,
								undefined,
								fields,
								priorCreates,
								basicCreateIds,
								(expression) =>
									printAt(
										expression,
										{
											entity: "form",
											uuid: formUuid,
											slot: "case_operation_link_target_expression",
											member: {
												operationUuid: severalOwn.uuid,
												identifier: link.identifier,
											},
										},
										bindings,
									),
								link.targetType,
								selectedRef(linkPath),
							),
						},
					},
					context,
				),
			);
		}
		for (const row of rows) {
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: updatePath.child(row.property).toWire(),
							calculate: row.source,
							relevant: row.relevant,
						},
					},
					context,
				),
			);
		}
		binds.push(
			...caseMetaBinds(casePath, context),
			xel(
				"bind",
				{
					xpath: {
						nodeset: casePath.attr("case_id").toWire(),
						calculate: originalContextWirePath(
							casePath.attr("case_id"),
							selected.idPath,
						),
					},
				},
				context,
			),
		);
	}

	// A child a field writes in a several-case form keeps its wire:
	// HQ's build writes no subcase in a form of a menu that
	// selects several cases, so its active create is this block in each
	// selected case's row, at the subcase's index. Its rows read the nodes
	// the subcase names; its id is a new one per row; its condition, when it
	// has one, is its Open Case Condition.
	for (const subcase of basicSubcases) {
		if (!subcase.inSource) continue;
		const location = keptChildLocations.get(subcase.operationUuid);
		const action =
			plan.kind === "basic" ? plan.actions.subcases[subcase.index] : undefined;
		if (location === undefined || action === undefined) continue;
		const operation = location.operation;
		const block = blockOf.get(subcase.operationUuid);
		if (block === undefined) continue;
		const { group, name: blockName, selected } = keptChildSite(block);
		const { casePath } = location;
		const createPath = casePath.child("create");
		const updatePath = casePath.child("update");
		const indexPath = casePath.child("index");
		const indexId = action.reference_id || "parent";
		const propertyEntries = Object.entries(action.case_properties);
		group.children.push(
			saveToCaseBlock(blockName, action.case_type, [
				el("create", {}, [
					el("case_type", {}),
					el("case_name", {}),
					el("owner_id", {}),
				]),
				...(propertyEntries.length === 0
					? []
					: [
							el(
								"update",
								{},
								propertyEntries.map(([property]) => el(property, {})),
							),
						]),
				el("index", {}, [
					el(indexId, {
						case_type: moduleCaseType ?? "",
						relationship: action.relationship,
					}),
				]),
			]),
		);
		const inRepeat = action.repeat_context !== "";
		const sourceRef = (raw: string, targetPath: FormPath): WireExpr => {
			const source = FormPath.parse(
				validateXFormPath(raw, form.dataRootName),
				form.dataRootName,
			);
			return inRepeat
				? originalContextWirePath(targetPath, source)
				: source.toWire();
		};
		const namePath = createPath.child("case_name");
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: casePath.attr("case_id").toWire(),
						calculate: w.call("uuid"),
					},
				},
				context,
			),
		);
		if (operation.condition !== undefined) {
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: casePath.toWire(),
							relevant: printAt(
								operation.condition,
								{
									entity: "form",
									uuid: formUuid,
									slot: "case_operation_condition",
									member: { operationUuid: operation.uuid },
								},
								bindingsAt(
									casePath,
									location.repeat,
									originalContextWirePath(casePath, selected.idPath),
								),
							),
						},
					},
					context,
				),
			);
		}
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: createPath.child("case_type").toWire(),
						calculate: w.str(action.case_type),
					},
				},
				context,
			),
			xel(
				"bind",
				{
					xpath: {
						nodeset: namePath.toWire(),
						calculate: sourceRef(action.name_update.question_path, namePath),
					},
				},
				context,
			),
			xel(
				"bind",
				{
					xpath: {
						nodeset: createPath.child("owner_id").toWire(),
						calculate: META_USER_ID,
					},
				},
				context,
			),
		);
		for (const [property, mapping] of propertyEntries) {
			const propertyPath = updatePath.child(property);
			const source = sourceRef(mapping.question_path, propertyPath);
			binds.push(
				xel(
					"bind",
					{
						xpath: {
							nodeset: propertyPath.toWire(),
							calculate: source,
							relevant: w.gt(w.call("count", [source]), w.num(0)),
						},
					},
					context,
				),
			);
		}
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: indexPath.child(indexId).toWire(),
						// The selected case of the row the block stands in.
						calculate: originalContextWirePath(
							indexPath.child(indexId),
							selected.idPath,
						),
					},
				},
				context,
			),
			...caseMetaBinds(casePath, context),
		);
	}

	// The own close in a block of its own: a close-only block of the form's
	// own case, or in a several-case form of each selected case in its row,
	// inside a group whose relevance is the close condition, so a case the
	// condition leaves open is sent no block at all. A several-case form that
	// closes every selected case unconditionally writes its block in the
	// row's operations group, with no group around it. A close-only block
	// writes no case type, which would undo a retype that ran before it
	// (`XFormCaseBlock.add_close_block` writes none either).
	const ownCloseBlock = blockOf.get("own-close");
	if (ownCloseBlock !== undefined) {
		const ownOperation = operations.find(({ action }) => action === "own");
		const recordOwnClose = (casePath: FormPath) => {
			if (ownOperation !== undefined)
				operationSites.push({
					operation: ownOperation.uuid,
					casePath,
					creates: false,
					part: "own-close",
				});
		};
		const site = siteOf(ownCloseBlock);
		const { group } = site;
		const condition = ownCloseCondition();
		if (site.selected !== undefined) {
			const selected = site.selected;
			const block = saveToCaseBlock(site.name, moduleCaseType, [
				el("close", {}),
			]);
			let blockParentPath = group.path;
			if (site.condition === undefined) {
				if (condition !== undefined)
					throw new Error(
						`The own close of form ${formUuid} closes the selected cases under a condition, and its Save to Case path holds no condition group to carry it.`,
					);
				group.children.push(block);
			} else {
				if (condition === undefined)
					throw new Error(
						`The own close of form ${formUuid} closes every selected case, and its Save to Case path holds a condition group with no condition to carry.`,
					);
				const conditionPath = group.path.child(site.condition);
				appendGroup(group, site.condition, [block]);
				binds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: conditionPath.toWire(),
								// A form over several cases reads none of them as its
								// own (`MULTI_SELECT_SHARED_CASE_EXPRESSION`), so the
								// condition holds no form read to bind.
								relevant: printAt(
									condition,
									closeConditionSlot,
									bindingsAt(
										conditionPath,
										undefined,
										originalContextWirePath(conditionPath, selected.idPath),
									),
								),
							},
						},
						context,
					),
				);
				blockParentPath = conditionPath;
			}
			const casePath = blockParentPath.child(site.name).child("case");
			recordOwnClose(casePath);
			binds.push(
				...caseMetaBinds(casePath, context),
				xel(
					"bind",
					{
						xpath: {
							nodeset: casePath.attr("case_id").toWire(),
							calculate: originalContextWirePath(
								casePath.attr("case_id"),
								selected.idPath,
							),
						},
					},
					context,
				),
			);
		} else {
			const conditionName = site.condition ?? generatedNodes.conditionClose();
			const conditionPath = group.path.child(conditionName);
			const casePath = conditionPath.child(site.name).child("case");
			recordOwnClose(casePath);
			appendGroup(group, conditionName, [
				saveToCaseBlock(site.name, moduleCaseType, [el("close", {})]),
			]);
			if (condition !== undefined)
				binds.push(
					xel(
						"bind",
						{
							xpath: {
								nodeset: conditionPath.toWire(),
								relevant: printOwnClose(
									condition,
									bindingsAt(conditionPath, undefined, selectedCaseIdRef),
								),
							},
						},
						context,
					),
				);
			binds.push(
				...caseMetaBinds(casePath, context),
				xel(
					"bind",
					{
						xpath: {
							nodeset: casePath.attr("case_id").toWire(),
							calculate: registration
								? ownCreateIdAt(casePath.attr("case_id"))
								: selectedCaseIdRef,
						},
					},
					context,
				),
			);
		}
	}

	// Each group is a data element and a `<group ref>` with no label, no
	// appearance and no bind, so HQ's form builder keeps it a group. Its
	// control stands where its data stands among its parent's: the root
	// `nova_operations` group first, a repeat's after the repeat's authored
	// controls and before its `nova_subcases` and `nova_selected_cases`.
	const dataChildren: CaseOperationDataChild[] = [...authoredBlocks];
	const bodyChildren: CaseOperationBodyChild[] = [];
	const selectedItemKeys = new Set(
		[...selectedScopes.values()].map((scope) => scope.itemPath.toXPath()),
	);
	const atRoot = (path: FormPath) => path.segments().length === 1;
	const groupControl = (group: GeneratedGroup): Element =>
		xel(
			"group",
			{ xpath: { ref: group.path.toWire() } },
			context,
			group.controls,
		);
	const groupPositions = new Map(
		(doc.forms[formUuid]?.caseChangeGroups ?? []).flatMap((position) => {
			const uuid = position.parent;
			const field = uuid === undefined ? undefined : doc.fields[uuid];
			const path =
				uuid === undefined
					? FormPath.root(form.dataRootName)
					: fields.get(uuid)?.path;
			if (path === undefined) return [];
			const parent =
				field === undefined ? path : descendFormPathIntoField(field, path);
			return [[parent.child(position.group).toXPath(), position] as const];
		}),
	);
	const placement = (
		before: Uuid | "end" | undefined,
		control: boolean,
		append: boolean,
	): CaseOperationSiblingPlacement => {
		if (before === undefined)
			return { placement: append ? ("append" as const) : ("prepend" as const) };
		if (before === "end") return { placement: "append" as const };
		const anchor = fields.get(before)?.path;
		const field = doc.fields[before];
		if (anchor === undefined || field === undefined)
			return { placement: "append" as const };
		return {
			placement: "before" as const,
			sibling: control
				? descendFormPathIntoField(field, anchor).toXPath()
				: field.id,
		};
	};
	const appendGroupAt = (group: GeneratedGroup, append: boolean) => {
		const position = groupPositions.get(group.path.toXPath());
		dataChildren.push({
			...placement(position?.beforeDataField, false, append),
			parentPath: group.parentPath,
			element: el(group.name, {}, group.children),
		});
		bodyChildren.push({
			...(!atRoot(group.parentPath) && { parentPath: group.parentPath }),
			...placement(position?.beforeControlField, true, append),
			element: groupControl(group),
		});
	};
	for (const group of operationGroups.values()) {
		if (group.children.length === 0) continue;
		if (selectedItemKeys.has(group.parentPath.toXPath())) continue;
		appendGroupAt(group, !atRoot(group.parentPath));
	}
	for (const group of subcaseGroups.values()) appendGroupAt(group, true);

	const selectionSites: SelectedCaseOperationScope[] = [];
	// The field a generated group stands in, by the path its children take,
	// as `groupPositions` names it.
	const fieldOfGroupParent = new Map(
		[...fields].flatMap(([uuid, location]) => {
			const field = doc.fields[uuid];
			return field === undefined
				? []
				: [
						[
							descendFormPathIntoField(field, location.path).toXPath(),
							uuid,
						] as const,
					];
		}),
	);
	for (const scope of selectedScopes.values()) {
		const held = groupPositions.get(scope.containerPath.toXPath());
		const mandatoryGroups = [...operationGroups.values()].filter(
			(group) => group.parentPath.toXPath() === scope.itemPath.toXPath(),
		);
		const scopeGroups = orderHeldCaseChangeSiblings(
			mandatoryGroups,
			held?.selectedRowGroups?.map(({ group }) => group),
			(group) => group.name,
		).map((group) => {
			const order = held?.selectedRowGroups?.find(
				({ group: name }) => name === group.name,
			)?.children;
			return {
				...group,
				children: orderHeldCaseChangeSiblings(
					group.children,
					order,
					(child) => child.name,
				),
				controls: orderHeldCaseChangeSiblings(
					group.controls,
					order,
					(control) => control.attribs.ref?.split("/").at(-1),
				),
			};
		});
		if (scopeGroups.length === 0) continue;
		const idsPath = scope.containerPath.attr("ids");
		const countPath = scope.containerPath.attr("count");
		const currentIndexPath = scope.containerPath.attr("current_index");
		const indexPath = scope.itemPath.attr("index");
		if (selectedCasesInstanceId === undefined)
			throw new Error(
				"Selected-case iteration needs the entry's selected-case instance.",
			);
		const names = scope.countPlacement;
		const parentField = atRoot(scope.authoredParentPath)
			? undefined
			: fieldOfGroupParent.get(scope.authoredParentPath.toXPath());
		selectionSites.push({
			container: scope.name,
			...(parentField !== undefined && { parentField }),
			rowGroups: scopeGroups.map((group) => ({
				group: group.name,
				children: group.children.map((child) => child.name),
			})),
			parent: scope.authoredParentPath,
			row: scope.itemPath,
			id: scope.idPath,
			ids: names === undefined ? idsPath : scope.containerPath.child(names.ids),
			count:
				names === undefined
					? countPath
					: scope.containerPath.child(names.count),
			index:
				names === undefined ? indexPath : scope.itemPath.child(names.index),
			...(names === undefined && { currentIndex: currentIndexPath }),
			instance: selectedCasesInstanceId,
		});
		if (names !== undefined) {
			emitSelectedCountPlacement(
				scope,
				names,
				scopeGroups.map(groupControl),
				scopeGroups.map((group) => el(group.name, {}, group.children)),
				selectedCasesInstanceId,
				context,
				binds,
				setvalues,
				dataChildren,
				bodyChildren,
				placement(held?.beforeDataField, false, true),
				placement(held?.beforeControlField, true, true),
			);
			continue;
		}
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: currentIndexPath.toWire(),
						calculate: w.call("count", [scope.itemPath.toWire()]),
					},
				},
				context,
			),
		);
		// Model iteration stands at the form root alone, so it fills its ids
		// and count as the form loads.
		setvalues.push(
			xel(
				"setvalue",
				{
					attributes: { event: "xforms-ready" },
					xpath: {
						ref: idsPath.toWire(),
						value: joinedSelectedCaseIds(selectedCasesInstanceId),
					},
				},
				context,
			),
			xel(
				"setvalue",
				{
					attributes: { event: "xforms-ready" },
					xpath: {
						ref: countPath.toWire(),
						value: w.call("count-selected", [idsPath.toWire()]),
					},
				},
				context,
			),
			xel(
				"setvalue",
				{
					attributes: { event: "jr-insert" },
					xpath: {
						ref: indexPath.toWire(),
						value: w.call("int", [currentIndexPath.toWire()]),
					},
				},
				context,
			),
			xel(
				"setvalue",
				{
					attributes: { event: "jr-insert" },
					xpath: {
						ref: scope.idPath.toWire(),
						value: w.call("selected-at", [
							idsPath.toWire(),
							w.context([w.parent(), w.attr("index")]),
						]),
					},
				},
				context,
			),
		);
		dataChildren.push({
			parentPath: scope.authoredParentPath,
			...placement(held?.beforeDataField, false, true),
			element: el(
				scope.name,
				{
					ids: "",
					count: "",
					current_index: "",
					"vellum:role": "Repeat",
				},
				[
					el(
						"item",
						{ id: "", index: "", "jr:template": "" },
						scopeGroups.map((group) => el(group.name, {}, group.children)),
					),
				],
			),
		});
		bodyChildren.push({
			...(!atRoot(scope.authoredParentPath) && {
				parentPath: scope.authoredParentPath,
			}),
			...placement(held?.beforeControlField, true, true),
			// A repeat's wrapper group carries no `ref`, as HQ's form builder
			// writes it (`mugs/types/group.js`, `writeControlRefAttr: null`).
			element: el("group", {}, [
				xel(
					"repeat",
					{
						attributes: { "jr:noAddRemove": "true()" },
						xpath: {
							nodeset: scope.itemPath.toWire(),
							"jr:count": countPath.toWire(),
						},
					},
					context,
					scopeGroups.map(groupControl),
				),
			]),
		});
	}

	const heldGroups = [...groupPositions.keys()];
	return {
		operations: operationSites,
		selections: selectionSites,
		dataChildren: orderHeldCaseChangeSiblings(
			dataChildren,
			heldGroups,
			({ parentPath, element }) => parentPath.child(element.name).toXPath(),
		),
		binds,
		setvalues,
		bodyChildren: orderHeldCaseChangeSiblings(
			bodyChildren,
			heldGroups,
			({ element }) => {
				if (element.attribs.ref !== undefined) return element.attribs.ref;
				const repeat = element.children.find(
					(child): child is Element => isTag(child) && child.name === "repeat",
				);
				const row = repeat?.attribs.nodeset;
				return row?.endsWith("/item") ? row.slice(0, -5) : undefined;
			},
		),
	};
}

/**
 * A selected-cases iteration inside a repeat, in the count placement a query
 * repeat takes there (`builder.ts::buildQueryRepeat`):
 *
 *   <nova_selected_cases>
 *     <nova_query_ids_nova_selected_cases/> <nova_query_count_nova_selected_cases/>
 *     <item jr:template="">
 *       <nova_query_id_nova_selected_cases/> <nova_query_index_nova_selected_cases/> <nova_operations>…</nova_operations>
 *     </item>
 *   </nova_selected_cases>
 *
 * Model iteration cannot stand there: its `@current_index` counts the rows of
 * every outer row, so a second outer row reads an index past its own ids
 * (`questions/model-iteration-repeat-nested-in-another-repeat-of-any-kind`).
 * Here every read is relative to the outer row: the ids and count are
 * calculates in the wrapper, each row's index and id are the count
 * placement's (`countPlacementRow.ts`), and a row past the end is not
 * relevant (`position()`, which names no trigger, so the row's condition is
 * not its own trigger: `XPathConditional.java::getExprsTriggersAccumulator`).
 */
function emitSelectedCountPlacement(
	scope: {
		readonly authoredParentPath: FormPath;
		readonly name: string;
		readonly containerPath: FormPath;
		readonly itemPath: FormPath;
		readonly idPath: FormPath;
	},
	names: SelectedCountPlacement,
	operationsControls: readonly Element[],
	operationsData: readonly Element[],
	selectedCasesInstanceId: string,
	context: WireElementContext,
	binds: Element[],
	setvalues: Element[],
	dataChildren: CaseOperationDataChild[],
	bodyChildren: CaseOperationBodyChild[],
	dataPlacement: CaseOperationSiblingPlacement,
	controlPlacement: CaseOperationSiblingPlacement,
): void {
	const idsPath = scope.containerPath.child(names.ids);
	const countPath = scope.containerPath.child(names.count);
	const generatedBind = (
		path: FormPath,
		calculate: WireExpr,
		type?: "xsd:int",
	): Element =>
		xel(
			"bind",
			{
				...(type === undefined ? {} : { attributes: { type } }),
				xpath: {
					nodeset: path.toWire(),
					"vellum:nodeset": path.toWire("hashtag"),
					calculate,
				},
			},
			context,
		);
	const guard = w.lt(
		w.call("position"),
		w.context([w.parent(), w.step(names.count)]),
	);
	binds.push(
		generatedBind(idsPath, joinedSelectedCaseIds(selectedCasesInstanceId)),
		generatedBind(
			countPath,
			w.call("count-selected", [w.context([w.parent(), w.step(names.ids)])]),
			"xsd:int",
		),
		xel(
			"bind",
			{
				xpath: {
					"vellum:nodeset": scope.itemPath.toWire("hashtag"),
					nodeset: scope.itemPath.toWire(),
					relevant: guard,
					"vellum:relevant": guard,
				},
			},
			context,
		),
	);
	const row = countPlacementRowPieces(scope.itemPath, names, context);
	binds.push(...row.binds);
	setvalues.push(...row.setvalues);
	dataChildren.push({
		parentPath: scope.authoredParentPath,
		...dataPlacement,
		element: el(scope.name, {}, [
			el(names.ids, {}),
			el(names.count, {}),
			el("item", { "jr:template": "" }, [
				el(names.id, {}),
				el(names.index, {}),
				...operationsData,
			]),
		]),
	});
	bodyChildren.push({
		parentPath: scope.authoredParentPath,
		...controlPlacement,
		// The wrapper's own group carries its `ref` and nothing else, so HQ's
		// form builder reads it as a plain Group around a Repeat named `item`;
		// the repeat's group carries none, as the form builder writes it.
		element: xel(
			"group",
			{ xpath: { ref: scope.containerPath.toWire() } },
			context,
			[
				el("group", {}, [
					xel(
						"repeat",
						{
							attributes: { "jr:noAddRemove": "true()" },
							xpath: {
								nodeset: scope.itemPath.toWire(),
								"jr:count": countPath.toWire(),
							},
						},
						context,
						[...operationsControls],
					),
				]),
			],
		),
	});
}

function insertCaseOperationGroup(
	parent: Element,
	group: Element,
	matches: (node: Element) => boolean,
): void {
	const index = parent.children.findIndex(
		(node) => isTag(node) && matches(node),
	);
	if (index < 0) appendChildren(parent, [group]);
	else {
		group.parent = parent;
		parent.children.splice(index, 0, group);
		relinkSiblings(parent.children);
	}
}

/** Attach operation groups under `/data` or their exact repeat template. */
export function attachCaseOperationData(
	data: Element,
	children: readonly CaseOperationDataChild[],
): void {
	for (const child of children) {
		let parent = data;
		const segments = child.parentPath.segments();
		for (let index = 1; index < segments.length; index += 1) {
			const segment = segments[index];
			if (segment.kind !== "element") {
				throw new Error(
					`Case-operation splice path '${child.parentPath.toXPath()}' cannot end in an attribute.`,
				);
			}
			const next = findOne(
				(candidate) => candidate.name === segment.name,
				parent.children,
				false,
			);
			if (next === null) {
				throw new Error(
					`Case-operation splice path '${child.parentPath.toXPath()}' is absent from the XForm data tree.`,
				);
			}
			parent = next;
		}
		if (child.placement === "replace") {
			const index = parent.children.findIndex(
				(node) => isTag(node) && node.name === child.element.name,
			);
			if (index === -1)
				throw new Error(
					"The authored case change is missing from the submitted form.",
				);
			const replacements = [child.element, ...child.following];
			for (const node of replacements) node.parent = parent;
			parent.children.splice(index, 1, ...replacements);
			relinkSiblings(parent.children);
		} else if (child.placement === "before") {
			insertCaseOperationGroup(
				parent,
				child.element,
				(node) => node.name === child.sibling,
			);
		} else if (child.placement === "append") {
			appendChildren(parent, [child.element]);
		} else if (segments.length === 1) {
			// Root-scoped operations are the first submission effects. Keeping the
			// singular operation group before the authored field tree also keeps it
			// before every repeat-scoped group in JavaRosa's document-order walk.
			prependChildren(parent, [child.element]);
		} else {
			appendChildren(parent, [child.element]);
		}
	}
}

/** Attach each group's control inside its authored parent or the body. */
export function attachCaseOperationBody(
	body: Element,
	children: readonly CaseOperationBodyChild[],
): void {
	for (const child of children) {
		let parent: Element = body;
		if (child.parentPath !== undefined) {
			const container = findOne(
				(candidate) =>
					(candidate.name === "repeat" &&
						candidate.attribs.nodeset === child.parentPath?.toXPath()) ||
					(candidate.name === "group" &&
						candidate.attribs.ref === child.parentPath?.toXPath()),
				body.children,
				true,
			);
			if (container === null) {
				throw new Error(
					`Case-operation scope '${child.parentPath.toXPath()}' is absent from the XForm body.`,
				);
			}
			parent = container;
		}
		if (child.placement === "before")
			insertCaseOperationGroup(
				parent,
				child.element,
				(node) =>
					node.attribs.ref === child.sibling ||
					findOne(
						(nested) =>
							nested.name === "repeat" &&
							nested.attribs.nodeset === child.sibling,
						node.children,
						false,
					) !== null,
			);
		else if (child.placement === "prepend")
			prependChildren(parent, [child.element]);
		else appendChildren(parent, [child.element]);
	}
}

/** Where each case operation expression of a form is printed: the
 *  bindings of the node its text stands in, by `caseOperationPlaceKey`. A
 *  slot is printed with these bindings exactly where a Save to Case block
 *  holds it; a slot Case Management holds has none. */
export type CaseOperationPlaces = Map<string, WireTermBindings>;

/** The key of a case operation slot among a form's places. */
export function caseOperationPlaceKey(slot: FormExpressionSlotRef): string {
	const member =
		"member" in slot ? (slot.member as Readonly<Record<string, unknown>>) : {};
	return JSON.stringify([
		slot.slot,
		slot.uuid,
		member.operationUuid ?? null,
		member.property ?? null,
		member.via ?? null,
		member.identifier ?? null,
		member.guard ?? null,
	]);
}

const authoredChangePathsByDoc = new WeakMap<
	BlueprintDoc,
	Map<Uuid, ReadonlyMap<Uuid, FieldLocation>>
>();

export function authoredCaseChangePaths(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, FieldLocation> {
	let forms = authoredChangePathsByDoc.get(doc);
	if (forms === undefined) {
		forms = new Map();
		authoredChangePathsByDoc.set(doc, forms);
	}
	const cached = forms.get(formUuid);
	if (cached !== undefined) return cached;
	const paths = new Map<Uuid, FieldLocation>();
	for (const [uuid, location] of collectFieldLocations(doc, formUuid)) {
		const field = doc.fields[uuid];
		if (field?.kind === "case_change") paths.set(field.operationUuid, location);
	}
	forms.set(formUuid, paths);
	return paths;
}

/** Project the fields that have wire paths. The field rule owns invalid IDs,
 * and neither an invalid element nor its descendants have an XForm path. */
export function collectFieldLocations(
	doc: BlueprintDoc,
	formUuid: Uuid,
): ReadonlyMap<Uuid, FieldLocation> {
	const result = new Map<Uuid, FieldLocation>();
	const layout = submissionLayout(formUuid, doc.fields, doc.fieldOrder);
	const walk = (
		parentUuid: Uuid,
		parentPath: FormPath,
		repeat: Uuid | undefined,
	): void => {
		for (const uuid of layout.children.get(parentUuid) ?? []) {
			const field = doc.fields[uuid];
			if (field === undefined || !XML_ELEMENT_NAME_REGEX.test(field.id))
				continue;
			const path = parentPath.child(field.id);
			const fieldRepeat = field.kind === "repeat" ? uuid : repeat;
			result.set(uuid, { path, repeat: fieldRepeat });
			walk(uuid, descendFormPathIntoField(field, path), fieldRepeat);
		}
	};
	walk(formUuid, FormPath.root(doc.forms[formUuid]?.dataRootName), undefined);
	return result;
}

function enclosingRepeatRead(
	fields: ReadonlyMap<Uuid, FieldLocation>,
	fieldRepeat: Uuid | undefined,
	consumerRepeat: Uuid | undefined,
): boolean {
	if (fieldRepeat === undefined || consumerRepeat === undefined) return false;
	if (fieldRepeat === consumerRepeat) return true;
	const source = fields.get(fieldRepeat)?.path.segments();
	const consumer = fields.get(consumerRepeat)?.path.segments();
	return (
		source !== undefined &&
		consumer !== undefined &&
		source.length < consumer.length &&
		source.every(
			(step, i) =>
				step.kind === consumer[i].kind && step.name === consumer[i].name,
		)
	);
}

function bindFieldPaths(
	fields: ReadonlyMap<Uuid, FieldLocation>,
	consumerRepeat: Uuid | undefined,
	targetPath: FormPath,
): ReadonlyMap<Uuid, WireExpr> {
	return new Map(
		[...fields].map(([uuid, field]) => [
			uuid,
			enclosingRepeatRead(fields, field.repeat, consumerRepeat)
				? originalContextWirePath(targetPath, field.path)
				: field.path.toWire(),
		]),
	);
}

/** A case block can ask for the position of any row that contains it.
 * Unlike a scalar field read, the absolute path would see the first row. */
function bindEnclosingRepeatPaths(
	doc: BlueprintDoc,
	fields: ReadonlyMap<Uuid, FieldLocation>,
	targetPath: FormPath,
): NonNullable<WireTermBindings["formRepeatPositions"]> {
	const target = targetPath.segments();
	const positions = new Map<Uuid, { relative: WirePath; absolute: WirePath }>();
	for (const [uuid, field] of fields) {
		if (field.repeat !== uuid) continue;
		const authored = doc.fields[uuid];
		if (authored?.kind !== "repeat") continue;
		const row = descendFormPathIntoField(authored, field.path);
		const path = row.segments();
		if (
			path.length < target.length &&
			path.every(
				(part, i) =>
					part.kind === target[i].kind && part.name === target[i].name,
			)
		)
			positions.set(uuid, {
				relative: originalContextWirePath(targetPath, row),
				absolute: row.toWire(),
			});
	}
	return positions;
}

function boundFieldPath(
	fields: ReadonlyMap<Uuid, FieldLocation>,
	uuid: Uuid,
	consumerRepeat: Uuid | undefined,
	targetPath: FormPath,
): WireExpr {
	const field = fields.get(uuid);
	if (field === undefined) return w.str("");
	return enclosingRepeatRead(fields, field.repeat, consumerRepeat)
		? originalContextWirePath(targetPath, field.path)
		: field.path.toWire();
}

/** A read of an earlier create's id goes through `current()`, at the form
 * root as in a repeat row: HQ's form builder takes an absolute path into a
 * case block for an unknown question. */
function bindOperationPaths(
	creates: ReadonlyMap<Uuid, OperationLocation>,
	basicCreateIds: ReadonlyMap<Uuid, WireExpr>,
	targetPath: FormPath,
): ReadonlyMap<Uuid, WireExpr> {
	return new Map([
		...basicCreateIds,
		...[...creates].map(
			([uuid, producer]) =>
				[
					uuid,
					originalContextWirePath(
						targetPath,
						producer.casePath.attr("case_id"),
					),
				] as const,
		),
	]);
}

function emitTarget(
	target: CaseTarget,
	targetPath: FormPath,
	consumerRepeat: Uuid | undefined,
	fields: ReadonlyMap<Uuid, FieldLocation>,
	creates: ReadonlyMap<Uuid, OperationLocation>,
	basicCreateIds: ReadonlyMap<Uuid, WireExpr>,
	emitExpression: (expression: Expression, targetPath: FormPath) => WireExpr,
	expectedCaseType: string,
	selectedCaseIdRef: WireExpr,
): WireExpr {
	switch (target.kind) {
		case "new":
			return target.idFrom === undefined
				? w.call("uuid")
				: boundFieldPath(fields, target.idFrom, consumerRepeat, targetPath);
		case "session":
			return selectedCaseIdRef;
		case "expression": {
			const id = emitExpression(target.expr, targetPath);

			return typedRuntimeCaseId(id, expectedCaseType);
		}
		case "worker-record":
			// A Save to Case block reads the worker's record from the case
			// database: the `usercase_id` datum exists only where HQ's
			// `usercase_update` action is active (`util.py::actions_use_usercase`).
			return USERCASE_ID_FUNCTION;
		case "op": {
			const producer = creates.get(target.opUuid);
			if (producer === undefined)
				return basicCreateIds.get(target.opUuid) ?? w.str("");
			return originalContextWirePath(
				targetPath,
				producer.casePath.attr("case_id"),
			);
		}
	}
}

function typedRuntimeCaseId(id: WireExpr, caseType: string): WireExpr {
	return w.append(caseById(id, "casedb", caseType), [w.attr("case_id")]);
}

/**
 * uuid → XPath bindings for a lookup itemset filter evaluated at
 * `questionPath`. `current()` is the question node contextualized to its
 * repeat iteration (`ItemSetUtils.populateDynamicChoices` builds the
 * evaluation context from the question ref), so any repeat-borne answer —
 * the question's own repeat or an enclosing one — correlates through
 * `current()` relative steps, while root singular answers print absolute
 * paths. Validation already restricts references to value-bearing earlier
 * fields in the current or an enclosing repeat.
 */
export function bindLookupFilterFieldPaths(
	fields: ReadonlyMap<Uuid, FieldLocation>,
	questionPath: FormPath,
): ReadonlyMap<Uuid, WireExpr> {
	return new Map(
		[...fields].map(([uuid, field]) => [
			uuid,
			field.repeat !== undefined
				? originalContextWirePath(questionPath, field.path)
				: field.path.toWire(),
		]),
	);
}

/** The read of a case property at a case operation's root: a property of
 *  the menu's case type, or a standard property that names no type, which
 *  the operation's row (the case the menu chose) types as the checker does
 *  (`context.ts::slotContext`), reads that case from the case database. */
export function formCasePropertyResolver(
	moduleCaseType: string | undefined,
	selectedCaseIdRef: WireExpr,
): NonNullable<WireTermBindings["caseProperty"]> {
	return (property, root, scope) => {
		if (
			scope !== "root" ||
			moduleCaseType === undefined ||
			(property.caseType ?? moduleCaseType) !== moduleCaseType
		)
			return undefined;
		return emitAnchoredProperty(property, root, selectedCaseIdRef);
	};
}
function emitAnchoredProperty(
	property: PropertyRef,
	root: InstanceRoot,
	selectedCaseIdRef: WireExpr,
): WireExpr {
	const via = property.via;
	const base =
		via === undefined || via.kind === "self"
			? caseById(selectedCaseIdRef, root)
			: via.kind === "ancestor"
				? buildAncestorJoinNodeset(via.via, root, selectedCaseIdRef)
				: undefined;
	if (base === undefined)
		throw new Error(
			"A scalar record property cannot traverse a collection relation. The on-device compatibility gate must reject this expression before emission.",
		);
	return w.append(base, [casePropertyStep(property.property)]);
}

/** Whether an expression reads the device's clock, `now()`. */
function holdsClockRead(expression: Expression): boolean {
	let found = false;
	walkExpressionNodes(expression, (node) => {
		if (node.kind === "now") found = true;
	});
	return found;
}
