/**
 * An advanced load's `case_properties` key written through an index
 * (`parent/remark`).
 *
 * Contract: HQ's build writes such a key of a load into a block of the case
 * its index steps reach from the load's own case (`xform.py::
 * XForm._add_case_updates`, one `index/<segment>` a step,
 * `get_case_parent_id_xpath`), and HQ's page offers it on every load not
 * chosen under another (`advanced/case_properties.js`). On the form's own
 * load with no `case_index`, steps each `parent` or `host` are the own case's
 * write through `via`, which Nova's emitter prints back as the same key
 * (`casePlacementPlan.ts::planFormCaseWire`'s update map): the reading holds
 * it with no finding, into a document the commit gate admits. The first
 * manually chosen case may also write through a declared parent or host.
 * An ordinary linked write can use the restored index even when the app
 * does not declare its destination type. A key HQ's
 * server stores apart (`location_id`) is the case above's write as any other
 * key is, and its `name` and `owner_id` are writes of the case above's
 * `case_name` and `owner_id` (`update-key-name-or-owner-id-through-an-index-
 * segment`), which Nova's export writes back as the same keys.
 *
 * The plausible failures: Nova's own export of a write through the own case's
 * parent read as `unrecognized` (what the reader did before), or such a key
 * on another load read as the own case's write.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation } from "@/lib/domain";
import {
	advancedFixture,
	OP,
	read,
} from "../../../__tests__/advancedPlacementFixture";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

/** A follow-up of visits, chosen on their own, that writes its visit's
 *  household's remark through the visit's parent link. */
function throughParent(): BlueprintDoc {
	return advancedFixture({
		formType: "followup",
		menu: "visits",
		operations: (): CaseOperation[] => [
			{
				uuid: OP("own"),
				id: "visit",
				action: "own",
				writes: [
					{
						property: "remark",
						value: read("name"),
						via: [{ identifier: "parent", throughCaseType: "household" }],
					},
				],
			},
		],
	}).doc;
}

/** A follow-up of members, chosen under their household: two loads, the
 *  household's first and with no `case_index`. */
function memberFollowup(): BlueprintDoc {
	return advancedFixture({
		formType: "followup",
		menu: "members",
		operations: (): CaseOperation[] => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "age", value: read("age") }],
			},
		],
	}).doc;
}

type Load = Record<string, unknown> & {
	case_properties: Record<string, unknown>;
};

/** The stored loads of the form under test. */
function loadsOf(body: Record<string, unknown>): Load[] {
	for (const module of body.modules as { forms: Record<string, unknown>[] }[])
		for (const form of module.forms)
			if (JSON.stringify(form.name).includes("Under test"))
				return (form.actions as { load_update_cases: Load[] })
					.load_update_cases;
	throw new Error("The app holds the form under test.");
}

/** A whole reading of `doc`'s export with `edit` applied to its loads, told
 *  what a re-read is told where `known`. */
async function reading(
	doc: BlueprintDoc,
	edit: (loads: Load[]) => void = () => {},
	known = true,
) {
	const body = exportedBody(doc, {
		modules: (modules) => {
			edit(loadsOf({ modules }));
			return modules;
		},
	});
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			...(known && { held: heldAppOf(doc) }),
		}),
	);
}

/** The own load's one key, renamed to `key`. */
function ownKey(key: string) {
	return (loads: Load[]) => {
		const own = loads[loads.length - 1] as Load;
		const [value] = Object.values(own.case_properties);
		own.case_properties = { [key]: value };
	};
}

