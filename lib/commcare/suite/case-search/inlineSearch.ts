import type { RuntimeTarget } from "@/lib/commcare/runtimeTarget";

// lib/commcare/suite/case-search/inlineSearch.ts
//
// The inline shape a menu whose forms read the search lowers to
// (`caseSearchConfig.formsReadSearch`, CommCare's inline search): CommCare runs the
// search INSIDE each entry that needs a case, so there is no
// `<remote-request>`, no `m{N}_search_*` detail, and no Search action on
// the case list. Each such entry carries the `<query>` immediately before
// the datum that reads its results (`instance('results:inline')`), and the
// claim `<post>` that adopts a picked case the device does not yet hold
// (`app_manager/suite_xml/sections/entries.py::EntriesHelper.add_remote_query_datums`
// / `add_post_to_entry`). `formLinkProjection.ts` places the query in the
// datum list; `compiler.ts` places the post on the entry and merges the
// strings.

import {
	type CaseListConfig,
	effectiveCaseSearchConfig,
	emptyCaseListConfig,
	type Module,
	makeTranslationUnitId,
	moduleFormsReadSearch,
	type OrdinaryCaseSearchConfig,
	type WireStringSource,
} from "@/lib/domain";
import type { DatumRef } from "@/lib/domain/expression/types";
import type { ModuleExpressionContexts } from "../../expressionContext";
import type { LookupWireNaming } from "../../lookup/naming";
import type {
	SessionQuery,
	SessionQueryMetadata,
	SessionQueryProjection,
} from "../../session";
import { searchRequestKey } from "./nativeFilters";
import { buildSearchQuery, searchQueryHasPrompts } from "./searchSession";
import { searchWireShape } from "./searchWireShape";
import { inlineSearchInstance, type WireShape } from "./types";

export interface InlineSearchEmission {
	readonly query: SessionQuery;
	readonly strings: Record<string, string>;
	readonly translationUnits: Record<string, WireStringSource>;
	readonly wire: WireShape;
}

/** Whether the module lowers to the inline shape: its forms read the search. */
export function moduleUsesInlineSearch(mod: Module): boolean {
	return moduleFormsReadSearch(mod);
}

function inlineSearchPlan(mod: Module, moduleIndex: number) {
	const caseSearchConfig = effectiveCaseSearchConfig(mod);
	if (
		mod.caseType === undefined ||
		caseSearchConfig?.formsReadSearch !== true
	) {
		throw new Error(
			`Tried to build the inline search of module index ${moduleIndex} ("${mod.name}"), but the module's forms don't read the search, or it has no case type. ` +
				"`moduleUsesInlineSearch` gates every caller; reaching here means a caller bypassed it.",
		);
	}
	const caseListConfig: CaseListConfig =
		mod.caseListConfig ?? emptyCaseListConfig();
	const wire = searchWireShape(caseSearchConfig, mod.searchResultsName);
	const metadata: SessionQueryMetadata = {
		storageInstance: inlineSearchInstance(mod.searchResultsName),
		caseType: mod.caseType,
		hasPrompts: searchQueryHasPrompts(caseListConfig),
		defaultSearch: wire.defaultSearch,
		hasCaseIdFilter: caseSearchConfig.projectSearch
			? caseSearchConfig.projectSearch.defaults.some(
					({ name }) => name === "case_id",
				)
			: (caseListConfig.searchFilters ?? []).some(
					(filter) => searchRequestKey(filter) === "case_id",
				),
	};
	return { caseSearchConfig, caseListConfig, wire, metadata };
}

/** The frame planner needs query presence, not its lowered request body. */
export function inlineSearchQueryMetadata(
	mod: Module,
	moduleIndex: number,
): SessionQueryProjection {
	return {
		...inlineSearchPlan(mod, moduleIndex).metadata,
		projectionOnly: true,
	};
}

/**
 * The `<query>` of a menu whose forms read the search, ready to sit in a session datum
 * list, with the locale strings its title, description, and prompts
 * reference. `ancestorCaseType` is the parent module's case type when the
 * module's cases are selected under a parent.
 */
export function buildInlineSearch(args: {
	readonly module: Module;
	readonly projectSearchId?: number;
	readonly runtimeTarget?: RuntimeTarget;
	readonly moduleIndex: number;
	readonly expressions: ModuleExpressionContexts;
	readonly lookupNaming?: LookupWireNaming;
	readonly ancestorCaseType?: string;
	readonly datumId?: (ref: DatumRef) => string | undefined;
}): InlineSearchEmission {
	const { module: mod, moduleIndex } = args;
	const { caseSearchConfig, caseListConfig, wire, metadata } = inlineSearchPlan(
		mod,
		moduleIndex,
	);
	const emission = buildSearchQuery({
		caseListConfig,
		caseSearchConfig,
		wire,
		caseType: metadata.caseType,
		moduleIndex,
		expressions: args.expressions,
		lookupNaming: args.lookupNaming,
		runtimeTarget: args.runtimeTarget,
		projectSearchId: args.projectSearchId,
		ancestorCaseType: args.ancestorCaseType,
		...(args.datumId === undefined ? {} : { datumId: args.datumId }),
	});
	const query: SessionQuery = {
		...metadata,
		element: emission.element,
		caseFixtureData: emission.caseFixtureData,
		instances: [...emission.instances],
	};
	return {
		query,
		strings: emission.strings,
		translationUnits: {
			...emission.translationUnits,
			...searchScreenTranslationUnits(mod, moduleIndex, caseSearchConfig),
		},
		wire,
	};
}

/**
 * The translation units behind the Search screen's own locale ids: the
 * title (`case_search.m{N}.inputs`) and the optional description. Prompt
 * wording belongs to the ordered prompt emission. Shared by the `<remote-request>` and the inline shape,
 * which reference the same ids from their `<query>`.
 */
export function searchScreenTranslationUnits(
	mod: Module,
	moduleIndex: number,
	caseSearchConfig: OrdinaryCaseSearchConfig,
): Record<string, WireStringSource> {
	const moduleId = `m${moduleIndex}`;
	return {
		// A search with no title holds its unit blank, so each language's
		// table writes the title that language shows, blank or its own.
		[`case_search.${moduleId}.inputs`]: makeTranslationUnitId(
			"module",
			mod.uuid,
			"search-title",
		),
		...(caseSearchConfig.searchScreenSubtitle !== undefined
			? {
					[`case_search.${moduleId}.description`]: makeTranslationUnitId(
						"module",
						mod.uuid,
						"search-subtitle",
					),
				}
			: {}),
	};
}
