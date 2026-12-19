/**
 * A form's read of an ancestor case walks the index the app links each type
 * to its parent by (`caseTypeDepths.ts::caseTypeHopMap`).
 *
 * Contract: in a menu of members chosen under their household, where the app
 * links a member to its household as `home`, a read of the household's
 * property walks `index/home` from the member, on the XForm, in HQ's load
 * metadata and in Preview, and the export reads back to the same document. An
 * advanced menu chooses the member among the cases whose `index/home` names
 * the household (`entries.py::get_parent_filter_by_ref_id`, from the load's
 * `case_index.reference_id`), and a basic one among those any child index of
 * which names it (`get_parent_filter`), so the walk reaches the household the
 * worker chose.
 *
 * The plausible failure: the read walking `index/parent` whatever the app's
 * links name, so a member that holds only `home` reads every household
 * property blank, and one that holds both reads another household than the
 * one the menu chose it under; or Nova's own test records naming the member's
 * household under `parent` while the read walks `home`.
 */
import { findOne } from "domutils";
import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { heldAppOf } from "@/lib/commcare/reader";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formField, term } from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { evaluationScenarioCases } from "@/lib/preview/engine/evaluationScenario";
import { formSessionBindings } from "@/lib/preview/engine/formExpressionRuntime";
import {
	caseDatabaseXPathInstance,
	commcareSessionXPathInstance,
} from "@/lib/preview/engine/xpathInstances";
import { evaluate } from "@/lib/preview/xpath/evaluator";
import {
	advancedFixture,
	HOUSEHOLD_VISIT,
	OP,
	read,
	U,
	UNDER_TEST,
	VISIT_REVIEW,
} from "../../__tests__/advancedPlacementFixture";
import { expandDoc } from "../../expander";
import { exportedBody, inputFor } from "../../reader/__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../reader/assemble";
import {
	judgeReadBack,
	readBody,
} from "../../reader/expressions/__tests__/readBackCorpus";
import { matchingResolver } from "../../reader/identity";
import { externalIdentityMap } from "../../reader/identityMap";
import { readHqApp } from "../../reader/index";
import { serializeXml } from "../../serializeXml";
import { DERIVED_WIRE_IDENTITY } from "../../wireIdentity";
import { parseXml } from "../../xmlParse";
import { serializeWire } from "../../xpath/wire/serialize";

const householdRemark: Expression = {
	kind: "term",
	term: { kind: "form-case", caseType: "household", property: "remark" },
};

/**
 * Members chosen under their household, advanced where `advanced`, whose
 * household's visit saves its remark and registers a member linked to it as
 * `identifier`, and whose follow-up shows its note only while the household
 * has no remark.
 */
function members(
	identifier: string,
	advanced: boolean,
	relationship: "child" | "extension" = "child",
): BlueprintDoc {
	return advancedFixture({
		formType: "followup",
		menu: "members",
		heldKind: advanced,
		operations: () => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "age", value: read("age") }],
			},
		],
		configure: (doc) => {
			const remark = doc.fieldOrder[HOUSEHOLD_VISIT]?.[0] as Uuid;
			doc.forms[HOUSEHOLD_VISIT] = {
				...doc.forms[HOUSEHOLD_VISIT],
				caseOperations: [
					{
						uuid: OP("household"),
						id: "household",
						action: "own",
						writes: [{ property: "remark", value: term(formField(remark)) }],
					},
					{
						uuid: OP("member"),
						id: "member",
						action: "create",
						caseType: "member",
						target: { kind: "new" },
						name: term(formField(remark)),
						links: [
							{
								identifier,
								targetType: "household",
								target: { kind: "session" },
								relationship,
							},
						],
					},
				],
			} as never;
			const note = U("note");
			doc.fields[note] = {
				...doc.fields[note],
				relevant: { kind: "is-blank", left: householdRemark },
			} as never;
		},
	}).doc;
}

/** The members menu's form under test, as the HQ import file holds it. */
function underTest(doc: BlueprintDoc) {
	const app = expandDoc(doc);
	const form = app.modules[1]?.forms[0] as unknown as {
		readonly unique_id: string;
		readonly actions?: { readonly load_update_cases?: unknown[] };
		readonly case_references_data?: { readonly load?: unknown };
	};
	const source = (app._attachments as Record<string, string>)[
		`${form.unique_id}.xml`
	];
	if (source === undefined) throw new Error("The form has its source.");
	return { form, source };
}

