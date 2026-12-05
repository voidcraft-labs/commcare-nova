/** Direct projection of operation repeat/identity read rules onto ordered
 * picker entries. This suite checks the editor boundary; whole-document
 * admission is covered by caseOperationValidByConstruction.test.ts. */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { formFieldEntriesFor } from "@/lib/doc/formFieldEntries";
import type { FormFieldEntry } from "@/lib/doc/hooks/useFormFieldEntries";
import type { BlueprintDoc } from "@/lib/doc/types";
import type { TargetedCaseOperation } from "@/lib/domain";
import { formField, literal, term } from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import {
	identityKeyFieldDecls,
	operationFormFieldDecls,
	operationReadsOutsideRepeat,
	referencedFieldUuids,
	repeatFieldDecls,
} from "../formFieldScope";

const ROOT_TEXT = testUuid("11111111-1111-4111-8111-111111111111");
const ROOT_HIDDEN = testUuid("22222222-2222-4222-8222-222222222222");
const ROOT_MULTI = testUuid("33333333-3333-4333-8333-333333333333");
const BEDS = testUuid("44444444-4444-4444-8444-444444444444");
const BED_COUNT = testUuid("55555555-5555-4555-8555-555555555555");
const WARDS = testUuid("66666666-6666-4666-8666-666666666666");
const WARD_NAME = testUuid("77777777-7777-4777-8777-777777777777");

