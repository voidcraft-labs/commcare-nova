/** Worker wording belonging to one output of a control. The output identity
 * stays with the control even when several controls use the same starting text. */

import type { BlueprintDoc } from "./blueprint";
import {
	type CaseMappingRow,
	caseMappingRowUuid,
	caseMappingTextUnit,
} from "./caseMappingRows";
import { walkExpressionNodes } from "./expression/walk";
import { menuFormUuidsOf, menuWithInheritedCaseSettings } from "./listedForms";
import {
	effectiveAppLocalization,
	makeTranslationUnitId,
	type TranslationUnitId,
	translationUnitIdSegments,
} from "./localization";
import {
	CASE_LIST_EMPTY_TEXT_DEFAULT,
	CASE_LIST_SELECT_TEXT_DEFAULT,
	CASE_SEARCH_BUTTON_LABEL,
	columnSortLabelShows,
	DEFAULT_CASE_SEARCH_TITLE,
	effectiveCaseSearchConfig,
	moduleHasCaseListMenuItem,
	searchGroupLabelShares,
	searchHeadingWordingKeys,
} from "./modules";
import { projectProseTemplate } from "./prose";
import {
	caseListWordingUnitId,
	searchInputGroupHintUnitId,
	searchInputGroupLabelUnitId,
	type TranslationUnit,
	type TranslationUnitOwner,
} from "./translationUnits";
import type { Uuid } from "./uuid";

export const generatedWordingRoles = {
	caseRows: "Case list wording",
	caseSortName: "Case list sort name",
	searchSortName: "Search results sort name",
	caseDetails: "Case detail wording",
	caseDetailTabTitle: "Case detail tab title",
	searchRows: "Search results wording",
	searchDetails: "Search result detail wording",
	searchDetailTabTitle: "Search result detail tab title",
	registrationMenuTitle: "Registration menu title",
	detailLanguage: "Language value for calculated case columns",
	caseTitle: "Case details title",
	appDisplayName: "App name workers see",
	homescreenTitle: "Home screen title",
	menuTitle: "Menu title",
	menuBadgeText: "Menu badge wording",
	formTitle: "Form menu label",
	formBadgeText: "Form badge wording",
	submitButton: "Submit button",
	caseListEntry: "Case list menu label",
	registerButton: "Registration button",
	selectCase: "Case selection button",
	emptyList: "Empty case list",
	lookupResultHeading: "Lookup results heading",
	searchButton: "Search button",
	searchTitle: "Search screen title",
	searchDescription: "Search screen description",
	searchGroupHeading: "Search group heading",
	searchGroupLookupWording: "Shared Search heading wording",
	promptLabel: "Search field label",
	promptHint: "Search field hint",
	promptRequired: "Search field required message",
	promptValidation: "Search field check message",
} as const;
export type GeneratedWordingRole = keyof typeof generatedWordingRoles;

export interface GeneratedWording {
	readonly role: GeneratedWordingRole;
	readonly base?: TranslationUnitId;
	/** This owner still exists, but its current configuration omits this output. */
	readonly dormant?: true;
}

export function generatedWordingId(
	owner: string,
	role: GeneratedWordingRole,
	...slot: string[]
): TranslationUnitId {
	return makeTranslationUnitId("generated", owner, role, ...slot);
}

/** Formplayer looks up Submit wording using the active command. A listed
 * route has its own wording and does not inherit the source command's label. */
export function formSubmitWordingId(formUuid: Uuid, listingMenu?: Uuid) {
	return generatedWordingId(
		formUuid,
		"submitButton",
		...(listingMenu ? [listingMenu] : []),
	);
}

export function calculatedSortWordingId(sortUuid: Uuid, search: boolean) {
	return generatedWordingId(
		sortUuid,
		search ? "searchSortName" : "caseSortName",
	);
}

export function detailTabWordingId(tabUuid: Uuid, search: boolean) {
	return generatedWordingId(
		tabUuid,
		search ? "searchDetailTabTitle" : "caseDetailTabTitle",
	);
}

/** One view's own description of an image rule. A saved-value row from before
 * row identities is addressed by its value, every other row by its UUID, as
 * its ordinary description unit is (`caseMappingTextUnit`). */
