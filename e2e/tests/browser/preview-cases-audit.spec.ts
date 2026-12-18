import { resolve } from "node:path";
import type { Page } from "@playwright/test";
import { componentPeer } from "../../lib/componentPeer";
import { expect, test } from "../../lib/fixtures";
import type {} from "../../lib/preview-cases-client";

const longCaseName =
	"ClientWithAnExtremelyLongImportedCaseNameThatHasNoNaturalWordBreaks";
const longModuleName =
	"CommunityFollowUpAndMedicationAdministrationResultsForTheNorthernServiceArea";
const longFormName =
	"CompleteTheCommunityFollowUpAndMedicationReconciliationWorkflow";

test("Preview case cards reflow at their own width and retain independent native cell actions", async ({
	page,
}) => {
	const boundary = resolve("e2e/lib/preview-cases-boundary.ts");
	const peer = await componentPeer("e2e/lib/preview-cases-client.tsx", [], {
		"@/lib/preview/engine/caseDataBinding": boundary,
		"@/lib/preview/engine/lookupDataBinding": boundary,
		"@/lib/preview/entryPointLaunchAction": boundary,
		"@/lib/auth/hooks/useAuth": boundary,
	});
	try {
		await page.setViewportSize({ width: 320, height: 720 });
		await page.goto(peer.origin);
		const action = page.getByRole("button", { name: /^View details for/ });
		await expect(action).toBeVisible();
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			longModuleName,
		);
		const title = page.getByRole("heading", { level: 1 });
		expect(
			await title.evaluate((node) => node.scrollWidth <= node.clientWidth),
		).toBe(true);
		const phone = page.getByRole("link", { name: "Call +1 202 555 0123" });
		const disclosure = page.getByRole("button", {
			name: "Unavailable. More information",
		});
		for (const control of [phone, disclosure]) {
			const box = await control.boundingBox();
			if (!box) throw new Error("Missing cell action");
			expect(box.height).toBeGreaterThanOrEqual(44);
			expect(box.width).toBeGreaterThanOrEqual(44);
		}
		await expect(phone).toHaveAttribute("href", "tel:+1 202 555 0123");
		await phone.evaluate((node) =>
			node.addEventListener("click", (event) => event.preventDefault()),
		);
		await phone.click();
		await expect(title).toHaveText(longModuleName);
		await disclosure.click();
		await expect(page.getByText("Why this value is shown")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByText("Why this value is shown")).toBeHidden();
		await expect(title).toHaveText(longModuleName);
		await action.focus();
		await page.keyboard.press("Enter");
		await expect(title).toHaveText(longCaseName);
		expect(
			await title.evaluate((node) => node.scrollWidth <= node.clientWidth),
		).toBe(true);
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const form = page.getByRole("button", { name: longFormName });
		await expect(form).toBeVisible();
		expect(
			await form.evaluate((node) => node.scrollWidth <= node.clientWidth),
		).toBe(true);
		// The menu's Back reaches the list past the detail the choice went
		// through, as a step back off the menu does on both platforms.
		await page
			.getByRole("button", { name: "Back to results", exact: true })
			.click();
		await expect(page.locator("[data-case-detail]")).toHaveCount(0);
		expect(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= window.innerWidth,
			),
		).toBe(true);

		// Widths bracket each authored column-count transition after the screen's
		// 48px inner gutters. The assertion measures actual field geometry.
		for (const [count, threshold] of [
			[3, 624],
			[4, 720],
			[5, 816],
			[6, 944],
		] as const) {
			await page.evaluate(
				(count) => window.previewCasesAudit.setCount(count),
				count,
			);
			await expect(page.locator("[data-case-result-field]")).toHaveCount(count);
			await page.setViewportSize({ width: threshold - 16, height: 900 });
			const fields = page.locator("[data-case-result-field]");
			await expect
				.poll(async () => {
					const first = await fields.nth(0).boundingBox(),
						second = await fields.nth(1).boundingBox();
					return first !== null && second !== null && second.y > first.y;
				})
				.toBe(true);
			await page.setViewportSize({ width: threshold + 16, height: 900 });
			await expect
				.poll(async () => {
					const first = await fields.nth(0).boundingBox(),
						second = await fields.nth(1).boundingBox();
					return (
						first !== null &&
						second !== null &&
						second.y === first.y &&
						second.x > first.x
					);
				})
				.toBe(true);
		}
		await page.evaluate(() => window.previewCasesAudit.setCount(7));
		await page.setViewportSize({ width: 1200, height: 900 });
		await expect(page.locator("[data-case-result-field]")).toHaveCount(7);
		const fields = page.locator("[data-case-result-field]");
		const first = await fields.nth(0).boundingBox(),
			last = await fields.nth(6).boundingBox();
		if (!first || !last) throw new Error("Missing seven-field layout");
		expect(last.y).toBeGreaterThan(first.y);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewCasesAudit?.dispose());
		} finally {
			try {
				await page.close();
			} finally {
				await peer.close();
			}
		}
	}
});

