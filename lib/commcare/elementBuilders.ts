/** Shared constructors for raw XML values. Emitters build ordered domhandler
 * trees; serializeXml is the sole escaping and whitespace-preservation boundary.
 * Never escape a value before constructing its element or text node. */

import { type ChildNode, Element, Text } from "domhandler";
import type { InstanceSink } from "./xpath/wire/instances";
import { serializeWire } from "./xpath/wire/serialize";
import type { WireExpr, WireMode } from "./xpath/wire/tree";

/** Executable attributes only. A stack query's value, for example, is a URL. */
const XPATH_ATTRIBUTES = {
	bind: [
		"nodeset",
		"relevant",
		"required",
		"constraint",
		"calculate",
		"readonly",
		"jr:constraintMsg",
		"vellum:nodeset",
		"vellum:relevant",
		"vellum:requiredCondition",
		"vellum:constraint",
		"vellum:calculate",
	],
	extra: ["ref", "vellum:ref", "value"],
	response: ["ref", "vellum:ref"],
	setvalue: ["ref", "value", "vellum:ref"],
	output: ["ref", "value", "vellum:value"],
	repeat: ["nodeset", "jr:count", "vellum:nodeset", "vellum:jr__count"],
	group: ["ref", "function"],
	input: ["ref"],
	select: ["ref"],
	select1: ["ref"],
	upload: ["ref"],
	secret: ["ref"],
	trigger: ["ref"],
	range: ["ref"],
	"orx:pollsensor": ["ref"],
	itemset: ["nodeset"],
	label: ["ref"],
	"jr:addEmptyCaption": ["ref"],
	"jr:addCaption": ["ref"],
	value: ["ref"],
	hint: ["ref"],
	help: ["ref"],
	alert: ["ref"],
	sort: ["ref"],
	xpath: ["function"],
	datum: ["nodeset", "value", "function"],
	"instance-datum": ["nodeset", "value", "function"],
	form: ["nodeset", "value", "function"],
	data: ["ref", "nodeset", "exclude"],
	prompt: ["default", "exclude"],
	required: ["test"],
	validation: ["test"],
	assert: ["test"],
	post: ["relevant"],
	create: ["if", "value"],
	push: ["if", "value"],
	clear: ["if", "value"],
	rewind: ["if", "value"],
	command: ["relevant", "if", "value"],
	action: ["relevant", "auto_launch"],
	field: ["relevant"],
	detail: ["relevant", "nodeset"],
	menu: ["relevant"],
} as const;

type XPathElementName = keyof typeof XPATH_ATTRIBUTES;
type XPathAttribute<Name extends string> = Name extends XPathElementName
	? (typeof XPATH_ATTRIBUTES)[Name][number]
	: never;
type RawAttributes<Name extends string> = Record<string, string> &
	Partial<Record<XPathAttribute<Name>, never>>;
export type ObserveWireElement = (
	element: Element,
	expressions: Readonly<Record<string, WireExpr | undefined>>,
) => void;
export interface WireElementContext {
	readonly mode: WireMode;
	readonly instances: InstanceSink;
	readonly observe?: ObserveWireElement;
	/** A nested detail's visibility expression consumes a declaration made
	 * by its physical entry. HQ does not declare an instance from it. */
	readonly detailConditionReads?: InstanceSink;
}

export interface WireElementSpec<Name extends XPathElementName> {
	readonly attributes?: RawAttributes<Name>;
	readonly xpath?: Partial<Record<XPathAttribute<Name>, WireExpr>>;
}

function includesAttribute(
	table: Readonly<Record<string, readonly string[]>>,
	name: string,
	attribute: string,
): boolean {
	return Object.hasOwn(table, name) && table[name].includes(attribute);
}

function rawAttributes(
	name: string,
	attributes: Readonly<Record<string, string>>,
): Record<string, string> {
	for (const attribute of Object.keys(attributes)) {
		if (includesAttribute(XPATH_ATTRIBUTES, name, attribute))
			throw new Error(
				`The <${name}> ${attribute} attribute requires an XPath tree.`,
			);
	}
	return { ...attributes };
}

function attributeMode(mode: WireMode, attribute: string): WireMode {
	if (attribute.startsWith("vellum:")) {
		if (mode.target !== "xform" && mode.target !== "vellum")
			throw new Error("A Vellum shadow belongs to an XForm element.");
		return { target: "vellum", constraint: attribute === "vellum:constraint" };
	}
	return mode.target === "xform" || mode.target === "vellum"
		? { ...mode, constraint: attribute === "constraint" }
		: mode;
}

/** Serialize executable values at their XML slot and accumulate the reads. */
export function xel<const Name extends XPathElementName>(
	name: Name,
	spec: WireElementSpec<NoInfer<Name>>,
	context: WireElementContext,
	children: ChildNode[] = [],
): Element {
	const attributes = rawAttributes(name, spec.attributes ?? {});
	const written = new Set(Object.keys(attributes));
	const claim = (attribute: string) => {
		if (written.has(attribute))
			throw new Error(
				`The <${name}> ${attribute} attribute was supplied more than once.`,
			);
		written.add(attribute);
	};
	const xpath: Readonly<Record<string, WireExpr | undefined>> =
		spec.xpath ?? {};
	for (const [attribute, expression] of Object.entries(xpath)) {
		if (expression === undefined) continue;
		if (!includesAttribute(XPATH_ATTRIBUTES, name, attribute))
			throw new Error(
				`The <${name}> ${attribute} attribute is not an XPath slot.`,
			);
		claim(attribute);
		const printed = serializeWire(
			expression,
			attributeMode(context.mode, attribute),
		);
		if (printed === undefined) continue;
		attributes[attribute] = printed.text;
		if (printed.usesDetailLanguage) {
			if (
				name !== "xpath" ||
				attribute !== "function" ||
				context.mode.target !== "suite"
			)
				throw new Error(
					"A calculated case column’s language value requires a suite XPath variable.",
				);
			children = [
				...children,
				el("variable", { name: "lang" }, [
					el("locale", { id: "lang.current" }),
				]),
			];
		}
		// HQ collects a nested detail's nodeset, variables and field expressions.
		// Its relevance can only read instances already supplied by the entry.
		if (name === "detail" && attribute === "relevant")
			context.detailConditionReads?.add(printed.instances);
		else context.instances.add(printed.instances);
	}
	const element = new Element(name, attributes, children);
	context.observe?.(element, xpath);
	return element;
}

/**
 * Build an XML element with raw attribute values and optional element
 * children. Attribute insertion order is preserved by the serializer, so
 * callers control byte-level attribute sequence by ordering the `attribs`
 * object literal.
 */
export function el<const Name extends string>(
	name: Name,
	attribs: RawAttributes<NoInfer<Name>>,
	children: ChildNode[] = [],
): Element {
	return new Element(name, rawAttributes(name, attribs), children);
}

/**
 * Build a Text node carrying raw character data. The serializer XML-escapes
 * the text exactly once at render time.
 */
export function text(data: string): Text {
	return new Text(data);
}
