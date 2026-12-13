import { Pool } from "pg";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";
import { PREVIOUS_VISIT_NOTE } from "../../lib/previousTaskSeed";

test("Android Previous keeps the clinic for a new visit on the same form", {
	tag: "@seed:previous-extra-visit",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "previous-extra-visit");
	const main = page.locator("main");
	const clinic = main.getByRole("button", { name: /^Continue with Clinic\b/ });
	const finish = main.getByRole("button", { name: "Finish", exact: true });
	const note = main.getByRole("textbox", {
		name: "Question 1. Note",
		exact: true,
	});
	const otherVisit = main.getByRole("region", {
		name: "Other visit",
		exact: true,
	});
	const second = otherVisit.getByRole("button", {
		name: /^Continue with Second visit\b/,
	});

	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await main.getByRole("button", { name: "Start", exact: true }).click();
	await main.getByRole("button", { name: /^Visits and clinics\b/ }).click();
	await clinic.click();
	await main.getByRole("button", { name: "Begin visit", exact: true }).click();
	await main.getByRole("textbox", { name: "Opening note" }).fill("Ready");
	await finish.click();

	// The link supplies the clinic for both choices, even though neither
	// list offers it. Android goes straight to the shared questions.
	await expect(note).toBeEditable();
	await note.fill("First note");
	await finish.click();

	// Previous keeps the clinic before the form command. Reusing the
	// submitted entry would prevent the signed picker from opening.
	await expect(second).toBeVisible();
	await expect(clinic).toHaveCount(0);
	await second.click();
	await note.fill("Second note");
	await finish.click();
	await expect(second).toBeVisible();

	const connectionString = process.env.NOVA_DB_LOCAL_URL;
	if (!connectionString)
		throw new Error("This journey needs the local smoke database.");
	const pool = new Pool({ connectionString });
	try {
		const saved = await pool.query(
			`SELECT c.case_name, c.properties->>'note' AS note,
			        count(DISTINCT i.entry_key)::int AS entries
			 FROM cases c LEFT JOIN form_submission_intents i
			   ON i.app_id = c.app_id AND i.project_id = c.project_id
			   AND i.form_uuid = $2 AND i.result->'primaryCaseIds'->>0 = c.case_id
			 WHERE c.app_id = $1 AND c.case_type IN ('clinic', 'visit')
			 GROUP BY c.case_id, c.case_name, c.properties ORDER BY c.case_name`,
			[appId, PREVIOUS_VISIT_NOTE],
		);
		expect(saved.rows).toEqual([
			{ case_name: "Clinic", note: "Second note", entries: 2 },
			{ case_name: "First visit", note: "Open", entries: 0 },
			{ case_name: "Second visit", note: "Open", entries: 0 },
		]);
	} finally {
		await pool.end();
	}
});
