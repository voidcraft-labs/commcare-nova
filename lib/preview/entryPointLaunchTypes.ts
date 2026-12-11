import type { Uuid } from "@/lib/domain";
import type { Location } from "@/lib/routing/types";
import type { BuilderSessionState } from "@/lib/session/store";
import type {
	PreviewCaseTarget,
	PreviewMenuCaseSelection,
	PreviewSearchState,
} from "@/lib/session/types";
import type { ReceiptRunTransition } from "./engine/formOpeningSnapshot";

export interface EntryPointSelection {
	readonly moduleUuid: Uuid;
	readonly selectionUuid?: Uuid;
	readonly caseIds: readonly string[];
}
export type EndpointArgumentEdit =
	| { readonly kind: "begin" }
	| {
			readonly kind: "append";
			readonly id: Uuid;
			readonly editRevision: Uuid;
			readonly caseIds: readonly string[];
	  }
	| {
			readonly kind: "remove";
			readonly id: Uuid;
			readonly editRevision: Uuid;
			readonly ordinal: string;
	  };

export type EntryPointLaunchSelection =
	| EntryPointSelection
	| {
			readonly moduleUuid: Uuid;
			readonly selectionUuid?: Uuid;
			readonly argumentDraft: {
				readonly id: Uuid;
				readonly editRevision: Uuid;
			};
	  };

export interface ListIconSource {
	readonly moduleUuid: Uuid;
	readonly columnUuid: Uuid;
}

export interface ListIconReturn {
	readonly location: Location;
	readonly state: Pick<
		BuilderSessionState,
		| "previewSessionId"
		| "previewMenuCaseSelections"
		| "previewSearchStates"
		| "previewCaseTarget"
		| "previewSelectedCase"
		| "previewParentCaseRequest"
		| "previewTaskContinuation"
		| "previewAfterSubmitStack"
		| "previewCaseListRegistrationEntry"
	>;
}

export interface EntryPointPreviewLaunch {
	readonly listIconReturn?: ListIconReturn;
	readonly receiptRunTransition?: ReceiptRunTransition;
	readonly androidOpening?: import("./engine/formOpeningSnapshot").AndroidEntryPointOpening;
	readonly entryPointUuid: Uuid;
	readonly expectedSeq: number;
	/** Run that owns the supplied case arguments before the first screen opens. */
	readonly run?: Uuid;
	readonly location: Location;
	readonly personaUuid?: string;
	readonly menuSelections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	readonly formTarget?: PreviewCaseTarget;
	readonly searchRecovery?: {
		readonly moduleUuid: Uuid;
		readonly state: Extract<PreviewSearchState, { kind: "completed" }>;
	};
	readonly firstMenuSelections?: Readonly<
		Record<string, PreviewMenuCaseSelection>
	>;
	readonly ignoreDisplayConditions: boolean;
	/** The chosen cases the worker's phone lacks (Android), which the form
	 *  opens without their saved values and without a persistent case tile. */
	readonly blankCaseIds?: readonly string[];
}
export type PreparedEntryPointLaunch =
	| {
			readonly kind: "ready";
			readonly launch: EntryPointPreviewLaunch;
			/** The cases the launch claims for its worker (Web Apps' claim
			 *  frame), already written as claim rows by `launchEntryPointAction`
			 *  when it answers `ready`; empty on Android. */
			readonly claimCaseIds: readonly string[];
			/** The chosen cases the worker's phone lacks, which the form opens
			 *  without their saved values (Android). */
			readonly blankCaseIds: readonly string[];
	  }
	| {
			readonly kind: "refused";
			readonly message: string;
			/** The several-case arguments' server draft no longer answers for
			 *  this app, run or worker, so the cases listed for it are gone. */
			readonly reason?: "arguments-changed";
			/** The Web Apps claim posted before a destination stopped the launch. */
			readonly claimCaseIds?: readonly string[];
	  };

export type EntryPointLaunchResult =
	| PreparedEntryPointLaunch
	| {
			readonly kind: "list-icon-stopped";
			readonly caseId: string;
			readonly claimCaseIds?: readonly string[];
	  };
