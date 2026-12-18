import { z } from "zod";
import type { PersistableDoc, Uuid } from "@/lib/domain";
import { uuidSchema } from "@/lib/domain";
import { PREVIEW_CASE_SELECTION_MAXIMUM } from "@/lib/domain/caseSelectionLimits";
import {
	appLanguageIdentitySchema,
	type LanguageTag,
} from "@/lib/domain/localization";
import {
	type DeviceLocation,
	deviceLocationSchema,
} from "@/lib/domain/locationCapture";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import { PLATFORMS, type Platform } from "@/lib/domain/platforms";
import {
	type RequiredAndroidApp,
	requiredAndroidAppsSchema,
} from "@/lib/domain/requiredAndroidApps";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import type { StoredLocation } from "@/lib/organization/types";
import { evaluationScenarioSchema } from "@/lib/preview/engine/evaluationScenario";
import {
	type PreviewSearchFacts,
	previewSearchTargetSchema,
} from "@/lib/preview/searchSettings";
import type {
	PreviewCaseListRegistrationLaunch,
	PreviewEntryChoice,
	PreviewMenuCaseSelection,
} from "@/lib/session/types";
import type { AfterSubmitStackState } from "../afterSubmitStack";
import { formAnswerValueSchema } from "../engine/formAnswerValue";
import type { FormEvaluationEntry } from "../engine/formEvaluationTypes";
import type { PreviewSessionUser } from "../engine/identity";
import type { PostSubmissionFrame } from "../engine/postSubmissionEvaluation";
import type { SearchEvaluationInput } from "../engine/searchEvaluation";
import type {
	CaseDatabaseSnapshot,
	SearchResultsSnapshot,
} from "../engine/xpathInstances";

const answer = z.strictObject({
	path: z.string().min(1).max(1024),
	value: formAnswerValueSchema,
});
const testOwner = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("me") }),
	z.strictObject({ kind: z.literal("persona"), personaUuid: uuidSchema }),
	z.strictObject({ kind: z.literal("place"), locationUuid: uuidSchema }),
]);
export const appTestSessionIdSchema = z
	.string()
	.regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/)
	.describe(
		"A test-local session label, one to forty letters, digits, underscores or hyphens, starting with a letter or digit. This is not an app entity address.",
	);

const sensorFixInput = deviceLocationSchema
	.optional()
	.describe(
		"Simulated Android location fix for automatic capture in this Android session. Omit to simulate location permission denied or a device without a fix. A location question still uses its own answer.",
	);

const defaultSensorFixInput = deviceLocationSchema
	.optional()
	.describe(
		"Simulated Android location fix every Android session takes for automatic capture unless it names its own. Web Apps sessions send no location. Omit to simulate location permission denied or a device without a fix.",
	);

