import { randomUUID } from "node:crypto";
import {
	computeFieldPath,
	findContainingForm,
} from "@/lib/doc/mutations/helpers";
import {
	type BlueprintDoc,
	caseSelectionCardinality,
	caseSelectionMaximum,
	isCaptureFieldKind,
	isContainer,
	moduleFormsReadSearch,
	moduleUuidOfForm,
	reachableCaseTypes,
	resolveAppLanguage,
	type Uuid,
} from "@/lib/domain";
import {
	formEntryRecord,
	ownFormChoice,
} from "@/lib/domain/advancedEntryDatums";
import {
	APP_TEST_RECORD_LIMIT,
	previewCaseSelectionMaximum,
} from "@/lib/domain/caseSelectionLimits";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { menuOffersRecordType } from "@/lib/domain/modules";
import { projectProseTemplate } from "@/lib/domain/prose";
import { previewPlatformRules } from "../platform";
import {
	dataRefusalCopy,
	refusalCopy,
	runtimeMessage,
} from "../runtimeMessages";
import { workerChoiceProse } from "../workerProse";
import { createInProcessXPathWorkerFactory } from "../xpath/inProcessWorkerClient";
import { PreviewXPathRuntimeError } from "../xpath/runtimeError";
import { XPathRuntime } from "../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../xpath/workerProjection";
import type { XPathRuntimeError } from "../xpath/workerProtocol";
import { SetvalueRefusal, type SetvalueRefusalDetails } from "./answerCast";
import { caseDatabaseToFormPreloads } from "./caseDataBindingClient";
import {
	choiceAnswerDiagnosticMessage,
	inlineChoiceUnavailable,
} from "./choiceAnswerDiagnostic";
import {
	type PreviewDataRefusal,
	previewDataRefusalOf,
	previewDataRefusalSubject,
	workerFailureError,
} from "./dataRefusal";
import { buildEngineInput } from "./engineInput";
import { entrySessionData } from "./entrySessionData";
import { evaluationAnswerValue } from "./formAnswerValue";
import {
	FormEngine,
	type FormEngineAsyncEvaluator,
	type FormEngineEntryCheckpoint,
} from "./formEngine";
import type {
	FormEvaluationContext,
	FormEvaluationFault,
	FormEvaluationInput,
} from "./formEvaluationTypes";
import {
	FormEvaluationInputError,
	type FormRefusalDetails,
	FormRefusedError,
} from "./formEvaluationTypes";
import { projectFormPresentation } from "./formPresentation";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import { openingRecordChoices } from "./namedFormOpeningRecords";
import { openingCaseAssignments } from "./openingCaseAssignments";
import { searchInputInstanceValues } from "./runtimeBindings";
import { evaluateOpeningSearchSnapshot } from "./searchEvaluation";
import {
	availablePages,
	pagesToValidate,
	repeatPromptsBetween,
} from "./sectionPaging";
import { formSearchReads } from "./xpathInstances";

/** Let FormEngine apply its narrowly scoped wording policy before an uncaught
 * XPath failure becomes the public authoring-input fault. */
class FormEvaluationXPathError extends PreviewXPathRuntimeError {
	constructor(
		failure: XPathRuntimeError,
		readonly fault: FormEvaluationFault,
	) {
		super(failure);
	}
}

/** A refused setvalue as an evaluation reports it, its sentence naming the
 * question, repeat, record and property the way Preview's own copy does. */
function formRefusal(
	doc: BlueprintDoc,
	details: SetvalueRefusalDetails,
	cases: FormEvaluationContext["cases"],
	language: FormEvaluationInput["language"],
): FormRefusalDetails {
	const label = (uuid: string | undefined) => {
		const field = uuid === undefined ? undefined : doc.fields[uuid];
		return field !== undefined && "label" in field && field.label
			? projectProseTemplate(field.label, doc).text
			: undefined;
	};
	const caseName = cases.rows.find(
		(row) => row.case_id === details.caseId,
	)?.case_name;
	const property = (doc.caseTypes ?? [])
		.find((type) => type.name === details.caseType)
		?.properties.find((candidate) => candidate.name === details.property);
	const copy = refusalCopy(language, details, {
		...(caseName ? { caseName } : {}),
		...(property
			? {
					property: property.label
						? projectProseTemplate(property.label, doc).text || property.name
						: property.name,
				}
			: {}),
		...(label(details.fieldUuid) ? { question: label(details.fieldUuid) } : {}),
		...(label(details.repeatUuid) ? { repeat: label(details.repeatUuid) } : {}),
	});
	return {
		...details,
		kind: "form-refused",
		sentence:
			copy.title === undefined ? copy.body : `${copy.title}. ${copy.body}`,
	};
}

