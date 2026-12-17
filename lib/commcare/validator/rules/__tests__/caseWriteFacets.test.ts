/**
 * A write's `via` and `onlyIfChanged` at the commit gate, and the worker's
 * record as a target. Both facets are Case Management's update rows: only
 * the own arm of a follow-up or close form holds them, while Case
 * Management saves it, as the basic own slot or an advanced form's own
 * load. A save to the case above on a new case would be
 * built with an empty id (HQ's key reads an index the new case does not
 * have while the form is open), and a Save to Case block has neither
 * setting, so it would save every answer every time. A failure here is a
 * write the wire builds empty or writes always.
 */
import { describe, expect, it } from "vitest";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	childCreate,
	OP,
	own,
	placementFixture,
	read,
	U,
} from "@/lib/commcare/__tests__/placementFixture";
import { planCaseOperationUpdate } from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	type BlueprintDoc,
	type CaseOperation,
	type CaseOperationWrite,
	placementIneligibilitySentence,
	proseText,
} from "@/lib/domain";
import {
	concat,
	eq,
	literal,
	now,
	term,
} from "@/lib/domain/expression/builders";
import { expandDoc } from "../../../expander";
import type { ValidationError, ValidationErrorCode } from "../../errors";
import { runValidation } from "../../runner";

function findings(
	doc: BlueprintDoc,
	code: ValidationErrorCode,
): ValidationError[] {
	return runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
		(error) => error.code === code,
	);
}

const toHousehold = [
	{ identifier: "host", throughCaseType: "household" },
] as const;

/** A save of `name` to the household's `address`, through `host`. */
function viaWrite(extra: Partial<CaseOperationWrite> = {}): CaseOperationWrite {
	return {
		property: "address",
		value: read("name"),
		via: [...toHousehold],
		...extra,
	} as CaseOperationWrite;
}

/** The fixture with an `address` on the household, so a save there is a
 *  property the catalog declares. */
function fixture(...args: Parameters<typeof placementFixture>) {
	const built = placementFixture(...args);
	return {
		...built,
		doc: editDoc(built.doc, (doc) => {
			doc.caseTypes = (doc.caseTypes ?? []).map((caseType) =>
				caseType.name === "household"
					? {
							...caseType,
							properties: [
								...caseType.properties,
								{ name: "address", label: proseText("Address") },
							],
						}
					: caseType,
			);
		}),
	};
}

/** `built` with its menu held advanced, so its form's own case takes the
 *  own load where a load can express it. */
function advanced<T extends ReturnType<typeof fixture>>(built: T): T {
	const module = built.doc.modules[built.moduleUuid];
	if (module === undefined) return built;
	return {
		...built,
		doc: editDoc(built.doc, (doc) => {
			doc.modules[built.moduleUuid] = { ...module, heldKind: "advanced" };
		}),
	};
}

/** A write the own load can't take, since its value is no bare question
 *  read, so the own arm takes Save to Case. */
const computed: CaseOperationWrite = {
	property: "age",
	value: concat(read("age"), term(literal("x"))),
};

function sessionUpdate(
	writes: CaseOperationWrite[],
	extra: Partial<CaseOperation> = {},
): CaseOperation {
	return {
		uuid: OP("other"),
		id: "other",
		action: "update",
		caseType: "patient",
		target: { kind: "session" },
		writes,
		...extra,
	} as CaseOperation;
}

function workerUpdate(
	key: string,
	extra: Partial<CaseOperation> = {},
): CaseOperation {
	return {
		uuid: OP(key),
		id: key,
		action: "update",
		caseType: "commcare-user",
		target: { kind: "worker-record" },
		...extra,
	} as CaseOperation;
}

