interface HashKey {
	name: string;
	hash: number;
}

interface Branch {
	key: HashKey;
	parent?: Branch;
	left?: Branch;
	right?: Branch;
	red: boolean;
}

interface Bucket {
	keys: HashKey[];
	root?: Branch;
}

function hashKey(name: string): HashKey {
	let hash = 0;
	for (let i = 0; i < name.length; i++)
		hash = Math.imul(31, hash) + name.charCodeAt(i);
	return { name, hash: hash ^ (hash >>> 16) };
}

/** The tree in a crowded OpenJDK HashMap bucket determines where it links
 * each new key in iteration order. Tree writes keep the balanced root first. */
function insertBranch(bucket: Bucket, key: HashKey, building: boolean) {
	if (!bucket.root) {
		bucket.root = { key, red: false };
		return;
	}
	let parent = bucket.root;
	for (;;) {
		const before =
			key.hash < parent.key.hash ||
			(key.hash === parent.key.hash && key.name < parent.key.name);
		const side = before ? "left" : "right";
		const next = parent[side];
		if (next) {
			parent = next;
			continue;
		}
		let node: Branch = { key, parent, red: true };
		parent[side] = node;
		if (!building)
			bucket.keys.splice(bucket.keys.indexOf(parent.key) + 1, 0, key);
		while (node.parent?.red && node.parent.parent) {
			let p = node.parent;
			const grand = node.parent.parent;
			const near = grand.left === p ? "left" : "right";
			const far = near === "left" ? "right" : "left";
			const uncle = grand[far];
			if (uncle?.red) {
				p.red = false;
				uncle.red = false;
				grand.red = true;
				node = grand;
			} else {
				if (node === p[far]) {
					rotate(bucket, p, far);
					const old = p;
					p = node;
					node = old;
				}
				p.red = false;
				grand.red = true;
				rotate(bucket, grand, near);
				break;
			}
		}
		bucket.root.red = false;
		return;
	}
}

function rotate(bucket: Bucket, node: Branch, side: "left" | "right") {
	const other = side === "left" ? "right" : "left";
	const pivot = node[side];
	if (!pivot) throw new Error("Missing hash-tree pivot.");
	node[side] = pivot[other];
	if (node[side]) node[side].parent = node;
	pivot.parent = node.parent;
	if (!node.parent) bucket.root = pivot;
	else if (node === node.parent.left) node.parent.left = pivot;
	else node.parent.right = pivot;
	pivot[other] = node;
	node.parent = pivot;
}

function moveRootFirst(bucket: Bucket) {
	if (!bucket.root) return;
	const at = bucket.keys.indexOf(bucket.root.key);
	if (at > 0) bucket.keys.unshift(...bucket.keys.splice(at, 1));
}

function treeify(bucket: Bucket) {
	bucket.root = undefined;
	for (const key of bucket.keys) insertBranch(bucket, key, true);
	moveRootFirst(bucket);
}

function resize(buckets: Bucket[]): Bucket[] {
	const next: Bucket[] = Array.from({ length: 2 * buckets.length }, () => ({
		keys: [],
	}));
	for (const [i, bucket] of buckets.entries()) {
		const low = next[i],
			high = next[i + buckets.length];
		for (const key of bucket.keys)
			(key.hash & buckets.length ? high : low).keys.push(key);
		if (!bucket.root) continue;
		for (const [part, other] of [
			[low, high],
			[high, low],
		]) {
			if (part.keys.length <= 6) continue;
			if (!other.keys.length) part.root = bucket.root;
			else treeify(part);
		}
	}
	return next;
}

/** Iteration of a new, default-sized OpenJDK HashSet<String> into which
 * distinct field names were inserted. Both passes of FixtureIndexSchema use
 * it. Resizing a collision bucket can change the chosen SQLite index even
 * for fewer than twelve fields. */
function hashBucketOrder(names: readonly string[]): string[] {
	let buckets: Bucket[] = Array.from({ length: 16 }, () => ({ keys: [] }));
	for (const [i, name] of names.entries()) {
		const key = hashKey(name);
		const bucket = buckets[key.hash & (buckets.length - 1)];
		if (bucket.root) {
			insertBranch(bucket, key, false);
			moveRootFirst(bucket);
		} else {
			bucket.keys.push(key);
			if (bucket.keys.length >= 9) {
				if (buckets.length < 64) buckets = resize(buckets);
				else treeify(bucket);
			}
		}
		if (i + 1 > buckets.length * 0.75) buckets = resize(buckets);
	}
	return buckets.flatMap((bucket) => bucket.keys.map((key) => key.name));
}

/** Formplayer's SqlStorage.iterate(false) selects the primary key alone.
 * SQLite scans the last-created covering index when the field indexes have
 * equal cost. Equal keys follow the primary key. */
export function coveringFixtureColumn(
	indexedFields: readonly string[],
): string | undefined {
	if (indexedFields.length < 2) return indexedFields[0];
	const schemaOrder = hashBucketOrder([...indexedFields].sort());
	const names = new Map(
		schemaOrder.map((name) => [`_0${name.replaceAll("-", () => "$$")}`, name]),
	);
	const creationOrder = hashBucketOrder([...names.keys()]);
	return names.get(creationOrder[creationOrder.length - 1]);
}

/** IndexedFixtureXmlParser rebuilds the table and writes each restore row in
 * turn. Its record IDs are dense, so Android's density threshold is met. */
export type FixtureIteration = "covering-index" | "dense-id-spans";
export function fixtureUsesIdSpans(
	strategy: FixtureIteration | undefined,
	count: number,
) {
	return strategy === "dense-id-spans" && count > 1000 && count < 100000;
}

export function orderedFixtureRows<T>(
	rows: readonly T[],
	text: (row: T) => string,
): T[] {
	const encoder = new TextEncoder();
	return rows
		.map((row) => ({ row, key: encoder.encode(text(row)) }))
		.sort((a, b) => {
			const length = Math.min(a.key.length, b.key.length);
			for (let i = 0; i < length; i++) {
				if (a.key[i] !== b.key[i]) return a.key[i] - b.key[i];
			}
			return a.key.length - b.key.length;
		})
		.map(({ row }) => row);
}
