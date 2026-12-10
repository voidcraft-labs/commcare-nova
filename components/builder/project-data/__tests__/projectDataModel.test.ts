import { describe, expect, it } from "vitest";
import {
	lookupColumnIdSchema,
	lookupMemberIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { LOOKUP_MAX_CHANGE_BYTES } from "@/lib/lookup/constants";
import {
	createLookupRowInputSchema,
	lookupRevisionSchema,
	lookupTagSchema,
	lookupWireNameSchema,
} from "@/lib/lookup/schema";
import type {
	LookupColumn,
	LookupHqOrigin,
	LookupRevision,
	LookupRow,
	LookupRowValues,
	LookupTableManifestEntry,
	LookupTableSnapshot,
} from "@/lib/lookup/types";
import {
	MANAGED_TABLE_ALREADY_MATCHES,
	MANAGED_TABLE_REFRESHED_COLUMNS,
	MANAGED_TABLE_REFRESHED_ROWS,
	MANAGED_TABLE_REFRESHED_SINCE,
	managedColumnKept,
	managedTableOutcomeLines,
} from "@/lib/publish/managedData";
import {
	captureRowEditBaseline,
	cellText,
	columnsEqual,
	conflictDeleteInput,
	conflictOverwriteInput,
	conflictSaveAsNewInput,
	createRevisionedTextDraft,
	discardRevisionedTextDraft,
	draftCellCopyText,
	editRevisionedTextDraft,
	editRowDraftCellText,
	formatLookupBytes,
	formatLookupCount,
	freshestManifestEntry,
	hasRetainedRowWorkForProject,
	keepRevisionedTextDraft,
	managedTableBannerModel,
	manifestProvesTableUnavailable,
	mergeUnavailableRowDraft,
	readAgainAfterRefusal,
	reconcileConflictDraft,
	reconcileRevisionedTextDraft,
	reconcileRowDraft,
	retainedRowRecoveries,
	rowDraftToValues,
	rowValuesEqual,
	rowValuesToDraft,
	rowWriteConflictVerdict,
	suggestWireName,
	tableEditability,
	temporalDraftTextHiddenByControl,
} from "../projectDataModel";
import { reconcileRichRow } from "../richRowModel";

const nameColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c001",
);
const codeColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c002",
);
const rowId = lookupRowIdSchema.parse("01912d68-783e-7000-8000-00000000d001");
const secondRowId = lookupRowIdSchema.parse(
	"01912d68-783e-7000-8000-00000000d002",
);
const tableId = lookupTableIdSchema.parse(
	"01912d68-783e-7000-8000-00000000b001",
);
const secondTableId = lookupTableIdSchema.parse(
	"01912d68-783e-7000-8000-00000000b002",
);
const decimalColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c003",
);
const dateColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c004",
);
const timeColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c005",
);
const datetimeColumnId = lookupColumnIdSchema.parse(
	"01912d68-783e-7000-8000-00000000c006",
);

const nameColumn: LookupColumn = {
	id: nameColumnId,
	wireName: "name",
	label: "Name",
	dataType: "text",
};
const codeColumn: LookupColumn = {
	id: codeColumnId,
	wireName: "code",
	label: "Code",
	dataType: "int",
};

function values(entries: Record<string, string | number>): LookupRowValues {
	return entries as LookupRowValues;
}

