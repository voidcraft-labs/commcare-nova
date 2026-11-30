/**
 * The finding type's own rules: a circumstance finding is made only by
 * `circumstanceFinding`, whose types refuse a detail its code's row does not
 * allow and which fills the standing from that row; a finding's name is cut
 * to its bound; and Nova's own faults stay `not-yet` with no owner.
 */

import { describe, expect, expectTypeOf, it } from "vitest";
import type { HqAppClaimView } from "@/lib/deployment/store";
import {
	CIRCUMSTANCE_STANDINGS,
	circumstanceFinding,
	cutFindingName,
	FINDING_NAME_MAX_LENGTH,
	FINDING_NAME_MAX_UNITS,
	type HqAppClaimDetail,
	type HqPlace,
	NOVA_FAULT_CIRCUMSTANCES,
	READ_CIRCUMSTANCES,
	type StopCircumstance,
} from "../hqFindings";

const place: HqPlace = { kind: "app" };

describe("circumstanceFinding", () => {
	it("refuses, at compile time, a detail the code's row does not allow", () => {
		// The row of `too-large` holds no name.
		// @ts-expect-error a name on a code whose row holds none
		circumstanceFinding("too-large", place, { name: "x" });
		// The row of `unrecognized` holds `name: "line"`, so a name is required.
		// @ts-expect-error a missing name on a code whose row holds one
		circumstanceFinding("unrecognized", place, {});
		circumstanceFinding("key-not-accepted", place, {
			// @ts-expect-error a claim on a code other than already-in-nova
			claim: { kind: "open", appId: "a", appName: "Visits" },
		});
		circumstanceFinding("unrecognized", place, {
			name: "x",
			// @ts-expect-error a reason on a code other than no-platform-runs-everything
			reason: "split-refused",
		});

		// The shapes each row allows compile.
		circumstanceFinding("too-large", place, {});
		circumstanceFinding("already-in-nova", place, {
			claim: { kind: "open", appId: "a", appName: "Visits" },
		});
		circumstanceFinding("no-platform-runs-everything", place, {
			name: "“Date and time questions”, which Web Apps can't run",
			reason: "split-refused",
		});
	});

	it("holds the standing of its code's row, for every code", () => {
		for (const code of READ_CIRCUMSTANCES) {
			const row: { readonly standing: string; readonly name?: string } =
				CIRCUMSTANCE_STANDINGS[code];
			const detail = row.name === undefined ? {} : { name: "regions" };
			const finding = circumstanceFinding(code, place, detail as never);
			expect(finding).toEqual({
				code,
				standing: CIRCUMSTANCE_STANDINGS[code].standing,
				place,
				subject: null,
				detail,
			});
		}
	});

	it("cuts the name it is given", () => {
		const finding = circumstanceFinding("unrecognized", place, {
			name: "k".repeat(FINDING_NAME_MAX_LENGTH + 40),
		});
		expect(finding.detail.name).toBe(
			`${"k".repeat(FINDING_NAME_MAX_LENGTH - 1)}…`,
		);
	});
});

describe("a finding's place", () => {
	it("holds the names an app gives it cut as a finding's name is, and its path and tag whole", () => {
		const long = "m".repeat(FINDING_NAME_MAX_LENGTH + 10);
		const cut = `${"m".repeat(FINDING_NAME_MAX_LENGTH - 1)}…`;
		const question = circumstanceFinding(
			"unrecognized",
			{
				kind: "question",
				menu: 0,
				form: 0,
				menuName: long,
				formName: long,
				path: long,
			},
			{ name: "x" },
		);
		expect(question.place).toEqual({
			kind: "question",
			menu: 0,
			form: 0,
			menuName: cut,
			formName: cut,
			path: long,
		});
		expect(
			circumstanceFinding(
				"unrecognized",
				{ kind: "lookup-table", tag: long },
				{
					name: "x",
				},
			).place,
		).toEqual({ kind: "lookup-table", tag: long });
		expect(
			circumstanceFinding(
				"unrecognized",
				{ kind: "menu", menu: 1, name: long },
				{
					name: "x",
				},
			).place,
		).toEqual({ kind: "menu", menu: 1, name: cut });
	});
});

