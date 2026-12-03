import { execFile as execChild } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import {
	_android,
	type BrowserContext,
	type Page,
	request,
} from "@playwright/test";
import { ANDROID_DEVICE_LOOKUP } from "../../lib/androidDeviceLookupSeed";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, reloadPage } from "../../lib/pageLoads";

const execFile = promisify(execChild);
const nativeDeviceOrigin = process.env.NOVA_PROOF_ANDROID_DEVICE_ORIGIN;

const companion = "app.commcare.nova.androidpreview";

function deviceOrigin(): URL {
	const origin = new URL(nativeDeviceOrigin ?? "");
	if (origin.origin !== "http://127.0.0.1:3000")
		throw new Error(
			"The synthetic Android companion must use the emulator's loopback.",
		);
	return origin;
}

async function writeCompanionFixture(payload: object) {
	const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
	await execFile("adb", [
		"shell",
		`run-as ${companion}.proof sh -c 'mkdir -p files && printf %s ${encoded} | base64 -d > files/lookup-result.json'`,
	]);
}

async function launchCompanion(href: string, activity: string) {
	const url = new URL(href, deviceOrigin());
	const launched = await execFile("adb", [
		"shell",
		`am start -W -a android.intent.action.VIEW -d '${url.href}' -n ${companion}/.${activity}`,
	]).catch(() => {
		throw new Error("Android did not open the companion activity.");
	});
	expect(launched.stdout).toContain("Status: ok");
}

async function runExternalAndroidActivity(href: string, payload: object) {
	await writeCompanionFixture(payload);
	await launchCompanion(href, "PreviewCalloutActivity");
}

test.use({
	userAgent:
		"Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36",
});

