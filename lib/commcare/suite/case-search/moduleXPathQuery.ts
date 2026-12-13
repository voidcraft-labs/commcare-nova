/**
 * A module's `_xpath_query` composition as every consumer of the emission
 * reads it: each source typed in its own slot's context
 * (`xpathQuery.ts::composeXPathQueryClauses`), and each case chosen before the
 * module's case list step printed under the id the step holds
 * (`formLinkProjection.ts::caseListStepDatumId`). The local suite, HQ JSON
 * and the project-space check thread the same two pieces themselves; this is
 * the one call for a reader that holds only the document, such as Preview's
 * search-input validation.
 */
import type { BlueprintDoc, CaseListConfig, Uuid } from "@/lib/domain";
import {
	csqlPositionAt,
	csqlPositionKey,
	csqlPositions,
} from "@/lib/domain/expression/csqlPositions";
import {
	type AstMapHooks,
	mapExpressionAst,
} from "@/lib/domain/expression/mapAst";
import {
	asTemporalType,
	type TemporalType,
} from "@/lib/domain/expression/temporalType";
import { scalarDataType, typeOf } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import {
	walkExpression,
	walkExpressionNodes,
} from "@/lib/domain/expression/walk";
import { dedupeRuntimeRejections } from "../../csql/segment";
import { moduleExpressionContexts } from "../../expressionContext";
import { caseListStepDatumId } from "../../formLinkProjection";
import {
	identityLookupWireNaming,
	type LookupWireNaming,
} from "../../lookup/naming";
import {
	buildRuntimeCsqlPromptValidations,
	type ComposedXPathQuery,
	composeXPathQueryClauses,
	composeXPathQueryEmission,
	emitXPathQueryClauses,
	type XPathQueryClause,
} from "./xpathQuery";

export function composeModuleXPathQueryEmission(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	options: {
		readonly lookupNaming?: LookupWireNaming;
		readonly searchInputInstanceId?: `search-input:${string}`;
	} = {},
): ComposedXPathQuery | undefined {
	const mod = doc.modules[moduleUuid];
	if (mod?.caseListConfig === undefined) return undefined;
	return composeXPathQueryEmission(
		mod.caseListConfig,
		mod.caseType,
		moduleExpressionContexts(doc, moduleUuid, options.lookupNaming),
		options.lookupNaming,
		options.searchInputInstanceId,
		caseListStepDatumId(doc, moduleUuid),
	);
}

function readsTable(expression: Expression): boolean {
	let reads = false;
	walkExpression(expression, {
		visitExpression(node) {
			if (node.kind === "table-lookup" || node.kind === "table-rows")
				reads = true;
		},
		visitTerm(term) {
			if (term.kind === "table-column") reads = true;
		},
	});
	return reads;
}

/** The server picks date-add or datetime-add from its operand's type.
 * Until a lookup supplies that type, inspect both possible spellings.
 * Only the function name changes: the device checks its arguments and
 * the same branch and presence conditions in either case. */
function lookupDateChecks(clause: XPathQueryClause) {
	const positions = csqlPositions(clause.expression);
	const unresolved = new Set<string>();
	walkExpressionNodes(clause.expression, (node, path) => {
		if (
			node.kind === "date-add" &&
			node.searchResult === undefined &&
			csqlPositionAt(positions, path) === "server-value" &&
			asTemporalType(
				scalarDataType(typeOf(node.date, clause.context)?.data),
			) === undefined &&
			readsTable(node.date)
		)
			unresolved.add(csqlPositionKey(path));
	});
	if (unresolved.size === 0) return;
	return (searchResult: TemporalType): XPathQueryClause => {
		const hooks: AstMapHooks = {
			mapExpression(node, path) {
				if (
					node.kind === "date-add" &&
					node.searchResult === undefined &&
					unresolved.has(csqlPositionKey(path))
				)
					return mapExpressionAst({ ...node, searchResult }, hooks, path);
			},
		};
		return {
			...clause,
			expression: mapExpressionAst(clause.expression, hooks),
		};
	};
}

/** Inspect only the checks a Search needs on the device, even where an
 * editor or Preview has no table definitions yet. Never use the alternative
 * spellings to emit a request. When definitions are available use them. */
export function inspectSearchChecks(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	config: CaseListConfig,
	caseType: string | undefined,
	lookupNaming?: LookupWireNaming,
	datumId = caseListStepDatumId(doc, moduleUuid),
): Pick<ComposedXPathQuery, "runtimeRejections"> | undefined {
	const naming = lookupNaming ?? identityLookupWireNaming();
	const clauses = composeXPathQueryClauses(
		config,
		caseType,
		moduleExpressionContexts(doc, moduleUuid, naming),
	);
	if (!clauses) return;
	const checks = (rows: readonly XPathQueryClause[]) =>
		emitXPathQueryClauses(config, rows, naming, undefined, datumId)
			.runtimeRejections ?? [];
	try {
		return { runtimeRejections: checks(clauses) };
	} catch (error) {
		if (lookupNaming !== undefined) throw error;
		const alternatives = clauses.map(lookupDateChecks);
		if (!alternatives.some(Boolean)) throw error;
		// Two alternatives, regardless of how many operands lack types.
		// The mapper shares unchanged subtrees and retains every gate.
		const inspect = (type: TemporalType) =>
			checks(
				clauses.map((clause, index) => alternatives[index]?.(type) ?? clause),
			);
		const runtimeRejections = inspect("date");
		const withTime = inspect("datetime");
		// Both sets are already deduplicated by condition, kind and prompt.
		if (
			runtimeRejections.length !== withTime.length ||
			dedupeRuntimeRejections([...runtimeRejections, ...withTime]).length !==
				runtimeRejections.length
		)
			throw error;
		return { runtimeRejections };
	}
}

export function moduleSearchPromptValidations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	lookupNaming?: LookupWireNaming,
) {
	const mod = doc.modules[moduleUuid];
	return buildRuntimeCsqlPromptValidations(
		mod?.caseListConfig &&
			inspectSearchChecks(
				doc,
				moduleUuid,
				mod.caseListConfig,
				mod.caseType,
				lookupNaming,
			),
	);
}

/**
 * The names of the Search fields whose answers the module's search guards
 * itself (`xpathQuery.ts::buildRuntimeCsqlPromptValidations`), which share the
 * field's one check (`searchPrompts.ts::buildValidation`). Which field a guard
 * names reads no table's name, so every table is named by its id. It throws
 * where the search can't be composed, as the composition does.
 */
export function searchGuardedFieldNames(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): ReadonlySet<string> {
	return new Set(moduleSearchPromptValidations(doc, moduleUuid).keys());
}
