import type { Locator, Page } from "@playwright/test";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";
import { MIXED_COLUMN_SEED } from "../../lib/previewRuntimeSeeds";

async function openColumn(page: Page, appId: string, header: string) {
	await openBuilder(
		page,
		buildUrl(`/build/${appId}`, {
			kind: "cases",
			moduleUuid: MIXED_COLUMN_SEED.editorModule,
		}),
	);
	await page.getByRole("button", { name: header, exact: true }).click();
}

async function editAndLeave(field: Locator, text: string) {
	await field.fill(text);
	await expect(field).toBeFocused();
	await expect(field).toHaveValue(text);
	await field.press("Tab");
	await expect(field).not.toBeFocused();
}

// An earlier save to the same column may still be in flight. Each journey
// chooses a final literal that occurs in none of its previous edits.
function finalSave(
	page: Page,
	appId: string,
	columnUuid: string,
	value: number | string,
) {
	return page.waitForResponse((response) => {
		const request = response.request();
		const body = request.postData() ?? "";
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname === `/api/apps/${appId}` &&
			body.includes(columnUuid) &&
			body.includes(`"value":${JSON.stringify(value)}`)
		);
	});
}

function locationRule(page: Page) {
	const branch = page
		.getByText("Use this value", { exact: true })
		.locator("..");
	const source = branch.getByRole("button", { name: /^Value source:/ });
	return {
		source,
		guard: page.getByRole("textbox", { name: "Number value" }).last(),
		coordinates: branch.getByRole("textbox", { name: "Text value" }),
		chooseType: async (name: string) => {
			await source.click();
			await page
				.getByRole("menuitem", { name: /^Value type/ })
				.press("ArrowRight");
			await page.getByRole("menuitem", { name, exact: true }).click();
		},
	};
}

test("a distance rule restores refused coordinates on blur and keeps them after a guard edit", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	await openColumn(page, appId, "Visit location");
	const { coordinates, guard, chooseType } = locationRule(page);
	const confirm = page.getByRole("button", {
		name: "Change value",
		exact: true,
	});
	const refusal = page.getByText(/This list orders cases by distance/);

	// The label cannot come back once this branch decides distance.
	await expect(coordinates).toHaveValue("pending");
	await chooseType("No value");
	await confirm.click();
	await expect(guard).toHaveValue("2");
	await editAndLeave(guard, "1");
	await chooseType("Text");
	await expect(coordinates).toHaveValue("");
	await expect(refusal).toHaveCount(0);

	// A valid draft must survive the same change of value type.
	await editAndLeave(coordinates, "1 2");
	await chooseType("No value");
	await confirm.click();
	await chooseType("Text");
	await expect(coordinates).toHaveValue("1 2");

	await editAndLeave(coordinates, "pending");
	await expect(refusal).toBeVisible();
	await expect(coordinates).toHaveValue("1 2");
	const [saved] = await Promise.all([
		finalSave(page, appId, MIXED_COLUMN_SEED.distanceColumn, 3),
		editAndLeave(guard, "3"),
	]);
	expect(saved.ok()).toBe(true);
	await expect(refusal).toHaveCount(0);
	await openColumn(page, appId, "Visit location");
	await expect(guard).toHaveValue("3");
	await expect(coordinates).toHaveValue("1 2");
});

test("changing the distance source skips a saved label the new guard would select", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	await openColumn(page, appId, "Visit location");
	const { source, coordinates, guard } = locationRule(page);
	await expect(coordinates).toHaveValue("pending");
	await source.click();
	await page
		.getByRole("menuitemradio", { name: "Other case information" })
		.click();
	await page.getByRole("button", { name: "Replace", exact: true }).click();
	await expect(guard).toHaveValue("2");
	await editAndLeave(guard, "1");
	await source.click();
	await page
		.getByRole("menuitemradio", { name: "A value", exact: true })
		.click();
	const [saved] = await Promise.all([
		finalSave(page, appId, MIXED_COLUMN_SEED.distanceColumn, ""),
		page.getByRole("button", { name: "Replace", exact: true }).click(),
	]);
	expect(saved.ok()).toBe(true);
	await expect(coordinates).toHaveValue("");
	await expect(
		page.getByText(/This list orders cases by distance/),
	).toHaveCount(0);
	await openColumn(page, appId, "Visit location");
	await expect(guard).toHaveValue("1");
	await expect(coordinates).toHaveValue("");
});

test("a Search rule restores a refused match but leaves a malformed number to correct", {
	tag: "@seed:mixed-column",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-column");
	await openColumn(page, appId, "Visit status");
	const match = page.getByRole("textbox", { name: "Value to match" }).first();
	const result = page.getByRole("textbox", { name: "Number value" });
	const refusal = page.getByText(/Available only in Web Apps/);

	// Losing the first match would select a Search answer on Android.
	await expect(match).toHaveValue("Ada");
	await editAndLeave(match, "Cora");
	await expect(refusal).toBeVisible();
	await expect(match).toHaveValue("Ada");
	await expect(result).toHaveValue("2");
	await editAndLeave(result, "-");
	await expect(result).toHaveValue("-");
	await expect(result).toHaveAttribute("aria-invalid", "true");
	await expect(result).toHaveAccessibleDescription("Enter a number");

	const [saved] = await Promise.all([
		finalSave(page, appId, MIXED_COLUMN_SEED.statusColumn, 3),
		editAndLeave(result, "3"),
	]);
	expect(saved.ok()).toBe(true);
	await expect(page.getByText("Enter a number", { exact: true })).toHaveCount(
		0,
	);
	await expect(refusal).toHaveCount(0);
	await openColumn(page, appId, "Visit status");
	await expect(match).toHaveValue("Ada");
	await expect(result).toHaveValue("3");
});
