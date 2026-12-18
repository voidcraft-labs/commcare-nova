import type { Page } from "@playwright/test";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";
import { MIXED_COLUMN_SEED } from "../../lib/previewRuntimeSeeds";

test.use({ locale: "en-US", timezoneId: "UTC" });

function appointmentList(page: Page) {
	const { columnUuid } = MIXED_COLUMN_SEED;
	const main = page.locator("main");
	const rows = main
		.getByRole("list", { name: "Cases", exact: true })
		.getByRole("listitem");
	const search = main.getByRole("search", { name: "Search All Cases" });
	const submit = search.getByRole("button", { name: "Search All Cases" });
	const ada = main.getByRole("button", { name: /^View details for Ada\b/ });
	const appointment = (name: string, value: string) =>
		rows
			.filter({ has: page.getByText(name, { exact: true }) })
			.locator(`[data-case-result-field="${columnUuid}"]`)
			.getByText(value, { exact: true });
	const detail = main.locator(
		`[data-case-detail-field="${columnUuid}"] [data-case-detail-value]`,
	);
	return { main, rows, search, submit, ada, appointment, detail };
}

test("Android calculates a Results-only field on blank and filtered searches", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	const { moduleUuid } = MIXED_COLUMN_SEED;
	const { main, rows, search, submit, ada, appointment, detail } =
		appointmentList(page);
	await openBuilder(
		page,
		buildUrl(`/build/${appId}`, { kind: "cases", moduleUuid }),
	);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(appointment("Ada", "January 1, 2026")).toBeVisible();
	await submit.click();
	await expect(rows).toHaveCount(5);
	await expect(appointment("Ben", "2026-01-02")).toBeVisible();
	await search.getByRole("textbox", { name: "Patient name" }).fill("A");
	await submit.click();
	await expect(rows).toHaveCount(4);
	await expect(appointment("Ada", "2026-01-02")).toBeVisible();
	await expect(appointment("Amina", "pending")).toBeVisible();
	await expect(appointment("Asha", "false")).toBeVisible();
	await ada.click();
	await expect(
		main.getByRole("button", { name: "Back to results" }),
	).toBeVisible();
	await expect(detail).toHaveCount(0);
});

test("an edited Search calculation shows its chosen value on Android Results and Details", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	const { moduleUuid } = MIXED_COLUMN_SEED;
	const { main, rows, search, submit, ada, appointment, detail } =
		appointmentList(page);

	const savedEdit = (slot: "visibilityPatch" | "searchResultCalculation") =>
		page.waitForResponse((response) => {
			const request = response.request();
			const body = request.postData() ?? "";
			return (
				request.method() === "PUT" &&
				new URL(response.url()).pathname === `/api/apps/${appId}` &&
				body.includes(MIXED_COLUMN_SEED.columnUuid) &&
				body.includes(`"${slot}"`)
			);
		});
	await test.step("also show the appointment on Details", async () => {
		await openBuilder(
			page,
			buildUrl(`/build/${appId}`, { kind: "detail-config", moduleUuid }),
		);
		await page.getByRole("combobox", { name: "Add information" }).click();
		const [saved] = await Promise.all([
			savedEdit("visibilityPatch"),
			page.getByRole("option", { name: /^Appointment\b/ }).click(),
		]);
		expect(saved.ok()).toBe(true);
	});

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
			savedEdit("searchResultCalculation"),
			page.getByRole("menuitem", { name: /^is Exactly this value/ }).click(),
		]);
		expect(saved.ok()).toBe(true);
		await expect(
			page.getByRole("button", { name: "Condition is", exact: true }),
		).toBeVisible();
		await reloadBuilder(page);
	});

	await test.step("the device list and Details use the local date", async () => {
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(rows).toHaveCount(4);
		await expect(appointment("Ada", "January 1, 2026")).toBeVisible();
		await expect(rows.getByText("Ben", { exact: true })).toHaveCount(0);
		await ada.click();
		await expect(detail).toHaveText("January 1, 2026");
		await main.getByRole("button", { name: "Back to results" }).click();
	});

	await test.step("blank Search finds another worker's case", async () => {
		await submit.click();
		await expect(rows).toHaveCount(5);
		await expect(appointment("Ben", "2026-01-02")).toBeVisible();
	});

	await test.step("Search shows each chosen value as text", async () => {
		await search.getByRole("textbox", { name: "Patient name" }).fill("A");
		await submit.click();
		await expect(rows).toHaveCount(4);
		await expect(appointment("Ada", "2026-01-02")).toBeVisible();
		await expect(appointment("Amina", "pending")).toBeVisible();
		await expect(appointment("Ana", "No value")).toHaveCount(1);
		await expect(appointment("Asha", "true")).toBeVisible();
	});

	await test.step("the direct link opens without a Search", async () => {
		await ada.click();
		await expect(detail).toHaveText("2026-01-02");
		await expect(page).toHaveURL(/\/cases\//);
		await openBuilder(page, page.url());
		await expect(detail).toHaveText("January 1, 2026");
	});
});
