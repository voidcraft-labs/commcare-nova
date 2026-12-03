/**
 * The CommCare HQ plan privileges an app needs, derived from the document.
 *
 * No API key reads a project space's plan or its privileges, and HQ decides
 * each privilege on its own (`accounting/utils/__init__.py::domain_has_privilege`,
 * by the subscribed plan version's role or a legacy toggle keyed by that
 * privilege), so a publish asks the person to confirm each one this names,
 * once per project space. Each rule reads the emitter's own decision: the
 * function that decides whether the wire holds the content HQ gates is the
 * one this calls, so the confirmation and the wire cannot disagree.
 *
 * HQ's privilege slugs stay inside `lib/commcare`. `requiredPlanFeatures`
 * is the crossing into the public vocabulary of `lib/publish/planFeatures.ts`,
 * which every surface reads.
 */

import { descendantFieldUuids, orderedFormUuids } from "@/lib/doc/fieldWalk";
import {
	extractLookupReferenceOccurrences,
	PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
} from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	declaresAndroid,
	declaresWebApps,
	effectiveCaseSearchConfig,
	type PlatformFeatureUse,
	targetConditionUses,
	type Uuid,
} from "@/lib/domain";
import { formOfField } from "@/lib/domain/fieldForm";
import { BUILT_IN_ANDROID_APP_ACTIONS } from "@/lib/domain/fields/androidApp";
import {
	menusUsingWorkerRecord,
	type WorkerRecordRequirement,
	workerRecordRequirements,
} from "@/lib/domain/workerRecordRequirements";
import {
	type PlanFeatureId,
	type PlanFeatureUse,
	planFeatureUse,
} from "@/lib/publish/planFeatures";
import { fieldTakesCaseChoices } from "./caseOptions";
import { planFormCaseWire } from "./casePlacementPlan";
import { formConnectActivities } from "./connectSlugs";
import { expandedFormSources } from "./expander";
import { formLinkProjectionContext } from "./formLinkProjection";
import { formsReadingLocationsFixture } from "./locations/readsLocationsFixture";
import type { LookupWireNaming } from "./lookup/naming";
import { advancedModulesWithCaseListMenuItem } from "./moduleKind";
import type { AttachmentUrlTarget } from "./xform/captureUrlNode";
import { formEmitsSaveToCase } from "./xform/caseOps";
import { formSourceHoldsSupplyPointText } from "./xform/supplyPointText";

/** The privileges a rule below derives, by HQ's slug. */
export const HQ_PLAN_PRIVILEGE_IDS = [
	"cloudcare",
	"custom_icon_badges",
	"templated_intents",
	"custom_intents",
	"user_case",
	"lookup_tables",
	"child_cases",
	"case_sharing_groups",
	"form_link_workflow",
	"save_to_case",
	"locations",
	"data_forwarding",
	"locked_admin_questions",
	"app_dependencies",
	"geocoder",
	"build_profiles",
	"practice_mobile_workers",
] as const;
export type HqPlanPrivilegeId = (typeof HQ_PLAN_PRIVILEGE_IDS)[number];

/** One privilege this app needs, its gate entry, and why. */
export interface HqPlanPrivilegeUse {
	readonly id: HqPlanPrivilegeId;
	/** The gate entry id in `lib/commcare/surface/entries/gates.json`. */
	readonly gate: `privilege/${HqPlanPrivilegeId | "templated_intents+custom_intents"}`;
	/** One sentence per form that needs it, in form order, then the publish's own. */
	readonly reasons: readonly string[];
}

/**
 * Each form's Connect blocks, as `formConnectActivities` resolves them. Several
 * rules read it, so one derivation builds it once and hands it to each.
 */
export type ConnectBlocks = ReturnType<typeof formConnectActivities>;

/** What this publish sends besides the app, from Nova's own data. */
export interface PlanPrivilegePushes {
	/** The publish sends a lookup table workbook. */
	readonly lookupTables: boolean;
	/** The publish sends at least one place. */
	readonly places: boolean;
	/** Existing installation profiles that need an authorized edit on this target. */
	readonly hasTargetProfiles?: boolean;
}

