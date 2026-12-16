/**
 * What a lane reading of the app CommCare HQ's editor made for
 * `proof/editors/test_save_to_case_worker_condition.py::
 * test_repeated_save_to_case_and_advanced_worker_load_update_one_profile`
 * (`managed`) gives: an Advanced worker load whose own update writes the
 * worker's record after a repeat's Save to Case updates of it.
 *
 * Contract: that exhibit runs on CommCare Core against a device case
 * database and through HQ's server case processing, and both keep the
 * Advanced load's value, so the reading holds the form whole, both updates
 * as written (`reader/caseManagement/index.ts::
 * walkedBesideAdvancedWorkerLoad`), and the proof test republishes what it
 * reads. The hold is exactly as wide as the exhibit: one Advanced load and
 * one Save to Case block in a repeat no other repeat holds, every write saved
 * on every run. Each shape beside it the exhibit does not walk reads not yet
 * held under the Advanced entry, from Nova's own export of the reading with
 * that one thing changed. (A condition on the load's own write is no such
 * shape: Nova writes that load as a Save to Case block, which HQ's Advanced
 * actions cannot condition.) The plausible failures: the reading names the
 * walked shape not yet held or drops one of the two updates, or the hold
 * takes a shape no exhibit walks.
 */

import { readFileSync } from "node:fs";
import { current, type Draft, produce } from "immer";
import { beforeAll, describe, expect, it } from "vitest";
import {
	exportedBody,
	inputFor,
} from "@/lib/commcare/reader/__tests__/novaExport";
import { readHqApp } from "@/lib/commcare/reader/caseManagement/__tests__/heldReading";
import { heldAppOf } from "@/lib/commcare/reader/held";
import { matchingResolver } from "@/lib/commcare/reader/identity";
import { externalIdentityMap } from "@/lib/commcare/reader/identityMap";
import { DERIVED_WIRE_IDENTITY } from "@/lib/commcare/wireIdentity";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	CaseOperation,
	Uuid,
} from "@/lib/domain";
import { eq, formField, literal, term } from "@/lib/domain/expression";
import { type LaneReadInput, readForLane } from "../laneReading";

const BESIDE_ADVANCED =
	"questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record";

let retained: BlueprintDoc;
beforeAll(async () => {
	const fixture = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/repeat-and-advanced-worker-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const imported = await readForLane(fixture);
	if (imported.kind !== "read") throw Error(JSON.stringify(imported));
	retained = imported.doc;
});

function workerUpdates(doc: BlueprintDoc): CaseOperation[] {
	return Object.values(doc.forms).flatMap((form) =>
		(form.caseOperations ?? []).filter(
			(op) => op.action !== "own" && op.target.kind === "worker-record",
		),
	);
}

it("holds the Advanced worker load's own update beside a repeat's worker updates as written", () => {
	expect(
		workerUpdates(retained).map((op) => ({
			placement: op.placement?.kind,
			inRepeat: op.forEach !== undefined,
			writes: op.writes?.map(({ property }) => property),
		})),
	).toEqual([
		{ placement: "advanced", inRepeat: false, writes: ["visits"] },
		{ placement: "save-to-case", inRepeat: true, writes: ["visits"] },
	]);
});

