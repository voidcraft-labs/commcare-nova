"use client";

import { useCallback, useEffect, useState } from "react";
import type { Uuid } from "@/lib/domain";
import {
	type PreviewScreenRead,
	previewDataRefusalOf,
} from "../engine/dataRefusal";
import { useBuilderFormEngine } from "../engine/provider";
import { resendingWhenSuperseded } from "../engine/searchCsqlRuntime";
import type { SearchScreenXPath } from "../engine/searchExpressionEvaluation";
import type {
	SearchInputConstraintDeviceOptions,
	SearchOpeningCheck,
} from "../engine/searchInputConstraints";
import { toBoolean } from "../xpath/coerce";

/** An editable opening only checks that the manager could run. A linked
 * Search with no widgets can instead settle on its first field error. */
export type OpeningCheck<T> = (
	evaluate: SearchInputConstraintDeviceOptions["evaluateOnDevice"],
) => ReturnType<SearchOpeningCheck> | Promise<PreviewScreenRead<T>>;

/** A form can open a new Search manager without mounting a case list. */
export function useLinkedSearchOpening<T>(
	moduleUuid: Uuid | undefined,
	opening: PreviewScreenRead<T> | undefined,
	check: OpeningCheck<NoInfer<T>> | undefined,
) {
	const engine = useBuilderFormEngine();
	const evaluate = useCallback(
		async (xpath: SearchScreenXPath) => {
			if (moduleUuid === undefined) throw new Error("Search needs a menu.");
			return toBoolean(
				await engine.evaluateSearchScreenXPath(moduleUuid, xpath),
			);
		},
		[engine, moduleUuid],
	);
	return useSearchOpeningCheck(opening, check, evaluate);
}

/** The query manager opens before the first editable field and before
 * an automatic request. Retire the subscription when the opening changes,
 * leaving the shared Search worker available to the next screen. */
export function useSearchOpeningCheck<T>(
	opening: PreviewScreenRead<T> | undefined,
	check: OpeningCheck<NoInfer<T>> | undefined,
	evaluate: SearchInputConstraintDeviceOptions["evaluateOnDevice"] | undefined,
): PreviewScreenRead<T> | undefined {
	const [settled, setSettled] = useState<{
		opening: PreviewScreenRead<T>;
		result: PreviewScreenRead<T> | { kind: "failed"; error: unknown };
	}>();
	useEffect(() => {
		if (!opening || !check || !evaluate) return;
		const controller = new AbortController();
		const { signal } = controller;
		const run = resendingWhenSuperseded(evaluate, signal);
		check(async (xpath) => {
			signal.throwIfAborted();
			const result = await run(xpath);
			signal.throwIfAborted();
			return toBoolean(result);
		}).then(
			(result) => {
				if (!signal.aborted) setSettled({ opening, result: result ?? opening });
			},
			(error) => {
				if (signal.aborted) return;
				const refusal = previewDataRefusalOf(error);
				setSettled({
					opening,
					result: refusal
						? { kind: "refused", refusal }
						: { kind: "failed", error },
				});
			},
		);
		return () => controller.abort();
	}, [opening, check, evaluate]);
	if (!check || !evaluate) return opening;
	if (!settled || settled.opening !== opening) return;
	if (settled.result.kind === "failed") throw settled.result.error;
	return settled.result;
}
