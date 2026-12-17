// lib/domain/blueprint.ts
//
// The normalized blueprint document — single source of truth for the
// builder's domain state. This is the persisted shape (decomposed into
// per-entity rows and recomposed on load — no nested-tree conversion).
// In-memory representation matches the persisted one, minus the
// `fieldParent` reverse index which is rebuilt from `fieldOrder` on
// load.

import { z } from "zod";
import { automationNestedUuids, automationSchema } from "./automations";
import { readCasePropertyNameSchema } from "./casePropertyName";
import {
	type CasePropertyDataType,
	casePropertyDataTypeSchema,
	casePropertyDataTypes,
} from "./casePropertyTypes";
import { caseRelationSchema } from "./caseRelations";
import { fieldSchema, isContainer } from "./fields";
import {
	CONNECT_ROLES,
	type ConnectRole,
	connectActivityIdLimit,
	connectActivityRole,
	missingConnectRoleMessage,
} from "./fields/connectActivity";
import { formSchema } from "./forms";
import {
	installationProfileChangeSchema,
	installationProfileSchema,
} from "./installationProfiles";
import {
	appLocalizationSchema,
	effectiveAppLocalization,
} from "./localization";
import { retainedMediaPlacementSchema } from "./mediaPlacement";
import { projectedModulePreorder } from "./moduleHierarchy";
import { isOwnerOnlyCaseSearchConfig, moduleSchema } from "./modules";
import { mediaAssetIdSchema } from "./multimedia";
import {
	locationPropertySchema,
	organizationLevelSchema,
} from "./organization";
import { PLATFORMS } from "./platforms";
import { catalogProseTemplateSchema } from "./prose";
import { ownRecordSchema } from "./records";
import { requiredAndroidAppsSchema } from "./requiredAndroidApps";
import { personaSchema, userPropertySchema, userTypeSchema } from "./users";
import { type Uuid, uuidSchema } from "./uuid";

// Re-exports — `casePropertyDataTypes` / `CasePropertyDataType` /
// `casePropertyDataTypeSchema` live at the leaf
// `./casePropertyTypes` so the predicate AST + the structured
// `Module` schema can pull them without a cycle through the rest
// of the case-type definitions in this file. Surfaced from the
// blueprint barrel so existing `@/lib/domain` consumers see the
// same names without an import-path migration.
export {
	type CasePropertyDataType,
	casePropertyDataTypeSchema,
	casePropertyDataTypes,
};

// Case type schemas — moved verbatim from lib/schemas/blueprint.ts.

export const casePropertySchema = z.strictObject({
	name: readCasePropertyNameSchema,
	label: catalogProseTemplateSchema,
	data_type: casePropertyDataTypeSchema.optional(),
	hint: catalogProseTemplateSchema.optional(),
	options: z
		.array(
			z.strictObject({ value: z.string(), label: catalogProseTemplateSchema }),
		)
		.optional(),
});
export type CaseProperty = z.infer<typeof casePropertySchema>;

export const caseTypeSchema = z.strictObject({
	name: z.string(),
	properties: z.array(casePropertySchema),
	parent_type: z.string().optional(),
	relations: z.array(caseRelationSchema).min(1).optional(),
	relationship: z.enum(["child", "extension"]).optional(),
});
export type CaseType = z.infer<typeof caseTypeSchema>;

export { CONNECT_ROLES, type ConnectRole };

/** The one user-facing name of each Connect role, shared by every surface. */
export const CONNECT_ROLE_LABELS: Readonly<Record<ConnectRole, string>> = {
	learn: "Learn",
	deliver: "Deliver",
};

/**
 * The name an app carries when its creator supplied no non-blank one.
 *
 * A real authored name, written through the same `setAppName` mutation as every
 * later rename — never a display fallback applied at read time. The validator's
 * `EMPTY_APP_NAME` soundness rule is what makes a blank name impossible to
 * commit, so every reader can print `appName` without a blank-name branch.
 */
export const APP_GENESIS_FALLBACK_NAME = "Untitled";

