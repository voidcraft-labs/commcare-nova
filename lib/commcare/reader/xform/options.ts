import { availableCasesNodeset } from "../../caseOptions";
import {
	bindLookupRead,
	lookupReadNames,
	lookupReadPath,
	recognizedChoiceRef,
} from "../../lookup/readPath";
/**
 * A select's choices: its inline `item`s, or one `itemset` over a lookup table (ordered by
 * one of its columns where the itemset holds a `<sort ref>`) or over
 * the worker's cases in the shape Nova writes for a question's case choices. An itemset's
 * nodeset is read with the XPath grammar, and its filter is registered for the expression
 * stage, never read here.
 */

import type { Element } from "domhandler";
import { isTag } from "domhandler";
import type { Expression } from "@/lib/domain/expression/types";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import {
	type AvailableCasesOptionsSource,
	availableCasePropertyMatchSchema,
	availableCasesOptionsSourceSchema,
	caseOptionsSourceSchema,
} from "@/lib/domain/fields";
import { instanceScanRead } from "@/lib/domain/hqInstanceRead";
import { questionChoiceReadIssue } from "@/lib/domain/lookupRead";
import { selectOptionValueProblemAmong } from "@/lib/domain/selectOptionValue";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { elementNamespace, splitName, XFORMS_NS } from "../../xmlNamespaces";
import {
	type FormSyntax,
	literalInstanceId,
	rootInstance,
} from "../../xpath/formSyntax";
import { instanceForRead } from "../../xpath/instanceSources";
import { casePropertyStep } from "../../xpath/wire/rowScope";
import type { Accounting } from "../accounting";
import { lookupNameRefusal } from "../lookupNames";
import { readFormSyntax, readStoredNameSyntax } from "../syntaxRead";
import type { ReaderLookupCatalog, UnreadTable } from "../types";
import { ownText, type XmlCursor, type XmlNode } from "../xmlCursor";
import type { ControlNode } from "./body";
import { X } from "./claims";
import { sameTree } from "./generated";
import type { DraftField } from "./index";
import { type DataTree, readNodePath, resolveContextPath } from "./model";
import type { ParsedXForm } from "./parse";

/** A select's case choices as the form stage proposes them, decided once the filter is bound. */
export interface CaseChoicesProposal {
	readonly itemset: Element;
	/** The `label` and the `value` the proposal was read from, the only parts of the itemset a
	 *  held reading claims. Core keeps the last `label` and the last `value` an itemset holds
	 *  (`XFormParser.parseItemset`, `ItemSetParsingUtils.setLabel`, `setValue`), so any other is
	 *  left unclaimed and reported. */
	readonly label: Element;
	readonly value: Element;
	readonly sort?: Element;
	readonly sortProperty?: string;
	readonly select: "select1" | "select";
	readonly caseType?: string;
	readonly available?: AvailableCasesOptionsSource;
	readonly labelProperty: string;
	/** Whether the nodeset holds a filter, registered for the expression stage, which claims
	 *  the nodeset with it. */
	readonly filtered: boolean;
}

export interface ReadChoicesInput {
	readonly control: ControlNode;
	readonly field: DraftField;
	readonly tree: DataTree;
	readonly conflictsWithBodyRepeat: (path: readonly string[]) => boolean;
	readonly parsed: ParsedXForm;
	readonly cursor: XmlCursor;
	readonly accounting: Accounting;
	readonly place: HqPlace;
	readonly lookup: ReaderLookupCatalog;
	readonly instanceSources: ReadonlyMap<string, string>;
	readonly scannedInstances: ReadonlySet<string>;
	/** Appends a table the catalog does not hold, handed to project data. */
	readonly unreadTable: (table: UnreadTable) => void;
	/** Notes an instance a choice list's itemset reads, whose declaration the
	 *  read stands for (`provisional.ts::claimDeclarations`). */
	readonly carrierRead: (id: string) => void;
}

/** The entry an instance a choice list's lookup itemset reads is claimed
 *  under: Nova's typed lookup carrier. */
const TYPED_CARRIER =
	"expressions-and-data/item-list-tag-read-through-nova-s-typed-lookup-carriers";

function xformsChildren(
	element: Element,
	parsed: ParsedXForm,
	local: string,
): Element[] {
	return element.children
		.filter(isTag)
		.filter(
			(child) =>
				elementNamespace(child, parsed.scope(child)) === XFORMS_NS &&
				splitName(child.name).local === local,
		);
}

