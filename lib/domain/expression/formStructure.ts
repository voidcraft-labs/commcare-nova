import { partsAnswer } from "../answers";
import type { BlueprintDoc } from "../blueprint";
import type { FieldKind, RepeatMode } from "../fields";
import type { ConnectActivity } from "../fields/connectActivity";
import type { TextField } from "../fields/text";
import { visitHeldFields } from "../fieldWalk";
import { type FormSlice, formSliceOf } from "../formSlice";
import {
	type FormBehaviorTexts,
	type FormLinkTarget,
	type FormType,
	formBehaviorTextsOf,
	formLinkEntries,
	orderedCaseOperations,
} from "../forms";
import {
	appCapturesDeviceLocation,
	formCapturesDeviceLocation,
} from "../locationCapture";
import type { LookupTableId } from "../lookupIds";
import { moduleUuidOfForm } from "../postSubmit";
import type { QueryRepeatPlacement, RowTiming } from "../queryRepeatPlacement";
import {
	type ExpressionReadableDoc,
	expressionSlotValue,
} from "../referenceSlots";
import { sliceSubmissionLayout } from "../submissionLayout";
import type { Uuid } from "../uuid";
import type {
	Expression,
	FieldExpressionSlotRef,
	FormExpressionSlotRef,
	FormLinkDatumName,
} from "./types";

export type FormStructureChoices =
	| {
			readonly kind: "inline";
			readonly options: readonly {
				readonly uuid: Uuid;
				readonly value: string;
			}[];
	  }
	| { readonly kind: "cases"; readonly caseType: string }
	| { readonly kind: "available-cases" }
	| { readonly kind: "query" }
	| { readonly kind: "lookup"; readonly tableId: LookupTableId };

/** The declarations a form expression can bind, without expression text or a
 * partial BlueprintDoc. Prepared calls supply the same view as saved forms. */
export interface FormStructureField {
	readonly uuid: Uuid;
	readonly id: string;
	readonly kind: FieldKind;
	readonly parent: Uuid;
	readonly repeatMode?: RepeatMode;
	readonly retainsCountCarrier?: true;
	readonly activityKind?: ConnectActivity["kind"];
	/** A query repeat's held placement (its stored `placement`), absent where
	 * it holds none. */
	readonly heldQueryPlacement?: QueryRepeatPlacement;
	readonly rowTiming?: RowTiming;
	/** A Hidden Value's value slot, absent where it holds neither. Where both slots are present, the calculation supplies the final answer. */
	readonly hiddenValueSource?: "calculate" | "default_value";
	readonly receivesOpeningAssignment?: true;
	readonly textInput?: Pick<TextField, "keypad" | "addressLookup">;
	readonly choices?: FormStructureChoices;
	readonly proseSlots?: readonly (
		| "label"
		| "hint"
		| "help"
		| "validate_msg"
		| "addFirstLabel"
		| "addLabel"
	)[];
}

export interface FormStructure extends FormBehaviorTexts {
	readonly metadataHasLocation?: boolean;
	readonly dataRootName?: string;
	readonly formUuid: Uuid;
	readonly moduleUuid: Uuid;
	readonly type: FormType;
	readonly caseOperationRepeats?: ReadonlyMap<Uuid, Uuid | undefined>;
	readonly fields: ReadonlyMap<Uuid, FormStructureField>;
	/** Submitted data order. Worker controls follow controlOrder where it differs. */
	readonly fieldOrder: ReadonlyMap<Uuid, readonly Uuid[]>;
	readonly controlOrder?: ReadonlyMap<Uuid, readonly Uuid[]>;
	/** Every link of the form (`forms.ts::formLinkEntries`): its
	 *  destinations, and the otherwise when it is a link (`role:
	 *  "otherwise"`, which has no condition slot). */
	readonly links: ReadonlyMap<
		Uuid,
		{
			readonly target: FormLinkTarget;
			readonly datums: readonly FormLinkDatumName[];
			readonly role?: "otherwise";
		}
	>;
	/** Pending views memoize production parsing here. A parse or dependency
	 * cycle failure throws; undefined means the optional slot is absent. */
	expressionAt(
		slot: FieldExpressionSlotRef | FormExpressionSlotRef,
	): Expression | undefined;
}

/** What a form's structure reads: the form's slice, and beside it the menu
 * that lists the form and whether the app asks every form for the device's
 * location. Nothing else of the document. */
interface StructureInputs {
	readonly slice: FormSlice;
	readonly moduleUuid: Uuid;
	readonly appCapturesLocation: boolean;
}

/** One structure per form slice and the two values beside it
 * (`answers.ts::partsAnswerBy`), so a form an edit elsewhere left as it was
 * keeps its structure, and every answer over the structure with it. */
const structureOf = partsAnswer(
	"form structure",
	{ slice: true, moduleUuid: true, appCapturesLocation: true },
	deriveFormStructure,
);

/** A complete saved form's immutable structural view: `undefined` where the
 * document holds no such form, or no menu lists it. */
export function formStructure(
	doc: BlueprintDoc,
	formUuid: Uuid,
): FormStructure | undefined {
	const slice = formSliceOf(doc, formUuid);
	return slice && structureForSlice(doc, slice);
}