/** Data the device holds none of, as an evaluation reports it: the sentence
 * Preview's refusal shows, naming the persona, question and table. */
function dataRefusalSentence(
	doc: BlueprintDoc,
	refusal: PreviewDataRefusal,
	context: FormEvaluationContext,
	language: FormEvaluationInput["language"],
): string {
	const { reason } = refusal;
	const field =
		reason.kind === "empty-choice-table" && reason.fieldUuid !== undefined
			? doc.fields[reason.fieldUuid]
			: undefined;
	const question =
		field !== undefined && "label" in field && field.label
			? projectProseTemplate(field.label, doc).text
			: undefined;
	const personaUuid = context.identity.personaUuid;
	const worker =
		personaUuid === undefined ? undefined : doc.personas?.[personaUuid]?.name;
	const copy = dataRefusalCopy(
		language,
		refusal.stage,
		previewDataRefusalSubject(reason, previewLookupData(context.lookup)),
		{
			...(worker === undefined ? {} : { worker }),
			...(question ? { question } : {}),
		},
	);
	return `${copy.title}. ${copy.body}`;
}

export interface AuthorizedOpening {
	readonly includeActivity: boolean;
	readonly entryKey: string;
	readonly routeModuleUuid?: Uuid;
	readonly session: import("./entrySessionData").EntrySessionData;
	readonly parentChoices?: Readonly<Record<string, readonly string[]>>;
	readonly startingSearchAnswers?: readonly (readonly [string, string])[];
	readonly viewerTimeZone?: string;
}

type ActivityText = {
	key: string;
	title: string | null;
	window: string | null;
};

/** Observe a form against one captured runtime context. No stores are reachable
 * here. The submission is a proposal; it has not passed a storage transaction. */
export async function evaluateFormSnapshot(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
) {
	const result = await runFormSnapshot(doc, input, context);
	if ("opening" in result)
		throw new Error("The snapshot returned an activity opening.");
	return result;
}

/** Finish the one authorized opening world before a worker can answer. */
export async function evaluateAuthorizedFormOpeningSnapshot(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
	authorized: AuthorizedOpening,
): Promise<{
	readonly activity?: ActivityText;
	readonly caseCreateIds?: Readonly<Record<string, string>>;
	readonly openingCheckpoint?: import("./formEngine").FormEngineEntryCheckpoint;
}> {
	const result = await runFormSnapshot(doc, input, context, authorized);
	if (!("opening" in result) || result.opening === undefined)
		throw new Error("The form did not return its opening.");
	return result.opening;
}

