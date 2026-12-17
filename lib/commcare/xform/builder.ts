import { lookupReadSteps } from "@/lib/commcare/lookup/read";
import { caseNameUsesSavedValidation } from "@/lib/domain/caseScalarTextGuard";
import { declaresWebApps } from "@/lib/domain/platforms";
import {
	availableCasesNodeset,
	caseOptionsNodeset,
	fieldTakesCaseChoices,
} from "../caseOptions";
import { caseTypeHopMap } from "../caseTypeDepths";
import { queriedChoicePaths } from "../queriedChoices";
import { assertAnswerDataReachesReceiver } from "./submittedData";
/**
 * XForm XML emitter.
 *
 * Walks a single form in the normalized `BlueprintDoc` and emits its
 * complete XForm XML: `<instance>` data nodes, `<bind>` elements, setvalues,
 * body controls (input, select, group, repeat, trigger, upload, secret),
 * itext translation entries, Connect data blocks, and the secondary
 * instance declarations required by any XPath or label that references
 * `#case/`, `#user/`, or the commcare session.
 *
 * The emitter CONSTRUCTS a `domhandler` element tree and serializes it once
 * with `serializeXml`; it never assembles XML by string concatenation. This
 * is a deliberate totality property: a string-concatenated emitter can produce
 * malformed bytes (an unescaped `<` in a label, an unbalanced tag from a
 * mishandled edge case), and only a test can catch it after the fact. A
 * constructed tree is well-formed BY CONSTRUCTION — the serializer owns every
 * byte of escaping and tag balancing, so malformed output is unrepresentable,
 * not merely untested. `escapeXml` is intentionally absent from this file:
 * hand-escaping a value and then handing it to the serializer would
 * double-encode it (`&` → `&amp;` → `&amp;amp;`), so the serializer is the
 * single, exclusive escaping authority here.
 *
 * Walkers consume `doc.fieldOrder[parentUuid]` and `doc.fields[fieldUuid]`,
 * using `doc.fieldOrder[fieldUuid]` being defined as the "this field is a
 * container" marker. The caller supplies the random xmlns and runtime context via `BuildXFormOptions`.
 *
 * Every CommCare wire invariant this file encodes — the dual `vellum:*`
 * attribute pattern, markdown-form itext duplication, hashtag-prose
 * wrapping, `jr:itext(...)` constraint messages, `jr-insert` defaults
 * inside repeats, secondary-instance accumulation — is part of what
 * HQ and the Vellum editor expect on import. Do not "simplify" the
 * emitted bytes.
 */

import { type ChildNode, type Element, isTag } from "domhandler";
import { findOne } from "domutils";
import type { ConnectActivityField } from "@/lib/domain/fields/connectActivity";
import {
	activityWireContent,
	CONNECT_BLOCK_SHAPES,
	CONNECT_XMLNS,
} from "./connectActivity";

export { CONNECT_BLOCK_SHAPES, CONNECT_XMLNS } from "./connectActivity";

import {
	el,
	text,
	type WireElementContext,
	type WireElementSpec,
	xel,
} from "@/lib/commcare/elementBuilders";
import { commCareLocalization } from "@/lib/commcare/localization";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import type { AssetManifest } from "@/lib/commcare/multimedia/assetWirePath";
import { itextMediaValues } from "@/lib/commcare/multimedia/itextMedia";
import { serializeXml } from "@/lib/commcare/serializeXml";
import type { HqCaseSaveReference } from "@/lib/commcare/types";
import { fieldAppearance } from "@/lib/commcare/xform/appearance";
import { UPLOAD_MEDIATYPE_BY_CAPTURE_KIND } from "@/lib/commcare/xform/captureUpload";
import {
	type CaptureUrlTarget,
	captureUrlCalculate,
	captureUrlNodePath,
} from "@/lib/commcare/xform/captureUrlNode";
import {
	attachCaseOperationBody,
	attachCaseOperationData,
	bindLookupFilterFieldPaths,
	buildCaseOperations,
	type CaseOperationDataChild,
	caseScalarTextValueCalculation,
	caseScalarTextValueGuard,
	caseWriteSiblingPaths,
	collectFieldLocations,
	type FieldLocation,
} from "@/lib/commcare/xform/caseOps";
import { caseSaveReferences } from "@/lib/commcare/xform/caseSaveReferences";
import { planConstraintCollections } from "@/lib/commcare/xform/constraintCollections";
import { xformDataRootRuntimeAttributes } from "@/lib/commcare/xform/dataRootAttributes";
import { FormPath } from "@/lib/commcare/xform/formPath";
import { orderedFieldUuids } from "@/lib/doc/fieldWalk";
import {
	type BlueprintDoc,
	type CaseScalarTextGuard,
	caseScalarTextGuardIsChecked,
	EMPTY_PROSE_TEMPLATE,
	expressionSlotValue,
	expressionSlotValues,
	type Field,
	type Form,
	fieldCaseWriteViews,
	fieldKindCarriesLabelTexts,
	fieldKindCarriesValidation,
	helpShowsAsTyped,
	isCaptureField,
	isCaptureFieldKind,
	isContainer,
	LABEL_TEXT_SLOTS,
	LABEL_TEXT_WIRE_FORMS,
	type LabelTextSlot,
	labelShowsAsTyped,
	labelTextOf,
	type Media,
	makeTranslationUnitId,
	type ProseAtomPart,
	type ProseTemplate,
	proseTemplateIsEmpty,
	type SelectOption,
	type Uuid,
	userPropertySlugsByUuid,
} from "@/lib/domain";
import { partsAnswer } from "@/lib/domain/answers";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import type {
	DatumRef,
	Expression,
	FormNodeRef,
	ProseSlotRef,
} from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { type FormSlice, formSliceOf } from "@/lib/domain/formSlice";
import { formWireName } from "@/lib/domain/formWireName";
import type { FIELD_EXTENDED_TEXT_SLOTS } from "@/lib/domain/labelForms";
import type { LookupOptionsSource } from "@/lib/domain/lookupCarriers";
import { moduleUuidOfForm } from "@/lib/domain/postSubmit";
import { effectiveQueryRepeatPlacement } from "@/lib/domain/queryRepeatPlacement";
import {
	type AdvancedGeneratedNode,
	planFormCaseWire,
} from "../casePlacementPlan";
import {
	entryDatumIdResolver,
	entryDatumIds,
	formLinkProjectionContext,
} from "../formLinkProjection";
import { instanceScanCuts } from "../hqInstanceScan";
import { lookupOptionsNodeset } from "../lookupOptions";
import { placedCaseScalarText } from "../placement";
import { w } from "../xpath/wire/builders";
import { InstanceSink, sessionInstance } from "../xpath/wire/instances";
import { casePropertyStep } from "../xpath/wire/rowScope";
import type { WireExpr } from "../xpath/wire/tree";
import { androidAppHeadElements } from "./androidApp";
import { fieldBindType } from "./bindType";
import {
	bindCarriesConstraint,
	protectConstraintMessage,
} from "./constraintMessage";
import { isConsumerWhitespace } from "./consumerWhitespace";
import { countPlacementRowPieces } from "./countPlacementRow";
import {
	datetimeCaseValuePath,
	questionDatetimeCaseValue,
} from "./datetimeCaseValue";
import { appendChildren } from "./domSplice";
import { formCasePropertyRead } from "./formCaseRead";
import {
	type FormExpressionEmission,
	formExpressionEmission,
} from "./formExpressions";
import {
	type GeneratedNodePlan,
	planGeneratedNodes,
	trimmedValuePath,
} from "./generatedNodes";
import {
	behaviorWireIds,
	fieldTextIds,
	formItextUnits,
	itextProseSlot,
	itextTranslationUnitId,
} from "./itextIds";

interface ItextRegistration {
	readonly registered: boolean;
	readonly protectedConstraint?: WireExpr;
}
/** A label's other text, written as one more form of the label's entry
 *  (`lib/domain/labelForms.ts`). */
interface LabelTextForm {
	readonly form: LabelTextSlot;
	readonly ref: ProseSlotRef;
}
type AddItext = (
	id: string,
	label: ProseTemplate | undefined,
	media?: Media,
	force?: boolean,
	protectConstraint?: boolean,
	markdown?: boolean,
	labelTexts?: readonly LabelTextForm[],
	owner?: Uuid,
) => ItextRegistration;

/** `addItext` registering each text as `owner`'s, unless a field nested in it
 *  already names itself the owner. */
function ownedItext(addItext: AddItext, owner: Uuid): AddItext {
	return (
		id,
		label,
		media,
		force,
		protectConstraint,
		markdown,
		labelTexts,
		nested,
	) =>
		addItext(
			id,
			label,
			media,
			force,
			protectConstraint,
			markdown,
			labelTexts,
			nested ?? owner,
		);
}

export function whitespaceOutput(
	value: string,
	context: WireElementContext,
): Element {
	if (Array.from(value).every((unit) => unit.charCodeAt(0) <= 0x20)) {
		return xel("output", { xpath: { value: w.str(value) } }, context);
	}
	// Vellum's XML serializer replaces every literal NBSP, including those
	// inside attributes. ASCII JSON escapes survive that save and HQ's indent;
	// Core's json-property decodes the exact characters at substitution time.
	// The input is whitespace only, so the XPath literal cannot contain '.
	const json = JSON.stringify({ v: value });
	let ascii = "";
	for (let index = 0; index < json.length; index++) {
		const unit = json.charCodeAt(index);
		ascii +=
			unit > 0x7f ? `\\u${unit.toString(16).padStart(4, "0")}` : json[index];
	}
	return xel(
		"output",
		{ xpath: { value: w.call("json-property", [w.str(ascii), w.str("v")]) } },
		context,
	);
}

/**
 * A literal run of label text. Where CommCare HQ's build would read
 * `instance(` followed by a quote mark as an instance read
 * (`hqInstanceScan.ts::instanceScanCuts`), the bracket is written as a
 * literal output, `<output value="'('"/>`, after the word: the worker reads
 * the same characters on every runtime, and the build's pattern finds no
 * `instance(` in the rendered form. Like the whitespace outputs, it carries no
 * Vellum shadow. An app brought in from CommCare HQ whose label holds such
 * text, or a no-break space, shows a worker the same label after its first
 * publish, since no runtime reads label text as a path; CommCare HQ's form
 * builder shows the output as one, which the first-publish register says
 * (`form-text-characters-written-as-outputs`).
 */
function literalLabelNodes(
	literal: string,
	context: WireElementContext,
): ChildNode[] {
	const nodes: ChildNode[] = [];
	let previous = 0;
	for (const cut of instanceScanCuts(literal)) {
		nodes.push(...literalRunNodes(literal.slice(previous, cut), context));
		nodes.push(xel("output", { xpath: { value: w.str("(") } }, context));
		previous = cut + 1;
	}
	nodes.push(...literalRunNodes(literal.slice(previous), context));
	return nodes;
}

function literalRunNodes(
	literal: string,
	context: WireElementContext,
): ChildNode[] {
	if (isConsumerWhitespace(literal))
		return [whitespaceOutput(literal, context)];
	// NBSP is also replaced inside ordinary prose, not just between outputs.
	const fragments = literal.split("\u00a0");
	return fragments.flatMap((fragment, index) => [
		...(index > 0 ? [whitespaceOutput("\u00a0", context)] : []),
		...(fragment.length > 0
			? [
					isConsumerWhitespace(fragment)
						? whitespaceOutput(fragment, context)
						: text(fragment),
				]
			: []),
	]);
}

/**
 * Build the ordered itext-value node list for one typed prose template, letting
 * `serializeXml` (at final assembly) own ALL escaping.
 *
 * A label is natural-language prose whose references are explicit typed atoms,
 * not hashtag-looking substrings and not markup.
 *
 * Instead we CONSTRUCT a DOM directly and never parse the label as markup:
 *
 *   - Non-whitespace prose runs become a `Text` node with the authored text
 *     unchanged. Entity-looking spellings are literal prose, just as they are
 *     in admission, Preview and the editor. Only the serializer escapes XML;
 *     a platform's Markdown renderer interprets Markdown after reading it.
 *   - Whitespace-only runs become `<output>` nodes.
 *     Core's `XFormParser.getXMLDocument` discards text nodes whose Java
 *     `String.trim()` result is empty before it parses label outputs. A
 *     literal output preserves those separators, including paragraph breaks.
 *     HQ's build also replaces Unicode whitespace-only tails. ASCII runs
 *     use XPath literals; Unicode runs use ASCII JSON escapes consumed by
 *     Core's json-property. Embedded NBSP uses the same protected spelling
 *     because Vellum replaces literal NBSP throughout its serialized XML.
 *   - Each typed atom (a reference or a calculated value) becomes a
 *     constructed self-closing `<output>` element. Its runtime value and eligible Vellum shadow serialize the
 *     same typed tree; the serializer withholds unsupported editor vocabulary.
 *
 * Author-written `<output ...>` markup or hashtag-looking literal text is
 * deliberately not recognized. Both serialize as ordinary escaped text.
 *
 * Returns a fresh node array on every call: the dual `<value>` + `<value
 * form="markdown">` itext duplicate needs INDEPENDENT node instances under the
 * two `<value>` parents (a domhandler node has a single parent pointer, so
 * sharing instances would re-parent and corrupt the first `<value>`), and
 * calling this builder once per `<value>` is how the caller gets them.
 */