/** A pending field move can supply the proposed tree of this one form. */
export function structureForSlice(
	doc: BlueprintDoc,
	slice: FormSlice,
): FormStructure | undefined {
	const moduleUuid = moduleUuidOfForm(doc, slice.formUuid);
	if (moduleUuid === undefined) return undefined;
	return structureOf({
		slice,
		moduleUuid,
		appCapturesLocation: appCapturesDeviceLocation(doc),
	});
}

function deriveFormStructure({
	slice,
	moduleUuid,
	appCapturesLocation,
}: StructureInputs): FormStructure {
	const { form, formUuid } = slice;
	const layout = sliceSubmissionLayout(slice);
	const fields = new Map<Uuid, FormStructureField>();
	const assigned = new Set(form.openingAssignments?.map(({ field }) => field));
	const controlOrder = layout.independent
		? new Map<Uuid, readonly Uuid[]>()
		: undefined;

	controlOrder?.set(formUuid, slice.order[formUuid] ?? []);
	visitHeldFields(
		formUuid,
		slice.fields,
		slice.order,
		slice.tree,
		(uuid, parent, field) => {
			if (fields.has(uuid)) return false;
			const choices =
				"optionsSource" in field ? field.optionsSource : undefined;
			fields.set(uuid, {
				uuid,
				id: field.id,
				kind: field.kind,
				...(assigned.has(uuid) && { receivesOpeningAssignment: true as const }),
				...(field.kind === "connect_activity" && {
					activityKind: field.activity.kind,
				}),
				parent: layout.parents.get(uuid) ?? parent,
				proseSlots: [
					...("label" in field && field.label !== undefined
						? ["label" as const]
						: []),
					...("hint" in field && field.hint !== undefined
						? ["hint" as const]
						: []),
					...("help" in field && field.help !== undefined
						? ["help" as const]
						: []),
					...(field.kind === "repeat" && field.addFirstLabel !== undefined
						? ["addFirstLabel" as const]
						: []),
					...(field.kind === "repeat" && field.addLabel !== undefined
						? ["addLabel" as const]
						: []),
					...("validate_msg" in field && field.validate_msg !== undefined
						? ["validate_msg" as const]
						: []),
				],
				...(field.kind === "text" && {
					textInput: {
						keypad: field.keypad,
						addressLookup: field.addressLookup,
					},
				}),
				...(field.kind === "repeat" ? { repeatMode: field.repeat_mode } : {}),
				...(field.kind === "repeat" &&
					field.repeat_mode === "count_bound" &&
					field.countCarrier === "retained" && {
						retainsCountCarrier: true as const,
					}),
				...(field.kind === "repeat" &&
				field.repeat_mode === "query_bound" &&
				field.placement !== undefined
					? { heldQueryPlacement: field.placement }
					: {}),
				...(field.kind === "repeat" &&
				field.repeat_mode === "query_bound" &&
				field.rowTiming !== undefined
					? { rowTiming: field.rowTiming }
					: {}),
				...(field.kind === "hidden"
					? field.calculate !== undefined
						? { hiddenValueSource: "calculate" as const }
						: field.default_value !== undefined
							? { hiddenValueSource: "default_value" as const }
							: {}
					: {}),
				...(choices === undefined
					? {}
					: {
							choices:
								choices.kind === "inline"
									? { kind: "inline" as const, options: choices.options }
									: choices.kind === "cases"
										? { kind: "cases" as const, caseType: choices.caseType }
										: choices.kind === "lookup"
											? { kind: "lookup" as const, tableId: choices.tableId }
											: { kind: choices.kind },
						}),
			});
			if (!["group", "section", "repeat"].includes(field.kind)) return false;
			controlOrder?.set(uuid, slice.order[uuid] ?? []);
			return true;
		},
	);
	/* The slots `expressionAt` reads: the form's own record and its own
	 * fields' records. A slot of anything else reads as absent. */
	const readable: ExpressionReadableDoc = {
		fields: slice.fields,
		forms: { [formUuid]: form },
		modules: {},
		localization: undefined,
	};
	const result: FormStructure = {
		caseOperationRepeats: new Map(
			orderedCaseOperations(form).map(({ uuid, forEach }) => [
				uuid,
				forEach?.repeat,
			]),
		),
		formUuid,
		metadataHasLocation: formCapturesDeviceLocation(appCapturesLocation, form),
		...(form.dataRootName !== undefined && { dataRootName: form.dataRootName }),
		moduleUuid,
		type: form.type,
		...formBehaviorTextsOf(form),
		fields,
		fieldOrder: layout.children,
		...(controlOrder !== undefined && { controlOrder }),
		links: new Map(
			formLinkEntries(form).map(({ role, link }) => [
				link.uuid,
				{
					target: link.target,
					datums: (link.datums ?? []).map((datum) => datum.name),
					...(role === "otherwise" ? { role } : {}),
				},
			]),
		),
		expressionAt: (slot) => expressionSlotValue(readable, slot),
	};
	return result;
}

/** Logical authored paths omit generated query-row structure. */
export function formFieldPath(
	form: FormStructure,
	uuid: Uuid,
): readonly string[] | undefined {
	const path: string[] = [];
	const seen = new Set<Uuid>();
	let current = uuid;
	while (!seen.has(current)) {
		seen.add(current);
		const field = form.fields.get(current);
		if (field === undefined) return undefined;
		path.unshift(field.id);
		if (field.parent === form.formUuid) return path;
		current = field.parent;
	}
	return undefined;
}
