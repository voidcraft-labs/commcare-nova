import {
	detailTabForColumn,
	detailTabSearchChildType,
} from "@/lib/domain/detailTabs";
import { searchOrderResetPosition } from "@/lib/domain/searchOrder";
/**
 * Compact blueprint-summary renderer. Walks `BlueprintDoc` directly and
 * emits domain-vocabulary text (`field`, `kind`, `caseWrite`) — no
 * CommCare wire terms. The SA prompt composer and the MCP `get_app`
 * tool both consume this so the two surfaces show one canonical
 * domain-vocabulary view of an app.
 */

import { projectFormExpression } from "@/lib/doc/expressionText";
import {
	countFieldsUnder,
	orderedFieldUuids,
	orderedFormUuids,
} from "@/lib/doc/fieldWalk";
import { unwrittenProperties } from "@/lib/doc/unwrittenProperties";
import type {
	BlueprintDoc,
	Column,
	Expression,
	FormLinkTarget,
	Module,
	SearchFilterOrder,
	SearchFilterTarget,
	SearchInputDef,
	Uuid,
} from "@/lib/domain";
import {
	assignedLocationUuids,
	caseListRegistrationReturnOf,
	childModuleUuids,
	columnOnList,
	declaredPlatforms,
	fieldCaseWriteViews,
	formLinkDestination,
	isContainer,
	isOwnerOnlyCaseSearchConfig,
	menuAbove,
	moduleShowsFormsInMenuAbove,
	moduleSiblingUuids,
	moduleUuidOfForm,
	orderedColumns,
	orderedLocationProperties,
	orderedOrganizationLevels,
	orderedPersonas,
	orderedUserProperties,
	orderedUserTypes,
	ownRecordValue,
	platformDeclarationLabel,
	searchWorkflow,
	tileCellFor,
	userPropertiesOf,
	userTypesOf,
} from "@/lib/domain";
import { projectProseTemplate } from "@/lib/domain/prose";
import { ANDROID_APP_NAMES } from "@/lib/domain/requiredAndroidApps";
import { formCasePlacementReads } from "./authoring/casePlacementWords";
import {
	queryRepeatRows,
	queryRepeatRowsKept,
} from "./authoring/fieldBehavior";
import { unwrittenPropertiesReminder } from "./systemReminder";
import { DISPLAY_SLOT_NAMES } from "./tools/case-search-config/shared";
import { moduleAdvancedRead } from "./tools/getModule";

/**
 * Render a field and its children as nested bullet lines. Shows `id`,
 * `kind`, and the `label` / `caseWrite` hints when present. Nested
 * containers indent their children by two spaces per level so depth is
 * visually obvious.
 */
function summarizeField(
	doc: BlueprintDoc,
	uuid: Uuid,
	indent: string,
): string | undefined {
	const field = doc.fields[uuid];
	if (!field) return undefined;
	// `label` is absent on hidden, `caseWrite` is absent on
	// structural/media kinds and on non-case fields — render each
	// piece only when it's meaningful.
	const pieces: string[] = [
		`${indent}- ${field.id} [uuid ${field.uuid}] (${field.kind})`,
	];
	// `label` is a `ProseTemplate`, so it has to be projected against the
	// owning document rather than interpolated — a template dropped into a
	// template literal stringifies to `[object Object]`, which would make
	// every field in the app indistinguishable to whoever reads this summary.
	if ("label" in field && field.label) {
		pieces[0] += `: "${projectProseTemplate(field.label, doc).text}"`;
	}
	// Every place the answer is saved, read off the form's case changes.
	for (const view of fieldCaseWriteViews(doc, uuid))
		pieces[0] += ` → ${view.fromLinkedRecord ? view.via?.map((step) => step.identifier).join("/") : view.caseType}.${view.property}`;
	const rows = queryRepeatRows(doc, field);
	if (rows !== undefined)
		pieces[0] += ` [rows ${rows === "set-when-opened" ? "set when opened" : "follow query"}${queryRepeatRowsKept(field) ? ", kept" : ""}]`;
	if (isContainer(field)) {
		const children = orderedFieldUuids(doc, uuid);
		const childLines = children
			.map((c) => summarizeField(doc, c, `${indent}  `))
			.filter((s): s is string => typeof s === "string");
		if (childLines.length > 0) pieces.push(childLines.join("\n"));
	}
	return pieces.join("\n");
}

/** A form's open or close condition, printed in its own slot. */
function formConditionText(
	doc: BlueprintDoc,
	formUuid: Uuid,
	slot: "form_open_condition" | "form_close_condition",
	value: Expression,
): string {
	return projectFormExpression(
		doc,
		{ entity: "form", uuid: formUuid, slot },
		value,
		"unavailable",
	).text;
}

