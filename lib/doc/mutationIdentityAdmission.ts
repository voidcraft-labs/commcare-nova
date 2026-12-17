import type { Mutation } from "@/lib/doc/types";
import {
	type Automation,
	authoredBlueprintIdentities,
	type BlueprintAuthoredIdentity,
	type BlueprintAuthoredIdentityKind,
	type BlueprintDoc,
	type EntryPointTarget,
	entryPointByUuid,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { ownedFormSelections } from "@/lib/domain/formEntryCases";
import { projectSearchOf } from "@/lib/domain/modules";
import { assertNever } from "@/lib/utils/assertNever";
import { admissionIndex } from "./admissionIndex";
import { convertedOptionsIn } from "./convertedOptions";

export interface MutationIdentityAdmissionIssue {
	readonly mutationIndex: number;
	readonly mutationKind: Mutation["kind"];
	readonly uuid: Uuid;
	readonly existingKind: BlueprintAuthoredIdentityKind;
	readonly incomingKind: BlueprintAuthoredIdentityKind;
}

function projectSearchParameterClaims(
	moduleUuid: Uuid,
	parameters: readonly { uuid: Uuid }[],
) {
	return parameters.map(({ uuid }) => ({
		uuid,
		kind: "projectSearchParameter" as const,
		ownerUuid: moduleUuid,
	}));
}

function nestedModuleIdentities(
	module: Extract<Mutation, { kind: "addModule" }>["module"],
): BlueprintAuthoredIdentity[] {
	return [
		{ uuid: module.uuid, kind: "module" },
		...projectSearchParameterClaims(
			module.uuid,
			projectSearchOf(module)?.defaults ?? [],
		),
		...[
			module.entryPoint,
			module.caseListEntryPoint,
			...(module.formsFromMenu?.entryPoints ?? []).map((row) => row.entryPoint),
		].flatMap((e) =>
			e
				? [
						{
							uuid: e.uuid,
							kind: "entryPoint" as const,
							ownerUuid: module.uuid,
						},
					]
				: [],
		),
		...(module.caseListConfig?.deviceLookup?.extras ?? []).flatMap((extra) =>
			"uuid" in extra
				? [
						{
							uuid: extra.uuid,
							kind: "deviceLookupExtra" as const,
							ownerUuid: module.uuid,
						},
					]
				: [],
		),
		...(module.caseListConfig?.calculatedSorts ?? []).map((sort) => ({
			uuid: sort.uuid,
			kind: "caseListSort" as const,
			ownerUuid: module.uuid,
		})),
		...(module.caseListConfig?.detailTabs ?? []).map((tab) => ({
			uuid: tab.uuid,
			kind: "caseDetailTab" as const,
			ownerUuid: module.uuid,
		})),
		...(module.caseListConfig?.searchInputGroups ?? []).map((group) => ({
			uuid: group.uuid,
			kind: "searchInputGroup" as const,
			ownerUuid: module.uuid,
		})),
		...(module.caseListConfig?.columns ?? []).map((column) => ({
			uuid: column.uuid,
			kind: "caseListColumn" as const,
			ownerUuid: module.uuid,
		})),
		...(module.caseListConfig?.searchFilters ?? []).map((filter) => ({
			uuid: filter.uuid,
			kind: "searchFilter" as const,
			ownerUuid: module.uuid,
		})),
		...(module.caseListConfig?.searchInputs ?? []).map((input) => ({
			uuid: input.uuid,
			kind: "searchInput" as const,
			ownerUuid: module.uuid,
		})),
	];
}

function nestedFormIdentities(
	form: Extract<Mutation, { kind: "addForm" }>["form"],
): BlueprintAuthoredIdentity[] {
	return [
		{ uuid: form.uuid, kind: "form" },
		...(form.entryPoint
			? [
					{
						uuid: form.entryPoint.uuid,
						kind: "entryPoint" as const,
						ownerUuid: form.uuid,
					},
				]
			: []),
		...ownedFormSelections(form).map((row) => ({
			uuid: row.uuid,
			kind: "formSelection" as const,
			ownerUuid: form.uuid,
		})),
		...(form.computedDatums ?? []).map((row) => ({
			uuid: row.uuid,
			kind: "entryValue" as const,
			ownerUuid: form.uuid,
		})),
		...(form.openingAssignments ?? []).map((row) => ({
			uuid: row.uuid,
			kind: "openingAssignment" as const,
			ownerUuid: form.uuid,
		})),
		...(form.caseOperations ?? []).map((operation) => ({
			uuid: operation.uuid,
			kind: "caseOperation" as const,
			ownerUuid: form.uuid,
		})),
		...(form.formLinks ?? []).map((link) => ({
			uuid: link.uuid,
			kind: "formLink" as const,
			ownerUuid: form.uuid,
		})),
		...(form.otherwise?.kind === "link"
			? [
					{
						uuid: form.otherwise.uuid,
						kind: "formLink" as const,
						ownerUuid: form.uuid,
					},
				]
			: []),
	];
}

function nestedAutomationIdentities(
	automation: Automation,
): BlueprintAuthoredIdentity[] {
	return [
		{ uuid: automation.uuid, kind: "automation" },
		...automation.criteria.map((criterion) => ({
			uuid: criterion.uuid,
			kind: "automationCriterion" as const,
			ownerUuid: automation.uuid,
		})),
		...automation.setupOnlyCriteria.map((criterion) => ({
			uuid: criterion.uuid,
			kind: "automationSetupOnlyCriterion" as const,
			ownerUuid: automation.uuid,
		})),
		...(automation.kind === "case-update"
			? automation.updates.map((update) => ({
					uuid: update.uuid,
					kind: "automationUpdate" as const,
					ownerUuid: automation.uuid,
				}))
			: [
					...automation.recipients.map((recipient) => ({
						uuid: recipient.uuid,
						kind: "automationRecipient" as const,
						ownerUuid: automation.uuid,
					})),
					...automation.schedule.events.map((event) => ({
						uuid: event.uuid,
						kind: "automationEvent" as const,
						ownerUuid: automation.uuid,
					})),
					...automation.userDataFilters.map((filter) => ({
						uuid: filter.uuid,
						kind: "automationUserDataFilter" as const,
						ownerUuid: automation.uuid,
					})),
				]),
	];
}

type AutomationItemCollection = Extract<
	Mutation,
	{ kind: "editAutomationItem" }
>["edit"]["collection"];

function automationItemIdentityKind(
	collection: AutomationItemCollection,
): BlueprintAuthoredIdentityKind {
	return collection === "criterion"
		? "automationCriterion"
		: collection === "setup-only-criterion"
			? "automationSetupOnlyCriterion"
			: collection === "update"
				? "automationUpdate"
				: collection === "recipient"
					? "automationRecipient"
					: collection === "user-data-filter"
						? "automationUserDataFilter"
						: "automationEvent";
}

function automationEditIdentity(
	mutation: Extract<Mutation, { kind: "editAutomationItem" }>,
): BlueprintAuthoredIdentity | undefined {
	const edit = mutation.edit;
	if (edit.operation !== "add") return undefined;
	return {
		uuid: edit.value.uuid,
		kind: automationItemIdentityKind(edit.collection),
		ownerUuid: mutation.automationUuid,
	};
}

function inlineOptionIdentities(
	ownerUuid: Uuid,
	source: unknown,
): BlueprintAuthoredIdentity[] {
	if (
		typeof source !== "object" ||
		source === null ||
		!("kind" in source) ||
		source.kind !== "inline" ||
		!("options" in source) ||
		!Array.isArray(source.options)
	) {
		return [];
	}
	return source.options.flatMap((option) => {
		if (
			typeof option !== "object" ||
			option === null ||
			!("uuid" in option) ||
			typeof option.uuid !== "string"
		) {
			return [];
		}
		const uuid = uuidSchema.safeParse(option.uuid);
		if (!uuid.success) return [];
		return [
			{
				uuid: uuid.data,
				kind: "selectOption" as const,
				ownerUuid,
			},
		];
	});
}

interface MutationIdentityClaim {
	readonly identity: BlueprintAuthoredIdentity;
	/**
	 * An atomic collection replacement can carry identities already owned by
	 * that same collection owner. This is preservation, not creation. No other
	 * mutation gets this exception.
	 */
	readonly preserveIfOwnedBy?: Uuid;
	/**
	 * A form's link may move between its destinations and its otherwise and
	 * keep its uuid (`lib/doc/formLinkMutations.ts`'s conversions). Such a
	 * claim may take back a uuid the same batch removed earlier from the same
	 * form in one of these roles. No other claim reintroduces a removed
	 * identity.
	 */
	readonly reclaimsRemovedLink?: {
		readonly formUuid: Uuid;
		readonly roles: readonly FormLinkRole[];
	};
}

/** Where a form's link sits: among its destinations, or as its otherwise. */
type FormLinkRole = "destination" | "otherwise";

interface OwnedIdentityScope {
	readonly kind: BlueprintAuthoredIdentityKind;
	readonly ownerUuid: Uuid;
}

interface OwnedIdentityReplacement extends OwnedIdentityScope {
	readonly retainedUuids: ReadonlySet<Uuid>;
}

interface OwnedIdentityRemoval extends OwnedIdentityScope {
	readonly uuid: Uuid;
}

/**
 * Whole-collection mutations preserve only the identities still present in
 * their final payload. Keep that semantic separate from their claims: an
 * omitted child is a removal even though the replacement mutation carries no
 * explicit remove arm for it.
 */
function ownedIdentityReplacementBy(
	mutation: Mutation,
): OwnedIdentityReplacement | undefined {
	switch (mutation.kind) {
		case "setCaseListMeta":
			return mutation.patch.detailTabs === undefined
				? undefined
				: {
						kind: "caseDetailTab",
						ownerUuid: mutation.uuid,
						retainedUuids: new Set(
							(mutation.patch.detailTabs ?? []).map((tab) => tab.uuid),
						),
					};
		case "updateField": {
			if (!("optionsSource" in mutation.patch)) return undefined;
			return {
				kind: "selectOption",
				ownerUuid: mutation.uuid,
				retainedUuids: new Set(
					inlineOptionIdentities(
						mutation.uuid,
						mutation.patch.optionsSource,
					).map((identity) => identity.uuid),
				),
			};
		}
		case "updateModule": {
			if (
				!mutation.caseSearchConfigPatch ||
				!Object.hasOwn(mutation.caseSearchConfigPatch, "projectSearch")
			)
				return undefined;
			return {
				kind: "projectSearchParameter",
				ownerUuid: mutation.uuid,
				retainedUuids: new Set(
					mutation.caseSearchConfigPatch.projectSearch?.after?.defaults.map(
						(p) => p.uuid,
					),
				),
			};
		}
		case "setAutomationSchedule":
			return {
				kind: "automationEvent",
				ownerUuid: mutation.uuid,
				retainedUuids: new Set(
					mutation.schedule.events.map((event) => event.uuid),
				),
			};
		default:
			return undefined;
	}
}

/** Explicit child removals that can precede a same-owner collection replace. */
function ownedIdentityRemovalBy(
	mutation: Mutation,
): OwnedIdentityRemoval | undefined {
	switch (mutation.kind) {
		case "removeOption":
			return {
				uuid: mutation.uuid,
				kind: "selectOption",
				ownerUuid: mutation.fieldUuid,
			};
		case "removeFormLink":
			return {
				uuid: mutation.uuid,
				kind: "formLink",
				ownerUuid: mutation.formUuid,
			};
		case "editAutomationItem":
			return mutation.edit.operation === "remove"
				? {
						uuid: mutation.edit.uuid,
						kind: automationItemIdentityKind(mutation.edit.collection),
						ownerUuid: mutation.automationUuid,
					}
				: undefined;
		default:
			return undefined;
	}
}

function createClaims(
	identities: readonly BlueprintAuthoredIdentity[],
): MutationIdentityClaim[] {
	return identities.map((identity) => ({ identity }));
}

function identitiesClaimedBy(mutation: Mutation): MutationIdentityClaim[] {
	switch (mutation.kind) {
		case "setAppSettings": {
			const search = mutation.settings.projectSearch;
			const profile = mutation.settings.installationProfile;
			return createClaims([
				...(search?.operation === "add"
					? [{ uuid: search.uuid, kind: "projectSearch" as const }]
					: []),
				...(profile?.operation === "add"
					? [
							{
								uuid: profile.profile.uuid,
								kind: "installationProfile" as const,
							},
						]
					: []),
			]);
		}
		case "updateModule":
			return projectSearchParameterClaims(
				mutation.uuid,
				mutation.caseSearchConfigPatch?.projectSearch?.after?.defaults ?? [],
			).map((identity) => ({ identity, preserveIfOwnedBy: mutation.uuid }));
		case "addEntryPoint":
			return createClaims([
				{
					uuid: mutation.entryPoint.uuid,
					kind: "entryPoint",
					ownerUuid:
						mutation.target.kind === "form"
							? mutation.target.formUuid
							: mutation.target.moduleUuid,
				},
			]);
		case "updateEntryPoint":
		case "removeEntryPoint":
			return [];
		case "addModule":
			return createClaims(nestedModuleIdentities(mutation.module));
		case "addForm":
			return createClaims(nestedFormIdentities(mutation.form));
		case "addField":
			return createClaims([
				{ uuid: mutation.field.uuid, kind: "field" },
				...("optionsSource" in mutation.field
					? inlineOptionIdentities(
							mutation.field.uuid,
							mutation.field.optionsSource,
						)
					: []),
			]);
		case "convertField":
			return createClaims(
				inlineOptionIdentities(mutation.uuid, mutation.optionsSource),
			);
		case "updateField":
			return "optionsSource" in mutation.patch
				? inlineOptionIdentities(
						mutation.uuid,
						mutation.patch.optionsSource,
					).map((identity) => ({
						identity,
						preserveIfOwnedBy: mutation.uuid,
					}))
				: [];
		case "addOption":
			return createClaims([
				{
					uuid: mutation.option.uuid,
					kind: "selectOption",
					ownerUuid: mutation.fieldUuid,
				},
			]);
		case "addCalculatedSort":
			return createClaims([
				{
					uuid: mutation.sort.uuid,
					kind: "caseListSort",
					ownerUuid: mutation.moduleUuid,
				},
			]);
		case "setCaseListMeta": {
			const edit = mutation.patch.searchFilterEdit;
			return [
				...(mutation.patch.deviceLookup?.extras ?? []).flatMap((extra) =>
					"uuid" in extra
						? [
								{
									identity: {
										uuid: extra.uuid,
										kind: "deviceLookupExtra" as const,
										ownerUuid: mutation.uuid,
									},
									preserveIfOwnedBy: mutation.uuid,
								},
							]
						: [],
				),
				...(mutation.patch.searchInputGroups ?? []).map((group) => ({
					identity: {
						uuid: group.uuid,
						kind: "searchInputGroup" as const,
						ownerUuid: mutation.uuid,
					},
					preserveIfOwnedBy: mutation.uuid,
				})),
				...(mutation.patch.detailTabs ?? []).map((tab) => ({
					identity: {
						uuid: tab.uuid,
						kind: "caseDetailTab" as const,
						ownerUuid: mutation.uuid,
					},
					preserveIfOwnedBy: mutation.uuid,
				})),
				...(edit?.operation === "add"
					? createClaims([
							{
								uuid: edit.filter.uuid,
								kind: "searchFilter",
								ownerUuid: mutation.uuid,
							},
						])
					: []),
			];
		}
		case "addColumn":
			return createClaims([
				{
					uuid: mutation.column.uuid,
					kind: "caseListColumn",
					ownerUuid: mutation.moduleUuid,
				},
			]);
		case "addSearchInput":
			return createClaims([
				{
					uuid: mutation.searchInput.uuid,
					kind: "searchInput",
					ownerUuid: mutation.moduleUuid,
				},
			]);
		case "addFormLink":
			return [
				{
					identity: {
						uuid: mutation.link.uuid,
						kind: "formLink",
						ownerUuid: mutation.formUuid,
					},
					reclaimsRemovedLink: {
						formUuid: mutation.formUuid,
						roles: ["otherwise"],
					},
				},
			];
		case "setFormOtherwise":
			return mutation.otherwise?.kind === "link"
				? [
						{
							identity: {
								uuid: mutation.otherwise.uuid,
								kind: "formLink",
								ownerUuid: mutation.formUuid,
							},
							reclaimsRemovedLink: {
								formUuid: mutation.formUuid,
								roles: ["destination", "otherwise"],
							},
						},
					]
				: [];
		case "addUserProperty":
			return createClaims([
				{ uuid: mutation.property.uuid, kind: "userProperty" },
			]);
		case "addUserType":
			return createClaims([{ uuid: mutation.userType.uuid, kind: "userType" }]);
		case "addPersona":
			return createClaims([{ uuid: mutation.persona.uuid, kind: "persona" }]);
		case "addOrganizationLevel":
			return createClaims([
				{ uuid: mutation.level.uuid, kind: "organizationLevel" },
			]);
		case "addLocationProperty":
			return createClaims([
				{ uuid: mutation.property.uuid, kind: "locationProperty" },
			]);
		case "addAutomation":
			return createClaims(nestedAutomationIdentities(mutation.automation));
		case "editAutomationItem": {
			const identity = automationEditIdentity(mutation);
			return identity === undefined ? [] : createClaims([identity]);
		}
		case "setAutomationSchedule":
			return mutation.schedule.events.map((event) => ({
				identity: {
					uuid: event.uuid,
					kind: "automationEvent",
					ownerUuid: mutation.uuid,
				},
				preserveIfOwnedBy: mutation.uuid,
			}));
		case "updateForm":
			if (
				mutation.entryChange?.operation === "add-choice" ||
				mutation.entryChange?.operation === "add-value" ||
				mutation.entryChange?.operation === "add-assignment"
			)
				return createClaims([
					{
						uuid: mutation.entryChange.value.uuid,
						kind:
							mutation.entryChange.operation === "add-choice"
								? "formSelection"
								: mutation.entryChange.operation === "add-value"
									? "entryValue"
									: "openingAssignment",
						ownerUuid: mutation.uuid,
					},
				]);
			return mutation.caseOperationChange?.operation === "add"
				? createClaims([
						{
							uuid: mutation.caseOperationChange.value.uuid,
							kind: "caseOperation",
							ownerUuid: mutation.uuid,
						},
					])
				: [];
		case "removeModule":
		case "moveModule":
		case "renameModule":
		case "setModuleMedia":
		case "setCaseListMenuItem":
		case "removeForm":
		case "moveForm":
		case "renameForm":
		case "setFormMedia":
		case "removeField":
		case "moveField":
		case "setFieldMedia":
		case "removeOption":
		case "moveOption":
		case "updateOption":
		case "updateCalculatedSort":
		case "removeCalculatedSort":
		case "removeColumn":
		case "moveColumn":
		case "updateColumn":
		case "removeSearchInput":
		case "moveSearchInput":
		case "updateSearchInput":
		case "removeUserProperty":
		case "updateUserProperty":
		case "removeUserType":
		case "updateUserType":
		case "removePersona":
		case "updatePersona":
		case "removeOrganizationLevel":
		case "updateOrganizationLevel":
		case "removeLocationProperty":
		case "updateLocationProperty":
		case "updateAutomation":
		case "removeAutomation":
		case "moveAutomation":
		case "updateAutomationSchedule":
		case "setAppName":
		case "setConnectRoles":
		case "setAppLogo":
		case "relabelSourceLanguage":
		case "addLanguage":
		case "removeLanguage":
		case "rebindLanguageCodes":
		case "rebaseSourceLanguage":
		case "setProjectLanguageDirection":
		case "moveLanguage":
		case "setDefaultLanguage":
		case "setTranslation":
		case "reviewTranslation":
		case "renameCaseProperties":
		case "declareCaseType":
		case "retireCaseType":
		case "addCaseProperty":
		case "setCaseProperty":
		case "moveCaseProperty":
		case "removeCaseProperty":
		case "setCaseTypeMeta":
		case "updateFormLink":
		case "removeFormLink":
		case "moveFormLink":
		case "holdPlacements":
			return [];
		default:
			return assertNever(mutation, "identitiesClaimedBy");
	}
}

/**
 * Reject any attempted authored-identity reuse against the current document,
 * an earlier creator in the same batch, or another nested entity in the same
 * payload. Removed identities remain reserved for the batch: delete/recreate
 * is not an identity-preserving edit. Two exceptions keep an identity
 * through a change no other mutation makes. A form's link changing role: a
 * destination the batch removed may come back as the form's otherwise, and
 * an otherwise the batch removed may come back as either
 * (`reclaimsRemovedLink`). And a field changing to a kind no `convertField`
 * converts to: a field the batch removed by name may come back once, by an
 * `addField` into the same form, with the inline choices it owned, so every
 * read of it still names it (`diffDocsToMutations.ts::rebornFields`). A
 * field its ancestor's removal took is not removed by name and stays
 * reserved.
 */
export function mutationIdentityAdmissionIssue(
	doc: BlueprintDoc,
	mutations: readonly Mutation[],
): MutationIdentityAdmissionIssue | undefined {
	return identityAdmissionIndex(doc)(mutations);
}

export function identityAdmissionIndex(doc: BlueprintDoc) {
	const seen = new Map<Uuid, BlueprintAuthoredIdentity>();
	for (const identity of authoredBlueprintIdentities(doc)) {
		seen.set(identity.uuid, identity);
	}
	const live = new Map(seen);
	const removedInBatch = new Set<Uuid>();
	// Each field the batch removed by name and has not added again, with the
	// form it stood in.
	const removedFieldForms = new Map<Uuid, string | undefined>();
	const forms = fieldFormResolver(doc);
	// Each form's otherwise link, as the batch has left it so far, and the
	// role and form of every link the batch removed.
	const otherwiseLinkOf = new Map<Uuid, Uuid>();
	for (const form of Object.values(doc.forms)) {
		if (form.otherwise?.kind === "link") {
			otherwiseLinkOf.set(form.uuid, form.otherwise.uuid);
		}
	}
	const removedLinks = new Map<
		Uuid,
		{ readonly formUuid: Uuid; readonly role: FormLinkRole }
	>();
	// A saved HQ edit can move a form to another owner and change the source of
	// its secondary route together. Its external link still names exactly the
	// same (route, form). Keep only links explicitly removed before that move.
	const removedRoutePoints = new Map<
		Uuid,
		Extract<EntryPointTarget, { kind: "form" }>
	>();
	const movedTo = new Map<Uuid, Uuid>();
	const changedSource = new Map<Uuid, Uuid>();

	const convertedOptions = convertedOptionsIn(doc);
	function check(
		mutation: Mutation,
		mutationIndex: number,
	): MutationIdentityAdmissionIssue | undefined {
		const converted = convertedOptions(mutation);
		if (mutation.kind === "convertField" && converted === undefined)
			return undefined;
		if (mutation.kind === "removeEntryPoint") {
			const before = entryPointByUuid(doc, mutation.entryPointUuid);
			if (
				before?.target.kind === "form" &&
				doc.modules[before.target.moduleUuid]?.formsFromMenu
			) {
				removedRoutePoints.set(before.entryPoint.uuid, before.target);
			}
		} else if (mutation.kind === "moveForm") {
			movedTo.set(mutation.uuid, mutation.toModuleUuid);
		} else if (
			mutation.kind === "updateModule" &&
			mutation.patch.formsFromMenu
		) {
			const next = mutation.patch.formsFromMenu.menuUuid;
			if (doc.modules[mutation.uuid]?.formsFromMenu?.menuUuid !== next)
				changedSource.set(mutation.uuid, next);
			else changedSource.delete(mutation.uuid);
		}

		// Duplicate claims inside one payload are collisions. A later atomic
		// replacement may still preserve identities continuously owned here.
		const claimedInMutation = new Set<Uuid>();
		const replacements = [ownedIdentityReplacementBy(mutation)];
		if (mutation.kind === "convertField")
			replacements.push({
				kind: "selectOption",
				ownerUuid: mutation.uuid,
				retainedUuids: new Set(),
			});
		if (
			mutation.kind === "setCaseListMeta" &&
			mutation.patch.searchInputGroups !== undefined
		)
			replacements.push({
				kind: "searchInputGroup",
				ownerUuid: mutation.uuid,
				retainedUuids: new Set(
					(mutation.patch.searchInputGroups ?? []).map((group) => group.uuid),
				),
			});
		for (const replacement of replacements) {
			if (replacement === undefined) continue;
			for (const identity of live.values()) {
				if (
					identity.kind === replacement.kind &&
					identity.ownerUuid === replacement.ownerUuid &&
					!replacement.retainedUuids.has(identity.uuid)
				) {
					live.delete(identity.uuid);
					removedInBatch.add(identity.uuid);
				}
			}
		}
		const removal = ownedIdentityRemovalBy(mutation);
		if (removal !== undefined) {
			const identity = live.get(removal.uuid);
			if (
				identity?.kind === removal.kind &&
				identity.ownerUuid === removal.ownerUuid
			) {
				live.delete(removal.uuid);
				removedInBatch.add(removal.uuid);
				if (mutation.kind === "removeFormLink") {
					removedLinks.set(removal.uuid, {
						formUuid: mutation.formUuid,
						role: "destination",
					});
				}
			}
		}
		if (mutation.kind === "addForm") {
			const { otherwise } = mutation.form;
			if (otherwise?.kind === "link") {
				otherwiseLinkOf.set(mutation.form.uuid, otherwise.uuid);
			}
		}
		if (mutation.kind === "setFormOtherwise") {
			const prior = otherwiseLinkOf.get(mutation.formUuid);
			const next =
				mutation.otherwise?.kind === "link"
					? mutation.otherwise.uuid
					: undefined;
			// An otherwise that keeps its link's uuid claims nothing new.
			if (prior !== undefined && prior === next) return undefined;
			if (prior !== undefined) {
				const identity = live.get(prior);
				if (
					identity?.kind === "formLink" &&
					identity.ownerUuid === mutation.formUuid
				) {
					live.delete(prior);
					removedInBatch.add(prior);
					removedLinks.set(prior, {
						formUuid: mutation.formUuid,
						role: "otherwise",
					});
				}
				otherwiseLinkOf.delete(mutation.formUuid);
			}
			if (next !== undefined) otherwiseLinkOf.set(mutation.formUuid, next);
		}
		if (
			mutation.kind === "removeField" &&
			seen.get(mutation.uuid)?.kind === "field"
		)
			removedFieldForms.set(mutation.uuid, forms.formOf(mutation.uuid));
		// The field this `addField` brings back, once its claim is admitted.
		let reclaimedField: Uuid | undefined;
		for (const claim of converted === null
			? []
			: identitiesClaimedBy(mutation)) {
			const { identity } = claim;
			if (
				mutation.kind === "addField" &&
				!claimedInMutation.has(identity.uuid)
			) {
				const existing = seen.get(identity.uuid);
				const reclaimsField =
					identity.kind === "field" &&
					existing?.kind === "field" &&
					removedFieldForms.has(identity.uuid) &&
					removedFieldForms.get(identity.uuid) !== undefined &&
					removedFieldForms.get(identity.uuid) ===
						forms.formOf(mutation.parentUuid);
				const reclaimsOption =
					identity.kind === "selectOption" &&
					reclaimedField !== undefined &&
					identity.ownerUuid === reclaimedField &&
					existing?.kind === "selectOption" &&
					existing.ownerUuid === reclaimedField &&
					!removedInBatch.has(identity.uuid);
				if (reclaimsField || reclaimsOption) {
					if (reclaimsField) {
						removedFieldForms.delete(identity.uuid);
						reclaimedField = identity.uuid;
					}
					claimedInMutation.add(identity.uuid);
					live.set(identity.uuid, identity);
					continue;
				}
			}
			if (
				mutation.kind === "addEntryPoint" &&
				mutation.target.kind === "form"
			) {
				const { moduleUuid, formUuid } = mutation.target;
				const removed = removedRoutePoints.get(identity.uuid);
				const next = changedSource.get(moduleUuid);
				if (
					removed?.moduleUuid === moduleUuid &&
					removed.formUuid === formUuid &&
					next !== undefined &&
					movedTo.get(formUuid) === next
				) {
					removedRoutePoints.delete(identity.uuid);
					live.set(identity.uuid, { ...identity, ownerUuid: moduleUuid });
					claimedInMutation.add(identity.uuid);
					continue;
				}
			}

			const removedLink = removedLinks.get(identity.uuid);
			const reclaimsRemovedLink =
				claim.reclaimsRemovedLink !== undefined &&
				removedLink !== undefined &&
				!live.has(identity.uuid) &&
				!claimedInMutation.has(identity.uuid) &&
				removedLink.formUuid === claim.reclaimsRemovedLink.formUuid &&
				claim.reclaimsRemovedLink.roles.includes(removedLink.role);
			if (reclaimsRemovedLink) {
				removedLinks.delete(identity.uuid);
				claimedInMutation.add(identity.uuid);
				seen.set(identity.uuid, identity);
				live.set(identity.uuid, identity);
				continue;
			}
			const existing = seen.get(identity.uuid);
			const liveExisting = live.get(identity.uuid);
			const preservesOwnedIdentity =
				existing !== undefined &&
				liveExisting !== undefined &&
				!claimedInMutation.has(identity.uuid) &&
				!removedInBatch.has(identity.uuid) &&
				claim.preserveIfOwnedBy !== undefined &&
				existing.kind === identity.kind &&
				liveExisting.kind === identity.kind &&
				existing.ownerUuid === claim.preserveIfOwnedBy &&
				liveExisting.ownerUuid === claim.preserveIfOwnedBy &&
				identity.ownerUuid === claim.preserveIfOwnedBy;
			if (existing !== undefined && !preservesOwnedIdentity) {
				return {
					mutationIndex,
					mutationKind: mutation.kind,
					uuid: identity.uuid,
					existingKind: existing.kind,
					incomingKind: identity.kind,
				};
			}
			claimedInMutation.add(identity.uuid);
			seen.set(identity.uuid, identity);
			live.set(identity.uuid, identity);
		}
		// A choice the field owned that its re-add leaves out was removed with
		// it, and stays reserved for the rest of the batch.
		if (reclaimedField !== undefined) {
			for (const identity of [...live.values()]) {
				if (
					identity.kind === "selectOption" &&
					identity.ownerUuid === reclaimedField &&
					!claimedInMutation.has(identity.uuid)
				) {
					live.delete(identity.uuid);
					removedInBatch.add(identity.uuid);
				}
			}
		}
		if (mutation.kind === "addField")
			forms.placed(mutation.field.uuid, mutation.parentUuid);
		return undefined;
	}
	return admissionIndex(check);
}

/**
 * The form a field stands in, as a batch leaves it: the document's parents,
 * read once and only when a field is removed, with each field the batch has
 * added placed under the parent it named. A move never changes a field's
 * form, so moves need no tracking.
 */
function fieldFormResolver(doc: BlueprintDoc): {
	formOf(uuid: string): string | undefined;
	placed(uuid: string, parentUuid: string): void;
} {
	const added = new Map<string, string>();
	let parents: Map<string, string> | undefined;
	const parentOf = (uuid: string): string | undefined => {
		const placed = added.get(uuid);
		if (placed !== undefined) return placed;
		if (parents === undefined) {
			parents = new Map();
			for (const [parent, children] of Object.entries(doc.fieldOrder))
				for (const child of children) parents.set(child, parent);
		}
		return parents.get(uuid);
	};
	return {
		formOf(uuid) {
			const visited = new Set<string>();
			for (
				let at: string | undefined = uuid;
				at !== undefined && !visited.has(at);
				at = parentOf(at)
			) {
				if (Object.hasOwn(doc.forms, at)) return at;
				visited.add(at);
			}
			return undefined;
		},
		placed(uuid, parentUuid) {
			added.set(uuid, parentUuid);
		},
	};
}
