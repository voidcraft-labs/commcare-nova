import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import type { AppTestScope } from "@/lib/db/appTests";
import {
	workerLocalizedValues,
	workerOutputOverrides,
} from "@/lib/doc/localizationWorkspace";
import {
	effectiveCaseTypes,
	type Module,
	moduleFormsReadSearch,
	orderedColumns,
	tileCellOnlyOnAndroid,
	type Uuid,
} from "@/lib/domain";
import { resolveCaseFormContext } from "@/lib/domain/caseFormContext";
import { availableDetailTabs } from "@/lib/domain/detailTabs";
import type { CaseQueryReading } from "@/lib/domain/expression/temporalType";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { lookupReadTypes } from "@/lib/domain/lookupRead";
import { projectProseTemplate } from "@/lib/domain/prose";
import {
	searchResultDetailColumns,
	showsSearchResultOnDetail,
} from "@/lib/domain/searchResultDetail";
import { locationFixtureRows } from "@/lib/organization/footprint";
import { caseColumnLabel } from "../caseColumnLabel";
import { ordinaryCaseResultCell } from "../caseMap";
import { parentCaseConstraint } from "../caseSelectionNavigation";
import { tileResultsColumns } from "../caseTileRendering";
import {
	type ColumnDisplayContext,
	calculatedColumnContext,
	projectCalculatedValue,
	projectColumnDisplay,
	resolveCalculatedTemporalType,
} from "../columnDisplay";
import {
	androidSearchResultColumns,
	projectAndroidSearchResultColumns,
} from "../engine/androidSearchResultColumns";
import {
	projectedSearchColumns,
	readCaseData,
	readDetailRecordsPage,
} from "../engine/caseDataBindingHelpers";
import { localDeviceCasePatch } from "../engine/caseDatabasePatch";
import { previewCaseListOrderLocale } from "../engine/caseListOrder";
import { previewSessionValues } from "../engine/identity";
import {
	previewCaseStoreBindings,
	withSearchInputExpressionValues,
} from "../engine/runtimeBindings";
import {
	restoreSearchCalculation,
	searchResultDetailProjection,
	submittedSearchResultDetailAnswers,
} from "../engine/searchResultDetailProjection";
import { detailSearchSnapshot } from "../engine/searchResultsSnapshot";
import { recordsReadSearch, searchedReading } from "../engine/serverSearchRead";
import {
	columnOutputWording,
	projectLocalizedCaseProperties,
	relatedColumnProperties,
} from "../localizedCaseProperties";
import {
	previewMenuCaseContext,
	previewSelectionsBefore,
} from "../menuProjection";
import { previewPinnedCaseTile } from "../pinnedCaseTile";
import { previewPlatformRules } from "../platform";
import {
	projectWorkerColumn,
	projectWorkerModule,
	workerDetailTabTitle,
} from "../workerModule";
import { type AppTestContext, appTestSearchResultWorld } from "./context";
import { readingSurface } from "./dataRefusal";
import { AppTestActionError } from "./errors";
import type { AppTestScreen, AppTestSessionState } from "./types";

type RecordsScreen = Extract<AppTestScreen, { kind: "records" }>;

/** Details addresses the selected identity, not its old Results page/filter. */
export async function appTestDetails(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
) {
	const screen = state.screen;
	if (screen.kind !== "details")
		throw new AppTestActionError("Open record details first.");
	const mod = projectWorkerModule(
		context.doc,
		context.language,
		screen.moduleUuid,
	);
	if (!mod?.caseType)
		throw new AppTestActionError("This menu has no record type.");
	const selected = previewMenuCaseContext(
		context.doc,
		screen.moduleUuid,
		state.selections,
	);
	if (selected.requiredParentCase)
		throw new AppTestActionError("Select the required parent record first.");
	const searched = recordsReadSearch(mod, screen.source);
	const selectedRead = displayRowArgs(
		context,
		scope,
		mod.uuid,
		screen.caseId,
		searched,
		state.deviceCases,
		screen.source.searchAnswers,
		parentCaseConstraint(context.doc, screen.moduleUuid, selected.parentCase),
	);
	const prior = state.history.findLast(
		(frame) =>
			frame.kind === "records" && frame.moduleUuid === screen.source.moduleUuid,
	);
	return appTestDetailView({
		context,
		scope,
		state,
		mod,
		selectedRead,
		source: searched ? screen.source : undefined,
		resultSnapshot:
			screen.source.resultSnapshot ??
			(prior?.kind === "records" ? prior.resultSnapshot : undefined),
		tabUuid: screen.tabUuid,
		offset: screen.offset ?? 0,
	});
}

