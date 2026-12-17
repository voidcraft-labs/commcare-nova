/**
 * The plan privileges Nova asks a person to confirm, held to the wire Nova
 * emits and to HQ's plan lists.
 *
 * The emitted app is the independent consumer: over the fuzz corpora, each
 * marker HQ reads to gate a privilege is read off `expandDoc`'s output (a
 * save to or a read of the worker's record, a `subcases` list, after-submit
 * links, a Save to Case block, a read of `jr://fixture/locations`, a Connect
 * block), and must imply, and be implied by, the privilege derived from the
 * document. What HQ does without each privilege is the proof lane's
 * (`proof/hq/test_plan_features.py`, `proof/editors/test_plan_features.py`).
 */

import * as fc from "fast-check";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	type FieldSpec,
	f,
} from "@/lib/__tests__/docHelpers";
import { expandDoc } from "@/lib/commcare/expander";
import type { HqApplication } from "@/lib/commcare/types";
import { derivedUniqueId } from "@/lib/commcare/wireIdentity";
import type { AttachmentUrlTarget } from "@/lib/commcare/xform/captureUrlNode";
import { parser } from "@/lib/commcare/xpath/parser";
import { requiredConfirmations } from "@/lib/deployment/confirmations";
import { rebuildFieldParent } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseOperation,
	type Column,
	calculatedColumn,
	declaresAndroid,
	idMappingColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	proseText,
} from "@/lib/domain";
import {
	concat,
	eq,
	fixedLocation,
	literal,
	matchAll,
	prop,
	tableColumn,
	tableLookup,
	term,
} from "@/lib/domain/expression";
import { menusUsingWorkerRecord } from "@/lib/domain/workerRecordRequirements";
import {
	PLAN_FEATURE_IDS,
	PLAN_FEATURES,
	type PlanFeatureId,
} from "@/lib/publish/planFeatures";
import {
	LOCATION_FORM,
	LOCATION_LEVELS,
	locationOwnerFixture,
} from "../locations/__tests__/locationOwnerFixture";
import { formsReadingLocationsFixture } from "../locations/readsLocationsFixture";
import {
	CURRENT_PLANS,
	commtrackReasons,
	flatLocationFixtureReasons,
	formEntrySyncReasons,
	formsUsingWorkerRecord,
	HQ_PLAN_PRIVILEGE_IDS,
	type HqPlanPrivilegeId,
	PLAN_FEATURE_FOR_PRIVILEGE,
	requiredPlanFeatures,
	requiredPlanPrivileges,
} from "../planPrivileges";
import planPrivilegePlans from "../surface/planPrivilegePlans.json";
import { runValidation } from "../validator/runner";
import { SUPPLY_POINT_SESSION_TEXT } from "../xform/supplyPointText";
import { advancedFixture } from "./advancedPlacementFixture";
import { assertGenerated, manifestFor } from "./compilerEvidence";
import { connectWireFixtures } from "./connectWireFixtures";
import {
	csqlFunctionFixture,
	functionLookupContext,
	functionLookupNaming,
} from "./csqlFunctionFixture";
import { extensionCaseFixture } from "./extensionCaseFixture";
import { clinicNames } from "./instanceReadFixture";
import { lookupAppFixture } from "./lookupAppFixtures";
import {
	childCreate,
	OP,
	own,
	placementFixture,
	read,
} from "./placementFixture";
import { suiteDocArbitrary } from "./suiteDocArbitrary";
import { blueprintDocArbitrary } from "./xformDocArbitrary";
import { readXmlEvidence, type XmlEvidence } from "./xmlEvidence";

const NO_PUSHES = { lookupTables: false, places: false } as const;

/** A publish's target, as `attachmentTarget.ts::attachmentUrlTarget` hands it. */
const TARGET: AttachmentUrlTarget = {
	origin: "https://www.commcarehq.org",
	domain: "clinic",
};

function derived(
	doc: BlueprintDoc,
	attachmentTarget: AttachmentUrlTarget | null,
): Set<HqPlanPrivilegeId> {
	return new Set(
		requiredPlanPrivileges(doc, NO_PUSHES, attachmentTarget).map(
			(use) => use.id,
		),
	);
}

function* walkXml(node: XmlEvidence): Generator<XmlEvidence> {
	yield node;
	for (const child of node.children) yield* walkXml(child);
}

/**
 * Whether an expression the wire carries reads the worker's record, as
 * Nova's XPath grammar parses it: a `#user/` hashtag, or a filter
 * `@case_type = 'commcare-user'` over the case database, which is what the
 * hashtag expands to.
 */
function readsWorkerRecord(source: string): boolean {
	const tree = parser.parse(source);
	let reads = false;
	tree.iterate({
		enter(node) {
			if (node.name === "HashtagType") {
				if (source.slice(node.from, node.to) === "user") reads = true;
				return;
			}
			if (node.name !== "EqualsExpr") return;
			const sides: string[] = [];
			for (let child = node.node.firstChild; child; child = child.nextSibling) {
				if (child.name === "AttrSpecified") {
					sides.push(`@${source.slice(child.from + 1, child.to).trim()}`);
				} else if (child.name === "StringLiteral") {
					sides.push(source.slice(child.from + 1, child.to - 1));
				}
			}
			if (sides.includes("@case_type") && sides.includes("commcare-user")) {
				reads = true;
			}
		},
	});
	return reads;
}

/**
 * Whether a link expression the wire carries reads the flat location list,
 * as Nova's XPath grammar parses it: an `instance('locations')` call.
 */
function readsLocations(source: string): boolean {
	const tree = parser.parse(source);
	let reads = false;
	tree.iterate({
		enter(node) {
			if (node.name !== "Invoke") return;
			const name = node.node.getChild("FunctionName");
			const argument = node.node
				.getChild("ArgumentList")
				?.getChild("StringLiteral");
			if (
				name !== null &&
				source.slice(name.from, name.to) === "instance" &&
				argument !== null &&
				argument !== undefined &&
				source.slice(argument.from + 1, argument.to - 1) === "locations"
			)
				reads = true;
		},
	});
	return reads;
}

