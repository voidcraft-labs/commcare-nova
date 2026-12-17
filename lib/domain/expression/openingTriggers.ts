import type { Uuid } from "../uuid";

/** When does a calculation next replace its own starting answer?
 * Visit defaults in field order. A previously found trigger remains the
 * nearest one until we pass it, even through a chain of Hidden Values.
 * Only calculations triggered on both sides of a start need a search. */
export function nextOpeningTriggers(
	defaults: ReadonlyMap<Uuid, number>,
	first: ReadonlyMap<Uuid, number>,
	last: ReadonlyMap<Uuid, number>,
	reads: ReadonlyMap<Uuid, ReadonlySet<Uuid>>,
): ReadonlyMap<Uuid, number> {
	const results = new Map<Uuid, number>();
	const next = nearestOpeningTime(defaults, first, last, reads);
	for (const [target, start] of defaults) {
		const at = next(target, start);
		if (at !== undefined) results.set(target, at);
	}
	return results;
}

/** The first assignment after a given time reachable by at least one
 * edge. Follow inputs to find triggers, or readers to find captures.
 * An input's own assignment is separate from those it can reach. */
export function nearestOpeningTime<K>(
	defaults: ReadonlyMap<K, number>,
	first: ReadonlyMap<K, number>,
	last: ReadonlyMap<K, number>,
	reads: ReadonlyMap<K, ReadonlySet<K>>,
): (target: K, start: number) => number | undefined {
	// A single calculation can feed many starting answers. Its direct
	// events never change, even as queries cross their boundaries.
	const inputs = new Map<K, { events: number[]; branches: K[] }>();
	function inputsOf(field: K) {
		const cached = inputs.get(field);
		if (cached) return cached;
		const events: number[] = [];
		const branches: K[] = [];
		for (const source of reads.get(field) ?? []) {
			const own = defaults.get(source);
			if (own !== undefined) events.push(own);
			const end = last.get(source);
			if (end === undefined) continue;
			if (first.get(source) === end) events.push(end);
			else branches.push(source);
		}
		events.sort((a, b) => a - b);
		const result = { events, branches };
		inputs.set(field, result);
		return result;
	}
	const nearest = new Map<K, { after: number; at: number }>();
	function known(field: K, start: number) {
		const initial = first.get(field);
		if (initial !== undefined && initial > start)
			return { after: -Infinity, at: initial };
		const hit = nearest.get(field);
		return hit && hit.after <= start && hit.at > start ? hit : undefined;
	}

	return (target, start) => {
		if ((last.get(target) ?? -1) <= start) return undefined;
		const prior = known(target, start);
		if (prior !== undefined) return prior.at;

		// Collect only the part of the graph that straddles this time.
		const pending = new Set([target]);
		const readers = new Map<K, K[]>();
		const times: { field: K; at: number; after: number }[] = [];
		for (const field of pending) {
			const { events, branches } = inputsOf(field);
			let low = 0;
			let high = events.length;
			while (low < high) {
				const mid = Math.floor((low + high) / 2);
				if (events[mid] <= start) low = mid + 1;
				else high = mid;
			}
			let at = events[low] ?? Infinity;
			let after = events[low - 1] ?? -Infinity;
			const unknown: K[] = [];
			for (const source of branches) {
				const end = last.get(source);
				if (end === undefined) continue;
				if (end <= start) {
					after = Math.max(after, end);
					continue;
				}
				const next = known(source, start);
				if (next === undefined) unknown.push(source);
				else {
					at = Math.min(at, next.at);
					after = Math.max(after, next.after);
				}
			}
			if (at === start + 1 && unknown.length) {
				// No closer time is possible, but an unvisited input might
				// shorten the interval on the earlier side.
				times.push({ field, at, after: start });
				continue;
			}
			if (at !== Infinity || after !== -Infinity)
				times.push({ field, at, after });
			for (const source of unknown) {
				pending.add(source);
				const uses = readers.get(source) ?? [];
				uses.push(field);
				readers.set(source, uses);
			}
		}

		// Settle both ends of the interval on every branch. Captures can
		// be queried in field storage order, including in reverse. Each
		// return walk follows every edge at most once, even through cycles.
		function boundary(side: "after" | "at") {
			const values = new Map<K, number>();
			times.sort((a, b) => (side === "at" ? a.at - b.at : b.after - a.after));
			for (const seed of times) {
				if (!Number.isFinite(seed[side])) continue;
				const work = [seed.field];
				for (const current of work) {
					if (values.has(current)) continue;
					values.set(current, seed[side]);
					for (const reader of readers.get(current) ?? []) work.push(reader);
				}
			}
			return values;
		}
		const previous = boundary("after");
		const following = boundary("at");
		for (const [field, at] of following)
			nearest.set(field, { after: previous.get(field) ?? -Infinity, at });
		return following.get(target);
	};
}
