import {
	holdsLabelOnlyMedia,
	LABEL_ONLY_MEDIA_MESSAGE,
	translatedMediaSchema,
} from "@/lib/domain/multimedia";
import {
	navigationDefaultFileEditSchema,
	navigationLanguageEntrySchema,
} from "@/lib/domain/navigationMedia";

// lib/doc/types.ts
//
// Defines the doc-layer `Mutation` union and re-exports the handful of
// doc-adjacent types that the mutation reducers + hooks need. Components
// and application code import entity types (`Field`, `Form`, `Module`,
// `BlueprintDoc`) directly from `@/lib/domain`; this file exists only
// because `Mutation` cites domain types in the mutation payload shapes,
// and it's conventional for reducers to live in the same directory as
// the types they consume.

export type { BlueprintDoc, BlueprintDocShape, Uuid } from "@/lib/domain";
export { asUuid } from "@/lib/domain";

import { z } from "zod";
import {
	appLanguageIdentitySchema,
	appSettingsPatchSchema,
	automationAlertCriterionSchema,
	automationCaseUpdateCriterionSchema,
	automationCaseUpdateSchema,
	automationImmediateEventSchema,
	automationRecipientSchema,
	automationScheduleSchema,
	automationSchema,
	automationSetupOnlyCriterionSchema,
	automationTimedEventSchema,
	automationUserDataFilterSchema,
	type Column,
	calculatedSortSchema,
	caseListDeviceLookupSchema,
	caseListMenuItemSchema,
	caseListWordingSchema,
	caseOperationSchema,
	casePropertySchema,
	caseSearchConfigSchema,
	caseSelectionSchema,
	caseTileLayoutSchema,
	caseWriteKeySchema,
	columnSchema,
	columnSortSchema,
	connectRolesSchema,
	fieldHoldsHeldKey,
	fieldKinds,
	fieldPatchSchemaByKind,
	fieldSchema,
	formLinkObjectSchema,
	formLinkSchema,
	formOtherwiseSchema,
	formSchema,
	iconRefSchema,
	languageTagSchema,
	languageWireCodeSchema,
	localizedValueSchema,
	locationPropertySchema,
	lookupHeadingSourcesSchema,
	mediaAssetIdSchema,
	mediaSchema,
	moduleSchema,
	ordinaryCaseSearchConfigSchema,
	organizationLevelSchema,
	otherRecordTypesSchema,
	ownerOnlyCaseSearchConfigSchema,
	personaSchema,
	readCasePropertyNameSchema,
	type SearchInputDef,
	searchFilterSchema,
	searchInputDefSchema,
	searchInputGroupSchema,
	searchOrderFilterSchema,
	searchValueFilterSchema,
	selectOptionSchema,
	selectOptionsSourceSchema,
	tileCellSchema,
	translationEntrySchema,
	translationUnitIdSchema,
	type Uuid,
	uniqueFormLinkDatumNames,
	userPropertySchema,
	userTypeSchema,
	uuidSchema,
} from "@/lib/domain";
import { caseFormContextSchema } from "@/lib/domain/caseFormContext";
import { caseRelationSchema } from "@/lib/domain/caseRelations";
import { detailTabsSchema } from "@/lib/domain/detailTabs";
import {
	entryPointIdSchema,
	entryPointTargetSchema,
	formEntryPointSchema,
} from "@/lib/domain/entryPoints";
import { conditionSchema } from "@/lib/domain/expression/types";
import { caseChangeGroupPositionsSchema } from "@/lib/domain/forms";
import { detailTileSchema } from "@/lib/domain/modules";
import {
	advancedTagSchema,
	casePlacementSchema,
	ownClosePlacementSchema,
} from "@/lib/domain/placements";
import { proseTemplateSchema } from "@/lib/domain/prose";
import { queryRepeatPlacementSchema } from "@/lib/domain/queryRepeatPlacement";
import { formEntryChangeSchema } from "./formEntryMutations";

/**
 * The two field message slots a `Media` bundle attaches to: the ones a
 * CommCare runtime draws media for (`lib/domain/fields/base.ts`). The
 * `setFieldMedia` mutation carries the slot name (`label` / `help`); the
 * reducer maps it to the `<slot>_media` field key. Kept as a literal tuple
 * in the doc layer so it owns its own wire vocabulary without depending on
 * `lib/agent`.
 */
export const FIELD_MEDIA_SLOTS = ["label", "help"] as const;

// ─── Mutation union ────────────────────────────────────────────────────
//
// Every way the doc store can change. Each reducer in `./mutations/*` is
// an exhaustive switch over a subset of these kinds. `mutationSchema` is the
// one canonical envelope used by every editor, durable log, stream, diff,
// undo, and replay boundary.
//
// The update-*/patch variants for modules and forms use
// `.omit({ uuid: true }).partial()` on the underlying entity schema to
// express "any subset of mutable properties." The `updateField` variant
// is per-kind: a discriminated union of one arm per `targetKind`, each
// arm typing its `patch` slot against that kind's schema-declared
// properties. This is the type-level guard that makes a patch with a
// stray key (e.g. `{ label }` against a hidden field) a compile error
// at every call site rather than a silently-dropped key at runtime.

/**
 * Build the `updateModule` / `updateForm` patch schema: every mutable slot
 * optional, and every CLEARABLE slot additionally `null`-accepting.
 *
 * A clear must survive the persistence wire. The browser diffs its working
 * doc into a `Mutation[]` and ships it as JSON to `PUT /api/apps/[id]`;
 * `JSON.stringify` DROPS `undefined`-valued keys, so a cleared optional
 * slot (e.g. switching a form's conditional close back to "always close" by
 * blanking `closeCondition`) can only cross the wire as an explicit `null`.
 * For that `null`-clear to parse, the patch schema must admit `null` on the
 * clearable slots — a plain `.partial()` makes them optional, not nullable.
 *
 * Nullability is scoped to slots the SOURCE schema already declares
 * `.optional()`: those are the clearable ones (a slot's absence is a legal
 * doc state). A genuinely-required slot (`id` / `name` / `type`) stays
 * non-nullable, so a stray `null` for it is still a parse error — the
 * `updateModule` / `updateForm` reducers delete-on-`null` without a final
 * whole-entity re-parse, so a required slot must never reach them as `null`.
 * Optionality is detected by whether the slot accepts `undefined`.
 */
function clearablePartialPatch<S extends { uuid: z.ZodType } & z.ZodRawShape>(
	schema: z.ZodObject<S>,
): z.ZodObject<{
	[K in Exclude<keyof S, "uuid">]: z.ZodOptional<z.ZodNullable<S[K]>>;
}> {
	// `S extends { uuid }` guarantees the slot exists; Zod's `omit()`
	// parameter type demands every key of `S` in the mask, which the generic
	// can't satisfy structurally — the runtime call is sound, so cast the
	// mask through `unknown` (mirrors `partialOf` in `lib/domain/fields`).
	const omitted = schema.omit({
		uuid: true,
	} as unknown as Parameters<typeof schema.omit>[0]);
	const shape: Record<string, z.ZodType> = {};
	for (const [key, value] of Object.entries(omitted.shape)) {
		const slot = value as z.ZodType;
		shape[key] = slot.validate(undefined) ? slot.nullable() : slot;
	}
	// Required slots stay non-nullable at RUNTIME (a `null` for them is a
	// parse error), but the inferred type marks every key nullable-optional —
	// a uniform partial-patch shape consumers build typed patches against.
	return z.strictObject(shape).partial() as unknown as z.ZodObject<{
		[K in Exclude<keyof S, "uuid">]: z.ZodOptional<z.ZodNullable<S[K]>>;
	}>;
}

/**
 * The stored operation arms as a payload carries them: every arm without its
 * held `placement`. Where a published app keeps a change in CommCare HQ is no
 * author's choice, so no add or update writes it (`holdPlacements` alone
 * does); a new or duplicated operation starts unheld.
 */
function operationPayloadArms(
	operationValueSchema: typeof caseOperationSchema,
) {
	const [own, create, update, close] = operationValueSchema.options;
	return {
		own: own.omit({ placement: true }),
		create: create.omit({ placement: true }),
		update: update.omit({ placement: true }),
		close: close.omit({ placement: true }),
	};
}

function caseOperationChangeSchemaFor(
	operationValueSchema: typeof caseOperationSchema,
) {
	const arms = operationPayloadArms(operationValueSchema);
	return z.discriminatedUnion("operation", [
		z.strictObject({
			operation: z.literal("add"),
			value: z.discriminatedUnion("action", [
				arms.own,
				arms.create,
				arms.update,
				arms.close,
			]),
		}),
		z.strictObject({ operation: z.literal("remove"), uuid: uuidSchema }),
	]);
}

/**
 * Final granular edit for an established case operation.
 *
 * Adds and removals use `caseOperationChange`; every edit to an existing
 * operation uses this identity-keyed union. There is no paired whole-operation
 * fallback; every reader consumes this one payload.
 *
 * A write is addressed by its key (`caseWriteKeySchema`: its property and the
 * indices its `via` walks). `via` is part of the key and never patched:
 * saving the same answer through other indices is `remove-write` then
 * `add-write`.
 */