/** The layout can be borrowed, but the Search calculation belongs to the
 * menu that offered this case. Keep its local branch out of both tile and
 * Details reads when the response supplies the value. */
function selectedSearchColumns(
	context: AppTestContext,
	moduleUuid: Uuid,
	source?: RecordsScreen,
) {
	if (
		source?.moduleUuid !== moduleUuid ||
		source.searchAnswers === undefined ||
		source.registeredCaseId !== undefined
	)
		return;
	return projectedSearchColumns(context.doc.modules[moduleUuid]);
}

/** An expanded tile shows the same Details as opening the selected case. */
async function appTestDetailView(args: {
	context: AppTestContext;
	scope: AppTestScope;
	state: AppTestSessionState;
	mod: Module;
	selectedRead: ReturnType<typeof displayRowArgs>;
	source?: RecordsScreen;
	resultSnapshot?: RecordsScreen["resultSnapshot"];
	tabUuid?: Uuid;
	offset: number;
}) {
	const { context, scope, state, mod, selectedRead, source, tabUuid, offset } =
		args;
	const { caseId, reading } = selectedRead;
	const { caseListConfig, uuid: moduleUuid } = mod;
	const { resultSnapshot } = args;
	const detailResultSnapshot =
		resultSnapshot &&
		detailSearchSnapshot(
			resultSnapshot,
			scope.appId,
			scope.projectId,
			context.restoreScope,
		);
	const storedRow = await readingSurface("list", () =>
		readCaseData(context.store, {
			...selectedRead,
			detailResultSnapshot,
			projectedSearchColumns: selectedSearchColumns(
				context,
				moduleUuid,
				source,
			),
		}),
	);

	// The server persisted these submitted answers with the exact page the
	// test selected from. A Search draft cannot enter a Details step.
	const columns =
		source?.searchAnswers !== undefined &&
		previewPlatformRules(context.device.platform).searchResultDetailText
			? searchResultDetailColumns(
					context.doc,
					context.doc.modules[moduleUuid],
				).filter(showsSearchResultOnDetail)
			: [];
	const calculated = searchResultDetailProjection(
		columns,
		submittedSearchResultDetailAnswers(
			columns,
			new Map(source?.searchAnswers?.map(({ name, value }) => [name, value])),
			source?.searchEntry?.defaultSearch === true,
			mod.caseListConfig?.searchInputs,
			"tool",
		),
	);
	const retained = source?.resultDetails?.find((row) => row.caseId === caseId);
	const cached =
		retained &&
		Object.fromEntries(
			retained.values.map((value) => {
				const restored = restoreSearchCalculation(value);
				return [restored.columnUuid, restored.value];
			}),
		);
	let result =
		storedRow.kind === "row" && (calculated || cached)
			? {
					...storedRow,
					row: {
						...storedRow.row,
						calculated: {
							...storedRow.row.calculated,
							...calculated,
							...cached,
						},
					},
				}
			: storedRow;
	let completedSearch = cached !== undefined;
	if (
		source &&
		previewPlatformRules(context.device.platform).searchResultCalculations ===
			"returned-records" &&
		result.kind === "row" &&
		resultSnapshot
	) {
		const row = result.row;
		const [projected] = await readingSurface("list", () =>
			projectAndroidSearchResultColumns({
				doc: context.doc,
				menu: mod,
				columns: androidSearchResultColumns(mod, "detail"),
				rows: [row],
				results: resultSnapshot,
				loadWorld: () => appTestSearchResultWorld(context, state),
				locale: selectedRead.locale,
				timeZone: context.clock.timeZone,
			}),
		);
		result = { ...result, row: projected };
		completedSearch = true;
	}

	const project = appTestCellProjector(
		context,
		moduleUuid,
		"detail",
		reading,
		completedSearch,
	);
	const fields = result.kind === "row" ? project(result.row) : [];
	const tabs =
		result.kind === "row"
			? availableDetailTabs(caseListConfig, fields, result.row.calculated)
			: undefined;
	const localized = workerLocalizedValues(context.doc, context.language);
	const active = tabs?.find(({ tab }) => tab.uuid === tabUuid) ?? tabs?.[0];
	const records = await appTestDetailRecords({
		context,
		state,
		moduleUuid,
		reading,
		selectedRead,
		detailResultSnapshot,
		row: result.kind === "row" ? result.row : undefined,
		active,
		offset,
	});
	return {
		result,
		...(records && { records }),
		tabs: tabs?.map(({ tab }) => ({
			uuid: tab.uuid,
			title: workerDetailTabTitle(
				tab,
				source !== undefined && !moduleFormsReadSearch(mod),
				localized,
			),
			selected: active?.tab.uuid === tab.uuid,
		})),
		fields: active?.tab.rowSource
			? []
			: tabs === undefined
				? fields
				: active
					? fields.slice(active.start, active.end)
					: [],
	};
}

