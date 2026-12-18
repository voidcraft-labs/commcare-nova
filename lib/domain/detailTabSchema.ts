import { z } from "zod";
import {
	caseTypeNameSchema,
	conditionSchema,
	valueSchema,
} from "./expression/types";
import { type Uuid, uuidSchema } from "./uuid";

// The Details tab schema and its span arithmetic. `modules.ts` composes the
// case list schema from this file, so it imports nothing that reaches back to
// `modules.ts` at module load; the helpers that read a whole case list live in
// `detailTabs.ts`.

export const detailTabRowSourceSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("children"),
		caseType: caseTypeNameSchema,
		condition: conditionSchema.optional(),
	}),
	z.strictObject({
		kind: z.literal("records"),
		rows: valueSchema,
		includeChildrenOfType: caseTypeNameSchema.optional(),
	}),
]);
export type DetailTabRowSource = z.infer<typeof detailTabRowSourceSchema>;

/** A title belongs to its tab. The first visible detail field anchors its
 * section when unrelated columns are renamed, hidden or rearranged. */
export const detailTabSchema = z.strictObject({
	uuid: uuidSchema,
	title: z.string().trim().min(1),
	startColumnUuid: uuidSchema,
	displayCondition: conditionSchema.optional(),
	rowSource: detailTabRowSourceSchema.optional(),
	orderFields: z.array(uuidSchema).min(1).optional(),
});
export type DetailTab = z.infer<typeof detailTabSchema>;
/** A search-enabled menu requests these related children in its worker
 * result instance, even when its tab shows a separate explicit collection. */
export function detailTabSearchChildType(
	tab: Pick<DetailTab, "rowSource">,
): string | undefined {
	const source = tab.rowSource;
	return source?.kind === "children"
		? source.caseType
		: source?.includeChildrenOfType;
}

export const detailTabsSchema = z.array(detailTabSchema).min(1);

export interface DetailTabSpan {
	readonly tab: DetailTab;
	readonly start: number;
	readonly end: number;
}

/** Every shown column belongs to exactly one populated tab. Indices are
 * derived only over the columns that are actually emitted on Details. */
export function detailTabSpans(
	tabs: readonly DetailTab[],
	columns: readonly { readonly uuid: Uuid }[],
): DetailTabSpan[] | undefined {
	if (tabs.length === 0) return [];
	const positions = new Map(columns.map(({ uuid }, i) => [uuid, i]));
	const seen = new Set<Uuid>();
	const spans: DetailTabSpan[] = [];
	let end = columns.length;
	for (let i = tabs.length - 1; i >= 0; i--) {
		const tab = tabs[i];
		const start = positions.get(tab.startColumnUuid);
		if (seen.has(tab.uuid) || start === undefined || start >= end)
			return undefined;
		seen.add(tab.uuid);
		spans.push({ tab, start, end });
		end = start;
	}
	return end === 0 ? spans.reverse() : undefined;
}

type DetailTabIssue =
	| { kind: "partition" }
	| { kind: "order-fields"; tab: DetailTab };

/** The document schema and commit gate check the same layout. Every tab
 * owns a disjoint span. Scan that span in display order, including repeated
 * identities in a malformed candidate, and compare the entire sequence. */
export function detailTabIssues(
	tabs: readonly DetailTab[],
	order: readonly Uuid[],
	columns: readonly { uuid: Uuid; kind: string; visibleInDetail?: boolean }[],
): DetailTabIssue[] {
	const shown = new Set<Uuid>();
	const sortable = new Set<Uuid>();
	for (const column of columns) {
		if (column.visibleInDetail !== false) shown.add(column.uuid);
		if (column.kind === "plain" || column.kind === "calculated")
			sortable.add(column.uuid);
	}
	const fields = order
		.filter((uuid) => shown.has(uuid))
		.map((uuid) => ({ uuid }));
	const spans = detailTabSpans(tabs, fields);
	if (!spans) return [{ kind: "partition" }];
	const issues: DetailTabIssue[] = [];
	for (const { tab, start, end } of spans) {
		const keys = tab.orderFields;
		if (!keys) continue;
		const ordered = new Set(keys);
		const own = fields
			.slice(start, end)
			.filter(({ uuid }) => ordered.has(uuid));
		if (
			!tab.rowSource ||
			own.length !== keys.length ||
			own.some(({ uuid }, i) => uuid !== keys[i] || !sortable.has(uuid))
		)
			issues.push({ kind: "order-fields", tab });
	}
	return issues;
}
