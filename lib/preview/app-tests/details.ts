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
	tileCellIsGroupBody,
	type Uuid,
} from "@/lib/domain";
import { resolveCaseFormContext } from "@/lib/domain/caseFormContext";
import { availableDetailTabs } from "@/lib/domain/detailTabs";
import {
	EMPTY_LOOKUP_TYPES,
	lookupTypeSnapshot,
} from "@/lib/domain/expression/lookupTypes";
import type { CaseQueryReading } from "@/lib/domain/expression/temporalType";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { projectProseTemplate } from "@/lib/domain/prose";
import {
	searchResultDetailColumns,
	showsSearchResultOnDetail,
} from "@/lib/domain/searchResultDetail";
import { locationFixtureRows } from "@/lib/organization/footprint";
import { caseColumnLabel } from "../caseColumnLabel";
import { ordinaryCaseResultCell } from "../caseMap";
import {
	formEntryParentCase,
	parentCaseConstraint,
} from "../caseSelectionNavigation";
import {
	tileResultsColumns,
	tileValuePresentation,
} from "../caseTileRendering";
import {
	type ColumnDisplayContext,
	calculatedColumnContext,
	columnRawText,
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
import { calculatedDeviceText } from "../engine/caseListFilterFields";
import {
	previewCaseListOrderLocale,
	previewWorkerCaseListOrderPlan,
} from "../engine/caseListOrder";
import { previewSessionValues } from "../engine/identity";
import {
	previewCaseStoreBindings,
	searchInputInstanceValues,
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
	previewMenuSourceOf,
	previewSelectionsBefore,
} from "../menuProjection";
import {
	keepsAndroidSearchTile,
	previewPinnedCaseTile,
} from "../pinnedCaseTile";
import { previewPlatformRules, previewSearchResultStorage } from "../platform";
import {
	projectWorkerColumn,
	projectWorkerModule,
	type WorkerListPurpose,
	workerDetailTabTitle,
	workerListReadConfig,
} from "../workerModule";
import { type AppTestContext, appTestSearchResultWorld } from "./context";
import { readingSurface } from "./dataRefusal";
import { AppTestActionError } from "./errors";
import {
	appTestEntrySearch,
	appTestListPurpose,
	appTestRouteLists,
} from "./records";
import type { AppTestScreen, AppTestSessionState } from "./types";

type RecordsScreen = Extract<AppTestScreen, { kind: "records" }>;

function selectionList(state: AppTestSessionState, moduleUuid: Uuid) {
	for (const { frame } of appTestRouteLists(state))
		if (frame.moduleUuid === moduleUuid) return frame;
}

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
		previewMenuSourceOf(context.doc),
		screen.moduleUuid,
		state.selections,
	);
	const entry = screen.source.formEntry;
	if (!entry && selected.requiredParentCase)
		throw new AppTestActionError("Select the required parent record first.");
	const searched = recordsReadSearch(mod, screen.source);
	const selectedRead = displayRowArgs(
		context,
		scope,
		mod.uuid,
		screen.caseId,
		searched,
		screen.source.taskCases ?? state.deviceCases,
		screen.source,
		entry
			? formEntryParentCase(
					entry.next.under,
					appTestEntrySearch(context, screen.source),
				)
			: parentCaseConstraint(
					context.doc,
					screen.moduleUuid,
					selected.parentCase,
				),
		appTestListPurpose(context, screen.source),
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
			selectionList(state, screen.source.moduleUuid)?.resultSnapshot,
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
	return projectedSearchColumns(
		context.doc.modules[moduleUuid],
		context.device.platform,
	);
}

