import { FORM_METADATA_ROLES } from "./formMetadata";
/** The one persisted expression vocabulary. Contextual admission belongs to profiles/check. */

import { z } from "zod";
import {
	AUTHORED_CASE_PROPERTY_NAME_PATTERN,
	formCasePropertyNameSchema,
	readCasePropertyNameSchema,
} from "../casePropertyName";
import { casePropertyDataTypeSchema } from "../casePropertyTypes";
import { caseIndexNameSchema } from "../caseRelations";
import { externalUserPropertyNameSchema } from "../externalUserProperty";
import type { GuardKind } from "../forms";
import {
	persistableJsonNumberSchema,
	persistableJsonPositiveNumberSchema,
} from "../jsonNumber";
import { type LookupTableId, lookupTableIdSchema } from "../lookupIds";
import { type LookupRead, lookupReadSchema } from "../lookupRead";
import { searchResultsNameSchema } from "../searchResultsName";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	hasRestoredCaseFallback,
	isStandardCaseListProperty,
} from "../standardCaseProperties";
import { type Uuid, uuidSchema } from "../uuid";
import { XML_NCNAME_PATTERN } from "../xmlName";
import {
	DISTANCE_UNITS,
	type DistanceUnit,
	distanceValidationIssue,
} from "./distance";
import { isSearchJsonNumber, isServerNumberText } from "./numberLiteral";
import { isSearchJsonData } from "./searchJson";
import {
	type SearchCountSpelling,
	searchCountThreshold,
} from "./searchSubcaseCount";

import {
	CALL_FUNCTIONS,
	type CallFunction,
} from "./vocabulary/names.generated";

export { SESSION_USER_FIELD_PATTERN } from "../externalUserProperty";
export type { DistanceUnit } from "./distance";
export {
	CALL_FUNCTIONS,
	type CallFunction,
} from "./vocabulary/names.generated";

export type CheckPath = readonly (string | number)[];
/** CommCare HQ's case type grammar, as its menu page checks it. */
export const CASE_TYPE_PATTERN = /^[A-Za-z0-9_-]+$/;
export const MAX_CASE_TYPE_LENGTH = 255;
export const CASE_PROPERTY_PATTERN = AUTHORED_CASE_PROPERTY_NAME_PATTERN;
export const XML_ELEMENT_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
export const caseTypeNameSchema = z.string().regex(CASE_TYPE_PATTERN);
export const relationStepSchema = z.strictObject({
	identifier: caseIndexNameSchema,
	throughCaseType: caseTypeNameSchema.optional(),
});
export type RelationStep = z.infer<typeof relationStepSchema>;
export const relationPathSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("self") }),
	z.strictObject({
		kind: z.literal("ancestor"),
		via: z.tuple([relationStepSchema], relationStepSchema),
		/** An HQ Search traverses the written links without inferring a case type. */
		searchUnqualified: z.literal(true).optional(),
	}),
	z.strictObject({
		kind: z.literal("subcase"),
		identifier: caseIndexNameSchema,
		ofCaseType: caseTypeNameSchema.optional(),
		searchUnqualified: z.literal(true).optional(),
	}),
	z.strictObject({
		kind: z.literal("any-relation"),
		identifier: caseIndexNameSchema,
		ofCaseType: caseTypeNameSchema.optional(),
	}),
]);
export type RelationPath = z.infer<typeof relationPathSchema>;
const NAME_PART = "[A-Za-z_][A-Za-z_0-9.-]*";
const SEARCH_INDEX_STEP = new RegExp(
	`^(?:@|${NAME_PART}::)?(?:${NAME_PART}:)?(?:${NAME_PART}|\\*)$`,
);

export const propertyRefSchema = z
	.strictObject({
		kind: z.literal("prop"),
		caseType: caseTypeNameSchema.optional(),
		property: z.string(),
		/** The case whose column is being calculated, outside a nested row predicate. */
		listedCase: z.literal(true).optional(),
		via: relationPathSchema.optional(),
		/** A native property column reads the actual reached row, including an
		 * existing case of a type no writer in the app declares. */
		readReached: z.literal(true).optional(),
		/** Server Search can read a stored field with the same name as a case attribute. */
		searchStoredKey: z.literal(true).optional(),
		/** The Search request follows stored link IDs directly. */
		searchAncestorCaseId: z.literal(true).optional(),
		/** HQ indexes its display name under two different nested Search keys. */
		searchNameAlias: z.literal(true).optional(),
		/** A literal index key with the native spelling of the function subject. */
		searchIndexKey: z.enum(["quoted", "step"]).optional(),
		/** A complete native step for a key whose canonical spelling is not a name. */
		searchIndexSource: z.string().min(1).optional(),
	})
	.refine(
		(value) => !value.searchAncestorCaseId || value.property === "case_id",
		{
			message: "An ancestor ID comparison needs a case ID.",
			path: ["property"],
		},
	)
	.refine(
		(v) =>
			v.caseType !== undefined ||
			v.searchStoredKey ||
			v.searchIndexKey ||
			v.property === "case_type" ||
			isStandardCaseListProperty(v.property),
		{
			message: "A custom property read needs its record type.",
			path: ["caseType"],
		},
	)
	.refine(
		(value) =>
			value.readReached !== true ||
			(value.caseType !== undefined && value.via?.kind === "ancestor"),
		{
			message:
				"A reached property needs its starting record type and a link path.",
			path: ["via"],
		},
	)
	.refine(
		(v) =>
			v.searchIndexKey ||
			readCasePropertyNameSchema.safeParse(v.property).success,
		{ message: "Use a valid case property name.", path: ["property"] },
	)
	.refine(
		(v) =>
			!v.searchIndexKey ||
			(!v.searchNameAlias && !v.searchStoredKey && !v.readReached),
		{
			message: "A Search index key has its own spelling.",
			path: ["searchIndexKey"],
		},
	)
	.refine(
		(v) =>
			v.searchIndexSource === undefined
				? v.searchIndexKey !== "step" || SEARCH_INDEX_STEP.test(v.property)
				: v.searchIndexKey === "step",
		{
			message:
				"Use one property name or attribute for an unquoted Search index key.",
			path: ["property"],
		},
	)
	.refine((v) => !v.searchNameAlias || v.property === "case_name", {
		message: "Only the case name has this Search alias.",
		path: ["searchNameAlias"],
	})
	.refine(
		(v) => !v.searchStoredKey || CASE_NODE_ATTRIBUTE_PROPERTIES.has(v.property),
		{
			message: "This case attribute has no separate stored Search key.",
			path: ["searchStoredKey"],
		},
	);
