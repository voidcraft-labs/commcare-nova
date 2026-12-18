import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { pressTrailCrumb } from "../../lib/breadcrumbTrail";
import { openBuilder } from "../../lib/pageLoads";
import { removableRoutes } from "../../lib/routes";
import { SEARCH_STANDING_SEED } from "../../lib/searchStandingSeed";

/**
 * When this menu opens: the Search panel's three choices and the Forms read
 * the search switch, each offered by where the app runs. A choice a declared
 * platform can't run stays in the list, disabled with that platform's picker
 * line (`platformPickerLine`), and a choice that is offered writes the stored
 * workflow.
 */

/** `list-first`'s own picker line: Web Apps opens a searching menu on Search. */
const WEB_APPS_LIST_FIRST_LINE =
	"Not available in Web Apps. You can open this menu on Search first, which Android still opens on its case list, or change where this app runs in App settings.";
/** `forms-read-search` has no line of its own, so it reads the generic one. */
const ANDROID_PICKER_LINE =
	"Not available on Android. You can change where this app runs in App settings.";

/** Open the Search canvas and its panel's inspector, where the choice lives. */
async function openWorkflowSetting(page: Page, route: string) {
	await openBuilder(page, route);
	await expect(
		page.getByRole("heading", { name: "Search", level: 1 }),
	).toBeVisible({ timeout: 20_000 });
	await page.locator("[data-case-search-panel]").click();
	const setting = page.locator("[data-search-workflow-setting]");
	await expect(
		setting.getByRole("group", { name: "When this menu opens" }),
	).toBeVisible();
	const choice = (label: string) =>
		setting.getByRole("radio", { name: new RegExp(`^${label}`) });
	const choiceRow = (workflow: string) =>
		setting.locator(`[data-search-workflow-choice="${workflow}"]`);
	const formsReadSearch = page.locator("[data-forms-read-search]");
	return {
		setting,
		choice,
		choiceRow,
		formsReadSearch,
		formsReadSearchSwitch: formsReadSearch.getByRole("switch", {
			name: /^Forms read the search/,
		}),
	};
}

test("a Search availability condition can switch from a date to a count of device cases", {
	tag: "@seed:workspace",
}, async ({ scenario, page }) => {
	const seed = seedFor(scenario, "workspace");
	await openWorkflowSetting(page, seed.caseWorkspace.routes.search);
	const inspector = page
		.locator('[data-builder-secondary-header="inspector"]')
		.locator("..");
	await inspector.getByRole("button", { name: "More settings" }).click();
	await inspector.getByRole("button", { name: "Add condition" }).click();

	await page.getByRole("button", { name: "Condition Always match" }).click();
	await page.getByRole("menuitem", { name: /^is Exactly this value/ }).click();
	await page.getByRole("button", { name: "Edit today's date" }).click();
	await page
		.getByRole("button", { name: "Change value type", exact: true })
		.click();
	const count = page.getByRole("menuitem", {
		name: /^Count cases on this device/,
	});
	await expect(count).toBeEnabled();
	await count.click();
	const saved = page.waitForResponse(
		(response) =>
			response.ok() &&
			Boolean(response.request().postData()?.includes('"source":"casedb"')) &&
			Boolean(
				response
					.request()
					.postData()
					?.includes('"searchButtonDisplayCondition"'),
			),
	);
	await page
		.getByRole("alertdialog")
		.getByRole("button", { name: "Replace", exact: true })
		.click();
	await expect(
		page.getByRole("combobox", { name: "Records to count" }),
	).toContainText("All cases on this device");
	await saved;
});

