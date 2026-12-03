import { Client } from "pg";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { pressTrailCrumb } from "../../lib/breadcrumbTrail";
import { openBuilder } from "../../lib/pageLoads";

test("automatically selects the whole case datum and submits one atomic close", {
	tag: "@seed:automatic-case-selection",
}, async ({ page, scenario }) => {
	const {
		automaticCaseSelection: { appId, caseIds },
	} = seedFor(scenario, "automatic-case-selection");
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const preview = page.locator("main[data-preview-scroll-container]");
	const menu = (name: string) =>
		preview.getByRole("button", { name: `${name} 2 forms`, exact: true });
	const openMenu = (name: string) => menu(name).click();
	await openMenu("No batch cases");
	await expect(
		preview.getByRole("heading", { name: "No cases yet" }),
	).toBeVisible();
	await page.goBack();
	await openMenu("Too many batch cases");
	await expect(
		preview.getByRole("heading", {
			name: "51 cases match. This list can continue with up to 50.",
		}),
	).toBeVisible();
	await expect(
		preview.getByRole("button", { name: "Close group", exact: true }),
	).toHaveCount(0);
	await page.goBack();
	await openMenu("All batch cases");
	await expect(
		preview.getByRole("heading", { name: "51 cases selected" }),
	).toBeVisible();
	await preview.getByRole("button", { name: "Back", exact: true }).click();
	await expect(menu("All batch cases")).toBeVisible();
	await openMenu("All batch cases");

	await preview.getByRole("button", { name: "Close group" }).click();
	await expect(preview.getByRole("textbox", { name: "Form name" })).toHaveValue(
		"Close group",
	);
	const submit = preview.getByRole("button", { name: "Submit", exact: true });
	await expect(submit).toBeEnabled();
	const db = new Client({ connectionString: process.env.NOVA_DB_LOCAL_URL });
	await db.connect();
	try {
		const saved = async () =>
			(
				await db.query<{ case_id: string }>(
					"SELECT case_id FROM cases WHERE app_id = $1 AND status = 'closed' ORDER BY case_id",
					[appId],
				)
			).rows.map((row) => row.case_id);
		expect(await saved()).toEqual([]);
		await submit.click();
		await expect.poll(saved).toEqual(caseIds.toSorted());
	} finally {
		await db.end();
	}
});

test("submits a bounded 101-record selection from manual pages and automatic selection", {
	tag: "@seed:bounded-flat-close",
}, async ({ page, scenario }) => {
	const { boundedFlatCloseApps } = seedFor(scenario, "bounded-flat-close");
	const db = new Client({ connectionString: process.env.NOVA_DB_LOCAL_URL });
	await db.connect();
	try {
		for (const {
			appId,
			caseIds,
			autoSelect,
			formName,
			closes,
		} of boundedFlatCloseApps) {
			await openBuilder(page, `/build/${appId}`);
			await page.getByRole("button", { name: "Preview", exact: true }).click();
			const preview = page.locator("main[data-preview-scroll-container]");
			await preview.getByRole("button", { name: /^Member records/ }).click();
			const form = preview.getByRole("button", { name: formName, exact: true });
			const savedSelections = async () =>
				(
					await db.query<{ selected_count: number; sealed: boolean }>(
						`SELECT selected_count, sealed_revision IS NOT NULL AS sealed
					FROM preview_case_selections WHERE app_id = $1
					ORDER BY id`,
						[appId],
					)
				).rows;

			if (!autoSelect) {
				const chooseShown = preview.getByRole("button", {
					name: "Choose all cases shown",
				});
				const pages = preview.getByRole("navigation", {
					name: "Results pages",
				});
				const selectedNames: string[] = [];
				for (const count of [50, 100, 101]) {
					await expect(pages.getByRole("paragraph")).toHaveText(
						`Showing ${selectedNames.length + 1}–${count} of 101 cases`,
					);
					const rowChoices = preview.getByRole("checkbox", {
						name: /^Choose Member \d+$/,
					});
					await expect(rowChoices).toHaveCount(count - selectedNames.length);
					selectedNames.push(
						...(await rowChoices.evaluateAll((choices) =>
							choices.map((choice) =>
								(choice.getAttribute("aria-label") ?? "").replace(
									/^Choose /,
									"",
								),
							),
						)),
					);
					await chooseShown.click();
					await expect(
						preview
							.getByRole("paragraph")
							.filter({ hasText: new RegExp(`^${count} cases selected$`) }),
					).toBeVisible();
					expect(await savedSelections()).toEqual([
						{ selected_count: count, sealed: false },
					]);
					if (count !== 101)
						await pages
							.getByRole("button", { name: "Next", exact: true })
							.click();
				}
				await preview
					.getByRole("button", { name: "Review selected cases" })
					.click();
				const review = page.getByRole("dialog", { name: "Selected cases" });
				for (const start of [0, 50, 100]) {
					if (start > 0)
						await review
							.getByRole("button", { name: "Next", exact: true })
							.click();
					await expect(
						review.getByRole("listitem").getByText(/^Member \d+$/),
					).toHaveText(selectedNames.slice(start, start + 50));
				}
				expect(new Set(selectedNames).size).toBe(101);
				await review.getByRole("button", { name: "Back to results" }).click();
				await preview
					.getByRole("button", { name: "Continue", exact: true })
					.click();
			}
			await expect(
				preview.getByRole("heading", { name: "101 cases selected" }),
			).toBeVisible();
			expect(await savedSelections()).toEqual(
				autoSelect
					? [{ selected_count: 101, sealed: true }]
					: [
							{ selected_count: 101, sealed: false },
							{ selected_count: 101, sealed: true },
						],
			);
			await form.click();
			await pressTrailCrumb(page, "101 cases");
			await expect(
				preview.getByRole("heading", { name: "101 cases selected" }),
			).toBeVisible();
			await form.click();
			const submit = preview.getByRole("button", {
				name: "Submit",
				exact: true,
			});
			if (!closes) {
				const outcome = preview.getByRole("textbox", { name: /\bOutcome$/ });
				await expect(outcome, `Outcome appears in ${formName}`).toBeVisible({
					timeout: 10_000,
				});
				await outcome.fill("Reviewed");
				await expect(outcome).toHaveValue("Reviewed");
				const recommendation = preview.getByRole("textbox", {
					name: /\bRecommendation\b/,
				});
				await expect(recommendation).toHaveValue("");
				await submit.click();
				await expect(recommendation).toBeFocused();
				await recommendation.fill("Call again");
				await expect(recommendation).toHaveValue("Call again");
			}

			await expect(submit).toBeEnabled();
			const queryState = async () => {
				const { rows } = await db.query(
					"SELECT case_id, status, modified_on FROM cases WHERE app_id = $1 ORDER BY case_id",
					[appId],
				);
				return rows;
			};
			const before = closes ? undefined : await queryState();
			await submit.click();
			if (!closes) {
				await expect(
					preview.getByRole("button", { name: /^Member records/ }),
				).toBeVisible();
				expect(await queryState()).toEqual(before);
				continue;
			}
			await expect
				.poll(async () => {
					const { rows } = await db.query<{ case_id: string }>(
						"SELECT case_id FROM cases WHERE app_id = $1 AND status = 'closed' ORDER BY case_id",
						[appId],
					);
					return rows.map(({ case_id }) => case_id);
				})
				.toEqual(caseIds.toSorted());
		}
	} finally {
		await db.end();
	}
});
