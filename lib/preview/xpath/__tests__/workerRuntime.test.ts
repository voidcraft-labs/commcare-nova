import { afterEach, describe, expect, it, vi } from "vitest";
import { webAppsDevice } from "../../engine/__tests__/fixtures/previewDevices";
import { workerFailureError } from "../../engine/dataRefusal";
import { previewSessionValues } from "../../engine/identity";
import {
	caseDatabaseXPathInstance,
	commcareSessionXPathInstance,
	searchInputXPathInstance,
} from "../../engine/xpathInstances";
import { createInProcessXPathWorkerFactory } from "../inProcessWorkerClient";
import { XPathDate } from "../types";
import { XPathRuntime } from "../workerClient";
import {
	deserializeXPathWorkerValue,
	serializeXPathWorkerValue,
	snapshotXPathWorkerInstance,
	snapshotXPathWorkerInstances,
} from "../workerProjection";
import {
	type SerializedXPathValue,
	XPATH_WORKER_BUILD_ID,
	XPATH_WORKER_PROTOCOL_VERSION,
	type XPathRuntimeRequest,
	type XPathWorkerInstanceSnapshot,
	type XPathWorkerNodeSnapshot,
	type XPathWorkerRequest,
	type XPathWorkerResponse,
} from "../workerProtocol";
import {
	asyncXPathWorkerFunctions,
	createXPathWorkerDispatcher,
	xpathRequiresAsyncWorker,
} from "../workerRuntime";

const runtimes: XPathRuntime[] = [];
function ownedRuntime(options: ConstructorParameters<typeof XPathRuntime>[0]) {
	const runtime = new XPathRuntime(options);
	runtimes.push(runtime);
	return runtime;
}
afterEach(() => {
	for (const runtime of runtimes.splice(0)) runtime.dispose();
	if (vi.isFakeTimers()) expect(vi.getTimerCount()).toBe(0);
	vi.useRealTimers();
});

function node(
	name: string,
	path: string,
	value: SerializedXPathValue = "",
	children: readonly XPathWorkerNodeSnapshot[] = [],
): XPathWorkerNodeSnapshot {
	return {
		name,
		path,
		kind: "element",
		multiplicity: 0,
		value,
		relevant: true,
		children,
		attributes: [],
	};
}

function mainInstance(): XPathWorkerInstanceSnapshot {
	return {
		id: null,
		root: node("", "/", "", [
			node("data", "/data", "", [node("age", "/data/age", "41")]),
		]),
	};
}

function request(
	overrides: Partial<XPathRuntimeRequest> = {},
): XPathRuntimeRequest {
	return {
		dayNumberEpoch: "device-zone",
		entryKey: "entry-a",
		revision: 1,
		profile: "form",
		source: "/data/age + 1",
		instances: { main: mainInstance(), contextPath: "/data/age" },
		...overrides,
	};
}