test("an app on both platforms offers Search first and Results first, and choosing Results first saves it", {
	tag: "@seed:workspace",
}, async ({ scenario, page }) => {
	const seed = seedFor(scenario, "workspace");
	const { setting, choice, choiceRow, formsReadSearch, formsReadSearchSwitch } =
		await openWorkflowSetting(page, seed.caseWorkspace.routes.search);

	await expect(setting).toHaveAttribute(
		"data-search-workflow-setting",
		"searchFirst",
	);
	await expect(choice("Search first")).toBeChecked();
	await expect(choice("Search first")).toBeEnabled();
	await expect(choice("Results first")).toBeEnabled();
	// Web Apps is declared, so a searching menu can't open on its case list.
	await expect(choice("Case list first")).toBeDisabled();
	await expect(choiceRow("listFirst")).toContainText(WEB_APPS_LIST_FIRST_LINE);
	// Both platforms run forms that read the search, Android differently
	// (proof/android/test_case_lists.py), so the switch is offered.
	await expect(formsReadSearchSwitch).toBeEnabled();
	await expect(formsReadSearchSwitch).not.toBeChecked();
	await expect(formsReadSearch).not.toContainText(ANDROID_PICKER_LINE);

	const saved = page.waitForResponse((response) => {
		const request = response.request();
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname ===
				`/api/apps/${seed.caseWorkspace.appId}` &&
			(request.postData() ?? "").includes('"workflow":"skipToResults"')
		);
	});
	await choiceRow("skipToResults").click();
	expect((await saved).ok()).toBe(true);
	await expect(choice("Results first")).toBeChecked();
	await expect(setting).toHaveAttribute(
		"data-search-workflow-setting",
		"skipToResults",
	);
	await expect(page.locator("[data-search-workflow]")).toHaveAttribute(
		"data-search-workflow",
		"skipToResults",
	);
	// The switch stays under Results first, still offered.
	await expect(formsReadSearchSwitch).toBeEnabled();
	await expect(formsReadSearchSwitch).not.toBeChecked();
	await expect(choice("Case list first")).toBeDisabled();
});

test("an Android menu keeps its case-list landing and Search preference after a reload", {
	tag: "@seed:workspace",
}, async ({ scenario, page }) => {
	const { caseWorkspace } = seedFor(scenario, "workspace");
	const { setting, choice, choiceRow } = await openWorkflowSetting(
		page,
		caseWorkspace.routes.search,
	);
	await page.getByRole("button", { name: "App settings", exact: true }).click();
	await page.locator('[data-platform-choice="android"]').click();
	await expect(
		page.getByRole("radio", { name: /^Android only/ }),
	).toBeChecked();
	await page.keyboard.press("Escape");
	await expect(choice("Case list first")).toBeEnabled();
	await choiceRow("listFirst").click();
	const preference = setting.getByRole("switch", {
		name: /^Request default search results/,
	});
	await expect(preference).not.toBeChecked();
	const saved = page.waitForResponse(
		(response) =>
			response.request().method() === "PUT" &&
			new URL(response.url()).pathname === `/api/apps/${caseWorkspace.appId}` &&
			(response.request().postData() ?? "").includes(
				'"workflow":"listFirstWithDefaultResults"',
			),
	);
	await preference.click();
	expect((await saved).ok()).toBe(true);
	await openWorkflowSetting(page, caseWorkspace.routes.search);
	await expect(choice("Case list first")).toBeChecked();
	await expect(preference).toBeChecked();
});

test("an app on Web Apps alone offers Forms read the search and withholds Case list first", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page }) => {
	const seed = seedFor(scenario, "forms-read-search");
	const { choice, choiceRow, formsReadSearch, formsReadSearchSwitch } =
		await openWorkflowSetting(page, seed.formsReadSearch.routes.searchConfig);

	await expect(choice("Search first")).toBeChecked();
	await expect(choice("Results first")).toBeEnabled();
	await expect(choice("Case list first")).toBeDisabled();
	await expect(choiceRow("listFirst")).toContainText(WEB_APPS_LIST_FIRST_LINE);
	await expect(formsReadSearch).toHaveAttribute(
		"data-forms-read-search",
		"true",
	);
	await expect(formsReadSearchSwitch).toBeChecked();
	// No platform the app runs on withholds it.
	await expect(formsReadSearch).not.toContainText(ANDROID_PICKER_LINE);
});

