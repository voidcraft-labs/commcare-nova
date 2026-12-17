/**
 * A menu whose list opens a single match automatically, or lists the
 * worker's own record, reaches CommCare HQ only as an advanced menu: only an
 * `AdvancedModule` writes `auto_select_case`, and HQ's menu settings page
 * marks `commcare-user` an error on an ordinary one, which Nova's own reader
 * refuses to bring back. The plausible failure is an edit that adds
 * something keeping the menu basic (several cases, forms reading the
 * search, a parent chain under two index names) and is admitted, so the
 * menu ships as an ordinary one with automatic selection silently off and a
 * worker-record type HQ will not keep. Each blocker is shown through the
 * real commit gate beside a twin without the list's reason, which admits
 * the same edit's menu (or refuses it for something else only).
 */
import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { emittedModuleKind } from "@/lib/commcare/moduleKind";
import type { Mutation } from "@/lib/doc/types";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import {
	DIRECTORY,
	HOUSEHOLDS,
	K,
	kindFixture,
	MEMBERS,
	memberUnderTwoNames,
	VISITS,
} from "./moduleKindMoveFixture";
import { refusalCodes, verdict } from "./placementMoveFixture";

const CODE = "MENU_LIST_ENTRY_NEEDS_ADVANCED";

/** The form's starting value that reads its case, which a several-case
 *  form cannot read as one case. */
const noPreload = (id: string): Mutation =>
	({
		kind: "updateField",
		uuid: K(id),
		targetKind: "int",
		patch: { default_value: null },
	}) as Mutation;

const rows: readonly {
	readonly blocker: string;
	readonly module: Uuid;
	readonly edit: Mutation[];
	readonly sentence: string;
}[] = [
	{
		blocker: "several-cases",
		module: HOUSEHOLDS,
		edit: [
			noPreload("size"),
			{
				kind: "setCaseListMeta",
				uuid: HOUSEHOLDS,
				patch: { selection: { kind: "multiple", maximum: 5 } },
			} as Mutation,
		],
		sentence:
			"It now lets workers choose several cases, which an advanced menu can't do.",
	},
	{
		blocker: "forms-read-search",
		module: VISITS,
		edit: [
			{
				kind: "updateModule",
				uuid: VISITS,
				patch: {},
				caseSearchConfigPatch: { formsReadSearch: true },
			} as Mutation,
		],
		sentence: "Its forms now read the search, which an advanced menu can't do.",
	},
	{
		blocker: "chain-index",
		module: MEMBERS,
		edit: memberUnderTwoNames,
		sentence:
			"Its cases now link to their parent case under more than one name.",
	},
];

/** `moduleUuid` opens a single match automatically, in an app that runs on
 *  Android, since Web Apps refuses automatic selection beside a details
 *  screen (`auto-select-confirm`). */
function automatic(doc: BlueprintDoc, moduleUuid: Uuid): BlueprintDoc {
	return editDoc(doc, (doc) => {
		doc.appSettings = { ...doc.appSettings, runsOnlyOn: "android" };
		doc.modules[moduleUuid] = {
			...doc.modules[moduleUuid],
			autoSelectSingle: true,
		};
	});
}

describe("a menu that opens a single match automatically", () => {
	for (const row of rows)
		it(`refuses ${row.blocker}, which would keep the menu ordinary`, () => {
			const doc = automatic(kindFixture(), row.module);
			expect(refusalCodes(doc, [])).toEqual([]);
			expect(emittedModuleKind(doc, row.module)).toBe("advanced");
			const result = verdict(doc, row.edit);
			if (result.ok) throw new Error("The gate admitted the blocker.");
			const finding = result.findings.find((one) => one.code === CODE);
			if (finding === undefined)
				throw new Error(
					`No ${CODE}: ${result.findings.map((one) => one.code).join(", ")}`,
				);
			const name = doc.modules[row.module].name;
			const sentence = `The menu “${name}” opens a single match automatically, which only an advanced menu in CommCare HQ can do. ${row.sentence} You can turn off opening a single match automatically, or change that setting so the menu can be advanced.`;
			expect(finding.message).toBe(sentence);
			expect(userFacingError(finding)).toBe(sentence);
			expect(finding.details?.blocker).toBe(row.blocker);
			// The twin: the same edit on a menu without automatic selection
			// meets no such finding.
			expect(refusalCodes(kindFixture(), row.edit)).not.toContain(CODE);
		});
});

describe("a menu that lists the worker's own record", () => {
	it("refuses several cases, which would keep the menu ordinary", () => {
		const doc = editDoc(kindFixture(), (doc) => {
			doc.modules[DIRECTORY] = {
				...doc.modules[DIRECTORY],
				caseType: "commcare-user",
			};
		});
		expect(refusalCodes(doc, [])).toEqual([]);
		expect(emittedModuleKind(doc, DIRECTORY)).toBe("advanced");
		const result = verdict(doc, [
			{ kind: "setAppSettings", settings: { runsOnlyOn: "web-apps" } },
			{
				kind: "setCaseListMeta",
				uuid: DIRECTORY,
				patch: { selection: { kind: "multiple", maximum: 5 } },
			} as Mutation,
		]);
		if (result.ok) throw new Error("The gate admitted several cases.");
		expect(result.findings.find((one) => one.code === CODE)?.message).toBe(
			"The menu “Directory” lists the worker’s own record, which only an advanced menu in CommCare HQ can do. It now lets workers choose several cases, which an advanced menu can't do. You can choose another record type for it, or change that setting so the menu can be advanced.",
		);
	});
});