function plain(element: Element, name: string): string | undefined {
	return Object.hasOwn(element.attribs, name)
		? element.attribs[name]
		: undefined;
}

/** Reads a select's choices into `optionsSource`, or the proposal stage 10 decides. */
export function readChoices(
	input: ReadChoicesInput,
): CaseChoicesProposal | undefined {
	const { control, parsed, cursor, place } = input;
	const select = control.tag === "select1" ? "select1" : "select";
	const items = xformsChildren(control.element, parsed, "item");
	const itemsets = xformsChildren(control.element, parsed, "itemset");
	if (items.length > 0 === itemsets.length > 0) {
		const claim = X.choicesBothOrNeither[select];
		if (items.length === 0) input.accounting.finding(claim, place);
		for (const element of [...items, ...itemsets])
			cursor.refuseSubtree(element, claim, place);
		return undefined;
	}
	if (itemsets.length > 1) {
		for (const element of itemsets.slice(1))
			cursor.refuseSubtree(element, X.choicesBothOrNeither[select], place);
	}
	if (items.length > 0) {
		readItems(input, select, items);
		return undefined;
	}
	return readItemset(input, select, itemsets[0] as Element);
}

function readItems(
	input: ReadChoicesInput,
	select: "select1" | "select",
	items: readonly Element[],
): void {
	const { parsed, cursor, place } = input;
	const sites = select === "select1" ? X.choice.single : X.choice.multi;
	const options: { value: string }[] = [];
	const optionItems: Element[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const value = xformsChildren(item, parsed, "value")[0];
		// Core will not parse an item with no `<label>` ("<item> without proper <label>",
		// `XFormParser.parseItem`), as it will not one with no `<value>`.
		const label = xformsChildren(item, parsed, "label")[0];
		if (value === undefined || label === undefined) {
			cursor.refuseSubtree(
				item,
				select === "select1"
					? X.choiceMissingValue.select1Item
					: X.choiceMissingValue.selectItem,
				place,
			);
			continue;
		}
		cursor.take({ element: item }, sites.item).value;
		const text = ownText(value);
		const problem = value.children.some(isTag)
			? "children"
			: selectOptionValueProblemAmong(text, seen);
		if (problem === "children") continue;
		// Only the instance read names what it read; a refused value is never quoted. A choice
		// whose value is refused is refused whole: its label, and the text the label names,
		// stand under the value's refusal.
		const refusal =
			problem === "instance-read"
				? {
						claim: X.choiceValueInstance,
						detail: { name: instanceScanRead(text) ?? text },
					}
				: problem !== undefined
					? { claim: X.choiceValueRefused, detail: undefined }
					: undefined;
		if (refusal !== undefined) {
			cursor.refuseSubtree(value, refusal.claim, place, refusal.detail);
			cursor.refuseSubtree(label, refusal.claim, place, refusal.detail);
		} else {
			const apostrophe = text.includes("'");
			const doubleQuote = text.includes('"');
			const taken = cursor.take(
				{ element: value },
				apostrophe && doubleQuote
					? X.choiceValueBothQuotes[select]
					: apostrophe || doubleQuote
						? X.choiceValueQuote[select]
						: sites.value,
			).value;
			options.push({ value: taken });
			optionItems.push(item);
		}
		seen.add(text);
	}
	input.field.field.optionsSource = { kind: "inline", options };
	input.field.items = optionItems;
}

/** The steps of a chain `instance('<id>')/a/b…`, its last step's predicates apart. */
function instanceChain(node: FormSyntax):
	| {
			readonly id: string;
			readonly steps: readonly string[];
			readonly predicates: readonly FormSyntax[];
	  }
	| undefined {
	const predicates: FormSyntax[] = [];
	let at = node;
	while (at.kind === "filter") {
		predicates.unshift(at.where);
		at = at.base;
	}
	const steps: string[] = [];
	while (at.kind === "child" && !at.descendant) {
		if (at.step.kind !== "name" || at.step.wildcard) return undefined;
		steps.unshift(at.step.name);
		if (at.left === undefined) return undefined;
		at = at.left;
	}
	const id = literalInstanceId(at);
	return id === undefined ? undefined : { id: id.value, steps, predicates };
}

