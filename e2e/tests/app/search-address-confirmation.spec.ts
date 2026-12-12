import type { Page } from "@playwright/test";
import { testUuid } from "@/__tests__/helpers/uuid";
import { parseAppReadSnapshot } from "@/lib/collab/appReadSnapshot";
import type { Mutation } from "@/lib/doc/types";
import {
	type AddressSearchInput,
	type SearchAddressReceiver,
	simpleSearchInputDef,
} from "@/lib/domain";
import { buildUrl } from "@/lib/routing/location";
import { expect, seedFor, test } from "../../lib/appFixtures";
import {
	attachErrorGuard,
	closePageWithUnload,
	type ErrorGuard,
} from "../../lib/errorGuard";
import { openBuilder, reloadBuilder } from "../../lib/pageLoads";
import { SEARCH_CHOICES_REFUSED_SEED } from "../../lib/searchChoicesRefusedSeed";

const { moduleUuid, searchInputUuid } = SEARCH_CHOICES_REFUSED_SEED.visits;
const pickerId = testUuid("home-address");
const ownerId = testUuid("assigned-owner");
const areaId = testUuid("service-area");
const regionId = testUuid("home-region");
const pickerLabel = "Home address";

const titles = {
	show: "Show the address picker?",
	box: "Show the blank checkbox?",
	link: "Fill this field from the address?",
};
type Edit = keyof typeof titles;

/** Home visits already has a populated Districts table. Use that Project's
 * own choices and save through the same admission gate as Builder. */
async function openSearch(page: Page, appId: string, edit: Edit) {
	const path = `/api/apps/${appId}`;
	const route = buildUrl(`/build/${appId}`, {
		kind: "search-config",
		moduleUuid,
	});
	const readInputs = async () => {
		const response = await page.request.get(path);
		expect(response.ok()).toBe(true);
		const { blueprint } = parseAppReadSnapshot(await response.json());
		return blueprint.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
	};
	const original = await readInputs();
	const district = original.find((input) => input.uuid === searchInputUuid);
	if (district?.kind !== "simple" || district.type !== "select")
		throw new Error("Expected the Home visits District choice field.");

	const shown: AddressSearchInput = {
		kind: "address",
		type: "address",
		uuid: pickerId,
		name: "home",
		label: pickerLabel,
		allowBlank: true,
	};
	const { allowBlank: _box, ...boxless } = shown;
	const picker: AddressSearchInput =
		edit === "show"
			? { ...shown, hidden: true }
			: edit === "box"
				? boxless
				: shown;
	const city: SearchAddressReceiver = {
		kind: "address",
		source: pickerId,
		parts: ["city"],
	};
	const choices = {
		options: district.options,
		hidden: true,
		allowBlank: true,
	} as const;
	// Owner can't send a second value. Service area searches under another
	// name. Home region receives the same picker and can still send a blank.
	const fromCity = {
		...choices,
		...(edit !== "link" && { addressReceiver: city }),
	};
	const owner = simpleSearchInputDef(
		ownerId,
		"owner_id",
		"Owner",
		"select",
		"owner_id",
		{ ...fromCity, matching: "project-space" },
	);
	const area = simpleSearchInputDef(
		areaId,
		"area",
		"Service area",
		"select",
		"note",
		fromCity,
	);
	const region = simpleSearchInputDef(
		regionId,
		"region",
		"Home region",
		"select",
		"region",
		{ ...choices, addressReceiver: { ...city, parts: ["region"] } },
	);
	const added = [picker, owner, area, region];
	const mutations = added.map(
		(searchInput): Mutation => ({
			kind: "addSearchInput",
			moduleUuid,
			searchInput,
		}),
	);
	const saved = await page.request.put(path, {
		data: { batchId: crypto.randomUUID(), mutations },
	});
	expect(saved.ok(), await saved.text()).toBe(true);
	await openBuilder(page, route);

	const { allowBlank: _owner, ...ownerOff } = owner;
	const { allowBlank: _area, ...areaOff } = area;
	return {
		path,
		route,
		readInputs,
		before: [...original, ...added],
		after: [
			...original,
			shown,
			{ ...ownerOff, addressReceiver: city },
			edit === "link" ? area : areaOff,
			region,
		],
	};
}

function controls(page: Page) {
	const field = (uuid: string) =>
		page.locator(`[data-case-search-field="${uuid}"]`);
	const source = (name: string) =>
		page
			.getByRole("button", { name, exact: true })
			.and(page.locator('[aria-haspopup="menu"]'));
	const hide = page.getByRole("switch", { name: /^Hide the address picker/ });
	const box = page.getByRole("switch", { name: /^Show the blank checkbox/ });
	const blank = page.getByRole("switch", { name: /^Also find blank/ });
	const dialog = page.getByRole("alertdialog");
	const stage = async (edit: Edit) => {
		if (edit === "link") {
			await field(ownerId).click();
			await source("No address field").click();
			await page
				.getByRole("menuitemradio", { name: pickerLabel, exact: true })
				.click();
		} else {
			await field(pickerId).click();
			await (edit === "show" ? hide : box).click();
		}
		await expect(dialog).toHaveAccessibleName(titles[edit]);
		await expect(dialog).toContainText("Also find blank");
		await expect(dialog).toContainText("case owner");
		await expect(dialog).not.toContainText("Home region");
		if (edit !== "link") {
			await expect(dialog).toContainText("Owner");
			await expect(dialog).toContainText("Service area");
		}
	};
	return {
		field,
		source,
		hide,
		box,
		blank,
		dialog,
		stage,
		change: dialog.getByRole("button", { name: "Change", exact: true }),
		undo: page.getByRole("button", { name: "Undo", exact: true }),
	};
}

