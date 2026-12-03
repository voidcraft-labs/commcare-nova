import type { Mutation } from "@/lib/doc/types";
import {
	type CaseListConfig,
	type SearchInputGroup,
	searchInputGroupsWithMembers,
	type Uuid,
} from "@/lib/domain";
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
	const sectionsByField = new Map(
		sections.flatMap((section) =>
			section.inputs.map((input) => [input, section.uuid] as const),
		),
	);
	const groupedOrder = sections.flatMap((section) => section.inputs);
	const keptWithoutHeading = config.searchInputs.filter(
		({ uuid, savedGroupKey }) =>
			savedGroupKey !== undefined && !sectionsByField.has(uuid),
	);
	const existing = searchInputGroupsWithMembers(config);
	const previousById = new Map(existing.map((group) => [group.uuid, group]));
	const retained = sections.filter((group) => previousById.has(group.uuid));
	const retainedIds = new Set(retained.map(({ uuid }) => uuid));
	const previouslyRetained = existing.filter(({ uuid }) =>
		retainedIds.has(uuid),
	);
	const keepPlacement =
		existing.some((group) => group.afterInput !== undefined) &&
		sections.every(
			(group) => previousById.has(group.uuid) || group.inputs.length === 0,
		) &&
		existing.every(
			(group) => retainedIds.has(group.uuid) || group.inputs.length === 0,
		) &&
		previouslyRetained.every((group, index) => {
			const section = retained[index];
			return (
				group.uuid === section.uuid &&
				group.inputs.length === section.inputs.length &&
				group.inputs.every(
					(input, position) => input.uuid === section.inputs[position],
				)
			);
		});
	let nextGrouped = 0;
	const unmatched = new Set(keptWithoutHeading.map(({ uuid }) => uuid));
	const order =
		sections.length && !keepPlacement
			? before.map((uuid) =>
					unmatched.has(uuid) ? uuid : (groupedOrder[nextGrouped++] ?? uuid),
				)
			: before;
	if (
		sections.length &&
		(groupedOrder.length !== sectionsByField.size ||
			sectionsByField.size + keptWithoutHeading.length !== before.length ||
			config.searchInputs.some(
				(input) =>
					input.savedGroupKey === undefined && !sectionsByField.has(input.uuid),
			))
	) {
		return { error: "Put every Search field under one heading." };
	}

	const searchGroupAssignments = config.searchInputs.flatMap((input) => {
		const group = sectionsByField.get(input.uuid);
		return input.group === group &&
			(sections.length > 0 || input.savedGroupKey === undefined)
			? []
			: [{ input: input.uuid, group: group ?? null }];
	});
	const mutations: Mutation[] = [
		{
			kind: "setCaseListMeta",
			uuid: moduleUuid,
			patch: {
				searchInputGroups: sections.length
					? sections.map(({ uuid, label, sharedLabelWith }, index) => {
							const previous = previousById.get(uuid);
							const following = sections.slice(index + 1);
							const nextRetained = following.find((section) =>
								previousById.has(section.uuid),
							);
							const firstMember = [sections[index], ...following].find(
								(section) => section.inputs.length > 0,
							)?.inputs[0];
							const firstMemberPosition =
								firstMember === undefined
									? order.length
									: order.indexOf(firstMember);
							const anchor = keepPlacement
								? previous !== undefined
									? previous.afterInput
									: nextRetained === undefined
										? (before.at(-1) ?? null)
										: (previousById.get(nextRetained.uuid)?.afterInput ?? null)
								: unmatched.size > 0
									? (order[firstMemberPosition - 1] ?? null)
									: undefined;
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
								...(sharedLabelWith === undefined &&
									previous?.savedGroupKey !== undefined && {
										savedGroupKey: previous.savedGroupKey,
									}),
								...(sharedLabelWith === undefined &&
									previous?.savedLabelKey !== undefined && {
										savedLabelKey: previous.savedLabelKey,
									}),
								...(sharedLabelWith === undefined &&
									previous?.validationCaptionInput !== undefined && {
										validationCaptionInput: previous.validationCaptionInput,
									}),
								...(anchor !== undefined && { afterInput: anchor }),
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