test("Several-case selection survives pagination in order and rejects a validation response from an old Project", async ({
	page,
}) => {
	page.setDefaultTimeout(10_000);
	const boundary = resolve("e2e/lib/preview-cases-boundary.ts");
	const peer = await componentPeer("e2e/lib/preview-cases-client.tsx", [], {
		"@/lib/preview/engine/caseDataBinding": boundary,
		"@/lib/preview/engine/lookupDataBinding": boundary,
		"@/lib/preview/entryPointLaunchAction": boundary,
		"@/lib/auth/hooks/useAuth": boundary,
	});
	await page.route("**/nova-icons/record_vitals.png", (route) =>
		route.fulfill({
			path: resolve("public/nova-icons/record_vitals.png"),
			contentType: "image/png",
		}),
	);
	const release = Promise.withResolvers<void>();
	const validations: string[][] = [];
	await page.route(`${peer.origin}/validate-selection`, async (route) => {
		const ids: string[] = route.request().postDataJSON();
		validations.push(ids);
		if (validations.length === 1) await release.promise;
		await route.fulfill({ json: [...ids].reverse() });
	});
	try {
		await page.goto(peer.origin);
		await expect(
			page.getByRole("button", { name: /^View details for/ }),
		).toBeVisible();
		await page.evaluate(() => window.previewCasesAudit.several());
		await page.getByRole("checkbox", { name: /^Choose Patient 2,/ }).check();
		await page.getByRole("button", { name: "Next", exact: true }).click();
		await page.getByRole("checkbox", { name: /^Choose Patient 51,/ }).check();
		await page.getByRole("button", { name: "Review selected cases" }).click();
		await expect(page.getByRole("dialog").getByRole("listitem")).toHaveText([
			/Patient 2/,
			/Patient 51/,
		]);
		await page
			.getByRole("button", { name: "Back to results", exact: true })
			.click();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		await expect.poll(() => validations.length).toBe(1);
		expect(validations[0]).toEqual(["patient-2", "patient-51"]);
		await page.evaluate(() => window.previewCasesAudit.refresh());
		const lateReply = page.waitForResponse((response) =>
			response.url().endsWith("/validate-selection"),
		);
		release.resolve();
		await (await lateReply).finished();
		await expect(
			page.getByText("0 cases selected", { exact: true }),
		).toBeVisible();
		expect(
			await page.evaluate(() => window.previewCasesAudit.target()),
		).toBeUndefined();
		await page.getByRole("checkbox", { name: /^Choose Patient 2,/ }).check();
		await page.getByRole("checkbox", { name: /^Choose Patient 1,/ }).check();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const icon = page
			.locator('[data-menu-layout="grid"]')
			.getByRole("button", { name: /^CompleteTheCommunityFollowUp/ })
			.locator("img");
		await expect(icon).toHaveAttribute("src", /record_vitals\.png$/);
		expect(
			await icon.evaluate(async (image) => {
				if (!(image instanceof HTMLImageElement))
					throw new Error("The form command must show an image.");
				await image.decode();
				return image.naturalWidth;
			}),
		).toBeGreaterThan(0);
		await page
			.getByRole("button", { name: /^CompleteTheCommunityFollowUp/ })
			.click();
		await expect
			.poll(() =>
				page.evaluate(() =>
					window.previewCasesAudit
						.target()
						?.cases?.map((value) => value.caseId),
				),
			)
			.toEqual(["patient-2", "patient-1"]);

		/* The form was chosen from the menu after its cases, so the session
		 * holds them beneath its command: a step back lands on that menu
		 * with both still chosen (`CommCareSession.stepBack`), and its Back
		 * lets them go as a second step back does. */
		const menuHeading = page.getByRole("heading", {
			name: "2 cases selected",
			exact: true,
		});
		expect(
			await page.evaluate(
				() => window.previewCasesAudit.target()?.formChosenAfterCase,
			),
		).toMatchObject({ fromCaseListMenu: true });
		await page.goBack();
		await expect(menuHeading).toBeVisible();
		await expect(
			page.getByRole("button", { name: /^CompleteTheCommunityFollowUp/ }),
		).toBeVisible();
		await expect(
			page.getByRole("button", { name: "Back to results", exact: true }),
		).toBeFocused();
		await page
			.getByRole("button", { name: "Back to results", exact: true })
			.click();
		await expect(menuHeading).toHaveCount(0);
		/* The menu's Back is a step back off the menu's own history entry: the
		 * target keeps the form and the cases, and the list it reaches holds
		 * neither, so a step forward shows the menu with both still chosen. */
		expect(
			await page.evaluate(() => window.previewCasesAudit.target()),
		).toMatchObject({
			cases: [{ caseId: "patient-2" }, { caseId: "patient-1" }],
			formChosenAfterCase: { fromCaseListMenu: true },
		});
		await page.goForward();
		await expect(menuHeading).toBeVisible();
		await page.goBack();
		await expect(menuHeading).toHaveCount(0);
	} finally {
		release.resolve();
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewCasesAudit?.dispose());
		} finally {
			await page.close();
			await peer.close();
		}
	}
});