async function appTestDetailRecords(args: {
	context: AppTestContext;
	state: AppTestSessionState;
	moduleUuid: Uuid;
	reading: CaseQueryReading;
	selectedRead: ReturnType<typeof displayRowArgs>;
	detailResultSnapshot?: Parameters<
		typeof readDetailRecordsPage
	>[1]["resultSnapshot"];
	row?: import("../engine/caseDataBindingTypes").CaseRowWithCalculated;
	active?: import("@/lib/domain/detailTabs").DetailTabSpan;
	offset: number;
}) {
	const {
		context,
		state,
		moduleUuid,
		reading,
		selectedRead,
		detailResultSnapshot,
		row,
		active,
		offset,
	} = args;
	const recordPage =
		active?.tab.rowSource && row
			? await readingSurface("list", () =>
					readDetailRecordsPage(context.store, {
						doc: context.doc,
						module: context.doc.modules[moduleUuid],
						language: context.language,
						selected: {
							...selectedRead,
							deviceCasePatch: localDeviceCasePatch(state.deviceCases),
						},
						resultSnapshot: detailResultSnapshot,
						row,
						tabId: active.tab.uuid,
						omitBlankRows:
							previewPlatformRules(context.device.platform).detailRecordRows ===
							"with-a-value",
						offset,
						limit: 40,
						loadPlaces: async () => {
							const persona =
								state.personaUuid && context.doc.personas?.[state.personaUuid];
							return persona
								? locationFixtureRows(context.doc, persona, context.locations)
								: [];
						},
					}),
				)
			: undefined;
	const projectRecordRows =
		recordPage &&
		active &&
		appTestCellProjector(
			context,
			moduleUuid,
			"detail",
			recordPage.kind === "cases"
				? searchedReading(recordPage.reading === "results")
				: reading,
			false,
			{
				start: active.start,
				end: active.end,
				hidden: context.doc.modules[moduleUuid].caseListConfig?.detailTile
					? []
					: (active.tab.orderFields ?? []),
				caseType: recordPage.kind === "cases" ? recordPage.caseType : undefined,
			},
		);
	const records = recordPage &&
		projectRecordRows && {
			offset: recordPage.offset,
			hasMore: recordPage.hasMore,
			rows:
				recordPage.kind === "cases"
					? recordPage.rows.map((row) => ({
							id: row.case_id,
							fields: projectRecordRows(row),
						}))
					: recordPage.rows.map((row) => ({
							id: row.id,
							fields: projectRecordRows({ fixture: row.calculated }),
						})),
		};
	return records;
}

/** The rendered layout can be supplied by another menu. The caller carries
 * the selected case and its read population separately from that layout. */
function displayRowArgs(
	context: AppTestContext,
	scope: AppTestScope,
	moduleUuid: Uuid,
	caseId: string,
	searched: boolean,
	deviceCases: AppTestSessionState["deviceCases"],
	answers?: readonly { name: string; value: string }[],
	parentCase?: ReturnType<typeof parentCaseConstraint>,
) {
	const menu = menuWithInheritedCaseSettings(context.doc, moduleUuid);
	const config = menu?.caseListConfig;
	if (!menu?.caseType || !config)
		throw new AppTestActionError("This case layout is unavailable.");
	const caseType = menu.caseType;
	return {
		appId: scope.appId,
		caseType,
		caseId,
		caseListConfig: config,
		contextModuleUuid: moduleUuid,
		reading: searchedReading(searched),
		ancestorDepth: 0,
		locale: previewCaseListOrderLocale(context.doc, caseType, context.language),
		caseTypeSchemas: context.caseTypeSchemas,
		parentCase,
		bindings: previewCaseStoreBindings(
			previewSessionValues(context.identity, context.device),
			context.rules,
			config.searchInputs,
			withSearchInputExpressionValues(
				config.searchInputs,
				new Map(answers?.map((row) => [row.name, row.value])),
				"tool",
			),
			context.clock.timeZone,
			null,
			context.doc,
		),
		lookupTableSchemas: workerLookupSchemas(scope.projectId, context.lookup),
		// A record chosen from a search's Results reads as the search found it.
		...(searched
			? { searchPopulation: { heldBy: context.restoreScope } }
			: {
					restoreScope: context.restoreScope,
					deviceCasePatch: localDeviceCasePatch(deviceCases),
				}),
	} satisfies Parameters<typeof readCaseData>[1];
}

