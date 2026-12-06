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
	createWorkbookOwnerDirectory,
	expireWorkbookOwnerDirectoryAt,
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
		for (;;) {
			cancel.throwIfAborted();
			const removed = await withAppTx(async (tx) => {
				await authorize(tx);
				await lockLookupBudget(tx, access.projectId);
				return reclaimWorkbookOwnerDirectoryPage(tx, access.projectId);
			});
			if (!removed) break;
		}
		const snapshot = randomUUID();
		await withAppTx(async (tx) => {
			await authorize(tx);
			await createWorkbookOwnerDirectory(
				tx,
				access,
				snapshot,
				new Date(Date.now() + 60 * 60_000),
			);
		});
		try {
			const directories = await captureWorkbookOwnerDirectories(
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
								kind,
								rows,
							);
						}),
				},
			);
			await withAppTx(async (tx) => {
				await authorize(tx);
				const expires = Object.values(directories).some(
					(directory) => directory !== null,
				)
					? new Date(Date.now() + 35 * 60_000)
					: new Date();
				if (
					!(await expireWorkbookOwnerDirectoryAt(tx, access, snapshot, expires))
				)
					throw new Error("The workbook owner snapshot expired.");
			});
			return directories;
		} catch (error) {
			await withAppTx((tx) =>
				expireWorkbookOwnerDirectoryAt(tx, access, snapshot, new Date()),
			);
			throw error;
		}
	});
}
