import { describe, expect, it } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import { MemoryMeter, runInLease } from "../memoryMeter";
import {
	HQ_LIST_MOVED,
	type HqCollectionSpec,
	stageHqCollection,
} from "../readCollection";

const path = "/a/clinic/api/group/v1/?limit=1";
const spec: HqCollectionSpec<string> = {
	firstUrl: path,
	label: "lookup owner directory",
	maxPages: 2,
	maxRows: 2,
	maxBytes: 100 * 1024,
	maxPageBytes: 50 * 1024,
	row: (raw) => (typeof raw === "string" ? raw : null),
	identity: (row) => row[0],
};

describe("stage a directory before confirming its entire native listing", () => {
	it.each([false, true])(
		"keeps page memory bounded and detects a moved second pass (%s)",
		async (moved) => {
			const meter = new MemoryMeter({ heap: 60 * 1024, external: 8 * 1024 });
			const ordinary = meter.open();
			const lease = meter.open();
			const row = "A".repeat(24 * 1024);
			const next = "B".repeat(24 * 1024);
			const staged: string[] = [];
			try {
				await withHttpPeer(async (peer) => {
					const api = peer.get("https://india.commcarehq.org");
					for (const last of [next, moved ? "Changed" : next]) {
						api.intercept({ path }).reply(200, {
							meta: {
								total_count: 2,
								offset: 0,
								next: "the client builds its own offset",
							},
							objects: [row],
						});
						api.intercept({ path: `${path}&offset=1` }).reply(200, {
							meta: { total_count: 2, offset: 1, next: null },
							objects: [last],
						});
					}
					const result = await runInLease(lease, () =>
						stageHqCollection(
							{
								server: "india",
								username: "builder@example.invalid",
								apiKey: "test",
							},
							spec,
							async (rows) => {
								expect(rows).toHaveLength(1);
								staged.push(rows[0][0]);
							},
						),
					);
					expect(result).toEqual(moved ? HQ_LIST_MOVED : { totalCount: 2 });
				});
				expect(staged).toEqual(["A", "B"]);
				expect(lease.held()).toEqual({ heap: 0, external: 0 });
			} finally {
				lease.end();
				ordinary.end();
			}
		},
	);
	it("stops before the comparison request when the review ends", async () => {
		const staged: string[] = [];
		await withHttpPeer(async (peer) => {
			const api = peer.get("https://india.commcarehq.org");
			api.intercept({ path }).reply(200, {
				meta: { total_count: 2, offset: 0, next: "more" },
				objects: ["First"],
			});
			api.intercept({ path: `${path}&offset=1` }).reply(200, {
				meta: { total_count: 2, offset: 1, next: null },
				objects: ["Second"],
			});
			await expect(
				stageHqCollection(
					{
						server: "india",
						username: "builder@example.invalid",
						apiKey: "test",
					},
					{
						...spec,
						async authorizePage() {
							if (staged.length === 2) throw new Error("Review ended");
						},
					},
					async (rows) => {
						staged.push(...rows);
					},
				),
			).rejects.toThrow("Review ended");
			expect(peer.getCallHistory()?.calls()).toHaveLength(2);
		});
		expect(staged).toEqual(["First", "Second"]);
	});
	it("reduces a page that cannot fit without changing the ordered comparison", async () => {
		const large = "/a/clinic/api/group/v1/?limit=2";
		const staged: string[] = [];
		await withHttpPeer(async (peer) => {
			const api = peer.get("https://india.commcarehq.org");
			api.intercept({ path: large }).reply(200, "x".repeat(2048)).times(2);
			api
				.intercept({ path })
				.reply(200, {
					meta: { total_count: 2, offset: 0, next: "more" },
					objects: ["First"],
				})
				.times(2);
			api
				.intercept({ path: `${path}&offset=1` })
				.reply(200, {
					meta: { total_count: 2, offset: 1, next: null },
					objects: ["Second"],
				})
				.times(2);
			await expect(
				stageHqCollection(
					{
						server: "india",
						username: "builder@example.invalid",
						apiKey: "test",
					},
					{
						...spec,
						firstUrl: large,
						maxPageBytes: 1024,
						halvePageOnSizeRefusal: true,
					},
					async (rows) => {
						staged.push(...rows);
					},
				),
			).resolves.toEqual({ totalCount: 2 });
		});
		expect(staged).toEqual(["First", "Second"]);
	});
});
