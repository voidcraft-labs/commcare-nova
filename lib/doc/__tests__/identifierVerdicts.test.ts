/**
 * Identifier-verdict unit tests — every failure class plus the boundary
 * cases the rules hinge on:
 *
 *   - the question-id grammar (spaces, hyphens, leading digits and
 *     underscores, an `XML` prefix, empty) and the reserved names, each
 *     refusal offering a replacement free among the siblings
 *   - a name that starts with `__nova_` is judged as any leading underscore
 *   - case operation and link names HQ's form builder can't keep
 *   - sibling-id uniqueness: siblings conflict, cousins share freely,
 *     a field re-checking its own id passes (excludeUuid), and in-flight
 *     batch ids count as siblings (pendingSiblingIds)
 *   - rename checks stay local to the UUID-addressed field's parent;
 *     case destinations are independent and never widen an ID rename
 */

import { freeze } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { availableLookupContext } from "@/lib/__tests__/lookupFixtures";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type Field,
	FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES,
	type Form,
	heldOnlyCaseWriteNameSentence,
	type Module,
	NEW_APP_SETTINGS,
	type Uuid,
} from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import { mutationCommitVerdict } from "../commitVerdicts";
import {
	caseOperationIdVerdict,
	caseOperationLinkIdentifierVerdict,
	caseOperationWritePropertyVerdict,
	caseTypeNameVerdict,
	fieldIdVerdict,
	findRenameSiblingConflict,
	renameFieldIdVerdict,
} from "../identifierVerdicts";
import { mutationSchema } from "../types";
import { assertAdmittedDoc } from "./admittedDoc";

const MOD = testUuid("11111111-1111-1111-1111-111111111111");
const F1 = testUuid("22222222-2222-2222-2222-222222222222");
const F2 = testUuid("33333333-3333-3333-3333-333333333333");
const AGE = testUuid("44444444-4444-4444-4444-444444444444");
const GRP = testUuid("55555555-5555-5555-5555-555555555555");
const KID_NAME = testUuid("66666666-6666-6666-6666-666666666666");
const WEIGHT_F1 = testUuid("77777777-7777-7777-7777-777777777777");
const WEIGHT_F2 = testUuid("88888888-8888-8888-8888-888888888888");
const TARGET_F2 = testUuid("99999999-9999-9999-9999-999999999999");

/**
 * One module, two forms.
 *
 * Registration: `age`, group `grp` (child `kid_name`), and `weight`.
 * Follow Up: another `weight` (cousins may share IDs) and `target`.
 */
function makeDoc(): BlueprintDoc {
	const mod: Module = {
		uuid: MOD,
		id: "patients",
		name: "Patients",
	};
	const reg: Form = {
		uuid: F1,
		id: "register",
		name: "Register",
		type: "survey",
	};
	const followup: Form = {
		uuid: F2,
		id: "visit",
		name: "Follow Up",
		type: "survey",
	};
	const fields: Record<Uuid, Field> = {
		[AGE]: {
			uuid: AGE,
			id: "age",
			kind: "int",
			label: proseText("Age"),
		},
		[GRP]: {
			uuid: GRP,
			id: "grp",
			kind: "group",
			label: proseText("Group"),
		},
		[KID_NAME]: {
			uuid: KID_NAME,
			id: "kid_name",
			kind: "text",
			label: proseText("Kid name"),
		},
		[WEIGHT_F1]: {
			uuid: WEIGHT_F1,
			id: "weight",
			kind: "decimal",
			label: proseText("Weight"),
		},
		[WEIGHT_F2]: {
			uuid: WEIGHT_F2,
			id: "weight",
			kind: "decimal",
			label: proseText("Weight"),
		},
		[TARGET_F2]: {
			uuid: TARGET_F2,
			id: "target",
			kind: "decimal",
			label: proseText("Target"),
		},
	};
	const shape: BlueprintDocShape = {
		appId: "test-app",
		appName: "Clinic",
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes: null,
		modules: { [MOD]: mod },
		forms: { [F1]: reg, [F2]: followup },
		fields,
		moduleOrder: [MOD],
		formOrder: { [MOD]: [F1, F2] },
		fieldOrder: {
			[F1]: [AGE, GRP, WEIGHT_F1],
			[GRP]: [KID_NAME],
			[F2]: [WEIGHT_F2, TARGET_F2],
		},
		fieldParent: {
			[AGE]: F1,
			[GRP]: F1,
			[KID_NAME]: GRP,
			[WEIGHT_F1]: F1,
			[WEIGHT_F2]: F2,
			[TARGET_F2]: F2,
		},
	};
	const doc = settledCopyOf(freeze(shape, true));
	assertAdmittedDoc(doc);
	return doc;
}