/**
 * The app's settings: what a worker's home screen offers (`showSavedForms`,
 * the Android home screen; `showIncompleteForms`, on Android and in Web
 * Apps; both written on every export) and where workers use the app
 * (`runsOnlyOn`). Absent `runsOnlyOn` is Web Apps and Android, which a new
 * app declares; `"web-apps"` or `"android"` narrows it to one platform. The
 * author chooses it and nothing infers it from a feature;
 * `platforms.ts::declaredPlatforms` is the one reader of its meaning.
 * `setAppSettings` patches the object.
 */
const projectSearchName = z.string().trim().min(1);
const projectSearchEdit = z.discriminatedUnion("operation", [
	z.strictObject({
		operation: z.literal("add"),
		uuid: uuidSchema,
		name: projectSearchName,
	}),
	z.strictObject({
		operation: z.literal("rename"),
		uuid: uuidSchema,
		name: projectSearchName,
	}),
	z.strictObject({ operation: z.literal("remove"), uuid: uuidSchema }),
]);

export const appSettingsSchema = z.strictObject({
	/** Physical HQ order when different from Builder preorder with folded
	 * registration menus appended. A folded menu is named by its form UUID. */
	retainedMenuOrder: z.array(uuidSchema).min(1).optional(),
	captureLocation: z.literal(true).optional(),
	caseSharing: z.boolean().optional(),
	/** Searches that a connected project space runs. Only the display name
	 * lives here; the destination owns the query and its connection. */
	projectSearches: ownRecordSchema(
		uuidSchema,
		z.strictObject({ name: projectSearchName }),
	).optional(),
	retainedMediaPlacements: z
		.array(retainedMediaPlacementSchema)
		.min(1)
		.optional(),
	/** When HQ supplies an unindexed tree, remember whether its profile
	 * requests indexing that the project space does not currently enable. */
	searchResultMode: z.enum(["unindexed", "indexing-unavailable"]).optional(),
	installationProfiles: ownRecordSchema(
		uuidSchema,
		installationProfileSchema,
	).optional(),
	showSavedForms: z.boolean(),
	showIncompleteForms: z.boolean(),
	firstMenuLayout: z.literal("grid").optional(),
	formMenuLayout: z.enum(["grid", "individual"]).optional(),
	runsOnlyOn: z.enum(PLATFORMS).optional(),
	requiredAndroidApps: requiredAndroidAppsSchema.min(1).optional(),
});
export type AppSettings = z.infer<typeof appSettingsSchema>;

/**
 * A `setAppSettings` patch: each named key replaces its value, a key left out
 * keeps the document's, and `runsOnlyOn: null` clears the declaration to Web
 * Apps and Android (`JSON.stringify` drops `undefined`, so a clear travels as
 * `null`, as `setAppLogo`'s does).
 */
export const appSettingsPatchSchema = z
	.strictObject({
		captureLocation: z.boolean().optional(),
		retainedMenuOrder: z.array(uuidSchema).min(1).nullable().optional(),
		caseSharing: z.boolean().nullable().optional(),
		projectSearch: projectSearchEdit.optional(),
		installationProfile: installationProfileChangeSchema.optional(),
		/** The production HQ reader records placement alongside the document. */
		retainedMediaPlacements: appSettingsSchema.shape.retainedMediaPlacements
			.unwrap()
			.nullable()
			.optional(),
		searchResultMode: appSettingsSchema.shape.searchResultMode.nullable(),
		showSavedForms: z.boolean().optional(),
		showIncompleteForms: z.boolean().optional(),
		firstMenuLayout: z.literal("grid").nullable().optional(),
		formMenuLayout: z.enum(["grid", "individual"]).nullable().optional(),
		runsOnlyOn: z.enum(PLATFORMS).nullable().optional(),
		requiredAndroidApps: requiredAndroidAppsSchema.optional(),
	})
	.refine(
		(patch) => Object.values(patch).some((value) => value !== undefined),
		{
			error: "Change at least one app setting.",
		},
	);
export type AppSettingsPatch = z.infer<typeof appSettingsPatchSchema>;

/** What a new app holds: neither list, since a list is a screen on the
 *  worker's home and an app holds only what its author chose. */
export const NEW_APP_SETTINGS: Readonly<AppSettings> = Object.freeze({
	showSavedForms: false,
	showIncompleteForms: false,
});

