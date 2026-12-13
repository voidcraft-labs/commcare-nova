import { formatNumeric } from "@/lib/domain/expression/numberLiteral";
import { xpathLiteralParts } from "@/lib/domain/expression/stringLiteral";
import { isPortableName } from "@/lib/domain/portableName";
import { hasInterpolatedNamePeriod } from "@/lib/lookup/pathNames";
import { hqHtmlUnescape, instanceScanCuts } from "../../hqInstanceScan";
import { caseTextWireKey } from "../../suite/case-list/calculationText";
import { keyAsVariable } from "../../suite/case-list/keyVariable";
import { chargeWork } from "../../workMeter";
import { w } from "./builders";
import { InstanceSink } from "./instances";
import { needsWireGrouping, wireGrouping } from "./precedence";
import type {
	NonShadowWireMode,
	SerializedWire,
	WireExpr,
	WireMode,
	WirePath,
	WireStep,
} from "./tree";

// These examine literal VALUES, never XPath structure.
const INTERPOLATION_LITERAL = /#(?:user|session\/|case|parent|host)/gu;
function hashtagInterpolationRuns(mode: WireMode): boolean {
	return (
		mode.target === "hq-json" &&
		mode.interpolation !== "none" &&
		mode.interpolation !== "enum-key"
	);
}

function literalPieces(value: string, mode: WireMode): string[] {
	const cuts = new Set<number>();
	const hqBound =
		mode.target === "xform" ||
		mode.target === "vellum" ||
		mode.target === "hq-json";
	if (hqBound) {
		for (const cut of instanceScanCuts(value)) cuts.add(cut);
	}
	// HQ reads raw JSON XPath through html.unescape before its instance regex.
	// Splitting the original ampersands preserves the value while preventing a
	// single unescape from constructing an instance call across literal tokens.
	if (
		mode.target === "hq-json" &&
		instanceScanCuts(hqHtmlUnescape(value)).length > 0
	) {
		for (let index = 0; index < value.length; index++)
			if (value[index] === "&") cuts.add(index + 1);
	}
	if (hashtagInterpolationRuns(mode)) {
		for (const match of value.matchAll(INTERPOLATION_LITERAL))
			cuts.add(match.index + 1);
	}
	const pieces: string[] = [];
	let previous = 0;
	for (const cut of [...cuts].sort((a, b) => a - b)) {
		pieces.push(value.slice(previous, cut));
		previous = cut;
	}
	pieces.push(value.slice(previous));
	return pieces;
}

/** One argument a literal is printed as: the token written, and the text it
 *  holds (an odd trailing backslash's `substr` token holds one backslash). */
export interface LiteralArgument {
	readonly token: string;
	readonly text: string;
}

/** Core has no quote escape. HQ alone gives backslashes lexical meaning.
 * A concat argument keeps empty quote-split pieces so its generated scaffold
 * has the same argument boundaries as the original constant segment. */
export function literalArguments(
	value: string,
	mode: WireMode,
	keepEmptyQuotePieces: boolean,
): LiteralArgument[] {
	const args: LiteralArgument[] = [];
	const quote = (piece: string) => {
		let trailing = 0;
		for (
			let index = piece.length - 1;
			index >= 0 && piece[index] === "\\";
			index--
		)
			trailing++;
		// MappingItem.key_as_condition only calls dot_interpolate, without
		// hashtag replacements. It still uses the same backslash-aware lexer.
		const needsLastBackslash =
			mode.target === "hq-json" &&
			mode.interpolation !== "none" &&
			trailing % 2 === 1;
		const safe = needsLastBackslash ? piece.slice(0, -1) : piece;
		if (safe.length > 0 || !needsLastBackslash)
			args.push({
				token: safe.includes("'") ? `"${safe}"` : `'${safe}'`,
				text: safe,
			});
		if (needsLastBackslash)
			args.push({ token: "substr('\\\\', 0, 1)", text: "\\" });
	};
	for (const piece of literalPieces(value, mode))
		for (const part of xpathLiteralParts(piece, keepEmptyQuotePieces))
			quote(part);
	return args;
}

