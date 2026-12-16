/** Admitted document -> setup guidance. Proves the projection and its lifetime;
 * it does not claim that following these instructions executed anything on HQ. */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { workerWireFixture } from "@/lib/commcare/__tests__/workerWireFixture";
import { runValidation } from "@/lib/commcare/validator/runner";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	advancedSearchInputDef,
	asMediaAssetId,
	automationMessageText,
	type BlueprintDoc,
	type BlueprintDocShape,
	blueprintDocSchema,
	type Field,
	type LevelAddressBook,
	type LevelCaseFlow,
	type OrganizationLevel,
} from "@/lib/domain";
import { entryDatumSupplies } from "@/lib/domain/entryDatumSupplies";
import {
	ancestorPath,
	formField,
	input,
	literal,
	prop,
	relationStep,
	term,
	whenInput,
	within,
} from "@/lib/domain/expression";
import type { StoredLocation } from "@/lib/organization/types";
import { LOGO_UPLOAD_STEP_TEXT } from "@/lib/publish/planFeatures";
import {
	previewProjectSpace,
	resolvePreviewDeploymentTarget,
} from "../previewTarget";
import {
	buildSetupArtifact,
	type SetupArtifact,
	type SetupArtifactInput,
} from "../setupArtifact";
import type {
	DeploymentPhase,
	DeploymentRecord,
	DeploymentState,
} from "../types";
import { workerRecordRequirements } from "../workerRecordRequirements";

const STATE = testUuid("setup-state"),
	DISTRICT = testUuid("setup-district"),
	CLINIC = testUuid("setup-clinic");
const PARTNER = testUuid("setup-partner"),
	MODULE = testUuid("setup-module");
const WORKER_A = testUuid("setup-worker-a"),
	WORKER_B = testUuid("setup-worker-b");
const PROPERTY_A = testUuid("setup-place-a"),
	PROPERTY_B = testUuid("setup-place-b");
const AUTOMATION_A = testUuid("setup-automation-a"),
	AUTOMATION_B = testUuid("setup-automation-b");

function baseDoc(): BlueprintDoc {
	const doc = buildDoc({
		appName: "Vaccine Tracker",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							{
								kind: "text",
								id: "name",
								label: "Name",
								caseWrite: { caseType: "patient", property: "case_name" },
							},
						],
					},
				],
			},
		],
	});
	blueprintDocSchema.parse(toPersistableDoc(doc));
	return doc;
}