function ungroupSyntax(node: FormSyntax): FormSyntax {
	while (node.kind === "group") node = node.value;
	return node;
}

/** Core's one-argument position() casts its argument to a nodeset.
 * A literal number in a direct predicate or comparison is evaluated
 * for every candidate row. This does not inspect conditional branches. */
function positionOfNumber(predicate: FormSyntax): boolean {
	const node = ungroupSyntax(predicate);
	const directly = (expression: FormSyntax) => {
		const at = ungroupSyntax(expression);
		if (at.kind !== "call" || at.name !== "position" || at.args.length !== 1)
			return false;
		const argument = ungroupSyntax(at.args[0]);
		return (
			argument.kind === "number" ||
			(argument.kind === "negative" &&
				ungroupSyntax(argument.value).kind === "number")
		);
	};
	return (
		directly(node) ||
		(node.kind === "binary" &&
			["=", "!=", "<", "<=", ">", ">="].includes(node.op) &&
			(directly(node.left) || directly(node.right)))
	);
}

/** Core's numeric literals, constant arithmetic and number() return Double.
 * Only fold number() of unsigned decimal text that has no row dependencies. */
function constantLookupPosition(syntax: FormSyntax): number | undefined {
	const node = ungroupSyntax(syntax);
	if (node.kind === "number") return node.value;
	if (
		node.kind === "call" &&
		node.name === "number" &&
		node.args.length === 1
	) {
		const argument = ungroupSyntax(node.args[0]);
		return argument.kind === "string" &&
			/^[0-9]+(?:\.[0-9]+)?$/.test(argument.value)
			? Number(argument.value)
			: undefined;
	}
	if (node.kind !== "binary") return undefined;
	const left = constantLookupPosition(node.left);
	const right = constantLookupPosition(node.right);
	if (left === undefined || right === undefined) return undefined;
	switch (node.op) {
		case "+":
			return left + right;
		case "-":
			return left - right;
		case "*":
			return left * right;
		default:
			return undefined;
	}
}

/** A predicate whose value is a yes or no on every row: a comparison, `and`,
 * `or`, or a call of a Core function that returns a boolean (`not`,
 * `selected`, `starts-with`, `regex`, ...). Core reads any other value it
 * may return as a row position when it is a number
 * (`EvaluationContext.java::expandReferenceAccumulator`). */
function alwaysBooleanPredicate(predicate: FormSyntax): boolean {
	const node = ungroupSyntax(predicate);
	if (node.kind === "binary")
		return ["=", "!=", "<", "<=", ">", ">=", "and", "or"].includes(node.op);
	if (node.kind !== "call") return false;
	const row = functionRow(node.name);
	return row?.surface.kind === "core" && row.returnType === "boolean";
}

/** Keep the compact lookup filter for a predicate that is always a yes or
 * no and for the established fixture ordinal spelling. Any other predicate
 * runs in the full form context: Core decides between an ordinal and a
 * boolean on each row, which only the choice query holds. */
function lookupPredicateText(
	nodeset: string,
	predicate: FormSyntax,
	declared: boolean,
): string | undefined {
	const value = constantLookupPosition(predicate);
	if (declared && value !== undefined && Number.isFinite(value) && value >= 0) {
		return `position() = ${Math.min(Math.trunc(value), 2_147_483_647)}`;
	}
	return alwaysBooleanPredicate(predicate)
		? nodeset.slice(predicate.from, predicate.to)
		: undefined;
}

/** A compact projection names one case leaf. Core skips self node steps. */
function projectionStep(text: string) {
	const read = readFormSyntax(text);
	if (!read.ok || read.node === undefined) return undefined;
	const step = withoutProjectionSelf(ungroupSyntax(read.node));
	if (step === undefined) return undefined;
	const axis = step.kind === "axis" ? step.axis : "child";
	const name = step.kind === "axis" ? step.value : step;
	return (axis === "child" || axis === "attribute") &&
		name.kind === "name" &&
		!name.wildcard
		? { axis, name: name.name }
		: undefined;
}