export const appTestStartSchema = z.strictObject({
	installedAndroidApps: requiredAndroidAppsSchema
		.optional()
		.describe(
			"Apps already installed on the Preview phone for this test. An Android app with missing requirements stops before opening. Web Apps ignores this selection.",
		),
	locationFix: defaultSensorFixInput,
	sessions: z
		.array(
			z.strictObject({
				id: appTestSessionIdSchema,
				installedAndroidApps: requiredAndroidAppsSchema
					.optional()
					.describe(
						"Apps already installed on this session’s Preview phone. Omit to use the test’s device setup.",
					),
				locationFix: sensorFixInput,
				personaUuid: z
					.string()
					.min(1)
					.max(1024)
					.nullable()
					.optional()
					.describe(
						"A saved Preview identity's name or stable ID; null or omitted means yourself.",
					),
				language: appLanguageIdentitySchema.optional(),
				platform: z
					.enum(PLATFORMS)
					.optional()
					.describe(
						"Where this session runs: web-apps or android, a platform the saved app runs on. Omit to use Web Apps when the app runs on both, or its only platform.",
					),
			}),
		)
		.min(1)
		.max(4)
		.optional()
		.describe(
			"Up to four retained worker sessions sharing this test's isolated records. IDs must be unique. The first is primary; omitting sessions creates one default session. Each retains its own identity, language, navigation, answers and open-form record snapshot.",
		),
	language: appLanguageIdentitySchema
		.optional()
		.describe(
			"A language configured in the saved app. Omit to use its default worker language.",
		),
	platform: z
		.enum(PLATFORMS)
		.optional()
		.describe(
			"Where sessions that leave out platform run: web-apps or android, a platform the saved app runs on. Omit to use Web Apps when the app runs on both, or its only platform.",
		),
	searchTarget: previewSearchTargetSchema
		.optional()
		.describe(
			"The Preview search settings to use for this test, either local or a destination this app uses.",
		),
	purpose: z
		.string()
		.min(1)
		.max(1000)
		.describe("The worker journey and expected result to investigate."),
	scenario: evaluationScenarioSchema
		.optional()
		.describe(
			"Optional starting records in isolated test storage. Omit to exercise creation from no business records. Supplied records are test prerequisites, not evidence that the app creates or provides them. IDs are test labels; parentId refers to another supplied record. Live case rows are never copied.",
		),
	owners: z
		.array(
			z.strictObject({
				recordId: z.string().min(1).max(200),
				owner: testOwner,
			}),
		)
		.max(200)
		.optional()
		.describe(
			"Owners of supplied records. Omitted records belong to you; role and place visibility still apply.",
		),
	places: z
		.array(
			z.strictObject({
				uuid: uuidSchema,
				name: z.string().min(1).max(255),
				levelUuid: uuidSchema,
				parentUuid: uuidSchema.optional(),
				values: z.record(uuidSchema, z.string().max(1000)).optional(),
			}),
		)
		.max(100)
		.optional()
		.describe(
			"Fictional places for this test only. Use the app's existing organization levels. They are never deployment data.",
		),
	assignments: z
		.array(
			z.strictObject({
				personaUuid: uuidSchema,
				locationUuids: z
					.array(uuidSchema)
					.max(100)
					.describe(
						"Assigned places, primary first. An empty list clears this test assignment.",
					),
			}),
		)
		.max(100)
		.optional()
		.describe(
			"Place assignments for this test only, for Preview identities already saved in the app.",
		),
});
export type AppTestStartInput = z.infer<typeof appTestStartSchema>;

function actionSchema<R extends z.ZodType<string>>(reference: R) {
	return z.discriminatedUnion("kind", [
		z.strictObject({
			kind: z.literal("language"),
			language: appLanguageIdentitySchema,
		}),
		z.strictObject({
			kind: z.literal("section"),
			sectionUuid: reference.describe(
				"A section offered by the current form. Forward navigation validates earlier pages.",
			),
		}),
		z.strictObject({
			kind: z.literal("detailTab"),
			tabUuid: reference.describe(
				"A visible tab UUID or title on the current case Details screen.",
			),
		}),
		z.strictObject({
			kind: z.literal("caseContext"),
			expanded: z.boolean(),
			tabUuid: reference
				.optional()
				.describe(
					"Choose an available detail tab while expanding the form context.",
				),
		}),
		z.strictObject({ kind: z.literal("observe") }),
		z.strictObject({ kind: z.literal("continue") }),
		z.strictObject({ kind: z.literal("back") }),
		z.strictObject({ kind: z.literal("routeContinue") }),
		z.strictObject({ kind: z.literal("routeBack") }),
		z.strictObject({ kind: z.literal("pageNext") }),
		z.strictObject({ kind: z.literal("pagePrevious") }),
		z.strictObject({
			kind: z.literal("identity"),
			personaUuid: reference
				.nullable()
				.describe(
					"A saved Preview identity, or null for yourself. Returns to app entry.",
				),
		}),
		z.strictObject({ kind: z.literal("menu"), moduleUuid: reference }),
		z.strictObject({
			kind: z.literal("records"),
			moduleUuid: reference
				.optional()
				.describe(
					"The menu whose case list to open, where the current screen lists the case lists of several menus. Omit on a menu to open its own records.",
				),
		}),
		z.strictObject({
			kind: z.literal("page"),
			offset: z.number().int().min(0).max(2000),
		}),
		z.strictObject({ kind: z.literal("form"), formUuid: reference }),
		z.strictObject({
			kind: z.literal("select"),
			caseIds: z
				.array(z.string().min(1).max(255))
				.min(1)
				.max(PREVIEW_CASE_SELECTION_MAXIMUM),
		}),
		z.strictObject({
			kind: z.literal("checkRecords"),
			caseIds: z.array(z.string().min(1).max(255)).min(1).max(50),
			checked: z.boolean(),
		}),
		z.strictObject({ kind: z.literal("continueSelection") }),
		z.strictObject({ kind: z.literal("clearSearch") }),
		z.strictObject({
			kind: z.literal("search"),
			answers: z
				.array(
					z.strictObject({
						name: z.string().min(1),
						value: z.string().max(1000),
					}),
				)
				.max(100),
		}),
		z.strictObject({
			kind: z.literal("answer"),
			answers: z.array(answer).max(200),
			repeats: z
				.array(
					z.strictObject({
						path: z.string().min(1).max(1024),
						count: z.number().int().min(0).max(100),
					}),
				)
				.max(50)
				.optional(),
		}),
		z.strictObject({ kind: z.literal("submit") }),
		z.strictObject({ kind: z.literal("home") }),
		z.strictObject({ kind: z.literal("sync") }),
		z.strictObject({ kind: z.literal("finish") }),
	]);
}
export const appTestActionSchema = actionSchema(uuidSchema);
export const appTestAuthoredActionSchema = actionSchema(
	z
		.string()
		.min(1)
		.max(1024)
		.describe(
			"Saved entity name or stable ID; sections also accept their full field path in the current form.",
		),
);
export type AppTestAuthoredAction = z.infer<typeof appTestAuthoredActionSchema>;
export type AppTestAction = z.infer<typeof appTestActionSchema>;