function codeOf(verdict: ReturnType<typeof fieldIdVerdict>): string {
	return verdict.ok ? "ok" : verdict.code;
}

describe("fieldIdVerdict — format classes", () => {
	const doc = makeDoc();
	const at = (proposedId: string) =>
		fieldIdVerdict({ doc, parentUuid: F1, proposedId });

	it("accepts a plain snake_case id", () => {
		expect(at("first_name")).toEqual({ ok: true });
	});

	it("refuses a leading underscore, offering the id without it", () => {
		const sentence =
			"A question ID can't start with an underscore, because CommCare HQ's form builder can't keep it. \"internal\" is free here.";
		expect(at("_internal")).toEqual({
			ok: false,
			code: "illegal_xml_name",
			message: sentence,
			userMessage: sentence,
		});
	});

	it("offers a replacement free among the siblings", () => {
		// `age` is taken at the form's root, so `_age` is offered `age_2`.
		const v = at("_age");
		expect(v.ok ? "" : v.message).toContain('"age_2" is free here.');
		// Inside the group `age` is free.
		const nested = fieldIdVerdict({ doc, parentUuid: GRP, proposedId: "_age" });
		expect(nested.ok ? "" : nested.message).toContain('"age" is free here.');
	});

	it.each([
		["XMLcode", "qXMLcode", 'can\'t start with "XML"'],
		["1st", "q1st", "starts with a letter"],
		["Meta", "q_Meta", "the form's own details"],
		["Case", "q_Case", "a form's case data"],
		["instance", "q_instance", "can't open a form with"],
		["bind", "q_bind", "can't open a form with"],
		["parsererror", "q_parsererror", "can't open a form with"],
	])("refuses %s, offering %s", (id, free, reason) => {
		const v = at(id);
		expect(codeOf(v)).toBe("illegal_xml_name");
		expect(v.ok ? "" : v.message).toContain(reason);
		expect(v.ok ? "" : v.message).toContain(`"${free}" is free here.`);
	});

	it.each([
		"xmlcode",
		"metadata",
		"cases",
		"registrations",
		"SCRIPT",
		"registration",
		"scripts",
		"instances",
		"Bind",
		"itext",
	])("accepts %s", (id) => {
		expect(at(id)).toEqual({ ok: true });
	});

	it("rejects an empty id", () => {
		const v = at("");
		expect(codeOf(v)).toBe("illegal_xml_name");
		expect(v.ok ? "" : v.message).toContain("empty");
	});

	it("accepts a hyphen after the first letter, as HQ's form builder does", () => {
		expect(at("first-name")).toEqual({ ok: true });
		expect(at("copy-1-of-age")).toEqual({ ok: true });
	});

	it("rejects spaces, a leading hyphen, and leading digits, offering an editor-safe id", () => {
		for (const [bad, free] of [
			["first name", "first_name"],
			["-first", "first"],
			["1st_name", "q1st_name"],
			["naïve!", "na_ve_"],
		]) {
			const v = at(bad);
			expect(codeOf(v)).toBe("illegal_xml_name");
			expect(v.ok ? "" : v.message).toContain(`"${free}" is free here.`);
		}
	});

	it("judges a name that starts with __nova_ as any name with a leading underscore", () => {
		expect(codeOf(at("__nova_x"))).toBe(codeOf(at("_x")));
	});
});

