/**
 * A form two of whose case blocks a device and CommCare HQ's server apply to
 * one case in opposite orders.
 *
 * Contract: a device applies a form's case blocks in the form's order (Core's
 * `CaseXmlParser`), and HQ's server applies one case's blocks by their first
 * action, a create first (`casexml/apps/case/xform.py::order_updates`). A root
 * rename of the case an answer names, ahead of a create keyed by a repeat
 * row's answer that may name the same case, leaves the case with the device's
 * name until the worker syncs and HQ's after it (`caseEffectOrderDifferences`,
 * `after-sync`). The gate holds the form as written; no walk yet shows both
 * results, so the reading names the form not yet held under the
 * opposite-orders entry. Where the two blocks set different properties, the
 * reading names nothing under that entry.
 *
 * The plausible failure: the reading holds the after-sync form under a HELD
 * entry no walk backs (the positioned-change or keyed-create rows), or names
 * a form whose blocks keep one order on both runtimes.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { validateCaseOperations } from "@/lib/commcare/validator/rules/caseOperations";
import { caseEffectOrderDifferences } from "@/lib/doc/caseOperationOrder";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { formField, literal, term } from "@/lib/domain/expression";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { knownCaseTypesOf } from "../../index";
import { readHqApp } from "./heldReading";

const OPPOSITE =
	"questions/a-savetocase-change-a-device-and-hq-s-server-apply-in-opposite-orders";

const MODULE = testUuid("after-sync-module") as Uuid;
const FORM = testUuid("after-sync-form") as Uuid;
const ROOT_NAME = testUuid("after-sync-root-name");
const MEMBERS = testUuid("after-sync-members");
const MEMBER_NAME = testUuid("after-sync-member-name");
const UPDATE = testUuid("after-sync-root-update") as Uuid;
const CREATE = testUuid("after-sync-repeat-create") as Uuid;

function survey(operations: readonly CaseOperation[]): BlueprintDoc {
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{
					name: "visit",
					properties: [
						{ name: "note", label: "Note" },
						{ name: "outcome", label: "Outcome" },
					],
				},
			],
			modules: [
				{
					uuid: MODULE,
					name: "Visits",
					caseType: "visit",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FORM,
							name: "Members",
							type: "survey",
							fields: [
								f({ uuid: ROOT_NAME, kind: "text", id: "full_name" }),
								f({
									uuid: MEMBERS,
									kind: "repeat",
									id: "members",
									repeat_mode: "user_controlled",
									children: [
										f({ uuid: MEMBER_NAME, kind: "text", id: "member_name" }),
									],
								}),
							],
						},
					],
				},
			],
		},
		(draft) => {
			draft.forms[FORM].caseOperations = [...operations];
		},
	);
}

/** A root change of the case whose id the first question names. */
function rootUpdate(patch: Partial<CaseOperation>): CaseOperation {
	return {
		uuid: UPDATE,
		id: "root_change",
		action: "update",
		caseType: "visit",
		target: { kind: "expression", expr: term(formField(ROOT_NAME)) },
		...patch,
	} as CaseOperation;
}

/** A create in each member row, keyed by the row's name. */
const keyedRepeatCreate = {
	uuid: CREATE,
	id: "member_visit",
	action: "create",
	caseType: "visit",
	forEach: { repeat: MEMBERS },
	target: { kind: "new", idFrom: MEMBER_NAME },
	name: term(formField(MEMBER_NAME)),
} as CaseOperation;

async function readBack(doc: BlueprintDoc) {
	return readHqApp(
		await inputFor(exportedBody(doc), {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			knownCaseTypes: knownCaseTypesOf(doc),
		}),
		{ claims: "full" },
	);
}

describe("a form whose blocks a device and HQ's server apply in opposite orders", () => {
	it("admits a root rename ahead of a keyed create of the same case, and names it not yet", async () => {
		const doc = survey([
			rootUpdate({ rename: term(literal("Root name")) }),
			keyedRepeatCreate,
		]);
		expect(
			caseEffectOrderDifferences(doc, FORM).map(({ kind }) => kind),
		).toEqual(["after-sync"]);
		expect(validateCaseOperations(doc, FORM, MODULE)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind === "read")
			throw new Error("The reading held a form no walk shows.");
		expect(outcome.findings.map((one) => one.code)).toContain(OPPOSITE);
	});

	it("names nothing here where the root change and the keyed create set different properties", async () => {
		const doc = survey([
			rootUpdate({
				writes: [{ property: "note", value: term(literal("Seen")) }],
			}),
			keyedRepeatCreate,
		]);
		expect(caseEffectOrderDifferences(doc, FORM)).toEqual([]);
		const outcome = await readBack(doc);
		const entries =
			outcome.kind === "read"
				? [...outcome.claims.records()].map((one) => one.entry)
				: outcome.findings.map((one) => one.code);
		expect(entries).not.toContain(OPPOSITE);
	});
});