/**
 * A list that opens on Results first and whose forms read the search keeps
 * the search the worker ran when the browser's history returns to it. Web
 * Apps restores each step's query with the page's address
 * (`cloudcare/js/formplayer/utils/utils.js::CloudcareUrl.fromJson`) and
 * Formplayer answers the query prompts from it before it runs the query
 * again (`MenuSessionRunnerService.java::handleQueryScreen`), so the
 * worker sees their own search, never the menu's default search over every
 * case. The address keeps only that the query ran: its answers are the ones
 * the worker last gave the query (`Utils.getCurrentQueryInputs`), so after a
 * second search the first one's entry shows the second's answers. Opening
 * the other list in between makes Preview build the Patients
 * screen afresh, where taking the standing search back and launching the
 * default search are two effects of one mount
 * (`caseListPhase.ts::caseListLaunchesDefaultSearch`).
 */
test("a list that opens on Results keeps the worker's search when history returns to it", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { clinic, searching, browsing, searched, other, prompt } =
		SEARCH_STANDING_SEED;
	test.setTimeout(90_000);
	const main = page.locator("main");
	const searchScreen = main.getByRole("search", { name: "Search" });
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const menuItem = (name: string) =>
		main.getByRole("button", { name: new RegExp(`^${name}\\b`) });
	const expectRows = async (names: readonly string[]) => {
		await expect(rows).toHaveCount(names.length, { timeout: 20_000 });
		for (const name of names)
			await expect(rows.filter({ hasText: name })).toHaveCount(1);
	};

	await openBuilder(page, searchStanding.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();

	await test.step("Patients opens on its default search, which finds both patients", async () => {
		await menuItem(clinic.name).click();
		await menuItem(searching.name).click();
		await expectRows([searched.caseName, other.caseName]);
	});

	await test.step("the worker searches for one patient", async () => {
		await main.getByRole("button", { name: "Search again" }).click();
		await expect(searchScreen).toBeVisible({ timeout: 20_000 });
		const answer = searchScreen.getByRole("textbox", { name: prompt.label });
		/* Clear empties the fields and leaves the Search screen asked for
		 * again on show (`query.js::QueryListView.clearAction`), never the
		 * menu's default search. */
		await answer.fill(other.answer);
		await main
			.getByRole("button", { name: "Clear search", exact: true })
			.click({ timeout: 20_000 });
		await expect(answer).toHaveValue("");
		await expect(searchScreen).toBeVisible();
		await expect(
			main.getByRole("button", { name: "Search again" }),
		).toHaveCount(0);
		await answer.fill(searched.answer);
		await searchScreen
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
		await expectRows([searched.caseName]);
	});

	await test.step("the worker opens the other list from the menu", async () => {
		await pressTrailCrumb(page, clinic.name);
		await menuItem(browsing.name).click({ timeout: 20_000 });
		await expectRows([searched.caseName, other.caseName]);
	});

	await test.step("history returns to Patients, where the worker's search still stands", async () => {
		await page.goBack();
		await expect(menuItem(browsing.name)).toBeVisible({ timeout: 20_000 });
		await page.goBack();
		await expectRows([searched.caseName]);
		await expect(
			main.getByRole("button", { name: "Search again" }),
		).toBeVisible();
	});

	await test.step("after a second search, history runs the earlier search with the answers the worker last gave", async () => {
		// Web Apps keeps the answers the worker last gave each query in the
		// page (`utils.js::Utils.setCurrentQueryInputs`), and an address
		// records only that its query ran: Back answers it with those
		// (`CloudcareUrl.fromJson` over `Utils.getCurrentQueryInputs`).
		await pressTrailCrumb(page, clinic.name);
		await menuItem(searching.name).click({ timeout: 20_000 });
		await expectRows([searched.caseName, other.caseName]);
		await main.getByRole("button", { name: "Search again" }).click();
		await expect(searchScreen).toBeVisible({ timeout: 20_000 });
		await searchScreen
			.getByRole("textbox", { name: prompt.label })
			.fill(other.answer);
		await searchScreen
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
		await expectRows([other.caseName]);
		await page.goBack();
		await expect(menuItem(searching.name)).toBeVisible({ timeout: 20_000 });
		// The entry of the first search: its query runs again, with the
		// second search's answers.
		await page.goBack();
		await expectRows([other.caseName]);
		await expect(
			main.getByRole("button", { name: "Search again" }),
		).toBeVisible();
	});
});

