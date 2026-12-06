import type { FormSyntax, FormSyntaxResult } from "./formSyntax";
import grammar from "./hqSearchGrammar.generated.json";

type Bounds = Pick<FormSyntax, "from" | "to">;
type Token = Bounds & { readonly token: string; readonly text: string };
type Sequence = Bounds & {
	readonly items: readonly FormSyntax[];
	readonly ends?: readonly number[];
};
type Value = Token | FormSyntax | Sequence;
type Production = readonly [
	name: string,
	length: number,
	reduce: string | null,
];
const actions = grammar.actions as unknown as readonly Readonly<
	Record<string, number | null>
>[];
const gotos = grammar.gotos as unknown as readonly Readonly<
	Record<string, number>
>[];
const productions = grammar.productions as unknown as readonly Production[];

const operatorForcers = new Set(grammar.operatorForcers);
const operatorNames = new Map(Object.entries(grammar.operatorNames));
const nodeTypes = new Set(grammar.nodeTypes);
const nameSource = grammar.nameToken
	.replace(/\\U([0-9a-fA-F]{8})/g, "\\u{$1}")
	// Python treats the unmatched bracket in this native alternative as text.
	.replaceAll(String.raw`\xc0-\xd6]`, String.raw`\xc0-\xd6\]`);
const nameToken = new RegExp(nameSource, "uy");
const digitClass = `[${grammar.decimalStarts
	.map(
		(start) =>
			`${String.fromCodePoint(start)}-${String.fromCodePoint(start + 9)}`,
	)
	.join("")}]`;
const numberToken = new RegExp(
	`(?:${digitClass}+\\.${digitClass}*|\\.${digitClass}+|${digitClass}+)`,
	"uy",
);
const stringToken = /"[^"]*"|'[^']*'/uy;
const punctuation = new Map([
	["//", "ABBREV_PATH_SEP"],
	["..", "ABBREV_STEP_PARENT"],
	["::", "AXIS_SEP"],
	["!=", "EQUAL_OP"],
	["<=", "REL_OP"],
	[">=", "REL_OP"],
	["/", "PATH_SEP"],
	[".", "ABBREV_STEP_SELF"],
	["@", "ABBREV_AXIS_AT"],
	["(", "OPEN_PAREN"],
	[")", "CLOSE_PAREN"],
	["[", "OPEN_BRACKET"],
	["]", "CLOSE_BRACKET"],
	["|", "UNION_OP"],
	["=", "EQUAL_OP"],
	["<", "REL_OP"],
	[">", "REL_OP"],
	["+", "PLUS_OP"],
	["-", "MINUS_OP"],
	[",", "COMMA"],
	[":", "COLON"],
	["$", "DOLLAR"],
	["*", "STAR_OP"],
]);

/** HQ uses Python's Unicode 15.1 decimal digit set both in predicate keys
 * and for numeric tokens passed to query functions. */
export function hqSearchNumberText(value: string) {
	return value.replace(new RegExp(digitClass, "gu"), (digit) => {
		const point = digit.codePointAt(0) as number;
		const start = grammar.decimalStarts.find(
			(first) => point >= first && point < first + 10,
		);
		return String(point - (start as number));
	});
}

/** CPython's repr leaves only Unicode 15.1 printable characters unescaped. */
export function hqSearchPrintable(point: number) {
	let low = 0,
		high = grammar.unprintable.length;
	while (low < high) {
		const middle = (low + high) >>> 1;
		if (grammar.unprintable[middle] <= point) low = middle + 1;
		else high = middle;
	}
	return low % 2 === 0;
}

