// Server-action contracts with mocked auth and CaseStore boundaries.
// No database fixture: these tests check authorization calls, argument projection, and failure handling.
// Project isolation and transaction semantics belong to the Postgres acceptance suite.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { resolveCaseListConfig } from "@/lib/__tests__/docHelpers";
import {
	type ApplySubmissionArgs,
	buildCaseTypeMap,
	CaseNotFoundError,
	CasePropertiesValidationError,
	type CasePropertyFailure,
	type CaseRow,
	type CaseRowWithCalculated,
	type CaseStore,
	type JsonObject,
	SchemaNotSyncedError,
	ViewerTimeZoneUnreadableError,
} from "@/lib/case-store";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type CaseListConfig,
	type CaseOperation,
	type CaseType,
	calculatedColumn,
	hiddenSearchInputDef,
	type LookupColumnId,
	type LookupTableId,
	type Module,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
	USERCASE_CASE_TYPE,
	type Uuid,
} from "@/lib/domain";
import { unreadableViewerTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import type { Expression } from "@/lib/domain/expression";
import {
	and,
	between,
	count,
	dateAdd,
	dateLiteral,
	double,
	eq,
	formField,
	gt,
	ifExpr,
	input,
	isBlank,
	isIn,
	literal,
	lt,
	matchNone,
	not,
	or,
	prop,
	sessionContext,
	sessionUser,
	sessionUserProperty,
	subcasePath,
	tableColumn,
	tableLookup,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { parseLookupRevision } from "@/lib/lookup/schema";
import {
	androidDevice,
	WEB_APPS_RULES,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "../../../__tests__/docHelpers";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import { loadCasesAction as readCasesForSavedRange } from "../caseDataBinding";
import {
	buildSubmissionOperationProgram,
	buildSubmissionReceiptIdentity,
	readCaseDatabaseSnapshot,
	SAMPLE_CASE_DEFAULT_COUNT,
} from "../caseDataBindingHelpers";
import type {
	SubmissionMutation,
	SubmissionOperationAnswers,
	SubmissionWireMutation,
} from "../caseDataBindingTypes";
import { previewAsMe, previewSessionValues } from "../identity";
import { openSearchRangesAction } from "../openSearchRangesAction";
import { openSavedSearchRanges } from "../savedSearchRanges";
import {
	SearchChoiceUnavailable,
	searchClaimSelection,
} from "../searchClaimSelection";
import {
	evaluateSearchCsqlRuntime,
	searchCsqlRejected,
} from "../searchCsqlRuntime";
import { manualSearchSubmission } from "../searchInputValidation";
import { type ServerSearchWorld, serverRecordsRead } from "../serverSearchRead";

type CaseQuery = CaseStore["query"];

function appCaseQuery(...pages: ReadonlyArray<Awaited<ReturnType<CaseQuery>>>) {
	const remaining = [...pages];
	return vi.fn<CaseQuery>(async (args) =>
		args.caseType === USERCASE_CASE_TYPE ? [] : (remaining.shift() ?? []),
	);
}

/** A completed search's reader that finds no record. */
function emptySearchResults() {
	return vi.fn<CaseStore["querySearchResults"]>(async () => ({
		primaryCount: 0,
		totalRows: 0,
		offset: 0,
		rows: [],
	}));
}

/** A completed search's reader that returns each page in turn, the page
 * starting at the offset its request names. */
function searchResultPages(
	total: number,
	...pages: ReadonlyArray<CaseRowWithCalculated[]>
) {
	const remaining = [...pages];
	return vi.fn<CaseStore["querySearchResults"]>(async (args) => ({
		primaryCount: total,
		totalRows: total,
		offset: args.offset ?? 0,
		rows: remaining.shift() ?? [],
	}));
}

function appCaseQueryArg<T extends { readonly caseType: string }>(mock: {
	readonly mock: { readonly calls: ReadonlyArray<readonly [T, ...unknown[]]> };
}): T | undefined {
	return mock.mock.calls
		.map((call) => call[0])
		.find((arg) => arg.caseType !== USERCASE_CASE_TYPE);
}

describe("readCaseDatabaseSnapshot", () => {
	it("delegates one all-case-type read with the exact restore scope", async () => {
		const snapshot = { rows: [], indices: [] };
		const readDeviceCaseDatabase = vi.fn<CaseStore["readDeviceCaseDatabase"]>(
			async () => snapshot,
		);
		const store = { readDeviceCaseDatabase } as unknown as CaseStore;
		const restoreScope = { ownerIds: ["worker-1", "place-1"] } as const;

		await expect(
			readCaseDatabaseSnapshot(store, {
				appId: "app-1",
				restoreScope,
			}),
		).resolves.toBe(snapshot);
		expect(readDeviceCaseDatabase).toHaveBeenCalledWith({
			appId: "app-1",
			restoreScope,
		});
	});
});

vi.mock("@/lib/auth-utils", () => ({
	getSession: vi.fn(),
}));

// Without a Nova session, a worker action looks for a signed Android Preview
// cookie for the requesting host. These requests carry no host, so none is
// found and the action answers as signed out.
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const { prepareCaptureSubmissionBytesMock } = vi.hoisted(() => ({
	prepareCaptureSubmissionBytesMock: vi.fn(),
}));

vi.mock("@/lib/case-store", async () => {
	const actual =
		await vi.importActual<typeof import("@/lib/case-store")>(
			"@/lib/case-store",
		);
	return {
		...actual,
		withProjectContext: vi.fn(),
	};
});

vi.mock("@/lib/case-store/postgres/submissionAttachments", () => ({
	prepareCaptureSubmissionBytes: prepareCaptureSubmissionBytesMock,
}));

const { loadAuthorizedFormSubmissionSnapshotMock } = vi.hoisted(() => ({
	loadAuthorizedFormSubmissionSnapshotMock: vi.fn(),
}));

vi.mock("@/lib/db/formAttachments", async () => {
	const actual = await vi.importActual<
		typeof import("@/lib/db/formAttachments")
	>("@/lib/db/formAttachments");
	return {
		...actual,
		loadAuthorizedFormSubmissionSnapshot:
			loadAuthorizedFormSubmissionSnapshotMock,
	};
});

const {
	readWorkerLookupProjectionMock,
	loadAppMock,
	materializeMock,
	resolveAppScopeMock,
	resolveAuthorizedAppSnapshotMock,
} = vi.hoisted(() => ({
	readWorkerLookupProjectionMock: vi.fn(),
	loadAppMock: vi.fn(),
	materializeMock: vi.fn(),
	resolveAppScopeMock: vi.fn(),
	resolveAuthorizedAppSnapshotMock: vi.fn(),
}));

vi.mock("@/lib/db/apps", () => ({ loadApp: loadAppMock }));

vi.mock("@/lib/db/materializeCaseStoreSchemas", () => ({
	materializeCaseStoreSchemas: materializeMock,
}));

// A persona's places and classic groups are read from Postgres; these
// fixtures give a persona neither, so its restore scope is its own id.
vi.mock("../restoreScope", async () => {
	const actual =
		await vi.importActual<typeof import("../restoreScope")>("../restoreScope");
	return {
		...actual,
		resolveRestoreScope: vi.fn(
			async (args: Parameters<typeof actual.resolveRestoreScope>[0]) => ({
				ownerIds: [args.identity.ownerId],
				groups: [],
			}),
		),
	};
});

// A signed-in preview reads Project data as the worker, under the session's
// grant: the worker projection is the Postgres boundary these actions meet.
vi.mock("@/lib/deployment/workerLookupProjection", async () => {
	const actual = await vi.importActual<
		typeof import("@/lib/deployment/workerLookupProjection")
	>("@/lib/deployment/workerLookupProjection");
	return {
		...actual,
		readWorkerLookupProjection: readWorkerLookupProjectionMock,
	};
});

vi.mock("@/lib/db/appAccess", async () => {
	const actual =
		await vi.importActual<typeof import("@/lib/db/appAccess")>(
			"@/lib/db/appAccess",
		);
	return {
		...actual,
		resolveAppScope: resolveAppScopeMock,
		resolveAuthorizedAppSnapshot: resolveAuthorizedAppSnapshotMock,
	};
});

beforeEach(async () => {
	// The action tests queue per-call resolutions on the shared
	// `getSession` / `withProjectContext` module mocks via
	// `mockResolvedValueOnce`. Vitest's `clearMocks` default runs `mockClear`
	// (call history only) — it does NOT drain a `*Once` queue, so a test
	// that short-circuits before consuming its queued value would leak it
	// to the next test and misattribute that test's failure. Reset every
	// mock's queue so each test is diagnostically independent. (Only the
	// module mocks — auth, store context, and the heal's Postgres
	// boundary — are vi.fn()s at this point; in-test spies/stubs are
	// created inside the bodies that follow.)
	vi.resetAllMocks();
	// Default both membership paths to success — the common case. Denial-path
	// tests override the applicable resolver with a rejected `AppAccessError`.
	// `withProjectContext` is mocked per-test to return the store under
	// test, so the resolved `projectId` here is inert; it only needs to
	// not throw.
	resolveAppScopeMock.mockResolvedValue({
		projectId: PROJECT_A,
		role: "owner",
		actorUserId: OWNER_A,
	});
	loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
		kind: "current",
		projectId: PROJECT_A,
		app: {
			blueprint: finalSubmissionDoc(),
			mutation_seq: 1,
			project_id: PROJECT_A,
		},
	});
	loadAppMock.mockResolvedValue({
		blueprint: finalSubmissionDoc(),
		mutation_seq: 1,
		project_id: PROJECT_A,
	});
	resolveAuthorizedAppSnapshotMock.mockImplementation(
		async (appId: string, actorUserId: string) => {
			const app = await loadAppMock(appId);
			return {
				app,
				projectId: PROJECT_A,
				role: "owner",
				actorUserId,
				canEdit: true,
				baseSeq: Number(app?.mutation_seq ?? 0),
			};
		},
	);
});

const APP_ID = "app-binding";

const OWNER_A = "owner-a";

const OWNER_B = "owner-b";

const PROJECT_A = "project-a";

const OPERATION_LOOKUP_TABLE =
	"00000000-0000-7000-8000-000000000091" as LookupTableId;

const OPERATION_LOOKUP_COLUMN =
	"10000000-0000-7000-8000-000000000092" as LookupColumnId;

const LOOKUP_SCOPE = {
	projectId: PROJECT_A,
	actorId: OWNER_A,
	role: "owner",
} as const;

const FINAL_FORM_UUID = testUuid("10000000-0000-4000-8000-000000000001");

const FINAL_ENTRY_KEY = "10000000-0000-4000-8000-000000000002";

const FINAL_SUBMISSION_PROTOCOL = {
	formUuid: FINAL_FORM_UUID,
	entryKey: FINAL_ENTRY_KEY,
	attachmentRefs: [],
} as const;

function finalSubmissionDoc() {
	return assertAdmittedPreviewDoc(
		buildDoc({
			appName: "Final submission protocol",
			modules: [
				{
					uuid: "10000000-0000-4000-8000-000000000003",
					name: "Module",
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Form",
							type: "survey",
							fields: [
								f({
									uuid: "10000000-0000-4000-8000-000000000004",
									kind: "text",
									id: "notes",
								}),
							],
						},
					],
				},
			],
		}),
	);
}

function differentFormDoc() {
	const newId = testUuid("different-form");
	const doc = editDoc(finalSubmissionDoc(), (doc) => {
		doc.forms[newId] = { ...doc.forms[FINAL_FORM_UUID], uuid: newId };
		delete doc.forms[FINAL_FORM_UUID];
		const moduleId = doc.moduleOrder[0];
		doc.formOrder[moduleId] = [newId];
		doc.fieldOrder[newId] = doc.fieldOrder[FINAL_FORM_UUID];
		delete doc.fieldOrder[FINAL_FORM_UUID];
		for (const fieldId of doc.fieldOrder[newId])
			doc.fieldParent[fieldId] = newId;
	});
	return assertAdmittedPreviewDoc(doc);
}

function registrationDoc() {
	return assertAdmittedPreviewDoc(
		buildDoc({
			appName: "Registration",
			caseTypes: [{ name: "patient", properties: [] }],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
			],
		}),
	);
}

/** The answers a form's case operations read: every question at the form's
 * root by its uuid, blank unless `values` names its id. */
function answersOf(
	doc: BlueprintDoc,
	formUuid: string,
	values: Readonly<Record<string, string>> = {},
): SubmissionOperationAnswers {
	return {
		root: (doc.fieldOrder[formUuid] ?? []).map((fieldUuid) => ({
			fieldUuid,
			value: values[doc.fields[fieldUuid]?.id ?? ""] ?? "",
		})),
		repeats: [],
	};
}

const FINAL_BLUEPRINT_DIGEST = canonicalJsonDigest(
	toPersistableDoc(finalSubmissionDoc()),
);

const ALICE_CASE_ID = "40000000-0000-0000-0000-000000000001";

const EMPTY_CASE_DATABASE_PATCH = { rows: [], indices: [] } as const;

function actionStore(overrides: Partial<CaseStore> = {}): CaseStore {
	return {
		query: appCaseQuery(),
		readDetailCaseRows: vi.fn(),
		readDetailFixtureRows: vi.fn(),
		querySearchResults: vi.fn(),
		readSearchResultInstance: vi.fn(),
		readEndpointCaseFixture: vi.fn(),
		holdsDeviceCases: vi.fn(async () => true),
		readHeldDeviceCaseIds: vi.fn(
			async ({ caseIds }: { caseIds: readonly string[] }) => new Set(caseIds),
		),
		readDeviceCaseDatabase: vi.fn(async () => ({ rows: [], indices: [] })),
		readCaseDatabasePatch: vi.fn(async () => ({ rows: [], indices: [] })),
		readPhysicalCaseLinks: vi.fn(async () => []),
		readSubmittedCaseDatabaseJournal: vi.fn(async () => []),
		readSubmittedCaseDatabasePatch: vi.fn(async () => undefined),
		queryGrouped: vi.fn(),
		queryAutomaticSelection: vi.fn(),
		readFlatCloseSelection: vi.fn(),
		count: vi.fn(),
		insert: vi.fn(),
		applySubmission: vi.fn(),
		update: vi.fn(),
		close: vi.fn(),
		traverse: vi.fn(),
		applySchemaChange: vi.fn(),
		unparkValues: vi.fn(),
		conversionImpact: vi.fn(),
		listParkedValues: vi.fn(),
		restoreParkedValues: vi.fn(),
		setParkedValuesDismissed: vi.fn(),
		replaceParkedValue: vi.fn(),
		generateSampleData: vi.fn(),
		resetSampleData: vi.fn(),
		claimCases: vi.fn(),
		releaseClaims: vi.fn(),
		countClaims: vi.fn(),
		...overrides,
	} satisfies CaseStore;
}

const VISIT_CASE_ID = "40000000-0000-0000-0000-000000000004";

const PATIENT_CASE_TYPE: CaseType = {
	name: "patient",
	properties: [{ name: "age", label: proseText("Age"), data_type: "int" }],
};

const VISIT_CASE_TYPE: CaseType = {
	name: "visit",
	parent_type: "patient",
	properties: [{ name: "notes", label: proseText("Notes"), data_type: "text" }],
};

const _HOUSEHOLD_CASE_TYPE: CaseType = {
	name: "household",
	properties: [{ name: "head_name", label: proseText("Head of household") }],
};

const FORMATTED_PROPS_CASE_TYPE: CaseType = {
	name: "patient",
	properties: [
		{ name: "age", label: proseText("Age"), data_type: "int" },
		{ name: "weight", label: proseText("Weight"), data_type: "decimal" },
		{ name: "dob", label: proseText("DOB"), data_type: "date" },
		{ name: "wake_time", label: proseText("Wake time"), data_type: "time" },
		{ name: "last_seen", label: proseText("Last seen"), data_type: "datetime" },
		{ name: "home_location", label: proseText("Home"), data_type: "geopoint" },
	],
};

function buildBlueprint(caseTypes: CaseType[]) {
	return assertAdmittedPreviewDoc(
		buildDoc({
			appId: APP_ID,
			caseTypes,
			modules: caseTypes.map((type) => ({
				name: type.name,
				caseType: type.name,
				caseListMenuItem: {},
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [],
			})),
		}),
	);
}

/** The action receives the actual candidate module that owns its settings. */
function caseListCandidate(
	config: CaseListConfig,
	blueprint: BlueprintDoc = buildBlueprint([PATIENT_CASE_TYPE]),
	excludedOwnerIdsExpression?: Expression,
	lookup?: Parameters<typeof assertAdmittedPreviewDoc>[1],
) {
	const module = Object.values(blueprint.modules).find(
		(candidate) => candidate.caseType === "patient",
	);
	if (module === undefined) throw new Error("Patient module is missing.");
	const candidateModule: Module = {
		...module,
		caseListConfig: config,
		...(excludedOwnerIdsExpression !== undefined && {
			caseSearchConfig: {
				...module.caseSearchConfig,
				excludedOwnerIds: excludedOwnerIdsExpression,
			},
		}),
	};
	return {
		blueprint: assertAdmittedPreviewDoc(
			editDoc(blueprint, (draft) => {
				draft.modules[module.uuid] = candidateModule;
			}),
			lookup,
		),
		moduleUuid: module.uuid,
		caseListConfig: config,
		...(excludedOwnerIdsExpression !== undefined && {
			excludedOwnerIdsExpression,
		}),
	};
}

function buildSyntheticRow(properties: JsonObject): CaseRow {
	return {
		case_id: "test-id",
		app_id: APP_ID,
		case_type: "patient",
		owner_id: OWNER_A,
		status: "open",
		opened_on: null,
		modified_on: null,
		closed_on: null,
		case_name: "Synthetic Case",
		external_id: null,
		parent_case_id: null,
		properties,
	};
}

