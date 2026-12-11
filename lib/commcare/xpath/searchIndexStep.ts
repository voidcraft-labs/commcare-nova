import { pythonDoubleText } from "@/lib/domain/expression/numberLiteral";
import { type FormSyntax, readFormSyntax } from "./formSyntax";
import { hqSearchNumberText, hqSearchPrintable } from "./hqSearchSyntax";

const NODE_TESTS = new Set([
	"comment",
	"text",
	"processing-instruction",
	"node",
]);
const WORD_OPERATORS = new Set(["and", "or", "div", "mod"]);

function nodeTest(node: FormSyntax): boolean {
	return (
		node.kind === "name" ||
		(node.kind === "call" &&
			NODE_TESTS.has(node.name) &&
			(node.args.length === 0 ||
				(node.args.length === 1 && node.args[0]?.kind === "string")))
	);
}

function step(node: FormSyntax): boolean {
	switch (node.kind) {
		case "group":
			return step(node.value);
		case "axis":
			return nodeTest(node.value);
		case "filter": {
			let base = node.base;
			while (base.kind === "filter") base = base.base;
			return base.kind !== "group" && step(base);
		}
		default:
			return nodeTest(node);
	}
}

/** HQ's eulxml uses Python's repr() when a literal is inside a Step. */
function pythonString(value: string): string {
	const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
	const tokens = [...value].map((char) => {
		if (char === quote || char === "\\") return `\\${char}`;
		if (char === "\n") return "\\n";
		if (char === "\r") return "\\r";
		if (char === "\t") return "\\t";
		const code = char.codePointAt(0) ?? 0;
		if (hqSearchPrintable(code)) return char;
		const [prefix, width] =
			code < 256 ? ["x", 2] : code < 65536 ? ["u", 4] : ["U", 8];
		return `\\${prefix}${code.toString(16).padStart(width, "0")}`;
	});
	return quote + tokens.join("") + quote;
}

/** HQ's query functions call eulxml.serialize() on a Step. That serialization
 * is the literal Elasticsearch key. None of the embedded predicates are evaluated. */
export function searchIndexStepKey(
	source: string,
	node?: FormSyntax,
): string | undefined {
	const parsed =
		node === undefined
			? readFormSyntax(source, "hq-search")
			: ({ ok: true, node } as const);
	if (!parsed.ok || parsed.node === undefined || !step(parsed.node))
		return undefined;
	return serializeSearchNode(source, parsed.node);
}

/** The pinned index's serialization of a parsed CSQL node. */
export function serializeSearchNode(
	source: string,
	node: FormSyntax,
): string | undefined {
	function print(node: FormSyntax): string | undefined {
		switch (node.kind) {
			case "string":
				return pythonString(node.value);
			case "number":
				return source.slice(node.from, node.to).includes(".")
					? pythonDoubleText(node.value)
					: BigInt(
							hqSearchNumberText(source.slice(node.from, node.to)),
						).toString();
			case "name":
				return node.name;
			case "variable":
				return `$${node.name}`;
			case "self":
				return ".";
			case "parent":
				return "..";
			case "root":
				// eulxml serializes the absent relative path as Python None.
				return "/None";
			case "hashtag":
				return undefined;
			case "group":
				return print(node.value);
			case "negative": {
				const value = print(node.value);
				return value === undefined ? undefined : `-${value}`;
			}
			case "axis": {
				if (!nodeTest(node.value)) return undefined;
				const axis = source[node.from] === "@" ? "@" : `${node.axis}::`;
				const value = print(node.value);
				return value === undefined ? undefined : axis + value;
			}
			case "child": {
				const left = node.left === undefined ? "" : print(node.left);
				const right = print(node.step);
				return left === undefined || right === undefined
					? undefined
					: left + (node.descendant ? "//" : "/") + right;
			}
			case "filter": {
				const predicates: FormSyntax[] = [node.where];
				let base = node.base;
				for (;;) {
					let possibleFilter = base;
					while (possibleFilter.kind === "group")
						possibleFilter = possibleFilter.value;
					if (possibleFilter.kind !== "filter") break;
					predicates.unshift(possibleFilter.where);
					base = possibleFilter.base;
				}
				if (base.kind === "self" || base.kind === "parent") return undefined;
				const head = print(base);
				const values = predicates.map(print);
				if (head === undefined || values.includes(undefined)) return undefined;
				return (
					((base.kind === "child" || step(base)) && base.kind !== "group"
						? head
						: `(${head})`) + values.map((value) => `[${value}]`).join("")
				);
			}
			case "binary": {
				const left = print(node.left),
					right = print(node.right);
				if (left === undefined || right === undefined) return undefined;
				const op = WORD_OPERATORS.has(node.op) ? ` ${node.op} ` : node.op;
				return left + op + right;
			}
			case "call": {
				if (NODE_TESTS.has(node.name)) {
					const [literal] = node.args;
					if (!nodeTest(node)) return undefined;
					// eulxml prints the node test's literal contents directly.
					return `${node.name}(${literal?.kind === "string" ? literal.value : ""})`;
				}
				const args = node.args.map(print);
				return args.includes(undefined)
					? undefined
					: `${node.name}(${args.join(",")})`;
			}
		}
	}
	return print(node);
}