describe("Nova reserves no generated-node prefix", () => {
	/* A verdict's outcome for `__nova_x` equals its outcome for `_x`, for
	 * every identifier an author names: the former prefix is no more and no
	 * less than a leading underscore. */
	const outcome = (verdict: { ok: boolean; code?: string }) =>
		verdict.ok ? "ok" : verdict.code;

	it("judges an operation id and a link identifier like any leading underscore", () => {
		const taken = new Set<string>();
		expect(outcome(caseOperationIdVerdict("__nova_x", taken))).toBe(
			outcome(caseOperationIdVerdict("_x", taken)),
		);
		expect(outcome(caseOperationLinkIdentifierVerdict("__nova_x", taken))).toBe(
			outcome(caseOperationLinkIdentifierVerdict("_x", taken)),
		);
	});
});

describe("fieldIdVerdict — sibling scope", () => {
	const doc = makeDoc();

	it("rejects an id already used by a sibling", () => {
		const v = fieldIdVerdict({ doc, parentUuid: F1, proposedId: "age" });
		expect(codeOf(v)).toBe("sibling_conflict");
		expect(v.ok ? "" : v.message).toContain('"age"');
	});

	it("accepts a cousin's id under a different parent", () => {
		// `age` lives at the form's top level; inside the group it's a
		// cousin, and cousins may share (different XML paths).
		expect(fieldIdVerdict({ doc, parentUuid: GRP, proposedId: "age" })).toEqual(
			{ ok: true },
		);
	});

	it("passes when the conflicting sibling is the excluded field itself", () => {
		expect(
			fieldIdVerdict({
				doc,
				parentUuid: F1,
				proposedId: "age",
				excludeUuid: AGE,
			}),
		).toEqual({ ok: true });
	});

	it("counts pending batch ids as siblings", () => {
		const v = fieldIdVerdict({
			doc,
			parentUuid: F1,
			proposedId: "incoming",
			pendingSiblingIds: new Set(["incoming"]),
		});
		expect(codeOf(v)).toBe("sibling_conflict");
	});
});

describe("renameFieldIdVerdict", () => {
	const doc = makeDoc();

	it("passes a rename to the field's current id (no-op)", () => {
		expect(renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "age" })).toEqual(
			{ ok: true },
		);
	});

	it("passes for an unknown field uuid (not-found is the caller's channel)", () => {
		expect(
			renameFieldIdVerdict({
				doc,
				fieldUuid: testUuid("00000000-0000-0000-0000-000000000000"),
				newId: "anything",
			}),
		).toEqual({ ok: true });
	});

	it("rejects a rename onto a sibling's id without naming the own form", () => {
		const v = renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "grp" });
		expect(codeOf(v)).toBe("sibling_conflict");
		// Same-form conflict: the collision is on the caller's screen, so
		// no form name is appended.
		expect(v.ok ? "" : v.message).not.toContain("Register");
	});

	it("passes a rename onto a cousin's id", () => {
		// `kid_name` lives inside the group — renaming top-level `age` to
		// it creates cousins, not siblings.
		expect(
			renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "kid_name" }),
		).toEqual({ ok: true });
	});

	it("passes when a cousin in another form already uses the current id", () => {
		expect(
			renameFieldIdVerdict({ doc, fieldUuid: WEIGHT_F1, newId: "bmi" }),
		).toEqual({ ok: true });
	});

	it("applies the format classes to the new id too", () => {
		expect(
			codeOf(renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "a b" })),
		).toBe("illegal_xml_name");
		expect(
			codeOf(renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "__nova_x" })),
		).toBe(codeOf(renameFieldIdVerdict({ doc, fieldUuid: AGE, newId: "_x" })));
	});
});