function makeCaseListConfig(
	overrides: Partial<CaseListConfig> = {},
): CaseListConfig {
	return resolveCaseListConfig({
		columns: [],
		searchInputs: [],
		...overrides,
	});
}

const NAME_COLUMN_UUID = testUuid("50000000-0000-0000-0000-000000000001");

describe("submitFormAction", () => {
	it("returns the unauthenticated arm when getSession resolves to null", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockResolvedValueOnce(null);

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
			"app-anything",
			FINAL_BLUEPRINT_DIGEST,
		);
		expect(result).toEqual({ kind: "unauthenticated" });
	});

	it.each([
		[
			"a case-bearing submission without an entry key",
			{
				kind: "registration",
				formUuid: FINAL_FORM_UUID,
				attachmentRefs: [],
				primary: {
					caseType: "patient",
					caseName: "Must not land",
					properties: {},
				},
				children: [],
			},
		],
		[
			"a survey without a form UUID",
			{
				kind: "survey",
				entryKey: FINAL_ENTRY_KEY,
				attachmentRefs: [],
			},
		],
		[
			"a capture-capable survey without its exact attachment projection",
			{
				kind: "survey",
				formUuid: FINAL_FORM_UUID,
				entryKey: FINAL_ENTRY_KEY,
			},
		],
	])("rejects %s before authorization or effects", async (_label, payload) => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { submitFormAction } = await import("../caseDataBinding");

		await expect(
			submitFormAction(
				payload as unknown as SubmissionMutation,
				APP_ID,
				FINAL_BLUEPRINT_DIGEST,
			),
		).resolves.toMatchObject({
			kind: "error",
			message: expect.stringContaining("requires a valid form identity"),
		});
		expect(getSession).not.toHaveBeenCalled();
		expect(withProjectContext).not.toHaveBeenCalled();
		expect(loadAuthorizedFormSubmissionSnapshotMock).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
		expect(loadAppMock).not.toHaveBeenCalled();
	});

	it("rejects the retired attachmentNames-only payload instead of digesting it as compatibility data", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { submitFormAction } = await import("../caseDataBinding");
		const oldPayload = {
			kind: "survey",
			formUuid: FINAL_FORM_UUID,
			entryKey: FINAL_ENTRY_KEY,
			attachmentNames: ["legacy.jpg"],
		};

		await expect(
			submitFormAction(
				oldPayload as unknown as SubmissionMutation,
				APP_ID,
				FINAL_BLUEPRINT_DIGEST,
			),
		).resolves.toEqual({
			kind: "error",
			message: "The retired attachmentNames submission field is not accepted.",
		});
		expect(getSession).not.toHaveBeenCalled();
		expect(loadAuthorizedFormSubmissionSnapshotMock).not.toHaveBeenCalled();
	});

	it.each([
		["a place id that is not a UUID", ["not-a-place"]],
		["places that are not a list", "11111111-1111-4111-8111-111111111111"],
	])(
		"rejects %s an entry says it opened with before authorization",
		async (_label, placeIds) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { submitFormAction } = await import("../caseDataBinding");

			await expect(
				submitFormAction(
					{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
					APP_ID,
					FINAL_BLUEPRINT_DIGEST,
					undefined,
					undefined,
					placeIds as unknown as readonly string[],
				),
			).resolves.toEqual({
				kind: "error",
				message:
					"We couldn't read the places this form opened with. Reload the form and submit again.",
			});
			expect(getSession).not.toHaveBeenCalled();
		},
	);

	it("routes an effect-free survey through the receipt adjudication envelope", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
			// The action only reads `session.user.id`; the rest of the
			// shape is irrelevant for this assertion. Cast through
			// `unknown` because Better Auth's `Session` type carries
			// many fields we don't synthesize.
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		// Even without effects or current capture fields, the envelope must
		// recheck a receipt that could have committed between the action
		// snapshot and this transaction.
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn().mockResolvedValue({
				primaryCaseIds: [],
				createdChildren: [],
				operations: [],
				blueprintDigest: FINAL_BLUEPRINT_DIGEST,
				caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
			}),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
			APP_ID,
			FINAL_BLUEPRINT_DIGEST,
		);
		expect(result).toEqual({
			kind: "survey",
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledOnce();
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledWith({
			appId: APP_ID,
			actorUserId: OWNER_A,
			entryKey: FINAL_ENTRY_KEY,
		});
		expect(stubStore.applySubmission).toHaveBeenCalledWith({
			appId: APP_ID,
			ordinary: { kind: "none" },
			submissionReceipt: {
				entryKey: FINAL_ENTRY_KEY,
				formUuid: FINAL_FORM_UUID,
				expectedAppMutationSeq: 1,
				blueprintDigest: FINAL_BLUEPRINT_DIGEST,
				requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		for (const [name, method] of Object.entries(stubStore)) {
			if (name !== "applySubmission" && name !== "readCaseDatabasePatch") {
				expect(method).not.toHaveBeenCalled();
			}
		}
	});

	it("refuses a new submission when the committed blueprint differs from the client revision", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
				APP_ID,
				"0".repeat(64),
			),
		).resolves.toEqual({
			kind: "blueprint-changed",
			message:
				"This app changed before the form could submit. Wait for it to finish saving, then try again.",
		});
		expect(withProjectContext).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it("translates a CaseNotFoundError thrown by the envelope to the case-not-found arm", async () => {
		// The Server Action's catch block delegates to
		// `mapSubmitFormError`; pin that delegation via a stub store
		// whose `applySubmission` throws the typed error.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi
				.fn()
				.mockRejectedValueOnce(new CaseNotFoundError(ALICE_CASE_ID)),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
		const built = buildDoc({
			appName: "Case-bearing error action",
			caseTypes: [PATIENT_CASE_TYPE],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Follow up patient",
							type: "followup",
							fields: [
								f({
									kind: "int",
									id: "age",
									caseWrite: { caseType: "patient", property: "age" },
								}),
							],
						},
					],
				},
			],
		});
		// Without the follow-up's generated starting value the form reads no
		// record when it opens, so it submits without a signed opening.
		const committedBlueprint = editDoc(built, (doc) => {
			for (const field of Object.values(doc.fields))
				if ("default_value" in field) delete field.default_value;
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(committedBlueprint),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{
				kind: "followup",
				...FINAL_SUBMISSION_PROTOCOL,
				caseIds: [ALICE_CASE_ID],
				operationAnswers: answersOf(committedBlueprint, FINAL_FORM_UUID, {
					age: "31",
				}),
			},
			APP_ID,
			canonicalJsonDigest(toPersistableDoc(committedBlueprint)),
		);
		expect(result).toEqual({
			kind: "case-not-found",
			caseId: ALICE_CASE_ID,
		});
	});

	it("routes a case-bearing submission through applySubmission and maps the envelope result to the matching arm", async () => {
		// The action builds the program from the committed form (its own case
		// first, the child's create after it), hands it to
		// `store.applySubmission`, then maps the `SubmissionEnvelopeResult`'s
		// `primaryCaseIds` onto the mutation-kind result arm.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn().mockImplementationOnce(async (args) => ({
				primaryCaseIds: [ALICE_CASE_ID],
				createdChildren: [],
				operations: [],
				blueprintDigest: args.submissionReceipt.blueprintDigest,
				caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
			})),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const answer = (name: string, value: string) => ({
			fieldUuid: testUuid(`case-bearing.${name}`),
			value,
		});
		const mutation: SubmissionMutation = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			operationAnswers: {
				root: [
					answer("patient_name", "Alice"),
					answer("age", "30"),
					answer("visit_name", "First visit"),
					answer("visit_notes", "checkup"),
				],
				repeats: [],
			},
		};
		const committedBlueprint = buildDoc({
			appName: "Case-bearing action",
			caseTypes: [PATIENT_CASE_TYPE, VISIT_CASE_TYPE],
			modules: [
				{
					name: "Visits",
					caseType: "visit",
					caseListMenuItem: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [],
				},
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Register patient",
							type: "registration",
							fields: [
								f({
									kind: "text",
									uuid: testUuid("case-bearing.patient_name"),
									id: "patient_name",
									caseWrite: {
										caseType: "patient",
										property: "case_name",
									},
								}),
								f({
									kind: "int",
									uuid: testUuid("case-bearing.age"),
									id: "age",
									caseWrite: { caseType: "patient", property: "age" },
								}),
								f({
									kind: "text",
									uuid: testUuid("case-bearing.visit_name"),
									id: "visit_name",
									caseWrite: { caseType: "visit", property: "case_name" },
								}),
								f({
									kind: "text",
									uuid: testUuid("case-bearing.visit_notes"),
									id: "visit_notes",
									caseWrite: { caseType: "visit", property: "notes" },
								}),
							],
						},
					],
				},
			],
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(committedBlueprint),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			mutation,
			APP_ID,
			canonicalJsonDigest(toPersistableDoc(committedBlueprint)),
		);

		// Independently spell the server-derived envelope; do not call its projector as the oracle.
		const args = stubStore.applySubmission.mock.calls[0]?.[0] as
			| ApplySubmissionArgs
			| undefined;
		const program = args?.operations;
		expect(program?.operations.map((entry) => entry.operation.action)).toEqual([
			"own",
			"create",
		]);
		expect(program?.ownCase).toEqual({
			caseType: "patient",
			formType: "registration",
		});
		// The cases the entry's session names take the ids it minted.
		expect(
			program?.operations.map((entry) =>
				program.entryCaseKeys?.get(entry.operation.uuid),
			),
		).toEqual(["new-case", "new-child-case:visit"]);
		expect(program?.scopes).toEqual([
			{
				iterations: [
					{
						formFields: new Map(
							mutation.operationAnswers?.root.map((entry) => [
								entry.fieldUuid,
								entry.value,
							]),
						),
					},
				],
			},
		]);
		expect(args).toMatchObject({
			appId: APP_ID,
			ordinary: { kind: "registration" },
			submissionReceipt: {
				entryKey: FINAL_ENTRY_KEY,
				formUuid: FINAL_FORM_UUID,
				expectedAppMutationSeq: 1,
				blueprintDigest: canonicalJsonDigest(
					toPersistableDoc(committedBlueprint),
				),
				requestDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
			},
		});
		// The envelope result mapped onto the registration arm.
		expect(result).toEqual({
			kind: "registration",
			caseId: ALICE_CASE_ID,
			childCaseIds: [],
			createdChildren: [],
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
	});

	it("normalizes a pre-deploy scalar case request while preserving its receipt identity and response aliases", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const committedBlueprint = buildDoc({
			appName: "Open followup tab",
			caseTypes: [PATIENT_CASE_TYPE],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: FINAL_FORM_UUID,
							name: "Follow up patient",
							type: "followup",
							fields: [f({ kind: "text", id: "notes" })],
						},
					],
				},
			],
		});
		const blueprintDigest = canonicalJsonDigest(
			toPersistableDoc(committedBlueprint),
		);
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(committedBlueprint),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});
		const applySubmission = vi.fn().mockResolvedValueOnce({
			primaryCaseIds: [ALICE_CASE_ID],
			createdChildren: [],
			operations: [],
			blueprintDigest,
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			actionStore({ applySubmission }),
		);
		const mutation: SubmissionWireMutation = {
			kind: "followup",
			...FINAL_SUBMISSION_PROTOCOL,
			caseId: ALICE_CASE_ID,
		};
		const replayIdentity = previewAsMe({ id: OWNER_A });
		if (replayIdentity === null) throw new Error("Expected replay identity.");
		const legacyReceipt = buildSubmissionReceiptIdentity({
			appId: APP_ID,
			identity: replayIdentity,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
		});

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				mutation as unknown as SubmissionMutation,
				APP_ID,
				blueprintDigest,
			),
		).resolves.toEqual({
			kind: "followup",
			caseIds: [ALICE_CASE_ID],
			caseId: ALICE_CASE_ID,
			childCaseIds: [],
			createdChildren: [],
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		expect(applySubmission).toHaveBeenCalledWith({
			appId: APP_ID,
			ordinary: {
				kind: "followup",
				caseIds: [ALICE_CASE_ID],
				caseType: "patient",
				selection: { kind: "single", maximum: 1 },
			},
			// The form's own case, which reads no answer.
			operations: expect.objectContaining({
				sessionCaseIds: [ALICE_CASE_ID],
				ownCase: { caseType: "patient", formType: "followup" },
			}),
			submissionReceipt: {
				entryKey: FINAL_ENTRY_KEY,
				formUuid: FINAL_FORM_UUID,
				expectedAppMutationSeq: 1,
				blueprintDigest,
				requestDigest: legacyReceipt.requestDigest,
			},
		});
	});

	it("replays a pre-deploy scalar case receipt with both old and new result contracts", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const mutation: SubmissionWireMutation = {
			kind: "close",
			...FINAL_SUBMISSION_PROTOCOL,
			caseId: ALICE_CASE_ID,
		};
		const replayIdentity = previewAsMe({ id: OWNER_A });
		if (replayIdentity === null) throw new Error("Expected replay identity.");
		const receipt = buildSubmissionReceiptIdentity({
			appId: APP_ID,
			identity: replayIdentity,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "replay",
			projectId: PROJECT_A,
			receipt: {
				formUuid: FINAL_FORM_UUID,
				requestDigest: receipt.requestDigest,
				result: {
					primaryCaseId: ALICE_CASE_ID,
					childCaseIds: [VISIT_CASE_ID],
					operations: [],
					blueprintDigest: FINAL_BLUEPRINT_DIGEST,
					caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
				},
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				mutation as unknown as SubmissionMutation,
				APP_ID,
				FINAL_BLUEPRINT_DIGEST,
			),
		).resolves.toEqual({
			kind: "close",
			caseIds: [ALICE_CASE_ID],
			caseId: ALICE_CASE_ID,
			childCaseIds: [VISIT_CASE_ID],
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	// Store ownership is asserted at the action boundary; persisted owner stamping
	// is exercised separately against Postgres.
	it("passes the persona owner to a successful registration while requesting authorization for the member", async () => {
		const PERSONA = testUuid("aa000000-0000-4000-8000-00000000000a");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const doc = editDoc(registrationDoc(), (doc) => {
			doc.personas = {
				[PERSONA]: { uuid: PERSONA, name: "Asha" },
			};
			doc.personaOrder = [PERSONA];
		});
		assertAdmittedPreviewDoc(doc);
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});

		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn().mockResolvedValue({
				primaryCaseIds: [ALICE_CASE_ID],
				createdChildren: [],
				operations: [],
				blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
			}),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValue(stubStore);

		const mutation: SubmissionMutation = {
			kind: "registration",
			...FINAL_SUBMISSION_PROTOCOL,
			operationAnswers: answersOf(doc, FINAL_FORM_UUID, { name: "Alice" }),
		};

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			mutation,
			APP_ID,
			canonicalJsonDigest(toPersistableDoc(doc)),
			undefined,
			PERSONA,
		);

		expect(result).toMatchObject({
			kind: "registration",
			caseId: ALICE_CASE_ID,
		});
		expect(stubStore.applySubmission).toHaveBeenCalledOnce();
		// The store's WORKER is the persona — the third argument is the
		// `owner_id` every inserted row carries.
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			PERSONA,
		);
		// …and the membership gate still ran against the signed-in member.
		// A persona is authored blueprint content and must never authorize.
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledWith({
			appId: APP_ID,
			actorUserId: OWNER_A,
			entryKey: FINAL_ENTRY_KEY,
		});
		expect(resolveAppScopeMock).toHaveBeenCalledWith(APP_ID, OWNER_A, "edit");
	});

	it("keeps the member as both actor and owner when no persona is selected", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const doc = registrationDoc();
		const digest = canonicalJsonDigest(toPersistableDoc(doc));
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn().mockResolvedValue({
				primaryCaseIds: [ALICE_CASE_ID],
				createdChildren: [],
				operations: [],
				blueprintDigest: digest,
			}),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValue(stubStore);

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{
				kind: "registration",
				...FINAL_SUBMISSION_PROTOCOL,
				operationAnswers: answersOf(doc, FINAL_FORM_UUID, { name: "Alice" }),
			},
			APP_ID,
			digest,
		);

		expect(result).toMatchObject({
			kind: "registration",
			caseId: ALICE_CASE_ID,
		});
		expect(stubStore.applySubmission).toHaveBeenCalledOnce();
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			OWNER_A,
		);
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledOnce();
	});

	it("refuses a stale persona selector instead of silently submitting as the member", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: finalSubmissionDoc(),
				mutation_seq: 1,
				project_id: PROJECT_A,
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{
				kind: "registration",
				...FINAL_SUBMISSION_PROTOCOL,
			},
			APP_ID,
			FINAL_BLUEPRINT_DIGEST,
			undefined,
			"removed-persona",
		);

		expect(result).toEqual({
			kind: "persona-unavailable",
			message:
				"The selected preview persona is no longer available. Choose another worker and try again.",
		});
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledWith({
			appId: APP_ID,
			actorUserId: OWNER_A,
			entryKey: FINAL_ENTRY_KEY,
		});
		expect(resolveAppScopeMock).not.toHaveBeenCalled();
		expect(loadAppMock).not.toHaveBeenCalled();
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});

	// ---------------------------------------------------------------
	// The case-operation program path: authorization ordering. The
	// committed doc comes from the one locked authorized-app snapshot; the
	// pure program builder consumes that snapshot without loading again.
	// ---------------------------------------------------------------

	/** A survey form carrying one root create operation. */
	function operationSurveyDoc(options?: { lookupCondition?: boolean }) {
		const doc = buildDoc({
			appName: "Ops survey",
			caseTypes: [
				{
					name: "patient",
					properties: [
						{
							name: "visit_note",
							label: proseText("Visit note"),
							data_type: "text",
						},
					],
				},
			],
			modules: [
				{
					uuid: "70000000-0000-4000-8000-00000000b010",
					name: "Mod",
					caseType: "patient",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
					forms: [
						{
							uuid: "70000000-0000-4000-8000-00000000b011",
							name: "Survey",
							type: "survey",
							fields: [
								f({
									uuid: "70000000-0000-4000-8000-00000000b012",
									kind: "text",
									id: "note",
									label: proseText("Note"),
								}),
							],
						},
					],
				},
			],
		});
		const formUuid = Object.keys(doc.forms)[0] as Uuid;
		const noteUuid = Object.values(doc.fields).find(
			(field) => field.id === "note",
		)?.uuid as Uuid;
		const form = doc.forms[formUuid];
		const operation = {
			uuid: testUuid("70000000-0000-7000-8000-00000000b001"),
			id: "op_note",
			action: "create",
			caseType: "patient",
			target: { kind: "new" },
			name: term(formField(noteUuid)),
			...(options?.lookupCondition === true && {
				condition: eq(
					tableLookup(
						OPERATION_LOOKUP_TABLE,
						OPERATION_LOOKUP_COLUMN,
						eq(
							tableColumn(OPERATION_LOOKUP_TABLE, OPERATION_LOOKUP_COLUMN),
							literal("enabled"),
						),
					),
					literal("enabled"),
				),
			}),
			writes: [{ property: "visit_note", value: term(formField(noteUuid)) }],
		} satisfies CaseOperation;
		return {
			doc: editDoc(doc, (draft) => {
				draft.forms[formUuid] = { ...form, caseOperations: [operation] };
			}),
			formUuid,
			noteUuid,
		};
	}

	function stubCaseStore(
		applySubmission: CaseStore["applySubmission"] = vi.fn(),
	): CaseStore {
		return actionStore({ applySubmission });
	}

	it("collapses authorization-snapshot denial to the IDOR-safe not-found arm", async () => {
		const { AppAccessError } = await import("@/lib/db/appAccess");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		loadAuthorizedFormSubmissionSnapshotMock.mockRejectedValueOnce(
			new AppAccessError("not_member"),
		);

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
				APP_ID,
				FINAL_BLUEPRINT_DIGEST,
			),
		).resolves.toEqual({ kind: "error", message: "App not found." });
		expect(withProjectContext).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it("rejects a missing committed form after an authorized replay miss", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: differentFormDoc(),
				mutation_seq: 2,
				project_id: PROJECT_A,
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				{ kind: "survey", ...FINAL_SUBMISSION_PROTOCOL },
				APP_ID,
				canonicalJsonDigest(toPersistableDoc(differentFormDoc())),
			),
		).resolves.toMatchObject({
			kind: "error",
			message: expect.stringContaining("no longer exists"),
		});
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledOnce();
		expect(applySubmission).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it("rejects operation-bearing skew without applying a survey envelope", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const { doc, formUuid } = operationSurveyDoc();
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc),
				mutation_seq: 2,
				project_id: PROJECT_A,
			},
		});
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				{
					kind: "survey",
					formUuid,
					entryKey: FINAL_ENTRY_KEY,
					attachmentRefs: [],
				},
				APP_ID,
				canonicalJsonDigest(toPersistableDoc(doc)),
			),
		).resolves.toMatchObject({
			kind: "error",
			message: expect.stringContaining(
				"missing an answer its committed case operations read",
			),
		});
		expect(applySubmission).not.toHaveBeenCalled();
	});

	it("builds the program only after membership passes and returns the survey arm from an executed program", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const { doc, formUuid, noteUuid } = operationSurveyDoc();
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc),
				mutation_seq: 2,
				project_id: PROJECT_A,
			},
		});
		const applySubmission = vi.fn().mockResolvedValueOnce({
			primaryCaseIds: [],
			createdChildren: [],
			operations: [{ operationUuid: "op", iteration: 0, executed: true }],
			blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);

		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			{
				kind: "survey",
				formUuid,
				entryKey: FINAL_ENTRY_KEY,
				attachmentRefs: [],
				operationAnswers: {
					root: [{ fieldUuid: noteUuid, value: "first" }],
					repeats: [],
				},
			},
			APP_ID,
			canonicalJsonDigest(toPersistableDoc(doc)),
		);
		// The survey arm returns WITHOUT the primaryCaseIds invariant —
		// an operations-bearing survey has no primary case.
		expect(result).toEqual({
			kind: "survey",
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		// The envelope carried the server-built program over ordinary "none".
		const envelope = applySubmission.mock.calls[0]?.[0];
		expect(envelope.ordinary).toEqual({ kind: "none" });
		expect(envelope.operations?.formUuid).toBe(formUuid);
		expect(envelope.operations?.operations).toHaveLength(1);
		expect(envelope.operations?.lookupTableSchemas).toBeUndefined();
		// Carrier-free operation programs keep the common path read-free.
		expect(readWorkerLookupProjectionMock).not.toHaveBeenCalled();
		// The authorized snapshot is established before the store opens its
		// fresh mutation-boundary membership gate.
		expect(
			loadAuthorizedFormSubmissionSnapshotMock.mock.invocationCallOrder[0],
		).toBeLessThan(resolveAppScopeMock.mock.invocationCallOrder[0] ?? Infinity);
	});

	it("refuses a form whose operations read a table when it arrives without its signed opening", async () => {
		// The opening a form starts from carries the table definitions and
		// rows its operations read (`formOpeningSnapshot.ts`); a submission
		// that lost it is refused before any definition is read or written.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const { doc, formUuid, noteUuid } = operationSurveyDoc({
			lookupCondition: true,
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc, {
					kind: "available",
					projectId: PROJECT_A,
					projectRevision: parseLookupRevision("1"),
					definitions: [
						{
							id: OPERATION_LOOKUP_TABLE,
							name: "Status",
							tag: "status",
							definitionRevision: parseLookupRevision("1"),
							columns: [
								{
									id: OPERATION_LOOKUP_COLUMN,
									wireName: "status",
									label: "Status",
									dataType: "text",
								},
							],
						},
					],
				}),
				mutation_seq: 2,
				project_id: PROJECT_A,
			},
		});
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);

		const { submitFormAction } = await import("../caseDataBinding");
		expect(
			await submitFormAction(
				{
					kind: "survey",
					formUuid,
					entryKey: FINAL_ENTRY_KEY,
					attachmentRefs: [],
					operationAnswers: {
						root: [{ fieldUuid: noteUuid, value: "first" }],
						repeats: [],
					},
				},
				APP_ID,
				canonicalJsonDigest(toPersistableDoc(doc)),
			),
		).toEqual({
			kind: "error",
			message:
				"Reopen this form to load its opening records before submitting.",
		});
		expect(readWorkerLookupProjectionMock).not.toHaveBeenCalled();
		expect(applySubmission).not.toHaveBeenCalled();
	});

	it("keeps one lookup-schema map on the same envelope across a schema-heal retry", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const { doc, formUuid, noteUuid } = operationSurveyDoc({
			lookupCondition: true,
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc, {
					kind: "available",
					projectId: PROJECT_A,
					projectRevision: parseLookupRevision("1"),
					definitions: [
						{
							id: OPERATION_LOOKUP_TABLE,
							name: "Status",
							tag: "status",
							definitionRevision: parseLookupRevision("1"),
							columns: [
								{
									id: OPERATION_LOOKUP_COLUMN,
									wireName: "status",
									label: "Status",
									dataType: "text",
								},
							],
						},
					],
				}),
				mutation_seq: 8,
				project_id: PROJECT_A,
			},
		});
		const { signFormOpening } = await import("../signedFormOpening");
		const device = webAppsDevice();
		const run = testUuid("retry-opening");
		const module = Object.values(doc.modules)[0].uuid;
		const blueprintDigest = canonicalJsonDigest(toPersistableDoc(doc));
		const secret = "synthetic-submission-retry-test";
		const evidence = await signFormOpening(
			secret,
			{
				app: APP_ID,
				project: PROJECT_A,
				actor: OWNER_A,
				worker: OWNER_A,
				persona: null,
				session: "preview-session",
				device,
				run,
				module,
				form: formUuid,
				entry: FINAL_ENTRY_KEY,
				revision: 8,
				blueprintDigest,
			},
			{
				cases: EMPTY_CASE_DATABASE_PATCH,
				lookup: {
					projectRevision: "1",
					rowsByTable: {},
					definitions: [
						{
							id: OPERATION_LOOKUP_TABLE,
							name: "Status",
							tag: "status",
							definitionRevision: parseLookupRevision("1"),
							columns: [
								{
									id: OPERATION_LOOKUP_COLUMN,
									wireName: "status",
									label: "Status",
									dataType: "text",
								},
							],
						},
					],
				},
				choices: [],
				primaryCaseIds: [],
				datums: {},
				resolvedEntries: {},
				sessionData: {},
				complete: true,
			},
		);
		materializeMock.mockResolvedValueOnce(undefined);
		const applySubmission = vi
			.fn()
			.mockRejectedValueOnce(new SchemaNotSyncedError(APP_ID, "patient"))
			.mockResolvedValueOnce({
				primaryCaseIds: [],
				createdChildren: [],
				operations: [],
				blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
				caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
			});
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);

		const { submitFormAction } = await import("../caseDataBinding");
		vi.stubEnv("BETTER_AUTH_SECRET", secret);
		try {
			expect(
				await submitFormAction(
					{
						kind: "survey",
						formUuid,
						entryKey: FINAL_ENTRY_KEY,
						attachmentRefs: [],
						formOpening: { run, module, evidence },
						operationAnswers: {
							root: [{ fieldUuid: noteUuid, value: "first" }],
							repeats: [],
						},
					},
					APP_ID,
					blueprintDigest,
					undefined,
					undefined,
					undefined,
					device,
				),
			).toEqual({
				kind: "survey",
				caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
			});
		} finally {
			vi.unstubAllEnvs();
		}

		// Both attempts use the signed opening's schema without consulting live definitions.
		expect(readWorkerLookupProjectionMock).not.toHaveBeenCalled();
		expect(materializeMock).toHaveBeenCalledTimes(1);
		expect(applySubmission).toHaveBeenCalledTimes(2);
		const firstEnvelope = applySubmission.mock.calls[0]?.[0];
		const retryEnvelope = applySubmission.mock.calls[1]?.[0];
		expect(retryEnvelope).toBe(firstEnvelope);
		expect(retryEnvelope.operations?.lookupTableSchemas).toBe(
			firstEnvelope.operations?.lookupTableSchemas,
		);
	});

	it("prepares and atomically commits an attachment-bearing survey instead of taking the legacy no-op guard", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const doc = buildDoc({
			appName: "Capture survey",
			modules: [
				{
					uuid: "31111111-1111-4111-8111-111111111111",
					name: "Mod",
					forms: [
						{
							uuid: "41111111-1111-4111-8111-111111111111",
							name: "Survey",
							type: "survey",
							fields: [
								f({
									uuid: "51111111-1111-4111-8111-111111111111",
									kind: "image",
									id: "photo",
									label: proseText("Photo"),
								}),
							],
						},
					],
				},
			],
		});
		const formUuid = Object.keys(doc.forms)[0] as Uuid;
		const photoUuid = Object.values(doc.fields).find(
			(field) => field.id === "photo",
		)?.uuid as Uuid;
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValue({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(doc),
				mutation_seq: 17,
				project_id: PROJECT_A,
			},
		});
		const applySubmission = vi.fn().mockResolvedValueOnce({
			primaryCaseIds: [],
			createdChildren: [],
			operations: [],
			blueprintDigest: canonicalJsonDigest(toPersistableDoc(doc)),
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);

		const entryKey = "11111111-1111-4111-8111-111111111111";
		const mutation: SubmissionMutation = {
			kind: "survey",
			formUuid,
			entryKey,
			attachmentRefs: [
				{
					attachmentName: "photo.jpg",
					fieldUuid: photoUuid,
					instancePath: "/data/photo",
				},
			],
		};
		const { submitFormAction } = await import("../caseDataBinding");
		const result = await submitFormAction(
			mutation,
			APP_ID,
			canonicalJsonDigest(toPersistableDoc(doc)),
		);

		expect(result).toEqual({
			kind: "survey",
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		expect(applySubmission).toHaveBeenCalledOnce();
		const envelope = applySubmission.mock.calls[0]?.[0];
		expect(envelope.ordinary).toEqual({ kind: "none" });
		expect(envelope.captureIntent).toMatchObject({
			entryKey,
			formUuid,
			expectedAppMutationSeq: 17,
			attachments: mutation.attachmentRefs,
			allowedAttachments: [
				expect.objectContaining({
					fieldUuid: photoUuid,
					captureKind: "image",
					acceptedFormats: expect.arrayContaining([
						{ extension: ".jpg", contentType: "image/jpeg" },
						{ extension: ".png", contentType: "image/png" },
					]),
				}),
			],
		});
		expect(envelope.captureIntent.requestDigest).toMatch(/^[0-9a-f]{64}$/);
		expect(prepareCaptureSubmissionBytesMock).toHaveBeenCalledWith({
			appId: APP_ID,
			actorUserId: OWNER_A,
			projectId: PROJECT_A,
			intent: envelope.captureIntent,
		});
		expect(
			prepareCaptureSubmissionBytesMock.mock.invocationCallOrder[0],
		).toBeLessThan(applySubmission.mock.invocationCallOrder[0] ?? Infinity);
		// There is deliberately no post-commit attachment callback: once
		// applySubmission resolves, the action can return without awaiting any
		// storage promise that could make an accepted form appear failed.
		expect(prepareCaptureSubmissionBytesMock).toHaveBeenCalledTimes(1);
	});

	it("replays a nonempty accepted entry before loading a now-deleted form", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);
		const formUuid = testUuid("41111111-1111-4111-8111-111111111111");
		const fieldUuid = testUuid("51111111-1111-4111-8111-111111111111");
		const mutation: SubmissionMutation = {
			kind: "registration",
			formUuid,
			entryKey: "11111111-1111-4111-8111-111111111111",
			attachmentRefs: [
				{
					attachmentName: "accepted.png",
					fieldUuid,
					instancePath: "/data/photo",
				},
			],
		};
		const replayIdentity = previewAsMe({ id: OWNER_A });
		if (replayIdentity === null) throw new Error("Expected replay identity.");
		const receipt = buildSubmissionReceiptIdentity({
			appId: APP_ID,
			identity: replayIdentity,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
		});
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "replay",
			projectId: PROJECT_A,
			receipt: {
				formUuid,
				requestDigest: receipt.requestDigest,
				result: {
					primaryCaseIds: [ALICE_CASE_ID],
					childCaseIds: [VISIT_CASE_ID],
					operations: [],
					blueprintDigest: FINAL_BLUEPRINT_DIGEST,
					caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
				},
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(mutation, APP_ID, FINAL_BLUEPRINT_DIGEST),
		).resolves.toEqual({
			kind: "registration",
			caseId: ALICE_CASE_ID,
			childCaseIds: [VISIT_CASE_ID],
			caseDatabasePatch: EMPTY_CASE_DATABASE_PATCH,
		});
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledWith({
			appId: APP_ID,
			actorUserId: OWNER_A,
			entryKey: mutation.entryKey,
		});
		expect(loadAppMock).not.toHaveBeenCalled();
		expect(applySubmission).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it.each([
		["a historical receipt without a revision", undefined],
		["a receipt from a different revision", "0".repeat(64)],
	])(
		"keeps saved answers but refuses to route %s through the current topology",
		async (_label, receiptBlueprintDigest) => {
			const { getSession } = await import("@/lib/auth-utils");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const mutation: SubmissionMutation = {
				kind: "survey",
				...FINAL_SUBMISSION_PROTOCOL,
			};
			const replayIdentity = previewAsMe({ id: OWNER_A });
			if (replayIdentity === null) {
				throw new Error("Expected replay identity.");
			}
			const receipt = buildSubmissionReceiptIdentity({
				appId: APP_ID,
				identity: replayIdentity,
				mutation,
				projection: validateCaptureSubmissionProjection(mutation),
			});
			loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
				kind: "replay",
				projectId: PROJECT_A,
				receipt: {
					formUuid: mutation.formUuid,
					requestDigest: receipt.requestDigest,
					result: {
						childCaseIds: [],
						operations: [],
						...(receiptBlueprintDigest === undefined
							? {}
							: { blueprintDigest: receiptBlueprintDigest }),
					},
				},
			});

			const { submitFormAction } = await import("../caseDataBinding");
			await expect(
				submitFormAction(mutation, APP_ID, FINAL_BLUEPRINT_DIGEST),
			).resolves.toEqual({
				kind: "blueprint-changed",
				message:
					"Your answers were saved, but this app changed before the next screen could be chosen. Reload the app to continue.",
			});
			expect(loadAppMock).not.toHaveBeenCalled();
			expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
		},
	);

	it("rejects changed answers against a receipt before loading current topology", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);
		const mutation: SubmissionMutation = {
			kind: "survey",
			formUuid: testUuid("41111111-1111-4111-8111-111111111111"),
			entryKey: "11111111-1111-4111-8111-111111111111",
			attachmentRefs: [],
		};
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "replay",
			projectId: PROJECT_A,
			receipt: {
				formUuid: mutation.formUuid,
				requestDigest: "0".repeat(64),
				result: { childCaseIds: [], operations: [] },
			},
		});

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(mutation, APP_ID, FINAL_BLUEPRINT_DIGEST),
		).resolves.toEqual({
			kind: "error",
			message:
				"This form entry was already submitted with different answers. Start a new form entry before submitting again.",
		});
		expect(loadAppMock).not.toHaveBeenCalled();
		expect(applySubmission).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it("rejects a current snapshot whose form was removed before acceptance", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const applySubmission = vi.fn();
		vi.mocked(withProjectContext).mockResolvedValueOnce(
			stubCaseStore(applySubmission),
		);
		const committedBlueprint = finalSubmissionDoc();
		loadAuthorizedFormSubmissionSnapshotMock.mockResolvedValueOnce({
			kind: "current",
			projectId: PROJECT_A,
			app: {
				blueprint: assertAdmittedPreviewDoc(committedBlueprint),
				mutation_seq: 18,
				project_id: PROJECT_A,
			},
		});
		const formUuid = testUuid("41111111-1111-4111-8111-111111111111");
		const mutation: SubmissionMutation = {
			kind: "registration",
			formUuid,
			entryKey: "11111111-1111-4111-8111-111111111111",
			attachmentRefs: [
				{
					attachmentName: "accepted.png",
					fieldUuid: testUuid("51111111-1111-4111-8111-111111111111"),
					instancePath: "/data/photo",
				},
			],
		};

		const { submitFormAction } = await import("../caseDataBinding");
		await expect(
			submitFormAction(
				mutation,
				APP_ID,
				canonicalJsonDigest(toPersistableDoc(committedBlueprint)),
			),
		).resolves.toMatchObject({
			kind: "error",
			message: expect.stringContaining("no longer exists"),
		});
		expect(loadAuthorizedFormSubmissionSnapshotMock).toHaveBeenCalledOnce();
		expect(applySubmission).not.toHaveBeenCalled();
		expect(prepareCaptureSubmissionBytesMock).not.toHaveBeenCalled();
	});

	it("keeps replay identity stable when an unrelated app edit advances mutation_seq", async () => {
		const doc = buildDoc({
			appName: "Stable capture retry",
			modules: [
				{
					uuid: "61111111-1111-4111-8111-111111111111",
					name: "Mod",
					forms: [
						{
							uuid: "71111111-1111-4111-8111-111111111111",
							name: "Survey",
							type: "survey",
							fields: [
								f({
									uuid: "81111111-1111-4111-8111-111111111111",
									kind: "image",
									id: "photo",
									label: proseText("Photo"),
								}),
							],
						},
					],
				},
			],
		});
		const formUuid = Object.keys(doc.forms)[0] as Uuid;
		const photoUuid = Object.values(doc.fields).find(
			(field) => field.id === "photo",
		)?.uuid as Uuid;
		const mutation: SubmissionMutation = {
			kind: "survey",
			formUuid,
			entryKey: "21111111-1111-4111-8111-111111111111",
			attachmentRefs: [
				{
					attachmentName: "photo.jpg",
					fieldUuid: photoUuid,
					instancePath: "/data/photo",
				},
			],
		};
		const identity = {
			actorUserId: OWNER_A,
			ownerId: OWNER_A,
			session: { context: {}, user: {}, userPropertySlugs: {} },
			usercase: {},
		};
		const firstApp = {
			blueprint: assertAdmittedPreviewDoc(doc),
			mutation_seq: 17,
		};
		const retryApp = {
			blueprint: assertAdmittedPreviewDoc(doc),
			mutation_seq: 18,
		};
		const projection = validateCaptureSubmissionProjection(mutation);

		const first = await buildSubmissionOperationProgram({
			device: webAppsDevice(),
			appId: APP_ID,
			committedApp: firstApp,
			blueprintDigest: FINAL_BLUEPRINT_DIGEST,
			identity,
			lookupScope: LOOKUP_SCOPE,
			mutation,
			projection,
			viewerTimeZone: "UTC",
		});
		const retry = await buildSubmissionOperationProgram({
			device: webAppsDevice(),
			appId: APP_ID,
			committedApp: retryApp,
			blueprintDigest: FINAL_BLUEPRINT_DIGEST,
			identity,
			lookupScope: LOOKUP_SCOPE,
			mutation,
			projection,
			viewerTimeZone: "UTC",
		});

		expect(first.captureIntent?.expectedAppMutationSeq).toBe(17);
		expect(retry.captureIntent?.expectedAppMutationSeq).toBe(18);
		expect(retry.captureIntent?.requestDigest).toBe(
			first.captureIntent?.requestDigest,
		);
	});
});

