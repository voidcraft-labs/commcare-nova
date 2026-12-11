import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";

test("case choice sources stage atomically and Preview filters choices when an earlier answer changes", {
	tag: "@seed:case-choices",
}, async ({ scenario, page }) => {
	const { caseChoices } = seedFor(scenario, "case-choices");
	const main = page.locator("main");
	await openBuilder(page, caseChoices.routes.clinic);
	const source = page.getByRole("combobox", {
		name: "Where the choices come from",
	});
	await expect(source).toHaveText("Cases available to the worker", {
		timeout: 20_000,
	});
	await source.click();
	await page
		.getByRole("option", { name: "Options in this question", exact: true })
		.click();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(source).toHaveText("Cases available to the worker");
	await source.click();
	await page
		.getByRole("option", { name: "Options in this question", exact: true })
		.click();
	await page
		.getByRole("button", { name: "Use these options", exact: true })
		.click();
	await expect(
		page.getByRole("button", { name: "Use these options", exact: true }),
	).toBeHidden();
	await source.click();
	await page
		.getByRole("option", { name: "Cases available to the worker", exact: true })
		.click();
	await expect(
		page.getByRole("combobox", { name: "Record type", exact: true }),
	).toHaveText("clinic");
	await page
		.getByRole("button", { name: "Use these cases", exact: true })
		.click();
	await expect(
		page.getByRole("button", { name: "Use these cases", exact: true }),
	).toBeHidden();
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(
		main.getByRole("radio", { name: "East clinic", exact: true }),
	).toBeVisible({ timeout: 20_000 });
	await main
		.locator("label")
		.filter({ hasText: /^East clinic$/ })
		.click();
	await expect(main.getByRole("checkbox")).toHaveCount(30);
	const alex = main.getByRole("checkbox", { name: "Alex", exact: true });
	await expect(alex).toHaveCount(2);
	await main
		.locator("label")
		.filter({ hasText: /^Alex$/ })
		.nth(0)
		.click();
	await main
		.locator("label")
		.filter({ hasText: /^Alex$/ })
		.nth(1)
		.click();
	await main
		.locator("label")
		.filter({ hasText: /^West clinic$/ })
		.click();
	await expect(main.getByRole("checkbox")).toHaveCount(1);
	await expect(
		main.getByRole("checkbox", { name: "West member", exact: true }),
	).not.toBeChecked();
});

test("saves and clears case choice settings across all restored case types", {
	tag: "@seed:case-choices",
}, async ({ page, scenario }) => {
	const { caseChoices } = seedFor(scenario, "case-choices");
	await openBuilder(page, caseChoices.routes.clinic);
	const source = page.getByRole("combobox", {
		name: "Where the choices come from",
	});
	const scope = page.getByRole("combobox", { name: "Cases to offer" });
	const chooseOpen = async () => {
		await source.click();
		await page
			.getByRole("option", { name: "All available cases", exact: true })
			.click();
		await expect(scope).toHaveText("All available cases");
		await scope.click();
		await page
			.getByRole("option", { name: "Open cases only", exact: true })
			.click();
		await expect(scope).toHaveText("Open cases only");
	};

	await chooseOpen();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(source).toHaveText("Cases available to the worker");

	await chooseOpen();
	await page.getByLabel("Choice label property").fill("region");
	await page.getByLabel("Sort property", { exact: true }).fill("not a key");
	await expect(
		page.getByRole("button", { name: "Use these cases" }),
	).toBeDisabled();
	await page.getByLabel("Sort property", { exact: true }).fill("rank");
	const saved = page.waitForResponse((response) => {
		const request = response.request();
		const body = request.postData() ?? "";
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname.startsWith("/api/apps/") &&
			body.includes('"kind":"available-cases"') &&
			body.includes('"status":"open"')
		);
	});
	await page
		.getByRole("button", { name: "Use these cases", exact: true })
		.click();
	const committed = await saved;
	expect(committed.ok()).toBe(true);
	await committed.finished();
	await reloadBuilder(page);
	await expect(source).toHaveText("All available cases");
	await expect(page.getByLabel("Choice label property")).toHaveValue("region");
	await expect(page.getByLabel("Sort property", { exact: true })).toHaveValue(
		"rank",
	);
	await expect(scope).toHaveText("Open cases only");

	const closedSaved = page.waitForResponse((response) => {
		const request = response.request();
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname.startsWith("/api/apps/") &&
			(request.postData() ?? "").includes('"status":"closed"')
		);
	});
	await scope.click();
	await page
		.getByRole("option", { name: "Closed cases only", exact: true })
		.click();
	const closedCommitted = await closedSaved;
	expect(closedCommitted.ok()).toBe(true);
	await closedCommitted.finished();
	await reloadBuilder(page);
	await expect(scope).toHaveText("Closed cases only");
	const clearedStatus = page.waitForResponse((response) => {
		const request = response.request();
		const body = request.postData() ?? "";
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname.startsWith("/api/apps/") &&
			body.includes('"kind":"available-cases"') &&
			body.includes('"sortProperty":"rank"') &&
			!body.includes('"status"')
		);
	});
	await scope.click();
	await page
		.getByRole("option", { name: "All available cases", exact: true })
		.click();
	const statusCommitted = await clearedStatus;
	expect(statusCommitted.ok()).toBe(true);
	await statusCommitted.finished();

	await page.getByLabel("Choice label property").clear();
	await page.getByLabel("Sort property", { exact: true }).clear();
	const clearedProperties = page.waitForResponse((response) => {
		const request = response.request();
		const body = request.postData() ?? "";
		return (
			request.method() === "PUT" &&
			new URL(response.url()).pathname.startsWith("/api/apps/") &&
			body.includes('"kind":"available-cases"') &&
			!body.includes('"labelProperty"') &&
			!body.includes('"sortProperty"')
		);
	});
	await page
		.getByRole("button", { name: "Use these cases", exact: true })
		.click();
	const propertiesCommitted = await clearedProperties;
	expect(propertiesCommitted.ok()).toBe(true);
	await propertiesCommitted.finished();
	await reloadBuilder(page);
	await expect(scope).toHaveText("All available cases");
	await expect(page.getByLabel("Choice label property")).toHaveValue("");
	await expect(page.getByLabel("Sort property", { exact: true })).toHaveValue(
		"",
	);
});