function withoutProjectionSelf(
	node: FormSyntax,
	atRoot = true,
): FormSyntax | undefined {
	// Core treats current() as a path initializer even when the function
	// is parenthesized. A grouped location path can't initialize a ref.
	const root = atRoot ? ungroupSyntax(node) : node;
	if (
		root.kind === "call" &&
		atRoot &&
		root.name === "current" &&
		root.args.length === 0
	)
		return { kind: "self", from: node.from, to: node.to };
	if (node.kind === "group") return undefined;
	if (
		node.kind === "axis" &&
		node.axis === "self" &&
		node.value.kind === "call" &&
		node.value.name === "node" &&
		node.value.args.length === 0
	)
		return { kind: "self", from: node.from, to: node.to };
	if (node.kind !== "child") return node;
	if (node.left === undefined || node.descendant) return undefined;
	const left = withoutProjectionSelf(node.left, atRoot);
	const right = withoutProjectionSelf(node.step, false);
	if (left?.kind === "self") return right;
	if (right?.kind === "self") return left;
	return undefined;
}

/** Whether a ref calls `jr:itext`. */
function callsItext(text: string): boolean {
	const read = readFormSyntax(text);
	return read.ok && read.node?.kind === "call" && read.node.name === "jr:itext";
}

function readItemset(
	input: ReadChoicesInput,
	select: "select1" | "select",
	itemset: Element,
): CaseChoicesProposal | undefined {
	const { control, parsed, cursor, place, field } = input;
	const label = xformsChildren(itemset, parsed, "label")[0];
	const value = xformsChildren(itemset, parsed, "value")[0];
	const copy = xformsChildren(itemset, parsed, "copy")[0];
	if (label === undefined || (value === undefined && copy === undefined)) {
		cursor.refuseSubtree(
			itemset,
			select === "select1"
				? X.choiceMissingValue.select1Itemset
				: X.choiceMissingValue.selectItemset,
			place,
		);
		return undefined;
	}
	if (copy !== undefined) {
		cursor.refuseSubtree(itemset, X.itemsetCopy, place);
		// The refusal is a fact about the `copy` and the path it copies, where it stands too.
		cursor.within({ element: copy }, X.itemsetCopy, [
			`xform:${select}/itemset/copy`,
		]);
		if (Object.hasOwn(copy.attribs, "ref"))
			cursor.within({ element: copy, attribute: "ref" }, X.itemsetCopy, [
				`xform:${select}/itemset/copy@ref`,
			]);
		return undefined;
	}
	const other = () => {
		cursor.refuseSubtree(itemset, X.otherItemset, place);
		return undefined;
	};
	// One `<sort ref>` in the XForms namespace, the element HQ's form builder writes
	// (Vellum `itemset.js::writeCustomXML`). Core keeps the last of several and reads a
	// sort in any namespace (`XFormParser.parseItemset`), which no Nova source states.
	const sorts = itemset.children
		.filter(isTag)
		.filter((child) => splitName(child.name).local === "sort");
	const sort = xformsChildren(itemset, parsed, "sort")[0];
	if (
		plain(itemset, "sort") !== undefined ||
		sorts.length > 1 ||
		(sorts.length === 1 && sort === undefined)
	)
		return other();
	const nodeset = plain(itemset, "nodeset") ?? "";
	const runtime = readFormSyntax(nodeset);
	const read = runtime.ok ? runtime : readStoredNameSyntax(nodeset);
	const chain =
		read.ok && read.node !== undefined ? instanceChain(read.node) : undefined;
	const labelRef = plain(label, "ref") ?? "";
	const valueRef = value === undefined ? "" : (plain(value, "ref") ?? "");
	const sortRef = sort === undefined ? undefined : (plain(sort, "ref") ?? "");
	const id = read.ok && read.node ? rootInstance(read.node) : undefined;
	if (value === undefined) return other();

	// A lookup table: instance(id)/<tag>_list/<tag>, with at most one predicate.
	const tag = chain?.steps[1];
	const bound =
		id === undefined ? undefined : instanceForRead(id, input.instanceSources);
	const readQuery = () => {
		if (
			id !== undefined &&
			!input.instanceSources.has(id) &&
			!input.scannedInstances.has(id) &&
			!parsed.instances.some((instance) => instance.id === id)
		) {
			cursor.refuseSubtreeAt(
				itemset,
				{ element: itemset, attribute: "nodeset" },
				X.undeclaredChoiceInstance[select],
				place,
				{ name: id },
			);
			return undefined;
		}
		if (id === undefined && read.ok && read.node && control.node) {
			const root = control.node.rootName;
			const ref = readNodePath(nodeset, input.tree, control.node, "pass");
			const path =
				ref.kind === "node" && !ref.attribute
					? ref.node.path
					: ref.kind === "root" && !ref.attribute
						? []
						: resolveContextPath(read.node, control.node.path, root);
			if (
				read.node.kind === "root" ||
				(path && input.conflictsWithBodyRepeat([root, ...path]))
			) {
				cursor.refuseSubtreeAt(
					itemset,
					{ element: itemset, attribute: "nodeset" },
					X.itemsetImplicitRepeat[select],
					place,
				);
				return undefined;
			}
		}
		let rows: Expression;
		if (
			bound?.kind === "native" &&
			bound.id === "casedb" &&
			chain?.steps.length === 2 &&
			chain.steps[0] === "casedb" &&
			chain.steps[1] === "case"
		) {
			rows = { kind: "cases", source: "casedb", where: [] };
		} else if (bound?.kind === "table") {
			const table = input.lookup.table(bound.tag);
			if (!table) {
				cursor.handOffSubtree(itemset, "lookup-table-read", bound.tag);
				input.unreadTable({ tag: bound.tag, place });
				return undefined;
			}
			rows = { kind: "table-rows", tableId: table.tableId, where: [] };
		} else if (bound?.kind === "native" && bound.id === "locations") {
			rows = { kind: "locations", where: [] };
		} else if (bound?.kind === "native" && bound.id === "groups") {
			rows = { kind: "worker-groups", where: [] };
		} else {
			// A provisional session leaf. Binding the actual source resolves its
			// supplier against the complete form and deployment identities.
			rows = {
				kind: "term",
				term: { kind: "session-context", field: "userid" },
			};
		}
		// Stage the row source before binding the projections. All three required
		// members need a path while the next stage builds the provisional form.
		field.field.optionsSource = {
			kind: "query",
			rows,
			rowLabel: rows,
			rowValue: rows,
		};
		const parts = [
			["choice_rows", itemset, "nodeset", nodeset, "rows"],
			["choice_row_label", label, "ref", labelRef, "label"],
			["choice_row_value", value, "ref", valueRef, "value"],
			...(sort === undefined
				? []
				: ([["choice_row_sort", sort, "ref", sortRef ?? "", "sort"]] as const)),
		] as const;
		const claim = X.queriedChoices[select];
		for (const [slot, element, attribute, text, child] of parts) {
			cursor.take({ element }, claim[child]).value;
			field.expressions.push({
				slot,
				at: { element, attribute },
				text,
				key: `xform:${select}/itemset${child === "rows" ? "" : `/${child}`}@${attribute}`,
				mode: { target: "xform", constraint: false },
			});
		}
		return undefined;
	};

	if (
		id !== undefined &&
		chain !== undefined &&
		tag !== undefined &&
		bound?.kind === "table" &&
		bound.tag === tag &&
		chain.steps.length === 2 &&
		chain.steps[0] === `${tag}_list`
	) {
		const table = input.lookup.table(tag);
		if (table === undefined) {
			cursor.handOffSubtree(itemset, "lookup-table-read", tag);
			input.unreadTable({ tag, place });
			return undefined;
		}
		// Each refusal of a ref stands at the ref whose value makes its class, or at its element
		// where it holds none.
		const refOf = (element: Element): XmlNode =>
			Object.hasOwn(element.attribs, "ref")
				? { element, attribute: "ref" }
				: { element };
		if (callsItext(labelRef)) {
			cursor.refuseSubtreeAt(itemset, refOf(label), X.itemsetItextLabel, place);
			return undefined;
		}
		const labelName = lookupReadPath(labelRef, "stored-xml");
		const valueName = lookupReadPath(valueRef, "stored-xml");
		const sortName =
			sortRef === undefined ? undefined : lookupReadPath(sortRef, "stored-xml");
		if (
			labelName === undefined ||
			valueName === undefined ||
			(sort !== undefined && sortName === undefined)
		) {
			if (
				[labelRef, valueRef, ...(sortRef ? [sortRef] : [])].every((ref) =>
					recognizedChoiceRef(ref, table),
				)
			)
				return readQuery();
			cursor.refuseSubtreeAt(
				itemset,
				labelName === undefined
					? refOf(label)
					: valueName === undefined
						? refOf(value)
						: refOf(sort as Element),
				X.itemsetRefShape,
				place,
			);
			return undefined;
		}
		const labelColumn = bindLookupRead(labelName, table);
		const valueColumn = bindLookupRead(valueName, table);
		const sortColumn =
			sortName === undefined ? undefined : bindLookupRead(sortName, table);
		// A ref to a column the table lacks reads blank for every choice on a device: one finding,
		// which the whole itemset stands behind. Its reason is the form parser's for a read of a
		// column the table lacks, so a reader of the account can tell a read of the Project's data
		// that is not there from any other.
		if (
			labelColumn === undefined ||
			valueColumn === undefined ||
			(sortName !== undefined && sortColumn === undefined)
		) {
			cursor.refuseSubtree(itemset, X.itemsetColumn, place, {
				reason: "parse:unknown-column",
			});
			return undefined;
		}
		for (const [names, part, at] of [
			[[tag], "tag", { element: itemset, attribute: "nodeset" }],
			[lookupReadNames(labelName), "column", refOf(label)],
			[lookupReadNames(valueName), "column", refOf(value)],
			...(sortName !== undefined && sort !== undefined
				? ([[lookupReadNames(sortName), "column", refOf(sort)]] as const)
				: []),
		] as const) {
			for (const name of names) {
				const refusal = lookupNameRefusal(name, "lookup_options_source", part);
				if (refusal !== undefined) {
					cursor.refuseSubtreeAt(itemset, at, refusal.claim, place, { name });
					return undefined;
				}
			}
		}
		const unreadable = questionChoiceReadIssue(labelColumn)
			? label
			: questionChoiceReadIssue(valueColumn)
				? value
				: sortColumn !== undefined && questionChoiceReadIssue(sortColumn)
					? sort
					: undefined;
		if (unreadable !== undefined) {
			cursor.refuseSubtreeAt(
				itemset,
				refOf(unreadable),
				X.itemsetRefShape,
				place,
			);
			return undefined;
		}
		if (chain.predicates.length > 1) return readQuery();
		const predicate = chain.predicates[0];
		if (predicate !== undefined && positionOfNumber(predicate)) {
			input.carrierRead(id);
			cursor.refuseSubtreeAt(
				itemset,
				{ element: itemset, attribute: "nodeset" },
				X.itemsetScalarPosition[select],
				place,
			);
			return undefined;
		}
		const filter =
			predicate &&
			lookupPredicateText(
				nodeset,
				predicate,
				parsed.instances.some(
					({ id: name, src }) =>
						name === id && src === `jr://fixture/item-list:${tag}`,
				),
			);
		if (predicate && filter === undefined) return readQuery();
		const labelSites =
			typeof labelColumn === "string" ? X.lookupRefs : X.richLookupRefs;
		const valueSites =
			typeof valueColumn === "string" ? X.lookupRefs : X.richLookupRefs;
		const sites = X.lookupItemset;
		const refs = X.lookupRefs;
		const one = select === "select1";
		input.carrierRead(id);
		if (filter !== undefined)
			field.expressions.push({
				slot: "lookup_options_source",
				text: filter,
				at: { element: itemset, attribute: "nodeset" },
				key: one
					? "xform:select1/itemset@nodeset"
					: "xform:select/itemset@nodeset",
				mode: { target: "xform", constraint: false },
			});
		const claimCompact = () => {
			cursor.take({ element: itemset }, one ? sites.select1 : sites.select)
				.value;
			// The table the itemset reads, at the read, through Nova's typed carrier.
			input.accounting.claimEntry(
				{ element: itemset, attribute: "nodeset" },
				TYPED_CARRIER,
				"instance-scheme:item-list",
				place,
			);
			if (filter === undefined)
				cursor.take(
					{ element: itemset, attribute: "nodeset" },
					one ? sites.select1Nodeset : sites.selectNodeset,
				).value;

			for (const [element, siteElement, siteRef] of [
				[
					label,
					one ? refs.select1Label : refs.selectLabel,
					one ? labelSites.select1LabelRef : labelSites.selectLabelRef,
				],
				[
					value,
					one ? refs.select1Value : refs.selectValue,
					one ? valueSites.select1ValueRef : valueSites.selectValueRef,
				],
			] as const) {
				cursor.take({ element }, siteElement).value;
				cursor.take({ element, attribute: "ref" }, siteRef).value;
			}
			if (sort !== undefined) {
				cursor.take(
					{ element: sort },
					one ? X.itemsetSort.select1 : X.itemsetSort.select,
				).value;
				cursor.take(
					{ element: sort, attribute: "ref" },
					one ? X.itemsetSort.select1Ref : X.itemsetSort.selectRef,
				).value;
			}
		};
		if (filter === undefined) claimCompact();
		else field.filteredChoices = { claimCompact, useQuery: readQuery };
		field.field.optionsSource = {
			kind: "lookup",
			tableId: table.tableId,
			labelColumnId: labelColumn,
			valueColumnId: valueColumn,
			...(sortColumn === undefined ? {} : { sortColumnId: sortColumn }),
		};
		return undefined;
	}

	// The worker's cases, in the shape Nova writes (`caseOptions.ts::caseOptionsNodeset`).
	const valueStep = projectionStep(valueRef);
	if (
		chain !== undefined &&
		runtime.ok &&
		bound?.kind === "native" &&
		bound.id === "casedb" &&
		chain.steps.length === 2 &&
		chain.steps[0] === "casedb" &&
		chain.steps[1] === "case" &&
		chain.predicates.length <= 2 &&
		valueStep?.axis === "attribute" &&
		valueStep.name === "case_id"
	) {
		const labelProperty = projectionStep(labelRef)?.name;
		const sortProperty =
			sortRef === undefined ? undefined : projectionStep(sortRef)?.name;
		if (
			labelProperty === undefined ||
			!matchesCaseChoiceProperty(labelRef, labelProperty) ||
			(sortRef !== undefined &&
				(sortProperty === undefined ||
					!matchesCaseChoiceProperty(sortRef, sortProperty)))
		)
			return readQuery();
		const available = availableCaseFilters(chain.predicates);
		if (
			available !== undefined &&
			sameTree(nodeset, availableCasesNodeset(available))
		) {
			if (select !== "select1") return readQuery();
			const source = availableCasesOptionsSourceSchema.safeParse({
				...available,
				...(labelProperty !== "case_name" && { labelProperty }),
				...(sortProperty !== undefined && { sortProperty }),
			});
			if (!source.success) return readQuery();
			field.field.optionsSource = source.data;
			return {
				itemset,
				label,
				value,
				select,
				labelProperty,
				...(sort !== undefined && { sort }),
				...(sortProperty !== undefined && { sortProperty }),
				available: source.data,
				filtered: false,
			};
		}
		const first = chain.predicates[0];
		const caseType = first && caseTypeTest(first);
		if (caseType === undefined) return readQuery();
		const compact = caseOptionsSourceSchema.safeParse({
			kind: "cases",
			caseType,
			labelProperty,
			...(sortProperty !== undefined && { sortProperty }),
		});
		if (!compact.success) return readQuery();
		const filter = chain.predicates[1];
		if (
			filter !== undefined &&
			lookupPredicateText(nodeset, filter, false) === undefined
		)
			return readQuery();
		if (filter !== undefined)
			field.expressions.push({
				slot: "lookup_options_source",
				text: nodeset.slice(filter.from, filter.to),
				at: { element: itemset, attribute: "nodeset" },
				key:
					select === "select1"
						? "xform:select1/itemset@nodeset"
						: "xform:select/itemset@nodeset",
				mode: { target: "xform", constraint: false },
			});
		if (filter !== undefined) field.filteredChoices = { useQuery: readQuery };
		field.field.optionsSource = compact.data;
		return {
			itemset,
			label,
			value,
			select,
			caseType,
			labelProperty,
			...(sort === undefined ? {} : { sort }),
			...(sortProperty === undefined ? {} : { sortProperty }),
			filtered: filter !== undefined,
		};
	}
	return readQuery();
}

