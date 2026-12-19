import { MAX_LIST_REPLAYS } from "@/lib/domain/expression/vocabulary/replayLimit";
import type { EvalContext, XPathFallbackReads } from "./types";
import type { ObserveVolatile } from "./volatileValues";

export class XPathReplayLimitError extends Error {}

/** Only actual reads count, separately for each printed call and predicate
 * candidate. A skipped branch, a different row or a new check costs nothing
 * against this call's allowance. */
export function fallbackReads(
	limit: () => Error = () => new XPathReplayLimitError(),
): XPathFallbackReads {
	let visits: Map<string, number> | undefined;
	return {
		observations: 0,
		caseVersion: 0,
		observe(offset, path) {
			visits ??= new Map();
			const key = `${offset}:${path}`;
			const count = visits.get(key) ?? 0;
			if (count >= 2 ** MAX_LIST_REPLAYS) throw limit();
			visits.set(key, count + 1);
			this.observations++;
		},
	};
}

export function fallbackScope(ctx: EvalContext): EvalContext {
	if (ctx.fallback || !(ctx.result || ctx.searchScreen)) return ctx;
	return { ...ctx, fallback: ctx.result ?? fallbackReads() };
}

export function observeFallback(
	ctx: EvalContext,
	offset: number,
): ObserveVolatile | undefined {
	const { fallback, observeVolatile } = ctx;
	if (!fallback) return observeVolatile;
	return (name, values, read) => {
		fallback.observe(offset, ctx.contextNode?.path ?? ctx.contextPath);
		return observeVolatile?.(name, values, read) ?? read();
	};
}
