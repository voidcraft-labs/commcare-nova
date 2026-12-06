type Answer = readonly [name: string, value: string];

type Entry = {
	readonly answer: Answer;
	readonly hash: number;
	parent?: Entry;
	left?: Entry;
	right?: Entry;
	red: boolean;
};

type Bucket = {
	readonly entries: Entry[];
	root?: Entry;
};

function stringHash(value: string): number {
	let hash = 0;
	for (let index = 0; index < value.length; index++)
		hash = (Math.imul(hash, 31) + value.charCodeAt(index)) | 0;
	return hash ^ (hash >>> 16);
}

function before(left: Entry, right: Entry): boolean {
	return left.hash === right.hash
		? left.answer[0] < right.answer[0]
		: left.hash < right.hash;
}

function rotate(bucket: Bucket, node: Entry, direction: "left" | "right") {
	const opposite = direction === "left" ? "right" : "left";
	const raised = node[opposite];
	if (raised === undefined)
		throw new Error("Search answer tree cannot rotate.");
	const middle = raised[direction];
	node[opposite] = middle;
	if (middle !== undefined) middle.parent = node;
	const parent = node.parent;
	raised.parent = parent;
	if (!parent) bucket.root = raised;
	else if (parent.left === node) parent.left = raised;
	else parent.right = raised;
	raised[direction] = node;
	node.parent = raised;
}

function balance(bucket: Bucket, added: Entry) {
	let entry = added;
	entry.red = true;
	while (entry.parent?.red) {
		const parent = entry.parent;
		const grandparent = parent.parent;
		if (!grandparent) break;
		const side = grandparent.left === parent ? "left" : "right";
		const other = side === "left" ? "right" : "left";
		const uncle = grandparent[other];
		if (uncle?.red) {
			parent.red = false;
			uncle.red = false;
			grandparent.red = true;
			entry = grandparent;
		} else {
			if (parent[other] === entry) {
				rotate(bucket, parent, side);
				entry = parent;
			}
			const pivot = entry.parent;
			if (!pivot) throw new Error("Search answer tree has no pivot.");
			pivot.red = false;
			grandparent.red = true;
			rotate(bucket, grandparent, other);
		}
	}
	if (bucket.root) bucket.root.red = false;
}

function insertIntoTree(bucket: Bucket, entry: Entry): Entry | undefined {
	if (!bucket.root) {
		bucket.root = entry;
		entry.red = false;
		return undefined;
	}
	let parent = bucket.root;
	for (;;) {
		const side = before(entry, parent) ? "left" : "right";
		const next = parent[side];
		if (!next) {
			parent[side] = entry;
			entry.parent = parent;
			balance(bucket, entry);
			return parent;
		}
		parent = next;
	}
}

function moveRootToFront(bucket: Bucket) {
	const { root, entries } = bucket;
	if (!root || root === entries[0]) return;
	entries.splice(entries.indexOf(root), 1);
	entries.unshift(root);
}

function rebuildTree(bucket: Bucket) {
	bucket.root = undefined;
	for (const entry of bucket.entries) {
		entry.parent = undefined;
		entry.left = undefined;
		entry.right = undefined;
		insertIntoTree(bucket, entry);
	}
	moveRootToFront(bucket);
}

function grow(
	buckets: readonly (Bucket | undefined)[],
): (Bucket | undefined)[] {
	const capacity = buckets.length;
	const result: (Bucket | undefined)[] = Array(capacity * 2);
	for (const [index, bucket] of buckets.entries()) {
		if (!bucket) continue;
		const low: Bucket = { entries: [] };
		const high: Bucket = { entries: [] };
		for (const entry of bucket.entries)
			(entry.hash & capacity ? high : low).entries.push(entry);
		for (const [destination, group] of [
			[index, low],
			[index + capacity, high],
		] as const) {
			if (!group.entries.length) continue;
			if (bucket.root && group.entries.length > 6) {
				if (group.entries.length === bucket.entries.length)
					group.root = bucket.root;
				else rebuildTree(group);
			}
			result[destination] = group;
		}
	}
	return result;
}

/**
 * Core inserts the supported, answered prompts in their authored order into
 * a default Java HashMap, then builds the instance in map iteration order.
 * XPath can read that physical order through positions and stable itemset
 * sorts. Colliding String keys can form a tree whose root comes first.
 */
export function orderSearchAnswers(
	answers: readonly Answer[],
): readonly Answer[] {
	if (answers.length < 2) return answers;
	let buckets: (Bucket | undefined)[] = Array(16);
	let size = 0;
	for (const answer of answers) {
		const entry: Entry = { answer, hash: stringHash(answer[0]), red: false };
		const index = entry.hash & (buckets.length - 1);
		buckets[index] ??= { entries: [] };
		const bucket = buckets[index];
		if (bucket.root) {
			const parent = insertIntoTree(bucket, entry);
			if (!parent) throw new Error("Search answer tree has no parent.");
			bucket.entries.splice(bucket.entries.indexOf(parent) + 1, 0, entry);
			moveRootToFront(bucket);
		} else {
			bucket.entries.push(entry);
			if (bucket.entries.length >= 9) {
				if (buckets.length < 64) buckets = grow(buckets);
				else rebuildTree(bucket);
			}
		}
		size++;
		if (size > buckets.length * 0.75) buckets = grow(buckets);
	}
	return buckets.flatMap(
		(bucket) => bucket?.entries.map(({ answer }) => answer) ?? [],
	);
}