function row(entries: Record<string, string | number>): LookupRow {
	return {
		id: rowId,
		values: values(entries),
		valueBytes: 0,
		createdBy: "u",
		updatedBy: "u",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

const revision = (value: string) => lookupRevisionSchema.parse(value);
const draft = (entries: Record<string, string | undefined>) =>
	Object.fromEntries(
		Object.entries(entries).map(([key, text]) => [key, { text }]),
	) as ReturnType<typeof rowValuesToDraft>;

function tableSnapshot(
	tableRevision: LookupRevision,
	currentRow: LookupRow,
): LookupTableSnapshot {
	return {
		projectId: "project-1",
		projectRevision: tableRevision,
		id: tableId,
		name: "Facilities",
		tag: "facilities",
		columns: [nameColumn, codeColumn],
		columnCount: 2,
		rows: [currentRow],
		rowCount: 1,
		dataBytes: 0,
		definitionRevision: tableRevision,
		rowsRevision: tableRevision,
		tableRevision,
		createdBy: "u",
		updatedBy: "u",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
}

describe("formatLookupBytes", () => {
	it("reports bytes exactly and larger sizes in binary units", () => {
		expect(formatLookupBytes(0)).toBe("0 bytes");
		expect(formatLookupBytes(1)).toBe("1 byte");
		expect(formatLookupBytes(1023)).toBe("1023 bytes");
		expect(formatLookupBytes(1024)).toBe("1 KB");
		expect(formatLookupBytes(1536)).toBe("1.5 KB");
	});

	it("prints the table byte cap as the round number the copy promises", () => {
		// A refusal that says "8.4 MB is over the 8 MB limit" reads as a bug.
		expect(formatLookupBytes(LOOKUP_MAX_CHANGE_BYTES)).toBe("8 MB");
	});
});

describe("formatLookupCount", () => {
	it("agrees with its noun", () => {
		expect(formatLookupCount(0, "row")).toBe("0 rows");
		expect(formatLookupCount(1, "row")).toBe("1 row");
		expect(formatLookupCount(2, "column")).toBe("2 columns");
	});
});

describe("rich row editing", () => {
	it("detects changes to a single occurrence property even when every displayed cell is unchanged", () => {
		const id = lookupMemberIdSchema.parse(
			"01912d68-783e-7000-8000-00000000d003",
		);
		const stored = row({});
		const occurrence = (text: string) => ({
			[nameColumnId]: [{ text: "Hill", properties: { [id]: text } }],
		});
		const baseline = { ...stored, occurrences: occurrence("en") };
		const current = { ...stored, occurrences: occurrence("fr") };
		expect(
			rowWriteConflictVerdict({
				baseline: stored.values,
				baselineContent: baseline,
				current,
				columnsChanged: false,
			}),
		).toEqual({ kind: "ask", reason: "row-changed" });
		expect(
			rowWriteConflictVerdict({
				baseline: stored.values,
				baselineContent: baseline,
				current: baseline,
				columnsChanged: false,
			}),
		).toEqual({ kind: "retry" });
	});
});

describe("cellText", () => {
	it("distinguishes a missing cell from an empty one", () => {
		expect(cellText(values({}), nameColumn)).toBe(undefined);
		expect(cellText(values({ [nameColumnId]: "" }), nameColumn)).toBe("");
	});

	it("renders a stored number as its text", () => {
		expect(cellText(values({ [codeColumnId]: 7 }), codeColumn)).toBe("7");
	});
});

describe("rowValuesEqual", () => {
	it("ignores key order and compares by column identity", () => {
		expect(
			rowValuesEqual(
				values({ [nameColumnId]: "a", [codeColumnId]: 1 }),
				values({ [codeColumnId]: 1, [nameColumnId]: "a" }),
			),
		).toBe(true);
	});

	it("separates a missing cell from a stored empty one", () => {
		expect(rowValuesEqual(values({}), values({ [nameColumnId]: "" }))).toBe(
			false,
		);
	});
});

describe("rowWriteConflictVerdict", () => {
	const baseline = values({ [nameColumnId]: "Kitgum" });

	it("retries when the drift did not touch this row", () => {
		expect(
			rowWriteConflictVerdict({
				baseline,
				current: row({ [nameColumnId]: "Kitgum" }),
				columnsChanged: false,
			}),
		).toStrictEqual({ kind: "retry" });
	});

	it("asks when this row changed underneath — never overwriting silently", () => {
		expect(
			rowWriteConflictVerdict({
				baseline,
				current: row({ [nameColumnId]: "Kitgum Health Centre" }),
				columnsChanged: false,
			}),
		).toStrictEqual({ kind: "ask", reason: "row-changed" });
	});

	it("asks when the definition moved, even if the row's cells did not", () => {
		// A retype or a removed column changes what the draft MEANS, so an
		// unchanged-looking row is not proof the edit is still the same edit.
		expect(
			rowWriteConflictVerdict({
				baseline,
				current: row({ [nameColumnId]: "Kitgum" }),
				columnsChanged: true,
			}),
		).toStrictEqual({ kind: "ask", reason: "columns-changed" });
	});

	it("reports a vanished row as gone rather than asking about nothing", () => {
		expect(
			rowWriteConflictVerdict({
				baseline,
				current: undefined,
				columnsChanged: false,
			}),
		).toStrictEqual({ kind: "gone" });
	});
});

describe("captureRowEditBaseline", () => {
	it("keeps the opened generation immutable across later snapshot changes", () => {
		const openedRow = row({ [nameColumnId]: "Kitgum" });
		const opened = tableSnapshot(revision("1"), openedRow);
		const baseline = captureRowEditBaseline(opened, openedRow);

		/* Simulate a realtime refresh replacing both row cells and definition.
		 * Save must still compare with generation 1, not silently adopt this. */
		opened.tableRevision = revision("2");
		openedRow.values[nameColumnId] = "Kitgum Health Centre";
		opened.columns[0] = { ...nameColumn, label: "Facility name" };

		expect(baseline).toStrictEqual({
			tableRevision: revision("1"),
			row: row({ [nameColumnId]: "Kitgum" }),
			columns: [nameColumn, codeColumn],
		});
	});
});

describe("row conflict resolution inputs", () => {
	const resolution = {
		tableRevision: revision("9"),
		rowCount: 4,
	};
	const mine = values({ [nameColumnId]: "My draft" });

	it("writes Keep mine and Delete anyway against the reviewed generation", () => {
		expect(
			conflictOverwriteInput({
				tableId,
				rowId,
				draft: mine,
				resolution,
			}),
		).toStrictEqual({
			tableId,
			expectedTableRevision: revision("9"),
			rowId,
			values: mine,
		});
		expect(conflictDeleteInput({ tableId, rowId, resolution })).toStrictEqual({
			tableId,
			expectedTableRevision: revision("9"),
			rowId,
		});
	});

	it("appends a gone row draft at the exact reviewed row count", () => {
		expect(
			conflictSaveAsNewInput({
				tableId,
				draft: mine,
				resolution,
			}),
		).toStrictEqual({
			tableId,
			expectedTableRevision: revision("9"),
			toIndex: 4,
			values: mine,
		});
	});

	it("saves a draft whose values keep restored details as a new row without them", () => {
		const districtMember = lookupMemberIdSchema.parse(
			"01912d68-783e-7000-8000-00000000e001",
		);
		const placesColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "places",
			label: "Places",
			dataType: "text",
			repeated: true,
			properties: [
				{ id: districtMember, wireName: "district", label: "District" },
			],
		};
		/* The conflict's draft is the row editor's content reconciled against
		 * the fresh table, so it still carries what HQ restored on each value. */
		const conflictDraft = reconcileRichRow(
			{
				occurrences: {
					[codeColumnId]: [
						{
							text: "Gulu",
							properties: { [districtMember]: "North" },
							restoredAttributes: { region: "Acholi" },
						},
						{ text: "Lira", properties: {} },
					],
				},
			},
			[nameColumn, placesColumn],
			[],
		).content;
		expect(
			createLookupRowInputSchema.safeParse({
				tableId,
				expectedTableRevision: revision("9"),
				toIndex: 4,
				values: mine,
				content: conflictDraft,
			}).success,
		).toBe(false);

		const input = conflictSaveAsNewInput({
			tableId,
			draft: mine,
			content: conflictDraft,
			resolution,
		});
		expect(createLookupRowInputSchema.parse(input)).toStrictEqual({
			tableId,
			expectedTableRevision: revision("9"),
			toIndex: 4,
			values: mine,
			content: {
				occurrences: {
					[codeColumnId]: [
						{ text: "Gulu", properties: { [districtMember]: "North" } },
						{ text: "Lira", properties: {} },
					],
				},
			},
		});
	});
});

describe("suggestWireName", () => {
	it("derives a legal identifier from a human label", () => {
		expect(suggestWireName("Facility name")).toBe("facility_name");
		expect(suggestWireName("  District / Region  ")).toBe("district_region");
	});

	it("keeps accented labels legible instead of dropping their letters", () => {
		expect(suggestWireName("E\u0301tablissement")).toBe("établissement");
		expect(suggestWireName("Περιοχή ٢")).toBe("περιοχή_٢");
		expect(suggestWireName("地区")).toBe("u5730_u533a");
	});

	it("offers a usable table and column name for a dose entered in micrograms", () => {
		for (const [label, name] of [
			["Dose (µg)", "dose_μg"],
			["Müller", "müller"],
		]) {
			expect(suggestWireName(label)).toBe(name);
			expect(lookupWireNameSchema.parse(suggestWireName(label))).toBe(name);
			expect(lookupTagSchema.parse(suggestWireName(label, "tag"))).toBe(name);
		}
	});

	it("prefixes numeric and reserved xml names with a valid identifier start", () => {
		// Must start with a letter or underscore…
		expect(suggestWireName("2024 total")).toBe("c_2024_total");
		// …and must not start with `xml`, which the wire rejects outright.
		expect(suggestWireName("XML source")).toBe("c_xml_source");
		expect(suggestWireName("Our CaseDB", "tag")).toBe("our_case_db");
		expect(suggestWireName("Our CaseDB")).toBe("our_casedb");
		expect(suggestWireName("a".repeat(45), "tag")).toBe("a".repeat(32));
	});

	it("suggests nothing for a label with no usable characters", () => {
		expect(suggestWireName("   ")).toBe("");
		expect(suggestWireName("—")).toBe("");
	});
});

describe("rowDraftToValues", () => {
	const columns = [nameColumn, codeColumn];

	it("preserves empty and whitespace text while a missing numeric cell stays absent", () => {
		const result = rowDraftToValues(
			draft({ [nameColumnId]: "  ", [codeColumnId]: undefined }),
			columns,
		);
		expect(result).toStrictEqual({
			ok: true,
			values: { [nameColumnId]: "  " },
		});
	});

	it("parses through the same validation the server will run", () => {
		const result = rowDraftToValues(
			draft({ [nameColumnId]: "Kitgum", [codeColumnId]: "42" }),
			columns,
		);
		expect(result).toStrictEqual({
			ok: true,
			values: { [nameColumnId]: "Kitgum", [codeColumnId]: 42 },
		});
	});

	it("reports a per-cell reason rather than one failure for the row", () => {
		const result = rowDraftToValues(
			draft({
				[nameColumnId]: "Kitgum",
				[codeColumnId]: "not a number",
			}),
			columns,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.errors.has(codeColumnId)).toBe(true);
		expect(result.errors.has(nameColumnId)).toBe(false);
	});

	it("accepts a typed clock and stores the wire's own spelling", () => {
		const timeColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "opens",
			label: "Opens",
			dataType: "time",
		};
		const result = rowDraftToValues(draft({ [codeColumnId]: "2:30 PM" }), [
			timeColumn,
		]);
		expect(result).toStrictEqual({
			ok: true,
			values: { [codeColumnId]: "14:30:00Z" },
		});
	});

	it("accepts fractional seconds when a visible clock is edited", () => {
		const timeColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "opens",
			label: "Opens",
			dataType: "time",
		};
		expect(
			rowDraftToValues(draft({ [codeColumnId]: "14:30:05.125" }), [timeColumn]),
		).toStrictEqual({
			ok: true,
			values: { [codeColumnId]: "14:30:05.125Z" },
		});
	});

	it("refuses a half-typed date and time instead of storing one", () => {
		const stampColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "seen_at",
			label: "Seen at",
			dataType: "datetime",
		};
		const result = rowDraftToValues(draft({ [codeColumnId]: "2026-01-01" }), [
			stampColumn,
		]);
		expect(result.ok).toBe(false);
	});

	it("refuses retained date-time text after a second separator instead of silently discarding it", () => {
		const column: LookupColumn = {
			id: datetimeColumnId,
			wireName: "seen_at",
			label: "Seen at",
			dataType: "datetime",
		};
		const result = rowDraftToValues(
			draft({ [datetimeColumnId]: "2026-03-04T14:30:00Textra" }),
			[column],
		);
		expect(result.ok).toBe(false);
		if (result.ok)
			throw new Error("An incomplete timestamp cannot be committed");
		expect(result.errors.get(datetimeColumnId)).toBe(
			"Enter both a date and a time. Nova saves it with a timezone.",
		);
	});

	it("does not trim numeric text into a different value", () => {
		const result = rowDraftToValues(
			draft({ [nameColumnId]: "Kitgum", [codeColumnId]: " 42 " }),
			columns,
		);
		expect(result.ok).toBe(false);
	});
});