/**
 * The current plans, as HQ's `accounting/bootstrap/features.py` names its
 * lists and the subscription page names the plans, cheapest first. Every
 * other list in that file is a grandfathered plan.
 */
export const CURRENT_PLANS = [
	["community_v2", "Free"],
	["standard_v2", "Standard"],
	["pro_v1", "Pro"],
	["advanced_v0", "Advanced"],
	["enterprise_v0", "Enterprise"],
] as const;

/** Each privilege's plan feature in Nova's vocabulary. */
export const PLAN_FEATURE_FOR_PRIVILEGE = {
	cloudcare: "web-apps",
	custom_icon_badges: "menu-badges",
	user_case: "worker-records",
	templated_intents: "built-in-android-apps",
	custom_intents: "external-android-apps",
	lookup_tables: "lookup-tables",
	child_cases: "child-cases",
	case_sharing_groups: "case-sharing-groups",
	form_link_workflow: "form-links",
	save_to_case: "advanced-case-actions",
	locations: "organization",
	data_forwarding: "data-forwarding",
	locked_admin_questions: "locked-questions",
	app_dependencies: "required-android-apps",
	geocoder: "geocoder",
	build_profiles: "installation-profiles",
	practice_mobile_workers: "practice-workers",
} as const satisfies Record<HqPlanPrivilegeId, PlanFeatureId>;

/** A form named as every reason names it: its name, trimmed, or its id. */
function formName(doc: BlueprintDoc, formUuid: Uuid): string {
	const form = doc.forms[formUuid];
	if (form === undefined) return formUuid;
	return form.name.trim() || form.id;
}

/**
 * One sentence per form that holds a question searching for an address, in
 * form order: what `geocoder` and the `address-search` capability both say.
 */
export function addressSearchFormReasons(
	doc: BlueprintDoc,
	uses: readonly PlatformFeatureUse[],
): string[] {
	const forms = new Set(
		uses.flatMap((use) =>
			use.owner.kind === "field" ? [use.owner.formUuid] : [],
		),
	);
	const menus = new Set(
		uses.flatMap((use) =>
			use.owner.kind === "search-input" ? [use.owner.moduleUuid] : [],
		),
	);
	return [
		...formsInOrder(doc).flatMap(({ formUuid }) =>
			forms.has(formUuid)
				? [
						`${formName(doc, formUuid)} has a question that searches for an address in Web Apps.`,
					]
				: [],
		),
		...doc.moduleOrder.flatMap((id) => {
			const module = doc.modules[id];
			return module === undefined || !menus.has(id)
				? []
				: [
						`Search in ${module.name.trim() || module.id} lets workers choose an address in Web Apps.`,
					];
		}),
	];
}

/** Every form of the document, in its form order. */
function formsInOrder(
	doc: BlueprintDoc,
): { moduleUuid: Uuid; formUuid: Uuid }[] {
	return doc.moduleOrder.flatMap((moduleUuid) =>
		doc.modules[moduleUuid] === undefined
			? []
			: orderedFormUuids(doc, moduleUuid).flatMap((formUuid) =>
					doc.forms[formUuid] === undefined ? [] : [{ moduleUuid, formUuid }],
				),
	);
}

/** Basic Case Management offers the literal user index under USERCASE. */
export function formsWritingThroughUserIndex(doc: BlueprintDoc): Uuid[] {
	return formsInOrder(doc).flatMap(({ formUuid }) =>
		doc.forms[formUuid].caseOperations?.some((operation) =>
			operation.writes?.some((write) =>
				write.via?.some((step) => step.identifier === "user"),
			),
		)
			? [formUuid]
			: [],
	);
}

/**
 * The forms that use the worker's own record, in the document's form order:
 * a positioned delivery counts when its recipient expressions read a
 * worker property. The worker-record-access preflight edge, the setup
 * artifact's `worker-record` section and the `user_case` confirmation's
 * reasons all read this one list.
 */