describe("loadCasesAction", () => {
	it("returns the unauthenticated arm when getSession resolves to null", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce(null);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
		});
		expect(result).toEqual({ kind: "unauthenticated" });
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});

	it("binds persona reads to the member actor and persona owner from one authorized snapshot", async () => {
		const personaUuid = testUuid("persona-results");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A, name: "Member" },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(finalSubmissionDoc(), (doc) => {
			doc.personas = {
				[personaUuid]: { uuid: personaUuid, name: "Asha" },
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ query: appCaseQuery([]) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			personaUuid,
		});

		expect(result).toEqual({
			kind: "empty",
			constraintSource: "unconstrained",
		});
		expect(resolveAuthorizedAppSnapshotMock).toHaveBeenCalledWith(
			APP_ID,
			OWNER_A,
			"view",
		);
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			personaUuid,
			// No device was supplied, so the store keeps no device case order.
			undefined,
		);
		expect(loadAppMock).toHaveBeenCalledTimes(1);
		expect(
			resolveAuthorizedAppSnapshotMock.mock.invocationCallOrder[0],
		).toBeLessThan(loadAppMock.mock.invocationCallOrder[0]);
	});

	it("binds custom worker identities through the committed catalog for self preview", async () => {
		const propertyUuid = testUuid("worker-property-region");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A, name: "Member" },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(buildBlueprint([PATIENT_CASE_TYPE]), (doc) => {
			doc.userProperties = {
				[propertyUuid]: {
					uuid: propertyUuid,
					slug: "supervision_area",
					label: "Supervision area",
				},
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ query: appCaseQuery([]) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);
		const columnUuid = testUuid("worker-column");

		const { loadCasesAction } = await import("../caseDataBinding");
		await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			...caseListCandidate(
				resolveCaseListConfig({
					columns: [
						calculatedColumn(
							columnUuid,
							"Supervision area",
							term(sessionUserProperty(propertyUuid)),
						),
					],
					searchInputs: [],
				}),
				doc,
			),
			caseTypes: [PATIENT_CASE_TYPE],
		});

		const bindings = appCaseQueryArg(vi.mocked(store.query))?.bindings;
		expect(bindings?.userPropertySlugs?.get(propertyUuid)).toBe(
			"supervision_area",
		);
		// A signed-in Nova member has no authored worker value, but a declared
		// field is present-empty exactly as it is on a CommCare restore.
		expect(bindings?.sessionUser?.get("supervision_area")).toBe("");
		expect(resolveAuthorizedAppSnapshotMock).toHaveBeenCalledWith(
			APP_ID,
			OWNER_A,
			"view",
		);
	});

	it.each([
		"missing-document",
		"missing-module",
		"different-settings",
	] as const)(
		"refuses a list with %s before querying its cases",
		async (mismatch) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const store = actionStore({ query: appCaseQuery() });
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);
			const candidate = caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				}),
			);

			const { loadCasesAction } = await import("../caseDataBinding");
			const result = await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				...candidate,
				...(mismatch === "missing-document" && { blueprint: undefined }),
				...(mismatch === "missing-module" && {
					moduleUuid: testUuid("missing-menu"),
				}),
				...(mismatch === "different-settings" && {
					caseListConfig: { ...candidate.caseListConfig, filter: matchNone() },
				}),
			});

			expect(result).toMatchObject({
				kind: "invalid-search",
				repair: "settings",
			});
			expect(appCaseQueryArg(vi.mocked(store.query))).toBeUndefined();
		},
	);

	/* A search's response can be kept under its document's digest as what
	 * that menu's settings find, so a search runs on all of them: one left
	 * out (the shared owner exclusion, or the list's settings) is refused,
	 * not read as absent, by the list read and by a form's rerun alike. */
	it.each([
		["the owner exclusion", "list"],
		["the list settings", "list"],
		["the owner exclusion", "rerun"],
		["the list settings", "rerun"],
	] as const)(
		"refuses a search that leaves out %s of its menu (%s)",
		async (omitted, read) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const store = actionStore({ query: appCaseQuery() });
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);
			const candidate = caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				}),
				undefined,
				term(literal("excluded-owner")),
			);
			const sent = {
				appId: APP_ID,
				caseType: "patient",
				blueprint: candidate.blueprint,
				moduleUuid: candidate.moduleUuid,
				...(omitted === "the owner exclusion"
					? { caseListConfig: candidate.caseListConfig }
					: {
							excludedOwnerIdsExpression: candidate.excludedOwnerIdsExpression,
						}),
			};

			const { loadCasesAction, loadSearchResultsSnapshotAction } = await import(
				"../caseDataBinding"
			);
			const result =
				read === "list"
					? await loadCasesAction({
							...sent,
							search: true,
							searchSubmission: testUuid("omitted-setting-search"),
						})
					: await loadSearchResultsSnapshotAction({
							...sent,
							startingSearch: { menu: candidate.moduleUuid },
						});

			expect(result).toMatchObject({
				kind: "invalid-search",
				...(read === "list" && { repair: "settings" }),
			});
			expect(result).not.toHaveProperty("resultReceipt");
			expect(appCaseQueryArg(vi.mocked(store.query))).toBeUndefined();
			expect(store.querySearchResults).not.toHaveBeenCalled();
			expect(store.readSearchResultInstance).not.toHaveBeenCalled();
		},
	);

	it.each([webAppsDevice(), androidDevice()])(
		"handles a rejected request with no prompt on $platform before querying",
		async (device) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const store = actionStore({ query: appCaseQuery() });
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);

			const { loadCasesAction } = await import("../caseDataBinding");
			const result = await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				device,
				...caseListCandidate(
					makeCaseListConfig({
						columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					}),
				),
				search: true,
				// What the browser reports when an obligation with no prompt holds
				// over the device's cases, which the server does not hold.
				csqlRuntime: {
					segments: {},
					choices: { "0": true },
					refusal: "positive-number",
				},
			});

			if (device.platform === "android")
				expect(result).toMatchObject({ kind: "empty" });
			else
				expect(result).toEqual({
					kind: "invalid-search",
					message:
						"This search's current distance needs to be a number greater than zero",
					repair: "settings",
				});
			expect(appCaseQueryArg(vi.mocked(store.query))).toBeUndefined();
		},
	);

	it.each([
		["Android", "prompt", "-1", "inputs"],
		["Android", "hidden value", "3", "inputs"],
		["Web Apps", "prompt", "3", "inputs"],
		["Web Apps", "hidden value", "3", "settings"],
		["Android", "shared row", "-1", "empty"],
	] as const)(
		"handles a child-count date on %s from a %s with upper bound %s",
		async (platform, source, maximum, expected) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const store = actionStore();
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);

			const device = platform === "Android" ? androidDevice() : webAppsDevice();
			const minimumId = testUuid("minimum");
			const maximumId = testUuid("maximum");
			const minimum = "2026-01-01";
			const visits = count(subcasePath("parent", "visit"));
			const lower = double(term(input(minimumId)));
			const upper = double(term(input(maximumId)));
			const above = whenInput(input(minimumId), gt(visits, lower));
			const below = whenInput(
				input(maximumId),
				source === "shared row"
					? whenInput(input(minimumId), between(visits, { lower, upper }))
					: lt(visits, upper),
			);
			const candidate = caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					...(source === "hidden value" && { searchCondition: above }),
					searchInputs: [
						source === "prompt"
							? advancedSearchInputDef(
									minimumId,
									"minimum",
									"Minimum",
									"text",
									above,
								)
							: hiddenSearchInputDef(
									minimumId,
									"minimum",
									"Minimum",
									term(literal(minimum)),
								),
						advancedSearchInputDef(
							maximumId,
							"maximum",
							"Maximum",
							"text",
							below,
						),
					],
				}),
				buildBlueprint([PATIENT_CASE_TYPE, VISIT_CASE_TYPE]),
			);
			const inputValues = { minimum, maximum };
			const csqlRuntime = await evaluateSearchCsqlRuntime({
				doc: candidate.blueprint,
				moduleUuid: candidate.moduleUuid,
				caseListConfig: candidate.caseListConfig,
				answers: new Map(Object.entries(inputValues)),
				session: previewSessionValues(
					previewAsMe({ id: OWNER_A, name: "Worker" }),
					device,
				),
				caseDatabase: null,
			});
			if (!csqlRuntime) throw new Error("Missing child-count request");
			// A single guarded range sends no bound when its upper bound fails.
			// A separate minimum still reaches HQ beside the rejected maximum.
			expect(searchCsqlRejected(csqlRuntime)).toBe(maximum === "-1");
			expect(Object.values(csqlRuntime.segments).includes(minimum)).toBe(
				source !== "shared row",
			);
			const { loadCasesAction } = await import("../caseDataBinding");
			const result = await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				...candidate,
				device,
				search: true,
				inputValues,
				csqlRuntime,
			});
			expect(result).toEqual(
				expected === "empty"
					? { kind: "empty", constraintSource: "worker-search" }
					: {
							kind: "invalid-search",
							message: expect.stringContaining("child-case count"),
							repair: expected,
						},
			);
			expect(store.querySearchResults).not.toHaveBeenCalled();
		},
	);

	it.each(["phone", "case_name"] as const)(
		"checks the current Android match for a retained answer against %s",
		async (property) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const phone = `O'Brien said "hello"`;
			const querySearchResults = searchResultPages(1, [
				{ ...buildSyntheticRow({ phone }), case_name: phone, calculated: {} },
			]);
			vi.mocked(withProjectContext).mockResolvedValueOnce(
				actionStore({ query: appCaseQuery(), querySearchResults }),
			);
			const candidate = caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("phone"),
							"phone",
							"Phone",
							"text",
							property,
						),
						simpleSearchInputDef(
							testUuid("other"),
							"other",
							"Other",
							"text",
							"label",
						),
					],
				}),
				buildBlueprint([
					{
						name: "patient",
						properties: [
							{ name: "phone", label: proseText("Phone"), data_type: "text" },
							{ name: "label", label: proseText("Label"), data_type: "text" },
						],
					},
				]),
			);
			const { loadCasesAction } = await import("../caseDataBinding");
			const result = await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				device: androidDevice(),
				...candidate,
				search: true,
				inputValues: { phone },
				// The direct phone match had no guard and the other prompt
				// was blank. Editing the match keeps the submission's wire.
				csqlRuntime: { segments: {}, choices: {} },
			});
			if (property === "phone")
				expect(result).toMatchObject({
					kind: "rows",
					rows: [{ case_name: phone }],
				});
			else {
				expect(result).toMatchObject({ kind: "empty" });
				expect(querySearchResults).not.toHaveBeenCalled();
			}
		},
	);

	it("returns an honest typed refusal when a selected persona disappeared", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		loadAppMock.mockResolvedValueOnce({
			blueprint: finalSubmissionDoc(),
		});

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			personaUuid: "removed-persona",
		});

		expect(result.kind).toBe("persona-unavailable");
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
		expect(resolveAuthorizedAppSnapshotMock).toHaveBeenCalledWith(
			APP_ID,
			OWNER_A,
			"view",
		);
	});

	it.each(["constructor", "__proto__", ""])(
		"does not resolve a forged persona selector %j through the record prototype",
		async (personaUuid) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			loadAppMock.mockResolvedValueOnce({
				blueprint: finalSubmissionDoc(),
			});

			const { loadCasesAction } = await import("../caseDataBinding");
			const result = await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				personaUuid,
			});

			expect(result.kind).toBe("persona-unavailable");
			expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
		},
	);

	it("resolves an own persona UUID", async () => {
		const personaUuid = testUuid("constructor");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(finalSubmissionDoc(), (doc) => {
			doc.personas = Object.fromEntries([
				[personaUuid, { uuid: personaUuid, name: "Constructor persona" }],
			]);
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ query: appCaseQuery([]) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { loadCasesAction } = await import("../caseDataBinding");
		await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			personaUuid,
		});

		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			personaUuid,
			// No device was supplied, so the store keeps no device case order.
			undefined,
		);
	});

	it("does not read a persona blueprint when the locked authorization snapshot is denied", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { AppAccessError } = await import("@/lib/db/appAccess");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_B },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		resolveAuthorizedAppSnapshotMock.mockRejectedValueOnce(
			new AppAccessError("not_member"),
		);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			personaUuid: "foreign-persona",
		});

		expect(result).toEqual({ kind: "error", message: "App not found." });
		expect(loadAppMock).not.toHaveBeenCalled();
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});

	it("rebuilds the schema map from the client-sent catalog and threads it into the store query", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const legacyRows = Array.from({ length: 51 }, (_, index) => ({
			...buildSyntheticRow({ name: `Patient ${index + 1}` }),
			case_id: `10000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
			calculated: {},
		}));
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(legacyRows),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			caseTypes: [PATIENT_CASE_TYPE],
		});
		expect(result.kind).toBe("rows");
		if (result.kind !== "rows") return;
		expect(result.rows).toHaveLength(51);
		// The catalog is rebuilt into the `(name → CaseType)` map the SQL
		// compiler reads — sourced from the wire arg, not a server read.
		const queryArg = appCaseQueryArg(stubStore.query);
		// An old client omits `page` and has no pager. Rolling compatibility
		// requires the legacy call to remain unbounded.
		expect(queryArg?.limit).toBeUndefined();
		expect(queryArg?.offset).toBeUndefined();
		expect(queryArg?.caseTypeSchemas).toBeInstanceOf(Map);
		expect(queryArg?.caseTypeSchemas?.get("patient")).toEqual(
			PATIENT_CASE_TYPE,
		);
		expect(queryArg?.bindings?.sessionContext?.get("userid")).toBe(OWNER_A);
		expect(queryArg?.bindings?.sessionUserAbsent?.readsBlank).toEqual(
			new Set(["commcare_project"]),
		);
	});

	it.each([
		{ reason: { kind: "empty-instance", instanceId: "commcaresession" } },
		{ reason: { kind: "invalid-case-location" } },
	])(
		"returns the worker's list refusal for $reason.kind without logging it",
		async ({ reason }) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { AbsentWorkerFieldError, withProjectContext } = await import(
				"@/lib/case-store"
			);
			const { log } = await import("@/lib/logger");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const stubStore = {
				...actionStore(),
				query: vi.fn(async () => {
					if (reason.kind === "empty-instance")
						throw new AbsentWorkerFieldError("commcare_location_id");
					throw Object.assign(
						new Error(
							'invalid input syntax for type double precision: "nova_invalid_case_location"',
						),
						{
							code: "22P02",
						},
					);
				}),
				applySubmission: vi.fn(),
			} satisfies CaseStore;
			vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
			const reported = vi.spyOn(log, "error");
			try {
				const { loadCasesAction } = await import("../caseDataBinding");
				await expect(
					loadCasesAction({
						appId: APP_ID,
						caseType: "patient",
						caseTypes: [PATIENT_CASE_TYPE],
					}),
				).resolves.toEqual({
					kind: "data-refused",
					reason,
				});
				expect(reported).not.toHaveBeenCalled();
			} finally {
				reported.mockRestore();
			}
		},
	);

	it("caps only an explicit new-client page request", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([
				{ ...buildSyntheticRow({ name: "Alice" }), calculated: {} },
			]),
			count: vi.fn().mockResolvedValueOnce(150),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { loadCasesAction } = await import("../caseDataBinding");
		await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			page: { offset: 25.8, limit: 10_000 },
		});

		expect(stubStore.query).toHaveBeenCalledWith(
			expect.objectContaining({ limit: 100, offset: 25 }),
		);
		expect(appCaseQueryArg(stubStore.query)?.bindings).toBe(
			stubStore.count.mock.calls[0]?.[0].bindings,
		);
	});

	/* The action's answer only: the screens render it through
	 * `searchResultsLoadState` and `CaseListScreen`, which Playwright holds. */
	it("answers a list read in a time zone the server cannot read with that zone, unreported", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { log } = await import("@/lib/logger");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const query = vi.fn<CaseQuery>(async (args) => {
			if (args.caseType === USERCASE_CASE_TYPE) return [];
			// The store compiles the read in the worker's zone and refuses one
			// it cannot read (`viewerTimeZone.ts::resolveViewerTimeZone`).
			throw new ViewerTimeZoneUnreadableError("Nowhere/Land");
		});
		vi.mocked(withProjectContext).mockResolvedValueOnce({
			...actionStore(),
			query,
			count: vi.fn().mockResolvedValue(1),
			applySubmission: vi.fn(),
		} satisfies CaseStore);
		const reported = vi.spyOn(log, "error");
		try {
			const { loadCasesAction } = await import("../caseDataBinding");
			expect(
				await loadCasesAction({
					appId: APP_ID,
					caseType: "patient",
					viewerTimeZone: "Nowhere/Land",
				}),
			).toEqual({
				kind: "error",
				message: unreadableViewerTimeZoneMessage("Nowhere/Land"),
				timeZone: "Nowhere/Land",
			});
			expect(reported).not.toHaveBeenCalled();
		} finally {
			reported.mockRestore();
		}
	});

	it("keeps a child Search's device checks and rechecks independent answers when opening Results", async () => {
		const parent = testUuid("cohort-search");
		const child = testUuid("member-search");
		const cohort = testUuid("cohort");
		const phone = testUuid("member-phone");
		const previous = term({
			kind: "input",
			searchInputUuid: cohort,
			supplier: parent,
		});
		const pilot = eq(previous, literal("Pilot"));
		const childList = {
			...caseListConfig([{ field: "case_name", header: "Patient" }]),
			searchInputs: [
				simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
					required: { when: pilot, message: "Enter the phone number." },
					validation: {
						rule: and(not(eq(input(phone), literal("blocked"))), pilot),
						message: "Choose another number.",
					},
				}),
				simpleSearchInputDef(
					testUuid("member-name"),
					"name",
					"Name",
					"text",
					"case_name",
					{
						validation: { rule: pilot },
					},
				),
			],
		};
		const built = buildDoc({
			appId: APP_ID,
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			caseTypes: [
				{ name: "household", properties: [] },
				{
					name: "patient",
					parent_type: "household",
					properties: [{ name: "phone", label: "Phone" }],
				},
			],
			modules: [
				{
					uuid: parent,
					name: "Households",
					caseType: "household",
					caseSearchConfig: { formsReadSearch: true },
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Household" }]),
						searchInputs: [
							simpleSearchInputDef(
								cohort,
								"cohort",
								"Cohort",
								"text",
								"case_name",
							),
						],
					},
					forms: [
						{
							name: "Review household",
							type: "followup",
							fields: [f({ kind: "text", id: "note", label: "Note" })],
						},
					],
				},
				{
					uuid: child,
					name: "Patients",
					caseType: "patient",
					parentCaseModuleUuid: parent,
					caseSearchConfig: {},
					caseListConfig: childList,
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "note", label: "Note" })],
						},
					],
				},
			],
		});
		const doc = assertAdmittedPreviewDoc(
			editDoc(built, (draft) => {
				draft.modules[parent].searchResultsName = "cohort_results";
			}),
		);
		const device = webAppsDevice();
		const submit = (previousAnswer?: string) =>
			manualSearchSubmission(
				WEB_APPS_RULES,
				childList,
				"patient",
				new Map([
					["phone", "555"],
					["name", "Ada"],
				]),
				undefined,
				{
					doc,
					moduleUuid: child,
					earlierSearchAnswers:
						previousAnswer === undefined
							? undefined
							: new Map([[parent, { cohort: previousAnswer }]]),
				},
				{},
			);
		// Only the Results replay may defer this check. A missing earlier
		// query on the device itself is still an evaluation failure.
		await expect(submit()).rejects.toMatchObject({
			missingInstance: true,
			missedIn: "search-input:results:cohort_results",
		});
		expect((await submit("Other")).errors.get("phone")).toBe(
			"Choose another number.",
		);
		const submitted = await submit("Pilot");
		expect(submitted.errors.size).toBe(0);

		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { loadCasesAction } = await import("../caseDataBinding");
		const querySearchResults = emptySearchResults();
		const results = (inputValues: Record<string, string>) => {
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			vi.mocked(withProjectContext).mockResolvedValueOnce(
				actionStore({ query: appCaseQuery(), querySearchResults }),
			);
			return loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				moduleUuid: child,
				device,
				blueprint: doc,
				caseListConfig: childList,
				inputValues,
				chosenCaseIds: { [parent]: "household-1" },
			});
		};
		const posted = Object.fromEntries(submitted.values);
		expect(await results(posted)).toMatchObject({
			kind: "empty",
			searchMatchCount: 0,
		});
		// A retained submission can be rechecked against edited settings.
		// A short-circuit failure and a generated quote guard still apply.
		expect(await results({ ...posted, phone: "blocked" })).toMatchObject({
			kind: "invalid-search",
			message: "Choose another number.",
			repair: "inputs",
		});
		expect(
			await results({ ...posted, name: `O'Brien said "hello"` }),
		).toMatchObject({
			kind: "invalid-search",
			repair: "inputs",
		});
		expect(querySearchResults).toHaveBeenCalledTimes(1);
	});

	it("rejects an invalid calendar quantity before querying cases", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = actionStore({ query: appCaseQuery() });
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
		const monthInputUuid = testUuid("month-input");
		const predicate = whenInput(
			input(monthInputUuid),
			eq(
				prop("patient", "due_date"),
				dateAdd(today(), "months", double(term(input(monthInputUuid)))),
			),
		);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			caseTypes: [PATIENT_CASE_TYPE],
			...caseListCandidate(
				resolveCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					searchInputs: [
						advancedSearchInputDef(
							monthInputUuid,
							"months",
							"Months",
							"text",
							predicate,
						),
					],
				}),
				buildBlueprint([
					{
						...PATIENT_CASE_TYPE,
						properties: [
							...PATIENT_CASE_TYPE.properties,
							{
								name: "due_date",
								label: proseText("Due date"),
								data_type: "date",
							},
						],
					},
				]),
			),
			inputValues: { months: "1.5" },
		});

		expect(result).toEqual({
			kind: "invalid-search",
			message: expect.stringContaining("whole number"),
			repair: "inputs",
		});
		expect(stubStore.query).not.toHaveBeenCalledWith(
			expect.objectContaining({ caseType: "patient" }),
		);
	});

	it("evaluates a session-backed excluded-owner expression before querying", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: {
				id: OWNER_A,
				name: "Owner A",
				email: "owner-a@example.org",
			},
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([]),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			...caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				}),
				undefined,
				term(sessionContext("userid")),
			),
		});

		expect(result).toEqual({
			kind: "empty",
			constraintSource: "authored-rules",
		});
		expect(stubStore.query).toHaveBeenCalledWith(
			expect.objectContaining({
				predicate: or(
					isBlank(prop("patient", "owner_id")),
					not(isIn(prop("patient", "owner_id"), literal(OWNER_A))),
				),
			}),
		);
	});

	it("reports an empty evaluated owner exclusion as unconstrained", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([]),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			...caseListCandidate(
				makeCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				}),
				undefined,
				term(literal("")),
			),
		});

		expect(result).toEqual({
			kind: "empty",
			constraintSource: "unconstrained",
		});
		expect(stubStore.query).toHaveBeenCalledWith(
			expect.objectContaining({ predicate: undefined }),
		);
	});

	it("binds a completed date range into excluded-owner expression evaluation", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: {
				id: OWNER_A,
				name: "Owner A",
				email: "owner-a@example.org",
			},
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		// A list with a Search action reads the completed search, on the server.
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([]),
			querySearchResults: emptySearchResults(),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const rangeInput = simpleSearchInputDef(
			testUuid("range-action"),
			"dob",
			"Visit dates",
			"date-range",
			"dob",
		);
		const excludedOwnerIdsExpression = ifExpr(
			not(whenInput(input(rangeInput.uuid), matchNone())),
			term(literal("range-owner")),
			term(literal("")),
		);
		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			caseTypes: [FORMATTED_PROPS_CASE_TYPE],
			...caseListCandidate(
				resolveCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					searchInputs: [rangeInput],
				}),
				buildBlueprint([FORMATTED_PROPS_CASE_TYPE]),
				excludedOwnerIdsExpression,
			),
			inputValues: {
				"dob:from": "2025-01-02",
				"dob:to": "2025-03-04",
			},
			excludedOwnerIdsExpression,
		});

		expect(result).toMatchObject({
			kind: "empty",
			constraintSource: "worker-search",
			searchMatchCount: 0,
		});
		// The range is the request's own criterion, which the server matches; the
		// owner exclusion, worked out with the range answered, narrows the results.
		expect(stubStore.querySearchResults).toHaveBeenCalledWith(
			expect.objectContaining({
				predicate: or(
					isBlank(prop("patient", "owner_id")),
					not(isIn(prop("patient", "owner_id"), literal("range-owner"))),
				),
				searchPopulation: expect.objectContaining({
					request: expect.objectContaining({
						parameters: [
							expect.objectContaining({
								key: "dob",
								values: ["__range__2025-01-02__2025-03-04"],
							}),
						],
					}),
				}),
			}),
			undefined,
		);
	});

	it.each([
		{
			read: "its browse list",
			search: false,
			reading: { filter: "casedb", columns: "casedb" },
			population: "restoreScope",
		},
		{
			read: "its search's Results",
			search: true,
			reading: { filter: "search", columns: "results" },
			population: "searchPopulation",
		},
	] as const)(
		"reads $read in a module with a Search action the way that read stands for",
		async ({ search, reading, population }) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const query = appCaseQuery([]);
			const querySearchResults = emptySearchResults();
			vi.mocked(withProjectContext).mockResolvedValueOnce(
				actionStore({ query, querySearchResults }),
			);

			const { loadCasesAction } = await import("../caseDataBinding");
			await loadCasesAction({
				appId: APP_ID,
				caseType: "patient",
				caseTypes: [PATIENT_CASE_TYPE],
				...caseListCandidate(
					resolveCaseListConfig({
						columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
						searchInputs: [
							simpleSearchInputDef(
								testUuid("name-input"),
								"name",
								"Name",
								"text",
								"case_name",
							),
						],
					}),
				),
				search,
			});

			// A search's Results are the completed search's own read; a browse
			// list reads the restore.
			const queryArg = search
				? querySearchResults.mock.calls[0]?.[0]
				: appCaseQueryArg(query);
			expect(queryArg?.reading).toEqual(reading);
			expect(queryArg).toHaveProperty(population);
		},
	);

	it("rejects an incomplete date-range request before querying matching cases", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const rangeInput = simpleSearchInputDef(
			testUuid("range-action"),
			"dob",
			"Visit dates",
			"date-range",
			"dob",
		);
		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
			caseTypes: [FORMATTED_PROPS_CASE_TYPE],
			...caseListCandidate(
				resolveCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					searchInputs: [rangeInput],
				}),
				buildBlueprint([FORMATTED_PROPS_CASE_TYPE]),
			),
			inputValues: { "dob:from": "2025-01-02" },
		});

		expect(result).toEqual({
			kind: "invalid-search",
			message: "Choose both a start date and an end date",
			repair: "inputs",
		});
		expect(stubStore.query).not.toHaveBeenCalledWith(
			expect.objectContaining({ caseType: "patient" }),
		);
	});

	it.each([
		{
			savedValue: "saved value",
			candidateValue: "saved value",
			submitted: "another value",
			admitted: false,
		},
		{
			savedValue: "saved value",
			candidateValue: "saved value",
			submitted: "__range__2025-02-01__2025-01-01",
			admitted: false,
		},
		{
			savedValue: "saved value",
			candidateValue: "another value",
			submitted: "another value",
			admitted: false,
		},
		{
			savedValue: "saved value",
			candidateValue: "saved value",
			submitted: "saved value",
			admitted: true,
		},
		{
			savedValue: "2024-01-01__2024-02-01__2024-03-01",
			candidateValue: "2024-01-01__2024-02-01__2024-03-01",
			submitted: "2024-01-01__2024-02-01__2024-03-01",
			admitted: true,
		},
		{
			savedValue: "2024-01-01__2024-02-01__2024-03-01",
			candidateValue: "2024-01-01__2024-02-01__2024-03-01",
			submitted: "__range__2024-01-01__2024-02-01__2024-03-01",
			admitted: false,
			expectedMessage: "Choose valid start and end dates",
		},
		{
			savedValue: "2024-01-01",
			candidateValue: "2024-01-01",
			submitted: "__range__2024-01-01",
			admitted: false,
			expectedMessage: "Choose valid start and end dates",
		},
		{
			savedValue: "2024-01-01T00:00:00+00:00",
			candidateValue: "2024-01-01T00:00:00+00:00",
			submitted: "__range__2023-12-31",
			viewerTimeZone: "America/Los_Angeles",
			admitted: false,
			expectedMessage: "Choose valid start and end dates",
		},
		{
			savedValue: "2024-01-01",
			candidateValue: "2024-01-01",
			submitted: "__range__2024-03-01",
			admitted: false,
			expectedMessage:
				"The starting dates changed. You can reopen Search or choose both dates.",
		},
	])(
		"reads matching cases only for the committed starting answer $savedValue and its submitted value $submitted",
		async ({
			savedValue,
			candidateValue,
			submitted,
			admitted,
			expectedMessage,
			viewerTimeZone,
		}) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as Awaited<ReturnType<typeof getSession>>);
			const store = {
				...actionStore(),
				query: appCaseQuery(),
				querySearchResults: searchResultPages(1, [
					{ ...buildSyntheticRow({ dob: "2024-01-01" }), calculated: {} },
				]),
			} satisfies CaseStore;
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);
			const blueprint = buildBlueprint([FORMATTED_PROPS_CASE_TYPE]);
			const appWithDefault = (value: string) => {
				const range = simpleSearchInputDef(
					testUuid("range-action"),
					"dob",
					"Visit dates",
					"date-range",
					"dob",
					{ default: term(literal(value)) },
				);
				return caseListCandidate(
					resolveCaseListConfig({
						columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
						searchInputs: [range],
					}),
					blueprint,
				);
			};
			const candidate = appWithDefault(candidateValue);
			const saved = appWithDefault(savedValue);
			loadAppMock.mockResolvedValueOnce({
				blueprint: saved.blueprint,
				mutation_seq: 1,
				project_id: PROJECT_A,
			});
			const result = await readCasesForSavedRange({
				viewerTimeZone,
				appId: APP_ID,
				caseType: "patient",
				caseTypes: [FORMATTED_PROPS_CASE_TYPE],
				...candidate,
				inputValues: { "dob:starting": submitted },
			});
			if (admitted) {
				expect(result).toMatchObject({ kind: "rows" });
				expect(store.querySearchResults).toHaveBeenCalledWith(
					expect.objectContaining({ caseType: "patient" }),
					undefined,
				);
			} else {
				expect(result).toMatchObject({
					kind: "invalid-search",
					repair: "inputs",
					...(expectedMessage && { message: expectedMessage }),
				});
				expect(store.querySearchResults).not.toHaveBeenCalled();
			}
		},
	);

	it("holds one opening revision for two tables and the clock across Search and paging", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as Awaited<ReturnType<typeof getSession>>);
		const first = {
			...buildSyntheticRow({}),
			case_id: "first-page",
			calculated: {},
		};
		const second = {
			...buildSyntheticRow({}),
			case_id: "second-page",
			calculated: {},
		};
		const store = {
			...actionStore(),
			query: appCaseQuery(),
			querySearchResults: searchResultPages(51, [first], [first], [second]),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValue(store);
		const tables = [
			OPERATION_LOOKUP_TABLE,
			"00000000-0000-7000-8000-000000000099" as LookupTableId,
		];
		const column = OPERATION_LOOKUP_COLUMN;
		const definitions = tables.map((id, index) => ({
			id,
			name: `Dates ${index}`,
			tag: `dates_${index}`,
			definitionRevision: parseLookupRevision("1"),
			columns: [
				{
					id: column,
					wireName: "dates",
					label: "Dates",
					dataType: "text" as const,
				},
			],
		}));
		const where = (table: LookupTableId) =>
			eq(tableColumn(table, column), tableColumn(table, column));
		const fromTable = (table: LookupTableId) =>
			tableLookup(table, column, where(table));
		const fields = [
			simpleSearchInputDef(
				testUuid("range-opening-one"),
				"dob",
				"Birth dates",
				"date-range",
				"dob",
				{ default: fromTable(tables[0]) },
			),
			simpleSearchInputDef(
				testUuid("range-opening-two"),
				"last_seen",
				"Visit dates",
				"date-range",
				"last_seen",
				{
					default: ifExpr(
						eq(today(), dateLiteral("2024-05-03")),
						fromTable(tables[1]),
						term(literal("later date")),
					),
				},
			),
		];
		const candidate = caseListCandidate(
			resolveCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
				searchInputs: fields,
			}),
			editDoc(buildBlueprint([FORMATTED_PROPS_CASE_TYPE]), (draft) => {
				draft.localization = {
					sourceLanguage: "eng",
					defaultLanguage: "eng",
					languageOrder: ["eng", "fra"],
					translations: { fra: {} },
					wireCodes: { eng: "en", fra: "fr" },
				};
			}),
			undefined,
			{
				kind: "available",
				projectId: PROJECT_A,
				projectRevision: parseLookupRevision("1"),
				definitions,
			},
		);
		loadAppMock.mockResolvedValue({
			blueprint: candidate.blueprint,
			mutation_seq: 1,
			project_id: PROJECT_A,
		});
		let revision = 1;
		readWorkerLookupProjectionMock.mockImplementation(
			async (_scope, ids: LookupTableId[]) => ({
				projectId: PROJECT_A,
				projectRevision: String(revision),
				workerBinding: "preview-worker",
				definitions: definitions.filter((table) => ids.includes(table.id)),
				rowsByTable: new Map(
					ids.map((id) => [
						id,
						[
							{
								id: testUuid("range-opening-row"),
								values: {
									[column]: `opening ${revision} ${tables.indexOf(id)}`,
								},
							},
						],
					]),
				),
			}),
		);
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-range-opening-test");
		vi.useFakeTimers({ toFake: ["Date"] });
		const projectLookup = vi.spyOn(
			await import("@/lib/lookup/service"),
			"getLookupFixtureData",
		);
		try {
			vi.setSystemTime(new Date("2024-05-02T12:00:00Z"));
			const target = {
				appId: APP_ID,
				moduleUuid: candidate.moduleUuid,
				device: webAppsDevice(),
				viewerTimeZone: "Pacific/Kiritimati",
			};
			const opened = await openSearchRangesAction(target);
			expect(opened.kind).toBe("opened");
			if (opened.kind !== "opened") throw new Error("Search did not open");
			const held = Object.assign(
				{},
				...opened.fields.map((field) => field.answers),
			) as Record<string, string>;
			expect(held).toMatchObject({
				"=starting:dob": "opening 1 0",
				"=starting:last_seen": "opening 1 1",
			});
			expect(readWorkerLookupProjectionMock).toHaveBeenCalledExactlyOnceWith(
				{
					scope: { appId: APP_ID, projectId: PROJECT_A, actorUserId: OWNER_A },
					grant: { kind: "session", sessionId: "preview-session" },
					personaUuid: undefined,
				},
				tables,
			);
			expect(projectLookup).not.toHaveBeenCalled();
			revision = 2;
			vi.setSystemTime(new Date("2024-05-03T12:00:00Z"));
			const request = {
				...candidate,
				...target,
				caseType: "patient",
				caseTypes: [FORMATTED_PROPS_CASE_TYPE],
				inputValues: held,
			};
			expect(await readCasesForSavedRange(request)).toMatchObject({
				kind: "rows",
				rows: [first],
			});
			// Receipts opened before the answer keys used a separate namespace
			// still authenticate the same ordered values.
			const legacy = {
				"dob:starting": held["=starting:dob"],
				"dob:opening": held["=opening:dob"],
				"last_seen:starting": held["=starting:last_seen"],
				"last_seen:opening": held["=opening:last_seen"],
			};
			expect(
				await readCasesForSavedRange({ ...request, inputValues: legacy }),
			).toMatchObject({
				kind: "rows",
				rows: [first],
			});
			expect(
				await readCasesForSavedRange({
					...request,
					device: { ...target.device, windowWidth: 912 },
					page: { offset: 50, limit: 50 },
				}),
			).toMatchObject({ kind: "rows", rows: [second], pageOffset: 50 });
			expect(
				await readCasesForSavedRange({
					...request,
					inputValues: { ...held, "=starting:last_seen": "later date" },
				}),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
			expect(
				await readCasesForSavedRange({
					...request,
					inputValues: { ...held, "=opening:last_seen": held["=opening:dob"] },
				}),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
			expect(
				await readCasesForSavedRange({
					...request,
					inputValues: { ...held, "=from:dob": "2024-05-01" },
				}),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
			expect(
				await readCasesForSavedRange({ ...request, appId: "another-app" }),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });

			expect(readWorkerLookupProjectionMock).toHaveBeenCalledTimes(1);
			const again = await openSearchRangesAction(target);
			expect(
				again.kind === "opened" &&
					again.fields.map(
						({ field, answers }) => answers[`=starting:${field.name}`],
					),
			).toEqual(["opening 2 0", "later date"]);
			if (again.kind !== "opened")
				throw new Error("The next Search did not open.");
			expect(
				await readCasesForSavedRange({ ...request, viewerTimeZone: "UTC" }),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
			const frenchDevice = webAppsDevice("fr");
			expect(
				await openSearchRangesAction({ ...target, device: frenchDevice }),
			).toMatchObject({ kind: "opened" });
			expect(
				await readCasesForSavedRange({ ...request, device: frenchDevice }),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
			const utc = await openSearchRangesAction({
				...target,
				viewerTimeZone: "UTC",
			});
			expect(
				utc.kind === "opened" && utc.fields[1].answers["=starting:last_seen"],
			).toBe("opening 2 1");
			const { LookupError } = await import("@/lib/lookup/errors");
			readWorkerLookupProjectionMock.mockRejectedValueOnce(
				new LookupError(
					"storage_limit",
					"This app references more lookup data than Preview can load at once.",
				),
			);
			expect(await openSearchRangesAction(target)).toMatchObject({
				kind: "unavailable",
				message: expect.stringContaining("more lookup data"),
			});
			const mixed = { ...held, ...again.fields[1].answers };
			expect(
				await readCasesForSavedRange({ ...request, inputValues: mixed }),
			).toMatchObject({ kind: "invalid-search", repair: "inputs" });
		} finally {
			projectLookup.mockRestore();
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("collapses a Project-membership denial to the not-found arm without binding a store", async () => {
		// The IDOR gate: a non-member / absent / under-privileged request
		// rejects with `AppAccessError` (here from a non-member), which the
		// action maps to the not-found `error` arm. Asserting the exact "App
		// not found." message proves the dedicated short-circuit ran, NOT the
		// generic catch (which would surface the raw error message). And
		// `withProjectContext` is never reached, so no store ever binds to
		// another Project's case data — the gate is the IDOR boundary that
		// replaced owner-scoping making the client-supplied `appId` safe.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { AppAccessError } = await import("@/lib/db/appAccess");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_B },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		resolveAuthorizedAppSnapshotMock.mockRejectedValueOnce(
			new AppAccessError("not_member"),
		);

		const { loadCasesAction } = await import("../caseDataBinding");
		const result = await loadCasesAction({
			appId: APP_ID,
			caseType: "patient",
		});
		expect(result).toEqual({ kind: "error", message: "App not found." });
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});
});

describe("loadCaseCountAction", () => {
	it("returns the complete unfiltered population for the bound case type", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			count: vi.fn().mockResolvedValueOnce(37),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { loadCaseCountAction } = await import("../caseDataBinding");
		const result = await loadCaseCountAction({
			appId: APP_ID,
			caseType: "patient",
		});

		expect(result).toEqual({ kind: "count", count: 37 });
		// The flag is CALLER-controlled: only the builder's Case data
		// manager passes true (its population includes held rows); this
		// probe-style call leaves it unset and inherits the hold, so the
		// running app's empty states attribute against the population
		// the app can actually reach.
		expect(stubStore.count).toHaveBeenCalledWith({
			appId: APP_ID,
			caseType: "patient",
			parentCases: undefined,
			includeHeld: false,
			// No predicate reads a system date; the count is the stored truth.
			reading: { filter: "search", columns: "results" },
		});
	});

	it("retains the selected-parent population on a nested Results probe", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const store = actionStore({ count: vi.fn().mockResolvedValueOnce(0) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { loadCaseCountAction } = await import("../caseDataBinding");
		const result = await loadCaseCountAction({
			appId: APP_ID,
			caseType: "visit",
			parentCase: {
				caseType: "patient",
				caseIds: [ALICE_CASE_ID, "patient-b"],
			},
		});

		expect(result).toEqual({ kind: "count", count: 0 });
		expect(store.count).toHaveBeenCalledWith({
			appId: APP_ID,
			caseType: "visit",
			parentCases: {
				caseType: "patient",
				caseIds: [ALICE_CASE_ID, "patient-b"],
			},
			includeHeld: false,
			reading: { filter: "search", columns: "results" },
		});
	});

	it("short-circuits before the store when the session is missing", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce(null);

		const { loadCaseCountAction } = await import("../caseDataBinding");
		expect(
			await loadCaseCountAction({ appId: APP_ID, caseType: "patient" }),
		).toEqual({ kind: "unauthenticated" });
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});
});

describe("countCasesOwnedByAction", () => {
	it("counts every retained row for the server-resolved persona without a case-type list", async () => {
		const personaUuid = testUuid("persona-owned-count");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(finalSubmissionDoc(), (doc) => {
			doc.personas = {
				[personaUuid]: { uuid: personaUuid, name: "Asha" },
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ count: vi.fn().mockResolvedValueOnce(12) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { countCasesOwnedByAction } = await import("../caseDataBinding");
		const result = await countCasesOwnedByAction({
			appId: APP_ID,
			personaUuid,
		});

		expect(result).toEqual({ kind: "count", count: 12 });
		expect(store.count).toHaveBeenCalledWith({
			appId: APP_ID,
			ownerId: personaUuid,
			includeHeld: true,
		});
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			personaUuid,
			// No device was supplied, so the store keeps no device case order.
			undefined,
		);
	});

	it("blocks removal counting when the persona no longer exists", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		loadAppMock.mockResolvedValueOnce({
			blueprint: finalSubmissionDoc(),
		});

		const { countCasesOwnedByAction } = await import("../caseDataBinding");
		const result = await countCasesOwnedByAction({
			appId: APP_ID,
			personaUuid: "removed-persona",
		});

		expect(result.kind).toBe("persona-unavailable");
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});
});

describe("claimSearchedCasesAction", () => {
	/** A signed-in member previewing as a saved persona, with `store` as the
	 *  Project store the action binds. */
	async function asPersona(store: CaseStore, defaultSearch = false) {
		const personaUuid = testUuid("persona-claims");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const list = caseListConfig([{ field: "case_name", header: "Name" }]);
		if (defaultSearch) {
			list.searchInputs = [
				simpleSearchInputDef(
					testUuid("claim-client-name"),
					"case_name",
					"Name",
					"text",
					"case_name",
				),
			];
		}
		const built = buildDoc({
			caseTypes: [{ name: "client", properties: [] }],
			modules: [
				{
					uuid: testUuid("claim-menu"),
					name: "Clients",
					caseType: "client",
					caseSearchConfig: defaultSearch ? { workflow: "skipToResults" } : {},
					caseListConfig: list,
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "visit_note", label: "Visit note" }),
							],
						},
					],
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.personas = { [personaUuid]: { uuid: personaUuid, name: "Asha" } };
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);
		return personaUuid;
	}

	it("claims for the persona the server resolves, as the worker", async () => {
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockResolvedValueOnce({ created: ["c-1"], alreadyClaimed: [] });
		const personaUuid = await asPersona(actionStore({ claimCases }));
		const { withProjectContext } = await import("@/lib/case-store");
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: ["c-1"],
				sources: [
					{ moduleUuid: testUuid("claim-menu"), caseIds: ["c-1"], answers: [] },
				],
				prior: [],
				personaUuid,
			}),
		).toEqual({ kind: "claimed", created: ["c-1"], alreadyClaimed: [] });
		expect(claimCases).toHaveBeenCalledWith({
			appId: APP_ID,
			caseIds: ["c-1"],
			expectedAppMutationSeq: 0,
			fromSearches: [
				{
					caseIds: ["c-1"],
					query: expect.objectContaining({
						appId: APP_ID,
						caseType: "client",
						searchPopulation: expect.objectContaining({
							request: expect.any(Object),
						}),
					}),
				},
			],
		});
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			personaUuid,
			// No device was supplied, so the store keeps no device case order.
			undefined,
		);
	});

	it("claims a Web Apps result after typing and clearing the only Search answer", async () => {
		const phone = testUuid("claim-phone");
		const required = "Please add a name.";
		const { blueprint, moduleUuid } = caseListCandidate(
			{
				...caseListConfig([{ field: "case_name", header: "Name" }]),
				searchInputs: [
					simpleSearchInputDef(phone, "phone", "Phone", "text", "phone", {
						default: term(literal("")),
					}),
					simpleSearchInputDef(
						testUuid("claim-name"),
						"case_name",
						"Name",
						"text",
						"case_name",
						{
							required: {
								when: gt(count(term(input(phone))), literal(0)),
								message: required,
							},
						},
					),
				],
			},
			buildBlueprint([
				{
					name: "patient",
					properties: [
						{ name: "phone", label: proseText("Phone"), data_type: "text" },
					],
				},
			]),
		);
		const identity = previewAsMe({ id: OWNER_A }, blueprint);
		if (!identity) throw new Error("Missing worker.");
		const world: ServerSearchWorld = {
			doc: blueprint,
			language: "eng",
			appId: APP_ID,
			projectId: PROJECT_A,
			identity,
			device: webAppsDevice(),
			deviceCases: { rows: [], indices: [] },
			lookup: { projectRevision: "0", definitions: [], rowsByTable: new Map() },
			caseTypeSchemas: buildCaseTypeMap(blueprint),
			timeZone: "UTC",
			restoreScope: { ownerIds: [OWNER_A], groups: [] },
			selections: {},
		};
		const refuse = (reason: string) => new Error(reason);
		const first = await serverRecordsRead(
			world,
			{ moduleUuid, answers: [] },
			refuse,
		);
		expect(first.search.errors).toEqual({ case_name: required });
		const typed = [{ name: "phone", value: "123" }];
		const changed = await serverRecordsRead(
			world,
			{ moduleUuid, answers: typed },
			refuse,
		);
		expect(changed.search.draft).toEqual(typed);
		expect(changed.search.errors).toEqual({ case_name: required });
		const cleared = await serverRecordsRead(
			world,
			{
				moduleUuid,
				entry: { draft: changed.search.draft, errors: changed.search.errors },
				answers: [{ name: "phone", value: "" }],
			},
			refuse,
		);
		const answers = cleared.search.submitted;
		if (!answers) throw new Error("The cleared Search did not complete.");
		expect(answers).toEqual([]);
		expect(cleared.read?.searchPopulation?.request?.parameters).toEqual([]);
		const source = { moduleUuid, caseIds: ["chosen"] };
		const { query } = await searchClaimSelection(world, {
			...source,
			answers: [...answers],
		});
		expect(query.searchPopulation?.request).toEqual(
			cleared.read?.searchPopulation?.request,
		);
		await expect(
			searchClaimSelection(world, { ...source, answers: typed }),
		).rejects.toThrow(SearchChoiceUnavailable);
	});

	it("replays a signed Android range from the original Search while claiming a name match", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as Awaited<ReturnType<typeof getSession>>);
		const claimCases = vi.fn<CaseStore["claimCases"]>().mockResolvedValue({
			created: ["chosen"],
			alreadyClaimed: [],
		});
		vi.mocked(withProjectContext).mockResolvedValue(
			actionStore({ claimCases }),
		);
		const { blueprint, moduleUuid } = caseListCandidate(
			{
				...caseListConfig([{ field: "case_name", header: "Name" }]),
				searchInputs: [
					simpleSearchInputDef(
						testUuid("claim-name"),
						"case_name",
						"Name",
						"text",
						"case_name",
					),
					simpleSearchInputDef(
						testUuid("claim-date"),
						"dob",
						"Birth dates",
						"date-range",
						"dob",
						{
							default: ifExpr(
								eq(today(), dateLiteral("2024-05-03")),
								term(literal("")),
								term(literal("later")),
							),
						},
					),
				],
			},
			buildBlueprint([FORMATTED_PROPS_CASE_TYPE]),
		);
		loadAppMock.mockResolvedValue({ blueprint, mutation_seq: 1 });
		const target = {
			appId: APP_ID,
			moduleUuid,
			device: androidDevice(),
			viewerTimeZone: "Pacific/Kiritimati",
		};
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-range-claim");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(new Date("2024-05-02T12:00:00Z"));
			const opened = await openSearchRangesAction(target);
			if (opened.kind !== "opened") throw new Error("Search did not open");
			const held = opened.fields[0].answers;
			expect(held).toMatchObject({
				"=starting:dob": "",
				"=opening:dob": expect.any(String),
			});
			vi.setSystemTime(new Date("2024-05-03T12:00:00Z"));
			const claim = (
				values: Readonly<Record<string, string>>,
				viewerTimeZone = target.viewerTimeZone,
				device = target.device,
			) =>
				claimSearchedCasesAction({
					appId: APP_ID,
					caseIds: ["chosen"],
					viewerTimeZone,
					device,
					sources: [
						{
							moduleUuid,
							caseIds: ["chosen"],
							answers: Object.entries({ ...values, case_name: "Ada" }).map(
								([name, value]) => ({ name, value }),
							),
						},
					],
					prior: [],
				});
			const refused = { kind: "refused" };
			expect(await claim({ ...held, "=starting:dob": "later" })).toMatchObject(
				refused,
			);
			expect(await claim({ ...held, "=from:dob": "2024-05-01" })).toMatchObject(
				refused,
			);
			expect(
				await claim({ "=opening:dob": held["=opening:dob"] }),
			).toMatchObject(refused);
			expect(await claim(held, "UTC")).toMatchObject(refused);
			expect(
				await claim(held, target.viewerTimeZone, {
					...target.device,
					androidDeviceId: testUuid("other-claim-device"),
				}),
			).toMatchObject(refused);
			expect(claimCases).not.toHaveBeenCalled();
			expect(await claim(held)).toMatchObject({ kind: "claimed" });
			// Android keeps the untouched range in the query manager. A
			// starting answer of empty text still supplies a request value.
			expect(
				claimCases.mock.calls[0][0].fromSearches?.[0].query.searchPopulation
					?.request?.parameters,
			).toMatchObject([
				{ key: "case_name", values: ["Ada"] },
				{ key: "dob", values: [""] },
			]);
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("keeps both signed bounds of a reversed range when a form chooses from automatic Web Apps Results", async () => {
		const base = editDoc(buildBlueprint([FORMATTED_PROPS_CASE_TYPE]), (doc) => {
			doc.modules[doc.moduleOrder[0]].caseSearchConfig = {
				workflow: "skipToResults",
			};
		});
		const reversed = "__range__2024-05-10__2024-05-01";
		const { blueprint, moduleUuid } = caseListCandidate(
			{
				...caseListConfig([{ field: "case_name", header: "Name" }]),
				searchInputs: [
					simpleSearchInputDef(
						testUuid("automatic-claim-date"),
						"dob",
						"Birth dates",
						"date-range",
						"dob",
						{
							default: ifExpr(
								eq(term(sessionContext("userid")), term(literal(OWNER_A))),
								term(literal(reversed)),
								term(literal("")),
							),
						},
					),
				],
			},
			base,
		);
		const identity = previewAsMe({ id: OWNER_A }, blueprint);
		if (!identity) throw new Error("Missing worker.");
		const device = webAppsDevice();
		const restoreScope = { ownerIds: [OWNER_A], groups: [] };
		const select = (values: Readonly<Record<string, string>>) =>
			searchClaimSelection(
				{
					doc: blueprint,
					language: "eng",
					appId: APP_ID,
					projectId: PROJECT_A,
					identity,
					device,
					deviceCases: { rows: [], indices: [] },
					lookup: {
						projectRevision: "0",
						definitions: [],
						rowsByTable: new Map(),
					},
					caseTypeSchemas: buildCaseTypeMap(blueprint),
					timeZone: "UTC",
					restoreScope,
					selections: {},
				},
				{
					moduleUuid,
					caseIds: ["chosen"],
					defaultSearch: true,
					answers: Object.entries(values).map(([name, value]) => ({
						name,
						value,
					})),
				},
				{ chosenCaseIds: {}, sessionData: {} },
			);
		vi.stubEnv("BETTER_AUTH_SECRET", "synthetic-reversed-range-claim");
		try {
			const [{ answers }] = await openSavedSearchRanges(
				{ appId: APP_ID, moduleUuid, viewerTimeZone: "UTC" },
				{
					kind: "ready",
					identity,
					device,
					store: actionStore(),
					scope: LOOKUP_SCOPE,
					blueprint,
					restoreScope,
				},
			);
			expect(answers).toEqual({
				"=from:dob": "2024-05-10",
				"=to:dob": "2024-05-01",
				"=starting:dob": reversed,
				"=opening:dob": expect.any(String),
			});
			const { query } = await select(answers);
			expect(query.searchPopulation?.request).toMatchObject({
				parameters: [],
				unsentPrompts: ["dob"],
			});
			await expect(
				select({ ...answers, "=to:dob": "2024-05-02" }),
			).rejects.toThrow(SearchChoiceUnavailable);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("replays the menu’s automatic search with the prompt omitted", async () => {
		const claimCases = vi.fn<CaseStore["claimCases"]>().mockResolvedValueOnce({
			created: ["chosen"],
			alreadyClaimed: [],
		});
		const personaUuid = await asPersona(actionStore({ claimCases }), true);
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: ["chosen"],
				sources: [
					{
						moduleUuid: testUuid("claim-menu"),
						caseIds: ["chosen"],
						answers: [{ name: "case_name", value: "North" }],
						defaultSearch: true,
					},
				],
				prior: [],
				personaUuid,
			}),
		).toMatchObject({ kind: "claimed", created: ["chosen"] });
		const request =
			claimCases.mock.calls[0]?.[0].fromSearches?.[0].query.searchPopulation
				?.request;
		expect(request?.parameters).toEqual([]);
		expect(request?.unsentPrompts).toEqual(["case_name"]);
	});

	it("says a chosen case is gone when the store finds none by its id", async () => {
		const { CaseNotFoundError } = await import("@/lib/case-store");
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockRejectedValueOnce(new CaseNotFoundError("c-gone"));
		const personaUuid = await asPersona(actionStore({ claimCases }));
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: ["c-gone"],
				sources: [
					{
						moduleUuid: testUuid("claim-menu"),
						caseIds: ["c-gone"],
						answers: [],
					},
				],
				prior: [],
				personaUuid,
			}),
		).toEqual({
			kind: "case-gone",
			message:
				"This case is no longer available from this search. Search again to see the records you can open.",
		});
	});

	it("tells a viewer the claim writes case data the store's fence keeps from them", async () => {
		const { AppAccessError } = await import("@/lib/db/appAccess");
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockRejectedValueOnce(new AppAccessError("insufficient_role"));
		const personaUuid = await asPersona(actionStore({ claimCases }));
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		const result = await claimSearchedCasesAction({
			appId: APP_ID,
			caseIds: ["c-1"],
			sources: [
				{ moduleUuid: testUuid("claim-menu"), caseIds: ["c-1"], answers: [] },
			],
			prior: [],
			personaUuid,
		});
		expect(result).toMatchObject({ kind: "refused" });
		expect(result.kind === "refused" && result.message).toMatch(/viewer/);
	});

	it("refuses an unexpected failure with the retry sentence", async () => {
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockRejectedValueOnce(new Error("private database detail"));
		const personaUuid = await asPersona(actionStore({ claimCases }));
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: ["c-1"],
				sources: [
					{ moduleUuid: testUuid("claim-menu"), caseIds: ["c-1"], answers: [] },
				],
				prior: [],
				personaUuid,
			}),
		).toEqual({
			kind: "refused",
			message: "Couldn't open this case. Try again in a moment.",
		});
	});

	/** A menu that lists the Clients menu's forms with a Search of its own.
	 *  The commit gate keeps its case type and selection on Clients. */
	async function asRouteWorker(store: CaseStore) {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const built = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			caseTypes: [{ name: "client", properties: [] }],
			modules: [
				{
					uuid: testUuid("route-claim-source"),
					name: "Clients",
					caseType: "client",
					caseListConfig: {
						...caseListConfig([{ field: "case_name", header: "Name" }]),
						selection: { kind: "multiple", maximum: 3 },
					},
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({ kind: "text", id: "visit_note", label: "Visit note" }),
							],
						},
					],
				},
				{
					uuid: testUuid("route-claim-menu"),
					name: "Listed visits",
					caseSearchConfig: {},
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Name" },
					]),
				},
			],
		});
		const doc = editDoc(built, (doc) => {
			doc.modules[testUuid("route-claim-menu")].formsFromMenu = {
				menuUuid: testUuid("route-claim-source"),
			};
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);
	}

	it("claims from a menu that lists another menu's forms, on that menu's case type and selection", async () => {
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockResolvedValueOnce({ created: ["c-1", "c-2"], alreadyClaimed: [] });
		await asRouteWorker(actionStore({ claimCases }));
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: ["c-1", "c-2"],
				sources: [
					{
						moduleUuid: testUuid("route-claim-menu"),
						caseIds: ["c-1", "c-2"],
						answers: [],
					},
				],
				prior: [],
			}),
		).toEqual({
			kind: "claimed",
			created: ["c-1", "c-2"],
			alreadyClaimed: [],
		});
		expect(
			claimCases.mock.calls[0]?.[0].fromSearches?.[0]?.query,
		).toMatchObject({ appId: APP_ID, caseType: "client" });
	});

	it("seals a several-case Search selection from such a menu with the selection it lists", async () => {
		const claimCases = vi
			.fn<CaseStore["claimCases"]>()
			.mockResolvedValueOnce({ created: ["c-1"], alreadyClaimed: [] });
		await asRouteWorker(actionStore({ claimCases }));
		const { claimSearchedCasesAction } = await import("../caseDataBinding");
		expect(
			await claimSearchedCasesAction({
				appId: APP_ID,
				caseIds: [],
				sources: [],
				prior: [],
				selection: {
					id: testUuid("route-claim-selection"),
					revision: testUuid("route-claim-revision"),
					previewRun: testUuid("route-claim-run"),
					source: { moduleUuid: testUuid("route-claim-menu"), answers: [] },
				},
			}),
		).toEqual({ kind: "claimed-selection", created: 1 });
		expect(claimCases.mock.calls[0]?.[0].sealedSearches?.[0]).toMatchObject({
			maximum: 3,
			audience: { module: testUuid("route-claim-menu") },
			query: { caseType: "client" },
		});
	});
});

