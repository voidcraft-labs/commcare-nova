import type { Page } from "@playwright/test";
import { Pool } from "pg";
import { expect, seedFor, test } from "../../lib/appFixtures";
import {
	expectTrailCrumbOffered,
	pressTrailCrumb,
} from "../../lib/breadcrumbTrail";
import { openBuilder } from "../../lib/pageLoads";
import { PREVIOUS_TASK_SEED } from "../../lib/previousTaskSeed";

function smokeDatabase() {
	const connectionString = process.env.NOVA_DB_LOCAL_URL;
	if (!connectionString)
		throw new Error("This journey needs the local smoke database.");
	return new Pool({ connectionString });
}

async function closeTicket(page: Page, send: "Submit" | "Finish") {
	const { caseFirst } = PREVIOUS_TASK_SEED;
	const main = page.locator("main");
	await main
		.getByRole("button", {
			name: new RegExp(`^View details for ${caseFirst.caseName}`),
		})
		.click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await main
		.getByRole("button", { name: caseFirst.closeFormName, exact: true })
		.click();
	const ticketState = main.getByRole("textbox", { name: caseFirst.fieldLabel });
	await expect(ticketState).toHaveValue("Before submission");
	await ticketState.fill("Closed with note");
	await main.getByRole("button", { name: send, exact: true }).click();
	return ticketState;
}

async function expectRemainingTicket(page: Page) {
	const { caseFirst } = PREVIOUS_TASK_SEED;
	const main = page.locator("main");
	const row = main.getByRole("button", {
		name: new RegExp(`^View details for ${caseFirst.otherCaseName}`),
	});
	await expect(row).toBeVisible();
	await expect(
		main.getByRole("button", { name: caseFirst.inspectFormName, exact: true }),
	).toHaveCount(0);
	await expect(
		main.getByRole("button", {
			name: new RegExp(`^View details for ${caseFirst.caseName}`),
		}),
	).toHaveCount(0);
	return row;
}

async function expectEmptyReturn(page: Page) {
	const main = page.locator("main");
	await expect(
		main.getByRole("heading", { name: "No cases to show", exact: true }),
	).toBeVisible();
	// A link back to the same menu can leave its earlier list mounted
	// behind the active picker. Only the visible one can guide the worker.
	await expect(
		main.getByText(/press Enter in the empty box/).filter({ visible: true }),
	).toBeVisible();
	await expect(
		main.getByRole("button", { name: /^(View details for|Continue with) / }),
	).toHaveCount(0);
	const filter = main.getByRole("textbox", { name: "Filter results" });
	await expect(filter).toHaveValue("");
	return filter;
}

async function openJobs(page: Page, appId: string) {
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page
		.locator("main")
		.getByRole("button", { name: /^Jobs\b/ })
		.click();
}

async function replaceClosedJob(
	page: Page,
	menu: "Jobs" | "Notes",
	form: "Check job" | "Add note",
) {
	const main = page.locator("main");
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	const valve = main.getByRole("button", { name: /^View details for Valve\b/ });
	const pipe = main.getByRole("button", { name: /^View details for Pipe\b/ });
	const next = main.getByRole("button", { name: "Continue", exact: true });
	const linked = main.getByRole("button", { name: form, exact: true });
	await valve.click();
	await next.click();
	await main.getByRole("button", { name: "Check job", exact: true }).click();
	await main.getByRole("textbox", { name: "Done" }).fill("yes");
	await main.getByRole("button", { name: "Submit", exact: true }).click();

	// Valve just closed. The list waits for a new choice even though
	// only Pipe remains. The linked command comes after that choice.
	const filter = await expectEmptyReturn(page);
	const current = trail.locator(
		'[data-breadcrumb-trail] [aria-current="location"]',
	);
	await expect(current).toHaveText(menu);
	await expect(trail).not.toContainText(form);
	await expect(linked).toHaveCount(0);
	await filter.press("Enter");
	await expect(pipe).toBeVisible();
	await expect(valve).toHaveCount(0);
	await pipe.click();
	await next.click();

	await expect(linked).toBeVisible();
	await expect(current).toHaveText("Pipe");
	return linked;
}