export type PropertyRef = z.infer<typeof propertyRefSchema>;
export const formCasePropertyRefSchema = z.strictObject({
	kind: z.literal("form-case"),
	caseType: caseTypeNameSchema,
	property: formCasePropertyNameSchema,
});
export type FormCasePropertyRef = z.infer<typeof formCasePropertyRefSchema>;
export const searchInputRefSchema = z.strictObject({
	kind: z.literal("input"),
	searchInputUuid: uuidSchema,
	/** A running Search can read one of its answers through Core's older instance alias. */
	legacySearchInstance: z.literal(true).optional(),
	/** The worker's current answer node in this field's Search validation. */
	relativeToAnswer: z.literal(true).optional(),
	/** The original context function saved in a Search validation. */
	originalSearchContext: z.literal(true).optional(),
	/** Present when the answer belongs to another menu whose search ran for this form. */
	supplier: uuidSchema.optional(),
});
export type SearchInputRef = z.infer<typeof searchInputRefSchema>;
export const SESSION_CONTEXT_FIELDS = [
	"userid",
	"username",
	"deviceid",
	"appversion",
	"drift",
	"window_width",
	"applanguage",
] as const;
export type SessionContextField = (typeof SESSION_CONTEXT_FIELDS)[number];
const workerSourceSchema = z.literal("worker-record").optional();
export const sessionUserSchema = z.strictObject({
	kind: z.literal("session-user"),
	field: externalUserPropertyNameSchema,
	source: workerSourceSchema,
});
export type SessionUserRef = z.infer<typeof sessionUserSchema>;
export const sessionUserPropertySchema = z.strictObject({
	kind: z.literal("session-user-property"),
	userPropertyUuid: uuidSchema,
	source: workerSourceSchema,
});
export type SessionUserPropertyRef = z.infer<typeof sessionUserPropertySchema>;
export const sessionContextSchema = z.strictObject({
	kind: z.literal("session-context"),
	field: z.enum(SESSION_CONTEXT_FIELDS),
});
export type SessionContextRef = z.infer<typeof sessionContextSchema>;
const sessionContextNodesSchema = z.strictObject({
	kind: z.literal("session-context-nodes"),
});
export const datumRefSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("form-selection"), selection: uuidSchema }),
	z.strictObject({ kind: z.literal("entry-value"), datum: uuidSchema }),
	z.strictObject({ kind: z.literal("selected-case"), module: uuidSchema }),
	z.strictObject({ kind: z.literal("new-case") }),
	z.strictObject({
		kind: z.literal("new-child-case"),
		caseType: caseTypeNameSchema,
		/** Distinguishes two IDs allocated for the same case type. */
		operation: uuidSchema.optional(),
	}),
	z.strictObject({ kind: z.literal("worker-record") }),
	z.strictObject({ kind: z.literal("tile-group-parents"), module: uuidSchema }),
]);
export type DatumRef = z.infer<typeof datumRefSchema>;
/** A form link can bind a manual choice of the destination or a menu's single selection. */
export const formLinkDatumNameSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("selected-case"), module: uuidSchema }),
	z.strictObject({ kind: z.literal("form-selection"), selection: uuidSchema }),
]);
export type FormLinkDatumName = z.infer<typeof formLinkDatumNameSchema>;
/** A physical target exposes its stable form choice before a legacy menu alias. */
export function formLinkSelectionName(
	refs: readonly DatumRef[],
): FormLinkDatumName | undefined {
	return (
		refs.find((ref) => ref.kind === "form-selection") ??
		refs.find((ref) => ref.kind === "selected-case")
	);
}
export function datumRefKey(datum: DatumRef): string {
	switch (datum.kind) {
		case "form-selection":
			return `form-selection:${datum.selection}`;
		case "entry-value":
			return `entry-value:${datum.datum}`;
		case "selected-case":
		case "tile-group-parents":
			return `${datum.kind}:${datum.module}`;
		case "new-child-case":
			return datum.operation === undefined
				? `${datum.kind}:${datum.caseType}`
				: `${datum.kind}:${datum.caseType}:${datum.operation}`;
		case "new-case":
		case "worker-record":
			return datum.kind;
	}
}
export const fieldSpellingSchema = z.enum(["absolute", "relative", "current"]);
export type FieldSpelling = z.infer<typeof fieldSpellingSchema>;
export const fieldNodeRefSchema = z.strictObject({
	kind: z.literal("field"),
	uuid: uuidSchema,
	role: z.literal("query-wrapper").optional(),
});
export type FieldNodeRef = z.infer<typeof fieldNodeRefSchema>;
export const repeatRowNodeRefSchema = z.strictObject({
	kind: z.literal("repeat-row"),
	repeat: uuidSchema,
	attribute: z.enum(["id", "index"]),
});
export type RepeatRowNodeRef = z.infer<typeof repeatRowNodeRefSchema>;
/** A transaction and its facets follow the case operation. Raw XForm names
 * belong to the projection, including its authored or HQ-managed wrappers. */
const caseEffectFacetSchema = z.discriminatedUnion("role", [
	z.strictObject({
		role: z.enum([
			"transaction",
			"case-id",
			"modified-at",
			"worker-id",
			"create",
			"case-name",
			"case-type",
			"owner-id",
			"update",
			"index",
			"close",
			"attachment",
		]),
	}),
	z.strictObject({
		role: z.enum([
			"property",
			"link",
			"link-type",
			"link-relationship",
			"file",
		]),
		name: z.string().regex(XML_NCNAME_PATTERN),
	}),
	z.strictObject({
		role: z.literal("wrapper"),
		/** Distance above the transaction inside its owning form or repeat. */
		up: z.number().int().positive(),
	}),
	z.strictObject({
		role: z.literal("related-wrapper"),
		/** The shared ancestor path from the case operation's parent block. */
		prefix: z.array(z.string().regex(XML_NCNAME_PATTERN)),
	}),
]);
const formCaseEffectRefSchema = z.strictObject({
	kind: z.literal("form-case-effect"),
	operation: uuidSchema,
	/** A form's Close Case action can have its own transaction. */
	part: z.literal("own-close").optional(),
	/** An update through a case link has its own transaction in an HQ build. */
	via: z.array(z.string().regex(XML_NCNAME_PATTERN)).min(1).optional(),
	facet: caseEffectFacetSchema,
});
export type FormCaseEffectRef = z.infer<typeof formCaseEffectRefSchema>;

const namedFormNodeRefSchema = z.discriminatedUnion("kind", [
	fieldNodeRefSchema,
	repeatRowNodeRefSchema,
	formCaseEffectRefSchema,
	z.strictObject({ kind: z.literal("form-root"), form: uuidSchema }),
	z.strictObject({
		kind: z.literal("form-meta"),
		form: uuidSchema,
		role: z.enum(["container", "children", ...FORM_METADATA_ROLES]),
	}),
	z.strictObject({
		kind: z.literal("repeat"),
		repeat: uuidSchema,
		role: z.enum([
			"query-ids",
			"query-count",
			"query-position",
			"count-result",
		]),
	}),
	z.strictObject({
		kind: z.literal("connect-learn"),
		activity: uuidSchema,
		role: z.enum(["content", "id", "name", "description", "time-estimate"]),
	}),
	z.strictObject({
		kind: z.literal("connect-assessment"),
		activity: uuidSchema,
		role: z.enum(["content", "id", "score"]),
	}),
	z.strictObject({
		kind: z.literal("connect-delivery"),
		activity: uuidSchema,
		role: z.enum([
			"content",
			"id",
			"name",
			"entity-id",
			"entity-name",
			"work-area-id",
		]),
	}),
	z.strictObject({
		kind: z.literal("connect-task"),
		activity: uuidSchema,
		role: z.enum(["content", "id", "name", "description"]),
	}),
]);
const wildcardFormStepSchema = z.strictObject({ kind: z.literal("children") });
const dynamicFormStepSchema = z.discriminatedUnion("kind", [
	wildcardFormStepSchema,
	z.strictObject({
		kind: z.enum(["child", "attribute"]),
		name: z.string().regex(XML_NCNAME_PATTERN),
	}),
]);
const formChildPathSchema = z.strictObject({
	kind: z.literal("form-child-path"),
	anchor: namedFormNodeRefSchema,
	/** The first wildcard leaves the named structure. Subsequent names match
	 * each reached branch, so no single question identity can name them. */
	steps: z.tuple([wildcardFormStepSchema], dynamicFormStepSchema),
});
export const formNodeRefSchema = z.discriminatedUnion("kind", [
	namedFormNodeRefSchema,
	formChildPathSchema,
]);
export type FormNodeRef = z.infer<typeof formNodeRefSchema>;
export type FormReadTerm = Extract<
	Term,
	{ kind: "field" | "form-node" | "repeat-row" }
>;

/** A leaf's identity is independent of the path spelling that reaches it. */
/** Whether a read names a case transaction or a path beneath one. */
export function isFormCaseEffectRead(node: FormNodeRef): boolean {
	return (
		node.kind === "form-case-effect" ||
		(node.kind === "form-child-path" && node.anchor.kind === "form-case-effect")
	);
}

export function formReadNode(term: FormReadTerm): FormNodeRef {
	switch (term.kind) {
		case "field":
			return {
				kind: "field",
				uuid: term.uuid,
				...(term.role === undefined ? {} : { role: term.role }),
			};
		case "repeat-row":
			return {
				kind: "repeat-row",
				repeat: term.repeat,
				attribute: term.attribute,
			};
		case "form-node":
			return term.node;
	}
}

