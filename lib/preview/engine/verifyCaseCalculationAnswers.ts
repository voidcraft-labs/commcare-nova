import "server-only";

import { resolveViewerTimeZone } from "@/lib/case-store/sql/viewerTimeZone";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	type Uuid,
} from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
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
	readonly opening: FormOpeningProjection;
	readonly device: PreviewDevice;
	readonly identity: ResolvedPreviewIdentity;
	readonly viewerTimeZone?: string;
}): ReadonlySet<SubmissionAnswerEntry> | undefined {
	const { doc, formUuid, answers, opening, identity, device } = args;
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	const carriesNumericCopy = (rows: readonly SubmissionAnswerEntry[]) =>
		rows.some(({ fieldUuid, value, calculatedClass }) => {
			if (calculatedClass !== "string" || value === "") return false;
			const field = fields?.get(fieldUuid as Uuid);
			return (
				field?.hiddenValueSource === "calculate" &&
				(field.type === "decimal" || field.type === "int")
			);
		});
	if (
		!carriesNumericCopy(answers.root) &&
		!answers.repeats.some(({ iterations }) =>
			iterations.some(carriesNumericCopy),
		)
	)
		return undefined;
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
			return engine.verifyCaseCalculationAnswers(answers);
		},
	);
}
