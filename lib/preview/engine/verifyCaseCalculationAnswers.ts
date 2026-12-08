import "server-only";

import { z } from "zod";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	type BlueprintDoc,
	caseSelectionCardinality,
	effectiveAppLocalization,
	moduleUuidOfForm,
	reachableCaseTypes,
	type Uuid,
} from "@/lib/domain";
import { formEntryRecord } from "@/lib/domain/advancedEntryDatums";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { evaluateRuntimeAsync } from "../xpath/asyncEvaluator";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import { evaluateRuntime } from "../xpath/evaluator";
import {
	isXPathNodeSet,
	unpackXPathRuntimeValue,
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
import {
	type CaseCalculationRead,
	FormEngine,
	type FormEngineAsyncEvaluator,
} from "./formEngine";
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
	readonly identity: ResolvedPreviewIdentity;
	readonly viewerTimeZone?: string;
}

const observationSchema = z.array(
	z.strictObject({
		path: z.string(),
		slot: z.enum(["calculate", "relevant", "query"]),
		readings: z.array(
			z.strictObject({
				name: z.enum(["now", "today", "random", "uuid", "encrypt-iv"]),
				value: z.union([z.number(), z.string()]),
			}),
		),
	}),
);

function withRetainedObservations(answers: SubmissionOperationAnswers) {
	const parsed = observationSchema.safeParse(answers.observations ?? []);
	const mismatch = () =>
		new CaptureSubmissionRejectedError(
			"This form’s clock or generated values are no longer available. You can reopen the form to run the calculation again.",
		);
	if (!parsed.success) throw mismatch();
	const readingsByPath = new Map(
		parsed.data.map((step) => [`${step.slot}:${step.path}`, step.readings]),
	);
	if (readingsByPath.size !== parsed.data.length) throw mismatch();
	return ({ path, slot, context }: CaseCalculationRead) => {
		const readings = readingsByPath.get(`${slot}:${path}`);
		let used = 0;
		const epoch = dayNumberEpochOf(context);
		context.observeVolatile = (name, args) => {
			const observation = readings?.[used++];
			if (!matchesVolatileObservation(observation, name, args, epoch))
				throw mismatch();
			return observation.value;
		};
		return () => {
			if (used !== (readings?.length ?? 0)) throw mismatch();
		};
	};
}