export function buildLabelNodes(
	template: ProseTemplate,
	lower: (part: ProseAtomPart) => WireExpr,
	context: WireElementContext,
): ChildNode[] {
	const nodes: ChildNode[] = [];
	for (const part of template.parts) {
		if (part.kind === "text") {
			nodes.push(...literalLabelNodes(part.text, context));
			continue;
		}
		const value = lower(part);
		nodes.push(
			xel("output", { xpath: { value, "vellum:value": value } }, context),
		);
	}
	return nodes;
}

/** A Connect block's wrapper named `id`, its own element and its leaves in the order its
 *  shape gives, each leaf holding the text `texts` gives it, or nothing. The reader of CommCare
 *  HQ's forms holds a stored block only where this builds it whole. */
export function connectBlockData(
	shape: (typeof CONNECT_BLOCK_SHAPES)[keyof typeof CONNECT_BLOCK_SHAPES],
	id: string,
	texts: Readonly<Record<string, string>>,
): Element {
	return el(id, { "vellum:role": shape.role }, [
		el(
			shape.element,
			{ xmlns: CONNECT_XMLNS, id },
			shape.leaves.map((leaf) =>
				el(
					leaf,
					{},
					Object.hasOwn(texts, leaf) ? [text(texts[leaf] as string)] : [],
				),
			),
		),
	]);
}

/** Vellum writes a wrapper bind and one bind for each calculated child.
 * An unconfigured delivery value has a bare bind and an empty data leaf. */
function buildActivityParts(
	field: ConnectActivityField,
	path: FormPath,
	data: Element[],
	binds: Element[],
	context: WireElementContext,
	expressions: FormExpressionEmission,
): void {
	const content = activityWireContent(field.activity);
	const shape = CONNECT_BLOCK_SHAPES[content.block];
	data.push(connectBlockData(shape, field.id, content.texts));
	const wrapper: NonNullable<WireElementSpec<"bind">["xpath"]> = {
		"vellum:nodeset": path.toWire("hashtag"),
		nodeset: path.toWire(),
	};
	if (field.relevant !== undefined) {
		const relevant = expressions.lower(field.relevant, {
			entity: "field",
			uuid: field.uuid,
			slot: "relevant",
		});
		wrapper.relevant = relevant;
		wrapper["vellum:relevant"] = relevant;
	}
	binds.push(xel("bind", { xpath: wrapper }, context));
	for (const { leaf, expression, slot } of content.calculations) {
		const nodeset = path.child(shape.element).child(leaf).toWire();
		const calculate =
			expression === undefined
				? undefined
				: expressions.lower(expression, {
						entity: "field",
						uuid: field.uuid,
						slot,
					});
		binds.push(
			xel(
				"bind",
				{ xpath: { nodeset, ...(calculate && { calculate }) } },
				context,
			),
		);
	}
}

/** The form namespace and each external context used by its emitter. */
export interface BuildXFormOptions {
	/** A reading compares even a form whose submitted answers are being refused. The export and device paths check the emitted primary data. */
	readonly readingComparison?: true;
	/** The device model uses the same trees for generated trigger dependencies. */
	readonly observeWire?: WireElementContext["observe"];
	/** Primary-instance discovery uses the same layout without resolving reads
	 * of case effects from the tree being discovered. */
	readonly expressionProjection?: import("../xpath/formNodeProjection").FormNodeProjection;
	/** Keep case operation identity beside the actual emitted data path. */
	readonly observeCaseOperations?: (
		sites: Pick<
			import("./caseOps").CaseOperationsEmission,
			"operations" | "selections"
		>,
	) => void;
	/** Device builds may install an ordered subset of the app languages. */
	readonly installationProfileUuid?: Uuid;
	xmlns: string;
	/**
	 * The owning module's case type — the form's own loaded case. Drives the
	 * reachable-case-type depth map so `#<case_type>/<prop>` refs resolve to the
	 * right parent-index walk. `undefined` for survey-only/case-less modules:
	 * the depth map is then empty and only `#form/` and `#user/` resolve.
	 */
	moduleCaseType?: string;
	/** Session reference of the selected own case. Nested child menus may use
	 * an HQ-aligned id such as `case_id_guppy`. */
	selectedCaseIdRef?: WireExpr;
	/**
	 * The search answers a no-matches registration form reads (`#search/`):
	 * the inline search's search-input instance and the host module's prompt
	 * names. The instance is declared when a `#search/` read is present.
	 */
	searchAnswers?: {
		readonly instanceId: `search-input:${string}`;
		readonly answers?: ReadonlyMap<Uuid, `search-input:${string}`>;
		readonly instances?: ReadonlyMap<Uuid, `results:${string}`>;
		readonly resultsInstanceId?: `results:${string}`;
		readonly names: ReadonlyMap<Uuid, string>;
	};
	/** Canonical authored ownership before a wire-only menu placement. */
	expressionDoc?: BlueprintDoc;
	/** The entry's emitted datum names, resolved from domain identity. */
	datumId?: (datum: DatumRef) => string | undefined;
	/** Collection-valued selected-entities instance for a multi-select entry. */
	selectedCasesInstanceId?: string;
	/**
	 * Resolved media assets for this emission run. When present, the
	 * itext entries gain `<value form="image|audio|video">` siblings for
	 * any field/option media slot, and leaf controls gain a `<help>` ref.
	 * When `undefined`, media emission is off (the validation loop and
	 * any preview that doesn't load assets) and the XForm carries no
	 * media references — structurally valid, just media-free.
	 */
	assets?: AssetManifest;
	/**
	 * Lookup wire vocabulary for this emission run, derived from the exact
	 * validated definitions snapshot. Present only on the local-CCZ path —
	 * the sole path allowed to lower lookup carriers. When `undefined`, a
	 * carrier reaching an emitter throws, because every non-CCZ surface
	 * rejects carriers before emission.
	 */
	lookupNaming?: LookupWireNaming;
	/**
	 * The CommCare HQ origin and project space a capture's case-bound URL
	 * resolves against, when one is known.
	 *
	 * `undefined` means no deployment target has been resolved for this
	 * emission, so a URL-mode capture emits its `<upload>` question and
	 * nothing else: no address node, no bind, and no case update. There is
	 * no placeholder origin, because a link that looks deliberate and
	 * resolves nowhere is worse than an absent one. `planFormCaseWire`
	 * withholds the same writes from the same input, so the two cannot
	 * disagree about whether the property is written.
	 */
	attachmentTarget?: CaptureUrlTarget;
	/**
	 * The id prefix a create keyed by an answer writes, by operation, where a
	 * source already holds one that is not the document's derivation. Absent,
	 * every keyed create writes `authoredCaseIdPrefix` of its own scope.
	 */
	keyedCaseIdPrefixes?: ReadonlyMap<Uuid, string>;
}

/**
 * The relevance of a validation count lifted out of a question's constraint
 * (`constraintCollections.ts`): the count is worked out only while the
 * question it serves is present, `count(q) > 0`.
 */
export function constraintCountRelevant(question: FormPath): WireExpr {
	return w.gt(w.call("count", [question.toWire()]), w.num(0));
}

/**
 * The check a visible question carries on its own constraint where its answer
 * is a case name or an external id: the trimmed answer within the length a
 * case holds and, for a name (`reject`), not blank.
 */
export function questionScalarCheck(blank: "allow" | "reject"): WireExpr {
	return caseScalarTextValueGuard(
		caseScalarTextValueCalculation(w.context([w.self()])),
		blank,
	);
}

/**
 * The owner nodes of an advanced form (`casePlacementPlan.ts::
 * AdvancedGeneratedNode`): one Hidden Value per open action whose owner
 * CommCare HQ's build would not set as the operation states it, which the
 * action names as its `owner_id`. Each is appended to its scope, after
 * every authored and generated child there, and carries a calculate and no
 * control: the worker, `instance('commcaresession')/session/context/userid`,
 * or no owner, `'-'`.
 */
export function buildOwnerNodes(
	nodes: readonly AdvancedGeneratedNode[],
	context: WireElementContext,
): {
	readonly dataChildren: readonly CaseOperationDataChild[];
	readonly binds: readonly Element[];
} {
	const dataChildren: CaseOperationDataChild[] = [];
	const binds: Element[] = [];
	for (const node of nodes) {
		dataChildren.push({
			parentPath: node.scope,
			element: el(node.name, {}),
			placement: "append",
		});
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: node.scope.child(node.name).toWire(),
						calculate:
							node.value === "acting-user"
								? w.instance(sessionInstance(), [
										w.step("session"),
										w.step("context"),
										w.step("userid"),
									])
								: w.str("-"),
					},
				},
				context,
			),
		);
	}
	return { dataChildren, binds };
}

/**
 * `setvalues` ordered by where each target stands in the primary instance,
 * an attribute at its element. Setvalues on one element keep their order.
 * An app brought in from CommCare HQ whose defaults stand in another order
 * runs them in this one after its first publish with the same values, since
 * no default there reads what another sets; one where a default does is
 * refused when it is read.
 */
export function inDataTreeOrder(
	setvalues: readonly Element[],
	data: Element,
): Element[] {
	const position = new Map<string, number>();
	const visit = (element: Element, path: FormPath): void => {
		position.set(path.toXPath(), position.size);
		for (const child of element.children) {
			if (isTag(child)) visit(child, path.child(child.name));
		}
	};
	visit(data, FormPath.root(data.name));
	const at = (setvalue: Element): number => {
		const ref = setvalue.attribs.ref ?? "";
		const target = FormPath.parse(ref, data.name);
		return (
			position.get(
				(target.endsInAttribute() ? target.parent() : target).toXPath(),
			) ?? position.size
		);
	};
	return setvalues
		.map((setvalue, index) => ({ setvalue, index, at: at(setvalue) }))
		.sort((a, b) => a.at - b.at || a.index - b.index)
		.map(({ setvalue }) => setvalue);
}

/** The query repeats of one form whose position node (`query-position`)
 * some expression reads. */
export interface QueryRepeatNodeReads {
	readonly positions: ReadonlySet<Uuid>;
}

/**
 * Which query repeats have their position read, over every stored
 * expression of the form and its fields, as `referencedCountResults` finds
 * the read counts. The count placement writes the position node only while
 * it is read; every other node of a query repeat is always written. One per
 * form slice and localization, including translated question text.
 * `generatedNodes.ts::generatedNodePaths` reads it to say which of a form's
 * generated nodes the source holds.
 */
export function queryRepeatNodeReads(
	doc: BlueprintDoc,
	formUuid: Uuid,
): QueryRepeatNodeReads {
	const slice = formSliceOf(doc, formUuid);
	if (slice === undefined || moduleUuidOfForm(doc, formUuid) === undefined)
		throw new Error(
			`Nova was asked which query repeats of form ${formUuid} have their position read, and the app holds no such form in a menu.`,
		);
	return queryReadsOf({ slice, localization: doc.localization });
}

// Field prose can read a position in any language. Everything else read
// here belongs to the form, including the expressions in its case changes.
const queryReadsOf = partsAnswer(
	"query repeat node reads",
	{ slice: true, localization: true },
	({
		slice,
		localization,
	}: {
		slice: FormSlice;
		localization: BlueprintDoc["localization"];
	}): QueryRepeatNodeReads => {
		const doc = {
			forms: { [slice.formUuid]: slice.form },
			fields: slice.fields,
			modules: {},
			localization,
		};
		const positions = new Set<Uuid>();
		const note = (node: FormNodeRef): void => {
			if (node.kind === "repeat" && node.role === "query-position")
				positions.add(node.repeat);
		};
		const visit = (expression: Expression): void =>
			walkExpressionTerms(expression, (term) => {
				if (term.kind === "form-node") note(term.node);
				else if (term.kind === "repeat-row")
					note({
						kind: "repeat-row",
						repeat: term.repeat,
						attribute: term.attribute,
					});
				if (
					term.kind === "form-node" ||
					term.kind === "repeat-row" ||
					term.kind === "field"
				)
					for (const filter of term.filters ?? []) note(filter.step);
			});
		for (const value of expressionSlotValues(doc, {
			entity: "form",
			uuid: slice.formUuid,
		}))
			visit(value.expression);
		for (const uuid of slice.tree.uuids)
			for (const value of expressionSlotValues(doc, { entity: "field", uuid }))
				visit(value.expression);
		return { positions };
	},
);

/**
 * The questions of one form a case name or an external id comes from
 * (`lib/domain/caseScalarTextGuard.ts`): each takes a trimmed sibling, a
 * visible one carries the check, and one that names a created case is
 * required.
 */
interface FormCaseScalarText {
	readonly guards: ReadonlyMap<Uuid, CaseScalarTextGuard>;
	readonly createNames: ReadonlySet<Uuid>;
	/** The questions whose trimmed sibling a case change reads
	 *  (`caseScalarTextGuard.ts::caseScalarTextSiblings`). */
	readonly trimmed: ReadonlySet<Uuid>;
	/** The data paths of the generated siblings a case change reads: a
	 *  capture's link and a date and time's text, each written only where
	 *  one reads it (`caseOps.ts::caseWriteSiblingPaths`). */
	readonly siblings: ReadonlySet<string>;
}