export const connectRolesSchema = z
	.array(z.enum(CONNECT_ROLES))
	.max(2)
	.refine(
		(roles) =>
			roles.length < 2 || (roles[0] === "learn" && roles[1] === "deliver"),
		{ error: "Each Connect role can be selected once." },
	);

const blueprintDocObjectSchema = z.strictObject({
	appId: z.string(),
	appName: z.string(),
	connectRoles: connectRolesSchema,
	caseTypes: z.array(caseTypeSchema).nullable(),
	/**
	 * Optional app-level target-language overlay. Absence is the exact legacy
	 * single-English state; canonical source strings stay on their ordinary
	 * owning entities rather than being duplicated here.
	 */
	localization: appLocalizationSchema.optional(),
	/** What the worker's home screen offers and where the app runs (`appSettingsSchema`). */
	appSettings: appSettingsSchema,

	modules: ownRecordSchema(uuidSchema, moduleSchema),
	forms: ownRecordSchema(uuidSchema, formSchema),
	fields: ownRecordSchema(uuidSchema, fieldSchema),

	moduleOrder: z.array(uuidSchema),
	formOrder: ownRecordSchema(uuidSchema, z.array(uuidSchema)),
	fieldOrder: ownRecordSchema(uuidSchema, z.array(uuidSchema)),

	/**
	 * App-level logo for the web-apps surface. A single image —
	 * no audio, no per-language variants — shown on the login
	 * and home screens. Android-only logo slots are out of scope
	 * for Nova's web-apps target.
	 */
	logo: mediaAssetIdSchema.optional(),

	/**
	 * Who runs the app (`./users.ts`): the user-data property catalog,
	 * the user types built on it, and the named preview personas that
	 * act as those types.
	 *
	 * Each is a UUID-keyed record paired with a membership array that IS
	 * its sequence, the same shape `moduleOrder` / `formOrder` use. Both
	 * slots are OPTIONAL and omitted when empty, so an app that declares
	 * none serializes byte-identically to one authored before they
	 * existed. Read them through `userPropertiesOf` / `userTypesOf` /
	 * `personasOf` rather than defaulting at the call site.
	 *
	 * The record and its array cannot silently disagree: `assembleBlueprint`
	 * throws on exactly that mismatch, which is the guard the hierarchical
	 * collections have always relied on.
	 */
	userProperties: ownRecordSchema(uuidSchema, userPropertySchema).optional(),
	userPropertyOrder: z.array(uuidSchema).optional(),
	userTypes: ownRecordSchema(uuidSchema, userTypeSchema).optional(),
	userTypeOrder: z.array(uuidSchema).optional(),
	personas: ownRecordSchema(uuidSchema, personaSchema).optional(),
	personaOrder: z.array(uuidSchema).optional(),

	/** The app-authored shape of its organization. Location rows live in
	 * the app-scoped organization store, not in BlueprintDoc. */
	organizationLevels: ownRecordSchema(
		uuidSchema,
		organizationLevelSchema,
	).optional(),
	organizationLevelOrder: z.array(uuidSchema).optional(),
	locationProperties: ownRecordSchema(
		uuidSchema,
		locationPropertySchema,
	).optional(),
	locationPropertyOrder: z.array(uuidSchema).optional(),

	/** Human-applied HQ rules and alerts. Preview only evaluates current
	 * matches; it never runs these schedules. */
	automations: ownRecordSchema(uuidSchema, automationSchema).optional(),
	automationOrder: z.array(uuidSchema).optional(),

	// fieldParent is NOT persisted — derived from fieldOrder on load.
});

type BlueprintTopologyInput = z.output<typeof blueprintDocObjectSchema>;

export interface BlueprintTopologyIssue {
	readonly path: readonly (string | number)[];
	readonly message: string;
}

function topologyIssue(
	issues: BlueprintTopologyIssue[],
	path: readonly (string | number)[],
	message: string,
): void {
	issues.push({ path, message });
}

/**
 * The one normalized-document closure proof.
 *
 * Records own identity; membership arrays own both parentage and sequence.
 * This function deliberately reports every deterministic finding in collection
 * order so the domain parser, commit gate, validator, assembly, and
 * decomposition cannot disagree about which topology is constructible.
 */
