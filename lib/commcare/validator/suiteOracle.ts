/** Selected Core suite parser rules and Nova static emission joins.
 * Native SuiteOracleRuntimeTest consumes the external-wire corpus, installs
 * fixture data, evaluates locale titles and probes actual session scope.
 * The guard is intentionally stricter for broken joins or silent fallbacks;
 * neither its finite corpus nor the compiler corpus proves totality.
 */

import { type AnyNode, type Document, type Element, isTag } from "domhandler";
import { getAttributeValue, getChildren } from "domutils";
import {
	isParseableXPath,
	isPathExpression,
} from "@/lib/commcare/xform/pathExpression";
import { parser } from "@/lib/commcare/xpath";
import {
	groupsInstance,
	locationsInstance,
} from "@/lib/commcare/xpath/wire/instances";
import { tryParseXml } from "../xmlParse";
import {
	alwaysReadLookupInstances,
	evaluableInstances,
	readFormSyntax,
} from "../xpath/formSyntax";
import {
	type ValidationError,
	type ValidationLocation,
	validationError,
} from "./errors";

/** Core only gets instances from the active entry/menu and frame. Nova's
 * emitted entries declare their dependencies; no id is globally ambient. */
function findAll(
	predicate: (element: Element) => boolean,
	roots: readonly AnyNode[],
): Element[] {
	const result: Element[] = [];
	const visit = (nodes: readonly AnyNode[]) => {
		for (const node of nodes) {
			if (!isTag(node)) continue;
			if (predicate(node)) result.push(node);
			if (node.name !== "fixture" && node.name !== "instance") {
				visit(node.children);
			}
		}
	};
	visit(roots);
	return result;
}

/** Read the emitted bytes independently of the wire tree and serializer.
 * Only a complete, one-literal-argument instance() call is a static read;
 * instance-looking prose and malformed expressions contribute no reads.
 * Shared only by the two wire oracles, never by an emitter. */
export function collectOracleInstanceRefs(source: string): Set<string> {
	const ids = new Set<string>();
	const cursor = parser.parse(source).cursor();
	do {
		if (cursor.type.isError) return new Set();
		if (cursor.name !== "Invoke") continue;
		const name = cursor.node.firstChild;
		if (
			name?.name !== "FunctionName" ||
			source.slice(name.from, name.to) !== "instance"
		) {
			continue;
		}
		const argumentsNode = name.nextSibling;
		if (argumentsNode?.name !== "ArgumentList") continue;
		const argumentsFound = [];
		for (
			let argument = argumentsNode.firstChild;
			argument !== null;
			argument = argument.nextSibling
		) {
			if (argument.name !== "(" && argument.name !== ")") {
				argumentsFound.push(argument);
			}
		}
		if (argumentsFound.length !== 1) continue;
		const argument = argumentsFound[0];
		if (argument.name !== "StringLiteral") continue;
		const literal = source.slice(argument.from, argument.to);
		const quote = literal[0];
		ids.add(literal.slice(1, -1).split(`${quote}${quote}`).join(quote));
	} while (cursor.next());
	return ids;
}
/** Nova emits ASCII integer spellings. Core accepts a leading sign and rejects
 * values outside signed 32-bit range. */
function isWireInteger(value: string): boolean {
	return (
		/^[+-]?\d+$/.test(value) &&
		Number(value) >= -2147483648 &&
		Number(value) <= 2147483647
	);
}

/** Stack-operation tags Core's `StackOpParser` accepts. */
const VALID_STACK_OPS: ReadonlySet<string> = new Set([
	"create",
	"push",
	"clear",
]);

/** `<sort direction>` enum per `DetailFieldParser::parseSort`. */
const VALID_SORT_DIRECTIONS: ReadonlySet<string> = new Set([
	"ascending",
	"descending",
]);

/** `<sort type>` enum per `DetailFieldParser::parseSort`. */
const VALID_SORT_TYPES: ReadonlySet<string> = new Set([
	"int",
	"double",
	"string",
]);

/** `<sort blanks>` enum per `DetailFieldParser::parseBlanksPreference`. */
const VALID_SORT_BLANKS: ReadonlySet<string> = new Set(["first", "last"]);

// ── Shared structural model ────────────────────────────────────────

/**
 * An entry-like top-level element (`<entry>` or `<remote-request>`) plus the
 * instance ids declared directly on it. CommCare resolves an `instance('foo')`
 * reference appearing inside the element against the element's own `<instance>`
 * declarations so instance scope is per-entry,
 * not global.
 */
interface EntryScope {
	/** The `<entry>` / `<remote-request>` element. */
	readonly element: Element;
	/** Instance ids declared on this element via `<instance id="...">`. */
	readonly declaredInstances: ReadonlySet<string>;
}

/**
 * A menu, the command ids it references, and its directly declared instances.
 * Core combines these records with the first entry selected for a command id
 * when it constructs the restricted relevance-evaluation context.
 */
interface MenuScope {
	readonly element: Element;
	readonly id: string | undefined;
	readonly root: string | undefined;
	readonly commandIds: readonly string[];
	readonly declaredInstances: ReadonlySet<string>;
}

/**
 * The model every invariant reads off, built once per suite by a single DOM
 * walk so the oracle never re-traverses the tree per check.
 */
interface SuiteModel {
	/** Parsed document (well-formedness already proven by the strict gate). */
	readonly doc: Document;
	/** The `<suite>` root element. */
	readonly suite: Element;
	/** Every `<detail id>` value present in the suite. */
	readonly detailIds: ReadonlySet<string>;
	/**
	 * Every command id an `<entry>` / `<remote-request>` / `<view>` defines —
	 * the resolution target for a `<menu>` command reference (C2-1).
	 */
	readonly commandIds: ReadonlySet<string>;
	/** The entry-like scopes, each with its declared instance set (C2-4). */
	readonly entryScopes: readonly EntryScope[];
	/** Every menu and the declarations Core uses to build relevance scopes. */
	readonly menuScopes: readonly MenuScope[];
	/** Last direct entry/view definition for each command id. */
	readonly directCommandInstanceScopes: ReadonlyMap<string, EntryScope>;
	/**
	 * For each `<detail id>`, the entry scopes that load it (via a `<datum
	 * detail-select>` / `detail-confirm>` naming the id). A detail's
	 * `instance(...)` refs resolve against the SPECIFIC entry that loads it, so
	 * the C2-4 detail check intersects every referrer's declared instances —
	 * a ref must resolve in EVERY scope the detail is reachable from. A detail
	 * with no referrers is absent from this map (its refs resolve against
	 * nothing, so it's skipped rather than checked against the empty
	 * intersection).
	 */
	readonly detailReferrers: ReadonlyMap<string, readonly EntryScope[]>;
}

/**
 * Collect the instance ids declared on an entry-like element. Mirrors Core's
 * per-entry instance resolution: an `instance('foo')` inside the element
 * resolves against THESE declarations rather than a
 * global table.
 */
function collectDeclaredInstances(entry: Element): Set<string> {
	const ids = new Set<string>();
	for (const inst of getChildren(entry)) {
		if (!isTag(inst) || inst.name !== "instance") continue;
		const id = getAttributeValue(inst, "id");
		if (id) ids.add(id);
	}
	return ids;
}

// ── Path / locale / instance helpers ───────────────────────────────

/**
 * Locale ids referenced by `<locale id="...">` elements anywhere under `root`.
 * Used by the C2-6 locale-resolution check against the emitted app_strings set.
 */
function collectLocaleRefs(root: Element | Document): string[] {
	const ids: string[] = [];
	for (const el of findAll((e) => e.name === "locale", root.children)) {
		const id = getAttributeValue(el, "id");
		if (id) ids.push(id);
	}
	return ids;
}

/**
 * The XPath strings carried by `<xpath function="...">` elements anywhere under
 * `root`. These are the detail-template / header / sort display expressions —
 * all ANY-expression surfaces whose validity + instance refs the oracle checks.
 */
function collectXPathFunctions(root: Element | Document): string[] {
	const out: string[] = [];
	for (const el of findAll((e) => e.name === "xpath", root.children)) {
		const fn = getAttributeValue(el, "function");
		if (fn !== undefined) out.push(fn);
	}
	return out;
}

// ── Category 1 — datum value/nodeset (C1-1/C1-2/C2-8) ──────────────

/**
 * Whether a `<datum>`'s nearest meaningful ancestor is a stack frame
 * (`<create>` / `<push>`) rather than a `<session>`. The two contexts route
 * through different Core parsers with different contracts, so the datum check
 * must discriminate them by walking the parent chain. A datum directly under
 * `<session>` is a session datum (`SessionDatumParser`); one under a stack op
 * is a stack-frame step (`StackFrameStepParser`).
 */
function isStackFrameDatum(datum: Element): boolean {
	for (let p = datum.parent; p !== null; p = p.parent) {
		if (!isTag(p)) continue;
		if (p.name === "create" || p.name === "push") return true;
		if (p.name === "session" || p.name === "entry") return false;
	}
	return false;
}

/**
 * `<datum>` value + nodeset checks, faithful to the two Core parsers that read
 * a `<datum>` and their distinct contracts.
 *
 * SESSION datums (`commcare-core .../xml/SessionDatumParser.java::parse`):
 *   - With `@function` present → `ComputedDatum`: carries neither `nodeset` nor
 *     `value`; nothing is required.
 *   - Otherwise → `EntityDatum`: `nodeset` is REQUIRED — the parser throws
 *     `InvalidStructureException("Expected @nodeset…")` when absent — and routes
 *     through `XPathReference.getPathExpr` (PATH). `value` is NOT required
 *     (read with `getAttributeValue`, may be null); when present it must be a
 *     PATH (lazily through `getPathExpr` at `EntityDatum::getEntityFromID`,
 *     C2-8). The earlier version of this check had the requirement INVERTED
 *     (required `value`, treated `nodeset` as optional).
 *
 * STACK-FRAME datums (`commcare-core .../xml/StackFrameStepParser.java::
 * parseValue`): `value` is REQUIRED (the `@value` attribute or direct child
 * text) and parsed as ANY XPath through `XPathParseTool` — NOT a PATH. No
 * nodeset. (Child-text values are out of the oracle's scope; Nova only emits
 * the `@value` attribute form.)
 */