export type FormStepFilter = {
	step: FormNodeRef;
	where: [Expression, ...Expression[]];
};
export function formNodeKey(node: FormNodeRef): string {
	switch (node.kind) {
		case "field":
			return `field:${node.uuid}:${node.role ?? "row"}`;
		case "repeat-row":
			return `repeat-row:${node.repeat}:${node.attribute}`;
		case "form-case-effect": {
			const { facet } = node;
			const detail =
				"name" in facet
					? facet.name
					: "up" in facet
						? facet.up
						: "prefix" in facet
							? facet.prefix
							: null;
			return `form-case-effect:${node.operation}:${JSON.stringify([node.part ?? "", node.via ?? [], facet.role, detail])}`;
		}
		case "form-root":
			return `form-root:${node.form}`;
		case "form-meta":
			return `form-meta:${node.form}:${node.role}`;
		case "form-child-path":
			return `${formNodeKey(node.anchor)}:${node.steps
				.map((step) =>
					step.kind === "children" ? "*" : `${step.kind}:${step.name}`,
				)
				.join("/")}`;
		case "repeat":
			return `repeat:${node.repeat}:${node.role}`;
		case "connect-learn":
		case "connect-assessment":
		case "connect-delivery":
		case "connect-task":
			return `${node.kind}:${node.activity}:${node.role}`;
	}
}
const E: z.ZodType<Expression> = z.lazy(() => expressionSchema);
export const formStepFilterSchema: z.ZodType<FormStepFilter> = z.strictObject({
	step: formNodeRefSchema,
	where: z.tuple([E], E),
}) as z.ZodType<FormStepFilter>;
const formFiltersSchema = z
	.tuple([formStepFilterSchema], formStepFilterSchema)
	.refine(
		(filters) =>
			new Set(filters.map((f) => formNodeKey(f.step))).size === filters.length,
		"Each form path step has one filter group.",
	);
function needsRelativeFilter(
	filters: [FormStepFilter, ...FormStepFilter[]] | undefined,
): boolean {
	return (
		filters?.some(
			({ step }) =>
				step.kind !== "repeat-row" &&
				step.kind !== "form-root" &&
				(step.kind !== "field" || step.role === "query-wrapper"),
		) ?? false
	);
}
export type FormFieldRef = {
	kind: "field";
	uuid: Uuid;
	role?: "query-wrapper";
	spelling?: FieldSpelling;
	rootWildcard?: true;
	filters?: [FormStepFilter, ...FormStepFilter[]];
};

/** A named form node used to locate its live row. Core contextualizes the
 * absolute spelling within the operation's enclosing repeat as well. */
export function formPositionField(
	expression: Expression,
): FormFieldRef | undefined {
	if (
		expression.kind !== "call" ||
		expression.fn !== "position" ||
		expression.args.length !== 1
	)
		return;
	const argument = expression.args[0];
	if (
		argument.kind === "term" &&
		argument.term.kind === "field" &&
		argument.term.role === undefined &&
		argument.term.filters === undefined
	)
		return argument.term;
}

/** Direct case values whose presence the in-transaction form projection can
 * distinguish from a present but blank value. */
export function isSubmissionCaseLeaf(term: Term): term is FormNodeTerm & {
	node: FormCaseEffectRef;
} {
	return (
		term.kind === "form-node" &&
		term.node.kind === "form-case-effect" &&
		(term.node.facet.role === "case-name" ||
			term.node.facet.role === "case-type" ||
			term.node.facet.role === "owner-id" ||
			term.node.facet.role === "worker-id" ||
			term.node.facet.role === "modified-at" ||
			term.node.facet.role === "link" ||
			term.node.facet.role === "link-type" ||
			term.node.facet.role === "link-relationship" ||
			term.node.facet.role === "property") &&
		!term.rootWildcard
	);
}

export function submissionCaseLeafOperand(expression: Expression) {
	const value =
		expression.kind === "count"
			? expression.via
			: expression.kind === "call" &&
					expression.fn === "string" &&
					expression.args.length === 1
				? expression.args[0]
				: undefined;
	return value?.kind === "term" && isSubmissionCaseLeaf(value.term)
		? value.term
		: undefined;
}

/** A named submitted value is one node when present, with its original text. */
export function submittedAnswerOperand(
	expression: Expression,
): Extract<Term, { kind: "input" }> | undefined {
	const value =
		expression.kind === "count"
			? expression.via
			: expression.kind === "call" &&
					expression.fn === "string" &&
					expression.args.length === 1
				? expression.args[0]
				: undefined;
	return value?.kind === "term" &&
		value.term.kind === "input" &&
		!value.term.relativeToAnswer &&
		!value.term.originalSearchContext &&
		value.term.supplier === undefined
		? value.term
		: undefined;
}

export const formFieldRefSchema = z
	.strictObject({
		kind: z.literal("field"),
		uuid: uuidSchema,
		role: z.literal("query-wrapper").optional(),
		spelling: fieldSpellingSchema.optional(),
		rootWildcard: z.literal(true).optional(),
		filters: formFiltersSchema.optional(),
	})
	.refine(
		(v) =>
			!(v.role === "query-wrapper" || needsRelativeFilter(v.filters)) ||
			v.spelling === "relative" ||
			v.spelling === "current",
		"Generated form nodes use a relative or current path.",
	);
export type FormNodeTerm = {
	kind: "form-node";
	node: Exclude<FormNodeRef, FieldNodeRef | RepeatRowNodeRef>;
	spelling: "relative" | "current" | "absolute";
	rootWildcard?: true;
	filters?: [FormStepFilter, ...FormStepFilter[]];
};

/** A concrete submission read includes the ordered tests along its path. */
export function formNodeReadKey(term: FormNodeTerm): string {
	return JSON.stringify([formNodeKey(term.node), term.spelling, term.filters]);
}
export const formNodeTermSchema: z.ZodType<FormNodeTerm> = z
	.strictObject({
		kind: z.literal("form-node"),
		node: formNodeRefSchema.refine(
			(v): v is FormNodeTerm["node"] =>
				v.kind !== "field" && v.kind !== "repeat-row",
			"Use the field or repeat-row leaf for that node.",
		),
		spelling: z.enum(["relative", "current", "absolute"]),
		rootWildcard: z.literal(true).optional(),
		filters: formFiltersSchema.optional(),
	})
	.refine(
		(v) =>
			v.spelling !== "absolute" ||
			"activity" in v.node ||
			v.node.kind === "form-meta" ||
			v.node.kind === "form-root" ||
			v.node.kind === "form-child-path" ||
			v.node.kind === "form-case-effect" ||
			(v.node.kind === "repeat" && v.node.role === "count-result"),
		"Use an absolute path to the form root, a submission detail, a case change, a calculated repeat count or a Connect activity.",
	) as z.ZodType<FormNodeTerm>;
export type RepeatRowTerm = {
	kind: "repeat-row";
	repeat: Uuid;
	attribute: "id" | "index";
	spelling?: FieldSpelling;
	rootWildcard?: true;
	filters?: [FormStepFilter, ...FormStepFilter[]];
};
export const repeatRowTermSchema = z
	.strictObject({
		kind: z.literal("repeat-row"),
		repeat: uuidSchema,
		attribute: z.enum(["id", "index"]),
		spelling: fieldSpellingSchema.optional(),
		rootWildcard: z.literal(true).optional(),
		filters: formFiltersSchema.optional(),
	})
	.refine(
		(v) =>
			!needsRelativeFilter(v.filters) ||
			v.spelling === "relative" ||
			v.spelling === "current",
		"Generated form nodes use a relative or current path.",
	);
export const tableColumnTermSchema = z.strictObject({
	kind: z.literal("table-column"),
	tableId: lookupTableIdSchema,
	columnId: lookupReadSchema,
	relativeToValue: z.literal(true).optional(),
	/** Read another column from the row that supplied the selected value. */
	lookupRowParentDepth: z.union([z.literal(1), z.literal(2)]).optional(),
});
export type TableColumnTerm = z.infer<typeof tableColumnTermSchema>;
/** The CommCare HQ address of the file a capture question (image, audio,
 * video, signature, file) holds. It reads `field`, and the checker admits it
 * only as the whole value a case change saves. */
export const captureLinkTermSchema = z.strictObject({
	kind: z.literal("capture-link"),
	field: uuidSchema,
	spelling: fieldSpellingSchema.optional(),
});
export type CaptureLinkTerm = z.infer<typeof captureLinkTermSchema>;
export const fixedLocationTermSchema = z.strictObject({
	kind: z.literal("fixed-location"),
	locationUuid: uuidSchema,
});
export type FixedLocationTerm = z.infer<typeof fixedLocationTermSchema>;
export const ownerLocationAtLevelTermSchema = z.strictObject({
	kind: z.literal("owner-location-at-level"),
	levelUuid: uuidSchema,
	ownerCaseType: caseTypeNameSchema,
});
export type OwnerLocationAtLevelTerm = z.infer<
	typeof ownerLocationAtLevelTermSchema