describe("CASE_WRITE_VIA_INVALID", () => {
	it("reports a computed clock write through a link even when both cases have the datetime property", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own({ writes: [viaWrite({ property: "seen_at", value: now() })] }),
			],
		});
		const timed = editDoc(doc, (draft) => {
			for (const type of draft.caseTypes ?? []) {
				type.properties.push({
					name: "seen_at",
					label: proseText("Seen"),
					data_type: "datetime",
				});
			}
		});
		expect(findings(timed, "CASE_WRITE_VIA_INVALID")).toHaveLength(1);
	});

	it("admits a save to the case above from a follow-up's own case", () => {
		const { doc } = fixture("followup", {
			operations: () => [own({ writes: [viaWrite()] })],
		});
		expect(findings(doc, "CASE_WRITE_VIA_INVALID")).toEqual([]);
	});

	it("admits it on an advanced form's own load", () => {
		const { doc } = advanced(
			fixture("followup", {
				operations: () => [own({ writes: [viaWrite()] })],
			}),
		);
		expect(findings(doc, "CASE_WRITE_VIA_INVALID")).toEqual([]);
	});

	it("refuses it where an advanced form's own case takes Save to Case", () => {
		const { doc } = advanced(
			fixture("followup", {
				operations: () => [own({ writes: [viaWrite(), computed] })],
			}),
		);
		const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
		expect(finding?.details?.reason).toBe("placement");
	});

	it("refuses it on a case the form creates", () => {
		const registration = fixture("registration", {
			operations: () => [own({ name: read("name"), writes: [viaWrite()] })],
		});
		const create = fixture("followup", {
			operations: (type) => [
				own(),
				childCreate("kid", type, { writes: [viaWrite()] }),
			],
		});
		for (const { doc } of [registration, create]) {
			const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
			expect(finding?.details?.reason).toBe("new-case");
			expect(finding?.message).toBe(
				"address is saved to the case above a case this form creates, and that case has no link yet while the form is open. You can save it from a form that opens the existing case.",
			);
		}
	});

	it("refuses it for a session expression and for the worker’s record", () => {
		const update = fixture("followup", {
			operations: () => [own(), sessionUpdate([viaWrite()])],
		});
		const worker = fixture("followup", {
			operations: () => [own(), workerUpdate("me", { writes: [viaWrite()] })],
		});
		for (const { doc } of [update, worker]) {
			const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
			expect(finding?.details?.reason).toBe("target");
			expect(finding?.message).toBe(
				"A change can save through a link from the form’s own case, an independently chosen case, or a case the form opens automatically. You can add a change for the connected case directly.",
			);
		}
	});

	it("refuses a step that is neither a parent nor a host link", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own({
					writes: [
						viaWrite({
							via: [{ identifier: "mother", throughCaseType: "household" }],
						}),
					],
				}),
			],
		});
		const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
		expect(finding?.details).toMatchObject({
			reason: "step",
			identifier: "mother",
		});
		expect(finding?.message).toBe(
			"CommCare HQ saves to a case above only through a parent or host link, and “mother” is neither.",
		);
	});

	it("refuses a link the catalog does not resolve", () => {
		// A patient's catalog entry names no parent type.
		const { doc } = fixture("followup", {
			operations: () => [
				own({ writes: [viaWrite({ via: [{ identifier: "parent" }] })] }),
			],
		});
		const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
		expect(finding?.details?.reason).toBe("unresolved");
		expect(finding?.message).toBe(
			"address is saved through a link that doesn't lead to a case type. You can choose the case above it again.",
		);
	});

	it("names the first reason Case Management can't hold the own case", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own({
					writes: [
						viaWrite(),
						{
							property: "age",
							value: concat(read("age"), term(literal("x"))),
						},
					],
				}),
			],
		});
		const [finding] = findings(doc, "CASE_WRITE_VIA_INVALID");
		expect(finding?.details).toMatchObject({
			reason: "placement",
			ineligibility: "value-computed",
		});
		const sentence = `This form's case is saved through Save to Case, which saves one case per block. ${placementIneligibilitySentence("value-computed")} You can save address with a case change that updates that case instead.`;
		expect(finding?.message).toBe(sentence);
		// The builder says the same, from the finding's details.
		expect(finding && userFacingError(finding)).toBe(sentence);
	});
});

