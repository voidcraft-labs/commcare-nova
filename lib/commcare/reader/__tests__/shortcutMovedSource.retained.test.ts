import { readFileSync } from "node:fs";
import { produce } from "immer";
import { expect, it } from "vitest";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { workerModuleOrder } from "@/lib/domain";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";

it("retains both HQ menu sequences and edits only the affected placement", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/shortcut-moved-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const result = await readForLane({ ...source, claims: "counts" });
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const doc = result.doc;
	const [patients, followups, shortcut, visits] = workerModuleOrder(doc);
	expect(
		[patients, followups, shortcut, visits].map((id) => doc.modules[id]?.name),
	).toEqual(["Patients", "Follow-ups", "Follow-up shortcut", "Visits due"]);
	expect(doc.moduleOrder).toEqual([patients, shortcut, visits, followups]);
	expect(doc.modules[shortcut]).toMatchObject({
		parentModuleUuid: patients,
		formsFromMenu: { menuUuid: followups },
	});
	expect(doc.modules[followups]?.parentModuleUuid).toBe(visits);
	const label = mutationCommitVerdict(
		doc,
		[{ kind: "renameModule", uuid: followups, newId: "Scheduled follow-ups" }],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!label.ok) throw new Error(JSON.stringify(label.findings));
	expect(workerModuleOrder(label.nextDoc)).toEqual([
		patients,
		followups,
		shortcut,
		visits,
	]);
	const moved = mutationCommitVerdict(
		doc,
		[
			{
				kind: "moveModule",
				uuid: followups,
				parentModuleUuid: patients,
				after: shortcut,
			},
		],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!moved.ok) throw new Error(JSON.stringify(moved.findings));
	expect(workerModuleOrder(moved.nextDoc)).toEqual([
		patients,
		shortcut,
		followups,
		visits,
	]);
	expect(moved.nextDoc.appSettings.retainedMenuOrder).toBeUndefined();
	const restored = mutationCommitVerdict(
		moved.nextDoc,
		diffDocsToMutations(moved.nextDoc, doc),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(restored.nextDoc).toEqual(doc);
});

it("replays an HQ parent move without moving another menu in the saved sequence", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/shortcut-moved-source.json",
			"utf8",
		),
	) as LaneReadInput;
	const result = await readForLane({ ...source, claims: "counts" });
	if (result.kind !== "read") throw new Error(JSON.stringify(result));
	const [patients, followups, shortcut, visits] = workerModuleOrder(result.doc);
	const before = produce(result.doc, (draft) => {
		draft.appSettings.retainedMenuOrder = [
			patients,
			followups,
			visits,
			shortcut,
		];
	});
	const after = produce(before, (draft) => {
		draft.modules[followups].parentModuleUuid = patients;
		draft.moduleOrder = [patients, followups, shortcut, visits];
	});

	const reviewed = mutationCommitVerdict(
		before,
		diffDocsToMutations(before, after),
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!reviewed.ok) throw new Error(JSON.stringify(reviewed.findings));
	expect(reviewed.nextDoc.moduleOrder).toEqual(after.moduleOrder);
	expect(workerModuleOrder(reviewed.nextDoc)).toEqual(workerModuleOrder(after));
});
