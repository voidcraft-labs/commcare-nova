import { partAnswer } from "@/lib/domain/answers";
import type { SearchInputDecl } from "@/lib/domain/expression/context";
import type { Uuid } from "@/lib/domain/uuid";

/** The same answer declarations serve every check on the menu. A read
 * resolves the first wire name within its supplier. The writer needs the
 * current authored name by identity and must still refuse a matching-only
 * answer, even if a caller provides explicit name bindings. */
export const searchAnswerNames = partAnswer(
	"Search answer wire names",
	(inputs: readonly SearchInputDecl[]) => {
		const suppliers = new Map<Uuid | undefined, Map<string, Uuid>>();
		const names = new Map<Uuid, string>();
		const matchingOnly = new Set<Uuid>();
		for (const input of inputs) {
			let fields = suppliers.get(input.supplier);
			if (!fields) {
				fields = new Map();
				suppliers.set(input.supplier, fields);
			}
			const key = input.wireName ?? input.name;
			if (!fields.has(key)) fields.set(key, input.uuid);
			names.set(input.uuid, input.name);
			if (input.matchingOnly) matchingOnly.add(input.uuid);
		}
		return { suppliers, names, matchingOnly };
	},
	{ heldWhileDeriving: true },
);