function projectSelectedSearchRow(
	context: AppTestContext,
	state: AppTestSessionState,
	menu: Module,
	selectedRead: ReturnType<typeof displayRowArgs>,
	source: RecordsScreen,
	results: NonNullable<RecordsScreen["resultSnapshot"]>,
	row: import("../engine/caseDataBindingTypes").CaseRowWithCalculated,
	screen: "list" | "detail",
) {
	return readingSurface("list", () =>
		projectAndroidSearchResultColumns({
			doc: context.doc,
			menu,
			bindings: selectedRead.bindings,
			columns: androidSearchResultColumns(menu, screen, context.doc),
			rows: [row],
			results,
			loadWorld: () =>
				appTestSearchResultWorld(context, state, source.taskCases),
			locale: selectedRead.locale,
			timeZone: context.clock.timeZone,
		}),
	);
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
			searchInputInstanceValues(
				mod.caseListConfig?.searchInputs ?? [],
				new Map(source?.searchAnswers?.map((row) => [row.name, row.value])),
				{
					tool: true,
					opening: source?.searchEntry?.defaultSearch,
					searchAnswerSource: context.rules.searchAnswerSource,
				},
			),
			mod.caseListConfig?.searchInputs,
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
		const [projected] = await projectSelectedSearchRow(
			context,
			state,
			mod,
			selectedRead,
			source,
			resultSnapshot,
			result.row,
			"detail",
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
						platform: context.device.platform,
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
	source?: Extract<AppTestScreen, { kind: "records" }>,
	parentCase?: ReturnType<typeof parentCaseConstraint>,
	purpose?: WorkerListPurpose,
) {
	const menu = menuWithInheritedCaseSettings(context.doc, moduleUuid);
	const config = workerListReadConfig(menu?.caseListConfig, purpose, searched);
	if (!menu?.caseType || !config)
		throw new AppTestActionError("This case layout is unavailable.");
	const caseType = menu.caseType;
	const selecting = source && context.doc.modules[source.moduleUuid];
	return {
		appId: scope.appId,
		caseType,
		caseId,
		caseListConfig: config,
		contextModuleUuid: moduleUuid,
		inlineSearch: moduleFormsReadSearch(menu),
		reading: searchedReading(searched),
		ancestorDepth: 0,
		locale: previewCaseListOrderLocale(context.doc, caseType, context.language),
		caseTypeSchemas: context.caseTypeSchemas,
		parentCase,
		bindings: previewCaseStoreBindings(
			previewSessionValues(context.identity, context.device),
			context.rules,
			config.searchInputs,
			searchInputInstanceValues(
				selecting?.caseListConfig?.searchInputs ?? config.searchInputs,
				new Map(source?.searchAnswers?.map((row) => [row.name, row.value])),
				{
					tool: true,
					opening: source?.searchEntry?.defaultSearch,
					searchAnswerSource: context.rules.searchAnswerSource,
				},
			),
			context.clock.timeZone,
			context.viewerLocation,
			context.doc,
		),
		lookupTableSchemas: workerLookupSchemas(scope.projectId, context.lookup),
		// A record chosen from a search's Results reads as the search found it.
		...(searched
			? {
					searchPopulation: { heldBy: context.restoreScope },
					searchResultStorage: previewSearchResultStorage(
						context.rules,
						context.doc.appSettings,
					),
				}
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
		previewMenuSourceOf(context.doc),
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
	// The tile reads the completed Search of the list that selected this case.
	// A registration's projected form answers belong to its empty search.
	const selection = selectionList(state, chosen.moduleUuid);
	const searched =
		moduleFormsReadSearch(selecting) && selection?.searchAnswers !== undefined;
	const search = searched ? selection : undefined;
	// The pinned band and its expansion both show the case as offered,
	// even when only a long-detail field needed the retained response.
	const tileSnapshot = search?.resultSnapshot;
	const tileRead = displayRowArgs(
		context,
		scope,
		owner,
		chosen.caseId,
		searched,
		state.deviceCases,
		selection,
	);
	const row = await readingSurface("list", () =>
		readCaseData(context.store, {
			...tileRead,
			pinned: kind,
			detailResultSnapshot:
				tileSnapshot &&
				detailSearchSnapshot(
					tileSnapshot,
					scope.appId,
					scope.projectId,
					context.restoreScope,
				),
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
	const project = appTestCellProjector(context, owner, "persistent", reading);
	const [selected] =
		search &&
		tileSnapshot &&
		context.rules.searchResultCalculations === "returned-records" &&
		keepsAndroidSearchTile(context.doc, selecting)
			? await projectSelectedSearchRow(
					context,
					state,
					selecting,
					tileRead,
					search,
					tileSnapshot,
					row.row,
					"list",
				)
			: [row.row];
	const list = new Map(project(selected).map((field) => [field.uuid, field]));
	const cells = project.tileColumns.flatMap(({ column }) => {
		const value = list.get(column.uuid);
		if (!value || !column.tile) return [];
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
		selection,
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
		resultSnapshot: selection?.resultSnapshot,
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
	context: Pick<AppTestContext, "doc" | "language" | "rules" | "lookup">,
	moduleUuid: import("@/lib/domain").Uuid,
	layout: "list" | "detail" | "persistent",
	/** What the read the cells come from stands for (`searchedReading`). */
	reading: CaseQueryReading,
	completedSearch = false,
	recordColumns?: {
		start: number;
		end: number;
		hidden: readonly Uuid[];
		caseType?: string;
	},
) {
	const mod = projectWorkerModule(context.doc, context.language, moduleUuid);
	if (!mod) throw new AppTestActionError("This menu is unavailable.");
	const config = mod.caseListConfig;
	const surface = layout === "persistent" ? "list" : layout;
	const detail = surface === "detail";
	const localizedValues = workerLocalizedValues(context.doc, context.language);
	// A persistent tile uses its owner's case short detail even when
	// the chosen row comes from Search.
	const searchOutput =
		layout !== "persistent" &&
		reading.columns === "results" &&
		!moduleFormsReadSearch(mod);
	const ordered = config
		? orderedColumns(config, surface).map((column) =>
				projectWorkerColumn(column, searchOutput, detail, localizedValues),
			)
		: [];
	const listOrderedColumns = detail ? [] : ordered;
	const orderPlan =
		!detail && config?.tile?.namedSlots
			? previewWorkerCaseListOrderPlan(
					mod,
					context.doc,
					config,
					searchOutput ? "search" : "case",
				)
			: undefined;
	// Filter only the rendered cells. The map still reads hidden addresses.
	const groupHeaderRows =
		layout === "list" && context.rules.tileGrouping === "grouped"
			? config?.tile?.grouping?.headerRows
			: undefined;
	const rawCells = new Set<Uuid>();
	const tileColumns =
		!detail && config?.tile
			? tileResultsColumns(listOrderedColumns, config.tile, orderPlan).filter(
					(entry) => {
						const presentation = tileValuePresentation(
							entry,
							context.rules,
							tileCellIsGroupBody(entry.column.tile, groupHeaderRows),
						);
						if (presentation === "raw" || presentation === "group-raw")
							rawCells.add(entry.column.uuid);
						return presentation !== "hidden";
					},
				)
			: [];
	const headings = new Map(
		tileColumns.map(({ column, prefixLabel }) => [column.uuid, prefixLabel]),
	);
	const allColumns =
		!detail && config?.tile
			? tileColumns.map(({ column }) => column)
			: ordered.filter((column) =>
					detail
						? column.visibleInDetail !== false
						: column.visibleInList !== false && ordinaryCaseResultCell(column),
				);
	const hidden = recordColumns && new Set(recordColumns.hidden);
	const columns = recordColumns
		? allColumns
				.slice(recordColumns.start, recordColumns.end)
				.filter(({ uuid }) => !hidden?.has(uuid))
		: allColumns;
	const caseType = recordColumns?.caseType ?? mod.caseType;
	const caseTypes = effectiveCaseTypes(context.doc);
	// A Search's Results and its Details read results rows; a browse list
	// and its Details read casedb rows.
	const columnsReading = reading.columns;
	const searchResultStorage = previewSearchResultStorage(
		context.rules,
		context.doc.appSettings,
	);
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
	const lookupTypes =
		context.lookup.definitions.length &&
		columns.some((column) => column.kind === "calculated")
			? lookupTypeSnapshot(context.lookup.definitions)
			: EMPTY_LOOKUP_TYPES;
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
					lookupTypes,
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
					!completedSearch && moduleFormsReadSearch(mod),
					searchResultStorage,
				);
				return type ? [[column.uuid, type] as const] : [];
			}),
		),
		today: new Date(),
		reading: columnsReading,
		searchResultStorage,
		projectProse: (template) =>
			projectProseTemplate(template, context.doc).text,
	};
	const project = (
		row:
			| import("../engine/caseDataBindingTypes").CaseRowWithCalculated
			| {
					fixture: import("@/lib/case-store/store").DetailFixtureRow["calculated"];
			  },
	) =>
		columns.map((column) => {
			return {
				uuid: column.uuid,
				label:
					headings.get(column.uuid) ??
					caseColumnLabel(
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
					: rawCells.has(column.uuid)
						? {
								kind: "value" as const,
								text:
									column.kind === "calculated"
										? calculatedDeviceText(
												row.calculated[column.uuid],
												display.calculatedTemporalTypes.get(column.uuid),
											)
										: columnRawText(column, row, display),
							}
						: projectColumnDisplay(column, row, display)),
			};
		});
	return Object.assign(project, {
		listOrderedColumns,
		orderPlan,
		tileColumns,
		display,
	});
}
