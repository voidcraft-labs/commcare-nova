/**
 * A form whose Search no longer stands for it offers Search again.
 *
 * A form opens on the Search the worker ran only where the saved app is the
 * document that Search ran on (`submissionSearchFrames.ts`). Here the worker
 * searches, finds nothing and opens the registration the menu offers, and
 * the author saves an edit to the app from another tab. Clear form starts a
 * fresh entry, whose opening is asked for on the edited app: its Search is no
 * evidence for it, and the form says so with Search again in place of Reopen
 * form, since reopening would name the same Search. Search again opens the menu's
 * Search screen (`menuProjection.ts::previewSearchAgainReturn`: the form's
 * own menu, the list it returns to), and the Search the worker runs there
 * opens the form again, which then submits on it.
 */

import { expect, seedFor, test } from "../../lib/appFixtures";
import { attachErrorGuard, closePageWithUnload } from "../../lib/errorGuard";
import { FORMS_READ_SEARCH_SEED } from "../../lib/formsReadSearchSeed";
import { openBuilder } from "../../lib/pageLoads";

test("a form whose Search an edit retired searches again and opens on the new Search", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page, baseURL }) => {
	test.setTimeout(120_000);
	const fixture = seedFor(scenario, "forms-read-search").formsReadSearch;
	if (fixture === undefined)
		throw new Error("Forms-read-search fixture missing");
	const { prompt, register, unmatchedName } = FORMS_READ_SEARCH_SEED;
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

	await test.step("after an edit saved from another tab, a fresh entry finds its Search behind", async () => {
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
		await main.getByRole("button", { name: "Clear form", exact: true }).click();
		await expect(
			main.getByText(
				"The Search that supplied this form is no longer available. You can run Search again and reopen the form.",
				{ exact: true },
			),
		).toBeVisible({ timeout: 20_000 });
		await expect(searchAgain).toBeVisible();
		await expect(
			main.getByRole("button", { name: "Reopen form", exact: true }),
		).toHaveCount(0);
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
