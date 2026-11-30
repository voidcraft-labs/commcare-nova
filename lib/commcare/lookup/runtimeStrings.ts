import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { validationError } from "../validator/errors";
import { hqFixtureElementText, hqWorkerRow } from "./hqFixtureText";
import { type LookupLexicalSlot, lookupLexicalSlots } from "./lexicalSlots";
import { lookupTableManagedInDomain } from "./xmlText";

/** JavaRosa stores fixture text and attributes with ExtUtil.writeString.
 * DataOutputStream.writeUTF allows an unsigned 16-bit modified UTF-8 length.
 * Supplementary characters take six bytes because Java encodes their two
 * UTF-16 code units separately. Formplayer's fixture SqlStorage uses the
 * same externalizer. */
export const MAX_LOOKUP_RUNTIME_STRING_BYTES = 65_535;

export function lookupRuntimeStringBytes(value: string): number {
	let bytes = 0;
	for (let i = 0; i < value.length; i++) {
		const unit = value.charCodeAt(i);
		bytes += unit !== 0 && unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
	}
	return bytes;
}

export function lookupRuntimeStringTooLong(value: string): boolean {
	return (
		value.length > MAX_LOOKUP_RUNTIME_STRING_BYTES / 3 &&
		(value.length > MAX_LOOKUP_RUNTIME_STRING_BYTES ||
			lookupRuntimeStringBytes(value) > MAX_LOOKUP_RUNTIME_STRING_BYTES)
	);
}

export function lookupRuntimeSlotTooLong(
	text: string,
	attribute: boolean,
	hqElement = false,
): boolean {
	return lookupRuntimeStringTooLong(
		attribute ? text : javaTrim(hqElement ? hqFixtureElementText(text) : text),
	);
}

/** Core trims element edges before storing them. Keep undecided trailing
 * padding only while it could still fit as interior text. */
export class LookupRuntimeSlot {
	private size = 0;
	private paddingBytes = 0;
	private padding = "";

	constructor(
		private readonly attribute: boolean,
		private readonly emit?: (text: string) => void,
	) {}

	append(text: string) {
		let start = 0;
		let end = text.length;
		if (!this.attribute) {
			if (!this.size)
				while (start < end && text.charCodeAt(start) <= 32) start++;
			while (end > start && text.charCodeAt(end - 1) <= 32) end--;
		}
		if (end > start) {
			const body = text.slice(start, end);
			this.size += this.paddingBytes + lookupRuntimeStringBytes(body);
			if (this.size > MAX_LOOKUP_RUNTIME_STRING_BYTES)
				throw new LookupRuntimeValueLimit();
			if (this.padding) this.emit?.(this.padding);
			this.emit?.(body);
			this.padding = "";
			this.paddingBytes = 0;
		}
		if (end < text.length) {
			const suffix = text.slice(end);
			this.paddingBytes += lookupRuntimeStringBytes(suffix);
			if (
				this.emit &&
				this.size + this.paddingBytes <= MAX_LOOKUP_RUNTIME_STRING_BYTES
			)
				this.padding += suffix;
		}
	}
}

export function firstOversizedLookupSlot(
	slots: readonly LookupLexicalSlot[],
	row: LookupFixtureRow,
) {
	return slots.find((slot) => {
		for (const text of slot.values(row))
			if (lookupRuntimeSlotTooLong(text, slot.target.memberId !== undefined))
				return true;
		return false;
	});
}

export function lookupRuntimeRowFindings(
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	hqDelivery = false,
) {
	const slots = [...lookupLexicalSlots(table)];
	for (const row of rows) {
		const slot = firstOversizedLookupSlot(
			slots,
			hqDelivery || table.hq?.managedBy === "commcare-hq"
				? hqWorkerRow(table, row)
				: row,
		);
		if (slot) return [lookupRuntimeValueFinding(table, slot.target)];
	}
	return [];
}

export const LOOKUP_RUNTIME_STRING_LIMIT_LINE =
	"CommCare cannot load a lookup value this long. You can shorten the value in Project data.";

export class LookupRuntimeValueLimit extends Error {
	readonly name = "LookupRuntimeValueLimit";

	constructor() {
		super(LOOKUP_RUNTIME_STRING_LIMIT_LINE);
	}
}

export function lookupRuntimeValueFinding(
	table: LookupTableDefinition,
	target?: Record<string, string>,
) {
	const managedInDomain = lookupTableManagedInDomain(table);
	return validationError(
		"LOOKUP_CELL_TEXT_UNREPRESENTABLE",
		"app",
		`“${table.name}” contains a lookup value too long for CommCare to load. ${
			managedInDomain
				? `You can shorten it in ${managedInDomain}, then refresh this table in Nova.`
				: "You can shorten the value in Project data."
		}`,
		{},
		{
			tableId: table.id,
			tableName: table.name,
			problem: "runtime-value-length",
			...target,
			...(managedInDomain !== undefined && { managedInDomain }),
		},
	);
}