const ROOT_INT = testUuid("99999999-9999-4999-8999-999999999999");
const ROOT_DECIMAL = testUuid("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

const ENTRIES: readonly FormFieldEntry[] = [
	{
		uuid: ROOT_TEXT,
		id: "client_name",
		label: "Client name",
		kind: "text",
		dataType: "text",
		repeat: undefined,
	},
	{
		uuid: ROOT_HIDDEN,
		id: "computed_key",
		label: "computed_key",
		kind: "hidden",
		dataType: undefined,
		repeat: undefined,
	},
	{
		uuid: ROOT_MULTI,
		id: "symptoms",
		label: "Symptoms",
		kind: "multi_select",
		dataType: "multi_select",
		repeat: undefined,
	},
	{
		uuid: BEDS,
		id: "beds",
		label: "Beds",
		kind: "repeat",
		dataType: undefined,
		repeat: BEDS,
	},
	{
		uuid: BED_COUNT,
		id: "bed_count",
		label: "Bed count",
		kind: "int",
		dataType: "int",
		repeat: BEDS,
	},
	{
		uuid: WARDS,
		id: "wards",
		label: "Wards",
		kind: "repeat",
		dataType: undefined,
		repeat: WARDS,
	},
	{
		uuid: WARD_NAME,
		id: "ward_name",
		label: "Ward name",
		kind: "text",
		dataType: "text",
		repeat: WARDS,
	},
];

const uuids = (decls: readonly { uuid: string }[]) =>
	decls.map((decl) => decl.uuid);

describe("which answers an operation may read", () => {
	it("a singular change reads only answers outside every repeat", () => {
		expect(uuids(operationFormFieldDecls(ENTRIES, undefined))).toEqual([
			ROOT_TEXT,
			ROOT_HIDDEN,
			ROOT_MULTI,
		]);
	});

	it("a repeated change adds its OWN repeat's answers, not a sibling's", () => {
		expect(uuids(operationFormFieldDecls(ENTRIES, BEDS))).toEqual([
			ROOT_TEXT,
			ROOT_HIDDEN,
			ROOT_MULTI,
			BED_COUNT,
		]);
		expect(uuids(operationFormFieldDecls(ENTRIES, WARDS))).not.toContain(
			BED_COUNT,
		);
	});

	it("never offers a container as an answer", () => {
		const offered = uuids(operationFormFieldDecls(ENTRIES, BEDS));
		expect(offered).not.toContain(BEDS);
		expect(offered).not.toContain(WARDS);
	});

	it("keeps a hidden answer, which holds a value without declaring a type", () => {
		expect(uuids(operationFormFieldDecls(ENTRIES, undefined))).toContain(
			ROOT_HIDDEN,
		);
	});
});

describe("which answers can key an authored create", () => {
	it("uses the answer text of plain, hidden and several-choice questions", () => {
		expect(uuids(identityKeyFieldDecls(ENTRIES, undefined))).toEqual([
			ROOT_TEXT,
			ROOT_HIDDEN,
			ROOT_MULTI,
		]);
	});

	it("offers shared root scalar keys alongside its own row's key", () => {
		const numericEntries: readonly FormFieldEntry[] = [
			...ENTRIES,
			{
				uuid: ROOT_INT,
				id: "reference",
				label: "Reference",
				kind: "int",
				dataType: "int",
				repeat: undefined,
			},
			{
				uuid: ROOT_DECIMAL,
				id: "weight",
				label: "Weight",
				kind: "decimal",
				dataType: "decimal",
				repeat: undefined,
			},
		];
		expect(identityKeyFieldDecls(numericEntries, WARDS)).toMatchObject([
			{ uuid: ROOT_TEXT, shareKeyAcrossRows: true },
			{ uuid: ROOT_HIDDEN, shareKeyAcrossRows: true },
			{ uuid: ROOT_MULTI, shareKeyAcrossRows: true },
			{ uuid: WARD_NAME },
			{ uuid: ROOT_INT, shareKeyAcrossRows: true },
			{ uuid: ROOT_DECIMAL, shareKeyAcrossRows: true },
		]);
		expect(uuids(identityKeyFieldDecls(numericEntries, BEDS))).toEqual([
			ROOT_TEXT,
			ROOT_HIDDEN,
			ROOT_MULTI,
			BED_COUNT,
			ROOT_INT,
			ROOT_DECIMAL,
		]);
		expect(uuids(identityKeyFieldDecls(numericEntries, undefined))).toEqual([
			ROOT_TEXT,
			ROOT_HIDDEN,
			ROOT_MULTI,
			ROOT_INT,
			ROOT_DECIMAL,
		]);
	});

	it("shares an enclosing row's key while continuing to offer its own row's answers", () => {
		const nested = ENTRIES.map((entry) =>
			entry.uuid === WARDS ? { ...entry, repeatAncestors: [BEDS] } : entry,
		);
		expect(identityKeyFieldDecls(nested, WARDS)).toMatchObject([
			{ uuid: ROOT_TEXT, shareKeyAcrossRows: true },
			{ uuid: ROOT_HIDDEN, shareKeyAcrossRows: true },
			{ uuid: ROOT_MULTI, shareKeyAcrossRows: true },
			{ uuid: BED_COUNT, shareKeyAcrossRows: true },
			{ uuid: WARD_NAME },
		]);
	});
});

describe("changing multiplicity", () => {
	const operation: TargetedCaseOperation = {
		uuid: testUuid("88888888-8888-4888-8888-888888888888"),
		id: "create_bed",
		action: "create",
		caseType: "bed",
		target: { kind: "new" },
		name: term(literal("Bed")),
		forEach: { repeat: BEDS },
		writes: [{ property: "count", value: term(formField(BED_COUNT)) }],
	};

	it("reports reads that the destination scope could not reach", () => {
		expect(operationReadsOutsideRepeat(ENTRIES, operation, undefined)).toBe(
			true,
		);
		expect(operationReadsOutsideRepeat(ENTRIES, operation, WARDS)).toBe(true);
		expect(operationReadsOutsideRepeat(ENTRIES, operation, BEDS)).toBe(false);
	});

	it("counts an identity key as a read, though it is not a field term", () => {
		const keyed: TargetedCaseOperation = {
			...operation,
			writes: undefined,
			target: { kind: "new", idFrom: BED_COUNT },
		};
		expect(referencedFieldUuids(keyed)).toEqual([BED_COUNT]);
		expect(operationReadsOutsideRepeat(ENTRIES, keyed, undefined)).toBe(true);
	});
});

describe("repeat choices", () => {
	it("lists every repeat in the form", () => {
		expect(uuids(repeatFieldDecls(ENTRIES))).toEqual([BEDS, WARDS]);
	});
});

describe("canonical picker order", () => {
	const FORM = testUuid("88888888-8888-4888-8888-888888888880");
	const ROOT_A = testUuid("88888888-8888-4888-8888-888888888881");
	const ROOT_B = testUuid("88888888-8888-4888-8888-888888888882");
	const REPEAT = testUuid("88888888-8888-4888-8888-888888888883");
	const CHILD_A = testUuid("88888888-8888-4888-8888-888888888884");
	const CHILD_B = testUuid("88888888-8888-4888-8888-888888888885");

	const fields: BlueprintDoc["fields"] = {
		[ROOT_A]: {
			uuid: ROOT_A,
			id: "root_a",
			label: proseText("Root A"),
			kind: "text",
		},
		[ROOT_B]: {
			uuid: ROOT_B,
			id: "root_b",
			label: proseText("Root B"),
			kind: "text",
		},
		[REPEAT]: {
			uuid: REPEAT,
			id: "visits",
			label: proseText("Visits"),
			kind: "repeat",
			repeat_mode: "user_controlled",
		},
		[CHILD_A]: {
			uuid: CHILD_A,
			id: "child_a",
			label: proseText("Child A"),
			kind: "text",
		},
		[CHILD_B]: {
			uuid: CHILD_B,
			id: "child_b",
			kind: "hidden",
		},
	};
	// The membership arrays ARE the order the author sees, at every level.
	const fieldOrder: BlueprintDoc["fieldOrder"] = {
		[FORM]: [ROOT_A, ROOT_B, REPEAT],
		[REPEAT]: [CHILD_B, CHILD_A],
	};

	it("orders answer, repeat, and identity-key choices at every hierarchy level", () => {
		const entries = formFieldEntriesFor(
			{ fields, fieldOrder, forms: { [FORM]: {} } },
			FORM,
		);

		expect(uuids(entries)).toEqual([ROOT_A, ROOT_B, REPEAT, CHILD_B, CHILD_A]);
		expect(uuids(operationFormFieldDecls(entries, undefined))).toEqual([
			ROOT_A,
			ROOT_B,
		]);
		expect(uuids(operationFormFieldDecls(entries, REPEAT))).toEqual([
			ROOT_A,
			ROOT_B,
			CHILD_B,
			CHILD_A,
		]);
		expect(uuids(identityKeyFieldDecls(entries, REPEAT))).toEqual([
			ROOT_A,
			ROOT_B,
			CHILD_B,
			CHILD_A,
		]);
		expect(uuids(repeatFieldDecls(entries))).toEqual([REPEAT]);
	});
});