test("Several cases whose menu reads a worker field the device lacks show the menu's refusal in its place", async ({
	page,
}) => {
	page.setDefaultTimeout(10_000);
	const boundary = resolve("e2e/lib/preview-cases-boundary.ts");
	const peer = await componentPeer("e2e/lib/preview-cases-client.tsx", [], {
		"@/lib/preview/engine/caseDataBinding": boundary,
		"@/lib/preview/engine/lookupDataBinding": boundary,
		"@/lib/preview/entryPointLaunchAction": boundary,
		"@/lib/auth/hooks/useAuth": boundary,
	});
	await page.route(`${peer.origin}/validate-selection`, async (route) => {
		const ids: string[] = route.request().postDataJSON();
		await route.fulfill({ json: ids });
	});
	try {
		await page.goto(peer.origin);
		await expect(
			page.getByRole("button", { name: /^View details for/ }),
		).toBeVisible();
		/* The Close case form shows only for a worker at one place. The
		 * member runs the app assigned nowhere, so the device holds no
		 * `commcare_location_id`, and Core fails the menu it lists once the
		 * cases are chosen (`MenuLoader`) rather than hiding the form. */
		await page.evaluate(() =>
			window.previewCasesAudit.severalReadingThePlace(),
		);
		await page.getByRole("checkbox", { name: /^Choose Patient 2,/ }).check();
		await page.getByRole("checkbox", { name: /^Choose Patient 1,/ }).check();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const refusal = page.locator('[data-preview-data-refusal-surface="menu"]');
		await expect(refusal).toBeVisible();
		await expect(refusal).toHaveAttribute("role", "alert");
		await expect(
			page.getByRole("heading", { name: "2 cases selected", exact: true }),
		).toBeVisible();
		await expect(
			page.getByRole("button", { name: /^CompleteTheCommunityFollowUp/ }),
		).toHaveCount(0);
		await expect(
			page.getByText("The selected cases could not be checked. Try again."),
		).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: "Back to results", exact: true }),
		).toBeFocused();
		expect(
			await page.evaluate(() => window.previewCasesAudit.target()),
		).toBeUndefined();
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewCasesAudit?.dispose());
		} finally {
			await page.close();
			await peer.close();
		}
	}
});