/** A form's source and the `case_references_data.save` map derived from it. */
export interface XFormSource {
	xml: string;
	caseSaveReferences: Record<string, HqCaseSaveReference>;
}

/** Emit the full XForm XML for `formUuid` (`buildXFormSource`'s `xml`). */
export function buildXForm(
	doc: BlueprintDoc,
	formUuid: Uuid,
	opts: BuildXFormOptions,
): string {
	return buildXFormSource(doc, formUuid, opts).xml;
}

const BEHAVIOR_WIRE_IDS: ReadonlySet<string> = new Set(
	Object.values(behaviorWireIds),
);

/**
 * Emit the full XForm XML for `formUuid` and its Save to Case references.
 * Walks the form's field order (plus any container children), accumulates
 * data / binds / setvalues / body / itext / instances as constructed
 * elements, assembles them under the `<h:html>` root, derives the
 * `case_references_data.save` map from that tree, and serializes the tree
 * once.
 */

export function buildXFormSource(
	doc: BlueprintDoc,
	formUuid: Uuid,
	opts: BuildXFormOptions,
): XFormSource {
	const html = buildXFormTree(doc, formUuid, opts);
	return {
		xml: `<?xml version="1.0"?>\n${serializeXml(html)}`,
		caseSaveReferences: caseSaveReferences(html),
	};
}

export function buildXFormTree(
	doc: BlueprintDoc,
	formUuid: Uuid,
	opts: BuildXFormOptions,
): Element {
	const localization = commCareLocalization(doc, opts.installationProfileUuid);

	// The case types this form can READ, name → the index walk from its own
	// case (own = no hop, parent = one, …). Built from the owning module's case
	// type via the shared `caseTypeHopMap` — the SAME construction
	// `buildCaseReferencesLoad` translates its load entries through, over the
	// same `reachableCaseTypes` source the deep validator's accept map reads — so
	// a `#<type>/<prop>` ref the validator accepted resolves on the wire to the
	// matching `…/index/<identifier> …/<prop>` walk and the load map names the
	// same case as the binds. Empty when the module has no case type.
	const caseTypeHops = caseTypeHopMap(doc, opts.moduleCaseType);
	const instances = new InstanceSink();
	const context: WireElementContext = {
		mode: {
			target: "xform",
			constraint: false,
			formRootName: doc.forms[formUuid]?.dataRootName,
		},
		instances,
		observe: opts.observeWire,
	};
	const lookupSelects = deriveLookupSelectKit(
		doc,
		formUuid,
		opts.lookupNaming,
		caseTypeHops,
		opts.selectedCaseIdRef,
		opts.moduleCaseType,
	);
	const dataElements: Element[] = [];
	const binds: Element[] = [];
	const setvalues: Element[] = [];
	const bodyElements: Element[] = [];
	const itextEntries = new Map(
		localization.languages.map((language) => [language, [] as Element[]]),
	);
	let datumId = opts.datumId;
	const expressions = formExpressionEmission(
		doc,
		formUuid,
		opts.lookupNaming,
		{
			formCaseProperty: lookupSelects.formCaseProperty,
			attachmentTarget: opts.attachmentTarget,
			userPropertySlugs: lookupSelects.userPropertySlugs,
			organizationLevels: doc.organizationLevels ?? {},
			...(opts.lookupNaming === undefined
				? {}
				: { lookup: { naming: opts.lookupNaming, instanceScope: "xform" } }),
			...(opts.searchAnswers === undefined
				? {}
				: {
						searchInputInstanceId: opts.searchAnswers.instanceId,
						searchAnswerInstances: opts.searchAnswers.answers,
						searchResultInstances: opts.searchAnswers.instances,
						searchResultInstance: opts.searchAnswers.resultsInstanceId,
						searchInputNames: opts.searchAnswers.names,
					}),
			datumId: (ref) => {
				if (datumId === undefined) {
					const moduleUuid = moduleUuidOfForm(doc, formUuid);
					if (moduleUuid === undefined)
						throw new Error("A form datum needs its owning module.");
					const entryContext = formLinkProjectionContext(doc, {
						expressionDoc: opts.expressionDoc,
						entryMetadataOnly: true,
						...(opts.attachmentTarget !== undefined &&
						"previewAttachmentPrefix" in opts.attachmentTarget
							? { captures: true }
							: { attachmentTarget: opts.attachmentTarget ?? null }),
						lookupNaming: opts.lookupNaming,
					});
					datumId = entryDatumIdResolver(
						entryDatumIds(doc, entryContext, moduleUuid, formUuid),
					);
				}
				return datumId(ref);
			},
		},
		opts.expressionDoc,
		{ projection: opts.expressionProjection },
	);
	const itextUnits = formItextUnits(expressions.form);
	const itextUnitIds = new Map(
		[...itextUnits].map(([id, unit]) => [id, itextTranslationUnitId(unit)]),
	);

	// The OpenRosa `<meta>` block is NOT emitted here. It is a CCHQ build-time
	// artifact (`xform.py::_add_meta_2`): the HQ-upload source omits it and CCHQ
	// regenerates it on render, while the local `.ccz` path injects it via
	// `xform/metaBlock.ts::addMetaBlock` (same split as the case transaction
	// blocks). A meta block in the uploaded source can't be opened in CCHQ's form
	// builder, so it belongs only on the `.ccz` where bytes ship without a render
	// step. This emitter therefore requires `commcaresession` only when a field
	// XPath, case datum, or Connect expression actually references it — never
	// unconditionally.

	// Register an itext `<text>` entry. An entry emits the plain value and,
	// unless `markdown` is false, a `<value form="markdown">` duplicate:
	// CommCare renders a label's markdown only when the markdown form is
	// present, so without it `**bold**` shows as literal asterisks. A label, a
	// choice and a help text write it unless they show as typed
	// (`lib/domain/plainText.ts`: the form holds `plainText`, or the text's
	// owner holds `plainLabel` or `plainHelp`), and then no language writes it,
	// because CommCare holds markdown per text across every language. A hint
	// and a validation message never write it: no runtime reads either's
	// (Android `QuestionWidget.java::addHintText` reads `getHintText()`, and
	// `FormEntryPrompt.java::getConstraintText` asks for no form), and HQ's
	// form builder keeps a text without one as it is
	// (`javaRosa/plugin.js::contributeToModelXML` writes the copy only where
	// `item.hasMarkdown`). `buildLabelNodes` is called ONCE PER `<value>` so
	// each gets independent node instances (a domhandler node has a single
	// parent).
	//
	// `media` appends `<value form="image|audio|video">jr://file/...` siblings
	// after the text values (the CCHQ shape — see `multimedia/itextMedia.ts`).
	// An entry with media but no text still emits — the text `<value>` is just
	// empty (`buildLabelNodes("")` yields no children), matching CCHQ's
	// media-only itext shape — so a slot can carry media without text. An
	// entry blank in every language with no media is skipped, and its body
	// ref with it: HQ's form builder writes no such item and drops the
	// reference to it on save (`javaRosa/util.js::getItextItemsFromMugs`), so
	// a leaf whose label is blank everywhere carries no `<label>`. Only an
	// option label is `force`d: each `<item>` needs its `<label>`, and the
	// validator refuses a written choice with no label and no media
	// (`SELECT_OPTION_LABEL_EMPTY`) before emission.
	// A form behavior text shared by several slots is one itext entry under its
	// pragma id; each further slot only references it.
	const writtenBehaviorIds = new Set<string>();
	const itextOwners = new Map<Element, Uuid | undefined>();
	const addItext: AddItext = (
		id: string,
		label: ProseTemplate | undefined,
		media?: Media,
		force = false,
		protectConstraint = false,
		markdown = true,
		labelTexts: readonly LabelTextForm[] = [],
		owner?: Uuid,
	): ItextRegistration => {
		// Every localized prose value contributes instance reads when its output
		// attributes are serialized; untranslated or unused text declares nothing.
		const sourceMediaValues = itextMediaValues(
			media,
			opts.assets,
			"buildXForm",
		);
		const sourceTemplate = label ?? { parts: [] };
		const unitId = itextUnitIds.get(id);
		const unit = itextUnits.get(id);
		const lowerProse = (part: ProseAtomPart): WireExpr => {
			if (unit === undefined)
				throw new Error(`The reference in ${id} has no owning prose slot.`);
			return expressions.prose(part, itextProseSlot(unit));
		};
		const localizedTemplates = localization.languages.map((language) =>
			unitId === undefined
				? sourceTemplate
				: localization.prose(language, unitId),
		);
		// Each of the label's other texts, by language, written in every
		// language wherever the field holds it, a blank one included: Core reads
		// a present form as it stands, so a blank `long` shows a blank caption,
		// a blank `qrcode` still takes the image's place and a blank `tts` still
		// shows the speaker button (`FormEntryCaption.getLongText`,
		// `MediaLayout.setAVT`), and HQ's form builder keeps a blank form of a
		// text that holds another (`javaRosa/util.js::getItextItemsFromMugs`
		// drops only an item empty in every form). A language's blank is filled
		// from another's first (`translationFill.ts`), as the form builder's
		// save fills it (`ItextForm.getValueOrDefault`).
		const otherForms = labelTexts.map(({ form, ref }) => {
			const unit =
				"member" in ref
					? makeTranslationUnitId(
							"field",
							ref.uuid,
							"option_extended_text",
							ref.member.optionUuid,
						)
					: makeTranslationUnitId("field", ref.uuid, ref.slot);
			return {
				form: LABEL_TEXT_WIRE_FORMS[form],
				templates: localization.languages.map((language) =>
					localization.prose(language, unit),
				),
				lower: (part: ProseAtomPart): WireExpr => expressions.prose(part, ref),
			};
		});
		if (
			!force &&
			localizedTemplates.every(proseTemplateIsEmpty) &&
			sourceMediaValues.length === 0 &&
			otherForms.length === 0
		)
			return { registered: false };
		const extended = otherForms.find((extra) => extra.form === "long");
		const protectedMessage = protectConstraint
			? protectConstraintMessage(
					id,
					localization.languages.map((language, index) => ({
						language,
						template:
							extended?.templates[index] ??
							localizedTemplates[index] ??
							sourceTemplate,
					})),
					extended?.lower ?? lowerProse,
				)
			: undefined;
		if (BEHAVIOR_WIRE_IDS.has(id)) {
			if (writtenBehaviorIds.has(id))
				return {
					registered: true,
					protectedConstraint: protectedMessage?.expression,
				};
			writtenBehaviorIds.add(id);
		}
		for (const [index, language] of localization.languages.entries()) {
			const languageEntries = itextEntries.get(language);
			if (languageEntries === undefined) {
				throw new Error(`Missing XForm itext table for ${language}.`);
			}
			const labelTemplate = localizedTemplates[index] ?? sourceTemplate;
			const entry = el("text", { id }, [
				el("value", {}, buildLabelNodes(labelTemplate, lowerProse, context)),
				...(markdown
					? [
							el(
								"value",
								{ form: "markdown" },
								buildLabelNodes(labelTemplate, lowerProse, context),
							),
						]
					: []),
				...otherForms.map(({ form, templates, lower }) =>
					el(
						"value",
						{ form },
						buildLabelNodes(
							templates[index] ?? EMPTY_PROSE_TEMPLATE,
							lower,
							context,
						),
					),
				),
				...itextMediaValues(
					localization.media(language, media),
					opts.assets,
					"buildXForm",
					(role) => localization.formMediaSourcePath(language, media, role),
				),
				...(protectedMessage?.forms.get(language) ?? []),
			]);
			itextOwners.set(entry, owner);
			languageEntries.push(entry);
		}
		return {
			registered: true,
			protectedConstraint: protectedMessage?.expression,
		};
	};
	// Every name the form's generated nodes carry, from the one allocator the
	// case-operation emitter and `formActions.ts` read too.
	const generatedNodes = planGeneratedNodes(doc, formUuid);
	const placed = placedCaseScalarText(doc, formUuid, true);
	const caseScalarText: FormCaseScalarText = {
		guards: placed.guards,
		createNames: placed.createNames,
		trimmed: placed.siblings,
		siblings: caseWriteSiblingPaths(
			doc,
			formUuid,
			generatedNodes,
			opts.attachmentTarget ?? null,
		),
	};

	// The form's text formatting switch, read beside each text's own setting.
	const textForm: Pick<Form, "plainText"> = doc.forms[formUuid] ?? {};
	const controls = new Map<Uuid, readonly Element[]>();
	for (const fieldUuid of expressions.form.fieldOrder.get(formUuid) ?? []) {
		const ownBody: Element[] = [];
		buildFieldParts(
			doc,
			fieldUuid,
			FormPath.root(doc.forms[formUuid]?.dataRootName),
			dataElements,
			binds,
			setvalues,
			ownBody,
			false,
			addItext,
			context,
			expressions,
			opts.assets,
			lookupSelects,
			opts.attachmentTarget,
			generatedNodes,
			caseScalarText,
			textForm,
			controls,
		);
		if (ownBody.length > 0) controls.set(fieldUuid, ownBody);
	}
	bodyElements.push(...orderedControls(doc, formUuid, controls));

	// `<h:title>` and the data node's `name` both carry the form's name in
	// the app's default language, the name HQ's form builder writes into both
	// on a save in that editing language.
	const wireName = formWireName(doc, formUuid);
	const dataRootRuntimeAttributes = xformDataRootRuntimeAttributes(wireName);

	// Assemble the model: primary instance (the data tree), then the
	// accumulated secondary instances, binds, setvalues, and the itext block.
	const androidAppActions = androidAppHeadElements(doc, expressions, context);
	// Element ORDER within the model is significant to JavaRosa's parse, so it
	// mirrors the prior emitter's sequence exactly: instance → secondary
	// instances → binds → setvalues → itext.
	const dataEl = el(
		doc.forms[formUuid]?.dataRootName ?? "data",
		{
			xmlns: opts.xmlns,
			"xmlns:jrm": "http://dev.commcarehq.org/jr/xforms",
			...dataRootRuntimeAttributes,
		},
		dataElements,
	);

	// Save to Case blocks are authored source, shared by HQ upload and
	// local CCZ compilation. Their data containers splice under `/data` or the
	// exact referenced repeat template; their model binds/setvalues join the
	// normal accumulation before instances are materialized.
	const caseOperations = buildCaseOperations(
		doc,
		formUuid,
		generatedNodes,
		opts.moduleCaseType,
		instances,
		expressions,
		opts.lookupNaming,
		opts.selectedCaseIdRef,
		opts.selectedCasesInstanceId,
		opts.attachmentTarget ?? null,
		undefined,
		opts.keyedCaseIdPrefixes,
		opts.observeWire,
	);
	if (caseOperations !== null) {
		opts.observeCaseOperations?.(caseOperations);
		attachCaseOperationData(dataEl, caseOperations.dataChildren);
		binds.push(...caseOperations.binds);
		setvalues.push(...caseOperations.setvalues);
	}

	// An advanced form's owner nodes, the Hidden Values its open actions
	// name as their `owner_id`, each the last child of its scope.
	const caseWire = planFormCaseWire(doc, formUuid, {
		attachmentTarget: opts.attachmentTarget ?? null,
	});
	if (caseWire.kind === "advanced") {
		const owners = buildOwnerNodes(caseWire.generated, context);
		attachCaseOperationData(dataEl, owners.dataChildren);
		binds.push(...owners.binds);
	}

	if (!opts.readingComparison)
		assertAnswerDataReachesReceiver(dataEl, declaresWebApps(doc));
	const modelChildren: ChildNode[] = [
		el("instance", {}, [dataEl]),
		...instances
			.declarations()
			.map(({ id, src }) => el("instance", { src, id })),
		...binds,
		// HQ's form builder writes setvalues in the order their targets stand
		// in the data tree (`writer.js::createSetValues`). Core runs the
		// setvalues of one event in document order, so a row's identity is
		// still set before a nested repeat reads it.
		...inDataTreeOrder(setvalues, dataEl),
		el("itext", {}, [
			...localization.languages.map((language) =>
				el(
					"translation",
					{
						lang: language,
						...(language === localization.defaultLanguage
							? { default: "" }
							: {}),
					},
					orderedItext(
						itextEntries.get(language) ?? [],
						itextOwners,
						screenRanks(doc, formUuid),
					),
				),
			),
		]),
	];

	// The head holds no `<vellum:hashtags>` or `<vellum:hashtagTransforms>`:
	// shadows carry `#form/` alone, which the editor knows on every form, and
	// a case read is raw casedb XPath that the editor's reverse map names
	// itself.
	const headChildren: ChildNode[] = [
		el("h:title", {}, [text(wireName)]),
		el("model", {}, modelChildren),
		...androidAppActions,
	];
	const body = el("h:body", {}, bodyElements);
	if (caseOperations !== null) {
		attachCaseOperationBody(body, caseOperations.bodyChildren);
	}

	return el(
		"h:html",
		{
			"xmlns:h": "http://www.w3.org/1999/xhtml",
			// `orx:` declared on the root unconditionally, matching Vellum's own
			// writer. This emitter's output uses no `orx:` element, but the `.ccz`
			// path splices the `<orx:meta>` block in (`xform/metaBlock.ts`), and the
			// prefix must already be in scope at the root or that block is malformed
			// XML. Declaring it here keeps both paths' bytes well-formed.
			"xmlns:orx": "http://openrosa.org/jr/xforms",
			xmlns: "http://www.w3.org/2002/xforms",
			"xmlns:xsd": "http://www.w3.org/2001/XMLSchema",
			"xmlns:jr": "http://openrosa.org/javarosa",
			"xmlns:vellum": "http://commcarehq.org/xforms/vellum",
			// A form whose text formatting is off carries the form builder's
			// Disable Text Formatting (`writer.js::write_html_tag_boilerplate`,
			// read by `parser.js::parseXForm`), so a save there gives every
			// text the plain widget and writes no formatted copy. No runtime
			// and no HQ server code reads it.
			...(textForm.plainText === true ? { "vellum:ignore": "markdown" } : {}),
		},
		[el("h:head", {}, headChildren), body],
	);
}

