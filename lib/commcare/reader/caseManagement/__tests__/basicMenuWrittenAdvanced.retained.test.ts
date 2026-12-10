/**
 * Where an ordinary menu CommCare HQ holds reads when Nova's emission would
 * write it advanced: the other reach of
 * `menus-and-case-lists/advanced-module-nova-would-write-as-a-basic-one`
 * beside the blockers `advancedModuleKind.retained.test.ts` probes.
 *
 * Contract: `compareEntryFactsSteps` raises the entry for a `moduleKind`
 * difference with no finding at the menu's place. For an ordinary menu HQ
 * holds, Nova's emission writes it advanced only where an
 * `advancedEntryDatums.ts::advancedKindTriggers` trigger holds and no blocker
 * does. Each trigger an ordinary menu could carry is set here, and the test
 * holds the exact findings each reads with:
 *
 * - several map locations, the worker's record as the menu's case type and
 *   automatic selection: the reader refuses each on an ordinary menu under its
 *   own entry, so the document never holds the trigger;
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
 *   which HQ's ordinary form gives no session value, so HQ's link leaves the
 *   worker to choose, does not read: both the form's actions and the block's
 *   case ID stand `unrecognized`.
 *
 * None reaches the entry. The plausible failure: a trigger that does, which
 * a reading would raise with wording about a blocker the menu does not have.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression";
import { readForLane } from "@/proof/reader/laneReading";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

const KIND =
	"menus-and-case-lists/advanced-module-nova-would-write-as-a-basic-one";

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

const VISIT = testUuid("ordinary-menu-visit");
const NOTE = testUuid("ordinary-menu-note");

/** Patients' follow-up Visit, which makes a photo case by Save to Case, and
 *  Photos' follow-up Look. */
function photoApp(): BlueprintDoc {
	const create: CaseOperation = {
		uuid: testUuid("ordinary-menu-photo"),
		id: "photo",
		action: "create",
		caseType: "photo",
		target: { kind: "new" },
		name: term(formField(NOTE)),
	};
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "photo", properties: [] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: VISIT,
							name: "Visit",
							type: "followup",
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
			],
		},
		(built) => {
			built.forms[VISIT] = {
				...built.forms[VISIT],
				caseOperations: [create],
			} as never;
		},
	);
}

/** The findings of `photoApp`'s export, both menus ordinary, with Visit sent
 *  on to Look by an automatic link where `linked`. */
async function photoFindings(linked: boolean) {
	const doc = photoApp();
	const body = exportedBody(doc, {
		modules: (modules) => {
			expect(modules.map((one) => one.doc_type)).toEqual(["Module", "Module"]);
			if (!linked) return modules;
			const visit = form({ modules }, 0, 0);
			const photos = menu({ modules }, 1);
			visit.post_form_workflow = "form";
			visit.form_links = [
				{
					xpath: "true()",
					form_id: form({ modules }, 1, 0).unique_id,
					form_module_id: photos.unique_id,
					module_unique_id: null,
					datums: [],
					doc_type: "FormLink",
				},
			];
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
	if (outcome.kind === "read") return [];
	if (outcome.kind !== "account")
		throw new Error(`Expected a reading, the reading was ${outcome.kind}.`);
	return placed(outcome.findings);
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
			expect(found.map(([code]) => code)).not.toContain(KIND);
			expect(found).toEqual(findings);
		},
		180_000,
	);

	it("reads a Save to Case create an automatic link carries as unrecognized, never under the entry", async () => {
		expect(await photoFindings(false)).toEqual([]);
		const found = await photoFindings(true);
		expect(found.map(([code]) => code)).not.toContain(KIND);
		expect(found).toEqual([
			["unrecognized", "form", 0, 0],
			["unrecognized", "question", 0, 0],
		]);
	}, 180_000);
});
