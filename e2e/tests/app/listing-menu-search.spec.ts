/**
 * A menu that lists another menu's forms runs a Search of its own, and a
 * form opened from it stands on that Search across an edit to the app.
 *
 * The listing menu stores no case type: its Results list sends the app with
 * the listed menu's case type and selection carried onto it, and its
 * response is kept for that document (`workerModule.ts::searchResultsDocument`).
 * Every reader of that response names the same document: the form's opening
 * (`FormEntryScreen`), the Search it reads (`useSearchResultsSnapshot`), the
 * run for an edited app (`StandingSearchKeeper`) and the submission's read
 * (`submissionSearchFrames.ts`). Named any other way the response is never
 * current, and the form waits on a run that never comes. Here the worker
 * registers a patient from the Patients menu, searches for them from
 * "Patients again", and opens Visit, whose question starts at the name they
 * searched for. An edit saved while the form is open has the Search run
 * again for the edited app, and Clear form's fresh entry opens on that run;
 * the form then submits on it.
 */

import type { APIRequestContext } from "@playwright/test";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import {
	FORMS_READ_SEARCH_LISTING,
	FORMS_READ_SEARCH_SEED,
	formsReadSearchListingEdit,
} from "../../lib/formsReadSearchSeed";
import { openBuilder } from "../../lib/pageLoads";

/** Save `mutations` to the app as another tab of the same member does. */
async function saveEdit(
	request: APIRequestContext,
	appId: string,
	mutations: readonly unknown[],
) {
	const saved = await request.put(`/api/apps/${appId}`, {
		data: { batchId: crypto.randomUUID(), mutations },
	});
	expect(saved.ok(), await saved.text()).toBe(true);
}

test("a form opened from a menu listing another menu's forms stands on that menu's Search across an edit", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page }) => {
	test.setTimeout(150_000);
	const fixture = seedFor(scenario, "forms-read-search").formsReadSearch;
	if (fixture === undefined)
		throw new Error("Forms-read-search fixture missing");
	const { prompt, register, visit, unmatchedName } = FORMS_READ_SEARCH_SEED;
	const listing = FORMS_READ_SEARCH_LISTING;
	const main = page.locator("main");
	const preview = page.getByRole("button", { name: "Preview", exact: true });
	const searchScreen = main.getByRole("search", { name: "Search" });
	const nameInput = searchScreen.getByRole("textbox", { name: prompt.label });
	const runSearch = searchScreen.getByRole("button", {
		name: "Search All Cases",
		exact: true,
	});
	const submit = main.getByRole("button", { name: "Submit", exact: true });
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const searchedName = main.getByRole("textbox", {
		name: new RegExp(`^Question \\d+\\. ${listing.searchedFieldLabel}\\b`),
	});
	const menuItem = (name: string) =>
		main.getByRole("button", { name: new RegExp(`^${name}\\b`) });

	await test.step("the app gains a menu listing Patients' forms with a Search of its own", async () => {
		await saveEdit(
			page.context().request,
			fixture.appId,
			formsReadSearchListingEdit(),
		);
	});

	await test.step("the worker registers a patient from the Patients menu", async () => {
		await openBuilder(page, fixture.routes.searchConfig);
		await preview.click();
		await expect(nameInput).toBeVisible({ timeout: 20_000 });
		await nameInput.fill(unmatchedName);
		await runSearch.click();
		await main
			.getByRole("button", { name: register.actionLabel, exact: true })
			.click({ timeout: 20_000 });
		await expect(
			main.getByRole("textbox", {
				name: new RegExp(`^Question 1\\. ${register.nameFieldLabel}\\b`),
			}),
		).toHaveValue(unmatchedName, { timeout: 20_000 });
		await submit.click();
		await expect(main.locator("[data-results-title]")).toBeVisible({
			timeout: 20_000,
		});
	});

	await test.step("Visit opened from Patients again starts at the name searched there", async () => {
		await openBuilder(
			page,
			buildUrl(`/build/${fixture.appId}`, {
				kind: "cases",
				moduleUuid: listing.moduleUuid,
			}),
		);
		await preview.click();
		await expect(nameInput).toBeVisible({ timeout: 20_000 });
		await nameInput.fill(unmatchedName);
		await runSearch.click();
		await expect(rows).toHaveCount(1, { timeout: 20_000 });
		await expect(rows.filter({ hasText: unmatchedName })).toHaveCount(1);
		await main
			.getByRole("button", {
				name: new RegExp(`^View details for ${unmatchedName}`),
			})
			.click();
		await main
			.getByRole("button", { name: "Continue", exact: true })
			.click({ timeout: 20_000 });
		await menuItem(visit.formName).click({ timeout: 20_000 });
		await expect(searchedName).toHaveValue(unmatchedName, {
			timeout: 20_000,
		});
	});

	await test.step("after an edit, a fresh entry opens on the Search run again for the edited app", async () => {
		await saveEdit(page.context().request, fixture.appId, [
			{
				kind: "renameModule",
				uuid: listing.moduleUuid,
				newId: "Patients listed",
			},
		]);
		// The running form folds the edit in before its fresh entry opens.
		await expect(page.getByText("Patients listed").first()).toBeVisible({
			timeout: 20_000,
		});
		await main
			.getByRole("button", { name: "Clear form", exact: true })
			.click({ timeout: 20_000 });
		await expect(searchedName).toHaveValue(unmatchedName, {
			timeout: 20_000,
		});
		await expect(
			main.getByRole("button", { name: "Search again", exact: true }),
		).toHaveCount(0);
		await expect(
			main.getByRole("button", { name: "Reopen form", exact: true }),
		).toHaveCount(0);
		await submit.click();
		await expect(searchedName).toHaveCount(0, { timeout: 20_000 });
	});
});