/**
 * Read the inline arm of a select field's final options-source union.
 * Lookup-backed selects emit an itemset and therefore have no inline choices.
 */
function readOptions(field: Field): SelectOption[] | undefined {
	if (
		(field.kind !== "single_select" && field.kind !== "multi_select") ||
		field.optionsSource.kind !== "inline"
	) {
		return undefined;
	}
	// The inline array is the authored display sequence. This one accessor feeds
	// both itext registration and `<item>` emission, so their positional keys
	// cannot diverge.
	return [...field.optionsSource.options];
}

/**
 * Read a field's `Media` slot (`label_media` / `help_media`) regardless
 * of which kind declares it — the same union-wide lookup as `readOptions`. Returns `undefined` for kinds that don't carry the
 * slot (so the caller emits no media for it).
 */
function readFieldMedia(field: Field, key: string): Media | undefined {
	const value = (field as unknown as Record<string, unknown>)[key];
	return value as Media | undefined;
}

/**
 * Recursively emit the four XForm parts for a single field:
 *
 *   - `dataElements`: one `<instance>` data node per field
 *   - `binds`:       `<bind>` with expanded XPath + dual `vellum:*` attrs
 *   - `setvalues`:   `<setvalue>` for fields with a `default_value`
 *   - `bodyElements` + `itextEntries`: the `<h:body>` control + its labels
 *
 * Group / repeat containers recurse through `doc.fieldOrder[fieldUuid]` to
 * emit nested parts, then build their parent data element + container bind
 * from the children that were collected.
 *
 * Generated count values are siblings of their repeat. Data and bind slots
 * are rewritten in place after children are assembled.
 *
 * Itext IDs follow the logical field ancestry in `itextIds.ts`. Physical
 * query-repeat item steps never enter those IDs, and cousin fields with the
 * same authored id remain distinct in the form's flat itext namespace.
 */