describe("temporalDraftTextHiddenByControl", () => {
	it("keeps invalid retyped date text visible while a valid date needs no duplicate", () => {
		expect(temporalDraftTextHiddenByControl("date", "not-a-date")).toBe(
			"not-a-date",
		);
		expect(temporalDraftTextHiddenByControl("date", "2026-03-04")).toBe(
			undefined,
		);
	});

	it("discloses date-time text hidden by its date picker or split", () => {
		expect(temporalDraftTextHiddenByControl("datetime", "old free text")).toBe(
			"old free text",
		);
		expect(
			temporalDraftTextHiddenByControl("datetime", "not-a-dateT14:30:00"),
		).toBe("not-a-dateT14:30:00");
		expect(
			temporalDraftTextHiddenByControl("datetime", "2026-03-04T14:30:00Textra"),
		).toBe("2026-03-04T14:30:00Textra");
	});

	it("does not duplicate text that remains visible in a time control", () => {
		expect(temporalDraftTextHiddenByControl("time", "not a clock")).toBe(
			undefined,
		);
		expect(
			temporalDraftTextHiddenByControl("datetime", "2026-03-04Tnot a clock"),
		).toBe(undefined);
	});
});

describe("rowValuesToDraft", () => {
	it("round-trips through the draft without inventing values", () => {
		const stored = values({ [nameColumnId]: "Kitgum" });
		const draft = rowValuesToDraft(stored, [nameColumn, codeColumn]);
		expect(draft[nameColumnId]).toStrictEqual({ text: "Kitgum" });
		expect(draft[codeColumnId]).toStrictEqual({ text: undefined });
		expect(rowDraftToValues(draft, [nameColumn, codeColumn])).toStrictEqual({
			ok: true,
			values: stored,
		});
	});

	it("round-trips every stored type, including exact temporal offsets", () => {
		const allColumns: LookupColumn[] = [
			nameColumn,
			codeColumn,
			{
				id: decimalColumnId,
				wireName: "amount",
				label: "Amount",
				dataType: "decimal",
			},
			{
				id: dateColumnId,
				wireName: "day",
				label: "Day",
				dataType: "date",
			},
			{
				id: timeColumnId,
				wireName: "opens",
				label: "Opens",
				dataType: "time",
			},
			{
				id: datetimeColumnId,
				wireName: "seen_at",
				label: "Seen at",
				dataType: "datetime",
			},
		];
		const stored = values({
			[nameColumnId]: "",
			[codeColumnId]: 7,
			[decimalColumnId]: 1.25,
			[dateColumnId]: "2026-03-04",
			[timeColumnId]: "14:30:00.125+05:30",
			[datetimeColumnId]: "2026-03-04T08:10:11-0400",
		});

		expect(
			rowDraftToValues(rowValuesToDraft(stored, allColumns), allColumns),
		).toStrictEqual({ ok: true, values: stored });
	});

	it("gives a recovered row's unedited date and time to copy with its timezone, and typed text as typed", () => {
		const datetimeColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "seen_at",
			label: "Seen at",
			dataType: "datetime",
		};
		const draft = rowValuesToDraft(
			values({ [codeColumnId]: "2026-02-02T11:00:00Z" }),
			[datetimeColumn],
		);
		// The editor's own text leaves the timezone out.
		expect(draft[codeColumnId]?.text).toBe("2026-02-02T11:00:00");
		expect(draftCellCopyText(draft[codeColumnId])).toBe("2026-02-02T11:00:00Z");
		expect(
			draftCellCopyText({
				...draft[codeColumnId],
				text: "not-a-datetimeT3:15 PM",
			}),
		).toBe("not-a-datetimeT3:15 PM");
		expect(draftCellCopyText(undefined)).toBeUndefined();
	});

	it("keeps a temporal cell's offset when its visible clock changes", () => {
		const timeColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "opens",
			label: "Opens",
			dataType: "time",
		};
		const original = rowValuesToDraft(
			values({ [codeColumnId]: "14:30:00+05:30" }),
			[timeColumn],
		);
		const edited = {
			...original,
			[codeColumnId]: {
				...original[codeColumnId],
				text: "3:45 PM",
			},
		};

		expect(rowDraftToValues(edited, [timeColumn])).toStrictEqual({
			ok: true,
			values: { [codeColumnId]: "15:45:00+05:30" },
		});
	});

	it("retains exact temporal source bytes after type-away then type-back", () => {
		const timeColumn: LookupColumn = {
			id: codeColumnId,
			wireName: "opens",
			label: "Opens",
			dataType: "time",
		};
		const original = rowValuesToDraft(
			values({ [codeColumnId]: "14:30:00.125+0530" }),
			[timeColumn],
		);
		const away = editRowDraftCellText(
			original[codeColumnId],
			"time",
			"3:45 PM",
		);
		const back = editRowDraftCellText(away, "time", "14:30:00.125");

		expect(
			rowDraftToValues({ [codeColumnId]: back }, [timeColumn]),
		).toStrictEqual({
			ok: true,
			values: { [codeColumnId]: "14:30:00.125+0530" },
		});
	});
});