>;
export const literalSchema = z
	.strictObject({
		kind: z.literal("literal"),
		value: z.union([
			z.string(),
			persistableJsonNumberSchema,
			z.boolean(),
			z.null(),
		]),
		data_type: casePropertyDataTypeSchema.optional(),
		/** A Search number held as text to preserve the server's numeric token. */
		serverNumber: z.literal(true).optional(),
		searchJsonNumber: z.literal(true).optional(),
		searchJsonData: z.literal(true).optional(),
	})
	.refine(
		(literal) => {
			if (literal.searchJsonData)
				return (
					!literal.serverNumber &&
					!literal.searchJsonNumber &&
					literal.data_type === undefined &&
					isSearchJsonData(literal.value)
				);
			if (literal.searchJsonNumber)
				return (
					!literal.serverNumber &&
					literal.data_type === undefined &&
					isSearchJsonNumber(literal.value)
				);
			return (
				!literal.serverNumber ||
				(literal.data_type === undefined && isServerNumberText(literal.value))
			);
		},
		{
			error: "Use a valid Search number or JSON value.",
		},
	);
export type Literal = z.infer<typeof literalSchema>;
export const choiceSchema = z.strictObject({
	kind: z.literal("choice"),
	field: uuidSchema,
	options: z.tuple([uuidSchema], uuidSchema),
});
export type Choice = z.infer<typeof choiceSchema>;
export const caseTypeTermSchema = z.strictObject({
	kind: z.literal("case-type"),
	caseType: caseTypeNameSchema,
});
export type CaseTypeTerm = z.infer<typeof caseTypeTermSchema>;
/** A named child of a project-space result row. The service owns its name;
 * it need not be a property on any case type the app manages. */
export const searchResultFieldSchema = z.strictObject({
	kind: z.literal("search-result-field"),
	name: z.string().regex(XML_ELEMENT_NAME_PATTERN),
});
export type SearchResultField = z.infer<typeof searchResultFieldSchema>;
/** A named property of an untyped row in the worker's restore. The device
 * supplies this name across record types, including types absent from the app. */
const restoredPropertySchema = z.strictObject({
	kind: z.literal("restored-property"),
	name: z.string().regex(XML_NCNAME_PATTERN),
	attribute: z.literal(true).optional(),
	parentRow: z.literal(true).optional(),
});
export const restoredCaseAttribute = (name: string) =>
	name === "external_id" || hasRestoredCaseFallback(name);
const linkDetailSchema = z.enum(["record-type", "relationship"]);
/** The links on one restored case. An unnamed read selects every link carried
 * on the device, including links to record types the app does not manage. */
const restoredLinksSchema = z.strictObject({
	kind: z.literal("restored-links"),
	identifier: caseIndexNameSchema.optional(),
	detail: linkDetailSchema.optional(),
});
const choiceRowNodeSchema = z.strictObject({
	kind: z.literal("choice-row-node"),
	detail: z
		.enum([
			"record-type",
			"relationship",
			"group-key",
			"children",
			"search-field-name",
		])
		.optional(),
});
/** A collection of answers from the current or a completed named Search. */
const searchFieldNodesSchema = z
	.strictObject({
		kind: z.literal("search-field-nodes"),
		supplier: uuidSchema.optional(),
		/** An unavailable source can be retained only in a branch the worker
		 * can never reach. No menu or field on the current route supplies it. */
		unavailable: z
			.union([
				z.literal("standalone"),
				z.strictObject({ inline: searchResultsNameSchema }),
			])
			.optional(),
		legacySearchInstance: z.literal(true).optional(),
		anyChild: z.literal(true).optional(),
	})
	.refine(
		(read) =>
			[read.unavailable, read.supplier, read.legacySearchInstance].filter(
				(source) => source !== undefined,
			).length <= 1,
	);
export const caseRowTypeTermSchema = z.strictObject({
	kind: z.literal("case-row-type"),
});
export type CaseRowTypeTerm = z.infer<typeof caseRowTypeTermSchema>;
export const caseIndexTermSchema = z.strictObject({
	kind: z.literal("case-index"),
	caseType: caseTypeNameSchema.optional(),
	identifier: caseIndexNameSchema,
});
export type CaseIndexTerm = z.infer<typeof caseIndexTermSchema>;
export const sessionDatumTermSchema = z.strictObject({
	kind: z.literal("session-datum"),
	datum: datumRefSchema,
});
export type SessionDatumTerm = z.infer<typeof sessionDatumTermSchema>;
const selectedCaseRowIdSchema = z.strictObject({
	kind: z.literal("selected-case-row-id"),
});
export const locationLevelTermSchema = z.strictObject({
	kind: z.literal("location-level"),
	levelUuid: uuidSchema,
});
export type LocationLevelTerm = z.infer<typeof locationLevelTermSchema>;
export const locationRowFieldSchema = z.union([
	z.enum([
		"id",
		"type",
		"name",
		"site_code",
		"external_id",
		"latitude",
		"longitude",
	]),
	z.strictObject({ level: uuidSchema }),
	z.strictObject({ property: uuidSchema }),
]);
export type LocationRowField = z.infer<typeof locationRowFieldSchema>;
export const locationFieldTermSchema = z.strictObject({
	kind: z.literal("location-field"),
	field: locationRowFieldSchema,
});
export type LocationFieldTerm = z.infer<typeof locationFieldTermSchema>;
export const workerGroupFieldSchema = z.union([
	z.enum(["id", "name"]),
	z.strictObject({
		detail: z.enum(["key", "value"]),
		key: z.string().optional(),
	}),
]);
export const workerGroupTermSchema = z.strictObject({
	kind: z.literal("worker-group-field"),
	field: workerGroupFieldSchema,
});
export type WorkerGroupField = z.infer<typeof workerGroupFieldSchema>;
export type Term =
	| PropertyRef
	| FormCasePropertyRef
	| SearchInputRef
	| SessionUserRef
	| SessionUserPropertyRef
	| SessionContextRef
	| z.infer<typeof sessionContextNodesSchema>
	| FormFieldRef
	| CaptureLinkTerm
	| FormNodeTerm
	| TableColumnTerm
	| FixedLocationTerm
	| OwnerLocationAtLevelTerm
	| Literal
	| Choice
	| CaseTypeTerm
	| z.infer<typeof choiceRowNodeSchema>
	| z.infer<typeof searchFieldNodesSchema>
	| z.infer<typeof restoredLinksSchema>
	| z.infer<typeof restoredPropertySchema>
	| SearchResultField
	| CaseRowTypeTerm
	| CaseIndexTerm
	| SessionDatumTerm
	| z.infer<typeof selectedCaseRowIdSchema>
	| RepeatRowTerm
	| LocationLevelTerm
	| LocationFieldTerm
	| z.infer<typeof workerGroupTermSchema>;
export const termSchema: z.ZodType<Term> = z.union([
	propertyRefSchema,
	formCasePropertyRefSchema,
	searchInputRefSchema,
	sessionUserSchema,
	sessionUserPropertySchema,
	sessionContextSchema,
	sessionContextNodesSchema,
	formFieldRefSchema,
	captureLinkTermSchema,
	formNodeTermSchema,
	tableColumnTermSchema,
	fixedLocationTermSchema,
	ownerLocationAtLevelTermSchema,
	literalSchema,
	choiceSchema,
	caseTypeTermSchema,
	choiceRowNodeSchema,
	searchFieldNodesSchema,
	restoredLinksSchema,
	restoredPropertySchema,
	searchResultFieldSchema,
	caseRowTypeTermSchema,
	caseIndexTermSchema,
	sessionDatumTermSchema,
	selectedCaseRowIdSchema,
	repeatRowTermSchema,
	locationLevelTermSchema,
	locationFieldTermSchema,
	workerGroupTermSchema,
]);
/** The field slot a form text reference names, independent of its printed itext id. */
export const FIELD_ITEXT_SLOTS = {
	"field-label": "label",
	"field-hint": "hint",
	"field-help": "help",
	"field-validation-message": "validate_msg",
	"field-first-add-label": "addFirstLabel",
	"field-add-label": "addLabel",
} as const;