test(
	"a 30-member attendance checklist retains final selections across Back and submits",
	{ tag: "@seed:case-choices" },
	async ({ scenario, page }, info) => {
		const { caseChoices } = seedFor(scenario, "case-choices");
		const main = page.locator("main");
		const identity = page.getByRole("button", { name: /^Running as / });
		const next = main.getByRole("button", { name: "Next", exact: true });
		await openBuilder(page, caseChoices.routes.attendance);
		await expect(
			page.getByRole("button", { name: "Preview", exact: true }),
		).toBeVisible({ timeout: 20_000 });
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		/* The app runs on both platforms, and Preview starts as Web Apps, which
		 * shows the sectioned form on one screen. A phone pages it by section
		 * with Next and Back, so choose Android under Runs on. That starts the
		 * app again on the phone's home screen. */
		await expect(identity).toHaveAccessibleName(/ in Web Apps\. /, {
			timeout: 20_000,
		});
		await identity.click();
		await page.getByRole("menuitemradio", { name: /^Android/ }).click();
		await expect(identity).toHaveAccessibleName(/ on Android\. /);
		await main
			.getByRole("button", { name: "Start", exact: true })
			.click({ timeout: 20_000 });
		await main.getByRole("button", { name: /^Clinics/ }).click();
		await main
			.getByRole("button", { name: /^View details for East clinic/ })
			.click();
		await main.getByRole("button", { name: "Continue", exact: true }).click();
		/* CommCare lists the menu's one form once the clinic is chosen. */
		await main.getByRole("button", { name: "Attendance", exact: true }).click();
		await expect(main.getByRole("checkbox")).toHaveCount(30);
		const ready = main.getByText("Your attendance is ready to save", {
			exact: true,
		});
		await expect(ready).toHaveCount(0);
		const alex = main.getByRole("checkbox", { name: "Alex", exact: true });
		await main
			.locator("label")
			.filter({ hasText: /^Alex$/ })
			.nth(0)
			.click();
		await main
			.locator("label")
			.filter({ hasText: /^Alex$/ })
			.nth(1)
			.click();
		await next.click();
		await expect(ready).toBeVisible();
		await expect(main.getByRole("checkbox")).toHaveCount(0);
		await main.getByRole("button", { name: "Back", exact: true }).click();
		await expect(alex.nth(0)).toBeChecked();
		await expect(alex.nth(1)).toBeChecked();
		await main
			.locator("label")
			.filter({ hasText: /^Alex$/ })
			.nth(0)
			.click();
		await main
			.locator("label")
			.filter({ hasText: /^Member 30$/ })
			.click();
		await expect(main.getByRole("checkbox")).toHaveCount(30);
		await expect(main.getByRole("button", { name: /Add.*row/ })).toHaveCount(0);
		await expect(main.getByText("roster", { exact: true })).toHaveCount(0);
		await expect(main.getByText("30 instances", { exact: true })).toHaveCount(
			0,
		);
		await page.screenshot({
			path: info.outputPath("attendance-checklist.png"),
			fullPage: true,
		});
		await next.click();
		await expect(ready).toBeVisible();
		await main.getByRole("button", { name: "Back", exact: true }).click();
		await expect(alex.nth(0)).not.toBeChecked();
		await expect(alex.nth(1)).toBeChecked();
		await expect(
			main.getByRole("checkbox", { name: "Member 30", exact: true }),
		).toBeChecked();
		await next.click();
		await main.getByRole("button", { name: "Finish", exact: true }).click();
		await expect(
			main.getByRole("button", { name: "Attendance", exact: true }),
		).toBeVisible({ timeout: 20_000 });
	},
);
