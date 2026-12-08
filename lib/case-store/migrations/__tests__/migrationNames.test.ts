import { expect, test } from "vitest";
import { caseStoreMigrations } from "..";

/* Kysely's Migrator applies migrations in plain string order of their names.
 * Two lines of work that each pick the same timestamp still sort, but only by
 * the words after it, so their apply order is decided by spelling instead of
 * by when each was written. One timestamp per migration keeps the order the
 * authors chose. */
test("every case-store migration has its own timestamp", () => {
	const timestamps = Object.keys(caseStoreMigrations).map((name) =>
		name.slice(0, name.indexOf("_")),
	);
	for (const timestamp of timestamps) expect(timestamp).toMatch(/^\d{14}$/);
	const repeated = timestamps.filter(
		(timestamp, index) => timestamps.indexOf(timestamp) !== index,
	);
	expect(repeated).toEqual([]);
});
