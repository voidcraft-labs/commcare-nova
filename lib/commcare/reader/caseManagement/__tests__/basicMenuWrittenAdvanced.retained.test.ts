/**
 * Where an ordinary menu CommCare HQ holds reads when Nova's emission would
 * write it advanced: the other way a reading could change a menu's kind,
 * beside the blockers `advancedModuleKind.retained.test.ts` probes.
 *
 * Contract: `compareEntryFactsSteps` gives a `moduleKind` difference no
 * finding explains as `unrecognized` `entry-fact:moduleKind`, and no manifest
 * entry names a changed kind. For an ordinary menu HQ
 * holds, Nova's emission writes it advanced only where an
 * `advancedEntryDatums.ts::advancedKindTriggers` trigger holds and no blocker
 * does. Each trigger an ordinary menu could carry is set here, and the test
 * holds the exact findings each reads with:
 *
 * - several map locations (on the list or on the case detail), the worker's
 *   record as the menu's case type and automatic selection: the reader
 *   refuses each on an ordinary menu under its own entry, so the document
 *   never holds the trigger;
 * - a tile row across tabs: refused on an ordinary menu under
 *   `a-custom-long-tile-row-mixing-fields-of-two-tabs-in-a-basic-or`, which
 *   the lane's row `hq-case-lists/case-detail-tile-row-across-two-tabs`
 *   witnesses;
 * - opening choices, computed values and opening assignments from another
 *   case (`form-entry`): read only from an advanced form's actions, and an
 *   ordinary form's opening values are its own case's (`heldBasicOpening`);
 * - a held kind: recorded only for a menu HQ holds as advanced;
 * - a create an automatic link carries: a subcase HQ's ordinary form gives a
 *   session value carries with that value and reads with no finding; an
 *   extension subcase reads under its own entries; a Save to Case create,
 *   which HQ's ordinary form gives no session value
 *   (`entries.py::get_new_case_id_datums_meta`), is one HQ's link hands on
 *   to nothing: it matches no source to the target's selection
 *   (`workflow.py::_get_datums_matched_to_source`) and writes it as the
 *   session's value of the same name (`WorkflowDatumMeta.to_stack_datum`).
 *   Walked on the released app, Web Apps then stops at the target's case
 *   list and Android opens the target on the form's own case
 *   (`proof/formplayer/test_form_link_unhanded_create.py`,
 *   `proof/android/test_form_link_unhanded_create.py`); where the form's
 *   session holds no such value, both stop once the form is sent. Neither
 *   opens the target on the created case, so the reading refuses the link
 *   under `automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing`,
 *   or under the empty-target entry where the value is absent, before any
 *   stage plans the menu, which stays ordinary;
 * - a create a link's manual value or condition reads by its session value
 *   (`case_id_new_<type>_<n>`, `forms.py::session_var_for_action`): the
 *   registration's own case and a registration's or a follow-up's subcase
 *   are carried and keep their basic session value, so the menu stays
 *   ordinary; a subcase in a repeat, which HQ's build gives no session value,
 *   reads under its own entries.
 *
 * - a field-written child of a several-case form kept as HQ's subcase
 *   (`basicCaseSlots.ts`, `inSource`), built from Nova's own export: it gives
 *   no basic session value, so an automatic link that carries it is a
 *   trigger, but a several-case form needs a list that chooses several
 *   cases, which blocks the advanced kind (`advancedKindBlockers`,
 *   `several-cases`), so Nova's emission writes the menu ordinary as HQ holds
 *   it. HQ's build writes no case block of a several-case form, so the
 *   subcase's session value names no case, and Web Apps stops at the
 *   target's case list (`proof/formplayer/test_form_link_unhanded_create.py`);
 *   the reading refuses the link under
 *   `form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under`,
 *   as the commit gate refuses it (`FORM_LINK_SELECTION_CARDINALITY`,
 *   `FORM_LINK_NEEDS_NEW_CASE_DATUM`). The same entry takes the app HQ's
 *   editor makes, whose subcase the reading holds no operation for, and a
 *   carried value or a condition that reads the subcase's session value. The
 *   same link with no subcase reads under the empty-target entry.
 * - an automatic link that carries no create, from a follow-up to a follow-up
 *   of another type: HQ's frame reads the follow-up's own case in place of
 *   the destination's, so Web Apps lists the destination's cases and Android
 *   opens the destination on the follow-up's case; the reading refuses it
 *   under `automatic-form-link-reading-the-form-s-own-case-of-another-type`,
 *   and the same link from a survey, whose session holds no such case, under
 *   the empty-target entry.
 *
 * None changes the menu's kind: each test holds the exact findings, so a
 * kind difference (an `unrecognized` finding) fails it. The plausible
 * failure: a trigger that does, which a reading would refuse with no entry
 * to say why.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import {
	advancedKindTriggers,
	carriedCreates,
	menuEmittedAdvanced,
} from "@/lib/domain/advancedEntryDatums";
import { advancedKindBlockers } from "@/lib/domain/advancedModule";
import { basicCaseSlots } from "@/lib/domain/basicCaseSlots";
import { formField, term } from "@/lib/domain/expression";
import { readForLane } from "@/proof/reader/laneReading";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp as readHqAppUnheld } from "../../index";
import { readHqApp } from "./heldReading";

const UNHANDED =
	"forms-and-case-writes/automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing";
const EMPTY_TARGET =
	"forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty";
const NEVER_CREATED =
	"forms-and-case-writes/form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under";
const OTHER_TYPE =
	"forms-and-case-writes/automatic-form-link-reading-the-form-s-own-case-of-another-type";

type Json = Record<string, unknown>;

/** `hq-case-management`'s Members menu and its one follow-up form, as HQ
 *  stores them in the app's source. */