/** Where one of a form's links goes, as the after-submit line names it. */
function linkTargetText(
	doc: BlueprintDoc,
	formUuid: Uuid,
	target: FormLinkTarget,
): string {
	const destination = formLinkDestination(doc, formUuid, target);
	if (destination === undefined) return "a missing target";
	return destination.kind === "this-form"
		? "this form again"
		: `${destination.kind} "${destination.name}"`;
}

/** A form's after-submit destinations, in the order they run, and its
 *  otherwise; `undefined` for a form without destinations. */
function afterSubmitLine(
	doc: BlueprintDoc,
	formUuid: Uuid,
): string | undefined {
	const form = doc.forms[formUuid];
	const links = form?.formLinks ?? [];
	if (form === undefined || links.length === 0) return undefined;
	const destinations = links
		.map((link) => linkTargetText(doc, formUuid, link.target))
		.join(", ");
	const otherwise = form.otherwise;
	const tail =
		otherwise === undefined
			? ""
			: `; otherwise: ${otherwise.kind === "destination" ? otherwise.destination : linkTargetText(doc, formUuid, otherwise.target)}`;
	return `    destinations: ${destinations}${tail}`;
}

/** Summarize one form: name, uuid, type, field count, nested field list. */
function summarizeForm(doc: BlueprintDoc, formUuid: Uuid): string {
	const form = doc.forms[formUuid];
	if (!form) return `  - Missing form [uuid ${formUuid}]`;
	const count = countFieldsUnder(doc, formUuid);
	const offTheMenu = form.hiddenFromMenu === true ? " [off the menu]" : "";
	const header = `  - Form "${form.name}" [uuid ${formUuid}] (${form.type}, ${count} field${count === 1 ? "" : "s"})${offTheMenu}`;
	const extras: string[] = [];
	if (form.postSubmit) extras.push(`    post_submit: ${form.postSubmit}`);
	const afterSubmit = afterSubmitLine(doc, formUuid);
	if (afterSubmit !== undefined) extras.push(afterSubmit);

	// The conditions print as the form logic `updateForm` accepts, through
	// the printer, with field names projected from their identities.
	if (form.type === "registration" && form.openCondition !== undefined)
		extras.push(
			`    open when: ${formConditionText(doc, formUuid, "form_open_condition", form.openCondition)}`,
		);
	if (form.closeCondition !== undefined)
		extras.push(
			`    close when: ${formConditionText(doc, formUuid, "form_close_condition", form.closeCondition)}`,
		);
	// A published app keeps this form's own case where it recorded it.
	const own = form.caseOperations?.find(
		(operation) => operation.action === "own",
	);
	if (own?.placement !== undefined) {
		const kept = formCasePlacementReads(doc, formUuid).operations[own.uuid];
		if (kept !== undefined)
			extras.push(`    own case kept in ${kept.placement}`);
	}
	const topLevelFields = orderedFieldUuids(doc, formUuid);
	const fieldSummary =
		topLevelFields.length > 0
			? topLevelFields
					.map((u) => summarizeField(doc, u, "    "))
					.filter((s): s is string => typeof s === "string")
					.join("\n")
			: "    (no fields)";
	return [header, ...extras, fieldSummary].join("\n");
}

/**
 * Summarize a module's case list — selection behavior plus every column and search input
 * carries its `uuid`, the SA-facing handle for the atomic-op tools
 * (`updateCaseListColumn`, `removeCaseListColumn`,
 * `reorderCaseListColumns`, and the search-input parallels). Surfacing
 * the uuids in the prompt-time summary lets the SA target follow-up
 * edits without a `getModule` round-trip after a fresh-session edit
 * resume.
 *
 * Returns `undefined` when the module has no case-list config (survey-
 * only modules; freshly created case-carrying modules). Caller
 * concatenates only when a section was produced.
 */