export const appTestExpectationSchema = z.strictObject({
	screen: z
		.enum([
			"home",
			"menu",
			"browse",
			"search",
			"results",
			"details",
			"form",
			"after-submit",
		])
		.optional(),
	moduleUuid: z
		.string()
		.min(1)
		.max(1024)
		.optional()
		.describe("Expected menu name or stable ID."),
	formUuid: z
		.string()
		.min(1)
		.max(1024)
		.optional()
		.describe("Expected form name or stable ID."),
	submitted: z
		.boolean()
		.optional()
		.describe(
			"Whether this action committed a form submission to test records.",
		),
});
export const appTestActionItemSchema = z.strictObject({
	sessionId: appTestSessionIdSchema
		.optional()
		.describe(
			"Session to advance. Omit to use the primary session. Other sessions keep their open forms and answers.",
		),
	action: appTestAuthoredActionSchema,
	expect: appTestExpectationSchema.optional(),
});
export const appTestActionsSchema = z
	.array(appTestActionItemSchema)
	.min(1)
	.max(8)
	.describe(
		"Ordered worker actions. Stops at the first refusal, failed forward validation, unavailable destination or unmet expectation. Each item consumes one of the journey's 200 steps.",
	);
export type AppTestExpectation = z.infer<typeof appTestExpectationSchema>;

export interface AppTestLookupProof {
	groups?: true;
	tableIds: LookupTableId[];
	workers: { personaUuid: Uuid | null; digest: string }[];
}
export interface AppTestSnapshot {
	purpose: string;
	blueprint: PersistableDoc;
	user: PreviewSessionUser;
	projectSpace: string | null;
	androidAppLabels?: import("@/lib/domain/requiredAndroidApps").AndroidAppLabels;
	/** A pinned test keeps the original team-confirmed configuration, even when the destination later changes. */
	searchFacts?: PreviewSearchFacts;
	lookup: {
		projectRevision: string;
		proof?: AppTestLookupProof;
		workers?: readonly {
			/** The index schema declared by this worker’s restore; older captures have none. */
			fixtureIndices?: readonly (readonly [
				LookupTableId,
				readonly LookupColumnId[],
			])[];
			groupScope?: Pick<
				import("../engine/restoreScope").WorkerRestoreScope,
				"groups" | "ownerIds" | "placeGroupCount"
			>;
			personaUuid: Uuid | null;
			rows: readonly (readonly [LookupTableId, readonly LookupFixtureRow[]])[];
		}[];
		definitions: readonly LookupTableDefinition[];
		rows: readonly (readonly [LookupTableId, readonly LookupFixtureRow[]])[];
	};
	organizationRevision: string;
	locations: readonly StoredLocation[];
	testPlaceIds: readonly string[];
	testAssignmentPersonaIds: readonly string[];
}