test("an Android lookup matches a barcode beyond page one, ranks calculated keys and carries their count into signed Preview", {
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

test("Android Preview connects only the device holding the one-use verifier", {
	tag: "@seed:android-device-lookup",
}, async ({ page, scenario, baseURL }) => {
	const {
		androidDeviceLookup: { appId },
	} = seedFor(scenario, "android-device-lookup");
	if (!baseURL)
		throw new Error("The signed smoke test needs Nova's nonproduction origin.");
	const origin = new URL(baseURL).origin;
	const host = "/api/android-preview/host";
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const emptyStorage = { cookies: [], origins: [] };
	const anonymous = await request.newContext({
		baseURL,
		storageState: emptyStorage,
	});
	const connected = await request.newContext({
		baseURL,
		storageState: emptyStorage,
	});
	try {
		const wrongOrigin = await page.request.post(host, {
			headers: { Origin: "https://example.invalid" },
			data: { app: appId, challenge },
		});
		expect(wrongOrigin.status()).toBe(403);
		const unsigned = await anonymous.post(host, {
			headers: { Origin: origin },
			data: { app: appId, challenge },
		});
		expect(unsigned.status()).toBe(401);
		const missingApp = await page.request.post(host, {
			headers: { Origin: origin },
			data: { app: "b1933e98-c7ac-418d-9ae2-830b2eb922d5", challenge },
		});
		expect(missingApp.status()).toBe(404);
		const authorized = await page.request.post(host, {
			headers: { Origin: origin },
			data: { app: appId, challenge },
		});
		expect(authorized.status()).toBe(200);
		const { token }: { token: string } = await authorized.json();
		expect(authorized.headers()["cache-control"]).toBe("no-store");

		const crossSite = await anonymous.post(host, {
			headers: {
				Origin: "https://example.invalid",
				"Sec-Fetch-Site": "cross-site",
			},
			form: { token, verifier },
			maxRedirects: 0,
		});
		expect(crossSite.status()).toBe(403);
		expect(crossSite.headers()["set-cookie"]).toBeUndefined();

		const stolen = await anonymous.post(host, {
			form: { token, verifier: randomBytes(32).toString("base64url") },
			maxRedirects: 0,
		});
		expect(stolen.status()).toBe(401);
		expect(stolen.headers()["set-cookie"]).toBeUndefined();
		const unscoped = await anonymous.post("/api/auth/one-time-token/verify", {
			data: { token },
			maxRedirects: 0,
		});
		expect(unscoped.status()).toBe(404);

		const complete = await connected.post(host, {
			form: { token, verifier },
			maxRedirects: 0,
		});
		expect(complete.status()).toBe(303);
		expect(complete.headers().location).toBe(`/build/${appId}`);
		expect(await complete.text()).toBe("");
		const account = await connected.get("/api/auth/get-session");
		expect(await account.json()).toBeNull();
		expect((await connected.get(`/api/apps/${appId}`)).status()).toBe(401);
		const preview = await connected.get(`/build/${appId}`, { maxRedirects: 0 });
		expect(preview.status()).toBe(200);
		expect(await preview.text()).toContain("data-android-preview-host");

		const replay = await anonymous.post(host, {
			form: { token, verifier },
			maxRedirects: 0,
		});
		expect(replay.status()).toBe(401);
		expect(replay.headers()["set-cookie"]).toBeUndefined();
	} finally {
		await Promise.all([anonymous.dispose(), connected.dispose()]);
	}
});

test("the signed Android host automatically starts a companion when the worker opens the list", {
	tag: "@seed:android-device-lookup",
}, async ({ page, scenario }) => {
	test.skip(
		!nativeDeviceOrigin,
		"This journey requires the Android proof emulator.",
	);
	const {
		androidDeviceLookup: { automaticAppId },
	} = seedFor(scenario, "android-device-lookup");
	const [device] = await _android.devices();
	let chrome: BrowserContext | undefined;
	try {
		chrome = await device.launchBrowser();
		const storage = await page.context().storageState();
		await chrome.addCookies(
			storage.cookies.map((cookie) => ({
				...cookie,
				domain: deviceOrigin().hostname,
			})),
		);
		await launchCompanion(
			`/android-preview/start?app=${automaticAppId}&worker=${ANDROID_DEVICE_LOOKUP.worker.uuid}&lang=eng`,
			"PreviewHostActivity",
		);
		let authorize: Page | undefined;
		await expect
			.poll(() => {
				authorize = chrome
					?.pages()
					.find((tab) => tab.url().includes("/android-preview/authorize?"));
				return authorize !== undefined;
			})
			.toBe(true);
		if (!authorize)
			throw new Error("The Android browser did not open the connection page.");
		await reloadPage(authorize);
		const asked = authorize.waitForResponse(
			(answer) =>
				new URL(answer.url()).pathname === "/api/android-preview/host",
		);
		await authorize
			.getByRole("button", { name: "Connect this device" })
			.click();
		expect((await asked).status()).toBe(200);
		const returnToPreview = authorize.getByRole("link", {
			name: "Return to Android Preview",
		});
		await expect(returnToPreview).toBeVisible();
		const href = await returnToPreview.getAttribute("href");
		if (!href) throw new Error("The browser did not authorize the device.");
		await launchCompanion(href, "PreviewHostActivity");

		const host = await device.webView({ pkg: companion });
		const runtime = await host.page();
		try {
			await runtime.waitForURL(
				(url) =>
					url.pathname === `/build/${automaticAppId}` &&
					url.searchParams.get("worker") ===
						ANDROID_DEVICE_LOOKUP.worker.uuid &&
					url.searchParams.get("lang") === "eng",
			);
		} catch (error) {
			const { stdout } = await execFile("adb", [
				"logcat",
				"-d",
				"-s",
				"NovaPreviewHost:W",
			]);
			const current = new URL(runtime.url());
			throw new Error(
				`Android Preview stayed on ${current.pathname}. ${stdout.trim()}`,
				{ cause: error },
			);
		}
		const preview = runtime.locator("main[data-preview-scroll-container]");
		await preview.getByRole("button", { name: "Start", exact: true }).click();
		const openVisitList = async (barcode: string) => {
			await writeCompanionFixture({ barcode });
			const opened = runtime.waitForResponse(
				(answer) =>
					new URL(answer.url()).pathname === "/api/android-preview/session" &&
					answer.request().postDataJSON()?.operation === "open",
			);
			const handoff = runtime.waitForResponse(async (answer) => {
				if (new URL(answer.url()).pathname !== "/api/android-preview/session")
					return false;
				const sent = answer.request().postDataJSON();
				if (sent?.operation !== "read") return false;
				expect(answer.status()).toBe(200);
				const reply = await answer.json();
				expect(reply.kind).not.toBe("expired");
				return reply.kind === "ready";
			});
			await preview.getByRole("button", { name: /^Visits/ }).click();
			const sent = (await opened).request().postDataJSON()?.request.extras;
			expect(sent).toContainEqual([
				"worker",
				ANDROID_DEVICE_LOOKUP.worker.name,
			]);
			expect(sent).toContainEqual(["restored_visits", "2"]);
			expect(await (await handoff).json()).toMatchObject({
				kind: "ready",
				result: { kind: "case-list", extras: [["barcode", barcode]] },
			});
			const rows = preview.locator("[data-case-result-row]");
			await expect(rows).toHaveCount(1);
			await expect(rows.first()).toContainText(barcode);
		};
		const back = () => execFile("adb", ["shell", "input", "keyevent", "4"]);
		await openVisitList(ANDROID_DEVICE_LOOKUP.reachedName);
		await back();
		await expect(
			preview.getByRole("button", { name: /^Visits/ }),
		).toBeVisible();
		await openVisitList("Unmatched visit");
		await back();
		await expect(
			preview.getByRole("button", { name: /^Visits/ }),
		).toBeVisible();
		await back();
		await expect(
			preview.getByRole("button", { name: "Start", exact: true }),
		).toBeVisible();
	} finally {
		try {
			await chrome?.close();
		} finally {
			await device.close();
		}
	}
});
