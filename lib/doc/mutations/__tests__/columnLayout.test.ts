import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { assertAdmittedDoc } from "@/lib/doc/__tests__/admittedDoc";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch, PendingReduction } from "@/lib/doc/mutations";
import type { Mutation } from "@/lib/doc/types";
import { plainColumn, proseText, tileCell } from "@/lib/domain";
import { eq } from "@/lib/domain/expression";

it("keeps work proportional when hidden tile fields return to rows", () => {
	const name = plainColumn(testUuid("client-name"), "case_name", "Name", {
		tile: tileCell(0, 0, 12, 1),
	});
	const visit = plainColumn(testUuid("visit-name"), "case_name", "Visit", {
		visibleInList: false,
		notOnList: true,
	});
	const field = "aΩprobe";
	const hidden = Array.from({ length: 64 }, (_, i) =>
		plainColumn(testUuid(`area-${i}`), field, `Area ${i}`, {
			visibleInList: false,
			visibleInDetail: false,
		}),
	);
	const tile = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [
					{
						name: field,
						label: proseText("Area"),
						data_type: "single_select",
						options: [{ value: "north", label: proseText("North") }],
					},
				],
			},
			{ name: "visit", parent_type: "patient", properties: [] },
		],
		modules: [
			{
				name: "Clients",
				caseType: "patient",
				caseListMenuItem: {},
				caseListConfig: {
					columns: [name, visit, ...hidden],
					searchInputs: [],
					tile: {},
					detailTabs: [
						{
							uuid: testUuid("summary"),
							title: "Summary",
							startColumnUuid: name.uuid,
						},
						{
							uuid: testUuid("visits"),
							title: "Visits",
							startColumnUuid: visit.uuid,
							rowSource: {
								kind: "records",
								rows: {
									kind: "cases",
									source: "casedb",
									where: [
										eq(
											{ kind: "case-row-type" },
											{ kind: "case-type", caseType: "visit" },
										),
									],
								},
							},
						},
					],
				},
			},
		],
	});
	const moduleUuid = tile.moduleOrder[0];
	let visits = 0;
	const doc = editDoc(tile, (draft) => {
		const config = draft.modules[moduleUuid].caseListConfig;
		if (!config) throw new Error("Missing tile");
		// A scan for any changed field must cross this untouched field.
		config.columns[0] = {
			...name,
			get uuid() {
				visits++;
				return name.uuid;
			},
		};
	});
	assertAdmittedDoc(doc);
	// A property name only a visible expression can carry stays out of
	// List search. Its hidden position moves back to the selected case.
	const changes = hidden.map<Mutation>(({ uuid }) => ({
		kind: "updateColumn",
		moduleUuid,
		uuid,
		visibilityPatch: { surface: "list", visible: false, notOnList: true },
	}));
	let after = name.uuid;
	for (const { uuid } of hidden) {
		changes.push({
			kind: "moveColumn",
			moduleUuid,
			surface: "detail",
			uuid,
			after,
		});
		after = uuid;
	}
	changes.push({
		kind: "setCaseListMeta",
		uuid: moduleUuid,
		patch: { tile: null },
	});

	visits = 0;
	const replay = appliedBatch(doc, changes);
	expect(visits).toBeGreaterThan(0);
	expect(visits).toBeLessThan(hidden.length);
	expect(replay.results).toEqual(changes.map(() => undefined));
	const rows = replay.doc.modules[moduleUuid].caseListConfig;
	expect(rows?.detailColumnOrder).toEqual([
		name.uuid,
		...hidden.map((c) => c.uuid),
		visit.uuid,
	]);
	expect(rows?.listColumnOrder).toEqual(
		tile.modules[moduleUuid].caseListConfig?.listColumnOrder,
	);
	expect(rows?.columns.slice(2).every((c) => c.notOnList)).toBe(true);
	const result = mutationCommitVerdict(
		doc,
		changes,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!result.ok) throw new Error(JSON.stringify(result.findings));
	expect(toPersistableDoc(result.nextDoc)).toEqual(
		toPersistableDoc(replay.doc),
	);

	for (const n of [hidden.length / 2, hidden.length * 1.5]) {
		const prefix = PendingReduction.start(doc, changes.slice(0, n));
		expect(toPersistableDoc(prefix.append(changes).close().doc)).toEqual(
			toPersistableDoc(replay.doc),
		);
	}
	const undo = diffDocsToMutations(replay.doc, doc);
	const restored = mutationCommitVerdict(
		replay.doc,
		undo,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!restored.ok) throw new Error(JSON.stringify(restored.findings));
	expect(toPersistableDoc(restored.nextDoc)).toEqual(toPersistableDoc(doc));
});