function buildFieldParts(
	doc: BlueprintDoc,
	fieldUuid: Uuid,
	parentPath: FormPath,
	dataElements: Element[],
	binds: Element[],
	setvalues: Element[],
	bodyElements: Element[],
	insideRepeat: boolean,
	addItext: AddItext,
	context: WireElementContext,
	expressions: FormExpressionEmission,
	assets: AssetManifest | undefined,
	lookupSelects: LookupSelectEmissionKit | undefined,
	attachmentTarget: CaptureUrlTarget | undefined,
	generatedNodes: GeneratedNodePlan,
	caseScalarText: FormCaseScalarText,
	textForm: Pick<Form, "plainText">,
	controls: Map<Uuid, readonly Element[]>,
): void {
	const field = doc.fields[fieldUuid];
	// Each text this field registers is the field's own, for the order the
	// form designer writes texts in (`orderedItext`).
	const itext = ownedItext(addItext, fieldUuid);
	const lookupSource =
		(field.kind === "single_select" || field.kind === "multi_select") &&
		field.optionsSource.kind === "lookup"
			? field.optionsSource
			: undefined;
	if (lookupSource !== undefined && lookupSelects?.naming === undefined) {
		throw new Error(
			"buildXForm: a lookup-backed select reached XForm emission with no lookup wire naming. The local-CCZ compile boundary supplies naming; every other surface should reject lookup carriers before emission.",
		);
	}
	const nodePath = parentPath.child(field.id);
	if (field.kind === "case_change") {
		// The case-operation emitter fills this node in-place after the
		// submitted tree has been built.
		dataElements.push(el(field.id, {}));
		return;
	}
	if (field.kind === "connect_activity") {
		buildActivityParts(
			field,
			nodePath,
			dataElements,
			binds,
			context,
			expressions,
		);
		return;
	}
	// Itext identity follows logical authored ancestry, shared with parsing
	// and expression printing even when physical repeats add an item node.
	const textId = fieldTextIds(expressions.form, fieldUuid);

	const relevant = expressionSlotValue(doc, {
		entity: "field",
		uuid: fieldUuid,
		slot: "relevant",
	});
	const validate = expressionSlotValue(doc, {
		entity: "field",
		uuid: fieldUuid,
		slot: "validate",
	});
	const calculate = expressionSlotValue(doc, {
		entity: "field",
		uuid: fieldUuid,
		slot: "calculate",
	});
	const defaultValue = expressionSlotValue(doc, {
		entity: "field",
		uuid: fieldUuid,
		slot: "default_value",
	});
	const required = expressionSlotValue(doc, {
		entity: "field",
		uuid: fieldUuid,
		slot: "required",
	});
	const carrier = field as unknown as Record<string, unknown>;
	const label = carrier.label as ProseTemplate | undefined;
	const hint = carrier.hint as ProseTemplate | undefined;
	const help = carrier.help as ProseTemplate | undefined;
	const validateMsg = carrier.validate_msg as ProseTemplate | undefined;

	// Per-message media slots: a visible non-container field's label and an
	// input's help, the two a CommCare runtime draws media for. Each registers
	// `<value form="...">` siblings on its itext entry (via `addItext`). A
	// hint, a validation message and a group's or repeat's label carry text
	// alone, so none passes media. The `hint`/`help` body refs emit when the
	// slot would actually produce an entry. This is the body-ref-iff-entry
	// invariant: an optional ref must be predicated on the SAME condition
	// `addItext` uses to register the entry, not just on raw media-slot
	// presence — otherwise media-OFF (no manifest) with a media-only help set
	// would emit a body ref against a non-registered entry.
	// Media a form from CommCare HQ retains is written back where HQ kept it;
	// an authored label media slot belongs to a question, never a container.
	const labelMedia =
		field.retainedMedia?.label ??
		(isContainer(field) ? undefined : readFieldMedia(field, "label_media"));
	const helpMedia =
		field.retainedMedia?.help ?? readFieldMedia(field, "help_media");
	const canValidate = fieldKindCarriesValidation(field.kind);
	// A case name or an external id is checked at the question a worker
	// answers, on the kinds `caseScalarTextGuardIsChecked` names; Preview's
	// form engine checks the same ones.
	const scalarGuard = caseScalarText.guards.get(fieldUuid);
	const checksScalar =
		scalarGuard !== undefined &&
		caseScalarTextGuardIsChecked(field.kind) &&
		(scalarGuard !== "reject" || !caseNameUsesSavedValidation(field));
	// A label or a help text shown as typed writes no markdown form; a hint
	// and a validation message never write one.
	const labelMarkdown = !labelShowsAsTyped(
		textForm,
		"plainLabel" in field ? field : {},
	);
	const helpMarkdown = !helpShowsAsTyped(
		textForm,
		"plainHelp" in field ? field : {},
	);
	const labelTexts: LabelTextForm[] = fieldKindCarriesLabelTexts(field.kind)
		? LABEL_TEXT_SLOTS.filter(
				(slot) => labelTextOf(field, slot) !== undefined,
			).map((slot) => ({
				form: slot,
				ref: { entity: "field", uuid: fieldUuid, slot },
			}))
		: [];
	const extendedText = (
		slot: (typeof FIELD_EXTENDED_TEXT_SLOTS)[keyof typeof FIELD_EXTENDED_TEXT_SLOTS],
	): LabelTextForm[] =>
		carrier[slot] === undefined
			? []
			: [
					{
						form: "extended_text",
						ref: { entity: "field", uuid: fieldUuid, slot },
					},
				];
	const hasLabel =
		field.kind !== "hidden" &&
		itext(
			textId("label"),
			label,
			labelMedia,
			false,
			false,
			labelMarkdown,
			labelTexts,
		).registered;
	const hasHint =
		field.kind !== "hidden" &&
		itext(
			textId("hint"),
			hint,
			field.retainedMedia?.hint,
			false,
			false,
			false,
			extendedText("extended_hint"),
		).registered;
	const hasHelp =
		field.kind !== "hidden" &&
		itext(
			textId("help"),
			help,
			helpMedia,
			false,
			false,
			helpMarkdown,
			extendedText("extended_help"),
		).registered;
	// A message no constraint can fail is never shown, so none is written.
	const validationMessage = bindCarriesConstraint(
		field.kind,
		validate,
		scalarGuard,
	)
		? itext(
				textId("constraintMsg"),
				validateMsg,
				field.retainedMedia?.constraintMsg,
				false,
				true,
				false,
				extendedText("extended_validate_msg"),
			)
		: { registered: false };
	const hasValidationMessage = validationMessage.registered;

	// Containers replace this placeholder after assembling their children.
	const dataSlot = dataElements.length;
	const dataAttributes: Record<string, string> = {};
	if (field.kind === "hidden") {
		if (field.answerNamespace !== undefined)
			dataAttributes.xmlns = field.answerNamespace;
		if (field.lockedInHq) dataAttributes["vellum:lock"] = "all";
	}
	dataElements.push(el(field.id, dataAttributes));

	// Both runtime and editor attributes serialize the same typed expression.
	// The Vellum serializer decides whether that expression has an editor spelling.
	const lower = (
		expression: Expression,
		slot: "required" | "relevant" | "calculate" | "default_value" | "validate",
	) =>
		expressions.lower(expression, { entity: "field", uuid: fieldUuid, slot });
	const bindAttributes: Record<string, string> =
		field.lockedInHq && field.kind !== "hidden" ? { "vellum:lock": "all" } : {};
	const bindXPath: NonNullable<WireElementSpec<"bind">["xpath"]> = {
		"vellum:nodeset": nodePath.toWire("hashtag"),
		nodeset: nodePath.toWire(),
	};
	const bindType = fieldBindType(
		field,
		effectiveCaseTypes(doc),
		fieldCaseWriteViews(doc, fieldUuid),
	);
	if (bindType) bindAttributes.type = bindType;
	if (required) {
		// The editor's attribute for a required CONDITION is
		// `vellum:requiredCondition` (`Vellum/src/parser.js::parseBindElement`),
		// not `vellum:required` — Vellum never reads the latter, and an unread
		// `vellum:*` attribute survives into `rawBindAttributes` and accretes an
		// extra prefix on every editor save. The runtime semantics ride on the
		// real `required` attribute (JavaRosa builds its required condition from
		// it); the bare `requiredCondition` attribute Vellum itself writes is
		// deliberately NOT emitted — JavaRosa ignores it with an "unrecognized
		// attributes" parse warning, and Vellum reconstructs the condition from
		// `required` when it's absent.
		const value = lower(required, "required");
		bindXPath["vellum:requiredCondition"] = value;
		bindXPath.required = value;
	}
	// CommCare requires an answer to the question that names a case the form
	// creates. The stamp replaces an authored required condition, as HQ's
	// build merged it onto this bind (`xform.py::XFormCaseBlock.add_create_block`).
	// An app brought in from CommCare HQ reads its own stamp here back as no
	// condition, and its build stamped the same bind, so its first publish
	// changes nothing a worker meets.
	// A Hidden Value takes no `required`: HQ's form builder marks one
	// "Required is not allowed." on every save.
	if (caseScalarText.createNames.has(fieldUuid) && field.kind !== "hidden") {
		delete bindXPath["vellum:requiredCondition"];
		bindXPath.required = w.call("true");
	}

	// Validation (constraint + constraintMsg) is meaningful only on input
	// kinds. Structural (group/repeat/label) and computed (hidden) fields have
	// no user-editable value to check — silently skip the attributes so an
	// upstream misconfiguration can't leak a garbage bind. The validator flags
	// `validate` on non-input kinds as its own error.
	// The check stands beside the author's own validation, so the author's
	// message shows for either failure; with none the runtime shows its own.
	// An app brought in from CommCare HQ gains the check at its first
	// publish where its source has none, which the first-publish register
	// declares (`case-names-checked`).
	const scalarCheck =
		scalarGuard === undefined
			? w.call("true")
			: questionScalarCheck(scalarGuard);
	if (canValidate && validate) {
		const plan = planConstraintCollections(
			validate,
			fieldUuid,
			doc,
			nodePath,
			(n) => generatedNodes.constraintCount(fieldUuid, n),
		);
		const value = expressions.lower(
			plan.expression,
			{ entity: "field", uuid: fieldUuid, slot: "validate" },
			plan.overrides,
		);
		const constraint = checksScalar ? w.and(value, scalarCheck) : value;
		bindXPath["vellum:constraint"] = constraint;
		bindXPath.constraint = constraint;
		for (const calculation of plan.calculations) {
			dataElements.push(el(calculation.name, {}));
			binds.push(
				xel(
					"bind",
					{
						attributes: { type: "xsd:int" },
						xpath: {
							nodeset: calculation.path.toWire(),
							relevant: constraintCountRelevant(nodePath),
							calculate: lower(calculation.expression, "validate"),
						},
					},
					context,
				),
			);
		}
	} else if (checksScalar) {
		bindXPath.constraint = scalarCheck;
	}

	// Standard messages use an itext reference. Protected messages compose
	// literal pieces and typed values in the raw expression: Core's alert
	// filler otherwise substitutes `${n}` in literal or referenced data. A
	// never-relevant label owner below retains the original itext/media in
	// HQ and Vellum even though the real question carries no alert. The gate uses the
	// same predicate `addItext` uses to register the entry, so the attribute
	// emits IFF an entry exists to back it. Media-OFF (no manifest) with only
	// media set produces no entry — the gate skips the attribute in lockstep
	// (a `jr:constraintMsg` ref against a non-registered entry is parse-fatal
	// at JavaRosa install).
	if (hasValidationMessage) {
		bindXPath["jr:constraintMsg"] =
			validationMessage.protectedConstraint ??
			w.call("jr:itext", [w.str(textId("constraintMsg"))]);
	}

	if (relevant) {
		const value = lower(relevant, "relevant");
		bindXPath["vellum:relevant"] = value;
		bindXPath.relevant = value;
	}
	if (calculate) {
		const value = lower(calculate, "calculate");
		bindXPath["vellum:calculate"] = value;
		bindXPath.calculate = value;
	}

	// Setvalue for `default_value`. Inside a repeat group we fire on `jr-insert`
	// so each new iteration gets the default; outside, the one-shot
	// `xforms-ready` event is correct (Vellum chooses the same events). Every
	// form read prints relative to this question as `current()/...`, with no
	// `vellum:value`: HQ's form builder refuses a `#form/` reference in a
	// default and reads an absolute `/data/` path back as one.
	//
	// A preload of an app brought in from CommCare HQ is this default, a read
	// of the form's case, and its first publish stores no `case_preload`
	// (`case-settings-respelled`). Where a later load-time value reads the
	// question, the app is refused when it is read: the default runs at the
	// question's place, which that value may not see as HQ's preload did.
	if (defaultValue) {
		setvalues.push(
			xel(
				"setvalue",
				{
					attributes: { event: insideRepeat ? "jr-insert" : "xforms-ready" },
					xpath: {
						"vellum:ref": nodePath.toWire("hashtag"),
						ref: nodePath.toWire(),
						value:
							bindType === "xsd:dateTime"
								? expressions.startingDatetime(defaultValue, {
										entity: "field",
										uuid: fieldUuid,
										slot: "default_value",
									})
								: lower(defaultValue, "default_value"),
					},
				},
				context,
			),
		);
	}

	// Record this leaf bind's slot so a container can rewrite it IN PLACE after
	// recursion — same reasoning as `dataSlot`: a descendant repeat may append
	// a generated sibling's bind to this same array, so a blind `pop()` would
	// remove the wrong entry.
	const bindSlot = binds.length;
	binds.push(
		xel(
			"bind",
			{
				attributes: bindAttributes,
				xpath: bindXPath,
			},
			context,
		),
	);

	// A capture whose link a basic action saves carries a second node beside
	// it, holding the address of the submitted file. The capture question
	// answers with a server-minted file name; the case property wants
	// somewhere that file can be opened, and the two are different values.
	// A Save to Case row builds the same address over the capture itself and
	// needs no node (`caseOps.ts`).
	//
	// The node is a sibling rather than a hoisted form-root node so that a
	// capture inside a repeat produces one address per iteration, landing in
	// the same child-create block as the capture. It carries no body
	// control: nobody answers it.
	//
	// `captureUrlNodePath` reads the form's plan of generated nodes, which
	// `casePlacementPlan.ts` reads too to name this exact node as the
	// action's question path, so the two halves of the write agree.
	const holds = (purpose: "url" | "datetime") =>
		generatedNodes.nodes.some(
			(node) => node.purpose === purpose && node.owner === fieldUuid,
		);
	if (
		attachmentTarget !== undefined &&
		isCaptureField(field) &&
		holds("url") &&
		caseScalarText.siblings.has(
			captureUrlNodePath(generatedNodes, fieldUuid, nodePath).toXPath(),
		)
	) {
		const urlPath = captureUrlNodePath(generatedNodes, fieldUuid, nodePath);
		dataElements.push(el(generatedNodes.url(fieldUuid), {}));
		binds.push(
			xel(
				"bind",
				{
					attributes: { type: "xsd:string" },
					xpath: {
						nodeset: urlPath.toWire(),
						calculate: captureUrlCalculate(nodePath, attachmentTarget),
						relevant: w.gt(w.call("count", [nodePath.toWire()]), w.num(0)),
					},
				},
				context,
			),
		);
	}

	// A date and time a case change reads as text, or that a trimmed sibling
	// trims, takes its text from a sibling of its own. An app made in CommCare
	// HQ that saves such a question straight to a case is refused when it is
	// read; one holding the sibling in the spelling Nova wrote before
	// `datetimeCaseValue` was CommCare HQ's is written in today's spelling at
	// its first publish (`date-and-time-saved-as-hq-stores-it`).
	const trimmedSibling = caseScalarText.trimmed.has(fieldUuid);
	const datetimeSibling =
		holds("datetime") &&
		(trimmedSibling ||
			caseScalarText.siblings.has(
				datetimeCaseValuePath(generatedNodes, fieldUuid, nodePath).toXPath(),
			));
	if (datetimeSibling) {
		dataElements.push(el(generatedNodes.datetime(fieldUuid), {}));
		binds.push(
			xel(
				"bind",
				{
					attributes: { type: "xsd:string" },
					xpath: {
						nodeset: datetimeCaseValuePath(
							generatedNodes,
							fieldUuid,
							nodePath,
						).toWire(),
						calculate: questionDatetimeCaseValue(
							fieldUuid,
							nodePath,
							expressions.context({
								entity: "field",
								uuid: fieldUuid,
								slot: "relevant",
							}),
						),
						relevant: w.gt(w.call("count", [nodePath.toWire()]), w.num(0)),
					},
				},
				context,
			),
		);
	}

	// Core trims submitted case names and external ids. HQ's SQL case
	// processor preserves their submitted text, so the form sends the same
	// trimmed value to both. HQ's build binds an action's path as it stands.
	// Both export paths name the sibling that performs the trim. A datetime
	// answer is trimmed from its text value. The sibling leaves with its
	// question, so a skipped question leaves the case's value alone. An app
	// brought in from CommCare HQ gains the sibling at its first publish,
	// which the first-publish register declares (`case-names-checked`).
	if (trimmedSibling) {
		const valuePath = datetimeSibling
			? datetimeCaseValuePath(generatedNodes, fieldUuid, nodePath)
			: nodePath;
		dataElements.push(el(generatedNodes.trimmed(fieldUuid), {}));
		binds.push(
			xel(
				"bind",
				{
					xpath: {
						nodeset: trimmedValuePath(
							generatedNodes,
							fieldUuid,
							nodePath,
						).toWire(),
						calculate: caseScalarTextValueCalculation(valuePath.toWire()),
						relevant: w.gt(w.call("count", [nodePath.toWire()]), w.num(0)),
					},
				},
				context,
			),
		);
	}

	// Options (select kinds).
	//
	// itext ids are keyed by the option's stable array INDEX, not its `value` —
	// textId(`opt${index}-label`). Two options may legally share a `value`
	// (the domain's `selectOptionSchema` is `{ value, label }` with no
	// uniqueness constraint), but a value-keyed itext id would then collapse
	// both onto one id. CommCare's XForm parser hard-rejects a duplicate itext
	// id (`commcare-core/.../xform/parse/XFormParser.java::verifyTextMappings`,
	// reached from `parseItem`'s label-ref check), while it accepts two
	// `<item>`s sharing a `<value>` with no objection
	// (`XFormParser.java::parseItem` adds each `SelectChoice` with no
	// value-uniqueness check). So the collision lived purely in the itext
	// layer; an index key makes the id unique by construction. The `<item>`
	// emission below uses the identical scheme so no `<label ref>` dangles.
	// A lookup-backed select emits one <itemset> instead of inline <item>s,
	// so it has no option itext entries.
	const options = lookupSource !== undefined ? undefined : readOptions(field);
	if (options && options.length > 0) {
		options.forEach((opt, index) => {
			// Force-register every option's `-label` entry: each `<item>`
			// below emits an unconditional `<label ref="jr:itext(…-opt{i}-label)">`,
			// so the body-ref-iff-entry invariant forbids skipping the
			// registration even for an empty option label — a dangling ref
			// is parse-fatal in `verifyTextMappings`.
			itext(
				textId(`opt${index}-label`),
				opt.label,
				opt.media,
				true,
				false,
				!labelShowsAsTyped(textForm, opt),
				opt.extended_text === undefined
					? []
					: [
							{
								form: "extended_text",
								ref: {
									entity: "field",
									uuid: fieldUuid,
									slot: "option_extended_text",
									member: { optionUuid: opt.uuid },
								},
							},
						],
			);
		});
	}

	// Body element (varies by kind).
	if (field.kind === "hidden") {
		return; // no body; data + bind only
	}

	if (isContainer(field)) {
		buildContainer(
			doc,
			field,
			fieldUuid,
			nodePath,
			textId,
			hasLabel,
			relevant,
			insideRepeat,
			dataSlot,
			bindSlot,
			dataElements,
			binds,
			setvalues,
			bodyElements,
			itext,
			context,
			expressions,
			assets,
			lookupSelects,
			attachmentTarget,
			generatedNodes,
			caseScalarText,
			textForm,
			controls,
		);
		return;
	}

	// Leaf controls — every one carries a `<label>` referencing the field's
	// itext id, plus an optional `<hint>` and `<help>` (each emitted when its
	// text or media slot is present). The control element + any kind-specific
	// attributes are decided by `buildLeafControl`.
	const caseSource = fieldTakesCaseChoices(field)
		? field.optionsSource
		: undefined;
	let caseItemset: Element | undefined;
	if (caseSource) {
		const nodeset =
			caseSource.kind === "available-cases"
				? availableCasesNodeset(caseSource)
				: caseOptionsNodeset(
						caseSource,
						expressions.context({
							entity: "field",
							uuid: fieldUuid,
							slot: "lookup_options_source",
						}),
						{
							formFields: lookupSelects?.filterFieldPaths(nodePath),
							formCaseProperty: lookupSelects?.formCaseProperty,
							userPropertySlugs: userPropertySlugsByUuid(doc),
							...(lookupSelects?.naming && {
								lookup: {
									naming: lookupSelects.naming,
									instanceScope: "xform" as const,
								},
							}),
						},
						expressions.projection,
					);
		caseItemset = xel("itemset", { xpath: { nodeset } }, context, [
			xel(
				"label",
				{
					xpath: {
						ref: w.context([
							casePropertyStep(caseSource.labelProperty ?? "case_name"),
						]),
					},
				},
				context,
			),
			xel("value", { xpath: { ref: w.context([w.attr("case_id")]) } }, context),
			...(caseSource.sortProperty === undefined
				? []
				: [
						xel(
							"sort",
							{
								xpath: {
									ref: w.context([casePropertyStep(caseSource.sortProperty)]),
								},
							},
							context,
						),
					]),
		]);
	}
	if (
		(field.kind === "single_select" || field.kind === "multi_select") &&
		field.optionsSource.kind === "query"
	) {
		const paths = queriedChoicePaths(
			field.optionsSource,
			fieldUuid,
			expressions.lower,
		);
		caseItemset = xel("itemset", { xpath: { nodeset: paths.rows } }, context, [
			xel("label", { xpath: { ref: paths.label } }, context),
			xel("value", { xpath: { ref: paths.value } }, context),
			...(paths.sort
				? [xel("sort", { xpath: { ref: paths.sort } }, context)]
				: []),
		]);
	}
	const itemset =
		caseItemset ??
		(lookupSource !== undefined && lookupSelects !== undefined
			? buildLookupItemset(
					lookupSource,
					lookupSelects,
					nodePath,
					context,
					expressions,
					fieldUuid,
				)
			: undefined);
	bodyElements.push(
		buildLeafControl(
			field,
			nodePath,
			textId,
			hasLabel,
			hasHint,
			hasHelp,
			hasValidationMessage &&
				validationMessage.protectedConstraint === undefined,
			context,
			fieldAppearance(field, doc.fields),
			itemset,
		),
	);
	if (validationMessage.protectedConstraint !== undefined) {
		const name = generatedNodes.constraintMessage(fieldUuid);
		const path = parentPath.child(name).toWire();
		dataElements.push(el(name, {}));
		binds.push(
			xel(
				"bind",
				{
					attributes: { type: "xsd:string" },
					xpath: {
						nodeset: path,
						relevant: w.call("false"),
						readonly: w.call("true"),
					},
				},
				context,
			),
		);
		bodyElements.push(
			xel("input", { xpath: { ref: path } }, context, [
				xel(
					"label",
					{
						xpath: {
							ref: w.call("jr:itext", [w.str(textId("constraintMsg"))]),
						},
					},
					context,
				),
			]),
		);
	}
}

