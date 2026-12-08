import { caseTypeHopMap } from "@/lib/commcare/caseTypeDepths";
import { searchAnswersOf } from "@/lib/commcare/emissionPlan";
import {
	entryDatumIdResolver,
	entryDatumIds,
	formLinkProjectionContext,
	owningModuleOf,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "@/lib/commcare/formLinkProjection";
import {
	lookupTypeIndexFromNaming,
	lookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import { formCasePropertyRead } from "@/lib/commcare/xform/formCaseRead";
import { FormPath } from "@/lib/commcare/xform/formPath";
import {
	type FormNodeProjection,
	formNodeProjection,
} from "@/lib/commcare/xpath/formNodeProjection";
import {
	startingDatetimeWire,
	toWire,
	type WireBuildContext,
	type WireTermBindings,
} from "@/lib/commcare/xpath/wire/fromExpression";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	afterEmptySearchRegistrationFormOf,
	moduleUuidOfForm,
} from "@/lib/domain";
import {
	type ExpressionContext,
	expressionFacts,
	referencedCountResults,
	slotContext,
} from "@/lib/domain/expression/context";
import type { FormNodeGraph } from "@/lib/domain/expression/formNodes";
import { formStructure } from "@/lib/domain/expression/formStructure";
import type {
	Expression,
	ExpressionSlotRef,
	FormNodeRef,
	ProseSlotRef,
	SlotContextRef,
} from "@/lib/domain/expression/types";
import { expressionAt } from "@/lib/domain/expressionSource";
import type { ProseAtomPart } from "@/lib/domain/prose";
import { proseAtomExpression } from "@/lib/domain/proseExpression";
import { planRepeatCountCarriers } from "@/lib/domain/repeatCount";
import { previewAttachmentUrlPrefix } from "@/lib/hostnames";
import {
	type DeviceFormProgram,
	deviceFormProgram,
	needsDevicePrimaryTree,
} from "./deviceInstanceTemplate";
import type { PreviewLookupData } from "./lookupEvaluation";
import { previewQueryWrapperName } from "./queryWrapperName";

const EMPTY_LOOKUP_WIRE_NAMING = lookupWireNaming([]);

/** The current Preview instance stores query rows directly beneath their
 * authored repeat name, `@id` and `@index` on each row, in both placements:
 * it projects the authoring surface, which spells model iteration and the
 * count placement alike. The wrapper's `@ids`, `@count` and `@current_index`
 * sit on the wrapper, a sibling element of the rows named by
 * `previewQueryWrapperName`. The engine keys every runtime value by the
 * repeat's own path, so `readPaths: true` names the wrapper by the repeat's
 * id instead: the dependency graph's spelling of a read. Keep that physical
 * projection private to this runtime; native emission and admission always
 * use the complete form-node graph on the wire surface. */
export function previewFormNodeProjection(
	doc: BlueprintDoc,
	formUuid: Uuid,
	options: { readonly readPaths?: boolean } = {},
): FormNodeProjection {
	const form = formStructure(doc, formUuid);
	if (form === undefined)
		throw new Error(`Form ${formUuid} has no expression structure.`);
	const native = formNodeProjection(doc, form, { surface: "authoring" });
	const path = (node: FormNodeRef) =>
		native.graph.path(node)?.filter((part, index, parts) => {
			const next = parts[index + 1];
			return !(
				part.kind === "field" &&
				part.role === "query-wrapper" &&
				next?.kind === "field" &&
				next.role === undefined &&
				next.uuid === part.uuid
			);
		});
	const graph: FormNodeGraph = {
		...native.graph,
		path,
		parent: (node) => path(node)?.at(-2),
	};
	const step: FormNodeProjection["step"] = (node) => {
		if (node.kind !== "field") return native.step(node);
		const field = form.fields.get(node.uuid);
		if (field === undefined) return undefined;
		if (node.role === "query-wrapper" && options.readPaths !== true)
			return { name: previewQueryWrapperName(field.id) };
		return { name: field.id };
	};
	return {
		graph,
		step,
		path(node) {
			const coordinates = path(node);
			if (coordinates === undefined) return undefined;
			let result = FormPath.root(form.dataRootName);
			for (const coordinate of coordinates.slice(1)) {
				const projected = step(coordinate);
				if (projected === undefined || projected.wildcard) return undefined;
				result = projected.attribute
					? result.attr(projected.name)
					: result.child(projected.name);
			}
			return result;
		},
	};
}

/**
 * The session bindings a form's logic prints with, the XForm emitter's own:
 * each session datum by the id the entry prints (`entryDatumIds`), and the
 * form's case as the casedb walk keyed on the session datum that holds it
 * (`formCasePropertyRead`). Preview then serves `session/data` from the
 * entry's session map (`entrySessionData.ts`) and casedb from the device
 * snapshot, so a case read evaluates the text a device reads.
 */
export function formSessionBindings(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Required<Pick<WireTermBindings, "datumId" | "formCaseProperty">> {
	/* Derived on the first read: deriving an entry runs the form's case
	 * actions, which a form reading no session never needs. */
	let derived:
		| Pick<WireTermBindings, "datumId" | "formCaseProperty">
		| undefined;
	const bindings = () => {
		derived ??= deriveFormSessionBindings(doc, formUuid);
		return derived;
	};
	return {
		datumId: (datum) => bindings().datumId?.(datum),
		formCaseProperty: (caseType, property) => {
			const read = bindings().formCaseProperty;
			if (read === undefined)
				throw new Error(
					"This form belongs to no module, so it has no case to read.",
				);
			return read(caseType, property);
		},
	};
}

function deriveFormSessionBindings(
	doc: BlueprintDoc,
	formUuid: Uuid,
): Pick<WireTermBindings, "datumId" | "formCaseProperty"> {
	const ctx = formLinkProjectionContext(doc, {
		entryMetadataOnly: true,
		captures: true,
	});
	const moduleUuid = owningModuleOf(ctx, formUuid);
	const form = doc.forms[formUuid];
	const mod = moduleUuid === undefined ? undefined : doc.modules[moduleUuid];
	if (moduleUuid === undefined || form === undefined || mod === undefined)
		return {};
	const own = selectedCaseSessionDatum(doc, ctx, moduleUuid, formUuid);
	return {
		datumId: entryDatumIdResolver(
			entryDatumIds(doc, ctx, moduleUuid, formUuid),
		),
		formCaseProperty: formCasePropertyRead({
			formType: form.type,
			caseTypeHops: caseTypeHopMap(doc, mod.caseType),
			moduleCaseType: mod.caseType,
			// A several-case form names no one case; the emitter keys its case
			// reads on `session/data/case_id` there, and so does Preview.
			...(own !== undefined &&
				own.maxSelectValue === undefined && {
					selectedCaseId: sessionDataRef(own.id),
				}),
		}),
	};
}

export interface FormExpressionRuntime {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly projection: FormNodeProjection;
	deviceProgram(): DeviceFormProgram | undefined;
	/** Only repeat-count carriers present as elements in the compiled form. */
	readonly repeatCountCarriers: ReadonlyMap<Uuid, string>;
	/** The engine's path for a read: the projection's path with a query
	 * repeat's wrapper named by the repeat's own id, where the engine keys
	 * the wrapper's attributes. */
	readPath(node: FormNodeRef): string | undefined;
	readPaths(node: FormNodeRef): readonly string[];
	context(slot: SlotContextRef): ExpressionContext;
	/** The slot's stored tree, for reads that decide by its shape. */
	expression(slot: ExpressionSlotRef): Expression | undefined;
	/** The slot's printed text, printed once per runtime. */
	source(slot: ExpressionSlotRef): string | undefined;
	/** A field's starting value printed as the XForm's `<setvalue>` into a
	 * node bound `xsd:dateTime` prints it
	 * (`xform/formExpressions.ts::startingDatetime`): date-and-time text read
	 * in the device's own date and clock before the cast. Printed once per
	 * runtime. */
	startingDatetimeSource(slot: {
		readonly entity: "field";
		readonly uuid: Uuid;
		readonly slot: "default_value";
	}): string | undefined;
	/** One prose atom's printed text (a reference's read or a calculated
	 * value's expression), the value the XForm's `<output>` for it reads
	 * (`xform/formExpressions.ts::prose`), printed once per runtime. */
	prose(part: ProseAtomPart, slot: ProseSlotRef): string;
	lower(expression: Expression, slot: SlotContextRef): string;
}

/** Stored trees enter the shared wire emitter with their real owning slot.
 * The resulting text is an evaluator input, never a display-text round trip.
 *
 * A runtime is fixed to one document, lookup capture and set of bindings, and
 * the engine builds a new one whenever any of them changes, so each slot's
 * text is printed once per runtime and held here. The text depends on the
 * bindings (a worker read with no `commcare-user` row prints the identity's
 * literal), so the memo belongs to the runtime and never to the document. */
export function formExpressionRuntime(
	doc: BlueprintDoc,
	formUuid: Uuid,
	lookup: PreviewLookupData | undefined,
	bindings: WireTermBindings,
): FormExpressionRuntime {
	const reads = previewFormNodeProjection(doc, formUuid, { readPaths: true });
	const structure = formStructure(doc, formUuid);
	const physical =
		structure !== undefined && needsDevicePrimaryTree(doc, structure);
	const attachmentPrefix = previewAttachmentUrlPrefix(
		doc.appId,
		typeof window === "undefined" ? undefined : window.location.origin,
	);
	const projection = physical
		? formNodeProjection(doc, structure, { surface: "wire" })
		: previewFormNodeProjection(doc, formUuid);
	let deviceProgram: DeviceFormProgram | undefined;
	const repeatCountCarriers = new Map<Uuid, string>();
	if (structure !== undefined) {
		const carriers = planRepeatCountCarriers(
			structure,
			referencedCountResults(doc, formUuid),
			expressionFacts(doc),
		);
		for (const [uuid, field] of structure.fields) {
			if (
				field.repeatMode !== "count_bound" ||
				!carriers.forRepeat(uuid)?.materialized
			)
				continue;
			const carrier = reads.step({
				kind: "repeat",
				repeat: uuid,
				role: "count-result",
			});
			if (carrier !== undefined) repeatCountCarriers.set(uuid, carrier.name);
		}
	}
	const menu = moduleUuidOfForm(doc, formUuid);
	const search =
		menu &&
		searchAnswersOf(
			doc,
			menu,
			afterEmptySearchRegistrationFormOf(doc, menu) === formUuid
				? undefined
				: formUuid,
		);
	const contexts = new Map<string, ExpressionContext>();
	const context = (slot: SlotContextRef): ExpressionContext => {
		const key = JSON.stringify(slot);
		const cached = contexts.get(key);
		if (cached !== undefined) return cached;
		const result = slotContext(
			doc,
			slot,
			lookupTypeIndexFromNaming(lookup?.naming) ?? new Map(),
		);
		if (result === undefined)
			throw new Error(
				`The form's ${slot.slot} expression has no owning context.`,
			);
		contexts.set(key, result);
		return result;
	};
	const lower = (
		expression: Expression,
		slot: SlotContextRef,
		startingDatetime = false,
	): string => {
		const build: WireBuildContext = {
			target: "preview",
			types: context(slot),
			form: projection,
			bindings: {
				...bindings,
				previewAttachmentPrefix: attachmentPrefix,
				...(search && {
					searchInputNames: search.names,
					searchInputInstanceId: search.instanceId,
					searchAnswerInstances: search.answers,
					searchResultInstances: search.instances,
					searchResultInstance: search.resultsInstanceId,
				}),
				...(lookup === undefined
					? {}
					: {
							lookup: {
								naming: lookup.naming,
								instanceScope: "xform" as const,
							},
						}),
			},
		};
		return serializeWire(
			startingDatetime
				? startingDatetimeWire(expression, build)
				: toWire(expression, build),
			{ target: "preview", formRootName: doc.forms[formUuid]?.dataRootName },
		).text;
	};
	const texts = new Map<string, string | undefined>();
	const startingTexts = new Map<string, string | undefined>();
	const proseTexts = new Map<string, string>();
	const program = () => {
		if (!physical) return undefined;
		deviceProgram ??= deviceFormProgram(
			doc,
			structure,
			projection,
			lookup?.naming ?? EMPTY_LOOKUP_WIRE_NAMING,
			attachmentPrefix,
		);
		return deviceProgram;
	};
	return {
		doc,
		formUuid,
		projection,
		deviceProgram: program,
		repeatCountCarriers,
		readPath: (node) => reads.path(node)?.toXPath(),
		readPaths(node) {
			const nativePath = physical
				? projection.path(node)?.toXPath()
				: undefined;
			const addresses =
				nativePath === undefined
					? undefined
					: program()?.storagePaths.get(nativePath);
			if (addresses !== undefined) return addresses;
			const path = reads.path(node)?.toXPath();
			return path === undefined ? [] : [path];
		},
		context,
		lower,
		expression: (slot) => expressionAt(doc, slot),
		source(slot) {
			const key = JSON.stringify(slot);
			if (texts.has(key)) return texts.get(key);
			const expression = expressionAt(doc, slot);
			const text =
				expression === undefined ? undefined : lower(expression, slot);
			texts.set(key, text);
			return text;
		},
		startingDatetimeSource(slot) {
			const key = JSON.stringify(slot);
			if (startingTexts.has(key)) return startingTexts.get(key);
			const expression = expressionAt(doc, slot);
			const text =
				expression === undefined ? undefined : lower(expression, slot, true);
			startingTexts.set(key, text);
			return text;
		},
		prose(part, slot) {
			const key = JSON.stringify([slot, part]);
			const cached = proseTexts.get(key);
			if (cached !== undefined) return cached;
			const text = lower(proseAtomExpression(part), slot);
			proseTexts.set(key, text);
			return text;
		},
	};
}