/** The `relevant` the note's bind carries. */
function noteRelevant(source: string): string | undefined {
	return findOne(
		(element) =>
			element.name === "bind" && element.attribs.nodeset === "/data/note",
		parseXml(source).children,
	)?.attribs.relevant;
}

/** The note's condition as Nova prints it over the member's datum, walking `index`. */
const printed = (datum: string, index: string) =>
	"string-length(string(instance('casedb')/casedb/case[@case_id = " +
	`instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/${datum}]` +
	`/index/${index}]/remark)) = 0`;

describe("a read of the household from a member", () => {
	it("walks the index an advanced menu chose the member through", () => {
		for (const identifier of ["parent", "home"]) {
			const { form, source } = underTest(members(identifier, true));
			const [, own] = (form.actions?.load_update_cases ?? []) as {
				readonly case_index?: { readonly reference_id?: string };
			}[];
			// HQ's build narrows this load's list by `[index/<reference_id>=…]`.
			expect(own?.case_index?.reference_id).toBe(identifier);
			expect(noteRelevant(source)).toBe(
				printed("case_id_load_member1", identifier),
			);
			// HQ's summary resolves `home/` by the relationship name the app's
			// forms write (`AppCaseMetadata.get_property_list`).
			expect(form.case_references_data?.load).toEqual({
				"/data/note": [
					identifier === "parent"
						? "#case/parent/remark"
						: `#case/${identifier}/remark`,
				],
			});
		}
	});

	it("walks the same index in a basic menu, whose parent selection lists any child index", () => {
		const { source } = underTest(members("home", false));
		expect(noteRelevant(source)).toBe(printed("case_id", "home"));
	});

	/** The selected household has a remark. A second link can name a
	 * different household, with its own remark, or be missing entirely. */
	function previewMember(text: string, index: string, remark?: string) {
		const row = (caseId: string, caseType: string, remark: string) => ({
			case_id: caseId,
			app_id: "app-1",
			case_type: caseType,
			owner_id: "worker-1",
			status: "open",
			opened_on: null,
			modified_on: null,
			closed_on: null,
			case_name: caseId,
			external_id: null,
			parent_case_id: null,
			properties: { remark },
		});
		const edge = (ancestor: string, identifier: string) => ({
			case_id: "member-1",
			ancestor_id: ancestor,
			target_case_type: "household",
			identifier,
			relationship: "child" as const,
			depth: 1,
		});
		const casedb = caseDatabaseXPathInstance({
			rows: [
				row("chosen", "household", "the chosen household"),
				row("other", "household", remark ?? ""),
				row("member-1", "member", ""),
			],
			indices: [
				edge("chosen", "home"),
				...(remark === undefined ? [] : [edge("other", index)]),
			],
		} as never);
		const session = commcareSessionXPathInstance(
			{ context: {}, user: {}, userPropertySlugs: {} } as never,
			{ case_id_load_member1: "member-1" },
		);
		return evaluate(text, {
			getValue: () => undefined,
			contextPath: "/data",
			position: undefined,
			resolveXPathInstance: (id) =>
				id === "casedb"
					? casedb
					: id === "commcaresession"
						? session
						: undefined,
		});
	}

	it("reads, in Preview, the household the member holds under that index", () => {
		const doc = members("home", true);
		const tree = formSessionBindings(doc, UNDER_TEST).formCaseProperty(
			"household",
			"remark",
		);
		const text = serializeWire(tree, { target: "preview" }).text;
		expect(previewMember(text, "parent", "another household")).toBe(
			"the chosen household",
		);
	});

	it("reads the household an evaluation's records link the member to, under the app's own index", () => {
		// `evaluate_form` and an App Test's seed build their records through
		// `evaluationScenarioCases`; a member written under `parent` while the
		// form walks `home` would read every household value blank.
		const doc = members("home", false);
		const snapshot = evaluationScenarioCases(doc, "worker-1", {
			records: [
				{
					id: "chosen",
					caseType: "household",
					properties: { remark: "the chosen household" },
				},
				{ id: "member-1", caseType: "member", parentId: "chosen" },
			],
		});
		expect(snapshot.indices.map((index) => index.identifier)).toEqual(["home"]);
		const text = serializeWire(
			formSessionBindings(doc, UNDER_TEST).formCaseProperty(
				"household",
				"remark",
			),
			{ target: "preview" },
		).text;
		const casedb = caseDatabaseXPathInstance(snapshot, doc.caseTypes ?? []);
		const session = commcareSessionXPathInstance(
			{ context: {}, user: {}, userPropertySlugs: {} } as never,
			{ case_id: "member-1" },
		);
		expect(
			evaluate(text, {
				getValue: () => undefined,
				contextPath: "/data",
				position: undefined,
				resolveXPathInstance: (id) =>
					id === "casedb"
						? casedb
						: id === "commcaresession"
							? session
							: undefined,
			}),
		).toBe("the chosen household");
	});

	it("reads the household an evaluation's records extend, under the extension's own name and relationship", () => {
		// The member's catalog relationship is child, but the app extends the
		// household as `host`: the record's edge carries the link's name and
		// relationship, as a submitted member's does.
		const doc = members("host", false, "extension");
		const snapshot = evaluationScenarioCases(doc, "worker-1", {
			records: [
				{
					id: "chosen",
					caseType: "household",
					properties: { remark: "the extended household" },
				},
				{ id: "member-1", caseType: "member", parentId: "chosen" },
			],
		});
		expect(
			snapshot.indices.map((index) => [index.identifier, index.relationship]),
		).toEqual([["host", "extension"]]);
		expect(
			snapshot.rows.find((row) => row.case_id === "member-1")?.parent_case_id,
		).toBeNull();
		const text = serializeWire(
			formSessionBindings(doc, UNDER_TEST).formCaseProperty(
				"household",
				"remark",
			),
			{ target: "preview" },
		).text;
		expect(text).toContain("/index/host]");
		const casedb = caseDatabaseXPathInstance(snapshot, doc.caseTypes ?? []);
		const session = commcareSessionXPathInstance(
			{ context: {}, user: {}, userPropertySlugs: {} } as never,
			{ case_id: "member-1" },
		);
		expect(
			evaluate(text, {
				getValue: () => undefined,
				contextPath: "/data",
				position: undefined,
				resolveXPathInstance: (id) =>
					id === "casedb"
						? casedb
						: id === "commcaresession"
							? session
							: undefined,
			}),
		).toBe("the extended household");
	});

	it.each([
		["parent", "an advanced", true, "child"],
		["home", "an advanced", true, "child"],
		["home", "a basic", false, "child"],
		["host", "a basic", false, "extension"],
	] as const)(
		"reads a walk through `%s` in %s menu back from its export to the same document, with no finding",
		async (identifier, _menu, advanced, relationship) => {
			const doc = members(identifier, advanced, relationship);
			const told = {
				resolver: matchingResolver(
					"app-1",
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
			};
			const outcome = readHqApp(await inputFor(exportedBody(doc), told));
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The export did not read.");
			const want = READER_CANONICAL_CHOICES.reduce(
				(current, choice) => choice.apply(current),
				doc,
			);
			expect(outcome.draft.doc.forms[HOUSEHOLD_VISIT]?.caseOperations).toEqual(
				want.forms[HOUSEHOLD_VISIT]?.caseOperations,
			);
			const reading = await readBody(
				exportedBody(doc),
				doc,
				recordDialectRoundTrip,
			);
			const differing = judgeReadBack(want, reading).flatMap(
				({ stored, verdict }) =>
					verdict.kind === "differs" ? [{ slot: stored.key, verdict }] : [],
			);
			expect(differing).toEqual([]);
			const note = Object.values(outcome.draft.doc.fields).find(
				(field) => field.id === "note",
			) as { readonly relevant?: unknown } | undefined;
			expect(note?.relevant).toEqual({
				kind: "is-blank",
				left: householdRemark,
			});
		},
	);

	it("walks a reached read in a case change from the case the menu chose, not from the bind's own node", () => {
		// `property('member', 'remark', reached('home'))` as the value the
		// member's own change saves. A form bind's `current()` is the bind's
		// node, which holds no `index`, so a walk from it saves a blank.
		const doc = editDoc(members("home", false), (doc) => {
			const form = doc.forms[UNDER_TEST] as unknown as {
				caseOperations: { writes: { property: string; value: Expression }[] }[];
			};
			const own = form.caseOperations[0];
			if (own === undefined) throw new Error("The form has its own change.");
			own.writes = [
				{
					property: "age",
					value: {
						kind: "term",
						term: {
							kind: "prop",
							caseType: "member",
							property: "remark",
							via: { kind: "ancestor", via: [{ identifier: "home" }] },
							readReached: true,
						},
					},
				},
			];
		});
		const { source } = underTest(doc);
		const calculate = findOne(
			(element) =>
				element.name === "bind" &&
				(element.attribs.nodeset ?? "").endsWith("/update/age"),
			parseXml(source).children,
		)?.attribs.calculate;
		expect(calculate).toBe(
			"instance('casedb')/casedb/case[@case_id = instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/index/home]/remark",
		);
	});

	/** The menu chooses a member through `home`. Someone editing the XForm
	 * in HQ reads a different index, which can name another case or none. */
	function separateIndex(index: string) {
		// Both visits and households save a remark. Its name alone cannot
		// tell the reader which type the query reaches.
		const doc = editDoc(members("home", true), (doc) => {
			const remark = doc.fieldOrder[VISIT_REVIEW][0];
			doc.forms[VISIT_REVIEW].caseOperations = [
				{
					uuid: OP("visit"),
					id: "visit",
					action: "own",
					writes: [{ property: "remark", value: term(formField(remark)) }],
				},
			];
		});
		const body = exportedBody(doc, {
			xml: (xml) => {
				const parsed = parseXml(xml);
				const bind = findOne(
					(element) =>
						element.name === "bind" && element.attribs.nodeset === "/data/note",
					parsed.children,
				);
				if (bind === null) return xml;
				bind.attribs.relevant = printed("case_id_load_member1", index);
				return serializeXml(parsed);
			},
		});
		const told = {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		};
		return { body, told };
	}

	it.each([
		["parent", false],
		["parent", true],
		["sponsor", false],
		["sponsor", true],
	] as const)(
		"keeps the %s query distinct from the household chosen through home (held catalog %s)",
		async (index, held) => {
			const { body, told } = separateIndex(index);
			const outcome = readHqApp(await inputFor(body, held ? told : undefined));
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const result = outcome.draft.doc;
			// Only the held member.parent_type declares where parent leads.
			// Otherwise Core reads the literal remark on whichever case the
			// member's index names, without assuming a household or a visit.
			const value =
				held && index === "parent"
					? { kind: "prop", caseType: "household", property: "remark" }
					: { kind: "restored-property", name: "remark" };
			const linkedId = {
				kind: "project",
				value: { kind: "case-index", caseType: "member", identifier: index },
			};
			const note = Object.values(result.fields).find(
				(field) => field.id === "note",
			);
			expect(note).toMatchObject({
				relevant: {
					kind: "is-blank",
					left: {
						kind: "project",
						value,
						of: { kind: "cases", where: [{ kind: "eq", right: linkedId }] },
					},
				},
			});
			const { form, source } = underTest(result);
			expect(form.actions?.load_update_cases?.[1]).toMatchObject({
				case_index: { reference_id: "home" },
			});
			const condition = noteRelevant(source);
			expect(condition).toBe(printed("case_id_load_member1", index));
			if (!condition) throw new Error("The note needs its condition.");
			expect(previewMember(condition, index)).toBe(true);
			expect(previewMember(condition, index, "")).toBe(true);
			expect(previewMember(condition, index, "visited")).toBe(false);
		},
	);

	it("refuses a link attribute in place of the linked case ID", async () => {
		const { body, told } = separateIndex("sponsor/@case_type");
		expect(readHqApp(await inputFor(body, told))).toMatchObject({
			kind: "account",
			defects: [],
			findings: [
				{
					place: { path: "note" },
					detail: { reason: "parse:row-step-after-value" },
				},
			],
		});
	});
});
