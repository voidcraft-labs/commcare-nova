import {
	type AppLocalization,
	type BlueprintDoc,
	type CaseType,
	type Column,
	columnPropertyBindings,
	effectiveCaseTypes,
	type Module,
	makeTranslationUnitId,
	menuRecordTypes,
	type RelationPath,
	requestedRecordTypes,
	translationUnitIdSegments,
} from "@/lib/domain";
import { partAnswer } from "@/lib/domain/answers";
import { caseTypesWithRelations } from "@/lib/domain/appCaseRelations";
import { tileGroupingCaseLeaves } from "@/lib/domain/caseTileConnectionTest";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { menuChoiceGuards } from "@/lib/domain/detailChoiceGuards";
import {
	columnCaseScopes,
	columnRunsOnResults,
	unsortedTilePropertyHiddenFromResults,
} from "@/lib/domain/expression/detailRowScope";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";

interface MenuProperty {
	readonly slot:
		| "case_list_column_field"
		| "case_list_lookup_result_property"
		| "case_tile_group_field"
		| "search_filter_property"
		| "search_input_property"
		| "search_related_property"
		| "search_request_related_property"
		| "search_order_property"
		| "search_filter_order_property";
	readonly name: string;
	readonly types: readonly string[];
	readonly throughRelation: boolean;
	rename(name: string): void;
}

// An override can outlive the display that uses it. Its base option
// still names the case that supplies its wording. A column has only one
// field name, so both the visible and saved owners must rename together.
const savedOptionOwners = partAnswer(
	"column owners of saved option wording",
	(localization: AppLocalization) => {
		const byField = new Map<string, Set<string>>();
		for (const entries of [
			localization.generatedSourceWording,
			...Object.values(localization.translations),
		]) {
			if (!entries) continue;
			for (const key of Object.keys(entries)) {
				const parts = translationUnitIdSegments(key);
				if (parts?.length !== 4 || parts[0] !== "generated") continue;
				const option = translationUnitIdSegments(parts[3]);
				if (option?.[0] !== "case-property-option" || option.length < 4)
					continue;
				const field = makeTranslationUnitId(parts[1], option[2]);
				const owners = byField.get(field);
				if (owners) owners.add(option[1]);
				else byField.set(field, new Set([option[1]]));
			}
		}
		return byField;
	},
);

/** Before a hide recorded which screen kept a field, an unplaced tile
 * could have belonged to Results or to its row on Details. If only one
 * side has the property, both planning and replay must follow that side. */
export function unplacedTileOrigins(
	doc: BlueprintDoc,
	menu: Module,
	column: Column,
	results: readonly string[],
) {
	const list = menu.caseListConfig;
	if (
		!list?.detailTabs ||
		column.visibleInDetail !== false ||
		column.notOnList ||
		column.tile ||
		!unsortedTilePropertyHiddenFromResults(list.tile, column)
	)
		return;
	const details = columnCaseScopes(
		doc,
		menu,
		{ ...column, notOnList: true },
		results,
	);
	if (details.some((type) => !results.includes(type)))
		return [...results, ...details];
}

/** A menu field may have a single stored spelling on several concrete types.
 * Renames, dependency edges and the ambiguity check share those same owners.
 * A reference-index pass shares the relation catalog across every carrier. */
