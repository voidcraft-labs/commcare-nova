import type { Locator, Page, Request } from "@playwright/test";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";
import { SEARCH_ORDER_SEED } from "../../lib/searchOrderSeed";
import { SORT_BY_SEED } from "../../lib/sortBySeed";

/**
 * The running case list's Sort by, as each platform offers it. The list
 * sorts by a value it hides, under the name "Feeling Sick", then by name.
 * Web Apps lists the list's shown sort fields for a list of columns, and a
 * pick of the one already picked turns it around. Android lists every named
 * field, the hidden one included, and breaks a pick's ties by the order the
 * list held before it. The case store orders the rows each time.
 */

const NAMES = SORT_BY_SEED.patients.map((patient) => patient.name);

/** The patients in the order the list shows them. */
async function listedPatients(main: Locator): Promise<string[]> {
	const texts = await main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem")
		.allTextContents();
	return texts.flatMap((text) => NAMES.filter((name) => text.includes(name)));
}

async function expectOrder(main: Locator, expected: readonly string[]) {
	await expect
		.poll(() => listedPatients(main), { timeout: 20_000 })
		.toEqual([...expected]);
}

async function pick(page: Page, main: Locator, name: RegExp) {
	await main.getByRole("button", { name: "Sort by", exact: true }).click();
	const item = page.getByRole("menuitem", { name });
	await expect(item).toBeVisible();
	await item.click();
}

test("the case list's Sort by orders the list as Web Apps and Android do", {
	tag: "@seed:sort-by",
}, async ({ scenario, page }) => {
	const { sortBy } = seedFor(scenario, "sort-by");
	test.setTimeout(120_000);
	const main = page.locator("main");
	const identity = page.getByRole("button", { name: /^Running as / });

	await test.step("Web Apps opens on the list's own order and offers the shown sort field", async () => {
		await openBuilder(page, sortBy.route);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(identity).toHaveAccessibleName(/ in Web Apps\. /, {
			timeout: 20_000,
		});
		await expectOrder(main, ["Ben Osei", "Ada Okafor", "Cy Mensah"]);
		await main.getByRole("button", { name: "Sort by", exact: true }).click();
		await expect(page.getByRole("menuitem")).toHaveCount(1);
		await page.getByRole("menuitem", { name: /^Name/ }).click();
	});

	await test.step("a pick orders by name, and a second pick turns it around", async () => {
		await expectOrder(main, ["Ada Okafor", "Ben Osei", "Cy Mensah"]);
		await pick(page, main, /^Name, sorted down/);
		await expectOrder(main, ["Cy Mensah", "Ben Osei", "Ada Okafor"]);
	});

	await test.step("typing in the filter lets the pick go on Web Apps", async () => {
		const filter = main.getByRole("textbox", { name: "Filter results" });
		await filter.fill("o");
		await expectOrder(main, ["Ben Osei", "Ada Okafor", "Cy Mensah"]);
		await filter.fill("");
	});

	await test.step("Android lists every named field, the hidden one under its name", async () => {
		await identity.click();
		await page.getByRole("menuitemradio", { name: /^Android/ }).click();
		await expect(identity).toHaveAccessibleName(/ on Android\. /);
		await main.getByRole("button", { name: "Start", exact: true }).click();
		await main
			.getByRole("button", {
				name: new RegExp(`^${SORT_BY_SEED.moduleName}`),
			})
			.click();
		await expectOrder(main, ["Ben Osei", "Ada Okafor", "Cy Mensah"]);
		await main.getByRole("button", { name: "Sort by", exact: true }).click();
		await expect(page.getByRole("menuitem")).toHaveCount(3);
		await expect(
			page.getByRole("menuitem", { name: "Name, sort 2, sorted up" }),
		).toBeVisible();
		await expect(
			page.getByRole("menuitem", { name: "Village", exact: true }),
		).toBeVisible();
		await expect(
			page.getByRole("menuitem", {
				name: `${SORT_BY_SEED.sortName}, sort 1, sorted down`,
			}),
		).toBeVisible();
		await page.getByRole("menuitem", { name: "Village", exact: true }).click();
	});

	await test.step("a pick on Android keeps the order before it for its ties", async () => {
		await expectOrder(main, ["Cy Mensah", "Ada Okafor", "Ben Osei"]);
		// Feeling Sick puts Ben first; Ada and Cy tie, and stay in the
		// village order the list held.
		await pick(page, main, new RegExp(`^${SORT_BY_SEED.sortName}`));
		await expectOrder(main, ["Ben Osei", "Cy Mensah", "Ada Okafor"]);
	});
});