describe("reconcileConflictDraft", () => {
	it("projects onto fresh columns and preserves removed values for review", () => {
		const renamedName = { ...nameColumn, label: "Facility" };
		const retypedCode = { ...codeColumn, dataType: "date" as const };
		const newColumn: LookupColumn = {
			id: dateColumnId,
			wireName: "district",
			label: "District",
			dataType: "text",
		};
		const reconciled = reconcileConflictDraft(
			values({
				[nameColumnId]: "  Kitgum\nHC  ",
				[codeColumnId]: 42,
				[timeColumnId]: "",
			}),
			[
				nameColumn,
				codeColumn,
				{
					id: timeColumnId,
					wireName: "old_note",
					label: "Old note",
					dataType: "text",
				},
			],
			[renamedName, retypedCode, newColumn],
		);

		expect(reconciled.draft[nameColumnId]).toStrictEqual({
			text: "  Kitgum\nHC  ",
		});
		expect(reconciled.draft[codeColumnId]).toStrictEqual({ text: "42" });
		expect(reconciled.draft[dateColumnId]).toStrictEqual({ text: undefined });
		expect(reconciled.removed).toStrictEqual([
			{
				column: {
					id: timeColumnId,
					wireName: "old_note",
					label: "Old note",
					dataType: "text",
				},
				value: { text: "" },
			},
		]);
		expect(
			rowDraftToValues(reconciled.draft, [renamedName, retypedCode, newColumn])
				.ok,
		).toBe(false);
	});

	it("keeps an unparsed raw draft when realtime removes its row first", () => {
		const result = reconcileRowDraft(
			draft({ [nameColumnId]: "  draft\n", [codeColumnId]: "not-a-number" }),
			[nameColumn, codeColumn],
			[nameColumn, codeColumn],
		);
		expect(result.draft).toStrictEqual(
			draft({
				[nameColumnId]: "  draft\n",
				[codeColumnId]: "not-a-number",
			}),
		);
		expect(rowDraftToValues(result.draft, [nameColumn, codeColumn]).ok).toBe(
			false,
		);
	});
});