export function blueprintTopologyIssues(
	doc: BlueprintTopologyInput,
): readonly BlueprintTopologyIssue[] {
	const issues: BlueprintTopologyIssue[] = [];
	const globalIdentities = new Map<string, string>();
	const registerIdentity = (
		uuid: string,
		kind: string,
		path: readonly (string | number)[],
	): void => {
		const previous = globalIdentities.get(uuid);
		if (previous !== undefined) {
			topologyIssue(
				issues,
				path,
				`Authored uuid ${uuid} appears in both ${previous} and ${kind}.`,
			);
		} else {
			globalIdentities.set(uuid, kind);
		}
	};
	const registerRecord = (
		recordName: string,
		record: Readonly<Record<string, { readonly uuid: string }>>,
	): void => {
		for (const [key, entity] of Object.entries(record)) {
			if (key !== entity.uuid) {
				topologyIssue(
					issues,
					[recordName, key, "uuid"],
					`${recordName} record key ${key} must equal embedded uuid ${entity.uuid}.`,
				);
			}
			registerIdentity(entity.uuid, recordName, [recordName, key]);
		}
	};

	for (const key of Object.keys(doc.appSettings.projectSearches ?? {}))
		registerIdentity(key, "projectSearch", [
			"appSettings",
			"projectSearches",
			key,
		]);
	const languages = new Set(
		effectiveAppLocalization(doc.localization).languageOrder,
	);
	for (const [key, profile] of Object.entries(
		doc.appSettings.installationProfiles ?? {},
	)) {
		const path = ["appSettings", "installationProfiles", key];
		registerIdentity(profile.uuid, "installation profile", path);
		if (profile.uuid !== key)
			topologyIssue(
				issues,
				path,
				"The installation profile must keep its identity.",
			);
		for (const language of profile.languages) {
			if (!languages.has(language))
				topologyIssue(
					issues,
					[...path, "languages"],
					`“${profile.name || "Unnamed profile"}” uses ${language}. You can choose a different language in the installation profile before removing it from the app.`,
				);
		}
	}
	registerRecord("modules", doc.modules);
	registerRecord("forms", doc.forms);
	registerRecord("fields", doc.fields);
	registerRecord("userProperties", doc.userProperties ?? {});
	registerRecord("userTypes", doc.userTypes ?? {});
	registerRecord("personas", doc.personas ?? {});
	registerRecord("organizationLevels", doc.organizationLevels ?? {});
	registerRecord("locationProperties", doc.locationProperties ?? {});
	registerRecord("automations", doc.automations ?? {});

	for (const [moduleUuid, module] of Object.entries(doc.modules)) {
		const config = module.caseSearchConfig;
		if (config && "projectSearch" in config && config.projectSearch) {
			const path = ["modules", moduleUuid, "caseSearchConfig", "projectSearch"];
			if (
				!Object.hasOwn(
					doc.appSettings.projectSearches ?? {},
					config.projectSearch.searchUuid,
				)
			)
				topologyIssue(
					issues,
					[...path, "searchUuid"],
					"Choose a project search that this app uses.",
				);
			for (const [index, parameter] of config.projectSearch.defaults.entries())
				registerIdentity(parameter.uuid, "search parameter", [
					...path,
					"defaults",
					index,
					"uuid",
				]);
			if (
				!config.projectSearch.defaults.length &&
				!module.caseListConfig?.searchInputs.length
			)
				topologyIssue(
					issues,
					path,
					"Add a search field or a starting parameter so workers can run this search.",
				);
		}
		if (
			isOwnerOnlyCaseSearchConfig(module.caseSearchConfig) &&
			((module.caseListConfig?.searchInputs.length ?? 0) > 0 ||
				(module.caseListConfig?.searchFilters?.length ?? 0) > 0)
		) {
			topologyIssue(
				issues,
				["modules", moduleUuid, "caseSearchConfig", "searchActionEnabled"],
				"Owner-only case availability cannot coexist with Search inputs.",
			);
		}
		const caseListConfig = module.caseListConfig;
		for (const [index, column] of (caseListConfig?.columns ?? []).entries()) {
			registerIdentity(column.uuid, "case-list column", [
				"modules",
				moduleUuid,
				"caseListConfig",
				"columns",
				index,
				"uuid",
			]);
		}
		if (caseListConfig !== undefined) {
			const columnUuids = new Set(
				caseListConfig.columns.map((column) => column.uuid),
			);
			const validateColumnOrder = (
				orderName: "listColumnOrder" | "detailColumnOrder",
				order: readonly Uuid[],
			): void => {
				const seen = new Set<Uuid>();
				for (const [index, uuid] of order.entries()) {
					const path = [
						"modules",
						moduleUuid,
						"caseListConfig",
						orderName,
						index,
					] as const;
					if (seen.has(uuid)) {
						topologyIssue(
							issues,
							path,
							`${orderName} contains duplicate column ${uuid}.`,
						);
					}
					seen.add(uuid);
					if (!columnUuids.has(uuid)) {
						topologyIssue(
							issues,
							path,
							`${orderName} member ${uuid} does not exist in columns.`,
						);
					}
				}
				for (const column of caseListConfig.columns) {
					if (!seen.has(column.uuid)) {
						topologyIssue(
							issues,
							["modules", moduleUuid, "caseListConfig", "columns", column.uuid],
							`Column ${column.uuid} is absent from ${orderName}.`,
						);
					}
				}
			};
			validateColumnOrder("listColumnOrder", caseListConfig.listColumnOrder);
			validateColumnOrder(
				"detailColumnOrder",
				caseListConfig.detailColumnOrder,
			);
		}
		for (const [index, input] of (
			caseListConfig?.searchInputs ?? []
		).entries()) {
			registerIdentity(input.uuid, "Search input", [
				"modules",
				moduleUuid,
				"caseListConfig",
				"searchInputs",
				index,
				"uuid",
			]);
		}
	}
	for (const [formUuid, form] of Object.entries(doc.forms)) {
		for (const [index, row] of (form.shadowOf?.selections ?? []).entries()) {
			if (row.kind === "add")
				registerIdentity(row.uuid, "Form selection", [
					"forms",
					formUuid,
					"shadowOf",
					"selections",
					index,
					"uuid",
				]);
		}
		for (const [index, row] of (form.caseSelections ?? []).entries())
			registerIdentity(row.uuid, "form selection", [
				"forms",
				formUuid,
				"caseSelections",
				index,
				"uuid",
			]);
		for (const [index, row] of (form.computedDatums ?? []).entries())
			registerIdentity(row.uuid, "entry value", [
				"forms",
				formUuid,
				"computedDatums",
				index,
				"uuid",
			]);
		for (const [index, operation] of (form.caseOperations ?? []).entries()) {
			registerIdentity(operation.uuid, "case operation", [
				"forms",
				formUuid,
				"caseOperations",
				index,
				"uuid",
			]);
		}
		for (const [index, link] of (form.formLinks ?? []).entries()) {
			registerIdentity(link.uuid, "form link", [
				"forms",
				formUuid,
				"formLinks",
				index,
				"uuid",
			]);
		}
		if (form.otherwise?.kind === "link")
			registerIdentity(form.otherwise.uuid, "form link", [
				"forms",
				formUuid,
				"otherwise",
				"uuid",
			]);
	}
	for (const [fieldUuid, field] of Object.entries(doc.fields)) {
		if (!("optionsSource" in field) || field.optionsSource.kind !== "inline") {
			continue;
		}
		for (const [index, option] of field.optionsSource.options.entries()) {
			registerIdentity(option.uuid, "select option", [
				"fields",
				fieldUuid,
				"optionsSource",
				"options",
				index,
				"uuid",
			]);
		}
	}
	for (const [automationUuid, automation] of Object.entries(
		doc.automations ?? {},
	)) {
		for (const [index, uuid] of automationNestedUuids(automation).entries()) {
			registerIdentity(uuid, "automation child", [
				"automations",
				automationUuid,
				"children",
				index,
			]);
		}
	}

	for (const field of Object.values(doc.fields)) {
		if (field.kind !== "connect_activity") continue;
		const kind = field.activity.kind;
		const role = connectActivityRole(kind);
		if (!doc.connectRoles.includes(role))
			topologyIssue(
				issues,
				["fields", field.uuid, "activity"],
				missingConnectRoleMessage(field.id, role),
			);
		const limit = connectActivityIdLimit(kind);
		if (limit !== undefined && field.id.length > limit)
			topologyIssue(
				issues,
				["fields", field.uuid, "id"],
				`This Connect activity can use an ID up to ${limit} characters long.`,
			);
	}

	const exactSequence = (
		recordName: string,
		record: Readonly<Record<string, unknown>>,
		sequenceName: string,
		sequence: readonly string[],
	): void => {
		const seen = new Set<string>();
		for (const [index, uuid] of sequence.entries()) {
			if (seen.has(uuid)) {
				topologyIssue(
					issues,
					[sequenceName, index],
					`${sequenceName} contains duplicate member ${uuid}.`,
				);
			}
			seen.add(uuid);
			if (!Object.hasOwn(record, uuid)) {
				topologyIssue(
					issues,
					[sequenceName, index],
					`${sequenceName} member ${uuid} does not exist in ${recordName}.`,
				);
			}
		}
		for (const uuid of Object.keys(record)) {
			if (!seen.has(uuid)) {
				topologyIssue(
					issues,
					[recordName, uuid],
					`${recordName} member ${uuid} is absent from ${sequenceName}.`,
				);
			}
		}
	};

	exactSequence("modules", doc.modules, "moduleOrder", doc.moduleOrder);

	for (const moduleUuid of doc.moduleOrder) {
		const module = doc.modules[moduleUuid];
		if (module === undefined || module.parentModuleUuid === undefined) continue;
		const parentUuid = module.parentModuleUuid;
		const parent = doc.modules[parentUuid];
		if (parent === undefined) {
			topologyIssue(
				issues,
				["modules", moduleUuid, "parentModuleUuid"],
				`Module ${moduleUuid} names missing parent module ${parentUuid}.`,
			);
			continue;
		}
		if (parentUuid === moduleUuid) {
			topologyIssue(
				issues,
				["modules", moduleUuid, "parentModuleUuid"],
				`Module ${moduleUuid} cannot be its own parent.`,
			);
		}
		if (parent.parentModuleUuid !== undefined) {
			topologyIssue(
				issues,
				["modules", moduleUuid, "parentModuleUuid"],
				`Module ${moduleUuid} cannot be nested under child module ${parentUuid}.`,
			);
		}
	}

	const projectedPreorder = projectedModulePreorder(doc);
	if (
		projectedPreorder.length !== doc.moduleOrder.length ||
		projectedPreorder.some((uuid, index) => doc.moduleOrder[index] !== uuid)
	) {
		topologyIssue(
			issues,
			["moduleOrder"],
			"moduleOrder must keep every root immediately before its contiguous child modules.",
		);
	}

	const storedMenuOrder = doc.appSettings.retainedMenuOrder;
	if (storedMenuOrder !== undefined) {
		const storedModules = storedMenuOrder.filter((uuid) =>
			Object.hasOwn(doc.modules, uuid),
		);
		const folded = new Set(
			Object.values(doc.modules).flatMap((module) => {
				const slot = module.caseListRegistrationForm;
				return slot?.kind === "after-empty-search" &&
					doc.formOrder[module.uuid]?.includes(slot.formUuid)
					? [slot.formUuid]
					: [];
			}),
		);
		const storedTree = projectedModulePreorder({
			...doc,
			moduleOrder: storedModules,
		});
		if (
			new Set(storedMenuOrder).size !== storedMenuOrder.length ||
			storedMenuOrder.some(
				(uuid) => !Object.hasOwn(doc.modules, uuid) && !folded.has(uuid),
			) ||
			storedModules.length !== doc.moduleOrder.length ||
			storedTree.length !== doc.moduleOrder.length ||
			storedTree.some((uuid, index) => uuid !== doc.moduleOrder[index])
		)
			topologyIssue(
				issues,
				["appSettings", "retainedMenuOrder"],
				"The saved menu order must describe the same menus and sibling order.",
			);
	}

	const expectedFormParents = new Set(Object.keys(doc.modules));
	for (const parentUuid of Object.keys(doc.formOrder)) {
		if (!expectedFormParents.has(parentUuid)) {
			topologyIssue(
				issues,
				["formOrder", parentUuid],
				`formOrder key ${parentUuid} is not a module.`,
			);
		}
	}
	for (const moduleUuid of expectedFormParents) {
		if (!Object.hasOwn(doc.formOrder, moduleUuid)) {
			topologyIssue(
				issues,
				["formOrder"],
				`Module ${moduleUuid} has no formOrder membership array.`,
			);
		}
	}
	const seenForms = new Map<string, string>();
	for (const moduleUuid of doc.moduleOrder) {
		for (const [index, formUuid] of (
			doc.formOrder[moduleUuid] ?? []
		).entries()) {
			const previousParent = seenForms.get(formUuid);
			if (previousParent !== undefined) {
				topologyIssue(
					issues,
					["formOrder", moduleUuid, index],
					`Form ${formUuid} appears under both ${previousParent} and ${moduleUuid}.`,
				);
			} else {
				seenForms.set(formUuid, moduleUuid);
			}
			if (!Object.hasOwn(doc.forms, formUuid)) {
				topologyIssue(
					issues,
					["formOrder", moduleUuid, index],
					`formOrder member ${formUuid} does not exist in forms.`,
				);
			}
		}
	}
	for (const formUuid of Object.keys(doc.forms)) {
		if (!seenForms.has(formUuid)) {
			topologyIssue(
				issues,
				["forms", formUuid],
				`Form ${formUuid} is absent from every formOrder membership array.`,
			);
		}
	}

	const containerUuids = new Set(
		Object.entries(doc.fields)
			.filter(([, field]) => isContainer(field))
			.map(([uuid]) => uuid),
	);
	const expectedFieldParents = new Set([
		...Object.keys(doc.forms),
		...containerUuids,
	]);
	for (const parentUuid of Object.keys(doc.fieldOrder)) {
		if (!expectedFieldParents.has(parentUuid)) {
			topologyIssue(
				issues,
				["fieldOrder", parentUuid],
				`fieldOrder key ${parentUuid} is neither a form nor a container field.`,
			);
		}
	}
	for (const parentUuid of expectedFieldParents) {
		if (!Object.hasOwn(doc.fieldOrder, parentUuid)) {
			topologyIssue(
				issues,
				["fieldOrder"],
				`Field parent ${parentUuid} has no fieldOrder membership array.`,
			);
		}
	}
	const fieldParent = new Map<string, string>();
	for (const parentUuid of expectedFieldParents) {
		for (const [index, fieldUuid] of (
			doc.fieldOrder[parentUuid] ?? []
		).entries()) {
			const previousParent = fieldParent.get(fieldUuid);
			if (previousParent !== undefined) {
				topologyIssue(
					issues,
					["fieldOrder", parentUuid, index],
					`Field ${fieldUuid} appears under both ${previousParent} and ${parentUuid}.`,
				);
			} else {
				fieldParent.set(fieldUuid, parentUuid);
			}
			if (!Object.hasOwn(doc.fields, fieldUuid)) {
				topologyIssue(
					issues,
					["fieldOrder", parentUuid, index],
					`fieldOrder member ${fieldUuid} does not exist in fields.`,
				);
			}
		}
	}
	for (const fieldUuid of Object.keys(doc.fields)) {
		if (!fieldParent.has(fieldUuid)) {
			topologyIssue(
				issues,
				["fields", fieldUuid],
				`Field ${fieldUuid} is absent from every fieldOrder membership array.`,
			);
		}
	}
	for (const fieldUuid of Object.keys(doc.fields)) {
		const ancestors = new Set<string>([fieldUuid]);
		let parent = fieldParent.get(fieldUuid);
		while (parent !== undefined && containerUuids.has(parent)) {
			if (ancestors.has(parent)) {
				topologyIssue(
					issues,
					["fields", fieldUuid],
					`Field membership cycle reaches ${parent}.`,
				);
				break;
			}
			ancestors.add(parent);
			parent = fieldParent.get(parent);
		}
	}

	exactSequence(
		"userProperties",
		doc.userProperties ?? {},
		"userPropertyOrder",
		doc.userPropertyOrder ?? [],
	);
	exactSequence(
		"userTypes",
		doc.userTypes ?? {},
		"userTypeOrder",
		doc.userTypeOrder ?? [],
	);
	exactSequence(
		"personas",
		doc.personas ?? {},
		"personaOrder",
		doc.personaOrder ?? [],
	);
	exactSequence(
		"organizationLevels",
		doc.organizationLevels ?? {},
		"organizationLevelOrder",
		doc.organizationLevelOrder ?? [],
	);
	exactSequence(
		"locationProperties",
		doc.locationProperties ?? {},
		"locationPropertyOrder",
		doc.locationPropertyOrder ?? [],
	);
	exactSequence(
		"automations",
		doc.automations ?? {},
		"automationOrder",
		doc.automationOrder ?? [],
	);

	return issues;
}