export function formsUsingWorkerRecord(
	doc: BlueprintDoc,
): WorkerRecordRequirement[] {
	return workerRecordRequirements(doc);
}

/** "Lesson sends a learn module and an assessment to CommCare Connect." */
function connectFormReasons(
	doc: BlueprintDoc,
	connect: ConnectBlocks,
): string[] {
	return formsInOrder(doc).flatMap(({ formUuid }) => {
		const blocks = connect.get(formUuid);
		if (blocks === undefined) return [];
		const counts = new Map<string, number>();
		for (const {
			field: { activity },
		} of blocks)
			counts.set(activity.kind, (counts.get(activity.kind) ?? 0) + 1);
		const names = [
			["learning-module", "a learn module", "learn modules"],
			["assessment", "an assessment", "assessments"],
			["delivery", "a deliver unit", "deliver units"],
			["assigned-task", "a task", "tasks"],
		] as const;
		const named = names.flatMap(([kind, one, plural]) => {
			const count = counts.get(kind) ?? 0;
			return count === 0 ? [] : [count === 1 ? one : `${count} ${plural}`];
		});
		return [
			`${formName(doc, formUuid)} sends ${named.join(" and ")} to CommCare Connect.`,
		];
	});
}

/**
 * The form slots whose expressions CommCare HQ keeps outside the form's
 * source: a form's display condition is its menu command's (the suite's), and
 * an after-submit link's condition and carried values are its suite entry's
 * stack (`suite_xml/post_process/workflow.py`). Every field slot, a Connect
 * block's, a case operation's and a form's open and close conditions are the
 * source's.
 */
const FORM_SLOTS_OUTSIDE_SOURCE: ReadonlySet<string> = new Set([
	"form_display_condition",
	"form_link_condition",
	"form_link_target",
	"form_link_datum_name",
	"form_link_datum_xpath",
]);

/**
 * Whether some form's source reads a lookup table: a table read in a field's
 * slot or in a slot of a form the source carries (`FORM_SLOTS_OUTSIDE_SOURCE`
 * names the rest), which the source declares as
 * `src="jr://fixture/item-list:<tag>"`, the text
 * `models/forms.py::FormBase.has_fixtures` looks for.
 */
function formSourceReadsTable(doc: BlueprintDoc): boolean {
	return extractLookupReferenceOccurrences(
		doc,
		PRODUCTION_LOOKUP_REFERENCE_EXTRACTORS,
	).some(
		(occurrence) =>
			occurrence.location.scope === "field" ||
			(occurrence.location.scope === "form" &&
				!FORM_SLOTS_OUTSIDE_SOURCE.has(occurrence.registrySlot)),
	);
}

/**
 * The plan privileges this app needs on a project space, each with why, in
 * `HQ_PLAN_PRIVILEGE_IDS`' order. `pushes` says what this publish sends
 * beside the app (a lookup table workbook, places); both come from Nova's
 * own data, before CommCare HQ is asked anything. `attachmentTarget` is the
 * one the emitter is handed for the app this describes (a publish's is its
 * own project space; an import file's may be none), since whether a capture
 * written as a link is a case write depends on it. `connect` is the app's
 * Connect blocks, for a caller that already holds them.
 */
