import {
	generatedSearchChecks,
	searchRowsWire,
	workerWording,
} from "@/lib/doc/localizationWorkspace";
import type { Column } from "@/lib/domain";
import {
	type BlueprintDoc,
	type CaseListConfig,
	effectiveCaseSearchConfig,
	type Module,
	searchInputGroupHintUnitId,
	searchInputRequestKey,
	type Uuid,
} from "@/lib/domain";
import { documentAnswerBy } from "@/lib/domain/answers";
import { caseMappingTextUnit } from "@/lib/domain/caseMappingRows";
import {
	columnWordingRole,
	detailTabWordingId,
	type GeneratedWordingRole,
	generatedWordingId,
} from "@/lib/domain/generatedWording";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	effectiveAppLocalization,
	type LanguageTag,
	makeTranslationUnitId,
	type TranslationUnitId,
} from "@/lib/domain/localization";
import { projectLocalizedModule } from "@/lib/domain/localizedBlueprintProjection";
import {
	caseImageMapFile,
	defaultCaseImageMapFile,
	searchHeadingWordingKeys,
} from "@/lib/domain/modules";
import { ordinaryAssetInInstallation } from "@/lib/domain/navigationPackaging";
import { searchResultCaseValue } from "@/lib/domain/searchResultCaseValue";
import { settledEditOf } from "@/lib/domain/settled";
import {
	localizeTranslationUnit,
	snapshotTranslationUnits,
} from "@/lib/domain/translationUnits";
import { previewCaseSelectionPath } from "./caseSelectionNavigation";
import { type RuntimeMessage, runtimeMessage } from "./runtimeMessages";

/** Authored copy wins; platform defaults use the same catalog as form controls.
 * The canonical document stays untouched so translation fingerprints remain valid. */
