import {
	type LookupPropertyRef,
	type LookupRead,
	readColumnId,
} from "@/lib/domain/lookupRead";
import { ownRecordValue } from "@/lib/domain/records";
import { lookupPhysicalDeclarations } from "@/lib/lookup/source";
import type {
	LookupColumn,
	LookupFixtureRow,
	LookupMember,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { w } from "../xpath/wire/builders";
import type { WireStep } from "../xpath/wire/tree";
import { lookupFixtureCellText } from "./cellText";
import type { LookupTableWireNaming } from "./naming";
import type { FixtureAtom, FixtureReadAtom } from "./row";

/** Core's TreeElementParser trims fixture element text and preserves attributes. */
export function deviceAtomText(atom: FixtureReadAtom): string {
	return atom.slot === undefined ||
		atom.slot.kind === "attribute" ||
		atom.slot.kind === "property" ||
		atom.slot.kind === "source-property"
		? atom.text
		: javaTrim(atom.text);
}

export interface ResolvedLookupRead {
	readonly label: string;
	readonly column?: LookupColumn;
	readonly member?: LookupMember;
	readonly declarationCount?: number;
}

/** Bind a reader only inside its owning table and column. */
export function resolveLookupRead(
	table: Pick<
		LookupTableDefinition,
		"columns" | "attributes" | "fixtureLayout" | "hq"
	>,
	read: LookupRead,
): ResolvedLookupRead | undefined {
	if (typeof read !== "string" && "attributeId" in read) {
		const member = table.attributes?.find(
			(attribute) => attribute.id === read.attributeId,
		);
		return member && { label: member.label, member };
	}
	const id = readColumnId(read);
	const column = table.columns.find((value) => value.id === id);
	if (!column) return undefined;
	const declarationCount = lookupPhysicalDeclarations(table).fields?.filter(
		({ name }) => name === column.wireName,
	).length;
	const resolved = {
		label: column.label,
		column,
		...(declarationCount && { declarationCount }),
	};
	if (typeof read === "string") return resolved;
	if (
		!column.repeated &&
		(typeof read.where?.propertyId === "string" ||
			typeof read.propertyId === "string")
	)
		return undefined;
	if (
		typeof read.where?.propertyId === "string" &&
		!column.properties?.some((p) => p.id === read.where?.propertyId)
	)
		return undefined;
	if (typeof read.propertyId === "object")
		return { ...resolved, label: read.propertyId.sourceName };
	if (read.propertyId !== undefined) {
		const member = column.properties?.find((p) => p.id === read.propertyId);
		return member && { ...resolved, label: member.label, member };
	}
	return resolved;
}

/** The field position is applied after its detail filter, before projecting
 * its optional attribute. A missing returned attribute is no node. */
export function* lookupReadCandidates(
	row: LookupFixtureRow,
	read: LookupRead,
	resolved: ResolvedLookupRead,
): Generator<{
	position: number;
	predicate?: FixtureReadAtom;
	output?: FixtureReadAtom;
}> {
	if (typeof read !== "string" && "attributeId" in read) {
		const text = row.attributes?.[read.attributeId];
		if (text !== undefined)
			yield {
				position: 0,
				output: {
					slot: { kind: "attribute", attributeId: read.attributeId },
					text,
				},
			};
		return;
	}
	const column = resolved.column;
	if (!column) throw new Error("The selected data column is unavailable.");
	const columnId = column.id;
	const items = row.occurrences?.[columnId];
	const copies = resolved.declarationCount ?? 1;
	if (!items) {
		if (typeof read === "string" || (!read.propertyId && !read.where)) {
			const output: FixtureAtom = {
				slot: { kind: "cell", columnId },
				text: lookupFixtureCellText(column.dataType, row.values[columnId]),
			};
			for (let position = 0; position < copies; position++)
				yield { position, output };
		}
		return;
	}
	for (let position = 0; position < items.length * copies; position++) {
		const index = position % items.length;
		const item = items[index];
		if (
			typeof read !== "string" &&
			read.positionBeforeFilter &&
			position + 1 !== read.occurrence
		)
			continue;
		const property = (ref: LookupPropertyRef): FixtureReadAtom | undefined => {
			const propertyId =
				typeof ref === "string"
					? ref
					: column.properties?.find(
							({ wireName }) => wireName === ref.sourceName,
						)?.id;
			if (propertyId !== undefined) {
				const text = item.properties[propertyId];
				return text === undefined
					? undefined
					: { slot: { kind: "property", columnId, index, propertyId }, text };
			}
			if (typeof ref === "string") return undefined;
			const text = ownRecordValue(item.restoredAttributes, ref.sourceName);
			return text === undefined
				? undefined
				: {
						text,
						slot: {
							kind: "source-property",
							sourceName: ref.sourceName,
							columnId: column.id,
							index,
						},
					};
		};
		const predicate =
			typeof read !== "string" && read.where
				? property(read.where.propertyId)
				: undefined;
		if (typeof read !== "string" && read.where && !predicate) continue;
		const output =
			typeof read !== "string" && read.propertyId
				? property(read.propertyId)
				: {
						slot: { kind: "occurrence" as const, columnId, index },
						text: item.text,
					};
		yield { position, predicate, output };
	}
}
export function lookupReadPosition(read: LookupRead) {
	return typeof read !== "string" && "columnId" in read
		? read.positionBeforeFilter
			? undefined
			: read.occurrence
		: undefined;
}
export function lookupReadFilter(read: LookupRead) {
	return typeof read !== "string" && "columnId" in read
		? read.where?.equals
		: undefined;
}
export function* lookupReadNodes(
	row: LookupFixtureRow,
	read: LookupRead,
	resolved: ResolvedLookupRead,
): Generator<FixtureReadAtom> {
	const wanted = lookupReadPosition(read);
	const equals = lookupReadFilter(read);
	let position = 0;
	for (const item of lookupReadCandidates(row, read, resolved)) {
		if (item.predicate && item.predicate.text !== equals) continue;
		position++;
		if ((wanted === undefined || wanted === position) && item.output)
			yield item.output;
		if (position === wanted) return;
	}
}
/** ItemSetUtils uses XPathConditional.evalReadable, whose FunctionUtils
 * scalar conversion rejects multiple nodes. A user can choose a position. */
export function lookupReadText(
	row: LookupFixtureRow,
	read: LookupRead,
	resolved: ResolvedLookupRead,
) {
	const values = lookupReadNodes(row, read, resolved);
	const first = values.next();
	if (first.done) return "";
	if (!values.next().done)
		throw new Error(
			`“${resolved.label}” matches several values in one row. You can choose a position or a detail that identifies one value.`,
		);
	return deviceAtomText(first.value);
}

function lookupPropertyWireName(
	table: Pick<LookupTableWireNaming, "memberNameFor">,
	columnId: NonNullable<ReturnType<typeof readColumnId>>,
	ref: LookupPropertyRef,
) {
	return typeof ref === "string"
		? table.memberNameFor(columnId, ref)
		: ref.sourceName;
}

export function lookupReadSteps(
	table: Pick<LookupTableWireNaming, "memberNameFor" | "wireNameFor">,
	read: LookupRead,
): readonly WireStep[] {
	if (typeof read === "string") return [w.step(table.wireNameFor(read))];
	if ("attributeId" in read)
		return [w.attr(table.memberNameFor(undefined, read.attributeId))];
	const predicates = [];
	if (read.where)
		predicates.push(
			w.eq(
				w.context([
					w.attr(
						lookupPropertyWireName(table, read.columnId, read.where.propertyId),
					),
				]),
				w.str(read.where.equals),
			),
		);
	if (read.occurrence !== undefined) {
		const position = w.num(read.occurrence);
		if (read.positionBeforeFilter) predicates.unshift(position);
		else predicates.push(position);
	}
	const steps = [w.step(table.wireNameFor(read.columnId), predicates)];
	if (read.propertyId !== undefined)
		steps.push(
			w.attr(lookupPropertyWireName(table, read.columnId, read.propertyId)),
		);
	return steps;
}