export async function appTestFormCaseContext(
	context: AppTestContext,
	scope: AppTestScope,
	state: AppTestSessionState,
) {
	const screen = state.screen;
	if (screen.kind !== "form") return;
	const menuContext = previewMenuCaseContext(
		context.doc,
		screen.moduleUuid,
		state.selections,
	);
	const ownMenu = menuContext.selectedByModuleUuid ?? screen.moduleUuid;
	const before = previewSelectionsBefore(
		context.doc,
		screen.moduleUuid,
		state.selections,
	).filter((choice) => choice.moduleUuid !== ownMenu);
	const choices = [
		...before,
		...(screen.caseIds.length === 1
			? [{ moduleUuid: ownMenu, cases: [{ caseId: screen.caseIds[0] }] }]
			: []),
	];
	const chosen = previewPinnedCaseTile(
		context.doc.modules,
		choices,
		"form",
		context.rules,
	);
	if (!chosen) return;
	const source = resolveCaseFormContext(context.doc.modules, chosen.moduleUuid);
	if (!source) return;
	const { sourceModuleUuid: owner, inlineModuleUuid: inline, kind } = source;
	const selecting = context.doc.modules[chosen.moduleUuid];
	const history = state.history.findLast(
		(frame) =>
			frame.kind === "records" && frame.moduleUuid === chosen.moduleUuid,
	);
	const records = history?.kind === "records" ? history : undefined;
	const answers =
		chosen.moduleUuid === screen.moduleUuid
			? (screen.searchAnswers ?? records?.searchAnswers)
			: records?.searchAnswers;
	const searched = moduleFormsReadSearch(selecting) && answers !== undefined;
	const search = searched ? records : undefined;
	const tileRead = displayRowArgs(
		context,
		scope,
		owner,
		chosen.caseId,
		searched,
		state.deviceCases,
		answers,
	);
	const row = await readingSurface("list", () =>
		readCaseData(context.store, {
			...tileRead,
			projectedSearchColumns: selectedSearchColumns(context, owner, search),
		}),
	);
	const expanded = !!inline && screen.contextExpanded === true;
	const base = {
		kind,
		caseId: chosen.caseId,
		sourceModuleUuid: owner,
		selectionModuleUuid: chosen.moduleUuid,
		expandable: !!inline,
		expanded,
	};
	if (row.kind !== "row") return { ...base, unavailable: true };
	if (kind === "line")
		return { ...base, value: row.row.calculated[owner] ?? "" };
	const reading = searchedReading(searched);
	const list = appTestCellProjector(
		context,
		owner,
		"list",
		reading,
		false,
	)(row.row);
	const config = context.doc.modules[owner]?.caseListConfig;
	const slots = config
		? tileResultsColumns(orderedColumns(config, "list"), config.tile)
		: [];
	const cells = slots.flatMap(({ column }) => {
		const value = list.find((field) => field.uuid === column.uuid);
		if (
			!value ||
			!column.tile ||
			(tileCellOnlyOnAndroid(column, column.tile) &&
				previewPlatformRules(state.platform).searchOnlyTileCell === "hidden")
		)
			return [];
		return [{ ...value, placement: column.tile }];
	});
	if (!inline || !expanded) return { ...base, cells };
	const selectedRead = displayRowArgs(
		context,
		scope,
		inline,
		chosen.caseId,
		searched,
		state.deviceCases,
		answers,
	);
	const mod = projectWorkerModule(context.doc, context.language, inline);
	if (!mod) throw new AppTestActionError("This menu is unavailable.");
	const { result, ...details } = await appTestDetailView({
		context,
		scope,
		state,
		mod,
		selectedRead,
		source: inline === chosen.moduleUuid ? search : undefined,
		// A borrowed data tab may still read the selecting menu's rows.
		resultSnapshot: records?.resultSnapshot,
		tabUuid: screen.contextTabUuid,
		offset: 0,
	});
	return {
		...base,
		cells,
		details: {
			moduleUuid: inline,
			unavailable: result.kind !== "row",
			...details,
		},
	};
}

