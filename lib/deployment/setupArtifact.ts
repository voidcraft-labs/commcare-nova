// lib/deployment/setupArtifact.ts
//
// What Nova will create on a CommCare HQ project space, and what a person
// still has to set up there by hand.
//
// **It is regenerated from the document on every read and never stored.**
// That is the load-bearing property: a stored copy would go stale the
// first time somebody renamed a worker property, and an author following
// stale instructions would configure the target wrongly and have no way
// to tell. Nothing here is persisted, cached, or versioned.
//
// **Every section is target-aware.** The project space slug appears in
// each URL and in the prose, because "go to your project's Organization
// Levels page" is not an instruction somebody can follow and
// `https://www.commcarehq.org/a/rhi-bihar/settings/locations/location_types/`
// is.
//
// **It never claims a prerequisite was installed.** Most sections here
// exist precisely because CommCare HQ exposes no API-key path for them:
// the user-data schema and organization levels are session-only HTML
// forms (`users/views/mobile/custom_data_fields.py::UserFieldsView`,
// `locations/views.py::LocationTypesView`), automations have no REST
// resource at all, and building and releasing sit behind
// `require_can_edit_apps`.
//
// Lookup tables are the first one that flipped, and they show the shape
// the rest take when their drivers ship: the same artifact, one section
// rewritten from an instruction into a RECORD of what Nova did, never a
// second document and never a capability flag. It still states what a
// person cannot see for themselves — which tables Nova owns there — so
// the section remains worth reading after the work is done.

import { buildAutomationSetupGuide } from "@/lib/automations/setupGuidance";
import { distanceSearchProperties } from "@/lib/commcare/distanceSearches";
import { formsUsingWorkerRecord } from "@/lib/commcare/planPrivileges";
import { COMMCARE_SERVERS, type CommCareServer } from "@/lib/commcare/servers";
import type { BlueprintDoc, OrganizationLevel } from "@/lib/domain";
import {
	declaresAndroid,
	declaresWebApps,
	entryPointInventory,
	orderedAutomations,
	orderedLocationProperties,
	orderedOrganizationLevels,
	orderedUserProperties,
	organizationLevelsOf,
	ownRecordValue,
} from "@/lib/domain";
import { NATIVE_INSTALLATION_CHOICES } from "@/lib/domain/installationProfiles";
import { menusUsingWorkerRecord } from "@/lib/domain/workerRecordRequirements";
import type { OrganizationSnapshot } from "@/lib/organization/types";
import {
	DISTANCE_SEARCH_SETUP_CAVEATS,
	DISTANCE_SEARCH_SETUP_TITLE,
	distanceSearchSetupReaders,
	distanceSearchSetupStep,
	distanceSearchSetupSummary,
} from "@/lib/publish/distanceSearchSetup";
import {
	LOGO_UPLOAD_STEP_TEXT,
	workerLevelConfirmationLabel,
} from "@/lib/publish/planFeatures";
import { workerRecordSetup } from "./workerRecordRequirements";

type SetupArtifactSectionId =
	| "lookup-tables"
	| "worker-data"
	| "worker-record"
	| "organization"
	| "place-data"
	| "places"
	| "automations"
	| "distance-search"
	| "build-and-release"
	| "web-apps"
	| "logo"
	| "deep-links";

/**
 * One instruction.
 *
 * `detail` lines belong to the step above them. They are a separate slot
 * rather than an indent convention because both renderers have to know the
 * difference: text numbering would count them, and a DOM list would give
 * each one its own number and show the leading spaces.
 */
export interface SetupArtifactStep {
	/**
	 * Stable identity for this step.
	 *
	 * A real id rather than a list position, for the same reason everything
	 * else in Nova is: two organization levels can produce identical detail
	 * lines, and a renderer keyed on position or text would confuse them.
	 * It is the authored UUID wherever one exists.
	 */
	readonly id: string;
	readonly text: string;
	readonly detail: readonly string[];
}

export interface SetupArtifactSection {
	readonly id: SetupArtifactSectionId;
	readonly title: string;
	/** Why this section exists, in the author's words. */
	readonly summary: string;
	/** The exact page on the target project space, when there is one. */
	readonly url: string | null;
	readonly steps: readonly SetupArtifactStep[];
	readonly caveats: readonly string[];
}

function step(
	id: string,
	text: string,
	detail: readonly string[] = [],
): SetupArtifactStep {
	return { id, text, detail };
}

export interface SetupArtifact {
	readonly server: CommCareServer;
	readonly domain: string;
	/** The CommCare HQ app id, once one exists. */
	readonly hqAppId: string | null;
	readonly sections: readonly SetupArtifactSection[];
}