test("Web Apps offers Add note after replacing a closed job on a Basic list", {
	tag: "@seed:job-note-link",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "job-note-link");
	const main = page.locator("main");
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	await openJobs(page, appId);
	const addNote = await replaceClosedJob(page, "Notes", "Add note");
	await addNote.click();
	await expect(main.getByRole("textbox", { name: "Note" })).toHaveValue(
		"Pipe inspection",
	);
	await expect(
		trail.locator('[data-breadcrumb-trail] [aria-current="location"]'),
	).toHaveText("Add note");
	await pressTrailCrumb(page, "Pipe");
	await expect(addNote).toBeVisible();
	await expect(
		trail.locator('[data-breadcrumb-trail] [aria-current="location"]'),
	).toHaveText("Pipe");
});

test("Android saves a note on an unchanged repair carried into a job-only form", {
	tag: "@seed:job-repair-link",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "job-repair-link");
	const main = page.locator("main");
	const start = main.getByRole("button", { name: "Start", exact: true });
	const finish = main.getByRole("button", { name: "Finish", exact: true });
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await start.click();
	await main.getByRole("button", { name: /^Jobs\b/ }).click();
	await main.getByRole("button", { name: /^View details for Valve\b/ }).click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await main.getByRole("button", { name: "Check job", exact: true }).click();
	await expect(main.getByText("Check Valve inspection")).toBeVisible();
	await finish.click();

	// Only Pipe qualifies for Notes. Android carries Valve straight into
	// Add note even though Check job left no local changes to restore.
	const note = main.getByRole("textbox", { name: "Note" });
	await expect(note).toHaveValue("New note");
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	await expect(trail).toContainText("Add note");
	await expect(trail).toContainText("Valve");
	await note.fill("Valve checked");
	await finish.click();
	await expect(start).toBeVisible();

	const pool = smokeDatabase();
	try {
		// The link must sign Add note even with no local cases in the journal.
		const entries = await pool.query(
			`SELECT c.case_name, i.result ? 'openingModuleUuid' AS signed,
			        i.result ? 'deviceJournalHasLocalCases' AS local_cases,
			        i.result->'caseDatabasePatch'->>'unchangedCaseIds' AS unchanged
			 FROM form_submission_intents i JOIN cases c
			   ON c.app_id = i.app_id AND c.project_id = i.project_id
			   AND c.case_id = i.result->'primaryCaseIds'->>0
			 WHERE i.app_id = $1 ORDER BY i.device_journal_order`,
			[appId],
		);
		expect(entries.rows).toMatchObject([
			{
				case_name: "Valve",
				signed: true,
				local_cases: false,
				unchanged: "all",
			},
			{ case_name: "Valve", signed: true },
		]);
		const saved = await pool.query(
			`SELECT case_type, case_name, properties->>'note' AS note
			 FROM cases WHERE app_id = $1 AND case_type IN ('job', 'repair')
			 ORDER BY case_name`,
			[appId],
		);
		expect(saved.rows).toEqual([
			{ case_type: "job", case_name: "Pipe", note: "Pipe inspection" },
			{ case_type: "repair", case_name: "Valve", note: "Valve checked" },
		]);
	} finally {
		await pool.end();
	}
});

test("Android opens the queued survey after registering a report through its link", {
	tag: "@seed:queued-report",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "queued-report");
	const main = page.locator("main");
	const start = main.getByRole("button", { name: "Start", exact: true });
	const finish = main.getByRole("button", { name: "Finish", exact: true });
	const home = main.getByRole("button", { name: "Sync with server" });
	const name = main.getByRole("textbox", { name: "Report name" });
	const note = main.getByRole("textbox", { name: "Review note" });
	const current = page
		.getByRole("navigation", { name: "Page navigation" })
		.locator('[data-breadcrumb-trail] [aria-current="location"]');
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await page.getByRole("button", { name: /^Running as / }).click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();

	const openRegistration = async (site: string) => {
		await expect(home).toBeVisible();
		await start.click();
		await main.getByRole("button", { name: /^Reports\b/ }).click();
		await start.click();
		await main.getByRole("textbox", { name: "Site" }).fill(site);
		await finish.click();
		await expect(current).toHaveText("Register report");
		await expect(name).toBeEditable();
	};

	// The first survey wrote no cases. Register report allocates the first
	// case ID, then its return to app home lets the waiting survey open.
	await openRegistration("Cedar");
	await name.fill("Cedar report");
	await finish.click();
	await expect(current).toHaveText("Review report");
	await note.fill("Reviewed");
	await finish.click();

	// Choosing the same form from its menu starts a fresh registration.
	// The survey queued for the abandoned entry must stay behind.
	await openRegistration("Pine");
	await pressTrailCrumb(page, "Reports");
	await main
		.getByRole("button", { name: "Register report", exact: true })
		.click();
	await name.fill("Pine report");
	await finish.click();
	await expect(home).toBeVisible();
	await expect(note).toBeHidden();

	const pool = smokeDatabase();
	try {
		const reports = await pool.query(
			`SELECT case_name FROM cases
			 WHERE app_id = $1 AND case_type = 'report' ORDER BY case_name`,
			[appId],
		);
		expect(reports.rows).toEqual([
			{ case_name: "Cedar report" },
			{ case_name: "Pine report" },
		]);
	} finally {
		await pool.end();
	}
});