export function requiredPlanPrivileges(
	doc: BlueprintDoc,
	pushes: PlanPrivilegePushes,
	attachmentTarget: AttachmentUrlTarget | null,
	connect: ConnectBlocks = formConnectActivities(doc),
): HqPlanPrivilegeUse[] {
	const uses: HqPlanPrivilegeUse[] = [];
	const add = (id: HqPlanPrivilegeId, reasons: readonly string[]): void => {
		if (reasons.length === 0) return;
		uses.push({
			id,
			gate:
				id === "custom_intents" || id === "templated_intents"
					? "privilege/templated_intents+custom_intents"
					: `privilege/${id}`,
			reasons,
		});
	};
	const forms = formsInOrder(doc);
	/* The form link context the emitter builds (`expander.ts::expandDoc`),
	 * so each form's actions and case writes are the ones it writes. */
	const linkContext = formLinkProjectionContext(doc, {
		entryMetadataOnly: true,
		attachmentTarget,
	});

	/* `cloudcare`: HQ's settings page turns the app's Web App setting off on
	 * any save in a project space without it (`views/apps.py::edit_app_attr`),
	 * and Web Apps refuses a mobile worker there
	 * (`cloudcare/views.py::FormplayerMain.dispatch`). */
	add("cloudcare", declaresWebApps(doc) ? ["This app runs in Web Apps."] : []);

	add(
		"custom_icon_badges",
		doc.moduleOrder.flatMap((moduleUuid) => {
			const module = doc.modules[moduleUuid];
			if (!module) return [];
			const own =
				module.badge === undefined ? [] : [`${module.name} has a menu badge.`];
			return [
				...own,
				...orderedFormUuids(doc, moduleUuid).flatMap((formUuid) =>
					doc.forms[formUuid]?.badge === undefined
						? []
						: [`${formName(doc, formUuid)} has a form badge.`],
				),
			];
		}),
	);

	// The custom privilege covers all actions, including templates. Ask once
	// for the least privilege that lets HQ build this entire application.
	const androidForms = forms.flatMap(({ formUuid }) => {
		const actions = [...descendantFieldUuids(doc, formUuid)].flatMap((uuid) => {
			const field = doc.fields[uuid];
			return field?.kind === "text" && field.androidApp?.kind === "open-app"
				? [field.androidApp.action]
				: [];
		});
		return actions.length
			? [
					{
						formUuid,
						custom: actions.some(
							(action) => !BUILT_IN_ANDROID_APP_ACTIONS.has(action),
						),
					},
				]
			: [];
	});
	const custom = androidForms.some((form) => form.custom);
	add(
		custom ? "custom_intents" : "templated_intents",
		androidForms
			.filter((form) => !custom || form.custom)
			.map(
				({ formUuid }) =>
					`${formName(doc, formUuid)} opens an Android app to answer a question.`,
			),
	);

	/* `user_case`: HQ's build fails for a form that saves to the worker's
	 * record (`helpers/validators.py::ApplicationValidator._check_subscription`),
	 * and a worker's record is made only under the privilege
	 * (`callcenter/sync_usercase.py::_iter_sync_usercase_helpers`), so every
	 * value a form reads from it is blank. */
	add("user_case", [
		...formsWritingThroughUserIndex(doc).map(
			(formUuid) =>
				`${formName(doc, formUuid)} saves to a case linked through its user index.`,
		),
		...doc.moduleOrder.flatMap((uuid) =>
			doc.modules[uuid]?.caseType === "commcare-user"
				? [`${doc.modules[uuid].name} lists worker records.`]
				: [],
		),
		...formsUsingWorkerRecord(doc).map(
			(form) =>
				`${form.name} ${
					form.reads && form.writes
						? "reads and saves"
						: form.writes
							? "saves"
							: "reads"
				} worker information.`,
		),
		...menusUsingWorkerRecord(doc).map(
			(menu) => `${menu.name} displays information from the worker’s record.`,
		),
	]);

	/* `lookup_tables`: the build fails for a form whose source reads a table
	 * (`helpers/validators.py::ApplicationBaseValidator._validate_fixtures`,
	 * over `models/forms.py::FormBase.has_fixtures`), the workbook push is
	 * answered with HQ's Upgrade Required page
	 * (`fixtures/dispatcher.py::require_can_edit_fixtures`), and Vellum
	 * reports an error on every question that holds an itemset, one over the
	 * worker's cases among them (`src/itemset.js`). A table read only outside
	 * every form's source (a menu's or a form's display condition, a case
	 * list, a Search field, an after-submit link) asks nothing of the plan
	 * where the publish sends no workbook: the validator reads forms alone,
	 * and a worker's restore carries every table with no privilege asked
	 * (`fixtures/fixturegenerators.py::ItemListsProvider`). */
	const readsTable = pushes.lookupTables || formSourceReadsTable(doc);
	add("lookup_tables", [
		...(readsTable ? ["The app reads data from a lookup table."] : []),
		...forms.flatMap(({ formUuid }) => {
			const fields = [...descendantFieldUuids(doc, formUuid)].map(
				(uuid) => doc.fields[uuid],
			);
			if (
				fields.some(
					(field) =>
						(field?.kind === "single_select" ||
							field?.kind === "multi_select") &&
						field.optionsSource.kind === "query",
				)
			)
				return [
					`${formName(doc, formUuid)} uses a query to offer choices from worker data.`,
				];
			return fields.some(
				(field) => field !== undefined && fieldTakesCaseChoices(field),
			)
				? [`${formName(doc, formUuid)} offers cases as a question's choices.`]
				: [];
		}),
	]);

	/* Each form's one wire plan, as the emitter writes it. */
	const wirePlan = (formUuid: Uuid) =>
		planFormCaseWire(doc, formUuid, { attachmentTarget });

	/* `child_cases`: HQ's Case Management page keeps a form's child cases
	 * un-editable without it (`add_ons.py::_ADD_ONS["subcases"]`, whose
	 * `used_in_form` reads the `subcases` list's length). The list holds each
	 * basic subcase placement (`casePlacementPlan.ts`). An advanced form asks
	 * nothing of its own: HQ's build checks only the worker's record
	 * (`helpers/validators.py::ApplicationValidator._check_subscription`),
	 * and the advanced Case Management page reads no add-on privilege
	 * (`static/app_manager/js/forms/advanced/case_config_ui.js`). */
	add(
		"child_cases",
		forms.flatMap(({ formUuid }) => {
			const plan = wirePlan(formUuid);
			return plan.kind === "basic" && plan.actions.subcases.length > 0
				? [`${formName(doc, formUuid)} creates or updates a child case.`]
				: [];
		}),
	);

	/* `form_link_workflow`: HQ's form settings page posts no link without it
	 * and its view ignores one that is posted (`views/forms.py::_edit_form_attr`),
	 * so nobody can change the links Nova wrote. The emitter writes
	 * `post_form_workflow: "form"` exactly for a form with links. */
	add(
		"case_sharing_groups",
		doc.appSettings.caseSharing
			? ["New cases can belong to a worker’s case-sharing group."]
			: [],
	);

	add(
		"form_link_workflow",
		forms.flatMap(({ formUuid }) =>
			(doc.forms[formUuid]?.formLinks ?? []).length > 0
				? [
						`${formName(doc, formUuid)} opens another form after it is submitted.`,
					]
				: [],
		),
	);

	/* `save_to_case`: HQ loads Vellum's `saveToCase` plugin only under it
	 * (`views/formdesigner.py::_get_vellum_plugins`), so a save in the form
	 * builder discards the case binds of every Save to Case block. Asked for
	 * each form whose plan holds a Save to Case block, of a basic or an
	 * advanced form alike, and whose source writes that block. */
	add(
		"save_to_case",
		forms.flatMap(({ formUuid }) =>
			wirePlan(formUuid).saveToCase.length > 0 &&
			formEmitsSaveToCase(doc, formUuid, linkContext)
				? [
						`${formName(doc, formUuid)} writes its case changes as Save to Case blocks.`,
					]
				: [],
		),
	);

	/* `locations`: without it no location list reaches a worker
	 * (`domain/models.py::Domain.uses_locations`, read by
	 * `locations/fixtures.py::should_sync_flat_fixture`), and HQ answers the
	 * place push 403 (`locations/resources/v0_5.py::BaseLocationsResource.dispatch`).
	 * The form list reads the shared wire serializer's instance dependencies. */
	add("locations", [
		...flatLocationFixtureReasons(doc),
		...(pushes.places
			? ["This publish sends the places in your organization."]
			: []),
	]);

	/* `data_forwarding`: HQ registers no repeat record without it
	 * (`corehq/motech/repeaters/models.py::domain_can_forward`), so its
	 * receiver takes each form and nothing reaches CommCare Connect. */
	add("data_forwarding", connectFormReasons(doc, connect));
	add(
		"app_dependencies",
		doc.appSettings.requiredAndroidApps?.length
			? ["Workers need other Android apps before opening this app."]
			: [],
	);

	/* `geocoder`: Web Apps builds an address question's search only where
	 * the project space has it and advanced case search
	 * (`cloudcare/views.py::has_geocoder_privs`); otherwise `getEntry` builds
	 * an `UnsupportedEntry` whose answer is "Not Supported by Web Entry"
	 * (`cloudcare/js/form_entry/entries.js`). The flag half is the
	 * `address-search` capability the publish probe checks. Android reads the
	 * question as ordinary text, so an app that runs only on Android asks
	 * nothing (`lib/domain/platformUses.ts::targetConditionUses`). */
	add(
		"geocoder",
		targetConditionUses(doc).flatMap((condition) =>
			condition.condition.planFeature === "geocoder"
				? addressSearchFormReasons(doc, condition.uses)
				: [],
		),
	);

	const lockedForms = new Set(
		Object.values(doc.fields)
			.filter((field) => field.lockedInHq === true)
			.map((field) => formOfField(doc, field.uuid)),
	);
	add(
		"locked_admin_questions",
		forms
			.filter(({ formUuid }) => lockedForms.has(formUuid))
			.map(
				({ formUuid }) =>
					`${formName(doc, formUuid)} holds a question locked in CommCare HQ.`,
			),
	);

	const profiles = Object.values(doc.appSettings.installationProfiles ?? {});
	add(
		"build_profiles",
		profiles.length
			? [
					`Workers can choose from ${profiles.length} named installation${profiles.length === 1 ? "" : "s"}.`,
				]
			: pushes.hasTargetProfiles
				? ["Update the named installations already on this project space."]
				: [],
	);
	const practice = profiles.filter(
		(profile) => profile.requiresPracticeWorker,
	).length;
	add(
		"practice_mobile_workers",
		practice
			? [
					`${practice} named installation${practice === 1 ? " uses" : "s use"} a practice worker from this project space.`,
				]
			: [],
	);
	return uses;
}

