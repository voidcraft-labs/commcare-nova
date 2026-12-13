import type { Expression } from "./expression";

/** Grouping a concatenation differently and adding empty text have no
 * effect on the ID. Keep other expressions intact, including substrings. */
function idParts(value: Expression) {
	const parts: Expression[] = [];
	const add = (part: Expression) => {
		if (part.kind === "concat") {
			for (const item of part.parts) add(item);
		} else if (
			part.kind !== "term" ||
			part.term.kind !== "literal" ||
			(part.term.value !== "" && part.term.value !== null)
		)
			parts.push(part);
	};
	add(value);
	return parts;
}

/** Follow only wrappers that preserve the whole ID for every input.
 * An ID reconstructed by coincidence cannot identify its supplier. */
export function copiedIdExpression(value: Expression): Expression | undefined {
	if (value.kind === "concat") {
		const parts = idParts(value);
		return parts.length === 1 ? copiedIdExpression(parts[0]) : undefined;
	}
	const operand = copiedIdOperand(value);
	return operand ? copiedIdExpression(operand) : value;
}

/** Core's XPathSubstrFunc uses UTF-16 offsets, including negative ends
 * counted from the right. Removing exactly the surrounding literal text
 * recovers the middle expression regardless of the length of its ID. */
function wrappedId(value: Expression) {
	const parts = idParts(value);
	let prefix = 0;
	let suffix = 0;
	let middle: Expression | undefined;
	for (const part of parts) {
		if (
			part.kind === "term" &&
			part.term.kind === "literal" &&
			typeof part.term.value === "string"
		) {
			if (middle) suffix += part.term.value.length;
			else prefix += part.term.value.length;
		} else if (middle) return;
		else middle = part;
	}
	return middle && { prefix, suffix, middle };
}

function substringBounds(value: Expression) {
	if (value.kind !== "call" || value.fn !== "substr") return;
	const [text, start, end] = value.args;
	if (
		!text ||
		start?.kind !== "term" ||
		start.term.kind !== "literal" ||
		typeof start.term.value !== "number" ||
		start.term.value < 0
	)
		return;
	if (!end) return { text, prefix: start.term.value, suffix: 0 };
	if (
		end.kind !== "term" ||
		end.term.kind !== "literal" ||
		typeof end.term.value !== "number" ||
		end.term.value >= 0
	)
		return;
	return { text, prefix: start.term.value, suffix: -end.term.value };
}

/** A session ID is already text. Core's string() keeps it unchanged,
 * as do calls that return one argument as evaluated. */
function copiedIdOperand(value: Expression) {
	if (value.kind !== "call") return;
	if (value.fn === "string") return value.args[0];
	if (value.fn === "substr") {
		const bounds = substringBounds(value);
		if (!bounds) return;
		if (!bounds.prefix && !bounds.suffix) return bounds.text;
		const inner = wrappedId(bounds.text);
		if (
			inner &&
			inner.prefix === bounds.prefix &&
			inner.suffix === bounds.suffix
		)
			return inner.middle;
		return;
	}
	// A function can pass a value through without always returning it.
	// In particular, coalesce can choose an earlier, unpacked argument.
	if (
		value.fn === "depend" ||
		(value.fn === "coalesce" && value.args.length === 1)
	)
		return value.args[0];
	if (value.fn === "sleep") return value.args[1];
}
