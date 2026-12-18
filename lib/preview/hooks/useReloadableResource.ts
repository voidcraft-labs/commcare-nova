// lib/preview/hooks/useReloadableResource.ts
//
// A reloadable server-data resource: a fetch derived from `deps`, with
// stale-while-revalidate and an awaitable manual `reload`. One async load
// drives BOTH the dep-change effect and `reload`, and a monotonic request
// token gives last-write-wins — so a reload racing the dep effect (or an
// unmount) can never commit a stale settle, and because `reload` IS that
// promise, callers can await it to learn when the fresh data is on screen,
// not merely when the fetch returned.
//
// The case-data hooks (`useCases`, `useCaseCount`, and `useCaseData`) share
// this one primitive rather than each hand-rolling the same concurrency
// machinery — duplicated last-write-wins logic is the kind that silently
// diverges when only one copy gets a fix.

"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const PAUSED = Symbol("paused");

/** A sync readiness decision: either a not-ready state to show without
 *  fetching, or the fetch thunk to run. Returning the thunk from a guarded
 *  branch lets the caller narrow ids INSIDE `prepare`, so the fetch stays
 *  type-safe without assertions. */
export type Prepared<T> = { notReady: T } | { fetch: () => Promise<T> };

export function useReloadableResource<T extends { kind: string }>(opts: {
	/** Sync per-run readiness check — `{ notReady }` short-circuits the fetch
	 *  (e.g. `idle` when ids are missing, `paused` when config is invalid);
	 *  `{ fetch }` runs the load. */
	readonly prepare: () => Prepared<T>;
	/** Shown on the first load, before any settled data exists. */
	readonly loading: T;
	/** Maps a thrown wire error (HTTP 500, network, RSC serialization at the
	 *  boundary) to a committed state — otherwise the resource sticks on
	 *  `loading` forever. */
	readonly toError: (err: unknown) => T;
	/** Keep this prior state on screen during a revalidation
	 *  (stale-while-revalidate); anything else falls back to `loading`. */
	readonly keepStale: (prev: T) => boolean;
	/** Retire any in-flight load and keep the current state without reading
	 * again until resumed. The caller still checks the state's identity. */
	readonly paused?: boolean;
	/** Stable identity for the inputs that should re-fire the load. Callers
	 * derive one token with a fixed-arity `useMemo`; the resource's own effect
	 * therefore always has the same dependency shape even while optional query
	 * configuration hydrates. */
	readonly reloadToken: unknown;
}): { state: T; fetching: boolean; reload: () => Promise<void> } {
	const [state, setState] = useState<T>(() => {
		const prep = opts.prepare();
		return "notReady" in prep ? prep.notReady : opts.loading;
	});
	const [fetching, setFetching] = useState(false);
	const requestId = useRef(0);
	/* Latest options read through a ref so the stable `load` always runs the
	 * current closures without making every render re-fire the effect. */
	const latest = useRef(opts);
	latest.current = opts;

	const load = useCallback(async (): Promise<void> => {
		const o = latest.current;
		if (o.paused) {
			setFetching(false);
			return;
		}
		const prep = o.prepare();
		if ("notReady" in prep) {
			setState(prep.notReady);
			setFetching(false);
			return;
		}
		requestId.current += 1;
		const id = requestId.current;
		setState((prev) => (o.keepStale(prev) ? prev : o.loading));
		setFetching(true);
		let next: T;
		try {
			next = await prep.fetch();
		} catch (err: unknown) {
			next = o.toError(err);
		}
		if (id !== requestId.current) return; // a newer load / unmount superseded us
		setState(next);
		setFetching(false);
	}, []);

	// The caller's complete trigger set is represented by ONE stable token.
	// `load` is stable and reads current inputs through the latest ref.
	const reloadToken = opts.paused ? PAUSED : opts.reloadToken;
	useEffect(() => {
		void reloadToken;
		void load();
		// Invalidate any in-flight load on unmount / dep change so its settle is
		// dropped rather than committed to a gone or superseded view.
		return () => {
			requestId.current += 1;
		};
	}, [load, reloadToken]);

	return { state, fetching, reload: load };
}
