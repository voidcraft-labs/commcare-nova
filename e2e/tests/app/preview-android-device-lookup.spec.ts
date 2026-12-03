import { execFile as execChild } from "node:child_process";
import { promisify } from "node:util";
import { request } from "@playwright/test";
import { ANDROID_DEVICE_LOOKUP } from "../../lib/androidDeviceLookupSeed";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";

const execFile = promisify(execChild);
const nativeDeviceOrigin = process.env.NOVA_PROOF_ANDROID_DEVICE_ORIGIN;

async function runExternalAndroidActivity(href: string, payload: object) {
	const origin = new URL(nativeDeviceOrigin ?? "");
	if (origin.origin !== "http://127.0.0.1:3000")
		throw new Error(
			"The synthetic Android companion must use the emulator's loopback.",
		);
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
	await execFile("adb", [
		"shell",
		"run-as app.commcare.nova.androidpreview.proof sh -c " +
			`'mkdir -p files && printf %s ${encoded} | base64 -d > files/lookup-result.json'`,
	]);
	const launched = await execFile("adb", [
		"shell",
		`am start -W -a android.intent.action.VIEW -d '${new URL(href, origin).href}' -p app.commcare.nova.androidpreview`,
	]);
	expect(launched.stdout).toContain("Status: ok");
}

test.use({
	userAgent:
		"Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
});

test("an Android lookup matches a barcode beyond page one, ranks calculated keys and carries the result into signed Preview forms", {
	tag: "@seed:android-device-lookup",
}, async ({ page, scenario, baseURL }) => {
	const {
		androidDeviceLookup: { appId },
	} = seedFor(scenario, "android-device-lookup");
	const seed = ANDROID_DEVICE_LOOKUP;
	const device = await request.newContext({ baseURL });
	try {
		await openBuilder(page, `/build/${appId}`);
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		const preview = page.locator("main[data-preview-scroll-container]");
		await preview.getByRole("button", { name: "Start", exact: true }).click();
		await preview.getByRole("button", { name: /^Visits/ }).click();
		const rows = preview.locator("[data-case-result-row]");
		await expect(rows).toHaveCount(50);
		await expect(
			preview.getByText(seed.reachedName, { exact: true }),
		).toHaveCount(0);

		const send = async (
			result: {
				kind: "case-list";
				primary?: string | null;
				extras?: string[][];
				matches?: { key: string; strength: string }[];
			},
			nativeFixture: object,
		) => {
			await preview
				.getByRole("button", { name: seed.button, exact: true })
				.click();
			const link = preview.getByRole("link", {
				name: seed.button,
				exact: true,
			});
			await expect(link).toHaveAttribute(
				"href",
				/^\/android-preview\/open#[A-Za-z0-9_-]{43}$/,
			);
			const href = await link.getAttribute("href");
			if (!href) throw new Error("The Android link did not settle.");
			if (nativeDeviceOrigin) {
				await runExternalAndroidActivity(href, nativeFixture);
				await expect(link).toHaveCount(0);
				return;
			}
			const claim = href.split("#")[1];
			const opened = await device.post("/api/android-preview/device", {
				headers: { Authorization: `Bearer ${claim}` },
				data: { operation: "claim" },
			});
			expect(opened.status()).toBe(200);
			const handshake = await opened.json();
			expect(handshake.request).toMatchObject({
				kind: "case-list",
				action: seed.action,
				extras: [["purpose", "Visit"]],
				responseKeys: ["barcode"],
			});
			const returned = await device.post("/api/android-preview/device", {
				headers: { Authorization: `Bearer ${handshake.reply}` },
				data: { operation: "reply", result },
			});
			expect(returned.status()).toBe(204);
			await expect(link).toHaveCount(0);
		};

		await send(
			{
				kind: "case-list",
				primary: null,
				extras: [["barcode", seed.reachedName]],
			},
			{ barcode: seed.reachedName },
		);
		await expect(rows).toHaveCount(1);
		await expect(rows.first()).toContainText(seed.reachedName);

		const ranked = {
			kind: "case-list" as const,
			matches: [
				{ key: seed.reachedKey, strength: "★★★★★" },
				{ key: "visit:unavailable", strength: "★★★★★" },
			],
		};
		const nativeMatches = { keys: ranked.matches.map(({ key }) => key) };
		await send(ranked, nativeMatches);
		await expect(rows).toHaveCount(1);
		await expect(
			rows.first().locator("[data-android-lookup-strength]"),
		).toContainText("★★★★★");

		await send({ kind: "case-list", matches: [] }, {});
		await expect(rows).toHaveCount(0);
		await preview
			.getByRole("button", { name: "Clear the filter", exact: true })
			.click();
		await expect(rows).toHaveCount(50);
		await expect(
			preview.getByText(seed.reachedName, { exact: true }),
		).toHaveCount(0);

		await send(ranked, nativeMatches);
		await expect(rows).toHaveCount(1);
		await rows
			.first()
			.getByRole("button", { name: /Zebra Quartz/ })
			.click();
		const keepCase = preview.getByRole("button", {
			name: "Continue",
			exact: true,
		});
		const record = preview.getByRole("button", { name: /^Record visit/ });
		await expect(keepCase.or(record)).toBeVisible();
		if (await keepCase.isVisible()) await keepCase.click();
		await record.click();
		await preview
			.getByRole("textbox", { name: /Note/ })
			.fill("Checked the visit");
		await preview.getByRole("button", { name: "Next", exact: true }).click();
		await expect(
			preview.getByText("Lookup returned 2 keys", { exact: true }),
		).toBeVisible();
	} finally {
		await device.dispose();
	}
});