function checkDatums(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const datum of findAll(
		(el) => el.name === "datum" || el.name === "instance-datum",
		model.doc.children,
	)) {
		const datumId = getAttributeValue(datum, "id") ?? "(unnamed)";
		const value = getAttributeValue(datum, "value");
		const nodeset = getAttributeValue(datum, "nodeset");

		if (isStackFrameDatum(datum)) {
			// Stack-frame datum: `value` required, ANY-XPath. No nodeset contract.
			if (value === undefined) {
				errors.push(
					validationError(
						"SUITE_DATUM_NO_VALUE",
						"app",
						`The suite has a stack-frame <datum id="${datumId}"> with no value attribute. CommCare requires a stack datum to carry the expression that computes its value. This is a bug in the suite generator.`,
						loc,
					),
				);
			} else if (!isParseableXPath(value)) {
				errors.push(
					validationError(
						"SUITE_DATUM_NON_PATH_VALUE",
						"app",
						`The suite has a stack-frame <datum id="${datumId}" value="${value}"> whose value doesn't parse as valid XPath. CommCare evaluates a stack datum's value and rejects the suite when it can't parse it. Look at how this stack datum's value was built. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
			continue;
		}

		// Session datum. A `<datum function=…>` (ComputedDatum) requires nothing;
		// the entity-datum contract below only applies when `function` is absent.
		const computed = getAttributeValue(datum, "function");
		if (computed !== undefined) {
			if (!isParseableXPath(computed))
				errors.push(
					validationError(
						"SUITE_INVALID_XPATH",
						"app",
						"The suite has an invalid computed selection expression.",
						loc,
					),
				);
			continue;
		}

		// Entity datum: `nodeset` REQUIRED + PATH.
		if (nodeset === undefined) {
			errors.push(
				validationError(
					"SUITE_DATUM_NO_NODESET",
					"app",
					`The suite has a session <datum id="${datumId}"> with no nodeset attribute. CommCare requires an entity datum to declare the case set it selects from, and rejects the suite at parse when it's absent. This is a bug in the suite generator.`,
					loc,
				),
			);
		} else if (!isPathExpression(nodeset)) {
			errors.push(
				validationError(
					"SUITE_DATUM_NON_PATH_NODESET",
					"app",
					`The suite has a session <datum id="${datumId}" nodeset="${nodeset}"> whose nodeset isn't a location path. CommCare parses a datum nodeset as a node reference and rejects anything that isn't a path. Look at how this datum's nodeset was built. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		// Entity datum: `value` OPTIONAL, but a PATH when present (C2-8).
		if (value !== undefined && !isPathExpression(value)) {
			errors.push(
				validationError(
					"SUITE_DATUM_NON_PATH_VALUE",
					"app",
					`The suite has a session <datum id="${datumId}" value="${value}"> whose value isn't a location path. CommCare parses an entity datum's value as a node reference and rejects anything that isn't a path. Look at how this datum's value was built. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Category 1 — detail structure (C1-8/9/10) ──────────────────────

/**
 * `<detail>` structural checks (C1-8 / C1-9 / C1-10). Core's `DetailParser`
 * requires a `<title>` opener; `DetailFieldParser` requires every `<field>` to
 * carry a `<header>` and a `<template>`. A detail missing any of these throws
 * `InvalidStructureException` at parse — the device rejects the whole suite.
 *
 * Nested details (a `<detail>` whose children are `<detail>` blocks rather than
 * `<field>`s — the tabbed long-detail shape) carry their fields one level
 * deeper; Nova doesn't emit nested details today, so this checks the direct
 * `<field>` children of every `<detail>`.
 */
function checkDetails(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const detail of findAll(
		(el) => el.name === "detail",
		model.doc.children,
	)) {
		const detailId = getAttributeValue(detail, "id") ?? "(unnamed)";
		const children = getChildren(detail).filter((c): c is Element => isTag(c));

		// C1-8: a detail must open with a `<title>` (DetailParser requires it
		// before any field). A `<detail>` that nests sub-`<detail>` blocks
		// (tabbed long detail) carries its own title too.
		const hasTitle = children[0]?.name === "title";
		if (!hasTitle) {
			errors.push(
				validationError(
					"SUITE_DETAIL_NO_TITLE",
					"app",
					`The suite has a <detail id="${detailId}"> with no <title>. CommCare requires every detail to open with a title element. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		// C1-9 / C1-10: every `<field>` carries a `<header>` AND a `<template>`.
		for (const field of children.filter((c) => c.name === "field")) {
			const fieldChildren = getChildren(field).filter((c): c is Element =>
				isTag(c),
			);
			if (!fieldChildren.some((c) => c.name === "header")) {
				errors.push(
					validationError(
						"SUITE_FIELD_NO_HEADER",
						"app",
						`The suite has a <field> in <detail id="${detailId}"> with no <header>. CommCare requires every detail field to declare a header. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
			if (!fieldChildren.some((c) => c.name === "template")) {
				errors.push(
					validationError(
						"SUITE_FIELD_NO_TEMPLATE",
						"app",
						`The suite has a <field> in <detail id="${detailId}"> with no <template>. CommCare requires every detail field to declare a template. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
			errors.push(...checkFieldStyle(fieldChildren, detailId, loc));
		}

		// C1-11: a `<group>` carries a parseable `function`, and a
		// `header-rows` that parses as an integer when present.
		for (const group of children.filter((c) => c.name === "group")) {
			errors.push(...checkDetailGroup(group, detailId, loc));
		}

		// A short detail's select button text and empty-list text each name
		// one locale id; C2-6 holds that every language's table defines it.
		for (const block of children.filter(
			(c) => c.name === "select_text" || c.name === "no_items_text",
		)) {
			if (detailTextLocaleId(block) === undefined) {
				errors.push(
					validationError(
						"SUITE_DETAIL_TEXT_INVALID",
						"app",
						`The suite has a <${block.name}> in <detail id="${detailId}"> that holds no <text> naming a locale id. CommCare reads it as the detail's ${block.name === "select_text" ? "select button" : "empty-list"} text, which HQ's build always gives a locale. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}
	}

	return errors;
}

/** The locale id a `<select_text>` or `<no_items_text>` block's one `<text>` names. */
function detailTextLocaleId(block: Element): string | undefined {
	const texts = getChildren(block).filter(
		(child): child is Element => isTag(child) && child.name === "text",
	);
	if (texts.length !== 1) return undefined;
	const locales = getChildren(texts[0]).filter(
		(child): child is Element => isTag(child) && child.name === "locale",
	);
	if (locales.length !== 1) return undefined;
	const id = getAttributeValue(locales[0], "id");
	return id === undefined || id === "" ? undefined : id;
}

/**
 * `<group>` structural checks (C1-11).
 * `commcare-core/.../org/commcare/xml/DetailGroupParser.java::DetailGroupParser.parse`
 * throws `InvalidStructureException` on exactly two things: a missing
 * `function`, and a `header-rows` that is present and not an integer
 * (`Integer.parseInt`'s `NumberFormatException` is caught and rethrown
 * as a structured error, unlike `GridParser`'s). It validates the
 * function with `XPathParseTool.parseXPath` and nothing else, so any
 * parseable expression is accepted — the narrowing to a case index is
 * Nova's own and lives in the domain schema, not here.
 *
 * An ABSENT `header-rows` parses clean and silently takes the client's
 * fallback of `1`, so it is not a parse error. Nova nonetheless always
 * writes it, because HQ's model defaults the same slot to `2`; the
 * emitter's own contract covers that and this oracle covers the device.
 */
function checkDetailGroup(
	group: Element,
	detailId: string,
	loc: ValidationLocation,
): ValidationError[] {
	const fn = getAttributeValue(group, "function");
	if (fn === undefined || fn.trim().length === 0) {
		return [
			validationError(
				"SUITE_DETAIL_GROUP_INVALID",
				"app",
				`The suite has a <group> in <detail id="${detailId}"> with no function attribute. CommCare requires the grouping expression and rejects the whole suite without it. This is a bug in the suite generator.`,
				loc,
				{ detailId },
			),
		];
	}
	if (!isParseableXPath(fn)) {
		return [
			validationError(
				"SUITE_DETAIL_GROUP_INVALID",
				"app",
				`The suite has a <group> in <detail id="${detailId}"> whose function ${JSON.stringify(fn)} is not parseable XPath. CommCare parses the grouping expression while it installs the app and rejects the whole suite when it cannot. This is a bug in the suite generator.`,
				loc,
				{ detailId },
			),
		];
	}
	const headerRows = getAttributeValue(group, "header-rows");
	if (headerRows !== undefined && !isWireInteger(headerRows)) {
		return [
			validationError(
				"SUITE_DETAIL_GROUP_INVALID",
				"app",
				`The suite has a <group> in <detail id="${detailId}"> whose header-rows attribute ${JSON.stringify(headerRows)} is not a whole number. CommCare reads it as an integer and rejects the whole suite when it cannot. This is a bug in the suite generator.`,
				loc,
				{ detailId },
			),
		];
	}
	return [];
}

/**
 * `<style>` / `<grid>` structural check.
 *
 * `<style>` and `<grid>` are one indivisible unit at parse.
 * `DetailFieldParser::parseStyle` constructs a `StyleParser` and then a
 * `GridParser` unconditionally whenever a `<style>` element is present, and
 * `GridParser::parse` opens with `checkNode("grid")` before reading all four
 * coordinates through UNGUARDED `Integer.parseInt` calls. Two distinct
 * failures follow, and both take the whole suite down at install:
 *
 *   - a `<style>` whose first child is not `<grid>` throws
 *     `InvalidStructureException` from `checkNode`, and
 *   - a `<grid>` missing any one of `grid-x` / `grid-y` / `grid-width` /
 *     `grid-height` throws a raw `NumberFormatException` that escapes the
 *     parser's structured-error path entirely, so the device reports it as a
 *     crash rather than a bad app.
 *
 * A non-integer value is the same `NumberFormatException`, so the check
 * validates the spelling as well as the presence.
 *
 * CCHQ can emit both broken shapes — its custom-tile branch builds a `Style`
 * when ANY of the four coordinates is non-null rather than all four — which is
 * why this oracle exists even though Nova's `TileCell` carries the four as one
 * required object. It is a generator tripwire, never a user gate.
 */
function checkFieldStyle(
	fieldChildren: readonly Element[],
	detailId: string,
	loc: ValidationLocation,
): ValidationError[] {
	const style = fieldChildren.find((c) => c.name === "style");
	if (style === undefined) return [];

	const styleChildren = getChildren(style).filter((c): c is Element =>
		isTag(c),
	);
	const grid = styleChildren.find((c) => c.name === "grid");
	if (grid === undefined || styleChildren[0]?.name !== "grid") {
		return [
			validationError(
				"SUITE_FIELD_STYLE_INVALID",
				"app",
				`The suite has a <style> in <detail id="${detailId}"> whose first child is not <grid>. CommCare parses <style> and <grid> as one unit and rejects the whole suite when the pair is broken. This is a bug in the suite generator.`,
				loc,
				{ detailId },
			),
		];
	}

	const missing: string[] = [];
	for (const attr of ["grid-x", "grid-y", "grid-width", "grid-height"]) {
		const value = getAttributeValue(grid, attr);
		if (value === undefined || !isWireInteger(value)) missing.push(attr);
	}
	if (missing.length === 0) return [];
	return [
		validationError(
			"SUITE_FIELD_STYLE_INVALID",
			"app",
			`The suite has a <grid> in <detail id="${detailId}"> whose ${missing.join(", ")} ${missing.length === 1 ? "attribute is" : "attributes are"} missing or not a whole number. CommCare reads all four grid coordinates as integers with no guard, so any one of them missing crashes the device while it installs the app. This is a bug in the suite generator.`,
			loc,
			{ detailId, missing: missing.join(",") },
		),
	];
}

// ── Category 1 — entry / remote-request / query / post (C1-3..7/16) ─

/**
 * `<entry>` / `<remote-request>` structural checks.
 *
 *   - C1-7: every `<entry>` defines display text (a `<command>` with a
 *     `<text>` / `<display>`, or a bare `<text>`). Core's `EntryParser`
 *     requires the entry name up front.
 *   - C1-6: a `<remote-request>` must contain a `<post>` (raw RuntimeException
 *     otherwise).
 *   - C1-5 / C1-16: `<post>` requires a `url`; its optional `relevant` must be
 *     valid XPath.
 *   - C1-3 / C1-4: a `<query>` requires `url` + `storage-instance`.
 */
function checkEntries(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	// C1-7: every `<entry>` carries display text. Core builds the entry's
	// command text from a `<command><text>` / `<display>` or a direct `<text>`;
	// an entry with neither has no name to render in the menu.
	for (const entry of findAll(
		(el) => el.name === "entry",
		model.doc.children,
	)) {
		if (!entryHasDisplayText(entry)) {
			errors.push(
				validationError(
					"SUITE_ENTRY_NO_DISPLAY",
					"app",
					`The suite has an <entry> with no display text, no <command> text and no <text>. CommCare needs every entry to declare what to show in the menu. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	// C1-6 + post checks: a `<remote-request>` must contain a `<post>`; an
	// `<entry>` may carry one (the claim of a menu whose forms read the
	// search), parsed by the same `EntryParser::parsePost`.
	for (const rr of findAll(
		(el) => el.name === "remote-request" || el.name === "entry",
		model.doc.children,
	)) {
		const posts = getChildren(rr).filter(
			(c): c is Element => isTag(c) && c.name === "post",
		);
		if (posts.length === 0 && rr.name === "remote-request") {
			errors.push(
				validationError(
					"SUITE_REMOTE_REQUEST_NO_POST",
					"app",
					`The suite has a <remote-request> with no <post>. CommCare requires a remote-request to declare the post that claims the selected case. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
		for (const post of posts) {
			// C1-5: `<post>` requires a url.
			if (getAttributeValue(post, "url") === undefined) {
				errors.push(
					validationError(
						"SUITE_POST_NO_URL",
						"app",
						`The suite has a <post> with no url attribute. CommCare needs the post to name the endpoint it submits to. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
			// C1-16: `<post relevant>`, when present, must be valid XPath.
			const relevant = getAttributeValue(post, "relevant");
			if (relevant !== undefined && !isParseableXPath(relevant)) {
				errors.push(
					validationError(
						"SUITE_INVALID_XPATH",
						"app",
						`The suite has a <post relevant="${relevant}"> whose expression doesn't parse as valid XPath. CommCare evaluates the post's relevant condition and rejects the suite when it can't parse it. Look at how this claim guard was built. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}
	}

	// A `<query>` inside a stack frame is a different element
	// (`StackFrameStepParser::parseQuery`): it needs `id` and a `value`
	// `java.net.URL` accepts, and carries `<data>` children only.
	for (const query of findAll(
		(el) => el.name === "query" && isStackFrameChild(el),
		model.doc.children,
	)) {
		if (getAttributeValue(query, "id") === undefined) {
			errors.push(
				validationError(
					"SUITE_STACK_QUERY_INVALID",
					"app",
					`The suite has a stack <query> with no id attribute. CommCare names the results instance the frame's query fills by that id. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
		const value = getAttributeValue(query, "value");
		if (value === undefined || !URL.canParse(value)) {
			errors.push(
				validationError(
					"SUITE_STACK_QUERY_INVALID",
					"app",
					`The suite has a stack <query> whose value "${value ?? ""}" is not a URL. CommCare parses the value as the endpoint the frame fetches the case from and rejects the suite otherwise. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	// C1-3 / C1-4: every session `<query>` requires url + storage-instance.
	for (const query of findAll(
		(el) => el.name === "query" && !isStackFrameChild(el),
		model.doc.children,
	)) {
		if (
			getAttributeValue(query, "url") === undefined ||
			!URL.canParse(getAttributeValue(query, "url") ?? "")
		) {
			errors.push(
				validationError(
					"SUITE_QUERY_NO_URL",
					"app",
					`The suite has a <query> with no url attribute. CommCare needs the query to name the search endpoint it calls. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
		if (getAttributeValue(query, "storage-instance") === undefined) {
			errors.push(
				validationError(
					"SUITE_QUERY_NO_STORAGE_INSTANCE",
					"app",
					`The suite has a <query> with no storage-instance attribute. CommCare needs the query to name the instance its results land in. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

/** Whether the element is a direct child of a stack frame (`<push>` / `<create>`). */
function isStackFrameChild(el: Element): boolean {
	const parent = el.parent;
	return (
		parent !== null &&
		isTag(parent) &&
		(parent.name === "push" || parent.name === "create")
	);
}

/**
 * Whether an `<entry>` declares display text. Core accepts either a
 * `<command>` carrying a `<text>` / `<display>` child, or a direct `<text>` on
 * the entry. A `<command>` with no text and no display fails the entry-name
 * requirement.
 */
function entryHasDisplayText(entry: Element): boolean {
	for (const child of getChildren(entry)) {
		if (!isTag(child)) continue;
		if (child.name === "text") return true;
		if (child.name === "command") {
			const cmdChildren = getChildren(child).filter((c): c is Element =>
				isTag(c),
			);
			if (cmdChildren.some((c) => c.name === "text" || c.name === "display")) {
				return true;
			}
		}
	}
	return false;
}

// ── Category 1 — prompts (C1-17) ───────────────────────────────────

/**
 * `<prompt>` checks (C1-17): every prompt carries a `key`, and keys are unique
 * within their `<query>`. Core's `QueryPromptParser` keys the prompt table on
 * `@key`; a missing key has nothing to bind, and a duplicate key silently
 * last-writer-wins.
 *
 * `<prompt default>` validity is covered by the generic ANY-XPath sweep
 * (`checkXPathSurfaces`) — `@default` is one of the attributes collected there.
 */
function checkPrompts(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const query of findAll(
		(el) => el.name === "query",
		model.doc.children,
	)) {
		const seenKeys = new Set<string>();
		for (const prompt of findAll(
			(el) => el.name === "prompt",
			query.children,
		)) {
			const key = getAttributeValue(prompt, "key");
			if (key === undefined) {
				errors.push(
					validationError(
						"SUITE_PROMPT_NO_KEY",
						"app",
						`The suite has a <prompt> with no key attribute. CommCare binds each search prompt's typed value by its key, so a key-less prompt can't be reached. This is a bug in the suite generator.`,
						loc,
					),
				);
				continue;
			}
			if (seenKeys.has(key)) {
				errors.push(
					validationError(
						"SUITE_PROMPT_DUPLICATE_KEY",
						"app",
						`The suite declares two <prompt> elements with key "${key}" in one <query>. CommCare keeps only the last one. This is a bug in the suite generator.`,
						loc,
					),
				);
			} else {
				seenKeys.add(key);
			}
		}
	}

	return errors;
}

// ── Category 1 — stack ops (C1-19) ─────────────────────────────────

/**
 * Stack-operation tag check (C1-19). A `<stack>` may contain only `<create>` /
 * `<push>` / `<clear>`; Core's `StackOpParser` rejects any other tag. The `if`
 * conditional on a stack op is an ANY-XPath surface covered by
 * `checkXPathSurfaces` (it sweeps `if` along with the other expression attrs).
 */
function checkStacks(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const stack of findAll(
		(el) => el.name === "stack",
		model.doc.children,
	)) {
		for (const op of getChildren(stack)) {
			if (!isTag(op)) continue;
			if (!VALID_STACK_OPS.has(op.name)) {
				errors.push(
					validationError(
						"SUITE_STACK_BAD_OP",
						"app",
						`The suite has a <${op.name}> inside a <stack>, but CommCare only accepts create / push / clear there. Look at how this stack frame was built. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}
	}

	return errors;
}

function checkEndpoints(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];
	const endpoints = findAll((e) => e.name === "endpoint", model.suite.children);
	const ids = new Set<string>();
	const fail = (message: string) =>
		errors.push(validationError("SUITE_ENDPOINT_INVALID", "app", message, loc));
	for (const endpoint of endpoints) {
		const id = endpoint.attribs.id;
		if (!id || ids.has(id))
			fail("The suite has a missing or duplicate entry point ID.");
		ids.add(id);
		const children = endpoint.children.filter(isTag);
		const arguments_ = children.filter((e) => e.name === "argument");
		const args = new Set<string>();
		for (const arg of arguments_) {
			const key = arg.attribs.id;
			if (!key || args.has(key))
				fail("The entry point has a missing or duplicate argument.");
			args.add(key);
			if (
				arg.attribs["instance-id"] &&
				(arg.attribs["instance-id"] !== key ||
					arg.attribs["instance-src"] !== "jr://instance/selected-entities")
			)
				fail(
					"The entry point collection argument has an invalid instance binding.",
				);
		}
		const stacks = children.filter((e) => e.name === "stack");
		if (stacks.length !== 1)
			fail("The entry point needs exactly one navigation stack.");
		for (const stack of stacks)
			for (const push of stack.children.filter(isTag)) {
				if (push.name !== "push")
					fail("Entry point navigation must use push frames.");
				for (const step of push.children.filter(isTag)) {
					if (
						!["command", "datum", "instance-datum", "query"].includes(step.name)
					)
						fail("The entry point contains an unsupported navigation step.");
					if (step.name === "command") {
						const value = step.attribs.value ?? "";
						const command =
							value.startsWith("'") && value.endsWith("'")
								? value.slice(1, -1)
								: "";
						if (
							!command ||
							(!model.commandIds.has(command) &&
								!model.menuScopes.some((m) => m.element.attribs.id === command))
						)
							fail("The entry point references a missing command.");
					}
					if (step.name === "datum" || step.name === "instance-datum") {
						const key = step.attribs.id;
						if (!args.has(key) || step.attribs.value !== `$${key}`)
							fail("The entry point has an unbound selection argument.");
						const arg = arguments_.find((a) => a.attribs.id === key);
						if (
							(step.name === "instance-datum") !==
							Boolean(arg?.attribs["instance-id"])
						)
							fail(
								"The entry point argument cardinality does not match its navigation datum.",
							);
					}
				}
			}
	}
	return errors;
}

// ── Category 1 — suite version (C1-26) ─────────────────────────────

/**
 * `<suite version>` integer check (C1-26). Core parses the root version as an
 * integer; both an absent and a non-integer value fail the parse.
 */
function checkSuiteVersion(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const version = getAttributeValue(model.suite, "version");
	// `SuiteParser::parse` reads the root <suite version> with raw
	// `Integer.parseInt` BEFORE its try block opens, so both an absent
	// attribute (`Integer.parseInt(null)`) and a present non-integer throw an
	// unchecked `NumberFormatException` that aborts the parse — absent is just
	// as fatal as malformed. (Distinct from the per-`<resource>` version, which
	// `ResourceParser::parse` reads through the guarded `ElementParser.parseInt`
	// helper that throws `InvalidStructureException`.)
	if (version === undefined) {
		return [
			validationError(
				"SUITE_VERSION_NOT_INTEGER",
				"app",
				`The suite has no version attribute, but CommCare parses the suite version as an integer and aborts the parse when it's absent. This is a bug in the suite generator.`,
				loc,
			),
		];
	}
	if (!isWireInteger(version)) {
		return [
			validationError(
				"SUITE_VERSION_NOT_INTEGER",
				"app",
				`The suite declares version="${version}", but CommCare parses the suite version as an integer. This is a bug in the suite generator.`,
				loc,
			),
		];
	}
	return [];
}

// ── Category 1 — XPath validity sweep (C1-11/12/24, prompt/if/data) ─

/**
 * Sweep every ANY-expression XPath surface in the suite and assert each parses
 * as valid XPath. Covers:
 *   - `<xpath function="...">` — detail templates / headers / sort text
 *     (C1-24).
 *   - `<prompt default="...">` (C1-18).
 *   - stack-op `if="..."` conditionals (C1-22).
 *   - `@relevant` on detail fields / `<action>` (C1-12).
 *
 * `<data>`'s `ref` / `nodeset` / `exclude` are NOT swept here — they live in
 * `checkQueryData`, which mirrors `QueryDataParser`'s context-dependent
 * contract (ref required; ref + nodeset both PATH when nodeset is present;
 * exclude parseable).
 *
 * Unparseable XPath is a Core parse failure (`XPathParseTool`). This sweep does
 * NOT classify path-vs-any — it only proves parseability, which every one of
 * these surfaces requires. The path-only surfaces (`<datum value/nodeset>`,
 * `<data ref/nodeset>`) get the stricter PATH check in their own functions.
 */
function checkXPathSurfaces(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	const surfaces: Array<{ expr: string; where: string }> = [];

	// `<xpath function>` display expressions.
	for (const fn of collectXPathFunctions(model.suite)) {
		surfaces.push({ expr: fn, where: "an <xpath function>" });
	}

	// Attribute-borne expression surfaces. Each is an ANY-expression slot Core
	// parses through `XPathParseTool`.
	const attrSurfaces: Array<{ tag: string; attr: string; label: string }> = [
		{ tag: "prompt", attr: "default", label: "a <prompt default>" },
		{ tag: "create", attr: "if", label: "a stack <create if>" },
		{ tag: "push", attr: "if", label: "a stack <push if>" },
		{ tag: "clear", attr: "if", label: "a stack <clear if>" },
		{ tag: "action", attr: "relevant", label: "an <action relevant>" },
		{ tag: "field", attr: "relevant", label: "a <field relevant>" },
		{ tag: "detail", attr: "relevant", label: "a <detail relevant>" },
		{ tag: "menu", attr: "relevant", label: "a <menu relevant>" },
		{ tag: "command", attr: "relevant", label: "a <command relevant>" },
	];
	for (const { tag, attr, label } of attrSurfaces) {
		for (const el of findAll((e) => e.name === tag, model.suite.children)) {
			const expr = getAttributeValue(el, attr);
			if (expr !== undefined) {
				surfaces.push({ expr, where: label });
			}
		}
	}

	for (const { expr, where } of surfaces) {
		if (!isParseableXPath(expr)) {
			errors.push(
				validationError(
					"SUITE_INVALID_XPATH",
					"app",
					`The suite has ${where} whose expression "${expr}" doesn't parse as valid XPath. CommCare evaluates this expression and rejects the suite when it can't parse it. Look at how it was built. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

/**
 * `<data>` checks, faithful to `commcare-core .../xml/QueryDataParser.java`'s
 * context-dependent contract:
 *
 *   - C1-13: `ref` is REQUIRED — `parse()` throws `InvalidStructureException`
 *     when `ref == null`.
 *   - C1-14 (dual-path): `buildQueryData` branches on `nodeset`. When `nodeset`
 *     is present it builds a `ListQueryData` routing BOTH `nodeset` AND `ref`
 *     through `XPathReference.getPathExpr` (PATH-required for each). When
 *     `nodeset` is absent it builds a `ValueQueryData` routing `ref` through
 *     `parseXpath` (ANY-XPath only). So `ref`'s contract changes with the
 *     presence of `nodeset` — PATH alongside a nodeset, merely-parseable
 *     without one.
 *   - `exclude`, when present, routes through `parseXpath` (ANY-XPath).
 */
function checkQueryData(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const data of findAll(
		(el) => el.name === "data",
		model.suite.children,
	)) {
		const key = getAttributeValue(data, "key") ?? "(unnamed)";
		const ref = getAttributeValue(data, "ref");
		const nodeset = getAttributeValue(data, "nodeset");
		const exclude = getAttributeValue(data, "exclude");
		const hasNodeset = nodeset !== undefined;

		// C1-13: `ref` is required.
		if (ref === undefined) {
			errors.push(
				validationError(
					"SUITE_DATA_NO_REF",
					"app",
					`The suite has a query <data key="${key}"> with no ref attribute. CommCare requires every query <data> to declare a ref and rejects the suite at parse when it's absent. This is a bug in the suite generator.`,
					loc,
				),
			);
		} else {
			// C1-14: when a nodeset is present, `ref` must be a PATH (the
			// ListQueryData branch routes it through getPathExpr); otherwise it
			// need only parse (the ValueQueryData branch).
			if (hasNodeset) {
				if (!isPathExpression(ref)) {
					errors.push(
						validationError(
							"SUITE_DATA_NON_PATH_REF",
							"app",
							`The suite has a query <data key="${key}" ref="${ref}"> that also carries a nodeset, but its ref isn't a location path. When a <data> has both ref and nodeset, CommCare parses each as a node reference and rejects anything that isn't a path. Look at how this query-data ref was built. This is a bug in the suite generator.`,
							loc,
						),
					);
				}
			} else if (!isParseableXPath(ref)) {
				errors.push(
					validationError(
						"SUITE_INVALID_XPATH",
						"app",
						`The suite has a query <data key="${key}" ref="${ref}"> whose ref doesn't parse as valid XPath. CommCare evaluates a value-query ref and rejects the suite when it can't parse it. Look at how this query-data ref was built. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}

		// C1-14: a present `nodeset` must be a PATH.
		if (hasNodeset && nodeset !== undefined && !isPathExpression(nodeset)) {
			errors.push(
				validationError(
					"SUITE_NON_PATH_XPATH",
					"app",
					`The suite has a query <data nodeset="${nodeset}"> whose nodeset isn't a location path. When a <data> carries a nodeset, CommCare parses it as a node reference and rejects anything that isn't a path. Look at how this query-data nodeset was built. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		// `exclude`, when present, must parse as valid XPath.
		if (exclude !== undefined && !isParseableXPath(exclude)) {
			errors.push(
				validationError(
					"SUITE_INVALID_XPATH",
					"app",
					`The suite has a query <data key="${key}" exclude="${exclude}"> whose exclude expression doesn't parse as valid XPath. CommCare evaluates the exclude filter and rejects the suite when it can't parse it. Look at how this query-data exclude was built. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Category 2 — id uniqueness (C2-9 / C2-10) ──────────────────────

/**
 * Command-id (C2-9) + detail-id (C2-10) uniqueness across the whole suite.
 * Core's `SuiteParser` builds both as `Hashtable`s keyed on id, so a duplicate
 * silently last-writer-wins — the earlier definition becomes unreachable. Both
 * tables key globally (not per-menu / per-module), so the scan is suite-wide.
 */
function checkIdUniqueness(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	const commandCounts = new Map<string, number>();
	for (const cmd of findAll(
		(el) =>
			el.name === "command" &&
			el.parent !== null &&
			isTag(el.parent) &&
			(el.parent.name === "entry" ||
				el.parent.name === "remote-request" ||
				el.parent.name === "view"),
		model.doc.children,
	)) {
		const id = getAttributeValue(cmd, "id");
		if (id) commandCounts.set(id, (commandCounts.get(id) ?? 0) + 1);
	}
	for (const [id, count] of commandCounts) {
		if (count > 1) {
			errors.push(
				validationError(
					"SUITE_DUPLICATE_COMMAND",
					"app",
					`The suite defines command id "${id}" ${count} times across its entries. CommCare keys commands in a table by id and keeps only the last, making the earlier one unreachable. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	const detailCounts = new Map<string, number>();
	for (const detail of findAll(
		(el) => el.name === "detail",
		model.doc.children,
	)) {
		const id = getAttributeValue(detail, "id");
		// Only top-level details carry suite-global ids; a nested sub-detail
		// (tabbed long detail) inside another detail is scoped to its parent.
		const parent = detail.parent;
		if (parent !== null && isTag(parent) && parent.name === "detail") continue;
		if (id) detailCounts.set(id, (detailCounts.get(id) ?? 0) + 1);
	}
	for (const [id, count] of detailCounts) {
		if (count > 1) {
			errors.push(
				validationError(
					"SUITE_DUPLICATE_DETAIL",
					"app",
					`The suite defines detail id "${id}" ${count} times. CommCare keys details in a table by id and keeps only the last, making the earlier one unreachable. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Category 2 — menu→command resolution (C2-1) ────────────────────

/**
 * Every `<command id>` a `<menu>` references must resolve to a command an
 * `<entry>` / `<remote-request>` / `<view>` defines (C2-1). At menu open Core's
 * `getStillValidEntriesFromMenu` does `globalEntryMap.get(cmd)` and throws
 * `RuntimeException("No entry found for menu command [...]")` on a miss. Parse-
 * clean, runtime-fatal — the device load gate never catches it.
 */
function checkMenuCommands(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const menu of findAll((el) => el.name === "menu", model.doc.children)) {
		const menuId = getAttributeValue(menu, "id") ?? "(unnamed)";
		for (const cmd of getChildren(menu)) {
			if (!isTag(cmd) || cmd.name !== "command") continue;
			const id = getAttributeValue(cmd, "id");
			if (id === undefined) continue;
			if (!model.commandIds.has(id)) {
				errors.push(
					validationError(
						"SUITE_MENU_COMMAND_UNRESOLVED",
						"app",
						`Menu "${menuId}" references command "${id}", but no entry defines it. CommCare throws "No entry found for menu command" the moment the user opens this menu. This is a bug in the suite generator.`,
						{ ...loc, moduleName: menuId },
					),
				);
			}
		}
	}

	return errors;
}

/** Core's id for the root menu (`Menu.ROOT_MENU_ID`), which `MenuParser`
 * gives a `<menu>` with no `root` attribute. It is always present, so a
 * `root="root"` and a `<menu id="root">` need no other declaration. */
const SUITE_ROOT_MENU_ID = "root";

/** Every rooted menu must lead to a real, distinct root menu. Core uses this
 * relation to surface child menus; a dangling or cyclic root makes the child
 * unreachable even though all of its commands resolve. Several `<menu>`
 * elements may share an id (Core lists the commands of each in suite order,
 * `MenuLoader.getMenuDisplayables`), so a root resolves where any top-level
 * menu of another id holds it, and `root` always resolves. */
function checkMenuRoots(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];
	for (const menu of model.menuScopes) {
		if (menu.root === undefined) continue;
		const resolves =
			menu.id !== undefined &&
			menu.root !== menu.id &&
			(menu.root === SUITE_ROOT_MENU_ID ||
				model.menuScopes.some(
					(candidate) =>
						candidate.id === menu.root &&
						(candidate.root ?? SUITE_ROOT_MENU_ID) === SUITE_ROOT_MENU_ID,
				));
		if (!resolves) {
			errors.push(
				validationError(
					"SUITE_MENU_ROOT_UNRESOLVED",
					"app",
					`Menu "${menu.id ?? "(unnamed)"}" declares root="${menu.root}", but that must name a distinct top-level menu in this suite. Otherwise the child menu is unreachable. This is a bug in the suite generator.`,
					{ ...loc, moduleName: menu.id },
				),
			);
		}
	}
	return errors;
}

// ── Category 2 — detail-select / detail-confirm resolution (C2-2/3) ─

/**
 * Every `<datum detail-select>` (C2-3) and `<datum detail-confirm>` (C2-2) must
 * resolve to a `<detail id>`. A miss is parse-clean: `Suite::getDetail` returns
 * null, and the NPE fires later at title render
 * (`FormDataUtil::getMenuTitleString`) or cache scan
 * (`CommCarePlatform::isEntityCachingEnabled`).
 */
function checkDetailReferences(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const datum of findAll(
		(el) => el.name === "datum" || el.name === "instance-datum",
		model.doc.children,
	)) {
		const datumId = getAttributeValue(datum, "id") ?? "(unnamed)";

		const select = getAttributeValue(datum, "detail-select");
		if (select !== undefined && !model.detailIds.has(select)) {
			errors.push(
				validationError(
					"SUITE_DETAIL_SELECT_UNRESOLVED",
					"app",
					`Datum "${datumId}" names detail-select "${select}", but no <detail> with that id exists. CommCare's getDetail returns nothing and the case-list screen crashes when this datum is reached. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		const confirm = getAttributeValue(datum, "detail-confirm");
		if (confirm !== undefined && !model.detailIds.has(confirm)) {
			errors.push(
				validationError(
					"SUITE_DETAIL_CONFIRM_UNRESOLVED",
					"app",
					`Datum "${datumId}" names detail-confirm "${confirm}", but no <detail> with that id exists. CommCare's getDetail returns nothing and the case-detail screen crashes when this datum is reached. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Category 2 — instance resolution (C2-4 / C2-5) ─────────────────

/**
 * Mirror `CommCareSession.getEntriesForCommand` followed by
 * `getRestrictedEvaluationContext`: Core expands every command from every menu
 * whose own id matches `commandId`, then uses only the first resulting entry.
 * A direct same-id entry is appended after that expansion and therefore wins
 * only when the same-id menus contribute no commands. Instances declared on
 * every same-id menu are then added to the selected entry's declarations.
 *
 * Runtime frame instances are also added by Core, but they are session-state,
 * not statically present in suite.xml. Nova's emitted navigation predicates do
 * not depend on frame-carried remote-query instances, so the oracle deliberately
 * checks only the complete statically provable scope instead of treating the
 * broad runtime-instance vocabulary as ambient here.
 */
function collectRelevanceEvaluationScopes(
	model: SuiteModel,
	commandId: string,
): readonly (EntryScope | MenuScope)[] {
	const sameIdMenus = model.menuScopes.filter((menu) => menu.id === commandId);
	let selectedEntry: EntryScope | undefined;
	let sameIdMenuContributedCommand = false;

	outer: for (const menu of sameIdMenus) {
		for (const nestedCommandId of menu.commandIds) {
			sameIdMenuContributedCommand = true;
			selectedEntry = model.directCommandInstanceScopes.get(nestedCommandId);
			break outer;
		}
	}

	if (!sameIdMenuContributedCommand) {
		selectedEntry = model.directCommandInstanceScopes.get(commandId);
	}
	return [
		...(selectedEntry === undefined ? [] : [selectedEntry]),
		...sameIdMenus,
	];
}

function collectRelevanceEvaluationInstances(
	model: SuiteModel,
	commandId: string,
): Set<string> {
	const instances = new Set<string>();
	for (const scope of collectRelevanceEvaluationScopes(model, commandId)) {
		for (const id of scope.declaredInstances) instances.add(id);
	}
	return instances;
}

/** On the common selection prefix a companion starts before the worker
 * chooses a form. Core evaluates it in the menu command's context. */
function collectMenuLookupInstances(
	model: SuiteModel,
): ReadonlyMap<string, ReadonlySet<string>> {
	const available = new Map<string, Set<string>>();
	const menusById = new Map<string, MenuScope[]>();
	for (const menu of model.menuScopes) {
		if (menu.id === undefined) continue;
		const entries = menusById.get(menu.id) ?? [];
		entries.push(menu);
		menusById.set(menu.id, entries);
	}
	const datums = (scope: EntryScope) =>
		getChildren(scope.element)
			.filter((node): node is Element => isTag(node) && node.name === "session")
			.flatMap((session) =>
				getChildren(session).filter(
					(node): node is Element =>
						isTag(node) &&
						["datum", "instance-datum", "query"].includes(node.name),
				),
			);
	for (const [id, menus] of menusById) {
		const entries = [...menus.flatMap((menu) => menu.commandIds), id]
			.flatMap(
				(command) => model.directCommandInstanceScopes.get(command) ?? [],
			)
			.map(datums);
		const first = entries[0];
		if (first === undefined) continue;
		let names: Set<string> | undefined;
		for (const [index, datum] of first.entries()) {
			const key = getAttributeValue(datum, "id");
			if (
				key === undefined ||
				entries.some((entry) => entry[index]?.attribs.id !== key)
			)
				break;
			const detailId = getAttributeValue(datum, "detail-select");
			if (detailId === undefined) continue;
			names ??= collectRelevanceEvaluationInstances(model, id);
			const detail = available.get(detailId) ?? new Set<string>();
			for (const name of names) detail.add(name);
			available.set(detailId, detail);
		}
	}
	return available;
}

/** References are joined to the declarations on each loading entry. Details
 * shared by multiple entries require the reference in every loading scope.
 * Unreferenced details have no loading scope. Fresh sessions have no global
 * casedb, session or search-result exemption; runtime frame-carried instances
 * are outside this static emitted-document contract. */
/**
 * Suite-embedded lookup fixtures. `SuiteParser` hands each `<fixture>` to
 * `FixtureXmlParser`, which requires an `id`, stores a `user_id`-less fixture
 * as global, and parses exactly one body element as the instance root. A
 * declared `<instance src="jr://fixture/<X>">` resolves the DELIVERED fixture
 * by the src's after-last-`/` suffix, so every such declaration must name an
 * embedded fixture id — a miss is a runtime FixtureInitializationException
 * ("Unable to find lookup table") the moment the instance is evaluated.
 */
function checkFixtures(
	model: SuiteModel,
	loc: ValidationLocation,
	assignedLookupSources: readonly string[],
): ValidationError[] {
	const errors: ValidationError[] = [];
	const fixtureIds = new Set<string>();
	for (const fixture of findAll(
		(el) => el.name === "fixture",
		model.doc.children,
	)) {
		const id = getAttributeValue(fixture, "id");
		if (id === undefined || id === "") {
			errors.push(
				validationError(
					"SUITE_FIXTURE_INVALID",
					"app",
					`The suite embeds a <fixture> with no id attribute. FixtureXmlParser rejects it at install ("fixture is lacking id attribute"). This is a bug in the suite generator.`,
					loc,
				),
			);
			continue;
		}
		if (fixtureIds.has(id)) {
			errors.push(
				validationError(
					"SUITE_FIXTURE_INVALID",
					"app",
					`The suite embeds <fixture id="${id}"> twice. The device stores fixtures by id, so the second block silently overwrites the first. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
		fixtureIds.add(id);
		if (getAttributeValue(fixture, "user_id") !== undefined) {
			errors.push(
				validationError(
					"SUITE_FIXTURE_INVALID",
					"app",
					`The suite embeds <fixture id="${id}"> with a user_id attribute, which would store it as a user fixture instead of a global one. Nova's embedded lookup fixtures are global. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
		const bodyElements = getChildren(fixture).filter(isTag);
		if (bodyElements.length !== 1) {
			errors.push(
				validationError(
					"SUITE_FIXTURE_INVALID",
					"app",
					`The suite embeds <fixture id="${id}"> with ${bodyElements.length} body elements. FixtureXmlParser parses exactly one root element as the instance body. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	// Every declared jr://fixture src must name an embedded fixture, except
	// the two HQ's restore delivers as user fixtures, so the suite never
	// embeds them: the flat locations fixture, id `locations`
	// (`corehq/apps/locations/fixtures.py::flat_location_fixture_generator`),
	// and the worker's case-sharing groups, id `user-groups`, whose `groups`
	// element HQ writes for every worker, in no group or several
	// (`corehq/apps/users/fixturegenerators.py::UserGroupsFixtureProvider`).
	const restoreDelivered = new Set([
		locationsInstance().src,
		groupsInstance().src,
		...assignedLookupSources,
	]);
	for (const inst of findAll(
		(el) => el.name === "instance",
		model.doc.children,
	)) {
		const src = getAttributeValue(inst, "src");
		if (
			src === undefined ||
			!src.startsWith("jr://fixture/") ||
			restoreDelivered.has(src)
		)
			continue;
		const deliveredId = src.slice(src.lastIndexOf("/") + 1);
		if (!fixtureIds.has(deliveredId)) {
			errors.push(
				validationError(
					"SUITE_FIXTURE_INVALID",
					"app",
					`The suite declares <instance src="${src}"> but embeds no <fixture id="${deliveredId}">. CommCare throws FixtureInitializationException ("Unable to find lookup table") the moment the instance is evaluated. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}
	return errors;
}

function checkInstanceResolution(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	// C2-5: per-element duplicate instance-id detection, plus the in-scope set
	// for each entry.
	for (const scope of model.entryScopes) {
		const seen = new Set<string>();
		for (const inst of getChildren(scope.element)) {
			if (!isTag(inst) || inst.name !== "instance") continue;
			const id = getAttributeValue(inst, "id");
			if (id === undefined) continue;
			if (seen.has(id)) {
				errors.push(
					validationError(
						"SUITE_DUPLICATE_INSTANCE",
						"app",
						`The suite declares <instance id="${id}"> twice on one entry. CommCare keeps only the last declaration. This is a bug in the suite generator.`,
						loc,
					),
				);
			} else {
				seen.add(id);
			}
		}

		// C2-4: every instance ref inside this element must resolve.
		const inScope = new Set<string>([...scope.declaredInstances]);
		for (const [expr, site] of collectScopeXPathSites(scope.element, false)) {
			const answers = promptChoiceAnswers(site);
			for (const ref of answers
				? promptChoiceReads(expr)
				: collectOracleInstanceRefs(expr)) {
				if (!inScope.has(ref) && !answers?.has(ref)) {
					errors.push(
						validationError(
							"SUITE_MISSING_INSTANCE",
							"app",
							`An entry references instance('${ref}') but declares no matching <instance id="${ref}"> (and it isn't a runtime instance). CommCare throws XPathMissingInstanceException the moment this expression is evaluated. This is a bug in the suite generator.`,
							loc,
						),
					);
				}
			}
		}
	}

	// Menu and form-command relevance use a restricted context. Core first
	// expands commands from menus whose OWN id equals the evaluated command id,
	// selects the first resulting entry (falling back to a direct same-id entry),
	// then adds declarations from every same-id menu. A command's containing menu
	// is therefore irrelevant unless its own id equals the command id. Do not
	// assume any globally ambient instances here.
	for (const menu of model.menuScopes) {
		const seen = new Set<string>();
		for (const inst of getChildren(menu.element)) {
			if (!isTag(inst) || inst.name !== "instance") continue;
			const id = getAttributeValue(inst, "id");
			if (id === undefined) continue;
			if (seen.has(id)) {
				errors.push(
					validationError(
						"SUITE_DUPLICATE_INSTANCE",
						"app",
						`Menu "${menu.id ?? "(unnamed)"}" declares <instance id="${id}"> twice. CommCare keeps only the last declaration. This is a bug in the suite generator.`,
						loc,
					),
				);
			} else {
				seen.add(id);
			}
		}

		const menuRelevant = getAttributeValue(menu.element, "relevant");
		if (menuRelevant !== undefined) {
			const resolvable =
				menu.id === undefined
					? new Set<string>()
					: collectRelevanceEvaluationInstances(model, menu.id);
			for (const ref of collectOracleInstanceRefs(menuRelevant)) {
				if (resolvable.has(ref)) continue;
				errors.push(
					validationError(
						"SUITE_MISSING_INSTANCE",
						"app",
						`Menu "${menu.id ?? "(unnamed)"}" relevance references instance('${ref}') but neither Core's first selected entry nor a same-id menu declares that instance. CommCare cannot resolve it while building navigation. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}

		for (const command of getChildren(menu.element)) {
			if (!isTag(command) || command.name !== "command") continue;
			const relevant = getAttributeValue(command, "relevant");
			if (relevant === undefined) continue;
			const commandId = getAttributeValue(command, "id") ?? "(unnamed)";
			const resolvable = collectRelevanceEvaluationInstances(model, commandId);
			for (const ref of collectOracleInstanceRefs(relevant)) {
				if (resolvable.has(ref)) continue;
				errors.push(
					validationError(
						"SUITE_MISSING_INSTANCE",
						"app",
						`Command "${commandId}" relevance references instance('${ref}') but neither Core's first selected entry nor a same-id menu declares that instance. CommCare cannot resolve it while filtering navigation. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}
	}

	let menuLookupScopes:
		| ReturnType<typeof collectMenuLookupInstances>
		| undefined;
	// Detail-borne `<xpath function>` instance refs. A detail is top-level but is
	// LOADED by the entries that name it via `detail-select` / `detail-confirm`.
	// Core resolves the detail's refs against the loading entry's instance scope,
	// so a ref must resolve in EVERY referrer's scope — the intersection of all
	// referrers' declared instances. A detail with no referrer has no
	// scope to resolve against and is skipped (checking it against the empty
	// intersection's runtime-only set would false-flag a legitimate non-runtime
	// ref on an orphaned detail).
	for (const detail of findAll(
		(el) => el.name === "detail",
		model.doc.children,
	)) {
		const detailId = getAttributeValue(detail, "id");
		if (detailId === undefined) continue;
		const referrers = model.detailReferrers.get(detailId);
		if (referrers === undefined || referrers.length === 0) continue;

		const resolvable = intersectDeclaredInstances(referrers);
		// A multi-select list evaluates its actions' auto-launch conditions
		// with the chosen cases as the `next_input` instance, which no suite
		// element declares
		// (`commcare-core/src/cli/java/org/commcare/util/screen/MultiSelectEntityScreen.java::getAutoLaunchEvaluationContext`).
		const autoLaunchConditions = new Set(
			findAll((el) => el.name === "action", detail.children).flatMap(
				(action) => getAttributeValue(action, "auto_launch") ?? [],
			),
		);
		const hasLookup =
			findAll((el) => el.name === "lookup", detail.children).length > 0;
		if (hasLookup) menuLookupScopes ??= collectMenuLookupInstances(model);
		const menuLookupInstances = menuLookupScopes?.get(detailId);
		const directLookupInstances = new Set(
			hasLookup
				? referrers.flatMap((entry) => [...entry.declaredInstances])
				: [],
		);
		for (const [fn, node] of collectScopeXPathSites(detail)) {
			let carrier = node.parent;
			while (
				carrier !== null &&
				isTag(carrier) &&
				carrier !== detail &&
				carrier.name !== "lookup"
			)
				carrier = carrier.parent;
			const companion =
				carrier !== null && isTag(carrier) && carrier.name === "lookup";
			const parsed = companion ? readFormSyntax(fn) : undefined;
			const unconditional =
				parsed?.ok && parsed.node
					? alwaysReadLookupInstances(parsed.node)
					: undefined;
			for (const ref of collectOracleInstanceRefs(fn)) {
				if (ref === "next_input" && autoLaunchConditions.has(fn)) continue;
				if (
					!resolvable.has(ref) &&
					!(
						companion &&
						(menuLookupInstances?.has(ref) ||
							directLookupInstances.has(ref) ||
							(ref.startsWith("item-list:") &&
								unconditional?.has(ref) === false))
					)
				) {
					errors.push(
						validationError(
							"SUITE_MISSING_INSTANCE",
							"app",
							`Detail "${detailId}" references instance('${ref}'), but an entry that loads it declares no matching <instance id="${ref}"> (and it isn't a runtime instance). CommCare throws XPathMissingInstanceException when the detail is rendered from that entry. This is a bug in the suite generator.`,
							loc,
						),
					);
				}
			}
		}
	}

	return errors;
}

/**
 * The instance ids resolvable in EVERY referrer's scope: the intersection of
 * each referrer's declared instances. A ref not in this set would fail to resolve from at least one
 * entry that loads the detail. Callers guarantee `referrers` is non-empty.
 */
function intersectDeclaredInstances(
	referrers: readonly EntryScope[],
): Set<string> {
	// Seed the intersection with the first referrer's declared set, then narrow
	// against each subsequent referrer.
	let intersection = new Set<string>(referrers[0].declaredInstances);
	for (let i = 1; i < referrers.length; i++) {
		const declared = referrers[i].declaredInstances;
		intersection = new Set([...intersection].filter((id) => declared.has(id)));
	}
	return intersection;
}

/**
 * Collect every XPath expression that appears directly inside an entry-like
 * element's body — the surfaces whose `instance(...)` refs resolve against the
 * element's own `<instance>` declarations. Excludes the element's own
 * `<instance src>` attribute (a `jr://` URL, not an XPath).
 */
/** Core runs a Search prompt's choice label, code and order with the
 * Search's own answers beside the entry's declarations, under the query's
 * storage name and the legacy `search-input`
 * (`RemoteQuerySessionManager.java::getEvaluationContextWithUserInputInstance`). */
function promptChoiceAnswers(site: Element): ReadonlySet<string> | undefined {
	const itemset = site.parent;
	const prompt = itemset?.parent;
	const group = prompt?.parent;
	const query =
		group && isTag(group) && group.name === "prompts" ? group.parent : group;
	if (
		!["label", "value", "sort"].includes(site.name) ||
		!itemset ||
		!isTag(itemset) ||
		itemset.name !== "itemset" ||
		!prompt ||
		!isTag(prompt) ||
		prompt.name !== "prompt" ||
		!query ||
		!isTag(query) ||
		query.name !== "query"
	)
		return;
	const storage = getAttributeValue(query, "storage-instance");
	return new Set([
		"search-input",
		...(storage ? [`search-input:${storage}`] : []),
	]);
}

/** The instances a prompt's choice label, code or order can read. HQ declares
 * nothing on their account (`instances.py::_get_all_xpaths_for_entry` scans
 * only the itemset's nodeset), so they are the one place an entry can name an
 * instance it does not declare, and that holds only where Core never
 * evaluates the read: `formSyntax.ts::evaluableInstances` leaves out a branch
 * a literal condition never takes. An expression the grammar cannot read
 * counts every instance it names. */
function promptChoiceReads(expr: string): ReadonlySet<string> {
	const parsed = readFormSyntax(expr);
	return parsed.ok && parsed.node
		? evaluableInstances(parsed.node)
		: collectOracleInstanceRefs(expr);
}

function collectEntryScopeXPaths(entry: Element): string[] {
	return collectScopeXPaths(entry, false);
}

/** The expression-bearing suite attributes Core reads. This is an independent
 * byte inventory, including query conditions/itemsets, assertions, nested
 * details, detail grouping and stack frames. A query's value is its URL, not
 * an XPath; fixture and instance bodies are data, not suite definitions. */
function collectScopeXPaths(root: Element, includeRoot = true): string[] {
	return collectScopeXPathSites(root, includeRoot).map(([source]) => source);
}

function collectScopeXPathSites(
	root: Element,
	includeRoot = true,
): [string, Element][] {
	const expressions: [string, Element][] = [];
	const lastLookupExtras = new Map<Element, Map<string | undefined, Element>>();
	for (const element of findAll(
		() => true,
		includeRoot ? [root] : root.children,
	)) {
		if (element.name === "fixture" || element.name === "instance") continue;
		const attributes = new Set<string>();
		const parentName =
			element.parent !== null && isTag(element.parent)
				? element.parent.name
				: undefined;
		if (parentName === "variables") attributes.add("function");
		switch (element.name) {
			case "datum":
			case "instance-datum":
			case "form":
				if (parentName === "session") {
					if (getAttributeValue(element, "function") !== undefined)
						attributes.add("function");
					else {
						attributes.add("nodeset");
						attributes.add("value");
					}
				} else if (
					element.name !== "form" &&
					(parentName === "create" || parentName === "push")
				)
					attributes.add("value");
				break;
			case "command":
				attributes.add("relevant");
				if (parentName === "create" || parentName === "push")
					attributes.add("value");
				break;
			case "rewind":
			case "mark":
				attributes.add("value");
				break;
			case "create":
			case "push":
			case "clear":
				attributes.add("if");
				break;
			case "xpath":
			case "group":
			case "focus":
				attributes.add("function");
				break;
			case "detail":
				attributes.add("nodeset");
				attributes.add("relevant");
				break;
			case "field":
			case "menu":
			case "post":
				attributes.add("relevant");
				break;
			case "data":
				attributes.add("ref");
				attributes.add("nodeset");
				attributes.add("exclude");
				break;
			case "itemset":
				attributes.add("nodeset");
				break;
			case "label":
			case "value":
			case "sort":
				if (parentName === "itemset") attributes.add("ref");
				break;
			case "prompt":
				attributes.add("default");
				attributes.add("exclude");
				attributes.add("required");
				break;
			case "extra":
				// A suite lookup evaluates each argument in the entry that opens
				// its case list. The reserved parsing switch is configuration.
				if (parentName === "lookup") {
					const lookup = element.parent as Element;
					let last = lastLookupExtras.get(lookup);
					if (last === undefined) {
						last = new Map();
						for (const child of lookup.children)
							if (isTag(child) && child.name === "extra")
								last.set(getAttributeValue(child, "key"), child);
						lastLookupExtras.set(lookup, last);
					}
					const key = getAttributeValue(element, "key");
					if (key !== "force_xpath_parsing" && last.get(key) === element)
						attributes.add("value");
				}
				break;
			case "action":
				attributes.add("relevant");
				attributes.add("auto_launch");
				break;
			case "required":
			case "validation":
			case "assert":
			case "assertion":
				attributes.add("test");
				break;
		}
		for (const attribute of attributes) {
			const expression = getAttributeValue(element, attribute);
			if (expression !== undefined && expression !== "")
				expressions.push([expression, element]);
		}
	}
	return expressions;
}

/** Every declaration must be read in the evaluation scope it contributes to.
 * Detail expressions run in each entry that loads the detail. Navigation
 * relevance reads Core's first selected entry and same-id menus, so the
 * containing menu alone neither supplies nor consumes a declaration. */
function checkUnreadInstances(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const used = new Map<Element, Set<string>>();
	const markReads = (
		scopes: readonly (EntryScope | MenuScope)[],
		expressions: readonly string[],
	): void => {
		for (const expression of expressions) {
			for (const id of collectOracleInstanceRefs(expression)) {
				for (const scope of scopes) {
					if (!scope.declaredInstances.has(id)) continue;
					let reads = used.get(scope.element);
					if (reads === undefined) {
						reads = new Set();
						used.set(scope.element, reads);
					}
					reads.add(id);
				}
			}
		}
	};
	for (const scope of model.entryScopes) {
		markReads([scope], collectEntryScopeXPaths(scope.element));
	}
	for (const detail of findAll(
		(element) => element.name === "detail",
		model.suite.children,
	)) {
		const id = getAttributeValue(detail, "id");
		const scopes = id === undefined ? undefined : model.detailReferrers.get(id);
		if (scopes !== undefined) markReads(scopes, collectScopeXPaths(detail));
	}
	for (const menu of model.menuScopes) {
		const relevant = getAttributeValue(menu.element, "relevant");
		if (relevant !== undefined && menu.id !== undefined) {
			markReads(collectRelevanceEvaluationScopes(model, menu.id), [relevant]);
		}
		// Menu display trees use the same restricted scope as menu relevance.
		const displayExpressions = getChildren(menu.element).flatMap((child) =>
			isTag(child) && child.name !== "command" && child.name !== "instance"
				? collectScopeXPaths(child)
				: [],
		);
		if (menu.id !== undefined)
			markReads(
				collectRelevanceEvaluationScopes(model, menu.id),
				displayExpressions,
			);
		for (const command of getChildren(menu.element)) {
			if (!isTag(command) || command.name !== "command") continue;
			const id = getAttributeValue(command, "id");
			if (id === undefined) continue;
			markReads(
				collectRelevanceEvaluationScopes(model, id),
				collectScopeXPaths(command),
			);
		}
	}
	const errors: ValidationError[] = [];
	for (const scope of [...model.entryScopes, ...model.menuScopes]) {
		for (const id of scope.declaredInstances) {
			if (used.get(scope.element)?.has(id)) continue;
			errors.push(
				validationError(
					"SUITE_UNREAD_INSTANCE",
					"app",
					`The suite declares instance '${id}' on a ${scope.element.name}, but no expression reads it in that evaluation scope. Remove the declaration or include the missing expression dependency. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}
	return errors;
}

// ── Category 2 — locale resolution (C2-6) ──────────────────────────

/**
 * Every `<locale id="...">` reference must resolve to an `app_strings.txt`
 * entry (C2-6). Core has no built-in cchq.case mapping. A miss
 * is render-time fatal: `Localization.get` throws `NoLocalizedTextException`
 * when the string isn't registered.
 */
function checkLocaleResolution(
	model: SuiteModel,
	appStringKeys: ReadonlySet<string>,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];
	const seen = new Set<string>();

	for (const id of collectLocaleRefs(model.suite)) {
		if (seen.has(id)) continue;
		seen.add(id);
		if (!appStringKeys.has(id)) {
			errors.push(
				validationError(
					"SUITE_MISSING_LOCALE",
					"app",
					`The suite references locale id "${id}" but no app_strings entry defines it. CommCare throws NoLocalizedTextException when it tries to render this string. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Media wire-path resolution (manifest contract) ─────────────────

/**
 * The `jr://file/` prefix every CommCare media reference carries. Locale
 * values + image-map XPath function literals both wrap their wire paths in
 * this prefix; the check strips it to compare against the manifest's
 * `commcare/<hash><ext>` keys.
 */
const JR_FILE_PREFIX = "jr://file/";

/**
 * The closed context the media-path-resolution sweep needs: the suite-wide
 * `app_strings.txt` key→value table (to resolve menu-borne locale media
 * references through to their jr:// wire paths) plus the manifest of
 * `commcare/<hash><ext>` wire paths the compiler bundled into the CCZ.
 *
 * Supplied together (or not at all): the menu-media path is locale-mediated
 * — without the app-strings values, the suite carries no jr:// to scan for —
 * and the manifest is the resolution target both surfaces share. The
 * compile-time caller (`compiler.ts`) builds both from the same emit pass;
 * the fuzz tests build both from the same generator.
 */
export interface SuiteMediaContext {
	readonly appStringValues: ReadonlyMap<string, string>;
	readonly manifest: ReadonlySet<string>;
	/** Exact saved navigation audio paths whose source had no file to bundle. */
	readonly retainedUnavailableAudio?: ReadonlyMap<string, ReadonlySet<string>>;
	readonly retainedUnavailableImages?: ReadonlyMap<string, ReadonlySet<string>>;
	/** Exact saved case image paths that the installation cannot carry. */
	readonly retainedUnavailableCaseImages?: ReadonlyMap<
		string,
		ReadonlySet<string>
	>;
}

/**
 * Resolve every menu-borne `<text form="image|audio|video">` locale value
 * AND every image-map `<template form="image">`-borne XPath function jr://
 * literal against the supplied manifest.
 *
 * Menu media flows through `app_strings.txt`: the suite emits
 * `<text form="image"><locale id="modules.m0.icon"/></text>`, and the icon's
 * jr:// path lives in `app_strings.txt` under that locale id (see
 * `lib/commcare/multimedia/navMenuMedia.ts::buildNavMenuNode`). The check
 * resolves the locale id through `appStringValues` to its value, peels the
 * `jr://file/` prefix, and looks up the wire path in `manifest`.
 *
 * Image-map media flows through inlined XPath literals: the suite emits
 * `<template form="image"><text><xpath function="if(selected(...,'X'),
 * 'jr://file/commcare/<hash>.png', ...)"...>` (see `suite/case-list/
 * columns.ts::imageMapDisplayXpath`). The check walks every quoted
 * `jr://file/...` occurrence in the function attribute and resolves each
 * against the manifest.
 *
 * Both surfaces produce the same `SUITE_DANGLING_MEDIA_REF` finding — a
 * reference without a bundled-bytes entry renders as a broken icon on
 * device, regardless of which carrier carries it.
 */
function checkMediaResolution(
	model: SuiteModel,
	mediaContext: SuiteMediaContext | undefined,
	loc: ValidationLocation,
): ValidationError[] {
	if (mediaContext === undefined) return [];
	const errors: ValidationError[] = [];
	const { appStringValues, manifest } = mediaContext;

	// Surface 1 — menu-borne `<text form="image|audio|video"><locale id="X"/>`.
	// The locale id resolves to a value in app_strings; when that value is a
	// jr://file/<path> reference, the wire path must be in the manifest.
	const seenLocaleIds = new Set<string>();
	for (const mediaText of findAll(
		(el) =>
			el.name === "text" &&
			(getAttributeValue(el, "form") === "image" ||
				getAttributeValue(el, "form") === "audio" ||
				getAttributeValue(el, "form") === "video"),
		model.suite.children,
	)) {
		const form = getAttributeValue(mediaText, "form");
		for (const localeEl of getChildren(mediaText)) {
			if (!isTag(localeEl) || localeEl.name !== "locale") continue;
			const localeId = getAttributeValue(localeEl, "id");
			if (localeId === undefined) continue;
			if (seenLocaleIds.has(localeId)) continue;
			seenLocaleIds.add(localeId);

			const stringValue = appStringValues.get(localeId);
			// An unregistered locale id is caught by `checkLocaleResolution`
			// (separate finding); the media check skips it so the error
			// surface stays one-finding-per-cause.
			if (stringValue === undefined) continue;
			if (!stringValue.startsWith(JR_FILE_PREFIX)) continue;

			const wirePath = stringValue.slice(JR_FILE_PREFIX.length);
			if (
				manifest.has(wirePath) ||
				(form === "audio" &&
					mediaContext.retainedUnavailableAudio
						?.get(localeId)
						?.has(stringValue)) ||
				(form === "image" &&
					mediaContext.retainedUnavailableImages
						?.get(localeId)
						?.has(stringValue))
			)
				continue;

			errors.push(
				validationError(
					"SUITE_DANGLING_MEDIA_REF",
					"app",
					`A <text form="${form}"> menu carrier references locale "${localeId}" whose app_strings value "${stringValue}" points at a media file the compile-time manifest has no entry for ("${wirePath}"). The device resolves this jr:// reference against media_suite.xml's local resources, so a reference without a bundled file renders as a broken icon. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	// Surface 2 — image-map `<template form="image">` inlined jr:// literals
	// in `<xpath function="...">` content, and the same template of a case
	// list icon that submits a form (`form="clickable-icon"`). Media paths are
	// language-neutral; each quoted `jr://file/...` slice is one referenced
	// wire path.
	for (const template of findAll(
		(el) =>
			el.name === "template" &&
			(getAttributeValue(el, "form") === "image" ||
				getAttributeValue(el, "form") === "clickable-icon"),
		model.suite.children,
	)) {
		for (const id of collectLocaleRefs(template)) {
			const value = appStringValues.get(id);
			if (
				!value?.startsWith(JR_FILE_PREFIX) ||
				manifest.has(value.slice(JR_FILE_PREFIX.length)) ||
				mediaContext.retainedUnavailableCaseImages?.get(id)?.has(value)
			)
				continue;
			errors.push(
				validationError(
					"SUITE_DANGLING_MEDIA_REF",
					"app",
					`An image-map locale "${id}" points to "${value}", which has no bundled file.`,
					loc,
				),
			);
		}
		for (const fn of collectXPathFunctions(template)) {
			for (const wirePath of extractJrFileLiterals(fn)) {
				if (manifest.has(wirePath)) continue;
				errors.push(
					validationError(
						"SUITE_DANGLING_MEDIA_REF",
						"app",
						`An image-map <template form="${getAttributeValue(template, "form")}"> inlines a media reference "jr://file/${wirePath}" that the compile-time manifest has no entry for. The device resolves this jr:// reference against media_suite.xml's local resources, so a reference without a bundled file renders as a broken icon. This is a bug in the suite generator.`,
						loc,
					),
				);
			}
		}
	}

	return errors;
}

/** Only actual XPath string literal nodes are media candidates. A quoted
 * substring inside a different string is data, not a second XPath literal. */
function extractJrFileLiterals(source: string): string[] {
	const paths: string[] = [];
	const cursor = parser.parse(source).cursor();
	do {
		if (cursor.type.name !== "StringLiteral") continue;
		const quoted = source.slice(cursor.from, cursor.to);
		const quote = quoted[0];
		const value = quoted
			.slice(1, -1)
			.split(quote + quote)
			.join(quote);
		if (value.startsWith(JR_FILE_PREFIX))
			paths.push(value.slice(JR_FILE_PREFIX.length));
	} while (cursor.next());
	return paths;
}

// ── Sort — silently tolerated (behaves-wrong, never throws) ────────

/**
 * `<sort>` attribute checks. `DetailFieldParser::parseSort` swallows a bad
 * `@order` / `@direction` / `@type` and `parseBlanksPreference` swallows a bad
 * `@blanks` — the sort silently falls back to a default and the runtime sorts
 * wrong without ever throwing. Nothing in the device flags these, so the oracle
 * must: each is a generator bug the fuzzer hunts.
 */
function checkSort(
	model: SuiteModel,
	loc: ValidationLocation,
): ValidationError[] {
	const errors: ValidationError[] = [];

	for (const sort of findAll((el) => el.name === "sort", model.doc.children)) {
		const order = getAttributeValue(sort, "order");
		// An empty / absent order is the "no explicit order" state Core tolerates
		// cleanly; only a present non-integer silently misbehaves.
		if (order !== undefined && order !== "" && !isWireInteger(order)) {
			errors.push(
				validationError(
					"SUITE_SORT_BAD_ORDER",
					"app",
					`The suite has a <sort order="${order}"> whose order isn't an integer. CommCare silently ignores a non-integer order, so the sort runs in the wrong sequence with no error. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		const direction = getAttributeValue(sort, "direction");
		if (
			direction !== undefined &&
			direction !== "" &&
			!VALID_SORT_DIRECTIONS.has(direction)
		) {
			errors.push(
				validationError(
					"SUITE_SORT_BAD_DIRECTION",
					"app",
					`The suite has a <sort direction="${direction}">, but CommCare only honors "ascending" or "descending" and silently ignores anything else, the column sorts the wrong way with no error. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		const type = getAttributeValue(sort, "type");
		if (type !== undefined && type !== "" && !VALID_SORT_TYPES.has(type)) {
			errors.push(
				validationError(
					"SUITE_SORT_BAD_TYPE",
					"app",
					`The suite has a <sort type="${type}">, but CommCare only honors "int", "double", or "string" and silently ignores anything else, the column sorts under the wrong comparator with no error. This is a bug in the suite generator.`,
					loc,
				),
			);
		}

		const blanks = getAttributeValue(sort, "blanks");
		if (
			blanks !== undefined &&
			blanks !== "" &&
			!VALID_SORT_BLANKS.has(blanks)
		) {
			errors.push(
				validationError(
					"SUITE_SORT_BAD_BLANKS",
					"app",
					`The suite has a <sort blanks="${blanks}">, but CommCare only honors "first" or "last" and silently ignores anything else. Blank values sort in the wrong place with no error. This is a bug in the suite generator.`,
					loc,
				),
			);
		}
	}

	return errors;
}

// ── Public API ─────────────────────────────────────────────────────

/**
 * Validate a generated `suite.xml` string against CommCare's suite-parse +
 * session-runtime contract. `appStringKeys` is the set of locale ids the
 * compiler registered into `app_strings.txt` (pass `new Set(Object.keys(
 * appStrings))` from the compiler, or parse the `key=value` lines of the
 * emitted `app_strings.txt` in the fuzzer). Returns structured errors (empty
 * array on a clean suite).
 *
 * `mediaContext`, when supplied, additionally resolves every menu-borne
 * `<text form="image|audio|video">` locale value AND every image-map
 * `<template form="image">` inlined jr:// literal against the bundled-media
 * manifest. Omit (or pass `undefined`) on the media-OFF path: the suite then
 * carries no media references to resolve.
 *
 * The oracle is app-scoped — suite findings carry no per-form location, only an
 * optional `moduleName` when an error is module-bounded (e.g. a menu→command
 * miss names the offending `m{N}` menu).
 */
export function validateSuite(
	suiteXml: string,
	appStringKeys: ReadonlySet<string>,
	mediaContext?: SuiteMediaContext,
): ValidationError[] {
	const suite = readSuiteForOracle(suiteXml);
	return [
		...validateSuiteStructure(suite),
		...validateSuiteStrings(suite, appStringKeys, mediaContext),
	];
}

/** A `suite.xml` read once by the oracle: its structural model, or the
 *  findings that stop it being read. */
export type OracleSuite =
	| { readonly kind: "read"; readonly model: SuiteModel }
	| { readonly kind: "unread"; readonly errors: readonly ValidationError[] };

/** Every check of `validateSuite` that reads no app-string table: run once
 *  for a suite whatever tables it is held to. */
export function validateSuiteStructure(
	suite: OracleSuite,
	assignedLookupSources: readonly string[] = [],
): ValidationError[] {
	if (suite.kind === "unread") return [...suite.errors];
	const { model } = suite;
	const loc: ValidationLocation = {};
	return [
		// Category 1 — fatal at parse.
		...checkSuiteVersion(model, loc),
		...checkDatums(model, loc),
		...checkDetails(model, loc),
		...checkEntries(model, loc),
		...checkPrompts(model, loc),
		...checkStacks(model, loc),
		...checkEndpoints(model, loc),
		...checkXPathSurfaces(model, loc),
		...checkQueryData(model, loc),
		// Category 2 — parse-clean, runtime-fatal.
		...checkIdUniqueness(model, loc),
		...checkMenuCommands(model, loc),
		...checkMenuRoots(model, loc),
		...checkDetailReferences(model, loc),
		...checkInstanceResolution(model, loc),
		...checkUnreadInstances(model, loc),
		...checkFixtures(model, loc, assignedLookupSources),
		// Sort — silently tolerated.
		...checkSort(model, loc),
	];
}

/** The checks of `validateSuite` that read one app-string table: every
 *  `<locale id>` resolves in `appStringKeys`, and, with `mediaContext`, every
 *  media reference resolves to a bundled file. Nothing for a suite that does
 *  not read, whose findings `validateSuiteStructure` gives. */
export function validateSuiteStrings(
	suite: OracleSuite,
	appStringKeys: ReadonlySet<string>,
	mediaContext?: SuiteMediaContext,
): ValidationError[] {
	if (suite.kind === "unread") return [];
	const loc: ValidationLocation = {};
	return [
		...checkLocaleResolution(suite.model, appStringKeys, loc),
		// Media wire-path resolution — fires only when the caller supplied a
		// media context (the app_strings values + the bundled-media manifest).
		...checkMediaResolution(suite.model, mediaContext, loc),
	];
}

/** Parse `suiteXml` and build the oracle's structural model of it once. */
export function readSuiteForOracle(suiteXml: string): OracleSuite {
	const loc: ValidationLocation = {};

	// Syntax and decoded values come from one namespace-aware XML parse.
	const parsed = tryParseXml(suiteXml);
	if ("issue" in parsed) {
		return {
			kind: "unread",
			errors: [
				validationError(
					"SUITE_PARSE_ERROR",
					"app",
					`The generator produced malformed suite.xml that CommCare will reject: ${parsed.issue}. This is a bug in the suite generator.`,
					loc,
				),
			],
		};
	}

	const { doc } = parsed;

	const suiteEl = doc.children.find(
		(child): child is Element => isTag(child) && child.name === "suite",
	);
	if (suiteEl === undefined) {
		return {
			kind: "unread",
			errors: [
				validationError(
					"SUITE_NO_SUITE_ELEMENT",
					"app",
					`The generated suite.xml has no <suite> root element. This is a bug in the suite generator.`,
					loc,
				),
			],
		};
	}

	// Build the shared structural model once.
	const detailIds = new Set<string>();
	for (const detail of findAll((el) => el.name === "detail", doc.children)) {
		// Only top-level details participate in the suite-global id table; a
		// nested sub-detail is scoped to its parent.
		const parent = detail.parent;
		if (parent !== null && isTag(parent) && parent.name === "detail") continue;
		const id = getAttributeValue(detail, "id");
		if (id) detailIds.add(id);
	}

	const commandIds = new Set<string>();
	const directCommandInstanceScopes = new Map<string, EntryScope>();
	const entryScopes: EntryScope[] = [];
	for (const entry of findAll(
		(el) =>
			el.name === "entry" || el.name === "remote-request" || el.name === "view",
		doc.children,
	)) {
		entryScopes.push({
			element: entry,
			declaredInstances: collectDeclaredInstances(entry),
		});
	}
	// Command ids defined by entry-like elements (the menu→command resolution
	// targets). `<view>` is included for forward-compat — Core treats it as a
	// command-bearing entry kind.
	for (const cmd of findAll(
		(el) =>
			el.name === "command" &&
			el.parent !== null &&
			isTag(el.parent) &&
			(el.parent.name === "entry" ||
				el.parent.name === "remote-request" ||
				el.parent.name === "view"),
		doc.children,
	)) {
		const id = getAttributeValue(cmd, "id");
		if (id) {
			commandIds.add(id);
			const parent = cmd.parent;
			if (parent !== null && isTag(parent)) {
				const scope = entryScopes.find(
					(candidate) => candidate.element === parent,
				);
				if (scope !== undefined) directCommandInstanceScopes.set(id, scope);
			}
		}
	}

	const menuScopes: MenuScope[] = findAll(
		(el) => el.name === "menu",
		doc.children,
	).map((menu) => ({
		element: menu,
		id: getAttributeValue(menu, "id"),
		root: getAttributeValue(menu, "root"),
		commandIds: getChildren(menu).flatMap((child) => {
			if (!isTag(child) || child.name !== "command") return [];
			const id = getAttributeValue(child, "id");
			return id === undefined ? [] : [id];
		}),
		declaredInstances: collectDeclaredInstances(menu),
	}));

	// Detail → loading-entry map. A `<datum detail-select>` / `detail-confirm>`
	// names the detail an entry loads; the detail's instance refs resolve against
	// that entry's scope. Built by walking each entry scope's datums so the C2-4
	// detail check can intersect the scopes of every entry that loads a detail.
	const detailReferrers = new Map<string, EntryScope[]>();
	for (const scope of entryScopes) {
		for (const datum of findAll(
			(el) => el.name === "datum" || el.name === "instance-datum",
			scope.element.children,
		)) {
			for (const attr of [
				"detail-select",
				"detail-confirm",
				"detail-inline",
				"detail-persistent",
			]) {
				const detailId = getAttributeValue(datum, attr);
				if (detailId === undefined) continue;
				const list = detailReferrers.get(detailId);
				// One entry may name the same detail on both detail-select and
				// detail-confirm; record the scope once per (detail, entry) pair so
				// the intersection isn't skewed by a self-duplicate.
				if (list === undefined) {
					detailReferrers.set(detailId, [scope]);
				} else if (!list.includes(scope)) {
					list.push(scope);
				}
			}
		}
	}

	// Every invariant runs against this one shared model. Order is cosmetic:
	// errors accumulate into one flat array the caller renders.
	return {
		kind: "read",
		model: {
			doc,
			suite: suiteEl,
			detailIds,
			commandIds,
			entryScopes,
			menuScopes,
			directCommandInstanceScopes,
			detailReferrers,
		},
	};
}
