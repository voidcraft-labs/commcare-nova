import "server-only";

import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import {
	type BlueprintDoc,
	caseSelectionCardinality,
	effectiveAppLocalization,
	moduleUuidOfForm,
	reachableCaseTypes,
	type Uuid,
} from "@/lib/domain";
import { formEntryRecord } from "@/lib/domain/advancedEntryDatums";
import {
	resolveDeviceTimeZone,
	unknownDeviceTimeZoneMessage,
} from "@/lib/domain/deviceTimeZone";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import type { DeviceLocation } from "@/lib/domain/locationCapture";
import {
	evaluateChoiceProjection,
	evaluateRuntimeAsync,
} from "../xpath/asyncEvaluator";
import { xpathToString } from "../xpath/coerce";
import { evaluateInIsolatedDeviceZone } from "../xpath/coreDays";
import {
	isXPathNodeSet,
	unpackXPathRuntimeValue,
	XPathNodesetCardinalityError,
	type XPathRuntimeValue,
} from "../xpath/runtimeValues";
import { dayNumberEpochOf } from "../xpath/types";
import { matchesVolatileObservation } from "../xpath/volatileValues";
import { caseDatabaseToFormPreloads } from "./caseDataBindingClient";
import type {
	SubmissionAnswerEntry,
	SubmissionOperationAnswers,
} from "./caseDataBindingTypes";
import { buildEngineInput } from "./engineInput";
import { entrySelectedCaseIds } from "./entrySessionData";
import { FormEngine, type FormEngineAsyncEvaluator } from "./formEngine";
import {
	type FormOpeningProjection,
	restoreOpeningCases,
	restoreOpeningLookup,
} from "./formOpeningSnapshot";
import { formWorkerHistorySchema } from "./formWorkerHistory";
import type { ResolvedPreviewIdentity } from "./identity";
import { openingCaseAssignments } from "./openingCaseAssignments";
import { openingSearchAnswers } from "./openingSearchAnswers";
import type { PreviewDevice } from "./previewDevice";
import { searchInputInstanceValues } from "./runtimeBindings";
import {
	replayAllowedMs,
	SubmissionCheckTooLongError,
	type SubmissionReplayAllowance,
} from "./submissionReplayLimit";
import type { CompletedFormSearch } from "./xpathInstances";

/** A calculated case value may keep its original string even when the
 * destination is numeric. Confirm the branch that ran against the worker's
 * signed restore, never an unrelated record with the same text. */
export interface CaseCalculationVerification {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly entryUuid: Uuid;
	readonly entryKey?: string;
	readonly answers: SubmissionOperationAnswers;
	readonly consumedFields: ReadonlySet<Uuid>;
	readonly opening: FormOpeningProjection;
	readonly searchFrames?: readonly CompletedFormSearch[];
	readonly device: PreviewDevice;
	/** The phone's fix the submission carries; the replay's form reads it as
	 *  the worker's form did. */
	readonly locationFix?: DeviceLocation;
	readonly identity: ResolvedPreviewIdentity;
	readonly viewerTimeZone?: string;
}

function calculationResult(
	read: { readonly nodeset: boolean },
	value: XPathRuntimeValue,
) {
	return read.nodeset && isXPathNodeSet(value)
		? {
				kind: "nodeset-values" as const,
				values: value.nodes.map((node) => xpathToString(node.value())),
			}
		: unpackXPathRuntimeValue(value);
}

export function submissionCalculationEntries(
	answers: SubmissionOperationAnswers,
) {
	return [
		answers.root,
		...answers.repeats.flatMap(({ iterations }) => iterations),
	].flat();
}

export function hasCaseCalculationsToVerify(
	args: CaseCalculationVerification,
): boolean {
	return caseCalculationRoots(args).length > 0;
}

/** Every numeric Hidden Value a case change consumes, whatever supplied it:
 * a calculation, a default, or nothing at all. The replay recomputes each one
 * from the worker's recorded actions, so a blank or default value is checked
 * as strictly as a calculated one. */
function caseCalculationRoots(args: CaseCalculationVerification): Uuid[] {
	const { doc, formUuid, consumedFields } = args;
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	return [...consumedFields].filter((uuid) => {
		const field = fields?.get(uuid);
		return (
			field?.kind === "hidden" &&
			(field.type === "decimal" || field.type === "int")
		);
	});
}