/** Each action finishes saving before the next, including Undo and Redo
 * whose results could otherwise match an earlier pending save. */
async function save(page: Page, path: string, action: () => Promise<void>) {
	const [response] = await Promise.all([
		page.waitForResponse(
			(response) =>
				response.request().method() === "PUT" &&
				new URL(response.url()).pathname === path,
		),
		action(),
	]);
	expect(response.ok(), await response.text()).toBe(true);
}

for (const edit of ["show", "box", "link"] as const) {
	test(`Search asks “${titles[edit]}” before changing hidden fields as one undoable edit`, {
		tag: "@seed:search-choices-refused",
	}, async ({ scenario, page }) => {
		const { searchChoicesRefused } = seedFor(
			scenario,
			"search-choices-refused",
		);
		const { path, before, after, readInputs } = await openSearch(
			page,
			searchChoicesRefused.appId,
			edit,
		);
		const { field, source, hide, box, blank, dialog, stage, change, undo } =
			controls(page);
		const check = async (changed: boolean) => {
			await field(pickerId).click();
			await expect(hide).toBeChecked({ checked: !changed && edit === "show" });
			await expect(box).toBeChecked({ checked: changed || edit !== "box" });
			await field(ownerId).click();
			const linked = changed || edit !== "link";
			await expect(
				source(linked ? pickerLabel : "No address field"),
			).toBeVisible();
			await expect(
				page.getByRole("switch", { name: /^Hidden in Web Apps/ }),
			).toBeChecked();
			// A hidden field only offers the switch while the saved setting is on.
			if (changed) await expect(blank).toHaveCount(0);
			else await expect(blank).toBeChecked();
			await field(regionId).click();
			await expect(
				page.getByRole("button", { name: "Address part · region" }),
			).toBeVisible();
			await expect(blank).toBeChecked();
			expect(await readInputs()).toEqual(changed ? after : before);
		};

		await stage(edit);
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(dialog).toBeHidden();
		await expect(undo).toBeDisabled();
		await check(false);

		await stage(edit);
		await save(page, path, () => change.click());
		await expect(dialog).toBeHidden();
		await check(true);

		await save(page, path, () => undo.click());
		await expect(undo).toBeDisabled();
		await check(false);

		const redo = page.getByRole("button", { name: "Redo", exact: true });
		await save(page, path, () => redo.click());
		await reloadBuilder(page);
		await check(true);
	});
}

for (const edit of ["box", "link"] as const) {
	test(`Search keeps the other tab’s changes when “${titles[edit]}” is stale`, {
		tag: "@seed:search-choices-refused",
	}, async ({ scenario, page, baseURL }) => {
		const { searchChoicesRefused } = seedFor(
			scenario,
			"search-choices-refused",
		);
		const { path, route, readInputs } = await openSearch(
			page,
			searchChoicesRefused.appId,
			edit,
		);
		const { field, stage, change, dialog, undo, box, source, blank } =
			controls(page);
		const peer = await page.context().newPage();
		let guard: ErrorGuard | undefined;
		try {
			guard = await attachErrorGuard(peer, baseURL);
			await openBuilder(peer, route);
			await stage(edit);
			const other = controls(peer);
			const target = edit === "box" ? ownerId : pickerId;
			await other.field(target).click();
			if (edit === "link") {
				// Now the link no longer needs to take away Also find blank.
				await expect(other.box).toBeChecked();
				await save(peer, path, () => other.box.click());
				await expect(other.box).not.toBeChecked();
			}
			// This label is on the canvas behind the dialog. Seeing it arrive
			// proves the first tab folded the peer's saved edits before Change.
			const label = peer.getByRole("textbox", {
				name:
					edit === "box" ? /^Search field \d+ label$/ : "Address search label",
			});
			const renamed = edit === "box" ? "Assigned team" : "Work address";
			await label.fill(renamed);
			await save(peer, path, () => label.press("Enter"));
			await expect(field(target)).toContainText(renamed);
			const peerInputs = await readInputs();

			await change.click();
			await expect(dialog).toBeHidden();
			await expect(undo).toBeDisabled();
			await field(pickerId).click();
			await expect(box).not.toBeChecked();
			await field(ownerId).click();
			await expect(
				source(edit === "box" ? pickerLabel : "No address field"),
			).toBeVisible();
			await expect(blank).toBeChecked();
			await expect(field(target)).toContainText(renamed);
			expect(await readInputs()).toEqual(peerInputs);
		} finally {
			await closePageWithUnload(peer);
			await guard?.assertNoErrors();
		}
	});
}