/** The XPath-bearing attributes of a form source HQ's usercase test reads. */
const EXPRESSION_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
	bind: [
		"calculate",
		"relevant",
		"constraint",
		"required",
		"vellum:calculate",
		"vellum:relevant",
		"vellum:constraint",
		"vellum:required",
	],
	setvalue: ["value", "vellum:value"],
	output: ["value", "vellum:value"],
};

/** Each privilege's markers, read off the emitted app alone. */
function markers(hq: HqApplication): {
	readonly privileges: Set<HqPlanPrivilegeId>;
	/** An itemset implies `lookup_tables` one way only. */
	readonly itemset: boolean;
} {
	const privileges = new Set<HqPlanPrivilegeId>();
	let itemset = false;
	/* Web Apps lists an app by its `cloudcare_enabled` (`get_web_apps_available_to_user`). */
	if (hq.cloudcare_enabled === true) privileges.add("cloudcare");
	const packages = hq.profile?.features?.dependencies;
	if (Array.isArray(packages) && packages.length)
		privileges.add("app_dependencies");
	for (const module of hq.modules) {
		for (const form of module.forms) {
			if (
				form.doc_type === "Form" &&
				Object.keys(form.actions.usercase_update.update).length > 0
			) {
				privileges.add("user_case");
			}
			if (form.doc_type === "Form" && form.actions.subcases.length > 0)
				privileges.add("child_cases");
			if (form.post_form_workflow === "form") {
				privileges.add("form_link_workflow");
			}
			for (const link of form.form_links) {
				if (
					readsWorkerRecord(link.xpath) ||
					link.datums.some((datum) => readsWorkerRecord(datum.xpath))
				) {
					privileges.add("user_case");
				}
				if (
					readsLocations(link.xpath) ||
					link.datums.some((datum) => readsLocations(datum.xpath))
				) {
					privileges.add("locations");
				}
			}
			const source = hq._attachments[`${form.unique_id}.xml`];
			if (typeof source !== "string") continue;
			for (const node of walkXml(readXmlEvidence(source))) {
				if (node.attributes["vellum:lock"] === "all")
					privileges.add("locked_admin_questions");
				if (node.attributes["vellum:role"] === "SaveToCase") {
					privileges.add("save_to_case");
				}
				if (
					node.name === "instance" &&
					node.attributes.src === "jr://fixture/locations"
				) {
					privileges.add("locations");
				}
				if (node.uri.startsWith("http://commcareconnect.com/data/")) {
					privileges.add("data_forwarding");
				}
				if (node.name === "itemset") itemset = true;
				/* Web Apps builds an address search for a text, password or
				 * barcode control whose appearance holds the token, in an app
				 * it lists (`entries.js::getEntry`, `stylesContains`). */
				if (
					hq.cloudcare_enabled === true &&
					(node.name === "input" || node.name === "secret") &&
					(node.attributes.appearance ?? "").split(" ").includes("address")
				) {
					privileges.add("geocoder");
				}
				for (const attribute of EXPRESSION_ATTRIBUTES[node.name] ?? []) {
					const value = node.attributes[attribute];
					if (value !== undefined && readsWorkerRecord(value)) {
						privileges.add("user_case");
					}
				}
			}
		}
	}
	return { privileges, itemset };
}

/**
 * The location owner fixture's Transfer form with one more read: a Hidden
 * Value showing a clinic's name, a link to a second form whose condition
 * reads the same name, or a Hidden Value holding only the clinic level's
 * code, which prints a literal.
 */
function withPlaceRead(
	owner: BlueprintDoc,
	where: "field" | "link" | "level",
): BlueprintDoc {
	const moduleUuid = testUuid("plan-privileges-place-module");
	const note = testUuid("plan-privileges-place-note");
	const built = buildDoc({
		appName: "Place reads",
		caseTypes: [{ name: "patient", properties: [] }],
		modules: [
			{
				uuid: moduleUuid,
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						uuid: LOCATION_FORM,
						name: "Transfer",
						type: "followup",
						fields: [
							f({ kind: "text", id: "note" }),
							...(where === "link"
								? []
								: [
										f({
											kind: "hidden",
											id: "place",
											calculate:
												where === "field"
													? clinicNames()
													: term({
															kind: "location-level",
															levelUuid: LOCATION_LEVELS[2].uuid,
														}),
										}),
									]),
						],
						...(where === "link" && {
							formLinks: [
								{
									condition: eq(clinicNames(), term(literal("Central"))),
									target: { type: "form", moduleUuid, formUuid: note },
								},
							],
						}),
					},
					{
						uuid: note,
						name: "Note",
						type: "followup",
						fields: [f({ kind: "text", id: "words" })],
					},
				],
			},
		],
	});
	return editDoc(built, (doc) => {
		doc.organizationLevels = owner.organizationLevels;
		doc.organizationLevelOrder = owner.organizationLevelOrder;
		doc.forms[LOCATION_FORM].caseOperations =
			owner.forms[LOCATION_FORM].caseOperations;
	});
}

/** Held for an import file with no target and for a publish, which has one. */
function holdsWire(input: BlueprintDoc): void {
	const doc = editDoc(input, rebuildFieldParent);
	for (const attachmentTarget of [null, TARGET]) {
		const hq = expandDoc(doc, { assets: manifestFor(doc), attachmentTarget });
		const wire = markers(hq);
		const fromDoc = derived(doc, attachmentTarget);
		for (const id of HQ_PLAN_PRIVILEGE_IDS) {
			if (id === "lookup_tables") continue;
			expect({ id, attachmentTarget, derived: fromDoc.has(id) }).toEqual({
				id,
				attachmentTarget,
				derived: wire.privileges.has(id),
			});
		}
		if (wire.itemset) expect(fromDoc.has("lookup_tables")).toBe(true);
		/* Sync on form entry: HQ's build gives a claim `<post>` to a form that
		 * requires a case in a module that offers search
		 * (`entries.py::EntriesHelper.include_post_in_entry`, called only
		 * `if form.requires_case()`; `util.py::module_offers_search`). */
		const claimed = new Set(
			declaresAndroid(doc)
				? hq.modules.flatMap((module) =>
						module.search_config.properties.length > 0 ||
						module.search_config.default_properties.length > 0
							? module.forms
									.filter(
										(form) =>
											form.doc_type === "Form" && form.requires === "case",
									)
									.map((form) => form.unique_id)
							: [],
					)
				: [],
		);
		/* Each claimed form, named by the document form its HQ id derives
		 * from, in the document's form order: the reasons name exactly these
		 * forms, so a predicate that names the wrong form fails here even when
		 * the count agrees. */
		const named = doc.moduleOrder.flatMap((moduleUuid) => {
			const module = doc.modules[moduleUuid];
			return (doc.formOrder[moduleUuid] ?? []).flatMap((formUuid) => {
				const form = doc.forms[formUuid];
				if (!claimed.has(derivedUniqueId(formUuid))) return [];
				return [
					`${form.name.trim() || form.id} works on a case chosen in ${module.name.trim() || module.id}, a menu with Search.`,
				];
			});
		});
		expect({
			attachmentTarget,
			syncReasons: formEntrySyncReasons(doc),
		}).toEqual({
			attachmentTarget,
			syncReasons: named,
		});
	}
}