describe("a form's Connect blocks share its root's names", () => {
	/* The Register form joins a deliver app with a deliver unit `visit`,
	 * whose wrapper sits beside the form's top-level fields. */
	function connectDoc(): BlueprintDoc {
		return editDoc(makeDoc(), (doc) => {
			doc.connectRoles = ["deliver"];
			doc.appSettings = { ...NEW_APP_SETTINGS, runsOnlyOn: "android" };
			addFixtureField(doc, F1, {
				kind: "connect_activity",
				uuid: testUuid("visit-activity"),
				id: "visit",
				activity: { kind: "delivery", name: "Visit" },
			});
		});
	}

	it("refuses a top-level field named like the block, and admits it in a group or another form", () => {
		const doc = connectDoc();
		const rename = renameFieldIdVerdict({
			doc,
			fieldUuid: AGE,
			newId: "visit",
		});
		expect(codeOf(rename)).toBe("sibling_conflict");
		expect(rename.ok ? "" : rename.userMessage).toContain(
			'already named "visit"',
		);
		expect(
			codeOf(fieldIdVerdict({ doc, parentUuid: F1, proposedId: "visit" })),
		).toBe("sibling_conflict");
		expect(findRenameSiblingConflict(doc, AGE, "visit")).toBe(F1);
		expect(
			renameFieldIdVerdict({ doc, fieldUuid: KID_NAME, newId: "visit" }),
		).toEqual({ ok: true });
		expect(
			renameFieldIdVerdict({ doc, fieldUuid: TARGET_F2, newId: "visit" }),
		).toEqual({ ok: true });
	});

	it("keeps the receiver width and reserved names in the field rename verdict", () => {
		const doc = connectDoc();
		const fieldUuid = testUuid("visit-activity");
		expect(
			renameFieldIdVerdict({ doc, fieldUuid, newId: "v".repeat(100) }),
		).toEqual({ ok: true });
		for (const newId of ["work_area_update", "v".repeat(101)])
			expect(renameFieldIdVerdict({ doc, fieldUuid, newId })).toMatchObject({
				ok: false,
			});
	});

	it("offers a refused top-level id a name the block doesn't hold", () => {
		const verdict = fieldIdVerdict({
			doc: connectDoc(),
			parentUuid: F1,
			proposedId: "_visit",
		});
		expect(verdict.ok ? "" : verdict.userMessage).toContain(
			'"visit_2" is free here.',
		);
	});
});

describe("findRenameSiblingConflict (the store-level backstop's scan)", () => {
	const doc = makeDoc();

	it("returns the conflicting parent uuid", () => {
		expect(findRenameSiblingConflict(doc, AGE, "grp")).toBe(F1);
	});

	it("returns undefined when the rename is conflict-free", () => {
		expect(findRenameSiblingConflict(doc, AGE, "fresh_id")).toBeUndefined();
		expect(findRenameSiblingConflict(doc, WEIGHT_F1, "bmi")).toBeUndefined();
	});
});

describe("caseTypeNameVerdict", () => {
	const existing = new Set(["patient", "household"]);

	it("accepts a fresh, well-formed name", () => {
		expect(caseTypeNameVerdict("visit", existing).ok).toBe(true);
	});

	it("rejects empty / blank", () => {
		expect(caseTypeNameVerdict("   ", existing)).toMatchObject({
			ok: false,
			code: "empty",
		});
	});

	it("rejects a character HQ's case type grammar refuses", () => {
		for (const name of ["home visit", "visit.v2", "ñ"])
			expect(caseTypeNameVerdict(name, existing)).toMatchObject({
				ok: false,
				code: "illegal_format",
				userMessage:
					"A case type holds only letters, digits, underscores and hyphens.",
			});
	});

	it("accepts a leading digit, underscore or hyphen, and every reference word", () => {
		for (const name of [
			"1visit",
			"2024",
			"_flagged",
			"-flagged",
			"case",
			"Parent",
			"form",
			"user",
			"search",
			"record",
			"row",
		])
			expect(caseTypeNameVerdict(name, existing)).toEqual({ ok: true });
	});

	it("rejects an EXACT duplicate of an existing type", () => {
		expect(caseTypeNameVerdict("patient", existing)).toMatchObject({
			ok: false,
			code: "duplicate",
		});
	});

	it("ACCEPTS a case-variant of an existing type (wire is case-sensitive)", () => {
		// "Patient" and "patient" are distinct, wire-valid case types; the
		// picker must not be stricter than the wire (no DUPLICATE_CASE_TYPE rule).
		expect(caseTypeNameVerdict("Patient", existing).ok).toBe(true);
	});
});