function summarizeCaseList(mod: Module): string | undefined {
	const config = mod.caseListConfig;
	if (config === undefined) return undefined;
	if (
		config.columns.length === 0 &&
		config.searchInputs.length === 0 &&
		config.selection === undefined &&
		!config.calculatedSorts?.length &&
		config.selection === undefined &&
		config.searchFilters === undefined &&
		config.searchCondition === undefined
	) {
		return undefined;
	}
	const lines: string[] = ["    case_list:"];
	const context = config.contextAboveForm;
	if (context) {
		const source =
			context.kind === "line"
				? "one line from the chosen case"
				: context.kind === "own-tile"
					? "this Results tile"
					: `Results tile of menu ${context.moduleUuid}`;
		lines.push(
			`      above forms: ${source}${context.kind !== "line" && context.expandDetails ? " with expandable Details" : ""}`,
		);
	}
	if (config.detailTile)
		lines.push("      Details layout: tile in Web Apps, rows on Android");
	if (config.selection !== undefined) {
		lines.push(
			`      selection: ${config.selection.autoSelect ? "automatically chooses up to" : "workers choose up to"} ${config.selection.maximum} ${config.selection.maximum === 1 ? "case" : "cases"} before continuing`,
		);
	}
	if (config.tile !== undefined) {
		lines.push(
			`      layout: tile${config.tile.namedSlots ? " with named image and text positions" : ""}${config.tile.persistOnForms === true ? " (kept on screen once its case is chosen)" : ""}`,
		);
		// Grouping changes what a placement MEANS — a cell in the header band
		// is drawn once per group, from the group's first case — so a read
		// surface that reported the cells without it would have the model
		// rearranging a tile it does not know the shape of. Both consequences
		// it cannot infer ride along for the same reason.
		const grouping = config.tile.grouping;
		if (grouping !== undefined) {
			lines.push(
				`      grouped_by: ${grouping.identifier} connection${grouping.key === "case-type" ? " (connected case type)" : grouping.key === "relationship" ? " (connection kind)" : ""}, top ${grouping.headerRows === 1 ? "row is" : `${grouping.headerRows} rows are`} the group heading (drawn once per group from its first case; choosing a group opens that first case; cases with no ${grouping.identifier} connection are one group)`,
			);
		}
	}
	// Each screen reads its OWN sequence: the summary is what the SA reasons
	// about arrangement from, so a storage-order read would have it move the
	// wrong row.
	const results = orderedColumns(config, "list").filter(
		(column) => column.visibleInList !== false,
	);
	const details = orderedColumns(config, "detail").filter(
		(column) => column.visibleInDetail !== false,
	);
	if (results.length > 0) {
		lines.push("      results:");
		for (const col of results) {
			// A placement is reported only where the tile actually draws it, so
			// `tileCellFor` decides here exactly as it does for the wire. A stored
			// cell the layout does not draw is deliberately silent: telling the
			// model a field sits at 4,0 when nothing renders there makes it reason
			// around an obstacle that is not on the grid.
			lines.push(
				`        - ${formatColumn(col, tilePlace(tileCellFor(col, config.tile)))}`,
			);
		}
	}
	if (details.length > 0) {
		lines.push("      details:");
		for (const col of details) {
			const tab = detailTabForColumn(config, col.uuid);
			if (tab?.startColumnUuid === col.uuid) {
				const row = tab.rowSource;
				const type = detailTabSearchChildType(tab);
				const records =
					row?.kind === "children"
						? ` (open ${type} children)`
						: row
							? ` (records from ${row.rows.kind})`
							: "";
				lines.push(
					`        tab ${tab.title}${records}${tab.displayCondition ? " (shown conditionally)" : ""}`,
				);
			}
			const use = tab?.orderFields?.includes(col.uuid)
				? " (orders tab rows; hidden)"
				: "";
			lines.push(
				`        - ${formatColumn(col, tilePlace(config.detailTile?.cells[col.uuid]))}${columnOnList(col) ? "" : " (not on the list)"}${use}`,
			);
		}
	}
	const offScreen = orderedColumns(config, "list").filter(
		(column) =>
			column.visibleInList === false && column.visibleInDetail === false,
	);
	const dormant = offScreen.filter(columnOnList);
	const offTheList = offScreen.filter((column) => !columnOnList(column));
	if (dormant.length > 0) {
		// A list with no tile layout keeps every column a field, so its search
		// matches these; a tile list keeps them off the tile and its search does
		// not (`lib/domain/caseListOrder.ts`, rule 1).
		lines.push(
			config.tile === undefined
				? "      saved_off_screen (the list's search matches these):"
				: "      saved_off_screen:",
		);
		for (const col of dormant) {
			lines.push(`        - ${formatColumn(col, "")}`);
		}
	}
	if (offTheList.length > 0) {
		lines.push("      saved_off_the_list:");
		for (const col of offTheList) {
			lines.push(`        - ${formatColumn(col, "")}`);
		}
	}
	// Priority decides the order across column rules and independent
	// calculations alike. Two column rules may share one (two carriers), and
	// Results position breaks that tie, which is what the author sees, so the
	// walk starts in the Results sequence and leans on `sort` being stable. The
	// order plan every export and Preview read
	// (`lib/domain/caseListOrder.ts::caseListOrderPlan`) ties the same way, and
	// a tied pair the SA reads here has to match what it emits.
	const orderRules = [
		...orderedColumns(config, "list").flatMap((col) =>
			col.sort === undefined
				? []
				: [
						{
							priority: col.sort.priority,
							line: `${col.uuid}: "${col.header}"`,
							sort: col.sort,
							menuPosition: col.sort.menuPosition,
							name:
								col.sort.label === undefined ? "" : sortByName(col.sort.label),
						},
					],
		),
		...(config.calculatedSorts ?? []).map((rule) => ({
			priority: rule.priority,
			line: `${rule.uuid}: ${rule.label === undefined ? "unnamed calculation" : `calculation ${JSON.stringify(rule.label)}`}`,
			sort: rule,
			menuPosition: undefined,
			// A calculation's name is the handle in its line.
			name: "",
		})),
	].sort((a, b) => a.priority - b.priority);
	if (orderRules.length > 0) {
		lines.push("      default_order:");
		for (const { line, sort, menuPosition, name } of orderRules) {
			const comparison = sort.comparator
				? `, compare as ${sort.comparator}`
				: "";
			const blanks = sort.blanks ? `, blanks ${sort.blanks}` : "";
			const position =
				menuPosition === undefined ? "" : `, menuPosition ${menuPosition}`;
			lines.push(
				`        - ${line} (${sort.direction === "asc" ? "ascending" : "descending"}${comparison}${blanks}${position}${name})`,
			);
		}
	}
	if (config.searchInputs.length > 0) {
		lines.push("      search_inputs:");
		for (const input of [...config.searchInputs]) {
			lines.push(`        - ${formatSearchInput(input)}`);
		}
	}
	// With no stored search condition the one condition is both surfaces,
	// and the line stays as every existing app's summary has it.
	if (config.searchCondition === undefined) {
		if (config.filter !== undefined)
			lines.push(`      filter: (predicate kind: ${config.filter.kind})`);
	} else {
		if (config.filter !== undefined)
			lines.push(
				`      list_filter (device list only): (predicate kind: ${config.filter.kind})`,
			);
		lines.push(
			`      search_condition (online search only): ${
				config.searchCondition.kind === "match-all"
					? "all records"
					: `(predicate kind: ${config.searchCondition.kind})`
			}`,
		);
	}
	if (config.searchFilters !== undefined) {
		lines.push("      search_filters:");
		const resetIndex = searchOrderResetPosition(config.searchFilters);
		for (const [index, filter] of config.searchFilters.entries())
			lines.push(
				`        - ${filter.uuid}: ${
					"target" in filter
						? searchFilterTargetText(filter.target)
						: filter.kind === "order"
							? `order ${filter.order.map(orderTermText).join(", then ")}${index < resetIndex ? " (overridden by a later order filter)" : ""}`
							: filter.kind === "request-record-type"
								? `request records of type ${filter.caseType}`
								: filter.kind === "match-all"
									? "include every record matched by the other filters"
									: `follow the record ID in ${filter.property}`
				}`,
			);
	}
	return lines.join("\n");
}

