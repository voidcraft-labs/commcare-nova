import { testUuid } from "@/__tests__/helpers/uuid";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { proseText } from "@/lib/domain/prose";
// Tests for the in-tree creation scaffolds. The contract is valid-by-
// construction: each scaffold's batch, committed against a valid doc, must
// pass the SAME gate the builder UI uses (`mutationCommitVerdict`) — an empty
// shell would be rejected, so these prove the atomic defaults are load-bearing.

import { freeze, produce } from "immer";
import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { evaluateBoundary } from "@/lib/commcare/validator/gate";
import { planCaseTypeRetirementOnRetype } from "@/lib/doc/caseTypeRetirement";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { modulePatchMutations } from "@/lib/doc/modulePatchMutations";
import { applyMutation, applyMutations } from "@/lib/doc/mutations";
import {
	APP_GENESIS_FALLBACK_NAME,
	canonicalAppGenesis,
	caseListModuleMutations,
	caseOperationCatalogMutations,
	caseTypeCatalogMutations,
	caseTypeClearPatch,
	caseTypeSetPatch,
	catalogMutationsForOperations,
	declareCaseTypeMutations,
	formScaffoldMutations,
	surveyModuleMutations,
} from "@/lib/doc/scaffolds";
import type { BlueprintDoc, BlueprintDocShape } from "@/lib/doc/types";

import { type CaseOperation, type Module, plainColumn } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression/builders";
import { settledCopyOf } from "@/lib/domain/settled";
import { assertAdmittedDoc } from "./admittedDoc";

const M = (s: string) => testUuid(`mod${s}-0000-0000-0000-000000000000`);
const F = (s: string) => testUuid(`frm${s}-0000-0000-0000-000000000000`);
const Q = (s: string) => testUuid(`qst${s}-0000-0000-0000-000000000000`);

function emptyDoc(): BlueprintDoc {
	return settledCopyOf(
		freeze<BlueprintDocShape>(
			{
				appId: "test",
				appName: "App",
				connectRoles: [],
				appSettings: { showSavedForms: false, showIncompleteForms: false },
				caseTypes: null,
				modules: {},
				forms: {},
				fields: {},
				moduleOrder: [],
				formOrder: {},
				fieldOrder: {},
				fieldParent: {},
			},
			true,
		),
	);
}

/**
 * A valid one-module starting doc (a survey module with one form + field).
 * Built via the reducer so each scaffold test can exercise one focused batch;
 * the shared absolute-gate assertions below prove the born shape itself.
 */
function baseDoc(): BlueprintDoc {
	const doc = produce(emptyDoc(), (d) => {
		applyMutation(d, {
			kind: "addModule",
			module: { uuid: M("base"), id: "base", name: "Base" },
		});
		applyMutation(d, {
			kind: "addForm",
			moduleUuid: M("base"),
			form: {
				uuid: F("base"),
				id: "base_form",
				name: "Base form",
				type: "survey",
			},
		});
		applyMutation(d, {
			kind: "addField",
			parentUuid: F("base"),
			field: {
				uuid: Q("base"),
				id: "note",
				kind: "text",
				label: proseText("Note"),
			},
		});
	});
	assertAdmittedDoc(doc);
	return doc;
}

describe("caseListModuleMutations", () => {
	it("commits a born-valid case-list viewer (its case list as a menu entry, no forms)", () => {
		const base = baseDoc();
		const scaffold = caseListModuleMutations(base, { caseType: "patient" });
		const verdict = mutationCommitVerdict(
			base,
			scaffold.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);

		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);

		const mod = verdict.nextDoc.modules[scaffold.moduleUuid];
		expect(mod?.caseType).toBe("patient");
		expect(mod?.caseListMenuItem).toEqual({});
		expect(mod?.caseListConfig?.columns[0]).toMatchObject({
			field: "case_name",
			header: "Name",
		});

		// A viewer is born with no forms — the user adds one later.
		expect(verdict.nextDoc.formOrder[scaffold.moduleUuid]).toEqual([]);

		// The case type is declared in the catalog so the Name column's
		// standard `case_name` property resolves with no writer yet.
		expect(verdict.nextDoc.caseTypes?.some((ct) => ct.name === "patient")).toBe(
			true,
		);
	});

	it("derives a default module name from the case type", () => {
		const base = baseDoc();
		const scaffold = caseListModuleMutations(base, { caseType: "home_visit" });
		const verdict = mutationCommitVerdict(
			base,
			scaffold.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		expect(verdict.nextDoc.modules[scaffold.moduleUuid]?.name).toBe(
			"Home visit",
		);
	});
});

