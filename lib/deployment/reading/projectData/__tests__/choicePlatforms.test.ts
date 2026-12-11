/**
 * The reading reads a lookup index only for the platforms it judges, and
 * judges only the platforms it read for (`choiceFixtures.ts::readChoiceFixtures`
 * and `readingLookupDeclarations`). It would catch the review of HQ changes,
 * which reads for the platform the app runs on, judging every other platform
 * too and meeting a choice whose verdict there depends on an index no read
 * showed: Nova's own invariant error in place of a review.
 *
 * The review of HQ changes reads and judges through one step
 * (`hqChanges/review.ts::judgeLookupChoicesNow`), which the capture's review
 * over its peer runs too; the last tests hold that step to the platforms the
 * head runs on, whatever the reference ran on.
 *
 * CommCare HQ answers through a controlled peer: its table list and the rows
 * of one global table of 1,001 rows whose field indexes the list never shows.
 */

import type { MockAgent } from "undici";
import { expect, it } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { HqAppSource } from "@/lib/commcare/hq/appSource";
import { seenByHq } from "@/lib/commcare/hq/appsSeen";
import {
	retainedSourceBody,
	sourceFromBody,
} from "@/lib/commcare/reader/__tests__/readerInput";
import type { ReadDraft } from "@/lib/commcare/reader/types";
import {
	type FetchedHqChanges,
	judgeLookupChoicesNow,
} from "@/lib/deployment/hqChanges/review";
import { planDeclarationChoices } from "@/lib/doc/platformDeclaration";
import { tableColumn } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";
import type { LookupRevision } from "@/lib/lookup/types";
import {
	readChoiceFixtures,
	readingLookupDeclarations,
} from "../choiceFixtures";
import type { ReaderProjectDataReads } from "../index";
import { readingLookupSnapshot } from "../lookupTables";
import { type ReadingProjectSide, readReadingProjectData } from "../read";

const DOMAIN = "clinic";
const HOST = "https://india.commcarehq.org";
const LIST = `/a/${DOMAIN}/api/lookup_table/v1/?limit=1000`;
const TABLE_ID = "6d2e1f4a9b8d4c7e8f6a5b4c3d2e1f00";
const CREDS = {
	username: "account",
	apiKey: "fixture-key",
	server: "india",
} as const;
const READS: ReaderProjectDataReads = {
	lookupFields: { villages: ["id", "name", "province"] },
	unreadTables: [],
	declaredTables: [],
	readsPlaces: false,
};

/* Past 1,000 rows Android walks the table in row order, whatever is indexed;
 * Web Apps walks it by its covering index. Row order puts row 1 second; a
 * `province` index puts row 2, whose code is blank, second. */
const ROWS = Array.from({ length: 1001 }, (_, i) => ({
	id: i.toString(16).padStart(32, "0"),
	fixture_type: "villages",
	fields: {
		id: i === 2 ? "" : `c${i}`,
		name: `Village ${i}`,
		province: i === 0 ? "a" : i === 2 ? "b" : `z${i}`,
	},
	resource_uri: "",
}));

function serveVillages(peer: MockAgent): void {
	peer
		.get(HOST)
		.intercept({ path: LIST, method: "GET" })
		.reply(
			200,
			JSON.stringify({
				meta: { limit: 1000, next: null, offset: 0, total_count: 1 },
				objects: [
					{
						id: TABLE_ID,
						tag: "villages",
						fields: ["id", "name", "province"].map((field_name) => ({
							field_name,
							properties: [],
						})),
						is_global: true,
						item_attributes: [],
						resource_uri: "",
					},
				],
			}),
			{ headers: { "content-type": "application/json" } },
		)
		.persist();
	peer
		.get(HOST)
		.intercept({
			path: (path) =>
				path.startsWith(
					`/a/${DOMAIN}/api/fixture/v1/?fixture_type_id=${TABLE_ID}`,
				),
			method: "GET",
		})
		.reply(({ path }) => {
			const params = new URL(path, HOST).searchParams;
			const offset = Number(params.get("offset") ?? 0);
			const limit = Number(params.get("limit") ?? 1000);
			const objects = ROWS.slice(offset, offset + limit);
			const more = offset + objects.length < ROWS.length;
			return {
				statusCode: 200,
				data: JSON.stringify({
					meta: {
						limit,
						offset,
						total_count: ROWS.length,
						next: more
							? `/a/${DOMAIN}/api/fixture/v1/?offset=${offset + objects.length}`
							: null,
					},
					objects,
				}),
				responseOptions: { headers: { "content-type": "application/json" } },
			};
		})
		.persist();
}

