import "server-only";

import { z } from "zod";
import type { DeviceCaseDatabase } from "@/lib/case-store";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { overlayCaseDatabasePatch } from "./caseDatabasePatch";
import type { AuthorizedPreviewContext } from "./previewAuthorization";
import { openingCarryScope } from "./signedFormOpening";

const journalSchema = z.strictObject({
	run: z.uuid(),
	entries: z.array(z.uuid()).max(32),
});

export async function submittedDeviceCaseRead(
	appId: string,
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	journal: unknown,
): Promise<DeviceCaseDatabase | undefined> {
	if (journal === undefined) return;
	const parsed = journalSchema.safeParse(journal);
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
	});
	const patches: DeviceCaseDatabase[] = [];
	for (const entryKey of parsed.data.entries) {
		const patch = await store.readSubmittedCaseDatabasePatch({
			appId,
			entryKey,
			openingCarryScope: carryScope,
		});
		if (patch) patches.push(patch);
	}
	if (
		!patches.some(
			(patch) =>
				patch.unsyncedReceivedCaseIds?.length ||
				patch.rows.some((row) => row.deviceReceivedCaseId !== undefined),
		)
	)
		return;

	let combined: DeviceCaseDatabase = { rows: [], indices: [] };
	for (const patch of patches) {
		const unchanged =
			patch.unchangedCaseIds === "all"
				? patch.rows.map((row) => row.case_id)
				: (patch.unchangedCaseIds ?? []);
		const excluded =
			unchanged.length > 0 &&
			!(await store.holdsDeviceCases({
				appId,
				restoreScope: context.restoreScope,
				caseIds: unchanged,
			}))
				? new Set(unchanged)
				: undefined;
		combined = overlayCaseDatabasePatch(
			combined,
			excluded === undefined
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