test("Worker case navigation follows Spanish and preserves the open record when language changes", async ({
	page,
}) => {
	const boundary = resolve("e2e/lib/preview-cases-boundary.ts");
	const peer = await componentPeer("e2e/lib/preview-cases-client.tsx", [], {
		"@/lib/preview/engine/caseDataBinding": boundary,
		"@/lib/preview/engine/lookupDataBinding": boundary,
		"@/lib/preview/entryPointLaunchAction": boundary,
		"@/lib/auth/hooks/useAuth": boundary,
	});
	try {
		await page.setViewportSize({ width: 320, height: 720 });
		await page.goto(peer.origin);
		await expect(
			page.getByLabel("Filter results", { exact: true }),
		).toBeVisible();
		await page.evaluate(() => window.previewCasesAudit.setCount(8));
		await page.getByRole("button", { name: "Español", exact: true }).click();
		const filter = page.getByLabel("Filtrar resultados", { exact: true });
		await expect(filter).toBeVisible();
		await expect(
			page.getByRole("list", { name: "Registros", exact: true }),
		).toBeVisible();
		await expect(page.locator("[data-results-count]")).toHaveText("1 registro");
		await filter.fill("does not exist");
		await expect(
			page.getByRole("heading", {
				name: "Ningún registro coincide con el filtro",
			}),
		).toBeVisible();
		await page
			.getByRole("button", { name: "Borrar el filtro", exact: true })
			.click();
		await expect(filter).toHaveValue("");
		// Clearing restores filter focus on the next frame; let that owned
		// transition finish before starting the next keyboard interaction.
		await expect(filter).toBeFocused();
		await page.getByRole("button", { name: /^Ver detalles de/ }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			longCaseName,
		);
		await expect(
			page
				.locator("[data-case-detail]")
				.getByText("Sin valor", { exact: true }),
		).toHaveCount(1);
		await page.getByRole("button", { name: "Continuar", exact: true }).click();
		await expect(
			page.getByText("¿Qué desea hacer con este registro?", { exact: true }),
		).toBeVisible();
		await page.getByRole("button", { name: "English", exact: true }).click();
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(
			longCaseName,
		);
		await expect(
			page.getByText("Choose what to do with this case", { exact: true }),
		).toBeVisible();
		// Back from the menu lets the case go and reaches the list, past the
		// detail the choice went through (`CommCareSession.stepBack` pops the
		// case, and both platforms show their case list there).
		await page
			.getByRole("button", { name: "Back to results", exact: true })
			.click();
		await expect(page.locator("[data-case-detail]")).toHaveCount(0);
		await expect(
			page.getByRole("button", { name: /^View details for/ }),
		).toHaveCount(1);
		await expect(page.locator("[data-results-count]")).toHaveText("1 case");
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewCasesAudit?.dispose());
		} finally {
			try {
				await page.close();
			} finally {
				await peer.close();
			}
		}
	}
});

