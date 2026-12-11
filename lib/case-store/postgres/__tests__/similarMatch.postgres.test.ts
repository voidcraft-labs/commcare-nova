// lib/case-store/postgres/__tests__/similarMatch.postgres.test.ts
//
// A similar-match (fuzzy) Search answer, through the store's search path
// (`searchPopulation.ts`, `certifiedFuzzyMatch.ts`), finds exactly the
// records CommCare HQ's own search finds over the same values, or refuses
// where only the project space's index can decide. The answers are HQ's,
// recorded by `proof/hq/test_similar_match.py` over HQ's own case processing
// and Elasticsearch into `proof/hq/fixtures/similar-match-vectors.json`.
//
// A second contract holds Preview's reach on production-shaped data: the
// Search fields of live apps hold names, phone numbers, ids and places, a
// few dozen records each. Every query a worker could type that shares a
// stored word's first two letters leaves no record undecided.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import { buildCaseTypeMap, type CaseStore } from "@/lib/case-store";
import { PostgresCaseStore } from "@/lib/case-store/postgres/store";
import { HeuristicCaseGenerator } from "@/lib/case-store/sample/heuristic";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import { setupPerTestDatabase } from "@/lib/case-store/sql/__tests__/perTestDatabase";
import type { Database } from "@/lib/case-store/sql/database";
import type { AppDatabase } from "@/lib/db/pg";
import type { CaseType } from "@/lib/domain";
import {
	dateCoerce,
	datetimeCoerce,
	literal,
	match,
	not,
	prop,
	term,
} from "@/lib/domain/expression/builders";
import { SEARCH_READING } from "@/lib/domain/expression/temporalType";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedPreviewDoc } from "@/lib/preview/__tests__/fixtures/admittedDoc";

interface Vectors {
	readonly property: string;
	readonly caseType: string;
	readonly groups: readonly {
		readonly id: string;
		readonly records: readonly {
			readonly id: string;
			readonly value: string;
		}[];
		readonly searches: readonly {
			readonly query: string;
			readonly matches: readonly string[];
			readonly preview?: "fuzzy-expansion-unavailable";
		}[];
	}[];
}

const VECTORS = JSON.parse(
	readFileSync(
		join(process.cwd(), "proof/hq/fixtures/similar-match-vectors.json"),
		"utf8",
	),
) as Vectors;

it("applies HQ's Python casing across ignored, cased and supplementary characters", async () => {
	const samples = [
		["AΣ", "aς"],
		["AΣς", "aσς"],
		["AΣʼΜ İ", "aσʼμ i̇"],
		["A\u0301Σ\u0345 B", "a\u0301ς\u0345 b"],
		["\u0345Σ", "\u0345σ"],
		["Α.Σ.Μ", "α.σ.μ"],
		["𐐀Σ", "𐐨ς"],
		["ᲉꟋ", "ᲉꟋ"],
	];
	const result = await sql<{ lowered: string }>`
		select nova_hq_python_lower(value) as lowered
		from unnest(${samples.map(([value]) => value)}::text[])
		with ordinality as sample(value, ordinal) order by ordinal
	`.execute(dbHandle.db);
	expect(result.rows.map(({ lowered }) => lowered)).toEqual(
		samples.map(([, target]) => target),
	);
});

