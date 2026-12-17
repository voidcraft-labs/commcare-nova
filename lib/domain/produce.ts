// lib/domain/produce.ts
//
// Immer's `produce`, typed so it never hands out a settled document.
//
// Immer freezes what a `produce` writes only when no other recipe is running:
// a `produce` called while another recipe is on the stack returns its result
// open. So the result of a `produce` over a `BlueprintDoc` is settled at the
// outermost call and open inside a recipe, and nothing at the call site says
// which. This `produce` types that result as what it is wherever it runs, a
// `BlueprintDocShape`; every other call form and base keeps Immer's typing.
// `settled.ts::settledEditOf` is the door that edits a settled document and
// hands back a settled one.
//
// This module is the one production import of `produce` from "immer"
// (`lib/lint/immerProduce.grit`). At run time it is Immer's own function.

import { type Draft, produce as immerProduce, type PatchListener } from "immer";
import type { BlueprintDoc, BlueprintDocShape } from "./blueprint";

/** The normal producer over a settled document, whose result may be open. */
type DocumentProducer = <D = Draft<BlueprintDoc>>(
	base: BlueprintDoc,
	recipe: (draft: D) => void,
	listener?: PatchListener,
) => BlueprintDocShape;

/** Immer's `produce`. Over a `BlueprintDoc` its result is a
 * `BlueprintDocShape`, settled or not as Immer left it; every other call
 * types as Immer types it. */
export const produce: DocumentProducer & typeof immerProduce = immerProduce;