function tokenAt(source: string, offset: number): Token {
	while (offset < source.length && " \t\r\n".includes(source[offset])) offset++;
	if (offset === source.length)
		return { token: "$end", text: "", from: offset, to: offset };
	for (const [kind, pattern] of [
		["LITERAL", stringToken],
		["NUMBER", numberToken],
		["NCNAME", nameToken],
	] as const) {
		pattern.lastIndex = offset;
		const found = pattern.exec(source)?.[0];
		if (!found) continue;
		let token =
			kind === "NUMBER" ? (found.includes(".") ? "FLOAT" : "INTEGER") : kind;
		// CPython int() refuses a decimal integer longer than its 4,300 digit limit.
		if (token === "INTEGER" && found.length > 4300 && [...found].length > 4300)
			token = "invalid";
		return { token, text: found, from: offset, to: offset + found.length };
	}
	const pair = source.slice(offset, offset + 2);
	const text = punctuation.has(pair) ? pair : source[offset];
	return {
		token: punctuation.get(text) ?? "invalid",
		text,
		from: offset,
		to: offset + text.length,
	};
}

function nativeToken(
	raw: Token,
	previous: Token | undefined,
	next: Token,
): Token {
	// eulxml's LexerWrapper classifies a word using the preceding token,
	// before the LR parser resolves any ambiguity between operators and names.
	const afterValue =
		previous !== undefined && !operatorForcers.has(previous.token);
	if (raw.token === "STAR_OP" && afterValue)
		return { ...raw, token: "MULT_OP" };
	if (raw.token !== "NCNAME") return raw;
	if (afterValue)
		return { ...raw, token: operatorNames.get(raw.text) ?? "NCNAME" };
	if (next.token === "AXIS_SEP") return { ...raw, token: "AXISNAME" };
	if (next.token === "OPEN_PAREN") {
		return { ...raw, token: nodeTypes.has(raw.text) ? "NODETYPE" : "FUNCNAME" };
	}
	return raw;
}

const tokenText = (value: Value) => (value as Token).text;
const node = (value: Value) => value as FormSyntax;
const items = (value: Value) => (value as Sequence).items;
const boundsOf = (first: Value, last: Value): Bounds => ({
	from: first.from,
	to: last.to,
});
function scalar(value: Value): FormSyntax {
	const { from, to, token, text } = value as Token;
	if (token === "INTEGER" || token === "FLOAT")
		return {
			from,
			to,
			kind: "number",
			value: Number(hqSearchNumberText(text)),
		};
	if (token === "LITERAL")
		return { from, to, kind: "string", value: text.slice(1, -1) };
	return node(value);
}

function appliedPredicates(base: FormSyntax, predicates: Sequence): FormSyntax {
	return predicates.items.reduce(
		(current: FormSyntax, where, index) => ({
			kind: "filter",
			base: current,
			where,
			from: current.from,
			to: predicates.ends?.[index] ?? where.to,
		}),
		base,
	);
}

/** Actions take the same grammar reductions as pinned PLY. Keep source
 * coordinates and explicit groups so readers can recover the original wire. */