function availableCaseTextEquality(predicate: FormSyntax) {
	while (predicate.kind === "group") predicate = predicate.value;
	if (
		predicate.kind !== "binary" ||
		predicate.op !== "=" ||
		predicate.left.kind !== "name" ||
		predicate.left.wildcard ||
		predicate.right.kind !== "string"
	)
		return undefined;
	return { property: predicate.left.name, text: predicate.right.value };
}

function availableCaseFilters(
	predicates: readonly FormSyntax[],
): AvailableCasesOptionsSource | undefined {
	const source: AvailableCasesOptionsSource = { kind: "available-cases" };
	for (let predicate of predicates) {
		while (predicate.kind === "group") predicate = predicate.value;
		if (
			predicate.kind === "binary" &&
			predicate.op === "=" &&
			predicate.left.kind === "axis" &&
			predicate.left.axis === "attribute" &&
			predicate.left.value.kind === "name" &&
			predicate.left.value.name === "status" &&
			predicate.right.kind === "string" &&
			(predicate.right.value === "open" ||
				predicate.right.value === "closed") &&
			source.status === undefined
		) {
			source.status = predicate.right.value;
			continue;
		}
		if (source.propertyMatch !== undefined) return undefined;
		const pair =
			predicate.kind === "binary" &&
			(predicate.op === "or" || predicate.op === "and")
				? predicate
				: undefined;
		const first = availableCaseTextEquality(pair?.left ?? predicate);
		const other = pair && availableCaseTextEquality(pair.right);
		if (!first || (pair && !other)) return undefined;
		const match = availableCasePropertyMatchSchema.safeParse({
			...first,
			...(pair?.op === "and" && { requireBoth: true as const }),
			...(other && {
				alternateText: other.text,
				...(other.property !== first.property && {
					alternateProperty: other.property,
				}),
			}),
		});
		if (!match.success) return undefined;
		source.propertyMatch = match.data;
	}
	return source;
}