function caseOperationPatchSchemaFor(
	operationValueSchema: typeof caseOperationSchema,
) {
	const arms = operationPayloadArms(operationValueSchema);
	// Identity and destination action are represented once on the outer update
	// arm. Writes and links have their own keyed merge units. The own arm's
	// case type, target, condition and repeat are the form's, so only its name
	// and owner, and whether each is saved only when changed, are scalar slots
	// of its own.
	const ownOperationPatchSchema = clearablePartialPatch(arms.own)
		.pick({
			modifiedAt: true,
			modifiedBy: true,
			name: true,
			nameOnlyIfChanged: true,
			owner: true,
			ownerOnlyIfChanged: true,
		})
		.strict();
	const createOperationPatchSchema = clearablePartialPatch(arms.create)
		.omit({ action: true, writes: true, links: true })
		.strict();
	const updateOperationPatchSchema = clearablePartialPatch(arms.update)
		.omit({ action: true, writes: true, links: true })
		.strict();
	const closeOperationPatchSchema = clearablePartialPatch(arms.close)
		.omit({ action: true, writes: true, links: true })
		.strict();
	const operationUpdateSchema = z.discriminatedUnion("targetAction", [
		z.strictObject({
			operation: z.literal("update"),
			uuid: uuidSchema,
			targetAction: arms.own.shape.action,
			patch: ownOperationPatchSchema,
		}),
		z.strictObject({
			operation: z.literal("update"),
			uuid: uuidSchema,
			targetAction: arms.create.shape.action,
			patch: createOperationPatchSchema,
		}),
		z.strictObject({
			operation: z.literal("update"),
			uuid: uuidSchema,
			targetAction: arms.update.shape.action,
			patch: updateOperationPatchSchema,
		}),
		z.strictObject({
			operation: z.literal("update"),
			uuid: uuidSchema,
			targetAction: arms.close.shape.action,
			patch: closeOperationPatchSchema,
		}),
	]);
	const writeSchema = arms.create.shape.writes.unwrap().element;
	const writePatchSchema = z
		.strictObject({
			value: writeSchema.shape.value.optional(),
			condition: writeSchema.shape.condition.unwrap().nullable().optional(),
			fromLinkedRecord: writeSchema.shape.fromLinkedRecord
				.unwrap()
				.nullable()
				.optional(),
			nativeScalar: writeSchema.shape.nativeScalar
				.unwrap()
				.nullable()
				.optional(),
			untypedAnswer: writeSchema.shape.untypedAnswer
				.unwrap()
				.nullable()
				.optional(),
			reservedName: writeSchema.shape.reservedName
				.unwrap()
				.nullable()
				.optional(),
			requiresPresentAnswer: writeSchema.shape.requiresPresentAnswer
				.unwrap()
				.nullable()
				.optional(),
			/** `null` saves the answer every time again. */
			onlyIfChanged: writeSchema.shape.onlyIfChanged
				.unwrap()
				.nullable()
				.optional(),
		})
		.refine((patch) => Object.keys(patch).length > 0, {
			error: "A case-operation write patch must change at least one slot.",
		});
	const linkSchema = arms.create.shape.links.unwrap().element;
	const linkPatchSchema = z
		.strictObject({
			targetType: linkSchema.shape.targetType.optional(),
			/** `null` is the authored unlink, never a clear of the slot. */
			target: linkSchema.shape.target.optional(),
			relationship: linkSchema.shape.relationship.optional(),
			/** `null` stops a question choosing the relationship. */
			relationshipQuestion: linkSchema.shape.relationshipQuestion
				.unwrap()
				.nullable()
				.optional(),
			/** `true` keeps or sets the saved-ID flag and `null` drops it. Left
			 *  out, a target change keeps it only where it still describes the
			 *  link (`linkKeepsSavedTargetId`). */
			keepTargetId: linkSchema.shape.keepTargetId
				.unwrap()
				.nullable()
				.optional(),
			nativeIndex: linkSchema.shape.nativeIndex.unwrap().nullable().optional(),
		})
		.refine((patch) => Object.keys(patch).length > 0, {
			error: "A case-operation link patch must change at least one slot.",
		});
	return z.discriminatedUnion("operation", [
		operationUpdateSchema,
		z.strictObject({
			operation: z.literal("add-write"),
			uuid: uuidSchema,
			value: writeSchema,
			/** Logical predecessor in this operation's write collection, by its
			 * key. `null` means first; omission means intentional append. */
			after: caseWriteKeySchema.nullable().optional(),
		}),
		z.strictObject({
			operation: z.literal("update-write"),
			uuid: uuidSchema,
			key: caseWriteKeySchema,
			patch: writePatchSchema,
			/** Undo or a change from HQ may restore the opening day's mark
			 * only for this exact assignment, including on a later save base. */
			openingAssignmentDigest: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
		}),
		z.strictObject({
			operation: z.literal("remove-write"),
			uuid: uuidSchema,
			key: caseWriteKeySchema,
		}),
		z.strictObject({
			operation: z.literal("move-write"),
			uuid: uuidSchema,
			key: caseWriteKeySchema,
			after: caseWriteKeySchema.nullable(),
		}),
		z.strictObject({
			operation: z.literal("add-link"),
			uuid: uuidSchema,
			value: linkSchema,
			/** Logical predecessor in this operation's link collection.
			 * `null` means first; omission means intentional append. */
			after: linkSchema.shape.identifier.nullable().optional(),
		}),
		z.strictObject({
			operation: z.literal("update-link"),
			uuid: uuidSchema,
			identifier: linkSchema.shape.identifier,
			patch: linkPatchSchema,
		}),
		z.strictObject({
			operation: z.literal("remove-link"),
			uuid: uuidSchema,
			identifier: linkSchema.shape.identifier,
		}),
		z.strictObject({
			operation: z.literal("move-link"),
			uuid: uuidSchema,
			identifier: linkSchema.shape.identifier,
			after: linkSchema.shape.identifier.nullable(),
		}),
		z.strictObject({
			operation: z.literal("move"),
			uuid: uuidSchema,
			/**
			 * The uuid this operation now follows, or `null` for first.
			 *
			 * The anchor is the whole placement — there is no separate rank for
			 * the authoritative writer to fence. A placement named by a
			 * neighbouring uuid cannot be shifted by a peer: the anchor either
			 * still exists, or it does not and the move appends.
			 */
			after: uuidSchema.nullable(),
		}),
	]);
}

function caseSearchConfigPatchSchemaFor(
	configSchema: typeof ordinaryCaseSearchConfigSchema,
) {
	return z
		.strictObject({
			projectSearch: z.strictObject({
				before: configSchema.shape.projectSearch.unwrap().nullable(),
				after: configSchema.shape.projectSearch.unwrap().nullable(),
			}),
			relatedRecords: configSchema.shape.relatedRecords.nullable(),
			resultRecordTypes: configSchema.shape.resultRecordTypes.nullable(),
			relatedRecordIdProperty:
				configSchema.shape.relatedRecordIdProperty.nullable(),
			excludedOwnerIds: configSchema.shape.excludedOwnerIds.nullable(),
			searchScreenTitle: configSchema.shape.searchScreenTitle.nullable(),
			searchScreenSubtitle: configSchema.shape.searchScreenSubtitle.nullable(),
			searchButtonDisplayCondition:
				configSchema.shape.searchButtonDisplayCondition.nullable(),
			/** `null` is search first. */
			workflow: configSchema.shape.workflow.nullable(),
			formsReadSearch: configSchema.shape.formsReadSearch.nullable(),
			inactiveFormsReadSearch:
				configSchema.shape.inactiveFormsReadSearch.nullable(),
			searchOnClear: configSchema.shape.searchOnClear.nullable(),
			requestOrder: configSchema.shape.requestOrder.nullable(),
		})
		.partial();
}

// Every clearable slot is null-as-delete-safe: an absent `required` is not
// required, an absent `choices` is free text, an absent `description` is none,
// an absent `userTypeUuid` is no role, and an
// absent `values` bag is read as empty by `userTypesOf` / `personasOf`'s
// consumers. The required slots (`slug`, `label`, `name`) stay
// non-nullable, so a stray `null` for one is a parse error rather than a
// corrupting assign.
const userPropertyUpdatePatchSchema = clearablePartialPatch(userPropertySchema);
const userTypeUpdatePatchSchema = clearablePartialPatch(userTypeSchema);
const personaUpdatePatchSchema = clearablePartialPatch(personaSchema);
const userTypeEntityUpdatePatchSchema = userTypeUpdatePatchSchema.omit({
	values: true,
});
const personaEntityUpdatePatchSchema = personaUpdatePatchSchema.omit({
	values: true,
});
const organizationLevelUpdatePatchSchema = clearablePartialPatch(
	organizationLevelSchema,
)
	.omit({
		code: true,
	})
	.refine((patch) => Object.keys(patch).length > 0, {
		error: "Change at least one organization-level field.",
	});
const locationPropertyUpdatePatchSchema = clearablePartialPatch(
	locationPropertySchema,
).refine((patch) => Object.keys(patch).length > 0, {
	error: "Change at least one location-property field.",
});

const automationCaseUpdatePatchSchema = z
	.strictObject({
		name: automationSchema.options[0].shape.name.optional(),
		caseType: automationSchema.options[0].shape.caseType.optional(),
		criteriaOperator:
			automationSchema.options[0].shape.criteriaOperator.optional(),
		serverModifiedBoundaryDays:
			automationSchema.options[0].shape.serverModifiedBoundaryDays.nullable(),
		closeCase: automationSchema.options[0].shape.closeCase.optional(),
	})
	.partial()
	.refine((patch) => Object.keys(patch).length > 0, {
		error: "Change at least one automation field.",
	});

const alertShape = automationSchema.options[1].shape;
const automationAlertUpdatePatchSchema = z
	.strictObject({
		name: alertShape.name.optional(),
		caseType: alertShape.caseType.optional(),
		criteriaOperator: alertShape.criteriaOperator.optional(),
		includeDescendantLocations:
			alertShape.includeDescendantLocations.optional(),
		locationLevelUuids: alertShape.locationLevelUuids.optional(),
		defaultLanguageCode: alertShape.defaultLanguageCode.nullable(),
		useUserCaseForFilter: alertShape.useUserCaseForFilter.optional(),
		resetCaseProperty: alertShape.resetCaseProperty.nullable(),
		stopDateCaseProperty: alertShape.stopDateCaseProperty.nullable(),
	})
	.partial()
	.refine((patch) => Object.keys(patch).length > 0, {
		error: "Change at least one automation field.",
	});

function automationItemEditSchemas<
	C extends string,
	S extends z.ZodType<{ uuid: z.infer<typeof uuidSchema> }>,