/** One term of a search's server order, as the SA reads it. */
function orderTermText(term: SearchFilterOrder[number]): string {
	if (term.comparison === "discarded")
		return `saved order on ${term.property} (replaced by later index fallback)`;
	if (term.comparison === "indexed-fallback")
		return `${term.property} as number, date, then text, ${term.direction}, missing last (replaces earlier orders)`;
	return `${term.property} as ${term.comparison}, ${term.direction}`;
}

/** What one search filter matches, as the SA reads it. */
function searchFilterTargetText(target: SearchFilterTarget): string {
	const through =
		"ancestors" in target && target.ancestors !== undefined
			? ` of the ${target.ancestors.map((step) => step.identifier).join("'s ")} case`
			: "";
	switch (target.kind) {
		case "property":
			return `property ${target.property}${through}`;
		case "record-id":
			return "the record's id";
		case "record-name":
			return `the record's name${through}`;
		case "attribute":
			return `the record's ${target.attribute}${through}`;
		case "owner":
			return "the record's owner";
		case "excluded-owners":
			return target.placement === "search-setting"
				? "owners left out of the online matches (search setting)"
				: "owners left out of the online matches (default filter)";
		case "project-space":
			return "the project space";
		case "requested-type":
			return "an additional record type Search requests";
		case "related-id-property":
			return "the property holding related record IDs";
		case "result-order":
			return "the order in which Search returns records";
		case "include-related-records":
			return "include related records when the result is nonempty";
		case "link":
			return `the record linked as ${target.identifier}`;
	}
}

