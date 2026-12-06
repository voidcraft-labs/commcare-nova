import "server-only";

import { randomUUID } from "node:crypto";
import type { Transaction } from "kysely";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { captureWorkbookOwnerDirectories } from "@/lib/commcare/hq/lookupOwners";
import { hqExportedCell } from "@/lib/commcare/hq/lookupWorkbook";
import { type AppDatabase, withAppTx } from "@/lib/db/pg";
import { lockLookupBudget } from "@/lib/lookup/generations/budget";
import {
	appendWorkbookOwnerDirectoryPage,
	reclaimWorkbookOwnerDirectoryPage,
	type WorkbookOwnerDirectoryAccess,
} from "@/lib/lookup/workbookUpload/ownerDirectory";
import { withSourceBulkRead } from "./sourceReadBudget";

export function openWorkbookOwnerDirectory(
	credentials: CommCareCredentials,
	domain: string,
	access: WorkbookOwnerDirectoryAccess,
	authorize: (tx: Transaction<AppDatabase>) => Promise<void>,
) {
	return withSourceBulkRead(async (cancel) => {
		for (let batch = 0; batch < 8; batch++) {
			const removed = await withAppTx(async (tx) => {
				await authorize(tx);
				await lockLookupBudget(tx, access.projectId);
				return reclaimWorkbookOwnerDirectoryPage(tx, access.projectId);
			});
			if (!removed) break;
		}
		const snapshot = randomUUID();
		const expires = new Date(Date.now() + 60 * 60_000);
		return captureWorkbookOwnerDirectories(
			credentials,
			domain,
			hqExportedCell,
			{
				snapshot,
				cancel,
				authorizePage: () => withAppTx(authorize),
				stage: (kind, rows) =>
					withAppTx(async (tx) => {
						await authorize(tx);
						await appendWorkbookOwnerDirectoryPage(
							tx,
							access,
							snapshot,
							expires,
							kind,
							rows,
						);
					}),
			},
		);
	});
}
