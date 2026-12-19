/**
 * Contract: on a menu whose forms read its Search, a calculated column over the Search's answers
 * alone has one stored shape, a function of the menu, whichever editor writes it and in either
 * direction (`canonicalSearchAnswerColumn`, settled by the module reducer): its search-only
 * result calculation where that can run, its ordinary calculation where a sort, a tile or a case
 * list menu item keeps it from running. The two print the same wire there, so a document already
 * holding the ordinary shape still commits and exports byte for byte as the canonical one, and
 * choosing the search-only shape never takes away a sort, tile or menu item the ordinary column
 * accepted.
 *
 * The failures it catches: an edit that stores the ordinary calculation beside the reader's
 * search-only one (two shapes of one meaning); a sort, tile or menu item refused on a column the
 * search-only shape took over, where its ordinary column was admitted; a shape that depends on
 * how the writes were batched, or that undo does not restore; a reference index left on the
 * other shape; a search-only formula over the results, which has no ordinary twin, admitted
 * where it cannot run; and the two shapes printing different bytes, which would make them two
 * meanings.
 */
import { describe, expect, it } from "vitest";
import { compileCczParts } from "@/lib/commcare/compileParts";
import { expandDoc } from "@/lib/commcare/expander";
import { moduleCaseListOrderPlan } from "@/lib/commcare/suite/case-list/orderPlanOptions";
import { columnContentSnapshot } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	type Column,
	calculatedColumn,
	tileCell,
	type Uuid,
} from "@/lib/domain";
import {
	concat,
	count,
	type Expression,
	input,
	literal,
	term,
} from "@/lib/domain/expression";
import { inlineSearchReads } from "@/proof/targeted/documents/inlineSearchReads";
import { takeHistoryStep } from "./takeHistoryStep";

const NEW_COLUMN = "6d0f7c1e-4a8b-4c2d-9e3f-5a6b7c8d9e0f" as Uuid;

function fixture() {
	const doc = hydratePersistedBlueprint(
		blueprintDocSchema.parse(inlineSearchReads().doc),
	);
	const moduleUuid = doc.moduleOrder[0] as Uuid;
	const config = doc.modules[moduleUuid]?.caseListConfig;
	const column = config?.columns.find(
		(one) => one.kind === "calculated" && one.searchResultCalculation,
	);
	const answer = config?.searchInputs[0]?.uuid;
	if (column?.kind !== "calculated" || answer === undefined)
		throw new Error("The inline Search document lost its answer column.");
	return { doc, moduleUuid, column, answer };
}

