import { createServer, type ServerResponse } from "node:http";
import type { Dialog } from "@playwright/test";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder, openPage } from "../../lib/pageLoads";
import { removableRoutes } from "../../lib/routes";

/* A full-page navigation right after a save's `200` headers arrive cancels
 * the document's requests while the client is still reading the body. The
 * server committed the batch, so nothing failed that an operator should hear
 * about: the fixture's strict error guard fails this test on any client error
 * report, including one a departing document sends. */
test("a save the page's own departure cuts off after its 200 headers reports nothing", {
	tag: "@seed:member-role",
}, async ({ page, scenario }) => {
	const seed = seedFor(scenario, "member-role");
	const held: ServerResponse[] = [];
	const headersSent = Promise.withResolvers<void>();
	// Answers the save with the committed response's headers and the start of
	// its body, then holds the body open.
	const peer = createServer((_request, response) => {
		response.writeHead(200, { "Content-Type": "application/json" });
		response.write('{"ok":true,', () => headersSent.resolve());
		held.push(response);
	});
	const away = createServer((_request, response) => {
		response.setHeader("Content-Type", "text/html");
		response.end(
			"<!doctype html><title>Away</title><main>Away from the builder</main>",
		);
	});
	await Promise.all(
		[peer, away].map(
			(server) =>
				new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(0, "127.0.0.1", resolve);
				}),
		),
	);
	const origin = (server: typeof peer) => {
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("A local peer has no port");
		return `http://127.0.0.1:${address.port}`;
	};
	const routes = removableRoutes(page);
	const dialogs: Promise<void>[] = [];
	// The save has no receipt yet, so leaving asks first; this journey leaves.
	const onDialog = (dialog: Dialog) => {
		dialogs.push(
			dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss(),
		);
	};
	try {
		await openBuilder(page, `/build/${seed.appId}/${seed.moduleUuid}`);
		const title = page.locator('[data-testid="editable-title"]').visible();
		await expect(title).toBeEditable();
		let committed = false;
		await routes.route(`**/api/apps/${seed.appId}`, async (route) => {
			if (route.request().method() !== "PUT") return route.continue();
			// The server commits the batch; the page receives its headers only.
			const response = await route.fetch();
			expect(response.ok()).toBe(true);
			committed = true;
			await route.continue({ url: `${origin(peer)}/save` });
		});
		await title.fill("Saved before leaving");
		await title.press("Enter");
		await headersSent.promise;
		expect(committed).toBe(true);
		await expect(page.getByText("Saving…", { exact: true })).toBeVisible();

		page.on("dialog", onDialog);
		await openPage(page, `${origin(away)}/`);
		await expect(page.getByText("Away from the builder")).toBeVisible();
		page.off("dialog", onDialog);
		await Promise.all(dialogs);
		await routes.removeAll();

		// The edit the departure cut off was saved.
		await openBuilder(page, `/build/${seed.appId}/${seed.moduleUuid}`);
		await expect(title).toHaveValue("Saved before leaving");
	} finally {
		page.off("dialog", onDialog);
		await Promise.all(dialogs);
		await routes.removeAll();
		for (const response of held.splice(0)) response.destroy();
		await Promise.all(
			[peer, away].map(
				(server) =>
					new Promise<void>((resolve, reject) => {
						server.closeAllConnections();
						server.close((error) => (error ? reject(error) : resolve()));
					}),
			),
		);
	}
});