export const itextUnitSchema = z.union([
	z.strictObject({
		field: uuidSchema,
		role: z.enum([
			"field-label",
			"field-hint",
			"field-help",
			"field-validation-message",
			"field-first-add-label",
			"field-add-label",
		]),
	}),
	z.strictObject({
		field: uuidSchema,
		option: uuidSchema,
		role: z.literal("select-option-label"),
	}),
]);
export type ItextUnit = z.infer<typeof itextUnitSchema>;
export const ARITH_OPS = ["+", "-", "*", "div", "mod", "quotient"] as const;
export type ArithOp = (typeof ARITH_OPS)[number];
export const DATE_ADD_INTERVALS = [
	"seconds",
	"minutes",
	"hours",
	"days",
	"weeks",
	"months",
	"years",
] as const;
export type DateAddInterval = (typeof DATE_ADD_INTERVALS)[number];
export const FORMAT_DATE_PRESETS = ["short", "long", "iso"] as const;
export type FormatDatePreset = (typeof FORMAT_DATE_PRESETS)[number];
export const COMPARISON_KINDS = [
	"eq",
	"neq",
	"gt",
	"gte",
	"lt",
	"lte",
] as const;
export type ComparisonKind = (typeof COMPARISON_KINDS)[number];
export const MATCH_MODES = [
	"fuzzy",
	"phonetic",
	"fuzzy-date",
	"starts-with",
] as const;
export type MatchMode = (typeof MATCH_MODES)[number];
export const MULTI_SELECT_QUANTIFIERS = ["any", "all"] as const;
export type MultiSelectQuantifier = (typeof MULTI_SELECT_QUANTIFIERS)[number];

export type SwitchCase = { when: Literal | Choice; then: Expression };
export type ConditionArm =
	| {
			kind: ComparisonKind;
			left: Expression;
			right: Expression;
			/** A form ordering a reading of CommCare HQ's source keeps as Core's
			 * own numeric ordering where an author's same text binds Nova's
			 * typed comparison (`typeChecker.ts::coreNumericOrdering`, which
			 * works out every other case from the operands' types). */
			heldCoreOrdering?: true;
			/** A bare device comparison of dates and times or of a number
			 * and text in a case change. It uses the values as Core holds
			 * them. Comparisons authored in Nova omit this. */
			heldCoreComparison?: true;
			/** A direct HQ equality compares the resolved stored spelling. */
			searchMatch?: "keyword";
			searchCountSpelling?: SearchCountSpelling;
			/** Whether the device inserts this threshold as a numeric token or as text. */
			searchCountRuntime?: SearchCountSpelling["kind"];
	  }
	| {
			kind: "in";
			left: Expression;
			values: [Literal | Choice, ...(Literal | Choice)[]];
	  }
	| {
			kind: "within-distance";
			property: PropertyRef;
			center: Expression;
			centerSpelling?: "as-written";
			radiusSpelling?: "as-written";
			distance: number | Expression;
			unit: DistanceUnit | Expression;
	  }
	| {
			kind: "match";
			property: PropertyRef | Expression;
			value: Expression;
			mode: MatchMode;
	  }
	| {
			kind: "multi-select-contains";
			property: PropertyRef | Expression;
			values: [
				Literal | Choice | Expression,
				...(Literal | Choice | Expression)[],
			];
			quantifier: MultiSelectQuantifier;
			/** A native selected-all call tests all words in one indexed value. */
			searchGrouped?: true;
	  }
	| { kind: "match-all" }
	| { kind: "match-none" }
	| {
			kind: "is-blank";
			left: Expression;
			spelling?: "string-equals-empty" | "present-and-not-empty";
	  }
	| { kind: "matches-pattern"; left: Expression; pattern: string | Expression }
	| {
			kind: "between";
			left: Expression;
			lower?: Expression;
			upper?: Expression;
			lowerInclusive: boolean;
			upperInclusive: boolean;
	  }
	| { kind: "and"; clauses: [Expression, ...Expression[]] }
	| { kind: "or"; clauses: [Expression, ...Expression[]] }
	| { kind: "not"; clause: Expression }
	| { kind: "when-input-present"; input: SearchInputRef; clause: Expression }
	| { kind: "exists"; via: RelationPath; where?: Expression }
	| { kind: "missing"; via: RelationPath; where?: Expression };
export type ValueArm =
	| { kind: "term"; term: Term }
	| { kind: "today"; clock?: "project-space" }
	| { kind: "now"; clock?: "form-start" | "form-completion" }
	| { kind: "id-of"; opUuid: Uuid }
	| { kind: "acting-user" }
	| { kind: "unowned" }
	| {
			kind: "table-lookup";
			tableId: LookupTableId;
			resultColumnId: LookupRead;
			where: Expression;
	  }
	| {
			kind: "date-add";
			date: Expression;
			interval: DateAddInterval | Expression;
			quantity: Expression;
			/** Search can choose the result independent of the base's value type. */
			searchResult?: "date" | "datetime";
	  }
	| { kind: "date-coerce"; value: Expression; deviceReading?: true }
	| { kind: "datetime-coerce"; value: Expression }
	| { kind: "double"; value: Expression }
	| { kind: "arith"; op: ArithOp; left: Expression; right: Expression }
	| { kind: "concat"; parts: [Expression, ...Expression[]] }
	| { kind: "coalesce"; values: [Expression, ...Expression[]] }
	| { kind: "if"; cond: Expression; then: Expression; else: Expression }
	| {
			kind: "switch";
			on: Expression;
			cases: [SwitchCase, ...SwitchCase[]];
			fallback: Expression;
	  }
	| { kind: "count"; via: RelationPath | Expression; where?: Expression }
	| { kind: "format-date"; date: Expression; pattern: string | Expression }
	| { kind: "negate"; value: Expression }
	| { kind: "call"; fn: CallFunction; args: Expression[] }
	| { kind: "case-text"; textUuid: Uuid }
	| { kind: "detail-language" }
	| { kind: "itext"; unit: ItextUnit }
	| { kind: "choice-name"; field: Uuid; value: Expression }
	| { kind: "here" }
	/** What the worker typed into the case list's search box, on the entry's
	 * one case list: `session/data/stringquery`, which only Android sets. */
	| { kind: "case-list-search-text" }
	| { kind: "case-list-lookup-count"; module: Uuid }
	| {
			kind: "value-list";
			items: Expression[];
			nativeJson?: "array" | "scalar";
			/** Fixed JSON text between consecutive device values. */
			jsonParts?: string[];
	  };
export type InstanceArm =
	| {
			kind: "cases";
			source: "casedb" | "search-results";
			supplier?: Uuid;
			includeRelatedSearchRows?: true;
			currentSearchResultRow?: true;
			first?: true;
			restoredPosition?: number;
			where: Expression[];
	  }
	| {
			kind: "table-rows";
			tableId: LookupTableId;
			anyChildRow?: true;
			where: Expression[];
	  }
	| { kind: "locations"; rootOnly?: true; where: Expression[] }
	| {
			kind: "worker-groups";
			rootOnly?: true;
			anyChildRow?: true;
			where: Expression[];
	  }
	| { kind: "selected-cases"; module: Uuid }
	/** The session slot for companion results in physical order. An opening
	 * value stored in that slot appears before the numeric counts. */
	| {
			kind: "case-list-lookup-counts";
			position?: number;
			includesOpeningValue?: true;
	  }
	| {
			kind: "filtered-nodes";
			of: Expression;
			where: [Expression, ...Expression[]];
	  }
	| { kind: "project"; of: Expression; value: Term };
/** A native Search condition against the IDs stored on ancestor links. */
export function comparesStoredAncestorIds(expression: Expression): boolean {
	return (
		expression.kind === "exists" &&
		expression.via.kind === "ancestor" &&
		expression.where?.kind === "eq" &&
		expression.where.left.kind === "term" &&
		expression.where.left.term.kind === "prop" &&
		expression.where.left.term.searchAncestorCaseId === true
	);
}

export type Expression = ConditionArm | ValueArm | InstanceArm;
export type ExpressionOfKind<K extends Expression["kind"]> = Expression & {
	kind: K;
};
/** Preserve the stored spelling of the first position on existing documents. */
export function restoredCasePosition(
	expression: ExpressionOfKind<"cases">,
): number | undefined {
	return expression.first === true ? 1 : expression.restoredPosition;
}

