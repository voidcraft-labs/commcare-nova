import { Pool } from "pg";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { pressTrailCrumb } from "../../lib/breadcrumbTrail";
import { openBuilder } from "../../lib/pageLoads";

test("submits an ordinary follow-up on the earlier device ID before Sync", {
	tag: "@seed:received-case-identities",
}, async ({ scenario, page }) => {
	const { appId, originalMenu, registration } = seedFor(
		scenario,
		"received-case-identities",
	);
	const main = page.locator("main");
	await openBuilder(page, `/build/${appId}/${originalMenu}/${registration}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await main
		.getByRole("textbox", { name: "Name of the registration" })
		.fill("First clock observation");
	await main.getByRole("button", { name: "Submit", exact: true }).click();

	const connectionString = process.env.NOVA_DB_LOCAL_URL;
	if (!connectionString)
		throw new Error("This journey needs the smoke database.");
	const pool = new Pool({ connectionString });
	const storedFamily = async () =>
		(
			await pool.query(
				`select case_id, properties from cases where app_id=$1 and case_type='family' order by case_id`,
				[appId],
			)
		).rows;
	try {
		await expect.poll(storedFamily).toEqual([
			{
				case_id: "2013-03-09T03:30:09.007000Z",
				properties: { local_seen: "local", utc_seen: "utc" },
			},
		]);
		await pressTrailCrumb(page, "Home");
		await main
			.getByRole("button", { name: "Clock families", exact: true })
			.click();
		await main
			.getByRole("button", { name: /^View details for local_time\b/ })
			.click();
		await main.getByRole("button", { name: "Continue", exact: true }).click();
		const note = main.getByRole("textbox", { name: "Follow-up note" });
		await expect(note).toBeVisible();
		await note.fill("Saved using the device spelling");
		await main.getByRole("button", { name: "Submit", exact: true }).click();
		await expect.poll(storedFamily).toEqual([
			{
				case_id: "2013-03-09T03:30:09.007000Z",
				properties: {
					local_seen: "local",
					utc_seen: "utc",
					followed_note: "Saved using the device spelling",
				},
			},
		]);
	} finally {
		await pool.end();
	}
});