export const blueprintDocSchema = blueprintDocObjectSchema.superRefine(
	(doc, ctx) => {
		for (const issue of blueprintTopologyIssues(doc)) {
			ctx.addIssue({
				code: "custom",
				path: [...issue.path],
				message: issue.message,
			});
		}
	},
);

/**
 * The persisted shape of the blueprint doc.
 *
 * This is the direct Zod-inferred type from `blueprintDocSchema`. It does NOT
 * include `fieldParent` — that field is derived from `fieldOrder` on load and
 * is never stored.
 *
 * Use `BlueprintDoc` for in-memory / store state (includes `fieldParent`);
 * use `PersistableDoc` at persistence read/write boundaries.
 */
export type PersistableDoc = z.infer<typeof blueprintDocSchema>;

/**
 * The blueprint as it crosses the persistence boundary — a
 * `PersistableDoc` PROVABLY free of the in-memory derived state.
 *
 * `BlueprintDoc` is structurally assignable to `PersistableDoc` (extra
 * properties don't break TS assignability), so a writer parameter typed
 * `PersistableDoc` would happily accept an unstripped in-memory doc and
 * serialize `fieldParent` into the stored rows. The `never`-typed slots
 * are the compile-time wall: a value whose TYPE declares one of them is rejected at the call site, while the
 * output of `toPersistableDoc` (and any Zod-parsed wire payload)
 * passes untouched. Every direct blueprint writer takes this shape, so
 * the strip chokepoint is type-enforced rather than discipline.
 */