function calculationResult(
	read: Pick<CaseCalculationRead, "nodeset">,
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

function caseCalculationRoots(args: CaseCalculationVerification): Uuid[] {
	const { doc, formUuid, answers, consumedFields } = args;
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	const candidates =
		answers.workerHistory === undefined && !args.opening.workerHistoryRequired
			? submissionCalculationEntries(answers).flatMap(
					({ fieldUuid, absent, value }) =>
						absent || value === "" ? [] : [fieldUuid as Uuid],
				)
			: consumedFields;
	return [...new Set(candidates)].filter((uuid) => {
		if (!consumedFields.has(uuid)) return false;
		const field = fields?.get(uuid);
		return (
			(field?.hiddenValueSource === "calculate" ||
				((answers.workerHistory !== undefined ||
					args.opening.workerHistoryRequired) &&
					field?.kind === "hidden")) &&
			(field.type === "decimal" || field.type === "int")
		);
	});
}

function caseCalculationReads(args: CaseCalculationVerification) {
	const { doc, formUuid, answers } = args;
	const roots = caseCalculationRoots(args);
	if (roots.length === 0) return undefined;
	const structure = formStructure(doc, formUuid);
	const neededFields = new Set<Uuid>();
	function includeField(fieldUuid: Uuid) {
		const structural = structure?.fields.get(fieldUuid);
		if (!structural || neededFields.has(fieldUuid)) return;
		neededFields.add(fieldUuid);
		includeField(structural.parent);
		const relevance = structure?.expressionAt({
			entity: "field",
			uuid: fieldUuid,
			slot: "relevant",
		});
		const field = doc.fields[fieldUuid];
		for (const expression of [
			relevance,
			field?.kind === "hidden" ? field.calculate : undefined,
			field?.kind === "repeat" && field.repeat_mode === "query_bound"
				? field.data_source.ids_query
				: undefined,
		]) {
			if (expression === undefined) continue;
			walkExpressionTerms(expression, (term) => {
				if (term.kind === "field") includeField(term.uuid);
				if (term.kind === "repeat-row") includeField(term.repeat);
				if (term.kind === "form-node") {
					if (term.node.kind === "repeat") includeField(term.node.repeat);
					else if ("activity" in term.node) includeField(term.node.activity);
				}
			});
		}
	}
	for (const root of roots) includeField(root);
	if (neededFields.size === 0) return undefined;
	const engine = buildCaseCalculationEngine(args);
	return engine?.caseCalculationReads(answers, neededFields);
}

function buildCaseCalculationEngine(
	args: CaseCalculationVerification,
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
	const caseDatabase = restoreOpeningCases(opening.cases, doc.caseTypes);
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
			...(args.answers.workerHistory !== undefined &&
				opening.openingCheckpoint && {
					restoredEntry: {
						checkpoint: opening.openingCheckpoint,
						preserveAllValues: true,
					},
				}),
			viewerTimeZone: resolveViewerTimeZone(args.viewerTimeZone),
			workerWidgetClock,
			device,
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
	if (opening.openingCheckpoint !== undefined) {
		if (args.answers.workerHistory === undefined)
			engine.restoreEntryCheckpoint(opening.openingCheckpoint);
	} else if (
		opening.caseCreateIds !== undefined ||
		opening.startedAt !== undefined
	)
		engine.restoreEntryCheckpoint({
			...engine.entryCheckpoint(),
			caseCreateIds: opening.caseCreateIds,
			startedAt: opening.startedAt,
		});
	return engine;
}

export function verifyCaseCalculationAnswers(
	args: CaseCalculationVerification,
): ReadonlyMap<SubmissionAnswerEntry, "number" | "string"> | undefined {
	return evaluateInDeviceZone(
		resolveViewerTimeZone(args.viewerTimeZone),
		() => {
			const reads = caseCalculationReads(args);
			if (!reads) return undefined;
			const observe = withRetainedObservations(args.answers);
			let read = reads.next();
			while (!read.done) {
				const assertConsumed = observe(read.value);
				const { source, context } = read.value;
				const value = calculationResult(
					read.value,
					evaluateRuntime(source, context),
				);
				assertConsumed();
				read = reads.next(value);
			}
			return read.value;
		},
	);
}

export async function verifyCaseCalculationAnswersAsync(
	args: CaseCalculationVerification,
): Promise<
	ReadonlyMap<SubmissionAnswerEntry, "number" | "string"> | undefined
> {
	const zone = resolveViewerTimeZone(args.viewerTimeZone);
	if (
		(args.answers.workerHistory !== undefined ||
			args.opening.workerHistoryRequired) &&
		hasCaseCalculationsToVerify(args)
	)
		return replaySubmission(args, zone);
	const reads = evaluateInDeviceZone(zone, () => caseCalculationReads(args));
	if (!reads) return undefined;
	const observe = withRetainedObservations(args.answers);
	const signal = AbortSignal.timeout(30_000);
	let read = evaluateInDeviceZone(zone, () => reads.next());
	while (!read.done) {
		const assertConsumed = observe(read.value);
		const { source, context } = read.value;
		const runtime = await evaluateRuntimeAsync(source, context, {
			signal,
			deviceTimeZone: zone,
			delay: () => Promise.resolve(),
		});
		assertConsumed();
		const current = read.value;
		read = evaluateInDeviceZone(zone, () =>
			reads.next(calculationResult(current, runtime)),
		);
	}
	return read.value;
}

/** Reconstruct the worker's instance in the actual order actions changed it.
 * Committed model logic, including hidden starts and generated activity
 * leaves, is evaluated by the same engine as Preview. */
async function replaySubmission(
	args: CaseCalculationVerification,
	zone: string,
) {
	const invalid = (...why: unknown[]) => {
		// SCRATCH: remove before the PR heads.
		if (process.env.VITEST)
			console.error(
				"SCRATCH-REPLAY",
				new Error().stack?.split("\n")[2],
				JSON.stringify(why).slice(0, 4000),
			);
		return new CaptureSubmissionRejectedError(
			"This form’s earlier answers or calculated values no longer match. You can reopen the form and try again.",
		);
	};
	const parsed = formWorkerHistorySchema.safeParse(args.answers.workerHistory);
	if (!parsed.success) throw invalid("site1", parsed.error.issues.slice(0, 5));
	const { actions, reads, widgetClocks = [] } = parsed.data;
	if (
		actions.at(-3)?.kind !== "screen-answers-saved" ||
		actions.at(-2)?.kind !== "submit-prepared" ||
		actions.at(-1)?.kind !== "form-validated"
	)
		throw invalid("site2", actions.slice(-4));
	let nextReading = 0;
	let nextWidget = 0;
	let step = 0;
	const engine = buildCaseCalculationEngine(args, () => {
		const reading = widgetClocks[nextWidget++];
		if (reading?.step !== step) throw invalid("site3");
		return reading.value;
	});
	if (!engine) throw invalid("site4");
	const signal = AbortSignal.timeout(30_000);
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
				throw invalid("site5");
			return observed.value;
		};
		const result = await evaluateRuntimeAsync(source, context, {
			signal,
			deviceTimeZone: zone,
			delay: () => Promise.resolve(),
		});
		if (reading !== undefined && used > 0) {
			if (used !== reading.values.length) throw invalid("site6");
			nextReading++;
		}
		return calculationResult(
			{ nodeset: mode === "nodeset-values-or-scalar" },
			result,
		);
	}) as FormEngineAsyncEvaluator;
	await engine.initializeAsync(evaluate);
	for (const action of actions) {
		step++;
		const valid = await engine.replayWorkerAction(action, evaluate);
		if (step === actions.length && valid !== true) throw invalid(step, action);
	}
	if (nextReading !== reads.length || nextWidget !== widgetClocks.length)
		throw invalid(nextReading, reads, nextWidget, widgetClocks.length);
	const actual = engine.computeOperationAnswers();
	if (!actual) throw invalid("site7");
	const held = new Map<SubmissionAnswerEntry, "number" | "string">();
	const roots = new Set(caseCalculationRoots(args));
	const compare = (
		reported: readonly SubmissionAnswerEntry[],
		replayed: readonly SubmissionAnswerEntry[],
	) => {
		const byId = new Map(replayed.map((entry) => [entry.fieldUuid, entry]));
		if (byId.size !== reported.length) throw invalid(reported, replayed);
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
				throw invalid(entry, value);
			if (
				roots.has(entry.fieldUuid as Uuid) &&
				value.calculatedClass !== undefined
			)
				held.set(entry, value.calculatedClass);
		}
	};
	compare(args.answers.root, actual.root);
	if (args.answers.repeats.length !== actual.repeats.length)
		throw invalid("site8");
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
			throw invalid("site9");
		for (const [index, reportRow] of report.iterations.entries())
			compare(reportRow, replayed.iterations[index]);
	}
	return held;
}