>(collection: C, valueSchema: S) {
	return [
		z.strictObject({
			collection: z.literal(collection),
			operation: z.literal("add"),
			value: valueSchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.strictObject({
			collection: z.literal(collection),
			operation: z.literal("update"),
			value: valueSchema,
		}),
		z.strictObject({
			collection: z.literal(collection),
			operation: z.literal("remove"),
			uuid: uuidSchema,
		}),
		z.strictObject({
			collection: z.literal(collection),
			operation: z.literal("move"),
			uuid: uuidSchema,
			after: uuidSchema.nullable(),
		}),
	] as const;
}

const caseUpdateAutomationItemEditSchema = z.union([
	...automationItemEditSchemas(
		"criterion",
		automationCaseUpdateCriterionSchema,
	),
	...automationItemEditSchemas(
		"setup-only-criterion",
		automationSetupOnlyCriterionSchema,
	),
	...automationItemEditSchemas("update", automationCaseUpdateSchema),
]);

const alertAutomationItemEditSchema = z.union([
	...automationItemEditSchemas("criterion", automationAlertCriterionSchema),
	...automationItemEditSchemas(
		"setup-only-criterion",
		automationSetupOnlyCriterionSchema,
	),
	...automationItemEditSchemas("recipient", automationRecipientSchema),
	...automationItemEditSchemas(
		"immediate-event",
		automationImmediateEventSchema,
	),
	...automationItemEditSchemas("timed-event", automationTimedEventSchema),
	...automationItemEditSchemas(
		"user-data-filter",
		automationUserDataFilterSchema,
	),
]);
const userDataValuePatchSchema = z.strictObject({
	userPropertyUuid: uuidSchema,
	/** `null` is the JSON-stable spelling of removing one authored value. */
	value: z.string().nullable(),
});

const canonicalModuleUpdatePatchSchema = clearablePartialPatch(moduleSchema)
	.omit({
		formsFromMenu: true,
		entryPoint: true,
		caseListEntryPoint: true,
		id: true,
		name: true,
		parentModuleUuid: true,
		caseListConfig: true,
		caseSearchConfig: true,
		icon: true,
		audioLabel: true,
		mediaByLanguage: true,
		// The case list menu item is set whole by `setCaseListMenuItem`.
		caseListMenuItem: true,
		// Whether CommCare HQ holds the menu as an advanced module is held by
		// `holdPlacements` alone; no module patch writes it.
		heldKind: true,
	})
	.extend({
		/** Source changes never replace the route’s form links or per-form visibility. */
		formsFromMenu: z.strictObject({ menuUuid: uuidSchema }).nullish(),
		/** Whole config snapshots have granular owners. These null-only slots are
		 * the direct structural teardown payloads. */
		caseListConfig: z.null().optional(),
		caseSearchConfig: z.null().optional(),
	});
const canonicalFormUpdatePatchSchema = clearablePartialPatch(formSchema).omit({
	caseSelections: true,
	shadowOf: true,
	computedDatums: true,
	entryPoint: true,
	id: true,
	name: true,
	caseOperations: true,
	// Starting values are entities with their own four entry changes; a
	// whole-array replacement would drop a concurrent add.
	openingAssignments: true,
	// Links are entities with their own four kinds below; a whole-array
	// replacement would erase identity and never survives the wire.
	formLinks: true,
	// The otherwise is set whole by `setFormOtherwise`, its one payload.
	otherwise: true,
	icon: true,
	audioLabel: true,
	mediaByLanguage: true,
	// Where a published app keeps the own close is held by `holdPlacements`
	// alone; no form patch writes it.
	ownClosePlacement: true,
	heldSelectionTags: true,
	// That an adopted basic form keeps its own record's starting values in
	// HQ's case settings slot is held by `holdPlacements` alone.
	heldBasicOpening: true,
	caseChangeGroups: true,
});

/**
 * Whether a form-shaped value holds a placement: its own close's, or one of
 * its operations'. A held placement is no author's choice, so a new form
 * carries none.
 */
function formHoldsPlacement(form: {
	readonly ownClosePlacement?: unknown;
	readonly heldSelectionTags?: unknown;
	readonly heldBasicOpening?: unknown;
	readonly caseChangeGroups?: unknown;
	readonly caseOperations?: readonly { readonly placement?: unknown }[];
}): boolean {
	return (
		form.heldSelectionTags !== undefined ||
		form.ownClosePlacement !== undefined ||
		form.heldBasicOpening !== undefined ||
		form.caseChangeGroups !== undefined ||
		(form.caseOperations ?? []).some(
			(operation) => operation.placement !== undefined,
		)
	);
}

const HELD_FORM_PLACEMENT_MESSAGE =
	"A new form can't hold where a published app keeps its case changes, since no edit chooses that. Leave out `heldSelectionTags`, `ownClosePlacement`, `heldBasicOpening`, `caseChangeGroups` and each case change's `placement`, and the form takes the placements its shape gives.";

/**
 * `addModule`'s module: any module, holding no kind. Whether CommCare HQ
 * holds a menu as an advanced module is recorded by a publish, never chosen,
 * so a new module starts unheld.
 */
const addModuleModuleSchema = moduleSchema.refine(
	(module) => module.heldKind === undefined,
	"A new menu can't hold how a published app keeps it in CommCare HQ, since no edit chooses that. Leave out `heldKind`, and the menu takes the kind its forms give it.",
);

/** `addForm`'s form: any form, holding no placement. */
const addFormFormSchema = formSchema.refine(
	(form) => !formHoldsPlacement(form),
	HELD_FORM_PLACEMENT_MESSAGE,
);
/**
 * Granular edit of one established after-submit link, addressed by uuid.
 * `target` is required on a link so it replaces rather than clears;
 * `condition` and `datums` clear with `null`. The datum-uniqueness rule is
 * the same one the link schema applies.
 */
const canonicalFormLinkPatchSchema = clearablePartialPatch(formLinkObjectSchema)
	.strict()
	.superRefine((patch, ctx) => {
		if (Object.keys(patch).length === 0) {
			ctx.addIssue({
				code: "custom",
				message:
					"A form link update changes at least one of condition, target, or datums.",
			});
		}
		uniqueFormLinkDatumNames(patch.datums, ctx);
	});
const canonicalCaseOperationChangeSchema =
	caseOperationChangeSchemaFor(caseOperationSchema);
const canonicalCaseOperationPatchSchema =
	caseOperationPatchSchemaFor(caseOperationSchema);
const canonicalCaseSearchConfigPatchSchema = caseSearchConfigPatchSchemaFor(
	ordinaryCaseSearchConfigSchema,
);

type WithoutColumnFacets<T> = T extends Column
	? Omit<
			T,
			| "uuid"
			| "sort"
			| "tile"
			| "visibleInList"
			| "visibleInDetail"
			| "notOnList"
		>
	: never;
type ColumnContent = WithoutColumnFacets<Column>;

const columnContentSchema = z.discriminatedUnion(
	"kind",
	columnSchema.options.map((arm) =>
		(arm as z.ZodObject<z.ZodRawShape>).omit({
			uuid: true,
			sort: true,
			tile: true,
			visibleInList: true,
			visibleInDetail: true,
			notOnList: true,
		}),
	) as unknown as [z.ZodObject<z.ZodRawShape>, ...z.ZodObject<z.ZodRawShape>[]],
) as unknown as z.ZodType<ColumnContent>;

type SearchInputContent = SearchInputDef extends infer T
	? T extends SearchInputDef
		? Omit<T, "uuid">
		: never
	: never;

/**
 * The UUID-omitted projection of the domain's exact seven-arm Search-input
 * union.
 *
 * `kind` alone is deliberately not a discriminator here: both `simple` and
 * `advanced` each have a scalar-widget arm, a date-range arm, and a choice arm
 * (the hidden arm stands alone). The widget
 * split is structural (date-range owns range mode and cannot own a scalar
 * default), so collapsing those pairs to make `kind` unique would weaken the
 * final stored shape. Keep the mutation projection as the same strict union
 * the domain owns.
 */
const searchInputContentSchema = z.union(
	searchInputDefSchema.options.map((arm) =>
		(arm as z.ZodObject<z.ZodRawShape>).omit({ uuid: true }),
	) as unknown as [z.ZodObject<z.ZodRawShape>, ...z.ZodObject<z.ZodRawShape>[]],
) as unknown as z.ZodType<SearchInputContent>;

/**
 * Per-`targetKind` arms for the `updateField` mutation. Each arm
 * carries the `targetKind` literal as a sub-discriminator and types its
 * `patch` slot against that kind's partial schema. These arms compose
 * into a `z.discriminatedUnion("kind", ...)` arm whose `kind` literal is
 * `"updateField"` — the outer `mutationSchema` selects the
 * `updateField` arm by `kind`, and TypeScript / Zod further discriminate
 * on `targetKind` to pick the correct patch shape.
 *
 * Built from `fieldKinds.map(...)` so adding a new field kind extends
 * both the `Field` union (via `fieldKinds` + `fieldRegistry`) and the
 * `updateField` arm set in lockstep — no per-kind list to maintain
 * separately. The `as const` cast pins the literal `kind` to
 * `"updateField"` (Zod literals erase to `string` in the array's
 * element type without it).
 */
type UpdateFieldArm = {
	[K in (typeof fieldKinds)[number]]: z.ZodObject<{
		kind: z.ZodLiteral<"updateField">;
		uuid: typeof uuidSchema;
		targetKind: z.ZodLiteral<K>;
		patch: (typeof updateFieldPatchSchemaByKind)[K];
	}>;
}[(typeof fieldKinds)[number]];

/**
 * A field id is mutable through `updateField`, but it is never clearable.
 * Override the domain partial's generic nullable slot here so the canonical
 * mutation envelope rejects both `null` and the empty string.
 */
/**
 * `addField`'s field: any field, holding no key in `HELD_FIELD_KEYS`. A held
 * identity (a query repeat's `placement`) is no author's choice, so a new or
 * duplicated field starts unheld.
 */
const addFieldFieldSchema = fieldSchema.refine(
	(field) => !fieldHoldsHeldKey(field),
	"A new field can't hold a query repeat's placement, since no edit chooses where a published repeat's rows come from. Leave out `placement`, and the repeat takes the placement its shape gives.",
);

function fieldPatchWithValidId<S extends z.ZodRawShape>(
	schema: z.ZodObject<S>,
) {
	return schema.extend({ id: z.string().min(1).optional() });
}

const updateFieldPatchSchemaByKind = {
	text: fieldPatchWithValidId(fieldPatchSchemaByKind.text),
	int: fieldPatchWithValidId(fieldPatchSchemaByKind.int),
	decimal: fieldPatchWithValidId(fieldPatchSchemaByKind.decimal),
	date: fieldPatchWithValidId(fieldPatchSchemaByKind.date),
	time: fieldPatchWithValidId(fieldPatchSchemaByKind.time),
	datetime: fieldPatchWithValidId(fieldPatchSchemaByKind.datetime),
	single_select: fieldPatchWithValidId(fieldPatchSchemaByKind.single_select),
	multi_select: fieldPatchWithValidId(fieldPatchSchemaByKind.multi_select),
	geopoint: fieldPatchWithValidId(fieldPatchSchemaByKind.geopoint),
	image: fieldPatchWithValidId(fieldPatchSchemaByKind.image),
	audio: fieldPatchWithValidId(fieldPatchSchemaByKind.audio),
	video: fieldPatchWithValidId(fieldPatchSchemaByKind.video),
	file: fieldPatchWithValidId(fieldPatchSchemaByKind.file),
	barcode: fieldPatchWithValidId(fieldPatchSchemaByKind.barcode),
	signature: fieldPatchWithValidId(fieldPatchSchemaByKind.signature),
	label: fieldPatchWithValidId(fieldPatchSchemaByKind.label),
	hidden: fieldPatchWithValidId(fieldPatchSchemaByKind.hidden),
	case_change: fieldPatchWithValidId(fieldPatchSchemaByKind.case_change),
	connect_activity: fieldPatchWithValidId(
		fieldPatchSchemaByKind.connect_activity,
	),
	secret: fieldPatchWithValidId(fieldPatchSchemaByKind.secret),
	group: fieldPatchWithValidId(fieldPatchSchemaByKind.group),
	section: fieldPatchWithValidId(fieldPatchSchemaByKind.section),
	repeat: z.union([
		fieldPatchWithValidId(fieldPatchSchemaByKind.repeat.options[0]),
		fieldPatchWithValidId(fieldPatchSchemaByKind.repeat.options[1]),
		fieldPatchWithValidId(fieldPatchSchemaByKind.repeat.options[2]),
	]),
} as const;

const updateFieldArms = fieldKinds.map(
	(targetKind) =>
		z.strictObject({
			kind: z.literal("updateField"),
			uuid: uuidSchema,
			targetKind: z.literal(targetKind),
			// A final update always carries its patch.
			patch: updateFieldPatchSchemaByKind[targetKind],
		}) as unknown as UpdateFieldArm,
) as [UpdateFieldArm, ...UpdateFieldArm[]];

const finalMutationFamily = {
	module: addModuleModuleSchema,
	moduleUpdatePatch: canonicalModuleUpdatePatchSchema,
	caseSearchConfig: caseSearchConfigSchema,
	caseSearchConfigPatch: canonicalCaseSearchConfigPatchSchema,
	form: addFormFormSchema,
	formUpdatePatch: canonicalFormUpdatePatchSchema,
	caseOperationChange: canonicalCaseOperationChangeSchema,
	caseOperationPatch: canonicalCaseOperationPatchSchema,
	formLink: formLinkSchema,
	formLinkPatch: canonicalFormLinkPatchSchema,
	formOtherwise: formOtherwiseSchema,
	column: columnSchema,
	searchInput: searchInputDefSchema,
	condition: conditionSchema,
} as const;

type MutationSchemaFamily = typeof finalMutationFamily;

/**
 * Reports a case-operation update that also tries to set the operation's
 * `uuid`.
 *
 * `clearablePartialPatch` already omits `uuid`, so the strict patch refuses
 * this shape on its own — the refusal is structural and this function does not
 * create it. What it creates is the SENTENCE. Strict parsing would otherwise
 * answer "Unrecognized key" for a caller (the SA, an MCP client) whose actual
 * mistake is believing an update can move an operation's identity, and that
 * caller has to be able to act on the message. Running as a preprocess means
 * this lands before the structural refusal rather than beside it.
 */
function reportImmutableCaseOperationIdentity(
	value: unknown,
	ctx: z.RefinementCtx,
): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return;
	}
	if (!("kind" in value) || value.kind !== "updateForm") return;
	if (!("caseOperationPatch" in value)) return;
	const change = value.caseOperationPatch;
	if (
		typeof change !== "object" ||
		change === null ||
		!("operation" in change) ||
		change.operation !== "update" ||
		!("patch" in change) ||
		typeof change.patch !== "object" ||
		change.patch === null ||
		!Object.hasOwn(change.patch, "uuid")
	) {
		return;
	}
	ctx.addIssue({
		code: "custom",
		path: ["caseOperationPatch", "patch", "uuid"],
		message:
			"This update also sets the case operation's uuid. An operation's identity is fixed when it is created, so an update can change what the operation does but never which operation it is. Address the operation by its existing uuid and leave that slot out of the patch.",
	});
}