const MEMBERS = "be2ea931f2b0484aad4cece892f99e41";
const MEMBER_FOLLOWUP = "2fbf51e3850e4336b962654d1893754f";

function menu(app: Json, index: number): Json {
	return (app.modules as Json[])[index] as Json;
}

function form(app: Json, menuIndex: number, formIndex: number): Json {
	return (menu(app, menuIndex).forms as Json[])[formIndex] as Json;
}

/** A reading's findings by code and the place's kind, menu and form. */
function placed(
	findings: readonly { readonly code: string; readonly place: unknown }[],
) {
	return findings.map((finding) => {
		const place = finding.place as {
			kind: string;
			menu?: number;
			form?: number;
		};
		return [finding.code, place.kind, place.menu, place.form];
	});
}

/** The findings of `hq-case-management` with `change` made to its source. */
async function retainedFindings(change: (app: Json) => void) {
	const input = laneInputOf(retainedBase("hq-case-management"));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as Json;
	change(app);
	const reading = await readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
	if (reading.kind === "read") return [];
	if (reading.kind !== "account")
		throw new Error(`Expected a reading, the reading was ${reading.kind}.`);
	return placed(reading.findings);
}

/** `hq-case-management` with `change` made to its source, read. */
async function retainedReading(change: (app: Json) => void) {
	const input = laneInputOf(retainedBase("hq-case-management"));
	const body = input.source.body;
	if (body === undefined) throw new Error("The base holds its app source.");
	const app = JSON.parse(body) as Json;
	change(app);
	return readForLane({
		...input,
		source: { ...input.source, body: JSON.stringify(app) },
	});
}

const HOUSEHOLDS = "a1aab6ec306f492ab6ab9d2020bbeffc";
const HOUSEHOLD_FOLLOWUP = "7a3d480c7f3d4afda260124910c665d3";

/** A session value a form of Households makes, as HQ's build names it
 *  (`forms.py::session_var_for_action`). */
const session = (name: string) =>
	`instance('commcaresession')/session/data/${name}`;

/** Households' form `index` sent on to `form_id` by a link with `condition`
 *  and, where `datum` is given, a manual `case_id` reading that value. */
function manualLink(
	index: number,
	condition: string,
	datum?: string,
	formId = MEMBER_FOLLOWUP,
	menuId = MEMBERS,
) {
	return (app: Json) => {
		const source = form(app, 0, index);
		source.post_form_workflow = "form";
		source.form_links = [
			{
				xpath: condition,
				form_id: formId,
				form_module_id: menuId,
				module_unique_id: null,
				datums:
					datum === undefined
						? []
						: [
								{
									name: "case_id",
									xpath: session(datum),
									doc_type: "FormDatum",
								},
							],
				doc_type: "FormLink",
			},
		];
	};
}

/** Households' form `index` sent on to Members' follow-up by an automatic
 *  link (no carried values), its first subcase changed by `subcase`. */
function linkedToMembers(
	index: number,
	subcase: (one: Json) => void = () => {},
) {
	return (app: Json) => {
		const source = form(app, 0, index);
		source.post_form_workflow = "form";
		source.form_links = [
			{
				xpath: "true()",
				form_id: MEMBER_FOLLOWUP,
				form_module_id: MEMBERS,
				module_unique_id: null,
				datums: [],
				doc_type: "FormLink",
			},
		];
		const [first] = (source.actions as Json).subcases as Json[];
		if (first === undefined) throw new Error("The form makes a subcase.");
		subcase(first);
	};
}

