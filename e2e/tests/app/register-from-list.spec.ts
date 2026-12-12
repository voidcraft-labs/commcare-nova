import { parseAppReadSnapshot } from "@/lib/collab/appReadSnapshot";
import { updateModuleMutation } from "@/lib/doc/addModuleMutation";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import { openBuilder } from "../../lib/pageLoads";
import { REGISTER_FROM_LIST_SEED } from "../../lib/previewRuntimeSeeds";

test("Module settings removes unused Register files in one saved step with Undo and Redo", {
	tag: "@seed:register-from-list",
}, async ({ scenario, page }) => {
	const { appId } = seedFor(scenario, "register-from-list").registerFromList;
	const { hostUuid, formUuid } = REGISTER_FROM_LIST_SEED;
	const path = `/api/apps/${appId}`;
	const saved = {
		formUuid,
		postSubmit: "case-list",
		filesByCode: { en: { icon: builtinIconRef("register") } },
	} as const;
	const setup = await page.request.put(path, {
		data: {
			batchId: crypto.randomUUID(),
			mutations: [
				updateModuleMutation(hostUuid, { dormantRegistrationMedia: saved }),
			],
		},
	});
	expect(setup.ok(), await setup.text()).toBe(true);
	await openBuilder(
		page,
		buildUrl(`/build/${appId}`, { kind: "module", moduleUuid: hostUuid }),
	);
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const remove = button("Remove unused Register files");
	const save = async (action: () => Promise<void>) => {
		const [response] = await Promise.all([
			page.waitForResponse(
				(response) =>
					response.request().method() === "PUT" &&
					new URL(response.url()).pathname === path,
			),
			action(),
		]);
		expect(response.ok(), await response.text()).toBe(true);
		const read = await page.request.get(path);
		expect(read.ok()).toBe(true);
		const { blueprint } = parseAppReadSnapshot(await read.json());
		expect(blueprint.forms[formUuid]).toBeDefined();
		return blueprint.modules[hostUuid].dormantRegistrationMedia;
	};

	await button("Module settings").click();
	await expect(remove).toHaveAccessibleDescription(/all languages.*Undo/);
	const above = page.getByRole("switch", {
		name: /^Show its forms in the menu above/,
	});
	expect(await save(() => above.click())).toEqual(saved);
	await expect(above).toBeChecked();
	await expect(remove).toHaveCount(0);
	expect(await save(() => above.click())).toEqual(saved);
	await expect(remove).toBeEnabled();

	const cleared = { ...saved, filesByCode: {} };
	expect(await save(() => remove.press("Enter"))).toEqual(cleared);
	await expect(remove).toHaveCount(0);
	await expect(
		page.getByRole("heading", { name: "Where its forms show" }),
	).toBeFocused();
	await page.keyboard.press("Escape");
	expect(await save(() => button("Undo").click())).toEqual(saved);
	expect(await save(() => button("Redo").click())).toEqual(cleared);
});

/**
 * Registration from the case list, always offered: Results' "Register from
 * this list" setting offers another menu's registration form on the list,
 * and Preview's Register button opens that form and, after submit, returns
 * to the list where the new case now shows.
 *
 * `Patients` lists one patient for a follow-up; `Registration` holds the one
 * registration form of patients. The journey offers it on the list, keeps
 * Back to this list, registers a second patient from the list's button, and
 * reads both on the list it returns to.
 */
test("a case list offers another menu's registration form and returns to the list with the new case", {
	tag: "@seed:register-from-list",
}, async ({ scenario, page }) => {
	const { registerFromList } = seedFor(scenario, "register-from-list");
	const seed = REGISTER_FROM_LIST_SEED;
	test.setTimeout(120_000);
	const main = page.locator("main");
	const setting = page.locator("[data-register-from-list-setting]");

	await test.step("the setting is on Results, offering the form with Back to this list", async () => {
		await openBuilder(page, registerFromList.route);
		await expect(
			page.getByRole("heading", { name: "Results", level: 1 }),
		).toBeVisible({ timeout: 20_000 });
		await expect(
			setting.getByRole("heading", { name: "Form button on the list" }),
		).toBeVisible();
		await expect(setting).toHaveAttribute("data-register-from-list", "none");
		const saved = page.waitForResponse(
			(response) =>
				response.request().method() === "PUT" &&
				new URL(response.url()).pathname ===
					`/api/apps/${registerFromList.appId}` &&
				(response.request().postData() ?? "").includes(
					'"caseListRegistrationForm"',
				),
		);
		await setting.getByRole("combobox", { name: "Form" }).click();
		await page
			.getByRole("option", {
				name: `${seed.formName} in ${seed.registrationName}`,
			})
			.click();
		expect((await saved).ok()).toBe(true);
		await expect(setting).toHaveAttribute(
			"data-register-from-list",
			seed.formUuid,
		);
		await expect(
			setting.locator("[data-register-after-submit]"),
		).toHaveAttribute("data-register-after-submit", "case-list");
		await expect(
			setting.getByText(
				"The worker returns to the list, where the new case now shows.",
			),
		).toBeVisible();
	});

	await test.step("Preview's Register opens the form and returns to the list with the new case", async () => {
		await page.getByRole("button", { name: "Preview", exact: true }).click();
		await expect(main.getByText(seed.existing).first()).toBeVisible({
			timeout: 20_000,
		});
		const register = main.locator("[data-case-list-register]");
		await expect(register).toHaveText(seed.formName);
		await register.click();
		const name = main.getByRole("textbox", { name: /\bName\b/ });
		await expect(name).toBeVisible({ timeout: 20_000 });
		await expect(name).toHaveAccessibleName(/Required\.$/);
		await name.fill(seed.registered);
		await main.getByRole("button", { name: "Submit", exact: true }).click();
		await expect(main.getByText(seed.registered).first()).toBeVisible({
			timeout: 20_000,
		});
		await expect(main.getByText(seed.existing).first()).toBeVisible();
		await expect(main.locator("[data-case-list-register]")).toBeVisible();
	});
});