export function projectWorkerModule(
	doc: BlueprintDoc,
	language: LanguageTag,
	uuid: Uuid,
	profileUuid?: Uuid,
) {
	const canonical = doc.modules[uuid];
	const projected = menuWithInheritedCaseSettings(
		doc,
		uuid,
		projectLocalizedModule(doc, language, uuid),
	);
	if (!canonical || !projected) return projected;
	const units = snapshotTranslationUnits(doc);
	const fallback = (id: string, key: RuntimeMessage) => {
		const unit = units.get(id);
		const localized = unit && localizeTranslationUnit(doc, language, unit);
		return localized?.explicit &&
			!(
				localized.explicit.origin === "copied" &&
				localized.effective === unit?.source
			) &&
			(localized.status === "ready" || localized.status === "needs-review") &&
			typeof localized.effective === "string"
			? localized.effective
			: runtimeMessage(language, key);
	};
	const word = (owner: string, role: GeneratedWordingRole, original: string) =>
		workerWording(doc, language, generatedWordingId(owner, role), true) ??
		original;
	const mod = structuredClone(projected);
	mod.name = word(uuid, "menuTitle", mod.name);
	const app = effectiveAppLocalization(doc.localization);
	const allCodes = app.languageOrder.map((tag) => app.wireCodes[tag]);
	const installedLanguages = installationLanguages(doc, profileUuid);
	const installedCodes = installedLanguages.map((tag) => app.wireCodes[tag]);
	for (const column of mod.caseListConfig?.columns ?? []) {
		if (column.kind !== "image-map") continue;
		column.mapping = column.mapping.map((entry) => {
			if (entry.filesByCode === undefined) return entry;
			const local = caseImageMapFile(entry, app.wireCodes[language], allCodes);
			const asset =
				local === undefined || local === "blank"
					? defaultCaseImageMapFile(entry, installedCodes)
					: local;
			const { assetId: _source, ...mapping } = entry;
			return typeof asset === "string" &&
				ordinaryAssetInInstallation(
					doc,
					app,
					"icon",
					asset,
					profileUuid !== undefined ? installedLanguages : undefined,
				)
				? { ...mapping, assetId: asset }
				: mapping;
		});
	}
	const lookup = mod.caseListConfig?.deviceLookup;
	if (lookup?.resultHeading !== undefined)
		lookup.resultHeading =
			workerWording(
				doc,
				language,
				generatedWordingId(uuid, "lookupResultHeading"),
				true,
				profileUuid,
			) ?? lookup.resultHeading;
	for (const group of mod.caseListConfig?.searchInputGroups ?? [])
		group.label =
			workerWording(
				doc,
				language,
				generatedWordingId(group.uuid, "searchGroupHeading"),
				false,
				profileUuid,
			) ?? group.label;
	if (mod.caseListConfig) {
		const originals = new Map(
			canonical.caseListConfig?.searchInputs.map(
				(input) => [input.uuid, input] as const,
			),
		);
		for (const input of mod.caseListConfig.searchInputs) {
			input.label = word(input.uuid, "promptLabel", input.label);
			if (input.kind === "hidden") continue;
			const source = originals.get(input.uuid);
			if (input.hint !== undefined)
				input.hint = word(input.uuid, "promptHint", input.hint);
			if (input.required) {
				const message =
					source?.kind !== "hidden" &&
					source?.required?.message === undefined &&
					source?.required?.noMessage !== true
						? fallback(
								makeTranslationUnitId("system", "search-required", "default"),
								"searchRequired",
							)
						: input.required.message;
				if (message !== undefined)
					input.required.message = word(input.uuid, "promptRequired", message);
			}
			if (input.validation?.message !== undefined)
				input.validation.message = word(
					input.uuid,
					"promptValidation",
					input.validation.message,
				);
		}
		projectSearchWordingKeys(
			doc,
			language,
			uuid,
			mod.caseListConfig,
			profileUuid,
		);
	}
	const search = effectiveCaseSearchConfig(mod);
	const sourceSearch = effectiveCaseSearchConfig(canonical);
	if (search) {
		const title =
			sourceSearch?.searchScreenTitle === undefined
				? fallback(
						makeTranslationUnitId("module", uuid, "search-title"),
						"search",
					)
				: search.searchScreenTitle;
		if (typeof title === "string")
			search.searchScreenTitle = word(uuid, "searchTitle", title);
		const subtitle = word(
			uuid,
			"searchDescription",
			search.searchScreenSubtitle ?? "",
		);
		if (subtitle !== "" || search.searchScreenSubtitle !== undefined)
			search.searchScreenSubtitle = subtitle;
		mod.caseSearchConfig = search;
	}
	return mod;
}

/** A generated message and a field label may read the same language-table
 * entry. The last HQ Search row writes the installed copy for both. */
