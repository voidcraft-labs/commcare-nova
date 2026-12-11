import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { componentPeer } from "../../lib/componentPeer";
import { expect, test } from "../../lib/fixtures";

/**
 * The builder's function card in a case list's calculated column, one
 * journey per function family the column holds: the value menu offers
 * **Function**, the card's menu lists the family's functions, choosing one
 * commits a call the checker admits (the fixture refuses any edit with a
 * finding), and adding an argument to a function that takes more keeps it
 * admitted. Families the column does not hold are not listed at all.
 */

let peer: Awaited<ReturnType<typeof componentPeer>>;
test.use({ actionTimeout: 10_000 });
test.beforeAll(async () => {
	// The same peer as `builder-controls.spec.ts`: its expression scenario
	// mounts the card editor on a calculated column.
	peer = await componentPeer(
		"e2e/lib/builder-controls-client.tsx",
		[
			{
				path: "/component/case-write-verdict.worker.ts",
				entryPoint: "lib/doc/case-write-verdict.worker.ts",
			},
		],
		{
			"@/lib/organization/actions": resolve(
				"e2e/lib/builder-workflows-boundary.ts",
			),
			"@/lib/lookup/actions": resolve("e2e/lib/builder-workflows-boundary.ts"),
			"@/lib/preview/engine/caseDataBinding": resolve(
				"e2e/lib/builder-workflows-boundary.ts",
			),
		},
	);
});
test.afterAll(async () => {
	await peer?.close();
});

/** The family's menu heading and one function the column holds in it. */
const FAMILIES = [
	{ family: "Math", label: "Round", fn: "round" },
	{ family: "Text", label: "Contains", fn: "contains" },
	{ family: "Convert a value", label: "Whole number", fn: "int" },
	{
		family: "Selected choices",
		label: "Number selected",
		fn: "count-selected",
	},
	{ family: "Lists", label: "Distinct values", fn: "distinct-values" },
	{ family: "Checklists", label: "Checklist", fn: "checklist" },
	{ family: "Codes and data", label: "Value from JSON", fn: "json-property" },
] as const;

/** Families no function of which a calculated column holds. */
const ABSENT = [
	"Dates",
	"Choose a value",
	"Totals",
	"Places and areas",
	"Random values",
	"Timing and updates",
];

async function authored(page: Page) {
	return JSON.parse(
		(await page.getByLabel("Authored value").textContent()) ?? "null",
	);
}

async function chooseFunctionCard(page: Page) {
	await page.getByRole("button", { name: "Value source: A value" }).click();
	await page.getByRole("menuitem", { name: /^Function/ }).click();
	const confirm = page.getByRole("alertdialog");
	if (await confirm.isVisible())
		await confirm.getByRole("button", { name: "Replace", exact: true }).click();
	await expect.poll(async () => (await authored(page)).kind).toBe("call");
}

for (const { family, label, fn } of FAMILIES)
	test(`a calculated column takes a function from ${family}`, async ({
		page,
	}) => {
		await page.goto(`${peer.origin}/?scenario=expression`);
		await chooseFunctionCard(page);
		await page.getByRole("button", { name: "Choose a function" }).click();
		const menu = page.getByRole("menu");
		await expect(menu.getByText(family, { exact: true })).toBeVisible();
		await menu
			.getByRole("menuitem")
			.filter({ has: page.getByText(label, { exact: true }) })
			.click();
		await expect.poll(async () => (await authored(page)).fn).toBe(fn);
		const add = page.getByRole("button", { name: /^Add / });
		if ((await add.count()) > 0) {
			const before = (await authored(page)).args.length;
			await add.first().click();
			await expect
				.poll(async () => (await authored(page)).args.length)
				.toBeGreaterThan(before);
		}
	});

test("a calculated column's function menu leaves out the families it does not hold", async ({
	page,
}) => {
	await page.goto(`${peer.origin}/?scenario=expression`);
	await chooseFunctionCard(page);
	await page.getByRole("button", { name: "Choose a function" }).click();
	const menu = page.getByRole("menu");
	await expect(menu.getByText("Math", { exact: true })).toBeVisible();
	for (const family of ABSENT)
		await expect(menu.getByText(family, { exact: true })).toHaveCount(0);
});
