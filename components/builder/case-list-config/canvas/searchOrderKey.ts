// components/builder/case-list-config/canvas/searchOrderKey.ts
//
// What a typed "Saved index key" in an order may hold. The order term's
// schema (`lib/domain/modules.ts`, `validOrderProperty`) refuses a key with a
// colon or a comma (the order text separates its parts with them) and a key
// starting with a sign (HQ reads it as the direction). A blank key is held
// when CommCare HQ saved one, but typing one orders by nothing, so the field
// asks for a key instead. The commit gate still decides whether a typed key
// names a property the order list offers.

/** Why `key` cannot be saved as a typed index key, or `undefined`. */
export function typedIndexKeyProblem(key: string): string | undefined {
	if (key === "")
		return "An index key can't be blank. Type the key the project space's search index holds the value under.";
	if (/[:,]/.test(key))
		return "An index key can't hold a colon or a comma, because the search order uses them to separate its parts.";
	if (/^[+-]/.test(key))
		return "An index key can't start with + or -. Choose the direction from the menu beside it.";
	return undefined;
}