// HQ spells a computed number for Elasticsearch with Python's `str(float)`,
// the shortest decimal that reads back as the same double. A power of two
// reads back from a narrower interval below it than above, so at some
// lengths the nearest decimal misses and its neighbour above reads back.
// Every expected spelling here is CPython 3's `repr` of the value: the 46
// powers of two where the nearest decimal misses, and ordinary values on
// both sides of the fixed and exponent forms.
it("spells a computed number as Python's str(float) does", async () => {
	const samples: [number, string][] = [
		[2 ** -1017, "7.120236347223045e-307"],
		[2 ** -1007, "7.291122019556398e-304"],
		[2 ** -957, "8.209073602596753e-289"],
		[2 ** -921, "5.641232424577593e-278"],
		[2 ** -808, "5.858190679279809e-244"],
		[2 ** -791, "7.678447687145631e-239"],
		[2 ** -788, "6.142758149716505e-238"],
		[2 ** -778, "6.290184345309701e-235"],
		[2 ** -705, "5.940911144672375e-213"],
		[2 ** -695, "6.083493012144512e-210"],
		[2 ** -662, "5.225680706521042e-200"],
		[2 ** -652, "5.351097043477547e-197"],
		[2 ** -549, "5.426657103235053e-166"],
		[2 ** -509, "5.966672584960166e-154"],
		[2 ** -496, "4.887898181599368e-150"],
		[2 ** -489, "6.256509672447191e-148"],
		[2 ** -383, "5.075883674631299e-116"],
		[2 ** -366, "6.653062250012736e-111"],
		[2 ** -296, "7.854549544476363e-90"],
		[2 ** -140, "7.174648137343064e-43"],
		[2 ** -97, "6.310887241768095e-30"],
		[2 ** -77, "6.617444900424222e-24"],
		[2 ** -44, "5.684341886080802e-14"],
		[2 ** -24, "5.960464477539063e-08"],
		[2 ** 89, "6.189700196426902e+26"],
		[2 ** 122, "5.316911983139664e+36"],
		[2 ** 132, "5.444517870735016e+39"],
		[2 ** 172, "5.986310706507379e+51"],
		[2 ** 182, "6.129982163463556e+54"],
		[2 ** 275, "6.070840288205404e+82"],
		[2 ** 305, "6.518515124270356e+91"],
		[2 ** 345, "7.167183174968974e+103"],
		[2 ** 378, "6.156563468186638e+113"],
		[2 ** 398, "6.455624695217272e+119"],
		[2 ** 405, "8.263199609878108e+121"],
		[2 ** 481, "6.243497100631985e+144"],
		[2 ** 534, "5.623642243178996e+160"],
		[2 ** 544, "5.758609657015292e+163"],
		[2 ** 554, "5.896816288783659e+166"],
		[2 ** 574, "6.183260036827614e+172"],
		[2 ** 594, "6.483618076376552e+178"],
		[2 ** 710, "5.386379163185535e+213"],
		[2 ** 803, "5.334411546303884e+241"],
		[2 ** 863, "6.150157786156811e+259"],
		[2 ** 896, "5.282945311356653e+269"],
		[2 ** 976, "6.386688990511104e+293"],
		[0.1, "0.1"],
		[0.3, "0.3"],
		[1e16, "1e+16"],
		[1.5e-5, "1.5e-05"],
		[123, "123.0"],
		[-2.5, "-2.5"],
		[5e-324, "5e-324"],
		[1.7976931348623157e308, "1.7976931348623157e+308"],
		[0.0001, "0.0001"],
		[1e-5, "1e-05"],
		[1234567890123456, "1234567890123456.0"],
	];
	const result = await sql<{ spelled: string }>`
		select nova_hq_python_double(value) as spelled
		from unnest(${samples.map(([value]) => value)}::float8[])
		with ordinality as sample(value, ordinal) order by ordinal
	`.execute(dbHandle.db);
	expect(result.rows.map(({ spelled }) => spelled)).toEqual(
		samples.map(([, spelled]) => spelled),
	);
});

it("splits native index words at UTF-16 boundaries and uses the pinned Java case map", async () => {
	const a = "a".repeat(254);
	const text = `Ᲊ ΑΣ İ A B A\u001CB ${a}𐐀B ${"x".repeat(257)}`;
	const actual = await sql<{ tokens: string[] }>`
		select nova_hq_index_words(${text}) as tokens
	`.execute(dbHandle.db);
	expect(actual.rows[0]?.tokens).toEqual([
		"Ᲊ",
		"ασ",
		"i",
		"a b",
		"a",
		"b",
		`${a}𐐨`,
		"b",
		"x".repeat(255),
		"xx",
	]);
});

const APP_ID = "app-similar-match";
const PROJECT = "project-similar-match";
const WORKER = "worker";

const PATIENT: CaseType = {
	name: VECTORS.caseType,
	properties: [
		{ name: VECTORS.property, label: proseText("Alias") },
		{ name: "phone", label: proseText("Phone") },
		{ name: "village", label: proseText("Village") },
	],
};

const dbHandle = setupPerTestDatabase({
	schema: "migrated",
	databaseNamePrefix: "similar_match_",
});