describe("releaseClaimedCasesAction and countClaimedCasesAction", () => {
	it("release and count the bound worker's claims", async () => {
		const releaseClaims = vi
			.fn<CaseStore["releaseClaims"]>()
			.mockResolvedValueOnce({ released: 3 });
		const countClaims = vi
			.fn<CaseStore["countClaims"]>()
			.mockResolvedValueOnce(2);
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const store = actionStore({ releaseClaims, countClaims });
		for (let call = 0; call < 2; call++) {
			const personaUuid = testUuid("persona-release");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const doc = editDoc(finalSubmissionDoc(), (doc) => {
				doc.personas = { [personaUuid]: { uuid: personaUuid, name: "Asha" } };
				doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
				doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
			});
			loadAppMock.mockResolvedValueOnce({ blueprint: doc });
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);
		}
		const { countClaimedCasesAction, releaseClaimedCasesAction } = await import(
			"../caseDataBinding"
		);
		const personaUuid = testUuid("persona-release");
		expect(
			await countClaimedCasesAction({ appId: APP_ID, personaUuid }),
		).toEqual({ kind: "count", count: 2 });
		expect(
			await releaseClaimedCasesAction({ appId: APP_ID, personaUuid }),
		).toEqual({ kind: "released", released: 3 });
		expect(countClaims).toHaveBeenCalledWith({ appId: APP_ID });
		expect(releaseClaims).toHaveBeenCalledWith({ appId: APP_ID });
	});
});