async function openLinkedPipeNote(page: Page, appId: string) {
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	const main = page.locator("main");
	const submit = main.getByRole("button", { name: "Submit", exact: true });
	const picker = main.getByRole("region", { name: "Notes", exact: true });
	const pipe = picker.getByRole("button", { name: /^Continue with Pipe\b/ });
	const pump = picker.getByRole("button", { name: /^Continue with Pump\b/ });
	const note = main.getByRole("textbox", { name: "Note" });
	await openJobs(page, appId);
	await main.getByRole("button", { name: /^View details for Valve\b/ }).click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await main.getByRole("button", { name: "Check job", exact: true }).click();
	await expect(main.getByText("Check Valve inspection")).toBeVisible();
	await submit.click();

	// The command has already been chosen. Valve is open but outside its list.
	const filter = await expectEmptyReturn(page);
	await expect(trail).not.toContainText("Valve");
	await filter.press("Enter");
	await expect(pump).toBeVisible();
	await expect(
		picker.getByRole("button", { name: /^Continue with Valve\b/ }),
	).toHaveCount(0);
	await pipe.click();

	const expectPipe = async () => {
		await expect(note).toHaveValue("New note");
		await expect(trail).toContainText("Pipe");
	};
	await expectPipe();
	return {
		expectPipe,
		async goBackAndChoosePump() {
			await page.goBack();
			await expect(pipe).toBeVisible();
			await expect(note).toHaveCount(0);
			await expect(trail).not.toContainText("Pipe");
			await pump.click();
			await expect(note).toHaveValue("New note");
			await expect(trail).toContainText("Pump");
		},
		async save(value: string) {
			await note.fill(value);
			await submit.click();
			await expect(main.getByRole("button", { name: /^Jobs\b/ })).toBeVisible();
		},
	};
}

test("Web Apps goes Back to a linked picker and saves the second choice", {
	tag: "@seed:job-filtered-link",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "job-filtered-link");
	const form = await openLinkedPipeNote(page, appId);
	await form.goBackAndChoosePump();
	await form.save("Pump checked");

	const pool = smokeDatabase();
	try {
		const saved = await pool.query(
			`SELECT case_name, status, properties->>'note' AS note
			 FROM cases WHERE app_id = $1 AND case_type = 'job' ORDER BY case_name`,
			[appId],
		);
		expect(saved.rows).toEqual([
			{ case_name: "Pipe", status: "open", note: "Pipe inspection" },
			{ case_name: "Pump", status: "open", note: "Pump checked" },
			{ case_name: "Valve", status: "open", note: "Valve inspection" },
		]);
	} finally {
		await pool.end();
	}
});

