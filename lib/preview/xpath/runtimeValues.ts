import { CoreUnroundableDateError, type XPathValue } from "./types";

/** One concrete node in an XPath data instance. */
export interface XPathNode {
	readonly instanceId: string | null;
	readonly path: string;
	readonly name: string;
	readonly kind: "element" | "attribute";
	/** Zero-based sibling multiplicity, matching JavaRosa TreeReference. */
	readonly multiplicity: number;
	/** Row in the signed restore, independent of the reader’s traversal order. */
	readonly fixtureSourceIndex?: number;
	readonly fixtureIndexOnlyQuery?: boolean;
	readonly indexedFixtureFields?: readonly string[];
	/** Element held in Core’s plain XML TreeElement. */
	readonly plainFixtureElement?: true;
	readonly fixedFixtureTemplate?: true;
	/** CaseDataInstance checks attributes against its static case schema. */
	readonly strictAttributeTemplate?: true;
	readonly invalidCaseOpenedDate?: true;
	value(): XPathValue;
	parent(): XPathNode | undefined;
	children(name?: string): readonly XPathNode[];
	attributes(name?: string): readonly XPathNode[];
	/** Schema/template traversal used when no live node exists. */
	templateChildren?(name?: string): readonly XPathNode[];
	templateAttributes?(name?: string): readonly XPathNode[];
	/** Exact schema names, including `*`, that cannot always be represented by
	 * a concrete template node. Worker snapshots use these to preserve dynamic
	 * secondary-instance paths across the structured-clone boundary. */
	childTemplateNames?(): readonly string[];
	attributeTemplateNames?(): readonly string[];
	hasChildTemplate(name?: string): boolean;
	hasAttributeTemplate(name?: string): boolean;
	/** JavaRosa removes irrelevant nodes while expanding a nodeset. */
	isRelevant(): boolean;
}

export interface XPathInstance {
	readonly id: string | null;
	root(): XPathNode;
}

/**
 * Whether a path reached a node or template at every step, and where it did
 * not, the instance whose data it missed: `null` for the form's own instance,
 * else the secondary instance's id. A miss in a secondary instance is the
 * data a device holds being empty (no places, a table with no rows), which
 * Core refuses as it refuses any invalid path; Preview presents that as a
 * refusal, never a fault.
 */
export type XPathPathValidity =
	| true
	| {
			readonly missedIn: string | null;
			readonly missingSessionDatum?: true;
			/** The full instance reference. Only consuming the nodeset can fail. */
			readonly reference?: string;
	  };

/**
 * Ordered JavaRosa-shaped nodeset. `validPath` distinguishes a real empty
 * selection from a reference whose authored template path does not exist.
 */
export class XPathNodeSet {
	readonly kind = "nodeset" as const;
	/** Expanded candidates before JavaRosa's final relevance filter. */
	readonly candidates: readonly XPathNode[];
	readonly nodes: readonly XPathNode[];
	/** Schema representatives that survive an empty live selection. */
	readonly schemaNodes: readonly XPathNode[];
	readonly validity: XPathPathValidity;
	/** A lazy direct read can cache a blank case child. Expanding the
	 * nodeset (count, predicates, etc.) alone never performs that read. */
	onEmptyScalar?: () => void;

	constructor(
		candidates: readonly XPathNode[],
		validity: XPathPathValidity | boolean = true,
		schemaNodes: readonly XPathNode[] = candidates,
		readonly batchedFixturePredicate = false,
		/** Field shared by every indexed inequality in the leading batch.
		 * Null when any equality or several fields require record order. */
		readonly fixtureInequalityField?: string | null,
	) {
		this.candidates = candidates;
		this.nodes = candidates.filter((node) => node.isRelevant());
		this.schemaNodes = schemaNodes;
		this.validity =
			validity === true
				? true
				: validity === false
					? { missedIn: null }
					: validity;
	}

	get validPath(): boolean {
		return this.validity === true;
	}

	get size(): number {
		return this.nodes.length;
	}
}

/** Core's provisional Object[] sequence, currently produced by collections. */
export class XPathSequence {
	readonly kind = "sequence" as const;
	readonly values: readonly XPathValue[];

	constructor(values: readonly XPathValue[]) {
		this.values = values;
	}
}

/**
 * Java's `null` as an XPath value: what Core's `date()` gives where
 * `DateUtils.roundDate` refuses a day (`coreDays.ts::coreRoundDay`), a
 * Julian February 29 its date check calls common. Core passes it through
 * `if`, `cond` and `sleep`, `coalesce` skips it as blank
 * (`XpathCoalesceFunc.isNull`), and every other read of it throws
 * (`FunctionUtils.toString`, `toNumeric`, `toBoolean` and `toDate` of null),
 * so unpacking it throws here.
 */
export class XPathCoreNull {
	readonly kind = "core-null" as const;
	/** The value Core rounded, as the refusal names it. */
	readonly what: string;

	constructor(what: string) {
		this.what = what;
	}
}

export function isXPathCoreNull(value: unknown): value is XPathCoreNull {
	return value instanceof XPathCoreNull;
}

export type XPathRuntimeValue =
	| XPathValue
	| XPathNodeSet
	| XPathSequence
	| XPathCoreNull;

export function isXPathNodeSet(value: unknown): value is XPathNodeSet {
	return value instanceof XPathNodeSet;
}

export function isXPathSequence(value: unknown): value is XPathSequence {
	return value instanceof XPathSequence;
}

/** AsyncEntity can display the text of a Core XPathException. Keep it off
 * the error itself: that text can contain case data, and other callers
 * (including the worker) still need Preview's ordinary error and message. */
const coreMessages = new WeakMap<Error, string>();

export function coreXPathException(error: Error, message: string): Error {
	coreMessages.set(error, message);
	return error;
}