describe("unavailable row recovery", () => {
	it("does not activate Project B reads for retained Project A work", () => {
		const projectAEdit = {
			projectId: "project-a",
			tableId,
			tableName: "Facilities",
			rowId,
		};
		const projectAConflict = {
			...projectAEdit,
			attempted: "delete" as const,
			tableUnavailable: false,
		};

		expect(
			hasRetainedRowWorkForProject({
				projectId: "project-b",
				edits: [projectAEdit],
				conflicts: [projectAConflict],
			}),
		).toBe(false);
		expect(
			hasRetainedRowWorkForProject({
				projectId: "project-a",
				edits: [],
				conflicts: [projectAConflict],
			}),
		).toBe(true);
	});

	it("waits for a manifest new enough to prove a retained table is gone", () => {
		expect(
			manifestProvesTableUnavailable({
				manifestRevision: revision("8"),
				knownTableRevision: revision("9"),
				manifestHasTable: false,
			}),
		).toBe(false);
		expect(
			manifestProvesTableUnavailable({
				manifestRevision: revision("9"),
				knownTableRevision: revision("9"),
				manifestHasTable: false,
			}),
		).toBe(true);
		expect(
			manifestProvesTableUnavailable({
				manifestRevision: revision("10"),
				knownTableRevision: revision("9"),
				manifestHasTable: true,
			}),
		).toBe(false);
	});

	it("keeps reconciliation edits and removed-column values when the table disappears", () => {
		const freshCode = {
			...codeColumn,
			label: "Visit date",
			dataType: "date" as const,
		};
		const removedColumn: LookupColumn = {
			id: timeColumnId,
			wireName: "old_note",
			label: "Old note",
			dataType: "text",
		};
		const merged = mergeUnavailableRowDraft({
			edit: {
				columns: [nameColumn, codeColumn, removedColumn],
				draft: draft({
					[nameColumnId]: "original local name",
					[codeColumnId]: "42",
					[timeColumnId]: "copy this",
				}),
			},
			conflict: {
				columns: [nameColumn, freshCode],
				draft: draft({
					[nameColumnId]: "reconciled name",
					[codeColumnId]: "still-not-a-date",
				}),
				removed: [
					{
						column: removedColumn,
						value: { text: "reconciled removed value" },
					},
				],
			},
		});

		expect(merged.draft).toStrictEqual({
			[nameColumnId]: { text: "reconciled name" },
			[codeColumnId]: { text: "still-not-a-date" },
			[timeColumnId]: { text: "reconciled removed value" },
		});
		expect(merged.columns).toStrictEqual([
			nameColumn,
			freshCode,
			removedColumn,
		]);
	});

	it("lists every retained row and lets a conflict supersede its earlier edit", () => {
		const recoveries = retainedRowRecoveries({
			projectId: "project-1",
			edits: [
				{
					projectId: "project-1",
					tableId,
					tableName: "Facilities",
					rowId,
				},
				{
					projectId: "project-1",
					tableId: secondTableId,
					tableName: "Products",
					rowId: secondRowId,
				},
			],
			conflicts: [
				{
					projectId: "project-1",
					tableId,
					tableName: "Facilities",
					rowId,
					attempted: "delete",
					tableUnavailable: false,
				},
			],
		});

		expect(recoveries).toStrictEqual([
			{
				projectId: "project-1",
				tableId,
				tableName: "Facilities",
				rowId,
				state: "delete-conflict",
			},
			{
				projectId: "project-1",
				tableId: secondTableId,
				tableName: "Products",
				rowId: secondRowId,
				state: "draft",
			},
		]);
	});

	it("uses stable table identity when a same-named table is recreated", () => {
		const recoveries = retainedRowRecoveries({
			projectId: "project-1",
			edits: [
				{
					projectId: "project-1",
					tableId,
					tableName: "Facilities",
					rowId,
				},
				{
					projectId: "project-1",
					tableId: secondTableId,
					tableName: "Facilities",
					rowId: secondRowId,
				},
			],
			conflicts: [],
			unavailableTableIds: new Set([tableId]),
		});

		expect(recoveries).toStrictEqual([
			expect.objectContaining({
				tableId,
				rowId,
				state: "table-unavailable",
			}),
			expect.objectContaining({
				tableId: secondTableId,
				rowId: secondRowId,
				state: "draft",
			}),
		]);
	});

	it("upgrades conflict-only save and delete decisions when their table vanishes", () => {
		const recoveries = retainedRowRecoveries({
			projectId: "project-1",
			edits: [],
			conflicts: [
				{
					projectId: "project-1",
					tableId,
					tableName: "Facilities",
					rowId,
					attempted: "save",
					tableUnavailable: false,
				},
				{
					projectId: "project-1",
					tableId,
					tableName: "Facilities",
					rowId: secondRowId,
					attempted: "delete",
					tableUnavailable: false,
				},
			],
			unavailableTableIds: new Set([tableId]),
		});

		expect(recoveries.map((recovery) => recovery.state)).toStrictEqual([
			"table-unavailable",
			"table-unavailable",
		]);
	});
});