/** The plan features this app needs, in Nova's vocabulary, each keeping its reasons. */
export function requiredPlanFeatures(
	doc: BlueprintDoc,
	pushes: PlanPrivilegePushes,
	attachmentTarget: AttachmentUrlTarget | null,
	connect: ConnectBlocks = formConnectActivities(doc),
): PlanFeatureUse[] {
	return requiredPlanPrivileges(doc, pushes, attachmentTarget, connect).map(
		(use) => planFeatureUse(PLAN_FEATURE_FOR_PRIVILEGE[use.id], use.reasons),
	);
}

/**
 * The reasons a Connect forwarder is asked about: one sentence per form that
 * sends a block to CommCare Connect, the same sentences Data Forwarding's
 * reasons hold. Empty for an app with no Connect block.
 */
export function connectForwarderReasons(
	doc: BlueprintDoc,
	connect: ConnectBlocks = formConnectActivities(doc),
): string[] {
	return connectFormReasons(doc, connect);
}

/**
 * The reasons the flat location list is asked about: one sentence per form
 * whose source or links read places, in form order. A form whose only read is
 * a case owner taken from a place says so; any other read says the form
 * reads places. Empty for an app that reads none. The `locations`
 * privilege's form reasons are these same sentences.
 */
export function flatLocationFixtureReasons(doc: BlueprintDoc): string[] {
	return formsReadingLocationsFixture(doc).map(({ formUuid, why }) =>
		why === "owner"
			? `${formName(doc, formUuid)} sets a case's owner from a place in your organization.`
			: `${formName(doc, formUuid)} reads places in your organization.`,
	);
}