describe("caseOperationCatalogMutations", () => {
	it("declares only a custom property before committing writable scalar and custom writes", () => {
		const doc = editDoc(baseDoc(), (draft) => {
			draft.caseTypes = [{ name: "patient", properties: [] }];
		});
		const operation: CaseOperation = {
			uuid: Q("scalar-op"),
			id: "write_scalars",
			action: "update",
			caseType: "patient",
			target: { kind: "expression", expr: term(literal("patient-id")) },
			writes: [
				...["external_id"].map((property) => ({
					property,
					value: term(literal(property)),
				})),
				{ property: "custom_code", value: term(literal("custom")) },
			],
		};

		assertAdmittedDoc(doc);
		expect(caseOperationCatalogMutations(doc, operation)).toEqual([
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: {
					name: "custom_code",
					label: proseText("Custom code"),
				},
			},
		]);
		const result = mutationCommitVerdict(
			doc,
			[
				...caseOperationCatalogMutations(doc, operation),
				{
					kind: "updateForm",
					uuid: F("base"),
					patch: {},
					caseOperationChange: { operation: "add", value: operation },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(result.ok, JSON.stringify(result.ok ? [] : result.findings)).toBe(
			true,
		);
		assertAdmittedDoc(result.nextDoc);
	});
});

describe("catalogMutationsForOperations", () => {
	it("declares an own case's writes on its module's type, and a via write on the case it reaches", () => {
		const doc = editDoc(baseDoc(), (draft) => {
			draft.caseTypes = [
				{ name: "household", properties: [] },
				{
					name: "patient",
					parent_type: "household",
					relationship: "child",
					properties: [],
				},
			];
		});
		const own: CaseOperation = {
			uuid: Q("own-catalog"),
			id: "patient",
			action: "own",
			writes: [
				{ property: "age", value: term(literal("4")) },
				{
					property: "region",
					value: term(literal("north")),
					via: [{ identifier: "parent" }],
				},
			],
		};
		expect(caseOperationCatalogMutations(doc, own, "patient")).toEqual([
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "age", label: proseText("Age") },
			},
			{
				kind: "addCaseProperty",
				caseType: "household",
				property: { name: "region", label: proseText("Region") },
			},
		]);
		// An own case whose module has no case type declares nothing.
		expect(caseOperationCatalogMutations(doc, own)).toEqual([]);
		expect(
			catalogMutationsForOperations(doc, [
				{ operation: own, ownCaseType: "patient" },
				{ operation: own, ownCaseType: "patient" },
			]),
		).toHaveLength(2);
	});
});

