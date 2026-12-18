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
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { moduleExpressionContexts } from "../../expressionContext";
import { caseListStepDatumId } from "../../formLinkProjection";
import type { LookupWireNaming } from "../../lookup/naming";
import {
	buildRuntimeCsqlPromptValidations,
	type ComposedXPathQuery,
	composeXPathQueryEmission,
	inspectXPathQueryChecks,
} from "./xpathQuery";

export function composeModuleXPathQueryEmission(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	options: {
		readonly lookupNaming?: LookupWireNaming;
		readonly searchInputInstanceId?: `search-input:${string}`;
	} = {},
): ComposedXPathQuery | undefined {
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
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

/** Inspect the same checks for Preview drafts and stored Search wording. */
export function inspectSearchChecks(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	config: CaseListConfig,
	caseType: string | undefined,
	lookupNaming?: LookupWireNaming,
	datumId = caseListStepDatumId(doc, moduleUuid),
): Pick<ComposedXPathQuery, "runtimeRejections"> | undefined {
	return inspectXPathQueryChecks(
		config,
		caseType,
		moduleExpressionContexts(doc, moduleUuid, lookupNaming),
		lookupNaming,
		datumId,
	);
}

export function moduleSearchPromptValidations(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	lookupNaming?: LookupWireNaming,
) {
	const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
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