/**
 * A list that opens on Results lets the worker's search go once the worker
 * leaves it, as Web Apps does. A crumb keeps only the queries recorded
 * before the screen it names (`utils.js::CloudcareUrl.spliceSelections`), so
 * the clinic's crumb leaves Patients' query behind, and opening Patients
 * again from the clinic carries no query: Formplayer runs the menu's default
 * search (`MenuSessionRunnerService.java::handleQueryScreen`). A submission
 * clears every query (`CloudcareUrl.onSubmit`), so the list a form returns
 * to runs its default search too (`lib/preview/searchStanding.ts`). A new
 * Preview run is a new session, so the list runs it again then as well.
 */
test("a list that opens on Results runs its default search again once the worker leaves it", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { clinic, searching, browsing, searched, other, prompt } =
		SEARCH_STANDING_SEED;
	test.setTimeout(120_000);
	const main = page.locator("main");
	const searchScreen = main.getByRole("search", { name: "Search" });
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const menuItem = (name: string) =>
		main.getByRole("button", { name: new RegExp(`^${name}\\b`) });
	const expectRows = async (names: readonly string[]) => {
		await expect(rows).toHaveCount(names.length, { timeout: 20_000 });
		for (const name of names)
			await expect(rows.filter({ hasText: name })).toHaveCount(1);
	};
	const searchFor = async (answer: string) => {
		await main.getByRole("button", { name: "Search again" }).click();
		await expect(searchScreen).toBeVisible({ timeout: 20_000 });
		await searchScreen
			.getByRole("textbox", { name: prompt.label })
			.fill(answer);
		await searchScreen
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
	};

	await openBuilder(page, searchStanding.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();

	await test.step("the worker searches Patients for one patient", async () => {
		await menuItem(clinic.name).click();
		await menuItem(searching.name).click();
		await expectRows([searched.caseName, other.caseName]);
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
	});

	await test.step("after the clinic's crumb, another list and a step back, Patients runs its default search", async () => {
		await pressTrailCrumb(page, clinic.name);
		await menuItem(browsing.name).click({ timeout: 20_000 });
		await expectRows([searched.caseName, other.caseName]);
		await page.goBack();
		await expect(menuItem(browsing.name)).toBeVisible({ timeout: 20_000 });
		await menuItem(searching.name).click();
		await expectRows([searched.caseName, other.caseName]);
	});

	await test.step("a form submitted from a search returns to Patients, which runs its default search", async () => {
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
		await main
			.getByRole("button", {
				name: new RegExp(`^View details for ${searched.caseName}`),
			})
			.click();
		await main
			.getByRole("button", { name: "Continue", exact: true })
			.click({ timeout: 20_000 });
		await menuItem(searching.formName).click({ timeout: 20_000 });
		await main
			.getByRole("button", { name: "Submit", exact: true })
			.click({ timeout: 20_000 });
		await expectRows([searched.caseName, other.caseName]);
	});

	await test.step("history back past the submission returns to the Results the worker searched", async () => {
		// The submission dropped the query from the address it pushed alone
		// (`app.js`'s submit handler, `CloudcareUrl.onSubmit`): the earlier
		// addresses keep theirs, and Web Apps answers the query from the
		// inputs it keeps for it (`Utils.getCurrentQueryInputs`).
		await page.goBack();
		await expect(
			main.getByRole("button", { name: "Submit", exact: true }),
		).toBeVisible({ timeout: 20_000 });
		await page.goBack();
		await expect(menuItem(searching.formName)).toBeVisible({
			timeout: 20_000,
		});
		await page.goBack();
		await expectRows([searched.caseName]);
	});

	await test.step("the crumb of a menu whose forms read the search lets its search go", async () => {
		// The crumb cuts the selections back to Patients, and Web Apps keeps
		// only the queries recorded strictly before it
		// (`CloudcareUrl.spliceSelections`), so Patients' own query goes and
		// Formplayer runs its default search again.
		await main
			.getByRole("button", {
				name: new RegExp(`^View details for ${searched.caseName}`),
			})
			.click();
		await main
			.getByRole("button", { name: "Continue", exact: true })
			.click({ timeout: 20_000 });
		await menuItem(searching.formName).click({ timeout: 20_000 });
		await expect(
			main.getByRole("button", { name: "Submit", exact: true }),
		).toBeVisible({ timeout: 20_000 });
		await pressTrailCrumb(page, searching.name);
		await expectRows([searched.caseName, other.caseName]);
	});

	await test.step("leaving Preview and entering it again, Patients runs its default search for the new session", async () => {
		// A new Preview run is a new session, whose query screen Formplayer
		// builds afresh and runs the default search on (`handleQueryScreen`),
		// though the list's settings are unchanged and Preview kept the
		// screen (`caseListPhase.ts::caseListDefaultSearchOpening`).
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
		await page
			.getByRole("button", { name: "Back to edit", exact: true })
			.click();
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expectRows([searched.caseName, other.caseName]);
		await expect(
			main.getByRole("button", { name: "Search again" }),
		).toBeVisible();
	});
});