export interface SetupArtifactInput {
	/** Where the revision on this destination runs. Other setup sections use the current doc. */
	readonly publishedPlatforms?: Pick<BlueprintDoc, "appSettings"> | null;
	readonly doc: BlueprintDoc;
	readonly server: CommCareServer;
	readonly domain: string;
	readonly hqAppId: string | null;
	/**
	 * The app's places and, while CommCare HQ manages them, the project space
	 * they are a copy of; null where they could not be read. Null leaves out
	 * every section that depends on who makes the organization on the target
	 * (its levels, place information and places), since the artifact cannot
	 * tell whether that is Nova or CommCare HQ, and an automation names its
	 * places by id.
	 */
	readonly organization: SetupArtifactOrganization | null;
	/**
	 * The codes of the levels a person confirmed take workers on the target
	 * (the deployment's `worker-level` confirmations). Absent when the caller
	 * has no deployment to speak for, which is none confirmed.
	 */
	readonly confirmedWorkerLevels?: ReadonlySet<string>;
	/**
	 * The lookup tables this app reads, and whether they are on the target
	 * yet. Absent when the caller has no deployment to speak for — the
	 * artifact then simply omits the section rather than guessing.
	 */
	readonly lookupTables?: readonly SetupArtifactLookupTable[];
	/**
	 * Which of this app's places the target already holds, keyed by the
	 * place's Nova uuid. Absent when the caller has no deployment to speak
	 * for, and the places section then says what a publish WILL do rather
	 * than what it has done.
	 */
	readonly pushedPlaces?: ReadonlyMap<string, { readonly adopted: boolean }>;
}

/**
 * The app's places, and the project space they are a copy of while CommCare
 * HQ manages them (`hq`, which only a refresh writes).
 */
export type SetupArtifactOrganization = Pick<
	OrganizationSnapshot,
	"locations" | "hq"
>;

/**
 * Whether CommCare HQ manages the app's places on `target`. There the levels
 * and places are that project space's own, and a publish sends no place.
 * Anywhere else the places, a managed copy's included, go out as places Nova
 * made, at levels a person makes by hand.
 */
export function placesManagedOn(
	hq: OrganizationSnapshot["hq"],
	target: { readonly server: string; readonly domain: string },
): boolean {
	return (
		hq !== undefined &&
		hq.server === target.server &&
		hq.domain === target.domain
	);
}

function managedHere(input: SetupArtifactInput): boolean {
	return (
		input.organization !== null && placesManagedOn(input.organization.hq, input)
	);
}

function hqBase(server: CommCareServer): string {
	return COMMCARE_SERVERS[server].baseUrl;
}

/**
 * How a level's case flow reads on CommCare HQ's Organization Levels page.
 *
 * The labels here are the ones actually on that page
 * (`locations/templates/locations/location_types.html`), not Nova's
 * vocabulary and not the model field names. An instruction naming a
 * control the reader cannot find is not an instruction.
 */
function levelCaseFlowSteps(
	level: OrganizationLevel,
	levelName: (uuid: string) => string,
): string[] {
	const steps: string[] = [];
	const flow = level.caseFlow;
	if (level.tracksStock !== undefined)
		steps.push(
			level.tracksStock
				? "Tick “Tracks Stock” for this level."
				: "Leave “Tracks Stock” unticked for this level.",
		);
	steps.push(
		flow.ownsCases ? "Tick “Owns Cases”." : "Leave “Owns Cases” unticked.",
	);
	// "Has Users" and "View Child Data to Level" sit behind a domain
	// toggle, so the instruction has to say what to do when they are not
	// on the page rather than sending somebody hunting.
	//
	// A new level arrives with "Has Users" TICKED: `locations/models.py`
	// declares `has_users = BooleanField(default=True)` and
	// `locations/js/location_types.js` seeds a new row's
	// `has_users_setting` to true ("new loc types default to true"), then
	// posts `has_users` on every save whether or not the column is on the
	// page. So the work is in unticking it, and a hidden column means the
	// level is saved allowing workers, which is why the no-workers arm
	// cannot say "nothing to do".
	steps.push(
		flow.workers === "assigned"
			? "Leave “Has Users” ticked; it arrives ticked. If you cannot see that column, nothing to do: CommCare HQ allows workers here anyway."
			: "Untick “Has Users”; it arrives ticked. If you cannot see that column, this project space does not have the restore-file location toggle, and CommCare HQ will allow workers to be assigned here even though your app does not put any here.",
	);
	if (flow.workers === "none") {
		steps.push(
			"CommCare HQ locks “Has Users” on once workers are already assigned to a place at this level. If it will not untick, move those workers first.",
		);
	}
	if (flow.workers === "assigned") {
		switch (flow.descendantCases.kind) {
			case "none":
				steps.push("Leave “View Child Data” unticked.");
				break;
			case "all":
				steps.push(
					"Tick “View Child Data” and leave “View Child Data to Level” unset, so workers here receive cases from every place below them.",
				);
				break;
			case "down-to":
				steps.push(
					`Tick “View Child Data” and set “View Child Data to Level” to “${levelName(flow.descendantCases.levelUuid)}”. If you cannot see that second column, this project does not have the restore-file location toggle and the limit cannot be set.`,
				);
				break;
		}
	}
	return steps;
}