/**
 * The reasons sync on form entry is asked about: one sentence per form that
 * works on a case in a module whose case list offers Search, in form order,
 * for an app that declares Android. HQ's build gives each such form's entry a
 * claim that always posts while the project space syncs cases on form entry
 * (`suite_xml/sections/entries.py::EntriesHelper.include_post_in_entry`,
 * called only for a form that requires a case), and Android can't open a form
 * whose entry asks for a sync (`HomeScreenBaseActivity.launchRemoteSync`).
 * Empty for an app that does not declare Android.
 */
export function formEntrySyncReasons(doc: BlueprintDoc): string[] {
	if (!declaresAndroid(doc)) return [];
	return formsInOrder(doc).flatMap(({ moduleUuid, formUuid }) => {
		const module = doc.modules[moduleUuid];
		const form = doc.forms[formUuid];
		if (
			effectiveCaseSearchConfig(module) === undefined ||
			!(form.caseSelections === undefined
				? CASE_LOADING_FORM_TYPES.has(form.type)
				: form.caseSelections.some((row) => row.source.kind === "choose"))
		) {
			return [];
		}
		const moduleName = module.name.trim() || module.id;
		return [
			`${formName(doc, formUuid)} works on a case chosen in ${moduleName}, a menu with Search.`,
		];
	});
}

