/**
 * The assignment workbook's send, against its journal: the ownership read
 * after the admission keeps the request's hold while it runs, and the
 * workbook leaves only once the request is still this publisher's to send.
 * CommCare HQ's restore and upload are the controlled boundaries; the
 * journal is the recorded sequence the ledger would see.
 */

import { afterEach, expect, it, vi } from "vitest";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readLookupOwnershipRevision } from "@/lib/commcare/hq/lookupRestore";
import {
	type HqLookupTable,
	uploadLookupTableWorkbook,
} from "@/lib/commcare/hq/lookupTables";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupJsonJournal } from "../lookupJsonExecutor";
import type {
	LookupJsonDestination,
	LookupJsonDispatch,
} from "../lookupJsonLedger";
import { retainedLookupAssignmentWriter } from "../publishRetainedLookupAssignments";
import type { RetainedLookupAssignmentPlan } from "../retainedLookupAssignmentPlan";

vi.mock("@/lib/commcare/hq/lookupRestore", () => ({
	assignedLookupRevisionBinding: () => "ownership-binding",
	readLookupOwnershipRevision: vi.fn(),
}));
vi.mock("@/lib/commcare/hq/lookupTables", () => ({
	uploadLookupTableWorkbook: vi.fn(),
}));
vi.mock("@/lib/db/pg", () => ({
	withAppTx: (work: (tx: unknown) => Promise<unknown>) => work({}),
}));
vi.mock("../assignedSourceTransfer", () => ({
	workbookWorkerRestoreBudget: { maxBytes: 1, deadlineMs: 1 },
}));
vi.mock("../lookupJsonSourceAdoption", () => ({
	recordVerifiedLookupAssignmentEdges: vi.fn(),
	retainedWorkbookAssignmentDigest: async () => "native-assignments",
}));
vi.mock("../lookupJsonRetainedVerification", () => ({
	verifyRetainedLookupPublish: vi.fn(),
}));
vi.mock("../store", () => ({
	settleLookupJsonWriteInTransaction: vi.fn(),
}));

afterEach(() => {
	vi.mocked(readLookupOwnershipRevision).mockReset();
	vi.mocked(uploadLookupTableWorkbook).mockReset();
});

const HOLD_MS = 60;
const CURSOR = {
	workerId: "web-user",
	sourceDigest: "source",
	baseToken: "base",
	continuationToken: "next",
};
const NATIVE = {
	id: "remote-table",
	tag: "districts",
	isGlobal: false,
} as unknown as HqLookupTable;
const DESTINATION = {
	revision: "7",
	mayHaveLiveReaders: false,
	retainedPolicy: { global: false, ownerDigest: "before" },
	ledger: { rows: [] },
	open: null,
} as unknown as LookupJsonDestination;

type Recorded = Array<"dispatch" | "upload" | `settle:${string}`>;

function journalOf(
	recorded: Recorded,
	answers: (call: number) => LookupJsonDispatch,
): LookupJsonJournal {
	let calls = 0;
	return {
		read: async () => DESTINATION,
		admit: async () => ({
			kind: "admitted",
			operationId: "operation",
			writeIds: ["remote-write"],
		}),
		dispatch: async () => {
			recorded.push("dispatch");
			return answers(++calls);
		},
		settle: async (_operationId, settlement) => {
			recorded.push(`settle:${settlement.kind}`);
			return "8";
		},
	};
}

function writerOver(journal: LookupJsonJournal) {
	return retainedLookupAssignmentWriter({
		creds: { username: "publisher", apiKey: "key" } as CommCareCredentials,
		key: {
			projectId: "project",
			server: "production",
			domain: "clinic",
			tableId: "table" as LookupTableId,
		},
		desired: { definition: {} as never, rows: [] },
		authorize: async () => {},
		change: {
			directoryDigest: "directory",
			rows: [],
			nativeAssignments: [],
			namesUnchanged: async () => true,
			compileWorkbook: async () => ({ open: () => new Uint8Array() }),
		} as unknown as RetainedLookupAssignmentPlan,
		ownerDigest: "after",
		since: CURSOR,
		holdMs: HOLD_MS,
		journal: () => journal,
	});
}

/** The first ownership read answers at once; the one after the admission
 * outlasts the hold `times` over. */
function ownershipReads(times: number) {
	vi.mocked(readLookupOwnershipRevision)
		.mockResolvedValueOnce({
			cursor: CURSOR,
			changed: false,
			observedAt: "",
			indexedFields: [],
			indexedFieldSequence: [],
		})
		.mockImplementationOnce(
			() =>
				new Promise((resolve) =>
					setTimeout(
						() =>
							resolve({
								cursor: CURSOR,
								changed: false,
								observedAt: "",
								indexedFields: [],
								indexedFieldSequence: [],
							}),
						HOLD_MS * times,
					),
				),
		);
}

it("keeps the workbook's hold through a long ownership read and sends it once the hold starts again", async () => {
	ownershipReads(3);
	const recorded: Recorded = [];
	vi.mocked(uploadLookupTableWorkbook).mockImplementation(async () => {
		recorded.push("upload");
		return { success: true } as never;
	});
	const result = await writerOver(
		journalOf(recorded, () => "sending"),
	).updateAssignments(NATIVE, DESTINATION, async () => null, {});
	const upload = recorded.indexOf("upload");
	expect(upload).toBeGreaterThan(0);
	/* At least one renewal while the read ran, then the dispatch just before
	 * the workbook leaves. */
	expect(
		recorded.slice(0, upload).filter((step) => step === "dispatch").length,
	).toBeGreaterThanOrEqual(2);
	expect(recorded[upload - 1]).toBe("dispatch");
	expect(result.writes).toBe(1);
});

it.each([
	["its hold passed between two renewals", "expired", "checkpoint"],
	["another publisher settled it meanwhile", "settled", "busy"],
] as const)(
	"sends no workbook where the request was lost during the ownership read: %s",
	async (_meanwhile, answer, stop) => {
		ownershipReads(3);
		const recorded: Recorded = [];
		const result = await writerOver(
			journalOf(recorded, () => answer),
		).updateAssignments(NATIVE, DESTINATION, async () => null, {});
		expect(uploadLookupTableWorkbook).not.toHaveBeenCalled();
		/* The request is already settled: nothing settles it again. */
		expect(recorded.every((step) => step === "dispatch")).toBe(true);
		expect(result).toEqual({ writes: 0, stop: { kind: stop } });
	},
);

it.each([
	["expired", "checkpoint"],
	["settled", "busy"],
] as const)(
	"sends no workbook where the dispatch just before it answers %s",
	async (answer, stop) => {
		ownershipReads(0);
		const recorded: Recorded = [];
		const result = await writerOver(
			journalOf(recorded, () => answer),
		).updateAssignments(NATIVE, DESTINATION, async () => null, {});
		expect(uploadLookupTableWorkbook).not.toHaveBeenCalled();
		expect(recorded).toEqual(["dispatch"]);
		expect(result).toEqual({ writes: 0, stop: { kind: stop } });
	},
);