/** Members' list with its first column copied as two `address` ones. */
function twoAddresses(app: Json) {
	const short = (menu(app, 1).case_details as Json).short as Json;
	const columns = short.columns as Json[];
	const [first] = columns;
	if (first === undefined) throw new Error("The list holds a column.");
	columns.splice(
		0,
		1,
		{ ...first, format: "address", field: "home" },
		{ ...first, format: "address", field: "work" },
	);
}

/** Members' case detail with its first column copied as two `address` ones. */
function twoAddressesOnTheDetail(app: Json) {
	const long = (menu(app, 1).case_details as Json).long as Json;
	const columns = long.columns as Json[];
	const [first] = columns;
	if (first === undefined) throw new Error("The detail holds a column.");
	columns.splice(
		0,
		1,
		{ ...first, format: "address", field: "home" },
		{ ...first, format: "address", field: "work" },
	);
}

const VISIT = testUuid("ordinary-menu-visit");
const NOTE = testUuid("ordinary-menu-note");

/** Patients' Visit (a follow-up, or a survey whose session holds no case),
 *  which makes a photo case by Save to Case, and Photos' follow-up Look.
 *  With `child`, the photo is a child of the patient Visit opened with, a
 *  create an ordinary form could hold as HQ's subcase, kept in its Save to
 *  Case block as a form HQ's editor made holds it. */
function photoApp(
	visit: "followup" | "survey" = "followup",
	child = false,
): BlueprintDoc {
	return photoAppWith(visit, child, false);
}

/** `photoApp`, with Notes' follow-up Read beside where `notes`: a menu of a
 *  third case type, no case of which Visit makes; Visit's case changes are
 *  `operations` of its photo create where given. */
function photoAppWith(
	visit: "followup" | "survey",
	child: boolean,
	notes: boolean,
	operations: (create: CaseOperation) => CaseOperation[] = (create) => [create],
): BlueprintDoc {
	const create: CaseOperation = {
		uuid: testUuid("ordinary-menu-photo"),
		id: "photo",
		action: "create",
		caseType: "photo",
		target: { kind: "new" },
		name: term(formField(NOTE)),
		...(child && {
			links: [
				{
					identifier: "parent",
					targetType: "patient",
					target: { kind: "session" },
					relationship: "child",
				},
			],
			placement: {
				kind: "save-to-case",
				path: ["nova_operations", "new_photo"],
			},
		}),
	};
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "photo", properties: [] },
				...(notes ? [{ name: "note", properties: [] }] : []),
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: VISIT,
							name: "Visit",
							type: visit,
							fields: [f({ kind: "text", id: "note", uuid: NOTE })],
						},
					],
				},
				{
					name: "Photos",
					caseType: "photo",
					forms: [
						{
							name: "Look",
							type: "followup",
							fields: [f({ kind: "text", id: "seen" })],
						},
					],
				},
				...(notes
					? [
							{
								name: "Notes",
								caseType: "note",
								forms: [
									{
										name: "Read",
										type: "followup" as const,
										fields: [f({ kind: "text", id: "read" })],
									},
								],
							},
						]
					: []),
			],
		},
		(built) => {
			built.forms[VISIT] = {
				...built.forms[VISIT],
				caseOperations: operations(create),
			} as never;
		},
	);
}

/** The findings of `photoApp`'s export, both menus ordinary, with Visit sent
 *  on to Look by an automatic link where `linked`. */
async function photoFindings(
	linked: boolean,
	visit: "followup" | "survey" = "followup",
	child = false,
) {
	return photoLinkFindings(
		linked ? (to) => [automaticTo(to(1), "true()")] : undefined,
		{ visit, child },
	);
}

/** An automatic HQ link from Visit to `target` under `xpath`. */
function automaticTo(target: Json, xpath: string): Json {
	return {
		xpath,
		form_id: target.form_id,
		form_module_id: target.form_module_id,
		module_unique_id: null,
		datums: [],
		doc_type: "FormLink",
	};
}

/** The findings of `photoAppWith`'s export, every menu ordinary, with Visit's
 *  HQ links made by `links` from each menu's first form's ids. */