/** How a level's address book reads on the same page. */
function levelAddressBookSteps(
	level: OrganizationLevel,
	levelName: (uuid: string) => string,
): string[] {
	const book = level.addressBook;
	// The four arms map onto CommCare HQ's five sync-settings dials. Each
	// one traces cleanly through
	// `locations/sql_templates/get_location_fixture_ids.sql`, whose own
	// header comment then lists the combinations it calls ambiguous or
	// logically inconsistent. Nova's closed union is what keeps those
	// unauthorable, most sharply `include_only` together with
	// `expand_from_root`, which yields NO locations at all (the include-only
	// arm matches on `loc_id = loc.id`, and `expand_from_root` sets `loc_id`
	// to NULL), and which a person filling this page in by hand can reach.
	//
	// There is no "expand from root" checkbox: `location_types.js` puts a
	// synthetic *root* entry into the "Level to expand from" dropdown and
	// derives `expand_from_root` from whether it is selected.
	const alsoTop = (uuid: string | undefined): string[] =>
		uuid === undefined
			? []
			: [
					`Set “Include without expanding” to “${levelName(uuid)}”, so workers here also carry the top of the organization down to that rung.`,
				];
	const expandTo = (uuid: string | undefined): string[] =>
		uuid === undefined
			? []
			: [
					`Set “Level to expand to” to “${levelName(uuid)}” to stop descending there.`,
				];
	switch (book.reach) {
		case "own-branch":
			return [
				"Leave “Level to expand from” unset, so workers carry their own place, everything under it, and the chain above it.",
				...expandTo(book.downToLevelUuid),
				...alsoTop(book.alsoIncludeTopDownToLevelUuid),
			];
		case "own-branch-limited":
			return [
				`Set “Include only” to exactly these levels: ${book.levelUuids
					.map((uuid) => `“${levelName(uuid)}”`)
					.join(", ")}.`,
				/* "Include only" sits between the other two dials in the query's
				 * precedence, and loses to one while silently beating the other:
				 * the depth column takes `expand_to_id` first, so a level with
				 * "Level to expand to" set never reaches the include-only arm at
				 * all; and the expand-from column is guarded by
				 * `NOT EXISTS (… include_only …)`, so "Level to expand from" is
				 * ignored outright. Both are settings a reader would believe had
				 * taken effect. */
				"Leave “Level to expand to” and “Level to expand from” unset. CommCare HQ ignores “Include only” when the first is set, and ignores the second when “Include only” is set. Either way one of them silently does nothing.",
				...alsoTop(book.alsoIncludeTopDownToLevelUuid),
			];
		case "shared-branch":
			return [
				`Set “Level to expand from” to “${levelName(book.fromLevelUuid)}”, so the branch a worker carries starts there rather than at their own place and they can name their siblings.`,
				...expandTo(book.downToLevelUuid),
			];
		case "whole-organization":
			return [
				"Set “Level to expand from” to “root”, so workers here carry the whole organization.",
				...expandTo(book.downToLevelUuid),
			];
	}
}

function setupLevels(doc: BlueprintDoc): OrganizationLevel[] {
	// Parents before children, so the page can be filled top down:
	// retain authored order whenever the parent dependency permits it.
	const ordered: OrganizationLevel[] = [];
	const remaining = orderedOrganizationLevels(doc);
	while (remaining.length > 0) {
		const index = remaining.findIndex(
			(level) =>
				level.parentLevelUuid === undefined ||
				ordered.some((done) => done.uuid === level.parentLevelUuid),
		);
		if (index === -1) {
			ordered.push(...remaining);
			break;
		}
		const [next] = remaining.splice(index, 1);
		if (next !== undefined) ordered.push(next);
	}
	return ordered;
}

function organizationSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const ordered = setupLevels(input.doc);
	if (ordered.length === 0 || input.organization === null) return null;
	if (managedHere(input)) return managedOrganizationSection(input, ordered);
	const byUuid = organizationLevelsOf(input.doc);
	const levelName = (uuid: string): string =>
		ownRecordValue(byUuid, uuid)?.name ?? "the level with that id";

	const steps = ordered.map((level) => {
		const parent =
			level.parentLevelUuid === undefined
				? "no parent, so it is a top level"
				: `parent “${levelName(level.parentLevelUuid)}”`;
		return step(
			level.uuid,
			`Add a level named “${level.name}” with “Type Code” “${level.code}” and ${parent}.`,
			[
				...levelCaseFlowSteps(level, levelName),
				...levelAddressBookSteps(level, levelName),
			],
		);
	});

	/* The three gates on this page answer differently, and the caveat below
	 * says which is which. `locations/views.py::LocationTypesView.dispatch`
	 * runs `can_edit_location_types` before `require_can_edit_locations`:
	 * the first checks `edit_apps` and raises a bare `Http404`, the second
	 * lands in `users/decorators.py::require_permission_raw`, whose non-ajax
	 * denial is `PermissionDenied`, a 403 and not a 404. The paid-feature gate
	 * inside `locations_access_required` uses `requires_privilege_raise404`,
	 * so it reads as a 404 too. */
	return {
		id: "organization",
		title: "Organization levels",
		summary: `The rungs of your organization. Create these on “${input.domain}” before you add any places, because every place names the level it stands at.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/locations/location_types/`,
		steps: [
			step(
				"advanced-mode",
				"Tick “Advanced mode” at the top of the page first. Type Code, both expand settings, Include only, Include without expanding, and the user settings are hidden until you do.",
			),
			...steps,
		],
		caveats: [
			"Two levels cannot share a Type Code. CommCare HQ checks that as you type and refuses to save a duplicate.",
			"This page is the only way to define levels. CommCare HQ's location API cannot write them, and reads back only the name, code, parent, and two of the settings below, so Nova can neither create these for you nor check that you got them right.",
			"Saving this page replaces the whole list. A level you leave out is removed, and if that level still has places in it, CommCare HQ abandons the ENTIRE save with only a warning at the top of the page, so none of your other changes land either. Add to what is there rather than starting over.",
			"If you cannot open this page, what CommCare HQ says tells you which thing to fix. A page-not-found means either the project space does not have the paid Locations feature (ask support@dimagi.com), or your account lacks the “edit apps” permission. A permission-denied means you have “edit apps” but not “edit locations”. Either way the address is right, so ask whoever administers the project space rather than hunting for the page.",
		],
	};
}

/**
 * The levels of an organization CommCare HQ manages on the target: a record,
 * not an instruction. They are that project space's own, so there is nothing
 * to make, and the document's case flow for them is Preview's default, never
 * a reading of CommCare HQ: `locations/resources/v0_5.py::LocationTypeResource`
 * serves no `has_users`, and the worker API does not check it
 * (`api/user_updates.py::_verify_location_ids`). So what each level says is
 * whether a person confirmed it takes workers, which provisioning asks
 * before it stands anyone there. A confirmation of a code no level holds now
 * follows the levels, named as every surface names it
 * (`workerLevelConfirmationLabel`), since it stays on record until someone
 * withdraws it.
 */
function managedOrganizationSection(
	input: SetupArtifactInput,
	ordered: readonly OrganizationLevel[],
): SetupArtifactSection {
	const confirmed = input.confirmedWorkerLevels ?? new Set<string>();
	const held = new Set(ordered.map((level) => level.code));
	const confirmedGone = [...confirmed].filter((code) => !held.has(code));
	return {
		id: "organization",
		title: "Organization levels",
		summary: `CommCare HQ manages your organization on “${input.domain}”, so these are its levels as CommCare HQ holds them. Nova makes and changes none of them there.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/locations/location_types/`,
		steps: [
			...ordered.map((level) =>
				step(level.uuid, `“${level.name}”, with “Type Code” “${level.code}”.`, [
					confirmed.has(level.code)
						? "A member of your Project confirmed that places at this level take workers here, so Nova makes workers who stand at them."
						: "Nova asks you before it makes a worker who stands at a place at this level, because CommCare HQ doesn't tell Nova whether the level takes workers. Its Organization Levels page shows this as “Has Users”.",
				]),
			),
			...confirmedGone.map((code) =>
				step(
					`worker-level:${code}`,
					`${workerLevelConfirmationLabel(code, ordered)}.`,
					[
						"A member of your Project confirmed this, and it counts again if a level with this code comes back to the organization. You can withdraw it from this project space's card in Publishing.",
					],
				),
			),
		],
		caveats: [
			"You can add or change levels on this page in CommCare HQ. Nova never writes them.",
			"A level confirmed to take workers stays confirmed until someone withdraws it from this project space's card in Publishing.",
		],
	};
}

function workerDataSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const properties = orderedUserProperties(input.doc);
	if (properties.length === 0) return null;
	const steps = properties.map((property) => {
		const detail = [
			property.required === true
				? "Tick Required, and under “Required for” choose Mobile Workers."
				: "Leave Required unticked.",
		];
		if (property.choices !== undefined && property.choices.length > 0) {
			/* The column is "Choices" on most projects and "Validation" on one
			 * with the regex-validation feature, where the choices box appears
			 * only after choosing "Choices" from a None / Choices / Regex
			 * group. Naming both spellings costs a clause and saves a hunt. */
			detail.push(
				`Set its choices to exactly: ${property.choices.map((choice) => `“${choice}”`).join(", ")}. If that column reads “Validation” rather than “Choices”, choose “Choices” first to get the list.`,
			);
		}
		return step(
			property.uuid,
			`Add a field with “User Property” “${property.slug}” and label “${property.label}”.`,
			detail,
		);
	});
	return {
		id: "worker-data",
		title: "Worker information",
		summary: `The information your workers carry. Create one field per row on “${input.domain}” so the app can read them and so you can fill them in when you create workers.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/users/user_data/`,
		steps,
		caveats: [
			"Required always means required for mobile workers here. Nova creates mobile workers only, so web users are unaffected.",
			"Property names are what the app reads. If a field is missing on CommCare HQ or named differently there, a phone stops on every menu, case list, search and form that reads it from the worker's session, and a form that reads it from the worker's case reads it blank. You can rename a field in Nova and on CommCare HQ together.",
			"CommCare HQ has no API for this page, so Nova cannot create these fields for you and cannot tell whether they already exist.",
		],
	};
}

function automationsSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const automations = orderedAutomations(input.doc);
	if (automations.length === 0) return null;
	const base = hqBase(input.server);
	const steps: SetupArtifactStep[] = [];
	const caveats = new Set<string>();
	for (const automation of automations) {
		const guide = buildAutomationSetupGuide(
			input.doc,
			automation,
			input.organization?.locations ?? [],
		);
		steps.push(
			step(
				automation.uuid,
				`${guide.title}. Requires ${guide.requiredPlan}. Create it at ${
					automation.kind === "case-update"
						? `${base}/a/${input.domain}/data/edit/automatic_updates/`
						: `${base}/a/${input.domain}/messaging/conditional/`
				}`,
				guide.steps,
			),
		);
		for (const caveat of guide.caveats) caveats.add(caveat);
	}
	return {
		id: "automations",
		title: "Automations",
		summary: `The rules that run on their own. CommCare HQ has no API for these, so each one is created by hand on “${input.domain}”. Changing an automation in Nova does not change one you already made there.`,
		url: null,
		steps,
		caveats: [...caveats],
	};
}

/**
 * The case properties this app's searches measure distance on, which
 * CommCare HQ's search can measure only once its data dictionary types them
 * GPS (`lib/commcare/distanceSearches.ts` holds the HQ chain). The page and
 * its Data Type column sit behind the `DATA_DICTIONARY` and
 * `DATA_DICT_TYPES` privileges, both first on the Advanced plan
 * (`accounting/bootstrap/features.py::advanced_v0`; the column is the
 * template's `uses_data_type_validation` branch), and its edits take a
 * signed-in person (`data_dictionary/views.py::update_case_property`). Every
 * app save lists the properties its forms update
 * (`models/applications.py::ApplicationBase.save` →
 * `tasks.py::_refresh_data_dictionary_from_app`), so a published app's
 * written properties are already there. The
 * pillow reads the type as each case is indexed and the save triggers no
 * reindex, so a case saved before the type is set is found once it changes.
 * The project's own case location property (`GeoConfig`, `gps_point` by
 * default) needs no type, but no API key reads which one that is, so every
 * property stays listed.
 */
function distanceSearchSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const properties = distanceSearchProperties(input.doc);
	if (properties.length === 0) return null;
	return {
		id: "distance-search",
		title: DISTANCE_SEARCH_SETUP_TITLE,
		summary: distanceSearchSetupSummary(input.domain),
		url: `${hqBase(input.server)}/a/${input.domain}/data_dictionary/`,
		steps: properties.map((entry) =>
			step(
				`${entry.caseType}/${entry.property}`,
				distanceSearchSetupStep(entry),
				[distanceSearchSetupReaders(entry)],
			),
		),
		caveats: DISTANCE_SEARCH_SETUP_CAVEATS,
	};
}

