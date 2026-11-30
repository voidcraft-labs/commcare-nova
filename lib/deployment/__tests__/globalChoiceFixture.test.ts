import { expect, it } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { toHqLookupTable } from "@/lib/commcare/hq/lookupTables";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { Expression } from "@/lib/domain/expression/types";
import { observeGlobalChoiceFixture } from "../globalChoiceFixture";
import {
	fixtureIndexReads,
	readsUnobservedFixtureShape,
} from "../lookupFixtureIndex";

it("checks the last choice in a 90,000-row source whose row IDs HQ cannot list", {
	timeout: 90_000,
}, async () => {
	const definition = wireTable("villages", [
		{ name: "code", type: "text" },
		{ name: "label", type: "text" },
	]);
	const [code, label] = definition.columns;
	const doc = buildDoc({
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "lookup",
									tableId: definition.id,
									valueColumnId: code.id,
									labelColumnId: label.id,
								},
							}),
						],
					},
				],
			},
		],
	});
	const raw = {
		id: "a".repeat(32),
		tag: "villages",
		is_global: true,
		fields: [
			{ field_name: "code", properties: [] },
			{ field_name: "label", properties: [] },
		],
		item_attributes: [],
	};
	const table = toHqLookupTable(raw);
	if (!table) throw new Error("Expected a global village table");
	const creds = {
		server: "india",
		username: "reader",
		apiKey: "test",
	} as const;
	const rows = Array.from(
		{ length: 90_000 },
		(_, i) =>
			`<villages><code>v${i === 89_999 ? 0 : i}</code><label>${i === 0 ? "Village" + " ".repeat(65_535) : "Village"}</label></villages>`,
	).join("");
	const xml = `<OpenRosaResponse xmlns="http://openrosa.org/http/response"><message nature="ota_restore_success">OK</message>
	<fixture id="item-list:villages" user_id="sample-user"><villages_list>${rows}</villages_list></fixture>
	<Sync xmlns="http://commcarehq.org/sync"><restore_id>large-restore</restore_id></Sync>
	<Registration xmlns="http://openrosa.org/user/registration"><username>reader</username><uuid>sample-user</uuid><user_data><data key="commcare_project">sample</data><data key="commcare_user_type">web</data></user_data></Registration></OpenRosaResponse>`;
	await withHttpPeer(async (peer) => {
		const host = peer.get("https://india.commcarehq.org");
		host
			.intercept({
				method: "GET",
				path: "/a/sample/phone/restore/?overwrite_cache=true",
			})
			.reply(200, xml);
		host
			.intercept({
				method: "GET",
				path: `/a/sample/api/lookup_table/v1/${raw.id}/`,
			})
			.reply(200, raw);
		const scratch = new DisposableStack();
		try {
			const fixture = await observeGlobalChoiceFixture(
				creds,
				"sample",
				table,
				definition,
				"selected-global",
				scratch,
			);
			if ("success" in fixture) throw new Error(JSON.stringify(fixture));
			let yielded = false;
			const tick = setImmediate(() => {
				yielded = true;
			});
			try {
				await fixture.verify(doc);
				expect(yielded).toBe(true);
			} finally {
				clearImmediate(tick);
			}
			expect(fixture.findings(doc)).toMatchObject([
				{
					code: "LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
					details: { offendingRowCount: "2", offendingRowPositions: "1,90000" },
					message: expect.stringContaining("1, 90000"),
				},
			]);
		} finally {
			scratch.dispose();
		}
	});
});

it("requires the worker's index only where it can change a count or the displayed choice order", () => {
	const table = wireTable("districts", [
		{ name: "code", type: "text" },
		{ name: "label", type: "text" },
	]);
	for (const col of table.columns) col.index = "unobserved";
	table.hq = {
		server: "india",
		domain: "sample",
		remoteId: "a".repeat(32),
		managedBy: "commcare-hq",
		refreshedAt: "2026-01-01",
		broughtInAt: "2026-01-01",
		takenOverAt: null,
		takenOverBy: null,
		goneColumnIds: [],
	};
	const [code, label] = table.columns;
	const rows = [
		wireRow(table, "west", { code: "z", label: "West" }),
		wireRow(table, "east", { code: "a", label: "East" }),
	];
	const selection = {
		kind: "lookup",
		tableId: table.id,
		valueColumnId: code.id,
		labelColumnId: label.id,
	} as const;
	const ordinal: Expression = {
		kind: "term",
		term: { kind: "literal", value: 1 },
	};
	const count = (where: Expression[]) =>
		f({
			kind: "hidden",
			id: "total",
			calculate: {
				kind: "count",
				via: { kind: "table-rows", tableId: table.id, where },
			},
		});
	const choices = (sorted: boolean) =>
		f({
			kind: "single_select",
			id: "site",
			optionsSource: {
				...selection,
				...(sorted && { sortColumnId: label.id }),
			},
		});
	function check(question: ReturnType<typeof f>, source = rows) {
		const doc = buildDoc({
			modules: [
				{
					name: "Visits",
					forms: [{ name: "Survey", type: "survey", fields: [question] }],
				},
			],
		});
		return readsUnobservedFixtureShape(
			table,
			extractLookupReferenceTargets(doc),
			fixtureIndexReads(doc),
			source,
		);
	}
	expect(check(count([]))).toBe(false);
	expect(
		check(
			count([
				ordinal,
				{
					kind: "eq",
					left: {
						kind: "term",
						term: {
							kind: "table-column",
							tableId: table.id,
							columnId: code.id,
						},
					},
					right: { kind: "term", term: { kind: "literal", value: "z" } },
				},
			]),
		),
	).toBe(true);
	expect(check(choices(false))).toBe(true);
	expect(check(choices(true))).toBe(false);
	expect(
		check(choices(true), [
			rows[0],
			wireRow(table, "duplicate-label", { code: "a", label: " West " }),
		]),
	).toBe(true);
});