describe("resetSampleCasesAction", () => {
	it("returns the unauthenticated arm when getSession resolves to null", async () => {
		// Session-first ordering means an unauthenticated request
		// short-circuits before the blueprint lookup. `withProjectContext`
		// must not be invoked.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce(null);

		const { resetSampleCasesAction } = await import("../caseDataBinding");
		const result = await resetSampleCasesAction(APP_ID, PATIENT_CASE_TYPE);
		expect(result).toEqual({ kind: "unauthenticated" });
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});

	it("returns the ok arm with the regenerated row count on the success path", async () => {
		// Stub the case-store's atomic `resetSampleData` so the action
		// resolves without touching real Postgres. The action's job is
		// to thread the resolved `CaseType` into the helper; the
		// helper's job is to call `resetSampleData`. Asserting the
		// final result shape pins the full delegation chain.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn(),
			resetSampleData: vi.fn().mockResolvedValueOnce({
				deleted: SAMPLE_CASE_DEFAULT_COUNT,
				inserted: SAMPLE_CASE_DEFAULT_COUNT,
			}),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { resetSampleCasesAction } = await import("../caseDataBinding");
		const result = await resetSampleCasesAction(APP_ID, PATIENT_CASE_TYPE);
		expect(result).toEqual({
			kind: "ok",
			inserted: SAMPLE_CASE_DEFAULT_COUNT,
		});
		expect(stubStore.resetSampleData).toHaveBeenCalledTimes(1);
	});

	it("threads the selected persona through both populate and reset ownership", async () => {
		const personaUuid = testUuid("persona-samples");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValue({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(finalSubmissionDoc(), (doc) => {
			doc.personas = {
				[personaUuid]: { uuid: personaUuid, name: "Asha" },
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValue({ blueprint: doc });
		const populateStore = actionStore({
			generateSampleData: vi.fn().mockResolvedValueOnce({ inserted: 5 }),
		});
		const resetStore = actionStore({
			resetSampleData: vi
				.fn()
				.mockResolvedValueOnce({ deleted: 5, inserted: 5 }),
		});
		vi.mocked(withProjectContext)
			.mockResolvedValueOnce(populateStore)
			.mockResolvedValueOnce(resetStore);

		const { populateSampleCasesAction, resetSampleCasesAction } = await import(
			"../caseDataBinding"
		);
		expect(
			await populateSampleCasesAction(APP_ID, PATIENT_CASE_TYPE, personaUuid),
		).toEqual({ kind: "ok", inserted: 5 });
		expect(
			await resetSampleCasesAction(APP_ID, PATIENT_CASE_TYPE, personaUuid),
		).toEqual({ kind: "ok", inserted: 5 });

		// No device was supplied, so the store keeps no device case order.
		expect(vi.mocked(withProjectContext).mock.calls).toEqual([
			[PROJECT_A, OWNER_A, personaUuid, undefined],
			[PROJECT_A, OWNER_A, personaUuid, undefined],
		]);
		expect(resolveAuthorizedAppSnapshotMock.mock.calls).toEqual([
			[APP_ID, OWNER_A, "edit"],
			[APP_ID, OWNER_A, "edit"],
		]);
	});

	it("translates a CasePropertiesValidationError thrown by the store to the validation-failure arm", async () => {
		// `resetSampleData` runs AJV inside its transaction; a
		// generator emitting a schema-violating row trips
		// `CasePropertiesValidationError`. The action's catch path
		// delegates to `mapPopulateSampleCasesError`; the typed-arm
		// surfaces the per-field failure list verbatim.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const failures: ReadonlyArray<CasePropertyFailure> = [
			{ path: "/age", message: "must be integer" },
		];
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn(),
			resetSampleData: vi
				.fn()
				.mockRejectedValueOnce(
					new CasePropertiesValidationError(APP_ID, "patient", failures),
				),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { resetSampleCasesAction } = await import("../caseDataBinding");
		const result = await resetSampleCasesAction(APP_ID, PATIENT_CASE_TYPE);
		expect(result).toEqual({
			kind: "validation-failure",
			caseType: "patient",
			failures,
		});
	});

	it("translates a SchemaNotSyncedError thrown by the store to the schema-not-synced arm", async () => {
		// `resetSampleData` reaches `getValidator` which throws
		// `SchemaNotSyncedError` when the case-type's schema row
		// hasn't been materialized via `applySchemaChange`. The
		// action's healing store re-materializes from the persisted
		// blueprint (the stubbed `loadApp` below) and retries the one
		// store call; the retry throws again, and the catch path
		// delegates to `mapPopulateSampleCasesError` which translates
		// to the typed arm carrying the case type — the heal's honest
		// backstop.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const blueprint = buildBlueprint([PATIENT_CASE_TYPE]);
		// The heal re-materializes from the persisted blueprint, so it reads
		// `loadApp` once — the action itself no longer reads it.
		loadAppMock.mockResolvedValueOnce({ owner: OWNER_A, blueprint });
		materializeMock.mockResolvedValueOnce(undefined);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery(),
			applySubmission: vi.fn(),
			// Persistent rejection — the healed retry must throw again for
			// the typed arm to surface.
			resetSampleData: vi
				.fn()
				.mockRejectedValue(new SchemaNotSyncedError(APP_ID, "patient")),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);

		const { resetSampleCasesAction } = await import("../caseDataBinding");
		const result = await resetSampleCasesAction(APP_ID, PATIENT_CASE_TYPE);
		expect(result).toEqual({
			kind: "schema-not-synced",
			caseType: "patient",
		});
		// The heal genuinely ran before the backstop arm surfaced: one
		// materialize from the persisted blueprint, exactly one retry.
		expect(materializeMock).toHaveBeenCalledTimes(1);
		expect(stubStore.resetSampleData).toHaveBeenCalledTimes(2);
	});
});

describe("loadCaseDataAction session projection", () => {
	/* Details read their dates in the worker's zone, the Android
	 * projections included. A zone the server cannot read answers with the
	 * zone before anything is read, never a read in UTC. */
	it("answers Details in a time zone the server cannot read with that zone, before reading", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		const { log } = await import("@/lib/logger");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([
				{
					...buildSyntheticRow({ name: "Alice" }),
					case_id: ALICE_CASE_ID,
					calculated: {},
				},
			]),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
		const reported = vi.spyOn(log, "error");
		try {
			const { loadCaseDataAction } = await import("../caseDataBinding");
			expect(
				await loadCaseDataAction(
					APP_ID,
					"patient",
					ALICE_CASE_ID,
					0,
					undefined,
					[PATIENT_CASE_TYPE],
					"Nowhere/Land",
				),
			).toEqual({
				kind: "error",
				message: unreadableViewerTimeZoneMessage("Nowhere/Land"),
				timeZone: "Nowhere/Land",
			});
			expect(stubStore.query).not.toHaveBeenCalled();
			expect(reported).not.toHaveBeenCalled();
		} finally {
			reported.mockRestore();
		}
	});

	it("threads authenticated session bindings into a Details calculated projection", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A, name: "Owner A", email: "owner-a@example.org" },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([
				{
					...buildSyntheticRow({ name: "Alice" }),
					case_id: ALICE_CASE_ID,
					calculated: {},
				},
			]),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
		const calculatedUuid = testUuid("00000000-0000-0000-0000-000000000d03");

		const candidate = caseListCandidate(
			resolveCaseListConfig({
				columns: [
					calculatedColumn(
						calculatedUuid,
						"Place",
						term(sessionUser("commcare_location_id")),
						{ visibleInDetail: true },
					),
				],
				searchInputs: [],
			}),
		);

		const { loadCaseDataAction } = await import("../caseDataBinding");
		const result = await loadCaseDataAction(
			APP_ID,
			"patient",
			ALICE_CASE_ID,
			0,
			candidate.caseListConfig,
			[PATIENT_CASE_TYPE],
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			candidate.blueprint,
			candidate.moduleUuid,
		);

		expect(result.kind).toBe("row");
		const queryArg = appCaseQueryArg(stubStore.query);
		expect(queryArg?.bindings?.sessionContext?.get("userid")).toBe(OWNER_A);
		expect(queryArg?.bindings?.sessionUserAbsent?.readsBlank).toEqual(
			new Set(["commcare_project"]),
		);
	});

	it.each([
		{
			read: "from its browse list",
			search: false,
			device: webAppsDevice(),
			storage: undefined,
			reading: { filter: "casedb", columns: "casedb" },
			population: "restoreScope",
		},
		{
			read: "from indexed Web Apps Results",
			search: true,
			device: webAppsDevice(),
			storage: "indexed",
			reading: { filter: "search", columns: "results" },
			population: "searchPopulation",
		},
		{
			read: "from Android Results",
			search: true,
			device: androidDevice(),
			storage: "xml",
			reading: { filter: "search", columns: "results" },
			population: "searchPopulation",
		},
	] as const)(
		"reads a case chosen $read in a module with a Search action the way that read stands for",
		async ({ search, device, storage, reading, population }) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const query = appCaseQuery([
				{
					...buildSyntheticRow({ name: "Alice" }),
					case_id: ALICE_CASE_ID,
					calculated: {},
				},
			]);
			vi.mocked(withProjectContext).mockResolvedValueOnce(
				actionStore({ query }),
			);
			const candidate = caseListCandidate(
				resolveCaseListConfig({
					columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
					searchInputs: [
						simpleSearchInputDef(
							testUuid("name-input"),
							"name",
							"Name",
							"text",
							"case_name",
						),
					],
				}),
			);

			const { loadCaseDataAction } = await import("../caseDataBinding");
			await loadCaseDataAction(
				APP_ID,
				"patient",
				ALICE_CASE_ID,
				0,
				candidate.caseListConfig,
				[PATIENT_CASE_TYPE],
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				candidate.blueprint,
				candidate.moduleUuid,
				search,
				undefined,
				device,
			);

			const queryArg = appCaseQueryArg(query);
			expect(queryArg?.reading).toEqual(reading);
			expect(queryArg?.searchResultStorage).toBe(storage);
			expect(queryArg).toHaveProperty(population);
		},
	);

	it("refuses a Details calculation detached from its candidate module", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const store = actionStore({ query: appCaseQuery() });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);
		const candidate = caseListCandidate(
			makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Name")],
			}),
		);
		const detachedConfig = resolveCaseListConfig({
			columns: [
				calculatedColumn(
					testUuid("detached-details-column"),
					"Age",
					term(prop("patient", "age")),
				),
			],
			searchInputs: [],
		});

		const { loadCaseDataAction } = await import("../caseDataBinding");
		const result = await loadCaseDataAction(
			APP_ID,
			"patient",
			ALICE_CASE_ID,
			0,
			detachedConfig,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			candidate.blueprint,
			candidate.moduleUuid,
		);

		expect(result).toEqual({
			kind: "error",
			message:
				"These settings changed while the cases were loading. Try again.",
		});
		expect(appCaseQueryArg(vi.mocked(store.query))).toBeUndefined();
	});

	it("uses the persona owner for a selected row while membership stays on the member", async () => {
		const personaUuid = testUuid("persona-details");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(finalSubmissionDoc(), (doc) => {
			doc.personas = {
				[personaUuid]: { uuid: personaUuid, name: "Asha" },
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ query: appCaseQuery([]) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { loadCaseDataAction } = await import("../caseDataBinding");
		expect(
			await loadCaseDataAction(
				APP_ID,
				"patient",
				ALICE_CASE_ID,
				0,
				undefined,
				undefined,
				undefined,
				undefined,
				personaUuid,
			),
		).toEqual({ kind: "missing" });
		expect(resolveAuthorizedAppSnapshotMock).toHaveBeenCalledWith(
			APP_ID,
			OWNER_A,
			"view",
		);
		expect(vi.mocked(withProjectContext)).toHaveBeenCalledWith(
			PROJECT_A,
			OWNER_A,
			personaUuid,
			// No device was supplied, so the store keeps no device case order.
			undefined,
		);
	});

	it("binds a persona's custom worker value by UUID through its current slug", async () => {
		const propertyUuid = testUuid("worker-property-region");
		const personaUuid = testUuid("persona-details-worker");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A, name: "Member" },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const doc = editDoc(buildBlueprint([PATIENT_CASE_TYPE]), (doc) => {
			doc.userProperties = {
				[propertyUuid]: {
					uuid: propertyUuid,
					slug: "supervision_area",
					label: "Supervision area",
				},
			};
			doc.personas = {
				[personaUuid]: {
					uuid: personaUuid,
					name: "Asha",
					values: { [propertyUuid]: "north" },
				},
			};
			doc.personaOrder = Object.keys(doc.personas ?? {}) as Uuid[];
			doc.userPropertyOrder = Object.keys(doc.userProperties ?? {}) as Uuid[];
		});
		assertAdmittedPreviewDoc(doc);
		loadAppMock.mockResolvedValueOnce({ blueprint: doc });
		const store = actionStore({ query: appCaseQuery([]) });
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);
		const columnUuid = testUuid("worker-detail-column");

		const candidate = caseListCandidate(
			resolveCaseListConfig({
				columns: [
					calculatedColumn(
						columnUuid,
						"Supervision area",
						term(sessionUserProperty(propertyUuid)),
						{ visibleInDetail: true },
					),
				],
				searchInputs: [],
			}),
			doc,
		);

		const { loadCaseDataAction } = await import("../caseDataBinding");
		await loadCaseDataAction(
			APP_ID,
			"patient",
			ALICE_CASE_ID,
			0,
			candidate.caseListConfig,
			[PATIENT_CASE_TYPE],
			undefined,
			undefined,
			personaUuid,
			undefined,
			undefined,
			candidate.blueprint,
			candidate.moduleUuid,
		);

		const bindings = appCaseQueryArg(vi.mocked(store.query))?.bindings;
		expect(bindings?.userPropertySlugs?.get(propertyUuid)).toBe(
			"supervision_area",
		);
		expect(bindings?.sessionUser?.get("supervision_area")).toBe("north");
	});
});