function buildAndReleaseSection(
	input: SetupArtifactInput,
): SetupArtifactSection {
	const base = hqBase(input.server);
	const releases =
		input.hqAppId === null
			? null
			: `${base}/a/${input.domain}/apps/view/${input.hqAppId}/releases/`;
	return {
		id: "build-and-release",
		title: "Make a version and release it",
		summary:
			"Nova puts the app on your project space. Turning it into something workers can open is two clicks there, and only a signed-in person can make them.",
		url: releases,
		steps: [
			step("open-releases", "Open the app's Releases screen on CommCare HQ."),
			step(
				"make-version",
				"Choose Make new version, and wait for it to finish.",
			),
			step("release", "Star the new version to release it."),
		],
		caveats: [
			"CommCare HQ only lets a signed-in person do this. Its build and release pages accept a browser session and not an API key, so Nova watches for it rather than doing it.",
			"CommCare HQ validates the app again while it builds. If it reports errors there, they are about the version you just published, so fix them in Nova and publish again.",
			...((
				input.publishedPlatforms === null
					? false
					: declaresWebApps(input.publishedPlatforms ?? input.doc)
			)
				? [
						"Web Apps serves the released version, so an app with a version but no released one still opens as whatever was released before.",
					]
				: []),
			...(input.publishedPlatforms === null
				? [
						"Publish the app to record which platforms this version is intended for, then check its release.",
					]
				: declaresAndroid(input.publishedPlatforms ?? input.doc)
					? [
							"After releasing, choose Check status in Nova before using an offline Android installation. Nova checks which installation files this version has.",
							...(Object.keys(
								(input.publishedPlatforms ?? input.doc).appSettings
									.installationProfiles ?? {},
							).length
								? [NATIVE_INSTALLATION_CHOICES]
								: []),
						]
					: [
							"This app runs in Web Apps only. CommCare HQ's release page still offers an install for phones, which this app isn't made for.",
						]),
		],
	};
}

/**
 * Whether workers open this app in Web Apps on the target. A publish writes
 * the app's Web App setting from where it runs, so the section is there
 * exactly for an app that declares Web Apps.
 */
function webAppsSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	if (
		input.publishedPlatforms === null ||
		!declaresWebApps(input.publishedPlatforms ?? input.doc)
	)
		return null;
	return {
		id: "web-apps",
		title: "Web Apps",
		summary: `Workers on “${input.domain}” open this app in Web Apps once Web Apps serves a version of it, usually the latest one you released.`,
		url: `${hqBase(input.server)}/a/${input.domain}/cloudcare/apps/v2/`,
		steps: [
			step(
				"check-listed",
				"After the next release, you can open Web Apps on the project space and check the app is listed.",
				[
					"Nova sets the app's Web App setting at every publish, so there's nothing to tick in CommCare HQ.",
				],
			),
		],
		caveats: [
			"Mobile workers open the app in Web Apps only where the project space's plan includes Web-Based Apps (CloudCare). On other plans, saving the app's settings in CommCare HQ turns its Web App setting off, and the next publish asks before turning it back on.",
		],
	};
}

/**
 * The app's logo, which a publish never sends: HQ's own uploader writes the
 * record a logo needs there, so a person adds it in the app's settings.
 */
function logoSection(input: SetupArtifactInput): SetupArtifactSection | null {
	if (input.doc.logo === undefined) return null;
	return {
		id: "logo",
		title: "Your app's logo",
		summary: LOGO_UPLOAD_STEP_TEXT,
		url:
			input.hqAppId === null
				? null
				: `${hqBase(input.server)}/a/${input.domain}/apps/view/${input.hqAppId}/settings/`,
		steps: [],
		caveats: [],
	};
}

/** One lookup table this app reads, and where it stands on the target. */
export interface SetupArtifactLookupTable {
	/** The name a person sees in Nova. */
	readonly name: string;
	/** The name CommCare HQ shows, and the one the app looks up at runtime. */
	readonly tag: string;
	/** Whether the project space already holds Nova's copy of it. */
	readonly pushed: boolean;
	/** True when Nova took over a table it did not create. */
	readonly adopted: boolean;
	/** The HQ project space that continues to manage this table. */
	readonly managedInHq?: string;
}

/**
 * What Nova put on the project space, and what a person should know about
 * it.
 *
 * Unlike its neighbours this is a record rather than an instruction, so it
 * carries no numbered steps to follow — but it is not decoration. It is
 * the only place an author can see that Nova now owns a table on somebody
 * else's server, which is exactly the fact they will want when a
 * colleague asks why `districts` changed.
 */
function lookupTablesSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const tables = input.lookupTables ?? [];
	if (tables.length === 0) return null;
	const steps = tables.map((table) => ({
		id: table.tag,
		text: `${table.name} (${table.tag})`,
		detail: [
			table.managedInHq
				? `CommCare HQ manages this table on “${table.managedInHq}”.`
				: table.pushed
					? `Nova manages this table on “${input.domain}”.`
					: `Nova will put this table on “${input.domain}” the next time you publish.`,
			...(table.adopted && !table.managedInHq
				? ["You chose to keep the table already on this project space."]
				: []),
		],
	}));
	return {
		id: "lookup-tables",
		title: "Project data",
		summary: `The lookup tables this app reads by name while somebody uses it on “${input.domain}”.`,
		url: `${hqBase(input.server)}/a/${input.domain}/fixtures/`,
		steps,
		caveats: [
			"Nova checks destination tables before updating them. You can review changes made in CommCare HQ before publishing.",
			"Renaming a table in Project data makes a new one on CommCare HQ. The old one stays where it is, so nothing anybody else built on it breaks.",
		],
	};
}