const nothingHeld: ReadingProjectSide = {
	tables: async () => ({
		projectId: "project-1",
		projectRevision: "0" as LookupRevision,
		definitions: [],
		rowsByTable: {},
	}),
	referencingApps: async () => ({}),
	siblings: async () => [],
	mayAdminister: async () => true,
	measureRows: async () => ({ dataBytes: 1, largestRowBytes: 1 }),
};

async function villagesSource(): Promise<HqAppSource> {
	const body = retainedSourceBody(
		"navigation-base/app-source-after-form-settings-save",
	);
	const forms = body._attachments as Record<string, string>;
	const [first] = Object.keys(forms);
	return sourceFromBody({
		...body,
		_attachments: {
			...forms,
			[first]: forms[first].replace(
				"<bind ",
				`<bind relevant="count(instance('item-list:villages')/villages_list/villages) &gt; 0" `,
			),
		},
	});
}

/** The project data a reading of the villages app holds, and the draft of a
 * question offering the second village. */
async function villagesReading() {
	const source = await villagesSource();
	const answer = await withHttpPeer(async (peer) => {
		serveVillages(peer);
		return readReadingProjectData({
			creds: CREDS,
			server: "india",
			domain: DOMAIN,
			working: {
				source,
				seen: seenByHq("india", DOMAIN, ["working-app"]),
				application: {
					appId: "working-app",
					domain: DOMAIN,
					builtFromAppId: null,
					builds: [],
					version: 1,
					name: "Visits",
					rawModules: [],
				},
			},
			appId: "0b4f6a52-7c55-4a35-9d1e-3c2f8a1b4e6d",
			readingId: "019a7f3c-2b1d-7e40-8a9b-0c1d2e3f4a5b",
			source,
			project: nothingHeld,
			places: "when-source-reads",
		});
	});
	if (answer.kind !== "read") throw new Error(JSON.stringify(answer));
	const [table] = readingLookupSnapshot(answer.data, READS).definitions;
	const column = (wireName: string): Expression => {
		const found = table.columns.find((c) => c.wireName === wireName);
		if (!found) throw new Error(`No ${wireName} field.`);
		return { kind: "term", term: tableColumn(table.id, found.id) };
	};
	const doc = buildDoc({
		modules: [
			{
				name: "Health",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							f({
								kind: "single_select",
								id: "village",
								optionsSource: {
									kind: "query",
									rows: {
										kind: "table-rows",
										tableId: table.id,
										where: [
											{ kind: "term", term: { kind: "literal", value: 2 } },
										],
									},
									rowLabel: column("name"),
									rowValue: column("id"),
								},
							}),
						],
					},
				],
			},
		],
	});
	// A reading's draft declares no platform; each candidate's mutations do.
	delete doc.appSettings.runsOnlyOn;
	const draft = {
		doc,
		declaration: planDeclarationChoices(doc, { webAppsOnInHq: true }),
		facts: { webAppsOnInHq: true, unreadTables: [] },
	} as unknown as ReadDraft;
	return { data: answer.data, draft };
}