describe("loadFilterPreviewAction", () => {
	it.each([
		["nova_sleep_negative_wait", "negative wait"],
		["nova_uuid_length_over_limit", "uuid()"],
	])(
		"reports the calculation that stopped the sample for %s",
		async (marker, expected) => {
			const { getSession } = await import("@/lib/auth-utils");
			const { withProjectContext } = await import("@/lib/case-store");
			vi.mocked(getSession).mockResolvedValueOnce({
				user: { id: OWNER_A, name: "Member" },
				session: { id: "preview-session" },
			} as unknown as Awaited<ReturnType<typeof getSession>>);
			const failure = Object.assign(
				new Error(`invalid input syntax for type integer: "${marker}"`),
				{ code: "22P02" },
			);
			const store = actionStore({
				count: vi.fn().mockResolvedValue(1),
				query: vi.fn<CaseQuery>(async (args) => {
					if (args.caseType === USERCASE_CASE_TYPE) return [];
					throw failure;
				}),
			});
			vi.mocked(withProjectContext).mockResolvedValueOnce(store);
			const { loadFilterPreviewAction } = await import("../caseDataBinding");
			const result = await loadFilterPreviewAction({
				appId: APP_ID,
				caseType: "patient",
				...caseListCandidate(
					makeCaseListConfig({
						columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Case name")],
					}),
				),
			});
			expect(result).toEqual({
				kind: "error",
				message: expect.stringContaining(expected),
			});
		},
	);

	it("returns the invalid-config arm with a path-prefixed message when caseListConfig fails Zod parse", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		const result = await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			blueprint: buildBlueprint([PATIENT_CASE_TYPE]),
			caseListConfig: {
				columns: "not an array",
				searchInputs: [],
			} as unknown as Parameters<
				typeof loadFilterPreviewAction
			>[0]["caseListConfig"],
		});
		expect(result.kind).toBe("invalid-config");
		if (result.kind !== "invalid-config") return;
		expect(result.message).toMatch(/^columns:/);
	});

	it("returns the invalid-blueprint arm with a path-prefixed message when blueprint fails Zod parse", async () => {
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		const result = await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			blueprint: {
				appId: 42,
				appName: "Test app",
				connectRoles: [],
				appSettings: { showSavedForms: false, showIncompleteForms: false },
				caseTypes: [],
				modules: {},
				forms: {},
				fields: {},
				moduleOrder: [],
				formOrder: {},
				fieldOrder: {},
				fieldParent: {},
			} as unknown as Parameters<
				typeof loadFilterPreviewAction
			>[0]["blueprint"],
			caseListConfig: makeCaseListConfig(),
		});
		expect(result.kind).toBe("invalid-blueprint");
		if (result.kind !== "invalid-blueprint") return;
		expect(result.message).toMatch(/^appId:/);
	});

	it("returns the unauthenticated arm before parsing when the session is absent (session-first ordering)", async () => {
		// Pins the session-first ordering: an unauthenticated
		// request short-circuits BEFORE the Zod parse. The ordering
		// matches every other action in the file. Passing a deliberately malformed
		// `caseListConfig` here would fail `invalid-config` if the
		// parse ran first; the test asserts `unauthenticated` to
		// confirm the session check beats the parse to the punch.
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockResolvedValueOnce(null);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		const result = await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			blueprint: buildBlueprint([PATIENT_CASE_TYPE]),
			caseListConfig: {
				columns: "not an array",
				searchInputs: [],
			} as unknown as Parameters<
				typeof loadFilterPreviewAction
			>[0]["caseListConfig"],
		});
		expect(result).toEqual({ kind: "unauthenticated" });
	});

	it("parses a filter-preview blueprint carrying the in-memory fieldParent index instead of rejecting it as an unrecognized key", async () => {
		// The Filters-section live preview ships the doc store's document
		// (which carries `fieldParent`) and runs the same
		// strict `blueprintDocSchema.safeParse`, so it carried the same
		// "Blueprint is malformed" failure. The action must strip the
		// derived index before the parse.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const stubStore = {
			...actionStore(),
			query: appCaseQuery([]),
			count: vi.fn().mockResolvedValueOnce(0),
			applySubmission: vi.fn(),
		} satisfies CaseStore;
		vi.mocked(withProjectContext).mockResolvedValueOnce(stubStore);
		const canonicalPatientCaseType: CaseType = {
			...PATIENT_CASE_TYPE,
			properties: [
				{ name: "full_name", label: proseText("Full name"), data_type: "text" },
				{ name: "age", label: proseText("Age"), data_type: "int" },
			],
		};

		const candidate = caseListCandidate(
			makeCaseListConfig({
				columns: [plainColumn(NAME_COLUMN_UUID, "case_name", "Case name")],
			}),
			assertAdmittedPreviewDoc(
				buildDoc({
					caseTypes: [canonicalPatientCaseType],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									name: "Survey",
									type: "survey",
									fields: [
										f({
											kind: "group",
											id: "details",
											children: [f({ kind: "text", id: "notes" })],
										}),
									],
								},
							],
						},
					],
				}),
			),
		);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		const result = await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			...candidate,
		});
		// Filter preview returns a single `rows` arm even when empty. The
		// load-bearing assertion is the negative: NOT `invalid-blueprint`.
		expect(result).toEqual({ kind: "rows", rows: [], totalCount: 0 });
		const queryArg = appCaseQueryArg(stubStore.query);
		const countArg = stubStore.count.mock.calls[0]?.[0];
		expect(queryArg?.bindings).toBe(countArg?.bindings);
		expect(queryArg?.bindings?.sessionContext?.get("userid")).toBe(OWNER_A);
		expect(queryArg?.bindings?.sessionUserAbsent?.readsBlank).toEqual(
			new Set(["commcare_project"]),
		);
	});

	it("binds UUID worker refs through the parsed candidate catalog", async () => {
		const propertyUuid = testUuid("worker-property-region");
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A, name: "Member" },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);
		const built = buildBlueprint([
			{
				...PATIENT_CASE_TYPE,
				properties: [
					{
						name: "full_name",
						label: proseText("Full name"),
						data_type: "text",
					},
					{ name: "age", label: proseText("Age"), data_type: "int" },
				],
			},
		]);
		const candidate = editDoc(built, (candidate) => {
			candidate.userProperties = {
				[propertyUuid]: {
					uuid: propertyUuid,
					slug: "candidate_area",
					label: "Candidate area",
				},
			};
			candidate.userPropertyOrder = [propertyUuid];
		});
		const store = actionStore({
			query: appCaseQuery([]),
			count: vi.fn().mockResolvedValueOnce(0),
		});
		vi.mocked(withProjectContext).mockResolvedValueOnce(store);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			...caseListCandidate(
				resolveCaseListConfig({
					columns: [
						calculatedColumn(
							testUuid("candidate-worker-column"),
							"Candidate area",
							term(sessionUserProperty(propertyUuid)),
						),
					],
					searchInputs: [],
				}),
				candidate,
			),
		});

		const bindings = appCaseQueryArg(vi.mocked(store.query))?.bindings;
		expect(bindings?.userPropertySlugs?.get(propertyUuid)).toBe(
			"candidate_area",
		);
		// The candidate catalog is presentation/compiler state only; the
		// authenticated member still owns the actual session values.
		expect(bindings?.sessionUser?.get("candidate_area")).toBeUndefined();
	});

	it("returns the invalid-blueprint arm (not a thrown error) for a null blueprint over the wire", async () => {
		// The pre-parse strip must not throw on a `null` wire payload — it
		// must reach the typed `invalid-blueprint` arm, not a raw
		// destructure TypeError surfaced through the generic `error` arm.
		const { getSession } = await import("@/lib/auth-utils");
		const { withProjectContext } = await import("@/lib/case-store");
		vi.mocked(getSession).mockResolvedValueOnce({
			user: { id: OWNER_A },
			session: { id: "preview-session" },
		} as unknown as Awaited<ReturnType<typeof getSession>>);

		const { loadFilterPreviewAction } = await import("../caseDataBinding");
		const result = await loadFilterPreviewAction({
			appId: APP_ID,
			caseType: "patient",
			blueprint: null as unknown as Parameters<
				typeof loadFilterPreviewAction
			>[0]["blueprint"],
			caseListConfig: makeCaseListConfig(),
		});
		expect(result.kind).toBe("invalid-blueprint");
		expect(vi.mocked(withProjectContext)).not.toHaveBeenCalled();
	});
});

