import type { LanguageTag, Uuid } from "@/lib/domain";
import type { DeviceLocation } from "@/lib/domain/locationCapture";
import type { XPathRuntimeFailureReason } from "../xpath/workerProtocol";
import type { SetvalueRefusalDetails } from "./answerCast";
import type { FormAnswerValue } from "./formAnswerValue";
import type { ResolvedPreviewIdentity } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { PreviewDevice } from "./previewDevice";
import type {
	CaseDatabaseSnapshot,
	CompletedFormSearch,
	SearchResultsSnapshot,
} from "./xpathInstances";
export interface FormEvaluationFault {
	readonly path: string;
	readonly expression: string;
	readonly code: string;
	readonly reason?: XPathRuntimeFailureReason;
}
export class FormEvaluationInputError extends Error {
	readonly name = "FormEvaluationInputError";
	constructor(
		message: string,
		readonly fault?: FormEvaluationFault,
	) {
		super(message);
	}
}

/** A form CommCare refuses to run as asked: a setvalue's cast turned away a
 * preloaded value, a starting value or a repeat insert's starting value. */
export interface FormRefusalDetails extends SetvalueRefusalDetails {
	readonly kind: "form-refused";
	/** The refusal as one sentence, in English. */
	readonly sentence: string;
}

/** The running app refuses this form (or one requested repeat insert); an
 * evaluation reports why instead of a result. */
export class FormRefusedError extends FormEvaluationInputError {
	readonly refusal: FormRefusalDetails;

	constructor(refusal: FormRefusalDetails) {
		super(refusal.sentence);
		this.refusal = refusal;
	}
}

export interface FormEvaluationInput {
	readonly formUuid: Uuid;
	/** Internal page navigation for a retained test journey. */
	readonly sectionUuid?: Uuid;
	/** Internal screen navigation for a retained test journey: the path of a
	 *  screen of `FormEngine.formScreens()`, entered as `sectionUuid` is,
	 *  every earlier screen validated in order. */
	readonly screenPath?: string;
	readonly answers: readonly { path: string; value: FormAnswerValue }[];
	readonly repeats?: readonly { path: string; count: number }[];
	readonly caseIds?: readonly string[];
	/** For a form that keeps its own opening choices, the record each choice
	 *  a worker makes from a list holds, by the choice's name. */
	readonly openingRecords?: readonly { name: string; caseId: string }[];
	readonly searchAnswers?: readonly { name: string; value: string }[];
	readonly language?: LanguageTag;
}

export interface FormEvaluationEntry {
	readonly entryKey: string;
	readonly language?: LanguageTag;
	readonly checkpoint: import("./formEngine").FormEngineEntryCheckpoint;
}

export interface FormEvaluationContext {
	/** A standalone check replayed the named choices through their case lists. */
	readonly checkedOpening?: {
		readonly entryKey: string;
		readonly heldEntryValues?: Readonly<Record<string, string>>;
	};
	readonly aliasLinks?: import("@/lib/case-store/aliasLinkWitness").AliasLinkWitnesses;
	/** Set by the server only while evaluating an isolated App Test namespace. */
	readonly appTest?: true;
	/** Internal app-test continuation. Ordinary form checks omit both. */
	entry?: FormEvaluationEntry;
	captureEntry?: boolean;
	/** A worker pressed Submit in this retained entry. Looking at its form
	 * keeps an untouched date widget separate from the stored answer. */
	submitEntry?: boolean;
	identity: ResolvedPreviewIdentity;
	/** The device the check or journey session runs on: its platform's
	 *  screens, recalculation, day numbers and session values. */
	device: PreviewDevice;
	readonly locationFix?: DeviceLocation;
	cases: CaseDatabaseSnapshot;
	lookup: Pick<
		PreviewLookupData,
		"projectRevision" | "definitions" | "rowsByTable"
	>;
	/** What the search of the form's search-first module returned
	 * (`searchResultsSnapshot.ts`), read as `results:inline` by the form and
	 * its after-submit links. Absent, the form has no search results. */
	searchResults?: SearchResultsSnapshot;
	/** The actual completed Search, or the separately opened manager's raw
	 * starting answers. The form turns this held state into its instance once. */
	readonly searches?: readonly CompletedFormSearch[];
	/** Answers from completed inline queries on the current device route. */
	readonly earlierSearchAnswers?: ReadonlyMap<
		string,
		Readonly<Record<string, string>>
	>;
	/** The Search answers a form of a search-first module reads when the
	 * input supplies none: each Search field's starting value. */
	searchAnswers?: readonly { name: string; value: string }[];
	/** The running session the entry starts from: the app its `uuid()`
	 * datums are minted in and the menu's case choices
	 * (`entrySessionData.ts`). Without it the entry holds its selected
	 * records alone. */
	session?: {
		readonly appId: string;
		readonly routeModuleUuid?: Uuid;
		readonly entryChoices?: readonly import("@/lib/session/types").PreviewEntryChoice[];
		readonly heldEntryValues?: Readonly<Record<string, string>>;
		readonly menuSelections: Readonly<
			Record<string, import("@/lib/session/types").PreviewMenuCaseSelection>
		>;
	};
}
