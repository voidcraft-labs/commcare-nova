import { toBoolean, toNumber, xpathToString } from "./coerce";
import type { DayNumberEpoch } from "./coreDays";
import { javaRosaSplitOnSpaces } from "./javaString";
import {
	invalidPathError,
	isXPathNodeSet,
	isXPathSequence,
	XPathFunctionArgumentError,
	type XPathRuntimeValue,
	XPathSequence,
} from "./runtimeValues";
import type { XPathValue } from "./types";

export type NodeSetJavaRosaFunction = (
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
) => XPathRuntimeValue;

function requireNodeSetValues(value: XPathRuntimeValue): readonly XPathValue[] {
	if (!isXPathNodeSet(value)) {
		throw new XPathFunctionArgumentError(
			"XPath function requires a nodeset argument.",
		);
	}
	if (!value.validPath) throw invalidPathError(value);
	return value.nodes.map((node) => node.value());
}

function sequenceValues(value: XPathRuntimeValue): readonly XPathValue[] {
	if (isXPathNodeSet(value)) return requireNodeSetValues(value);
	if (isXPathSequence(value)) return value.values;
	if (typeof value !== "string") {
		throw new XPathFunctionArgumentError(
			"XPath sequence function requires a string or sequence.",
		);
	}
	return javaRosaSplitOnSpaces(value);
}

function joinValues(
	separator: XPathRuntimeValue,
	values: readonly XPathRuntimeValue[],
): string {
	const delimiter = xpathToString(separator);
	return values.map((value) => xpathToString(value)).join(delimiter);
}

function javaInt32(value: XPathRuntimeValue, epoch: DayNumberEpoch): number {
	const number = toNumber(value, epoch);
	if (Number.isNaN(number)) return 0;
	if (number >= 2_147_483_647) return 2_147_483_647;
	if (number <= -2_147_483_648) return -2_147_483_648;
	return Math.trunc(number);
}

function joinChunkedValues(
	separator: XPathRuntimeValue,
	chunkSizeValue: XPathRuntimeValue,
	values: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): string {
	const delimiter = xpathToString(separator);
	const chunkSize = javaInt32(chunkSizeValue, epoch);
	const input = values.map((value) => xpathToString(value)).join("");
	let output = "";
	for (let index = 0; index < input.length; index += 1) {
		if (index !== 0) {
			if (chunkSize === 0) {
				throw new XPathFunctionArgumentError(
					"join-chunked() cannot use a zero chunk size.",
				);
			}
			if (index % chunkSize === 0) output += delimiter;
		}
		output += input[index] ?? "";
	}
	return output;
}

/** XPathConcatFunc expands a lone nodeset. XPathJoinFunc also expands a
 * lone Object[] after the separator. A scalar stays one value even when
 * Results carries its text in pieces. */
export function expandJoinOperands<T>(
	name: "concat" | "join",
	values: readonly T[],
): readonly (T | XPathValue)[] {
	if (values.length === 1) {
		const value = values[0];
		if (isXPathNodeSet(value)) return requireNodeSetValues(value);
		if (name === "join" && isXPathSequence(value)) return value.values;
	}
	return values;
}

function concat(args: readonly XPathRuntimeValue[]): string {
	return joinValues("", expandJoinOperands("concat", args));
}

function join(args: readonly XPathRuntimeValue[]): string {
	return joinValues(args[0] ?? "", expandJoinOperands("join", args.slice(1)));
}

function joinChunked(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): string {
	const tail =
		args.length === 3 && isXPathNodeSet(args[2])
			? requireNodeSetValues(args[2])
			: args.slice(2);
	return joinChunkedValues(args[0] ?? "", args[1] ?? Number.NaN, tail, epoch);
}

function extrema(
	args: readonly XPathRuntimeValue[],
	kind: "min" | "max",
	epoch: DayNumberEpoch,
): number {
	const values =
		args.length === 1 && isXPathNodeSet(args[0])
			? requireNodeSetValues(args[0])
			: args;
	if (values.length === 0) return Number.NaN;
	let result = kind === "min" ? Number.MAX_VALUE : Number.NEGATIVE_INFINITY;
	for (const value of values) {
		result =
			kind === "min"
				? Math.min(result, toNumber(value, epoch))
				: Math.max(result, toNumber(value, epoch));
	}
	return result;
}