async function photoLinkFindings(
	links: ((to: (menuIndex: number) => Json) => Json[]) | undefined,
	options: {
		readonly visit?: "followup" | "survey";
		readonly child?: boolean;
		readonly notes?: boolean;
	} = {},
) {
	const doc = photoAppWith(
		options.visit ?? "followup",
		options.child ?? false,
		options.notes ?? false,
	);
	const body = exportedBody(doc, {
		modules: (modules) => {
			expect(new Set(modules.map((one) => one.doc_type))).toEqual(
				new Set(["Module"]),
			);
			if (links === undefined) return modules;
			const visit = form({ modules }, 0, 0);
			visit.post_form_workflow = "form";
			visit.form_links = links((menuIndex) => ({
				form_id: form({ modules }, menuIndex, 0).unique_id,
				form_module_id: menu({ modules }, menuIndex).unique_id,
			}));
			return modules;
		},
	});
	const outcome = readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
	return outcome.kind === "read" ? [] : placed(outcome.findings);
}

describe("an ordinary menu Nova's emission would write advanced", () => {
	it.each([
		[
			"two map locations on the list",
			twoAddresses,
			[
				[
					"menus-and-case-lists/more-than-one-address-column-or-more-than-one-image-or-geo",
					"case-list",
					1,
					undefined,
				],
			],
		],
		[
			"two map locations on the case detail",
			twoAddressesOnTheDetail,
			[
				[
					"menus-and-case-lists/more-than-one-address-column-or-more-than-one-image-or-geo",
					"case-detail",
					1,
					undefined,
				],
			],
		],
		[
			"a repeat's subcase a link's manual value names",
			(app: Json) => {
				manualLink(2, "true()", "case_id_new_member_0")(app);
				const [first] = (form(app, 0, 2).actions as Json).subcases as Json[];
				if (first === undefined) throw new Error("The form makes a subcase.");
				first.repeat_context = "/data/members";
			},
			// HQ's build gives a subcase in a repeat no session value.
			[
				[
					"expressions-and-data/session-data-datum-the-entry-does-not-supply",
					"form",
					0,
					2,
				],
				[
					"forms-and-case-writes/subcases-repeat-context-other-than-the-name-question-s-innermost",
					"form",
					0,
					2,
				],
			],
		],
		[
			"automatic selection on the list",
			(app: Json) => {
				const short = (menu(app, 1).case_details as Json).short as Json;
				short.auto_select = true;
			},
			[
				[
					"menus-and-case-lists/detail-auto-select-true-on-a-single-select-basic-list",
					"case-list",
					1,
					undefined,
				],
			],
		],
		[
			"the worker's record as the menu's case type",
			(app: Json) => {
				menu(app, 1).case_type = "commcare-user";
			},
			// Households' two subcases make members, and no menu lists them now.
			[
				[
					"forms-and-case-writes/subcase-type-not-any-module-s-case-type-and-not-commcare-user",
					"form",
					0,
					0,
				],
				[
					"forms-and-case-writes/subcase-type-not-any-module-s-case-type-and-not-commcare-user",
					"form",
					0,
					2,
				],
				[
					"menus-and-case-lists/case-type-commcare-user-or-user-owner-mapping-case-on-a-basic",
					"menu",
					1,
					undefined,
				],
			],
		],
		["a follow-up's subcase an automatic link carries", linkedToMembers(2), []],
		[
			"a registration's subcase an automatic link carries",
			linkedToMembers(0),
			[],
		],
		[
			"an extension subcase an automatic link carries",
			linkedToMembers(2, (one) => {
				one.relationship = "extension";
			}),
			[
				[
					"forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty",
					"form",
					0,
					2,
				],
				["forms-and-case-writes/subcases-relationship-extension", "form", 0, 2],
			],
		],
	] as const)(
		"reads %s under its own entries",
		async (_shape, change, findings) => {
			const found = await retainedFindings(change);
			expect(found).toEqual(findings);
		},
		180_000,
	);

	it("refuses an automatic link HQ's build hands a Save to Case create on to nothing, never under the entry", async () => {
		expect(await photoFindings(false)).toEqual([]);
		const found = await photoFindings(true);
		// The follow-up's session holds the case_id the target's selection
		// reads: Web Apps lists photos and Android opens Look on the patient.
		expect(found).toEqual([[UNHANDED, "form", 0, 0]]);
	}, 180_000);

	// A Save to Case create HQ holds as the child of the form's own case is
	// one Nova could write as HQ's subcase, but HQ's build gives the block no
	// session value, as it gives none to any Save to Case create
	// (`entries.py::get_new_case_id_datums_meta`), so HQ's link hands it on to
	// nothing as it does the unlinked create's. Read as Nova's carried
	// create, the republish would move the block to a subcase and open Look
	// on the new photo, which no platform does today.
	it("refuses the same link where the create is a child of the form's own case", async () => {
		const doc = photoApp("followup", true);
		const visitSlots = basicCaseSlots(doc, VISIT, { carried: new Set() });
		expect(visitSlots.creates.get(testUuid("ordinary-menu-photo"))).toEqual({
			kind: "save-to-case",
			held: true,
		});
		expect(await photoFindings(false, "followup", true)).toEqual([]);
		const found = await photoFindings(true, "followup", true);
		expect(found).toEqual([[UNHANDED, "form", 0, 0]]);
	}, 180_000);

	// Nova's own link that carries the same child create: its emission writes
	// the create as HQ's subcase, which HQ's entry gives a session value, so
	// what Nova writes reads back with no finding.
	it("reads back Nova's own link carrying the child create with no finding", async () => {
		const doc = photoApp("followup", true);
		const photos = doc.moduleOrder[1];
		const look = photos === undefined ? undefined : doc.formOrder[photos]?.[0];
		if (photos === undefined || look === undefined)
			throw new Error("The document holds Photos' Look.");
		const linked = {
			...doc,
			forms: {
				...doc.forms,
				[VISIT]: {
					...doc.forms[VISIT],
					formLinks: [
						{
							uuid: testUuid("ordinary-menu-photo-link"),
							target: { type: "form", moduleUuid: photos, formUuid: look },
						},
					],
				},
			},
		} as BlueprintDoc;
		const body = exportedBody(linked, {
			modules: (modules) => {
				expect(modules.map((one) => one.doc_type)).toEqual([
					"Module",
					"Module",
				]);
				return modules;
			},
		});
		const outcome = readHqApp(
			await inputFor(body, {
				resolver: matchingResolver(
					"app-1",
					externalIdentityMap(linked, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(linked),
			}),
		);
		expect(outcome.kind === "read" ? [] : placed(outcome.findings)).toEqual([]);
	}, 180_000);

	it("refuses a conditional carrying link as it refuses an unconditional one", async () => {
		expect(
			await photoLinkFindings((to) => [
				automaticTo(to(1), `${session("case_id")} != ''`),
			]),
		).toEqual([[UNHANDED, "form", 0, 0]]);
	}, 180_000);

	// The otherwise in its link shape (`lastIsOtherwise`): the first link
	// sends Visit back to itself, and the otherwise, the negation of its
	// condition, carries the photo to Look.
	it("refuses a carrying otherwise link and reads the other link on", async () => {
		const condition = `${session("case_id")} = 'x'`;
		expect(
			await photoLinkFindings((to) => [
				automaticTo(to(0), condition),
				automaticTo(to(1), `not(${condition})`),
			]),
		).toEqual([[UNHANDED, "form", 0, 0]]);
	}, 180_000);

	// Read's `note` matches nothing Visit opens or creates, and HQ's frame
	// reads Visit's own `case_id`, the patient, in its place: Web Apps lists
	// notes and Android opens Read on the patient
	// (`proof/formplayer/test_form_link_unhanded_create.py`, `another-type`),
	// so the link reads under its own entry, never the empty-target one, whose
	// sentence says the next form opens with no case.
	it("refuses an automatic link to a follow-up of another type under its own entry", async () => {
		expect(
			await photoLinkFindings((to) => [automaticTo(to(2), "true()")], {
				notes: true,
			}),
		).toEqual([[OTHER_TYPE, "form", 0, 0]]);
	}, 180_000);

	// The same link from a survey, whose session holds no `case_id`: both
	// platforms stop on it once the survey is sent, the empty-target entry's
	// own cause.
	it("keeps the same link from a survey under the empty-target entry", async () => {
		const found = await photoLinkFindings(
			(to) => [automaticTo(to(2), "true()")],
			{ notes: true, visit: "survey" },
		);
		expect(found).toEqual([[EMPTY_TARGET, "form", 0, 0]]);
	}, 180_000);

	// The links beside a carrying one are read on, each named in the same
	// account.
	it("names another link's own finding beside a carrying link", async () => {
		expect(
			await photoLinkFindings(
				(to) => [automaticTo(to(1), "true()"), automaticTo(to(2), "true()")],
				{ notes: true },
			),
		).toEqual([
			[UNHANDED, "form", 0, 0],
			[OTHER_TYPE, "form", 0, 0],
		]);
	}, 180_000);

	it("refuses the same link from a survey, whose session holds no case_id, under the empty-target entry", async () => {
		expect(await photoFindings(false, "survey")).toEqual([]);
		// Both platforms stop on the link once the survey is sent.
		expect(await photoFindings(true, "survey")).toEqual([
			[EMPTY_TARGET, "form", 0, 0],
		]);
	}, 180_000);
});

describe("a create a link's own reading carries on an ordinary menu", () => {
	it.each([
		[
			"a registration's subcase a manual value names",
			manualLink(0, "true()", "case_id_new_member_1"),
			0,
		],
		[
			"a follow-up's subcase a manual value names",
			manualLink(2, "true()", "case_id_new_member_0"),
			2,
		],
		[
			"a registration's own case its condition reads",
			manualLink(
				0,
				`${session("case_id_new_household_0")} != ''`,
				undefined,
				HOUSEHOLD_FOLLOWUP,
				HOUSEHOLDS,
			),
			0,
		],
		[
			"a registration's subcase its condition reads",
			manualLink(0, `${session("case_id_new_member_1")} != ''`),
			0,
		],
		[
			"a follow-up's subcase its condition reads",
			manualLink(2, `${session("case_id_new_member_0")} != ''`),
			2,
		],
	] as const)(
		"reads %s with no finding, the create given its basic session value",
		async (_shape, change, formIndex) => {
			const reading = await retainedReading(change);
			if (reading.kind !== "read")
				throw new Error(
					`Expected a reading, the reading was ${reading.kind}: ${JSON.stringify(
						reading.kind === "account" ? placed(reading.findings) : reading,
					)}`,
				);
			const { doc } = reading;
			const households = doc.moduleOrder[0];
			const formUuid =
				households === undefined
					? undefined
					: doc.formOrder[households]?.[formIndex];
			if (households === undefined || formUuid === undefined)
				throw new Error("The reading holds Households' form.");
			// The link carries the create, and the menu stays ordinary.
			expect(carriedCreates(doc, formUuid).size).toBeGreaterThan(0);
			expect(advancedKindTriggers(doc, households)).toEqual([]);
		},
		180_000,
	);
});

const SEVERAL_VISIT = testUuid("ordinary-menu-several-visit");
const CHILD_NAME = testUuid("ordinary-menu-child-name");
const SEVERAL_MEMBERS = testUuid("ordinary-menu-several-members");
const SEVERAL_LOOK = testUuid("ordinary-menu-several-look");

/** Households, whose list chooses several households, with Visit making a
 *  member child of the chosen household named by a question (`child`) or
 *  no case change at all (`none`), and Members' follow-up Look; with
 *  `linked`, Visit is sent on to Look by an automatic link Nova authors. */
function severalCasesApp(
	changes: "child" | "none" = "child",
	linked = false,
): BlueprintDoc {
	const child: CaseOperation = {
		uuid: testUuid("ordinary-menu-member"),
		id: "member",
		action: "create",
		caseType: "member",
		target: { kind: "new" },
		name: term(formField(CHILD_NAME)),
		links: [
			{
				identifier: "parent",
				targetType: "household",
				target: { kind: "session" },
				relationship: "child",
			},
		],
	};
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{ name: "household", properties: [] },
				{ name: "member", properties: [] },
			],
			modules: [
				{
					name: "Households",
					caseType: "household",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 10 },
					},
					forms: [
						{
							uuid: SEVERAL_VISIT,
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "child_name", uuid: CHILD_NAME })],
						},
					],
				},
				{
					uuid: SEVERAL_MEMBERS,
					name: "Members",
					caseType: "member",
					forms: [
						{
							uuid: SEVERAL_LOOK,
							name: "Look",
							type: "followup",
							fields: [f({ kind: "text", id: "seen" })],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[SEVERAL_VISIT] = {
				...built.forms[SEVERAL_VISIT],
				caseOperations: changes === "child" ? [child] : [],
				...(linked && {
					formLinks: [
						{
							uuid: testUuid("ordinary-menu-several-link"),
							target: {
								type: "form",
								moduleUuid: SEVERAL_MEMBERS,
								formUuid: SEVERAL_LOOK,
							},
						},
					],
				}),
			} as never;
		},
	);
}