it("reads no index for an app that runs only on Android, and judges only Android's candidates", async () => {
	const { data, draft } = await villagesReading();
	const scratch = new DisposableStack();
	try {
		const read = await withHttpPeer(async (peer) => {
			const observed = await readChoiceFixtures(
				CREDS,
				data,
				READS,
				draft,
				scratch,
				undefined,
				["android"],
			);
			// Android's walk reaches row 1 under every index, so nothing is asked.
			expect(peer.getCallHistory()?.calls() ?? []).toEqual([]);
			return observed;
		});
		if ("success" in read) throw new Error(JSON.stringify(read));
		const choices = await readingLookupDeclarations(read.data, READS, draft);
		const offered = choices.declarations();
		expect(
			offered.kind === "choices"
				? offered.choices.map((choice) => choice.runsOnlyOn)
				: offered,
		).toEqual(["android"]);
		expect(choices.findings).toEqual([]);
		expect(choices.needsMobileAccess(PLATFORMS)).toBe(false);
	} finally {
		scratch.dispose();
	}
});

it("asks CommCare HQ for the index where it judges Web Apps too, as a first bring-in does", async () => {
	const { data, draft } = await villagesReading();
	const scratch = new DisposableStack();
	try {
		const asked = await withHttpPeer(async (peer) => {
			// The peer answers no index read, so the read fails where it is asked.
			const observed = await readChoiceFixtures(
				CREDS,
				data,
				READS,
				draft,
				scratch,
				undefined,
				PLATFORMS,
			);
			return {
				observed,
				paths: (peer.getCallHistory()?.calls() ?? []).map((call) => call.path),
			};
		});
		expect("success" in asked.observed).toBe(true);
		expect(asked.paths).not.toEqual([]);
	} finally {
		scratch.dispose();
	}
});

/** The review's view of an app whose head runs on `head`, published from a
 *  reference that ran on both platforms, over the reading's data. Only the
 *  head, the reference and the data are read by the step under test. */
function reviewOf(
	data: Awaited<ReturnType<typeof villagesReading>>["data"],
	head: Platform | undefined,
) {
	const settings = (runsOnlyOn: Platform | undefined) => ({
		appSettings: runsOnlyOn === undefined ? {} : { runsOnlyOn },
	});
	return {
		head: { doc: settings(head) },
		reference: { doc: settings(undefined) },
		data,
	} as unknown as FetchedHqChanges;
}

it("judges the review of HQ changes for an app that runs only on Android without an index Web Apps would need", async () => {
	const { data, draft } = await villagesReading();
	using scratch = new DisposableStack();
	const judged = await withHttpPeer(async (peer) => {
		const answer = await judgeLookupChoicesNow(
			CREDS,
			reviewOf(data, "android"),
			{ kind: "read", draft } as Parameters<typeof judgeLookupChoicesNow>[2],
			scratch,
		);
		expect(peer.getCallHistory()?.calls() ?? []).toEqual([]);
		return answer;
	});
	if (judged.kind !== "judged") throw new Error(JSON.stringify(judged));
	expect(judged.data.choicePlatforms).toEqual(["android"]);
	const offered = judged.lookupChoices.declarations();
	expect(
		offered.kind === "choices"
			? offered.choices.map((choice) => choice.runsOnlyOn)
			: offered,
	).toEqual(["android"]);
	expect(judged.lookupChoices.findings).toEqual([]);
});

it("answers the review of HQ changes with the failed read, not Nova's invariant, where the head runs on both platforms", async () => {
	const { data, draft } = await villagesReading();
	using scratch = new DisposableStack();
	const judged = await withHttpPeer(async (peer) => {
		// The peer answers no index read, so the read Web Apps needs fails.
		const answer = await judgeLookupChoicesNow(
			CREDS,
			reviewOf(data, undefined),
			{ kind: "read", draft } as Parameters<typeof judgeLookupChoicesNow>[2],
			scratch,
		);
		expect(peer.getCallHistory()?.calls() ?? []).not.toEqual([]);
		return answer;
	});
	// The read CommCare HQ never answered, never the stop for worker data
	// or the unusable index the same answer kind could carry.
	expect(judged).toEqual({
		kind: "answer",
		review: {
			kind: "stop",
			finding: {
				code: "hq-unavailable",
				standing: "stop",
				place: { kind: "app" },
				subject: null,
				detail: {},
			},
		},
	});
});