export type TermOfKind<K extends Term["kind"]> = Term & { kind: K };
const CONDITION_KINDS = new Set<string>([
	...COMPARISON_KINDS,
	"in",
	"within-distance",
	"match",
	"multi-select-contains",
	"match-all",
	"match-none",
	"is-blank",
	"matches-pattern",
	"between",
	"and",
	"or",
	"not",
	"when-input-present",
	"exists",
	"missing",
]);
const VALUE_KINDS = new Set<string>([
	"term",
	"today",
	"now",
	"id-of",
	"acting-user",
	"unowned",
	"table-lookup",
	"date-add",
	"date-coerce",
	"datetime-coerce",
	"double",
	"arith",
	"concat",
	"coalesce",
	"if",
	"switch",
	"count",
	"format-date",
	"negate",
	"call",
	"case-text",
	"detail-language",
	"itext",
	"choice-name",
	"here",
	"case-list-search-text",
	"case-list-lookup-count",
	"value-list",
]);
const INSTANCE_KINDS = new Set<string>([
	"case-list-lookup-counts",
	"filtered-nodes",
	"cases",
	"table-rows",
	"locations",
	"worker-groups",
	"selected-cases",
	"project",
]);
const TERM_KINDS = new Set<string>([
	"prop",
	"form-case",
	"input",
	"session-user",
	"session-user-property",
	"session-context",
	"session-context-nodes",
	"field",
	"capture-link",
	"form-node",
	"table-column",
	"fixed-location",
	"owner-location-at-level",
	"literal",
	"choice",
	"case-type",
	"choice-row-node",
	"search-field-nodes",
	"selected-case-row-id",
	"restored-links",
	"restored-property",
	"search-result-field",
	"case-row-type",
	"case-index",
	"session-datum",
	"repeat-row",
	"location-level",
	"location-field",
	"worker-group-field",
]);
function hasKind(value: unknown): value is { kind: string } {
	return (
		typeof value === "object" &&
		value !== null &&
		"kind" in value &&
		typeof value.kind === "string"
	);
}
/** Discriminator guards classify already-admitted trees; expressionSchema owns validation. */
export function isExpression(value: unknown): value is Expression {
	return (
		hasKind(value) &&
		(CONDITION_KINDS.has(value.kind) ||
			VALUE_KINDS.has(value.kind) ||
			INSTANCE_KINDS.has(value.kind))
	);
}
export function isTerm(value: unknown): value is Term {
	return hasKind(value) && TERM_KINDS.has(value.kind);
}
export function isRelationPath(value: unknown): value is RelationPath {
	return (
		hasKind(value) &&
		["self", "ancestor", "subcase", "any-relation"].includes(value.kind)
	);
}
export function isConditionArm(value: Expression): value is ConditionArm {
	return CONDITION_KINDS.has(value.kind);
}
export function isValueArm(value: Expression): value is ValueArm {
	return VALUE_KINDS.has(value.kind);
}
export function isInstanceArm(value: Expression): value is InstanceArm {
	return INSTANCE_KINDS.has(value.kind);
}
const manyE = z.tuple([E], E);
const literalOrChoice = z.union([literalSchema, choiceSchema]);
const propOrE = z
	.union([propertyRefSchema, E])
	.refine(
		(v) => v.kind !== "term" || v.term.kind !== "prop",
		"Write a property reference directly.",
	);
const computedSelectionValue = z
	.union([literalSchema, choiceSchema, E])
	.refine(
		(v) =>
			v.kind !== "term" ||
			(v.term.kind !== "literal" && v.term.kind !== "choice"),
		"Write a literal or choice value directly.",
	);
function untypedLiteral(value: Expression): Literal | undefined {
	return value.kind === "term" &&
		value.term.kind === "literal" &&
		value.term.data_type === undefined
		? value.term
		: undefined;
}
/** Whether a distance is the negation of a number literal no less than
 *  zero: a fixed distance no more than zero, which the direct spelling
 *  refuses (`distanceValidationIssue`), and which the record dialect reads
 *  as that number. */