function literalTokens(
	value: string,
	mode: WireMode,
	keepEmptyQuotePieces: boolean,
): string[] {
	return literalArguments(value, mode, keepEmptyQuotePieces).map(
		(arg) => arg.token,
	);
}

function printLiteral(value: string, mode: WireMode): string {
	const tokens = literalTokens(value, mode, false);
	return tokens.length === 1 ? tokens[0] : `concat(${tokens.join(", ")})`;
}

export function wireChildren(expr: WireExpr): readonly WireExpr[] {
	switch (expr.k) {
		case "cmp":
		case "arith":
			return [expr.left, expr.right];
		case "and":
		case "or":
			return expr.items;
		case "neg":
			return [expr.value];
		case "paren":
			return [expr.expr];
		case "call":
			return expr.args;
		case "path":
			return [
				...(expr.root.k === "form" ? (expr.root.predicates ?? []) : []),
				...expr.steps.flatMap((step) => step.predicates),
			];
		case "expansion":
			return [expr.expr];
		default:
			return [];
	}
}

/** A name HQ's form builder reads: js-xpath's `QName`, unaccented letters,
 * digits, `_`, `.` and `-`, with an optional prefix (`xpath.jisonlex`). */
const FORM_BUILDER_QNAME =
	/^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;

/**
 * Whether the `vellum:` copy of an expression is written. HQ's form builder
 * loads that copy in place of the expression and writes it back as the
 * expression when it cannot parse it (`util.js::writeHashtags` converts a
 * reference back only behind its `#invalid/xpath ` mark), so an expression
 * holding a name its reader cannot lex gets no copy: the builder then keeps
 * the expression as written, as it keeps one a person wrote in CommCare HQ
 * without a copy (`form.js::normalize`).
 */
function shadowEligibility(
	expr: WireExpr,
	visited = new WeakSet<WireExpr>(),
): "eligible" | "absent" | "withheld" {
	if (visited.has(expr)) return "absent";
	visited.add(expr);
	if (expr.k === "expansion") return "withheld";
	let eligible = false;
	if (expr.k === "path") {
		if (expr.root.k === "hq-case" || expr.root.k === "hq-worker")
			return "withheld";
		if (
			expr.root.k === "form" &&
			(expr.root.spelling === "wildcard" || expr.root.predicates?.length)
		)
			return "withheld";
		if (
			expr.steps.some(
				(step) =>
					(step.axis === "child" || step.axis === "attribute") &&
					!FORM_BUILDER_QNAME.test(step.name ?? ""),
			)
		)
			return "withheld";
		if (expr.root.k === "form" && expr.root.spelling === "hashtag") {
			if (
				expr.steps.some(
					(step) => step.axis !== "child" || step.predicates.length > 0,
				)
			)
				return "withheld";
			eligible = expr.steps.length > 0;
		}
	}
	for (const child of wireChildren(expr)) {
		const eligibility = shadowEligibility(child, visited);
		if (eligibility === "withheld") return "withheld";
		if (eligibility === "eligible") eligible = true;
	}
	return eligible ? "eligible" : "absent";
}