test("Preview's quick filter finds a case by a column hidden from Results and by a tile's order carrier", async ({
	page,
}) => {
	const boundary = resolve("e2e/lib/preview-cases-boundary.ts");
	const peer = await componentPeer(
		"e2e/lib/preview-hidden-search-client.tsx",
		[],
		{
			"@/lib/preview/engine/caseDataBinding": boundary,
			"@/lib/preview/engine/lookupDataBinding": boundary,
			"@/lib/preview/entryPointLaunchAction": boundary,
			"@/lib/auth/hooks/useAuth": boundary,
		},
	);
	try {
		/* Neither value is on screen: the row list hides `field_4` from
		 * Results, and the tile carries `field_5` only to order the list. A
		 * device's search matches both, so Preview's filter does too. */
		for (const [layout, hiddenValue] of [
			["rows", "Fourth value"],
			["tile", "Fifth value"],
		] as const) {
			await page.goto(`${peer.origin}/?layout=${layout}`);
			try {
				const cases = page
					.getByRole("list", { name: "Cases", exact: true })
					.getByRole("listitem");
				await expect(cases).toHaveCount(1);
				await expect(page.getByText(hiddenValue)).toHaveCount(0);
				const filter = page.getByRole("textbox", {
					name: "Filter results",
					exact: true,
				});
				await filter.fill(hiddenValue.toLocaleLowerCase());
				await expect(cases).toHaveCount(1);
				await filter.fill("nothing here");
				await expect(cases).toHaveCount(0);
			} finally {
				if (!page.isClosed())
					await page.evaluate(() => window.previewHiddenSearch?.dispose());
			}
		}
	} finally {
		await peer.close();
	}
});

/* Web Apps hides the only field, Region. Collect distinct reads so that
 * reloading the same search counts as one read. */
async function hiddenFieldSearchPeer(page: Page) {
	const boundary = resolve("e2e/lib/preview-search-reads-boundary.ts");
	const peer = await componentPeer(
		"e2e/lib/preview-hidden-field-search-client.tsx",
		[],
		{
			"@/lib/preview/engine/caseDataBinding": boundary,
			"@/lib/preview/engine/lookupDataBinding": boundary,
			"@/lib/preview/entryPointLaunchAction": boundary,
			"@/lib/auth/hooks/useAuth": boundary,
		},
	);
	const reads = () =>
		page.evaluate(() => [
			...new Set(
				window.previewHiddenFieldSearch
					.reads()
					.map((read) => JSON.stringify(read)),
			),
		]);
	return { peer, reads };
}

test("Web Apps' Search screen with no field drawn still sends a hidden field's starting value", async ({
	page,
}) => {
	const { peer, reads } = await hiddenFieldSearchPeer(page);
	try {
		/* Web Apps hides the row but sends its answer (`query.js` adds
		 * `d-none`; `getAnswers` collects every child). */
		await page.goto(peer.origin);
		try {
			await expect(page.getByLabel("Region", { exact: true })).toHaveCount(0);
			await page
				.getByRole("button", { name: "Search All Cases", exact: true })
				.click();
			await expect.poll(reads).toEqual([
				JSON.stringify({
					inputValues: { region: "north" },
					defaultSearch: false,
				}),
			]);
		} finally {
			if (!page.isClosed())
				await page.evaluate(() => window.previewHiddenFieldSearch?.dispose());
		}
	} finally {
		await peer.close();
	}
});

test("Clear removes a hidden-only Search error and Search again checks the starting answer afresh", async ({
	page,
}) => {
	const { peer, reads } = await hiddenFieldSearchPeer(page);
	try {
		await page.goto(`${peer.origin}/?blocked`);
		const search = page.getByRole("button", {
			name: "Search All Cases",
			exact: true,
		});
		const error = page.getByRole("alert").filter({ hasText: "Region" });
		const clear = page.getByRole("button", {
			name: "Clear search",
			exact: true,
		});
		const again = page.getByRole("button", {
			name: "Search again",
			exact: true,
		});
		await expect(search).toBeVisible();
		await expect(page.getByLabel("Region", { exact: true })).toHaveCount(0);
		await search.click();
		await expect(error).toContainText("quotation mark");
		expect(await reads()).toEqual([]);

		// QueryListView.clearAction empties all prompt views, even hidden ones.
		await expect(clear).toBeVisible();
		await clear.click();
		await expect(error).toHaveCount(0);
		expect(await reads()).toEqual([]);
		await search.click();
		const cleared = [JSON.stringify({ inputValues: {}, defaultSearch: false })];
		await expect.poll(reads).toEqual(cleared);

		await again.click();
		await expect(search).toBeFocused();
		await expect(error).toHaveCount(0);
		await search.click();
		await expect(error).toContainText("quotation mark");
		expect(await reads()).toEqual(cleared);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewHiddenFieldSearch?.dispose());
		} finally {
			await peer.close();
		}
	}
});

