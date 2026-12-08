import "server-only";

import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	type Uuid,
} from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import type {
	SubmissionAnswerEntry,
	SubmissionOperationAnswers,
} from "./caseDataBindingTypes";
import { buildEngineInput } from "./engineInput";
import { FormEngine } from "./formEngine";
import {
	type FormOpeningProjection,
	restoreOpeningCases,
	restoreOpeningLookup,
} from "./formOpeningSnapshot";
import type { ResolvedPreviewIdentity } from "./identity";
import type { PreviewDevice } from "./previewDevice";

/** A calculated case value may keep its original string even when the
 * destination is numeric. Confirm the branch that ran against the worker's
 * signed restore, never an unrelated record with the same text. */
export function verifyCaseCalculationAnswers(args: {
	readonly doc: BlueprintDoc;
	readonly formUuid: Uuid;
	readonly answers: SubmissionOperationAnswers;
	readonly consumedFields: ReadonlySet<Uuid>;
	readonly opening: FormOpeningProjection;
	readonly device: PreviewDevice;
	readonly identity: ResolvedPreviewIdentity;
	readonly viewerTimeZone?: string;
}): ReadonlySet<SubmissionAnswerEntry> | undefined {
	const { doc, formUuid, answers, opening, identity, device } = args;
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	const neededFields = new Set<Uuid>();
	function includeCalculation(fieldUuid: Uuid) {
		if (neededFields.has(fieldUuid)) return;
		const field = doc.fields[fieldUuid];
		if (field?.kind !== "hidden" || field.calculate === undefined) return;
		neededFields.add(fieldUuid);
		walkExpressionTerms(field.calculate, (term) => {
			if (term.kind === "field") includeCalculation(term.uuid);
		});
	}
	for (const entries of [
		answers.root,
		...answers.repeats.flatMap(({ iterations }) => iterations),
	]) {
		for (const { fieldUuid, absent, value, calculatedClass } of entries) {
			const uuid = fieldUuid as Uuid;
			if (
				absent ||
				calculatedClass !== "string" ||
				value === "" ||
				!args.consumedFields.has(uuid)
			)
				continue;
			const field = fields?.get(uuid);
			if (field?.type === "decimal" || field?.type === "int")
				includeCalculation(uuid);
		}
	}
	if (neededFields.size === 0) return undefined;
	const localization = effectiveAppLocalization(doc.localization);
	const language = localization.languageOrder.find(
		(tag) => localization.wireCodes[tag] === device.appLanguage,
	);
	const input = buildEngineInput(doc, formUuid, language ?? null);
	if (!input) return undefined;
	return evaluateInDeviceZone(
		resolveViewerTimeZone(args.viewerTimeZone),
		() => {
			const engine = new FormEngine(
				input,
				undefined,
				undefined,
				identity,
				restoreOpeningLookup(opening.lookup),
				restoreOpeningCases(opening.cases),
				{
					stagedAsync: true,
					device,
					sessionData: opening.sessionData,
					selectedCases: opening.selectedCases,
				},
			);
			if (opening.caseCreateIds !== undefined)
				engine.restoreEntryCheckpoint({
					...engine.entryCheckpoint(),
					caseCreateIds: opening.caseCreateIds,
				});
			return engine.verifyCaseCalculationAnswers(answers, neededFields);
		},
	);
}