function projectSearchWordingKeys(
	doc: BlueprintDoc,
	language: LanguageTag,
	moduleUuid: Uuid,
	list: CaseListConfig,
	profileUuid?: Uuid,
) {
	const textByKey = new Map<string, string>();
	const overridesByKey = new Map<string, string>();
	const consumers: (() => void)[] = [];
	const groups = new Map(
		list.searchInputGroups?.map((group) => [group.uuid, group]),
	);
	const readKeys = new Set(list.searchInputs.map(searchInputRequestKey));
	for (const group of list.searchInputGroups ?? [])
		if (group.savedGroupKey !== undefined) readKeys.add(group.savedGroupKey);
	const units = snapshotTranslationUnits(doc);
	const readOverride = (key: string, id: TranslationUnitId) => {
		const unit = units.get(id);
		if (!unit?.generated || unit.generated.dormant) return;
		const value = workerWording(doc, language, id, true, profileUuid);
		if (value === undefined) overridesByKey.delete(key);
		else overridesByKey.set(key, value);
	};
	const share = (
		key: string,
		text: string,
		apply?: (value: string) => void,
	) => {
		textByKey.set(key, text);
		if (apply)
			consumers.push(() => {
				const value = overridesByKey.get(key) ?? textByKey.get(key);
				if (value !== undefined && value !== text) apply(value);
			});
	};
	for (const row of searchRowsWire(list.searchInputs, list.searchInputGroups)) {
		if (row.kind === "heading") {
			const group = groups.get(row.group.uuid);
			if (group === undefined) continue;
			readOverride(
				row.group.labelKey,
				generatedWordingId(group.uuid, "searchGroupHeading"),
			);
			share(row.group.labelKey, group.label);
			/* The heading's label is written under its wording key, but the
			 * device shows the entry of its grouping key
			 * (`remote_requests.py::RemoteRequestFactory.build_query_prompt_groups`),
			 * which the row named by that key writes. */
			consumers.push(() => {
				const value =
					overridesByKey.get(row.group.key) ?? textByKey.get(row.group.key);
				if (value !== undefined) group.label = value;
			});
			const hint = units.get(searchInputGroupHintUnitId(group.uuid));
			const word =
				hint && localizeTranslationUnit(doc, language, hint).effective;
			share(
				`${row.group.labelKey}.hint`,
				typeof word === "string" ? word : (group.hint ?? ""),
			);
			continue;
		}
		const { input } = row;
		const key = searchInputRequestKey(input);
		readOverride(key, generatedWordingId(input.uuid, "promptLabel"));
		share(key, input.label, (text) => {
			input.label = text;
		});
		const hint = input.hint;
		readOverride(`${key}.hint`, generatedWordingId(input.uuid, "promptHint"));
		share(
			`${key}.hint`,
			hint ?? "",
			hint === undefined
				? undefined
				: (text) => {
						input.hint = text;
					},
		);
		if (input.kind === "hidden") continue;
		const required = input.required;
		if (required) {
			readOverride(
				`${key}.required.text`,
				generatedWordingId(input.uuid, "promptRequired"),
			);
			share(`${key}.required.text`, required.message ?? "", (text) => {
				input.required = {
					...(required.when && { when: required.when }),
					...(text ? { message: text } : { noMessage: true }),
				};
			});
		}
		const validationKey = `${key}.validation.0.text`;
		if (!readKeys.has(validationKey)) continue;
		const validationId = generatedWordingId(input.uuid, "promptValidation");
		readOverride(validationKey, validationId);
		const validation = input.validation;
		const validationText =
			workerWording(doc, language, validationId, false, profileUuid) ??
			validation?.message;
		if (validationText !== undefined)
			share(
				validationKey,
				validationText,
				validation?.message === undefined
					? undefined
					: (text) => {
							input.validation = { ...validation, message: text };
						},
			);
	}
	const checks = [...readKeys].some((key) => key.endsWith(".validation.0.text"))
		? new Set(generatedSearchChecks(doc, moduleUuid).keys())
		: undefined;
	for (const key of searchHeadingWordingKeys(list, {
		activeValidationCaptions: checks,
	}).keys())
		readOverride(
			key,
			generatedWordingId(moduleUuid, "searchGroupLookupWording", key),
		);
	for (const apply of consumers) apply();
}

/** The advanced menu's list item has an unfiltered datum. A manual form
 * choice uses the target list's filter and exactly one selection. Both use
 * the short detail, including its standalone Search and Register actions. */
export type WorkerListPurpose = "form-selection" | "advanced-list-item";

/** Keep the case formula that the inline detail actually prints before
 * removing its Search from the Advanced entry's transient document. */
function restoredInlineColumn(column: Column): Column {
	if (
		column.kind !== "calculated" ||
		(column.searchResultCalculation &&
			!column.searchResultCalculation.searchOnly)
	)
		return column;
	const expression = searchResultCaseValue(column, true);
	if (!expression) return column;
	// The Advanced entry keeps the inline detail even after its Search
	// action disappears. Carry the Results formula on this temporary
	// local view just as the roster test does on an ordinary case.
	return {
		...column,
		expression,
		...(column.searchResultCalculation && {
			searchResultCalculation: {
				expression: column.searchResultCalculation.expression,
			},
		}),
	};
}