export type PersistedBlueprint = PersistableDoc & {
	fieldParent?: never;
	publishedQuestions?: never;
};

/**
 * What an in-memory document holds, whether or not anything can still write
 * it: the persisted shape plus what a session derives or holds beside it.
 *
 * This is the type of a reducer's draft (`Draft<BlueprintDocShape>`), of a
 * working copy a caller is still writing (`hydrateWritableBlueprint`), and of
 * a parameter that reads structure only, beside whatever it is handed. A
 * function that derives a whole-app answer takes `BlueprintDoc` instead.
 */
export type BlueprintDocShape = PersistableDoc & {
	/** Reverse index: field uuid → parent uuid (form or container). Maintained
	 *  atomically by every mutation that touches fieldOrder. Rebuilt by
	 *  rebuildFieldParent() on load. Not persisted. */
	fieldParent: Record<Uuid, Uuid>;
	/** Which existing questions a saved HQ copy already contains. Supplied
	 * by the authorized deployment snapshot and excluded from persistence. */
	publishedQuestions?: Uuid[];
};

/**
 * The mark only a settled document carries. It is a private member, so no
 * object literal, spread, `Omit`, `Readonly` or Immer `Draft` of a document
 * has it: those are documents something can still write, or copies nobody
 * froze. It exists in types alone.
 */
declare class Settled {
	private readonly settledDocument: true;
}

/**
 * A document nothing can write any more: frozen all the way down
 * (`lib/domain/settled.ts`), so every whole-app answer derived from it can be
 * remembered for it.
 *
 * One comes only from a door: `settledCopyOf` (`lib/domain/settled.ts`, the
 * one place the mark is asserted), `settledEditOf` (a `BlueprintDoc` edited
 * by a recipe, settled whether or not another recipe is running), and what
 * is built on those (`hydratePersistedBlueprint`, `emptyBlueprintDoc`, the
 * doc store). A literal, a spread, a `structuredClone`, a draft, and what
 * `produce` (`lib/domain/produce.ts`) writes over a document, which Immer
 * leaves open inside another recipe, are each a `BlueprintDocShape`, and
 * become a `BlueprintDoc` through `settledCopyOf`.
 */
export type BlueprintDoc = BlueprintDocShape & Settled;