/**
 * Every list's search lets go by the one rule, and so does a Search screen
 * the worker asked for again. Web Apps keeps each on the page's address as
 * query data (`utils.js::CloudcareUrl.setQueryData`): a Search action's
 * query as much as a query the menu's forms read, and Search again's
 * `force_manual_search`. Home (`clearExceptApp`), a submission
 * (`CloudcareUrl.onSubmit`) and a new session hold none of it, so
 * Formplayer runs the menu's default search again
 * (`MenuSessionRunnerService.java::handleQueryScreen`: `autoSearch` is
 * `doDefaultSearch() && !forceManualSearch`). Preview keeps each list's
 * screen when the worker leaves it, so each step returns to the very
 * screen that held the search or the Search screen
 * (`lib/preview/searchStanding.ts::previewSearchRunFollows`,
 * `previewSearchReopened`).
 */
test("a list lets its Search action's search, and a Search screen asked for again, go as Web Apps does", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { clinic, searching, finding, searched, other, prompt } =
		SEARCH_STANDING_SEED;
	test.setTimeout(150_000);
	const main = page.locator("main");
	const searchScreen = main.getByRole("search", { name: "Search" });
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const menuItem = (name: string) =>
		main.getByRole("button", { name: new RegExp(`^${name}\\b`) });
	const expectRows = async (names: readonly string[]) => {
		await expect(rows).toHaveCount(names.length, { timeout: 20_000 });
		for (const name of names)
			await expect(rows.filter({ hasText: name })).toHaveCount(1);
	};
	const expectDefaultSearch = async () => {
		await expectRows([searched.caseName, other.caseName]);
		await expect(searchScreen).toBeHidden();
		await expect(
			main.getByRole("button", { name: "Search again" }),
		).toBeVisible();
	};
	const searchAgain = async () => {
		await main.getByRole("button", { name: "Search again" }).click();
		await expect(searchScreen).toBeVisible({ timeout: 20_000 });
	};
	const searchFor = async (answer: string) => {
		await searchAgain();
		await searchScreen
			.getByRole("textbox", { name: prompt.label })
			.fill(answer);
		await searchScreen
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
	};
	const openFrom = async (list: string) => {
		await pressTrailCrumb(page, "Home");
		await menuItem(clinic.name).click({ timeout: 20_000 });
		await menuItem(list).click({ timeout: 20_000 });
	};

	await openBuilder(page, searchStanding.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();

	await test.step("a Search action's search goes at Home, and its list runs its default search again", async () => {
		await menuItem(clinic.name).click();
		await menuItem(finding.name).click();
		await expectDefaultSearch();
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
		await openFrom(finding.name);
		await expectDefaultSearch();
	});

	await test.step("a Search action's search goes on the crumb of the menu above its list", async () => {
		// The crumb cuts the selections back to Clinic, and Web Apps keeps only
		// the queries recorded strictly before the cut
		// (`CloudcareUrl.spliceSelections`), so the list's query goes with it.
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
		await pressTrailCrumb(page, clinic.name);
		await menuItem(finding.name).click({ timeout: 20_000 });
		await expectDefaultSearch();
	});

	await test.step("a form submitted from a Search action's search returns to its list, which runs its default search", async () => {
		await searchFor(searched.answer);
		await expectRows([searched.caseName]);
		await main
			.getByRole("button", {
				name: new RegExp(`^View details for ${searched.caseName}`),
			})
			.click();
		await main
			.getByRole("button", { name: "Continue", exact: true })
			.click({ timeout: 20_000 });
		await menuItem(finding.formName).click({ timeout: 20_000 });
		await main
			.getByRole("button", { name: "Submit", exact: true })
			.click({ timeout: 20_000 });
		await expectDefaultSearch();
	});

	await test.step("Search again's Search screen goes at Home, and the list runs its default search", async () => {
		await openFrom(searching.name);
		await expectDefaultSearch();
		await searchAgain();
		await openFrom(searching.name);
		await expectDefaultSearch();
	});

	await test.step("Search again's Search screen goes with the Preview session, and the next one runs the default search", async () => {
		await searchAgain();
		await page
			.getByRole("button", { name: "Back to edit", exact: true })
			.click();
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expectDefaultSearch();
	});
});

