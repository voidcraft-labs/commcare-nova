import {
	type ResultDetailTextWire,
	resultDetailTextWire,
	resultRosterNode,
} from "../../suite/case-list/resultDetailText";
import {
	type FormSyntax,
	needsInstanceDeclaration,
	visitSyntax,
} from "../../xpath/formSyntax";
import { w } from "../../xpath/wire/builders";
import { serializeWire } from "../../xpath/wire/serialize";
import { sameSyntax } from "../syntaxCompare";
import { readFormSyntax } from "../syntaxRead";
import { literalText } from "./literalText";

function ungroup(node: FormSyntax | undefined): FormSyntax | undefined {
	while (node?.kind === "group") node = node.value;
	return node;
}

function call(node: FormSyntax | undefined, name: string, count: number) {
	const syntax = ungroup(node);
	if (
		syntax?.kind === "call" &&
		syntax.name === name &&
		syntax.args.length === count
	)
		return syntax.args;
}

function literalArgumentsText(args: readonly FormSyntax[]): string | undefined {
	let result = "";
	for (const argument of args) {
		const literal = literalText(ungroup(argument));
		if (literal === undefined) return undefined;
		result += literal;
	}
	return result;
}

/** Recover only the literal-text template with the exact roster and prompt
 * guards. Extract candidate text before structurally checking the whole
 * expression against the wire projection. Mode/route/identity admission
 * belongs to the caller. */
export function readResultDetailText(
	source: string,
	screen: "short" | "long" = "long",
): ResultDetailTextWire | undefined {
	const parsed = readFormSyntax(source);
	if (!parsed.ok || !parsed.node) return;
	let hqSeesSources = true;
	visitSyntax(parsed.node, (node) => {
		if (needsInstanceDeclaration(node, source)) hqSeesSources = false;
	});
	if (!hqSeesSources) return;
	const recovered =
		screen === "short" ? readListPrompt(parsed.node) : readDetail(parsed.node);
	if (!recovered) return;
	const printed = readFormSyntax(
		serializeWire(resultDetailTextWire(recovered), {
			target: "hq-json",
			interpolation: "none",
		}).text,
	);
	return printed.ok && printed.node && sameSyntax(parsed.node, printed.node)
		? recovered
		: undefined;
}

/**
 * A count is nonnegative. These tests distinguish an absent results roster
 * from a present one without depending on its size.
 */
function rosterBranch(
	condition: FormSyntax,
	count: FormSyntax,
): "then" | "else" | undefined {
	const node = ungroup(condition);
	if (!node) return;
	const negated = call(node, "not", 1);
	if (negated) {
		const branch = rosterBranch(negated[0], count);
		if (branch !== undefined) return branch === "then" ? "else" : "then";
		return;
	}
	if (node.kind !== "binary") return;
	const left = ungroup(node.left);
	const right = ungroup(node.right);
	if (!left || !right) return;
	const leftCounts = sameSyntax(left, count);
	const operand = leftCounts ? right : left;
	if (operand.kind !== "number" || (!leftCounts && !sameSyntax(right, count)))
		return;
	const threshold = operand.value;
	if (node.op === "=" || node.op === "!=") {
		if (threshold === 0) return node.op === "=" ? "else" : "then";
		return;
	}
	const comparison = node.op;
	const evaluate = (size: number) => {
		const a = leftCounts ? size : threshold;
		const b = leftCounts ? threshold : size;
		switch (comparison) {
			case ">":
				return a > b;
			case "<":
				return a < b;
			case ">=":
				return a >= b;
			case "<=":
				return a <= b;
		}
	};
	// The comparison is monotone over the nonnegative integers.
	const positive = evaluate(1);
	if (positive === evaluate(Infinity) && positive !== evaluate(0))
		return positive ? "then" : "else";
}

function splitRosterFormula(
	node: FormSyntax,
	rosterName: string,
): { readonly result: FormSyntax; readonly local: FormSyntax } | undefined {
	const roster = readFormSyntax(
		serializeWire(w.call("count", [resultRosterNode(rosterName)]), {
			target: "hq-json",
			interpolation: "none",
		}).text,
	);
	if (!roster.ok || !roster.node) return;
	const outer = call(node, "if", 3) ?? call(node, "cond", 3);
	if (outer === undefined) return;
	const branch = rosterBranch(outer[0], roster.node);
	if (branch === "then") return { result: outer[1], local: outer[2] };
	if (branch === "else") return { result: outer[2], local: outer[1] };
}

/** Compare both arms after recognizing two equivalent tests for a result row. */
export function sameGuardedSearchResultFormula(
	original: string,
	printed: string,
	rosterName: string,
): boolean {
	const source = readFormSyntax(original);
	const emission = readFormSyntax(printed);
	if (!source.ok || !source.node || !emission.ok || !emission.node)
		return false;
	const a = splitRosterFormula(source.node, rosterName);
	const b = splitRosterFormula(emission.node, rosterName);
	return (
		a !== undefined &&
		b !== undefined &&
		sameSyntax(a.result, b.result) &&
		sameSyntax(a.local, b.local)
	);
}