/**
 * The ` @ x,y WxH <horizontal> <vertical> <size>` suffix for a column that
 * DRAWS a square, or `""`. Every cell states its alignment and size, so the
 * three always follow the rectangle.
 *
 * `tileCellFor` decides, exactly as the three emission paths do, so the SA is
 * never told a field occupies a square the wire leaves empty. A placement
 * reported for a column the tile does not draw would make the model route
 * around an obstacle that is not on the grid, and refuse its own next layout
 * for an overlap that does not exist. Rearranging a tile means knowing every
 * OTHER cell — two may never overlap — so the drawn ones are reported in full
 * rather than withheld.
 *
 * A case list with no drawn placements renders byte-identically to before,
 * which keeps every untiled app's prompt prefix cacheable.
 */
function tilePlace(cell: ReturnType<typeof tileCellFor>): string {
	return cell === undefined
		? ""
		: ` @ ${cell.x},${cell.y} ${cell.width}x${cell.height} ${cell.horizontalAlign} ${cell.verticalAlign} ${cell.fontSize}`;
}

/** A property column's property, after each link of its walk to the case
 *  above where it reads one: `parent > address`. */
function columnRead(col: Exclude<Column, { kind: "calculated" }>): string {
	const links = (col.via ?? []).map((step) =>
		step.throughCaseType === undefined
			? step.identifier
			: `${step.identifier} (${step.throughCaseType})`,
	);
	return [...links, col.field].join(" > ");
}

/** One-line column summary — uuid + kind + header + per-kind hint, plus the
 *  tile placement suffix the caller resolved (empty on Details, which is never
 *  a tile). */
function formatColumn(col: Column, place: string): string {
	const body =
		col.kind === "calculated"
			? `(${col.kind}) "${col.header}"`
			: `(${col.kind}) ${columnRead(col)} → "${col.header}"`;
	return `${col.uuid}: ${body}${place}`;
}

/**
 * One-line search-input summary — uuid + kind + name + label, then the
 * prompt slots a visible input carries as bare markers, so the SA can see
 * that a hint, a required condition, a check, lookup choices, or a search
 * for blank exist without re-reading the module.
 */
function formatSearchInput(input: SearchInputDef): string {
	if (input.kind === "hidden") {
		return `${input.uuid}: (hidden) ${input.name} (${input.value === undefined ? "no value" : "system value"}, "${input.label}")`;
	}
	const body =
		input.kind === "simple"
			? `(simple) ${input.name} → ${input.property} (${input.type}, "${input.label}")`
			: input.kind === "parameter"
				? `(project search) ${input.name} (${input.type}, "${input.label}", ${input.sendAnswer ? "sent with the request" : "used by other values"})`
				: `(advanced) ${input.name} (${input.type}, "${input.label}")`;
	const markers: string[] = [];
	if (input.hint !== undefined) markers.push("hint");
	if (input.required !== undefined) {
		markers.push(
			input.required.when === undefined ? "required" : "required when",
		);
	}
	if (input.validation !== undefined) markers.push("check");
	if ("options" in input) {
		markers.push(
			input.options.kind === "restored-case-names"
				? `${input.options.status ?? "open"} ${input.options.caseType} names from the worker’s records`
				: input.options.kind === "query"
					? "choices from a device data query"
					: input.options.sortColumnId === undefined
						? "lookup choices"
						: `lookup choices sorted by column ${input.options.sortColumnId}`,
		);
	}
	if (input.allowBlank === true) markers.push("finds blank");
	if (input.hidden === true) markers.push("hidden in Web Apps");
	const suffix = markers.length === 0 ? "" : ` [${markers.join(", ")}]`;
	return `${input.uuid}: ${body}${suffix}`;
}

/**
 * Summarize a module's case-search config in one line so a fresh-
 * session SA reading the edit-mode prompt can confirm which display
 * labels are set and whether any advanced filters are authored
 * without a `getModule` round-trip. Returns `undefined` when the
 * module has no case-search config — caller concatenates only when a
 * section was produced.
 *
 * Output shape:
 *
 *   `case_search: display={titleSet,subtitleSet,…} advanced={requestOrder, excludedOwnerIds|none} workflow=<searchFirst|skipToResults|listFirst|listFirstWithDefaultResults>[, forms read it]`
 *
 * Display cluster summary: comma-separated list of the slot names that
 * are non-undefined; `none` when every slot is cleared. Advanced
 * cluster summary: the server order and the excluded-owners rule that are
 * set, or `none`. `workflow=`
 * is what the menu opens on, as `setCaseSearchAdvanced.searchWorkflow`
 * names it, followed by `forms read it` when the menu's forms read the
 * search. The one-liner stays at a fixed width to keep the prompt cheap.
 */
