import { type FormSyntax, readFormSyntax } from "./formSyntax";

const NODE_TESTS = new Set([
	"comment",
	"text",
	"processing-instruction",
	"node",
]);
const AXES = new Set([
	"ancestor",
	"ancestor-or-self",
	"attribute",
	"child",
	"descendant",
	"descendant-or-self",
	"following",
	"following-sibling",
	"namespace",
	"parent",
	"preceding",
	"preceding-sibling",
	"self",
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
			return AXES.has(node.axis) && nodeTest(node.value);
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
		if (char === " " || !/[\p{C}\p{Z}]/u.test(char)) return char;
		const code = char.codePointAt(0) ?? 0;
		const [prefix, width] =
			code < 256 ? ["x", 2] : code < 65536 ? ["u", 4] : ["U", 8];
		return `\\${prefix}${code.toString(16).padStart(width, "0")}`;
	});
	return quote + tokens.join("") + quote;
}

function pythonNumber(value: number, source: string): string {
	if (!source.includes(".")) return BigInt(source.trim()).toString();
	if (!Number.isFinite(value)) return "inf";
	if (value !== 0 && (value < 0.0001 || value >= 1e16)) {
		const [mantissa, exponent] = value.toExponential().split("e");
		const sign = Number(exponent) < 0 ? "-" : "+";
		return `${mantissa}e${sign}${Math.abs(Number(exponent)).toString().padStart(2, "0")}`;
	}
	return Number.isInteger(value) ? `${value}.0` : String(value);
}

/** HQ's query functions call eulxml.serialize() on a Step. That serialization
 * is the literal Elasticsearch key. None of the embedded predicates are evaluated. */
export function searchIndexStepKey(source: string): string | undefined {
	const parsed = readFormSyntax(source);
	if (!parsed.ok || parsed.node === undefined || !step(parsed.node))
		return undefined;
	function print(node: FormSyntax): string | undefined {
		switch (node.kind) {
			case "string":
				return pythonString(node.value);
			case "number":
				return pythonNumber(node.value, source.slice(node.from, node.to));
			case "name":
				return node.name;
			case "variable":
				return `$${node.name}`;
			case "self":
				return ".";
			case "parent":
				return "..";
			case "root":
				return "/";
			case "hashtag":
				return undefined;
			case "group":
				return print(node.value);
			case "negative": {
				const value = print(node.value);
				return value === undefined ? undefined : `-${value}`;
			}
			case "axis": {
				if (!AXES.has(node.axis) || !nodeTest(node.value)) return undefined;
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
				while (base.kind === "filter") {
					predicates.unshift(base.where);
					base = base.base;
				}
				const head = print(base);
				const values = predicates.map(print);
				if (head === undefined || values.includes(undefined)) return undefined;
				return (
					(step(base) && base.kind !== "group" ? head : `(${head})`) +
					values.map((value) => `[${value}]`).join("")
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
				const args = node.args.map(print);
				return args.includes(undefined)
					? undefined
					: `${node.name}(${args.join(",")})`;
			}
		}
	}
	return print(parsed.node);
}