export function imageDescriptionWordingId(
	columnUuid: Uuid,
	role: GeneratedWordingRole,
	row: CaseMappingRow,
): TranslationUnitId {
	return generatedWordingId(
		columnUuid,
		role,
		"image-description",
		...imageDescriptionSlot(columnUuid, row),
	);
}

function imageDescriptionSlot(columnUuid: Uuid, row: CaseMappingRow) {
	return row.uuid === undefined && !row.when
		? [row.value ?? ""]
		: ["row", caseMappingRowUuid(columnUuid, row)];
}

export function columnWordingRole(
	search: boolean,
	detail: boolean,
): GeneratedWordingRole {
	return search
		? detail
			? "searchDetails"
			: "searchRows"
		: detail
			? "caseDetails"
			: "caseRows";
}

type WordingUnit = Omit<TranslationUnit, "sourceFingerprint" | "contentPolicy">;

function containsDetailLanguage(
	expression: import("./expression/types").Expression | undefined,
) {
	let found = false;
	if (expression)
		walkExpressionNodes(expression, (node) => {
			if (node.kind === "detail-language") found = true;
		});
	return found;
}

/** One column can show different choices on Results and on a tab of child
 * cases. Retain the owner of each hidden output alongside the active ones. */
export interface ColumnOptionOwners {
	readonly results: string | undefined;
	readonly details: string | undefined;
	readonly owners: ReadonlySet<string | undefined>;
	/** Only previously saved outputs survive a switch to values or a tab
	 * start moving past a hidden field. */
	readonly retained: ReadonlySet<string | undefined>;
}

/** Inventory the independently configurable outputs at their owning controls.
 * A missing override follows its ordinary slot in the selected language. */