function store(): CaseStore {
	return new PostgresCaseStore({
		projectId: PROJECT,
		actorUserId: WORKER,
		ownerId: WORKER,
		db: dbHandle.db as unknown as Kysely<Database>,
		sampleGenerator: new HeuristicCaseGenerator(),
	});
}

beforeEach(async () => {
	await sql`
		INSERT INTO apps (id, owner, project_id, app_name, app_name_lower)
		VALUES (${APP_ID}, ${WORKER}, ${PROJECT}, 'Similar match', 'similar match')
	`.execute(dbHandle.db);
	const doc = assertAdmittedPreviewDoc(
		buildDoc({
			appId: APP_ID,
			caseTypes: [PATIENT],
			modules: [
				{
					name: PATIENT.name,
					caseType: PATIENT.name,
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [],
				},
			],
		}),
	);
	await store().applySchemaChange({
		appId: APP_ID,
		caseType: PATIENT.name,
		caseTypeSchemas: buildCaseTypeMap(doc),
	});
});

async function insert(
	records: readonly {
		readonly id: string;
		readonly properties: Record<string, string>;
	}[],
) {
	const mine = store();
	for (const record of records)
		await mine.insert({
			appId: APP_ID,
			row: {
				case_id: record.id,
				case_type: PATIENT.name,
				case_name: record.id,
				status: "open",
				properties: record.properties,
			},
		});
}

/** The records a worker's similar-match search finds, or why Preview
 * cannot say. */
async function search(property: string, query: string, negated = false) {
	const similar = match(prop(PATIENT.name, property), query, "fuzzy");
	try {
		const rows = await store().query({
			appId: APP_ID,
			caseType: PATIENT.name,
			reading: SEARCH_READING,
			caseTypeSchemas: new Map([[PATIENT.name, PATIENT]]),
			predicate: negated ? not(similar) : similar,
			limit: 1000,
			searchPopulation: {
				heldBy: { ownerIds: [WORKER] },
				request: { maximum: 500 },
			},
		});
		return rows.map((row) => row.case_id).sort();
	} catch (error) {
		if (error instanceof CaseSearchUnavailableError) return error.reason;
		throw error;
	}
}

describe("a similar-match search finds what CommCare HQ finds", () => {
	it.each(VECTORS.groups.map((group) => [group.id, group] as const))(
		"%s",
		async (_, group) => {
			await insert(
				group.records.map((record) => ({
					id: record.id,
					properties: { [VECTORS.property]: record.value },
				})),
			);
			const everyone = group.records.map((record) => record.id);
			for (const { query, matches, preview } of group.searches) {
				const refused = preview && { kind: preview, field: VECTORS.property };
				const found = await search(VECTORS.property, query);
				expect({ query, found }).toEqual({
					query,
					found: refused || [...matches].sort(),
				});
				// The bounds carry through negation: the records it leaves out.
				const left = await search(VECTORS.property, query, true);
				expect({ query, left }).toEqual({
					query,
					left:
						refused || everyone.filter((id) => !matches.includes(id)).sort(),
				});
			}
		},
	);
	it("does not certify eligible near terms against an unobserved linked HQ index", async () => {
		await insert([
			{ id: "possible", properties: { [VECTORS.property]: "Smith" } },
		]);
		const db = dbHandle.db as unknown as Kysely<AppDatabase>;
		const deployment = await db
			.insertInto("app_deployments")
			.values({
				app_id: APP_ID,
				project_id: PROJECT,
				server: "india",
				domain: "linked-search",
				state: "uploaded",
				phases: JSON.stringify({}),
				created_by: WORKER,
				resume_phase: null,
			})
			.returning("id")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("app_deployment_resources")
			.values({
				deployment_id: deployment.id,
				kind: "app",
				nova_resource_id: APP_ID,
				remote_id: "b".repeat(32),
				ownership: "adopted",
				adopted_by: WORKER,
				adopted_at: new Date("2026-12-04T00:00:00Z"),
			})
			.execute();
		await expect(search(VECTORS.property, "smithe")).resolves.toEqual({
			kind: "fuzzy-expansion-unavailable",
			field: VECTORS.property,
		});
		await expect(search(VECTORS.property, "Smith")).resolves.toEqual([
			"possible",
		]);
		await expect(search(VECTORS.property, "García")).resolves.toEqual([]);
	});

	it("counts saved multi-choice token lists in the index expansion limit", async () => {
		const group = VECTORS.groups.find(({ id }) => id === "expansion-101");
		if (!group) throw new Error("Missing native expansion case");
		await insert(
			group.records.map(({ id, value }) => ({
				id,
				properties: { [VECTORS.property]: value },
			})),
		);
		await sql`update cases set properties = jsonb_build_object(
			${VECTORS.property}::text, jsonb_build_array(properties ->> ${VECTORS.property})
		) where app_id = ${APP_ID}`.execute(dbHandle.db);
		const query = group.searches.find(
			({ preview }) => preview === "fuzzy-expansion-unavailable",
		)?.query;
		if (!query) throw new Error("Missing native expansion query");
		await expect(search(VECTORS.property, query)).resolves.toEqual({
			kind: "fuzzy-expansion-unavailable",
			field: VECTORS.property,
		});
	});
});