function buildCaseCalculationEngine(
	args: CaseCalculationVerification,
	zone: string,
	workerWidgetClock?: () => number,
) {
	const { doc, entryUuid, opening, device } = args;
	const identity = opening.workerIdentity ?? args.identity;
	const localization = effectiveAppLocalization(doc.localization);
	const language = localization.languageOrder.find(
		(tag) => localization.wireCodes[tag] === device.appLanguage,
	);
	const input = buildEngineInput(doc, entryUuid, language ?? null);
	if (!input) return undefined;
	const module = moduleUuidOfForm(doc, entryUuid);
	const knownSearches = new Map(
		opening.endpointSearches?.map((frame) => [frame.menu, frame] as const),
	);
	for (const frame of args.searchFrames ?? [])
		if (!knownSearches.has(frame.menu)) knownSearches.set(frame.menu, frame);
	const search = module && knownSearches.get(module);
	const lookup = restoreOpeningLookup(opening.lookup);
	const caseDatabase = restoreOpeningCases(opening.cases);
	const menu = module && menuWithInheritedCaseSettings(doc, module);
	let searchAnswers: ReadonlyMap<string, string> | undefined;
	if (search) {
		const supplied = new Map(search.answers);
		searchAnswers = opening.endpointSearches?.some(
			(frame) => frame.menu === module,
		)
			? searchInputInstanceValues(
					menu ? (menu.caseListConfig?.searchInputs ?? []) : [],
					supplied,
				)
			: supplied;
	} else if (opening.startingSearchAnswers) {
		searchAnswers = new Map(opening.startingSearchAnswers);
	} else if (module) {
		searchAnswers = openingSearchAnswers({
			doc,
			form: entryUuid,
			module,
			device,
			identity,
			lookup,
			cases: caseDatabase,
			parentChoices: opening.parentChoices,
		});
	}
	const record = formEntryRecord(doc, entryUuid);
	const own = opening.primaryCaseIds[0];
	const caseData =
		own !== undefined &&
		opening.primaryCaseIds.length === 1 &&
		caseSelectionCardinality(record.menu ?? {}) === "single"
			? caseDatabaseToFormPreloads(
					caseDatabase,
					own,
					reachableCaseTypes(record.contentCaseType, doc.caseTypes ?? []),
				)
			: undefined;
	const engine = new FormEngine(
		{
			...input,
			openingAssignments: openingCaseAssignments(
				doc,
				entryUuid,
				new Map(
					opening.reachedCaseIds ??
						opening.choices.map(({ selection, caseId }) => [selection, caseId]),
				),
				caseDatabase,
			),
		},
		record.caseType,
		caseData,
		identity,
		lookup,
		caseDatabase,
		{
			stagedAsync: true,
			entryKey: args.entryKey,
			...(opening.openingCheckpoint && {
				restoredEntry: {
					checkpoint: opening.openingCheckpoint,
					preserveAllValues: true,
				},
			}),
			viewerTimeZone: zone,
			workerWidgetClock,
			device,
			...(args.locationFix !== undefined && { locationFix: args.locationFix }),
			sessionData: opening.sessionData,
			selectedCases:
				opening.selectedCases ??
				entrySelectedCaseIds(
					doc,
					entryUuid,
					opening.primaryCaseIds,
					opening.parentChoices ?? {},
				),
			caseListLookupCounts: opening.caseListLookupCounts,
			searches: [...knownSearches.values()],
			searchResults: search?.results,
			searchAnswers,
		},
	);
	if (
		opening.openingCheckpoint === undefined &&
		(opening.caseCreateIds !== undefined || opening.startedAt !== undefined)
	)
		engine.restoreEntryCheckpoint({
			...engine.entryCheckpoint(),
			caseCreateIds: opening.caseCreateIds,
			startedAt: opening.startedAt,
		});
	return engine;
}

/** The synchronous program builder has no replay. It serves only entries
 * with no numeric Hidden Value for a case change to read. */
export function requireNoCaseCalculations(
	args: CaseCalculationVerification,
): undefined {
	if (hasCaseCalculationsToVerify(args))
		throw new Error(
			"This submission's case changes read a numeric Hidden Value, which only the worker-history replay can check. Build its program with `buildCaseOperationProgramWithRuntime`, which runs that replay.",
		);
	return undefined;
}

/** Replay in the zone the worker's browser evaluated in, read the same way
 * (`deviceTimeZone.ts`), so the calendar each recorded instant falls on is
 * the one the worker's form saw. */
export async function verifyCaseCalculationAnswersAsync(
	args: CaseCalculationVerification,
	allowance: SubmissionReplayAllowance,
	/** Called with the number of actions replayed, after each one. */
	onProgress?: (replayed: number) => void,
): Promise<
	ReadonlyMap<SubmissionAnswerEntry, "number" | "string"> | undefined
> {
	if (!hasCaseCalculationsToVerify(args)) return undefined;
	const zone = resolveDeviceTimeZone(args.viewerTimeZone);
	if (zone === undefined)
		throw new CaptureSubmissionRejectedError(
			unknownDeviceTimeZoneMessage(args.viewerTimeZone ?? ""),
		);
	return evaluateInIsolatedDeviceZone(zone, () =>
		replaySubmission(args, zone, allowance, onProgress),
	);
}

/** Reconstruct the worker's instance in the actual order actions changed it.
 * Committed model logic, including hidden starts and generated activity
 * leaves, is evaluated by the same engine as Preview. */