export function appTestCellProjector(
	context: AppTestContext,
	moduleUuid: import("@/lib/domain").Uuid,
	surface: "list" | "detail",
	/** What the read the cells come from stands for (`searchedReading`). */
	reading: CaseQueryReading,
	completedSearch: boolean,
	recordColumns?: {
		start: number;
		end: number;
		hidden: readonly Uuid[];
		caseType?: string;
	},
) {
	const mod = projectWorkerModule(context.doc, context.language, moduleUuid);
	if (!mod) throw new AppTestActionError("This menu is unavailable.");
	const allColumns = mod.caseListConfig
		? orderedColumns(mod.caseListConfig, surface).filter((column) =>
				surface === "list"
					? column.visibleInList !== false &&
						(mod.caseListConfig?.tile !== undefined ||
							ordinaryCaseResultCell(column))
					: column.visibleInDetail !== false,
			)
		: [];
	const columns = recordColumns
		? allColumns
				.slice(recordColumns.start, recordColumns.end)
				.filter(({ uuid }) => !recordColumns.hidden.includes(uuid))
		: allColumns;
	const caseType = recordColumns?.caseType ?? mod.caseType;
	const caseTypes = effectiveCaseTypes(context.doc);
	// A Search's Results and its Details read results rows; a browse list
	// and its Details read casedb rows.
	const columnsReading = reading.columns;
	const localizedValues = workerLocalizedValues(context.doc, context.language);
	const properties = projectLocalizedCaseProperties(
		caseType,
		caseTypes.find((type) => type.name === caseType)?.properties ?? [],
		localizedValues,
	);
	const related = relatedColumnProperties(
		mod.caseListConfig,
		caseType,
		caseTypes,
		localizedValues,
	);
	const searchOutput =
		reading.columns === "results" && !moduleFormsReadSearch(mod);
	const detail = surface === "detail";
	const display: ColumnDisplayContext = {
		readsCaseImageDescriptions: context.rules.readsCaseImageDescriptions,
		caseProperties: properties,
		relatedProperties: related,
		...columnOutputWording(
			mod.caseListConfig,
			caseType,
			caseTypes,
			properties,
			related,
			workerOutputOverrides(context.doc, context.language),
			searchOutput,
			detail,
		),
		calculatedTemporalTypes: new Map(
			columns.flatMap((column) => {
				if (column.kind !== "calculated") return [];
				const types = calculatedColumnContext(
					context.doc,
					moduleUuid,
					column,
					new Map(
						context.lookup.definitions.map((table) => [
							table.id,
							lookupReadTypes(table),
						]),
					),
					completedSearch,
				);
				if (types === undefined)
					throw new AppTestActionError(
						"This calculated column is unavailable.",
					);
				const type = resolveCalculatedTemporalType(
					column,
					types,
					columnsReading,
				);
				return type ? [[column.uuid, type] as const] : [];
			}),
		),
		today: new Date(),
		reading: columnsReading,
		projectProse: (template) =>
			projectProseTemplate(template, context.doc).text,
	};
	return (
		row:
			| import("../engine/caseDataBindingTypes").CaseRowWithCalculated
			| {
					fixture: import("@/lib/case-store/store").DetailFixtureRow["calculated"];
			  },
	) =>
		columns.map((col) => {
			const column = projectWorkerColumn(
				col,
				searchOutput,
				detail,
				localizedValues,
			);
			return {
				uuid: column.uuid,
				label: caseColumnLabel(
					column,
					display.caseProperties,
					display.projectProse,
					surface,
				),
				format:
					column.kind === "calculated" && column.showAs
						? column.showAs
						: column.kind,
				...("fixture" in row
					? projectCalculatedValue(
							row.fixture[column.uuid],
							display.calculatedTemporalTypes.get(column.uuid),
						)
					: projectColumnDisplay(column, row, display)),
			};
		});
}