export function workerListFor(
	module: Module | undefined,
	purpose?: WorkerListPurpose,
): Module | undefined {
	if (!module || !purpose) return module;
	const search = effectiveCaseSearchConfig(module);
	const standalone = search !== undefined && !search.formsReadSearch;
	return {
		...module,
		caseSearchConfig: standalone
			? search
			: purpose === "form-selection" &&
					module.caseSearchConfig?.excludedOwnerIds
				? {
						searchActionEnabled: false,
						excludedOwnerIds: module.caseSearchConfig.excludedOwnerIds,
					}
				: undefined,
		caseListConfig: module.caseListConfig && {
			...module.caseListConfig,
			...(search?.formsReadSearch && {
				columns: module.caseListConfig.columns.map(restoredInlineColumn),
			}),
			searchInputs: standalone ? module.caseListConfig.searchInputs : [],
			...(purpose === "form-selection"
				? { selection: undefined }
				: { filter: undefined }),
		},
	};
}

/** The advanced case list item's own browse datum has no owner filter.
 * Its separate Search action still submits the owner's expression with
 * the remote query, as do the other screens that run that search. */
export function workerListExcludedOwners(
	module: Module | undefined,
	purpose: WorkerListPurpose | undefined,
	searchResults: boolean,
) {
	return purpose === "advanced-list-item" && !searchResults
		? undefined
		: module?.caseSearchConfig?.excludedOwnerIds;
}

/** An advanced browse datum selects its declared type. Its independent
 * remote Search keeps every configured result type. */
export function workerListReadConfig(
	config: CaseListConfig | undefined,
	purpose: WorkerListPurpose | undefined,
	searchResults: boolean,
): CaseListConfig | undefined {
	if (!purpose || searchResults || !config?.additionalCaseTypes?.length)
		return config;
	const { additionalCaseTypes: _remoteTypes, ...browse } = config;
	return browse;
}

/** The list read validates its configuration against its owning module.
 * Carry its real physical datum's configuration on both sides of that
 * check, including filters that a standalone menu item does not apply. */
export function workerListDocument(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	purpose?: WorkerListPurpose,
	searchResults = true,
	selectionSourceUuid?: Uuid,
): BlueprintDoc {
	const menu = menuWithInheritedCaseSettings(doc, moduleUuid);
	const selected =
		selectionSourceUuid && selectionSourceUuid !== moduleUuid
			? menuWithInheritedCaseSettings(doc, selectionSourceUuid)
			: undefined;
	const withSelection = menuWithWorkerSelection(menu, selected);
	const module = purpose
		? workerListFor(withSelection, purpose)
		: withSelection;
	if (!module || module === doc.modules[moduleUuid]) return doc;
	const caseListConfig = workerListReadConfig(
		module.caseListConfig,
		purpose,
		searchResults,
	);
	return settledEditOf(doc, (draft) => {
		draft.modules[moduleUuid] = { ...module, caseListConfig };
	});
}

/** The menu whose cases a list on `moduleUuid` chooses from where it
 * serves `route`'s entry: on a menu listing another menu's forms, the
 * parent's list is that menu's parent selection shown on the listing
 * menu's own parent screen (`listedForms.ts::basicMenuSelectionPath`), so
 * it lists the source parent's case type and selection. `undefined` where
 * the list chooses from its own menu. */
export function searchSelectionSource(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	route: Uuid | undefined,
): Uuid | undefined {
	if (route === undefined || route === moduleUuid) return undefined;
	const source = previewCaseSelectionPath(doc, route).find(
		({ detail }) => detail === moduleUuid,
	)?.source;
	return source === moduleUuid ? undefined : source;
}