/**
 * Everything the itemset path needs from one emission run: the validated
 * lookup naming plus the form-wide field-path bindings for filter
 * references. Built once per form in `buildXForm`, only on the local-CCZ
 * path.
 */
interface LookupSelectEmissionKit {
	readonly naming: LookupWireNaming | undefined;
	readonly userPropertySlugs: ReadonlyMap<Uuid, string>;
	readonly formCaseProperty: (caseType: string, property: string) => WireExpr;
	readonly filterFieldPaths: (
		questionPath: FormPath,
	) => ReadonlyMap<Uuid, WireExpr>;
}

/** The kit exists exactly when naming does; the field-location walk is
 *  deferred and cached so carrier-free forms never pay for it. */
function deriveLookupSelectKit(
	doc: BlueprintDoc,
	formUuid: Uuid,
	naming: LookupWireNaming | undefined,
	caseTypeHops: ReadonlyMap<string, readonly string[]>,
	selectedCaseId: WireExpr | undefined,
	moduleCaseType: string | undefined,
): LookupSelectEmissionKit {
	let fieldLocations: ReadonlyMap<Uuid, FieldLocation> | undefined;
	return {
		naming,
		userPropertySlugs: userPropertySlugsByUuid(doc),
		formCaseProperty: formCasePropertyRead({
			formType: doc.forms[formUuid].type,
			caseTypeHops,
			moduleCaseType,
			...(selectedCaseId === undefined ? {} : { selectedCaseId }),
		}),
		filterFieldPaths: (questionPath) => {
			fieldLocations ??= collectFieldLocations(doc, formUuid);
			return bindLookupFilterFieldPaths(fieldLocations, questionPath);
		},
	};
}

/**
 * Build the `<itemset>` for a lookup-backed select and register its
 * instance requirements.
 *
 * The nodeset iterates the embedded fixture's rows; `<label ref>` and
 * `<value ref>` name the label/value columns' current wire names as
 * row-relative steps. The filter predicate evaluates with the fixture row
 * as context and `current()` bound to the question node, so form answers
 * correlate through the shared field-path bindings; no case context exists
 * on the search screen, so the case anchor is unaddressable and any case
 * read (already validator-rejected) throws rather than emitting garbage.
 */
function buildLookupItemset(
	source: LookupOptionsSource,
	lookupSelects: LookupSelectEmissionKit,
	nodePath: FormPath,
	context: WireElementContext,
	expressions: FormExpressionEmission,
	fieldUuid: Uuid,
): Element {
	if (!lookupSelects.naming)
		throw new Error("Lookup choices need a wire naming catalog.");
	const table = lookupSelects.naming.tableFor(source.tableId);
	return xel(
		"itemset",
		{
			xpath: {
				nodeset: lookupOptionsNodeset(source, {
					target: "xform",
					types: expressions.context({
						entity: "field",
						uuid: fieldUuid,
						slot: "lookup_options_source",
					}),
					naming: lookupSelects.naming,
					instanceScope: "xform",
					form: expressions.projection,
					bindings: {
						formFields: lookupSelects.filterFieldPaths(nodePath),
						userPropertySlugs: lookupSelects.userPropertySlugs,
					},
				}),
			},
		},
		context,
		[
			xel(
				"label",
				{
					xpath: {
						ref: w.context(lookupReadSteps(table, source.labelColumnId)),
					},
				},
				context,
			),
			xel(
				"value",
				{
					xpath: {
						ref: w.context(lookupReadSteps(table, source.valueColumnId)),
					},
				},
				context,
			),
			// Core orders the choices by this row-relative read's text
			// (`ItemsetBinding.sortChoices`); HQ's form builder keeps it after the
			// value (Vellum `itemset.js::writeCustomXML`).
			...(source.sortColumnId === undefined
				? []
				: [
						xel(
							"sort",
							{
								xpath: {
									ref: w.context(lookupReadSteps(table, source.sortColumnId)),
								},
							},
							context,
						),
					]),
		],
	);
}

/**
 * Build the `<h:body>` control for a non-container, non-hidden leaf field. All
 * leaf kinds share the `<label>` + optional `<hint>` itext-reference shape
 * (the `<label>` left out when the label is blank in every language and has
 * no media, as HQ's form builder leaves it); they differ only in the wrapping
 * control element and its attributes:
 *
 *   - select kinds → `<select1>` / `<select>` with one `<item>` per option;
 *   - label kind   → `<trigger>`;
 *   - secret kind  → `<secret>`;
 *   - capture kinds → `<upload mediatype="...">`;
 *   - everything else (text/int/date/...) → `<input>`.
 *
 * Every control's `appearance` is `appearance.ts::fieldAppearance`'s, the one
 * writer of the attribute (`minimal` on a label, `signature` on a signature,
 * `numeric` on a Text question with a number keypad), so no branch here holds
 * a token of its own.
 */
function buildLeafControl(
	field: Field,
	nodePath: FormPath,
	textId: (suffix: string) => string,
	hasLabel: boolean,
	hasHint: boolean,
	hasHelp: boolean,
	hasValidationMessage: boolean,
	context: WireElementContext,
	appearance: string | undefined,
	itemset?: Element,
): Element {
	// The shared head of every control: the label reference, then the optional
	// hint and help references (in XForm body order: label → hint → help). A
	// ref emits only when its itext entry was registered (text or media
	// present), so no `<label>`/`<hint>`/`<help>` ever dangles against a
	// missing entry.
	const head: Element[] = [];
	if (hasLabel)
		head.push(
			xel(
				"label",
				{ xpath: { ref: w.call("jr:itext", [w.str(textId("label"))]) } },
				context,
			),
		);
	if (hasHint)
		head.push(
			xel(
				"hint",
				{ xpath: { ref: w.call("jr:itext", [w.str(textId("hint"))]) } },
				context,
			),
		);
	if (hasHelp)
		head.push(
			xel(
				"help",
				{ xpath: { ref: w.call("jr:itext", [w.str(textId("help"))]) } },
				context,
			),
		);
	// Core fills output templates through the question's alert; its legacy
	// bind constraint-message fallback returns the unsubstituted template.
	// Both references use the same registered entry, including media gating.
	if (hasValidationMessage) {
		head.push(
			xel(
				"alert",
				{
					xpath: {
						ref: w.call("jr:itext", [w.str(textId("constraintMsg"))]),
					},
				},
				context,
			),
		);
	}
	const ref = nodePath.toWire();
	const attributes: Record<string, string> =
		appearance === undefined ? {} : { appearance };

	if (field.kind === "single_select" || field.kind === "multi_select") {
		const tag = field.kind === "single_select" ? "select1" : "select";
		// A lookup-backed select carries exactly one <itemset> and zero inline
		// <item>s (JavaRosa rejects a select mixing both). Otherwise each
		// `<item>`'s `<label ref>`
		// references the same per-INDEX itext id registered by the caller
		// (`-opt${index}-label`), so duplicate option values never collide. The
		// `<value>` emits `opt.value` verbatim — the serializer escapes it;
		// JavaRosa permits duplicate `<value>`s.
		if (itemset !== undefined) {
			return xel(tag, { attributes, xpath: { ref: ref } }, context, [
				...head,
				itemset,
			]);
		}
		const options = readOptions(field) ?? [];
		const items = options.map((opt, index) =>
			el("item", {}, [
				xel(
					"label",
					{
						xpath: {
							ref: w.call("jr:itext", [w.str(textId(`opt${index}-label`))]),
						},
					},
					context,
				),
				el("value", {}, [text(opt.value)]),
			]),
		);
		return xel(tag, { attributes, xpath: { ref: ref } }, context, [
			...head,
			...items,
		]);
	}

	if (field.kind === "label") {
		return xel("trigger", { attributes, xpath: { ref: ref } }, context, head);
	}

	if (field.kind === "secret") {
		return xel("secret", { attributes, xpath: { ref: ref } }, context, head);
	}

	if (isCaptureFieldKind(field.kind)) {
		// Both attribute values come from total tables keyed on the capture
		// kind, so an unmatched `mediatype` is unrepresentable rather than
		// merely unlikely — see `captureUpload.ts` for why the difference
		// matters (an unmatched value submits the literal string
		// `Not Supported by Web Entry` instead of failing).
		const uploadAttribs: Record<string, string> = {
			mediatype: UPLOAD_MEDIATYPE_BY_CAPTURE_KIND[field.kind],
			...attributes,
		};
		if (field.kind === "image" && field.maxDimension !== undefined)
			uploadAttribs["jr:imageDimensionScaledMax"] = `${field.maxDimension}px`;
		return xel(
			"upload",
			{ attributes: uploadAttribs, xpath: { ref } },
			context,
			head,
		);
	}

	// Remaining input kinds: text, int, decimal, date, time, datetime,
	// geopoint, barcode. They all render as `<input>`; their per-kind bind
	// `type` (XSD for the scalar kinds, a bare ODK type for geopoint/barcode)
	// is added by the caller from `bindType.ts::fieldBindType`.
	return xel("input", { attributes, xpath: { ref: ref } }, context, head);
}

