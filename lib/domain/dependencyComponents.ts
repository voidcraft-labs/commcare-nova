/** One iterative Tarjan walk. The first occurrence of each component
 * follows all the other components it depends on. Nodes in a cycle refer
 * to one shared array, including nodes seen only as sources. */
interface PartVisit<Key> {
	readonly entry: Key;
	readonly sources: readonly Key[];
	next: number;
}

export function dependencyComponents<Key extends string>(
	incoming: ReadonlyMap<Key, readonly Key[]>,
): ReadonlyMap<Key, readonly Key[]> {
	const partOf = new Map<Key, Key[]>();
	const order = new Map<Key, number>();
	const low = new Map<Key, number>();
	const open: Key[] = [];
	const onOpen = new Set<Key>();
	const visits: PartVisit<Key>[] = [];
	const visit = (entry: Key) => {
		low.set(entry, order.size);
		order.set(entry, order.size);
		open.push(entry);
		onOpen.add(entry);
		visits.push({ entry, sources: incoming.get(entry) ?? [], next: 0 });
	};
	const lower = (entry: Key, to: number) => {
		if (to < (low.get(entry) ?? to)) low.set(entry, to);
	};
	for (const start of incoming.keys()) {
		if (order.has(start)) continue;
		visit(start);
		while (visits.length) {
			const top = visits[visits.length - 1];
			if (top.next < top.sources.length) {
				const source = top.sources[top.next++];
				const seen = order.get(source);
				if (seen === undefined) visit(source);
				else if (onOpen.has(source)) lower(top.entry, seen);
				continue;
			}
			visits.pop();
			const reached = low.get(top.entry) ?? 0;
			if (visits.length) lower(visits[visits.length - 1].entry, reached);
			if (reached !== order.get(top.entry)) continue;
			const members: Key[] = [];
			for (let member = open.pop(); member !== undefined; ) {
				onOpen.delete(member);
				members.push(member);
				partOf.set(member, members);
				member = member === top.entry ? undefined : open.pop();
			}
		}
	}
	return partOf;
}