function columnsAfter(doc: BlueprintDoc, mutations: Mutation[]) {
	const verdict = mutationCommitVerdict(
		doc,
		mutations,
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
	const moduleUuid = doc.moduleOrder[0] as Uuid;
	return verdict.nextDoc.modules[moduleUuid]?.caseListConfig?.columns ?? [];
}

/** The document with `uuid`'s column written as its ordinary calculation, as no edit stores it. */
function withOrdinary(doc: BlueprintDoc, uuid: Uuid, expression: Column) {
	const next = structuredClone(doc);
	const config = next.modules[next.moduleOrder[0] as Uuid]?.caseListConfig;
	if (!config) throw new Error("The inline Search document lost its list.");
	config.columns = config.columns.map((one) =>
		one.uuid === uuid ? expression : one,
	);
	return hydratePersistedBlueprint(next);
}

describe("a column over the Search answers of a menu whose forms read its Search", () => {
	it("is stored as its search-only calculation when an edit adds or rewrites it", () => {
		const { doc, moduleUuid, column, answer } = fixture();
		const ordinary = calculatedColumn(
			NEW_COLUMN,
			"Name searched",
			term(input(answer)),
		);
		const added = columnsAfter(doc, [
			{
				kind: "addColumn",
				moduleUuid,
				column: ordinary,
				afterInList: null,
				afterInDetail: null,
			},
		]).find((one) => one.uuid === NEW_COLUMN);
		expect(added).toEqual({
			...ordinary,
			expression: term(literal("")),
			searchResultCalculation: {
				expression: term(input(answer)),
				searchOnly: true,
			},
		});
		const rewritten = columnsAfter(doc, [
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: column.uuid,
				column: columnContentSnapshot(
					calculatedColumn(column.uuid, column.header, term(input(answer))),
				),
			},
		]).find((one) => one.uuid === column.uuid);
		expect(rewritten).toEqual(column);
	});

	it("keeps its ordinary calculation where a search-only one cannot run", () => {
		const { doc, moduleUuid, answer } = fixture();
		const sorted = calculatedColumn(
			NEW_COLUMN,
			"Name searched",
			term(input(answer)),
			{ sort: { direction: "asc", priority: 0 } },
		);
		const added = columnsAfter(doc, [
			{
				kind: "addColumn",
				moduleUuid,
				column: sorted,
				afterInList: null,
				afterInDetail: null,
			},
		]).find((one) => one.uuid === NEW_COLUMN);
		expect(added).toEqual(sorted);
	});

	it("prints the same wire from a document holding its ordinary calculation", () => {
		const { doc, column, answer } = fixture();
		const ordinary = withOrdinary(
			doc,
			column.uuid,
			calculatedColumn(column.uuid, column.header, term(input(answer))),
		);
		// A stored document holding the ordinary calculation is still a valid one.
		expect(
			mutationCommitVerdict(ordinary, [], LOOKUP_CONTEXT_UNAVAILABLE).ok,
		).toBe(true);
		const runtimeTarget = {
			server: "production",
			domain: "inline-search-answer",
			appId: doc.appId,
		} as const;
		const wire = (one: BlueprintDoc) => {
			const application = expandDoc(one, { runtimeTarget });
			return {
				application,
				suite: compileCczParts(application, one.appName, one, {
					runtimeTarget,
				}).files["suite.xml"],
			};
		};
		const canonical = wire(doc);
		expect(canonical.suite).toContain(
			"instance(&apos;search-input:results:inline&apos;)/input/field[@name = &apos;patient_name&apos;]",
		);
		expect(wire(ordinary)).toEqual(canonical);
	});
});

const SORT = { direction: "asc", priority: 0 } as const;

/** `mutations` committed to `doc` through the gate: the admitted document, or the refusal. */
function commit(doc: BlueprintDoc, mutations: Mutation[]) {
	return mutationCommitVerdict(doc, mutations, LOOKUP_CONTEXT_UNAVAILABLE);
}

function admitted(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	const verdict = commit(doc, mutations);
	if (!verdict.ok)
		throw new Error(
			verdict.findings.map((finding) => finding.message).join(" "),
		);
	// The reference index follows the shape the module reducer settled.
	return verdict.nextDoc;
}

function columnIn(doc: BlueprintDoc, uuid: Uuid) {
	const moduleUuid = doc.moduleOrder[0] as Uuid;
	return doc.modules[moduleUuid]?.caseListConfig?.columns.find(
		(one) => one.uuid === uuid,
	);
}

/** The ordinary calculation of a search-only column: the same formula, run on every route. */
function ordinaryOf(column: Extract<Column, { kind: "calculated" }>) {
	const { searchResultCalculation, ...rest } = column;
	if (searchResultCalculation === undefined)
		throw new Error("The column holds no search-only calculation.");
	return { ...rest, expression: searchResultCalculation.expression };
}

