import { type Kysely, sql } from "kysely";
import { receivedCaseDatetimeSpelling } from "../../lib/case-store/receivedDatetime";
import type { Database } from "../../lib/case-store/sql/database";

const PAGE_SIZE = 256;

/** Count older case IDs from a stable read-only snapshot without a cursor driver.
 * Case IDs are globally unique, so a page can resume at its final ID. */
export function scanReceivedCaseIds(db: Kysely<Database>) {
	return db
		.transaction()
		.setIsolationLevel("repeatable read")
		.setAccessMode("read only")
		.execute(async (trx) => {
			const candidates = trx
				.selectFrom("cases")
				.select(["app_id", "case_id"])
				// Every datetime the HQ parser accepts begins with this date and separator.
				.where(
					sql<boolean>`case_id ~ '^([0-9]{4}-?[0-9]{2}-?[0-9]{2}[ T]|[0-9]{1,3}-[0-9]{2}-[0-9]{2}T)'`,
				)
				.orderBy("case_id")
				.limit(PAGE_SIZE);
			const apps = new Set<string>();
			const receivedIds = new Map<string, Map<string, number>>();
			const exact = new Map<string, string>();
			let alternateSpellings = 0;
			let outsideHqUtcRange = 0;
			let after: string | undefined;
			for (;;) {
				const page = await (after === undefined
					? candidates
					: candidates.where("case_id", ">", after)
				).execute();
				for (const { app_id: app, case_id: id } of page) {
					const received = receivedCaseDatetimeSpelling(id);
					if (received === undefined) {
						apps.add(app);
						outsideHqUtcRange++;
						continue;
					}
					if (received === id) {
						if (id.endsWith("Z")) exact.set(id, app);
						continue;
					}
					apps.add(app);
					alternateSpellings++;
					const claimers =
						receivedIds.get(received) ?? new Map<string, number>();
					claimers.set(app, (claimers.get(app) ?? 0) + 1);
					receivedIds.set(received, claimers);
				}
				if (page.length < PAGE_SIZE) break;
				after = page[page.length - 1].case_id;
			}
			let normalizedIds = 0;
			let multipleSpellings = 0;
			let crossAppOverlaps = 0;
			let overlapsWithReceivedId = 0;
			for (const [received, claimers] of receivedIds) {
				normalizedIds += claimers.size;
				for (const aliases of claimers.values())
					if (aliases > 1) multipleSpellings++;
				const storedApp = exact.get(received);
				if (storedApp !== undefined && claimers.has(storedApp))
					overlapsWithReceivedId++;
				if (
					claimers.size > 1 ||
					(storedApp !== undefined && !claimers.has(storedApp))
				)
					crossAppOverlaps++;
			}
			return {
				apps: apps.size,
				alternateSpellings,
				outsideHqUtcRange,
				normalizedIds,
				multipleSpellings,
				overlapsWithReceivedId,
				crossAppOverlaps,
			};
		});
}