export function generatedWordingUnits(
	doc: BlueprintDoc,
	ordinary: readonly TranslationUnit[],
	optionOwners: ReadonlyMap<Uuid, ColumnOptionOwners>,
	saved: ReadonlySet<TranslationUnitId>,
): WordingUnit[] {
	const all = new Map(ordinary.map((unit) => [unit.id, unit]));
	const savedOptions = new Map<string, Set<TranslationUnitId>>();
	for (const id of saved) {
		const parts = translationUnitIdSegments(id);
		if (parts?.length !== 4 || parts[0] !== "generated") continue;
		const [, column, , base] = parts;
		if (all.get(base)?.owner.kind !== "case-property-option") continue;
		const ids = savedOptions.get(column);
		if (ids) ids.add(base);
		else savedOptions.set(column, new Set([base]));
	}
	const byColumn = new Map<string, TranslationUnit[]>();
	const byProperty = new Map<string, TranslationUnit[]>();
	for (const unit of all.values()) {
		const owner = unit.owner;
		const lookup =
			owner.kind === "case-list-column"
				? byColumn
				: owner.kind === "case-property-option"
					? byProperty
					: undefined;
		if (!lookup) continue;
		const key =
			owner.kind === "case-list-column"
				? owner.columnUuid
				: owner.kind === "case-property-option"
					? makeTranslationUnitId(owner.caseType, owner.property)
					: "";
		const list = lookup.get(key);
		if (list) list.push(unit);
		else lookup.set(key, [unit]);
	}
	const out: WordingUnit[] = [];
	const add = (
		dormant: boolean,
		owner: TranslationUnitOwner,
		id: string,
		role: GeneratedWordingRole,
		breadcrumb: readonly string[],
		source: string,
		base?: TranslationUnitId,
		...slot: string[]
	) => {
		const unitId = generatedWordingId(id, role, ...slot);
		out.push({
			id: unitId,
			role: "generated-wording",
			owner,
			valueKind: "text",
			source,
			breadcrumb: [...breadcrumb, generatedWordingRoles[role]],
			context: {},
			generated: {
				role,
				...(base && { base }),
				...(dormant && { dormant: true }),
			},
		});
	};
	const app = { kind: "app" } as const;

	const localization = effectiveAppLocalization(doc.localization);
	const readsDetailLanguage = Object.values(doc.modules).some(
		({ caseListConfig }) =>
			caseListConfig?.columns.some(
				(column) =>
					column.kind === "calculated" &&
					[column.expression, column.searchResultCalculation?.expression].some(
						(expression) => containsDetailLanguage(expression),
					),
			) ||
			caseListConfig?.calculatedSorts?.some(({ expression }) =>
				containsDetailLanguage(expression),
			),
	);
	add(
		!readsDetailLanguage,
		app,
		"app",
		"detailLanguage",
		[doc.appName],
		localization.wireCodes[localization.sourceLanguage],
	);
	add(false, app, "app", "caseTitle", [doc.appName], "Case");
	// The two strings CommCare HQ's build writes from the app's name: the name a phone and Web Apps
	// show, and the home screen title, which no runtime shows. Each words the name of its own.
	const appName = makeTranslationUnitId("app", "name");
	add(false, app, "app", "appDisplayName", [doc.appName], doc.appName, appName);
	add(
		false,
		app,
		"app",
		"homescreenTitle",
		[doc.appName],
		doc.appName,
		appName,
	);
	for (const moduleUuid of doc.moduleOrder) {
		const mod = doc.modules[moduleUuid];
		if (!mod) continue;
		const owner = { kind: "module", moduleUuid } as const;
		const path = [doc.appName, mod.name];
		const name = makeTranslationUnitId("module", moduleUuid, "name");
		add(false, owner, moduleUuid, "menuTitle", path, mod.name, name);
		const badge = mod.badge?.kind === "text" ? mod.badge.text : undefined;
		add(
			badge === undefined,
			owner,
			moduleUuid,
			"menuBadgeText",
			path,
			badge ?? "",
			badge === undefined
				? undefined
				: makeTranslationUnitId("module", moduleUuid, "badge"),
		);
		const search = effectiveCaseSearchConfig(mod);
		const listCaseType = menuWithInheritedCaseSettings(
			doc,
			moduleUuid,
			mod,
		)?.caseType;
		const noCases = !mod.caseListConfig && !listCaseType;
		// A list's own text is the default its per-output wording follows.
		const ownText = mod.caseListConfig;
		add(
			noCases,
			owner,
			moduleUuid,
			"selectCase",
			path,
			ownText?.selectButtonText ?? CASE_LIST_SELECT_TEXT_DEFAULT,
			ownText?.selectButtonText === undefined
				? undefined
				: caseListWordingUnitId(moduleUuid, "select"),
		);
		add(
			noCases,
			owner,
			moduleUuid,
			"emptyList",
			path,
			ownText?.emptyText ?? CASE_LIST_EMPTY_TEXT_DEFAULT,
			ownText?.emptyText === undefined
				? undefined
				: caseListWordingUnitId(moduleUuid, "empty"),
		);
		const lookupHeading = ownText?.deviceLookup?.resultHeading;
		add(
			lookupHeading === undefined,
			owner,
			moduleUuid,
			"lookupResultHeading",
			path,
			lookupHeading ?? "",
			lookupHeading === undefined
				? undefined
				: caseListWordingUnitId(moduleUuid, "lookup"),
		);
		{
			const slot =
				mod.caseListMenuItem?.label === undefined
					? name
					: makeTranslationUnitId(
							"module",
							moduleUuid,
							"case-list-menu-item-label",
						);
			add(
				!moduleHasCaseListMenuItem(mod),
				owner,
				moduleUuid,
				"caseListEntry",
				path,
				mod.caseListMenuItem?.label ?? mod.name,
				slot,
			);
		}
		const registration = mod.caseListRegistrationForm;
		{
			const base = !registration
				? undefined
				: registration.label === undefined
					? makeTranslationUnitId("form", registration.formUuid, "name")
					: makeTranslationUnitId(
							"module",
							moduleUuid,
							"case-list-registration-label",
						);
			add(
				!registration,
				owner,
				moduleUuid,
				"registerButton",
				path,
				registration?.label ??
					(registration && doc.forms[registration.formUuid]?.name) ??
					"",
				base,
			);
		}
		for (const tab of mod.caseListConfig?.detailTabs ?? []) {
			const base = makeTranslationUnitId("detail-tab", tab.uuid, "title");
			const tabPath = [...path, "Details", tab.title];
			add(
				false,
				owner,
				tab.uuid,
				"caseDetailTabTitle",
				tabPath,
				tab.title,
				base,
			);
			add(
				!search || search.formsReadSearch === true,
				owner,
				tab.uuid,
				"searchDetailTabTitle",
				tabPath,
				tab.title,
				base,
			);
		}
		for (const rule of mod.caseListConfig?.calculatedSorts ?? []) {
			const base = makeTranslationUnitId("case-sort", rule.uuid, "label");
			for (const searchView of [false, true])
				add(
					!rule.label ||
						(searchView && (!search || search.formsReadSearch === true)),
					owner,
					rule.uuid,
					searchView ? "searchSortName" : "caseSortName",
					[...path, "Default order", rule.label ?? "Calculated order"],
					rule.label ?? "",
					base,
				);
		}
		for (const column of mod.caseListConfig?.columns ?? []) {
			const own = {
				kind: "case-list-column",
				moduleUuid,
				columnUuid: column.uuid,
			} as const;
			const options = optionOwners.get(column.uuid);
			const slots = [...(byColumn.get(column.uuid) ?? [])];
			if (column.kind === "plain" && options) {
				for (const type of options.owners) {
					if (type === undefined) continue;
					const key = makeTranslationUnitId(type, column.field);
					for (const option of byProperty.get(key) ?? []) slots.push(option);
				}
				for (const id of savedOptions.get(column.uuid) ?? []) {
					const option = all.get(id);
					if (
						option?.owner.kind === "case-property-option" &&
						option.owner.property === column.field &&
						!options.owners.has(option.owner.caseType) &&
						options.retained.has(option.owner.caseType)
					)
						slots.push(option);
				}
			}
			if (column.kind === "image-map") {
				for (const entry of column.mapping) {
					for (const searchView of [false, true]) {
						for (const detail of [false, true]) {
							const dormant =
								(searchView && (!search || search.formsReadSearch === true)) ||
								(detail
									? column.visibleInDetail === false
									: column.visibleInList === false);
							add(
								dormant,
								own,
								column.uuid,
								columnWordingRole(searchView, detail),
								[
									...path,
									column.header,
									entry.value ?? entry.altText ?? "",
									"Image description",
								],
								entry.altText ?? "",
								entry.altText === undefined
									? undefined
									: caseMappingTextUnit(
											column.uuid,
											entry,
											"image-description",
										),
								"image-description",
								...imageDescriptionSlot(column.uuid, entry),
							);
						}
					}
				}
			}
			for (const base of slots) {
				const optionType =
					base.owner.kind === "case-property-option"
						? base.owner.caseType
						: undefined;
				const savedOnly =
					optionType !== undefined && !options?.owners.has(optionType);
				const source =
					typeof base.source === "string"
						? base.source
						: projectProseTemplate(base.source, doc).text;
				const sort = base.role === "case-list-sort-label";
				for (const searchView of [false, true]) {
					for (const detail of sort ? [false] : [false, true]) {
						const role = columnWordingRole(searchView, detail);
						if (
							savedOnly &&
							!saved.has(generatedWordingId(column.uuid, role, base.id))
						)
							continue;
						const dormant =
							(optionType !== undefined &&
								optionType !==
									(detail ? options?.details : options?.results)) ||
							(searchView && (!search || search.formsReadSearch === true)) ||
							(sort
								? !columnSortLabelShows(column)
								: detail
									? column.visibleInDetail === false
									: column.visibleInList === false);
						add(
							dormant,
							own,
							column.uuid,
							role,
							[
								...path,
								column.header,
								...(optionType && optionType !== listCaseType
									? [optionType]
									: []),
								base.breadcrumb.at(-1) ?? column.header,
							],
							source,
							base.id,
							base.id,
						);
					}
				}
			}
		}
		add(
			!search,
			owner,
			moduleUuid,
			"searchButton",
			path,
			CASE_SEARCH_BUTTON_LABEL,
		);
		for (const [role, slot] of [
			["searchTitle", "search-title"],
			["searchDescription", "search-subtitle"],
		] as const) {
			const id = makeTranslationUnitId("module", moduleUuid, slot);
			const original = all.get(id);
			add(
				!search || (role === "searchTitle" && !original),
				owner,
				moduleUuid,
				role,
				path,
				typeof original?.source === "string"
					? original.source
					: role === "searchTitle"
						? DEFAULT_CASE_SEARCH_TITLE
						: "",
				original?.id,
			);
		}
		const groupShares = new Map(
			(mod.caseListConfig === undefined
				? []
				: searchGroupLabelShares(mod.caseListConfig)
			).map((share) => [share.group, share]),
		);
		const sharedFields = new Map(
			[...groupShares.values()].map((share) => [share.field.uuid, share]),
		);
		const searchGroups = new Map(
			mod.caseListConfig?.searchInputGroups?.map((group) => [
				group.uuid,
				group,
			]),
		);
		for (const group of mod.caseListConfig?.searchInputGroups ?? []) {
			const share = groupShares.get(group.uuid);
			const base =
				share !== undefined && !share.headingWins
					? makeTranslationUnitId("search-input", share.field.uuid, "label")
					: searchInputGroupLabelUnitId(group.uuid);
			add(
				!search,
				{ kind: "search-input-group", moduleUuid, groupUuid: group.uuid },
				group.uuid,
				"searchGroupHeading",
				[...path, "Search", group.label],
				share !== undefined && !share.headingWins
					? share.field.label
					: group.label,
				base,
			);
		}
		if (mod.caseListConfig !== undefined)
			for (const [key, group] of searchHeadingWordingKeys(mod.caseListConfig))
				add(
					!search,
					{ kind: "search-input-group", moduleUuid, groupUuid: group.uuid },
					moduleUuid,
					"searchGroupLookupWording",
					[...path, "Search", group.label],
					"",
					undefined,
					key,
				);
		for (const input of mod.caseListConfig?.searchInputs ?? []) {
			const hidden = !search || input.kind === "hidden";
			const field = {
				kind: "search-input",
				moduleUuid,
				searchInputUuid: input.uuid,
			} as const;
			const fieldPath = [...path, input.label];
			// Every visible input can gain or lose a generated search check
			// as its filter changes. Its own wording stays with the input.
			add(hidden, field, input.uuid, "promptValidation", fieldPath, "");
			for (const [role, slot] of [
				["promptLabel", "label"],
				["promptHint", "hint"],
				["promptRequired", "required-message"],
			] as const) {
				const id = makeTranslationUnitId("search-input", input.uuid, slot);
				const base =
					slot === "required-message" &&
					input.kind !== "hidden" &&
					input.required &&
					input.required.message === undefined
						? makeTranslationUnitId("system", "search-required", "default")
						: id;
				const original = all.get(base);
				const share = sharedFields.get(input.uuid);
				const heading =
					slot === "hint" && share?.headingWins
						? searchGroups.get(share.winningHeading)
						: undefined;
				const effectiveBase =
					heading === undefined
						? base
						: heading.hint === undefined
							? undefined
							: searchInputGroupHintUnitId(heading.uuid);
				const source = heading === undefined ? original?.source : heading.hint;

				add(
					!search ||
						(hidden && slot === "required-message") ||
						!original ||
						(slot === "label" && share !== undefined),
					field,
					input.uuid,
					role,
					fieldPath,
					typeof source === "string" ? source : "",
					effectiveBase,
				);
			}
		}
		if (mod.formsFromMenu)
			for (const formUuid of menuFormUuidsOf(doc, moduleUuid))
				add(
					false,
					owner,
					formUuid,
					"submitButton",
					[...path, doc.forms[formUuid].name],
					"",
					undefined,
					moduleUuid,
				);
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const form = doc.forms[formUuid];
			if (!form) continue;
			const formOwner = { kind: "form", moduleUuid, formUuid } as const;
			const formPath = [...path, form.name];
			add(
				registration?.kind !== "after-empty-search" ||
					registration.formUuid !== formUuid,
				formOwner,
				formUuid,
				"registrationMenuTitle",
				formPath,
				form.name,
				makeTranslationUnitId("form", formUuid, "name"),
			);
			add(
				false,
				formOwner,
				formUuid,
				"formTitle",
				formPath,
				form.name,
				makeTranslationUnitId("form", formUuid, "name"),
			);
			const badge = form.badge?.kind === "text" ? form.badge.text : undefined;
			add(
				badge === undefined ||
					(registration?.kind === "after-empty-search" &&
						registration.formUuid === formUuid),
				formOwner,
				formUuid,
				"formBadgeText",
				formPath,
				badge ?? "",
				badge === undefined
					? undefined
					: makeTranslationUnitId("form", formUuid, "badge"),
			);
			// A form's own submit wording is the default the worker wording overrides,
			// as HQ's app translations override a form's `submit_label`.
			add(
				false,
				formOwner,
				formUuid,
				"submitButton",
				formPath,
				form.submitLabel?.text ?? "Submit",
				form.submitLabel === undefined
					? undefined
					: makeTranslationUnitId("form", formUuid, "submit-label"),
			);
		}
	}
	return out;
}