describe("surveyModuleMutations", () => {
	it("commits a survey module born with one survey form + question", () => {
		const base = baseDoc();
		const scaffold = surveyModuleMutations(base);
		const verdict = mutationCommitVerdict(
			base,
			scaffold.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);

		// Valid by construction: a formless module would introduce
		// NO_FORMS_OR_CASE_LIST (a hard CommCare build error), so the module is
		// born with a survey form — no case type, but a form.
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		const mod = verdict.nextDoc.modules[scaffold.moduleUuid];
		expect(mod?.caseType).toBeUndefined();
		expect(mod?.caseListMenuItem).toBeUndefined();
		expect(verdict.nextDoc.formOrder[scaffold.moduleUuid]).toEqual([
			scaffold.formUuid,
		]);
		const form = verdict.nextDoc.forms[scaffold.formUuid];
		expect(form?.type).toBe("survey");
		// The form has its one starter question, so it isn't born EMPTY_FORM.
		expect(verdict.nextDoc.fieldOrder[scaffold.formUuid]).toHaveLength(1);
	});

	it("removing a survey module's only form is rejected, delete-friendly", () => {
		// The user's exact action: a survey module has one form; deleting it would
		// leave the module formless (a survey module can't fall back to a viewer
		// the way a case module can). The message must read sensibly for a DELETE,
		// not tell the user to "add a form" to the thing they're removing.
		const base = baseDoc();
		const scaffold = surveyModuleMutations(base);
		const doc = produce(base, (d) => {
			applyMutations(d, scaffold.mutations);
		});
		const verdict = mutationCommitVerdict(
			doc,
			[{ kind: "removeForm", uuid: scaffold.formUuid }],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			const msg =
				verdict.findings.find((e) => e.code === "NO_FORMS_OR_CASE_LIST")
					?.message ?? "";
			expect(msg).toMatch(/add another form first or delete the whole module/i);
		}
	});

	it("a manually-built formless survey module is rejected", () => {
		// The gap this closes: a lone typeless, formless addModule used to commit
		// clean (the rule was guarded on caseType). CommCare rejects it —
		// "<menu> has no forms or case list" — so the gate must too.
		const base = baseDoc();
		const verdict = mutationCommitVerdict(
			base,
			[
				{
					kind: "addModule",
					module: { uuid: M("bare"), id: "bare", name: "Bare" },
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.findings.map((e) => e.code)).toContain(
				"NO_FORMS_OR_CASE_LIST",
			);
		}
	});
});

describe("canonical app genesis", () => {
	const born = (requestedName?: string) => {
		const base = editDoc(emptyDoc(), (draft) => {
			draft.appName = "";
		});
		const genesis = canonicalAppGenesis(base, requestedName);
		const doc = produce(base, (draft) => {
			applyMutations(draft, genesis.mutations);
		});
		return { doc, genesis };
	};

	it("is the universal export-ready app birth shape", () => {
		const { doc, genesis } = born();
		expect(
			evaluateBoundary(doc, new Map(), LOOKUP_CONTEXT_UNAVAILABLE),
		).toEqual([]);
		expect(doc.appName).toBe(APP_GENESIS_FALLBACK_NAME);
		expect(doc.moduleOrder).toEqual([genesis.moduleUuid]);
		expect(doc.formOrder[genesis.moduleUuid]).toEqual([genesis.formUuid]);
		expect(doc.fieldOrder[genesis.formUuid]).toEqual([genesis.fieldUuid]);
		expect(doc.fields[genesis.fieldUuid]?.kind).toBe("text");
	});

	it("authors a trimmed requested name through genesis and falls back for blank input", () => {
		expect(born("  Clinic  ").doc.appName).toBe("Clinic");
		expect(born("   ").doc.appName).toBe(APP_GENESIS_FALLBACK_NAME);
	});
});

describe("formScaffoldMutations", () => {
	it("adds a survey form to a typeless module", () => {
		const base = baseDoc();
		const scaffold = formScaffoldMutations(base, M("base"), "survey");
		if (!scaffold) throw new Error("expected a survey-form scaffold");
		const verdict = mutationCommitVerdict(
			base,
			scaffold.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		// Born with a default question, never empty.
		expect(verdict.nextDoc.fieldOrder[scaffold.formUuid]?.length).toBe(1);
	});

	it("adds each case-managing form type to a case module", () => {
		const base = baseDoc();
		const cl = caseListModuleMutations(base, { caseType: "patient" });
		const withCase = mutationCommitVerdict(
			base,
			cl.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(withCase.ok).toBe(true);
		const doc = withCase.nextDoc;

		for (const type of ["registration", "followup", "close"] as const) {
			const scaffold = formScaffoldMutations(doc, cl.moduleUuid, type);
			if (!scaffold) throw new Error(`expected a ${type}-form scaffold`);
			const verdict = mutationCommitVerdict(
				doc,
				scaffold.mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok, type).toBe(true);
			assertAdmittedDoc(verdict.nextDoc);
			// A form added to a bare case list keeps the menu's entry beside it:
			// an authored entry is never removed in passing.
			expect(verdict.nextDoc.modules[cl.moduleUuid]?.caseListMenuItem).toEqual(
				{},
			);
		}
	});

	it("a registration form is born with just a Name field (no Notes)", () => {
		// A name-only case create is wire-valid (REGISTRATION_NO_CASE_PROPS was
		// removed), so the registration scaffold carries exactly one field.
		const base = baseDoc();
		const cl = caseListModuleMutations(base, { caseType: "patient" });
		const doc = mutationCommitVerdict(
			base,
			cl.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		).nextDoc;
		const scaffold = formScaffoldMutations(doc, cl.moduleUuid, "registration");
		if (!scaffold) throw new Error("expected a registration-form scaffold");
		const verdict = mutationCommitVerdict(
			doc,
			scaffold.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		const fieldUuids = verdict.nextDoc.fieldOrder[scaffold.formUuid] ?? [];
		expect(fieldUuids).toHaveLength(1);
		expect(verdict.nextDoc.fields[fieldUuids[0]]?.id).toBe("case_name");
		// The question saves nowhere itself: the form's own case, first in its
		// operations, names the new case with a bare read of it.
		expect(verdict.nextDoc.fields[fieldUuids[0]]).not.toHaveProperty(
			"caseWrite",
		);
		expect(verdict.nextDoc.forms[scaffold.formUuid]?.caseOperations).toEqual([
			{
				uuid: expect.any(String),
				id: "patient",
				action: "own",
				name: { kind: "term", term: { kind: "field", uuid: fieldUuids[0] } },
			},
		]);
	});

	it.each(["followup", "close"] as const)(
		"a %s form is born with its own case first, writing nothing",
		(type) => {
			const base = baseDoc();
			const cl = caseListModuleMutations(base, { caseType: "patient" });
			const doc = mutationCommitVerdict(
				base,
				cl.mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			).nextDoc;
			const scaffold = formScaffoldMutations(doc, cl.moduleUuid, type);
			if (!scaffold) throw new Error(`expected a ${type}-form scaffold`);
			const verdict = mutationCommitVerdict(
				doc,
				scaffold.mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(
				verdict.ok,
				JSON.stringify(verdict.ok ? [] : verdict.findings),
			).toBe(true);
			expect(verdict.nextDoc.forms[scaffold.formUuid]?.caseOperations).toEqual([
				{ uuid: expect.any(String), id: "patient", action: "own" },
			]);
		},
	);

	it("gives a survey form no own case", () => {
		const scaffold = formScaffoldMutations(baseDoc(), M("base"), "survey");
		const addForm = scaffold?.mutations.find(
			(mutation) => mutation.kind === "addForm",
		);
		expect(addForm).toBeDefined();
		if (addForm?.kind === "addForm")
			expect(addForm.form).not.toHaveProperty("caseOperations");
	});

	it("returns null for an unknown module", () => {
		expect(formScaffoldMutations(baseDoc(), M("nope"), "survey")).toBeNull();
	});
});

describe("caseTypeSetPatch", () => {
	const moduleWith = (caseListConfig?: Module["caseListConfig"]): Module => ({
		uuid: M("x"),
		id: "x",
		name: "X",
		...(caseListConfig && { caseListConfig }),
	});

	it("seeds a Name column when the module has forms but no columns", () => {
		// MISSING_CASE_LIST_COLUMNS obliges a column once a case module has forms.
		const patch = caseTypeSetPatch(moduleWith(), true, "thing");
		expect(patch.caseType).toBe("thing");
		expect(patch.caseListConfig?.columns).toHaveLength(1);
		expect(patch.caseListConfig?.columns[0]).toMatchObject({
			field: "case_name",
			header: "Name",
		});
	});

	it("does not seed a column when the module already has one", () => {
		const existing = {
			columns: [plainColumn(M("c"), "age", "Age")],
			listColumnOrder: [M("c")],
			detailColumnOrder: [M("c")],
			searchInputs: [],
		};
		expect(
			caseTypeSetPatch(moduleWith(existing), true, "thing").caseListConfig,
		).toBeUndefined();
	});

	it("gives a formless module its case list as a menu entry with a Name column", () => {
		// A formless case module with no case list entry is invalid
		// (NO_FORMS_OR_CASE_LIST); the viewer seeds a Name column like a born
		// viewer. The caller (updateModule) declares the new type so the column
		// resolves — see the gate round-trip below.
		const patch = caseTypeSetPatch(moduleWith(), false, "thing");
		expect(patch.caseType).toBe("thing");
		expect(patch.caseListMenuItem).toEqual({});
		expect(patch.caseListConfig?.columns[0]).toMatchObject({
			field: "case_name",
			header: "Name",
		});
	});

	it("repairs an imported formless module by making it a complete viewer", () => {
		// Mirror the hook: updateModule declares a brand-new type BEFORE the patch,
		// so the seeded Name column resolves. Without the declaration this rejects
		// (CASE_LIST_COLUMN_UNKNOWN_FIELD).
		const doc = produce(emptyDoc(), (d) => {
			applyMutation(d, {
				kind: "addModule",
				module: { uuid: M("s"), id: "s", name: "S" },
			});
		});
		expect(
			evaluateBoundary(doc, new Map(), LOOKUP_CONTEXT_UNAVAILABLE).map(
				(finding) => finding.code,
			),
		).toContain("NO_FORMS_OR_CASE_LIST");
		const mod = doc.modules[M("s")];
		if (!mod) throw new Error("expected module");
		const verdict = mutationCommitVerdict(
			doc,
			[
				...declareCaseTypeMutations(doc, "thing"),
				...modulePatchMutations(mod, caseTypeSetPatch(mod, false, "thing")),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		expect(verdict.nextDoc.modules[M("s")]?.caseListMenuItem).toEqual({});
	});

	it("re-typing a viewer to a brand-new type commits clean (one catalog write)", () => {
		// The born viewer owns type "a" alone; re-typing to a brand-new "b" must
		// retire "a" AND declare "b" in one granular batch, preserving the new
		// declaration for the seeded Name column.
		const { mutations, moduleUuid } = caseListModuleMutations(emptyDoc(), {
			caseType: "a",
		});
		const doc = produce(emptyDoc(), (d) => {
			for (const m of mutations) applyMutation(d, m);
		});
		const mod = doc.modules[moduleUuid];
		if (!mod) throw new Error("expected module");
		const retirement = planCaseTypeRetirementOnRetype(doc, moduleUuid, "b");
		const verdict = mutationCommitVerdict(
			doc,
			[
				...caseTypeCatalogMutations(doc, retirement, "b"),
				...modulePatchMutations(mod, caseTypeSetPatch(mod, false, "b")),
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		const names = (verdict.nextDoc.caseTypes ?? []).map((ct) => ct.name);
		expect(names).toContain("b");
		expect(names).not.toContain("a");
		expect(verdict.nextDoc.modules[moduleUuid]?.caseType).toBe("b");
	});
});

describe("caseTypeClearPatch", () => {
	it("clears the type, the case list menu entry, and the case-list + search config", () => {
		// Dropping caseSearchConfig is load-bearing (a typeless module keeping it
		// trips caseSearchConfigRequiresCaseType); dropping the entry is too (an
		// entry with no case type trips CASE_LIST_MENU_ITEM_NO_CASE_TYPE).
		expect(caseTypeClearPatch()).toEqual({
			caseType: undefined,
			caseListMenuItem: undefined,
			caseListConfig: undefined,
			caseSearchConfig: undefined,
		});
	});

	it("clearing a module's type when it has a survey form commits clean", () => {
		// A case module carrying a SURVEY form (no case reference) and a Name
		// column: clearing its type drops the flag + case-list config, leaving a
		// plain survey with the form it already had. (A registration/followup form
		// would block the clear — a case form needs its type — which is a separate,
		// correct rejection.)
		const base = baseDoc();
		const { mutations, moduleUuid } = caseListModuleMutations(base, {
			caseType: "thing",
		});
		const withViewer = produce(base, (d) => {
			for (const m of mutations) applyMutation(d, m);
		});
		const form = formScaffoldMutations(withViewer, moduleUuid, "survey");
		if (!form) throw new Error("form scaffold failed");
		const doc = produce(withViewer, (d) => {
			for (const m of form.mutations) applyMutation(d, m);
		});
		const verdict = mutationCommitVerdict(
			doc,
			modulePatchMutations(doc.modules[moduleUuid], caseTypeClearPatch()),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(true);
		assertAdmittedDoc(verdict.nextDoc);
		expect(
			verdict.nextDoc.modules[moduleUuid]?.caseListMenuItem,
		).toBeUndefined();
		expect(verdict.nextDoc.modules[moduleUuid]?.caseType).toBeUndefined();
	});

	it("clearing a FORMLESS viewer's type is rejected (no forms left)", () => {
		// A born viewer has no forms; clearing its type would leave a typeless,
		// formless module — invalid in CommCare ("<menu> has no forms or case
		// list"). The gate refuses it, and the module-settings control surfaces
		// that inline. The user adds a form (making a real survey) or deletes the
		// module; conjuring a form from a case-type toggle would be a surprise.
		const { mutations, moduleUuid } = caseListModuleMutations(emptyDoc(), {
			caseType: "thing",
		});
		const doc = produce(emptyDoc(), (d) => {
			for (const m of mutations) applyMutation(d, m);
		});
		const verdict = mutationCommitVerdict(
			doc,
			modulePatchMutations(doc.modules[moduleUuid], caseTypeClearPatch()),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(verdict.findings.map((e) => e.code)).toContain(
				"NO_FORMS_OR_CASE_LIST",
			);
		}
	});
});

describe("atomic creation is load-bearing", () => {
	it("rejects a bare case-managing module with no forms", () => {
		const base = baseDoc();
		const verdict = mutationCommitVerdict(
			base,
			[
				{
					kind: "addModule",
					module: {
						uuid: M("bad"),
						id: "bad",
						name: "Bad",
						caseType: "patient",
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok) {
			expect(
				verdict.findings.some((e) => e.code === "NO_FORMS_OR_CASE_LIST"),
			).toBe(true);
		}
	});
});
