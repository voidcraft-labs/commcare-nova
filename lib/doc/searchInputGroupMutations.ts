import type { Mutation } from "@/lib/doc/types";
import type { CaseListConfig, SearchInputGroup, Uuid } from "@/lib/domain";
import { sequenceMovesTo } from "./mutations/sequence";

export type SearchGroupLayout = Pick<SearchInputGroup, "uuid" | "label"> & {
	readonly inputs: readonly Uuid[];
	/** Omit to keep the current shared label, or pass null to separate it. */
	readonly sharedLabelWith?: Uuid | null;
};

/** Change headings, membership and field order together. */
export function planSearchInputGroups(
	moduleUuid: Uuid,
	config: CaseListConfig,
	sections: readonly SearchGroupLayout[],
): { mutations: Mutation[] } | { error: string } {
	const before = config.searchInputs.map((input) => input.uuid);
	if (sections.length && !before.length)
		return { error: "Add a Search field before adding headings." };
	const sectionsByField = new Map(
		sections.flatMap((section) =>
			section.inputs.map((input) => [input, section.uuid] as const),
		),
	);
	const groupedOrder = sections.flatMap((section) => section.inputs);
	const existing = config.searchInputGroups ?? [];
	const keepPlacement =
		existing.some((group) => group.afterInput !== undefined) &&
		existing.length === sections.length &&
		existing.every((group, index) => group.uuid === sections[index].uuid) &&
		config.searchInputs.every(
			(input) => sectionsByField.get(input.uuid) === input.group,
		);
	const order = sections.length && !keepPlacement ? groupedOrder : before;
	if (
		sections.length &&
		(groupedOrder.length !== before.length ||
			sectionsByField.size !== before.length ||
			before.some((id) => !sectionsByField.has(id)))
	) {
		return { error: "Put every Search field under one heading." };
	}

	const searchGroupAssignments = config.searchInputs.flatMap((input) => {
		const group = sectionsByField.get(input.uuid);
		return input.group === group
			? []
			: [{ input: input.uuid, group: group ?? null }];
	});
	const mutations: Mutation[] = [
		{
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: {
				searchInputGroups: sections.length
					? sections.map(({ uuid, label, sharedLabelWith }) => {
							const previous = config.searchInputGroups?.find(
								(group) => group.uuid === uuid,
							);
							const shared =
								sharedLabelWith === undefined
									? previous?.sharedLabelWith
									: (sharedLabelWith ?? undefined);
							return {
								uuid,
								label,
								...(shared !== undefined && { sharedLabelWith: shared }),
								...(shared === undefined &&
									previous?.sharedHeadingKey !== undefined && {
										sharedHeadingKey: previous.sharedHeadingKey,
									}),
								...(keepPlacement &&
									previous?.afterInput !== undefined && {
										afterInput: previous.afterInput,
									}),
								...(previous?.hint !== undefined && { hint: previous.hint }),
								...(previous?.hintFallbacks !== undefined && {
									hintFallbacks: previous.hintFallbacks,
								}),
								...(previous?.labelFallbacks !== undefined &&
									label === previous.label && {
										labelFallbacks: previous.labelFallbacks,
									}),
							};
						})
					: null,
				...(searchGroupAssignments.length > 0 && { searchGroupAssignments }),
			},
		},
	];
	for (const move of sequenceMovesTo(before, order))
		mutations.push({ kind: "moveSearchInput", moduleUuid, ...move });
	return { mutations };
}
