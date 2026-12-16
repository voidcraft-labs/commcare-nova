import type { BlueprintDoc, BlueprintDocShape } from "@/lib/domain";

// This is the one place outside lib/domain/settled.ts where a document is
// given the settled type without being settled. The compiler keeps an open
// document away from a derivation that remembers answers, but a value can
// still get past it at run time: a client payload nobody hydrated, typed by
// its declared type, or a value that came through `any`. Each such derivation
// keeps a runtime check that refuses to remember an answer for a document
// something can still write. A test of that check hands its subject through
// here, so the subject is exactly the value the compiler cannot rule out, and
// watches the check refuse it.
//
// It is for nothing else. A test that wants a settled document makes one
// through a door: settledCopyOf, editDoc or buildDoc.

export function mistypedAsSettled(open: BlueprintDocShape): BlueprintDoc {
	return open as BlueprintDoc;
}