/**
 * A form that updates several chosen cases and whose only write to them is
 * a scan saved as a link: the link, and so the Save to Case block that
 * writes it to each case, is in the form only when the emitter has a target
 * to point it at.
 */
function linkOnlySeveralCaseForm(): BlueprintDoc {
	return buildDoc({
		appName: "Scans",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name") },
					{ name: "scan_url", label: proseText("Scan") },
				],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					selection: { kind: "multiple", maximum: 10 },
				},
				forms: [
					{
						name: "Scan",
						type: "followup",
						fields: [
							f({
								kind: "file",
								id: "scan",
								label: proseText("Scan"),
								caseWrite: {
									caseType: "patient",
									property: "scan_url",
								},
							}),
						],
					},
				],
			},
		],
	});
}

describe("a capture saved as a link on several cases", () => {
	it("needs Save to Case exactly where the emitter writes the link", () => {
		const doc = linkOnlySeveralCaseForm();
		holdsWire(doc);
		expect(derived(doc, TARGET).has("save_to_case")).toBe(true);
		expect(derived(doc, null).has("save_to_case")).toBe(false);
	});
});

describe("requiredPlanPrivileges over the fuzz corpora", () => {
	it("derives each privilege exactly where the emitted wire holds what HQ gates", {
		timeout: 120_000,
	}, () => {
		assertGenerated(fc.property(blueprintDocArbitrary, holdsWire), {
			seed: 20261016,
			numRuns: 150,
		});
		assertGenerated(fc.property(suiteDocArbitrary, holdsWire), {
			seed: 20261016,
			numRuns: 150,
		});
	});
});

describe("plan features", () => {
	it("asks for Android app dependencies exactly when the emitted profile requires an app", () => {
		const plain = buildDoc({ appName: "Visits" });
		expect(derived(plain, TARGET).has("app_dependencies")).toBe(false);
		const doc = editDoc(plain, (doc) => {
			doc.appSettings = {
				...doc.appSettings,
				requiredAndroidApps: ["simprints-id", "commcare-toolkit"],
			};
		});
		const app = expandDoc(doc);
		expect(app.profile?.features?.dependencies).toEqual([
			"com.simprints.id",
			"org.rdtoolkit",
		]);
		expect(markers(app).privileges.has("app_dependencies")).toBe(true);
		expect(derived(doc, TARGET).has("app_dependencies")).toBe(true);
	});
	it("asks for Geocoder exactly where Web Apps reads an address search", () => {
		const addressDoc = (runsOnlyOn?: "web-apps" | "android") =>
			buildDoc({
				appName: "Visits",
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn },
				modules: [
					{
						name: "Visits",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [
									f({
										kind: "barcode",
										id: "home",
										label: "Home",
										addressLookup: true,
									}),
								],
							},
						],
					},
				],
			});
		for (const runsOnlyOn of [undefined, "web-apps", "android"] as const) {
			const doc = addressDoc(runsOnlyOn);
			holdsWire(doc);
			expect({
				runsOnlyOn,
				asks: derived(doc, TARGET).has("geocoder"),
			}).toEqual({ runsOnlyOn, asks: runsOnlyOn !== "android" });
		}
		expect(
			requiredPlanFeatures(addressDoc(), NO_PUSHES, TARGET).find(
				(use) => use.id === "geocoder",
			)?.reasons,
		).toEqual([
			"Visit has a question that searches for an address in Web Apps.",
		]);
		expect(
			derived(buildDoc({ appName: "Visits" }), TARGET).has("geocoder"),
		).toBe(false);
	});

	it("maps each publish privilege to its own plan feature", () => {
		const features = HQ_PLAN_PRIVILEGE_IDS.map(
			(id) => PLAN_FEATURE_FOR_PRIVILEGE[id],
		);
		expect(new Set(features).size).toBe(HQ_PLAN_PRIVILEGE_IDS.length);
		expect([...features].sort()).toEqual([...PLAN_FEATURE_IDS].sort());
	});

	it("names in each feature's plans the current plans its privilege's lists carry", () => {
		const lists = planPrivilegePlans as Readonly<
			Record<HqPlanPrivilegeId, readonly string[]>
		>;
		for (const id of HQ_PLAN_PRIVILEGE_IDS) {
			const names = CURRENT_PLANS.filter(([list]) =>
				lists[id].includes(list),
			).map(([, name]) => name);
			const plans =
				names.length < 2
					? names.join("")
					: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
			expect({
				id,
				plans: PLAN_FEATURES[PLAN_FEATURE_FOR_PRIVILEGE[id]].plans,
			}).toEqual({ id, plans });
		}
	});

	it("keeps the features in the projection table's order, each with its reasons", () => {
		const doc = buildDoc({ appName: "Visits" });
		const uses = requiredPlanFeatures(
			doc,
			{ lookupTables: true, places: true },
			TARGET,
		);
		const order = uses.map((use) => use.id);
		expect(order).toEqual(
			PLAN_FEATURE_IDS.filter((id: PlanFeatureId) => order.includes(id)),
		);
		expect(uses.find((use) => use.id === "lookup-tables")?.reasons).toEqual([
			"The app reads data from a lookup table.",
		]);
		expect(uses.find((use) => use.id === "organization")?.reasons).toEqual([
			"This publish sends the places in your organization.",
		]);
	});

	it("asks nothing of an app that needs no plan feature", () => {
		const android = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		});
		expect(requiredPlanPrivileges(android, NO_PUSHES, TARGET)).toEqual([]);
		expect(formsUsingWorkerRecord(buildDoc({}))).toEqual([]);
	});
});