async function runFormSnapshot(
	doc: BlueprintDoc,
	input: FormEvaluationInput,
	context: FormEvaluationContext,
	authorized?: AuthorizedOpening,
) {
	const moduleUuid =
		authorized?.routeModuleUuid ??
		context.session?.routeModuleUuid ??
		moduleUuidOfForm(doc, input.formUuid);
	const module = moduleUuid
		? menuWithInheritedCaseSettings(doc, moduleUuid)
		: undefined;
	const engineInput = buildEngineInput(
		doc,
		input.formUuid,
		input.language ?? null,
	);
	if (!module || !engineInput)
		throw new FormEvaluationInputError("Form not found.");
	/* What the evaluation says in its own words is in the language the form
	 * runs in: the one asked for when the app has it, else the app's default. */
	const language = resolveAppLanguage(doc.localization, input.language);
	/* A form that keeps its own opening choices is opened the way a worker
	 * opens it: each choice made from a list holds the record named for it,
	 * and its own record is the case the form opens on. A continued App Test
	 * entry carries its choices already. */
	const opening =
		authorized === undefined && context.session?.entryChoices === undefined
			? openingRecordChoices(doc, input, context)
			: undefined;
	const initialIds = opening?.ownCaseIds ?? input.caseIds ?? [];
	if (new Set(initialIds).size !== initialIds.length)
		throw new FormEvaluationInputError("Select each record once.");
	const record = formEntryRecord(doc, input.formUuid);
	const needsRecord = record.requiresCase;
	if (opening === undefined && needsRecord !== initialIds.length > 0)
		throw new FormEvaluationInputError(
			needsRecord
				? "Select an existing record to evaluate this form."
				: "This form does not load a selected record.",
		);
	const authoredMaximum = caseSelectionMaximum(record.menu ?? {});
	const maximum = authorized
		? authoredMaximum
		: context.appTest
			? Math.min(authoredMaximum, APP_TEST_RECORD_LIMIT)
			: previewCaseSelectionMaximum(authoredMaximum);
	if (initialIds.length > maximum)
		throw new FormEvaluationInputError(
			`This form accepts at most ${maximum} selected records.`,
		);
	const pendingRecords = new Set(initialIds);
	const rowsById = new Map<string, (typeof context.cases.rows)[number]>();
	for (const row of context.cases.rows) {
		if (pendingRecords.size === 0) break;
		if (pendingRecords.delete(row.case_id)) rowsById.set(row.case_id, row);
	}
	/* A device reaches a form that reads what its search found only through
	 * that search, so without the search's snapshot the form cannot open. */
	const needed = formSearchReads(doc, input.formUuid, module.uuid);
	for (const [supplier, reads] of needed) {
		if (supplier === module.uuid) continue;
		const supplied = context.searches?.find(
			(search) => search.menu === supplier,
		);
		if (!supplied || (reads.readsResults && !supplied.results))
			throw new FormEvaluationInputError(
				`This form reads the search in "${doc.modules[supplier].name}". Start an app test and choose a record through that search first.`,
			);
	}
	if (
		context.searchResults === undefined &&
		moduleFormsReadSearch(module) &&
		needed.get(module.uuid)?.readsResults === true
	)
		throw new FormEvaluationInputError(
			`${runtimeMessage(language, "searchResultsRefusalTitle")}. ${runtimeMessage(language, "searchResultsRefusalBody")}`,
		);
	/* The entry key comes first: the entry's session mints its created cases'
	 * ids from it, and the engine reads them as `session/data`. */
	const entryKey =
		authorized?.entryKey ??
		context.entry?.entryKey ??
		context.checkedOpening?.entryKey ??
		randomUUID();
	const session =
		authorized?.session ??
		entrySessionData(doc, input.formUuid, {
			appId: context.session?.appId,
			routeModuleUuid: context.session?.routeModuleUuid,
			entryChoices: opening?.entryChoices ?? context.session?.entryChoices,
			heldEntryValues:
				context.checkedOpening?.heldEntryValues ??
				context.session?.heldEntryValues,
			lookupData: previewLookupData(context.lookup),
			entryKey,
			boundCases: initialIds.map((caseId) => {
				const caseName = rowsById.get(caseId)?.case_name;
				return caseName === undefined ? { caseId } : { caseId, caseName };
			}),
			menuSelections: context.session?.menuSelections ?? {},
			searches: context.searches,
			...(context.searchResults === undefined
				? {}
				: { searchResults: context.searchResults }),
			caseDatabase: context.cases,
			session: previewSessionValues(context.identity, context.device),
		});
	/* A choice no record was named for stops the entry where a worker would
	 * pick from its list, so the form would open with none of its records. */
	if (session.nextSelection !== undefined)
		throw new FormEvaluationInputError(
			`This form opens with “${session.nextSelection.name}”, a record the worker chooses from a list. Name a record for it in openingRecords.`,
		);
	// A shared Advanced entry can replace the form's primary record. A
	// calculated ID is checked for existence in the worker's restore. The
	// expected type describes the field in the editor, so the resolved datum
	// can legitimately supply a record of another type.
	const selection = record.selection;
	const resolvedId =
		opening && selection && selection.source.kind !== "choose"
			? session.reachedCaseIds.get(selection.uuid)
			: undefined;
	const ids = resolvedId ? [resolvedId] : initialIds;
	if (resolvedId) {
		const row = context.cases.rows.find(
			({ case_id }) => case_id === resolvedId,
		);
		if (row) rowsById.set(resolvedId, row);
	}
	const checkedChoice =
		authorized || context.appTest
			? ownFormChoice(doc, input.formUuid)
			: undefined;
	for (const id of ids) {
		const row = rowsById.get(id);
		// A signed entry or the App Test journey has already checked the
		// choice. A standalone evaluation must still pass its list check.
		const acceptedChoice =
			checkedChoice?.source.kind === "choose" &&
			session.reachedCaseIds.get(checkedChoice.uuid) === id &&
			(authorized !== undefined ||
				(context.appTest &&
					context.session?.entryChoices?.some(
						(choice) =>
							choice.selectionUuid === checkedChoice.uuid &&
							choice.caseId === id,
					)));
		const matches =
			row &&
			(selection
				? row.case_type === record.caseType ||
					record.menu?.caseListConfig?.additionalCaseTypes?.includes(
						row.case_type,
					) ||
					(record.calculatedId &&
						session.reachedCaseIds.get(selection.uuid) === id)
				: menuOffersRecordType(module, row.case_type));
		if (!row || (!matches && !acceptedChoice))
			throw new FormEvaluationInputError(
				"A selected record is unavailable to this worker or has a different type.",
			);
	}
	const reachable = reachableCaseTypes(
		record.contentCaseType,
		doc.caseTypes ?? [],
	);
	const caseData =
		ids.length === 1 && caseSelectionCardinality(record.menu ?? {}) === "single"
			? caseDatabaseToFormPreloads(context.cases, ids[0], reachable)
			: undefined;
	/* The engine refuses a form as it opens where Core does (a case block
	 * reading worker information the worker lacks, an owner moved to no
	 * place), so that refusal is the form's, worded as Preview words it. */
	const dataRefusalInputError = (error: unknown) => {
		const dataRefusal = previewDataRefusalOf(error);
		return dataRefusal === undefined
			? error
			: new FormEvaluationInputError(
					dataRefusalSentence(doc, dataRefusal, context, language),
				);
	};
	let engine: FormEngine;
	try {
		let searchAnswers: ReadonlyMap<string, string> | undefined;
		if (authorized?.startingSearchAnswers)
			searchAnswers = new Map(authorized.startingSearchAnswers);
		else if (context.searchAnswers)
			searchAnswers = new Map(
				context.searchAnswers.map(({ name, value }) => [name, value]),
			);
		else if (input.searchAnswers === undefined && authorized)
			searchAnswers = await evaluateOpeningSearchSnapshot({
				doc,
				form: input.formUuid,
				module: module.uuid,
				device: context.device,
				identity: context.identity,
				lookup: previewLookupData(context.lookup),
				cases: context.cases,
				parentChoices: authorized.parentChoices,
			});
		else
			searchAnswers = searchInputInstanceValues(
				module.caseListConfig?.searchInputs ?? [],
				new Map(input.searchAnswers?.map(({ name, value }) => [name, value])),
				{ tool: true },
			);
		engine = new FormEngine(
			{
				...engineInput,
				openingAssignments: openingCaseAssignments(
					doc,
					input.formUuid,
					session.reachedCaseIds,
					context.cases,
				),
			},
			record.caseType,
			caseData,
			context.identity,
			previewLookupData(context.lookup),
			context.cases,
			{
				stagedAsync: true,
				entryKey,
				viewerTimeZone: authorized?.viewerTimeZone,
				captureOpeningCaseIds: authorized !== undefined || context.captureEntry,
				device: context.device,
				locationFix: context.locationFix,
				sessionData: session.data,
				selectedCases: session.selectedCases,
				...(session.searches === undefined
					? {}
					: { searches: session.searches }),
				...(session.searchResults === undefined
					? {}
					: { searchResults: session.searchResults }),
				...(context.entry && context.entry.language !== engineInput.language
					? {
							restoredEntry: {
								checkpoint: context.entry.checkpoint,
								preserveAllValues: true,
							},
						}
					: {}),
				searchAnswers,
			},
		);
	} catch (error) {
		throw dataRefusalInputError(error);
	}
	const runtime = new XPathRuntime({
		workerFactory: createInProcessXPathWorkerFactory(),
	});
	const world = engine.createWorkerWorld(entryKey);
	const signal = AbortSignal.timeout(30_000);
	const evaluate = (async (
		source,
		path,
		resultMode = "scalar",
		stateOverrides,
	) => {
		const result = await runtime.request(
			{
				entryKey,
				revision: 0,
				profile: "form",
				source,
				resultMode,
				instances: engine.workerInstances(path, world, stateOverrides),
				dayNumberEpoch: engine.dayNumberEpoch,
			},
			{ signal },
		);
		// An ambiguous warning can fall back and continue this same entry.
		engine.recordCaseBlanks(result.newCaseBlanks);
		if (!result.ok && result.refusal !== undefined)
			throw workerFailureError(result);
		if (!result.ok)
			throw new FormEvaluationXPathError(result.error, {
				path,
				expression: source,
				code: result.error.code,
				...(result.error.reason ? { reason: result.error.reason } : {}),
			});
		if (result.choices !== undefined) return result.choices;
		return result.nodesetValues === undefined
			? deserializeXPathWorkerValue(result.value)
			: { kind: "nodeset-values", values: result.nodesetValues };
	}) as FormEngineAsyncEvaluator;
	const fieldsByPath = new Map(
		Object.values(engineInput.fields)
			.filter(
				(field) => findContainingForm(doc, field.uuid) === engineInput.formUuid,
			)
			.map((field) => [
				`${engine.rootPath}/${computeFieldPath(doc, field.uuid)}`,
				field,
			]),
	);
	const normalizePath = (path: string) =>
		path.startsWith(`${engine.rootPath}/`)
			? path
			: `${engine.rootPath}/${path.replace(/^#form\//, "")}`;
	const fieldAt = (path: string) =>
		fieldsByPath.get(path.replace(/\[\d+\]/g, ""));
	const checkChoiceAnswers = () => {
		const rules = previewPlatformRules(context.device.platform);
		if (rules.unavailableInlineChoice !== "display") return;
		const issue = engine.choiceAnswerDiagnostic();
		if (issue !== undefined)
			throw new FormEvaluationInputError(
				`Nova Preview check: ${choiceAnswerDiagnosticMessage(issue, rules)}`,
			);
	};
	try {
		if (context.entry && context.entry.language === engineInput.language)
			engine.restoreEntryCheckpoint(context.entry.checkpoint);
		else await engine.initializeAsync(evaluate);

		if (authorized !== undefined) {
			const key = authorized.includeActivity
				? await engine.readBehaviorText("activityKeyText", evaluate)
				: null;
			const caseCreateIds = engine.initialCreateIds();
			return {
				opening: {
					caseCreateIds,
					...(caseCreateIds !== undefined &&
						Object.keys(caseCreateIds).length > 0 && {
							openingCheckpoint: openingCheckpointOf(engine),
						}),
					activity:
						key === null
							? undefined
							: {
									key,
									title: await engine.readBehaviorText(
										"activityTitleText",
										evaluate,
									),
									window: await engine.readBehaviorText(
										"activityWindowText",
										evaluate,
									),
								},
				},
			};
		}
		checkChoiceAnswers();
		/* The form's pages are the platform's screens (`formScreens`): the
		 * whole form on Web Apps, a section or a group or question on
		 * Android. A forward move validates every earlier screen in order and
		 * stops on the first that fails, as Next does. */
		const oneScreen = engine
			.formScreens()
			.every((screen) => screen.kind === "form");
		const leaveFor = async (target: string) => {
			if (target !== engine.currentScreenPath())
				await engine.saveScreenAnswersAsync(evaluate);
		};
		// A page turn in an App Test declines the invitations it passes.
		// An explicit Add stops at that invitation instead. The standalone
		// submission walk can pass an already visited screen a second time.
		const presented = new Map<string, number>();
		const presentInvitations = async (target?: string, add?: string) => {
			const points = engine.repeatPromptPoints();
			if (!points.length) return;
			const pages = engine.formScreens();
			const current = engine.currentScreenPath();
			const from = pages.findIndex(({ path }) => path === current);
			const to =
				target === undefined
					? pages.length
					: pages.findIndex(({ path }) => path === target);
			const queue = repeatPromptsBetween(points, from, to);
			if (
				!queue.length ||
				(add && !queue.some(({ repeatPath }) => repeatPath === add))
			)
				return;
			// Submitting on the last question also crosses any trailing
			// invitations, but only if the worker can leave that question.
			if (
				current &&
				!target &&
				!add &&
				queue.some(({ repeatPath }) =>
					engine.needsRepeatPromptPresentation(repeatPath),
				) &&
				!(await engine.validateScreenAsync(current, evaluate))
			)
				return;
			for (const { repeatPath, entryCount } of queue) {
				if (
					engine.needsRepeatPromptPresentation(repeatPath) &&
					presented.get(repeatPath) !== entryCount
				) {
					await engine.presentRepeatPromptAsync(repeatPath, evaluate);
					presented.set(repeatPath, entryCount);
				}
				if (repeatPath === add) break;
			}
		};
		const enterPage = async (target: string) => {
			if (
				target === engine.currentScreenPath() &&
				!oneScreen &&
				engine.currentSectionUuid() === undefined
			)
				return;
			await presentInvitations(target);
			await engine.enterScreenAsync(target, evaluate);
		};
		const enterFirstPage = async () => {
			if (
				engine.currentScreenPath() !== undefined ||
				!engine.repeatPromptPoints().length
			)
				return;
			const first = availablePages(engine.formScreens())[0];
			if (first) await enterPage(first.path);
			else if (!context.entry) await presentInvitations();
		};
		const moveForwardTo = async (target: string): Promise<boolean> => {
			await enterFirstPage();
			await leaveFor(target);
			for (const screen of pagesToValidate(
				engine.formScreens(),
				engine.currentScreenPath() ?? "",
				target,
			)) {
				await enterPage(screen.path);
				if (!(await engine.validateScreenAsync(screen.path, evaluate)))
					return false;
			}
			await enterPage(target);
			return true;
		};
		if (input.sectionUuid) {
			const sectionUuid = input.sectionUuid;
			if (oneScreen) {
				/* Web Apps draws every section on its one screen, so naming one
				 * changes nothing; a uuid that is no section of the form refuses
				 * as it does on Android. */
				const named = engine
					.getControlTree()
					.some(
						(node) =>
							node.field.kind === "section" && node.field.uuid === sectionUuid,
					);
				if (!named)
					throw new FormEvaluationInputError("That section is unavailable.");
			} else {
				const target = availablePages(engine.formScreens()).find(
					(screen) => screen.kind === "section" && screen.uuid === sectionUuid,
				);
				if (target === undefined)
					throw new FormEvaluationInputError("That section is unavailable.");
				await moveForwardTo(target.path);
			}
		}
		if (input.screenPath) {
			const screenPath = input.screenPath;
			if (
				!availablePages(engine.formScreens()).some(
					(screen) => screen.path === screenPath,
				)
			)
				throw new FormEvaluationInputError("That page is unavailable.");
			await moveForwardTo(screenPath);
		}
		/* The screen a question is on: its section on a sectioned form,
		 * its group shown on one screen or itself on Android, nothing on Web Apps' one
		 * screen. */
		const screenForPath = (path: string) =>
			oneScreen
				? undefined
				: engine
						.formScreens()
						.find((screen) => engine.containsControl(screen.path, path));
		for (const repeat of [...(input.repeats ?? [])].sort(
			(a, b) => a.path.split("/").length - b.path.split("/").length,
		)) {
			const path = normalizePath(repeat.path);
			const field = fieldAt(path);
			if (field?.kind !== "repeat" || field.repeat_mode !== "user_controlled")
				throw new FormEvaluationInputError(
					`Repeat ${repeat.path} is unavailable or its rows are calculated.`,
				);
			if (!engine.materializePaths(path).includes(path))
				throw new FormEvaluationInputError(
					`Repeat ${repeat.path} needs its containing entry first.`,
				);
			const checkAccess = async (action: "add" | "remove") => {
				if (
					!(await engine.workerCanEditRepeatAsync(
						path,
						field.uuid,
						action,
						evaluate,
					))
				)
					throw new FormEvaluationInputError(
						`Open the page with repeat ${repeat.path} before changing its entries.`,
					);
			};
			while (engine.getRepeatCount(path) < repeat.count) {
				await checkAccess("add");
				await presentInvitations(undefined, path);
				if ((await engine.addRepeatAsync(path, evaluate)) === undefined) {
					const refusal = engine.getState(path).insertRefusal;
					if (refusal) throw new SetvalueRefusal(refusal);
					throw new FormEvaluationInputError(
						`Repeat ${repeat.path} could not add an entry.`,
					);
				}
			}
			while (engine.getRepeatCount(path) > repeat.count) {
				await checkAccess("remove");
				await engine.removeRepeatAsync(
					path,
					engine.getRepeatCount(path) - 1,
					evaluate,
				);
			}
		}
		await enterFirstPage();
		for (const answer of input.answers) {
			checkChoiceAnswers();
			const path = normalizePath(answer.path);
			const screen = screenForPath(path);
			if (screen && screen.path !== engine.currentScreenPath()) {
				if (context.captureEntry && screen.kind === "section")
					throw new FormEvaluationInputError(
						"Open that section before answering its questions.",
					);
				if (context.captureEntry) {
					/* An Android screen of one group or question: answering it
					 * enters it, validating earlier screens as a forward turn
					 * does. */
					if (!(await moveForwardTo(screen.path)))
						throw new FormEvaluationInputError(
							"A question before this one needs an answer first. You can answer it, then try again.",
						);
				} else {
					await leaveFor(screen.path);
					await enterPage(screen.path);
				}
			}
			const field = fieldAt(path);
			if (field && !engine.materializePaths(path).includes(path)) {
				throw new FormEvaluationInputError(
					`Answer ${answer.path} needs an entry in its repeating group. Add that entry before answering its questions.`,
				);
			}
			if (
				!field ||
				!Object.hasOwn(engine.store.getState(), path) ||
				!engine.workerRelevantPaths().has(path) ||
				isContainer(field) ||
				field.kind === "hidden" ||
				(field.kind === "label" &&
					(!field.askForConfirmation ||
						previewPlatformRules(context.device.platform)
							.messageConfirmation !== "checkbox")) ||
				isCaptureFieldKind(field.kind)
			) {
				throw new FormEvaluationInputError(
					`Answer ${answer.path} is not an editable question in this form. Media capture requires the running app.`,
				);
			}
			if (
				field.kind === "label" &&
				answer.value !== "OK" &&
				answer.value !== ""
			) {
				throw new FormEvaluationInputError(
					"Use OK to check the message or an empty answer to clear it.",
				);
			}
			const value = evaluationAnswerValue(
				field.kind,
				answer.path,
				answer.value,
			);
			if (inlineChoiceUnavailable(field, value))
				throw new FormEvaluationInputError(
					`Answer ${answer.path} names an unavailable choice. Choose one of the answers the question offers.`,
				);
			await engine.setValueAsync(path, value, evaluate);
		}
		// Standalone checks follow supplied answer order and then remaining pages.
		// Retained journeys advance only through explicit page turns.
		if (!context.captureEntry)
			for (const screen of availablePages(engine.formScreens())) {
				await leaveFor(screen.path);
				await enterPage(screen.path);
			}
		const currentScreenPath = engine.currentScreenPath();
		const screens = engine.formScreens().map((screen) => ({
			...screen,
			current: oneScreen || screen.path === currentScreenPath,
		}));
		/* The form's sections: on Web Apps each is on the one screen, so each
		 * is current; on Android each section is its own screen. */
		const sections = engine.sectionScreens().map((page) => {
			const field = engineInput.fields[page.uuid];
			return {
				...page,
				current: oneScreen || page.path === currentScreenPath,
				label:
					field?.kind === "section" && field.label
						? projectProseTemplate(field.label, doc).text
						: "",
			};
		});
		const visibleScreens = screens.filter(
			(screen) => screen.hasVisibleQuestions || screen.needsEntry,
		);
		const canSubmit =
			!context.captureEntry ||
			visibleScreens.length === 0 ||
			visibleScreens.at(-1)?.current === true;
		const submitting =
			!context.captureEntry || (context.submitEntry === true && canSubmit);
		// A standalone form check proposes a submission. A retained test only
		// commits the current entry when the worker chooses Submit on its last page.
		let valid: boolean;
		let beforeObservation: FormEngineEntryCheckpoint | undefined;
		if (submitting) {
			await engine.saveScreenAnswersAsync(evaluate);
			if (currentScreenPath !== undefined) await presentInvitations();
			await engine.prepareSubmitAsync(evaluate);
			checkChoiceAnswers();
			valid = await engine.validateAllAsync(evaluate);
		} else {
			// The report also checks unvisited questions. Keep the entry as the
			// worker left it, before those checks can read missing case properties
			// or change an answer's validation state.
			beforeObservation = engine.entryCheckpoint("same-entry");
			valid = await engine.observeValidationAsync(evaluate);
			checkChoiceAnswers();
		}
		const relevantPaths = engine.effectivelyVisiblePaths();
		const workerRelevant = engine.workerRelevantPaths();
		const presentation = projectFormPresentation(
			engine.getControlTree(),
			{ stateAt: (_field, path) => engine.getState(path), workerRelevant },
			{
				language: engineInput.language,
				platform: context.device.platform,
				textForm: engineInput.form,
				containsControl: engine.containsControl,
				rootPath: engine.rootPath,
				/* A sectioned form on Android pages by section; every other
				 * form's page is its current screen (the whole form on Web
				 * Apps). */
				...(!oneScreen &&
				screens.length > 0 &&
				screens.every((screen) => screen.kind === "section")
					? { currentSectionUuid: engine.currentSectionUuid() }
					: { currentScreenPath: currentScreenPath ?? engine.rootPath }),
				availableSectionUuids: new Set(
					sections
						.filter(
							(section) => section.hasVisibleQuestions || section.needsEntry,
						)
						.map((section) => section.uuid),
				),
				text: (prose) => projectProseTemplate(prose, doc).text,
			},
		);
		const fields = presentation.fields.map(
			({
				path,
				state,
				field,
				parentPath,
				depth,
				sectionUuid,
				onCurrentPage,
				visible,
				position,
				label,
				hint,
				help,
			}) => {
				const relevant = relevantPaths.has(path);
				const kind = field.kind;
				const { value, required, valid, errorMessage, choices, repeatCount } =
					state;
				const options =
					choices ??
					(field &&
					(field.kind === "single_select" || field.kind === "multi_select") &&
					field.optionsSource.kind === "inline"
						? field.optionsSource.options.map((option) => ({
								key: option.uuid,
								value: option.value,
								label:
									state.resolvedOptionLabels?.[option.uuid] ??
									projectProseTemplate(
										workerChoiceProse(
											field,
											option,
											engineInput.form,
											context.device.platform,
										).template,
										doc,
									).text,
							}))
						: undefined);
				const observedAnswer: {
					value?: typeof value;
					retainedValue?: typeof value;
				} = relevant ? { value } : { retainedValue: value };
				return {
					path: path.slice(engine.rootPath.length + 1),
					parentPath: parentPath.slice(engine.rootPath.length + 1),
					depth,
					...(position === undefined ? {} : { position }),
					...(sectionUuid === undefined ? {} : { sectionUuid }),
					onCurrentPage,
					kind,
					// A retained answer on an excluded question is not a usable
					// expression/submission value. Hidden calculated fields, unlike
					// non-relevant questions, still participate in the form.
					participates: relevant,
					...observedAnswer,
					...(relevant && state.androidPickerDay
						? { displayedDay: state.androidPickerDay }
						: {}),
					visible: relevant && visible,
					required: workerRelevant.has(path) && required,
					valid: !workerRelevant.has(path) || valid,
					...(workerRelevant.has(path) && errorMessage
						? { error: errorMessage }
						: {}),
					label,
					hint,
					help,
					...(options === undefined ? {} : { choices: options }),
					...(repeatCount === undefined ? {} : { repeatCount }),
					...(state.insertRefusal === undefined
						? {}
						: {
								insertRefused: formRefusal(
									doc,
									state.insertRefusal,
									context.cases,
									language,
								).sentence,
							}),
					...(kind === "geopoint"
						? {
								interaction: "location-picker" as const,
								testInput:
									"Supply coordinates as {latitude, longitude, altitude?, accuracy?}. This does not exercise GPS capture or map services.",
							}
						: {}),
				};
			},
		);
		return {
			...(context.captureEntry
				? {
						entry: {
							entryKey,
							language: engineInput.language,
							checkpoint:
								beforeObservation ?? engine.entryCheckpoint("same-entry"),
						},
					}
				: {}),
			valid,
			fields,
			presentation: {
				...(presentation.currentSectionUuid === undefined
					? {}
					: { currentSectionUuid: presentation.currentSectionUuid }),
				...(currentScreenPath === undefined ? {} : { currentScreenPath }),
				nodes: presentation.nodes,
			},
			platform: context.device.platform,
			sections,
			screens,
			canSubmit,
			...(submitting && valid && canSubmit
				? {
						...(context.submitEntry && { entryDatums: session.datumsByRef }),
						submission: engine.computeSubmissionMutation({
							caseIds: ids,
							entryKey,
						}),
					}
				: {}),
		};
	} catch (error) {
		if (error instanceof SetvalueRefusal)
			throw new FormRefusedError(
				formRefusal(doc, error.details, context.cases, language),
			);
		if (previewDataRefusalOf(error) !== undefined)
			throw dataRefusalInputError(error);
		if (error instanceof FormEvaluationXPathError)
			throw new FormEvaluationInputError(
				"An expression could not be evaluated.",
				error.fault,
			);
		throw error;
	} finally {
		runtime.dispose();
	}
}

/** The server is not the phone: it holds no sensor reading, so the checkpoint
 * of a server-evaluated opening says nothing of one, and the entry mounted
 * from it keeps the fix its own device supplies, as a fresh entry does. */
function openingCheckpointOf(engine: FormEngine): FormEngineEntryCheckpoint {
	const { locationFix: _serverHasNoSensor, ...checkpoint } =
		engine.entryCheckpoint();
	return checkpoint;
}
