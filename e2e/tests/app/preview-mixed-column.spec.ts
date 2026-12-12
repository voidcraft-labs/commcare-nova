import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";
import { MIXED_COLUMN_SEED } from "../../lib/previewRuntimeSeeds";

test.use({ locale: "en-US", timezoneId: "UTC" });

test("an edited Search calculation shows its chosen value on Android Results and Details", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	const { moduleUuid, columnUuid } = MIXED_COLUMN_SEED;
	const main = page.locator("main");
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const appointment = (name: string, value: string) =>
		rows
			.filter({ has: page.getByText(name, { exact: true }) })
			.locator(`[data-case-result-field="${columnUuid}"]`)
			.getByText(value, { exact: true });
	const detail = main.locator(
		`[data-case-detail-field="${columnUuid}"] [data-case-detail-value]`,
	);

	await test.step("edit the fallback comparison", async () => {
		await openBuilder(
			page,
			buildUrl(`/build/${appId}`, { kind: "cases", moduleUuid }),
		);
		await page
			.getByRole("button", { name: "Appointment", exact: true })
			.click();
		await page.getByRole("button", { name: "Condition isn't" }).click();
		const [saved] = await Promise.all([
			page.waitForResponse(
				(response) =>
					response.request().method() === "PUT" &&
					new URL(response.url()).pathname === `/api/apps/${appId}`,
			),
			page.getByRole("menuitem", { name: /^is Exactly this value/ }).click(),
		]);
		expect(saved.ok()).toBe(true);
		await expect(
			page.getByRole("button", { name: "Condition is", exact: true }),
		).toBeVisible();
		await reloadBuilder(page);
	});

	await test.step("the device list formats the date", async () => {
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(rows).toHaveCount(5);
		await expect(appointment("Ada", "January 1, 2026")).toBeVisible();
	});

	await test.step("Search shows each chosen value as text", async () => {
		const search = main.getByRole("search", { name: "Search All Cases" });
		await search.getByRole("textbox", { name: "Patient name" }).fill("A");
		await search.getByRole("button", { name: "Search All Cases" }).click();
		await expect(rows).toHaveCount(4);
		await expect(appointment("Ada", "2026-01-01")).toBeVisible();
		await expect(appointment("Amina", "pending")).toBeVisible();
		await expect(appointment("Ana", "No value")).toHaveCount(1);
		await expect(appointment("Asha", "true")).toBeVisible();
	});

	await test.step("the direct link opens without a Search", async () => {
		await main.getByRole("button", { name: /^View details for Ada\b/ }).click();
		await expect(detail).toHaveText("2026-01-01");
		await expect(page).toHaveURL(/\/cases\//);
		await openBuilder(page, page.url());
		await expect(detail).toHaveText("January 1, 2026");
	});
});