/**
 * Build a `group` / `repeat` container: recurse through children, rewrite the
 * parent data element + bind to wrap them, and emit the `<h:body>` control.
 *
 * Extracted from `buildFieldParts` because the container path is the bulk of
 * the per-kind logic (three repeat modes, calculated count values, a query
 * repeat's two placements) and keeping it inline made the field walk
 * unreadable. A query repeat's authored children sit in its `item` row in
 * both placements; what the wrapper and the row hold besides them, and the
 * binds and setvalues that fill them, are `buildQueryRepeat`'s. The
 * slot-rewrite contract is preserved exactly: the data placeholder at
 * `dataSlot` and the bind placeholder at `bindSlot` are replaced in place
 * (never `pop()`-ed), because a descendant repeat may have appended
 * generated siblings after them.
 */
function buildContainer(
	doc: BlueprintDoc,
	field: Field,
	fieldUuid: Uuid,
	nodePath: FormPath,
	textId: (suffix: string) => string,
	hasLabel: boolean,
	relevant: Expression | undefined,
	insideRepeat: boolean,
	dataSlot: number,
	bindSlot: number,
	dataElements: Element[],
	binds: Element[],
	setvalues: Element[],
	bodyElements: Element[],
	addItext: AddItext,
	context: WireElementContext,
	expressions: FormExpressionEmission,
	assets: AssetManifest | undefined,
	lookupSelects: LookupSelectEmissionKit | undefined,
	attachmentTarget: CaptureUrlTarget | undefined,
	generatedNodes: GeneratedNodePlan,
	caseScalarText: FormCaseScalarText,
	textForm: Pick<Form, "plainText">,
	controls: Map<Uuid, readonly Element[]>,
): void {
	// Containers recurse through children, then rewrite the parent data element
	// to wrap them and swap the leaf bind for a container bind (relevant-only
	// when one was set).
	const childData: Element[] = [];
	const childBinds: Element[] = [];
	const childBody: Element[] = [];
	const childSetvalues: Element[] = [];
	const childInsideRepeat = field.kind === "repeat" ? true : insideRepeat;

	// A query repeat nests its children under an `item` row in both
	// placements, so rewriting `childParentPath` propagates `/item` into every
	// descendant's bind nodeset, body ref and setvalue ref. user_controlled and
	// count_bound repeats keep the flat `<id>...</id>` shape with no rewrite.
	const queryRepeat =
		field.kind === "repeat" && field.repeat_mode === "query_bound"
			? field
			: undefined;
	const childParentPath =
		queryRepeat === undefined ? nodePath : nodePath.queryBoundIteration();

	// A repeat's add captions are its own texts, registered before its
	// children's, where the form builder writes them: each question's label,
	// hint, help, validation message and then its captions, in question order
	// (`javaRosa/util.js::ITEXT_PROPERTIES`, `forEachItextItem`), so a save in
	// it keeps the texts' order.
	const captions: Element[] = [];
	if (field.kind === "repeat")
		for (const [slot, suffix, tag] of [
			["addFirstLabel", "add-empty-caption", "jr:addEmptyCaption"],
			["addLabel", "add-caption", "jr:addCaption"],
		] as const) {
			const id = textId(suffix);
			if (
				addItext(
					id,
					field[slot],
					field.retainedMedia?.[suffix],
					false,
					false,
					false,
				).registered
			) {
				captions.push(
					xel(
						tag,
						{ xpath: { ref: w.call("jr:itext", [w.str(id)]) } },
						context,
					),
				);
			}
		}

	for (const childUuid of expressions.form.fieldOrder.get(fieldUuid) ?? []) {
		const ownBody: Element[] = [];
		buildFieldParts(
			doc,
			childUuid,
			childParentPath,
			childData,
			childBinds,
			childSetvalues,
			ownBody,
			childInsideRepeat,
			addItext,
			context,
			expressions,
			assets,
			lookupSelects,
			attachmentTarget,
			generatedNodes,
			caseScalarText,
			textForm,
			controls,
		);
		if (ownBody.length > 0) controls.set(childUuid, ownBody);
	}

	const query =
		queryRepeat === undefined
			? undefined
			: buildQueryRepeat(
					doc,
					queryRepeat,
					nodePath,
					relevant,
					insideRepeat,
					childData,
					context,
					expressions,
					generatedNodes,
				);

	// Replace the container placeholder after assembling its children: a
	// group is `<id>...</id>`, a user_controlled or count_bound repeat
	// `<id jr:template="">...</id>`, and a query repeat what its placement
	// writes.
	if (query !== undefined) {
		dataElements[dataSlot] = query.data;
	} else {
		const containerAttribs: Record<string, string> =
			field.kind === "repeat" ? { "jr:template": "" } : {};
		dataElements[dataSlot] = el(field.id, containerAttribs, childData);
	}

	// Rewrite the leaf bind at its recorded slot, in place (`splice`, not
	// `pop`, so any synthetic bind a descendant appended after this slot is
	// kept). Containers don't carry validation / calculate / required on their
	// own node, so the leaf bind becomes a relevant-only container bind (when
	// `relevant` is set) or is dropped; a query repeat's slot takes its own
	// binds, its condition's among them. Child binds always append at the end
	// (order is irrelevant to JavaRosa).
	if (query !== undefined) {
		const queryBinds = [...query.binds];
		if (field.lockedInHq) {
			const original = binds[bindSlot];
			const bind = queryBinds.find(
				(element) => element.attribs.nodeset === original.attribs.nodeset,
			);
			if (bind) bind.attribs["vellum:lock"] = "all";
			else queryBinds.unshift(original);
		}
		binds.splice(bindSlot, 1, ...queryBinds);
	} else if (relevant) {
		const value = expressions.lower(relevant, {
			entity: "field",
			uuid: fieldUuid,
			slot: "relevant",
		});
		binds[bindSlot] = xel(
			"bind",
			{
				xpath: {
					"vellum:nodeset": nodePath.toWire("hashtag"),
					nodeset: nodePath.toWire(),
					relevant: value,
					"vellum:relevant": value,
				},
			},
			context,
		);
		if (field.lockedInHq) binds[bindSlot].attribs["vellum:lock"] = "all";
	} else if (!field.lockedInHq) {
		binds.splice(bindSlot, 1);
	}
	binds.push(...childBinds);

	// `<label>` is gated on the exact result of localized itext registration.
	// Container kinds (`group`, `repeat`) carry optional label text; a target-only
	// value is enough to register the shared id and must therefore emit the body
	// ref even when the canonical source template is empty. Emitting an
	// unconditional `<label ref="jr:itext('${id}-label')"/>` would dangle
	// against a missing entry (`XFORM_MISSING_ITEXT`), and registering an entry
	// without a ref would orphan it. All languages and media empty → no element,
	// matching CommCare's transparent-container behavior.
	const labelEl = hasLabel
		? xel(
				"label",
				{ xpath: { ref: w.call("jr:itext", [w.str(textId("label"))]) } },
				context,
			)
		: undefined;

	if (field.kind === "repeat") {
		bodyElements.push(
			buildRepeatBody(
				field,
				nodePath,
				labelEl,
				[...captions, ...childBody],
				binds,
				dataElements,
				context,
				expressions,
				generatedNodes,
				query,
			),
		);
		// Core executes setvalues in document order: establish this row identity
		// before a nested repeat reads it to seed its own query.
		setvalues.push(...(query?.setvalues ?? []), ...childSetvalues);
		return;
	}

	setvalues.push(...childSetvalues);
	// Group body: `<group ref>` wrapping the children. `appearance="field-list"`
	// is a CommCare semantic that drives single-page rendering of the group's
	// children (Vellum's `tests/static/all_question_types.xml` field-list
	// group is the fixture; HQ's `xform.py::_infer_vellum_type` reads the
	// attribute as `FieldList`). A SECTION is ALWAYS a field-list: that is
	// what a section is on the wire, titled or not. A group is one exactly
	// when it holds `fieldList`, and a label does not decide it: an unlabelled
	// group holding the flag is an unlabelled Question List, and a labelled
	// group without it is a plain group whose questions show one per screen.
	// An untitled section or field-list group emits the group with no
	// `<label>`, legal on every runtime. The validator refuses a repeat
	// workers add entries to inside either (`FORM_SECTION_USER_REPEAT`,
	// `FIELD_LIST_USER_REPEAT`), so this gate stays total. The token is
	// `appearance.ts::fieldAppearance`'s, the one writer of the attribute.
	const groupAppearance = fieldAppearance(field);
	const groupAttribs: Record<string, string> =
		groupAppearance === undefined ? {} : { appearance: groupAppearance };
	const groupChildren: Element[] = labelEl
		? [labelEl, ...childBody]
		: childBody;
	bodyElements.push(
		xel(
			"group",
			{ attributes: groupAttribs, xpath: { ref: nodePath.toWire() } },
			context,
			groupChildren,
		),
	);
}

/** Each field's place in the form's screen walk, a group before its fields. */
function screenRanks(doc: BlueprintDoc, form: Uuid): ReadonlyMap<Uuid, number> {
	const ranks = new Map<Uuid, number>();
	const visit = (parent: Uuid): void => {
		for (const uuid of orderedFieldUuids(doc, parent)) {
			ranks.set(uuid, ranks.size);
			visit(uuid);
		}
	};
	visit(form);
	return ranks;
}

/**
 * A language's texts in the order the form designer writes them: each
 * question's texts in the order its question stands on screen, walking the
 * form's groups as the designer walks its question tree
 * (`javaRosa/util.js::forEachItextItem`), whatever group holds the answer.
 * Texts no field registered keep their place among the rest.
 */
function orderedItext(
	entries: readonly Element[],
	owners: ReadonlyMap<Element, Uuid | undefined>,
	ranks: ReadonlyMap<Uuid, number>,
): Element[] {
	let last = -1;
	const keyed = entries.map((entry, index) => {
		const owner = owners.get(entry);
		const rank = owner === undefined ? undefined : ranks.get(owner);
		if (rank !== undefined) last = rank;
		return { entry, rank: rank ?? last, index };
	});
	return keyed
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.map(({ entry }) => entry);
}

/** Controls are emitted against their submitted paths. Nest the visible ones
 * in the order a worker sees them, including a repeat's actual row control. */
function orderedControls(
	doc: BlueprintDoc,
	parent: Uuid,
	controls: ReadonlyMap<Uuid, readonly Element[]>,
): Element[] {
	const children: Element[] = [];
	for (const uuid of orderedFieldUuids(doc, parent)) {
		// A field's own control comes first; a protected validation
		// message's carrier follows it directly.
		const [element, ...following] = controls.get(uuid) ?? [];
		if (element === undefined) continue;
		const field = doc.fields[uuid];
		if (isContainer(field)) {
			const holder =
				field.kind === "repeat"
					? findOne((node) => node.name === "repeat", element.children, true)
					: element;
			if (!holder)
				throw new Error(`The repeat ${field.id} has no row control.`);
			appendChildren(holder, orderedControls(doc, uuid, controls));
		}
		children.push(element, ...following);
	}
	return children;
}

/** What one query repeat writes besides its authored children. */
export interface QueryRepeatEmission {
	/** The wrapper `r`, holding the `item` row with the children in it. */
	readonly data: Element;
	/** The repeat's own binds, in data-tree order, its condition's among them. */
	readonly binds: readonly Element[];
	/** The setvalues that fill its nodes: model iteration's four, or the
	 *  count placement's row id and index at `jr-insert`. */
	readonly setvalues: readonly Element[];
	/** The node `jr:count` names. */
	readonly countPath: FormPath;
	/** Whether the body wraps the repeat's group in `<group ref="r">`. */
	readonly wrapperGroup: boolean;
}

export type QueryBoundRepeat = Extract<Field, { repeat_mode: "query_bound" }>;

/** A query repeat's ids, `join(' ', query)`: the value of model iteration's
 *  `@ids` setvalue and of the count placement's ids node. */
export function queryIdsValue(query: WireExpr): WireExpr {
	return w.call("join", [w.str(" "), query]);
}

/**
 * The trees of a count-placement query repeat its node names alone decide:
 * the count node's calculate `count-selected(../<ids>)`, the position node's
 * `count(../item)`, and the row guard `position() < ../<count>`, each read
 * from the node it is written on. The reader of CommCare HQ's forms rebuilds
 * them to recognize the placement.
 */
export function countPlacementTrees(names: {
	readonly ids: string;
	readonly count: string;
}): {
	readonly count: WireExpr;
	readonly position: WireExpr;
	readonly guard: WireExpr;
} {
	return {
		count: w.call("count-selected", [
			w.context([w.parent(), w.step(names.ids)]),
		]),
		position: w.call("count", [w.context([w.parent(), w.step("item")])]),
		guard: w.lt(
			w.call("position"),
			w.context([w.parent(), w.step(names.count)]),
		),
	};
}