describe("revisioned text drafts", () => {
	it("reseeds a pristine draft from realtime state", () => {
		const draft = createRevisionedTextDraft("Facilities", revision("1"));
		expect(
			reconcileRevisionedTextDraft(draft, "Clinics", revision("2")),
		).toStrictEqual({
			text: "Clinics",
			baseText: "Clinics",
			baseRevision: revision("2"),
			latestText: "Clinics",
			latestRevision: revision("2"),
			dirty: false,
			conflicted: false,
		});
	});

	it("keeps a dirty draft and requires an explicit drift decision", () => {
		const dirty = editRevisionedTextDraft(
			createRevisionedTextDraft("Facilities", revision("1")),
			"My facilities",
		);
		const conflicted = reconcileRevisionedTextDraft(
			dirty,
			"Clinics",
			revision("2"),
		);
		expect(conflicted).toMatchObject({
			text: "My facilities",
			baseRevision: revision("1"),
			latestText: "Clinics",
			latestRevision: revision("2"),
			conflicted: true,
		});
		expect(keepRevisionedTextDraft(conflicted)).toMatchObject({
			text: "My facilities",
			baseRevision: revision("2"),
			conflicted: false,
		});
		expect(discardRevisionedTextDraft(conflicted)).toStrictEqual({
			text: "Clinics",
			baseText: "Clinics",
			baseRevision: revision("2"),
			latestText: "Clinics",
			latestRevision: revision("2"),
			dirty: false,
			conflicted: false,
		});
	});
});