/** The document a menu's Search runs on and its response is kept for, the
 * menu as it reads there, and the menu whose cases its list chooses from
 * where that is another one (`searchSelectionSource`). */
export interface SearchResultsDocument {
	readonly doc: BlueprintDoc;
	readonly menu: Module | undefined;
	readonly selectionSource: Uuid | undefined;
}

/** The document a menu's Results list sends for its Search
 * (`workerListDocument`), and so the one its kept response is read under,
 * for the entry of `route` (the menu whose form or list the worker is on:
 * the menu itself where omitted) and the list's purpose. The Results list
 * and every reader of its response name it through this one function, so a
 * response's document is compared with this one's digest. A menu listing
 * another menu's forms reads that menu's case type and selection; the
 * parent list of such a menu's entry reads its source parent's
 * (`searchSelectionSource`); any other list reads the document as it is.
 * One object per document, menu, route and purpose, so its digest is
 * worked out once. */
export function searchResultsDocument(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	route?: Uuid,
	purpose?: WorkerListPurpose,
): SearchResultsDocument {
	return searchResultsDocumentFor(
		doc,
		moduleUuid,
		searchSelectionSource(doc, moduleUuid, route),
		purpose,
	);
}

/** `searchResultsDocument` for the menu whose cases the list chooses from,
 * which is all the route decides. */
const searchResultsDocumentFor = documentAnswerBy(
	"preview search results document",
	(
		moduleUuid: Uuid,
		selectionSource: Uuid | undefined,
		purpose: WorkerListPurpose | undefined,
	) => [moduleUuid, selectionSource, purpose],
	(doc, moduleUuid, selectionSource, purpose): SearchResultsDocument => {
		const listed = workerListDocument(
			doc,
			moduleUuid,
			purpose,
			true,
			selectionSource,
		);
		return {
			doc: listed,
			menu: listed.modules[moduleUuid],
			selectionSource,
		};
	},
);

/** A Basic shared entry's selection still uses the source menu's population
 * and cardinality, even when another menu supplies its screen. */
export function menuWithWorkerSelection(menu?: Module, selected?: Module) {
	if (!menu || !selected) return menu;
	return {
		...menu,
		caseType: selected.caseType,
		caseListConfig: menu.caseListConfig && {
			...menu.caseListConfig,
			selection: selected.caseListConfig?.selection,
			additionalCaseTypes: selected.caseListConfig?.additionalCaseTypes,
		},
	};
}

/** The case and Search details can give one tab independent wording. */
export function workerDetailTabTitle(
	tab: { readonly uuid: Uuid; readonly title: string },
	search: boolean,
	values: ReadonlyMap<string, unknown>,
): string {
	const value = values.get(detailTabWordingId(tab.uuid, search));
	return typeof value === "string" ? value : tab.title;
}

/** A column is projected separately on each screen. Its number and its
 * neighboring columns never participate in the wording identity. */
export function projectWorkerColumn(
	column: Column,
	search: boolean,
	detail: boolean,
	values: ReadonlyMap<string, unknown>,
): Column {
	const role = columnWordingRole(search, detail);
	const wordOf = (base: string, fallback: string) => {
		const value = values.get(generatedWordingId(column.uuid, role, base));
		return typeof value === "string" ? value : fallback;
	};
	const word = (slot: string[], fallback: string) =>
		wordOf(makeTranslationUnitId("column", column.uuid, ...slot), fallback);
	const current = { ...column, header: word(["header"], column.header) };
	if (current.sort?.label !== undefined)
		current.sort = {
			...current.sort,
			label: word(["sort-label"], current.sort.label),
		};
	if (current.kind === "interval") current.text = word(["text"], current.text);
	if (current.kind === "id-mapping")
		current.mapping = current.mapping.map((row) => ({
			...row,
			label: wordOf(
				caseMappingTextUnit(column.uuid, row, "mapping"),
				row.label,
			),
		}));
	return current;
}
