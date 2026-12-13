import { resolve } from "node:path";
import { testUuid } from "../../../__tests__/helpers/uuid";
import type {} from "../../lib/choice-answer-client";
import { componentPeer } from "../../lib/componentPeer";
import { expect, test } from "../../lib/fixtures";

const BOUNDARY_MODULES = [
	"@/lib/preview/engine/caseDataBinding",
	"@/lib/preview/engine/lookupDataBinding",
	"@/lib/preview/entryPointLaunchAction",
	"@/lib/auth/hooks/useAuth",
	"@/lib/lookup/actions",
	"@/lib/deployment/actions",
	"@/lib/doc/platformChangePreflight",
	"@/lib/preview/xpath/browserWorkerClient",
];

async function choicePeer() {
	const boundary = resolve("e2e/lib/choice-answer-boundary.ts");
	return componentPeer(
		"e2e/lib/choice-answer-client.tsx",
		[],
		Object.fromEntries(BOUNDARY_MODULES.map((name) => [name, boundary])),
	);
}

test("Web Apps keeps an ambiguous starting case visible until the worker clears it", async ({
	page,
}) => {
	const peer = await choicePeer();
	try {
		const submissions: unknown[] = [];
		await page.route(`${peer.origin}/submission`, async (route) => {
			submissions.push(route.request().postDataJSON()[0]);
			await route.fulfill({
				json: { kind: "error", message: "Transport unavailable. Try again." },
			});
		});
		await page.goto(`${peer.origin}/?position`);
		const zoe = page.getByRole("radio", { name: "Zoe", exact: true });
		const submit = page.getByRole("button", { name: "Submit", exact: true });
		const clear = page.getByRole("button", { name: "Clear selection" });
		const warning = page.getByText(
			"The selected cases could not be confirmed.",
		);
		await expect(page.getByRole("radio")).toHaveCount(1);
		await expect(zoe).toBeChecked();
		await expect(clear).toHaveCount(0);

		await submit.click();
		await expect(warning).toBeVisible();
		await expect(zoe).toBeChecked();
		expect(submissions).toHaveLength(0);

		await clear.click();
		await expect(zoe).not.toBeChecked();
		await expect(warning).toHaveCount(0);
		await expect(clear).toHaveCount(0);
		await submit.click();
		await expect(page.getByRole("alert")).toHaveText(
			"Transport unavailable. Try again.",
		);
		expect(submissions).toMatchObject([
			{
				kind: "followup",
				caseIds: ["old-record"],
				operationAnswers: {
					root: expect.arrayContaining([
						expect.objectContaining({
							fieldUuid: testUuid("choice-check-field"),
							value: "",
						}),
					]),
				},
			},
		]);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.choiceCheckAudit?.dispose());
		} finally {
			await peer.close();
		}
	}
});

test("stale choice diagnostic and repair routes on web", async ({ page }) => {
	const peer = await choicePeer();
	try {
		await page.goto(`${peer.origin}/?web`);
		const panel = page.locator("[data-choice-answer-check]");
		await expect(panel).toContainText('stage holds "retired"');
		await expect(panel).toContainText("Web Apps cannot display");
		expect(await page.evaluate(() => window.choiceCheckAudit.answer())).toBe(
			"retired",
		);
		await expect(page.getByRole("radio")).toHaveCount(0);
		await page.getByRole("button", { name: "View selected record" }).click();
		await expect(page.getByRole("dialog")).toContainText("retired");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await page.getByRole("button", { name: "Edit question" }).click();
		expect(
			await page.evaluate(() => window.choiceCheckAudit.previewing()),
		).toBe(false);
		await expect(page).toHaveURL(/choice-check/);
		await page.evaluate(() => window.choiceCheckAudit.resume());
		await expect(panel).toBeVisible();
		// The real document gate removes the preload; the committed engine
		// entry must discard the diagnostic and open an ordinary blank question.
		await page.evaluate(() => window.choiceCheckAudit.repair());
		await page.getByRole("button", { name: "Try again" }).click();
		await expect(panel).toHaveCount(0);
		await expect(
			page.getByRole("radio", { name: "Yes", exact: true }),
		).toBeVisible();
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.choiceCheckAudit?.dispose());
		} finally {
			await peer.close();
		}
	}
});

// Android's widget checks only an offered choice that matches the saved code,
// so the question opens with nothing chosen and says the saved answer is no
// longer offered. The record's answer stays as it was until the worker leaves
// the screen.
test("stale choice answer opens unanswered with its note on android", async ({
	page,
}) => {
	const peer = await choicePeer();
	try {
		await page.goto(`${peer.origin}/?android`);
		await expect(
			page.getByText(
				"Saved answer “retired” is no longer offered. You can choose from the available answers.",
			),
		).toBeVisible();
		await expect(page.locator("[data-choice-answer-check]")).toHaveCount(0);
		for (const name of ["Yes", "No"])
			await expect(
				page.getByRole("radio", { name, exact: true }),
			).not.toBeChecked();
		expect(await page.evaluate(() => window.choiceCheckAudit.answer())).toBe(
			"retired",
		);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.choiceCheckAudit?.dispose());
		} finally {
			await peer.close();
		}
	}
});