export function coreXPathMessage(error: unknown): string | undefined {
	return error instanceof Error ? coreMessages.get(error) : undefined;
}

/** User data outside the domain of an XPath function, as distinct from
 * malformed syntax, fixture acquisition or evaluator failures. */
export class XPathFunctionArgumentError extends Error {
	constructor(message: string, coreMessage?: string) {
		super(message);
		if (coreMessage !== undefined) coreMessages.set(this, coreMessage);
	}
}
export class XPathFunctionRangeError extends RangeError {}

export function isXPathFunctionInputError(error: unknown) {
	return (
		error instanceof XPathFunctionArgumentError ||
		error instanceof XPathFunctionRangeError
	);
}

/** StorageBackedTreeRoot requires a string for its indexed equality lookup. */
export class XPathFixtureIndexTypeError extends Error {
	constructor() {
		super(
			"CommCare needs text on the right side of an indexed lookup comparison.",
		);
		this.name = "XPathFixtureIndexTypeError";
	}
}

function cardinalityMessage(paths: readonly string[]): string {
	return `XPath nodeset has more than one node [${paths.join(";")}]; cannot convert multiple nodes to a raw value. Refine path expression to match only one node.`;
}

/** TreeReference.toString gives every expanded element a one-based index
 * except the first document element. Attributes have no index. */
function expandedReference(node: XPathNode): string {
	const steps: string[] = [];
	let current: XPathNode | undefined = node;
	while (current?.name) {
		const parent: XPathNode | undefined = current.parent();
		if (current.kind === "attribute") steps.push(`@${current.name}`);
		else if (!parent?.name && current.multiplicity === 0)
			steps.push(current.name);
		else steps.push(`${current.name}[${current.multiplicity + 1}]`);
		current = parent;
	}
	const prefix = node.instanceId === null ? "" : `instance(${node.instanceId})`;
	return `${prefix}/${steps.reverse().join("/")}`;
}

/** The one scalar failure a custom validation message may replace with its
 * normal invalid-answer wording. Other evaluation failures stay observable. */
export class XPathNodesetCardinalityError extends Error {
	constructor(paths: readonly string[]) {
		super(cardinalityMessage(paths));
		this.name = "XPathNodesetCardinalityError";
	}
}

/**
 * Core's refusal of a value read through a path that reaches nothing
 * (`XPathNodeset.unpack` / `toArgList` on an invalid nodeset: "Logic
 * references … which is not a valid question or value"). `missedIn` names the
 * secondary instance the path missed, or `null` for the form's own.
 */
export class XPathInvalidPathError extends Error {
	readonly missedIn: string | null;
	readonly missingInstance: boolean;

	constructor(
		missedIn: string | null,
		missingInstance = false,
		readonly missingSessionDatum?: true,
		missingReference?: string,
	) {
		super("XPath references a path that does not exist in the instance.");
		this.name = "XPathInvalidPathError";
		this.missedIn = missedIn;
		this.missingInstance = missingInstance;
		if (missingReference)
			coreMessages.set(
				this,
				missingInstance
					? `Instance referenced by ${missingReference} has not been loaded`
					: `Logic references ${missingReference} which is not a valid question or value.`,
			);
	}
}

/** Core cannot construct DateData for a case's locally invalid opening day. */
export class XPathInvalidCaseOpenedDateError extends Error {
	constructor() {
		super("CommCare cannot read this case’s opening date.");
		this.name = "XPathInvalidCaseOpenedDateError";
	}
}

/** The refusal an invalid nodeset raises when a value is read from it. */
export function invalidPathError(nodeset: XPathNodeSet): XPathInvalidPathError {
	const miss = nodeset.validity === true ? undefined : nodeset.validity;
	return new XPathInvalidPathError(
		miss?.missedIn ?? null,
		false,
		miss?.missingSessionDatum,
		miss?.reference,
	);
}

/** Mirrors XPathNodeset.unpack(): empty → blank, singleton → value, many → error. */
export function unpackXPathRuntimeValue(value: XPathRuntimeValue): XPathValue {
	return unpackForConversion(value);
}

const nullConversion = {
	string: "attempt to cast null value to string",
	number: "converting 'null' to numeric",
	boolean: "converting to boolean",
	date: "converting unexpected type null to date",
};
const sequenceConversion = {
	string: "converting object of type class [Ljava.lang.Object; to string",
	// Object.toString appends an identity hash that only the JVM knows.
	number: "converting '[Ljava.lang.Object;' to numeric",
	boolean: "converting to boolean",
	date: "converting unexpected type [Ljava.lang.Object; to date",
};

/** FunctionUtils.unpack passes Object[] and Java null through. Which
 * conversion consumes one determines the exception Core raises. */
export function unpackForConversion(
	value: XPathRuntimeValue,
	target?: keyof typeof nullConversion,
): XPathValue {
	if (isXPathSequence(value)) {
		throw new XPathFunctionArgumentError(
			"XPath sequence cannot be converted to a scalar value.",
			target === undefined ? undefined : sequenceConversion[target],
		);
	}
	if (isXPathCoreNull(value)) {
		const error = new CoreUnroundableDateError(value.what);
		if (target === undefined) throw error;
		throw coreXPathException(error, nullConversion[target]);
	}
	if (!isXPathNodeSet(value)) return value;
	if (!value.validPath) throw invalidPathError(value);
	if (value.nodes.length === 0) {
		value.onEmptyScalar?.();
		return "";
	}
	if (value.nodes.length > 1) {
		throw coreXPathException(
			new XPathNodesetCardinalityError(value.nodes.map((node) => node.path)),
			cardinalityMessage(value.nodes.map(expandedReference)),
		);
	}
	return value.nodes[0]?.value() ?? "";
}