test("Web Apps lets a worker change jobs on Back after a linked submission", {
	tag: "@seed:job-form-only-link",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "job-form-only-link");
	const form = await openLinkedPipeNote(page, appId);
	await form.save("Pipe checked");

	// Home ended the task. Back reopens Pipe with fresh answers, then
	// the picker. Neither step can reuse the submission already spent on Pipe.
	await page.goBack();
	await form.expectPipe();
	await form.goBackAndChoosePump();
	await form.save("Pump checked");

	const pool = smokeDatabase();
	try {
		// These answers stay on the forms. Each job needs its own receipt.
		const saved = await pool.query(
			`SELECT c.case_name, c.properties->>'note' AS note
			 FROM form_submission_intents i JOIN cases c
			   ON c.app_id = i.app_id AND c.project_id = i.project_id
			   AND c.case_id = i.result->'primaryCaseIds'->>0
			 WHERE i.app_id = $1 ORDER BY i.device_journal_order`,
			[appId],
		);
		expect(saved.rows).toEqual([
			{ case_name: "Valve", note: "Valve inspection" },
			{ case_name: "Pipe", note: "Pipe inspection" },
			{ case_name: "Pump", note: "Pump inspection" },
		]);
	} finally {
		await pool.end();
	}
});

test("Web Apps offers both forms when a Basic self-link carries a closed job", {
	tag: "@seed:job-self-link",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "job-self-link");
	const main = page.locator("main");
	const inspect = main.getByRole("button", { name: "Inspect", exact: true });
	const inspection = main.getByRole("textbox", { name: "Inspection" });
	await openJobs(page, appId);

	// Saving Pipe makes the next opening signed. Choose Check job from
	// its ordinary menu so no earlier link supplies its entry.
	await main.getByRole("button", { name: /^View details for Pipe\b/ }).click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await inspect.click();
	await expect(inspection).toHaveValue("Pipe inspection");
	await inspection.fill("Pipe checked");
	await main.getByRole("button", { name: "Submit", exact: true }).click();

	await replaceClosedJob(page, "Jobs", "Check job");
	await inspect.click();
	await expect(inspection).toHaveValue("Pipe checked");
	await expectTrailCrumbOffered(page, "Pipe");
	await expect(
		page
			.getByRole("navigation", { name: "Page navigation" })
			.locator('[data-breadcrumb-trail] [aria-current="location"]'),
	).toHaveText("Inspect");
});

test("Previous resumes the source task and retains its saved record world", {
	tag: "@seed:previous-task",
}, async ({ scenario, page }) => {
	const { previousTask } = seedFor(scenario, "previous-task");
	const { formsFirst, caseFirst } = PREVIOUS_TASK_SEED;
	const main = page.locator("main");
	test.setTimeout(90_000);
	await openBuilder(page, previousTask.routes.formsFirst);
	await expect(
		main.getByRole("button", { name: formsFirst.formName, exact: true }),
	).toBeVisible({ timeout: 20_000 });
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await main
		.getByRole("button", { name: formsFirst.formName, exact: true })
		.click();
	await main
		.getByRole("button", {
			name: new RegExp(`^View details for ${formsFirst.caseName}`),
		})
		.click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	const repairState = main.getByRole("textbox", {
		name: formsFirst.fieldLabel,
	});
	await expect(repairState).toHaveValue("Before submission");
	await repairState.fill("Saved repair");
	await main.getByRole("button", { name: "Submit", exact: true }).click();
	// The conditional link is false after this save. Previous drops the source
	// selection and resumes the same form's selector, independent of Details.
	const repairedRow = main.getByRole("button", {
		name: new RegExp(`^View details for ${formsFirst.caseName}, Saved repair`),
	});
	await expect(repairedRow).toBeVisible({ timeout: 20_000 });
	await expect(
		main.getByRole("button", { name: "Continue", exact: true }),
	).toHaveCount(0);
	await repairedRow.click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await expect(repairState).toHaveValue("Saved repair");
	await expect(
		main.getByRole("button", { name: "Submit", exact: true }),
	).toBeEnabled();

	await openBuilder(page, previousTask.routes.caseFirst);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	const identity = page.getByRole("button", { name: /^Running as / });
	await identity.click();
	await page.getByRole("menuitemradio", { name: /^Android/ }).click();
	await expect(identity).toHaveAccessibleName(/ on Android\. /);
	await main.getByRole("button", { name: "Start", exact: true }).click();
	await main
		.getByRole("button", { name: new RegExp(`^${caseFirst.moduleName}`) })
		.click();
	const ticketState = await closeTicket(page, "Finish");
	const finish = main.getByRole("button", { name: "Finish", exact: true });
	await expect(
		main.getByRole("button", { name: caseFirst.inspectFormName, exact: true }),
	).toBeVisible({ timeout: 20_000 });
	await expect(
		main.getByRole("button", { name: "Continue", exact: true }),
	).toHaveCount(0);
	await main
		.getByRole("button", { name: caseFirst.inspectFormName, exact: true })
		.click();
	await expect(ticketState).toHaveValue("Closed with note");
	await expect(finish).toBeEnabled();
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText(caseFirst.caseName);
	await page
		.getByRole("navigation", { name: "Page navigation" })
		.getByRole("button", { name: "Go back", exact: true })
		.click();
	await main
		.getByRole("button", { name: caseFirst.inspectFormName, exact: true })
		.click();
	await expect(ticketState).toHaveValue("Closed with note");
	await expect(finish).toBeEnabled();
	await ticketState.fill("Inspection saved");
	await finish.click();
	// The next form's explicit module return retires the leaf selection and
	// the prior receipt. Fresh Results no longer offer the closed ticket.
	await expectRemainingTicket(page);
});