describe("each privilege's reasons", () => {
	const reasonsOf = (
		doc: BlueprintDoc,
		id: HqPlanPrivilegeId,
		pushes: { lookupTables: boolean; places: boolean } = NO_PUSHES,
	) =>
		requiredPlanPrivileges(doc, pushes, TARGET).find((use) => use.id === id)
			?.reasons;

	it("asks for menu badges and worker records where each is read on the worker's menu", () => {
		const built = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [{ name: "Follow up", type: "survey", fields: [] }],
				},
			],
		});
		const moduleUuid = built.moduleOrder[0];
		const doc = editDoc(built, (doc) => {
			const module = doc.modules[moduleUuid];
			const form = doc.forms[doc.formOrder[moduleUuid][0]];
			module.badge = { kind: "text", text: "Today" };
			form.badge = {
				kind: "calculation",
				expression: {
					kind: "term",
					term: {
						kind: "session-user",
						source: "worker-record",
						field: "district",
					},
				},
			};
		});
		expect(reasonsOf(doc, "custom_icon_badges")).toEqual([
			"Visits has a menu badge.",
			"Follow up has a form badge.",
		]);
		expect(reasonsOf(doc, "user_case")?.join(" ")).toContain("Follow up");
	});

	it("names a form with an HQ question lock on a question or hidden integration value", () => {
		for (const kind of ["text", "hidden"] as const) {
			const doc = buildDoc({
				modules: [
					{
						name: "Households",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [
									f({
										kind,
										id: "note",
										...(kind === "text" && { label: "Notes" }),
									}),
								],
							},
						],
					},
				],
			});
			const field = Object.values(doc.fields)[0];
			const locked = produce(doc, (draft) => {
				draft.fields[field.uuid] = { ...field, lockedInHq: true };
			});
			holdsWire(locked);
			expect(reasonsOf(locked, "locked_admin_questions")).toEqual([
				"Visit holds a question locked in CommCare HQ.",
			]);
			holdsWire(doc);
			expect(reasonsOf(doc, "locked_admin_questions")).toBeUndefined();
		}
	});

	it("asks for Web-Based Apps for an app that declares Web Apps, with one reason, and not for an Android-only app", () => {
		for (const runsOnlyOn of [undefined, "web-apps"] as const) {
			const doc = buildDoc({
				appSettings: {
					...NEW_APP_SETTINGS,
					...(runsOnlyOn !== undefined && { runsOnlyOn }),
				},
			});
			expect(reasonsOf(doc, "cloudcare")).toEqual([
				"This app runs in Web Apps.",
			]);
			expect(requiredPlanPrivileges(doc, NO_PUSHES, TARGET)[0]?.id).toBe(
				"cloudcare",
			);
		}
		const android = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" },
		});
		expect(reasonsOf(android, "cloudcare")).toBeUndefined();
	});

	it("names each form that reads, saves, or reads and saves the worker's record, in form order", () => {
		const reads = () =>
			f({
				kind: "label",
				id: "greeting",
				label: { parts: [{ kind: "user-ref", property: "case_name" }] },
			});
		const saves = () =>
			f({
				kind: "text",
				id: "note",
				label: "Note",
				caseWrite: { caseType: "commcare-user", property: "note" },
			});
		const built = buildDoc({
			modules: [
				{
					name: "Worker",
					forms: [
						{ name: "Save my note", type: "survey", fields: [saves()] },
						{ name: "Greet me", type: "survey", fields: [reads()] },
						{
							name: "Update my note",
							type: "survey",
							fields: [reads(), saves()],
						},
					],
				},
			],
		});
		const property = testUuid("plan-privileges-worker-note");
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[property]: { uuid: property, slug: "note", label: "Note" },
			};
			doc.userPropertyOrder = [property];
		});
		expect(reasonsOf(doc, "user_case")).toEqual([
			"Save my note saves worker information.",
			"Greet me reads worker information.",
			"Update my note reads and saves worker information.",
		]);
	});

	it("names a form whose only read of the worker's record is a label's calculated value", () => {
		const region = testUuid("plan-privileges-worker-region");
		const built = buildDoc({
			modules: [
				{
					name: "Team",
					forms: [
						{
							name: "Greet team",
							type: "survey",
							fields: [
								f({
									kind: "label",
									id: "team",
									label: {
										parts: [
											{
												kind: "value",
												expression: {
													kind: "concat",
													parts: [
														{
															kind: "term",
															term: {
																kind: "session-user-property",
																userPropertyUuid: region,
																source: "worker-record",
															},
														},
														{
															kind: "term",
															term: { kind: "literal", value: " team" },
														},
													],
												},
											},
										],
									},
								}),
							],
						},
					],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[region]: { uuid: region, slug: "region", label: "Region" },
			};
			doc.userPropertyOrder = [region];
		});
		expect(
			formsUsingWorkerRecord(doc).map(({ name, reads, writes }) => ({
				name,
				reads,
				writes,
			})),
		).toEqual([{ name: "Greet team", reads: true, writes: false }]);
		expect(reasonsOf(doc, "user_case")).toEqual([
			"Greet team reads worker information.",
		]);
	});

	it("names a menu whose calculation or mapping condition reads the worker's record, as it names a worker-property column", () => {
		const region = testUuid("plan-privileges-menu-region");
		const workerRegion = term({
			kind: "session-user-property",
			userPropertyUuid: region,
			source: "worker-record",
		});
		const columns: Record<string, Column> = {
			Calculated: calculatedColumn(
				testUuid("plan-privileges-calculated-region"),
				"Region",
				workerRegion,
			),
			Mapped: idMappingColumn(
				testUuid("plan-privileges-mapped-region"),
				"case_name",
				"Mine",
				[
					{
						uuid: testUuid("plan-privileges-mapped-row"),
						when: eq(workerRegion, literal("north")),
						label: "North",
					},
				],
			),
			/* A read of the login session's own data is no read of the record. */
			Session: calculatedColumn(
				testUuid("plan-privileges-session-region"),
				"Region",
				term({ kind: "session-user", field: "region" }),
			),
			Plain: plainColumn(
				testUuid("plan-privileges-plain-region"),
				"region",
				"Region",
				{ readFrom: "worker-record" },
			),
		};
		const built = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: Object.keys(columns).map((name) => ({
				name,
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{ name: `${name} visit`, type: "followup" as const, fields: [] },
				],
			})),
		});
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[region]: { uuid: region, slug: "region", label: "Region" },
			};
			doc.userPropertyOrder = [region];
			for (const uuid of doc.moduleOrder) {
				const module = doc.modules[uuid];
				const config = module?.caseListConfig;
				const column = module && columns[module.name];
				if (config === undefined || column === undefined)
					throw new Error("Each fixture menu has a list and a column.");
				config.columns.push(column);
				config.listColumnOrder.push(column.uuid);
				config.detailColumnOrder.push(column.uuid);
			}
		});
		expect(menusUsingWorkerRecord(doc).map(({ name }) => name)).toEqual([
			"Calculated",
			"Mapped",
			"Plain",
		]);
		expect(reasonsOf(doc, "user_case")).toEqual([
			"Calculated displays information from the worker’s record.",
			"Mapped displays information from the worker’s record.",
			"Plain displays information from the worker’s record.",
		]);
	});

	it("names a lookup table read and each form that offers cases as a question's choices", () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Refer",
							type: "followup",
							fields: [
								f({
									kind: "single_select",
									id: "referred_to",
									optionsSource: {
										kind: "cases",
										caseType: "patient",
										labelProperty: "case_name",
									},
								}),
							],
						},
					],
				},
			],
		});
		expect(reasonsOf(doc, "lookup_tables")).toEqual([
			"Refer offers cases as a question's choices.",
		]);
		expect(
			reasonsOf(doc, "lookup_tables", { lookupTables: true, places: false }),
		).toEqual([
			"The app reads data from a lookup table.",
			"Refer offers cases as a question's choices.",
		]);
	});

	it("requires the lookup privilege for queried choices even when the app reads no Project table", () => {
		const doc = buildDoc({
			modules: [
				{
					name: "Directory",
					forms: [
						{
							name: "Find services",
							type: "survey",
							fields: [
								f({
									kind: "multi_select",
									id: "service",
									optionsSource: {
										kind: "query",
										rows: { kind: "cases", source: "casedb", where: [] },
										rowLabel: {
											kind: "term",
											term: { kind: "prop", property: "case_name" },
										},
										rowValue: {
											kind: "term",
											term: { kind: "restored-property", name: "service_code" },
										},
									},
								}),
							],
						},
					],
				},
			],
		});
		expect(reasonsOf(doc, "lookup_tables")).toEqual([
			"Find services uses a query to offer choices from worker data.",
		]);
	});

	it("asks for Lookup Tables where a form's source reads a table or the publish sends a workbook, and not for a table read only outside every form", () => {
		/* HQ's build refuses a form whose stored source names a table
		 * (`models/forms.py::FormBase.has_fixtures`); a menu's condition and a
		 * case list's column are the suite's, which no privilege gates. */
		const inForms = lookupAppFixture();
		const table = inForms.table;
		const [value, label] = table.columns;
		const read = tableLookup(
			table.id,
			label.id,
			eq(tableColumn(table.id, value.id), prop("patient", "region")),
		);
		const columns = [
			plainColumn(testUuid("outside-name"), "case_name", "Name"),
			calculatedColumn(testUuid("outside-region"), "Region", read),
		];
		const outside = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "region", label: proseText("Region") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					displayCondition: eq(
						tableLookup(table.id, label.id, matchAll()),
						literal("Northland"),
					),
					caseListConfig: {
						columns,
						listColumnOrder: columns.map((column) => column.uuid),
						detailColumnOrder: columns.map((column) => column.uuid),
						searchInputs: [],
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							displayCondition: eq(read, literal("Northland")),
							fields: [f({ kind: "text", id: "note" })],
						},
					],
				},
			],
		});
		/* Whether some form's emitted source declares a table's instance. */
		const formSourcesReadATable = (doc: BlueprintDoc) => {
			const hq = expandDoc(doc, { lookupNaming: inForms.naming });
			return hq.modules.some((module) =>
				module.forms.some((form) => {
					const source = hq._attachments[`${form.unique_id}.xml`];
					return (
						typeof source === "string" &&
						[...walkXml(readXmlEvidence(source))].some(
							(node) =>
								node.name === "instance" &&
								node.attributes.src?.startsWith("jr://fixture/item-list:") ===
									true,
						)
					);
				}),
			);
		};
		expect(formSourcesReadATable(inForms.doc)).toBe(true);
		expect(reasonsOf(inForms.doc, "lookup_tables")).toEqual([
			"The app reads data from a lookup table.",
		]);
		expect(formSourcesReadATable(outside)).toBe(false);
		expect(reasonsOf(outside, "lookup_tables")).toBeUndefined();
		expect(
			reasonsOf(outside, "lookup_tables", {
				lookupTables: true,
				places: false,
			}),
		).toEqual(["The app reads data from a lookup table."]);
	});

	it("names each form that writes a child case and each that opens another form", () => {
		// The follow-up's visit is a basic subcase; its extension children are
		// Save to Case blocks, which ask for Save to Case alone.
		expect(reasonsOf(extensionCaseFixture("followup"), "child_cases")).toEqual([
			"Record care creates or updates a child case.",
		]);
		// The registration's link carries its new episode, so its menu is an
		// advanced menu: HQ's build checks no plan for an advanced form's
		// children (`helpers/validators.py::ApplicationValidator._check_subscription`).
		const doc = extensionCaseFixture("registration");
		expect(reasonsOf(doc, "child_cases")).toBeUndefined();
		expect(reasonsOf(doc, "save_to_case")).toBeUndefined();
		expect(reasonsOf(doc, "form_link_workflow")).toEqual([
			"Record care opens another form after it is submitted.",
		]);
	});

	it("asks for the worker’s record when a form links another case to it", () => {
		const { doc } = advancedFixture({
			formType: "followup",
			operations: () => [
				{
					uuid: OP("create"),
					id: "create_visit",
					action: "create",
					caseType: "household",
					target: { kind: "new" },
					name: read("name"),
					links: [
						{
							identifier: "worker_record",
							relationship: "child",
							targetType: "commcare-user",
							target: { kind: "worker-record" },
						},
					],
				},
			],
		});
		expect(reasonsOf(doc, "user_case")).toEqual([
			"Under test reads worker information.",
		]);
	});

	it("asks Save to Case of an advanced form whose plan holds a block, and the worker's record of its worker's load", () => {
		const { doc } = advancedFixture({
			formType: "followup",
			operations: () => [
				{
					uuid: OP("own"),
					id: "household",
					action: "own",
				} as CaseOperation,
				{
					uuid: OP("worker"),
					id: "worker",
					action: "update",
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					writes: [{ property: "last", value: read("name") }],
				} as CaseOperation,
				// A write under a condition no load can carry takes a block.
				{
					uuid: OP("other"),
					id: "other",
					action: "update",
					caseType: "household",
					target: { kind: "session" },
					condition: read("age"),
					writes: [{ property: "seen", value: read("name") }],
				} as CaseOperation,
			],
		});
		expect(reasonsOf(doc, "save_to_case")).toEqual([
			"Under test writes its case changes as Save to Case blocks.",
		]);
		expect(reasonsOf(doc, "user_case")).toEqual([
			"Under test saves worker information.",
		]);
		expect(reasonsOf(doc, "child_cases")).toBeUndefined();
	});

	it("names a form whose close is placed as Save to Case, and not one whose close HQ's close action states", () => {
		const outcome = (kind: "text" | "single_select"): FieldSpec =>
			kind === "text"
				? f({ kind: "text", id: "outcome" })
				: f({
						kind: "single_select",
						id: "outcome",
						optionsSource: {
							kind: "inline",
							options: ["done", "open"].map((value) => ({
								value,
								label: proseText(value),
								uuid: testUuid(`plan-privileges-close-${value}`),
							})),
						},
					});
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Close by outcome",
							type: "close",
							fields: [outcome("single_select")],
							closeCondition: "#form/outcome = 'done'",
						},
						{
							name: "Close by note",
							type: "close",
							fields: [outcome("text")],
							closeCondition: "#form/outcome = 'done'",
						},
					],
				},
			],
		});
		expect(reasonsOf(doc, "save_to_case")).toEqual([
			"Close by note writes its case changes as Save to Case blocks.",
		]);
	});

	it("asks Save to Case for a form with one Save to Case placement, and not for a form whose changes all take basic slots", () => {
		const basic = placementFixture("followup", {
			operations: (formType) => [
				own({ writes: [{ property: "age", value: read("age") }] }),
				childCreate("kid", formType),
			],
		}).doc;
		expect(reasonsOf(basic, "save_to_case")).toBeUndefined();
		const saved = placementFixture("followup", {
			operations: () => [
				own({
					writes: [
						{
							property: "age",
							value: concat(read("age"), term(literal("!"))),
						},
					],
				}),
			],
		}).doc;
		expect(reasonsOf(saved, "save_to_case")).toEqual([
			"Under test writes its case changes as Save to Case blocks.",
		]);
	});

	it("asks child cases only for a basic subcase placement", () => {
		const subcase = placementFixture("followup", {
			operations: (formType) => [own(), childCreate("kid", formType)],
		}).doc;
		expect(reasonsOf(subcase, "child_cases")).toEqual([
			"Under test creates or updates a child case.",
		]);
		// A child named by a computed value takes Save to Case.
		const saved = placementFixture("followup", {
			operations: (formType) => [
				own(),
				childCreate("kid", formType, {
					name: concat(read("name"), term(literal("!"))),
				}),
			],
		}).doc;
		expect(reasonsOf(saved, "child_cases")).toBeUndefined();
		expect(reasonsOf(saved, "save_to_case")).toEqual([
			"Under test writes its case changes as Save to Case blocks.",
		]);
	});

	it("names each form that sets an owner from a place, then the places a publish sends", () => {
		const doc = locationOwnerFixture("direct");
		expect(formsReadingLocationsFixture(doc)).toEqual([
			{ formUuid: LOCATION_FORM, why: "owner" },
		]);
		expect(reasonsOf(doc, "locations")).toEqual([
			"Transfer sets a case's owner from a place in your organization.",
		]);
		expect(
			reasonsOf(doc, "locations", { lookupTables: false, places: true }),
		).toEqual([
			"Transfer sets a case's owner from a place in your organization.",
			"This publish sends the places in your organization.",
		]);
		expect(
			reasonsOf(locationOwnerFixture("plain"), "locations"),
		).toBeUndefined();
	});
	it("names a form whose logic reads places, even where its owner comes from a place too", () => {
		for (const scenario of ["plain", "direct"] as const) {
			const doc = withPlaceRead(locationOwnerFixture(scenario), "field");
			expect(formsReadingLocationsFixture(doc)).toEqual([
				{ formUuid: LOCATION_FORM, why: "reads" },
			]);
			expect(reasonsOf(doc, "locations")).toEqual([
				"Transfer reads places in your organization.",
			]);
			expect(flatLocationFixtureReasons(doc)).toEqual([
				"Transfer reads places in your organization.",
			]);
			holdsWire(doc);
		}
	});
	it("names the source form of a link that reads places", () => {
		const doc = withPlaceRead(locationOwnerFixture("plain"), "link");
		expect(formsReadingLocationsFixture(doc)).toEqual([
			{ formUuid: LOCATION_FORM, why: "reads" },
		]);
		expect(reasonsOf(doc, "locations")).toEqual([
			"Transfer reads places in your organization.",
		]);
		holdsWire(doc);
	});
	it("does not require the location fixture for a level's code alone", () => {
		const doc = withPlaceRead(locationOwnerFixture("plain"), "level");
		expect(formsReadingLocationsFixture(doc)).toEqual([]);
		expect(reasonsOf(doc, "locations")).toBeUndefined();
		holdsWire(doc);
	});
	it("does not require the location fixture for a fixed place destination", () => {
		const doc = editDoc(locationOwnerFixture("plain"), (doc) => {
			const operation = doc.forms[LOCATION_FORM].caseOperations?.find(
				(candidate) => candidate.id === "transfer",
			);
			if (operation === undefined)
				throw new Error("Missing location owner operation");
			operation.owner = term(fixedLocation(testUuid("fixed-clinic")));
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(formsReadingLocationsFixture(doc)).toEqual([]);
		expect(reasonsOf(doc, "locations")).toBeUndefined();
		holdsWire(doc);
	});
});

