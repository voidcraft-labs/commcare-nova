import { sql } from "kysely";
import type { DetailTabRowSource } from "@/lib/domain/detailTabSchema";
import {
	type Expression,
	restoredCasePosition,
} from "@/lib/domain/expression/types";
import {
	compileRestoredCaseCollection,
	type ExpressionCompileContext,
} from "./compileExpression";
import { caseIndicesTable } from "./compileRelationPath";
import { caseTypeAt } from "./restoredCaseText";

type CaseCollection = Extract<Expression, { kind: "cases" }>;
type ChildCases = Extract<DetailTabRowSource, { kind: "children" }>;

/** Details keeps its open case as the outer row. A child tab's `parent`
 * is the actual direct index named `parent`, including when another link
 * points to the same case. The instance supplying the detail determines
 * which candidate rows are visible to the worker. */
export function compileDetailCaseCollection(
	source: CaseCollection | ChildCases,
	context: ExpressionCompileContext,
	resultIds: readonly string[] | undefined,
) {
	if (source.kind === "cases") {
		const readsResults = source.source === "search-results";
		const collectionContext: ExpressionCompileContext = readsResults
			? { ...context, reading: "results" }
			: {
					...context,
					reading: "casedb",
					restrictToRestoreScope:
						context.restrictWorkerToRestore ?? context.restrictToRestoreScope,
				};
		const selection = compileRestoredCaseCollection(source, collectionContext);
		const { rowAlias } = selection;
		const id = sql.ref(`${rowAlias}.case_id`);
		let query = selection.query;
		if (readsResults && !source.includeRelatedSearchRows) {
			query = query.where(
				sql<boolean>`coalesce(${sql.ref(`${rowAlias}.properties`)} ->> 'commcare_is_related_case', '') = ''`,
			);
		}
		const position = restoredCasePosition(source);
		if (position !== undefined) {
			let positioned = query.select(sql<string>`${id}`.as("positioned_id"));
			if (readsResults && resultIds !== undefined)
				positioned = positioned.orderBy(
					sql`array_position(${resultIds}::text[], ${id})`,
					"asc",
				);
			else
				positioned = positioned
					.orderBy(sql.ref(`${rowAlias}.opened_on`), "asc")
					.orderBy(id, "asc");
			query = query.where(
				sql<boolean>`${id} = (${positioned.offset(position - 1).limit(1)})`,
			);
		}
		return { ...selection, query };
	}

	const selection = compileRestoredCaseCollection(
		{
			kind: "cases",
			source: context.reading === "results" ? "search-results" : "casedb",
			where: [],
		},
		context,
	);
	const { rowAlias } = selection;
	const rowContext = {
		...selection.rowContext,
		currentCaseType: source.caseType,
	};
	const link = context.db
		.selectFrom(caseIndicesTable(rowContext, "detail_parent"))
		.select("detail_parent.ancestor_id")
		.where("detail_parent.case_id", "=", sql.ref<string>(`${rowAlias}.case_id`))
		.where(
			"detail_parent.ancestor_id",
			"=",
			sql.ref<string>(`${context.anchorAlias}.case_id`),
		)
		.where("detail_parent.identifier", "=", "parent")
		.where("detail_parent.depth", "=", 1);
	let query = selection.query
		.where(caseTypeAt(rowAlias, rowContext.reading), "=", source.caseType)
		.where(
			sql<boolean>`coalesce(${sql.ref(`${rowAlias}.status`)}, 'open') = 'open'`,
		)
		.where(sql<boolean>`exists (${link})`);
	if (source.condition !== undefined) {
		if (!rowContext.compilePredicate)
			throw new Error("A child tab's filter needs a predicate compiler.");
		query = query.where(
			sql<boolean>`${rowContext.compilePredicate(source.condition, rowContext)}`,
		);
	}
	return { query, rowAlias, rowContext };
}