/** Split an authored lazy roster choice into separately typed slots. A
 * Search-only screen can also keep an unguarded value when it has no local
 * evaluation. The reader checks supply and reachability before allowing it. */
export function readSearchResultFormula(
	source: string,
	options: {
		readonly roster: string;
		readonly inputInstance: string;
		readonly inlineAnswers?: boolean;
		readonly searchOnly: boolean;
		/** Keep an unguarded value only where it reads the answers and never the
		 *  results themselves: one an ordinary calculation could hold too. This is
		 *  `lib/domain/searchResultDetail.ts::readsOnlySearchAnswers` read on the
		 *  wire it prints, before the formula is parsed into an expression. */
		readonly answersOnly?: boolean;
	},
): { readonly result: string; readonly local?: string } | undefined {
	const parsed = readFormSyntax(source);
	if (!parsed.ok || !parsed.node) return;
	const results = options.inputInstance.slice("search-input:".length);
	const reads = (root: FormSyntax, id: string): boolean => {
		let found = false;
		visitSyntax(root, (node) => {
			const args = call(node, "instance", 1);
			if (literalText(ungroup(args?.[0])) === id) found = true;
		});
		return found;
	};
	const readsSearch = (root: FormSyntax): boolean =>
		reads(root, options.inputInstance) || reads(root, results);
	const branches = splitRosterFormula(parsed.node, options.roster);
	if (branches !== undefined) {
		const { result, local } = branches;
		// An inline menu's ordinary calculation can retain one of its
		// answers when the author adds a Results formula. Bind that
		// alternative in its own slot. A separate Search provides no
		// ordinary answers and the Results roster belongs to neither
		// menu's ordinary slot.
		if (
			reads(local, results) ||
			(!options.inlineAnswers && reads(local, options.inputInstance))
		)
			return;
		return {
			result: source.slice(result.from, result.to),
			local: source.slice(local.from, local.to),
		};
	}
	if (
		options.searchOnly &&
		(options.answersOnly === true
			? reads(parsed.node, options.inputInstance) &&
				!reads(parsed.node, results)
			: readsSearch(parsed.node))
	)
		return { result: source };
}

function readDetail(node: FormSyntax): ResultDetailTextWire | undefined {
	const outer = call(node, "if", 3) ?? call(node, "cond", 3);
	const localText = literalText(ungroup(outer?.[2]));
	if (localText === undefined) return;
	const text = literalText(ungroup(outer?.[1]));
	return text === undefined
		? readPrompt(outer?.[1], localText)
		: { text, localText };
}

function promptName(node: FormSyntax | undefined): string | undefined {
	const path = ungroup(node);
	const test = path?.kind === "filter" ? ungroup(path.where) : undefined;
	return test?.kind === "binary" ? literalText(ungroup(test.right)) : undefined;
}

function readListPrompt(node: FormSyntax): ResultDetailTextWire | undefined {
	const scalar = call(node, "string", 1);
	const inputName = promptName(scalar?.[0] ?? node);
	if (inputName !== undefined)
		return {
			inputName,
			prefix: "",
			suffix: "",
			localText: "",
			onList: true,
			...(scalar && { explicitString: true }),
		};

	const concat = ungroup(node);
	if (concat?.kind !== "call" || concat.name !== "concat") return;
	const answerAt = concat.args.findIndex(
		(argument) =>
			promptName(call(argument, "string", 1)?.[0] ?? argument) !== undefined,
	);
	if (answerAt < 0) return;
	const answer = concat.args[answerAt];
	const wrapped = call(answer, "string", 1);
	const name = promptName(wrapped?.[0] ?? answer);
	const prefix = literalArgumentsText(concat.args.slice(0, answerAt));
	const suffix = literalArgumentsText(concat.args.slice(answerAt + 1));
	if (name !== undefined && prefix !== undefined && suffix !== undefined)
		return {
			inputName: name,
			prefix,
			suffix,
			localText: "",
			onList: true,
			...(wrapped && { explicitString: true }),
		};
}

function readPrompt(node: FormSyntax | undefined, localText: string) {
	const concat = ungroup(node);
	if (concat?.kind !== "call" || concat.name !== "concat") return;
	// The writer splits literals when HQ's lexical instance scanner would
	// mistake one for XPath. The one optional read still separates the
	// exact ordinary prefix and suffix.
	const answerAt = concat.args.findIndex((argument) => call(argument, "if", 3));
	if (answerAt < 1 || answerAt >= concat.args.length - 1) return;
	const inner = call(concat.args[answerAt], "if", 3);
	const scalar = call(inner?.[1], "string", 1);
	const inputName = promptName(scalar?.[0]);
	const prefix = literalArgumentsText(concat.args.slice(0, answerAt));
	const suffix = literalArgumentsText(concat.args.slice(answerAt + 1));
	if (inputName === undefined || prefix === undefined || suffix === undefined)
		return;
	return { inputName, prefix, suffix, localText };
}