test("Web Apps Previous lets a worker request all tickets with an empty filter", {
	tag: "@seed:previous-task",
}, async ({ scenario, page }) => {
	const { previousTask } = seedFor(scenario, "previous-task");
	const { caseFirst } = PREVIOUS_TASK_SEED;
	const main = page.locator("main");
	await openBuilder(page, previousTask.routes.caseFirst);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await expect(
		page.getByRole("button", { name: /^Running as / }),
	).toHaveAccessibleName(/ in Web Apps\. /);
	const ticketState = await closeTicket(page, "Submit");
	const filter = await expectEmptyReturn(page);
	const inspect = main.getByRole("button", {
		name: caseFirst.inspectFormName,
		exact: true,
	});
	await expect(inspect).toHaveCount(0);
	await filter.press("Enter");
	await expectRemainingTicket(page);
	await expect(filter).toHaveValue("");
	await filter.fill(caseFirst.caseName);
	await expect(
		main.getByRole("heading", { name: "No cases match your filter" }),
	).toBeVisible();
	await filter.fill(caseFirst.otherCaseName);
	const other = await expectRemainingTicket(page);
	await filter.clear();
	await expectRemainingTicket(page);
	await other.click();
	await main.getByRole("button", { name: "Continue", exact: true }).click();
	await inspect.click();
	await expect(ticketState).toHaveValue("Before submission");
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText(caseFirst.otherCaseName);
	await ticketState.fill("Inspection saved");
	await main.getByRole("button", { name: "Submit", exact: true }).click();
	await expect(
		main.getByRole("button", {
			name: new RegExp(
				`^View details for ${caseFirst.otherCaseName}, Inspection saved`,
			),
		}),
	).toBeVisible();
});

test("changing the worker language requests the ticket list again", {
	tag: "@seed:previous-task",
}, async ({ scenario, page }) => {
	const { previousTask } = seedFor(scenario, "previous-task");
	const { otherCaseName } = PREVIOUS_TASK_SEED.caseFirst;
	await openBuilder(page, previousTask.routes.caseFirst);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await closeTicket(page, "Submit");
	await expectEmptyReturn(page);
	const language = page.getByRole("button", { name: /^Worker language:/ });
	await language.click();
	await page
		.getByRole("menuitemradio", { name: "Español", exact: true })
		.click();
	await expect(
		page.locator("main").getByRole("button", {
			name: new RegExp(`^Ver detalles de ${otherCaseName}`),
		}),
	).toBeVisible();
	await language.click();
	await page
		.getByRole("menuitemradio", { name: "English", exact: true })
		.click();
	await expectRemainingTicket(page);
});

async function registerCompletedVisit(page: Page, appId: string) {
	const main = page.locator("main");
	const finish = main.getByRole("button", {
		name: "Finish visit",
		exact: true,
	});
	const inspect = main.getByRole("button", {
		name: "Inspect visit",
		exact: true,
	});
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await main.getByRole("button", { name: /^Visit registration\b/ }).click();
	await main.getByRole("button", { name: "Register completed visit" }).click();
	await main.getByRole("textbox", { name: "Visit name" }).fill("Done visit");
	await main.getByRole("button", { name: "Submit", exact: true }).click();

	// The link names Finish visit, but the visit is already closed.
	// The list precedes that command, so both forms wait for a choice.
	const filter = await expectEmptyReturn(page);
	await expect(finish).toHaveCount(0);
	await expect(inspect).toHaveCount(0);
	await filter.press("Enter");
	return { main, finish, inspect };
}

