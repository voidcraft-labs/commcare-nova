/**
 * Contract: on a menu whose forms read its Search, a calculated column over the Search's answers
 * has one shape in the document, its search-only result calculation, whichever editor writes it
 * (`searchAnswerColumnAsResultCalculation`, held by the module reducer). Its ordinary calculation
 * prints the same wire there, so a document already holding that shape still commits and
 * exports byte for byte as the canonical one.
 *
 * The failures it catches: an edit that stores the ordinary calculation beside the reader's
 * search-only one (two shapes of one meaning); a rewrite of a column the search-only calculation
 * cannot hold, which the gate would then refuse; and the two shapes printing different bytes,
 * which would make them two meanings.
 */
import { describe, expect, it } from "vitest";
import { compileCczParts } from "@/lib/commcare/compileParts";
import { expandDoc } from "@/lib/commcare/expander";
import { columnContentSnapshot } from "@/lib/doc/caseListColumnMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	type Column,
	calculatedColumn,
	type Uuid,
} from "@/lib/domain";
import { input, literal, term } from "@/lib/domain/expression";
import { inlineSearchReads } from "@/proof/targeted/documents/inlineSearchReads";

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
