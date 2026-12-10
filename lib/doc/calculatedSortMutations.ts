import { deepEqual } from "@/lib/doc/deepEqual";
import { sequenceMovesTo } from "@/lib/doc/mutations/sequence";
import type { Mutation } from "@/lib/doc/types";
import type { CalculatedSort, Uuid } from "@/lib/domain";

/** The inactive name the reducer leaves when a patch changes only `label`. */
function inactiveLabelAfter(
	old: CalculatedSort,
	label: string | null | undefined,
): string | undefined {
	if (label === undefined) return old.inactiveLabel;
	if (label === null) return old.label ?? old.inactiveLabel;
	return undefined;
}

/**
 * Preserve independent edits to the order, worker name and formula.
 *
 * `exact` says `after` is the whole stored rule, as a document diff holds
 * it: its saved translations and its inactive name are written as they
 * stand. An editor's `after` leaves both to the reducer, which keeps a
 * cleared name as the inactive one.
 */
export function calculatedSortMutations(
	moduleUuid: Uuid,
	before: readonly CalculatedSort[],
	after: readonly CalculatedSort[],
	exact = false,
): Mutation[] {
	const kept = new Set(after.map((rule) => rule.uuid));
	const previous = new Map(before.map((rule) => [rule.uuid, rule]));
	const changes: Mutation[] = before
		.filter((rule) => !kept.has(rule.uuid))
		.map((rule) => ({
			kind: "removeCalculatedSort",
			moduleUuid,
			uuid: rule.uuid,
		}));
	for (const rule of after) {
		const old = previous.get(rule.uuid);
		if (!old) {
			changes.push({ kind: "addCalculatedSort", moduleUuid, sort: rule });
			continue;
		}
		const patch: Extract<Mutation, { kind: "updateCalculatedSort" }>["patch"] =
			{
				...(!deepEqual(old.expression, rule.expression) && {
					expression: rule.expression,
				}),
				...(old.direction !== rule.direction && { direction: rule.direction }),
				...(old.priority !== rule.priority && { priority: rule.priority }),
				...(old.comparator !== rule.comparator && {
					comparator: rule.comparator ?? null,
				}),
				...(old.blanks !== rule.blanks && { blanks: rule.blanks ?? null }),
				...(old.label !== rule.label && { label: rule.label ?? null }),
				...(exact &&
					inactiveLabelAfter(
						old,
						old.label !== rule.label ? (rule.label ?? null) : undefined,
					) !== rule.inactiveLabel && {
						inactiveLabel: rule.inactiveLabel ?? null,
					}),
				...(exact &&
					!deepEqual(old.savedLabelTexts, rule.savedLabelTexts) && {
						savedLabelTexts: rule.savedLabelTexts ?? null,
					}),
			};
		if (Object.keys(patch).length)
			changes.push({
				kind: "updateCalculatedSort",
				moduleUuid,
				uuid: rule.uuid,
				patch,
			});
	}
	const next = after.map((rule) => rule.uuid);
	const current = [
		...before.filter((rule) => kept.has(rule.uuid)),
		...after.filter((rule) => !previous.has(rule.uuid)),
	].map((rule) => rule.uuid);
	for (const move of sequenceMovesTo(current, next))
		changes.push({
			kind: "updateCalculatedSort",
			moduleUuid,
			uuid: move.uuid,
			after: move.after,
			patch: {},
		});
	return changes;
}