test("Web Apps offers both forms after a link carries a closed visit to their shared list", {
	tag: "@seed:previous-shared-case",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "previous-shared-case");
	const { main, finish, inspect } = await registerCompletedVisit(page, appId);
	await expect(
		main.getByRole("button", { name: /^Continue with First visit\b/ }),
	).toBeVisible();
	await expect(
		main.getByRole("button", { name: /^Continue with Done visit\b/ }),
	).toHaveCount(0);
	await main
		.getByRole("button", { name: /^Continue with Second visit\b/ })
		.click();
	await expect(finish).toBeVisible();
	await expect(inspect).toBeVisible();
	await inspect.click();
	await expect(
		main.getByRole("textbox", { name: "Inspection note" }),
	).toHaveValue("Open");
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText("Second visit");
});

test("Web Apps offers an additional case type on a Basic list after a registration closes its new visit", {
	tag: "@seed:mixed-visit-registration",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "mixed-visit-registration");
	const { main, finish, inspect } = await registerCompletedVisit(page, appId);
	// No open visits remain. The same list also offers clinics.
	const clinic = main.getByRole("button", { name: /^Continue with Clinic\b/ });
	await expect(clinic).toBeVisible();
	await expect(
		main.getByRole("button", { name: /^Continue with Done visit\b/ }),
	).toHaveCount(0);
	await clinic.click();
	await expect(finish).toBeVisible();
	await inspect.click();
	await expect(
		main.getByRole("textbox", { name: "Inspection note" }),
	).toHaveValue("Clinic note");
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText("Clinic");
});

async function reviewEpisode(
	page: Page,
	appId: string,
	platform: "Web Apps" | "Android",
) {
	const main = page.locator("main");
	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	if (platform === "Android") {
		await page.getByRole("button", { name: /^Running as / }).click();
		await page.getByRole("menuitemradio", { name: /^Android/ }).click();
		await main.getByRole("button", { name: "Start", exact: true }).click();
	}
	await main.getByRole("button", { name: /^Households\b/ }).click();
	await main.getByRole("button", { name: /^Continue with Cedar\b/ }).click();
	await main
		.getByRole("button", { name: "Review episode", exact: true })
		.click();
	await main.getByRole("textbox", { name: "Episode name" }).fill("Reviewed");
	const submit = main.getByRole("button", {
		name: platform === "Android" ? "Finish" : "Submit",
		exact: true,
	});
	await submit.click();
	return { main, submit };
}

test("Web Apps reopens the episode list when a link carries a child whose type changed", {
	tag: "@seed:allocated-child",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "allocated-child");
	const { main } = await reviewEpisode(page, appId, "Web Apps");
	// The link names Finish episode, but the new case is now a reviewed
	// case. This list waits for a worker even though one episode remains.
	const filter = await expectEmptyReturn(page);
	await filter.press("Enter");
	const open = main.getByRole("button", {
		name: /^Continue with Open episode\b/,
	});
	await expect(open).toBeVisible();
	await expect(
		main.getByRole("button", { name: /^Continue with Reviewed\b/ }),
	).toHaveCount(0);
	await open.click();
	await expect(
		main.getByRole("button", { name: "Inspect episode", exact: true }),
	).toBeVisible();
	await main
		.getByRole("button", { name: "Finish episode", exact: true })
		.click();
	await expect(main.getByRole("textbox", { name: "Episode note" })).toHaveValue(
		"Awaiting review",
	);
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText("Open episode");
});

async function readEpisodeCases(appId: string) {
	const pool = smokeDatabase();
	try {
		return await pool.query(
			`SELECT case_type, case_name, properties->>'note' AS note
			 FROM cases WHERE app_id = $1 AND case_type IN ('episode', 'reviewed')
			 ORDER BY case_type`,
			[appId],
		);
	} finally {
		await pool.end();
	}
}

