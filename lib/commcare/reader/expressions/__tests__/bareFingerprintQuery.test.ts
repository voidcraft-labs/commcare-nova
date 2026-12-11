import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readHqApp } from "../..";
import { exportedBody, inputFor } from "../../__tests__/novaExport";

const PATH = "instance('commcaresession')/session/data/fingerprintquery";
const KEY = "session-path:session/data/fingerprintquery";
const BARE = "expressions-and-data/bare-fingerprint-query-without-a-supplier";

type SourceForm = {
	unique_id: string;
	arbitrary_datums?: {
		datum_id: string;
		datum_function: string;
		doc_type: string;
	}[];
};
type Source = {
	modules: { forms: SourceForm[] }[];
	_attachments: Record<string, string>;
};

function retained(
	base: "hq-expressions" | "hq-advanced" | "hq-case-management",
): Source {
	return JSON.parse(readFileSync(`proof/hq-apps/${base}/app.json`, "utf8"));
}

async function survey(calculation: string) {
	const body = retained("hq-expressions");
	const attachment = `${body.modules[0].forms[0].unique_id}.xml`;
	const source = body._attachments[attachment];
	body._attachments[attachment] = source.replace(
		/<bind [^>]*nodeset="\/data\/language"[^>]*>/,
		`<bind nodeset="/data/language" calculate="${calculation.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;")}"/>`,
	);
	expect(body._attachments[attachment]).not.toBe(source);
	return readHqApp(await inputFor(body), { claims: "full" });
}

async function selectedCase(calculation: string) {
	const body = retained("hq-case-management");
	const attachment = `${body.modules[0].forms[2].unique_id}.xml`;
	const escaped = calculation
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll('"', "&quot;");
	const source = body._attachments[attachment];
	body._attachments[attachment] = source
		.replace("</data>", "<observed_lookup/></data>")
		.replace(
			"</instance>",
			'</instance><instance id="commcaresession" src="jr://instance/session"/>',
		)
		.replace(
			"</model>",
			`<bind nodeset="/data/observed_lookup" calculate="${escaped}"/></model>`,
		);
	expect(body._attachments[attachment]).not.toBe(source);
	return readHqApp(await inputFor(body), { claims: "full" });
}

it.each([
	`count(${PATH})`,
	`concat('Results: ', count(${PATH}), ' / ', if(count(${PATH}) = 0, 'none', string(${PATH}[1])))`,
	`if(boolean(count(${PATH})), string(${PATH}[1]), 'none')`,
	`coalesce('', 'none', ${PATH}[1])`,
	`if(count(${PATH}) > 0 and boolean(${PATH}[1]), 'one', 'none')`,
])(
	"keeps the typed calculation after case selection without a companion: %s",
	async (expression) => {
		const outcome = await selectedCase(expression);
		expect(outcome.kind).toBe("read");
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const held = Object.values(outcome.draft.doc.fields).find(
			(field) => field.id === "observed_lookup",
		);
		if (held?.kind !== "hidden")
			throw new Error("Expected the calculated Hidden Value.");
		expect(held.calculate?.kind).not.toBe("term");
	},
);

it.each([
	`string(${PATH}[1])`,
	`concat('Results: ', string(${PATH}[1]))`,
	`if(count(${PATH}) = 1, 'one', concat('Missing result: ', string(${PATH}[1])))`,
	`number(${PATH}[1]) + 1`,
	`string-length(${PATH}[1])`,
	`sum(${PATH})`,
	`coalesce('', string(${PATH}[1]), 'none')`,
	`coalesce('', 'none', string(${PATH}[1]))`,
])(
	"names a reached missing scalar after selecting a case: %s",
	async (expression) => {
		const outcome = await selectedCase(expression);
		expect(outcome.kind).toBe("account");
		if (outcome.kind !== "account")
			throw new Error("Expected the missing scalar finding.");
		expect(outcome.findings).toContainEqual(
			expect.objectContaining({
				code: BARE,
				place: expect.objectContaining({
					kind: "question",
					path: "observed_lookup",
				}),
			}),
		);
	},
);