/**
 * The custom fields a place can carry, which only CommCare HQ can define.
 *
 * Nova SENDS these values with every place, and `custom_data_fields`
 * decides what happens to each one: a slug this project space defines is
 * a proper field, and one it does not is kept as loose data nothing can
 * validate or filter on. A field this page marks required with no value
 * on a place refuses that whole batch, which is the failure this section
 * exists to prevent rather than explain afterwards.
 *
 * There is no REST resource for the definition — `LocationFieldsView` is
 * a session-authenticated page — so this stays an instruction however much
 * else Nova can drive.
 *
 * Where CommCare HQ manages the places on the target, Nova sends none of
 * them, so there is nothing for these fields to receive and no section.
 */
function placeDataSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const properties = orderedLocationProperties(input.doc);
	if (properties.length === 0 || input.organization === null) return null;
	if (managedHere(input)) return null;
	const steps = properties.map((property) =>
		step(
			property.uuid,
			`Add a field labelled “${property.label}” with “Property Name” “${property.slug}”.`,
			[
				property.required === true
					? "Tick Required, so CommCare HQ holds every place to it the way Nova does."
					: "Leave Required unticked.",
				...(property.choices === undefined || property.choices.length === 0
					? []
					: [
							`Set its accepted values to exactly these, one per line: ${property.choices.join(", ")}.`,
						]),
			],
		),
	);
	return {
		id: "place-data",
		title: "Place information",
		summary: `The extra information your places carry. Add these on “${input.domain}” before you publish, so the values Nova sends land in real fields rather than as loose data.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/locations/fields/`,
		steps,
		caveats: [
			"A Property Name has to match exactly. CommCare HQ keeps a value whose name it does not recognize, but nothing there can validate or filter on it.",
			"A field marked required here with no value on one of your places makes CommCare HQ refuse that whole group of places, so fill the value in first or leave the field optional.",
			"This page is the only way to define these. CommCare HQ's location API cannot write them, so Nova can neither create them for you nor check that you got them right.",
		],
	};
}

/**
 * The places Nova put on the project space.
 *
 * A record rather than an instruction, and the only section that is: Nova
 * creates and updates every one of these itself. What it is for is the
 * two facts a person cannot see from either side alone — how much of
 * their organization is over there, and which of those places Nova took
 * over rather than made.
 *
 * Summarized by level rather than listed. A tree runs to thousands of
 * places, and the level codes are what a person compares against the
 * Organization Levels page anyway.
 */
function placesSection(input: SetupArtifactInput): SetupArtifactSection | null {
	if (input.organization === null) return null;
	const levels = organizationLevelsOf(input.doc);
	const live = input.organization.locations.filter(
		(location) => location.archivedAt === null,
	);
	if (live.length === 0) return null;
	if (managedHere(input)) return managedPlacesSection(input, live);
	const byLevel = new Map<string, { total: number; pushed: number }>();
	let adopted = 0;
	for (const place of live) {
		const tally = byLevel.get(place.levelUuid) ?? { total: 0, pushed: 0 };
		tally.total += 1;
		const pushedPlace = input.pushedPlaces?.get(place.id);
		if (pushedPlace !== undefined) {
			tally.pushed += 1;
			if (pushedPlace.adopted) adopted += 1;
		}
		byLevel.set(place.levelUuid, tally);
	}
	const steps = levelsInSetupOrder(input.doc, byLevel.keys()).flatMap(
		(levelUuid) => {
			const tally = byLevel.get(levelUuid);
			if (tally === undefined) return [];
			const levelName = ownRecordValue(levels, levelUuid)?.name ?? "Places";
			return [
				step(levelUuid, `${levelName}: ${countOf(tally.total, "place")}`, [
					tally.pushed === tally.total
						? `All of these are on “${input.domain}”.`
						: tally.pushed === 0
							? `Nova will put these on “${input.domain}” the next time you publish.`
							: `${tally.pushed} of these are on “${input.domain}”; Nova sends the rest the next time you publish.`,
				]),
			];
		},
	);
	return {
		id: "places",
		title: "Places",
		summary: `The places in your organization. Nova creates and updates these on “${input.domain}” itself, parents first, before it sends the app.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/locations/list/`,
		steps,
		caveats: [
			...(adopted === 0
				? []
				: [
						`You chose to use ${countOf(adopted, "place")} that “${input.domain}” already had rather than new ones, so publishing keeps ${adopted === 1 ? "it" : "them"} in step with Nova.`,
					]),
			"Archiving a place in Nova stops Nova sending it, and leaves the one on CommCare HQ exactly where it is. Archive it there too if you want it out of the way, and note that its site code stays reserved either way.",
			"A place's site code is set once in Nova, because it is what CommCare HQ matches on. Renaming a place is free; the code follows it around.",
		],
	};
}

