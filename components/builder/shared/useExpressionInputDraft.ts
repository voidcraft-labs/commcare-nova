"use client";

import { useEffect, useRef, useState } from "react";

/** Keep typing and local corrections in the input. On submission, show
 * the value the parent actually accepts. The whole expression may refuse
 * a well-formed literal and report why without changing that value. */
export function useExpressionInputDraft(value: string) {
	const inputRef = useRef<HTMLInputElement>(null);
	const [local, setLocal] = useState<{ text: string; invalid: boolean }>();
	const draft = local?.text ?? value;
	useEffect(() => {
		if (value !== draft && document.activeElement !== inputRef.current)
			setLocal(undefined);
	}, [value, draft]);

	return {
		inputRef,
		draft,
		showError: local?.invalid === true,
		edit: (text: string, invalid = false) => setLocal({ text, invalid }),
		finish: (invalid: boolean) =>
			setLocal(invalid ? { text: draft, invalid: true } : undefined),
	};
}
