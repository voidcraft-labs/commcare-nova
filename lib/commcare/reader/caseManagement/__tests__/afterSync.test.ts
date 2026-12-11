/**
 * A form two of whose case blocks a device and CommCare HQ's server apply to
 * one case in opposite orders.
 *
 * Contract: a device applies a form's case blocks in the form's order (Core's
 * `CaseXmlParser`), and HQ's server applies one case's blocks by their first
 * action, a create first, then updates, links and closes
 * (`casexml/apps/case/xform.py::order_updates`). A block that only links a
 * case, ahead of a later block of that case that updates it and sets the same
 * link, leaves the device with the later link until the worker syncs and HQ
 * with the earlier one after it (`caseEffectOrderDifferences`, `after-sync`).
 * The gate holds the form as written; no walk yet shows both results, so the
 * reading names the form not yet held under the opposite-orders entry. A
 * change ahead of a keyed create of the same case is the walked shape, and
 * the reading names nothing under that entry for it, nor where the two blocks
 * set different properties.
 *
 * The plausible failure: the reading holds an unwalked after-sync form under a
 * HELD entry, or names the walked shape or a form whose blocks keep one order
 * on both runtimes.
 */
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { validateCaseOperations } from "@/lib/commcare/validator/rules/caseOperations";
import { caseEffectOrderDifferences } from "@/lib/doc/caseOperationOrder";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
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
			held: heldAppOf(doc),
		}),
		{ claims: "full" },
	);
}

const LINK = testUuid("after-sync-root-link") as Uuid;

/** A block of the root case that sets its `parent` link to `target`. */
function rootLink(uuid: Uuid, id: string, target: string, patch = {}) {
	return rootUpdate({
		uuid,
		id,
		links: [
			{
				identifier: "parent",
				relationship: "child",
				targetType: "visit",
				target: { kind: "expression", expr: term(literal(target)) },
			},
		],
		...patch,
	} as Partial<CaseOperation>);
}

describe("a form whose blocks a device and HQ's server apply in opposite orders", () => {
	it("admits a block that only links a case ahead of a later update of it that sets the same link, and names it not yet", async () => {
		const doc = survey([
			rootLink(LINK, "root_link", "visit-a"),
			rootLink(UPDATE, "root_change", "visit-b", {
				writes: [{ property: "note", value: term(literal("Seen")) }],
			}),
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

	// A change ahead of a create whose case id may name an existing case is
	// the walked shape: the device keeps the create's result and HQ's server
	// the earlier change's, on Android and in Web Apps
	// (`proof/editors/test_remaining_save_to_case.py::
	// test_guarded_retype_after_an_earlier_change`, `existing-keyed-*`) and in
	// Core (`test_case_name_written_before_a_repeat_create_depends_on_native_order`).
	it("names nothing here for a root rename ahead of a keyed create of the same case", async () => {
		const doc = survey([
			rootUpdate({ rename: term(literal("Root name")) }),
			keyedRepeatCreate,
		]);
		expect(
			caseEffectOrderDifferences(doc, FORM).map(({ kind }) => kind),
		).toEqual(["after-sync"]);
		expect(validateCaseOperations(doc, FORM, MODULE)).toEqual([]);
		const outcome = await readBack(doc);
		const entries =
			outcome.kind === "read"
				? [...outcome.claims.records()].map((one) => one.entry)
				: outcome.findings.map((one) => one.code);
		expect(entries).not.toContain(OPPOSITE);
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

	// A fresh create at the form's root makes one case that every row of a
	// repeat reaches, so a link-only change in one row stands ahead of the
	// next row's update that sets the same link: the device keeps the later
	// row's link until sync, HQ the earlier row's after it. The gate holds it
	// as written (the 2026-12-08 ruling); no walk shows both results yet, so
	// the reading names it not yet, as it does the same pair inside one row.
	it("names the same pair across rows of a repeat over a root create not yet", async () => {
		const ROOT_CREATE = testUuid("after-sync-root-create") as Uuid;
		const ROW_UPDATE = testUuid("after-sync-row-update") as Uuid;
		const ROW_LINK = testUuid("after-sync-row-link") as Uuid;
		const link = {
			identifier: "parent",
			targetType: "visit",
			target: { kind: "expression", expr: term(formField(MEMBER_NAME)) },
			relationship: "child",
		} as const;
		const doc = survey([
			{
				uuid: ROOT_CREATE,
				id: "household",
				action: "create",
				caseType: "visit",
				target: { kind: "new" },
				name: term(literal("Household")),
			} as CaseOperation,
			{
				uuid: ROW_UPDATE,
				id: "member_note",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: ROOT_CREATE },
				writes: [{ property: "note", value: term(formField(MEMBER_NAME)) }],
				links: [link],
			} as CaseOperation,
			{
				uuid: ROW_LINK,
				id: "member_link",
				action: "update",
				caseType: "visit",
				forEach: { repeat: MEMBERS },
				target: { kind: "op", opUuid: ROOT_CREATE },
				condition: eq(term(formField(MEMBER_NAME)), literal("Ana")),
				links: [link],
			} as CaseOperation,
		]);
		expect(
			caseEffectOrderDifferences(doc, FORM)
				.filter(({ acrossRows }) => acrossRows)
				.map(({ kind, earlier, later }) => ({ kind, earlier, later })),
		).toEqual([{ kind: "after-sync", earlier: ROW_LINK, later: ROW_UPDATE }]);
		expect(validateCaseOperations(doc, FORM, MODULE)).toEqual([]);
		const outcome = await readBack(doc);
		if (outcome.kind === "read")
			throw new Error("The reading held a form no walk shows.");
		expect(outcome.findings.map((one) => one.code)).toContain(OPPOSITE);
	});
});