export function* moduleCaseProperties(
	doc: BlueprintDoc,
	mod: Module,
	readRelations: () => readonly CaseType[] = () => caseTypesWithRelations(doc),
	originalScope = false,
): Generator<MenuProperty> {
	const list = mod.caseListConfig;
	const lookup = list?.deviceLookup;
	if (lookup?.resultProperty !== undefined) {
		const menu = menuWithInheritedCaseSettings(doc, mod.uuid, mod);
		if (menu?.caseType !== undefined) {
			const property = lookup.resultProperty;
			const available = new Set(
				requestedRecordTypes(menu.caseType, menu.caseListConfig),
			);
			const owners = effectiveCaseTypes(doc).flatMap((type) =>
				available.has(type.name) &&
				type.properties.some(({ name }) => name === property)
					? [type.name]
					: [],
			);
			yield {
				slot: "case_list_lookup_result_property",
				name: property,
				types: owners.length > 0 ? owners : [menu.caseType],
				throughRelation: false,
				rename(name) {
					lookup.resultProperty = name;
				},
			};
		}
	}
	const grouping = list?.tile?.grouping;
	if (grouping !== undefined) {
		const menu = menuWithInheritedCaseSettings(doc, mod.uuid, mod);
		if (menu?.caseType !== undefined) {
			const requested = new Set(
				requestedRecordTypes(menu.caseType, menu.caseListConfig),
			);
			const declared = effectiveCaseTypes(doc).filter((type) =>
				requested.has(type.name),
			);
			for (const field of tileGroupingCaseLeaves(grouping)) {
				if ("connection" in field || field.attribute) continue;
				yield {
					slot: "case_tile_group_field",
					name: field.name,
					types: declared
						.filter((type) =>
							type.properties.some(({ name }) => name === field.name),
						)
						.map((type) => type.name),
					throughRelation: false,
					rename(name) {
						field.name = name;
					},
				};
			}
		}
	}
	// A rename visits a writable copy. Derive every owner's scope from
	// the same pre-rename layout that the reference index used. This also
	// shares the membership index across the columns on a records tab.
	const original = doc.modules[mod.uuid] ?? mod;
	const listing = originalScope
		? original
		: menuWithInheritedCaseSettings(doc, mod.uuid, original);
	if (!listing?.caseType) return;
	let relations: readonly CaseType[] | undefined;
	const catalog = () => {
		relations ??= readRelations();
		return relations;
	};
	const requested = requestedRecordTypes(
		listing.caseType,
		listing.caseListConfig,
	);
	const relatedTypes = (via?: RelationPath) => [
		...new Set(
			requested.flatMap((type) => {
				const result = resolveRelationDestination(
					via,
					type,
					via === undefined || via.kind === "self" ? [] : catalog(),
				);
				return result.ok ? [result.caseType] : [];
			}),
		),
	];
	const declared = effectiveCaseTypes(doc);
	const owners = (types: readonly string[], property: string) =>
		types.filter(
			(type) => casePropertyIn(declared, type, property) !== undefined,
		);
	// A menu listing another menu's forms has its own stored columns and
	// tabs. Results reads the supplying menu's record types.
	const resultTypes = menuRecordTypes(listing.caseType, listing.caseListConfig);
	const saved =
		!originalScope && doc.localization && list?.columns.length
			? savedOptionOwners(doc.localization)
			: undefined;
	// Ordinary translations have no column ID. Resolve their owners
	// from the same layout and labels that a reveal uses.
	const details =
		!originalScope && doc.localization && original.caseListConfig?.detailTabs
			? menuChoiceGuards(doc, mod.uuid).retained
			: undefined;
	for (const column of list?.columns ?? []) {
		if (column.kind === "calculated" || (!originalScope && column.readFrom))
			continue;
		// The first rename command visited explicit hidden Results sorts,
		// but no field without a projection on either screen.
		if (
			originalScope &&
			column.visibleInDetail === false &&
			!columnRunsOnResults(original, column) &&
			(column.notOnList === true || !column.sort || column.field === "case_id")
		)
			continue;
		const retained =
			column.kind === "plain" && saved?.size
				? saved.get(makeTranslationUnitId(column.uuid, column.field))
				: undefined;
		const possible = originalScope
			? undefined
			: unplacedTileOrigins(doc, original, column, resultTypes);
		const reached = (
			possible ?? columnCaseScopes(doc, original, column, resultTypes)
		).flatMap((type) =>
			column.via ? columnPropertyBindings(column, type, catalog()) : [type],
		);
		const known = possible && owners(reached, column.field);
		const types = [
			...new Set([
				...(known?.length ? known : reached),
				...(retained ?? []),
				...(details?.get(column.uuid) ?? []),
			]),
		];
		yield {
			slot: "case_list_column_field",
			name: column.field,
			types,
			throughRelation: column.via !== undefined,
			rename(name) {
				column.field = name;
			},
		};
	}
	for (const input of list?.searchInputs ?? []) {
		if (input.kind !== "simple") continue;
		const types = relatedTypes(input.via);
		yield {
			slot: "search_input_property",
			name: input.property,
			types: owners(types, input.property),
			throughRelation: input.via !== undefined && input.via.kind !== "self",
			rename(name) {
				if (input.matching === "project-space" && input.name === input.property)
					input.name = name;
				input.property = name;
			},
		};
	}
	const settings = mod.caseSearchConfig;
	const ordinary =
		settings && !("searchActionEnabled" in settings) ? settings : undefined;
	for (const [slot, order] of [
		["search_order_property", ordinary?.requestOrder ?? []],
		[
			"search_filter_order_property",
			(list?.searchFilters ?? []).flatMap((row) =>
				"order" in row ? row.order : [],
			),
		],
	] as const) {
		for (const term of order) {
			if (term.comparison === "discarded" || term.literalKey) continue;
			const types = owners(requested, term.property);
			yield {
				slot,
				name: term.property,
				types: types.length > 0 ? types : [listing.caseType],
				throughRelation: false,
				rename(name) {
					term.property = name;
				},
			};
		}
	}
	if (
		settings &&
		!("searchActionEnabled" in settings) &&
		settings.relatedRecordIdProperty
	) {
		const property = settings.relatedRecordIdProperty;
		yield {
			slot: "search_related_property",
			name: property,
			types: owners(requested, property),
			throughRelation: false,
			rename(name) {
				settings.relatedRecordIdProperty = name;
			},
		};
	}
	for (const filter of list?.searchFilters ?? []) {
		if ("target" in filter && filter.target.kind === "property") {
			const target = filter.target;
			const types = relatedTypes(
				target.ancestors
					? { kind: "ancestor", via: target.ancestors }
					: undefined,
			);
			yield {
				slot: "search_filter_property",
				name: target.property,
				types: owners(types, target.property),
				throughRelation: !!target.ancestors,
				rename(name) {
					target.property = name;
				},
			};
		}
		if ("kind" in filter && filter.kind === "related-record-id") {
			yield {
				slot: "search_request_related_property",
				name: filter.property,
				types: owners(requested, filter.property),
				throughRelation: false,
				rename(name) {
					filter.property = name;
				},
			};
		}
	}
}