/**
 * Reports an update that carries a held placement: an operation's
 * `placement` in an added operation or an operation patch, the form's
 * `ownClosePlacement` in the form patch, a query repeat's `placement` in a
 * field patch, or a menu's `heldKind` in a module patch.
 *
 * Every payload schema omits those slots, so strict parsing refuses them on
 * its own. As with the operation uuid above, this supplies the sentence: the
 * caller's mistake is believing an edit can choose where a published app keeps
 * a change, and "Unrecognized key" would not tell it so.
 */
function reportHeldPlacementInPayload(
	value: unknown,
	ctx: z.RefinementCtx,
): void {
	if (
		isPlainRecord(value) &&
		value.kind === "updateField" &&
		isPlainRecord(value.patch) &&
		fieldHoldsHeldKey(value.patch)
	) {
		ctx.addIssue({
			code: "custom",
			path: ["patch", "placement"],
			message:
				"This field update also sets where a published query repeat's rows come from. No edit chooses that, so leave `placement` out of the patch.",
		});
		return;
	}
	if (
		isPlainRecord(value) &&
		value.kind === "updateModule" &&
		isPlainRecord(value.patch) &&
		Object.hasOwn(value.patch, "heldKind")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["patch", "heldKind"],
			message:
				"This menu update also sets how a published app keeps the menu in CommCare HQ. No edit chooses that, so leave `heldKind` out of the patch.",
		});
		return;
	}
	if (!isPlainRecord(value) || value.kind !== "updateForm") return;
	if (
		isPlainRecord(value.patch) &&
		Object.hasOwn(value.patch, "ownClosePlacement")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["patch", "ownClosePlacement"],
			message:
				"This form update also sets where a published app keeps the form's own close. No edit chooses that, so leave `ownClosePlacement` out of the patch.",
		});
	}
	if (
		isPlainRecord(value.patch) &&
		Object.hasOwn(value.patch, "heldSelectionTags")
	)
		ctx.addIssue({
			code: "custom",
			path: ["patch", "heldSelectionTags"],
			message:
				"A publish records the saved names of a form’s opening records. You can edit a record choice to change its name.",
		});
	const change = value.caseOperationChange;
	if (
		isPlainRecord(change) &&
		change.operation === "add" &&
		isPlainRecord(change.value) &&
		Object.hasOwn(change.value, "placement")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["caseOperationChange", "value", "placement"],
			message:
				"A new case change can't hold where a published app keeps it, since no edit chooses that. Leave out `placement`, and the change takes the placement its shape gives.",
		});
	}
	const patch = value.caseOperationPatch;
	if (
		isPlainRecord(patch) &&
		patch.operation === "update" &&
		isPlainRecord(patch.patch) &&
		Object.hasOwn(patch.patch, "placement")
	) {
		ctx.addIssue({
			code: "custom",
			path: ["caseOperationPatch", "patch", "placement"],
			message:
				"This update also sets where a published app keeps the case change. No edit chooses that, so leave `placement` out of the patch.",
		});
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Run a raw-input check before `schema` without changing its public I/O types.
 *
 * Zod 4's `preprocess` declaration always exposes `unknown` as the wrapper's
 * input, even when the preprocess callback is an identity over the inner
 * schema's input. That is appropriate for ordinary coercion, but not for this
 * validation-only wrapper: callers compose mutation schemas into arrays and
 * event schemas, where widening the input would erase useful checking.
 *
 * The callback below returns its input unchanged and the direct schema remains
 * the sole parser/output producer, so explicitly restoring that schema's
 * `z.input` and `z.output` contract matches the runtime behavior. Compile-time
 * equality assertions in `mutationEnvelopeStrictness.test-d.ts` lock the final
 * mutation schema to its direct discriminated union.
 */
function prevalidateRawMutationInput<Schema extends z.ZodType>(
	schema: Schema,
): z.ZodType<z.output<Schema>, z.input<Schema>> {
	const guarded = z.preprocess<z.input<Schema>, Schema, z.input<Schema>>(
		(value, ctx) => {
			reportImmutableCaseOperationIdentity(value, ctx);
			reportHeldPlacementInPayload(value, ctx);
			return value;
		},
		schema,
	);
	return guarded as z.ZodType<z.output<Schema>, z.input<Schema>>;
}

// ─── Held placements ─────────────────────────────────────────────────────
//
// Where a published app keeps a change in CommCare HQ is no author's choice,
// so every other payload omits the held slots (`HELD_FIELD_KEYS`, the
// operation arms without `placement`, `updateForm.patch` without
// `ownClosePlacement`, `addModule` and `updateModule.patch` without
// `heldKind`). `holdPlacements` is the one mutation that writes them.

/** One held placement, set or cleared. `null` clears the target's held slot. */
export const placementHoldSchema = z.discriminatedUnion("target", [
	z.strictObject({
		target: z.literal("form-selection"),
		formUuid: uuidSchema,
		selectionUuid: uuidSchema,
		placement: z
			.strictObject({
				kind: z.literal("selection-tag"),
				tag: advancedTagSchema,
			})
			.nullable(),
	}),
	z.strictObject({
		target: z.literal("case-operation"),
		formUuid: uuidSchema,
		operationUuid: uuidSchema,
		placement: casePlacementSchema.nullable(),
	}),
	z.strictObject({
		target: z.literal("own-close"),
		formUuid: uuidSchema,
		placement: ownClosePlacementSchema.nullable(),
	}),
	z.strictObject({
		target: z.literal("query-repeat"),
		fieldUuid: uuidSchema,
		placement: queryRepeatPlacementSchema.nullable(),
	}),
	z.strictObject({
		target: z.literal("module-kind"),
		moduleUuid: uuidSchema,
		placement: z.literal("advanced").nullable(),
	}),
	z.strictObject({
		target: z.literal("basic-opening"),
		formUuid: uuidSchema,
		placement: z.literal(true).nullable(),
	}),
	z.strictObject({
		target: z.literal("case-change-groups"),
		formUuid: uuidSchema,
		placement: z
			.strictObject({
				kind: z.literal("case-change-groups"),
				positions: caseChangeGroupPositionsSchema,
			})
			.nullable(),
	}),
]);
export type PlacementHoldEntry = z.infer<typeof placementHoldSchema>;

/**
 * A target's key: `case-operation:<form>:<operation>`, `own-close:<form>`,
 * `query-repeat:<field>`, `module-kind:<module>`. `lib/doc/placementHolds.ts` re-exports it with the
 * rest of the target vocabulary; it lives here because the mutation's own
 * schema reads it.
 */
export function placementTargetKey(
	target:
		| {
				readonly target: "case-operation";
				readonly formUuid: string;
				readonly operationUuid: string;
		  }
		| {
				readonly target: "form-selection";
				readonly formUuid: string;
				readonly selectionUuid: string;
		  }
		| { readonly target: "own-close"; readonly formUuid: string }
		| { readonly target: "query-repeat"; readonly fieldUuid: string }
		| { readonly target: "module-kind"; readonly moduleUuid: string }
		| {
				readonly target: "basic-opening" | "case-change-groups";
				readonly formUuid: string;
		  },
): string {
	switch (target.target) {
		case "case-operation":
			return `case-operation:${target.formUuid}:${target.operationUuid}`;
		case "form-selection":
			return `form-selection:${target.formUuid}:${target.selectionUuid}`;
		case "own-close":
			return `own-close:${target.formUuid}`;
		case "query-repeat":
			return `query-repeat:${target.fieldUuid}`;
		case "module-kind":
			return `module-kind:${target.moduleUuid}`;
		case "basic-opening":
			return `basic-opening:${target.formUuid}`;
		case "case-change-groups":
			return `case-change-groups:${target.formUuid}`;
	}
}

export const holdPlacementsMutationSchema = z
	.strictObject({
		kind: z.literal("holdPlacements"),
		holds: z.array(placementHoldSchema).min(1),
	})
	.superRefine((mutation, ctx) => {
		const seen = new Set<string>();
		mutation.holds.forEach((hold, index) => {
			const key = placementTargetKey(hold);
			if (seen.has(key)) {
				ctx.addIssue({
					code: "custom",
					path: ["holds", index],
					message:
						"This change holds one placement twice. Name each case change, own close, query repeat or menu once, with the placement it keeps.",
				});
			}
			seen.add(key);
		});
	});

function createMutationSchema({
	module: mutationModuleSchema,
	moduleUpdatePatch: mutationModuleUpdatePatchSchema,
	caseSearchConfigPatch: mutationCaseSearchConfigPatchSchema,
	form: mutationFormSchema,
	formUpdatePatch: mutationFormUpdatePatchSchema,
	caseOperationChange: mutationCaseOperationChangeSchema,
	caseOperationPatch: mutationCaseOperationPatchSchema,
	formLink: mutationFormLinkSchema,
	formLinkPatch: mutationFormLinkPatchSchema,
	formOtherwise: mutationFormOtherwiseSchema,
	column: mutationColumnSchema,
	searchInput: mutationSearchInputSchema,
	condition: mutationConditionSchema,
}: MutationSchemaFamily) {
	const mutationArms = [
		z.strictObject({
			kind: z.literal("addEntryPoint"),
			target: entryPointTargetSchema,
			entryPoint: formEntryPointSchema,
		}),
		z.strictObject({
			kind: z.literal("updateEntryPoint"),
			entryPointUuid: uuidSchema,
			patch: z
				.strictObject({
					id: entryPointIdSchema.optional(),
					ignoreDisplayConditions: z.literal(true).nullable().optional(),
				})
				.refine(
					(p) => Object.keys(p).length > 0,
					"Choose a setting to change.",
				),
		}),
		z.strictObject({
			kind: z.literal("removeEntryPoint"),
			entryPointUuid: uuidSchema,
		}),
		// Module
		z.object({
			kind: z.literal("addModule"),
			module: mutationModuleSchema,
			/** The module this one now follows, or `null` for first. Absent
			 *  appends — the common case, and distinct from `null` so "add at
			 *  the top" stays expressible across the JSON wire. */
			after: uuidSchema.nullable().optional(),
		}),
		z.object({ kind: z.literal("removeModule"), uuid: uuidSchema }),
		// A move carries an ANCHOR — the module it now follows — not a position.
		// A position is computed against the sequence its author could see, so
		// two people moving from one document compute the same one; an anchor
		// cannot be shifted by a peer's insert. A peer-removed anchor rejects at
		// live admission; replay leaves the sequence unchanged.
		z.object({
			kind: z.literal("moveModule"),
			uuid: uuidSchema,
			/** Omission preserves the current sibling group, null makes this a
			 * root, and a UUID reparents it under that root module. */
			parentModuleUuid: uuidSchema.nullable().optional(),
			/** The uuid this module now follows, or `null` for first. */
			after: uuidSchema.nullable(),
		}),
		z.object({
			kind: z.literal("renameModule"),
			uuid: uuidSchema,
			// `.min(1)` guards against empty-string renames: the reducer would
			// happily install an empty id (producing a nameless entity) and the
			// event log would round-trip the corruption forever. Rejecting at the
			// schema boundary is the only layer that catches this before write.
			newId: z.string().min(1),
		}),
		z
			.object({
				kind: z.literal("updateModule"),
				uuid: uuidSchema,
				patch: mutationModuleUpdatePatchSchema,
				/** Restore a deleted form's setting only while the slot is empty. */
				expectNoSavedRegister: z.literal(true).optional(),
				/** Compare the saved setting and its use before changing its files. */
				unusedRegisterFiles: z
					.strictObject({
						operation: z.enum(["remove", "restore"]),
						expectEmitted: z.boolean(),
						saved: moduleSchema.shape.dormantRegistrationMedia.unwrap(),
					})
					.optional(),
				listedForm: z
					.strictObject({
						sourceUuid: uuidSchema,
						formUuid: uuidSchema,
						included: z.boolean(),
					})
					.optional(),
				ensureCaseListConfig: z.literal(true).optional(),
				caseSearchConfigOperation: z
					.enum([
						"enable",
						"disable-if-unused",
						"remove-if-no-authored-settings",
						"cleanup-after-final-input",
						"set-owner-only",
					])
					.optional(),
				caseSearchConfigValue: ownerOnlyCaseSearchConfigSchema.optional(),
				caseSearchConfigPatch: mutationCaseSearchConfigPatchSchema.optional(),
			})
			.superRefine((mutation, ctx) => {
				if (
					mutation.expectNoSavedRegister &&
					!mutation.patch.dormantRegistrationMedia
				)
					ctx.addIssue({
						code: "custom",
						path: ["expectNoSavedRegister"],
						message: "Restoring Register files requires the saved setting.",
					});
				if (
					mutation.unusedRegisterFiles &&
					(Object.keys(mutation.patch).length ||
						mutation.listedForm ||
						mutation.ensureCaseListConfig ||
						mutation.caseSearchConfigOperation ||
						mutation.caseSearchConfigPatch)
				)
					ctx.addIssue({
						code: "custom",
						path: ["unusedRegisterFiles"],
						message: "Changing unused Register files is a complete edit.",
					});
				if (
					mutation.listedForm &&
					(Object.keys(mutation.patch).length ||
						mutation.ensureCaseListConfig ||
						mutation.caseSearchConfigOperation ||
						mutation.caseSearchConfigPatch)
				)
					ctx.addIssue({
						code: "custom",
						path: ["listedForm"],
						message: "Changing which form is shown is a complete edit.",
					});
				if (
					mutation.ensureCaseListConfig &&
					Object.hasOwn(mutation.patch, "caseListConfig")
				) {
					ctx.addIssue({
						code: "custom",
						path: ["patch", "caseListConfig"],
						message:
							"A case-list ensure is its complete payload and cannot carry a duplicate config snapshot.",
					});
				}
				const operation = mutation.caseSearchConfigOperation;
				const semanticPatch = mutation.caseSearchConfigPatch;
				const ownsCaseSearchPayload =
					operation !== undefined || semanticPatch !== undefined;
				if (
					ownsCaseSearchPayload &&
					Object.hasOwn(mutation.patch, "caseSearchConfig")
				) {
					ctx.addIssue({
						code: "custom",
						path: ["patch", "caseSearchConfig"],
						message:
							"A Search semantic edit is its complete payload and cannot carry a duplicate whole-config patch.",
					});
				}
				if (semanticPatch !== undefined) {
					if (Object.keys(semanticPatch).length === 0) {
						ctx.addIssue({
							code: "custom",
							path: ["caseSearchConfigPatch"],
							message: "A semantic Search settings patch cannot be empty.",
						});
					}
					if (
						operation !== undefined ||
						mutation.caseSearchConfigValue !== undefined
					) {
						ctx.addIssue({
							code: "custom",
							path: ["caseSearchConfigPatch"],
							message:
								"A per-setting Search patch cannot be combined with another Search semantic operation.",
						});
					}
				}
				if (operation === undefined) {
					if (mutation.caseSearchConfigValue !== undefined) {
						ctx.addIssue({
							code: "custom",
							path: ["caseSearchConfigValue"],
							message:
								"A semantic Search value requires a caseSearchConfigOperation.",
						});
					}
					return;
				}
				if (operation === "set-owner-only") {
					if (mutation.caseSearchConfigValue === undefined) {
						ctx.addIssue({
							code: "custom",
							path: ["caseSearchConfigValue"],
							message:
								"An owner-only Search operation must carry the desired disabled assigned-case config.",
						});
					}
				} else if (mutation.caseSearchConfigValue !== undefined) {
					ctx.addIssue({
						code: "custom",
						path: ["caseSearchConfigValue"],
						message:
							"Only an owner-only Search operation may carry a semantic config value.",
					});
				}
			}),
		// Form
		z.object({
			kind: z.literal("addForm"),
			moduleUuid: uuidSchema,
			form: mutationFormSchema,
			/** The form this one now follows within the module, or `null` for
			 *  first. Absent appends. */
			after: uuidSchema.nullable().optional(),
		}),
		z.object({ kind: z.literal("removeForm"), uuid: uuidSchema }),
		// A same-module reorder splices within the module's membership array; a
		// cross-module move splices into the destination's.
		z.object({
			kind: z.literal("moveForm"),
			uuid: uuidSchema,
			toModuleUuid: uuidSchema,
			/** The uuid this form now follows within the target module, or `null`
			 *  for first. A cross-module move names a sibling in the DESTINATION. */
			after: uuidSchema.nullable(),
		}),
		z.object({
			kind: z.literal("renameForm"),
			uuid: uuidSchema,
			// See renameModule — reject empty ids at the schema boundary.
			newId: z.string().min(1),
		}),
		z
			.object({
				kind: z.literal("updateForm"),
				uuid: uuidSchema,
				patch: mutationFormUpdatePatchSchema,
				entryChange: formEntryChangeSchema.optional(),
				caseOperationChange: mutationCaseOperationChangeSchema.optional(),
				caseOperationPatch: mutationCaseOperationPatchSchema.optional(),
			})
			.superRefine((mutation, ctx) => {
				if (
					[
						mutation.caseOperationChange,
						mutation.caseOperationPatch,
						mutation.entryChange,
					].filter((value) => value !== undefined).length > 1
				) {
					ctx.addIssue({
						code: "custom",
						path: ["caseOperationPatch"],
						message: "A case-operation event carries one final change payload.",
					});
				}
			}),
		// After-submit links: form-owned entities whose array position is the
		// sequence, so add and move both say "after this link" (`null` first,
		// absent appends), exactly like Search inputs.
		z.strictObject({
			kind: z.literal("addFormLink"),
			formUuid: uuidSchema,
			link: mutationFormLinkSchema,
			/** The link this one now follows; `null` first, absent appends. */
			after: uuidSchema.nullable().optional(),
		}),
		z.strictObject({
			kind: z.literal("updateFormLink"),
			formUuid: uuidSchema,
			uuid: uuidSchema,
			patch: mutationFormLinkPatchSchema,
		}),
		z.strictObject({
			kind: z.literal("removeFormLink"),
			formUuid: uuidSchema,
			uuid: uuidSchema,
		}),
		z.strictObject({
			kind: z.literal("moveFormLink"),
			formUuid: uuidSchema,
			uuid: uuidSchema,
			/** The link this one now follows, or `null` for first. */
			after: uuidSchema.nullable(),
		}),
		// Where a form goes when no destination that may not run runs: one
		// slot, set whole.
		z.strictObject({
			kind: z.literal("setFormOtherwise"),
			formUuid: uuidSchema,
			/** The form's otherwise; `null` clears it. */
			otherwise: mutationFormOtherwiseSchema.nullable(),
		}),
		// Field
		z.strictObject({
			kind: z.literal("addField"),
			parentUuid: uuidSchema,
			field: addFieldFieldSchema,
			/** The sibling this field follows under `parentUuid`, or `null` for
			 *  first. Absent appends — the common case, and distinct from `null`
			 *  so "add at the top" stays expressible. */
			after: uuidSchema.nullable().optional(),
		}),
		z.object({ kind: z.literal("removeField"), uuid: uuidSchema }),
		// A same-parent reorder splices the field to a new position in its
		// parent's membership array; a cross-parent move splices it into the
		// destination's array and re-anchors references.
		z.object({
			kind: z.literal("moveField"),
			where: z.enum(["screen", "submission"]).optional(),
			uuid: uuidSchema,
			toParentUuid: uuidSchema,
			/** The uuid this field now follows under the target parent, or `null`
			 *  for first. A cross-parent move names a sibling in the DESTINATION. */
			after: uuidSchema.nullable(),
		}),
		// `updateField` is itself a per-`targetKind` discriminated union — see
		// `updateFieldArms` above. Zod v4 supports nesting one
		// `discriminatedUnion` inside another, which keeps both layers as
		// O(1) literal-keyed dispatch (kind → updateField → targetKind)
		// rather than falling back to a generic union scan.
		z.discriminatedUnion("targetKind", updateFieldArms),
		z.object({
			kind: z.literal("convertField"),
			uuid: uuidSchema,
			toKind: z.enum(fieldKinds),
			// Born options for a conversion INTO a select kind from a kind with
			// no options slot (text → single_select) — the select schemas
			// require `.min(1)` options the source can't carry, so the
			// reducer's reconcile would otherwise always fail. UUIDs are minted
			// at the batch-building layer so the reducer stays deterministic for
			// replay and peers. Ignored when the target kind has no options slot.
			optionsSource: selectOptionsSourceSchema.optional(),
			// A born label for a conversion INTO a kind that requires one from
			// a kind with none (a Hidden Value back to a question), so the
			// inverse of every offered conversion replays. Required by target
			// admission where the destination declares a label the current
			// kind lacks (`convertNeedsLabelSeed`); it never replaces a label
			// the field already has.
			label: proseTemplateSchema.optional(),
		}),
		// App-level
		z.object({ kind: z.literal("setAppName"), name: z.string() }),
		z.object({
			kind: z.literal("setConnectRoles"),
			roles: connectRolesSchema,
		}),
		// `logo` is `mediaAssetIdSchema.optional()` on the doc — there is no
		// stored `null`. The payload is `.nullable()` (not optional) so the
		// mutation always carries an explicit intent: an asset id sets the
		// logo, `null` clears it. The reducer maps `null → undefined` so the
		// cleared key drops off the doc rather than persisting as a literal
		// `null` the schema would reject.
		z.object({
			kind: z.literal("setAppLogo"),
			logo: mediaAssetIdSchema.nullable(),
		}),
		// A dedicated kind because the settings object is app-level and
		// exclusive. `settings` names only the keys it changes, so a switch
		// that sets one never writes over a peer's change to the other.
		z.object({
			kind: z.literal("setAppSettings"),
			settings: appSettingsPatchSchema,
		}),
		// App language identity and translation overlays. The canonical source
		// strings remain on their owning Blueprint entities; these commands edit
		// only the language catalog and target-language values. Identity-adding
		// kinds carry the structured identity object; reference kinds carry the
		// canonical tag it serializes to (`languageTag(identity)`). The
		// identity-adding kinds also carry the language's CommCare wire code,
		// an identity the producer mints (`lib/doc/languageMutations.ts`) and
		// the reducer stores as carried, never recomputing it on replay.
		z.object({
			kind: z.literal("relabelSourceLanguage"),
			language: appLanguageIdentitySchema,
			wireCode: languageWireCodeSchema,
		}),
		z.object({
			kind: z.literal("addLanguage"),
			language: appLanguageIdentitySchema,
			wireCode: languageWireCodeSchema,
		}),
		z.object({ kind: z.literal("removeLanguage"), code: languageTagSchema }),
		z.object({
			kind: z.literal("rebindLanguageCodes"),
			changes: z
				.array(
					z.strictObject({
						language: languageTagSchema,
						from: languageWireCodeSchema,
						to: languageWireCodeSchema,
					}),
				)
				.min(1),
		}),
		z.object({
			kind: z.literal("rebaseSourceLanguage"),
			from: languageTagSchema,
			to: languageTagSchema,
		}),
		z.object({
			kind: z.literal("setProjectLanguageDirection"),
			code: languageTagSchema,
			direction: z.enum(["ltr", "rtl"]),
		}),
		z.object({
			kind: z.literal("moveLanguage"),
			code: languageTagSchema,
			after: languageTagSchema.nullable(),
		}),
		z.object({
			kind: z.literal("setDefaultLanguage"),
			code: languageTagSchema,
		}),
		z.object({
			kind: z.literal("setTranslation"),
			language: languageTagSchema,
			unitId: translationUnitIdSchema,
			entry: translationEntrySchema.nullable(),
			// Historical replay may restore a formerly stale draft. Both the current
			// source and previous entry must match what the diff inspected.
			restoreAgainst: z
				.strictObject({
					sourceFingerprint: z.string().min(1),
					previous: translationEntrySchema.nullable(),
				})
				.optional(),
		}),
		z.object({
			kind: z.literal("reviewTranslation"),
			language: languageTagSchema,
			unitId: translationUnitIdSchema,
			expectedSourceFingerprint: z.string().min(1),
			sourceFingerprint: z.string().min(1),
			value: localizedValueSchema,
		}),
		// A case-property rename is an app-wide semantic operation, not a
		// field-id patch. Its batch is required to be exclusive at the admitted
		// batch boundary so the complete simultaneous relation is one durable,
		// invertible command.
		z.object({
			kind: z.literal("renameCaseProperties"),
			// Absent only on saved commands from before renames followed
			// inherited menus, hidden columns and links supplied by forms.
			referenceScope: z.literal("all").optional(),
			renames: z
				.array(
					z.strictObject({
						caseType: z.string().min(1),
						// Undo reverses the relation. Both endpoints are catalog keys.
						// Writers still have to pass their own schema after rewriting.
						from: readCasePropertyNameSchema,
						to: readCasePropertyNameSchema,
					}),
				)
				.min(1),
			// The writes, by their keys after the rename, that the rename gives
			// back the reading's mark (`CaseOperationWrite.reservedName`). A
			// rename drops the mark from a held write it renames
			// (`mutations/referenceRewrites.ts`); the inverse an undo records
			// (`casePropertyRenames.ts::invertCasePropertyRenameMutation`)
			// names each write it dropped from, so the undo puts the write back
			// as the reading held it, in the one batch the rename stands alone in.
			reservedNameWrites: z
				.array(
					z.strictObject({
						formUuid: uuidSchema,
						operationUuid: uuidSchema,
						key: caseWriteKeySchema,
						lookup: z.literal(true).optional(),
					}),
				)
				.min(1)
				.optional(),
		}),
		// ─── Granular case-type catalog ──────────────────────────────────────
		//
		// The catalog is keyed by `(case-type name, property name)`. These
		// fine-grained kinds let two members concurrently declare a type / add a
		// property / edit a property and merge by construction. There is no
		// whole-catalog mutation in the post-horizon dialect. Each
		// `setCaseTypeMeta` slot is nullable so a clear (`parent_type` /
		// `relationship`) crosses the JSON wire as an explicit `null`; the reducer
		// maps `null → delete`.
		z.object({ kind: z.literal("declareCaseType"), caseType: z.string() }),
		z.object({ kind: z.literal("retireCaseType"), caseType: z.string() }),
		z.object({
			kind: z.literal("addCaseProperty"),
			caseType: z.string(),
			property: casePropertySchema,
			after: readCasePropertyNameSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("setCaseProperty"),
			caseType: z.string(),
			property: casePropertySchema,
		}),
		z.object({
			kind: z.literal("moveCaseProperty"),
			caseType: z.string(),
			property: readCasePropertyNameSchema,
			after: readCasePropertyNameSchema.nullable(),
		}),
		z.object({
			kind: z.literal("removeCaseProperty"),
			caseType: z.string(),
			property: readCasePropertyNameSchema,
		}),
		z.object({
			kind: z.literal("setCaseTypeMeta"),
			relationChange: z
				.strictObject({
					action: z.enum(["add", "remove"]),
					edge: caseRelationSchema,
				})
				.optional(),
			caseType: z.string(),
			parent_type: z.string().nullable().optional(),
			relationship: z.enum(["child", "extension"]).nullable().optional(),
		}),
		// ─── User properties, user types, and personas ───────────────────────
		//
		// Three flat UUID-keyed collections (`lib/domain/users.ts`), each with
		// the same add / update / remove trio and a membership array. Adds state
		// their predecessor. No reorder gesture is exposed yet, so there is no
		// `move*` mutation; updates carry content only.
		//
		// Removal never cascades inside the reducer. A property removal
		// rewrites every value bag that referenced it, and a user-type removal
		// is refused while personas still reference it; both decisions are made
		// at the batch-building layer (`lib/doc/userMutations.ts`) and travel as
		// explicit granular mutations, so historical replay reduces an old
		// removal to the same doc it always did and a concurrent edit to a
		// different collection merges rather than being clobbered.
		z.object({
			kind: z.literal("addUserProperty"),
			property: userPropertySchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updateUserProperty"),
			uuid: uuidSchema,
			patch: userPropertyUpdatePatchSchema,
		}),
		z.object({ kind: z.literal("removeUserProperty"), uuid: uuidSchema }),
		z.object({
			kind: z.literal("addUserType"),
			userType: userTypeSchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updateUserType"),
			uuid: uuidSchema,
			patch: userTypeEntityUpdatePatchSchema,
			valuePatch: userDataValuePatchSchema.optional(),
		}),
		z.object({ kind: z.literal("removeUserType"), uuid: uuidSchema }),
		z.object({
			kind: z.literal("addPersona"),
			persona: personaSchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updatePersona"),
			uuid: uuidSchema,
			patch: personaEntityUpdatePatchSchema,
			valuePatch: userDataValuePatchSchema.optional(),
		}),
		z.object({ kind: z.literal("removePersona"), uuid: uuidSchema }),
		// ─── Organization levels and place-information fields ────────────────
		// The organization shape uses the same record + membership-array model
		// as worker information. A level's external code is create-once, so its
		// update schema deliberately has no `code` slot.
		z.object({
			kind: z.literal("addOrganizationLevel"),
			level: organizationLevelSchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updateOrganizationLevel"),
			uuid: uuidSchema,
			patch: organizationLevelUpdatePatchSchema,
		}),
		z.object({
			kind: z.literal("removeOrganizationLevel"),
			uuid: uuidSchema,
		}),
		z.object({
			kind: z.literal("addLocationProperty"),
			property: locationPropertySchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updateLocationProperty"),
			uuid: uuidSchema,
			patch: locationPropertyUpdatePatchSchema,
		}),
		z.object({
			kind: z.literal("removeLocationProperty"),
			uuid: uuidSchema,
		}),
		// ─── Human-applied automations ────────────────────────────────────────
		// Automation children are identity-keyed merge units. A peer editing one
		// criterion, recipient, event, update, or filter never replaces a sibling.
		z.object({
			kind: z.literal("addAutomation"),
			automation: automationSchema,
			after: uuidSchema.nullable().optional(),
		}),
		z.discriminatedUnion("targetKind", [
			z.strictObject({
				kind: z.literal("updateAutomation"),
				uuid: uuidSchema,
				targetKind: z.literal("case-update"),
				patch: automationCaseUpdatePatchSchema,
			}),
			z.strictObject({
				kind: z.literal("updateAutomation"),
				uuid: uuidSchema,
				targetKind: z.literal("conditional-alert"),
				patch: automationAlertUpdatePatchSchema,
			}),
		]),
		z.strictObject({
			kind: z.literal("removeAutomation"),
			uuid: uuidSchema,
			targetKind: z.enum(["case-update", "conditional-alert"]),
		}),
		z.strictObject({
			kind: z.literal("moveAutomation"),
			uuid: uuidSchema,
			targetKind: z.enum(["case-update", "conditional-alert"]),
			after: uuidSchema.nullable(),
		}),
		z.discriminatedUnion("targetKind", [
			z.strictObject({
				kind: z.literal("editAutomationItem"),
				automationUuid: uuidSchema,
				targetKind: z.literal("case-update"),
				edit: caseUpdateAutomationItemEditSchema,
			}),
			z.strictObject({
				kind: z.literal("editAutomationItem"),
				automationUuid: uuidSchema,
				targetKind: z.literal("conditional-alert"),
				edit: alertAutomationItemEditSchema,
			}),
		]),
		z.object({
			kind: z.literal("setAutomationSchedule"),
			uuid: uuidSchema,
			schedule: automationScheduleSchema,
		}),
		z.object({
			kind: z.literal("updateAutomationSchedule"),
			uuid: uuidSchema,
			patch: z
				.strictObject({
					repeatEvery:
						automationScheduleSchema.options[1].shape.repeatEvery.optional(),
					totalIterations:
						automationScheduleSchema.options[1].shape.totalIterations.optional(),
					startOffsetDays:
						automationScheduleSchema.options[1].shape.startOffsetDays.optional(),
					startDayOfWeek:
						automationScheduleSchema.options[1].shape.startDayOfWeek.optional(),
					start: automationScheduleSchema.options[1].shape.start.optional(),
				})
				.refine((value) => Object.keys(value).length > 0, {
					error: "Change at least one schedule field.",
				}),
		}),
		// ─── Granular case-list collections ──────────────────────────────────
		//
		// `caseListConfig.columns` / `.searchInputs` are membership arrays whose
		// position is NOT authoritative. Search inputs use their collection
		// sequence; columns use the case-list config's exact Results and Details
		// UUID permutations. Every kind is keyed by the owning module uuid + item
		// uuid, so concurrent edits merge. Column content updates preserve both
		// sequences and current visibility slots; each move or visibility mutation
		// changes only its named surface.
		// A config's absent -> present transition is the semantic ensure on
		// `updateModule` above.
		z.object({
			kind: z.literal("addColumn"),
			moduleUuid: uuidSchema,
			column: mutationColumnSchema,
			/**
			 * Where the column lands in each surface — the uuid it follows, or
			 * `null` for first. A column belongs to BOTH sequences from birth.
			 */
			afterInList: uuidSchema.nullable(),
			afterInDetail: uuidSchema.nullable(),
		}),
		z
			.strictObject({
				kind: z.literal("updateColumn"),
				moduleUuid: uuidSchema,
				uuid: uuidSchema,
				column: columnContentSchema.optional(),
				sortPatch: columnSortSchema.nullable().optional(),
				tilePatch: tileCellSchema.nullable().optional(),
				/**
				 * One screen's visibility. On Results it is the column's list
				 * state: `visible: true` shows it (and puts it back on the list),
				 * `visible: false` hides it, and `notOnList` beside a hide says
				 * whether the list still carries it (`false`) or the case's
				 * detail alone holds it (`true`); a hide that leaves `notOnList`
				 * out keeps whichever the column holds.
				 */
				visibilityPatch: z
					.strictObject({
						surface: z.enum(["list", "detail"]),
						visible: z.boolean(),
						notOnList: z.boolean().optional(),
					})
					.optional(),
			})
			.superRefine((mutation, ctx) => {
				const visibility = mutation.visibilityPatch;
				if (
					visibility?.notOnList !== undefined &&
					(visibility.surface !== "list" || visibility.visible)
				) {
					ctx.addIssue({
						code: "custom",
						message:
							"A column's notOnList is set only by hiding it from Results.",
					});
				}
				const payloadCount = [
					mutation.column,
					mutation.sortPatch,
					mutation.tilePatch,
					mutation.visibilityPatch,
				].filter((value) => value !== undefined).length;
				if (payloadCount !== 1) {
					ctx.addIssue({
						code: "custom",
						message:
							"A column update carries exactly one content, sort, tile, or visibility payload.",
					});
				}
			}),
		z.object({
			kind: z.literal("removeColumn"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
		}),
		/**
		 * Move a column within ONE surface. Results and Details are independent
		 * sequences, so a move names which one it is reordering; the other is
		 * untouched, which is what lets two authors reorder the two surfaces at
		 * once without either losing the other's change.
		 */
		z.object({
			kind: z.literal("moveColumn"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
			surface: z.enum(["list", "detail"]),
			/** The uuid this column now follows, or `null` for first. */
			after: uuidSchema.nullable(),
		}),
		z.object({
			kind: z.literal("addSearchInput"),
			moduleUuid: uuidSchema,
			searchInput: mutationSearchInputSchema,
			/** The uuid this input now follows; `null` first, absent appends. */
			after: uuidSchema.nullable().optional(),
		}),
		z.strictObject({
			kind: z.literal("updateSearchInput"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
			searchInput: searchInputContentSchema,
		}),
		z.object({
			kind: z.literal("removeSearchInput"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
		}),
		z.object({
			kind: z.literal("moveSearchInput"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
			/** The uuid this input now follows, or `null` for first. */
			after: uuidSchema.nullable(),
		}),
		// Presence-only Search transitions and final-input cleanup are the semantic
		// `updateModule` operations above.
		// The module's case-list metadata that is NOT a membership array — the
		// always-on `filter` predicate, selection behavior, and the tile.
		// Each slot is nullable so a clear crosses the JSON wire as `null`.
		z.strictObject({
			kind: z.literal("addCalculatedSort"),
			moduleUuid: uuidSchema,
			sort: calculatedSortSchema,
		}),
		z.strictObject({
			kind: z.literal("updateCalculatedSort"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
			after: uuidSchema.nullable().optional(),
			patch: z.strictObject({
				expression: calculatedSortSchema.shape.expression.optional(),
				direction: calculatedSortSchema.shape.direction.optional(),
				priority: calculatedSortSchema.shape.priority.optional(),
				comparator: calculatedSortSchema.shape.comparator.nullable(),
				blanks: calculatedSortSchema.shape.blanks.nullable(),
				label: calculatedSortSchema.shape.label.nullable(),
				/** Left out, clearing the name keeps it as the inactive name and
				 *  setting one drops that. A value or `null` says which it is. */
				inactiveLabel: calculatedSortSchema.shape.inactiveLabel.nullable(),
				savedLabelTexts: calculatedSortSchema.shape.savedLabelTexts.nullable(),
			}),
		}),
		z.strictObject({
			kind: z.literal("removeCalculatedSort"),
			moduleUuid: uuidSchema,
			uuid: uuidSchema,
		}),
		z.object({
			kind: z.literal("setCaseListMeta"),
			uuid: uuidSchema,
			patch: z.strictObject({
				savedNamedTileSortRows: z
					.array(uuidSchema)
					.min(2)
					.nullable()
					.optional(),
				filter: mutationConditionSchema.nullable().optional(),
				listCondition: mutationConditionSchema.nullable().optional(),
				searchCondition: mutationConditionSchema.nullable().optional(),
				searchInputGroups: z
					.array(searchInputGroupSchema)
					.min(1)
					.nullable()
					.optional(),
				searchGroupAssignments: z
					.array(
						z.strictObject({
							input: uuidSchema,
							group: uuidSchema.nullable(),
						}),
					)
					.optional(),
				additionalCaseTypes: otherRecordTypesSchema.nullable().optional(),
				searchFilterEdit: z
					.discriminatedUnion("operation", [
						z.strictObject({
							operation: z.literal("add"),
							filter: searchFilterSchema,
							after: uuidSchema.nullable().optional(),
						}),
						z.strictObject({
							operation: z.literal("edit"),
							uuid: uuidSchema,
							patch: z.union([
								searchValueFilterSchema.omit({ uuid: true }).partial(),
								searchOrderFilterSchema.pick({ order: true }),
							]),
						}),
						z
							.strictObject({
								operation: z.literal("replace"),
								uuid: uuidSchema,
								filter: searchFilterSchema,
							})
							.refine((edit) => edit.uuid === edit.filter.uuid, {
								error: "Keep the identity of the search setting being changed.",
							}),
						z.strictObject({
							operation: z.literal("move"),
							uuid: uuidSchema,
							after: uuidSchema.nullable(),
						}),
						z.strictObject({
							operation: z.literal("remove"),
							uuid: uuidSchema,
						}),
					])
					.optional(),
				selection: caseSelectionSchema.nullable().optional(),
				tile: caseTileLayoutSchema.nullable().optional(),
				detailTabs: detailTabsSchema.nullable().optional(),
				detailTile: detailTileSchema.nullable().optional(),
				contextAboveForm: caseFormContextSchema.nullable().optional(),
				emptyText: caseListWordingSchema.nullable().optional(),
				selectButtonText: caseListWordingSchema.nullable().optional(),
				optimizations: z.literal(true).nullable().optional(),
				deviceLookup: caseListDeviceLookupSchema.nullable().optional(),
				lookupHeadingSources: lookupHeadingSourcesSchema.nullable().optional(),
			}),
		}),
		// The module's case list as its own menu entry, set whole as
		// `setModuleMedia` sets both media slots at once.
		z.object({
			kind: z.literal("setCaseListMenuItem"),
			uuid: uuidSchema,
			/** The whole entry, or `null` to take it off the menu. */
			item: caseListMenuItemSchema.nullable(),
		}),
		// ─── Granular select options ─────────────────────────────────────────
		//
		// A select field's `options` array IS the sequence, keyed by per-option
		// `uuid` for identity. The reducers rewrite `options` on the draft and
		// never re-parse the field through `fieldSchema`, so a `removeOption`
		// that takes the last option reaches the commit gate as a select with
		// no options (`SELECT_NO_OPTIONS`).
		z.object({
			kind: z.literal("addOption"),
			fieldUuid: uuidSchema,
			option: selectOptionSchema,
			/** The uuid this option now follows; `null` first, absent appends. */
			after: uuidSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("updateOption"),
			fieldUuid: uuidSchema,
			uuid: uuidSchema,
			option: selectOptionSchema,
		}),
		z.object({
			kind: z.literal("removeOption"),
			fieldUuid: uuidSchema,
			uuid: uuidSchema,
		}),
		z.object({
			kind: z.literal("moveOption"),
			fieldUuid: uuidSchema,
			uuid: uuidSchema,
			/** The uuid this option now follows, or `null` for first. */
			after: uuidSchema.nullable(),
		}),
		// ─── Media slots — dedicated clear-safe kinds ────────────────────────
		//
		// Media slots are deliberately OFF the generic field-edit surface
		// (`toolSchemaGenerator.ts` drops `media`), so they ride their own kinds
		// rather than an `updateField` / `updateModule` / `updateForm` patch.
		// Each carries an explicit on-wire `null` and maps it to `undefined`
		// INSIDE the reducer, so both set and clear cross the wire intact (a
		// generic patch's clear travels as `null` too — `JSON.stringify` DROPS
		// `undefined`-valued keys, so a clear can only ever be `null` on the
		// wire). Mirrors `setAppLogo`.
		//
		z
			.object({
				kind: z.literal("setFieldMedia"),
				sharedOnly: z.literal(true).optional(),
				fieldUuid: uuidSchema,
				slot: z.enum(FIELD_MEDIA_SLOTS),
				language: languageTagSchema.optional(),
				optionUuid: uuidSchema.optional(),
				languageEntry: translatedMediaSchema.nullable().optional(),
				media: mediaSchema.nullable(),
			})
			.refine(
				// Only a question's label plays an inline video.
				(mut) =>
					(mut.slot === "label" && mut.optionUuid === undefined) ||
					(!holdsLabelOnlyMedia(mut.media ?? undefined) &&
						mut.languageEntry?.videoInline === undefined),
				{ message: LABEL_ONLY_MEDIA_MESSAGE },
			),
		z.object({
			kind: z.literal("setModuleMedia"),
			useDefaultFile: navigationDefaultFileEditSchema.optional(),
			language: languageTagSchema.optional(),
			caseListItem: z.literal(true).optional(),
			languageEntry: navigationLanguageEntrySchema(iconRefSchema)
				.nullable()
				.optional(),
			uuid: uuidSchema,
			icon: iconRefSchema.nullable().optional(),
			audioLabel: mediaAssetIdSchema.nullable().optional(),
		}),
		z.object({
			kind: z.literal("setFormMedia"),
			useDefaultFile: navigationDefaultFileEditSchema.optional(),
			language: languageTagSchema.optional(),
			registrationOf: uuidSchema.optional(),
			languageEntry: navigationLanguageEntrySchema(iconRefSchema)
				.nullable()
				.optional(),
			uuid: uuidSchema,
			icon: iconRefSchema.nullable().optional(),
			audioLabel: mediaAssetIdSchema.nullable().optional(),
		}),
		// ─── Held placements ─────────────────────────────────────────────
		holdPlacementsMutationSchema,
	] as const;
	const strictMutationArms = mutationArms.map((arm) =>
		arm instanceof z.ZodObject ? arm.strict() : arm,
	) as unknown as typeof mutationArms;
	const schema = z.discriminatedUnion("kind", strictMutationArms);
	// Placement is a rule about the untouched envelope, including subtrees that
	// an object arm would otherwise strip. Validate that raw value first, then
	// hand the SAME input to the discriminated union and return only the union's
	// output. Do not express this as an intersection: Zod 4 merges intersection
	// outputs and can accept a nested strict-object failure when the other branch
	// returns the raw or stripped object.
	const rawInputGuardedSchema = prevalidateRawMutationInput(schema);

	return Object.assign(rawInputGuardedSchema, {
		// Preserve the useful arm-level inspection surface for grammar tests.
		options: schema.options,
	});
}

/** The single canonical mutation envelope. */
export const mutationSchema = createMutationSchema(finalMutationFamily);

export type Mutation = z.infer<typeof mutationSchema>;

// ─── MutationResult ────────────────────────────────────────────────────
//
// Reducers are deterministic state transitions. A mutation they apply
// returns `undefined`. A mutation whose result the stored shape cannot hold
// (a case-change patch that leaves the change without a slot its action
// needs, a question patch the question's kind cannot hold) changes nothing
// and returns its refusal; the commit gate refuses the whole batch on it
// (`prepareMutationCandidate`), so a batch never commits with one of its
// edits left out. Replaying an accepted log never meets one.
// A guarded reduction also reports when replay would overwrite an earlier
// field edit. Replay still reproduces the historical document in this case.
export type MutationRefusal =
	| {
			readonly refused: "field-patch-overwrites-edit";
			readonly fieldUuid: Uuid;
			readonly slot: string;
	  }
	| {
			readonly refused: "case-operation-incomplete";
			readonly formUuid: Uuid;
			readonly operationUuid: Uuid;
	  }
	| { readonly refused: "field-patch-invalid"; readonly fieldUuid: Uuid };
export type MutationResult = undefined | MutationRefusal;
