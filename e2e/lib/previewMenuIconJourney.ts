import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { componentPeer } from "./componentPeer";
import { closePageWithUnload } from "./errorGuard";
import { expect } from "./fixtures";

export async function verifyAndroidMenuIcons(page: Page) {
	const peer = await componentPeer("e2e/lib/preview-menu-icons-client.tsx", []);
	try {
		await page.route("**/api/media/**", (route) =>
			route.fulfill({
				path: resolve("proof/hq-apps/hq-kept-settings/media/0.png"),
				contentType: "image/png",
			}),
		);
		const httpIcon = "http://menu-icons.example.test/visit.png";
		await page.route(httpIcon, (route) =>
			route.fulfill({ status: 404, body: "Image was removed" }),
		);
		await page.goto(peer.origin);
		const stop = page.getByRole("heading", {
			name: "CommCare for Android can’t open this screen",
		});
		await page.getByRole("button", { name: "Español" }).click();
		await page.getByRole("button", { name: "Start visit" }).click();
		await expect(
			page.getByRole("heading", { name: "Safe visit" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Home", exact: true }).click();
		const visit = page.getByRole("button", { name: "Check an earlier visit" });
		await visit.scrollIntoViewIfNeeded();
		await expect(stop).toBeVisible();
		await page.getByRole("button", { name: "Change selected case" }).click();
		await expect(stop).toHaveCount(0);
		await page.getByRole("button", { name: "Start visit" }).click();
		await expect(
			page.getByRole("heading", { name: "Safe visit" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Home", exact: true }).click();
		await page.getByRole("button", { name: "Change selected case" }).click();
		await expect(
			page.getByRole("button", { name: "Start visit" }),
		).toBeVisible();
		await page.getByRole("button", { name: "Load icon with options" }).click();
		await expect(stop).toBeVisible();

		await page.getByRole("button", { name: "Web Apps" }).click();
		await expect(stop).toHaveCount(0);
		await visit.scrollIntoViewIfNeeded();
		await expect(visit.locator("[data-menu-fallback]")).toHaveCount(1);
		const [missing] = await Promise.all([
			page.waitForResponse(httpIcon),
			page.getByRole("button", { name: "Use an HTTP icon" }).click(),
		]);
		expect(missing.status()).toBe(404);
		await expect(visit.locator("span")).toHaveCSS(
			"background-image",
			`url("${httpIcon}")`,
		);
		await expect(visit.locator("[data-menu-fallback]")).toHaveCount(0);
		await expect(visit.locator("span")).toHaveCSS("background-size", "cover");
		await page.getByRole("button", { name: "Use grid layout" }).click();
		await expect(visit.locator("span")).toHaveCSS("background-size", "contain");
		await page.getByRole("button", { name: "English" }).click();
		await page.getByRole("button", { name: "Android" }).click();
		await visit.scrollIntoViewIfNeeded();
		await expect(visit.locator("img")).toHaveJSProperty("naturalWidth", 1);
		await expect(stop).toHaveCount(0);
		await page
			.getByRole("button", { name: "Use a relative recording" })
			.click();
		await expect(visit).toBeVisible();
		await expect(stop).toHaveCount(0);
		await visit.hover();
		await page.mouse.down();
		try {
			await expect(stop).toBeVisible();
			await expect(
				page.getByText("A recording on this screen", { exact: false }),
			).toBeVisible();
		} finally {
			await page.mouse.up();
		}
		await page.getByRole("button", { name: "Web Apps" }).click();
		await expect(stop).toHaveCount(0);
		await page.getByRole("button", { name: "Android" }).click();
		await expect(visit).toBeVisible();
		await expect(stop).toHaveCount(0);
		await page.getByRole("button", { name: "Web Apps" }).click();
		await page.getByRole("button", { name: "Use list layout" }).click();
		const audio = page.locator("audio").filter({ visible: true });
		await expect(audio).toHaveCount(1);
		await expect(audio).not.toHaveAttribute("src");
		await page.getByRole("button", { name: "Android" }).click();
		await expect(stop).toBeVisible();
	} finally {
		try {
			await closePageWithUnload(page);
		} finally {
			await peer.close();
		}
	}
}
