import "server-only";

import type { DeviceCaseDatabase } from "@/lib/case-store";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { overlayCaseDatabasePatch } from "./caseDatabasePatch";
import { deviceJournalSchema } from "./deviceJournal";
import type { AuthorizedPreviewContext } from "./previewAuthorization";
import { openingCarryScope } from "./signedFormOpening";

type ReadyContext = Extract<AuthorizedPreviewContext, { kind: "ready" }>;

export async function readDeviceJournalPatches(
	appId: string,
	context: ReadyContext,
	journal: unknown,
	forLocalProjection?: true,
): Promise<readonly DeviceCaseDatabase[] | undefined> {
	const parsed = deviceJournalSchema.safeParse(journal);
	if (!parsed.success || !context.sessionId)
		throw new CaptureSubmissionRejectedError(
			"Reopen the case list to read the device's cases.",
		);
	const { identity, store, device, sessionId, scope } = context;
	const carryScope = openingCarryScope({
		app: appId,
		project: scope.projectId,
		actor: identity.actorUserId,
		session: sessionId,
		worker: identity.ownerId,
		persona: identity.personaUuid ?? null,
		device,
		run: parsed.data.run,
		journalGeneration:
			"generation" in parsed.data ? parsed.data.generation : undefined,
	});
	if ("last" in parsed.data) {
		const { first, last } = parsed.data;
		const patches = await store.readSubmittedCaseDatabaseJournal({
			appId,
			first,
			last,
			openingCarryScope: carryScope,
			forLocalProjection,
		});
		return patches.length > 0 ? patches : undefined;
	}
	const patches: DeviceCaseDatabase[] = [];
	for (const entryKey of parsed.data.entries) {
		const patch = await store.readSubmittedCaseDatabasePatch({
			appId,
			entryKey,
			openingCarryScope: carryScope,
		});
		if (!patch) return undefined;
		patches.push(patch);
	}
	return patches;
}

export async function submittedDeviceCaseRead(
	appId: string,
	context: ReadyContext,
	journal: unknown,
): Promise<DeviceCaseDatabase | undefined> {
	if (journal === undefined) return;
	const patches = await readDeviceJournalPatches(appId, context, journal, true);
	if (!patches) return;

	if (
		!patches.some(
			(patch) =>
				patch.unsyncedReceivedCaseIds?.length ||
				patch.rows.some(
					(row) =>
						row.deviceReceivedCaseId !== undefined ||
						row.deviceDiffersFromRestore,
				),
		)
	)
		return;

	const unchangedIds = (patch: DeviceCaseDatabase) =>
		patch.unchangedCaseIds === "all"
			? patch.rows.map((row) => row.case_id)
			: (patch.unchangedCaseIds ?? []);
	const stillHeld = await context.store.readHeldDeviceCaseIds({
		appId,
		restoreScope: context.restoreScope,
		caseIds: [...new Set(patches.flatMap(unchangedIds))],
	});
	let combined: DeviceCaseDatabase = { rows: [], indices: [] };
	for (const patch of patches) {
		const excluded = new Set(
			unchangedIds(patch).filter((id) => !stillHeld.has(id)),
		);
		combined = overlayCaseDatabasePatch(
			combined,
			excluded.size === 0
				? patch
				: {
						...patch,
						rows: patch.rows.filter((row) => !excluded.has(row.case_id)),
						indices: patch.indices.filter(
							(edge) => !excluded.has(edge.case_id),
						),
					},
		);
	}
	return combined;
}