test("Web Apps keeps Finish episode open for a replacement when Browse has its own menu item", {
	tag: "@seed:allocated-child-browse",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "allocated-child-browse");
	const { main, submit } = await reviewEpisode(page, appId, "Web Apps");
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	const current = trail.locator(
		'[data-breadcrumb-trail] [aria-current="location"]',
	);
	// Browse has its own case choice, so the link has already chosen the
	// form when Web Apps rejects the child and asks for another episode.
	const filter = await expectEmptyReturn(page);
	await expect(current).toHaveText("Finish episode");
	await expect(trail).not.toContainText("Reviewed");
	await filter.press("Enter");
	const open = main.getByRole("button", {
		name: /^Continue with Open episode\b/,
	});
	await expect(open).toBeVisible();
	await expect(
		main.getByRole("button", { name: /^Continue with Reviewed\b/ }),
	).toHaveCount(0);
	await open.click();

	const note = main.getByRole("textbox", { name: "Episode note" });
	await expect(note).toHaveValue("Awaiting review");
	await expect(current).toHaveText("Open episode");
	await expectTrailCrumbOffered(page, "Finish episode");
	await expect(trail).not.toContainText("Reviewed");
	await note.fill("Done");
	await submit.click();
	await expect(note).toBeHidden();
	const cases = await readEpisodeCases(appId);
	expect(cases.rows).toEqual([
		{ case_type: "episode", case_name: "Open episode", note: "Done" },
		{ case_type: "reviewed", case_name: "Reviewed", note: null },
	]);
});

test("Android updates the same case when a link carries a child whose type changed", {
	tag: "@seed:allocated-child",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "allocated-child");
	const { main, submit } = await reviewEpisode(page, appId, "Android");
	await main.getByRole("textbox", { name: "Episode note" }).fill("Done");
	await expect(
		page.getByRole("navigation", { name: "Page navigation" }),
	).toContainText("Reviewed");
	await submit.click();
	await expect(
		main.getByRole("button", { name: "Inspect episode", exact: true }),
	).toBeVisible();

	const cases = await readEpisodeCases(appId);
	expect(cases.rows).toEqual([
		{
			case_type: "episode",
			case_name: "Open episode",
			note: "Awaiting review",
		},
		{ case_type: "reviewed", case_name: "Reviewed", note: "Done" },
	]);
});