describe("case-operation names HQ's form builder can't keep", () => {
	it.each(["instance", "bind", "parsererror"])(
		"refuses an operation id, a link identifier and a written property %s",
		(name) => {
			expect(caseOperationIdVerdict(name, new Set())).toEqual({
				ok: false,
				code: "stops_form_builder",
				userMessage: `"${name}" is a name CommCare HQ's form builder can't open a form with. "q_${name}" is free here.`,
			});
			expect(caseOperationLinkIdentifierVerdict(name, new Set())).toEqual({
				ok: false,
				code: "stops_form_builder",
				userMessage: `"${name}" is a name CommCare HQ's form builder can't open a form with. "q_${name}" is free here.`,
			});
			expect(caseOperationWritePropertyVerdict(name, new Set())).toEqual({
				ok: false,
				code: "stops_form_builder",
				userMessage: `CommCare HQ's form builder can't open a form that saves a property named "${name}" from a case change. Save it under another property name here.`,
			});
		},
	);

	it.each(["instance", "bind", "parsererror", "close", "create"])(
		"passes a candidate connection named %s to the placement-aware validator",
		(name) => {
			expect(
				caseOperationLinkIdentifierVerdict(name, new Set(), "free-here", true),
			).toEqual({ ok: true });
		},
	);

	it("offers a free name among the form's operations or the change's links", () => {
		expect(
			caseOperationIdVerdict("instance", new Set(["q_instance"])),
		).toMatchObject({ userMessage: expect.stringContaining('"q_instance_2"') });
		expect(
			caseOperationLinkIdentifierVerdict("bind", new Set(["q_bind"])),
		).toMatchObject({ userMessage: expect.stringContaining('"q_bind_2"') });
	});

	it("leaves matching a link named close or create to the candidate form gate", () => {
		expect(caseOperationLinkIdentifierVerdict("close", new Set())).toEqual({
			ok: true,
		});
		expect(caseOperationLinkIdentifierVerdict("create", new Set())).toEqual({
			ok: true,
		});
	});

	// A name CommCare keeps for a case's own information is saved only on a
	// write brought in from CommCare HQ, whose mark no editor adds: an author
	// adding one is refused with the gate's own sentence, and the case change
	// tools, which may be sending a held write back as it is, leave the name
	// to the gate. Every change refuses its own facets.
	it.each(
		[...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES].filter(
			(name) => !["case_type", "case_name", "owner_id"].includes(name),
		),
	)(
		"refuses an authored write to %s and leaves one sent back to the gate",
		(name) => {
			expect(caseOperationWritePropertyVerdict(name, new Set())).toEqual({
				ok: false,
				code: "reserved",
				userMessage: heldOnlyCaseWriteNameSentence(name),
			});
			expect(
				caseOperationWritePropertyVerdict(name, new Set(), false, true),
			).toEqual({ ok: true });
		},
	);

	it.each(["case_type", "case_name", "owner_id"])(
		"refuses a write to its own facet %s, sent back or not",
		(name) => {
			expect(
				caseOperationWritePropertyVerdict(name, new Set(), false, true),
			).toMatchObject({ ok: false, code: "reserved" });
		},
	);

	it("refuses a written property close, which closes the case in the form builder", () => {
		expect(caseOperationWritePropertyVerdict("close", new Set())).toEqual({
			ok: false,
			code: "closes_case",
			userMessage:
				"CommCare HQ's form builder reads a property named \"close\" as closing the case, so editing this form there would close the case every time it's sent. Save it under another property name here.",
		});
	});

	it("keeps the names as operation ids where they name nothing the form builder reads", () => {
		for (const name of ["close", "create", "_instance", "instances", "Bind"])
			expect(caseOperationIdVerdict(name, new Set())).toEqual({ ok: true });
		for (const name of [
			"_instance",
			"closed_reason",
			"Close",
			"update",
			"index_of",
		])
			expect(caseOperationLinkIdentifierVerdict(name, new Set())).toEqual({
				ok: true,
			});
		for (const name of ["instances", "Bind", "closing_note", "update"])
			expect(caseOperationWritePropertyVerdict(name, new Set())).toEqual({
				ok: true,
			});
	});
});