test("Home and a parent menu reopen a cleared hidden-only Search with its starting answer", async ({
	page,
}) => {
	const { peer, reads } = await hiddenFieldSearchPeer(page);
	try {
		await page.goto(`${peer.origin}/?blocked&navigation`);
		const button = (name: string) =>
			page.getByRole("button", { name, exact: true });
		const search = button("Search All Cases");
		const clear = button("Clear search");
		const error = page.getByRole("alert").filter({ hasText: "Region" });
		const clients = button("Clients");
		const clinic = button("Clinic");
		for (const viaHome of [true, false]) {
			await clear.click();
			await expect(error).toHaveCount(0);
			if (viaHome) {
				await button("Home").click();
				await expect(search).toBeHidden();
			}
			await clinic.click();
			await clients.click();
			await search.click();
			await expect(error).toContainText("quotation mark");
			expect(await reads()).toEqual([]);
		}

		// Back onto a submitted list restores that entry's Results.
		await clear.click();
		await search.click();
		const again = button("Search again");
		await expect(again).toBeVisible();
		await button("Home").click();
		await expect(again).toBeHidden();
		await page.goBack();
		await expect(again).toBeVisible();
		await expect(search).toBeHidden();
		expect(await reads()).toEqual([
			JSON.stringify({ inputValues: {}, defaultSearch: false }),
		]);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewHiddenFieldSearch?.dispose());
		} finally {
			await peer.close();
		}
	}
});

test("Back restores unchanged Search results when Home defers hiding the list", async ({
	page,
}) => {
	const { peer, reads } = await hiddenFieldSearchPeer(page);
	try {
		await page.goto(`${peer.origin}/?navigation&defer`);
		const button = (name: string) =>
			page.getByRole("button", { name, exact: true });
		const search = button("Search All Cases");
		const again = button("Search again");
		const north = [
			JSON.stringify({
				inputValues: { region: "north" },
				defaultSearch: false,
			}),
		];
		await search.click();
		await expect.poll(reads).toEqual(north);
		await expect(again).toBeVisible();

		// The old list commits the fresh task before Activity hides it.
		await button("Home").click();
		await button("Finish opening Home").click();
		await expect(button("Clinic")).toBeVisible();
		await expect(again).toBeHidden();
		await page.goBack();
		await expect(again).toBeVisible();
		await expect(search).toBeHidden();
		expect(await reads()).toEqual(north);
	} finally {
		try {
			if (!page.isClosed())
				await page.evaluate(() => window.previewHiddenFieldSearch?.dispose());
		} finally {
			await peer.close();
		}
	}
});

test("a skip-to-results menu's default search sends no prompt's starting value and Search again restores the hidden field", async ({
	page,
}) => {
	const { peer, reads } = await hiddenFieldSearchPeer(page);
	try {
		/* Formplayer's default search sends no prompt's answer
		 * (`RemoteQuerySessionManager.getRawQueryParams(true)`): the read
		 * carries the starting values for what reads the search-input
		 * instance, and says no prompt is sent. */
		await page.goto(`${peer.origin}/?skip`);
		try {
			const initial = JSON.stringify({
				inputValues: { region: "north" },
				defaultSearch: true,
			});
			await expect.poll(reads).toEqual([initial]);
			// The forced manual screen has no posted answers. It initializes
			// the hidden text prompt, which the worker's next Search sends.
			await page
				.getByRole("button", { name: "Search again", exact: true })
				.click();
			await page
				.getByRole("button", { name: "Search All Cases", exact: true })
				.click();
			await expect.poll(reads).toEqual([
				initial,
				JSON.stringify({
					inputValues: { region: "north" },
					defaultSearch: false,
				}),
			]);
		} finally {
			if (!page.isClosed())
				await page.evaluate(() => window.previewHiddenFieldSearch?.dispose());
		}
	} finally {
		await peer.close();
	}
});