function level(
	uuid: OrganizationLevel["uuid"],
	code: string,
	name: string,
	parentLevelUuid?: OrganizationLevel["uuid"],
): OrganizationLevel {
	return {
		uuid,
		code,
		name,
		...(parentLevelUuid ? { parentLevelUuid } : {}),
		caseFlow: {
			workers: "assigned",
			ownsCases: true,
			descendantCases: { kind: "none" },
		},
		addressBook: { reach: "own-branch" },
	};
}
function organizationDoc(): BlueprintDoc {
	return editDoc(baseDoc(), (doc) => {
		// Storage order deliberately disagrees with both dependency and authored order.
		doc.organizationLevels = {
			[CLINIC]: level(CLINIC, "clinic", "Clinic", DISTRICT),
			[DISTRICT]: level(DISTRICT, "district", "District", STATE),
			[STATE]: level(STATE, "state", "State"),
			[PARTNER]: level(PARTNER, "partner", "Partner"),
		};
		doc.organizationLevelOrder = [PARTNER, CLINIC, DISTRICT, STATE];
	});
}
function place(
	id: string,
	levelUuid: string,
	parentId: StoredLocation["parentId"] = null,
): StoredLocation {
	return {
		id: testUuid(id),
		levelUuid,
		parentId,
		siteCode: id,
		name: id,
		externalId: null,
		latitude: null,
		longitude: null,
		values: {},
		archivedAt: null,
		orderKey: "a0",
	};
}
function artifact(overrides: Partial<SetupArtifactInput> = {}): SetupArtifact {
	const input: SetupArtifactInput = {
		doc: baseDoc(),
		server: "production",
		domain: "rhi-bihar",
		hqAppId: "hq-abc",
		organization: { locations: [] },
		...overrides,
	};
	blueprintDocSchema.parse(toPersistableDoc(input.doc));
	expect(runValidation(input.doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	const before = structuredClone(input);
	const result = buildSetupArtifact(input);
	expect(input).toEqual(before);
	return result;
}
function section(
	result: SetupArtifact,
	id: SetupArtifact["sections"][number]["id"],
) {
	const found = result.sections.find((item) => item.id === id);
	if (!found) throw new Error(`Missing setup section: ${id}`);
	return found;
}
function district(doc: BlueprintDocShape) {
	const found = doc.organizationLevels?.[DISTRICT];
	if (!found) throw new Error("Missing District");
	return found;
}

it.each([
	["production", "www.commcarehq.org"],
	["india", "india.commcarehq.org"],
	["eu", "eu.commcarehq.org"],
] as const)(
	"targets the selected %s deployment and omits every absent optional section",
	(server, host) => {
		const result = artifact({ server });
		expect({
			server: result.server,
			domain: result.domain,
			hqAppId: result.hqAppId,
		}).toEqual({ server, domain: "rhi-bihar", hqAppId: "hq-abc" });
		expect(result.sections.map(({ id, url }) => ({ id, url }))).toEqual([
			{
				id: "build-and-release",
				url: `https://${host}/a/rhi-bihar/apps/view/hq-abc/releases/`,
			},
			{ id: "web-apps", url: `https://${host}/a/rhi-bihar/cloudcare/apps/v2/` },
		]);
		expect(
			section(artifact({ server, hqAppId: null }), "build-and-release").url,
		).toBeNull();
	},
);

/** The base document declaring where it runs. */
function declaring(runsOnlyOn: "web-apps" | "android"): BlueprintDoc {
	return editDoc(baseDoc(), (doc) => {
		doc.appSettings = { ...doc.appSettings, runsOnlyOn };
	});
}

const WEB_APPS_SERVES_RELEASED =
	"Web Apps serves the released version, so an app with a version but no released one still opens as whatever was released before.";
const NOT_FOR_PHONES =
	"This app runs in Web Apps only. CommCare HQ's release page still offers an install for phones, which this app isn't made for.";

it("keeps manual build, release and Web App setup explicit", () => {
	const result = artifact(),
		build = section(result, "build-and-release");
	expect(build.steps).toEqual([
		{
			id: "open-releases",
			text: "Open the app's Releases screen on CommCare HQ.",
			detail: [],
		},
		{
			id: "make-version",
			text: "Choose Make new version, and wait for it to finish.",
			detail: [],
		},
		{ id: "release", text: "Star the new version to release it.", detail: [] },
	]);
	expect(build.caveats).toContain(
		"CommCare HQ only lets a signed-in person do this. Its build and release pages accept a browser session and not an API key, so Nova watches for it rather than doing it.",
	);
	/* The Web Apps caveat only for an app that runs there, and the phone
	 * install caveat only for one that runs nowhere else. */
	expect(build.caveats).toContain(WEB_APPS_SERVES_RELEASED);
	expect(build.caveats).not.toContain(NOT_FOR_PHONES);
	const android = section(
		artifact({ doc: declaring("android") }),
		"build-and-release",
	);
	expect(android.caveats).not.toContain(WEB_APPS_SERVES_RELEASED);
	expect(android.caveats).not.toContain(NOT_FOR_PHONES);
	const webApps = section(
		artifact({ doc: declaring("web-apps") }),
		"build-and-release",
	);
	expect(webApps.caveats).toContain(WEB_APPS_SERVES_RELEASED);
	expect(webApps.caveats).toContain(NOT_FOR_PHONES);
});

describe("the Web Apps section", () => {
	it("names Web Apps for an app that declares it, with its listing check and plan caveat", () => {
		for (const doc of [baseDoc(), declaring("web-apps")]) {
			expect(section(artifact({ doc }), "web-apps")).toEqual({
				id: "web-apps",
				title: "Web Apps",
				summary:
					"Workers on “rhi-bihar” open this app in Web Apps once Web Apps serves a version of it, usually the latest one you released.",
				url: "https://www.commcarehq.org/a/rhi-bihar/cloudcare/apps/v2/",
				steps: [
					{
						id: "check-listed",
						text: "After the next release, you can open Web Apps on the project space and check the app is listed.",
						detail: [
							"Nova sets the app's Web App setting at every publish, so there's nothing to tick in CommCare HQ.",
						],
					},
				],
				caveats: [
					"Mobile workers open the app in Web Apps only where the project space's plan includes Web-Based Apps (CloudCare). On other plans, saving the app's settings in CommCare HQ turns its Web App setting off, and the next publish asks before turning it back on.",
				],
			});
		}
	});

	it("is left out of an Android-only app", () => {
		expect(
			artifact({ doc: declaring("android") }).sections.some(
				(item) => item.id === "web-apps",
			),
		).toBe(false);
	});
});

it("offers the app's logo for upload in CommCare HQ whenever the app has one", () => {
	let doc = baseDoc();
	expect(artifact({ doc }).sections.some((item) => item.id === "logo")).toBe(
		false,
	);
	doc = editDoc(doc, (doc) => {
		doc.logo = asMediaAssetId("11111111-1111-4111-8111-111111111111");
	});
	const logo = section(artifact({ doc }), "logo");
	expect(logo.summary).toBe(LOGO_UPLOAD_STEP_TEXT);
	expect(logo.url).toBe(
		"https://www.commcarehq.org/a/rhi-bihar/apps/view/hq-abc/settings/",
	);
	expect(section(artifact({ doc, hqAppId: null }), "logo").url).toBeNull();
});

it("reports exact table ownership and push status before the app instructions", () => {
	const result = artifact({
		lookupTables: [
			{ name: "Districts", tag: "districts", pushed: true, adopted: false },
			{ name: "Statuses", tag: "statuses", pushed: false, adopted: false },
			{ name: "Clinics", tag: "clinics", pushed: true, adopted: true },
			{
				name: "District roster",
				tag: "roster",
				pushed: false,
				adopted: false,
				managedInHq: "regional-data",
			},
		],
	});
	expect(result.sections.map(({ id }) => id)).toEqual([
		"lookup-tables",
		"build-and-release",
		"web-apps",
	]);
	const tables = section(result, "lookup-tables");
	expect(tables.title).toBe("Project data");
	expect(tables.url).toBe("https://www.commcarehq.org/a/rhi-bihar/fixtures/");
	expect(tables.steps).toEqual([
		{
			id: "districts",
			text: "Districts (districts)",
			detail: ["Nova manages this table on “rhi-bihar”."],
		},
		{
			id: "statuses",
			text: "Statuses (statuses)",
			detail: [
				"Nova will put this table on “rhi-bihar” the next time you publish.",
			],
		},
		{
			id: "clinics",
			text: "Clinics (clinics)",
			detail: [
				"Nova manages this table on “rhi-bihar”.",
				"You chose to keep the table already on this project space.",
			],
		},
		{
			id: "roster",
			text: "District roster (roster)",
			detail: ["CommCare HQ manages this table on “regional-data”."],
		},
	]);
	expect(tables.caveats).toEqual([
		"Nova checks destination tables before updating them. You can review changes made in CommCare HQ before publishing.",
		"Renaming a table in Project data makes a new one on CommCare HQ. The old one stays where it is, so nothing anybody else built on it breaks.",
	]);
});

it("orders parents before children and respects authored order between available branches", () => {
	const org = section(artifact({ doc: organizationDoc() }), "organization");
	expect(org.url).toBe(
		"https://www.commcarehq.org/a/rhi-bihar/settings/locations/location_types/",
	);
	expect(org.steps.map(({ id }) => id)).toEqual([
		"advanced-mode",
		PARTNER,
		STATE,
		DISTRICT,
		CLINIC,
	]);
	expect(org.steps[0]?.text).toBe(
		"Tick “Advanced mode” at the top of the page first. Type Code, both expand settings, Include only, Include without expanding, and the user settings are hidden until you do.",
	);
	expect(org.steps[3]?.text).toBe(
		"Add a level named “District” with “Type Code” “district” and parent “State”.",
	);
	// Current HQ LocationTypesView and location_types.html: distinct access
	// refusals, editable unique codes, whole-list replacement, incomplete API reads.
	expect(org.caveats).toEqual([
		"Two levels cannot share a Type Code. CommCare HQ checks that as you type and refuses to save a duplicate.",
		"This page is the only way to define levels. CommCare HQ's location API cannot write them, and reads back only the name, code, parent, and two of the settings below, so Nova can neither create these for you nor check that you got them right.",
		"Saving this page replaces the whole list. A level you leave out is removed, and if that level still has places in it, CommCare HQ abandons the ENTIRE save with only a warning at the top of the page, so none of your other changes land either. Add to what is there rather than starting over.",
		"If you cannot open this page, what CommCare HQ says tells you which thing to fix. A page-not-found means either the project space does not have the paid Locations feature (ask support@dimagi.com), or your account lacks the “edit apps” permission. A permission-denied means you have “edit apps” but not “edit locations”. Either way the address is right, so ask whoever administers the project space rather than hunting for the page.",
	]);
});

const flowCases: {
	label: string;
	flow: LevelCaseFlow;
	ownership: string;
	descendants: string[];
}[] = [
	{
		label: "structural",
		flow: { workers: "none", ownsCases: false },
		ownership: "Leave “Owns Cases” unticked.",
		descendants: [],
	},
	{
		label: "queue",
		flow: { workers: "none", ownsCases: true },
		ownership: "Tick “Owns Cases”.",
		descendants: [],
	},
	{
		label: "own cases",
		flow: {
			workers: "assigned",
			ownsCases: true,
			descendantCases: { kind: "none" },
		},
		ownership: "Tick “Owns Cases”.",
		descendants: ["Leave “View Child Data” unticked."],
	},
	{
		label: "oversight",
		flow: {
			workers: "assigned",
			ownsCases: false,
			descendantCases: { kind: "all" },
		},
		ownership: "Leave “Owns Cases” unticked.",
		descendants: [
			"Tick “View Child Data” and leave “View Child Data to Level” unset, so workers here receive cases from every place below them.",
		],
	},
	{
		label: "bounded descendants",
		flow: {
			workers: "assigned",
			ownsCases: true,
			descendantCases: { kind: "down-to", levelUuid: CLINIC },
		},
		ownership: "Tick “Owns Cases”.",
		descendants: [
			"Tick “View Child Data” and set “View Child Data to Level” to “Clinic”. If you cannot see that second column, this project does not have the restore-file location toggle and the limit cannot be set.",
		],
	},
];
it.each(flowCases)(
	"projects $label case flow independently of the address book",
	({ flow, ownership, descendants }) => {
		const doc = editDoc(organizationDoc(), (doc) => {
			district(doc).caseFlow = flow;
		});
		const step = section(artifact({ doc }), "organization").steps.find(
			({ id }) => id === DISTRICT,
		);
		expect(step?.detail).toEqual([
			ownership,
			...(flow.workers === "none"
				? [
						"Untick “Has Users”; it arrives ticked. If you cannot see that column, this project space does not have the restore-file location toggle, and CommCare HQ will allow workers to be assigned here even though your app does not put any here.",
						"CommCare HQ locks “Has Users” on once workers are already assigned to a place at this level. If it will not untick, move those workers first.",
					]
				: [
						"Leave “Has Users” ticked; it arrives ticked. If you cannot see that column, nothing to do: CommCare HQ allows workers here anyway.",
					]),
			...descendants,
			"Leave “Level to expand from” unset, so workers carry their own place, everything under it, and the chain above it.",
		]);
	},
);

const bookCases: { label: string; book: LevelAddressBook; detail: string[] }[] =
	[
		{
			label: "own branch",
			book: {
				reach: "own-branch",
				downToLevelUuid: CLINIC,
				alsoIncludeTopDownToLevelUuid: STATE,
			},
			detail: [
				"Leave “Level to expand from” unset, so workers carry their own place, everything under it, and the chain above it.",
				"Set “Level to expand to” to “Clinic” to stop descending there.",
				"Set “Include without expanding” to “State”, so workers here also carry the top of the organization down to that rung.",
			],
		},
		{
			label: "limited branch",
			book: {
				reach: "own-branch-limited",
				levelUuids: [DISTRICT, CLINIC],
				alsoIncludeTopDownToLevelUuid: STATE,
			},
			detail: [
				"Set “Include only” to exactly these levels: “District”, “Clinic”.",
				"Leave “Level to expand to” and “Level to expand from” unset. CommCare HQ ignores “Include only” when the first is set, and ignores the second when “Include only” is set. Either way one of them silently does nothing.",
				"Set “Include without expanding” to “State”, so workers here also carry the top of the organization down to that rung.",
			],
		},
		{
			label: "shared branch",
			book: {
				reach: "shared-branch",
				fromLevelUuid: STATE,
				downToLevelUuid: CLINIC,
			},
			detail: [
				"Set “Level to expand from” to “State”, so the branch a worker carries starts there rather than at their own place and they can name their siblings.",
				"Set “Level to expand to” to “Clinic” to stop descending there.",
			],
		},
		{
			label: "whole organization",
			book: { reach: "whole-organization", downToLevelUuid: CLINIC },
			detail: [
				"Set “Level to expand from” to “root”, so workers here carry the whole organization.",
				"Set “Level to expand to” to “Clinic” to stop descending there.",
			],
		},
	];
it.each(bookCases)(
	"projects the $label address book with exact named levels and controls",
	({ book, detail }) => {
		const doc = editDoc(organizationDoc(), (doc) => {
			district(doc).addressBook = book;
		});
		const step = section(artifact({ doc }), "organization").steps.find(
			({ id }) => id === DISTRICT,
		);
		expect(step?.detail).toEqual([
			"Tick “Owns Cases”.",
			"Leave “Has Users” ticked; it arrives ticked. If you cannot see that column, nothing to do: CommCare HQ allows workers here anyway.",
			"Leave “View Child Data” unticked.",
			...detail,
		]);
	},
);

it("regenerates ordered worker and place fields with current names, choices, requiredness and stable identities", () => {
	let doc = editDoc(baseDoc(), (doc) => {
		doc.userProperties = {
			[WORKER_A]: {
				uuid: WORKER_A,
				slug: "area",
				label: "Area",
				choices: ["North", "South"],
				required: true,
			},
			[WORKER_B]: { uuid: WORKER_B, slug: "team", label: "Team" },
		};
		doc.userPropertyOrder = [WORKER_B, WORKER_A];
		doc.locationProperties = {
			[PROPERTY_A]: {
				uuid: PROPERTY_A,
				slug: "size",
				label: "Size",
				choices: ["small", "large"],
				required: true,
			},
			[PROPERTY_B]: { uuid: PROPERTY_B, slug: "zone", label: "Zone" },
		};
		doc.locationPropertyOrder = [PROPERTY_B, PROPERTY_A];
	});
	const first = artifact({ doc });
	expect(first.sections.map(({ id }) => id)).toEqual([
		"worker-data",
		"place-data",
		"build-and-release",
		"web-apps",
	]);
	expect(section(first, "worker-data").steps).toEqual([
		{
			id: WORKER_B,
			text: "Add a field with “User Property” “team” and label “Team”.",
			detail: ["Leave Required unticked."],
		},
		{
			id: WORKER_A,
			text: "Add a field with “User Property” “area” and label “Area”.",
			detail: [
				"Tick Required, and under “Required for” choose Mobile Workers.",
				"Set its choices to exactly: “North”, “South”. If that column reads “Validation” rather than “Choices”, choose “Choices” first to get the list.",
			],
		},
	]);
	expect(section(first, "place-data").steps).toEqual([
		{
			id: PROPERTY_B,
			text: "Add a field labelled “Zone” with “Property Name” “zone”.",
			detail: ["Leave Required unticked."],
		},
		{
			id: PROPERTY_A,
			text: "Add a field labelled “Size” with “Property Name” “size”.",
			detail: [
				"Tick Required, so CommCare HQ holds every place to it the way Nova does.",
				"Set its accepted values to exactly these, one per line: small, large.",
			],
		},
	]);
	expect(section(first, "worker-data").url).toBe(
		"https://www.commcarehq.org/a/rhi-bihar/settings/users/user_data/",
	);
	expect(section(first, "place-data").url).toBe(
		"https://www.commcarehq.org/a/rhi-bihar/settings/locations/fields/",
	);
	expect(section(first, "place-data").caveats).toContain(
		"A field marked required here with no value on one of your places makes CommCare HQ refuse that whole group of places, so fill the value in first or leave the field optional.",
	);
	doc = editDoc(doc, (doc) => {
		if (!doc.userProperties || !doc.locationProperties)
			throw new Error("Missing the worker and place fields.");
		doc.userProperties[WORKER_A] = {
			uuid: WORKER_A,
			slug: "region",
			label: "Region",
		};
		doc.userPropertyOrder = [WORKER_A, WORKER_B];
		doc.locationProperties[PROPERTY_A] = {
			uuid: PROPERTY_A,
			slug: "capacity",
			label: "Capacity",
		};
		doc.locationPropertyOrder = [PROPERTY_A, PROPERTY_B];
	});
	const next = artifact({ doc });
	expect(section(next, "worker-data").steps[0]).toEqual({
		id: WORKER_A,
		text: "Add a field with “User Property” “region” and label “Region”.",
		detail: ["Leave Required unticked."],
	});
	expect(section(next, "place-data").steps[0]).toEqual({
		id: PROPERTY_A,
		text: "Add a field labelled “Capacity” with “Property Name” “capacity”.",
		detail: ["Leave Required unticked."],
	});
	expect(section(first, "worker-data").steps[1]?.text).toContain("“Area”");
});

it("summarizes live places by stable level identity through partial pushes, adoption and a rename", () => {
	let doc = organizationDoc();
	const root = place("state-place", STATE),
		child = place("district-place", DISTRICT, root.id);
	const archived = {
		...place("archived-place", STATE),
		archivedAt: new Date("2026-09-01"),
	};
	const locations = [child, root, archived, place("other-state", STATE)];
	const pushedPlaces = new Map([
		[root.id, { adopted: true }],
		[archived.id, { adopted: true }],
		[child.id, { adopted: false }],
	]);
	const first = section(
		artifact({ doc, organization: { locations }, pushedPlaces }),
		"places",
	);
	expect(first.url).toBe(
		"https://www.commcarehq.org/a/rhi-bihar/settings/locations/list/",
	);
	expect(first.steps).toEqual([
		{
			id: STATE,
			text: "State: 2 places",
			detail: [
				"1 of these are on “rhi-bihar”; Nova sends the rest the next time you publish.",
			],
		},
		{
			id: DISTRICT,
			text: "District: 1 place",
			detail: ["All of these are on “rhi-bihar”."],
		},
	]);
	expect(first.caveats[0]).toBe(
		"You chose to use 1 place that “rhi-bihar” already had rather than new ones, so publishing keeps it in step with Nova.",
	);
	expect(first.caveats).toContain(
		"Archiving a place in Nova stops Nova sending it, and leaves the one on CommCare HQ exactly where it is. Archive it there too if you want it out of the way, and note that its site code stays reserved either way.",
	);
	doc = editDoc(doc, (doc) => {
		const state = doc.organizationLevels?.[STATE];
		if (!state) throw new Error("Missing State");
		state.name = "Province";
	});
	const next = section(
		artifact({ doc, organization: { locations } }),
		"places",
	);
	expect(next.steps).toEqual([
		{
			id: STATE,
			text: "Province: 2 places",
			detail: ["Nova will put these on “rhi-bihar” the next time you publish."],
		},
		{
			id: DISTRICT,
			text: "District: 1 place",
			detail: ["Nova will put these on “rhi-bihar” the next time you publish."],
		},
	]);
	expect(next.caveats).toHaveLength(2);
	expect(
		artifact({ doc, organization: { locations: [archived] } }).sections.map(
			({ id }) => id,
		),
	).toEqual(["organization", "build-and-release", "web-apps"]);
});

describe("an organization CommCare HQ manages", () => {
	function managedDoc(): BlueprintDoc {
		return editDoc(organizationDoc(), (doc) => {
			doc.locationProperties = {
				[PROPERTY_B]: { uuid: PROPERTY_B, slug: "zone", label: "Zone" },
			};
			doc.locationPropertyOrder = [PROPERTY_B];
		});
	}
	const root = place("state-place", STATE);
	const organization = {
		locations: [
			place("district-place", DISTRICT, root.id),
			root,
			place("other-state", STATE),
		],
		hq: {
			server: "production",
			domain: "rhi-bihar",
			refreshedAt: "2026-11-01T00:00:00.000Z",
			leftOut: {},
			goneIds: [],
		},
	};

	it("says the levels and places are CommCare HQ's where it manages them, which levels take workers, and a confirmation whose level left the organization", () => {
		const result = artifact({
			doc: managedDoc(),
			organization,
			confirmedWorkerLevels: new Set(["district", "block"]),
		});
		expect(result.sections.map(({ id }) => id)).toEqual([
			"organization",
			"places",
			"build-and-release",
			"web-apps",
		]);
		const asks =
			"Nova asks you before it makes a worker who stands at a place at this level, because CommCare HQ doesn't tell Nova whether the level takes workers. Its Organization Levels page shows this as “Has Users”.";
		expect(section(result, "organization")).toEqual({
			id: "organization",
			title: "Organization levels",
			summary:
				"CommCare HQ manages your organization on “rhi-bihar”, so these are its levels as CommCare HQ holds them. Nova makes and changes none of them there.",
			url: "https://www.commcarehq.org/a/rhi-bihar/settings/locations/location_types/",
			steps: [
				{
					id: PARTNER,
					text: "“Partner”, with “Type Code” “partner”.",
					detail: [asks],
				},
				{
					id: STATE,
					text: "“State”, with “Type Code” “state”.",
					detail: [asks],
				},
				{
					id: DISTRICT,
					text: "“District”, with “Type Code” “district”.",
					detail: [
						"A member of your Project confirmed that places at this level take workers here, so Nova makes workers who stand at them.",
					],
				},
				{
					id: CLINIC,
					text: "“Clinic”, with “Type Code” “clinic”.",
					detail: [asks],
				},
				{
					id: "worker-level:block",
					text: "Places at the level with code “block” take workers (the level is no longer in the organization).",
					detail: [
						"A member of your Project confirmed this, and it counts again if a level with this code comes back to the organization. You can withdraw it from this project space's card in Publishing.",
					],
				},
			],
			caveats: [
				"You can add or change levels on this page in CommCare HQ. Nova never writes them.",
				"A level confirmed to take workers stays confirmed until someone withdraws it from this project space's card in Publishing.",
			],
		});
		expect(section(result, "places")).toEqual({
			id: "places",
			title: "Places",
			summary:
				"These places live in “rhi-bihar” on CommCare HQ. Nova keeps a copy so Preview can show them, and never sends or changes them there.",
			url: "https://www.commcarehq.org/a/rhi-bihar/settings/locations/list/",
			steps: [
				{ id: STATE, text: "State: 2 places", detail: [] },
				{ id: DISTRICT, text: "District: 1 place", detail: [] },
			],
			caveats: [
				"You can add or change places in CommCare HQ, then refresh Nova's copy in App setup, under Organization.",
			],
		});
	});

	it("asks for every level where nobody has confirmed one", () => {
		const levels = section(
			artifact({ doc: managedDoc(), organization }),
			"organization",
		);
		expect(levels.steps.map(({ detail }) => detail)).toEqual(
			levels.steps.map(() => [
				"Nova asks you before it makes a worker who stands at a place at this level, because CommCare HQ doesn't tell Nova whether the level takes workers. Its Organization Levels page shows this as “Has Users”.",
			]),
		);
	});

	it("gives another project space the levels to make, since the places go there as Nova's", () => {
		const result = artifact({
			doc: managedDoc(),
			domain: "rhi-up",
			organization,
			confirmedWorkerLevels: new Set(["district"]),
		});
		expect(result.sections.map(({ id }) => id)).toEqual([
			"organization",
			"place-data",
			"places",
			"build-and-release",
			"web-apps",
		]);
		const levels = section(result, "organization");
		expect(levels.steps[0]?.id).toBe("advanced-mode");
		expect(levels.steps[3]).toEqual({
			id: DISTRICT,
			text: "Add a level named “District” with “Type Code” “district” and parent “State”.",
			detail: expect.arrayContaining([
				"Leave “Has Users” ticked; it arrives ticked. If you cannot see that column, nothing to do: CommCare HQ allows workers here anyway.",
			]),
		});
		expect(section(result, "places").steps[0]?.detail).toEqual([
			"Nova will put these on “rhi-up” the next time you publish.",
		]);
	});

	it("leaves out the levels, place information and places where the organization could not be read", () => {
		expect(
			artifact({ doc: managedDoc(), organization: null }).sections.map(
				({ id }) => id,
			),
		).toEqual(["build-and-release", "web-apps"]);
	});
});

it("regenerates automations in authored order and includes deep-link setup only while a destination exists", () => {
	let doc = editDoc(baseDoc(), (doc) => {
		doc.automations = {
			[AUTOMATION_A]: {
				uuid: AUTOMATION_A,
				kind: "case-update",
				name: "Close old patients",
				caseType: "patient",
				criteriaOperator: "all",
				criteria: [],
				setupOnlyCriteria: [],
				updates: [],
				closeCase: true,
				serverModifiedBoundaryDays: 30,
			},
			[AUTOMATION_B]: {
				uuid: AUTOMATION_B,
				kind: "conditional-alert",
				name: "Remind patients",
				caseType: "patient",
				criteriaOperator: "all",
				criteria: [],
				setupOnlyCriteria: [],
				recipients: [{ uuid: testUuid("setup-recipient"), kind: "self" }],
				schedule: {
					kind: "immediate",
					events: [
						{
							uuid: testUuid("setup-event"),
							minutesToWait: 0,
							content: {
								kind: "sms",
								message: automationMessageText("Please visit the clinic"),
							},
						},
					],
				},
				includeDescendantLocations: false,
				locationLevelUuids: [],
				userDataFilters: [],
				useUserCaseForFilter: false,
			},
		};
		doc.automationOrder = [AUTOMATION_B, AUTOMATION_A];
		doc.modules[MODULE].entryPoint = {
			uuid: testUuid("setup-entry"),
			id: "patients",
		};
	});
	const result = artifact({ doc, server: "eu" });
	expect(result.sections.map(({ id }) => id)).toEqual([
		"automations",
		"build-and-release",
		"web-apps",
		"deep-links",
	]);
	const rules = section(result, "automations");
	expect(rules.url).toBeNull();
	expect(rules.steps.map(({ id }) => id)).toEqual([AUTOMATION_B, AUTOMATION_A]);
	expect(rules.steps[0]?.text).toContain(
		"https://eu.commcarehq.org/a/rhi-bihar/messaging/conditional/",
	);
	expect(rules.steps[0]?.detail).toContain(
		'Immediate event 1: wait 0 minutes after the previous event, then send SMS message "Please visit the clinic".',
	);
	expect(rules.steps[1]?.text).toContain(
		"https://eu.commcarehq.org/a/rhi-bihar/data/edit/automatic_updates/",
	);
	expect(rules.steps[1]?.detail).toContain("Turn on Close case.");
	expect(rules.summary).toContain(
		"Changing an automation in Nova does not change one you already made there.",
	);
	expect(new Set(rules.caveats).size).toBe(rules.caveats.length);
	expect(section(result, "deep-links").steps.map(({ id }) => id)).toEqual([
		"enable-deep-links",
		"release-links",
	]);
	doc = editDoc(doc, (doc) => {
		const automation = doc.automations?.[AUTOMATION_A];
		if (!automation) throw new Error("Missing the first automation.");
		automation.name = "Close retired patients";
		doc.automationOrder = [AUTOMATION_A, AUTOMATION_B];
		delete doc.modules[MODULE].entryPoint;
	});
	const next = artifact({ doc });
	expect(section(next, "automations").steps[0]?.text).toContain(
		"Close retired patients",
	);
	expect(next.sections.map(({ id }) => id)).toEqual([
		"automations",
		"build-and-release",
		"web-apps",
	]);
});

type PreviewRecord = Pick<DeploymentRecord, "state" | "resumePhase" | "domain">;
const deployment = (
	state: DeploymentState,
	domain = "acme",
	resumePhase: DeploymentPhase | null = null,
): PreviewRecord => ({ state, domain, resumePhase });
it("names only unambiguous uploaded targets and projects absence as an absent session value", () => {
	for (const state of ["preflight", "resources"] as const)
		expect(resolvePreviewDeploymentTarget([deployment(state)])).toEqual({
			kind: "none",
		});
	for (const state of ["uploaded", "built", "released", "runnable"] as const)
		expect(resolvePreviewDeploymentTarget([deployment(state)])).toEqual({
			kind: "known",
			domain: "acme",
		});
	for (const phase of ["preflight", "resources", "upload"] as const)
		expect(
			resolvePreviewDeploymentTarget([deployment("incomplete", "acme", phase)]),
		).toEqual({ kind: "none" });
	for (const phase of ["build", "release", "probe"] as const)
		expect(
			resolvePreviewDeploymentTarget([deployment("incomplete", "acme", phase)]),
		).toEqual({ kind: "known", domain: "acme" });
	expect(resolvePreviewDeploymentTarget([])).toEqual({ kind: "none" });
	expect(
		resolvePreviewDeploymentTarget([
			deployment("runnable"),
			deployment("uploaded"),
			deployment("preflight", "beta"),
		]),
	).toEqual({ kind: "known", domain: "acme" });
	const ambiguous = resolvePreviewDeploymentTarget([
		deployment("runnable"),
		deployment("uploaded", "beta"),
		deployment("released"),
	]);
	expect(ambiguous).toEqual({ kind: "ambiguous", domains: ["acme", "beta"] });
	expect(previewProjectSpace(ambiguous)).toBeNull();
	expect(previewProjectSpace({ kind: "none" })).toBeNull();
	expect(previewProjectSpace({ kind: "known", domain: "acme" })).toBe("acme");
});

it("identifies read-only worker forms in setup, without confusing menu session data with worker-record access", () => {
	let { doc, formUuid, fieldUuid } = workerWireFixture();
	expect(workerRecordRequirements(doc)).toEqual([
		{ formUuid, name: "Check", reads: true, writes: false },
	]);
	expect(
		section(artifact({ doc }), "worker-record").steps.map((s) => s.id),
	).toEqual([formUuid]);
	/** `doc` with `edit` applied to the form's text question. */
	const editQuestion = (
		doc: BlueprintDoc,
		edit: (
			field: Extract<Field, { kind: "text" }>,
			doc: BlueprintDocShape,
		) => void,
	) =>
		editDoc(doc, (doc) => {
			const field = doc.fields[fieldUuid];
			if (field.kind !== "text") throw new Error("Expected text question");
			edit(field, doc);
		});
	// Keep the module's worker-data condition but remove every form read.
	doc = editQuestion(doc, (field, doc) => {
		delete field.relevant;
		for (const uuid of doc.fieldOrder[formUuid])
			if (uuid !== fieldUuid) delete doc.fields[uuid];
		doc.fieldOrder[formUuid] = [fieldUuid];
	});
	expect(workerRecordRequirements(doc)).toEqual([]);
	expect(artifact({ doc }).sections.some((s) => s.id === "worker-record")).toBe(
		false,
	);
	// A visible worker name has the same prerequisite.
	doc = editQuestion(doc, (field) => {
		field.label = { parts: [{ kind: "user-ref", property: "case_name" }] };
	});
	expect(workerRecordRequirements(doc)[0]).toMatchObject({
		reads: true,
		writes: false,
	});
	expect(section(artifact({ doc }), "worker-record").steps).toHaveLength(1);
});

it("includes worker-record writes even when the form reads no worker information", () => {
	const propertyUuid = testUuid("worker-record-write");
	const doc = editDoc(
		buildDoc({
			modules: [
				{
					name: "Worker notes",
					forms: [
						{
							name: "Save my note",
							type: "survey",
							fields: [
								f({
									kind: "text",
									id: "note",
									label: "Note",
									caseWrite: { caseType: "commcare-user", property: "note" },
								}),
							],
						},
					],
				},
			],
		}),
		(doc) => {
			doc.userProperties = {
				[propertyUuid]: { uuid: propertyUuid, slug: "note", label: "Note" },
			};
			doc.userPropertyOrder = [propertyUuid];
		},
	);
	expect(workerRecordRequirements(doc)).toEqual([
		{
			formUuid: doc.formOrder[doc.moduleOrder[0]][0],
			name: "Save my note",
			reads: false,
			writes: true,
		},
	]);
	expect(section(artifact({ doc }), "worker-record").steps).toHaveLength(1);
});

it.each(["rename", "owner"] as const)(
	"sets up a worker case when the only update is %s",
	(facet) => {
		const field = testUuid("worker-facet-answer");
		const built = buildDoc({
			modules: [
				{
					name: "Workers",
					forms: [
						{
							name: "Update worker",
							type: "survey",
							fields: [
								f({ uuid: field, kind: "text", id: "value", label: "Value" }),
							],
						},
					],
				},
			],
		});
		const [module] = built.moduleOrder;
		const [form] = built.formOrder[module];
		const doc = editDoc(built, (doc) => {
			doc.forms[form].caseOperations = [
				{
					action: "update",
					id: "worker",
					uuid: testUuid("worker-facet-operation"),
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					[facet]: term(formField(field)),
				},
			];
		});
		expect(workerRecordRequirements(doc)).toEqual([
			{ formUuid: form, name: "Update worker", reads: false, writes: true },
		]);
		expect(section(artifact({ doc }), "worker-record").steps).toHaveLength(1);
		const entry = { kind: "form", module, form } as const;
		expect(entryDatumSupplies(doc, entry).refs).toContainEqual({
			ref: { kind: "worker-record" },
			scalar: true,
		});
	},
);

describe("the distance search section", () => {
	const NEAR = testUuid("distance-near"),
		NEAR_VILLAGE = testUuid("distance-near-village");
	function distanceDoc(): BlueprintDoc {
		const patientForm = (name: string) => ({
			name,
			type: "registration" as const,
			fields: [
				{
					kind: "text" as const,
					id: "name",
					label: "Name",
					caseWrite: { caseType: "patient", property: "case_name" },
				},
			],
		});
		const near = (property: Parameters<typeof within>[0], uuid: typeof NEAR) =>
			whenInput(input(uuid), within(property, input(uuid), 5, "kilometers"));
		const doc = buildDoc({
			appName: "Clinic finder",
			caseTypes: [
				{
					name: "household",
					properties: [
						{ name: "case_name", label: "Name" },
						{
							name: "village_location",
							label: "Village",
							data_type: "geopoint",
						},
					],
				},
				{
					name: "patient",
					parent_type: "household",
					properties: [
						{ name: "case_name", label: "Name" },
						{ name: "home_location", label: "Home", data_type: "geopoint" },
						{ name: "work_location", label: "Work", data_type: "geopoint" },
					],
				},
			],
			modules: [
				{
					name: "Nearby patients",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						searchInputs: [
							advancedSearchInputDef(
								NEAR,
								"near",
								"Near",
								"text",
								near(prop("patient", "home_location"), NEAR),
							),
							advancedSearchInputDef(
								NEAR_VILLAGE,
								"near_village",
								"Near a village",
								"text",
								near(
									prop(
										"patient",
										"village_location",
										ancestorPath(relationStep("parent")),
									),
									NEAR_VILLAGE,
								),
							),
						],
					},
					forms: [patientForm("Register")],
				},
				{
					name: "Patients near the clinic",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						filter: within(
							prop("patient", "home_location"),
							term(literal("0 0")),
							10,
							"kilometers",
						),
					},
					caseSearchConfig: {},
					forms: [patientForm("Register at the clinic")],
				},
				{
					name: "Patients at work",
					caseType: "patient",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						filter: within(
							prop("patient", "work_location"),
							term(literal("0 0")),
							10,
							"kilometers",
						),
					},
					forms: [patientForm("Register at work")],
				},
			],
		});
		blueprintDocSchema.parse(toPersistableDoc(doc));
		return doc;
	}

	it("names each property a CommCare HQ search measures distance on, once, with every menu whose search does", () => {
		const result = section(artifact({ doc: distanceDoc() }), "distance-search");
		expect(result.title).toBe("Finding cases by distance");
		expect(result.url).toBe(
			"https://www.commcarehq.org/a/rhi-bihar/data_dictionary/",
		);
		expect(result.summary).toContain("on “rhi-bihar”");
		/* The browse list's filter runs on the phone, so "work_location" asks
		 * nothing of HQ; the related read names the case type that holds it. */
		expect(result.steps).toEqual([
			{
				id: "patient/home_location",
				text: "In the “patient” case type, set the data type of “home_location” to GPS.",
				detail: [
					"The searches in “Nearby patients” and “Patients near the clinic” measure distance on it.",
				],
			},
			{
				id: "household/village_location",
				text: "In the “household” case type, set the data type of “village_location” to GPS.",
				detail: ["The search in “Nearby patients” measures distance on it."],
			},
		]);
		expect(result.caveats[0]).toBe(
			"The Data Dictionary’s GPS data type comes with the Advanced and Enterprise plans. CommCare HQ also indexes the project space’s case-location property.",
		);
	});

	it("regenerates from the document: a rename moves the step and a removed search drops the section", () => {
		let doc = editDoc(distanceDoc(), (doc) => {
			const nearby = doc.modules[doc.moduleOrder[0]];
			if (nearby === undefined) throw new Error("Missing Nearby patients");
			nearby.name = "Patients close by";
		});
		expect(
			section(artifact({ doc }), "distance-search").steps[0]?.detail,
		).toEqual([
			"The searches in “Patients close by” and “Patients near the clinic” measure distance on it.",
		]);
		doc = editDoc(doc, (doc) => {
			for (const uuid of doc.moduleOrder.slice(0, 2)) {
				const mod = doc.modules[uuid];
				if (mod?.caseListConfig === undefined) throw new Error("Missing list");
				mod.caseListConfig = {
					...mod.caseListConfig,
					searchInputs: [],
					filter: undefined,
				};
				delete mod.caseSearchConfig;
			}
		});
		expect(artifact({ doc }).sections.map(({ id }) => id)).not.toContain(
			"distance-search",
		);
	});
});