function summarizeCaseSearch(
	doc: BlueprintDoc,
	mod: Module,
): string | undefined {
	const config = mod.caseSearchConfig;
	if (config === undefined) return undefined;
	if (isOwnerOnlyCaseSearchConfig(config)) {
		return "    case_search: disabled owner-availability={excludedOwnerIds}";
	}
	// Both summaries iterate the source-of-truth tuples that the SA
	// tool surface partitions on. A new slot landing on either tuple
	// flows into the SA's app-state summary here automatically — no
	// per-slot `config.foo !== undefined` check to drift out of sync
	// with the schema.
	const setDisplaySlots = DISPLAY_SLOT_NAMES.filter(
		(slot) => config[slot] !== undefined,
	);
	const displaySummary =
		setDisplaySlots.length === 0
			? "display={none}"
			: `display={${setDisplaySlots.join(", ")}}`;
	const advancedSlots = [
		...(config.requestOrder !== undefined ? ["requestOrder"] : []),
		...(config.excludedOwnerIds !== undefined ? ["excludedOwnerIds"] : []),
	];
	const advancedSummary = `advanced={${advancedSlots.length === 0 ? "none" : advancedSlots.join(", ")}}`;
	const workflowSummary = `workflow=${searchWorkflow(config)}${config.formsReadSearch === true ? ", forms read it" : ""}${config.searchOnClear === true ? ", clearing runs a new search on desktop Web Apps" : ""}${config.resultRecordTypes === "primary-only" ? ", standalone Search offers the main record type" : ""}`;
	const service = config.projectSearch;
	const source = service
		? ` supplied by ${doc.appSettings.projectSearches?.[service.searchUuid]?.name ?? "project space"} (${service.searchUuid}), named values ${service.defaults.map((row) => row.name + " (" + row.uuid + ")").join(", ") || "none"}`
		: "";
	return `    case_search: ${displaySummary} ${advancedSummary} ${workflowSummary}${source}`;
}

/**
 * The menu's registration from the case list, on the module: the form the
 * results offer after a search finds nothing and the button's text, or the
 * form of another menu the list always offers and where a worker goes after
 * registering from it (`caseListRegistrationReturnOf`).
 */
function summarizeCaseListRegistration(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	mod: Module,
): string | undefined {
	const slot = mod.caseListRegistrationForm;
	if (slot === undefined) return undefined;
	const form = doc.forms[slot.formUuid];
	const formName = form?.name ?? slot.formUuid;
	if (slot.kind === "after-empty-search")
		return `    case list registration: ${formName} ("${slot.label ?? formName}")${slot.afterSubmit === "new-case" ? (form?.postSubmit === "firstMenu" ? "; after registering: first menu" : "; after registering: continue with the new case") : ""}`;
	const formModuleUuid = moduleUuidOfForm(doc, slot.formUuid);
	const menuName =
		formModuleUuid === undefined
			? ""
			: (doc.modules[formModuleUuid]?.name ?? "");
	const returnTo = caseListRegistrationReturnOf(doc, moduleUuid);
	const after =
		returnTo?.kind === "own"
			? "follows the form's own after submit"
			: returnTo?.kind === "new-case"
				? "on with the new case"
				: "back to the list";
	const target =
		slot.target?.kind === "created-case"
			? ` for the record created by ${slot.target.operationUuid}`
			: slot.target?.kind === "chosen-parent"
				? ` for the parent selected in "${doc.modules[slot.target.moduleUuid]?.name ?? ""}"`
				: "";
	const visibility =
		slot.showWhen?.kind === "empty-search"
			? " after an empty search"
			: slot.showWhen?.kind === "condition"
				? " when its button condition is met"
				: "";
	return `    case list offers "${formName}" (in "${menuName}")${target}${visibility}; after submit: ${after}`;
}

/** Where a module that shows its forms in the menu above lists them. */
function formsInMenuAboveInfo(doc: BlueprintDoc, moduleUuid: Uuid): string {
	if (!moduleShowsFormsInMenuAbove(doc.modules[moduleUuid])) return "";
	const above = menuAbove(doc, moduleUuid);
	const where =
		above.kind === "first-menu" ? "the app's first menu" : `"${above.name}"`;
	return ` [forms show in ${where} (no screen of its own)]`;
}

