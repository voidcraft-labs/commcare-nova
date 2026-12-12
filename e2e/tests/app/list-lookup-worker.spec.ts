import type { Page } from "@playwright/test";
import { asUuid, calculatedColumn, tileCell } from "@/lib/domain";
import { term } from "@/lib/domain/expression";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { CASE_WORKSPACE_SEED } from "../../lib/caseWorkspaceSeed";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";
import type { SmokeScenario } from "../../lib/smokeProfiles";

async function openPatientTile(page: Page, scenario: SmokeScenario) {
	const { appId, routes } = seedFor(scenario, "workspace").caseWorkspace;
	// This menu chooses the patient before the form. Returning to the previous
	// screen reads that patient from the session, which supplies the lookup
	// even without a worker cell. Going home leaves the tile to supply it.
	const saved = await page.context().request.put(`/api/apps/${appId}`, {
		data: {
			batchId: crypto.randomUUID(),
			mutations: [
				{
					kind: "updateForm",
					uuid: CASE_WORKSPACE_SEED.tile.formUuid,
					patch: { postSubmit: "app_home" },
				},
			],
		},
	});
	expect(saved.ok(), await saved.text()).toBe(true);
	await openBuilder(page, routes.tileResults);
	return appId;
}

function lookupEditor(page: Page) {
	const lookup = page.getByRole("region", {
		name: "Case lookup with an Android app",
	});
	const values = lookup.getByRole("group", { name: "Values to send" });
	const source = values.getByRole("combobox", { name: "Value source" });
	const note = values.getByText(/^On Android, a list with a tile layout/);
	const save = lookup.getByRole("button", { name: "Save lookup" });
	const evaluate = lookup.getByRole("checkbox", {
		name: "Evaluate the values before sending them",
	});

	async function addWorkerLookup() {
		await lookup.getByRole("button", { name: "Add lookup" }).click();
		await lookup
			.getByRole("textbox", { name: "Android action" })
			.fill("org.nova.proof.CASE_LOOKUP");
		await lookup.getByRole("textbox", { name: "Lookup name" }).fill("Scan ID");
		await evaluate.check();
		await values.getByRole("textbox", { name: "Name" }).fill("worker");
		await lookup
			.getByRole("group", { name: "Response names, in order" })
			.getByRole("textbox", { name: "Name" })
			.fill("record");
		await expect(source).toHaveText("Fixed text");
		await expect(note).toHaveCount(0);
		await source.click();
		await page.getByRole("option", { name: "Worker username" }).click();
		await expect(source).toHaveText("Worker username");
	}

	async function saveAndReopen(appId: string) {
		const [saved] = await Promise.all([
			page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === `/api/apps/${appId}` &&
					response.request().method() === "PUT" &&
					response.request().postData()?.includes('"deviceLookup"') === true,
			),
			save.click(),
		]);
		expect(saved.ok()).toBe(true);
		await reloadBuilder(page);
		await lookup.getByRole("button", { name: "Edit lookup" }).click();
		await expect(evaluate).toBeChecked();
		await expect(source).toHaveText("Worker username");
	}

	return { lookup, source, note, save, addWorkerLookup, saveAndReopen };
}

test("Android accepts a worker username once a tile cell loads the session", {
	tag: "@seed:workspace",
}, async ({ page, scenario }) => {
	const appId = await openPatientTile(page, scenario);
	const editor = lookupEditor(page);
	await editor.addWorkerLookup();
	await expect(editor.note).toContainText("only when something else");
	await expect(editor.note).toContainText("a tile cell");
	await editor.save.click();
	const refusal = editor.lookup.getByRole("alert");
	await expect(refusal).toContainText("nothing else on the list loads them");
	await expect(refusal).toContainText(
		"show the worker's details in a tile cell",
	);
	await expect(editor.source).toHaveText("Worker username");
	await editor.lookup.getByRole("button", { name: "Cancel" }).click();

	// Give the same tile a visible calculation reading the worker session.
	// The original three rows end with the phone number.
	const { moduleUuid, columns } = CASE_WORKSPACE_SEED.tile;
	const added = await page.context().request.put(`/api/apps/${appId}`, {
		data: {
			batchId: crypto.randomUUID(),
			mutations: [
				{
					kind: "addColumn",
					moduleUuid,
					column: calculatedColumn(
						asUuid(crypto.randomUUID()),
						"Signed-in worker",
						term({ kind: "session-context", field: "username" }),
						{ tile: tileCell(0, 3, 6, 1), visibleInDetail: false },
					),
					afterInList: columns.phoneNumber,
					afterInDetail: columns.phoneNumber,
				},
			],
		},
	});
	expect(added.ok(), await added.text()).toBe(true);
	await reloadBuilder(page);
	await expect(
		page.getByRole("button", { name: /^Signed-in worker,/ }),
	).toBeVisible();
	await editor.addWorkerLookup();
	// The note explains a condition. Only saving decides whether it holds.
	await expect(editor.note).toBeVisible();
	await editor.saveAndReopen(appId);
});

test("Web Apps alone keeps the lookup without a worker tile cell or warning", {
	tag: "@seed:workspace",
}, async ({ page, scenario }) => {
	const appId = await openPatientTile(page, scenario);
	await page.getByRole("button", { name: "App settings", exact: true }).click();
	await page.locator('[data-platform-choice="web-apps"]').click();
	await expect(
		page.getByRole("radio", { name: /^Web Apps only/ }),
	).toBeChecked();
	await page.keyboard.press("Escape");

	const editor = lookupEditor(page);
	await editor.addWorkerLookup();
	await expect(editor.note).toHaveCount(0);
	await editor.saveAndReopen(appId);
	await expect(editor.note).toHaveCount(0);
});
