/** One parent element's names: authored ones first, then each allocation. */
export class Namespace {
	private readonly taken: Set<string>;
	constructor(authored: Iterable<string>) {
		this.taken = new Set(authored);
	}
	/** The first free spelling of `base`, without taking it. */
	peek(base: string): string {
		let name = base;
		for (let n = 1; this.taken.has(name); n++) name = `${base}_${n}`;
		return name;
	}
	allocate(base: string): string {
		const name = this.peek(base);
		this.taken.add(name);
		return name;
	}
}

/** Whether a name is `base`, or `base` followed by `_` and a whole number from 1 with no
 *  leading zero, the suffix the allocator's `Namespace.peek` gives. */
export function isAllocatedName(name: string, base: string): boolean {
	if (name === base) return true;
	if (!name.startsWith(`${base}_`)) return false;
	const suffix = name.slice(base.length + 1);
	if (suffix.length === 0 || suffix[0] === "0") return false;
	for (const character of suffix)
		if (character < "0" || character > "9") return false;
	return true;
}