test("Web Apps rechecks a shared visit before Previous offers either form", {
	tag: "@seed:previous-shared-case",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "previous-shared-case");
	const main = page.locator("main");
	const trail = page.getByRole("navigation", { name: "Page navigation" });
	const start = main.getByRole("button", { name: /^Visits and clinics\b/ });
	const clinic = main.getByRole("button", { name: /^Continue with Clinic\b/ });
	const first = main.getByRole("button", {
		name: /^Continue with First visit\b/,
	});
	const second = main.getByRole("button", {
		name: /^Continue with Second visit\b/,
	});
	const visit = main.getByRole("button", { name: "Visit note", exact: true });
	const sibling = main.getByRole("button", {
		name: "Another note",
		exact: true,
	});
	const submit = main.getByRole("button", { name: "Submit", exact: true });
	const expectMenu = async (caseName: string) => {
		await expect(visit).toBeVisible();
		await expect(sibling).toBeVisible();
		await expect(trail).toContainText(caseName);
		await expect(first).toHaveCount(0);
		await expect(second).toHaveCount(0);
	};
	const saveNote = async (value: string) => {
		await main.getByRole("textbox", { name: "Note" }).fill(value);
		await submit.click();
	};

	await openBuilder(page, `/build/${appId}`);
	await page.getByRole("button", { name: "Preview", exact: true }).click();
	await start.click();
	await clinic.click();
	await main.getByRole("button", { name: "Begin visit", exact: true }).click();
	// The mixed list binds its clinic even though the form declares a visit.
	const opening = main.getByRole("textbox", { name: "Opening note" });
	await expect(opening).toBeEditable();
	await expect(trail).toContainText("Clinic");
	await opening.fill("Ready");
	await submit.click();

	// The clinic ID is absent from Visits. Choosing a replacement still
	// leaves both commands available, even though the link named Visit note.
	const filter = await expectEmptyReturn(page);
	await expect(clinic).toHaveCount(0);
	await expect(visit).toHaveCount(0);
	await expect(sibling).toHaveCount(0);
	await filter.fill("visit");
	await expect(first).toBeVisible();
	await expect(second).toBeVisible();
	// Another worker changes the first visit after this list loaded. A
	// refused pick reopens the list on the same history entry.
	const edits = smokeDatabase();
	try {
		const changeNote = async (value: string) => {
			const changed = await edits.query(
				`UPDATE cases SET properties = jsonb_set(properties, '{note}', to_jsonb($2::text))
				 WHERE app_id = $1 AND case_type = 'visit' AND case_name = 'First visit'`,
				[appId, value],
			);
			expect(changed.rowCount).toBe(1);
		};
		await changeNote("Seen");
		await first.click();
		await expect(
			main.getByText("Web Apps couldn't select this record"),
		).toBeVisible();
		await changeNote("Open");
	} finally {
		await edits.end();
	}
	await main.getByRole("button", { name: "Choose another record" }).click();
	await expect(first).toBeVisible();
	await expect(second).toBeVisible();
	await second.click();
	await expectMenu("Second visit");
	// The command is still ahead of the choice on the returned menu.
	await page.goBack();
	await expect(first).toBeVisible();
	await expect(second).toBeVisible();
	await page.goForward();
	await expectMenu("Second visit");
	await visit.click();
	await saveNote("Open");

	// The same record still qualifies. Previous goes straight to its menu.
	await expectMenu("Second visit");
	await pressTrailCrumb(page, "Home");
	await expect(start).toBeVisible();
	await page.goBack();
	await expectMenu("Second visit");
	await visit.click();
	await saveNote("Seen");

	// This time the saved visit left the list. Ask for a visit before
	// showing either command, then save through the other one.
	await expectEmptyReturn(page);
	await expect(visit).toHaveCount(0);
	await expect(sibling).toHaveCount(0);
	// Back reopens the list as a fresh request without any filter.
	await pressTrailCrumb(page, "Home");
	await expect(start).toBeVisible();
	await page.goBack();
	await expect(first).toBeVisible();
	await expect(filter).toHaveValue("");
	await expect(second).toHaveCount(0);
	await first.click();
	await expectMenu("First visit");
	await pressTrailCrumb(page, "Home");
	await expect(start).toBeVisible();
	await page.goBack();
	await expectMenu("First visit");
	await sibling.click();
	// Only the sibling's extra choice remains. Asking for the shared visit
	// again would show the same rows but on a different step.
	const otherVisit = main.getByRole("region", {
		name: "Other visit",
		exact: true,
	});
	await otherVisit
		.getByRole("button", { name: /^Continue with First visit\b/ })
		.click();
	await saveNote("Reviewed");
	await expect(start).toBeVisible();

	const pool = smokeDatabase();
	try {
		// The direct opening's first receipt makes later openings use the
		// device's local cases. The source must finish its link first.
		const submitted = await pool.query(
			`SELECT c.case_name, i.device_journal_order::int AS position,
			        (i.result->>'deviceJournalHasLocalCases')::boolean AS local_cases
			 FROM form_submission_intents i
			 LEFT JOIN cases c ON c.app_id = i.app_id AND c.project_id = i.project_id
			    AND c.case_id = i.result->'primaryCaseIds'->>0
			 WHERE i.app_id = $1 ORDER BY i.device_journal_order`,
			[appId],
		);
		expect(submitted.rows).toEqual([
			{ case_name: "Clinic", position: 1, local_cases: true },
			{ case_name: "Second visit", position: 2, local_cases: true },
			{ case_name: "Second visit", position: 3, local_cases: true },
			{ case_name: "First visit", position: 4, local_cases: true },
		]);
		const result = await pool.query(
			`SELECT case_name, properties->>'note' AS note
			 FROM cases WHERE app_id = $1 AND case_type IN ('visit', 'clinic')
			 ORDER BY case_name`,
			[appId],
		);
		expect(result.rows).toEqual([
			{ case_name: "Clinic", note: null },
			{ case_name: "First visit", note: "Reviewed" },
			{ case_name: "Second visit", note: "Seen" },
		]);
	} finally {
		await pool.end();
	}
});
