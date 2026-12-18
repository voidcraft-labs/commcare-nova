import { afterEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig } from "@/lib/__tests__/docHelpers";
import {
	promptLookupContext,
	promptLookupRows,
	searchPromptWorkerPlaceFixture,
	WORKER_PLACE_SEARCH_MENUS,
} from "@/lib/commcare/__tests__/searchPromptFixture";
import type { SearchInputDef } from "@/lib/domain";
import {
	hiddenSearchInputDef,
	joinMultiSelectSearchAnswer,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	dateLiteral,
	eq,
	literal,
	now,
	sessionContext,
	sessionUser,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import { webAppsDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { previewDataRefusalOf, readPreviewScreen } from "../dataRefusal";
import {
	type PreviewSearchSessionValues,
	previewAsMe,
	previewSessionValues,
} from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import * as runtimeBindings from "../runtimeBindings";
import { resolveSearchHiddenValues } from "../searchExpressionEvaluation";
import {
	applySearchAddressMessage,
	buildSearchRunState,
	changeSearchRunDraft,
	clearSearchRun,
	openSearchRunState,
	reconcileSearchRunState,
	refreshSearchChoices,
	restoreSearchRun,
	searchScreenOpeningCovered,
	untouchedSearchAnswers,
	webSearchOpeningState,
	withHiddenValues,
} from "../searchRunState";

const INPUT = testUuid("00000000-0000-4000-8000-000000000201");
const HIDDEN = testUuid("00000000-0000-4000-8000-000000000202");
const SESSION = previewSessionValues(
	previewAsMe({
		id: "worker-1",
		name: "Worker One",
		email: "worker@example.org",
	}),
	webAppsDevice(),
);
const input = (value: string) =>
	simpleSearchInputDef(INPUT, "name", "Name", "text", "case_name", {
		default: term(literal(value)),
	});
const searchedBy = hiddenSearchInputDef(
	HIDDEN,
	"searched_by",
	"Searched by",
	term(sessionContext("username")),
);
const initial = (value = "Alice", scope = "module-a") =>
	buildSearchRunState(
		scope,
		[input(value), searchedBy],
		SESSION,
		runEnvironment([input(value), searchedBy]),
	);
const answers = (name: string) => new Map([["name", name]]);
afterEach(() => vi.useRealTimers());

it.each([
	["#,#north", "north"],
	["north#,#", "north"],
	["#,#", undefined],
	["north#,#south", undefined],
])(
	"opens a Web Apps prompt whose default is %s and preserves an actual later keystroke",
	(raw, expected) => {
		if (raw === undefined) throw new Error("The default is required.");
		const hidden = hiddenSearchInputDef(
			HIDDEN,
			"region",
			"Region",
			term(literal(raw)),
		);
		const fields = [
			{ ...input(raw), hidden: true as const, allowBlank: true as const },
			hidden,
		];
		const manager = openSearchRunState(
			"module-a",
			fields,
			SESSION,
			runEnvironment(fields),
		);
		const widgets = webSearchOpeningState(fields, manager);
		expect(manager.defaults.get("name")).toBe(raw);
		expect(widgets.draft.get("name")).toBe(expected);
		const manual = changeSearchRunDraft(widgets, widgets, widgets.draft, true);
		expect(manual.submittedHidden.get("region")).toBe(expected);
		const automatic = changeSearchRunDraft(
			widgets,
			widgets,
			widgets.defaults,
			true,
			true,
		);
		expect(automatic.submittedHidden.get("region")).toBe(raw);
		const typed = changeSearchRunDraft(
			widgets,
			widgets,
			answers("typed#,#literally"),
			true,
		);
		expect(typed.submitted.get("name")).toBe("typed#,#literally");
	},
);

it("keeps a saved address and empty defaults until Web Apps posts the widgets", () => {
	const fields: SearchInputDef[] = [
		input(""),
		hiddenSearchInputDef(HIDDEN, "region", "Region", term(literal(""))),
		{
			uuid: testUuid("saved-address"),
			kind: "address",
			type: "address",
			name: "village",
			label: "Village",
			savedDefault: "Market street",
		},
	];
	const manager = openSearchRunState(
		"search",
		fields,
		SESSION,
		runEnvironment(fields),
	);
	const widgets = webSearchOpeningState(fields, manager);
	const raw = (state: typeof widgets) =>
		withHiddenValues(state.submitted, state.submittedHidden);
	const direct = changeSearchRunDraft(
		manager,
		manager,
		manager.defaults,
		true,
		true,
	);
	const automatic = changeSearchRunDraft(
		widgets,
		widgets,
		widgets.defaults,
		true,
		true,
	);
	const restored = restoreSearchRun(widgets, widgets, raw(automatic));
	expect(raw(direct)).toEqual(raw(automatic));
	expect(
		runtimeBindings.searchInputInstanceValues(fields, raw(restored), {
			opening: true,
		}),
	).toEqual(
		new Map([
			["name", ""],
			["region", ""],
			["village", "Market street"],
		]),
	);
	const posted = changeSearchRunDraft(widgets, widgets, restored.draft, true);
	expect(
		runtimeBindings.searchInputInstanceValues(fields, raw(posted)),
	).toEqual(new Map());
});

it("carries the hidden address receiver through a pick, an address clear and submission", () => {
	const source = testUuid("home-address");
	const supplier = {
		...hiddenSearchInputDef(
			testUuid("address-region"),
			"region",
			"Region",
			term(literal("Opening value")),
		),
		addressReceiver: {
			kind: "address" as const,
			source,
			parts: ["region" as const],
		},
	};
	const fields = [input("Ada"), supplier, searchedBy];
	const run = webSearchOpeningState(
		fields,
		openSearchRunState("search", fields, SESSION, runEnvironment(fields)),
	);
	const before = run.widgetAnswers(run.draft);
	expect(before.get("region")).toBe("Opening value");
	const picked = applySearchAddressMessage(
		run.draft,
		fields,
		source,
		{ region: "Upper valley" },
		undefined,
		{ searchAddressPicker: true },
	).answers;
	expect(picked.has("searched_by")).toBe(false);
	expect(changeSearchRunDraft(run, run, picked, true).submittedHidden).toEqual(
		new Map([
			["region", "Upper valley"],
			["searched_by", "worker@example.org"],
		]),
	);
	const cleared = applySearchAddressMessage(
		picked,
		fields,
		source,
		null,
		undefined,
		{ searchAddressPicker: true },
	).answers;
	expect(changeSearchRunDraft(run, run, cleared, true).submittedHidden).toEqual(
		new Map([["searched_by", "worker@example.org"]]),
	);
	expect(
		applySearchAddressMessage(
			before,
			fields,
			source,
			{ region: "Upper valley" },
			undefined,
			{ searchAddressPicker: false },
		).answers,
	).toBe(before);
});

it("applies a Web Apps address to the options the worker sees and submits them in display order", () => {
	const picker = testUuid("home-address");
	const table =
		promptLookupContext.kind === "available" &&
		promptLookupContext.definitions[0];
	if (!table) throw new Error("The regions fixture supplies the choices.");
	const receiver = (type: "select" | "multi-select") =>
		simpleSearchInputDef(INPUT, "district", "District", type, "district", {
			addressReceiver: { kind: "address", source: picker, parts: ["region"] },
			options: {
				kind: "lookup",
				tableId: table.id,
				valueColumnId: table.columns[0].id,
				labelColumnId: table.columns[1].id,
			},
		});
	const apply = (
		type: "select" | "multi-select",
		rows: string[][],
		region: string | null,
		previous = "",
	) =>
		applySearchAddressMessage(
			new Map([["district", previous]]),
			[receiver(type)],
			picker,
			region === null ? null : { region },
			new Map([
				[
					INPUT,
					rows.map(([value, label], i) => ({ key: String(i), value, label })),
				],
			]),
			{ searchAddressPicker: true },
		).answers.get("district");
	const shared = [
		receiver("select"),
		{
			...receiver("multi-select"),
			uuid: testUuid("extra-district"),
			name: "extra",
		},
	];
	const choices = (labels: string[]) =>
		labels.map((label, i) => ({ key: String(i), value: String(i), label }));
	const sharedOptions = new Map([
		[INPUT, choices(["Plain", "Upper valley"])],
		[shared[1].uuid, choices(["0", "1"])],
	]);
	const both = applySearchAddressMessage(
		new Map(),
		shared,
		picker,
		{ region: "Upper valley" },
		sharedOptions,
		{ searchAddressPicker: true },
	).answers;
	expect([...both]).toEqual([
		["district", "1"],
		["extra", "1"],
	]);
	const ambiguous = applySearchAddressMessage(
		both,
		shared,
		picker,
		{ region: "Upper valley" },
		new Map([
			[INPUT, choices(["Plain", "Upper valley"])],
			[shared[1].uuid, choices(["Other", "Upper valley"])],
		]),
		{ searchAddressPicker: true },
	).answers;
	expect([...ambiguous]).toEqual([]);
	const separate = shared.map((field, i) => ({
		...field,
		addressReceiver: {
			kind: "address" as const,
			source: picker,
			parts: ["region" as const],
			suffix: i === 0 ? "primary" : "secondary",
		},
	}));
	const independent = applySearchAddressMessage(
		new Map(),
		separate,
		picker,
		{ region: "Upper valley" },
		new Map(
			separate.map((field) => [field.uuid, choices(["Plain", "Upper valley"])]),
		),
		{ searchAddressPicker: true },
	).answers;
	expect([...independent]).toEqual([
		["district", "1"],
		["extra", "1"],
	]);
	const positional = [
		["1", "Upper valley"],
		["0", "Plain"],
	];
	expect(apply("select", positional, "Upper valley")).toBe("1");
	expect(apply("select", positional, null, "1")).toBeUndefined();
	expect(
		apply("select", [["d1", "Upper valley"]], "Upper valley"),
	).toBeUndefined();
	expect(apply("select", [["-1", "Fallback"]], null)).toBe("-1");
	const repeated = [
		["2", "Plain"],
		["shared", "Old label"],
		["2", "Plain"],
		["shared", "Upper valley"],
	];
	expect(apply("multi-select", repeated, "Old label", "2")).toBe("2");
	expect(apply("multi-select", repeated, "Upper valley", "2")).toBe(
		joinMultiSelectSearchAnswer(["2", "shared"]),
	);
	expect(apply("multi-select", repeated, "Plain", "shared")).toBe(
		joinMultiSelectSearchAnswer(["2", "shared"]),
	);
	expect(
		apply(
			"multi-select",
			[...repeated, ["other", "Upper valley"]],
			"Upper valley",
			"2",
		),
	).toBe("2");
	expect(apply("multi-select", repeated, null, "shared")).toBe("shared");
});

describe("search run commands", () => {
	it("refreshes unchanged defaults without reviving the old opening response", () => {
		const opened = initial("");
		const edited = changeSearchRunDraft(
			opened,
			opened,
			new Map(opened.draft),
			false,
		);
		const refreshed = reconcileSearchRunState(edited, initial("Ada"));
		expect(refreshed.draft).toEqual(answers("Ada"));
		expect(untouchedSearchAnswers(refreshed)).toBeUndefined();
		const switched = reconcileSearchRunState(refreshed, initial("", "other"));
		expect(switched.defaults).toEqual(answers(""));
		expect(untouchedSearchAnswers(switched)).toEqual(
			answers("").set("searched_by", "worker@example.org"),
		);
	});

	it("acknowledges an admitted draft by identity while filtering foreign keys", () => {
		const first = initial();
		const submitted = answers("Manual code");
		const accepted = changeSearchRunDraft(first, first, submitted, false);
		expect(accepted.draft).toBe(submitted);
		const scanned = answers("BC-0042");
		const next = changeSearchRunDraft(accepted, first, scanned, false);
		expect(next.draft).toBe(scanned);
		expect(submitted).toEqual(answers("Manual code"));
		const foreign = new Map([...scanned, ["unknown", "untrusted"]]);
		const filtered = changeSearchRunDraft(next, first, foreign, false);
		expect(filtered.draft).toEqual(scanned);
		expect(filtered.draft).not.toBe(foreign);
		expect(foreign.get("unknown")).toBe("untrusted");
	});
	it("keeps the worker’s edited range through a changed default and never restores a removed starting answer", () => {
		const state = (value: string, scope = "search") => {
			const fields = [
				simpleSearchInputDef(
					INPUT,
					"period",
					"Visit dates",
					"date-range",
					"period",
					{ default: term(literal(value)) },
				),
			];
			return buildSearchRunState(
				scope,
				fields,
				SESSION,
				runEnvironment(fields),
			);
		};
		const first = state("an old answer");
		expect(first.draft.get("=starting:period")).toBe("an old answer");
		const picked = new Map([["=from:period", "2024-03-01"]]);
		const edited = changeSearchRunDraft(first, first, picked, false);
		const refreshed = reconcileSearchRunState(
			edited,
			state("2024-05-01 to 2024-06-01"),
		);
		expect(refreshed.draft).toEqual(picked);
		const cleared = clearSearchRun(refreshed, refreshed);
		expect(
			reconcileSearchRunState(cleared, state("another answer")).draft.size,
		).toBe(0);
		const nextMenu = reconcileSearchRunState(
			edited,
			state("2024-03-10", "other menu"),
		);
		expect(nextMenu.draft).toEqual(
			new Map([["=starting:period", "2024-03-10"]]),
		);
		expect(nextMenu.submitted.size).toBe(0);
	});
	it("leaves a retained starting answer and hidden value inactive", () => {
		const fields = [
			{ ...input("Ada"), startingValueInactive: true as const },
			{ ...searchedBy, startingValueInactive: true as const },
		];
		const environment = runEnvironment(fields);
		const state = buildSearchRunState("module-a", fields, SESSION, environment);
		expect(state.draft.get("name")).toBeUndefined();
		expect(resolveSearchHiddenValues(fields, SESSION, environment).size).toBe(
			0,
		);
	});

	it("refreshes untouched defaults, preserves edits and treats clear as intentional until scope changes", () => {
		const first = initial();
		expect(first.draft).toEqual(answers("Alice"));
		expect(first.submitted.size).toBe(0);
		const refreshed = reconcileSearchRunState(first, initial("Alicia"));
		expect(refreshed.draft).toEqual(answers("Alicia"));
		const edited = changeSearchRunDraft(
			refreshed,
			refreshed,
			answers("Amara"),
			false,
		);
		const latest = reconcileSearchRunState(edited, initial("Ada"));
		expect(latest.draft).toEqual(answers("Amara"));
		const cleared = clearSearchRun(latest, latest);
		expect(reconcileSearchRunState(cleared, initial("Anne")).draft.size).toBe(
			0,
		);
		const switched = reconcileSearchRunState(
			cleared,
			initial("Bob", "module-b"),
		);
		expect(switched.draft).toEqual(answers("Bob"));
		expect(switched.hasSubmitted).toBe(false);
	});
	it("records explicit blank submission and clears both worker and hidden answers", () => {
		const desired = initial();
		const submitted = changeSearchRunDraft(desired, desired, new Map(), true);
		expect(submitted.hasSubmitted).toBe(true);
		expect(submitted.submitted.size).toBe(0);
		expect(
			withHiddenValues(submitted.submitted, submitted.submittedHidden),
		).toEqual(new Map([["searched_by", "worker@example.org"]]));
		const cleared = clearSearchRun(submitted, desired);
		expect(cleared.hasSubmitted).toBe(false);
		expect(
			withHiddenValues(cleared.submitted, cleared.submittedHidden).size,
		).toBe(0);
	});
	it("rejects forged hidden answers and restores the values carried by an existing search", () => {
		const desired = initial();
		const forged = new Map([
			["name", "Amara"],
			["searched_by", "forged"],
		]);
		const submitted = changeSearchRunDraft(desired, desired, forged, true);
		expect(submitted.draft).toEqual(answers("Amara"));
		expect(submitted.submittedHidden.get("searched_by")).toBe(
			"worker@example.org",
		);
		const restored = restoreSearchRun(desired, desired, forged);
		expect(restored.draft).toEqual(answers("Amara"));
		expect(restored.submittedHidden.get("searched_by")).toBe("forged");
		expect(restored.hasSubmitted).toBe(true);
	});
	it("drops incompatible answers and ends the submitted phase when the last prompt disappears", () => {
		const desired = initial();
		const submitted = changeSearchRunDraft(
			desired,
			desired,
			answers("Amara"),
			true,
		);
		const changed = buildSearchRunState(
			"module-a",
			[
				simpleSearchInputDef(INPUT, "name", "Date", "date", "date_opened", {
					default: term(dateLiteral("2026-07-16")),
				}),
			],
			SESSION,
			runEnvironment([
				simpleSearchInputDef(INPUT, "name", "Date", "date", "date_opened", {
					default: term(dateLiteral("2026-07-16")),
				}),
			]),
		);
		const reconciled = reconcileSearchRunState(submitted, changed);
		expect(reconciled.draft).toEqual(answers("2026-07-16"));
		expect(reconciled.submitted.size).toBe(0);
		const removed = reconcileSearchRunState(
			submitted,
			buildSearchRunState("module-a", [], SESSION, runEnvironment([])),
		);
		expect(removed.hasSubmitted).toBe(false);
		expect(removed.draft.size).toBe(0);
		expect(removed.submittedHidden.size).toBe(0);
	});
	it("replaces renamed hidden keys in a standing search and removes deleted keys", () => {
		const desired = initial();
		const submitted = changeSearchRunDraft(
			desired,
			desired,
			answers("Amara"),
			true,
		);
		const renamed = buildSearchRunState(
			"module-a",
			[
				input("Alice"),
				hiddenSearchInputDef(
					HIDDEN,
					"run_by",
					"Run by",
					term(sessionContext("username")),
				),
			],
			SESSION,
			runEnvironment([
				input("Alice"),
				hiddenSearchInputDef(
					HIDDEN,
					"run_by",
					"Run by",
					term(sessionContext("username")),
				),
			]),
		);
		const reconciled = reconcileSearchRunState(submitted, renamed);
		expect(
			withHiddenValues(reconciled.submitted, reconciled.submittedHidden),
		).toEqual(
			new Map([
				["name", "Amara"],
				["run_by", "worker@example.org"],
			]),
		);
		expect(
			reconcileSearchRunState(
				reconciled,
				buildSearchRunState(
					"module-a",
					[input("Alice")],
					SESSION,
					runEnvironment([input("Alice")]),
				),
			).submittedHidden.size,
		).toBe(0);
	});
	it("resolves hidden time on each submission while editing leaves the standing search unchanged", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-09-06T12:00:00Z"));
		const desired = buildSearchRunState(
			"module-a",
			[input("Alice"), hiddenSearchInputDef(HIDDEN, "time", "Time", now())],
			SESSION,
			runEnvironment([
				input("Alice"),
				hiddenSearchInputDef(HIDDEN, "time", "Time", now()),
			]),
		);
		const first = changeSearchRunDraft(
			desired,
			desired,
			answers("Alice"),
			true,
		);
		expect(first.submittedHidden.get("time")).toBe("2026-09-06");
		vi.setSystemTime(new Date("2026-09-07T13:45:00Z"));
		const edited = changeSearchRunDraft(first, desired, answers("Ada"), false);
		expect(edited.submittedHidden).toBe(first.submittedHidden);
		expect(
			changeSearchRunDraft(
				edited,
				desired,
				answers("Ada"),
				true,
			).submittedHidden.get("time"),
		).toBe("2026-09-07");
	});
});

/* Core's query manager reads each prompt's starting value, each hidden
 * value, each required condition and the check of each prompt a starting
 * value answers as the Search screen opens, on Web Apps and Android alike
 * (`RemoteQuerySessionManager.java`'s constructor), so a read of a place key
 * a worker assigned nowhere lacks stops the screen there, while a check no
 * starting value answers is not read until the worker answers. */
describe("the Search screen as it opens", () => {
	const PLACED: PreviewSearchSessionValues = {
		...SESSION,
		user: {
			...SESSION.user,
			commcare_location_id: "place-north",
			commcare_location_ids: "place-north",
			commcare_primary_case_sharing_id: "place-north",
		},
	};
	const placedNorth = eq(
		sessionUser("commcare_location_id"),
		literal("place-north"),
	);
	const opened = (
		inputs: readonly SearchInputDef[],
		session: PreviewSearchSessionValues,
	) => {
		const read = readPreviewScreen(() =>
			openSearchRunState("module-a", inputs, session, runEnvironment(inputs)),
		);
		return read.kind === "refused"
			? previewDataRefusalOf(read.refusal)?.reason
			: "opened";
	};
	const refusal = { kind: "empty-instance", instanceId: "commcaresession" };
	const screens: Record<string, readonly SearchInputDef[]> = {
		"a starting value": [
			simpleSearchInputDef(INPUT, "name", "Name", "text", "case_name", {
				default: term(sessionUser("commcare_location_id")),
			}),
		],
		"a hidden value": [
			hiddenSearchInputDef(
				HIDDEN,
				"place",
				"Place",
				term(sessionUser("commcare_location_id")),
			),
		],
		"a required condition": [
			simpleSearchInputDef(INPUT, "name", "Name", "text", "case_name", {
				required: { when: placedNorth, message: "Add a name" },
			}),
		],
		"the check of a prompt its starting value answers": [
			simpleSearchInputDef(INPUT, "name", "Name", "text", "case_name", {
				default: term(literal("Ada")),
				validation: { rule: placedNorth, message: "Search from your place" },
			}),
		],
	};
	for (const [slot, inputs] of Object.entries(screens)) {
		it(`stops on ${slot} for a worker assigned nowhere, and opens for one placed`, () => {
			expect(opened(inputs, SESSION)).toEqual(refusal);
			expect(opened(inputs, PLACED)).toBe("opened");
		});
	}

	it("leaves a check no starting value answers unread", () => {
		const inputs = [
			simpleSearchInputDef(INPUT, "name", "Name", "text", "case_name", {
				validation: { rule: placedNorth, message: "Search from your place" },
			}),
		];
		expect(opened(inputs, SESSION)).toBe("opened");
	});

	/* Between the starting values and the required reads, Core's manager
	 * populates every choice prompt's itemset (`refreshItemSetChoices` →
	 * `ItemSetUtils.populateDynamicChoices`), which throws for a table with
	 * no rows and for a row filter over a key the worker lacks. Formplayer's
	 * `QueryScreen.init` builds the manager before an automatic search, so a
	 * menu that opens on its results refuses there too, and App Tests and the
	 * form check, which open the screen through this one function, refuse at
	 * the same step. `SearchPromptRuntimeTest` holds Core to the `choices`
	 * menu of this fixture. */
	describe("a choice list", () => {
		const doc = searchPromptWorkerPlaceFixture();
		const moduleUuid =
			doc.moduleOrder[WORKER_PLACE_SEARCH_MENUS.indexOf("choices")];
		const inputs = doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
		if (promptLookupContext.kind !== "available")
			throw new Error("The prompt fixture holds its lookup tables.");
		const definitions = promptLookupContext.definitions;
		const lookup = (rows: typeof promptLookupRows) =>
			previewLookupData({
				projectRevision: "1",
				definitions,
				rowsByTable: rows,
			});
		const openChoices = (
			session: PreviewSearchSessionValues,
			environmentLookup?: ReturnType<typeof lookup>,
		) => {
			const read = readPreviewScreen(() =>
				openSearchRunState(moduleUuid, inputs, session, {
					doc,
					moduleUuid,
					...(environmentLookup !== undefined && { lookup: environmentLookup }),
				}),
			);
			return read.kind === "refused"
				? (previewDataRefusalOf(read.refusal)?.reason ?? "refused")
				: "opened";
		};

		it("stops on a row filter over a place key a worker assigned nowhere lacks, and opens for one placed", () => {
			expect(openChoices(SESSION, lookup(promptLookupRows))).toEqual(refusal);
			expect(openChoices(PLACED, lookup(promptLookupRows))).toBe("opened");
		});

		it("stops on a table with no rows, whoever the worker is", () => {
			const empty = new Map(
				[...promptLookupRows].map(([tableId]) => [tableId, []]),
			);
			expect(openChoices(PLACED, lookup(empty))).toEqual({
				kind: "empty-choice-table",
				tableId: definitions[0]?.id,
			});
		});

		it("is not opened until the lookup data covers the list, and reads nothing before", () => {
			expect(searchScreenOpeningCovered(inputs, {})).toBe(false);
			expect(
				searchScreenOpeningCovered(inputs, {
					lookup: lookup(promptLookupRows),
				}),
			).toBe(true);
			// A screen that reads no table opens with no lookup data at all.
			expect(searchScreenOpeningCovered([input("Ada"), searchedBy], {})).toBe(
				true,
			);
			// A reader that cannot wait (the lookup load failed) reads what it
			// can, and refuses nothing it could not read.
			expect(openChoices(SESSION)).toBe("opened");
		});

		it("waits for calculated choices to load before opening automatic Search", () => {
			const table = definitions[0];
			if (!table) throw new Error("The choices need a table.");
			const choice = simpleSearchInputDef(
				INPUT,
				"district",
				"District",
				"select",
				"case_name",
				{
					default: term(literal("south")),
					options: {
						kind: "query",
						tableId: table.id,
						rows: { kind: "table-rows", tableId: table.id, where: [] },
						rowLabel: term(tableColumn(table.id, table.columns[1].id)),
						rowValue: term(tableColumn(table.id, table.columns[0].id)),
					},
				},
			);
			const searchInputs = [choice];
			const environment = {
				...runEnvironment(searchInputs),
				lookup: lookup(promptLookupRows),
			};
			expect(searchScreenOpeningCovered(searchInputs, {})).toBe(false);
			expect(searchScreenOpeningCovered(searchInputs, environment)).toBe(true);
			const run = openSearchRunState(
				environment.moduleUuid,
				searchInputs,
				SESSION,
				environment,
			);
			expect(run.defaults.get("district")).toBe("south");
			expect(run.widgetAnswers(run.draft).get("district")).toBe("south");
		});

		it("names the Search field whose calculated choice label reads several values", () => {
			const table = definitions[0];
			const choice = simpleSearchInputDef(
				INPUT,
				"district",
				"District",
				"select",
				"case_name",
				{
					options: {
						kind: "query",
						tableId: table.id,
						rows: { kind: "table-rows", tableId: table.id, where: [] },
						rowLabel: term({ kind: "choice-row-node", detail: "children" }),
						rowValue: term(tableColumn(table.id, table.columns[0].id)),
					},
				},
			);
			const environment = {
				...runEnvironment([choice]),
				lookup: lookup(promptLookupRows),
			};
			const result = readPreviewScreen(() =>
				openSearchRunState(
					environment.moduleUuid,
					[choice],
					SESSION,
					environment,
				),
			);
			expect(result).toMatchObject({
				kind: "refused",
				refusal: {
					reason: {
						kind: "ambiguous-search-choice",
						inputUuid: INPUT,
						input: "District",
					},
				},
			});
		});
	});

	/* Core's choice pass lets go of each chosen value of a starting value
	 * the list does not offer (`refreshItemSetChoices`,
	 * `checkForValidSelectValue`) before it judges a required condition or a
	 * check (`validateUserAnswers`). `SearchPromptRuntimeTest` holds Core to
	 * the `unoffered-choice` menu: built for a worker assigned nowhere, with
	 * no starting answer. */
	describe("a starting choice the list does not offer", () => {
		const doc = searchPromptWorkerPlaceFixture();
		const moduleUuid =
			doc.moduleOrder[WORKER_PLACE_SEARCH_MENUS.indexOf("unoffered-choice")];
		const inputs = doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
		if (promptLookupContext.kind !== "available")
			throw new Error("The prompt fixture holds its lookup tables.");
		const environment = {
			doc,
			moduleUuid,
			lookup: previewLookupData({
				projectRevision: "1",
				definitions: promptLookupContext.definitions,
				rowsByTable: promptLookupRows,
			}),
		};

		it("is let go before its check is read, so the screen opens with no answer", () => {
			for (const session of [SESSION, PLACED]) {
				const read = readPreviewScreen(() =>
					openSearchRunState(moduleUuid, inputs, session, environment),
				);
				expect(read.kind).toBe("read");
				if (read.kind === "read") {
					expect(read.value.defaults.has("region")).toBe(false);
					expect(read.value.draft.has("region")).toBe(false);
				}
			}
		});

		/* Core gives the choice pass one round per prompt and fails the
		 * screen when a round is still letting values go
		 * (`RemoteQuerySessionManager.refreshItemSetChoices`, "Invalid
		 * itemset state"). `SearchPromptRuntimeTest` holds Core to the
		 * `unoffered-choice-alone` menu: refused for every worker. */
		it("fails a Search screen of one field instead, for every worker", () => {
			const alone =
				doc.moduleOrder[
					WORKER_PLACE_SEARCH_MENUS.indexOf("unoffered-choice-alone")
				];
			const aloneInputs =
				doc.modules[alone]?.caseListConfig?.searchInputs ?? [];
			for (const session of [SESSION, PLACED]) {
				const read = readPreviewScreen(() =>
					openSearchRunState(alone, aloneInputs, session, {
						...environment,
						moduleUuid: alone,
					}),
				);
				expect(read.kind).toBe("refused");
				if (read.kind === "refused")
					expect(read.refusal.reason).toEqual({
						kind: "unoffered-starting-choice",
						inputUuid: aloneInputs[0]?.uuid,
						input: "Region",
					});
			}
		});

		it("fails only where the one round Core gives a one-prompt screen lets a choice go", () => {
			const region = inputs.find((input) => input.name === "region");
			if (region === undefined) throw new Error("The menu has a Region.");
			const fails = (
				fields: readonly SearchInputDef[],
				value: string,
			): string | undefined => {
				const result = readPreviewScreen(() =>
					refreshSearchChoices(
						fields,
						new Map([["region", value]]),
						SESSION,
						environment,
					),
				);
				return result.kind === "refused" &&
					result.refusal.reason.kind === "unoffered-starting-choice"
					? "region"
					: undefined;
			};
			expect(fails([region], "west")).toBe("region");
			expect(fails([region], "north#,#west")).toBe("region");
			// Every value offered, a blank choice, and the trailing empty
			// choice Java's split drops are valid.
			expect(fails([region], "north#,#east")).toBeUndefined();
			expect(fails([region], "")).toBeUndefined();
			expect(fails([region], "north#,#")).toBeUndefined();
			// A second prompt, hidden or not, gives the pass its clean round.
			expect(fails(inputs, "west")).toBeUndefined();
		});

		it("rebuilds the dependent choices with the hidden widget value Web Apps actually posts", () => {
			const region = inputs.find((field) => "options" in field);
			if (!region || !("options" in region) || region.options.kind !== "lookup")
				throw new Error("Expected a table-backed region");
			const supplier = hiddenSearchInputDef(
				HIDDEN,
				"supplier",
				"Supplier",
				term(literal("#,#east")),
			);
			const options = region.options;
			const picker = {
				...region,
				options: {
					...options,
					filter: eq(
						term({
							kind: "table-column",
							tableId: options.tableId,
							columnId: options.valueColumnId,
						}),
						term({ kind: "input", searchInputUuid: supplier.uuid }),
					),
				},
			};
			const fields = [supplier, input("Ada"), picker];
			const env = { ...runEnvironment(fields), lookup: environment.lookup };
			const run = webSearchOpeningState(
				fields,
				openSearchRunState("hidden-supplier", fields, PLACED, env),
			);
			const labels = (values: ReadonlyMap<string, string>) =>
				refreshSearchChoices(fields, values, PLACED, env)
					.choices.get(picker.uuid)
					?.map(({ label }) => label);
			expect(labels(run.draft)).toEqual([]);
			const typed = run.widgetAnswers(
				new Map(run.draft).set("name", "Worker entry"),
			);
			expect(labels(typed)).toEqual(["East"]);
			expect(
				changeSearchRunDraft(run, run, typed, true).submittedHidden.get(
					"supplier",
				),
			).toBe("east");
			const cleared = clearSearchRun(run, run);
			expect(labels(cleared.draft)).toEqual([]);
			expect(
				changeSearchRunDraft(
					cleared,
					run,
					cleared.draft,
					true,
				).submittedHidden.has("supplier"),
			).toBe(false);
		});
		it.each([8, 64])(
			"projects one unchanged answer set for %i choice prompts",
			(size) => {
				const region = inputs.find((field) => "options" in field);
				if (
					!region ||
					!("options" in region) ||
					region.options.kind !== "lookup"
				)
					throw new Error("Expected a table-backed region");
				const source = input("east");
				const options = region.options;
				const choices = Array.from({ length: size }, (_, index) => ({
					...region,
					uuid: testUuid(`choice-${index}`),
					name: `place_${index}`,
					options: {
						...options,
						filter: eq(
							term(tableColumn(options.tableId, options.valueColumnId)),
							term({ kind: "input", searchInputUuid: source.uuid }),
						),
					},
				}));
				const fields = [source, ...choices];
				const env = { ...runEnvironment(fields), lookup: environment.lookup };
				const draft = new Map([["name", "east"]]);
				for (const choice of choices) draft.set(choice.name, "east");
				const project = vi.spyOn(runtimeBindings, "searchInputInstanceValues");
				try {
					const result = refreshSearchChoices(fields, draft, PLACED, env);
					expect(result.answers).toBe(draft);
					expect(result.choices.size).toBe(size);
					for (const rows of result.choices.values())
						expect(rows?.map((row) => row.label)).toEqual(["East"]);
					expect(project).toHaveBeenCalledTimes(1);
				} finally {
					project.mockRestore();
				}
			},
		);

		it("refreshes a chain in reverse prompt order when an earlier selection loses its source", () => {
			const region = inputs.find((field) => "options" in field);
			if (!region || !("options" in region) || region.options.kind !== "lookup")
				throw new Error("Expected a table-backed region");
			const options = region.options;
			const parent = input("north");
			const choice = (
				uuid: typeof INPUT,
				name: string,
				upstream: typeof INPUT,
			) => ({
				...region,
				uuid,
				name,
				default: term(literal("north")),
				options: {
					...options,
					filter: eq(
						term({
							kind: "table-column",
							tableId: options.tableId,
							columnId: options.valueColumnId,
						}),
						term({ kind: "input", searchInputUuid: upstream }),
					),
				},
			});
			const middle = choice(region.uuid, "middle", parent.uuid);
			const leaf = choice(testUuid("leaf-choice"), "leaf", middle.uuid);
			const fields = [leaf, middle, parent];
			const env = { ...runEnvironment(fields), lookup: environment.lookup };
			const opened = openSearchRunState("cascade", fields, PLACED, env);
			expect(Object.fromEntries(opened.defaults)).toEqual({
				name: "north",
				middle: "north",
				leaf: "north",
			});
			const draft = new Map(opened.defaults).set("name", "east");
			const refreshed = refreshSearchChoices(fields, draft, PLACED, env);
			expect(Object.fromEntries(refreshed.answers)).toEqual({ name: "east" });
			expect(refreshed.choices.get(leaf.uuid)).toEqual([]);
			expect(
				refreshed.choices.get(middle.uuid)?.map((row) => row.label),
			).toEqual(["East"]);
		});

		it("keeps the chosen values the list offers, in their order", () => {
			const offered = (value: string) =>
				refreshSearchChoices(
					inputs,
					new Map([
						["region", value],
						["name", "Ada"],
					]),
					SESSION,
					environment,
				).answers;
			expect([...offered("east#,#west#,#north")]).toEqual([
				["region", "east#,#north"],
				["name", "Ada"],
			]);
			expect(offered("west").has("region")).toBe(false);
			// An answer every value of which the list offers is kept as it is.
			const kept = new Map([["region", "north"]]);
			expect(
				refreshSearchChoices(inputs, kept, SESSION, environment).answers,
			).toBe(kept);
		});
	});
});

function runEnvironment(searchInputs: readonly SearchInputDef[]) {
	const doc = buildDoc({
		caseTypes: [{ name: "person", properties: [] }],
		modules: [
			{
				name: "People",
				caseType: "person",
				caseListConfig: {
					...caseListConfig([]),
					searchInputs: [...searchInputs],
				},
			},
		],
	});
	return { doc, moduleUuid: doc.moduleOrder[0] };
}