function checklist(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): boolean {
	const min = javaInt32(args[0] ?? Number.NaN, epoch);
	const max = javaInt32(args[1] ?? Number.NaN, epoch);
	const factors =
		args.length === 3 && isXPathNodeSet(args[2])
			? requireNodeSetValues(args[2])
			: args.slice(2);
	const count = factors.filter((factor) => toBoolean(factor)).length;
	return (min < 0 || count >= min) && (max < 0 || count <= max);
}

function weightedChecklist(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): boolean {
	let flags: readonly XPathRuntimeValue[];
	let weights: readonly XPathRuntimeValue[];
	if (args.length === 4 && isXPathNodeSet(args[2]) && isXPathNodeSet(args[3])) {
		flags = requireNodeSetValues(args[2]);
		weights = requireNodeSetValues(args[3]);
		if (flags.length !== weights.length) {
			throw new XPathFunctionArgumentError(
				"weighted-checklist() nodesets must have the same length.",
				"weighted-checklist: nodesets not same length",
			);
		}
	} else {
		flags = args.filter((_, index) => index >= 2 && index % 2 === 0);
		weights = args.filter((_, index) => index >= 3 && index % 2 === 1);
	}
	const min = toNumber(args[0] ?? Number.NaN, epoch);
	const max = toNumber(args[1] ?? Number.NaN, epoch);
	// Core reads each pair's flag and then its weight, whether or not the
	// flag holds (`XPathWeightedChecklistFunc.java::checklistWeighted`), so a
	// weight that is no number fails even beside a false flag.
	let sum = 0;
	for (let index = 0; index < flags.length; index += 1) {
		const flag = toBoolean(flags[index] ?? "");
		const weight = toNumber(weights[index] ?? Number.NaN, epoch);
		if (flag) sum += weight;
	}
	return sum >= min && sum <= max;
}

function count(args: readonly XPathRuntimeValue[]): number {
	const value = args[0];
	if (!isXPathNodeSet(value)) {
		throw new XPathFunctionArgumentError(
			"count() requires a nodeset argument.",
		);
	}
	// Core's invalid-path nodeset has a null backing collection and size() = 0;
	// count() is the one nodeset consumer that does not dereference it.
	return value.validPath ? value.size : 0;
}

function sum(
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): number {
	return requireNodeSetValues(args[0] ?? "").reduce<number>(
		(total, value) => total + toNumber(value, epoch),
		0,
	);
}

function distinctValues(args: readonly XPathRuntimeValue[]): XPathSequence {
	const seen = new Set<string>();
	const values: XPathValue[] = [];
	for (const value of sequenceValues(args[0] ?? "")) {
		const text = xpathToString(value);
		if (seen.has(text)) continue;
		seen.add(text);
		values.push(text);
	}
	return new XPathSequence(values);
}

function sameJavaObject(left: XPathValue, right: string): boolean {
	if (typeof left === "string") return left === right;
	// Java's Object.equals does not coerce numeric, boolean, or Date nodes to
	// the string target used by index-of().
	return false;
}

function indexOf(args: readonly XPathRuntimeValue[]): number | string {
	const values = sequenceValues(args[0] ?? "");
	const target = xpathToString(args[1] ?? "");
	for (let index = 0; index < values.length; index += 1) {
		if (sameJavaObject(values[index] ?? "", target)) return index;
	}
	return "";
}

export const nodeSetJavaRosaFunctions: ReadonlyMap<
	string,
	NodeSetJavaRosaFunction
> = new Map<string, NodeSetJavaRosaFunction>([
	["count", count],
	["sum", sum],
	["distinct-values", distinctValues],
	["index-of", indexOf],
	["concat", concat],
	["join", join],
	["join-chunked", joinChunked],
	["min", (args, epoch) => extrema(args, "min", epoch)],
	["max", (args, epoch) => extrema(args, "max", epoch)],
	["checklist", checklist],
	["weighted-checklist", weightedChecklist],
]);