describe("sync on form entry", () => {
	const note = () =>
		f({ kind: "label", id: "note", label: proseText("Seen today") });
	const searching = (runsOnlyOn?: "web-apps" | "android") =>
		buildDoc({
			appName: "Visits",
			...(runsOnlyOn !== undefined && {
				appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn },
			}),
			caseTypes: [
				{
					name: "patient",
					properties: [{ name: "case_name", label: proseText("Name") }],
				},
			],
			modules: [
				{
					name: "Find patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					caseSearchConfig: {},
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "case_name",
									label: proseText("Name"),
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
						{ name: "Visit", type: "followup", fields: [note()] },
						{ name: "Close", type: "close", fields: [note()] },
					],
				},
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [{ name: "Check in", type: "followup", fields: [note()] }],
				},
			],
		});

	it("names each form that works on a case in a menu with Search, for an app that declares Android, and none for a Web-Apps-only app", () => {
		const reasons = [
			"Visit works on a case chosen in Find patients, a menu with Search.",
			"Close works on a case chosen in Find patients, a menu with Search.",
		];
		expect(formEntrySyncReasons(searching())).toEqual(reasons);
		expect(formEntrySyncReasons(searching("android"))).toEqual(reasons);
		expect(formEntrySyncReasons(searching("web-apps"))).toEqual([]);
		for (const runsOnlyOn of [undefined, "android", "web-apps"] as const) {
			const doc = searching(runsOnlyOn);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			holdsWire(doc);
		}
	});
});