/** Only a case action in this session's own receipt can keep a case
 * available for submission after it leaves the restore. */
export interface AppTestCaseSnapshot extends CaseDatabaseSnapshot {
	readonly submittedCaseIds?: readonly string[];
}

export type AppTestScreen =
	| { kind: "home" }
	/** Android's home screen, where an Android session starts and its `home`
	 *  and an `app_home` submission return; `continue` (Start) opens the
	 *  module list. */
	| { kind: "device-home" }
	| { kind: "after-submit"; moduleUuid: Uuid; message: string }
	| {
			kind: "menu";
			moduleUuid: Uuid;
			/** A leaf record's inline form chooser, not a persistent menu datum. */
			selection?: PreviewMenuCaseSelection;
			/** The entry supplying the retained choice before the form command. */
			sharedFormUuid?: Uuid;
			taskCases?: AppTestCaseSnapshot;
	  }
	| {
			kind: "details";
			tabUuid?: Uuid;
			offset?: number;
			moduleUuid: Uuid;
			caseId: string;
			source: Extract<AppTestScreen, { kind: "records" }>;
	  }
	| {
			kind: "records";
			moduleUuid: Uuid;
			/** Opened from the module's case list menu entry
			 *  (`Module.caseListMenuItem`): a chosen case takes the entry's
			 *  route (`caseListMenuItemSelection`) instead of opening a form. A
			 *  bare case list's landing is the same list without the mark. */
			openedFrom?: "case-list-menu-item";
			formEntry?: {
				readonly moduleUuid: Uuid;
				readonly formUuid: Uuid;
				/** The frame stopped on this menu's common choice, before a form. */
				readonly opensMenu?: true;
				readonly choices: readonly PreviewEntryChoice[];
				readonly next: NonNullable<
					import("../engine/entrySessionData").EntrySessionData["nextSelection"]
				>;
				readonly values?: Readonly<Record<string, string>>;
				readonly sessionData: Readonly<Record<string, string>>;
			};
			formUuid?: Uuid;
			returnModules?: readonly Uuid[];
			/** The saved entry retains this command; selection completes it
			 * without asking the menu to choose a form again. */
			retainedFormTarget?: {
				readonly moduleUuid: Uuid;
				readonly formUuid: Uuid;
			};
			/** A step of a parent case selection a menu's case list asked for:
			 *  once the last module of `returnModules` has its parent case, its
			 *  list opens with this mark rather than its menu, as Preview's
			 *  parent case request resumes the list it was asked from. */
			resumesList?: { readonly openedFrom?: "case-list-menu-item" };
			taskCases?: AppTestCaseSnapshot;
			searchEntry?: SearchEvaluationInput["entry"];
			/** Web Apps stopped while replaying a submitted frame. The local
			 * list has no display rows until the worker requests a fresh page. */
			partialFrame?: true;
			registeredCaseId?: string;
			/** The return frame ended on this search: its list shows no row
			 *  (`PreviewSearchState`'s `listsNoRow`). */
			listsNoRow?: true;
			/** Set beside `registeredCaseId` where the return frame goes on
			 *  past this search and chooses the registered case: a form opened
			 *  past it runs the search again from its starting values
			 *  (`PreviewSearchState`'s `searchesFromStart`). */
			searchesFromStart?: true;
			searchAnswers?: readonly { name: string; value: string }[];
			/** A temporarily hidden Search keeps the submission for this screen.
			 * Only active searchAnswers can supply a list, selection or claim. */
			dormantSearch?: {
				readonly submitted: NonNullable<SearchEvaluationInput["submitted"]>;
				readonly entry?: SearchEvaluationInput["entry"];
			};
			/** The list the worker saw. Browse keeps its Search pane, while
			 * Results can require Search again. Android can finish an empty
			 * query while the worker is still on the Search prompt. */
			visibleList?: "browse" | "results";
			/** The population behind the served page. The platform can keep
			 * the browse screen visible while displaying Search matches. */
			servedSearch?: boolean;
			resultSnapshot?: SearchResultsSnapshot;
			/** The primary records offered on this served Results page. */
			offeredResultIds?: readonly string[];
			/** A fresh order can place the same eligible case on another page.
			 * Keep only this served page's choices and Android's list identity. */
			drawnOrder?: {
				offered: readonly string[];
				load?: string;
			};
			completedInlineSearch?: true;
			resultDetails?: readonly {
				readonly caseId: string;
				readonly values: readonly import("../engine/searchResultDetailProjection").RetainedSearchCalculation[];
			}[];
			offset?: number;
			/** Checked choices are held in the isolated worker session in check order. */
			checkedCaseIds?: readonly string[];
	  }
	| {
			kind: "form";
			contextExpanded?: true;
			contextTabUuid?: Uuid;
			moduleUuid: Uuid;
			formUuid: Uuid;
			caseIds: readonly string[];
			entry?: FormEvaluationEntry;
			entryCases: AppTestCaseSnapshot;
			aliasLinks?: import("@/lib/case-store/aliasLinkWitness").AliasLinkWitnesses;
			entryChoices?: readonly PreviewEntryChoice[];
			heldEntryValues?: Readonly<Record<string, string>>;
			/** The registration's projected answer fields. A retained empty
			 * value is an answer the query manager actually kept. */
			searchAnswers?: readonly { name: string; value: string }[];
			/** What the module's search returned to this entry, taken once
			 * when the entry opens and read by every step and the submission
			 * of it, as a device's session keeps its query step. A new entry
			 * takes its own. */
			searchResults?: SearchResultsSnapshot;
			searches?: readonly import("../engine/xpathInstances").CompletedFormSearch[];
			/** The record list whose Register action opened this form, which
			 * it always offers; set by that action alone. */
			caseListRegistrationLaunch?: PreviewCaseListRegistrationLaunch;
	  };