function searchPageRead(request: Request) {
	const body = request.postData();
	if (!request.headers()["next-action"] || !body?.startsWith("[")) return;
	const [query] = JSON.parse(body) as {
		caseType?: string;
		search?: boolean;
		page?: { offset: number };
		sortChoice?: unknown;
		orderDrawLoad?: string;
		device?: { platform: string };
	}[];
	if (
		query?.caseType === SEARCH_ORDER_SEED.caseType &&
		query.search &&
		query.page
	)
		return {
			offset: query.page.offset,
			picked: query.sortChoice !== undefined,
			platform: query.device?.platform,
			load: query.orderDrawLoad,
		};
}

test("Web Apps filters the current page of a calculated order and redraws when all results fit", {
	tag: "@seed:search-order",
}, async ({ scenario, page }) => {
	const { searchOrder } = seedFor(scenario, "search-order");
	const { moduleName, patients } = SEARCH_ORDER_SEED;
	const alphabetical = patients.map(({ name }) => name).sort();
	const main = page.locator("main");
	const names = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByText(/^(West|East) \d{2}$/);
	const pages = main.getByRole("navigation", { name: "Results pages" });
	const submit = main.getByRole("button", {
		name: "Search All Cases",
		exact: true,
	});
	await openBuilder(page, searchOrder.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await main
		.getByRole("button", { name: new RegExp(`^${moduleName}\\b`) })
		.click();
	await submit.click();
	await expect(names).toHaveCount(50, { timeout: 20_000 });
	const first = await names.allTextContents();
	const east = first.filter((name) => name.startsWith("East"));
	expect(east).toHaveLength(18);

	// A new draw could happen to return the same cases. Count actual Results
	// reads through the next page turn as well as checking the visible rows.
	const reads: { offset: number; picked: boolean }[] = [];
	const recordRead = (request: Request) => {
		const read = searchPageRead(request);
		if (read) reads.push({ offset: read.offset, picked: read.picked });
	};
	page.on("request", recordRead);
	try {
		const filter = main.getByRole("textbox", { name: "Filter this page" });
		await filter.fill("East");
		await expect(names).toHaveText(east);
		await filter.fill(east[0]);
		await expect(names).toHaveText([east[0]]);
		await filter.clear();
		await expect(names).toHaveText(first);
		await pages.getByRole("button", { name: "Next" }).click();
		await expect(names).toHaveCount(patients.length - first.length);
		expect(reads).toEqual([{ offset: 50, picked: false }]);

		// In Visit order the last page is entirely East. In Name order it
		// is entirely West. Losing the pick would drop every matching case.
		await pick(page, main, /^Name\b/);
		const last = alphabetical.slice(first.length);
		await expect(names).toHaveText(last);
		await filter.fill("West");
		await expect(names).toHaveText(last);
		await filter.clear();
		await pages.getByRole("button", { name: "Previous" }).click();
		await expect(names).toHaveText(alphabetical.slice(0, first.length));
		expect(reads).toEqual([
			{ offset: 50, picked: false },
			{ offset: 50, picked: true },
			{ offset: 0, picked: true },
		]);

		reads.length = 0;
		const patient = main.getByRole("textbox", { name: "Patient name" });
		await main.getByRole("button", { name: "Search again" }).click();
		await patient.fill(east[0]);
		await submit.click();
		await expect(names).toHaveText([east[0]]);
		expect(reads).toEqual([{ offset: 0, picked: true }]);
		await main.getByRole("button", { name: "Sort by", exact: true }).click();
		await expect(
			page.getByRole("menuitem", { name: /^Name, sorted down/ }),
		).toBeVisible();
		await page.keyboard.press("Escape");
		// The one name stays visible while the server redraws. Wait for each
		// response and its settled count before starting the next action.
		const redraw = async (edit: () => Promise<void>, count: string) => {
			const [response] = await Promise.all([
				page.waitForResponse((r) => searchPageRead(r.request()) !== undefined),
				edit(),
			]);
			expect(response.ok()).toBe(true);
			await response.finished();
			await expect(
				main.getByRole("status").filter({ hasText: count }),
			).toHaveText(count);
			await expect(names).toHaveText([east[0]]);
		};
		const all = main.getByRole("textbox", { name: "Filter results" });
		const clear = main.getByRole("button", { name: "Clear the filter" });
		await redraw(() => all.fill("East"), "1 of 1 case");
		await redraw(() => clear.click(), "1 case found");
		await expect(all).toHaveValue("");

		// A new blank Search keeps the effective order. The old Name pick
		// would put East first, even though the singleton looked identical.
		await main.getByRole("button", { name: "Search again" }).click();
		await patient.clear();
		await submit.click();
		await expect(names).toHaveCount(first.length);
		const west = alphabetical.filter((name) => name.startsWith("West"));
		const rerun = await names.allTextContents();
		expect(rerun.slice(0, west.length).sort()).toEqual(west);
		expect(reads).toEqual([
			{ offset: 0, picked: true },
			{ offset: 0, picked: false },
			{ offset: 0, picked: false },
			{ offset: 0, picked: false },
		]);
	} finally {
		page.off("request", recordRead);
	}
});

test("Sort by compares Web Apps matches only after filtering deferred Search results", {
	tag: "@seed:search-order",
}, async ({ scenario, page }) => {
	const { searchOrder } = seedFor(scenario, "search-order");
	const main = page.locator("main");
	const submit = main.getByRole("button", {
		name: "Search All Cases",
		exact: true,
	});
	const cases = main.getByRole("list", { name: "Cases", exact: true });
	const rows = cases.getByRole("listitem");
	const nextVisit = async () => {
		const [response] = await Promise.all([
			page.waitForResponse((r) => searchPageRead(r.request())?.picked === true),
			pick(page, main, /^Next visit\b/),
		]);
		expect(response.ok()).toBe(true);
		await response.finished();
	};
	await openBuilder(page, searchOrder.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await main.getByRole("button", { name: /^Clinic visits\b/ }).click();
	await main.getByRole("textbox", { name: "Clinic" }).fill("East");
	await submit.click();
	// Include the actual Results screen in any setup failure.
	await expect(main).toContainText("32 cases found", { timeout: 20_000 });
	await expect(rows).toHaveCount(32);
	const filter = main.getByRole("textbox", { name: "Filter results" });
	const clear = main.getByRole("button", { name: "Clear the filter" });
	await filter.fill("East 01");
	await expect(rows).toHaveCount(1);
	await nextVisit();
	await expect(main.locator('[data-case-results="tile"]')).toHaveAttribute(
		"aria-busy",
		"false",
	);
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText("East 01");
	await clear.click();
	await expect(rows).toHaveCount(32);
	await filter.fill("East 0");
	// Both terms match anywhere. Alongside 01 through 09, the zero
	// also matches 10, 20 and 30.
	await expect(rows).toHaveCount(12);
	await expect(rows.last()).toContainText("East 30");
	await nextVisit();
	await expect(main.getByText(/negative wait time/)).toBeVisible();
	await expect(cases).toHaveCount(0);
	await clear.click();
	await expect(rows).toHaveCount(32);
});

test("Sort by reapplies Android’s untouched filter to deferred Search results", {
	tag: "@seed:search-order",
}, async ({ scenario, page }) => {
	const { searchOrder } = seedFor(scenario, "search-order");
	const main = page.locator("main");
	const cases = main.getByRole("list", { name: "Cases", exact: true });
	const rows = cases.getByRole("listitem");
	await openBuilder(page, searchOrder.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await main.getByRole("button", { name: "Start", exact: true }).click();
	await main.getByRole("button", { name: /^Clinic codes\b/ }).click();
	await main
		.getByRole("button", { name: "Search All Cases", exact: true })
		.click();
	await expect(rows).toHaveCount(50, { timeout: 20_000 });
	await expect(rows.first()).toContainText("East 01");
	await pick(page, main, /^Name\b/);
	await expect(rows).toHaveCount(49);
	await expect(rows.first()).toContainText("East 02");
	await expect(cases).not.toContainText("East 01");
});

test("Android keeps each patient's calculated order while the worker explores a Search", {
	tag: "@seed:search-order",
}, async ({ scenario, page }) => {
	const { searchOrder } = seedFor(scenario, "search-order");
	const { moduleName, patients } = SEARCH_ORDER_SEED;
	const alphabetical = patients.map(({ name }) => name).sort();
	const main = page.locator("main");
	const names = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByText(/^(West|East) \d{2}$/);
	const pages = main.getByRole("navigation", { name: "Results pages" });
	const next = pages.getByRole("button", { name: "Next" });
	const previous = pages.getByRole("button", { name: "Previous" });

	await openBuilder(page, searchOrder.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await main.getByRole("button", { name: "Start", exact: true }).click();
	// Number each distinct list load so a failure distinguishes missing
	// identity from a page turn that starts a second list.
	const loads = new Map<string, number>();
	const reads: { offset: number; platform?: string; load?: number }[] = [];
	const recordRead = (request: Request) => {
		const read = searchPageRead(request);
		if (!read) return;
		const { offset, platform, load } = read;
		if (load && !loads.has(load)) loads.set(load, loads.size + 1);
		reads.push({ offset, platform, load: load ? loads.get(load) : undefined });
	};
	const west = alphabetical.filter((name) => name.startsWith("West"));
	let first: string[];
	let second: string[];
	page.on("request", recordRead);
	try {
		await main
			.getByRole("button", { name: new RegExp(`^${moduleName}\\b`) })
			.click();
		// Another worker owns every patient. An empty answer map is a
		// Search of all cases only after the worker submits it.
		await expect(
			main.getByRole("heading", {
				name: "None of these cases would be on your device",
			}),
		).toBeVisible({ timeout: 20_000 });
		await expect(names).toHaveCount(0);
		expect(reads).toEqual([]);
		await main
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
		await expect(pages.getByRole("paragraph")).toHaveText(
			`Showing 1–50 of ${patients.length} cases`,
		);

		// The worker sees all of the random() group, then part of the uuid()
		// group. Keep the actual draws in view without predicting either order.
		await expect(names).toHaveCount(50, { timeout: 20_000 });
		first = await names.allTextContents();
		expect(first.slice(0, west.length).sort()).toEqual(west);
		await next.click();
		await expect(names).toHaveCount(patients.length - first.length);
		second = await names.allTextContents();
	} finally {
		page.off("request", recordRead);
	}
	expect(reads).toEqual([
		{ offset: 0, platform: "android", load: 1 },
		{ offset: 50, platform: "android", load: 1 },
	]);
	expect([...first, ...second].sort()).toEqual(alphabetical);

	await main
		.getByRole("button", {
			name: `View details for ${second[0]}`,
			exact: true,
		})
		.click();
	const done = main.getByRole("button", { name: "Done", exact: true });
	await done.click();
	await expect(done).toBeHidden();
	await expect(names).toHaveText(second);
	await previous.click();
	await expect(names).toHaveText(first);

	const filter = main.getByRole("textbox", { name: "Filter this page" });
	await filter.fill("East");
	await expect(names).toHaveText(first.slice(west.length));
	await filter.clear();
	await expect(names).toHaveText(first);

	await pick(page, main, /^Name\b/);
	await expect(names).toHaveText(alphabetical.slice(0, first.length));
	await pick(page, main, /^Visit order\b/);
	await expect(names).toHaveText(first);
	await next.click();
	await expect(names).toHaveText(second);
});

test("a builder adds an independent worker order, moves it first, compares a tie-breaker as numbers and opens it after a reload", {
	tag: "@seed:sort-by",
}, async ({ scenario, page }) => {
	const { sortBy } = seedFor(scenario, "sort-by");
	test.setTimeout(120_000);
	const results = buildUrl(`/build/${sortBy.appId}`, {
		kind: "cases",
		moduleUuid: SORT_BY_SEED.moduleUuid,
	});
	await openBuilder(page, results);
	await page
		.getByRole("button", { name: "Change default order", exact: true })
		.click();
	await page
		.getByRole("button", { name: "Add calculation", exact: true })
		.click();
	const commit = async (kind: string, change: () => Promise<void>) => {
		const [response] = await Promise.all([
			page.waitForResponse((response) => {
				const request = response.request();
				return (
					request.method() === "PUT" &&
					new URL(response.url()).pathname === `/api/apps/${sortBy.appId}` &&
					(request.postData() ?? "").includes(`"kind":"${kind}"`)
				);
			}),
			change(),
		]);
		expect(response.ok()).toBe(true);
	};
	await commit("addCalculatedSort", () =>
		page
			.getByRole("button", { name: "Add calculation to order", exact: true })
			.click(),
	);
	const rule = page
		.getByRole("list", { name: "Default order" })
		.getByRole("listitem")
		.last();
	const name = rule.getByRole("textbox", { name: "Name in Sort by" });
	await name.fill("Patient alphabet");
	await commit("updateCalculatedSort", () => name.press("Enter"));
	await commit("updateCalculatedSort", () =>
		rule.getByRole("button", { name: /^Move / }).press("Home"),
	);
	// The name rule now only breaks ties; comparing it as whole numbers
	// stores the comparison on its rule.
	await page
		.getByRole("button", { name: "Compare values for Name", exact: true })
		.click();
	const [comparison] = await Promise.all([
		page.waitForResponse((response) => {
			const request = response.request();
			return (
				request.method() === "PUT" &&
				new URL(response.url()).pathname === `/api/apps/${sortBy.appId}` &&
				(request.postData() ?? "").includes('"comparator":"integer"')
			);
		}),
		page.getByRole("menuitemradio", { name: "Whole numbers" }).click(),
	]);
	expect(comparison.ok()).toBe(true);
	await openBuilder(page, results);
	await page
		.getByRole("button", { name: "Change default order", exact: true })
		.click();
	await expect(
		page
			.getByRole("list", { name: "Default order" })
			.getByRole("listitem")
			.first()
			.getByRole("textbox", { name: "Name in Sort by" }),
	).toHaveValue("Patient alphabet");
	await expect(
		page.getByRole("button", { name: "Compare values for Name", exact: true }),
	).toHaveText("Whole numbers");

	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const main = page.locator("main");
	await expectOrder(main, ["Ada Okafor", "Ben Osei", "Cy Mensah"]);
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await main.getByRole("button", { name: "Start", exact: true }).click();
	await main
		.getByRole("button", { name: new RegExp(`^${SORT_BY_SEED.moduleName}`) })
		.click();
	await expectOrder(main, ["Ada Okafor", "Ben Osei", "Cy Mensah"]);
	await pick(page, main, new RegExp(`^${SORT_BY_SEED.sortName}`));
	await expectOrder(main, ["Ben Osei", "Ada Okafor", "Cy Mensah"]);
	await pick(page, main, /^Patient alphabet/);
	await expectOrder(main, ["Ada Okafor", "Ben Osei", "Cy Mensah"]);
});

/**
 * A form's submission that lands on the list starts it afresh, as both
 * platforms do: Web Apps opens the list's own address again, and Android
 * shows a new list. The Sort by pick goes with it, so the list shows its own
 * order (`lib/preview/caseListReturn.ts`, a forward return).
 */
test("a form's submission that lands on the list shows the list in its own order again", {
	tag: "@seed:sort-by",
}, async ({ scenario, page }) => {
	const { sortBy } = seedFor(scenario, "sort-by");
	test.setTimeout(120_000);
	const main = page.locator("main");
	const identity = page.getByRole("button", { name: /^Running as / });
	const ownOrder = ["Ben Osei", "Ada Okafor", "Cy Mensah"];

	/** The patient's visit opened from the list through their details, and
	 *  sent by its button: Submit in Web Apps, Finish on Android. */
	async function submitVisitFor(name: string, send: "Submit" | "Finish") {
		const submit = main.getByRole("button", { name: send, exact: true });
		await main
			.getByRole("button", { name: new RegExp(`^View details for ${name}`) })
			.click();
		await main.getByRole("button", { name: "Continue", exact: true }).click();
		await main.getByRole("button", { name: "Visit", exact: true }).click();
		await expect(submit).toBeEnabled({ timeout: 20_000 });
		await submit.click();
		await expect(submit).toHaveCount(0, { timeout: 20_000 });
	}

	await test.step("Web Apps: a pick by name, then a visit submitted, lands on the list in its own order", async () => {
		await openBuilder(page, sortBy.route);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(identity).toHaveAccessibleName(/ in Web Apps\. /, {
			timeout: 20_000,
		});
		await expectOrder(main, ownOrder);
		await pick(page, main, /^Name/);
		await expectOrder(main, ["Ada Okafor", "Ben Osei", "Cy Mensah"]);
		await submitVisitFor("Cy Mensah", "Submit");
		await expectOrder(main, ownOrder);
	});

	await test.step("Android: a pick by village, then a visit submitted, lands on the list in its own order", async () => {
		await identity.click();
		await page.getByRole("menuitemradio", { name: /^Android/ }).click();
		await expect(identity).toHaveAccessibleName(/ on Android\. /);
		await main.getByRole("button", { name: "Start", exact: true }).click();
		await main
			.getByRole("button", {
				name: new RegExp(`^${SORT_BY_SEED.moduleName}`),
			})
			.click();
		await expectOrder(main, ownOrder);
		await pick(page, main, /^Village/);
		await expectOrder(main, ["Cy Mensah", "Ada Okafor", "Ben Osei"]);
		await submitVisitFor("Ada Okafor", "Finish");
		await expectOrder(main, ownOrder);
	});
});
