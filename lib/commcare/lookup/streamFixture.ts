import type { LookupFixtureRow } from "@/lib/lookup/types";
import { serializeXmlValue } from "../serializeXml";
import { xmlTextIssue } from "../xmlText";
import { hqWorkerRow, hqWorkerValueReader } from "./hqFixtureText";
import type { LookupTableWireNaming } from "./naming";
import {
	type FixtureAtom,
	type FixtureAttribute,
	type FixtureReadAtom,
	workerFixtureAtoms,
} from "./row";
import { LookupRuntimeSlot } from "./runtimeStrings";

/** The producer scopes every slot to this exact row, table, delivery and
 * generation. Undefined means the stored inline value is authoritative. */
export type FixtureAtomBytes = (
	atom: FixtureAtom,
) => AsyncIterable<Uint8Array> | undefined;

/** Materialize one device-readable slot after Core's element trimming.
 * Raw padding can be much larger than the modified-UTF storage limit. */
export async function readFixtureSlotText(
	atom: FixtureReadAtom,
	read?: FixtureAtomBytes,
) {
	const parts: string[] = [];
	const slot = new LookupRuntimeSlot(
		atom.slot === undefined ||
			atom.slot.kind === "attribute" ||
			atom.slot.kind === "property" ||
			atom.slot.kind === "source-property",
		(text) => parts.push(text),
	);
	const bytes =
		atom.slot === undefined
			? undefined
			: read?.({ slot: atom.slot, text: atom.text });
	if (!bytes) slot.append(atom.text);
	else {
		const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
		for await (const chunk of bytes)
			for (let i = 0; i < chunk.length; i += 16384)
				slot.append(
					decoder.decode(chunk.subarray(i, i + 16384), { stream: true }),
				);
		slot.append(decoder.decode());
	}
	return parts.join("");
}

function* escaped(text: string, attribute: boolean): Generator<Uint8Array> {
	for (let start = 0; start < text.length; ) {
		let end = Math.min(text.length, start + 4096);
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		const piece = text.slice(start, end);
		const unsupported = xmlTextIssue(piece);
		if (unsupported)
			throw new Error(
				`A value in this table contains the character ${unsupported}, which a device cannot read. You can replace that character and try again.`,
			);
		yield encoder.encode(serializeXmlValue(piece, attribute));
		start = end;
	}
}
const encoder = new TextEncoder();
async function* atomBytes(
	atom: FixtureReadAtom,
	attribute: boolean,
	read?: FixtureAtomBytes,
	checkRuntime = false,
) {
	const slot = checkRuntime ? new LookupRuntimeSlot(attribute) : undefined;
	function encode(part: string) {
		slot?.append(part);
		return escaped(part, attribute);
	}
	const bytes =
		atom.slot === undefined
			? undefined
			: read?.({ slot: atom.slot, text: atom.text });
	if (!bytes) {
		yield* encode(atom.text);
		return;
	}
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	for await (const chunk of bytes) {
		for (let offset = 0; offset < chunk.length; offset += 16384)
			yield* encode(
				decoder.decode(chunk.subarray(offset, offset + 16384), {
					stream: true,
				}),
			);
	}
	yield* encode(decoder.decode());
}
async function* tagAttributes(
	attributes: Iterable<FixtureAttribute>,
	read?: FixtureAtomBytes,
	checkRuntime = false,
) {
	for (const item of attributes) {
		yield encoder.encode(` ${item.name}="`);
		yield* atomBytes(item, true, read, checkRuntime);
		yield encoder.encode('"');
	}
}

/** Serialize one already-authorized worker row without buffering a value or
 * the row's output. The surrounding fixture supplies the worker binding. */
export async function* streamWorkerFixtureRow(
	table: LookupTableWireNaming,
	row: LookupFixtureRow,
	read?: FixtureAtomBytes,
	onCell?: () => void,
	checkRuntime = false,
): AsyncGenerator<Uint8Array> {
	if (table.hqManaged) {
		row = hqWorkerRow(table, row);
		read = hqWorkerValueReader(read);
	}
	const root = workerFixtureAtoms(table, row);
	yield encoder.encode(`<${root.name}`);
	yield* tagAttributes(root.attributes, read, checkRuntime);
	let hasChild = false;
	for (const child of root.children) {
		onCell?.();
		if (!hasChild) {
			yield encoder.encode(">");
			hasChild = true;
		}
		yield encoder.encode(`<${child.name}`);
		yield* tagAttributes(child.attributes, read, checkRuntime);
		let hasText = false;
		for await (const bytes of atomBytes(child, false, read, checkRuntime)) {
			if (!hasText) {
				yield encoder.encode(">");
				hasText = true;
			}
			yield bytes;
		}
		yield encoder.encode(hasText ? `</${child.name}>` : "/>");
	}
	yield encoder.encode(hasChild ? `</${root.name}>` : "/>");
}