describe("on production-shaped data", () => {
	// Thirty records of a live app's Search field: names with apostrophes,
	// hyphens and accents, phone numbers with a plus and dashes, and places.
	const GIVEN = ["Amina", "José", "Mary-Jane", "O'Neil", "Ngozi", "Chidi"];
	const FAMILY = ["Okafor", "N'Diaye", "García-López", "Müller", "Banda"];
	const VILLAGES = ["Kibera", "Mathare", "Kawangware", "Ruaraka", "Dandora"];
	const RECORDS = Array.from({ length: 30 }, (_, index) => ({
		id: `prod-${String(index).padStart(3, "0")}`,
		properties: {
			[VECTORS.property]: `${GIVEN[index % GIVEN.length]} ${FAMILY[index % FAMILY.length]}`,
			phone: `+254-7${String(10_000_000 + index * 7_919).slice(0, 8)}`,
			village: `${VILLAGES[index % VILLAGES.length]} (Ward ${(index % 4) + 1})`,
		},
	}));

	/** Every word of every stored value, and a near miss of each: a letter
	 * changed, dropped and added past the first two. */
	function queriesFor(values: readonly string[]) {
		const queries = new Set<string>();
		for (const value of values)
			for (const word of value.split(" ")) {
				const lower = word.toLowerCase();
				queries.add(word);
				if (lower.length < 3) continue;
				queries.add(`${lower.slice(0, 2)}x${lower.slice(3)}`);
				queries.add(`${lower.slice(0, 2)}${lower.slice(3)}`);
				queries.add(`${lower}e`);
			}
		return [...queries];
	}

	// Some 200 searches, each reading the Project's words once.
	it("decides every record of every field for every word and near miss", {
		timeout: 120_000,
	}, async () => {
		await insert(RECORDS);
		const undecided: string[] = [];
		let searches = 0;
		for (const property of [VECTORS.property, "phone", "village"]) {
			const values = RECORDS.map((record) => record.properties[property] ?? "");
			for (const query of queriesFor(values)) {
				searches += 1;
				const found = await search(property, query);
				if (!Array.isArray(found)) undecided.push(`${property}: ${query}`);
			}
		}
		expect(searches).toBeGreaterThan(150);
		expect(undecided).toEqual([]);
	});
});

it("uses the native query-time text of a date or datetime in a fuzzy match", async () => {
	const property = VECTORS.property;
	await insert([
		{ id: "date", properties: { [property]: "2026-04-07" } },
		{ id: "datetime", properties: { [property]: "2026-04-07T09:00:00+00:00" } },
		{ id: "other", properties: { [property]: "unrelated" } },
	]);
	for (const [expected, value] of [
		["date", dateCoerce(term(literal("2026040709")))],
		["datetime", datetimeCoerce(term(literal("2026-04-07T10:00:00+01:00")))],
	] as const) {
		const rows = await store().query({
			appId: APP_ID,
			caseType: PATIENT.name,
			reading: SEARCH_READING,
			caseTypeSchemas: new Map([[PATIENT.name, PATIENT]]),
			predicate: match(prop(PATIENT.name, property), value, "fuzzy"),
			limit: 1000,
			searchPopulation: {
				heldBy: { ownerIds: [WORKER] },
				request: { maximum: 500 },
			},
		});
		expect(rows.some((row) => row.case_id === expected)).toBe(true);
		expect(rows.some((row) => row.case_id === "other")).toBe(false);
	}
});
