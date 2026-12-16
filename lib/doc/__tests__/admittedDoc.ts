import { freeze } from "immer";
import { expect } from "vitest";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupValidationContext,
} from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	blueprintDocSchema,
} from "@/lib/domain";
import { settledCopyOf } from "@/lib/domain/settled";

/** Check a reachable fixture without repairing, stripping, or replacing it. */
export function assertAdmittedDoc(
	doc: BlueprintDoc,
	lookupContext: LookupValidationContext = LOOKUP_CONTEXT_UNAVAILABLE,
): void {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	// Check a settled copy of the document data and its existing derived
	// parent map, so the check remembers no answer for the fixture itself and
	// a test that counts derivations of the fixture counts only its own.
	// Neither schema parsing nor this check repairs the document.
	const copy: BlueprintDocShape = structuredClone({
		...toPersistableDoc(doc),
		fieldParent: doc.fieldParent,
	});
	expect(
		evaluateCommit({
			nextDoc: settledCopyOf(freeze(copy, true)),
			lookupContext,
		}),
	).toEqual({ ok: true });
}