function stepName(step: WireStep): string {
	if (step.axis === "self") return ".";
	if (step.axis === "parent") return "..";
	if (step.axis === "wildcard") return "*";
	// Names are resolved identities, never serialized paths or wildcard text.
	if (!step.name || /[\s/[\]()'"*=<>]/u.test(step.name))
		throw new Error("A wire path step must hold one resolved XML name.");
	return `${step.axis === "attribute" ? "@" : ""}${step.name}`;
}

export function serializeWire(
	expr: WireExpr,
	mode: NonShadowWireMode,
): SerializedWire;
export function serializeWire(
	expr: WireExpr,
	mode: WireMode,
): SerializedWire | undefined;
export function serializeWire(
	expr: WireExpr,
	mode: WireMode,
): SerializedWire | undefined {
	if (mode.target === "vellum" && shadowEligibility(expr) !== "eligible")
		return undefined;
	const instances = new InstanceSink();
	const uses: { usesDetailLanguage?: true; usesAuthoredPattern?: true } = {};
	const ordinary = new WeakMap<WireExpr, string>();
	const predicate = new WeakMap<WireExpr, string>();

	function operand(
		child: WireExpr,
		parent: WireExpr,
		right: boolean,
		inPredicate: boolean,
	): string {
		const printed = print(child, inPredicate);
		return needsWireGrouping(wireGrouping(child), wireGrouping(parent), right)
			? `(${printed})`
			: printed;
	}

	function printPath(node: WirePath, inPredicate: boolean): string {
		const dotInterpolated =
			mode.target === "hq-json" &&
			(mode.interpolation === "case" || mode.interpolation === "no-case");
		if (
			dotInterpolated &&
			((node.root.k === "context" && node.steps.length === 0) ||
				node.steps.some(
					(step) => step.axis === "self" || step.axis === "parent",
				))
		)
			throw new Error(
				"An HQ-interpolated XPath cannot contain a self or parent step.",
			);
		if (
			mode.target === "hq-json" &&
			mode.interpolation === "enum-key" &&
			node.steps.some((step) => step.axis === "parent")
		) {
			throw new Error(
				"An HQ enum key may use a self placeholder, but cannot contain a parent step.",
			);
		}
		if (
			mode.target === "hq-json" &&
			(dotInterpolated || mode.interpolation === "enum-key") &&
			node.steps.some(
				(step) =>
					(step.axis === "child" || step.axis === "attribute") &&
					step.name !== undefined &&
					hasInterpolatedNamePeriod(step.name),
			)
		)
			throw new Error("CommCare HQ would replace a period in this path step.");
		let root: string;
		switch (node.root.k) {
			case "form":
				root =
					node.root.spelling === "wildcard"
						? "/*"
						: mode.target === "vellum" && node.root.spelling === "hashtag"
							? "#form"
							: `/${node.root.name ?? mode.formRootName ?? "data"}`;
				root +=
					node.root.predicates
						?.map((condition) => `[${print(condition, true)}]`)
						.join("") ?? "";
				break;
			case "context":
				root = "";
				break;
			case "current":
				root = "current()";
				break;
			case "instance":
				instances.addOne(node.root.decl);
				root = `instance(${printLiteral(node.root.decl.id, mode)})`;
				break;
			case "next-input":
				if (mode.target !== "suite")
					throw new Error(
						"The chosen cases of a multi-select list's auto-launch condition cannot be read outside a suite slot.",
					);
				root = `instance(${printLiteral("next_input", mode)})`;
				break;
			case "hq-worker":
				if (!hashtagInterpolationRuns(mode))
					throw new Error(
						"The HQ worker shortcut needs a slot that interpolates worker references.",
					);
				root = "#user";
				break;
			case "hq-case":
				if (mode.target !== "hq-json" || mode.interpolation !== "case")
					throw new Error(
						"The HQ case shortcut is available only in a case-interpolated HQ JSON slot.",
					);
				root = "#case";
				break;
		}
		const protectSelf =
			inPredicate &&
			(mode.target === "xform" || mode.target === "vellum") &&
			!mode.constraint &&
			node.root.k === "context" &&
			(node.steps.length === 0 ||
				(node.steps.length === 1 && node.steps[0].axis === "self"));
		if (node.steps.length === 0) return root || (protectSelf ? "./." : ".");
		const steps = node.steps
			.map(
				(step) =>
					`${protectSelf ? "./." : stepName(step)}${step.predicates.map((condition) => `[${print(condition, true)}]`).join("")}`,
			)
			.join("/");
		return root ? `${root}/${steps}` : steps;
	}

	function suiteVariable(name: string): string {
		if (mode.target !== "suite")
			throw new Error(
				"A generated suite variable cannot be emitted outside a suite slot.",
			);
		return `$${name}`;
	}

	function print(node: WireExpr, inPredicate: boolean): string {
		const cache = inPredicate ? predicate : ordinary;
		const prior = cache.get(node);
		if (prior !== undefined) return prior;
		let result: string;
		switch (node.k) {
			case "str":
				result = printLiteral(node.value, mode);
				break;
			case "num":
				if (!Number.isFinite(node.value))
					throw new Error("A wire number must be finite.");
				result = formatNumeric(node.value);
				break;
			case "cmp":
			case "arith": {
				const operator =
					node.k === "arith" && node.compact ? node.op : ` ${node.op} `;
				result = `${operand(node.left, node, false, inPredicate)}${operator}${operand(node.right, node, true, inPredicate)}`;
				break;
			}
			case "and":
			case "or":
				result = node.items
					.map((item, index) => operand(item, node, index > 0, inPredicate))
					.join(` ${node.k} `);
				break;
			case "neg":
				result = `-${operand(node.value, node, true, inPredicate)}`;
				break;
			case "paren":
				result = `(${print(node.expr, inPredicate)})`;
				break;
			case "call":
				if (node.authoredPattern) uses.usesAuthoredPattern = true;
				result = `${node.fn}(${node.args
					.flatMap((arg) =>
						// Only a literal's encoding contributes argument tokens. An
						// actual nested concat retains its runtime tree structure.
						node.fn === "concat" && arg.k === "str"
							? literalTokens(arg.value, mode, true)
							: [print(arg, inPredicate)],
					)
					.join(", ")})`;
				break;
			case "path":
				result = printPath(node, inPredicate);
				break;
			case "expansion":
				result = print(node.expr, inPredicate);
				break;
			case "case-id-var":
				result = suiteVariable("case_id");
				break;
			case "next-input-var":
				result = suiteVariable("next_input");
				break;
			case "calculated-property-var":
				result = suiteVariable("calculated_property");
				break;
			case "detail-language-var":
				uses.usesDetailLanguage = true;
				result = mode.target === "hq-json" ? "$lang" : suiteVariable("lang");
				break;
			case "case-text-variable": {
				const key = caseTextWireKey(node.textUuid, node.variant);
				if (mode.target === "hq-json") result = `$${key}`;
				else result = suiteVariable(keyAsVariable(key));
				break;
			}
			case "enum-label-var":
				result = suiteVariable(`knova_text_${node.index}`);
				break;
			case "image-mapping-variable":
				result = suiteVariable(keyAsVariable(node.key));
				break;
			case "image-alt-var":
				result = suiteVariable(
					keyAsVariable(
						serializeWire(
							w.call("selected", [w.context([w.self()]), w.str(node.value)]),
							{ target: "hq-json", interpolation: "enum-key" },
						).text,
					),
				);
				break;
			case "hq-enum-var":
				if (mode.target !== "hq-json")
					throw new Error(
						"An HQ enum placeholder cannot be emitted outside an HQ JSON slot.",
					);
				result = `$nova_text_${node.index.toString(10).padStart(10, "0")}`;
				break;
			case "endpoint-argument-var":
				if (!isPortableName(node.name))
					throw new Error(
						"A generated endpoint argument must have an XPath local name.",
					);
				result = suiteVariable(node.name);
				break;
			default:
				throw new Error(
					`Unknown wire expression: ${String(node satisfies never)}.`,
				);
		}
		cache.set(node, result);
		return result;
	}

	const text = print(expr, false);
	// The work meter's `print` door (`workMeter.ts`): one unit a character written, in a
	// metered reading only.
	chargeWork("print", text.length + 1);
	return {
		text,
		instances: new Set(instances.declarations()),
		...uses,
	};
}