function indentBlock(block: string, indent: string): string {
	return block
		.split("\n")
		.map((line) => `${indent}${line}`)
		.join("\n");
}

/** Summarize a module: menu placement, name, case type, forms. */
function summarizeModule(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	indent = "",
): string {
	const mod = doc.modules[moduleUuid];
	if (!mod) return `${indent}- Missing module [uuid ${moduleUuid}]`;
	const caseInfo = mod.caseType ? ` (case_type: ${mod.caseType})` : "";
	const advanced = moduleAdvancedRead(doc, moduleUuid);
	const advancedInfo =
		advanced === null
			? ""
			: advanced.kept
				? " [advanced, kept]"
				: " [advanced]";
	const listInMenu =
		mod.caseListMenuItem === undefined ? "" : " [case list in menu]";
	const offTheMenu = mod.hiddenFromMenu === true ? " [off the menu]" : "";
	const parentInfo =
		mod.parentModuleUuid === undefined
			? " [top-level menu]"
			: ` [child menu of uuid ${mod.parentModuleUuid}]`;
	const header = `${indent}- Module "${mod.name}" [uuid ${moduleUuid}]${parentInfo}${caseInfo}${advancedInfo}${listInMenu}${offTheMenu}${formsInMenuAboveInfo(doc, moduleUuid)}${mod.menuLayout === "grid" ? " (individual grid layout)" : ""}`;
	const sections: string[] = [header];
	const caseList = summarizeCaseList(mod);
	if (caseList) sections.push(indentBlock(caseList, indent));
	const caseSearch = summarizeCaseSearch(doc, mod);
	if (caseSearch) sections.push(indentBlock(caseSearch, indent));
	const registration = summarizeCaseListRegistration(doc, moduleUuid, mod);
	if (registration) sections.push(indentBlock(registration, indent));
	const formUuids = orderedFormUuids(doc, moduleUuid);
	const forms = formUuids.map((fUuid) => summarizeForm(doc, fUuid)).join("\n");
	if (forms) sections.push(indentBlock(forms, indent));
	return sections.join("\n");
}

/**
 * Produce the compact text summary of the app that lands in the SA's
 * edit-mode prompt. Reads from the normalized doc directly.
 */