async function openDesktopSearch(
	page: Page,
	searchStanding: { appId: string; route: string },
	menu:
		| typeof SEARCH_STANDING_SEED.searching
		| typeof SEARCH_STANDING_SEED.finding,
) {
	const { clinic, prompt } = SEARCH_STANDING_SEED;
	const editor = await openWorkflowSetting(
		page,
		buildUrl(searchStanding.route, {
			kind: "search-config",
			moduleUuid: menu.moduleUuid,
		}),
	);
	const saved = page.waitForResponse(
		(response) =>
			response.request().method() === "PUT" &&
			new URL(response.url()).pathname ===
				`/api/apps/${searchStanding.appId}` &&
			(response.request().postData() ?? "").includes('"searchOnClear":true'),
	);
	await editor.setting
		.getByRole("switch", { name: /^Search again after clearing/ })
		.click();
	expect((await saved).ok()).toBe(true);
	await openBuilder(page, searchStanding.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const main = page.locator("main");
	const menuItem = (name: string) =>
		main.getByRole("button", { name: new RegExp(`^${name}\\b`) });
	await menuItem(clinic.name).click();
	await menuItem(menu.name).click();
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	await expect(rows).toHaveCount(2);
	const search = main.getByRole("search", { name: "Search" });
	const answer = search.getByRole("textbox", { name: prompt.label });
	return { main, menuItem, rows, search, answer };
}

async function continueWithPendingAnswer(
	page: Page,
	{ main, search, answer }: Awaited<ReturnType<typeof openDesktopSearch>>,
	next: string,
) {
	const proceed = main.getByRole("button", { name: "Continue", exact: true });
	await expect(proceed).toBeVisible();
	// Wide enough for side-by-side Search and Details. The menu reached
	// from Details has no sidebar to submit another patient's search.
	await expect(search).toBeVisible();
	await proceed.click({ trial: true });
	// Continue covers the field before its 300 ms typing delay expires.
	// Keyboard activation works while animation frames are paused.
	await page.clock.pauseAt(new Date("2026-01-01T01:00:00Z"));
	try {
		await answer.fill(next);
		await expect(answer).toHaveValue(next);
		await proceed.press("Enter");
		await expect(main.locator("[data-form-menu-case-title]")).toBeVisible();
		await expect(search).toHaveCount(0);
		await expect(
			main.getByRole("button", { name: "Clear search" }),
		).toHaveCount(0);
	} finally {
		await page.clock.resume();
	}
}

test("a desktop form menu replaces Search and Back returns focus to the chosen patient", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { searching, searched, other } = SEARCH_STANDING_SEED;
	await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
	await page.setViewportSize({ width: 1800, height: 900 });
	const desktop = await openDesktopSearch(page, searchStanding, searching);
	const { main, rows, search, answer } = desktop;
	const second = rows
		.nth(1)
		.getByRole("button", { name: /^View details for / });
	await second.click();
	await expect(answer).toHaveValue("");
	await continueWithPendingAnswer(page, desktop, searched.answer);
	await page.goBack();
	await expect(second).toBeFocused();
	// The draft comes back alongside the results of the original search.
	await expect(answer).toHaveValue(searched.answer);
	await expect(rows).toHaveCount(2);
	await expect(rows.filter({ hasText: searched.caseName })).toHaveCount(1);
	await expect(rows.filter({ hasText: other.caseName })).toHaveCount(1);
	await search
		.getByRole("button", { name: "Search All Cases", exact: true })
		.click();
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText(searched.caseName);
	await main.getByRole("button", { name: "Clear search" }).click();
	await expect(answer).toHaveValue("");
	await expect(rows).toHaveCount(2);
});

