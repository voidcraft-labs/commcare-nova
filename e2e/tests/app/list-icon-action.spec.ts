import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";

test("a Results icon updates only the clicked record and returns to the list", {
	tag: "@seed:list-icon-action",
}, async ({ page, scenario }) => {
	const { listIconAction: fixture } = seedFor(scenario, "list-icon-action");
	// Serve this Project's seeded image in place of its object store.
	await page.route(`**/api/media/${fixture.assetId}`, (route) =>
		route.fulfill({
			contentType: "image/png",
			body: Buffer.from(fixture.bytes, "base64"),
		}),
	);
	await openBuilder(page, fixture.route);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const row = (name: string) =>
		page.locator("main [data-case-result-row]").filter({ hasText: name });
	const first = row("First visit");
	const second = row("Second visit");
	const action = (item: typeof first) =>
		item.getByRole("button", { name: "Record visit", exact: true });
	await expect(action(first)).toBeEnabled();
	await expect(first.getByText("ready", { exact: true })).toBeVisible();
	await expect(second.getByText("ready", { exact: true })).toBeVisible();
	await action(second).click();
	await expect(second.getByText("visited", { exact: true })).toBeVisible({
		timeout: 20_000,
	});
	await expect(action(second)).toHaveCount(0);
	await expect(action(first)).toBeEnabled();
	await expect(first.getByText("ready", { exact: true })).toBeVisible();
	await reloadBuilder(page);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(second.getByText("visited", { exact: true })).toBeVisible({
		timeout: 20_000,
	});
	await expect(first.getByText("ready", { exact: true })).toBeVisible();
});

test("an imported grouped Results icon applies the Nova edit only to the group case", {
	tag: "@seed:list-icon-action",
}, async ({ page, scenario }) => {
	const { listIconAction: fixture } = seedFor(scenario, "list-icon-action");
	await page.route(`**/api/media/${fixture.groupedAssetId}`, (route) =>
		route.fulfill({
			contentType: "image/png",
			body: Buffer.from(fixture.bytes, "base64"),
		}),
	);
	await openBuilder(page, fixture.groupedRoute);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const card = (name: string) =>
		page.locator("main [data-case-tile-group]").filter({ hasText: name });
	const members = card("Second visit").locator("[data-case-tile-group-rows]");
	const second = members
		.locator('[data-case-tile="results"]')
		.filter({ hasText: "Second visit" });
	const action = second.getByRole("button", {
		name: "Record visit",
		exact: true,
	});
	await expect(action).toBeEnabled();
	await action.click();
	await expect(
		card("Group visit").getByText("reviewed", { exact: true }),
	).toBeVisible();
	await expect(members.getByText("ready", { exact: true })).toHaveCount(2);
	await reloadBuilder(page);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(
		card("Group visit").getByText("reviewed", { exact: true }),
	).toBeVisible();
	await expect(members.getByText("ready", { exact: true })).toHaveCount(2);
});

test("a stopped cross-menu Results icon refreshes the original list without a form submission", {
	tag: "@seed:list-icon-action",
}, async ({ page, scenario }) => {
	const { listIconAction: fixture } = seedFor(scenario, "list-icon-action");
	await page.route(`**/api/media/${fixture.assetId}`, (route) =>
		route.fulfill({
			contentType: "image/png",
			body: Buffer.from(fixture.bytes, "base64"),
		}),
	);
	await openBuilder(page, fixture.rejectedRoute);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /Running as/ }).click();
	await page
		.getByRole("menuitem", { name: "Preview search and map settings" })
		.click();
	const settings = page.getByRole("dialog", {
		name: "Preview search and map settings",
	});
	await settings.getByRole("combobox", { name: "Search destination" }).click();
	await page.getByRole("option", { name: "Local Preview" }).click();
	await expect(settings.getByLabel("Project space time zone")).toHaveValue(
		"UTC",
	);
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();
	const row = (name: string) =>
		page.locator("main [data-case-result-row]").filter({ hasText: name });
	const first = row("First visit");
	const second = row("Second visit");
	const click = second.getByRole("button", {
		name: "Record visit",
		exact: true,
	});
	await expect(first.getByText("ready", { exact: true })).toBeVisible();
	await expect(click).toBeEnabled();
	const original = new URL(page.url()).pathname;
	await click.click();
	await expect(second).toHaveCount(0);
	await expect(first.getByText("ready", { exact: true })).toBeVisible();
	expect(new URL(page.url()).pathname).toBe(original);
	await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
	await reloadBuilder(page);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(second.getByText("ready", { exact: true })).toBeVisible();
});