export function summarizeBlueprint(doc: BlueprintDoc): string {
	const lines: string[] = [];

	lines.push(`### App: "${doc.appName}"`);
	if (doc.connectRoles.length)
		lines.push(`Connect roles: ${doc.connectRoles.join(", ")}`);
	lines.push(
		`Menu layouts: first menu ${doc.appSettings.firstMenuLayout ?? "list"}, other menus ${doc.appSettings.formMenuLayout ?? "list"}`,
		`Automatic location on Android: ${doc.connectRoles.length > 0 ? "on for all forms through Connect" : doc.appSettings.captureLocation ? "on for all forms" : "chosen by each form"}`,
		`Form lists: saved forms ${doc.appSettings.showSavedForms ? "on" : "off"}, incomplete forms ${doc.appSettings.showIncompleteForms ? "on" : "off"}`,
	);
	if (doc.appSettings.caseSharing === true)
		lines.push(
			"Case sharing: on. A new case a form gives the default owner goes to the worker's case-sharing group.",
		);
	if (doc.appSettings.requiredAndroidApps?.length)
		lines.push(
			`Workers on Android need ${doc.appSettings.requiredAndroidApps.map((app) => ANDROID_APP_NAMES[app]).join(", ")}.`,
		);
	lines.push(`Runs on: ${platformDeclarationLabel(declaredPlatforms(doc))}`);

	if (doc.caseTypes?.length) {
		lines.push("");
		lines.push("**Case types:**");
		for (const ct of doc.caseTypes) {
			const props = ct.properties.map((p) => p.name).join(", ");
			const parentInfo = ct.parent_type ? ` (child of ${ct.parent_type})` : "";
			lines.push(`- ${ct.name}${parentInfo}: ${props}`);
		}
	}

	const organizationLevels = orderedOrganizationLevels(doc);
	const locationProperties = orderedLocationProperties(doc);
	if (organizationLevels.length > 0 || locationProperties.length > 0) {
		lines.push("");
		lines.push("**Organization:**");
		if (organizationLevels.length > 0) {
			lines.push("  levels:");
			for (const level of organizationLevels) {
				lines.push(
					`    - "${level.name}" [uuid ${level.uuid}, code ${level.code}]${level.parentLevelUuid === undefined ? " root" : ` parent uuid ${level.parentLevelUuid}`}${level.caseFlow.workers === "assigned" ? " holds workers" : " no workers"}${level.caseFlow.ownsCases ? " owns cases" : " owns no cases"} case_flow=${JSON.stringify(level.caseFlow)} address_book=${JSON.stringify(level.addressBook)}`,
				);
			}
		}
		if (locationProperties.length > 0) {
			lines.push("  place_information:");
			for (const property of locationProperties) {
				lines.push(
					`    - ${property.slug}: ${JSON.stringify(property.label)} [uuid ${property.uuid}]${property.required === true ? " required" : ""}${property.choices === undefined ? "" : ` choices=${JSON.stringify(property.choices)}`}${property.levelUuids === undefined ? " all levels" : ` level_uuids=${JSON.stringify(property.levelUuids)}`}`,
				);
			}
		}
	}

	const userProperties = orderedUserProperties(doc);
	const userTypes = orderedUserTypes(doc);
	const personas = orderedPersonas(doc);
	if (
		userProperties.length > 0 ||
		userTypes.length > 0 ||
		personas.length > 0
	) {
		const propertyByUuid = userPropertiesOf(doc);
		const propertyOrder = new Map<string, number>(
			userProperties.map((property, index) => [property.uuid, index]),
		);
		const values = (bag: Record<string, string> | undefined) =>
			Object.entries(bag ?? {})
				.sort(
					([left], [right]) =>
						(propertyOrder.get(left) ?? Number.MAX_SAFE_INTEGER) -
							(propertyOrder.get(right) ?? Number.MAX_SAFE_INTEGER) ||
						left.localeCompare(right),
				)
				.map(
					([uuid, value]) =>
						`${ownRecordValue(propertyByUuid, uuid)?.slug ?? `<missing:${uuid}>`}=${JSON.stringify(value)} [property uuid ${uuid}]`,
				)
				.join(", ");
		lines.push("");
		lines.push("**Users and personas:**");
		if (userProperties.length > 0) {
			lines.push("  worker_information:");
			for (const property of userProperties) {
				lines.push(
					`    - ${property.slug}: ${JSON.stringify(property.label)} [uuid ${property.uuid}]${property.required === true ? " required" : ""}${property.choices === undefined ? "" : ` choices=${JSON.stringify(property.choices)}`}`,
				);
			}
		}
		if (userTypes.length > 0) {
			lines.push("  roles:");
			for (const role of userTypes) {
				const roleValues = values(role.values);
				lines.push(
					`    - "${role.name}" [uuid ${role.uuid}]${role.description === undefined ? "" : ` description=${JSON.stringify(role.description)}`}${roleValues === "" ? "" : ` values={${roleValues}}`}`,
				);
			}
		}
		if (personas.length > 0) {
			lines.push("  personas:");
			for (const persona of personas) {
				const role =
					persona.userTypeUuid === undefined
						? undefined
						: ownRecordValue(userTypesOf(doc), persona.userTypeUuid);
				const personaValues = values(persona.values);
				const locationUuids = assignedLocationUuids(persona.locations);
				lines.push(
					`    - "${persona.name}" [uuid ${persona.uuid}]${persona.description === undefined ? "" : ` description=${JSON.stringify(persona.description)}`}${role === undefined ? "" : ` role="${role.name}" [uuid ${role.uuid}]`}${personaValues === "" ? "" : ` overrides={${personaValues}}`}${locationUuids.length === 0 ? "" : ` locations=${JSON.stringify(locationUuids)} (first is main)`}`,
				);
			}
		}
	}

	lines.push("");
	lines.push("**Structure:**");
	// The authored preorder is rendered as the one-tier menu tree. Every
	// machine address remains a UUID; indentation is presentation only.
	for (const moduleUuid of moduleSiblingUuids(doc, null)) {
		lines.push(summarizeModule(doc, moduleUuid));
		for (const childUuid of childModuleUuids(doc, moduleUuid)) {
			lines.push(summarizeModule(doc, childUuid, "  "));
		}
	}

	// Ambient knowledge, not a finding: properties the app reads but no
	// form in it writes ride a closing system reminder so the SA holds
	// the fact while reasoning (get_app and the edit-mode prompt both
	// inherit this summary) without treating it as work to do or news
	// to announce.
	const unwritten = unwrittenProperties(doc);
	if (unwritten.length > 0) {
		lines.push("");
		lines.push(unwrittenPropertiesReminder(doc, unwritten));
	}

	return lines.join("\n");
}

/** A rule's name in the list's Sort by menu, as the summary's order line adds it. */
function sortByName(label: string): string {
	return `, "${label}" in Sort by`;
}
