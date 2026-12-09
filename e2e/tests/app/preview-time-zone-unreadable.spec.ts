/**
 * A time zone the server cannot read, named in place of the list.
 *
 * A case list whose column reads today's date is read in the worker's time
 * zone, which the browser reports. Where the server cannot read the id the
 * browser sent (`lib/domain/deviceTimeZone.ts::resolveDeviceTimeZone`), the
 * list refuses rather than reading the worker's dates in another zone
 * (`ViewerTimeZoneUnreadableError`). Reading again would find the same, so
 * Results say which zone and what to change, with no Try again. A real
 * browser reports only ids its own time zone data holds, so the test
 * rewrites the id the list's read sends.
 */

import { readFileSync } from "node:fs";
import { asUuid, calculatedColumn } from "@/lib/domain";
import { today } from "@/lib/domain/expression";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { FORMS_READ_SEARCH_SEED } from "../../lib/formsReadSearchSeed";
import { openBuilder } from "../../lib/pageLoads";
import { removableRoutes } from "../../lib/routes";

const UNREADABLE = "Nowhere/Land";

test("Results name a time zone the server cannot read, with no Try again", {
	tag: "@seed:forms-read-search",
}, async ({ scenario, page }) => {
	const fixture = seedFor(scenario, "forms-read-search").formsReadSearch;
	if (fixture === undefined)
		throw new Error("Forms-read-search fixture missing");
	const { moduleUuid, columns, prompt, unmatchedName } = FORMS_READ_SEARCH_SEED;
	// A column that reads today's date, so the list is read in the worker's
	// time zone.
	const saved = await page.context().request.put(`/api/apps/${fixture.appId}`, {
		data: {
			batchId: crypto.randomUUID(),
			mutations: [
				{
					kind: "addColumn",
					moduleUuid,
					column: calculatedColumn(
						asUuid(crypto.randomUUID()),
						"Today",
						today(),
					),
					afterInList: columns.patientName,
					afterInDetail: columns.patientName,
				},
			],
		},
	});
	expect(saved.ok(), await saved.text()).toBe(true);

	const manifest = JSON.parse(
		readFileSync(".next/server/server-reference-manifest.json", "utf8"),
	) as {
		node: Record<string, { filename: string; exportedName: string }>;
	};
	const loadCases = new Set(
		Object.entries(manifest.node)
			.filter(
				([, action]) =>
					action.filename === "lib/preview/engine/caseDataBinding.ts" &&
					action.exportedName === "loadCasesAction",
			)
			.map(([id]) => id),
	);
	expect(loadCases.size).toBeGreaterThan(0);
	const requests = removableRoutes(page);
	let rewritten = 0;
	await requests.route("**/build/**", async (route) => {
		const request = route.request();
		const actionId = request.headers()["next-action"];
		if (!actionId || !loadCases.has(actionId)) return route.continue();
		const args: unknown = request.postDataJSON();
		if (!Array.isArray(args) || typeof args[0] !== "object" || !args[0])
			return route.continue();
		rewritten += 1;
		return route.continue({
			postData: JSON.stringify([
				{ ...args[0], viewerTimeZone: UNREADABLE },
				...args.slice(1),
			]),
		});
	});
	try {
		const main = page.locator("main");
		const searchScreen = main.getByRole("search", { name: "Search" });
		await openBuilder(page, fixture.routes.searchConfig);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		const nameInput = searchScreen.getByRole("textbox", {
			name: prompt.label,
		});
		await expect(nameInput).toBeVisible({ timeout: 20_000 });
		await nameInput.fill(unmatchedName);
		await searchScreen
			.getByRole("button", { name: "Search All Cases", exact: true })
			.click();
		const notice = main.getByRole("alert").filter({
			hasText: "I couldn't read your computer's time zone",
		});
		await expect(notice).toBeVisible({ timeout: 20_000 });
		await expect(notice).toContainText(UNREADABLE);
		await expect(
			main.getByRole("button", { name: "Try again", exact: true }),
		).toHaveCount(0);
		await expect(
			main.getByText("This case list didn't load", { exact: true }),
		).toHaveCount(0);
		expect(rewritten).toBeGreaterThan(0);
	} finally {
		await requests.removeAll();
	}
});