function fixedNonPositiveDistance(value: Expression): boolean {
	if (value.kind !== "negate") return false;
	const literal = untypedLiteral(value.value)?.value;
	return typeof literal === "number" && literal >= 0;
}
const computedString = E.refine(
	(v) => typeof untypedLiteral(v)?.value !== "string",
	"Write a string value directly.",
);
const computedPattern = E.refine((v) => {
	const lit = untypedLiteral(v);
	return (
		typeof lit?.value !== "string" ||
		(FORMAT_DATE_PRESETS as readonly string[]).includes(lit.value)
	);
}, "Write a date pattern directly.");
export const PATTERN_MAX_LENGTH = 1000;
export const idOfSchema = z.strictObject({
	kind: z.literal("id-of"),
	opUuid: uuidSchema,
});
export const actingUserSchema = z.strictObject({
	kind: z.literal("acting-user"),
});
export const unownedSchema = z.strictObject({ kind: z.literal("unowned") });
export const tableLookupExpressionSchema = z.strictObject({
	kind: z.literal("table-lookup"),
	tableId: lookupTableIdSchema,
	resultColumnId: lookupReadSchema,
	where: E,
});
const conditionSchemas = [
	z
		.strictObject({
			kind: z.enum(COMPARISON_KINDS),
			left: E,
			right: E,
			heldCoreOrdering: z.literal(true).optional(),
			heldCoreComparison: z.literal(true).optional(),
			searchMatch: z.literal("keyword").optional(),
			searchCountRuntime: z.enum(["number", "quoted"]).optional(),
			searchCountSpelling: z
				.strictObject({
					kind: z.enum(["number", "quoted"]),
					text: z.string(),
				})
				.optional(),
		})
		.refine(
			({ kind, heldCoreOrdering, heldCoreComparison }) =>
				!heldCoreOrdering ||
				(!heldCoreComparison && kind !== "eq" && kind !== "neq"),
		)
		.refine(
			({ left, right, searchCountSpelling }) =>
				searchCountSpelling === undefined ||
				(left.kind === "count" &&
					left.via.kind === "subcase" &&
					right.kind === "term" &&
					right.term.kind === "literal" &&
					typeof right.term.value === "number" &&
					searchCountThreshold(searchCountSpelling) === right.term.value),
			{
				error:
					"Use the numeric threshold represented by the HQ child-case count value.",
			},
		)
		.refine(
			({ left, right, searchCountRuntime, searchCountSpelling }) =>
				searchCountRuntime === undefined ||
				(searchCountSpelling === undefined &&
					left.kind === "count" &&
					left.via.kind === "subcase" &&
					right.kind === "double"),
			{ error: "Choose a calculation for the child-case count threshold." },
		),
	z.strictObject({
		kind: z.literal("in"),
		left: E,
		values: z
			.tuple([literalOrChoice], literalOrChoice)
			.refine(
				(v) => v.some((x) => x.kind !== "literal" || x.value !== null),
				"Choose at least one non-null value.",
			),
	}),
	z
		.strictObject({
			kind: z.literal("within-distance"),
			property: propertyRefSchema,
			center: E,
			centerSpelling: z.literal("as-written").optional(),
			radiusSpelling: z.literal("as-written").optional(),
			distance: z.union([
				persistableJsonPositiveNumberSchema,
				E.refine(
					(v) => typeof untypedLiteral(v)?.value !== "number",
					"Write a distance value directly.",
				).refine(
					(v) => !fixedNonPositiveDistance(v),
					"A distance needs to be more than zero, and this one is a fixed number that is not.",
				),
			]),
			unit: z.union([
				z.enum(DISTANCE_UNITS),
				E.refine((v) => {
					const lit = untypedLiteral(v);
					return (
						typeof lit?.value !== "string" ||
						!(DISTANCE_UNITS as readonly string[]).includes(lit.value)
					);
				}, "Write a distance unit directly."),
			]),
		})
		.superRefine((v, ctx) => {
			if (
				typeof v.distance === "number" &&
				typeof v.unit === "string" &&
				distanceValidationIssue(v.distance, v.unit) === "meters-overflow"
			)
				ctx.addIssue({
					code: "custom",
					path: ["distance"],
					message: "Distance is too large to convert to meters.",
				});
		}),
	z.strictObject({
		kind: z.literal("match"),
		property: propOrE,
		value: E,
		mode: z.enum(MATCH_MODES),
	}),
	z
		.strictObject({
			kind: z.literal("multi-select-contains"),
			property: propOrE,
			values: z.tuple([computedSelectionValue], computedSelectionValue),
			quantifier: z.enum(MULTI_SELECT_QUANTIFIERS),
			searchGrouped: z.literal(true).optional(),
		})
		.refine(
			(v) =>
				!v.searchGrouped || (v.quantifier === "all" && v.values.length === 1),
			"An indexed selection groups the words of one value.",
		)
		.refine(
			(v) => v.values.some((x) => x.kind !== "literal" || x.value !== null),
			"Choose at least one non-null value.",
		),
	z.strictObject({ kind: z.literal("match-all") }),
	z.strictObject({ kind: z.literal("match-none") }),
	z.strictObject({
		kind: z.literal("is-blank"),
		left: E,
		spelling: z
			.enum(["string-equals-empty", "present-and-not-empty"])
			.optional(),
	}),
	z.strictObject({
		kind: z.literal("matches-pattern"),
		left: E,
		pattern: z.union([z.string(), computedString]),
	}),
	z
		.strictObject({
			kind: z.literal("between"),
			left: E,
			lower: E.optional(),
			upper: E.optional(),
			lowerInclusive: z.boolean(),
			upperInclusive: z.boolean(),
		})
		.refine(
			(v) => v.lower !== undefined || v.upper !== undefined,
			"A range needs at least one bound.",
		),
	z.strictObject({ kind: z.literal("and"), clauses: manyE }),
	z.strictObject({ kind: z.literal("or"), clauses: manyE }),
	z.strictObject({ kind: z.literal("not"), clause: E }),
	z.strictObject({
		kind: z.literal("when-input-present"),
		input: searchInputRefSchema,
		clause: E,
	}),
	z.strictObject({
		kind: z.literal("exists"),
		via: relationPathSchema,
		where: E.optional(),
	}),
	z.strictObject({
		kind: z.literal("missing"),
		via: relationPathSchema,
		where: E.optional(),
	}),
] as const;
// biome-ignore lint/suspicious/noThenProperty: Persisted AST branch data is never callable.
const switchCaseSchema = z.strictObject({ when: literalOrChoice, then: E });
const valueSchemas = [
	z.strictObject({ kind: z.literal("term"), term: termSchema }),
	z.strictObject({
		kind: z.literal("today"),
		clock: z.literal("project-space").optional(),
	}),
	z.strictObject({
		kind: z.literal("now"),
		clock: z.enum(["form-start", "form-completion"]).optional(),
	}),
	idOfSchema,
	actingUserSchema,
	unownedSchema,
	tableLookupExpressionSchema,
	z.strictObject({
		kind: z.literal("date-add"),
		date: E,
		interval: z.union([z.enum(DATE_ADD_INTERVALS), E]),
		quantity: E,
		searchResult: z.enum(["date", "datetime"]).optional(),
	}),
	z.strictObject({
		kind: z.literal("date-coerce"),
		value: E,
		deviceReading: z.literal(true).optional(),
	}),
	z.strictObject({ kind: z.literal("datetime-coerce"), value: E }),
	z.strictObject({ kind: z.literal("double"), value: E }),
	z.strictObject({
		kind: z.literal("arith"),
		op: z.enum(ARITH_OPS),
		left: E,
		right: E,
	}),
	z.strictObject({ kind: z.literal("concat"), parts: manyE }),
	z.strictObject({ kind: z.literal("coalesce"), values: manyE }),
	// biome-ignore lint/suspicious/noThenProperty: Persisted AST branch data is never callable.
	z.strictObject({ kind: z.literal("if"), cond: E, then: E, else: E }),
	z.strictObject({
		kind: z.literal("switch"),
		on: E,
		cases: z.tuple([switchCaseSchema], switchCaseSchema),
		fallback: E,
	}),
	z
		.strictObject({
			kind: z.literal("count"),
			via: z.union([relationPathSchema, E]),
			where: E.optional(),
		})
		.refine(
			(v) => v.where === undefined || isRelationPath(v.via),
			"Put the filter in the selected rows when counting an expression.",
		),
	z.strictObject({
		kind: z.literal("format-date"),
		date: E,
		pattern: z.union([z.string(), computedPattern]),
	}),
	z.strictObject({ kind: z.literal("negate"), value: E }),
	z.strictObject({
		kind: z.literal("call"),
		fn: z.enum(CALL_FUNCTIONS),
		args: z.array(E),
	}),
	z.strictObject({ kind: z.literal("case-text"), textUuid: uuidSchema }),
	z.strictObject({ kind: z.literal("detail-language") }),
	z.strictObject({ kind: z.literal("itext"), unit: itextUnitSchema }),
	z.strictObject({
		kind: z.literal("choice-name"),
		field: uuidSchema,
		value: E,
	}),
	z.strictObject({ kind: z.literal("here") }),
	z.strictObject({ kind: z.literal("case-list-search-text") }),
	z.strictObject({
		kind: z.literal("case-list-lookup-count"),
		module: uuidSchema,
	}),
	z
		.strictObject({
			kind: z.literal("value-list"),
			items: z.array(E),
			nativeJson: z.enum(["array", "scalar"]).optional(),
			jsonParts: z.array(z.string()).optional(),
		})
		.refine(({ nativeJson, items, jsonParts }) =>
			jsonParts
				? !nativeJson &&
					items.length > 0 &&
					jsonParts.length === items.length + 1
				: nativeJson === "scalar"
					? items.length === 1
					: nativeJson === "array" || items.length > 0,
		),
] as const;
const instanceSchemas = [
	z.strictObject({
		kind: z.literal("case-list-lookup-counts"),
		includesOpeningValue: z.literal(true).optional(),
		position: z.number().int().min(1).max(2_147_483_647).optional(),
	}),
	z.strictObject({ kind: z.literal("filtered-nodes"), of: E, where: manyE }),
	z
		.strictObject({
			kind: z.literal("cases"),
			source: z.enum(["casedb", "search-results"]),
			supplier: uuidSchema.optional(),
			/** Native query storage also holds cases included for related details. */
			includeRelatedSearchRows: z.literal(true).optional(),
			/** A bare case path in a result column inherits the displayed row in Core. */
			currentSearchResultRow: z.literal(true).optional(),
			first: z.literal(true).optional(),
			restoredPosition: z.number().int().min(2).max(2_147_483_647).optional(),
			where: z.array(E),
		})
		.refine(
			(rows) => rows.supplier === undefined || rows.source === "search-results",
			{
				path: ["supplier"],
				message: "Choose a search when reading its results.",
			},
		)
		.refine(
			(rows) =>
				rows.includeRelatedSearchRows === undefined ||
				rows.source === "search-results",
			{
				path: ["includeRelatedSearchRows"],
				message: "Related search rows belong to a completed search.",
			},
		)
		.refine(
			(rows) =>
				rows.currentSearchResultRow === undefined ||
				(rows.source === "search-results" &&
					rows.includeRelatedSearchRows === true &&
					rows.where.length === 0 &&
					rows.first === undefined &&
					rows.restoredPosition === undefined),
			{
				path: ["currentSearchResultRow"],
				message: "The displayed result uses the case path without filters.",
			},
		)
		.refine(
			(rows) => rows.restoredPosition === undefined || rows.first === undefined,
			{
				path: ["restoredPosition"],
				message: "Choose one position in the collection.",
			},
		),
	z.strictObject({
		kind: z.literal("table-rows"),
		tableId: lookupTableIdSchema,
		anyChildRow: z.literal(true).optional(),
		where: z.array(E),
	}),
	z.strictObject({
		kind: z.literal("locations"),
		rootOnly: z.literal(true).optional(),
		where: z.array(E),
	}),
	z
		.strictObject({
			kind: z.literal("worker-groups"),
			rootOnly: z.literal(true).optional(),
			anyChildRow: z.literal(true).optional(),
			where: z.array(E),
		})
		.refine(({ rootOnly, anyChildRow }) => !(rootOnly && anyChildRow), {
			message: "Choose either the collection or its groups.",
		}),
	z.strictObject({ kind: z.literal("selected-cases"), module: uuidSchema }),
	z.strictObject({
		kind: z.literal("project"),
		of: E,
		value: termSchema.refine(
			(v) =>
				[
					"prop",
					"restored-property",
					"restored-links",
					"search-result-field",
					"case-row-type",
					"case-index",
					"table-column",
					"location-field",
					"worker-group-field",
					"choice-row-node",
				].includes(v.kind),
			"Project one value from the selected row.",
		),
	}),
] as const;
const expressionDefinition = z.discriminatedUnion("kind", [
	...conditionSchemas,
	...valueSchemas,
	...instanceSchemas,
]);
export const expressionSchema: z.ZodType<Expression> = expressionDefinition;

/** Stored slots share one language; these distinct definitions select only
 * their authoring grammar and served description. */
export const formLogicSchema: z.ZodType<Expression> = z.lazy(
	() => expressionSchema,
);
export const conditionSchema: z.ZodType<Expression> = z.lazy(
	() => expressionSchema,
);
export const caseNodeTestSchema: z.ZodType<Expression> = z.lazy(
	() => expressionSchema,
);
export const valueSchema: z.ZodType<Expression> = z.lazy(
	() => expressionSchema,
);