/** Delay the real response for one patient query. Other reads proceed normally. */
async function holdPatientResults(
	page: Page,
	moduleUuid: string,
	value: string,
) {
	const manifest = JSON.parse(
		readFileSync(".next/server/server-reference-manifest.json", "utf8"),
	) as {
		node: Record<string, { filename: string; exportedName: string }>;
	};
	const loadCases = new Set(
		Object.entries(manifest.node)
			.filter(
				([, action]) =>
					action.filename === "lib/preview/engine/caseDataBinding.ts" &&
					action.exportedName === "loadCasesAction",
			)
			.map(([id]) => id),
	);
	expect(loadCases.size).toBeGreaterThan(0);
	const requests = removableRoutes(page);
	const release = Promise.withResolvers<void>();
	const queries: (string | undefined)[] = [];
	let status: number | undefined;
	let delivered = false;
	await requests.route("**/build/**", async (route) => {
		const request = route.request();
		const actionId = request.headers()["next-action"];
		if (!actionId || !loadCases.has(actionId)) return route.continue();
		const args: unknown = request.postDataJSON();
		const query: unknown = Array.isArray(args) ? args[0] : undefined;
		if (
			typeof query !== "object" ||
			query === null ||
			!("moduleUuid" in query) ||
			query.moduleUuid !== moduleUuid ||
			!("inputValues" in query)
		)
			return route.continue();
		const inputs = query.inputValues as Record<string, string> | undefined;
		const answer = inputs?.[SEARCH_STANDING_SEED.prompt.name];
		queries.push(answer);
		if (answer !== value) return route.continue();
		const response = await route.fetch();
		status = response.status();
		await release.promise;
		await route.fulfill({ response });
		delivered = true;
	});
	return {
		queries,
		waitForResults: () =>
			expect
				.poll(() => ({ queries, status }))
				.toEqual({ queries: expect.arrayContaining([value]), status: 200 }),
		deliver: async () => {
			release.resolve();
			await expect.poll(() => delivered).toBe(true);
		},
		dispose: async () => {
			release.resolve();
			await requests.removeAll();
		},
	};
}