describe("case-operation identifier vocabulary", () => {
	it("accepts the shared letters/digits/underscores grammar", () => {
		expect(caseOperationIdVerdict("_create_visit2", new Set())).toEqual({
			ok: true,
		});
		expect(caseOperationWritePropertyVerdict("source_id2", new Set())).toEqual({
			ok: true,
		});
		expect(caseOperationLinkIdentifierVerdict("_parent2", new Set())).toEqual({
			ok: true,
		});
		expect(caseOperationWritePropertyVerdict("external_id", new Set())).toEqual(
			{ ok: true },
		);
	});

	it("rejects standard properties owned by dedicated operation facets", () => {
		for (const property of ["case_name", "owner_id", "status"]) {
			expect(
				caseOperationWritePropertyVerdict(property, new Set()).ok,
				`operation writer accepted ${property}`,
			).toBe(false);
		}
	});

	it("accepts the recorded opening day, which a case change can correct", () => {
		// `standardCaseProperties.ts::isWritableStandardCaseOperationProperty`:
		// a case change saves `date_opened`, which the device reads as a day.
		expect(caseOperationWritePropertyVerdict("date_opened", new Set())).toEqual(
			{ ok: true },
		);
	});

	it("rejects hyphens, dots, and boundary whitespace with one honest message", () => {
		for (const candidate of ["create-visit", "create.visit", " create_visit"]) {
			const verdict = caseOperationIdVerdict(candidate, new Set());
			expect(verdict).toMatchObject({
				ok: false,
				code: "illegal_format",
				userMessage:
					"Start with a letter or underscore; use only letters, digits, or underscores.",
			});
		}
		for (const candidate of ["source.id", "_source_id", "-source"]) {
			const verdict = caseOperationWritePropertyVerdict(candidate, new Set());
			expect(verdict).toMatchObject({
				ok: false,
				code: "illegal_format",
				userMessage:
					"Start with a letter; use only letters, digits, underscores, or hyphens.",
			});
		}
		for (const candidate of [
			"source-id",
			"state",
			"category",
			"location_id",
			"hq_user_id",
		])
			expect(caseOperationWritePropertyVerdict(candidate, new Set())).toEqual({
				ok: true,
			});
		expect(
			caseOperationLinkIdentifierVerdict("parent-link", new Set()),
		).toEqual({
			ok: true,
		});
		for (const candidate of ["parent.link", " parent_link"]) {
			expect(
				caseOperationLinkIdentifierVerdict(candidate, new Set()),
			).toMatchObject({
				ok: false,
				code: "illegal_format",
				userMessage:
					"Start with a letter or underscore. Use only letters, digits, underscores, or hyphens.",
			});
		}
	});

	it("refuses an authored write of `name` and keeps a saved `name` leaf removable", () => {
		// A saved form can write `name` beside the case's display name, and a
		// device keeps it as a property of its own (03a16f7e). The commit gate
		// admits that write only in a saved Save to Case change
		// (`caseOperations.ts::validateWrites`), so an authored change names
		// the display name `case_name`, while the catalog still reads and
		// removes a saved `name` leaf.
		expect(caseOperationWritePropertyVerdict("name", new Set())).toMatchObject({
			ok: false,
			code: "invalid_case_property_name",
		});
		// CommCare HQ saves a `name` update as the case's name
		// (`update_strategy.py::_apply_update_action`), which the change's own
		// name sets, so the refusal points there rather than at `case_name`,
		// which the writer refuses as the change's own facet.
		const verdict = caseOperationWritePropertyVerdict("name", new Set());
		expect(!verdict.ok && verdict.userMessage).toBe(
			`CommCare HQ saves "name" as the case's name, which this change sets itself, so Nova saves it only where an app brought in from CommCare HQ already does. You can set the case's name on this change, or choose another name for a property of your own.`,
		);
		expect(
			mutationSchema.safeParse({
				kind: "removeCaseProperty",
				caseType: "patient",
				property: "name",
			}).success,
		).toBe(true);
	});

	it.each(["external-id", "date-opened"])(
		"rejects the retired standard property spelling %s at both writer and mutation-reference admission",
		(property) => {
			expect(caseOperationWritePropertyVerdict(property, new Set()).ok).toBe(
				false,
			);
			expect(
				mutationSchema.safeParse({
					kind: "removeCaseProperty",
					caseType: "patient",
					property,
				}).success,
			).toBe(false);
		},
	);
});