type TypesEqual<X, Y> =
	(<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2
		? true
		: false;
const _expressionSchemaDrift: TypesEqual<
	Expression,
	z.infer<typeof expressionDefinition>
> = true;

/** Syntax subsets describe record-dialect positions, never stored-slot admission. */
export const conditionArmSchema: z.ZodType<ConditionArm> =
	z.union(conditionSchemas);
export const valueArmSchema: z.ZodType<ValueArm> = z.union(valueSchemas);
export const instanceArmSchema: z.ZodType<InstanceArm> =
	z.union(instanceSchemas);

export type FieldExpressionSlotRef =
	| {
			readonly entity: "field";
			readonly uuid: Uuid;
			readonly slot:
				| "relevant"
				| "validate"
				| "calculate"
				| "default_value"
				| "required"
				| "repeat_count"
				| "ids_query"
				| "lookup_options_source"
				| "choice_rows"
				| "choice_row_label"
				| "choice_row_value"
				| "choice_row_sort"
				| "assessment_user_score"
				| "deliver_entity_id"
				| "deliver_entity_name"
				| "deliver_work_area_id";
	  }
	| {
			readonly entity: "field";
			readonly uuid: Uuid;
			readonly slot: "android_app_input";
			readonly member: { readonly name: string; readonly occurrence: number };
	  };
export type FormExpressionSlotRef =
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot: "form_selection_source" | "form_entry_value";
			readonly member: { readonly supplyUuid: Uuid };
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot:
				| "form_display_condition"
				| "form_badge"
				| "form_open_condition"
				| "form_close_condition";
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot: "form_link_condition";
			readonly member: { readonly linkUuid: Uuid };
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot: "form_link_datum_xpath";
			readonly member: {
				readonly linkUuid: Uuid;
				readonly datum: FormLinkDatumName;
			};
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot:
				| "case_operation_target_expression"
				| "case_operation_condition"
				| "case_operation_close_condition"
				| "case_operation_name"
				| "case_operation_owner"
				| "case_operation_type_condition"
				| "case_operation_type_expression"
				| "case_operation_retype_expression"
				| "case_operation_retype_condition"
				| "case_operation_owner_condition"
				| "case_operation_later_owner"
				| "case_operation_later_owner_condition"
				| "case_operation_rename"
				| "case_operation_rename_condition"
				| "case_operation_modified_at"
				| "case_operation_modified_by";
			readonly member: { readonly operationUuid: Uuid };
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot:
				| "case_operation_write_value"
				| "case_operation_write_condition";
			/** A write's key: its property, through `via` when it saves to the
			 * case above. */
			readonly member: {
				readonly operationUuid: Uuid;
				readonly property: string;
				readonly via?: readonly [RelationStep, ...RelationStep[]];
			};
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot: "case_operation_guard_type_expression";
			readonly member: {
				readonly operationUuid: Uuid;
				readonly guard: GuardKind;
			};
	  }
	| {
			readonly entity: "form";
			readonly uuid: Uuid;
			readonly slot: "case_operation_link_target_expression";
			readonly member: {
				readonly operationUuid: Uuid;
				readonly identifier: string;
			};
	  };
export type ModuleExpressionSlotRef =
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "device_lookup_extra_value";
			readonly member: { readonly extraUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "project_search_parameter";
			readonly member: { readonly parameterUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot:
				| "module_display_condition"
				| "module_badge"
				| "case_list_filter"
				| "case_list_action_condition"
				| "device_lookup_result_key"
				| "case_form_context_line"
				| "case_search_filter"
				| "search_button_display_condition"
				| "excluded_owner_ids";
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot:
				| "case_detail_tab_condition"
				| "case_detail_tab_filter"
				| "case_detail_tab_rows";
			readonly member: { readonly tabUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "search_filter_value";
			readonly member: { readonly filterUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "case_list_column_expression";
			readonly member: {
				readonly columnUuid: Uuid;
				readonly branch?: "search-result";
			};
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "case_list_mapping_condition";
			readonly member: { readonly columnUuid: Uuid; readonly rowUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot: "case_list_sort_expression";
			readonly member: { readonly sortUuid: Uuid };
	  }
	| {
			readonly entity: "module";
			readonly uuid: Uuid;
			readonly slot:
				| "search_input_default"
				| "search_input_predicate"
				| "search_input_options"
				| "search_choice_rows"
				| "search_choice_label"
				| "search_choice_value"
				| "search_choice_sort"
				| "search_input_required_when"
				| "search_input_validation_rule"
				| "search_input_hidden_value";
			readonly member: { readonly searchInputUuid: Uuid };
	  };
export type ExpressionSlotRef =
	| FieldExpressionSlotRef
	| FormExpressionSlotRef
	| ModuleExpressionSlotRef;
export type ProseSlotRef =
	| {
			readonly entity: "field";
			readonly uuid: Uuid;
			readonly slot:
				| "addFirstLabel"
				| "addLabel"
				| "label"
				| "hint"
				| "help"
				| "validate_msg"
				| "extended_text"
				| "extended_hint"
				| "extended_help"
				| "extended_validate_msg"
				| "qr_code"
				| "spoken_text";
	  }
	| {
			readonly entity: "field";
			readonly uuid: Uuid;
			readonly slot: "option_label" | "option_extended_text";
			readonly member: { readonly optionUuid: Uuid };
	  };
export type SlotContextRef = ExpressionSlotRef | ProseSlotRef;

export function isQueriedChoiceSlot(slot: SlotContextRef["slot"]): boolean {
	return (
		slot === "choice_rows" ||
		slot === "choice_row_label" ||
		slot === "choice_row_value" ||
		slot === "choice_row_sort" ||
		isSearchChoiceSlot(slot)
	);
}

export function isSearchChoiceSlot(
	slot: SlotContextRef["slot"],
): slot is
	| "search_choice_rows"
	| "search_choice_label"
	| "search_choice_value"
	| "search_choice_sort" {
	return (
		slot === "search_choice_rows" ||
		slot === "search_choice_label" ||
		slot === "search_choice_value" ||
		slot === "search_choice_sort"
	);
}

const PROSE_SLOT_NAMES: ReadonlySet<string> = new Set<ProseSlotRef["slot"]>([
	"label",
	"hint",
	"help",
	"validate_msg",
	"extended_text",
	"extended_hint",
	"extended_help",
	"extended_validate_msg",
	"qr_code",
	"spoken_text",
	"addFirstLabel",
	"addLabel",
	"option_label",
	"option_extended_text",
]);

/** Whether a slot address names a prose slot (a text, and the calculated
 *  values it holds) rather than an expression slot. */
export function isProseSlotRef(ref: SlotContextRef): ref is ProseSlotRef {
	return ref.entity === "field" && PROSE_SLOT_NAMES.has(ref.slot);
}

z.globalRegistry.add(expressionSchema, { id: "Expression" });
z.globalRegistry.add(termSchema, { id: "Term" });
z.globalRegistry.add(relationPathSchema, { id: "RelationPath" });
z.globalRegistry.add(datumRefSchema, { id: "DatumRef" });
z.globalRegistry.add(formNodeRefSchema, { id: "FormNodeRef" });

z.globalRegistry.add(conditionSchema, { id: "Predicate" });
z.globalRegistry.add(valueSchema, { id: "ValueExpression" });
z.globalRegistry.add(relationStepSchema, { id: "RelationStep" });
z.globalRegistry.add(propertyRefSchema, { id: "PropertyRef" });
z.globalRegistry.add(searchInputRefSchema, { id: "SearchInputRef" });
z.globalRegistry.add(sessionUserSchema, { id: "SessionUser" });
z.globalRegistry.add(sessionUserPropertySchema, { id: "SessionUserProperty" });
z.globalRegistry.add(sessionContextSchema, { id: "SessionContext" });
z.globalRegistry.add(formFieldRefSchema, { id: "FormFieldRef" });
z.globalRegistry.add(tableColumnTermSchema, { id: "TableColumnTerm" });
z.globalRegistry.add(fixedLocationTermSchema, { id: "FixedLocationTerm" });
z.globalRegistry.add(ownerLocationAtLevelTermSchema, {
	id: "OwnerLocationAtLevelTerm",
});
z.globalRegistry.add(literalSchema, { id: "Literal" });
z.globalRegistry.add(idOfSchema, { id: "IdOf" });
z.globalRegistry.add(actingUserSchema, { id: "ActingUser" });
z.globalRegistry.add(unownedSchema, { id: "Unowned" });
z.globalRegistry.add(tableLookupExpressionSchema, {
	id: "TableLookupExpression",
});