describe("a Connect app", () => {
	const fixture = (name: string) => {
		const found = connectWireFixtures().find((item) => item.name === name);
		if (found === undefined) throw new Error(`No Connect fixture ${name}`);
		return found.doc;
	};
	const reasonsOf = (doc: BlueprintDoc, id: HqPlanPrivilegeId) =>
		requiredPlanPrivileges(doc, NO_PUSHES, TARGET).find((use) => use.id === id)
			?.reasons;

	it("names each block a learn form sends, learn module before assessment", () => {
		expect(reasonsOf(fixture("learn-default"), "data_forwarding")).toEqual([
			"Activity sends a learn module and an assessment to CommCare Connect.",
		]);
	});

	it("names an assessment a learn form sends alone", () => {
		const doc = editDoc(fixture("learn-default"), (doc) => {
			const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
			const lesson = doc.fieldOrder[formUuid].find((uuid) => {
				const field = doc.fields[uuid];
				return (
					field?.kind === "connect_activity" &&
					field.activity.kind === "learning-module"
				);
			});
			if (!lesson) throw new Error("Missing learning module.");
			doc.fieldOrder[formUuid] = doc.fieldOrder[formUuid].filter(
				(uuid) => uuid !== lesson,
			);
			delete doc.fieldParent[lesson];
			delete doc.fields[lesson];
		});
		expect(reasonsOf(doc, "data_forwarding")).toEqual([
			"Activity sends an assessment to CommCare Connect.",
		]);
	});

	it("names a deliver unit and a task in the forms that hold them, in form order", () => {
		expect(reasonsOf(fixture("deliver-default"), "data_forwarding")).toEqual([
			"Activity sends a deliver unit to CommCare Connect.",
			"Record & review sends a task to CommCare Connect.",
		]);
	});

	it("reads a deliver unit that takes the emitter's default entity as a read of the worker's record", () => {
		expect(reasonsOf(fixture("deliver-default"), "user_case")).toEqual([
			"Activity reads worker information.",
		]);
		expect(reasonsOf(fixture("deliver-custom"), "user_case")).toBeUndefined();
	});

	it("asks nothing of an app with no Connect block", () => {
		expect(reasonsOf(fixture("absent"), "data_forwarding")).toBeUndefined();
	});
});