describe("columnsEqual", () => {
	it("compares identity, projection, and order together", () => {
		expect(
			columnsEqual([nameColumn, codeColumn], [nameColumn, codeColumn]),
		).toBe(true);
		expect(
			columnsEqual([nameColumn, codeColumn], [codeColumn, nameColumn]),
		).toBe(false);
		expect(
			columnsEqual(
				[nameColumn],
				[{ ...nameColumn, dataType: "int" satisfies LookupColumn["dataType"] }],
			),
		).toBe(false);
	});
});

describe("tables that came from CommCare HQ", () => {
	const origin = (managedBy: LookupHqOrigin["managedBy"]): LookupHqOrigin => ({
		server: "india",
		domain: "district-health",
		remoteId: "remote-facilities",
		managedBy,
		broughtInAt: "2026-11-01T09:00:00.000Z",
		refreshedAt: "2026-11-02T09:00:00.000Z",
		takenOverAt: managedBy === "nova" ? "2026-11-03T09:00:00.000Z" : null,
		takenOverBy: managedBy === "nova" ? "owner-1" : null,
		goneColumnIds: [],
	});
	const entry = (
		id: typeof tableId,
		hq?: LookupHqOrigin,
	): LookupTableManifestEntry => ({
		id,
		name: "Facilities",
		tag: "facilities",
		columnCount: 2,
		rowCount: 3,
		dataBytes: 120,
		definitionRevision: revision("4"),
		rowsRevision: revision("4"),
		tableRevision: revision("4"),
		...(hq === undefined ? {} : { hq }),
	});

	describe("tableEditability", () => {
		const roles = {
			view: { canEdit: false, canDelete: false },
			edit: { canEdit: true, canDelete: false },
			delete: { canEdit: true, canDelete: true },
		} as const;
		const states = {
			plain: entry(tableId),
			"managed in CommCare HQ": entry(tableId, origin("commcare-hq")),
			"managed in Nova": entry(tableId, origin("nova")),
		} as const;
		const expected: Record<
			keyof typeof states,
			Record<keyof typeof roles, ReturnType<typeof tableEditability>>
		> = {
			plain: {
				view: { edit: false, changeSchema: false, deleteTable: false },
				edit: { edit: true, changeSchema: false, deleteTable: false },
				delete: { edit: true, changeSchema: true, deleteTable: true },
			},
			"managed in CommCare HQ": {
				view: { edit: false, changeSchema: false, deleteTable: false },
				edit: { edit: false, changeSchema: false, deleteTable: false },
				delete: { edit: false, changeSchema: false, deleteTable: true },
			},
			"managed in Nova": {
				view: { edit: false, changeSchema: false, deleteTable: false },
				edit: { edit: true, changeSchema: false, deleteTable: false },
				delete: { edit: true, changeSchema: true, deleteTable: true },
			},
		};
		for (const [state, table] of Object.entries(states)) {
			for (const [role, { canEdit, canDelete }] of Object.entries(roles)) {
				it(`a ${state} table, for a member who can ${role}`, () => {
					expect(tableEditability(table, canEdit, canDelete)).toEqual(
						expected[state as keyof typeof states][role as keyof typeof roles],
					);
				});
			}
		}
	});

	describe("freshestManifestEntry", () => {
		it("reads who manages a table from the newer of the pushed and the read manifest, comparing clocks as numbers", () => {
			const read = {
				projectId: "project-1",
				projectRevision: revision("9"),
				tables: [entry(tableId, origin("commcare-hq"))],
			};
			const pushed = {
				projectId: "project-1",
				projectRevision: revision("10"),
				tables: [entry(tableId, origin("nova"))],
			};
			expect(
				freshestManifestEntry([pushed, read], "project-1", tableId)?.hq
					?.managedBy,
			).toBe("nova");
			expect(
				freshestManifestEntry([read, pushed], "project-1", tableId)?.hq
					?.managedBy,
			).toBe("nova");
		});

		it("never consults another Project's manifest, and knows nothing before a manifest of this one", () => {
			const elsewhere = {
				projectId: "project-2",
				projectRevision: revision("50"),
				tables: [entry(tableId)],
			};
			const here = {
				projectId: "project-1",
				projectRevision: revision("3"),
				tables: [entry(tableId, origin("commcare-hq"))],
			};
			expect(
				freshestManifestEntry([elsewhere, here], "project-1", tableId)?.hq
					?.managedBy,
			).toBe("commcare-hq");
			expect(
				freshestManifestEntry(
					[elsewhere, null, undefined],
					"project-1",
					tableId,
				),
			).toBeUndefined();
			expect(freshestManifestEntry([here], undefined, tableId)).toBeUndefined();
		});

		it("answers nothing for a table the freshest manifest no longer holds, though an older one did", () => {
			const older = {
				projectId: "project-1",
				projectRevision: revision("3"),
				tables: [entry(tableId)],
			};
			const newer = {
				projectId: "project-1",
				projectRevision: revision("4"),
				tables: [entry(secondTableId)],
			};
			expect(
				freshestManifestEntry([older, newer], "project-1", tableId),
			).toBeUndefined();
		});
	});

	describe("readAgainAfterRefusal", () => {
		const reads = () => {
			const read: string[] = [];
			return {
				read,
				reload: async () => {
					read.push("table");
				},
				reloadManifest: async () => {
					read.push("manifest");
				},
			};
		};

		it("reads the table and the manifest again after a write CommCare HQ's management refused, so a stale tab stops offering edits", async () => {
			const tab = reads();
			await readAgainAfterRefusal(
				{ code: "managed_in_hq" },
				tab.reload,
				tab.reloadManifest,
			);
			expect(tab.read.sort()).toEqual(["manifest", "table"]);
		});

		it("reads only the table after a conflict, and nothing after any other refusal", async () => {
			const conflict = reads();
			await readAgainAfterRefusal(
				{ code: "conflict" },
				conflict.reload,
				conflict.reloadManifest,
			);
			expect(conflict.read).toEqual(["table"]);
			const other = reads();
			await readAgainAfterRefusal(
				{ code: "storage_limit" },
				other.reload,
				other.reloadManifest,
			);
			expect(other.read).toEqual([]);
		});
	});

	describe("managedTableBannerModel", () => {
		it("offers a refresh to a connected editor, invites one with no connection to connect, and names who can for a viewer", () => {
			const hq = origin("commcare-hq");
			expect(managedTableBannerModel(hq, true, true, false)).toEqual({
				kind: "managed-in-hq",
				refresh: "offered",
				manageInNova: "needs-admin",
			});
			expect(managedTableBannerModel(hq, false, true, false)).toEqual({
				kind: "managed-in-hq",
				refresh: "connect",
				manageInNova: "needs-admin",
			});
			expect(managedTableBannerModel(hq, false, false, false)).toEqual({
				kind: "managed-in-hq",
				refresh: "needs-editor",
				manageInNova: "needs-admin",
			});
		});

		it("offers Manage in Nova after the admin connects to the source", () => {
			expect(
				managedTableBannerModel(origin("commcare-hq"), false, true, true),
			).toEqual({
				kind: "managed-in-hq",
				refresh: "connect",
				manageInNova: "connect",
			});
			expect(
				managedTableBannerModel(origin("commcare-hq"), true, true, true),
			).toMatchObject({ manageInNova: "offered" });
		});

		it("offers the hand-back to a connected admin only, and names who can before asking anyone to connect", () => {
			const hq = origin("nova");
			expect(managedTableBannerModel(hq, true, true, true)).toEqual({
				kind: "managed-in-nova",
				handBack: "offered",
			});
			expect(managedTableBannerModel(hq, false, true, true)).toEqual({
				kind: "managed-in-nova",
				handBack: "connect",
			});
			expect(managedTableBannerModel(hq, false, true, false)).toEqual({
				kind: "managed-in-nova",
				handBack: "needs-admin",
			});
		});
	});

	describe("managedTableOutcomeLines", () => {
		const landed = (
			changed: "nothing" | "rows" | "definition" | "superseded",
			keptGoneColumns: {
				wireName: string;
				apps: { appId: string; appName: string; deleted: boolean }[];
			}[] = [],
		) =>
			({
				ok: true,
				table: entry(tableId, origin("commcare-hq")),
				receipt: {
					definitionRevision: revision("5"),
					rowsRevision: revision("5"),
					tableRevision: revision("5"),
					changed,
					addedColumns: [],
					removedColumns: [],
					keptGoneColumns: keptGoneColumns.map((column, index) => ({
						id: [nameColumnId, codeColumnId][index] ?? nameColumnId,
						...column,
					})),
				},
			}) as const;
		const app = { appId: "app-1", appName: "Facility visits", deleted: false };

		it("says what a refresh changed", () => {
			expect(
				managedTableOutcomeLines(landed("nothing"), "district-health"),
			).toEqual({ tone: "status", lines: [MANAGED_TABLE_ALREADY_MATCHES] });
			expect(
				managedTableOutcomeLines(landed("rows"), "district-health"),
			).toEqual({ tone: "status", lines: [MANAGED_TABLE_REFRESHED_ROWS] });
			expect(
				managedTableOutcomeLines(landed("definition"), "district-health"),
			).toEqual({ tone: "status", lines: [MANAGED_TABLE_REFRESHED_COLUMNS] });
			expect(
				managedTableOutcomeLines(landed("superseded"), "district-health"),
			).toEqual({ tone: "status", lines: [MANAGED_TABLE_REFRESHED_SINCE] });
		});

		it("names each column a refresh kept for the apps that read it, and none an app does not read", () => {
			expect(
				managedTableOutcomeLines(
					landed("definition", [
						{ wireName: "district", apps: [app] },
						{ wireName: "zone", apps: [] },
					]),
					"district-health",
				),
			).toEqual({
				tone: "status",
				lines: [
					MANAGED_TABLE_REFRESHED_COLUMNS,
					managedColumnKept("district", [app], "district-health"),
				],
			});
		});

		it("says nothing of a change with no receipt, and a refusal's own sentence", () => {
			expect(
				managedTableOutcomeLines(
					{ ok: true, receipt: null },
					"district-health",
				),
			).toEqual({ tone: "status", lines: [] });
			expect(
				managedTableOutcomeLines(
					{ ok: false, message: "CommCare HQ didn't answer just now." },
					"district-health",
				),
			).toEqual({
				tone: "alert",
				lines: ["CommCare HQ didn't answer just now."],
			});
		});
	});
});
