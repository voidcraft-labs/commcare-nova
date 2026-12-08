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
import type {
	SubmissionAnswerEntry,
	SubmissionOperationAnswers,
} from "./caseDataBindingTypes";
import { buildEngineInput } from "./engineInput";
import { caseListStepSession, entrySelectedCaseIds } from "./entrySessionData";
import { type CaseCalculationRead, FormEngine } from "./formEngine";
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
	read: CaseCalculationRead,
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
	const roots = new Set<Uuid>();
	for (const { fieldUuid, absent, value } of submissionCalculationEntries(
		answers,
	)) {
		const uuid = fieldUuid as Uuid;
		if (absent || value === "" || !consumedFields.has(uuid)) continue;
		const field = fields?.get(uuid);
		if (
			field?.hiddenValueSource === "calculate" &&
			(field.type === "decimal" || field.type === "int")
		)
			roots.add(uuid);
	}
	return [...roots];
}

function caseCalculationReads(args: CaseCalculationVerification) {
	const { doc, formUuid, entryUuid, answers, opening, identity, device } = args;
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
