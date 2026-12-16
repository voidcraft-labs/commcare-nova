/**
 * Low-level store subscription hooks.
 *
 * These hooks are the ONLY place components can talk to the BlueprintDoc
 * store. Everything else in the codebase imports a named
 * domain hook from `lib/doc/hooks/**` and lets it handle the subscription
 * shape and memoization.
 *
 * A Biome `noRestrictedImports` lint rule enforces this boundary: imports
 * of `@/lib/doc/store` from `components/` or `app/` code fail the build.
 *
 * The document hooks subscribe to the document the store holds (`state.doc`),
 * never the state around it (`documentViewOf`): a selector is handed the
 * document alone, and a publication of the store's own flags (the undo
 * flags, a remote frame's bracket) wakes no document hook. The store's own
 * flags are read through `useBlueprintDocFlags`.
 *
 * The store instance comes from `BlueprintDocContext`. Calling any of
 * these hooks outside a `<BlueprintDocProvider>` throws.
 */

"use client";

import { useContext } from "react";
import { type StoreApi, useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useStoreWithEqualityFn } from "zustand/traditional";
import {
	BlueprintDocContext,
	type BlueprintDocStore,
} from "@/lib/doc/provider";
import type { BlueprintDoc } from "@/lib/domain";

/** Throw with a helpful message if the provider is missing. */
function useStoreInstance(): BlueprintDocStore {
	const store = useContext(BlueprintDocContext);
	if (!store) {
		throw new Error(
			"BlueprintDoc hooks require a <BlueprintDocProvider> ancestor",
		);
	}
	return store;
}

/** A store read as its document alone. */
type DocumentView = Pick<
	StoreApi<BlueprintDoc>,
	"getState" | "getInitialState" | "subscribe"
>;

const documentViews = new WeakMap<BlueprintDocStore, DocumentView>();

/**
 * The store as the document it holds: its state is `state.doc`, and it tells
 * a listener only of a publication that replaced the document. One view per
 * store, so a hook's selector reaches zustand as the caller wrote it and a
 * selector the caller keeps stable is run once per document, however often
 * its component renders.
 */
function documentViewOf(store: BlueprintDocStore): DocumentView {
	let view = documentViews.get(store);
	if (view === undefined) {
		view = {
			getState: () => store.getState().doc,
			getInitialState: () => store.getInitialState().doc,
			subscribe: (listener) =>
				store.subscribe((state, previous) => {
					if (state.doc !== previous.doc) listener(state.doc, previous.doc);
				}),
		};
		documentViews.set(store, view);
	}
	return view;
}

/**
 * Subscribe to a slice of the BlueprintDoc via a selector over the document.
 * Re-renders only when the selected value changes (reference equality via
 * `Object.is`).
 */
export function useBlueprintDoc<T>(selector: (doc: BlueprintDoc) => T): T {
	return useStore(documentViewOf(useStoreInstance()), selector);
}

/**
 * Subscribe with shallow equality — use when the selector returns a plain
 * object whose fields are primitives or stable references. Prevents
 * re-render on identity changes that don't affect any selected field.
 */
export function useBlueprintDocShallow<T>(
	selector: (doc: BlueprintDoc) => T,
): T {
	return useStore(documentViewOf(useStoreInstance()), useShallow(selector));
}

/**
 * Subscribe with a caller-supplied equality function. Use when the selector
 * returns a value whose default `Object.is` comparison would over-trigger
 * re-renders (e.g. an array that is structurally unchanged but allocated
 * anew because an ancestor map was rewritten by Immer).
 *
 * zustand's `useStore` hard-codes `Object.is`; this wrapper delegates to
 * `useStoreWithEqualityFn` (zustand/traditional) which threads a custom
 * comparator through the subscription.
 */
export function useBlueprintDocEq<T>(
	selector: (doc: BlueprintDoc) => T,
	equalityFn: (a: T, b: T) => boolean,
): T {
	return useStoreWithEqualityFn(
		documentViewOf(useStoreInstance()),
		selector,
		equalityFn,
	);
}

/** The store's own state beside the document: its undo flags. */
export interface BlueprintDocFlags {
	/** There is a step the author can take back. */
	readonly canUndo: boolean;
	/** A taken-back step can be made again. */
	readonly canRedo: boolean;
}

/**
 * Subscribe to one of the store's own flags (`BlueprintDocFlags`), which sit
 * beside the document rather than in it. Re-renders only when the selected
 * value changes.
 */
export function useBlueprintDocFlags<T>(
	selector: (flags: BlueprintDocFlags) => T,
): T {
	const store = useStoreInstance();
	return useStore(store, selector);
}

/**
 * Imperative access to the raw doc store API: read the document via
 * `storeApi.getState().doc`, and call actions via `storeApi.getState()`,
 * without subscribing to re-renders. Use in
 * effect-time snapshots, callback closures, test harness setup, and
 * non-React callers that need the store reference.
 */
export function useBlueprintDocApi(): BlueprintDocStore {
	return useStoreInstance();
}