test("Back from a desktop form menu replays the latest manual search and focuses its first match", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { searching, searched, other } = SEARCH_STANDING_SEED;
	await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
	await page.setViewportSize({ width: 1800, height: 900 });
	const desktop = await openDesktopSearch(page, searchStanding, searching);
	const { rows, search, answer } = desktop;
	const replay = await holdPatientResults(
		page,
		searching.moduleUuid,
		other.answer,
	);
	try {
		await answer.fill(searched.answer);
		await search
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
		await expect(rows).toHaveCount(1);
		await expect(rows.first()).toContainText(searched.caseName);
		expect(replay.queries).toContain(searched.answer);
		const details = rows.getByRole("button", { name: /^View details for / });
		await details.click();
		await expect(answer).toHaveValue(searched.answer);
		await continueWithPendingAnswer(page, desktop, other.answer);

		// Back replays a manual query with the latest answers. The original
		// patient is absent, so the first match must receive focus on arrival.
		expect(replay.queries).not.toContain(other.answer);
		await page.goBack();
		await expect(answer).toHaveValue(other.answer);
		await replay.waitForResults();
		await expect(rows.filter({ hasText: other.caseName })).toHaveCount(0);
		// Let the returning pane's first focus frame run without the new row.
		await page.evaluate(
			() =>
				new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
		);
		await replay.deliver();
		await expect(rows).toHaveCount(1);
		await expect(rows.first()).toContainText(other.caseName);
		await expect(details).toBeFocused();
	} finally {
		await replay.dispose();
	}
});

test("clearing a completed desktop search requests all matches and keeps the cleared answers on Back", {
	tag: "@seed:search-standing",
}, async ({ scenario, page }) => {
	const { searchStanding } = seedFor(scenario, "search-standing");
	const { finding, searched, other } = SEARCH_STANDING_SEED;
	await page.setViewportSize({ width: 1280, height: 900 });
	const { main, menuItem, rows, search, answer } = await openDesktopSearch(
		page,
		searchStanding,
		finding,
	);
	await answer.fill(searched.answer);
	await search
		.getByRole("button", { name: "Search All Cases", exact: true })
		.click();
	await expect(rows).toHaveCount(1);
	await expect(rows.first()).toContainText(searched.caseName);
	await main.getByRole("button", { name: "Clear search" }).click();
	await expect(answer).toHaveValue("");
	await expect(rows).toHaveCount(2);
	await expect(rows.filter({ hasText: other.caseName })).toHaveCount(1);
	// Return an actual older query after Clear, including when the worker has
	// already left the list. The response must never reopen its results or errors.
	for (const leave of [false, true]) {
		const older = await holdPatientResults(
			page,
			finding.moduleUuid,
			other.answer,
		);
		try {
			await answer.fill(other.answer);
			await search
				.getByRole("button", { name: "Search All Cases", exact: true })
				.click();
			await older.waitForResults();
			await main.getByRole("button", { name: "Clear search" }).click();
			if (leave) await page.goBack();
			await older.deliver();
			if (leave) {
				await expect(menuItem(finding.name)).toBeVisible();
				await page.goForward();
			}
			await expect(answer).toHaveValue("");
			await expect(rows).toHaveCount(2);
		} finally {
			await older.dispose();
		}
	}
	await page.goBack();
	await expect(menuItem(finding.name)).toBeVisible();
	await page.goForward();
	await expect(rows).toHaveCount(2);
	await expect(answer).toHaveValue("");
});

test("an Advanced menu opens the restored list from Home with inline Search saved", {
	tag: "@seed:advanced-inline-search",
}, async ({ page, scenario }) => {
	const {
		advancedInlineSearch: { appId },
	} = seedFor(scenario, "advanced-inline-search");
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const preview = page.locator("main[data-preview-scroll-container]");
	await preview.getByRole("button", { name: "Start", exact: true }).click();
	await preview.getByRole("button", { name: /^Household visits/ }).click();
	await expect(
		preview.getByText("Cedar household", { exact: true }),
	).toBeVisible();
	await expect(preview.getByRole("search", { name: "Search" })).toHaveCount(0);
});