describe("CASE_WRITE_ONLY_IF_CHANGED_INVALID", () => {
	const changed = (): CaseOperationWrite => ({
		property: "age",
		value: read("age"),
		onlyIfChanged: true,
	});

	it("admits it on a follow-up's own case", () => {
		const { doc } = fixture("followup", {
			operations: () => [own({ writes: [changed()] })],
		});
		expect(findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID")).toEqual([]);
	});

	it("admits it on an advanced form's own load", () => {
		const { doc } = advanced(
			fixture("followup", {
				operations: () => [own({ writes: [changed()] })],
			}),
		);
		expect(findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID")).toEqual([]);
	});

	it("refuses it where an advanced form's own case takes Save to Case", () => {
		const { doc } = advanced(
			fixture("followup", {
				operations: () => [
					own({
						writes: [
							changed(),
							{ property: "outcome", value: concat(read("name")) },
						],
					}),
				],
			}),
		);
		const [finding] = findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID");
		expect(finding?.details?.reason).toBe("placement");
	});

	it("admits it on a case the form creates, whose empty value a blank answer matches", () => {
		const registration = fixture("registration", {
			operations: () => [own({ name: read("name"), writes: [changed()] })],
		});
		const child = fixture("followup", {
			operations: (type) => [
				own(),
				childCreate("kid", type, {
					repeat: "kids",
					writes: [
						{ property: "age", value: read("kid_age"), onlyIfChanged: true },
					],
				}),
			],
		});
		for (const { doc } of [registration, child])
			expect(findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID")).toEqual([]);
	});

	it("admits it on the worker's record", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own(),
				workerUpdate("me", { writes: [{ ...changed(), property: "region" }] }),
			],
		});
		expect(findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID")).toEqual([]);
	});

	it("is exported as HQ's `edit` on a registration's update and a child case's property", () => {
		const registration = fixture("registration", {
			operations: () => [own({ name: read("name"), writes: [changed()] })],
		});
		const child = fixture("followup", {
			operations: (type) => [
				own(),
				childCreate("kid", type, {
					repeat: "kids",
					writes: [
						{ property: "age", value: read("kid_age"), onlyIfChanged: true },
					],
				}),
			],
		});
		type Actions = {
			update_case: { update: Record<string, { update_mode: string }> };
			subcases: { case_properties: Record<string, { update_mode: string }> }[];
		};
		const actionsOf = (doc: BlueprintDoc): Actions => {
			const app = expandDoc(doc) as unknown as {
				modules: { forms: { name: { en: string }; actions: Actions }[] }[];
			};
			const form = app.modules[0]?.forms.find(
				(candidate) => candidate.name.en === "Under test",
			);
			if (form === undefined) throw new Error("The form under test exports.");
			return form.actions;
		};
		expect(
			actionsOf(registration.doc).update_case.update.age?.update_mode,
		).toBe("edit");
		expect(
			actionsOf(child.doc).subcases[0]?.case_properties.age?.update_mode,
		).toBe("edit");
	});

	it("refuses it on a change Save to Case saves", () => {
		const { doc } = fixture("followup", {
			operations: () => [own(), sessionUpdate([changed()])],
		});
		const [finding] = findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID");
		expect(finding?.details?.reason).toBe("placement");
		expect(finding?.message).toBe(
			"“other” is saved through Save to Case, which can't save only changed answers. You can save age every time instead.",
		);
	});

	it("names the first reason Case Management can't hold the own case", () => {
		const { doc } = fixture("followup", {
			severalCases: true,
			operations: () => [own({ writes: [changed()] })],
		});
		const [finding] = findings(doc, "CASE_WRITE_ONLY_IF_CHANGED_INVALID");
		expect(finding?.details).toMatchObject({
			reason: "placement",
			ineligibility: "several-cases",
		});
		expect(finding?.message).toBe(
			`This form's case is saved through Save to Case, which can't save only changed answers. ${placementIneligibilitySentence("several-cases")} You can save age every time, or change the form so Case Management can hold it.`,
		);
	});
});

describe("the worker's record as a target", () => {
	it("refuses it on an update of another case type", () => {
		const { doc } = fixture("followup", {
			operations: () => [own(), workerUpdate("me", { caseType: "patient" })],
		});
		const [finding] = findings(doc, "CASE_OPERATION_TARGET_INVALID");
		expect(finding?.details?.reason).toBe("worker-record-type");
		expect(finding?.message).toBe(
			"The worker's record is a commcare-user case, so only an update of commcare-user can save to it.",
		);
	});

	it("allows several direct updates of the worker’s record", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own(),
				workerUpdate("me", { condition: read("flag") }),
				workerUpdate("me_again"),
			],
		});
		expect(findings(doc, "CASE_OPERATION_TARGET_INVALID")).toEqual([]);
	});

	it("accepts a guarded owner update on the submitting worker's record", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own(),
				workerUpdate("me", {
					owner: read("name"),
					condition: read("flag"),
				}),
			],
		});
		expect(findings(doc, "CASE_OPERATION_TARGET_INVALID")).toEqual([]);
		expect(findings(doc, "CASE_OPERATION_OWNER_CONDITION_INVALID")).toEqual([]);
	});

	it("accepts a worker case property separate from the profile declarations", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own(),
				workerUpdate("me", {
					writes: [{ property: "nickname", value: read("name") }],
				}),
			],
		});
		expect(findings(doc, "CASE_OPERATION_TARGET_INVALID")).toEqual([]);
		expect(findings(doc, "CASE_OPERATION_RESERVED_CASE_TYPE")).toEqual([]);
		expect(findings(doc, "CASE_OPERATION_UNKNOWN_PROPERTY")).toEqual([]);
	});

	it("keeps refusing commcare-user everywhere else", () => {
		const { doc } = fixture("followup", {
			operations: () => [
				own(),
				sessionUpdate([], { caseType: "commcare-user" }),
			],
		});
		expect(findings(doc, "CASE_OPERATION_RESERVED_CASE_TYPE")).not.toEqual([]);
	});
});

