import "server-only";
import type { HqMobileLookupPrincipal } from "@/lib/commcare/hq/lookupAudience";
import type { TargetWorkerGroup } from "@/lib/commcare/hq/workerGroups";
import type { LookupRowId } from "@/lib/domain/lookupIds";
import type { StreamingLookupTable } from "@/lib/lookup/archiveRows";
import type { TargetLookupRowOwners } from "./destinationRowOwners";

type PlaceLink = { locationId: string; parentLocationId: string | null };

export function assignedChoiceAudience(
	workers: readonly HqMobileLookupPrincipal[],
	groups: readonly Pick<TargetWorkerGroup, "id" | "users">[],
	places?: readonly PlaceLink[],
) {
	const groupMembership = new Map<string, Set<string>>();
	for (const { id, users } of groups) {
		for (const worker of users) {
			const membership = groupMembership.get(worker) ?? new Set<string>();
			membership.add(id);
			groupMembership.set(worker, membership);
		}
	}
	const locationParents = new Map(
		places?.map(({ locationId, parentLocationId }) => [
			locationId,
			parentLocationId,
		]),
	);
	const result = [];
	for (const worker of workers) {
		const locations = new Set<string>();
		if (places) {
			let place = worker.primaryLocationId;
			while (place !== null) {
				const parent = locationParents.get(place);
				if (parent === undefined || locations.has(place)) return null;
				locations.add(place);
				place = parent;
			}
		}
		result.push({
			worker,
			groups: groupMembership.get(worker.userId) ?? new Set<string>(),
			locations,
		});
	}
	return result;
}

type MobileAudienceMember = NonNullable<
	ReturnType<typeof assignedChoiceAudience>
>[number];

export async function plannedAssignedChoiceRows(
	table: StreamingLookupTable,
	owners: ReadonlyMap<LookupRowId, TargetLookupRowOwners>,
	{ worker, groups, locations }: MobileAudienceMember,
) {
	const positions: number[] = [];
	let originalPosition = 0;
	for await (const { row } of table.reader.rows()) {
		originalPosition++;
		const assigned = owners.get(row.id);
		if (
			assigned &&
			(assigned.users.includes(worker.userId) ||
				assigned.groups.some((id) => groups.has(id)) ||
				assigned.locations.some((id) => locations.has(id)))
		)
			positions.push(originalPosition);
	}
	return {
		rowCount: positions.length,
		async *rows() {
			if (!positions.length) return;
			let position = 0;
			let selected = 0;
			for await (const item of table.reader.rows()) {
				if (++position !== positions[selected]) continue;
				yield item;
				selected++;
				if (selected === positions.length) return;
			}
		},
		async reopenRow(oneBasedPosition: number) {
			const position = positions[oneBasedPosition - 1];
			if (position === undefined)
				throw new Error("Missing the projected lookup row.");
			return table.reader.reopenRow(position);
		},
	};
}