describe("CommCare Supply", () => {
	const BROWSE = testUuid("supply-browse");
	const columns = () =>
		caseListConfig([{ field: "case_name", header: "Name" }]);
	/** A household app: Households holds its case list as its menu item
	 *  beside a follow-up form, its kind held advanced where `held` says, and
	 *  Visits holds a survey, Stock count unless `formName` says otherwise,
	 *  with the fields given. */
	const supplyDoc = (options: {
		readonly held?: boolean;
		readonly menuItem?: boolean;
		readonly formName?: string;
		readonly fields?: readonly FieldSpec[];
	}): BlueprintDoc =>
		buildDoc(
			{
				appName: "Supplies",
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "case_name", label: proseText("Name") }],
					},
				],
				modules: [
					...(options.menuItem === false
						? []
						: [
								{
									uuid: "supply-browse",
									name: "Households",
									caseType: "household",
									caseListMenuItem: {},
									caseListConfig: columns(),
									forms: [
										{
											name: "Household visit",
											type: "followup" as const,
											fields: [f({ kind: "text", id: "visit_note" })],
										},
									],
								},
							]),
					{
						name: "Visits",
						forms: [
							{
								name: options.formName ?? "Stock count",
								type: "survey" as const,
								fields: [
									f({ kind: "text", id: "count" }),
									...(options.fields ?? []),
								],
							},
						],
					},
				],
			},
			(doc) => {
				if (options.held === true && doc.modules[BROWSE] !== undefined)
					doc.modules[BROWSE] = {
						...doc.modules[BROWSE],
						heldKind: "advanced",
					};
			},
		);
	const menuReason =
		"Households shows its case list as its own menu item, in a menu CommCare HQ builds as advanced.";
	const formReason = (name: string) =>
		`${name} holds the text instance('commcaresession')/session/data/supply_point_id, which CommCare HQ reads as the session's supply point.`;
	/** The gate rejects plain-text form names that would introduce an instance read. */
	const findingCodes = (
		doc: BlueprintDoc,
		context = LOOKUP_CONTEXT_UNAVAILABLE,
	) => runValidation(doc, context).map(({ code }) => code);

	it("names an advanced menu whose case list is its own menu item", () => {
		const doc = supplyDoc({ held: true });
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(commtrackReasons(doc, undefined)).toEqual([menuReason]);
	});

	it("names no menu whose kind is not held advanced, nor an app without the menu item", () => {
		expect(commtrackReasons(supplyDoc({}), undefined)).toEqual([]);
		expect(commtrackReasons(supplyDoc({ menuItem: false }), undefined)).toEqual(
			[],
		);
	});

	it("names no form whose label holds the text, which the source writes with the label's bracket as an output", () => {
		/* A label's `instance(` before a quote mark is written with its
		 * bracket as a literal output (`xform/builder.ts::literalLabelNodes`),
		 * so no stretch of the source holds the text. */
		const doc = supplyDoc({
			held: true,
			fields: [
				f({
					kind: "label",
					id: "note",
					label: proseText(`Your place is ${SUPPLY_POINT_SESSION_TEXT}`),
				}),
			],
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const source = Object.values(
			expandDoc(doc, { attachmentTarget: null })._attachments,
		).find((xml) => xml.includes("/data/note"));
		expect(source).toContain(
			'Your place is instance<output value="&apos;(&apos;"/>&apos;commcaresession&apos;)/session/data/supply_point_id',
		);
		expect(commtrackReasons(doc, undefined)).toEqual([menuReason]);
	});

	it("asks about CommCare Supply when a question reads its form's own computed supply point", () => {
		const datum = testUuid("stock-count-opening-place");
		const supplied = supplyDoc({
			menuItem: false,
			fields: [
				f({
					id: "service_point",
					kind: "hidden",
					calculate: term({
						kind: "session-datum",
						datum: { kind: "entry-value", datum },
					}),
				}),
			],
		});
		const formUuid = supplied.formOrder[supplied.moduleOrder[0]][0];
		const doc = editDoc(supplied, (doc) => {
			doc.forms[formUuid].computedDatums = [
				{ uuid: datum, key: "supply_point_id", value: term(literal("depot")) },
			];
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(commtrackReasons(doc, undefined)).toEqual([
			formReason(doc.forms[formUuid].name),
		]);
	});

	it("names a form whose source holds the text, after the menu, from a document the gate refuses", () => {
		/* A form's name is plain text in the source (`<h:title>` and the data
		 * root's `name`), the one place no output can cut it, and the gate
		 * refuses it there (`FORM_TEXT_READ_AS_INSTANCE`). The emission is
		 * read all the same, so this branch is what stands if some later
		 * spelling writes the text whole. */
		const name = `Stock at ${SUPPLY_POINT_SESSION_TEXT}`;
		const doc = supplyDoc({ held: true, formName: name });
		expect(findingCodes(doc)).toEqual(["FORM_TEXT_READ_AS_INSTANCE"]);
		expect(commtrackReasons(doc, undefined)).toEqual([
			menuReason,
			formReason(name),
		]);
	});

	it("names no form for a calculated value's literal holding the text, which the source writes split at its instance call", () => {
		/* The XForm printer cuts a literal after every `instance(` it holds
		 * (`xpath/wire/serialize.ts::literalPieces`), so the value is
		 * `concat('instance', "('commcaresession')…")` and no stretch of the
		 * source, before or after a form-builder save, holds the text. */
		const doc = supplyDoc({
			held: true,
			fields: [
				f({
					kind: "hidden",
					id: "place",
					calculate: term(literal(SUPPLY_POINT_SESSION_TEXT)),
				}),
			],
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		const source = Object.values(
			expandDoc(doc, { attachmentTarget: null })._attachments,
		).find((xml) => xml.includes("/data/place"));
		expect(source).toContain(
			"concat(&apos;instance&apos;, &quot;(&apos;commcaresession&apos;)/session/data/supply_point_id&quot;)",
		);
		expect(commtrackReasons(doc, undefined)).toEqual([menuReason]);
	});

	it("reads the emission under the Project's lookup naming, whose column types lower a table's value compared with a date", () => {
		/* The Search filter compares a case's date with a table's value read
		 * as a date, which lowers by that column's type
		 * (`xpath/wire/instant.ts`); only the Project's definitions carry it. */
		const fixture = csqlFunctionFixture();
		const formUuid = fixture.formOrder[fixture.moduleOrder[0]][0];
		const note = testUuid("supply-lookup-note");
		const doc = editDoc(fixture, (doc) => {
			doc.fields[note] = {
				kind: "label",
				uuid: note,
				id: "note",
				label: proseText(SUPPLY_POINT_SESSION_TEXT),
			};
			doc.fieldOrder[formUuid] = [...(doc.fieldOrder[formUuid] ?? []), note];
			rebuildFieldParent(doc);
		});
		expect(runValidation(doc, functionLookupContext)).toEqual([]);
		/* The label is cut, so the admitted document gives no reason. */
		expect(commtrackReasons(doc, functionLookupNaming)).toEqual([]);
		/* A name holding the text, which the gate refuses, is read through
		 * the same emission. */
		const name = `Count at ${SUPPLY_POINT_SESSION_TEXT}`;
		const named = editDoc(doc, (doc) => {
			doc.forms[formUuid] = { ...doc.forms[formUuid], name };
		});
		expect(findingCodes(named, functionLookupContext)).toEqual([
			"FORM_TEXT_READ_AS_INSTANCE",
		]);
		expect(commtrackReasons(named, functionLookupNaming)).toEqual([
			formReason(name),
		]);
		expect(
			requiredConfirmations(
				named,
				{ lookupTables: true, places: false },
				null,
				functionLookupNaming,
			).find((need) => need.kind === "commtrack-off")?.reasons,
		).toEqual([formReason(name)]);
	});

	it("names no form whose name holds a near miss", () => {
		/* The name is written whole, unlike a label, so the source holds the
		 * near miss and the substring test is what answers. */
		const doc = supplyDoc({
			formName:
				"Stock at instance('commcaresession')/session/data/supply_point",
		});
		expect(commtrackReasons(doc, undefined)).toEqual([]);
	});
});