describe("a write through the own load's parent link", () => {
	it("reads Nova's own export of it back whole, with no finding, into a document the gate admits", async () => {
		const doc = throughParent();
		// The document is one the gate admits, and its export writes the key HQ's build reads.
		const admitted = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(admitted.ok ? [] : admitted.findings).toEqual([]);
		const [own] = loadsOf(exportedBody(doc));
		expect(Object.keys(own?.case_properties ?? {})).toEqual(["parent/remark"]);

		const outcome = await reading(doc);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const want = READER_CANONICAL_CHOICES.reduce(
			(current, choice) => choice.apply(current),
			doc,
		);
		const operations = (one: BlueprintDoc) =>
			Object.values(one.forms).find((form) => form.name === "Under test")
				?.caseOperations;
		expect(operations(outcome.draft.doc)).toEqual(operations(want));
		const verdict = mutationCommitVerdict(
			outcome.draft.doc,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});

	for (const [key, property] of [
		["parent/name", "case_name"],
		["parent/owner_id", "owner_id"],
	] as const)
		it(`reads \`${key}\` on the own load as the case above's ${property}, and writes it back as the same key`, async () => {
			const outcome = await reading(throughParent(), ownKey(key));
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The export did not read.");
			const doc = outcome.draft.doc;
			const writes = Object.values(doc.forms).find(
				(form) => form.name === "Under test",
			)?.caseOperations?.[0]?.writes;
			expect(writes?.map((write) => [write.property, write.via])).toEqual([
				[property, [{ identifier: "parent", throughCaseType: "household" }]],
			]);
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const [own] = loadsOf(exportedBody(doc)).slice(-1);
			expect(Object.keys(own?.case_properties ?? {})).toEqual([key]);
		});

	// The pinned Core and HQ witness in test_first_advanced_parent_write.py
	// reaches the actual restored row, including through a user-named link.
	for (const identifier of ["parent", "user", "home"])
		it(`keeps ${identifier} as a restored link on the own load`, async () => {
			const key = `${identifier}/remark`;
			const outcome = await reading(throughParent(), ownKey(key), false);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read") throw new Error(JSON.stringify(outcome));
			const doc = outcome.draft.doc;
			const form = Object.values(doc.forms).find(
				(one) => one.name === "Under test",
			);
			expect(form?.caseOperations?.flatMap((op) => op.writes ?? [])).toEqual([
				expect.objectContaining({
					property: "remark",
					fromLinkedRecord: true,
					via: [{ identifier }],
				}),
			]);
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const [own] = loadsOf(exportedBody(doc)).slice(-1);
			expect(Object.keys(own?.case_properties ?? {})).toEqual([key]);
		});

	it("reads `parent/location_id` on the own load as the case above's location", async () => {
		const outcome = await reading(
			throughParent(),
			ownKey("parent/location_id"),
		);
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The export did not read.");
		const writes = Object.values(outcome.draft.doc.forms).find(
			(form) => form.name === "Under test",
		)?.caseOperations?.[0]?.writes;
		expect(writes?.map((write) => [write.property, write.via])).toEqual([
			["location_id", [{ identifier: "parent", throughCaseType: "household" }]],
		]);
	});

	it("keeps a direct user index from the first selected record to the declared ordinary case", async () => {
		const base = memberFollowup();
		const source = produce(base, (draft) => {
			draft.caseTypes = [
				...(base.caseTypes ?? []).map((type) =>
					type.name === "household"
						? {
								...type,
								relations: [
									{
										identifier: "user",
										targetType: "district",
										relationship: "child" as const,
									},
								],
							}
						: type,
				),
				{ name: "district", properties: [] },
			];
		});
		const outcome = await reading(source, (loads) => {
			const own = loads.at(-1) as Load;
			const first = loads[0] as Load;
			const [value] = Object.values(own.case_properties);
			first.case_properties = { "user/remark": value };
		});
		if (outcome.kind !== "read")
			throw new Error("The linked update did not read.");
		const doc = outcome.draft.doc;
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		expect(loadsOf(exportedBody(doc))[0]?.case_properties).toHaveProperty(
			"user/remark",
		);
	});

	// The worker's own record is no authorable type: a `user` link the app
	// types as one reaches it by the restored link, and the submission
	// applies the worker record's key rules there.
	it("follows a direct user index from the first selected record to the worker's own record", async () => {
		const base = memberFollowup();
		const source = produce(base, (draft) => {
			draft.caseTypes = (base.caseTypes ?? []).map((type) =>
				type.name === "household"
					? {
							...type,
							relations: [
								{
									identifier: "user",
									targetType: "commcare-user",
									relationship: "child" as const,
								},
							],
						}
					: type,
			);
		});
		const outcome = await reading(source, (loads) => {
			const own = loads.at(-1) as Load;
			const first = loads[0] as Load;
			const [value] = Object.values(own.case_properties);
			first.case_properties = { "user/remark": value };
		});
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The linked update did not read.");
		const doc = outcome.draft.doc;
		expect(
			Object.values(doc.forms)
				.flatMap((form) => form.caseOperations ?? [])
				.flatMap((operation) => operation.writes ?? []),
		).toContainEqual(
			expect.objectContaining({
				property: "remark",
				fromLinkedRecord: true,
				via: [{ identifier: "user" }],
			}),
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		expect(loadsOf(exportedBody(doc))[0]?.case_properties).toHaveProperty(
			"user/remark",
		);
	});

	it.each(["user", "parent"])(
		"preserves the literal %s link on the first manually chosen case",
		async (identifier) => {
			// The household's load, first of the chain, chosen with no `case_index`.
			const outcome = await reading(memberFollowup(), (loads) => {
				const own = loads[loads.length - 1] as Load;
				const household = loads[0] as Load;
				const [value] = Object.values(own.case_properties);
				household.case_properties = { [`${identifier}/remark`]: value };
			});
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error("The first load did not read.");
			const doc = outcome.draft.doc;
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			expect(
				Object.keys(loadsOf(exportedBody(doc))[0]?.case_properties ?? {}),
			).toContain(`${identifier}/remark`);
		},
	);
});