describe("cutFindingName", () => {
	it("returns a name of 200 characters or fewer unchanged", () => {
		const name = "n".repeat(FINDING_NAME_MAX_LENGTH);
		expect(cutFindingName(name)).toBe(name);
		expect(cutFindingName("")).toBe("");
	});

	it("cuts a longer name to 200 characters, the last one …", () => {
		const cut = cutFindingName("n".repeat(FINDING_NAME_MAX_LENGTH + 1));
		expect(Array.from(cut)).toHaveLength(FINDING_NAME_MAX_LENGTH);
		expect(cut.endsWith("…")).toBe(true);
		expect(cut.slice(0, -1)).toBe("n".repeat(FINDING_NAME_MAX_LENGTH - 1));
	});

	it("counts a character outside the Basic Multilingual Plane as one, and never splits it", () => {
		const name = "😀".repeat(FINDING_NAME_MAX_LENGTH + 1);
		const cut = cutFindingName(name);
		expect(Array.from(cut)).toEqual([
			...Array.from("😀".repeat(FINDING_NAME_MAX_LENGTH - 1)),
			"…",
		]);
		expect(cutFindingName("😀".repeat(FINDING_NAME_MAX_LENGTH))).toBe(
			"😀".repeat(FINDING_NAME_MAX_LENGTH),
		);
	});

	it("counts a letter with its combining mark as one character, and never parts them", () => {
		// "e" followed by U+0301 COMBINING ACUTE ACCENT: two code points, one character.
		const accented = "e\u0301";
		expect(cutFindingName(accented.repeat(FINDING_NAME_MAX_LENGTH))).toBe(
			accented.repeat(FINDING_NAME_MAX_LENGTH),
		);
		expect(cutFindingName(accented.repeat(FINDING_NAME_MAX_LENGTH + 1))).toBe(
			`${accented.repeat(FINDING_NAME_MAX_LENGTH - 1)}…`,
		);
		// A cut that falls between the letter and its mark keeps both.
		const straddling = `${"n".repeat(FINDING_NAME_MAX_LENGTH - 2)}${accented}${"n".repeat(5)}`;
		expect(cutFindingName(straddling)).toBe(
			`${"n".repeat(FINDING_NAME_MAX_LENGTH - 2)}${accented}…`,
		);
	});

	it("counts an emoji sequence joined by a zero-width joiner as one character, and never parts it", () => {
		// Woman, ZWJ, laptop: three code points, five code units, one character.
		const technologist = "\u{1F469}\u200D\u{1F4BB}";
		const fits = FINDING_NAME_MAX_UNITS / technologist.length;
		expect(cutFindingName(technologist.repeat(fits))).toBe(
			technologist.repeat(fits),
		);
		expect(cutFindingName(technologist.repeat(fits + 1))).toBe(
			`${technologist.repeat(fits - 1)}…`,
		);
	});

	it("holds a name of long characters to its code units as well as its characters", () => {
		const cut = cutFindingName(`e${"\u0301".repeat(100_000)}`);
		expect(cut.length).toBeLessThanOrEqual(FINDING_NAME_MAX_UNITS);
		expect(cut).toBe("…");
	});
});

describe("the circumstance table", () => {
	it("holds each of Nova's own faults as not-yet with no owner", () => {
		for (const code of NOVA_FAULT_CIRCUMSTANCES) {
			const row: { readonly standing: string; readonly owner?: string } =
				CIRCUMSTANCE_STANDINGS[code];
			expect(row.standing).toBe("not-yet");
			expect(row.owner).toBeUndefined();
		}
	});

	it("names as stops exactly the codes whose row is a stop", () => {
		const stops: Record<StopCircumstance, true> = {
			"not-connected": true,
			"key-not-accepted": true,
			"key-cannot-reach-space": true,
			"plan-lacks-api-access": true,
			"api-cut-off": true,
			"not-a-member": true,
			"cannot-edit-apps": true,
			"cannot-read-worker-data": true,
			"cannot-access-apis": true,
			"cannot-read-organization": true,
			"app-gone": true,
			"app-deleted": true,
			"linked-app": true,
			"remote-app": true,
			"rate-limited": true,
			"hq-unavailable": true,
			"hq-gateway-refused": true,
			"browser-only": true,
			"changed-while-reading": true,
			"already-in-nova": true,
			"nova-busy": true,
		};
		expect(
			READ_CIRCUMSTANCES.filter(
				(code) => CIRCUMSTANCE_STANDINGS[code].standing === "stop",
			),
		).toEqual(Object.keys(stops));
	});
});

describe("HqAppClaimDetail", () => {
	it("is the store's claim view less its HQ app id, arm for arm", () => {
		type ViewLessId = HqAppClaimView extends infer View
			? View extends unknown
				? Omit<View, "remoteAppId">
				: never
			: never;
		expectTypeOf<ViewLessId>().toEqualTypeOf<HqAppClaimDetail>();
		expectTypeOf<HqAppClaimView["remoteAppId"]>().toEqualTypeOf<string>();
	});
});