/** `@case_type = '<type>'`, the first predicate Nova writes on a case choices itemset. */
function caseTypeTest(predicate: FormSyntax): string | undefined {
	if (predicate.kind !== "binary" || predicate.op !== "=") return undefined;
	const { left, right } = predicate;
	return left.kind === "axis" &&
		left.axis === "attribute" &&
		left.value.kind === "name" &&
		left.value.name === "case_type" &&
		right.kind === "string"
		? right.value
		: undefined;
}

/** Core builds both external ID nodes from the same Case property. */
function matchesCaseChoiceProperty(ref: string, property: string): boolean {
	const step = projectionStep(ref);
	return (
		step?.name === property &&
		(step.axis === casePropertyStep(property).axis ||
			property === "external_id")
	);
}

/**
 * Settles a case choices proposal once its filter is bound: where the nodeset Nova's own emitter
 * rebuilds from the proposal equals the source's (`same`) and the label ref is the one it prints
 * for the property, the itemset is held; otherwise it is an itemset of another shape. `filtered`
 * is whether the expression stage holds the nodeset with its filter; one with none is claimed
 * here. A held itemset claims the `label` and the `value` the proposal read and nothing else of
 * its children, so a second `label` or `value`, which Core would read in place of the first, is
 * reported at the close.
 */
