// A form opening and a submission read the Search their menu ran by the
// document its Results list ran that Search on. A menu listing another
// menu's forms runs its Search on a document of its own
// (`workerModule.ts::searchResultsDocument`), so its response is read there:
// read against the saved app's own digest, it would never be found and the
// worker would be asked to run a Search again that cannot help.
import { beforeEach, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import {
	HOST_MODULE,
	noMatchesDoc,
	REGISTER_FORM,
} from "@/lib/commcare/__tests__/noMatchesWireFixture";
import type { BlueprintDoc } from "@/lib/domain";
import { workerListDocument } from "../../workerModule";

const { readKept, context } = vi.hoisted(() => ({
	readKept: vi.fn(),
	context: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("../previewAuthorization", () => ({
	resolveAuthorizedPreviewContext: context,
}));
vi.mock("../searchResultReceipt", async (original) => ({
	...(await original<typeof import("../searchResultReceipt")>()),
	readKeptSearchResult: readKept,
}));

const LISTING = testUuid("search-frame-listing-menu");
const SUBMISSION = testUuid("search-frame-submission");
const RECEIPT = "a".repeat(64);

/** Menu "Listing" lists the patient menu's forms, with its own Search that
 *  offers the registration once it finds nothing. */
function listingDoc(): BlueprintDoc {
	const doc = noMatchesDoc();
	const host = doc.modules[HOST_MODULE];
	const { caseType: _type, ...listed } = host;
	return editDoc(doc, (draft) => {
		draft.modules[LISTING] = {
			...listed,
			uuid: LISTING,
			name: "Listing",
			formsFromMenu: { menuUuid: HOST_MODULE },
			...(host.caseListConfig && {
				caseListConfig: { ...host.caseListConfig, selection: undefined },
			}),
		};
		draft.moduleOrder = [...doc.moduleOrder, LISTING];
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	context.mockResolvedValue({ kind: "ready" });
	readKept.mockResolvedValue({
		rows: [],
		totalMatches: 0,
		primaryIds: [],
		formSearchAnswers: [],
	});
});

it("reads a listing menu's Search on the document its Results list ran it on", async () => {
	const doc = listingDoc();
	const { readSubmissionSearchFrames } = await import(
		"../submissionSearchFrames"
	);
	const { searchDocumentDigest } = await import("../searchResultReceipt");
	await readSubmissionSearchFrames({
		doc,
		appId: "app",
		formUuid: REGISTER_FORM,
		moduleUuid: LISTING,
		device: { platform: "web-apps" } as never,
		references: [
			{ menu: LISTING, submission: SUBMISSION, resultReceipt: RECEIPT },
		],
	});
	expect(readKept).toHaveBeenCalledOnce();
	const [scope, , receipt] = readKept.mock.calls[0];
	expect(receipt).toBe(RECEIPT);
	expect(scope).toMatchObject({
		moduleUuid: LISTING,
		caseType: "patient",
		submission: SUBMISSION,
		document: searchDocumentDigest(workerListDocument(doc, LISTING)),
	});
	expect(scope.document).not.toBe(searchDocumentDigest(doc));
});

it("reads any other menu's Search on the app's own document", async () => {
	const doc = noMatchesDoc();
	const { readSubmissionSearchFrames } = await import(
		"../submissionSearchFrames"
	);
	const { searchDocumentDigest } = await import("../searchResultReceipt");
	await readSubmissionSearchFrames({
		doc,
		appId: "app",
		formUuid: REGISTER_FORM,
		moduleUuid: HOST_MODULE,
		device: { platform: "web-apps" } as never,
		references: [
			{ menu: HOST_MODULE, submission: SUBMISSION, resultReceipt: RECEIPT },
		],
	});
	expect(readKept.mock.calls[0][0]).toMatchObject({
		document: searchDocumentDigest(doc),
	});
});