function reduce(action: string | null, values: readonly Value[]): Value {
	const first = values[0],
		second = values[1],
		third = values[2];
	const bounds = boundsOf(first, values[values.length - 1]);
	switch (action) {
		case "p_expr_boolean":
			return {
				...bounds,
				kind: "binary",
				op: tokenText(second),
				left: node(first),
				right: node(third),
			};
		case "p_expr_unary":
			return { ...bounds, kind: "negative", value: node(second) };
		case "p_path_expr_binary":
		case "p_relative_location_path_binary":
			return {
				...bounds,
				kind: "child",
				left: node(first),
				step: node(third),
				descendant: tokenText(second) === "//",
			};
		case "p_absolute_location_path_rootonly":
			return { ...bounds, kind: "root" };
		case "p_absolute_location_path_subpath":
		case "p_abbreviated_absolute_location_path":
			return {
				...bounds,
				kind: "child",
				step: node(second),
				descendant: tokenText(first) === "//",
			};
		case "p_step_nodetest_predicates":
			return appliedPredicates(node(first), second as Sequence);
		case "p_step_axis_nodetest":
		case "p_step_axis_nodetest_predicates": {
			const axis = tokenText(first);
			const base = {
				...boundsOf(first, second),
				kind: "axis" as const,
				axis: axis === "@" ? "attribute" : axis,
				value: node(second),
			};
			return action === "p_step_axis_nodetest"
				? base
				: appliedPredicates(base, third as Sequence);
		}
		case "p_step_abbrev":
			return { ...bounds, kind: tokenText(first) === "." ? "self" : "parent" };
		case "p_axis_specifier_full":
		case "p_axis_specifier_abbrev":
			return { ...(first as Token), ...bounds };
		case "p_node_test_type_simple":
		case "p_node_test_type_literal":
			return {
				...bounds,
				kind: "call",
				name: tokenText(first),
				args: action === "p_node_test_type_literal" ? [scalar(third)] : [],
			};
		case "p_name_test_star":
		case "p_name_test_prefix_star":
		case "p_name_test_qname": {
			const name =
				action === "p_name_test_prefix_star"
					? `${tokenText(first)}:*`
					: tokenText(first);
			return { ...bounds, kind: "name", name, wildcard: name.endsWith("*") };
		}
		case "p_qname_prefixed":
		case "p_funcqname_prefixed":
			return {
				...bounds,
				token: "name",
				text: `${tokenText(first)}:${tokenText(third)}`,
			};
		case "p_filter_expr_simple":
		case "p_number":
			return scalar(first);
		case "p_filter_expr_grouped":
			return { ...bounds, kind: "group", value: node(second) };
		case "p_filter_expr_predicate":
			return {
				...bounds,
				kind: "filter",
				base: node(first),
				where: items(second)[0],
			};
		case "p_predicate":
			return { ...bounds, items: [node(second)], ends: [bounds.to] };
		case "p_predicate_list_recursive":
			return {
				...bounds,
				items: [...items(first), ...items(second)],
				ends: [...((first as Sequence).ends ?? []), second.to],
			};
		case "p_variable_reference":
			return { ...bounds, kind: "variable", name: tokenText(second) };
		case "p_function_call":
			return {
				...bounds,
				kind: "call",
				name: tokenText(first),
				args: items(second),
			};
		case "p_formal_arguments_empty":
			return { ...bounds, items: [] };
		case "p_formal_arguments_list":
			return { ...bounds, items: items(second) };
		case "p_argument_list_single":
			return { ...bounds, items: [node(first)] };
		case "p_argument_list_recursive":
			return { ...bounds, items: [...items(first), node(third)] };
		default:
			return first;
	}
}

/** Pinned eulxml 1.1.3 parses the text HQ receives. Its lexer and LR
 * actions are separate from the JavaRosa form/editor grammar. */
export function readHqSearchSyntax(source: string): FormSyntaxResult {
	let previous: Token | undefined;
	let raw = tokenAt(source, 0);
	let next = tokenAt(source, raw.to);
	const states = [0];
	const values: Value[] = [];
	if (raw.token === "$end") return { ok: true, node: undefined };
	for (;;) {
		const lookahead = nativeToken(raw, previous, next);
		const action = actions[states[states.length - 1]][lookahead.token];
		if (action === undefined || action === null)
			return {
				ok: false,
				issues: [
					{
						from: raw.from,
						to: raw.to,
						message: `CommCare HQ can’t read this Search expression near character ${raw.from + 1}.`,
					},
				],
			};
		if (action === 0) return { ok: true, node: node(values[0]) };
		if (action > 0) {
			states.push(action);
			values.push(lookahead);
			previous = lookahead;
			raw = next;
			next = tokenAt(source, raw.to);
		} else {
			const [name, length, reduction] = productions[-action];
			const args = values.splice(values.length - length, length);
			states.length -= length;
			states.push(gotos[states[states.length - 1]][name]);
			values.push(reduce(reduction, args));
		}
	}
}