// Every public generic catch must retain details in telemetry only. Inject at
// the authentication boundary so each real action executes its own catch arm.
describe("unexpected action errors", () => {
	it.each([
		"loadCases",
		"loadCaseCount",
		"loadMissingConnectionCount",
		"countCasesOwnedBy",
		"conversionImpact",
		"loadCaseData",
		"loadCaseDatabaseSnapshot",
		"loadParkedValues",
		"restoreParkedValues",
		"setParkedValuesDismissed",
		"replaceParkedValue",
	])("%s contains private failure details", async (name) => {
		const { getSession } = await import("@/lib/auth-utils");
		vi.mocked(getSession).mockRejectedValue(
			new Error("password=private-test-secret host=internal-db"),
		);
		const actions = await import("../caseDataBinding");
		const common = { appId: APP_ID, caseType: "patient" };
		const calls: Record<string, () => Promise<unknown>> = {
			loadCases: () => actions.loadCasesAction(common),
			loadCaseCount: () => actions.loadCaseCountAction(common),
			loadMissingConnectionCount: () =>
				actions.loadMissingConnectionCountAction({
					...common,
					identifier: "parent",
				}),
			countCasesOwnedBy: () =>
				actions.countCasesOwnedByAction({
					appId: APP_ID,
					personaUuid: testUuid("worker"),
				}),
			conversionImpact: () =>
				actions.conversionImpactAction({
					...common,
					property: "age",
					toType: "int",
				}),
			loadCaseData: () =>
				actions.loadCaseDataAction(APP_ID, "patient", ALICE_CASE_ID, 0),
			loadCaseDatabaseSnapshot: () =>
				actions.loadCaseDatabaseSnapshotAction(APP_ID),
			loadParkedValues: () => actions.loadParkedValuesAction(common),
			restoreParkedValues: () =>
				actions.restoreParkedValuesAction({ appId: APP_ID, ids: [] }),
			setParkedValuesDismissed: () =>
				actions.setParkedValuesDismissedAction({
					appId: APP_ID,
					ids: [],
					dismissed: true,
				}),
			replaceParkedValue: () =>
				actions.replaceParkedValueAction({
					appId: APP_ID,
					id: "kept-1",
					value: "corrected",
				}),
		};
		const result = await calls[name]?.();
		expect(result).toMatchObject({
			kind: "error",
			message: expect.any(String),
		});
		expect(JSON.stringify(result)).not.toContain("private-test-secret");
		expect(JSON.stringify(result)).not.toContain("internal-db");
	});
});
