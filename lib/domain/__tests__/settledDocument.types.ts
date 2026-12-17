// The compiler's half of "a `BlueprintDoc` is settled" (`lib/domain/blueprint.ts`).
//
// This file runs nothing: the project's type check compiles it. Each line
// marked `@ts-expect-error` hands a parameter that wants a `BlueprintDoc` a
// value something can still write, or a copy nobody froze, and the check
// fails if the compiler ever accepts one. The lines after them are the doors,
// which it must accept.

import type { Draft } from "immer";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import type {
	BlueprintDoc,
	BlueprintDocShape,
	PersistableDoc,
} from "@/lib/domain/blueprint";
import { produce } from "@/lib/domain/produce";
import { settledCopyOf, settledEditOf } from "@/lib/domain/settled";

declare const doc: BlueprintDoc;
declare const shape: BlueprintDocShape;
declare const draft: Draft<BlueprintDoc>;
declare const persisted: PersistableDoc;
declare function wantsSettled(doc: BlueprintDoc): void;
declare function wantsShape(doc: BlueprintDocShape): void;

export function refused(): void {
	// @ts-expect-error An object literal is no settled document.
	wantsSettled({ ...shape, fieldParent: {} } satisfies BlueprintDocShape);
	// @ts-expect-error A spread copies the keys and leaves the mark behind.
	wantsSettled({ ...doc });
	// @ts-expect-error A spread that changes a key is a new, open document.
	wantsSettled({ ...doc, appName: "Renamed" });
	// @ts-expect-error A draft can be written.
	wantsSettled(draft);
	// @ts-expect-error A clone is a new object nobody froze.
	wantsSettled(structuredClone(doc));
	// @ts-expect-error `Object.assign` onto a new object is a spread by another name.
	wantsSettled(Object.assign({}, doc));
	// @ts-expect-error `Omit` keeps keys, not the mark.
	wantsSettled(doc as Omit<BlueprintDoc, "publishedQuestions">);
	// @ts-expect-error `Readonly` keeps keys, not the mark.
	wantsSettled(doc as Readonly<BlueprintDoc>);
	// @ts-expect-error A persisted document has no derived state and no mark.
	wantsSettled(persisted);
	// @ts-expect-error A shape is no settled document until it is settled.
	wantsSettled(shape);
	wantsSettled(
		// @ts-expect-error A produce inside another recipe leaves what it writes open.
		produce(doc, (next) => {
			next.appName = "Renamed";
		}),
	);
}

export function accepted(): void {
	wantsSettled(doc);
	wantsSettled(
		settledEditOf(doc, (next) => {
			next.appName = "Renamed";
		}),
	);
	wantsSettled(settledCopyOf(shape));
	wantsSettled(settledCopyOf({ ...doc, appName: "Renamed" }));
	wantsSettled(buildDoc());
	wantsSettled(
		editDoc(buildDoc(), (next) => {
			next.appName = "Renamed";
		}),
	);
	// A settled document is a shape, and a persisted one.
	wantsShape(doc);
	wantsShape(draft);
	// What a produce over a settled document writes is a shape, settled or not.
	wantsShape(
		produce(doc, (next) => {
			next.appName = "Renamed";
		}),
	);
	// Every other call of the local produce types as Immer types it.
	wantsShape(
		produce(
			doc,
			(next) => {
				next.appName = "Renamed";
			},
			(patches, inverse) => void [patches, inverse],
		),
	);
	const rename = produce((next: Draft<BlueprintDocShape>) => {
		next.appName = "Renamed";
	});
	wantsShape(rename(shape));
	const counted: { readonly count: number } = produce({ count: 1 }, (next) => {
		next.count += 1;
	});
	void counted;
	const persistedFromSettled: PersistableDoc = doc;
	void persistedFromSettled;
}