// Each refusal of a later owner tells the author its own cause and what to
// change, never a sentence two causes share.
describe("a later owner on a new case", () => {
	const create = (extra: Parameters<typeof childCreate>[2]) =>
		childCreate("kid", "survey", {
			owner: term(literal("team-01")),
			writes: [{ property: "age", value: read("age") }],
			...extra,
		});

	it("names the form a later owner needs", () => {
		const { doc } = fixture("survey", {
			operations: () => [
				create({
					links: [],
					repeat: "kids",
					ownerAfterCreate: { value: read("kid_name") },
				}),
			],
		});
		const refusals = findings(doc, "CASE_OPERATION_OWNER_CONDITION_INVALID");
		expect(refusals.map((finding) => finding.details?.reason)).toEqual([
			"standalone-fresh-create",
		]);
		expect(refusals.map((finding) => finding.details?.cause)).toEqual([
			"repeat",
		]);
		expect(userFacingError(refusals[0])).toBe(
			"Changing the owner after creation works only on a case the form makes once, outside a repeat. You can remove the owner change, or make the case outside the repeat.",
		);
	});

	it.each([
		[
			"an ID from a question",
			{ target: { kind: "new", idFrom: U("name") } },
			"case-id",
			"Changing the owner after creation works only on a case whose ID CommCare makes. You can remove the owner change, or the question or calculation that gives the case ID.",
		],
		[
			"an owner condition",
			{ ownerCondition: eq(read("status"), literal("yes")) },
			"owner-setting",
			"Changing the owner after creation works only beside an initial owner the change always saves. You can remove the owner change, or the initial owner's condition and its only-when-changed setting.",
		],
	])("names %s as the cause", (_, extra, cause, sentence) => {
		const { doc } = fixture("survey", {
			operations: () => [
				create({
					links: [],
					ownerAfterCreate: { value: read("tags") },
					...extra,
				} as Parameters<typeof childCreate>[2]),
			],
		});
		const refusals = findings(
			doc,
			"CASE_OPERATION_OWNER_CONDITION_INVALID",
		).filter((finding) => finding.details?.reason !== "missing-owner");
		expect(refusals.map((finding) => finding.details?.cause)).toEqual([cause]);
		expect(userFacingError(refusals[0])).toBe(sentence);
	});

	it("names Save to Case for a later owner saved there in CommCare HQ", () => {
		const { doc } = fixture("survey", {
			operations: () => [
				create({
					links: [],
					ownerAfterCreate: {
						value: read("tags"),
						nativeUpdate: { position: 1 },
					},
				}),
			],
		});
		const refusals = findings(doc, "CASE_OPERATION_OWNER_CONDITION_INVALID");
		expect(refusals.map((finding) => finding.details?.reason)).toEqual([
			"save-to-case",
		]);
		expect(userFacingError(refusals[0])).toBe(
			"This owner change after creation came from CommCare HQ's Save to Case, so it works only while this change stays a Save to Case change. You can remove the owner change.",
		);
	});

	it("names the question an unchanged later owner needs", () => {
		const { doc } = fixture("survey", {
			operations: () => [
				create({
					links: [],
					ownerAfterCreate: {
						value: read("tags"),
						keepOwnerTextAfterWrites: true,
					},
				}),
			],
		});
		const refusals = findings(doc, "CASE_OPERATION_OWNER_CONDITION_INVALID");
		expect(refusals.map((finding) => finding.details?.reason)).toEqual([
			"keep-owner-text",
		]);
		expect(userFacingError(refusals[0])).toBe(
			"This owner change after creation keeps the exact text of the question the case name reads. That works while the question is a Text question outside any group and the change saves at least one property. You can choose another question for the owner change or for the case name.",
		);
	});

	// The sentence's next step works: an edit that points the later owner at
	// another question asks for an ordinary later owner, which the gate admits,
	// while an edit that keeps the shared question keeps the exact text.
	it.each([
		["points the later owner at another question", "status", false],
		["keeps the shared question", "name", true],
	])("an edit that %s", (_, question, keeps) => {
		const shared = create({
			links: [],
			ownerAfterCreate: { value: read("name"), keepOwnerTextAfterWrites: true },
		});
		const { doc, formUuid } = fixture("survey", {
			operations: () => [shared],
		});
		expect(findings(doc, "CASE_OPERATION_OWNER_CONDITION_INVALID")).toEqual([]);
		const current = doc.forms[formUuid]?.caseOperations?.[0];
		if (current?.action !== "create" || current.ownerAfterCreate === undefined)
			throw new Error("The fixture holds the shared later owner.");
		const plan = planCaseOperationUpdate(doc, formUuid, {
			...current,
			owner: term(literal("team-02")),
			ownerAfterCreate: { ...current.ownerAfterCreate, value: read(question) },
		});
		if (!plan.ok) throw new Error(plan.reason);
		const verdict = mutationCommitVerdict(
			doc,
			plan.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const saved = verdict.nextDoc.forms[formUuid]?.caseOperations?.[0];
		expect(
			saved?.action === "create" &&
				saved.ownerAfterCreate?.keepOwnerTextAfterWrites === true,
		).toBe(keeps);
	});
});