/**
 * The reasons CommCare Supply is asked about, in document order. Where a
 * project space has it on, HQ's build adds steps Nova did not write
 * (`suite_xml/sections/entries.py::EntriesHelper.entry_for_module`): a
 * `product_id` datum on an advanced menu's case list menu item, and a datum
 * from the worker's supply point, with assertions, on a form whose stored
 * source holds `instance('commcaresession')/session/data/supply_point_id`.
 * No API key reads the setting.
 *
 * One sentence per module `moduleKind.ts::advancedModulesWithCaseListMenuItem`
 * returns, then one per form, in form order, whose emitted HQ source holds
 * the text in some decoded attribute value, text node or comment
 * (`xform/supplyPointText.ts::formSourceHoldsSupplyPointText`). The sources
 * are the app's own emission under `lookupNaming`, the naming of the
 * Project's definitions the publish or the import file emits under
 * (`undefined` for an app that reads no table), with no attachment target.
 * The naming carries each column's type, which lowers a comparison of a
 * table's value. No admitted document's source holds the text: an itext
 * text's `instance(` is written with its bracket as an output
 * (`xform/builder.ts::literalLabelNodes`), a literal is split there
 * (`xpath/wire/serialize.ts::literalPieces`), a form's name and its
 * Connect texts are refused at the gate (`FORM_TEXT_READ_AS_INSTANCE`), and
 * a choice's value by its own grammar
 * (`lib/domain/selectOptionValue.ts`, `instance-read`). So
 * the form half reads the emission as a guard, and names a form only where
 * some spelling writes the text whole. HQ's third trigger, a last load's
 * `show_product_stock`, is never a reason: Nova always writes it false.
 * Empty for an app with neither.
 */
export function commtrackReasons(
	doc: BlueprintDoc,
	lookupNaming: LookupWireNaming | undefined,
): string[] {
	const menuReasons = advancedModulesWithCaseListMenuItem(doc).map(
		(moduleUuid) => {
			const module = doc.modules[moduleUuid];
			const moduleName = module.name.trim() || module.id;
			return `${moduleName} shows its case list as its own menu item, in a menu CommCare HQ builds as advanced.`;
		},
	);
	const forms = formsInOrder(doc);
	if (forms.length === 0) return menuReasons;
	const sources = expandedFormSources(doc, {
		...(lookupNaming !== undefined && { lookupNaming }),
		attachmentTarget: null,
	});
	const formReasons = forms.flatMap(({ formUuid }) => {
		const source = sources.get(formUuid);
		return source !== undefined && formSourceHoldsSupplyPointText(source)
			? [
					`${formName(doc, formUuid)} holds the text instance('commcaresession')/session/data/supply_point_id, which CommCare HQ reads as the session's supply point.`,
				]
			: [];
	});
	return [...menuReasons, ...formReasons];
}