/** The reading of `severalCasesApp`'s export, both menus ordinary, with
 *  Visit sent on to Look by an automatic link where `linked`. */
async function severalCasesReading(
	linked: boolean,
	changes: "child" | "none" = "child",
	read: typeof readHqAppUnheld = readHqAppUnheld,
) {
	const doc = severalCasesApp(changes);
	const body = exportedBody(doc, {
		modules: (modules) => {
			expect(modules.map((one) => one.doc_type)).toEqual(["Module", "Module"]);
			if (!linked) return modules;
			const visit = form({ modules }, 0, 0);
			visit.post_form_workflow = "form";
			visit.form_links = [
				{
					xpath: "true()",
					form_id: form({ modules }, 1, 0).unique_id,
					form_module_id: menu({ modules }, 1).unique_id,
					module_unique_id: null,
					datums: [],
					doc_type: "FormLink",
				},
			];
			return modules;
		},
	});
	return read(
		await inputFor(body, {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
}

describe("a field-written child of a several-case form an automatic link carries", () => {
	it("keeps its HQ subcase in the source, as the slot the reach needs", () => {
		const slots = basicCaseSlots(severalCasesApp(), SEVERAL_VISIT, {
			carried: new Set(),
		});
		expect(slots.subcases.map((one) => one.inSource)).toEqual([true]);
	});

	it("names a carried create on a menu the several-case blocker keeps ordinary, never the entry", async () => {
		const unlinked = await severalCasesReading(false, "child", readHqApp);
		expect(unlinked.kind).toBe("read");
		// The same link authored in Nova: the inSource subcase gives no basic
		// session value, so it is a trigger; a several-case list blocks the
		// advanced kind, so Nova's emission writes the menu ordinary, as HQ
		// holds it, and the module kinds never differ.
		const doc = severalCasesApp("child", true);
		const households = doc.moduleOrder[0];
		if (households === undefined)
			throw new Error("The document holds Households.");
		expect(carriedCreates(doc, SEVERAL_VISIT).size).toBe(1);
		expect(
			advancedKindTriggers(doc, households).map((one) => one.kind),
		).toEqual(["carried-create"]);
		expect(advancedKindBlockers(doc, households)).toEqual([
			{ kind: "several-cases" },
		]);
		expect(menuEmittedAdvanced(doc, households)).toBe(false);
	}, 180_000);

	// The same link with no case change in Visit: the target's selection
	// matches nothing the several-case form gives, and the reading names the
	// form under the entry for a link that leaves the target's case empty, so
	// the commit gate's selection refusal on the link is placed.
	it("places the same link with no carried create under the empty-target entry", async () => {
		const outcome = await severalCasesReading(true, "none", readHqApp);
		if (outcome.kind !== "account")
			throw new Error(`Expected findings, the reading was ${outcome.kind}.`);
		expect(placed(outcome.findings)).toEqual([
			[
				"forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty",
				"form",
				0,
				0,
			],
		]);
	}, 180_000);

	// HQ's link matches the target's selection to the subcase's session value,
	// under which HQ's build writes no case (`xform.py::XForm._create_casexml`
	// skips the case blocks of a several-case form), so Web Apps stops at the
	// members list (`proof/formplayer/test_form_link_unhanded_create.py`).
	// The reading refuses the link as the commit gate does, so the reading
	// held to the gate is an account, never a document the gate refuses.
	it("refuses a carried subcase of a several-case form, as the commit gate does", async () => {
		const outcome = await severalCasesReading(true, "child", readHqApp);
		if (outcome.kind !== "account")
			throw new Error(`Expected findings, the reading was ${outcome.kind}.`);
		expect(placed(outcome.findings)).toEqual([[NEVER_CREATED, "form", 0, 0]]);
	}, 180_000);
});

/** `hq-case-management` with Households' list choosing several households
 *  (the case list page's `multi_select`), as
 *  `proof/matrix/variants/forms_and_case_writes.py::_linked_subcase_of_a_several_case_follow_up`
 *  makes it, then `change`. */
function severalHouseholds(change: (app: Json) => void) {
	return (app: Json) => {
		const short = (menu(app, 0).case_details as Json).short as Json;
		short.multi_select = true;
		change(app);
	};
}

// The app CommCare HQ's editor makes and the walk follows: Households'
// second follow-up keeps its Case Management member subcase, whose session
// value HQ's link reads (`case_id_new_member_0`) and under which HQ's build
// creates no case, so Web Apps lands on the members list
// (`proof/formplayer/test_form_link_unhanded_create.py`, `several`). A
// carried value or a condition that reads the same session value reads it
// the same way, and the commit gate refuses each
// (`FORM_LINK_NEEDS_NEW_CASE_DATUM`), so none reads to a document.
// The app CommCare HQ's editor makes and the walks follow: Households' first
// follow-up, which makes no case, linked automatically to Members' follow-up.
// HQ's frame reads the follow-up's own `case_id`, the household
// (`proof/formplayer/test_form_link_unhanded_create.py`, `another-type`;
// `proof/android/test_form_link_unhanded_create.py`).
describe("an automatic link HQ made from a follow-up to a follow-up of another type", () => {
	it("reads under the entry for a link that reads the form's own case of another type", async () => {
		const found = await retainedFindings(manualLink(1, "true()"));
		// No kind difference and no defect: each would be `unrecognized`.
		expect(found.filter(([code]) => code === "unrecognized")).toEqual([]);
		expect(found.filter(([, , m, f]) => m === 0 && f === 1)).toEqual([
			[OTHER_TYPE, "form", 0, 1],
		]);
	}, 180_000);
});

describe("a link of a several-case form HQ made that reads its subcase", () => {
	it("reads the base with several households and no link with no finding at the follow-up", async () => {
		const found = await retainedFindings(severalHouseholds(() => {}));
		expect(found.filter(([, , m, f]) => m === 0 && f === 2)).toEqual([]);
	}, 180_000);

	it.each([
		["an automatic link", linkedToMembers(2)],
		["a carried value", manualLink(2, "true()", "case_id_new_member_0")],
		["a condition", manualLink(2, `${session("case_id_new_member_0")} != ''`)],
	] as const)(
		"refuses %s under the entry for a subcase no case is created under",
		async (_shape, change) => {
			const found = await retainedFindings(severalHouseholds(change));
			// No kind difference and no defect: each would be `unrecognized`.
			expect(found.filter(([code]) => code === "unrecognized")).toEqual([]);
			expect(found.filter(([, , m, f]) => m === 0 && f === 2)).toEqual([
				[NEVER_CREATED, "form", 0, 2],
			]);
		},
		180_000,
	);
});

// A follow-up that makes a photo both by Save to Case and by Case Management,
// linked automatically to Look: HQ's entry gives the Case Management subcase
// alone a session value (`case_id_new_photo_0`,
// `entries.py::get_new_case_id_datums_meta`), so HQ's link fills Look's
// `case_id` from the subcase (`workflow.py::_find_best_match`). The reading
// holds the link, and Nova's link carries the same subcase: Nova writes it
// back as HQ's one subcase and leaves the Save to Case create in its block, so
// HQ's build of what Nova writes opens Look on the subcase as it does today.
// The plausible failure: a reading that carries the Save to Case create,
// which Nova would then move to a subcase, opening Look on the other photo.
describe("a follow-up with a Save to Case create and a subcase of one type, linked automatically", () => {
	it.each([
		["the Save to Case create first", true],
		["the subcase first", false],
	] as const)(
		"carries the subcase HQ's link fills the destination from, %s",
		async (_order, stcFirst) => {
			const doc = photoAppWith("followup", true, false, (stc) => {
				const { placement: _, ...rest } = stc as CaseOperation & {
					placement?: unknown;
				};
				const managed = {
					...rest,
					uuid: testUuid("ordinary-menu-photo-managed"),
					id: "photo_managed",
				} as CaseOperation;
				return stcFirst ? [stc, managed] : [managed, stc];
			});
			const linked = (modules: Json[]) => {
				const visit = form({ modules }, 0, 0);
				visit.post_form_workflow = "form";
				visit.form_links = [
					automaticTo(
						{
							form_id: form({ modules }, 1, 0).unique_id,
							form_module_id: menu({ modules }, 1).unique_id,
						},
						"true()",
					),
				];
				return modules;
			};
			const body = exportedBody(doc, { modules: linked });
			const source = form(body as Json, 0, 0);
			const saveToCase = (app: Json) =>
				Object.values(app._attachments as Record<string, string>).map(
					(xml) => xml.split('vellum:role="SaveToCase"').length - 1,
				);
			// HQ holds one subcase and the Save to Case create beside it.
			expect(
				((source.actions as Json).subcases as Json[]).map(
					(one) => one.case_type,
				),
			).toEqual(["photo"]);
			const outcome = readHqApp(
				await inputFor(body, {
					resolver: matchingResolver(
						"app-1",
						externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
					),
					held: heldAppOf(doc),
				}),
			);
			if (outcome.kind !== "read")
				throw new Error(
					`Expected a reading, found ${JSON.stringify(placed(outcome.findings))}.`,
				);
			const read = outcome.draft.doc;
			const operations = read.forms[VISIT]?.caseOperations ?? [];
			const carried = [...carriedCreates(read, VISIT).keys()].map(
				(uuid) => operations.find((one) => one.uuid === uuid)?.placement,
			);
			expect(carried).toEqual([{ kind: "basic", slot: "subcase", index: 0 }]);
			// What Nova writes back holds the same one subcase, the Save to Case
			// create in its block and the same link, so HQ's frame is today's.
			const again = exportedBody(read);
			const written = form(again as Json, 0, 0);
			expect((written.actions as Json).subcases).toEqual(
				(source.actions as Json).subcases,
			);
			expect(saveToCase(again as Json)).toEqual(saveToCase(body as Json));
			const target = (links: unknown) =>
				(links as Json[]).map(({ xpath, form_id, form_module_id, datums }) => ({
					xpath,
					form_id,
					form_module_id,
					datums,
				}));
			expect(target(written.form_links)).toEqual(target(source.form_links));
		},
		180_000,
	);
});
