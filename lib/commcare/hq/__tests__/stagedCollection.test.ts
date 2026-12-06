import { describe, expect, it, vi } from "vitest";
import { withHttpPeer } from "@/__tests__/helpers/httpPeer";
import {
	captureWorkbookOwnerDirectories,
	resolvePagedWorkbookOwners,
	verifyWorkbookOwnerName,
} from "../lookupOwners";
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
					expect(result).toMatchObject(
						moved
							? HQ_LIST_MOVED
							: { totalCount: 2, digest: expect.any(String) },
					);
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
			).resolves.toMatchObject({ totalCount: 2, digest: expect.any(String) });
		});
		expect(staged).toEqual(["First", "Second"]);
	});
});

it("refuses names that refer to different HQ groups after the download review opened", async () => {
	const credentials = {
		server: "india",
		username: "builder@example.invalid",
		apiKey: "test",
	} as const;
	const directoryOptions = {
		cancel: new AbortController().signal,
		async authorizePage() {},
	};
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		for (const resource of [
			"domain_usernames/v1/?limit=1000",
			"location/v2/?limit=100",
		]) {
			api.intercept({ path: `/a/clinic/api/${resource}` }).reply(200, {
				meta: { total_count: 0, next: null },
				objects: [],
			});
		}
		for (const names of [
			["Red", "Blue"],
			["Blue", "Red"],
		]) {
			api.intercept({ path: path.replace("limit=1", "limit=100") }).reply(200, {
				meta: { total_count: 2, next: null },
				objects: [
					{ id: "owner-1", name: names[0] },
					{ id: "owner-2", name: names[1] },
				],
			});
		}
		const snapshot = "f10dbf8a-f006-4ef2-9441-82f233385f5a";
		const stage = vi.fn(async () => {});
		const directories = await captureWorkbookOwnerDirectories(
			credentials,
			"clinic",
			(value) => value,
			{ ...directoryOptions, snapshot, stage },
		);
		expect(directories.group).toBe(snapshot);
		expect(stage).toHaveBeenCalledWith("group", [
			{ id: "owner-1", name: "Red", revision: null },
			{ id: "owner-2", name: "Blue", revision: null },
		]);
		await expect(
			resolvePagedWorkbookOwners(credentials, "clinic", {
				...directoryOptions,
				directories,
				projectName: (value) => value,
				async hasNames(kind) {
					return kind === "group";
				},
				async matchesReview(kind, reference) {
					expect([kind, reference]).toEqual(["group", snapshot]);
					return false;
				},
				async bindNames(_kind, rows) {
					expect(rows).toEqual([
						{ id: "owner-1", name: "Blue", revision: null },
						{ id: "owner-2", name: "Red", revision: null },
					]);
				},
			}),
		).rejects.toThrow("names changed during this workbook review");
	});
});

it("checks the authoritative owner when indexed names still match the start of review", async () => {
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		api.intercept({ path: "/a/clinic/api/group/v1/owner-1/" }).reply(200, {
			id: "owner-1",
			name: "Blue",
			domain: "clinic",
		});
		await expect(
			verifyWorkbookOwnerName(
				{
					server: "india",
					username: "builder@example.invalid",
					apiKey: "test",
				},
				"clinic",
				"group",
				{ id: "owner-1", name: "Red", revision: null },
				(value) => value,
				{ cancel: new AbortController().signal, async authorizePage() {} },
			),
		).rejects.toThrow("differs from its current name");
	});
});

it("checks authorization again when HQ asks the directory request to retry", async () => {
	let calls = 0;
	await withHttpPeer(async (peer) => {
		const api = peer.get("https://india.commcarehq.org");
		api
			.intercept({ path })
			.reply(429, "Try again", { headers: { "Retry-After": "0" } });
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
						if (++calls > 1) throw new Error("Review expired");
					},
				},
				async () => {
					throw new Error("Stage must wait for a complete response");
				},
			),
		).rejects.toThrow("Review expired");
		expect(peer.getCallHistory()?.calls()).toHaveLength(1);
	});
});
