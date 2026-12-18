/**
 * What an evaluation sends its worker thread (`evaluateForm.ts` sends it,
 * `formEvaluation.worker.ts` receives it as its `workerData`).
 *
 * A job crosses the thread boundary as a structured clone, so the document
 * it carries is a copy nobody froze, whatever type its sender gave it: a
 * `BlueprintDocShape` on both sides. The worker settles it where it arrives
 * (`formEvaluation.worker.ts::arrived`) before any derivation takes it.
 */
import type { BlueprintDocShape } from "@/lib/domain/blueprint";
import type { AuthorizedOpening } from "./evaluateFormSnapshot";
import type {
	FormEvaluationContext,
	FormEvaluationInput,
} from "./formEvaluationTypes";
import type { PostSubmissionEvaluationInput } from "./postSubmissionEvaluation";
import type {
	evaluateOpeningSearchSnapshot,
	SearchEvaluationInput,
} from "./searchEvaluation";
import type { SubmissionReplayAllowance } from "./submissionReplayLimit";
import type { CaseCalculationVerification } from "./verifyCaseCalculationAnswers";

/** `T` as it crosses: its document open. */
type Crossing<T extends { readonly doc: unknown }> = Omit<T, "doc"> & {
	readonly doc: BlueprintDocShape;
};

/** A job that carries its document beside its input. */
interface DocumentJob<Kind extends string, Input> {
	readonly kind: Kind;
	readonly doc: BlueprintDocShape;
	readonly input: Input;
	readonly context: FormEvaluationContext;
}

export type EvaluationJob =
	| DocumentJob<"form", FormEvaluationInput>
	| DocumentJob<"search", SearchEvaluationInput>
	| DocumentJob<
			"form-search-defaults",
			Pick<SearchEvaluationInput, "moduleUuid" | "answers">
	  >
	| DocumentJob<"after-submit", PostSubmissionEvaluationInput>
	| (DocumentJob<"authorized-opening", FormEvaluationInput> & {
			readonly authorized: AuthorizedOpening;
	  })
	| {
			readonly kind: "opening-search-answers";
			/** The lookup data crosses as its fixture snapshot, and the worker
			 *  derives the rest of it again. */
			readonly input: Omit<
				Crossing<Parameters<typeof evaluateOpeningSearchSnapshot>[0]>,
				"lookup"
			> & { readonly lookup: FormEvaluationContext["lookup"] };
	  }
	| {
			readonly kind: "verify-submission";
			readonly input: Crossing<CaseCalculationVerification>;
			readonly allowance: SubmissionReplayAllowance;
	  };