/**
 * The places of an organization CommCare HQ manages on the target: Nova's
 * copy of that project space's own places, counted by level. A publish sends
 * none of them (the `organization` edge plans no place there), so this says
 * where they live and how the copy follows them.
 */
function managedPlacesSection(
	input: SetupArtifactInput,
	live: OrganizationSnapshot["locations"],
): SetupArtifactSection {
	const levels = organizationLevelsOf(input.doc);
	const totals = new Map<string, number>();
	for (const place of live) {
		totals.set(place.levelUuid, (totals.get(place.levelUuid) ?? 0) + 1);
	}
	return {
		id: "places",
		title: "Places",
		summary: `These places live in “${input.domain}” on CommCare HQ. Nova keeps a copy so Preview can show them, and never sends or changes them there.`,
		url: `${hqBase(input.server)}/a/${input.domain}/settings/locations/list/`,
		steps: levelsInSetupOrder(input.doc, totals.keys()).map((levelUuid) =>
			step(
				levelUuid,
				`${ownRecordValue(levels, levelUuid)?.name ?? "Places"}: ${countOf(totals.get(levelUuid) ?? 0, "place")}`,
			),
		),
		caveats: [
			"You can add or change places in CommCare HQ, then refresh Nova's copy in App setup, under Organization.",
		],
	};
}

/** The levels named in `present`, parents before children as the setup page fills them, then any the document no longer holds. */
function levelsInSetupOrder(
	doc: BlueprintDoc,
	present: Iterable<string>,
): string[] {
	const named = new Set(present);
	return [
		...new Set([...setupLevels(doc).map((level) => level.uuid), ...named]),
	].filter((uuid) => named.has(uuid));
}

function workerRecordSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	const forms = formsUsingWorkerRecord(input.doc);
	const menus = menusUsingWorkerRecord(input.doc);
	if (forms.length === 0 && menus.length === 0) return null;
	return {
		id: "worker-record",
		title: workerRecordSetup.title,
		summary: workerRecordSetup.detail,
		url: null,
		steps: [
			...forms.map((form) =>
				step(form.formUuid, form.name, [
					form.reads && form.writes
						? "Reads and saves worker information"
						: form.reads
							? "Reads worker information"
							: "Saves worker information",
				]),
			),
			...menus.map((menu) =>
				step(menu.uuid, menu.name, ["Shows worker information in a case view"]),
			),
		],
		caveats: [workerRecordSetup.consequences],
	};
}

/** "1 place" / "12 places". */
function countOf(count: number, noun: string): string {
	return count === 1
		? `1 ${noun}`
		: `${count.toLocaleString("en-US")} ${noun}s`;
}

/**
 * Build the artifact for one target.
 *
 * Sections appear only when the app actually has that content, so an app
 * with no organization does not get a page of instructions about levels it
 * does not have. The last two always appear once there is somewhere to
 * apply them, because they are true of every published app.
 *
 * Project data comes first because that is the order things happen in: the
 * tables go on the project space before the app does.
 */
export function buildSetupArtifact(input: SetupArtifactInput): SetupArtifact {
	const sections = [
		lookupTablesSection(input),
		workerDataSection(input),
		workerRecordSection(input),
		organizationSection(input),
		placeDataSection(input),
		placesSection(input),
		automationsSection(input),
		distanceSearchSection(input),
		buildAndReleaseSection(input),
		webAppsSection(input),
		logoSection(input),
		deepLinksSection(input),
	].filter((section): section is SetupArtifactSection => section !== null);
	return {
		server: input.server,
		domain: input.domain,
		hqAppId: input.hqAppId,
		sections,
	};
}

function deepLinksSection(
	input: SetupArtifactInput,
): SetupArtifactSection | null {
	if (entryPointInventory(input.doc).length === 0) return null;
	return {
		id: "deep-links",
		title: "Deep links",
		summary: "Named destinations for authenticated CommCare HQ links.",
		url: null,
		steps: [
			step(
				"enable-deep-links",
				"Your project-space administrator can enable Deep links support before you publish.",
			),
			step(
				"release-links",
				"After publishing, make and release a build on CommCare HQ. Copy a link from this deployment in Nova to check that released build.",
			),
		],
		caveats: [
			"Released build checked describes verification when you copy the link. CommCare HQ chooses the build each recipient opens and checks their access.",
			"Opening a link can claim and sync cases on CommCare HQ. Nova Preview tests navigation against the selected worker's available Project cases and does not perform that claim or sync.",
			"HQ links need case IDs from the destination project space. Nova Preview case IDs are separate.",
		],
	};
}
