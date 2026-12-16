// lib/domain/structuredClone.ts
//
// A clone of a settled document is a new object nothing has frozen: a
// `BlueprintDocShape`, never a `BlueprintDoc` (`lib/domain/blueprint.ts`).
// So is a settled document assigned onto a new object (`Object.assign`),
// which is a spread by another name.
// Settle it with `settledCopyOf` (`lib/domain/settled.ts`) before anything
// derives a whole-app answer from it.
//
// This file holds types alone and nothing imports it: the project's type
// check reads it because `tsconfig.json` includes every `.ts` file. It is a
// module's global augmentation, which the compiler tries before the generic
// `structuredClone` of the standard library. The same declaration as a
// script `.d.ts` comes after that generic, so it never applies, and as a
// module `.d.ts` it stopped TypeScript 7.0.2 from reporting any error at all.

import type { BlueprintDoc, BlueprintDocShape } from "./blueprint";

declare global {
	function structuredClone(
		value: BlueprintDoc,
		options?: StructuredSerializeOptions,
	): BlueprintDocShape;
	interface ObjectConstructor {
		assign<T extends object>(
			target: T,
			source: BlueprintDoc,
		): T & BlueprintDocShape;
	}
}
