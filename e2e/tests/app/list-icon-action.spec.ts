import type { Page } from "@playwright/test";
import { Pool } from "pg";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";

// ProjectMediaResource adds the current scope to the URL. Match only the
// seeded object's path so the library and other assets still use the server.
async function serveIcon(
	page: Page,
	fixture: { assetId: string; bytes: string },
) {
	await page.route(
		(url) => url.pathname === `/api/media/${fixture.assetId}`,
		(route) =>
			route.fulfill({
				contentType: "image/png",
				body: Buffer.from(fixture.bytes, "base64"),
			}),
	);
}

test("a Results icon updates only the clicked record and returns to the list", {
	tag: "@seed:list-icon-action",
}, async ({ page, scenario }) => {
	const { listIconAction: fixture } = seedFor(scenario, "list-icon-action");
	await serveIcon(page, fixture);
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
	await serveIcon(page, fixture);
	await openBuilder(page, fixture.groupedRoute);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const rows = page.locator("main [data-case-tile-group-rows]").filter({
		has: page.locator('[data-case-tile="results"]:nth-child(2)'),
	});
	await expect(rows).toHaveCount(1);
	const members = rows.locator('[data-case-tile="results"]');
	await expect(members).toHaveCount(2);
	const action = members.nth(1).getByRole("button", {
		name: "Record visit",
		exact: true,
	});
	await expect(action).toBeEnabled();

	const connectionString = process.env.NOVA_DB_LOCAL_URL;
	if (!connectionString)
		throw new Error("This journey needs the local smoke database.");
	const pool = new Pool({ connectionString });
	const values = async () =>
		(
			await pool.query(
				`SELECT case_name, properties->>'visit_state' AS state
			FROM cases WHERE app_id = $1 AND case_type = 'visit' ORDER BY case_name`,
				[fixture.groupedAppId],
			)
		).rows;
	try {
		expect(await values()).toEqual([
			{ case_name: "First visit", state: "ready" },
			{ case_name: "Group visit", state: "ready" },
			{ case_name: "Second visit", state: "ready" },
		]);
		await action.click();
		await expect.poll(values).toEqual([
			{ case_name: "First visit", state: "ready" },
			{ case_name: "Group visit", state: "reviewed" },
			{ case_name: "Second visit", state: "ready" },
		]);
		await expect(
			page.getByRole("main").getByRole("heading", { name: "Visits" }),
		).toBeVisible();
	} finally {
		await pool.end();
	}
});

test("a stopped cross-menu Results icon refreshes the original list without a form submission", {
	tag: "@seed:list-icon-action",
}, async ({ page, scenario }) => {
	const { listIconAction: fixture } = seedFor(scenario, "list-icon-action");
	await serveIcon(page, fixture);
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