/**
 * Build a query repeat's wrapper, binds and setvalues in its effective
 * placement (`lib/domain/queryRepeatPlacement.ts`). Both placements keep the
 * wrapper `r` and its `item` rows, so no authored answer path moves between
 * them; only the nodes Nova generates differ. Every name comes from the
 * form's plan of generated nodes, which reserves the count placement's five
 * names whatever the placement.
 *
 * **Model iteration**, the shape HQ's form builder writes
 * (`Vellum/src/modeliteration.js`):
 *
 *   <r ids="" count="" current_index="" vellum:role="Repeat">
 *     <item id="" index="" jr:template="">…</item>
 *   </r>
 *
 * `getBindList` puts `@current_index = count(<absolute row path>)` first and
 * writes no bind on `@count`; the condition binds the row, the Repeat mug's
 * own path (`getPathName`). `setvalueData` lists four setvalues in document
 * order: `@ids` and `@count` at `xforms-ready`, the row's `@index` and `@id`
 * at `jr-insert`, every event `jr-insert` when the repeat sits in a repeat.
 * Core fires `jr-insert` before any calculate
 * (`FormDef.java::createNewRepeat`), so a row's `@index` reads
 * `@current_index` before the new row is counted: 0 for the first. The
 * absolute count is right because a model-iteration repeat is never nested.
 *
 * **The count placement**, whose rows follow the query during entry:
 *
 *   <r>
 *     <nova_query_ids_r/> <nova_query_count_r/> [<nova_query_position_r/>]
 *     <item jr:template=""> <nova_query_id_r/> <nova_query_index_r/> …</item>
 *   </r>
 *
 * The ids node holds the query, a child of the wrapper as `@ids` is, so a
 * relative read prints as in model iteration and the query runs once per
 * change. Each row's index is its 0-based place, stored when the row is
 * made, and its id is the result's member at that place, blank past the end
 * (`countPlacementRow.ts`). A row past the end is not relevant: hidden, and
 * left out of the submission with the case blocks inside it
 * (`FormDef.isRepeatRelevant`). The position node is written only while an
 * expression reads it. No generated bind carries `vellum:calculate`, and
 * each carries `vellum:nodeset`.
 */
export function buildQueryRepeat(
	doc: BlueprintDoc,
	field: QueryBoundRepeat,
	nodePath: FormPath,
	relevant: Expression | undefined,
	insideRepeat: boolean,
	childData: Element[],
	context: WireElementContext,
	expressions: FormExpressionEmission,
	generatedNodes: GeneratedNodePlan,
): QueryRepeatEmission {
	const rowPath = nodePath.queryBoundIteration();
	const idsQuery = field.data_source.ids_query;
	if (idsQuery === undefined)
		throw new Error(`Repeat ${field.id} has no row query.`);
	const idsValue = queryIdsValue(
		expressions.lower(idsQuery, {
			entity: "field",
			uuid: field.uuid,
			slot: "ids_query",
		}),
	);
	// The repeat's condition evaluates at its row in both placements
	// (`slotContext`), so it prints relative to the row.
	const condition =
		relevant === undefined
			? undefined
			: expressions.lower(relevant, {
					entity: "field",
					uuid: field.uuid,
					slot: "relevant",
				});
	const rowConditionBind = (value: WireExpr): Element =>
		xel(
			"bind",
			{
				xpath: {
					"vellum:nodeset": rowPath.toWire("hashtag"),
					nodeset: rowPath.toWire(),
					relevant: value,
					"vellum:relevant": value,
				},
			},
			context,
		);

	if (effectiveQueryRepeatPlacement(expressions.form, field.uuid) === "count") {
		const reads = queryRepeatNodeReads(doc, expressions.form.formUuid);
		const idsName = generatedNodes.queryIds(field.uuid);
		const countName = generatedNodes.queryCount(field.uuid);
		const positionName = reads.positions.has(field.uuid)
			? generatedNodes.queryPosition(field.uuid)
			: undefined;
		const idName = generatedNodes.queryId(field.uuid);
		const indexName = generatedNodes.queryIndex(field.uuid);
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
		// A row past the end of the current result is not relevant. The row's
		// own place is read as `position()`, with no argument: Core counts every
		// path an expression names as a trigger of its target
		// (`XPathConditional.java::getExprsTriggersAccumulator`), so
		// `position(.)` in the row's condition names the row itself and its
		// parse refuses the form as cyclical (`XFormParser.java::
		// checkDependencyCycles`). With no argument Core reads the 0-based
		// multiplicity of the row the condition evaluates at
		// (`XPathPositionFunc.java::evalBody`) and names no trigger; a new row's
		// condition still runs when the row is made (`FormDef.java::
		// createNewRepeat`, `initTriggerablesRootedBy`).
		const trees = countPlacementTrees({ ids: idsName, count: countName });
		const guard = trees.guard;
		const binds: Element[] = [
			generatedBind(nodePath.child(idsName), idsValue),
			generatedBind(nodePath.child(countName), trees.count, "xsd:int"),
		];
		if (positionName !== undefined)
			binds.push(generatedBind(nodePath.child(positionName), trees.position));
		binds.push(
			rowConditionBind(
				condition === undefined ? guard : w.and(condition, guard),
			),
		);
		const row = countPlacementRowPieces(
			rowPath,
			{ ids: idsName, count: countName, id: idName, index: indexName },
			context,
		);
		binds.push(...row.binds);
		return {
			data: el(field.id, {}, [
				el(idsName, {}),
				el(countName, {}),
				...(positionName === undefined ? [] : [el(positionName, {})]),
				el("item", { "jr:template": "" }, [
					el(idName, {}),
					el(indexName, {}),
					...childData,
				]),
			]),
			binds,
			setvalues: row.setvalues,
			countPath: nodePath.child(countName),
			wrapperGroup: true,
		};
	}

	const parts = modelIterationParts(nodePath, insideRepeat);
	// `getBindList` writes this bind first, its count absolute.
	const binds: Element[] = [
		xel(
			"bind",
			{
				xpath: {
					nodeset: parts.currentIndex.path.toWire(),
					calculate: parts.currentIndex.calculate,
				},
			},
			context,
		),
	];
	if (condition !== undefined) binds.push(rowConditionBind(condition));
	const setvalue = (
		event: "jr-insert" | "xforms-ready",
		ref: FormPath,
		value: WireExpr,
	): Element =>
		xel(
			"setvalue",
			{ attributes: { event }, xpath: { ref: ref.toWire(), value } },
			context,
		);
	return {
		data: el(
			field.id,
			{
				ids: "",
				count: "",
				current_index: "",
				"vellum:role": "Repeat",
			},
			[el("item", { id: "", index: "", "jr:template": "" }, childData)],
		),
		binds,
		setvalues: [
			setvalue(parts.ids.event, parts.ids.path, idsValue),
			...parts.fixed.map((part) => setvalue(part.event, part.path, part.value)),
		],
		countPath: parts.countPath,
		wrapperGroup: false,
	};
}

/** One setvalue of a model-iteration repeat: its event, the node it sets and its value. */
export interface ModelIterationSetvalue {
	readonly event: "jr-insert" | "xforms-ready";
	readonly path: FormPath;
	readonly value: WireExpr;
}

/**
 * The parts of a model-iteration repeat whose trees its wrapper's path alone
 * decides, as Vellum writes them (`modeliteration.js::getSetValues`): the
 * `@current_index` bind's calculate, the event and path of the `@ids`
 * setvalue (whose value is the query's), and the three setvalues after it,
 * `@count` at the wrapper's event and the row's `@index` and `@id` at
 * `jr-insert`, in `setvalueData`'s order, which `inDataTreeOrder`'s stable
 * sort keeps. The reader of a form made in CommCare HQ rebuilds them to
 * recognize a model-iteration repeat.
 */
export function modelIterationParts(
	nodePath: FormPath,
	insideRepeat: boolean,
): {
	readonly currentIndex: {
		readonly path: FormPath;
		readonly calculate: WireExpr;
	};
	readonly ids: {
		readonly event: "jr-insert" | "xforms-ready";
		readonly path: FormPath;
	};
	readonly fixed: readonly ModelIterationSetvalue[];
	readonly countPath: FormPath;
} {
	const rowPath = nodePath.queryBoundIteration();
	const idsPath = nodePath.attr("ids");
	const countPath = nodePath.attr("count");
	const currentIndexPath = nodePath.attr("current_index");
	const wrapperEvent = insideRepeat ? "jr-insert" : "xforms-ready";
	return {
		currentIndex: {
			path: currentIndexPath,
			calculate: w.call("count", [rowPath.toWire()]),
		},
		ids: { event: wrapperEvent, path: idsPath },
		fixed: [
			{
				event: wrapperEvent,
				path: countPath,
				value: w.call("count-selected", [idsPath.toWire()]),
			},
			{
				event: "jr-insert",
				path: rowPath.attr("index"),
				value: w.call("int", [currentIndexPath.toWire()]),
			},
			{
				event: "jr-insert",
				path: rowPath.attr("id"),
				value: w.call("selected-at", [
					idsPath.toWire(),
					w.context([w.parent(), w.attr("index")]),
				]),
			},
		],
		countPath,
	};
}

/**
 * Build the `<group><repeat>...</repeat></group>` body for a repeat container,
 * dispatching the three `repeat_mode` wire shapes. The surrounding `<group>`
 * wrapper + optional label is mode-invariant; the `<repeat>` attributes vary:
 *
 *   user_controlled: bare `<repeat nodeset="${nodePath}">` — runtime adds /
 *     removes instances via UI; no jr:count, no setvalues.
 *
 *   count_bound: `<repeat nodeset="${nodePath}" jr:count="..."
 *     jr:noAddRemove="true()">`. `jr:count` names an int question, an integer
 *     single select or an int-calculated Hidden Value directly
 *     (`directRepeatCountReference`); every other count names the sibling
 *     `nova_count_<repeat>` with an `xsd:int` calculate. Core rereads it
 *     during entry. Counts grow rows but never delete them.
 *
 *   query_bound: `<repeat nodeset="${nodePath}/item" jr:count="<count node>"
 *     jr:noAddRemove="true()">` with `vellum:nodeset` and `vellum:jr__count`
 *     beside them, as the form builder writes them through
 *     `util.writeHashtags`. The count node is model iteration's `@count`, or
 *     the count placement's `nova_query_count_<repeat>`, whose repeat group
 *     sits in `<group ref="${nodePath}">`: a group with no label, appearance
 *     or bind, which the form builder reads as a plain Group holding the
 *     Repeat `item` and no runtime draws. The wrapper data, binds and
 *     setvalues are `buildQueryRepeat`'s.
 */
export function buildRepeatBody(
	field: Field & { kind: "repeat" },
	nodePath: FormPath,
	labelEl: Element | undefined,
	childBody: Element[],
	binds: Element[],
	scopeDataElements: Element[],
	context: WireElementContext,
	expressions: FormExpressionEmission,
	generatedNodes: GeneratedNodePlan,
	query: QueryRepeatEmission | undefined,
): Element {
	let repeatNodeset = nodePath.toWire();
	const repeatXPath: NonNullable<WireElementSpec<"repeat">["xpath"]> = {};
	const repeatAttributes: Record<string, string> = {};
	if (field.repeat_mode === "count_bound") {
		const carrier = expressions.counts.forRepeat(field.uuid);
		if (carrier === undefined)
			throw new Error(`Repeat ${field.id} has no count carrier plan.`);
		const countPath = carrier.materialized
			? expressions.projection.path({
					kind: "repeat",
					repeat: field.uuid,
					role: "count-result",
				})
			: carrier.directReference === undefined
				? undefined
				: expressions.projection.path({
						kind: "field",
						uuid: carrier.directReference,
					});
		if (countPath === undefined)
			throw new Error(`Repeat ${field.id} has no projected count path.`);
		if (carrier.materialized) {
			scopeDataElements.push(el(generatedNodes.count(field.uuid), {}));
			binds.push(
				xel(
					"bind",
					{
						attributes: { type: "xsd:int" },
						xpath: {
							nodeset: countPath.toWire(),
							"vellum:nodeset": countPath.toWire("hashtag"),
							calculate: expressions.lower(carrier.expression, {
								entity: "field",
								uuid: field.uuid,
								slot: "repeat_count",
							}),
						},
					},
					context,
				),
			);
		}
		// Both slots name the same node, including query-repeat item segments.
		repeatXPath["jr:count"] = countPath.toWire();
		repeatXPath["vellum:jr__count"] = countPath.toWire("hashtag");
		repeatAttributes["jr:noAddRemove"] = "true()";
	} else if (field.repeat_mode === "query_bound") {
		if (query === undefined)
			throw new Error(`Repeat ${field.id} has no query placement.`);
		const rowPath = nodePath.queryBoundIteration();
		repeatNodeset = rowPath.toWire();
		repeatXPath["vellum:nodeset"] = rowPath.toWire("hashtag");
		repeatXPath["jr:count"] = query.countPath.toWire();
		repeatXPath["vellum:jr__count"] = query.countPath.toWire("hashtag");
		repeatAttributes["jr:noAddRemove"] = "true()";
	}
	// The `<repeat>` itself, then the surrounding `<group>` wrapper that holds
	// the optional label + the repeat. Children sit directly inside the
	// `<repeat>`. Attribute insertion order is `nodeset` first, then the
	// mode-specific attributes — matching the prior emitter's byte order. The
	// wrapper carries no `ref`, as HQ's form builder writes it
	// (`mugs/types/group.js`, `writeControlRefAttr: null`); Core collapses it
	// into the repeat either way.
	const repeatEl = xel(
		"repeat",
		{
			attributes: repeatAttributes,
			xpath: { nodeset: repeatNodeset, ...repeatXPath },
		},
		context,
		childBody,
	);
	const groupChildren: Element[] = labelEl ? [labelEl, repeatEl] : [repeatEl];
	const repeatGroup = el("group", {}, groupChildren);
	return query?.wrapperGroup === true
		? xel("group", { xpath: { ref: nodePath.toWire() } }, context, [
				repeatGroup,
			])
		: repeatGroup;
}
