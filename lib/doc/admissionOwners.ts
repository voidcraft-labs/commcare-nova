import type {
	Automation,
	AutomationSchedule,
	BlueprintDoc,
} from "@/lib/domain";

/** Bidirectional membership for a single admission pass. A move updates both
 * directions so deleting a former owner cannot retire the moved item. */
export class AdmissionOwners {
	private readonly owners = new Map<string, string>();
	private readonly children = new Map<string, Set<string>>();

	get(id: string) {
		return this.owners.get(id);
	}
	has(id: string) {
		return this.owners.has(id);
	}

	set(id: string, owner: string) {
		this.delete(id);
		this.owners.set(id, owner);
		let group = this.children.get(owner);
		if (!group) {
			group = new Set();
			this.children.set(owner, group);
		}
		group.add(id);
	}

	delete(id: string) {
		const owner = this.owners.get(id);
		if (owner === undefined) return;
		this.owners.delete(id);
		const group = this.children.get(owner);
		group?.delete(id);
		if (group?.size === 0) this.children.delete(owner);
	}

	members(owner: string): Iterable<string> {
		return this.children.get(owner) ?? [];
	}

	clearOwner(owner: string) {
		for (const id of this.members(owner)) this.owners.delete(id);
		this.children.delete(owner);
	}
}

function ids(items: readonly { uuid: string }[]) {
	return new Set<string>(items.map((item) => item.uuid));
}

/** Each automation owns a fixed set of collections determined by its kind
 * and schedule. Both passes track those same live collections. */
export class AutomationMembers {
	private readonly collections = new Map<string, Map<string, Set<string>>>();

	constructor(doc: BlueprintDoc) {
		for (const automation of Object.values(doc.automations ?? {}))
			this.add(automation);
	}

	add(automation: Automation) {
		const items = new Map<string, Set<string>>();
		this.collections.set(automation.uuid, items);
		items.set("criterion", ids(automation.criteria));
		items.set("setup-only-criterion", ids(automation.setupOnlyCriteria));
		if (automation.kind === "case-update")
			items.set("update", ids(automation.updates));
		else {
			items.set("recipient", ids(automation.recipients));
			items.set("user-data-filter", ids(automation.userDataFilters));
			this.schedule(automation.uuid, automation.schedule);
		}
	}

	schedule(uuid: string, schedule: AutomationSchedule) {
		const items = this.collections.get(uuid) ?? new Map<string, Set<string>>();
		items.delete("immediate-event");
		items.delete("timed-event");
		items.set(`${schedule.kind}-event`, ids(schedule.events));
		this.collections.set(uuid, items);
	}

	delete(uuid: string) {
		this.collections.delete(uuid);
	}
	get(uuid: string, collection: string) {
		return this.collections.get(uuid)?.get(collection);
	}
}