/** A screen the worker left, with the case selections the session held
 *  while it was shown. Back returns to the screen and to those selections
 *  (`navigation.ts::appTestStepBack`), so a case chosen after it is let go,
 *  as `CommCareSession.stepBack` pops each datum collected since (Android)
 *  and Formplayer replays the popped address's `selections` (Web Apps). */
export type AppTestHistoryEntry = AppTestScreen & {
	readonly shownWith: Readonly<Record<string, PreviewMenuCaseSelection>>;
};

/** A frame a submission pushed, routed when it was pushed. */
export type AppTestAfterSubmitRoute =
	| PostSubmissionFrame
	| {
			readonly route: {
				readonly kind: "registration";
				readonly screen: AppTestScreen;
				readonly history: readonly AppTestHistoryEntry[];
			};
			readonly selections: AppTestSessionState["selections"];
			readonly collection: undefined;
	  };

export interface AppTestSessionState {
	language: LanguageTag;
	/** The platform this session runs on, one the saved app declares. */
	platform: Platform;
	installedAndroidApps?: RequiredAndroidApp[];
	/** Start showed the phone’s missing-app dialog and left the worker on device home. */
	awaitingAndroidApps?: boolean;
	/** The UUID part of the session's Android `deviceid`, minted when the
	 *  session starts: one session is one install. */
	androidDeviceId: string;
	locationFix?: DeviceLocation;
	personaUuid: Uuid | null;
	screen: AppTestScreen;
	history: readonly AppTestHistoryEntry[];
	selections: Readonly<Record<string, PreviewMenuCaseSelection>>;
	/** The worker's device holds this snapshot until sync or identity switch;
	 * submissions overlay their transaction-captured patch, including closed rows. */
	deviceCases: AppTestCaseSnapshot;
	/** The after-submit frames still to run on this session's platform
	 *  (`lib/preview/afterSubmitStack.ts`): on Android the destinations
	 *  beneath the one that opened, on Web Apps never any. */
	afterSubmitStack: AfterSubmitStackState<AppTestAfterSubmitRoute>;
}

/** One bounded journey and record namespace, with independent retained workers. */
export interface AppTestState {
	primarySessionId: string;
	/** JSONB object-key order is not the authored session order. */
	sessionOrder: readonly string[];
	sessions: Readonly<Record<string, AppTestSessionState>>;
}