describe("a shape beside the Advanced worker load the exhibit does not walk", () => {
	/** Nova's export of `doc` read again, with HQ's "only if changed" mode
	 *  applied as a project space with it on applies it. */
	async function reread(doc: BlueprintDoc) {
		return readHqApp(
			await inputFor(exportedBody(doc), {
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
				saveOnlyEditedApplied: true,
			}),
		);
	}
	/** `retained` with `change` applied to the form's worker updates. */
	function changed(
		change: (
			draft: Draft<BlueprintDocShape>,
			form: Uuid,
			ops: CaseOperation[],
		) => void,
	): BlueprintDoc {
		return produce(retained, (draft) => {
			const form = Object.values(draft.forms).find((one) =>
				(one.caseOperations ?? []).some(({ id }) => id === "commcare_user"),
			);
			if (form?.caseOperations === undefined)
				throw Error("The retained reading has no Advanced worker load.");
			change(draft, form.uuid, form.caseOperations);
		});
	}
	const load = (ops: CaseOperation[]) => {
		const op = ops.find(({ id }) => id === "commcare_user");
		if (op === undefined || op.action === "own" || !op.writes?.[0])
			throw Error(
				"The retained reading's Advanced worker load writes nothing.",
			);
		return op.writes[0];
	};
	const block = (ops: CaseOperation[]) => {
		const op = ops.find(({ id }) => id === "worker");
		if (op === undefined || op.action === "own" || !op.writes?.[0])
			throw Error("The retained reading's repeat block writes nothing.");
		return op;
	};
	const notes = (doc: BlueprintDocShape) => {
		const uuid = Object.values(doc.fields).find(
			({ id }) => id === "notes",
		)?.uuid;
		if (uuid === undefined)
			throw Error("The retained notes question is missing.");
		return uuid;
	};

	it("reads Nova's own export of the walked shape whole", async () => {
		const outcome = await reread(retained);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read") throw Error(JSON.stringify(outcome.findings));
		expect(workerUpdates(outcome.draft.doc).map(({ id }) => id)).toEqual([
			"commcare_user",
			"worker",
		]);
	});

	const shapes: readonly (readonly [
		string,
		(draft: Draft<BlueprintDocShape>, form: Uuid, ops: CaseOperation[]) => void,
	])[] = [
		[
			"an Advanced load saved only if changed",
			(_, __, ops) => {
				load(ops).onlyIfChanged = true;
			},
		],
		[
			"a repeat block's write under a condition",
			(draft, _, ops) => {
				const [write] = block(ops).writes ?? [];
				if (write)
					write.condition = eq(term(formField(notes(draft))), literal("Final"));
			},
		],
		[
			"a second repeat block",
			(_, __, ops) => {
				const first = block(ops);
				if (first.placement?.kind !== "save-to-case")
					throw Error("The retained repeat block is not a Save to Case block.");
				ops.push({
					...current(first),
					uuid: "c6f0b4d2-5d4e-4c51-9d0e-3f1a2b7c8d90" as Uuid,
					id: "worker_again",
					placement: {
						...first.placement,
						path: ["nova_operations", "worker_again"],
					},
				} as CaseOperation);
			},
		],
		[
			"a block in a repeat inside the repeat",
			(draft, _, ops) => {
				const first = block(ops);
				const outer = first.forEach?.repeat;
				const outerField =
					outer === undefined ? undefined : draft.fields[outer];
				const note = (draft.fieldOrder[outer ?? ""] ?? [])
					.map((uuid) => draft.fields[uuid])
					.find((field) => field?.id === "note");
				if (outer === undefined || outerField === undefined || !note)
					throw Error("The retained repeat or its note is missing.");
				const inner = "0f6e2b1a-7c3d-4e5f-8a9b-1c2d3e4f5a6b" as Uuid;
				const innerNote = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d" as Uuid;
				draft.fields[inner] = {
					...current(outerField),
					uuid: inner,
					id: "rounds",
				} as never;
				draft.fields[innerNote] = {
					...current(note),
					uuid: innerNote,
					id: "round_note",
				} as never;
				draft.fieldOrder[inner] = [innerNote];
				draft.fieldOrder[outer] = [...(draft.fieldOrder[outer] ?? []), inner];
				first.forEach = { repeat: inner };
				if (first.placement?.kind === "save-to-case")
					first.placement = { ...first.placement, repeat: inner };
			},
		],
	];
	for (const [name, change] of shapes)
		it(`names ${name} not yet held`, async () => {
			const outcome = await reread(changed(change));
			expect(outcome.defects).toEqual([]);
			if (outcome.kind === "read")
				throw Error(
					`The reading held a shape no exhibit walks: ${JSON.stringify(workerUpdates(outcome.draft.doc))}`,
				);
			expect([...new Set(outcome.findings.map(({ code }) => code))]).toEqual([
				BESIDE_ADVANCED,
			]);
		});
});