describe("XPath worker runtime", () => {
	it("refuses a host speaking the previous protocol", () => {
		const responses: XPathWorkerResponse[] = [];
		const dispatcher = createXPathWorkerDispatcher({
			postMessage: (response) => responses.push(response),
		});
		dispatcher.handleMessage({
			...request(),
			protocolVersion: XPATH_WORKER_PROTOCOL_VERSION - 1,
			buildId: XPATH_WORKER_BUILD_ID,
			operation: "evaluate",
			requestId: 1,
		} as unknown as XPathWorkerRequest);
		expect(responses).toMatchObject([
			{ ok: false, requestId: 1, error: { code: "protocol-mismatch" } },
		]);
		dispatcher.retire();
	});

	it("carries a date's calendar day and instant exactly, in both directions", async () => {
		const originalTimeZone = process.env.TZ;
		try {
			// Built in Kiritimati, 05:45Z on 11 March is the local 11 March.
			process.env.TZ = "Pacific/Kiritimati";
			const instant = Date.parse("2026-03-10T15:45:00.000Z");
			const sent = serializeXPathWorkerValue(XPathDate.fromInstant(instant));
			expect(sent).toEqual({
				kind: "date",
				calendarDays: 20523,
				timeMilliseconds: instant,
			});
			// The receiver keeps the sent day rather than re-reading it.
			process.env.TZ = "UTC";
			const received = deserializeXPathWorkerValue(sent);
			expect(received).toBeInstanceOf(XPathDate);
			expect((received as XPathDate).calendarDays).toBe(20523);
			expect((received as XPathDate).timeMilliseconds).toBe(instant);

			const runtime = ownedRuntime({
				workerFactory: createInProcessXPathWorkerFactory(),
			});
			const main: XPathWorkerInstanceSnapshot = {
				id: null,
				root: node("", "/", "", [
					node("data", "/data", "", [node("dt", "/data/dt", sent)]),
				]),
			};
			const evaluated = await runtime.request(
				request({
					source: "date(/data/dt)",
					instances: { main, contextPath: "/data/dt" },
				}),
			);
			expect(evaluated).toMatchObject({
				ok: true,
				value: { kind: "date", calendarDays: 20523, timeMilliseconds: null },
			});
		} finally {
			if (originalTimeZone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimeZone;
		}
	});

	it("carries a date past JavaScript's Date range back from the worker", async () => {
		// Core accepts any int day number; Preview's day arithmetic is integral,
		// so the worker's reply names the day rather than throwing at the seam.
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const reply = await runtime.request(request({ source: "date(200000000)" }));
		expect(reply).toMatchObject({
			ok: true,
			value: { kind: "date", timeMilliseconds: null },
		});
		const value = reply.ok ? deserializeXPathWorkerValue(reply.value) : null;
		expect(value).toBeInstanceOf(XPathDate);
		expect((value as XPathDate).coreDaysUnder("device-zone")).toBe(200_000_000);
	});

	it("detects async functions from the parsed AST without substring guesses", () => {
		expect(
			asyncXPathWorkerFunctions(
				"if(regex('abc', 'b'), sleep(10, replace('a', 'a', 'x')), encrypt-string('a', 'b', 'AES'))",
			),
		).toEqual(new Set(["regex", "sleep", "replace", "encrypt-string"]));
		expect(xpathRequiresAsyncWorker("'sleep(10, value)'")).toBe(false);
	});

	it("evaluates Java Pattern only through the worker path", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});

		await expect(
			runtime.request(request({ source: "regex('cocotero', 'te')" })),
		).resolves.toMatchObject({ ok: true, value: true });
		await expect(
			runtime.request(
				request({ source: String.raw`replace('a1', '\d', '$1')` }),
			),
		).resolves.toMatchObject({ ok: true, value: "a$1" });
		runtime.dispose();
	});

	it("evaluates a structured-clone instance through the in-process adapter", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});

		await expect(runtime.request(request())).resolves.toEqual({
			ok: true,
			entryKey: "entry-a",
			revision: 1,
			profile: "form",
			value: 42,
		});
		await expect(
			runtime.request(request({ source: "count(/data/age)" })),
		).resolves.toMatchObject({ ok: true, value: 1 });
		runtime.dispose();
	});

	it("preserves dynamic casedb child schemas through structured clone", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const casedb = caseDatabaseXPathInstance({
			rows: [
				{
					case_id: "case-1",
					app_id: "app",
					case_type: "patient",
					owner_id: "worker",
					status: "open",
					opened_on: new Date("2026-08-01T00:00:00.000Z"),
					modified_on: new Date("2026-08-02T00:00:00.000Z"),
					closed_on: null,
					case_name: "Case",
					external_id: null,
					parent_case_id: null,
					properties: {},
				},
			],
			indices: [
				{
					case_id: "case-1",
					ancestor_id: "parent-1",
					identifier: "parent",
					relationship: "child",
					depth: 1,
					target_case_type: "household",
				},
			],
		});

		await expect(
			runtime.request(
				request({
					source:
						"count(instance('casedb')/casedb/case[@case_id='case-1']/not_yet_written)",
					instances: {
						main: mainInstance(),
						secondary: [snapshotXPathWorkerInstance(casedb)],
						contextPath: "/data/age",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 0 });
		await expect(
			runtime.request(
				request({
					source:
						"count(instance('casedb')/casedb/case[@case_id='case-1']/index/not_yet_written) + count(instance('casedb')/casedb/case[@case_id='case-1']/index/not_yet_written/@case_type) + count(instance('casedb')/casedb/case[@case_id='case-1']/index/not_yet_written/@relationship)",
					instances: {
						main: mainInstance(),
						secondary: [snapshotXPathWorkerInstance(casedb)],
						contextPath: "/data/age",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 0 });
		runtime.dispose();
	});

	it("keeps Search answer aliases on one tree across the worker boundary", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const canonical = "search-input:results";
		const answers = searchInputXPathInstance(
			new Map([
				["b", ""],
				["a", "A"],
			]),
			canonical,
		);
		const secondary = snapshotXPathWorkerInstances(
			new Map([
				[canonical, answers],
				["search-input", answers],
			]),
		);
		await expect(
			runtime.request(
				request({
					profile: "search",
					source:
						"count(instance('search-input')/input/field[count(instance('search-input:results')/input/field) = 1])",
					instances: { secondary, contextPath: "" },
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 2 });
	});

	it("evaluates a case read over the casedb and session it was sent, with no hashtag values", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const casedb = caseDatabaseXPathInstance({
			rows: [
				{
					case_id: "case-1",
					app_id: "app",
					case_type: "patient",
					owner_id: "worker",
					status: "open",
					opened_on: new Date("2026-08-01T00:00:00.000Z"),
					modified_on: new Date("2026-08-02T00:00:00.000Z"),
					closed_on: null,
					case_name: "Case",
					external_id: null,
					parent_case_id: null,
					properties: { status_text: "open" },
				},
			],
			indices: [],
		});
		// The Preview print of a form's case read: the casedb walk keyed on the
		// entry's session datum.
		const caseRead =
			"instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/case_id]/status_text";
		const instances = {
			main: mainInstance(),
			secondary: [
				snapshotXPathWorkerInstance(casedb),
				snapshotXPathWorkerInstance(
					commcareSessionXPathInstance(
						previewSessionValues(null, webAppsDevice()),
						{
							case_id: "case-1",
						},
					),
				),
			],
			contextPath: "/data/age",
		};

		await expect(
			runtime.request(request({ source: caseRead, instances })),
		).resolves.toMatchObject({ ok: true, value: "open" });
		await expect(
			runtime.request(request({ source: `count(${caseRead})`, instances })),
		).resolves.toMatchObject({ ok: true, value: 1 });
		runtime.dispose();
	});

	function patient(caseId: string) {
		return {
			case_id: caseId,
			app_id: "app",
			case_type: "patient",
			owner_id: "worker",
			status: "open",
			opened_on: new Date("2026-08-01T00:00:00.000Z"),
			modified_on: new Date("2026-08-02T00:00:00.000Z"),
			closed_on: null,
			case_name: "Known case",
			external_id: null,
			parent_case_id: null,
			properties: {},
		};
	}

	it("rechecks an earlier argument after a Search fallback reads a missing case property", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const cases = caseDatabaseXPathInstance({
			rows: [patient("first")],
			indices: [],
		});
		const flag = "instance('casedb')/casedb/case/flag";
		const read = `string(${flag})`;
		for (const later of [read, `if(true(), ${read}, sleep(-1, 'unused'))`])
			await expect(
				runtime.request(
					request({
						profile: "search",
						source: `coalesce(count(${flag}), ${later})`,
						instances: {
							secondary: [snapshotXPathWorkerInstance(cases)],
							contextPath: "",
						},
					}),
				),
			).resolves.toMatchObject({ ok: true, value: 1 });
	});

	it("reports the Search limit through the worker without charging separate candidates together", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const cases = caseDatabaseXPathInstance({
			rows: [patient("first"), patient("second")],
			indices: [],
		});
		const run = (depth: number) => {
			let value = "count(instance('casedb')/casedb/case[random() >= 0])";
			for (let i = 0; i < depth; i++) value = `coalesce('', ${value})`;
			return runtime.request(
				request({
					profile: "search",
					source: value,
					instances: {
						secondary: [snapshotXPathWorkerInstance(cases)],
						contextPath: "",
					},
					observeVolatile: true,
				}),
			);
		};
		const allowed = await run(6);
		expect(allowed).toMatchObject({ ok: true, value: 2 });
		expect(allowed.observations).toHaveLength(128);
		const stopped = await run(7);
		if (stopped.ok) throw new Error("Expected the Search check to stop.");
		expect(workerFailureError(stopped)).toMatchObject({
			reason: { kind: "search-replay-limit" },
		});
	});

	it("returns only newly read blanks beside an ambiguous warning's diagnostic", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const casedb = caseDatabaseXPathInstance({
			rows: [patient("first"), patient("second")],
			indices: [],
		});
		const instances = { worldKey: "warning", contextPath: "/data/age" };
		const cases = "instance('casedb')/casedb/case[@case_type='patient']";
		const source = `string(${cases}[flag != 'yes']/@case_id)`;
		const result = await runtime.request(
			request({
				source,
				instances: {
					...instances,
					initializeWorld: true,
					main: mainInstance(),
					secondary: [snapshotXPathWorkerInstance(casedb)],
				},
			}),
		);
		const failure = {
			ok: false,
			error: {
				code: "evaluation-failed",
				reason: { phase: "evaluation", kind: "nodeset-cardinality" },
				operation: "evaluate",
				entryKey: "entry-a",
				revision: 1,
				profile: "form",
			},
		};
		expect(result).toEqual({
			...failure,
			newCaseBlanks: [
				[0, "flag"],
				[1, "flag"],
			],
		});
		await expect(
			runtime.request(request({ source, instances })),
		).resolves.toEqual(failure);
		await expect(
			runtime.request(request({ source: `count(${cases}/flag)`, instances })),
		).resolves.toMatchObject({ ok: true, value: 2 });
	});

	it("only refuses an invalid opening date when evaluation reaches that case", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const casedb = caseDatabaseXPathInstance({
			rows: [
				patient("valid"),
				{
					...patient("invalid"),
					opened_on: null,
					deviceInvalidOpenedOn: true,
				},
			],
			indices: [],
		});
		const instances = {
			main: mainInstance(),
			secondary: [snapshotXPathWorkerInstance(casedb)],
			contextPath: "/data/age",
		};
		const cases = "instance('casedb')/casedb/case";
		await expect(
			runtime.request(
				request({
					source: `${cases}[@case_id='valid']/case_name`,
					instances,
				}),
			),
		).resolves.toMatchObject({ ok: true, value: "Known case" });
		await expect(
			runtime.request(
				request({
					source: `${cases}[@case_id='invalid']/case_name`,
					instances,
				}),
			),
		).resolves.toMatchObject({
			ok: false,
			refusal: { kind: "invalid-case-opened-date" },
		});
	});

	it("contextualizes async absolute paths to the active repeat", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const first = {
			...node("items", "/data/items[0]", "", [
				node("value", "/data/items[0]/value", "a"),
			]),
			multiplicity: 0,
		};
		const second = {
			...node("items", "/data/items[1]", "", [
				node("value", "/data/items[1]/value", "b"),
			]),
			multiplicity: 1,
		};

		await expect(
			runtime.request(
				request({
					source: "sleep(0, /data/items/value)",
					instances: {
						main: {
							id: null,
							root: node("", "/", "", [
								node("data", "/data", "", [first, second]),
							]),
						},
						contextPath: "/data/items[1]/value",
						contextNode: {
							instanceId: null,
							path: "/data/items[1]/value",
						},
						originalContextNode: {
							instanceId: null,
							path: "/data/items[1]/value",
						},
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: "b" });
		runtime.dispose();
	});

	it("contextualizes a deeper async repeat after an earlier predicate", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const line = (
			orderIndex: number,
			lineIndex: number,
			value: string,
		): XPathWorkerNodeSnapshot => ({
			...node("lines", `/data/orders[${orderIndex}]/lines[${lineIndex}]`, "", [
				node(
					"value",
					`/data/orders[${orderIndex}]/lines[${lineIndex}]/value`,
					value,
				),
			]),
			multiplicity: lineIndex,
		});
		const order = (
			orderIndex: number,
			values: readonly string[],
		): XPathWorkerNodeSnapshot => ({
			...node(
				"orders",
				`/data/orders[${orderIndex}]`,
				"",
				values.map((value, lineIndex) => line(orderIndex, lineIndex, value)),
			),
			multiplicity: orderIndex,
		});

		await expect(
			runtime.request(
				request({
					source: "sleep(0, /data/orders[1]/lines/value)",
					instances: {
						main: {
							id: null,
							root: node("", "/", "", [
								node("data", "/data", "", [
									order(0, ["first", "wanted"]),
									order(1, ["other", "also-other"]),
								]),
							]),
						},
						contextPath: "/data/orders[0]/lines[1]/value",
						contextNode: {
							instanceId: null,
							path: "/data/orders[0]/lines[1]/value",
						},
						originalContextNode: {
							instanceId: null,
							path: "/data/orders[0]/lines[1]/value",
						},
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: "wanted" });
		runtime.dispose();
	});

	it("reuses one worker world and applies only later value deltas", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		await expect(
			runtime.request(
				request({
					source: "/data/age",
					instances: {
						worldKey: "world-1",
						initializeWorld: true,
						main: mainInstance(),
						contextPath: "/data/age",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: "41" });

		await expect(
			runtime.request(
				request({
					source: "/data/age + 1",
					instances: {
						worldKey: "world-1",
						initializeWorld: false,
						pathValues: [{ path: "/data/age", value: "43" }],
						contextPath: "/data/age",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 44 });
		await expect(
			runtime.request(
				request({
					source: "boolean(/data/age)",
					instances: {
						worldKey: "world-1",
						initializeWorld: false,
						pathValues: [{ path: "/data/age", value: 0 }],
						contextPath: "/data/age",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: false });
		runtime.dispose();
	});

	it("applies effective relevance deltas to a cached worker world", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const groupedMain: XPathWorkerInstanceSnapshot = {
			id: null,
			root: node("", "/", "", [
				node("data", "/data", "", [
					node("group", "/data/group", "", [
						node("answer", "/data/group/answer", "kept"),
					]),
				]),
			]),
		};
		await expect(
			runtime.request(
				request({
					source: "count(/data/group/answer)",
					instances: {
						worldKey: "relevance-world",
						initializeWorld: true,
						main: groupedMain,
						contextPath: "/data/group/answer",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 1 });

		await expect(
			runtime.request(
				request({
					source: "count(/data/group/answer)",
					instances: {
						worldKey: "relevance-world",
						initializeWorld: false,
						pathRelevance: [
							{ path: "/data/group", relevant: false },
							{ path: "/data/group/answer", relevant: false },
						],
						contextPath: "/data/group/answer",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: 0 });
		runtime.dispose();
	});

	it("evaluates async functions through the worker-owned tools", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});

		await expect(
			runtime.request(request({ source: "sleep(0, 'now-runnable')" })),
		).resolves.toEqual({
			ok: true,
			entryKey: "entry-a",
			revision: 1,
			profile: "form",
			value: "now-runnable",
		});
		runtime.dispose();
	});

	it("returns structural nodeset values without cloning nodes back", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		const items = node("items", "/data/items", "", [
			node("item", "/data/items/item", "a"),
			node("item", "/data/items/item[1]", "b"),
		]);
		await expect(
			runtime.request(
				request({
					source: "/data/items/item",
					resultMode: "nodeset-values-or-scalar",
					instances: {
						main: {
							id: null,
							root: node("", "/", "", [node("data", "/data", "", [items])]),
						},
						contextPath: "/data/items",
					},
				}),
			),
		).resolves.toMatchObject({
			ok: true,
			value: "",
			nodesetValues: ["a", "b"],
		});
		runtime.dispose();
	});

	it("preserves the active locale through worker evaluation", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});

		await expect(
			runtime.request(
				request({
					source:
						"sleep(0, format-date-for-calendar('2017-07-15', 'ethiopian'))",
					instances: {
						main: mainInstance(),
						contextPath: "/data/age",
						locale: "amh",
					},
				}),
			),
		).resolves.toMatchObject({ ok: true, value: "8 ሐምሌ 2009" });
		runtime.dispose();
	});

	it("runs delay in the worker owner and cancels it without leaking a timer", async () => {
		vi.useFakeTimers();
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(
				async (_request, tools) => {
					await tools.delay(60_000);
					return "late";
				},
			),
		});
		const cancellation = new AbortController();
		const result = runtime.request(request(), { signal: cancellation.signal });
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(1);

		cancellation.abort();
		await expect(result).resolves.toEqual({
			ok: false,
			error: {
				code: "cancelled",
				operation: "evaluate",
				entryKey: "entry-a",
				revision: 1,
				profile: "form",
			},
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(vi.getTimerCount()).toBe(0);
		runtime.dispose();
	});

	it("lets JavaRosa sleep outlive the CPU watchdog", async () => {
		vi.useFakeTimers();
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
			requestTimeoutMilliseconds: 25,
		});
		const result = runtime.request(
			request({ source: "sleep(100, 'after-yield')" }),
		);
		await vi.advanceTimersByTimeAsync(0);
		// The sleep timer remains; the host watchdog is paused.
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(100);

		await expect(result).resolves.toMatchObject({
			ok: true,
			value: "after-yield",
		});
		expect(vi.getTimerCount()).toBe(0);
		runtime.dispose();
	});

	it("redacts source, values, and paths from evaluation failures", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(() => {
				throw new Error("secret-expression secret-value /secret/path case-id");
			}),
		});
		const result = await runtime.request(
			request({
				source: "secret-expression",
				instances: {
					contextPath: "/secret/path",
					pathValues: [{ path: "/secret/path", value: "secret-value" }],
				},
			}),
		);

		expect(result).toEqual({
			ok: false,
			error: {
				code: "evaluation-failed",
				operation: "evaluate",
				entryKey: "entry-a",
				revision: 1,
				profile: "form",
			},
		});
		const exposed = JSON.stringify(result);
		expect(exposed).not.toContain("secret-expression");
		expect(exposed).not.toContain("secret-value");
		expect(exposed).not.toContain("/secret/path");
		expect(exposed).not.toContain("case-id");
		runtime.dispose();
	});

	it("reports only a bounded phase and category for evaluator failures", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});

		await expect(
			runtime.request(request({ source: "/data/not_in_the_instance" })),
		).resolves.toMatchObject({
			ok: false,
			error: {
				code: "evaluation-failed",
				reason: { phase: "evaluation", kind: "invalid-path" },
			},
		});
		await expect(
			runtime.request(request({ source: "/data/not_in_the_instance" })),
		).resolves.not.toHaveProperty("refusal");
		runtime.dispose();
	});

	it("names the empty instance a refused read missed beside, never inside, the diagnostics", async () => {
		const runtime = ownedRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		});
		// A table with no rows, as a device holds it: its list element and no
		// row template, so a value read below it reaches nothing.
		const districts: XPathWorkerInstanceSnapshot = {
			id: "districts",
			root: node("", "/", "", [node("districts_list", "/districts_list")]),
		};
		const result = await runtime.request(
			request({
				source:
					"instance('districts')/districts_list/districts[code = 'n']/name",
				instances: {
					main: mainInstance(),
					secondary: [districts],
					contextPath: "/data/age",
				},
			}),
		);
		expect(result).toMatchObject({
			ok: false,
			error: {
				code: "evaluation-failed",
				reason: { phase: "evaluation", kind: "invalid-path" },
			},
			refusal: { instanceId: "districts" },
		});
		expect(JSON.stringify(result.ok ? null : result.error)).not.toContain(
			"districts",
		);
		runtime.dispose();
	});
});
