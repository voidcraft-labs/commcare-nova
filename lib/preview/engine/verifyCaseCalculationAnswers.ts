import "server-only";

import { z } from "zod";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	moduleFormsReadSearch,
	moduleUuidOfForm,
	type Uuid,
} from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { readFormSearchAnswers } from "../caseListRegistration";
import { evaluateAsync } from "../xpath/asyncEvaluator";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import { evaluate } from "../xpath/evaluator";
import { dayNumberEpochOf } from "../xpath/types";
import { matchesVolatileObservation } from "../xpath/volatileValues";
import type {
	SubmissionAnswerEntry,
	SubmissionOperationAnswers,
} from "./caseDataBindingTypes";
import { buildEngineInput } from "./engineInput";
import { caseListStepSession, entrySelectedCaseIds } from "./entrySessionData";
import { FormEngine } from "./formEngine";
import {
	type FormOpeningProjection,
	restoreOpeningCases,
	restoreOpeningLookup,
} from "./formOpeningSnapshot";
import { previewSessionValues, type ResolvedPreviewIdentity } from "./identity";
import type { PreviewDevice } from "./previewDevice";
import { searchInputInstanceValues } from "./runtimeBindings";
import { type CompletedFormSearch, formSearchReads } from "./xpathInstances";

/** A calculated case value may keep its original string even when the
 * destination is numeric. Confirm the branch that ran against the worker's
 * signed restore, never an unrelated record with the same text. */
export interface CaseCalculationVerification {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly entryUuid: Uuid;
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
		slot: z.enum(["calculate", "relevant"]),
		readings: z.array(
			z.strictObject({
				name: z.enum(["now", "today", "random", "uuid"]),
				value: z.union([z.number(), z.string()]),
			}),
		),
	}),
);

type CalculationRead =
	ReturnType<FormEngine["caseCalculationReads"]> extends Generator<
		infer Read,
		unknown,
		never
	>
		? Read
		: never;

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
	return ({ path, slot, context }: CalculationRead) => {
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

function caseCalculationReads(args: CaseCalculationVerification) {
	const { doc, formUuid, entryUuid, answers, opening, identity, device } = args;
	const fields = formExpressionFacts(doc, formUuid)?.fields;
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
		]) {
			if (expression === undefined) continue;
			walkExpressionTerms(expression, (term) => {
				if (term.kind === "field") includeField(term.uuid);
			});
		}
	}
	for (const entries of [
		answers.root,
		...answers.repeats.flatMap(({ iterations }) => iterations),
	]) {
		for (const { fieldUuid, absent, value, calculatedClass } of entries) {
			const uuid = fieldUuid as Uuid;
			if (
				absent ||
				calculatedClass === undefined ||
				value === "" ||
				!args.consumedFields.has(uuid)
			)
				continue;
			const field = fields?.get(uuid);
			if (
				field?.hiddenValueSource === "calculate" &&
				(field.type === "decimal" || field.type === "int")
			)
				includeField(uuid);
		}
	}
	if (neededFields.size === 0) return undefined;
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
	} else if (
		module &&
		menu &&
		moduleFormsReadSearch(menu) &&
		formSearchReads(doc, entryUuid, module).get(module)?.readsAnswers
	) {
		const session = previewSessionValues(identity, device);
		const rows = new Map(
			caseDatabase.rows.map((row) => [row.case_id, row.case_name]),
		);
		const starting = readFormSearchAnswers({
			searchInputs: menu.caseListConfig?.searchInputs ?? [],
			admission: { kind: "not-applicable" },
			formsReadSearch: true,
			searchState: undefined,
			openedByLink: false,
			world: {
				session,
				environment: {
					doc,
					moduleUuid: module,
					lookup,
					caseDatabase,
					sessionData: caseListStepSession(doc, module, {
						session,
						caseDatabase,
						menuSelections: Object.fromEntries(
							Object.entries(opening.parentChoices ?? {}).flatMap(
								([id, ids]) => {
									const caseType = doc.modules[id]?.caseType;
									return caseType
										? [
												[
													id,
													{
														caseType,
														cases: ids.map((caseId) => ({
															caseId,
															caseName: rows.get(caseId) ?? "",
														})),
													},
												],
											]
										: [];
								},
							),
						),
					}).data,
				},
			},
		});
		if (starting.kind === "read") searchAnswers = starting.value;
	}
	const engine = new FormEngine(
		input,
		undefined,
		undefined,
		identity,
		lookup,
		caseDatabase,
		{
			stagedAsync: true,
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
	if (opening.openingCheckpoint !== undefined)
		engine.restoreEntryCheckpoint(opening.openingCheckpoint);
	else if (
		opening.caseCreateIds !== undefined ||
		opening.startedAt !== undefined
	)
		engine.restoreEntryCheckpoint({
			...engine.entryCheckpoint(),
			caseCreateIds: opening.caseCreateIds,
			startedAt: opening.startedAt,
		});
	return engine.caseCalculationReads(answers, neededFields);
}

export function verifyCaseCalculationAnswers(
	args: CaseCalculationVerification,
): ReadonlySet<SubmissionAnswerEntry> | undefined {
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
				const value = evaluate(source, context);
				assertConsumed();
				read = reads.next(value);
			}
			return read.value;
		},
	);
}

export async function verifyCaseCalculationAnswersAsync(
	args: CaseCalculationVerification,
): Promise<ReadonlySet<SubmissionAnswerEntry> | undefined> {
	const zone = resolveViewerTimeZone(args.viewerTimeZone);
	const reads = evaluateInDeviceZone(zone, () => caseCalculationReads(args));
	if (!reads) return undefined;
	const observe = withRetainedObservations(args.answers);
	const signal = AbortSignal.timeout(30_000);
	let read = evaluateInDeviceZone(zone, () => reads.next());
	while (!read.done) {
		const assertConsumed = observe(read.value);
		const { source, context } = read.value;
		const value = await evaluateAsync(source, context, {
			signal,
			deviceTimeZone: zone,
			delay: () => Promise.resolve(),
		});
		assertConsumed();
		read = evaluateInDeviceZone(zone, () => reads.next(value));
	}
	return read.value;
}