describe("the stored shape of a column over the Search answers follows its menu both ways", () => {
	it("admits a sort on the search-only column as its ordinary one, and takes the shape back without it", () => {
		const { doc, moduleUuid, column } = fixture();
		const sorted = admitted(doc, [
			{ kind: "updateColumn", moduleUuid, uuid: column.uuid, sortPatch: SORT },
		]);
		expect(columnIn(sorted, column.uuid)).toEqual({
			...ordinaryOf(column),
			sort: SORT,
		});
		const unsorted = admitted(sorted, [
			{ kind: "updateColumn", moduleUuid, uuid: column.uuid, sortPatch: null },
		]);
		expect(columnIn(unsorted, column.uuid)).toEqual(column);
	});

	it("keeps a sorted column ordinary when an edit writes its calculation as search-only", () => {
		const { doc, moduleUuid, column, answer } = fixture();
		const sorted = admitted(doc, [
			{ kind: "updateColumn", moduleUuid, uuid: column.uuid, sortPatch: SORT },
		]);
		const formula = concat(term(literal("Searched: ")), term(input(answer)));
		const rewritten = admitted(sorted, [
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: column.uuid,
				column: columnContentSnapshot({
					...column,
					searchResultCalculation: { expression: formula, searchOnly: true },
				}),
			},
		]);
		expect(columnIn(rewritten, column.uuid)).toEqual({
			...ordinaryOf(column),
			expression: formula,
			sort: SORT,
		});
	});

	it("admits a list tile over the search-only column as its ordinary one, and takes the shape back without it", () => {
		const { doc, moduleUuid, column } = fixture();
		const columns = doc.modules[moduleUuid]?.caseListConfig?.columns ?? [];
		const cells = columns.map((one, index) => ({
			uuid: one.uuid,
			cell: tileCell(index * 6, 0, 6, 1),
		}));
		const tiled = admitted(doc, [
			{ kind: "setCaseListMeta", uuid: moduleUuid, patch: { tile: {} } },
			...cells.map(
				({ uuid, cell }): Mutation => ({
					kind: "updateColumn",
					moduleUuid,
					uuid,
					tilePatch: cell,
				}),
			),
		]);
		const cell = cells.find((one) => one.uuid === column.uuid)?.cell;
		expect(columnIn(tiled, column.uuid)).toEqual({
			...ordinaryOf(column),
			tile: cell,
		});
		const untiled = admitted(tiled, [
			{ kind: "setCaseListMeta", uuid: moduleUuid, patch: { tile: null } },
		]);
		// Its cell stays, unused while the list is no tile.
		expect(columnIn(untiled, column.uuid)).toEqual({ ...column, tile: cell });
	});

	it("admits a case list menu item beside the search-only column as its ordinary one, and takes the shape back without it", () => {
		const { doc, moduleUuid, column } = fixture();
		const listed = admitted(doc, [
			{
				kind: "setCaseListMenuItem",
				uuid: moduleUuid,
				item: { label: "All patients" },
			},
		]);
		expect(columnIn(listed, column.uuid)).toEqual(ordinaryOf(column));
		const unlisted = admitted(listed, [
			{ kind: "setCaseListMenuItem", uuid: moduleUuid, item: null },
		]);
		expect(columnIn(unlisted, column.uuid)).toEqual(column);
	});

	it("settles a batch to the shape the same writes reach one commit at a time", () => {
		const { doc, moduleUuid, column, answer } = fixture();
		const formula = concat(term(literal("Searched: ")), term(input(answer)));
		const sort: Mutation = {
			kind: "updateColumn",
			moduleUuid,
			uuid: column.uuid,
			sortPatch: SORT,
		};
		const edit: Mutation = {
			kind: "updateColumn",
			moduleUuid,
			uuid: column.uuid,
			column: columnContentSnapshot({
				...column,
				searchResultCalculation: { expression: formula, searchOnly: true },
			}),
		};
		const unsort: Mutation = { ...sort, sortPatch: null };
		for (const writes of [
			[sort, edit],
			[edit, sort],
			[sort, edit, unsort],
			[edit, sort, unsort],
		]) {
			const batched = admitted(doc, writes);
			const sequenced = writes.reduce(
				(one, write) => admitted(one, [write]),
				doc,
			);
			expect(columnIn(batched, column.uuid)).toEqual(
				columnIn(sequenced, column.uuid),
			);
		}
		expect(columnIn(admitted(doc, [edit, sort, unsort]), column.uuid)).toEqual({
			...column,
			searchResultCalculation: { expression: formula, searchOnly: true },
		});
	});

	it("keeps each sorted copy on its own header through storage, a heading edit and a direction change", () => {
		const { doc, moduleUuid, column } = fixture();
		const sorted = admitted(doc, [
			{ kind: "updateColumn", moduleUuid, uuid: column.uuid, sortPatch: SORT },
		]);
		const copy = {
			...structuredClone(ordinaryOf(column)),
			header: "Other search",
			uuid: NEW_COLUMN,
			sort: { direction: "asc", priority: 1 } as const,
		};
		const add = {
			kind: "addColumn",
			moduleUuid,
			column: copy,
			afterInList: column.uuid,
			afterInDetail: column.uuid,
		} as const;
		// A new duplicate does not gain an independent key by accident.
		const duplicate = commit(sorted, [add]);
		expect(
			duplicate.ok ? [] : duplicate.findings.map((finding) => finding.code),
		).toContain("CASE_LIST_SORT_PROPERTY_AMBIGUOUS");
		const imported = { ...copy, separateSortGroup: 1 };
		const adopted = admitted(sorted, [{ ...add, column: imported }]);
		const store = createBlueprintDocStore();
		store.getState().load(blueprintDocSchema.parse(toPersistableDoc(adopted)));
		const edits = commit(store.getState().doc, [
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: copy.uuid,
				column: columnContentSnapshot({ ...imported, header: "Search again" }),
			},
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: copy.uuid,
				sortPatch: { direction: "desc", priority: 1 },
			},
		]);
		if (!edits.ok) throw new Error(JSON.stringify(edits.findings));
		store.getState().applyMany(edits.mutations);
		const edited = store.getState().doc;
		expect(columnIn(edited, copy.uuid)).toEqual({
			...imported,
			header: "Search again",
			sort: { direction: "desc", priority: 1 },
		});
		const plan = moduleCaseListOrderPlan(
			edited.modules[moduleUuid],
			edited,
			true,
		);
		expect(plan.authored.map(({ landsOn }) => landsOn)).toEqual([1, 2]);
	});

	it("comes back exactly with undo and goes again with redo", () => {
		const { doc, moduleUuid, column } = fixture();
		const store = createBlueprintDocStore();
		store.getState().load(toPersistableDoc(doc));
		store.getState().startTracking();
		const current = () => store.getState().doc;
		const verdict = commit(current(), [
			{ kind: "updateColumn", moduleUuid, uuid: column.uuid, sortPatch: SORT },
		]);
		if (!verdict.ok) throw new Error("The sort was refused.");
		store.getState().applyMany(verdict.mutations);
		const sorted = { ...ordinaryOf(column), sort: SORT };
		expect(columnIn(current(), column.uuid)).toEqual(sorted);
		takeHistoryStep(store, "undo");
		expect(columnIn(current(), column.uuid)).toEqual(column);
		takeHistoryStep(store, "redo");
		expect(columnIn(current(), column.uuid)).toEqual(sorted);
	});

	it("sorts a formula over the returned cases without moving it to the ordinary slot", () => {
		const { doc, moduleUuid, answer } = fixture();
		const results: Expression = count({
			kind: "cases",
			source: "search-results",
			where: [],
		});
		const searchOnly = {
			...calculatedColumn(NEW_COLUMN, "Found for", term(literal(""))),
			searchResultCalculation: {
				expression: concat(term(input(answer)), term(literal(": ")), results),
				searchOnly: true as const,
			},
		};
		const added = admitted(doc, [
			{
				kind: "addColumn",
				moduleUuid,
				column: searchOnly,
				afterInList: null,
				afterInDetail: null,
			},
		]);
		expect(columnIn(added, NEW_COLUMN)).toEqual(searchOnly);
		const sorted = admitted(added, [
			{ kind: "updateColumn", moduleUuid, uuid: NEW_COLUMN, sortPatch: SORT },
		]);
		expect(columnIn(sorted, NEW_COLUMN)).toEqual({ ...searchOnly, sort: SORT });
	});
});
