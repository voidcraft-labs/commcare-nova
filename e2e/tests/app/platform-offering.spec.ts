import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";

/** Android's picker line (`platformPickerLine`): what withholds the choice,
 *  then the way forward. */
const ANDROID_PICKER_LINE =
	"Not available on Android. You can change where this app runs in App settings.";

test("a choice Android can't run is offered disabled, with its line", {
	tag: "@seed:workspace",
}, async ({ scenario, page }) => {
	const seed = seedFor(scenario, "workspace");
	const routes = seed.caseWorkspace.routes;

	// Search settings: Forms read the search, which both platforms run.
	await openBuilder(page, routes.search);
	await expect(
		page.getByRole("heading", { name: "Search", level: 1 }),
	).toBeVisible({ timeout: 20_000 });
	await page.locator("[data-case-search-panel]").click();
	const formsReadSearch = page.locator("[data-forms-read-search]");
	// Android runs forms that read the search, differently: the switch is
	// offered, without Android's line (proof/android/test_case_lists.py).
	await expect(
		formsReadSearch.getByRole("switch", { name: /^Forms read the search/ }),
	).toBeEnabled();
	await expect(formsReadSearch).not.toContainText(ANDROID_PICKER_LINE);

	// The Last visit Search field's Date picker type.
	await page
		.locator("[data-case-search-field]")
		.filter({ hasText: "Last visit" })
		.click();
	await page.getByRole("button", { name: /^Search field \d+ type:/ }).click();
	const datePicker = page.getByRole("menuitemradio", { name: /^Date picker/ });
	await expect(datePicker).toBeDisabled();
	await expect(datePicker).toContainText(ANDROID_PICKER_LINE);
	await page.keyboard.press("Escape");

	// Results: Several cases.
	await openBuilder(page, routes.results);
	await expect(
		page.getByRole("heading", { name: "Results", level: 1 }),
	).toBeVisible({ timeout: 20_000 });
	const several = page.getByRole("radio", { name: /^Several cases/ });
	await expect(several).toBeDisabled();
	await expect(page.locator("label").filter({ has: several })).toContainText(
		ANDROID_PICKER_LINE,
	);
});

test("forms that read the search no longer strand a change to both platforms", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page }) => {
	const seed = seedFor(scenario, "forms-read-search");
	const fixture = seed.formsReadSearch;
	await openBuilder(page, fixture.routes.results);
	await page.getByRole("button", { name: "App settings", exact: true }).click();
	// Android opens these forms for a case the phone holds and ignores the
	// registration after an empty Search (proof/android/test_case_lists.py),
	// so the app is born on both platforms and CommCare Connect, which runs
	// on Android, is offered.
	const both = page.getByRole("radio", { name: /^Web Apps and Android/ });
	await expect(both).toBeChecked();
	const connect = page.getByRole("group", { name: "CommCare Connect" });
	await expect(connect.getByRole("switch", { name: "Learn" })).toBeEnabled();
	const saved = (runsOnlyOn: string) =>
		page.waitForResponse((response) => {
			const request = response.request();
			const body = request.postData() ?? "";
			return (
				new URL(response.url()).pathname === `/api/apps/${fixture.appId}` &&
				request.method() === "PUT" &&
				body.includes('"kind":"setAppSettings"') &&
				body.includes(`"runsOnlyOn":${runsOnlyOn}`)
			);
		});
	// Narrowing to Web Apps and widening back are both plain changes.
	const narrowed = saved('"web-apps"');
	await page.locator('[data-platform-choice="web-apps"]').click();
	expect((await narrowed).ok()).toBe(true);
	await expect(
		page.getByRole("radio", { name: /^Web Apps only/ }),
	).toBeChecked();
	const widened = saved("null");
	await page.locator('[data-platform-choice="both"]').click();
	expect((await widened).ok()).toBe(true);
	await expect(page.locator("[data-platform-refusal]")).toHaveCount(0);
	await expect(both).toBeChecked();
});

test("a change that strands what Android can't run lists it and opens its place", {
	tag: "@seed:automatic-case-selection",
}, async ({ scenario, page }) => {
	const {
		automaticCaseSelection: { appId, firstMenuCaseList },
	} = seedFor(scenario, "automatic-case-selection");
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "App settings", exact: true }).click();
	await expect(
		page.getByRole("radio", { name: /^Web Apps only/ }),
	).toBeChecked();
	// Each menu lets workers choose several cases, which Android can't do.
	await page.locator('[data-platform-choice="both"]').click();
	const block = page.locator("[data-platform-refusal]");
	await expect(block).toContainText(/Android can't run/);
	const row = block
		.locator("li")
		.filter({ hasText: "All batch cases" })
		.filter({ hasText: "lets workers choose several cases" });
	await row.getByRole("button", { name: /^Open All batch cases/ }).click();
	await expect(page).toHaveURL(
		new URL(firstMenuCaseList, page.url()).toString(),
	);
	await expect(block).toBeVisible();
	await expect(
		page.getByRole("radio", { name: /^Web Apps only/ }),
	).toBeChecked();
});