describe("bare fingerprint query in a Hidden Value", () => {
	it("refuses the absent count at the actual calculation", async () => {
		const outcome = await survey(PATH);
		expect(outcome.kind).toBe("account");
		if (outcome.kind !== "account") throw new Error("Expected the finding.");
		expect(outcome.findings).toContainEqual(
			expect.objectContaining({
				code: BARE,
				standing: "fix-in-hq",
				place: expect.objectContaining({ kind: "question", path: "language" }),
			}),
		);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({ key: KEY, entry: BARE, standing: "fix-in-hq" }),
		);
	});

	it.each([
		`if(count(${PATH}) = 0, 'No lookup result', string(${PATH}[1]))`,
		`if(count(${PATH}) = 0, 'No lookup result', string(${PATH}[2]))`,
		`if(count(${PATH}[1]) < 1, 'No lookup result', string(${PATH}[3]))`,
		`if(2 <= count(${PATH}), number(${PATH}[2]), 'No lookup result')`,
	])("keeps the reachable fallback in %s", async (expression) => {
		const outcome = await survey(expression);
		expect(outcome.kind).toBe("read");
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const held = Object.values(outcome.draft.doc.fields).find(
			(field) => field.id === "language",
		);
		expect(held).toMatchObject({
			kind: "hidden",
			calculate: { kind: "if" },
		});
		const output = exportedBody(outcome.draft.doc)._attachments as Record<
			string,
			string
		>;
		const xml = Object.values(output).join("");
		expect(xml).toContain("/session/data/fingerprintquery");
		expect(xml).toContain("No lookup result");
		expect(xml).toContain(
			expression.includes("[3]")
				? "fingerprintquery[3]"
				: expression.includes("[2]")
					? "fingerprintquery[2]"
					: "fingerprintquery[1]",
		);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({
				key: KEY,
				entry:
					"expressions-and-data/guarded-fingerprint-query-without-a-supplier",
				standing: "held",
			}),
		);
	});

	it.each([1, 2])(
		"keeps the whole guard and native result position %s",
		async (position) => {
			const outcome = await survey(
				`if(count(${PATH}) = 0, 'No lookup result', string(${PATH}[${position}]))`,
			);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const held = Object.values(outcome.draft.doc.fields).find(
				({ id }) => id === "language",
			);
			if (held?.kind !== "hidden" || held.calculate?.kind !== "if")
				throw new Error("Expected the native guarded calculation.");
			expect(held.calculate.cond).toMatchObject({
				left: { kind: "count", via: { kind: "case-list-lookup-counts" } },
			});
			expect(held.calculate.then).toEqual({
				kind: "term",
				term: { kind: "literal", value: "No lookup result" },
			});
			expect(held.calculate.else).toMatchObject({
				args: [{ kind: "case-list-lookup-counts", position }],
			});
		},
	);

	it.each([
		`if(count(${PATH}) = 1, 'No lookup result', string(${PATH}[2]))`,
		`if(count(${PATH}) = (1), ('No lookup result'), string(${PATH}[2.0]))`,
		`if(count(${PATH}) = 1, 'No lookup result', string(${PATH.replace("/session/", "/child::session/")}[2]))`,
	])("explains the missing second result in %s", async (expression) => {
		const outcome = await survey(expression);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({
				key: KEY,
				entry: BARE,
				standing: "fix-in-hq",
			}),
		);
	});

	it("explains another impossible count branch in a direct survey", async () => {
		const outcome = await survey(
			`if(count(${PATH}) = 2, 'No lookup result', string(${PATH}[2]))`,
		);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({ key: KEY, entry: BARE, standing: "fix-in-hq" }),
		);
	});

	it("distinguishes a named datum on a reachable Advanced form", async () => {
		const body = retained("hq-advanced");
		const form = body.modules[1].forms[0];
		form.arbitrary_datums = [
			{
				datum_id: "fingerprintquery",
				datum_function: "'Declared result'",
				doc_type: "ArbitraryDatum",
			},
		];
		const attachment = `${form.unique_id}.xml`;
		body._attachments[attachment] = body._attachments[attachment]
			.replace("</data>", "<observed_count/></data>")
			.replace(
				"</model>",
				`<bind nodeset="/data/observed_count" calculate="${PATH}"/></model>`,
			);
		const outcome = readHqApp(await inputFor(body), { claims: "full" });
		const records = [...outcome.claims.records()];
		expect(records).toContainEqual(
			expect.objectContaining({
				key: "schema:ArbitraryDatum.datum_id",
				standing: "held",
			}),
		);
		expect(records).toContainEqual(expect.objectContaining({ key: KEY }));
		expect(records).not.toContainEqual(
			expect.objectContaining({ entry: BARE }),
		);
	});
});
