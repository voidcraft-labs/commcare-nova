/**
 * A form stands on the Search the worker ran, across edits to the app.
 *
 * A form opens on a Search only where the saved app is the document that
 * Search ran on (`submissionSearchFrames.ts`). After an edit, whoever saves
 * it, Preview runs the Search the worker stands on again for the edited app
 * with the same answers (`StandingSearchKeeper.tsx`), and a form opens on what
 * that run finds without the worker searching again. Here the worker searches,
 * finds nothing and opens the registration the menu offers. The author saves
 * an edit from another tab while the worker is in the form, and Clear form's
 * fresh entry opens on the Search run again. Back on Results, another saved
 * edit arrives, and Register opens the form again on the run for that one.
 * Then an edit renames the search field the worker answered: that Search can't
 * run again as it was, so the form says so with Search again in place of
 * Reopen form. Search again opens the menu's Search screen
 * (`menuProjection.ts::previewSearchAgainReturn`), and the Search the worker
 * runs there opens the form again, which then submits on it.
 */

import type { APIRequestContext } from "@playwright/test";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { attachErrorGuard, closePageWithUnload } from "../../lib/errorGuard";
import { FORMS_READ_SEARCH_SEED } from "../../lib/formsReadSearchSeed";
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

test("a form opens on its Search run again after each edit, and searches again where the Search changed", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page, baseURL }) => {
	test.setTimeout(150_000);
	const fixture = seedFor(scenario, "forms-read-search").formsReadSearch;
	if (fixture === undefined)
		throw new Error("Forms-read-search fixture missing");
	const { moduleUuid, searchInputs, prompt, register, unmatchedName } =
		FORMS_READ_SEARCH_SEED;
	const main = page.locator("main");
	const searchScreen = main.getByRole("search", { name: "Search" });
	const nameInput = searchScreen.getByRole("textbox", { name: prompt.label });
	const runSearch = searchScreen.getByRole("button", {
		name: "Search All Cases",
		exact: true,
	});
	const noMatches = main.getByRole("heading", {
		name: "No cases match your search",
		level: 2,
	});
	const registerAction = main.getByRole("button", {
		name: register.actionLabel,
		exact: true,
	});
	// The running question is "Question 1. Name", marked required where the
	// case's name comes from it; the form's own title input is "Form name".
	const formName = main.getByRole("textbox", {
		name: new RegExp(`^Question 1\\. ${register.nameFieldLabel}\\b`),
	});
	const searchAgain = main.getByRole("button", {
		name: "Search again",
		exact: true,
	});
	const reopenForm = main.getByRole("button", {
		name: "Reopen form",
		exact: true,
	});
	const clearForm = main.getByRole("button", {
		name: "Clear form",
		exact: true,
	});

	await test.step("the worker registers from an empty Search", async () => {
		await openBuilder(page, fixture.routes.searchConfig);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(nameInput).toBeVisible({ timeout: 20_000 });
		await nameInput.fill(unmatchedName);
		await runSearch.click();
		await expect(noMatches).toBeVisible({ timeout: 20_000 });
		await registerAction.click();
		await expect(formName).toHaveValue(unmatchedName, { timeout: 20_000 });
	});

	await test.step("after an edit saved from another tab, a fresh entry opens on the Search run again", async () => {
		const edited = `${register.formName} today`;
		const peer = await page.context().newPage();
		const peerGuard = await attachErrorGuard(peer, baseURL);
		try {
			await openBuilder(peer, fixture.routes.registerForm);
			const title = peer.locator('[data-testid="editable-title"]').visible();
			await expect(title).toHaveValue(register.formName, { timeout: 20_000 });
			const saved = peer.waitForResponse(
				(response) =>
					response.request().method() === "PUT" &&
					new URL(response.url()).pathname === `/api/apps/${fixture.appId}`,
			);
			await title.fill(edited);
			await title.press("Enter");
			expect((await saved).ok()).toBe(true);
			await closePageWithUnload(peer);
			await peerGuard.assertNoErrors();
		} finally {
			await closePageWithUnload(peer);
		}
		// The running form folds the edit in and keeps the entry it opened.
		await expect(
			main.getByRole("textbox", { name: "Form name", exact: true }),
		).toHaveValue(edited, { timeout: 20_000 });
		await expect(formName).toHaveValue(unmatchedName);
		await clearForm.click();
		await expect(formName).toHaveValue(unmatchedName, { timeout: 20_000 });
		await expect(searchAgain).toHaveCount(0);
		await expect(reopenForm).toHaveCount(0);
	});

	await test.step("an edit that arrives while the worker is on Results opens Register on the Search run again", async () => {
		await page.goBack();
		await expect(noMatches).toBeVisible({ timeout: 20_000 });
		const renamed = "Clients";
		await saveEdit(page.context().request, fixture.appId, [
			{ kind: "updateModule", uuid: moduleUuid, patch: { name: renamed } },
		]);
		await expect(main.locator("[data-results-title]")).toHaveText(renamed, {
			timeout: 20_000,
		});
		await expect(noMatches).toBeVisible();
		await registerAction.click();
		await expect(formName).toHaveValue(unmatchedName, { timeout: 20_000 });
		await expect(searchAgain).toHaveCount(0);
	});

	await test.step("an edit that renames the field the worker answered asks them to search again", async () => {
		const snapshot = await page
			.context()
			.request.get(`/api/apps/${fixture.appId}`);
		expect(snapshot.ok()).toBe(true);
		const { blueprint } = (await snapshot.json()) as {
			blueprint: {
				modules: Record<
					string,
					{
						caseListConfig: {
							searchInputs: { uuid: string; name: string }[];
						};
					}
				>;
			};
		};
		const field = blueprint.modules[
			moduleUuid
		].caseListConfig.searchInputs.find(
			(input) => input.uuid === searchInputs.patientName,
		);
		if (field === undefined)
			throw new Error("The name search field is missing.");
		const { uuid: _uuid, ...content } = field;
		await saveEdit(page.context().request, fixture.appId, [
			{
				kind: "updateSearchInput",
				moduleUuid,
				uuid: searchInputs.patientName,
				searchInput: { ...content, name: `${prompt.name}_part` },
			},
		]);
		await clearForm.click();
		await expect(
			main.getByText(
				"This app's Search changed after you searched, so that Search can't supply this form. You can run Search again.",
				{ exact: true },
			),
		).toBeVisible({ timeout: 20_000 });
		await expect(searchAgain).toBeVisible();
		await expect(reopenForm).toHaveCount(0);
		await expect(formName).toHaveCount(0);
	});

	await test.step("Search again opens the menu's Search, and the new Search opens the form", async () => {
		await searchAgain.click();
		await expect(searchScreen).toBeVisible({ timeout: 20_000 });
		await expect(main.locator("[data-results-title]")).toHaveCount(0);
		await nameInput.fill(unmatchedName);
		await runSearch.click();
		await expect(noMatches).toBeVisible({ timeout: 20_000 });
		await registerAction.click();
		await expect(formName).toHaveValue(unmatchedName, { timeout: 20_000 });
		await main.getByRole("button", { name: "Submit", exact: true }).click();
		// The submission stands on the new Search: Results with no row, the
		// Search holding the case it registered.
		await expect(main.locator("[data-results-title]")).toBeVisible({
			timeout: 20_000,
		});
		await expect(
			main.getByRole("list", { name: "Cases" }).getByRole("listitem"),
		).toHaveCount(0);
		await expect(registerAction).toHaveCount(0);
	});
});