async function replaySubmission(
	args: CaseCalculationVerification,
	zone: string,
	allowance: SubmissionReplayAllowance,
	onProgress: ((replayed: number) => void) | undefined,
) {
	const invalid = () =>
		new CaptureSubmissionRejectedError(
			"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.",
		);
	const parsed = formWorkerHistorySchema.safeParse(args.answers.workerHistory);
	if (!parsed.success) throw invalid();
	const { actions, reads, widgetClocks = [] } = parsed.data;
	if (
		actions.at(-3)?.kind !== "screen-answers-saved" ||
		actions.at(-2)?.kind !== "submit-prepared" ||
		actions.at(-1)?.kind !== "form-validated"
	)
		throw invalid();
	let nextReading = 0;
	let nextWidget = 0;
	let step = 0;
	const engine = buildCaseCalculationEngine(args, zone, () => {
		const reading = widgetClocks[nextWidget++];
		if (reading?.step !== step) throw invalid();
		return reading.value;
	});
	if (!engine) throw invalid();
	/* The replay earns its time as it moves (`replayAllowedMs`); an action
	 * that outlasts the time earned so far ends the replay. */
	const started = performance.now();
	const deadline = new AbortController();
	const signal = deadline.signal;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const allowUntil = (replayed: number) => {
		clearTimeout(timer);
		timer = setTimeout(
			() => deadline.abort(),
			Math.max(
				0,
				started + replayAllowedMs(allowance, replayed) - performance.now(),
			),
		);
	};
	allowUntil(0);
	const evaluate = (async (source, path, mode = "scalar", state) => {
		const context = engine.workerReplayContext(path, state);
		const candidate = reads[nextReading];
		const reading =
			candidate?.step === step &&
			candidate.path === path &&
			candidate.source === source
				? candidate
				: undefined;
		let used = 0;
		const epoch = dayNumberEpochOf(context);
		context.observeVolatile = (name, operands) => {
			const observed = reading?.values[used++];
			if (!matchesVolatileObservation(observed, name, operands, epoch))
				throw invalid();
			return observed.value;
		};
		const tools = {
			signal,
			deviceTimeZone: zone,
			delay: () => Promise.resolve(),
		};
		const finishReading = () => {
			if (reading === undefined || used === 0) return;
			if (used !== reading.values.length) throw invalid();
			nextReading++;
		};
		try {
			const result =
				typeof mode === "object"
					? await evaluateChoiceProjection(source, context, mode, tools)
					: calculationResult(
							{ nodeset: mode === "nodeset-values-or-scalar" },
							await evaluateRuntimeAsync(source, context, tools),
						);
			finishReading();
			return result;
		} catch (error) {
			// A custom warning can recover after using a device reading. Check
			// the exact sequence before FormEngine handles that failure.
			if (error instanceof XPathNodesetCardinalityError) finishReading();
			throw error;
		}
	}) as FormEngineAsyncEvaluator;
	try {
		await engine.initializeAsync(evaluate);
		for (const action of actions) {
			step++;
			const valid = await engine.replayWorkerAction(action, evaluate);
			if (step === actions.length && valid !== true) throw invalid();
			allowUntil(step);
			onProgress?.(step);
		}
	} catch (error) {
		if (signal.aborted) throw new SubmissionCheckTooLongError();
		throw error;
	} finally {
		clearTimeout(timer);
	}
	if (nextReading !== reads.length || nextWidget !== widgetClocks.length)
		throw invalid();
	const actual = engine.computeOperationAnswers();
	if (!actual) throw invalid();
	const held = new Map<SubmissionAnswerEntry, "number" | "string">();
	const roots = new Set(caseCalculationRoots(args));
	const compare = (
		reported: readonly SubmissionAnswerEntry[],
		replayed: readonly SubmissionAnswerEntry[],
	) => {
		const byId = new Map(replayed.map((entry) => [entry.fieldUuid, entry]));
		if (byId.size !== reported.length) throw invalid();
		for (const entry of reported) {
			const value = byId.get(entry.fieldUuid);
			byId.delete(entry.fieldUuid);
			if (
				!value ||
				value.absent !== entry.absent ||
				JSON.stringify(value.value) !== JSON.stringify(entry.value) ||
				(entry.calculatedClass !== undefined &&
					value.calculatedClass !== entry.calculatedClass)
			)
				throw invalid();
			if (
				roots.has(entry.fieldUuid as Uuid) &&
				value.calculatedClass !== undefined
			)
				held.set(entry, value.calculatedClass);
		}
	};
	compare(args.answers.root, actual.root);
	if (args.answers.repeats.length !== actual.repeats.length) throw invalid();
	for (const report of args.answers.repeats) {
		const replayed = actual.repeats.find(
			({ repeat }) => repeat === report.repeat,
		);
		if (
			!replayed ||
			replayed.iterations.length !== report.iterations.length ||
			JSON.stringify(replayed.parentIterations) !==
				JSON.stringify(report.parentIterations) ||
			JSON.stringify(replayed.instancePositions) !==
				JSON.stringify(report.instancePositions)
		)
			throw invalid();
		for (const [index, reportRow] of report.iterations.entries())
			compare(reportRow, replayed.iterations[index]);
	}
	return held;
}