describe("identifier length and duplicate boundaries", () => {
	it("keeps the name limits for case types and links separate from case properties", () => {
		for (const verdict of [
			caseTypeNameVerdict,
			caseOperationLinkIdentifierVerdict,
		]) {
			expect(verdict("a".repeat(255), new Set()).ok).toBe(true);
			expect(verdict("a".repeat(256), new Set()).ok).toBe(false);
		}
		expect(
			caseOperationWritePropertyVerdict("a".repeat(256), new Set()).ok,
		).toBe(true);
		expect(
			caseOperationWritePropertyVerdict("a".repeat(1024), new Set()).ok,
		).toBe(true);
		for (const name of ["a".repeat(50_000), `a${"é".repeat(24_999)}a`]) {
			expect(caseOperationWritePropertyVerdict(name, new Set()).ok).toBe(true);
			expect(
				caseOperationWritePropertyVerdict(`${name}a`, new Set()),
			).toMatchObject({
				ok: false,
				code: "too_long",
			});
		}
	});
	it("refuses duplicate operation, property and link names with each owner", () => {
		for (const verdict of [
			caseOperationIdVerdict,
			caseOperationWritePropertyVerdict,
			caseOperationLinkIdentifierVerdict,
		]) {
			expect(verdict("visit", new Set(["visit"]))).toMatchObject({
				ok: false,
				code: "duplicate",
			});
			expect(verdict("visit", new Set(["Visit"]))).toEqual({ ok: true });
		}
	});
});

describe("each verdict agrees with the commit gate", () => {
	const gate = (doc: BlueprintDoc) =>
		mutationCommitVerdict(doc, [], availableLookupContext([])).ok;

	it.each([
		"first-name",
		"copy-1-of-age",
		"a-",
		"-a",
		"_a",
		"1a",
		"a b",
		"a.b",
		"XMLa",
		"meta",
		"weight",
	])("fieldIdVerdict and the gate agree on the question ID %j", (id) => {
		const doc = makeDoc();
		const verdict = fieldIdVerdict({ doc, parentUuid: F1, proposedId: id });
		const candidate = mutationCommitVerdict(
			doc,
			[
				{
					kind: "updateField",
					uuid: AGE,
					targetKind: "int",
					patch: { id },
				},
			],
			availableLookupContext([]),
		);
		expect(candidate.ok).toBe(verdict.ok);
		if (!candidate.ok && !verdict.ok && verdict.code === "illegal_xml_name")
			expect(candidate.findings).toContainEqual(
				expect.objectContaining({
					code: "INVALID_FIELD_ID",
					location: expect.objectContaining({ fieldUuid: AGE, fieldId: id }),
				}),
			);
	});

	/** A registration form of `caseType` whose answer saves to `property`. */
	const registering = (caseType: string, property: string) =>
		buildDoc({
			caseTypes: [
				{
					name: caseType,
					properties: [
						{ name: "case_name", label: "Name" },
						...(property === "case_name"
							? []
							: [{ name: property, label: "Saved" }]),
					],
				},
			],
			modules: [
				{
					name: "Records",
					caseType,
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									caseWrite: { caseType, property: "case_name" },
								}),
								...(property === "case_name"
									? []
									: [
											f({
												kind: "text",
												id: "saved",
												caseWrite: { caseType, property },
											}),
										]),
							],
						},
					],
				},
			],
		});

	it.each([
		"case",
		"parent",
		"form",
		"user",
		"search",
		"record",
		"row",
		"2024",
		"-x",
		"_x",
		"1st-visit",
		"patient",
		"a b",
		"ñ",
		"x".repeat(256),
	])(
		"caseTypeNameVerdict and the gate agree on the case type %j",
		(caseType) => {
			expect(gate(registering(caseType, "case_name"))).toBe(
				caseTypeNameVerdict(caseType, new Set()).ok,
			);
		},
	);

	it.each([
		"first-name",
		"state",
		"category",
		"visit-count",
		"location_id",
		"hq_user_id",
		"a.b",
		"-x",
	])(
		"caseOperationWritePropertyVerdict and the gate agree on the property %j",
		(property) => {
			expect(gate(registering("patient", property))).toBe(
				caseOperationWritePropertyVerdict(property, new Set()).ok,
			);
		},
	);
});