export function settleCaseChoices(
	cursor: XmlCursor,
	proposal: CaseChoicesProposal,
	place: HqPlace,
	same: boolean,
	filtered: boolean,
): void {
	const { itemset, select, label, value, sort } = proposal;
	// The label ref Nova writes for the property: an attribute for a case's own attributes, a
	// child step for every other property (`builder.ts::buildFieldParts`). A source label that
	// reads the other node of the same name is no case choices of Nova's.
	const labelSame = matchesCaseChoiceProperty(
		plain(label, "ref") ?? "",
		proposal.labelProperty,
	);
	if (!same || !labelSame) {
		cursor.refuseSubtree(itemset, X.otherItemset, place);
		return;
	}
	const one = select === "select1";
	const element = one ? X.caseChoices.select1 : X.caseChoices.select;
	cursor.take({ element: itemset }, element).value;
	if (!filtered)
		cursor.take(
			{ element: itemset, attribute: "nodeset" },
			one ? X.caseChoices.select1Nodeset : X.caseChoices.selectNodeset,
		).value;
	for (const part of [label, value]) {
		cursor.take({ element: part }, element).value;
		cursor.take({ element: part, attribute: "ref" }, element).value;
	}
	if (sort !== undefined) {
		cursor.take(
			{ element: sort },
			one ? X.itemsetSort.select1 : X.itemsetSort.select,
		).value;
		cursor.take(
			{ element: sort, attribute: "ref" },
			one ? X.itemsetSort.select1Ref : X.itemsetSort.selectRef,
		).value;
	}
}
