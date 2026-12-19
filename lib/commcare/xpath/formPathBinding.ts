import { partAnswer } from "@/lib/domain/answers";
import {
	restoredCaseKey,
	restoredLeafType,
} from "@/lib/domain/expression/chosenCase";
import {
	activeRowScope,
	type CaseRowScope,
	choiceRowsAlwaysEmpty,
	type ExpressionContext,
	pushRowScope,
	type RowScope,
	readsProjectSearchResults,
	withFormContextNode,
	withProjectedNode,
} from "@/lib/domain/expression/context";
import {
	isSearchPromptDeviceExpression,
	readsCurrentSearchAnswers,
	serverOnlySearchSlot,
} from "@/lib/domain/expression/profiles";
import {
	listChildCountSlot,
	positionedRestoredSearchCase,
} from "@/lib/domain/expression/ruleSets";
import { expressionRowScope } from "@/lib/domain/expression/typeChecker";
import {
	datumRefKey,
	type Expression,
	type FieldSpelling,
	type FormNodeRef,
	type FormStepFilter,
	isQueriedChoiceSlot,
	isSearchChoiceSlot,
	isTerm,
	restoredCaseAttribute,
	SESSION_CONTEXT_FIELDS,
	type Term,
} from "@/lib/domain/expression/types";
import {
	walkExpressionNodes,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import type { LookupColumnId, LookupTableId } from "@/lib/domain/lookupIds";
import {
	locationPropertiesOf,
	organizationLevelsOf,
} from "@/lib/domain/organization";
import {
	CASE_NODE_ATTRIBUTE_PROPERTIES,
	isStandardCaseListProperty,
} from "@/lib/domain/standardCaseProperties";
import { asUuid } from "@/lib/domain/uuid";
import { XML_NCNAME_PATTERN } from "@/lib/domain/xmlName";
import {
	type EntryDatumId,
	entryDatumIds,
	entryDatumRefs,
	formLinkProjectionContext,
} from "../formLinkProjection";
import { bindLookupRead, lookupReadSyntax } from "../lookup/readPath";
import { CASE_LIST_SEARCH_TEXT_DATA_NAME } from "../sessionContext";
import {
	inlineSearchInstance,
	searchInputInstanceForModule,
} from "../suite/case-search/types";
import type { FormNodeProjection } from "./formNodeProjection";
import { FormParseRefusal, refuse } from "./formParseIssues";
import type { FormParseScope } from "./formParseScope";
import {
	anyNameTest,
	caseRowIdentities,
	type FormSyntax,
	literalInstanceId,
	readFormSyntax,
} from "./formSyntax";
import { searchAnswerNames } from "./searchAnswerNames";

export interface FormPathBinder {
	readonly scope: FormParseScope;
	readonly projection?: FormNodeProjection;
	readonly caseQueries: WeakMap<FormSyntax, Expression>;
	readonly savedCaseIds: WeakSet<FormSyntax>;
	bind(node: FormSyntax, context: ExpressionContext): Expression;
	term(
		value: Term,
		node: { readonly from: number; readonly to: number },
	): Expression;
	remember<T extends Expression | Term>(
		value: T,
		node: { readonly from: number; readonly to: number },
	): T;
	hint(node: FormSyntax): Expression | Term | undefined;
	worker(slug: string, source?: "worker-record"): Term;
}
interface Step {
	node: FormSyntax;
	where: FormSyntax[];
}
interface ReadPath {
	root?: FormSyntax;
	steps: Step[];
}
function flatten(node: FormSyntax): ReadPath {
	if (node.kind === "child") {
		if (node.descendant)
			refuse(
				"axis",
				node,
				"This path skips over unnamed steps. You can write each step, such as ../group/question.",
			);
		const path =
			node.left === undefined
				? {
						root: {
							kind: "root",
							from: node.from,
							to: node.from + 1,
						} as FormSyntax,
						steps: [],
					}
				: flatten(node.left);
		const right = flatten(node.step);
		if (right.root !== undefined)
			path.steps.push({ node: right.root, where: [] });
		path.steps.push(...right.steps);
		return path;
	}
	if (node.kind === "filter") {
		const path = flatten(node.base);
		const last = path.steps.at(-1);
		if (
			last === undefined ||
			["self", "parent", "group", "call"].includes(last.node.kind)
		)
			refuse(
				"filter-root",
				node,
				"This filter needs a named question, record list or data table step. You can move the [ ] onto that step.",
			);
		last.where.push(node.where);
		return path;
	}
	if (node.kind === "root" || node.kind === "call" || node.kind === "group")
		return { root: node, steps: [] };
	return { steps: [{ node, where: [] }] };
}
function name(
	node: FormSyntax,
): { name: string; attribute: boolean } | undefined {
	if (node.kind === "axis") {
		if (node.axis !== "attribute" && node.axis !== "child")
			refuse(
				"axis",
				node,
				`The ${node.axis} axis isn't available here. You can write each named step directly.`,
			);
		const result = name(node.value);
		return result === undefined
			? undefined
			: { name: result.name, attribute: node.axis === "attribute" };
	}
	if (node.kind !== "name") return undefined;
	if (node.wildcard)
		refuse(
			"wildcard",
			node,
			"A * step reads whatever happens to be there, so a new question or a rename could change what it means. You can name the question or property you mean.",
		);
	return { name: node.name, attribute: false };
}
function plain(step: Step | undefined, expected: string): boolean {
	if (step === undefined || step.where.length > 0) return false;
	const named = name(step.node);
	return named?.name === expected && !named.attribute;
}
function anyChild(node: FormSyntax): boolean {
	return (
		anyNameTest(node) ||
		(node.kind === "axis" && node.axis === "child" && anyChild(node.value))
	);
}
function contextStep(node: FormSyntax): "self" | "parent" | undefined {
	if (node.kind === "self" || node.kind === "parent") return node.kind;
	if (
		node.kind === "axis" &&
		(node.axis === "self" || node.axis === "parent") &&
		node.value.kind === "call" &&
		node.value.name === "node" &&
		node.value.args.length === 0
	)
		return node.axis;
}
function expressionTerm(
	value: Expression | Term | undefined,
): Term | undefined {
	return value?.kind === "term"
		? value.term
		: value !== undefined && isTerm(value)
			? value
			: undefined;
}

/** Index declarations once for all the unqualified reads of the same
 * catalog. A literal restored child can match any number of types. */
const propertyOwners = partAnswer(
	"Case property declarations in form queries",
	(types: ExpressionContext["facts"]["caseTypes"]) => {
		const owners = new Map<string, Set<string>>();
		for (const type of types)
			for (const { name } of type.properties) {
				const prior = owners.get(name);
				if (prior) prior.add(type.name);
				else owners.set(name, new Set([type.name]));
			}
		return owners;
	},
	{ heldWhileDeriving: true },
);

/** A reviewed source expression can retain a physical detail when the
 * builder changes its comparison or position through the formula editor. */
function sourceLookupProperty(
	binder: FormPathBinder,
	table: LookupTableId,
	column: LookupColumnId,
	name: string,
) {
	if (!XML_NCNAME_PATTERN.test(name)) return undefined;
	if (binder.scope.reading) return { sourceName: name };
	const current = binder.scope.current;
	if (current === undefined) return undefined;
	let held = false;
	function matches(read: import("@/lib/domain/lookupRead").LookupRead) {
		if (
			typeof read === "string" ||
			!("columnId" in read) ||
			read.columnId !== column
		)
			return;
		const property = read.propertyId;
		const filter = read.where?.propertyId;
		held ||=
			(typeof property === "object" && property.sourceName === name) ||
			(typeof filter === "object" && filter.sourceName === name);
	}
	walkExpressionTerms(current, (term) => {
		if (term.kind === "table-column" && term.tableId === table)
			matches(term.columnId);
	});
	if (!held)
		walkExpressionNodes(current, (expression) => {
			if (expression.kind === "table-lookup" && expression.tableId === table)
				matches(expression.resultColumnId);
		});
	return held ? { sourceName: name } : undefined;
}

/** An identity predicate as the row's type inference reads it. An untyped
 *  restored row in a Search slot binds `@case_id` as the restored record's
 *  attribute, and that read still names the one case whose id the other side
 *  gives, so a key equal to the case chosen in a menu types the row as that
 *  menu's case (`typeChecker.ts::expressionRowScope`). */
function identityKey(predicate: Expression): Expression {
	if (predicate.kind !== "eq") return predicate;
	const key = (side: Expression): Expression =>
		side.kind === "term" &&
		side.term.kind === "restored-property" &&
		side.term.attribute === true &&
		side.term.name === "case_id"
			? { kind: "term", term: { kind: "prop", property: "case_id" } }
			: side;
	return {
		...predicate,
		left: key(predicate.left),
		right: key(predicate.right),
	};
}

function rowValue(
	binder: FormPathBinder,
	steps: readonly Step[],
	context: ExpressionContext,
	whole: FormSyntax,
): Term {
	const row = activeRowScope(context);
	const first = steps[0];
	if (row === undefined || first === undefined)
		refuse(
			"row-step-after-value",
			whole,
			"This path needs one property of the selected row.",
		);
	if (
		steps.length === 1 &&
		first.where.length === 0 &&
		anyChild(first.node) &&
		(isQueriedChoiceSlot(context.slot.slot) ||
			(row.kind === "case" &&
				(listChildCountSlot(context.slot.slot) ||
					(context.profile.ruleSet === "form" && row.root === "casedb"))))
	)
		return { kind: "choice-row-node", detail: "children" };
	if (row.kind === "worker-group") {
		const firstName = name(first.node);
		if (
			!first.where.length &&
			steps.length === 1 &&
			firstName &&
			((firstName.name === "id" && firstName.attribute) ||
				(firstName.name === "name" && !firstName.attribute))
		)
			return {
				kind: "worker-group-field",
				field: firstName.name as "id" | "name",
			};
		const detail = steps[1],
			keyStep = steps[2] && name(steps[2].node),
			node = detail && name(detail.node);
		if (
			plain(first, "group_data") &&
			detail &&
			node?.name === "data" &&
			!node.attribute &&
			detail.where.length <= 1 &&
			(steps.length === 2 ||
				(steps.length === 3 &&
					keyStep?.attribute &&
					keyStep.name === "key" &&
					!steps[2].where.length))
		) {
			const filter = detail.where[0];
			const attr = filter?.kind === "binary" ? name(filter.left) : undefined;
			if (
				!filter ||
				(filter.kind === "binary" &&
					filter.op === "=" &&
					attr?.attribute &&
					attr.name === "key" &&
					filter.right.kind === "string")
			) {
				const key =
					filter?.kind === "binary" && filter.right.kind === "string"
						? filter.right.value
						: undefined;
				return {
					kind: "worker-group-field",
					field: {
						detail: keyStep ? "key" : "value",
						...(key !== undefined && { key }),
					},
				};
			}
		}
		refuse(
			"row-step-after-value",
			whole,
			"A worker group has an identifier, a name and details you can read by key.",
		);
	}
	if (row.kind === "table") {
		if (binder.scope.lookup === "unavailable")
			refuse(
				"lookup-unavailable",
				whole,
				"Project data is still loading. You can try this table read again in a moment.",
			);
		const table = binder.scope.lookup.get(row.tableId);
		const projected = steps
			.map(({ node, where }) =>
				where.reduce<FormSyntax>(
					(base, predicate) => ({
						kind: "filter",
						base,
						where: predicate,
						from: base.from,
						to: predicate.to,
					}),
					node,
				),
			)
			.reduce((left, step) => ({
				kind: "child",
				left,
				step,
				descendant: false,
				from: left.from,
				to: step.to,
			}));
		const path = lookupReadSyntax(projected);
		const read =
			path &&
			table &&
			bindLookupRead(path, {
				column: (name) =>
					table.columns.find((column) => column.wireName === name)?.id,
				attribute: (name) =>
					table.attributes?.find((member) => member.wireName === name)?.id,
				property: (id, name) =>
					table.columns
						.find((column) => column.id === id)
						?.properties?.find((member) => member.wireName === name)?.id ??
					sourceLookupProperty(binder, row.tableId, id, name),
			});
		if (!read)
			refuse(
				"unknown-column",
				whole,
				`Choose a column or a detail from “${table?.name ?? "the selected table"}” for this read.`,
			);
		return { kind: "table-column", tableId: row.tableId, columnId: read };
	}
	if (steps.some((step) => step.where.length > 0))
		refuse(
			"filter-root",
			whole,
			"This filter belongs on the row before its property. You can move the [ ] onto that row.",
		);
	if (first.node.kind === "parent")
		refuse(
			"row-leaves-record",
			whole,
			"Inside a row query, .. leaves the row. You can write current()/.. to start from this question, or #form/ to name an answer.",
		);
	const named = name(first.node);
	if (named === undefined)
		refuse(
			"row-step-after-value",
			whole,
			"This path needs the name of one property of the selected row.",
		);
	const tail = steps.slice(1);
	if (row.kind === "case") {
		if (
			row.root !== "casedb" &&
			readsProjectSearchResults(context) &&
			!named.attribute &&
			tail.length === 0
		)
			return { kind: "search-result-field", name: named.name };
		if (
			named.attribute &&
			row.root === "casedb" &&
			!tail.length &&
			((restoredCaseAttribute(named.name) &&
				(context.ruleSet === "form" ||
					isQueriedChoiceSlot(context.slot.slot) ||
					isSearchPromptDeviceExpression(context.slot.slot))) ||
				(isQueriedChoiceSlot(context.slot.slot) &&
					!CASE_NODE_ATTRIBUTE_PROPERTIES.has(named.name) &&
					choiceRowsAlwaysEmpty(context)))
		)
			return { kind: "restored-property", name: named.name, attribute: true };
		if (named.attribute && !CASE_NODE_ATTRIBUTE_PROPERTIES.has(named.name))
			refuse(
				"case-row-attribute",
				first.node,
				`This record can’t supply @${named.name} here. If ${named.name} is a property, you can read it without the @.`,
			);
		if (named.attribute && named.name === "case_type" && tail.length === 0)
			return { kind: "case-row-type" };
		if (
			!named.attribute &&
			named.name === "index" &&
			row.root === "casedb" &&
			isQueriedChoiceSlot(context.slot.slot) &&
			(tail.length === 1 || tail.length === 2)
		) {
			const child = tail[0].node;
			const all = anyNameTest(child);
			const identifier = all ? undefined : name(child);
			const member = tail[1] && name(tail[1].node);
			if (
				(all || (identifier && !identifier.attribute)) &&
				((all && !member) ||
					(member?.attribute &&
						(member.name === "relationship" || member.name === "case_type")))
			)
				return {
					kind: "restored-links",
					...(identifier && { identifier: identifier.name }),
					...(member && {
						detail:
							member.name === "relationship" ? "relationship" : "record-type",
					}),
				};
		}
		if (!named.attribute && named.name === "index" && tail.length === 1) {
			const identifier = name(tail[0].node);
			const saved = binder.hint(whole);
			const unqualified =
				saved?.kind === "project" &&
				saved.value.kind === "case-index" &&
				saved.value.caseType === undefined;
			if (identifier !== undefined && !identifier.attribute)
				return {
					kind: "case-index",
					identifier: identifier.name,
					...(row.caseType === undefined || unqualified
						? {}
						: { caseType: row.caseType }),
				};
		}
		if (tail.length > 0)
			refuse(
				"row-step-after-value",
				whole,
				`${named.name} is a single value, so this path can't go past it. You can read the related record with its own query.`,
			);
		// A business property can share its name with a metadata attribute or
		// with an HQ detail-screen alias. In an XForm these are literal child nodes.
		if (
			!named.attribute &&
			row.root === "casedb" &&
			((context.ruleSet === "form" &&
				(CASE_NODE_ATTRIBUTE_PROPERTIES.has(named.name) ||
					(row.caseType === undefined &&
						["name", "date-opened", "external-id"].includes(named.name)))) ||
				(isQueriedChoiceSlot(context.slot.slot) &&
					(CASE_NODE_ATTRIBUTE_PROPERTIES.has(named.name) ||
						["name", "date-opened", "external-id"].includes(named.name))))
		) {
			return { kind: "restored-property", name: named.name };
		}
		if (
			row.root === "casedb" &&
			row.caseType === undefined &&
			(isSearchPromptDeviceExpression(context.slot.slot) ||
				serverOnlySearchSlot(context.profile))
		)
			return {
				kind: "restored-property",
				name: named.name,
				...(named.attribute && { attribute: true }),
			};
		const property =
			!named.attribute &&
			named.name === "name" &&
			binder.scope.reading?.caseNameAlias !== false
				? "case_name"
				: named.name;
		let caseType = row.caseType;
		if (binder.savedCaseIds.has(whole)) {
			const saved = expressionTerm(binder.hint(whole));
			if (
				saved?.kind === "prop" &&
				saved.property === "case_id" &&
				saved.caseType === undefined
			)
				caseType = undefined;
		}
		if (
			!named.attribute &&
			row.root === "casedb" &&
			isQueriedChoiceSlot(context.slot.slot) &&
			caseType !== undefined &&
			!isStandardCaseListProperty(property) &&
			!context.facts.caseTypes
				.find((type) => type.name === caseType)
				?.properties.some((field) => field.name === property)
		) {
			return { kind: "restored-property", name: property };
		}
		if (caseType === undefined && !isStandardCaseListProperty(property)) {
			if (row.root === "casedb" && isQueriedChoiceSlot(context.slot.slot))
				return { kind: "restored-property", name: property };
			const owners = propertyOwners(context.facts.caseTypes).get(property);
			const prior = binder.hint(whole);
			const hint =
				prior?.kind === "project" ? prior.value : expressionTerm(prior);
			if (
				hint?.kind === "prop" &&
				hint.property === property &&
				hint.caseType !== undefined &&
				owners?.has(hint.caseType)
			)
				caseType = hint.caseType;
			else {
				// Neither a neighboring edit nor the later addition of a
				// declaration should capture an existing literal read.
				if (
					row.root === "casedb" &&
					context.ruleSet === "form" &&
					!named.attribute &&
					restoredLeafType(named.name, false) &&
					(owners?.size !== 1 ||
						(hint?.kind === "restored-property" && hint.name === named.name))
				)
					return { kind: "restored-property", name: named.name };
				const first = owners?.values().next().value;
				if (owners?.size !== 1 || first === undefined)
					refuse(
						"case-query-untyped",
						whole,
						`You can add [@case_type = '${first ?? "visit"}'] so this query knows which records to read.`,
					);
				caseType = first;
			}
		}
		return {
			kind: "prop",
			property,
			...(caseType === undefined ? {} : { caseType }),
		};
	}

	if (row.kind === "location") {
		if (
			!named.attribute &&
			named.name === "location_data" &&
			tail.length === 1
		) {
			const property = name(tail[0].node);
			const matches =
				property === undefined || property.attribute
					? []
					: Object.values(locationPropertiesOf(binder.scope.doc)).filter(
							(value) => value.slug === property.name,
						);
			if (matches.length !== 1)
				refuse(
					"unknown-location-property",
					whole,
					`Places have no property ${property?.name ?? "at this path"}. You can check the place properties in App setup, Organization.`,
				);
			return { kind: "location-field", field: { property: matches[0].uuid } };
		}
		if (tail.length > 0)
			refuse(
				"row-step-after-value",
				whole,
				`${named.name} is a single value, so this path can't go past it.`,
			);
		if (named.attribute && (named.name === "id" || named.name === "type"))
			return { kind: "location-field", field: named.name };
		if (named.attribute && named.name.endsWith("_id")) {
			const code = named.name.slice(0, -3);
			const levels = Object.values(
				organizationLevelsOf(binder.scope.doc),
			).filter((level) => level.code === code);
			if (levels.length !== 1)
				refuse(
					"unknown-level",
					whole,
					`There's no organization level with the code ${code}. You can check the level codes in App setup, Organization.`,
				);
			return { kind: "location-field", field: { level: levels[0].uuid } };
		}
		if (
			!named.attribute &&
			["name", "site_code", "external_id", "latitude", "longitude"].includes(
				named.name,
			)
		)
			return {
				kind: "location-field",
				field: named.name as
					| "name"
					| "site_code"
					| "external_id"
					| "latitude"
					| "longitude",
			};
		refuse(
			"unknown-location-property",
			whole,
			`Places have no property ${named.name}. You can check the place properties in App setup, Organization.`,
		);
	}
	refuse(
		"row-step-after-value",
		whole,
		"This path needs a property from its row.",
	);
}

/** Prefer an existing lookup read when it can represent the whole path,
 * including the selected occurrence or its detail. Other predicates run
 * at the named leaf and retain their original order and numeric semantics. */
function projectedExpression(
	binder: FormPathBinder,
	steps: readonly Step[],
	context: ExpressionContext,
	whole: FormSyntax,
	of?: Expression,
): Expression {
	const term = (parts: readonly Step[], spelling: FormSyntax) => {
		const value = rowValue(binder, parts, context, spelling);
		return of
			? binder.remember(
					{
						kind: "project",
						of,
						value: binder.remember(value, {
							from: parts[0].node.from,
							to: spelling.to,
						}),
					},
					whole,
				)
			: binder.term(value, spelling);
	};
	const last = steps.at(-1);
	if (
		!last?.where.length ||
		!(
			isQueriedChoiceSlot(context.slot.slot) ||
			(isSearchPromptDeviceExpression(context.slot.slot) &&
				of?.kind === "cases" &&
				of.source === "casedb")
		)
	)
		return term(steps, whole);
	if (activeRowScope(context)?.kind === "table") {
		try {
			return term(steps, whole);
		} catch (error) {
			if (!(error instanceof FormParseRefusal)) throw error;
		}
	}
	const base = term([...steps.slice(0, -1), { ...last, where: [] }], last.node);
	const selected = withProjectedNode(context, base);
	const [first, ...rest] = last.where.map((predicate) =>
		binder.bind(predicate, selected),
	);
	return binder.remember(
		{ kind: "filtered-nodes", of: base, where: [first, ...rest] },
		whole,
	);
}

function instancePath(
	binder: FormPathBinder,
	path: ReadPath,
	context: ExpressionContext,
	whole: FormSyntax,
): Expression {
	const root = path.root;
	const literal = literalInstanceId(root);
	if (root === undefined || literal === undefined)
		refuse(
			"instance-argument",
			whole,
			"instance() needs the name of what it reads in quotes, such as instance('casedb').",
		);
	const reading = binder.scope.reading;
	const binding = reading?.instanceSource(literal.value, literal.from);
	const localId = binding?.localId ?? literal.value;
	const source = binding?.source;
	if (reading !== undefined && source === undefined)
		refuse(
			"instance-unknown",
			whole,
			`This form reads instance('${localId}'), whose source Nova can't resolve. You can read records, the session, data tables, places and search answers.`,
		);
	const id =
		source?.kind === "native"
			? source.id
			: source?.kind === "table"
				? `item-list:${source.tag}`
				: localId;
	const steps = path.steps;
	const form = context.form;
	const entryDatums = (): readonly EntryDatumId[] => {
		if (form !== undefined)
			return entryDatumIds(
				binder.scope.doc,
				formLinkProjectionContext(binder.scope.doc, {
					entryMetadataOnly: true,
				}),
				form.moduleUuid,
				form.formUuid,
			);
		// A reading of an app made in CommCare HQ binds a menu's own slot
		// through the datums its case list's entry holds before the menu's
		// own choice: the cases chosen in the menus above it.
		const slot = context.slot;
		if (binder.scope.reading === undefined || slot.entity !== "module")
			return [];
		const rows = entryDatumIds(
			binder.scope.doc,
			formLinkProjectionContext(binder.scope.doc, {
				entryMetadataOnly: true,
			}),
			slot.uuid,
		);
		const own = rows.findLastIndex((row) =>
			row.refs.some(
				(ref) => ref.kind === "selected-case" && ref.module === slot.uuid,
			),
		);
		return own === -1 ? rows : rows.slice(0, own);
	};
	if (
		(source?.kind === "selected" || reading === undefined) &&
		plain(steps[0], "results") &&
		steps[1] &&
		plain({ ...steps[1], where: [] }, "value") &&
		steps.length === 2
	) {
		const chosen = entryDatums().find(
			(row) =>
				!row.scalar &&
				row.id === (source?.kind === "selected" ? source.datum : localId),
		);
		const ref = chosen?.refs.find((ref) => ref.kind === "selected-case");
		if (ref?.kind === "selected-case") {
			const values: Expression = { kind: "selected-cases", module: ref.module };
			if (!steps[1].where.length) return binder.remember(values, whole);
			const selected = withProjectedNode(context, values);
			const [first, ...rest] = steps[1].where.map((predicate) =>
				binder.bind(predicate, selected),
			);
			return binder.remember(
				{ kind: "filtered-nodes", of: values, where: [first, ...rest] },
				whole,
			);
		}
	}
	if (source?.kind === "selected")
		refuse(
			"instance-unknown",
			whole,
			`This form has no matching list of chosen records at instance('${localId}') on this path.`,
		);
	if (id === "commcaresession") {
		const predicates = steps.at(-1)?.where ?? [];
		if (
			steps.length === 3 &&
			plain(steps[0], "session") &&
			plain(steps[1], "context") &&
			anyChild(steps[2].node)
		) {
			const values: Expression = {
				kind: "term",
				term: { kind: "session-context-nodes" },
			};
			if (!predicates.length) return binder.remember(values, whole);
			const selected = withProjectedNode(context, values);
			const [first, ...rest] = predicates.map((predicate) =>
				binder.bind(predicate, selected),
			);
			return binder.remember(
				{ kind: "filtered-nodes", of: values, where: [first, ...rest] },
				whole,
			);
		}
		const filteredOpeningValue =
			context.ruleSet === "form" &&
			steps.length === 3 &&
			plain(steps[1], "data");
		if (
			!plain(steps[0], "session") ||
			steps.length < 3 ||
			steps.slice(0, -1).some((step) => step.where.length > 0) ||
			(predicates.length > 0 && !filteredOpeningValue)
		)
			refuse(
				"unknown-datum",
				whole,
				"This session path doesn't name a value the form opens with. You can read a question or a case property instead.",
			);
		const branch = name(steps[1].node);
		const leaf = name(steps[steps.length - 1].node);
		if (leaf === undefined || leaf.attribute)
			refuse("unknown-datum", whole, "This session path needs a named value.");
		if (
			branch?.name === "user" &&
			steps.length === 4 &&
			plain(steps[2], "data")
		)
			return binder.term(binder.worker(leaf.name), whole);
		if (
			branch?.name === "context" &&
			steps.length === 3 &&
			SESSION_CONTEXT_FIELDS.includes(
				leaf.name as (typeof SESSION_CONTEXT_FIELDS)[number],
			)
		)
			return binder.term(
				{
					kind: "session-context",
					field: leaf.name as (typeof SESSION_CONTEXT_FIELDS)[number],
				},
				whole,
			);
		// Core adds `stringquery` beside the datums, from each frame step's
		// last case list search (`SessionInstanceBuilder.addUserQueryData`);
		// no Nova datum takes that id, so it shadows none.
		if (
			branch?.name === "data" &&
			steps.length === 3 &&
			leaf.name === CASE_LIST_SEARCH_TEXT_DATA_NAME
		)
			return binder.remember({ kind: "case-list-search-text" }, whole);
		if (branch?.name === "data" && steps.length === 3) {
			const datums = entryDatums();
			// A menu's slot prints a chosen case under its id from before HQ
			// aligns a child entry with its root menu, where the two differ
			// (`formLinkProjection.ts::caseListStepDatumId`).
			const datum =
				datums.find((datum) => datum.id === leaf.name) ??
				(form === undefined
					? datums.find((datum) => datum.chainId === leaf.name)
					: undefined);
			if (datum === undefined || datum.refs.length === 0)
				refuse(
					"unknown-datum",
					whole,
					`This form doesn't open with a session value named "${leaf.name}". ${
						datums.some((row) => row.refs.length > 0)
							? `Its session values are ${datums
									.filter((row) => row.refs.length > 0)
									.map((row) => row.id)
									.join(", ")}.`
							: "You can read a question or a case property instead."
					}`,
				);
			if (!datum.scalar)
				refuse(
					"multi-select-datum-value",
					whole,
					`${leaf.name} holds the chosen records as a list. You can read them as instance('${leaf.name}')/results/value.`,
					`instance('${leaf.name}')/results/value`,
				);
			const hint = expressionTerm(binder.hint(whole));
			const refs = entryDatumRefs(datum);
			const ref =
				hint?.kind === "session-datum" &&
				refs.some((ref) => datumRefKey(ref) === datumRefKey(hint.datum))
					? hint.datum
					: (refs.find(
							(ref) =>
								ref.kind === "new-child-case" && ref.operation !== undefined,
						) ?? refs[0]);
			const value = binder.term({ kind: "session-datum", datum: ref }, whole);
			if (predicates.length === 0) return value;
			if (ref.kind !== "entry-value")
				refuse(
					"unknown-datum",
					whole,
					"This filter needs a named opening value.",
				);
			const projected = withProjectedNode(context, value);
			const [first, ...rest] = predicates.map((predicate) =>
				binder.bind(predicate, projected),
			);
			return binder.remember(
				{ kind: "filtered-nodes", of: value, where: [first, ...rest] },
				whole,
			);
		}
		refuse(
			"unknown-datum",
			whole,
			`This form doesn't open with a session value at this path. You can read a question or a case property instead.`,
		);
	}
	const companionSearch = context.companionSearchStorage;
	if (id === "results" && companionSearch !== id) {
		const ownType =
			form === undefined
				? undefined
				: context.facts.moduleCaseTypes.get(form.moduleUuid);
		refuse(
			"search-results-remote",
			whole,
			`This form opens after the worker leaves the search, so its results are gone by then. You can read the case the worker chose${
				ownType === undefined ? "" : ` with #${ownType}/`
			} instead.`,
		);
	}
	const searchChoice = isSearchChoiceSlot(context.slot.slot);
	const currentAnswers = readsCurrentSearchAnswers(context.slot.slot);
	const answerRows = searchChoice || currentAnswers;
	if (
		id === "search-input:results" ||
		id.startsWith("search-input:results:") ||
		(answerRows && id === "search-input")
	) {
		const earlierSearch = answerRows
			? [...(context.searchChoiceSuppliers ?? [])].find(
					([, name]) => id === `search-input:results:${name}`,
				)?.[0]
			: undefined;
		const unavailable =
			answerRows &&
			earlierSearch === undefined &&
			id !== "search-input" &&
			context.slot.entity === "module" &&
			id !==
				searchInputInstanceForModule(
					binder.scope.doc.modules[context.slot.uuid],
				)
				? id === "search-input:results"
					? ("standalone" as const)
					: { inline: id.slice("search-input:results:".length) }
				: undefined;
		if (unavailable && searchChoice)
			refuse(
				"search-answer-unloaded",
				whole,
				"This expression needs answers from a Search that hasn't run on every route to this screen.",
			);
		// Core builds this instance as <input><field name="…">answer</field>
		// …</input> (`VirtualInstances.java::buildSearchInputInstance`), so an
		// answer is read as /input/field[@name = '<name>'] with the name quoted.
		const field = steps[1];
		const anyField = field !== undefined && answerRows && anyChild(field.node);
		const named =
			field === undefined || anyField ? undefined : name(field.node);
		const predicate = field?.where.length === 1 ? field.where[0] : undefined;
		const keyed =
			predicate?.kind === "binary" &&
			predicate.op === "=" &&
			predicate.right.kind === "string"
				? { key: name(predicate.left), value: predicate.right.value }
				: undefined;
		if (
			answerRows &&
			field &&
			steps.length === 2 &&
			plain(steps[0], "input") &&
			(anyField || (named?.name === "field" && !named.attribute)) &&
			(unavailable ||
				anyField ||
				keyed?.key?.name !== "name" ||
				!keyed.key.attribute)
		) {
			const rows = binder.term(
				{
					kind: "search-field-nodes",
					...(unavailable && { unavailable }),
					...(earlierSearch !== undefined && { supplier: earlierSearch }),
					...(anyField && { anyChild: true as const }),
					...(id === "search-input" && { legacySearchInstance: true as const }),
				},
				{ from: whole.from, to: field.node.to },
			);
			if (!field.where.length) return rows;
			const scoped = withProjectedNode(context, rows);
			const [first, ...rest] = field.where.map((test) =>
				binder.bind(test, scoped),
			);
			return binder.remember(
				{ kind: "filtered-nodes", of: rows, where: [first, ...rest] },
				whole,
			);
		}
		if (
			steps.length !== 2 ||
			!plain(steps[0], "input") ||
			named?.name !== "field" ||
			named.attribute ||
			keyed?.key?.name !== "name" ||
			!keyed.key.attribute
		)
			refuse(
				"unknown-search-input",
				whole,
				`This search answer path needs one of the menu's search fields, read as instance('${id}')/input/field[@name = 'field name'].`,
			);
		// A form reads its menu's Search fields. In a reading of CommCare HQ's
		// app, a menu's own slot (its filter, a Search field's condition) reads
		// the fields its profile holds. Without the reading hook a slot with
		// no form finds no field here.
		if (companionSearch && id !== `search-input:${companionSearch}`)
			refuse(
				"search-answer-unloaded",
				whole,
				"This lookup reads the answers from its own Search.",
			);
		const fields =
			form?.searchInputs ??
			(binder.scope.reading === undefined &&
			companionSearch === undefined &&
			!searchChoice
				? undefined
				: context.profile.searchInputs);
		const supplier = form?.searchSuppliers?.find(
			(search) =>
				`search-input:${inlineSearchInstance(search.resultsName)}` === id,
		);
		if (
			form &&
			supplier === undefined &&
			!(
				form.caseListRegistrationForm &&
				id ===
					`search-input:${inlineSearchInstance(binder.scope.doc.modules[form.moduleUuid]?.searchResultsName)}`
			)
		)
			refuse(
				"search-answer-unloaded",
				whole,
				"This form’s entry has not loaded that search. Choose a case through this search to use its answers.",
			);
		const external =
			earlierSearch ??
			(supplier?.module === form?.moduleUuid ? undefined : supplier?.module);
		const searchInputUuid =
			fields &&
			searchAnswerNames(fields).suppliers.get(external)?.get(keyed.value);
		if (searchInputUuid === undefined)
			refuse(
				"unknown-search-input",
				whole,
				`This menu's search has no field called ${keyed.value}.`,
			);
		return binder.term(
			{
				kind: "input",
				searchInputUuid,
				...(id === "search-input" && { legacySearchInstance: true as const }),
				...(external !== undefined && { supplier: external }),
			},
			whole,
		);
	}

	let base: Extract<
		Expression,
		{ kind: "cases" | "table-rows" | "locations" | "worker-groups" }
	>;
	let row: RowScope;
	let predicates: readonly FormSyntax[];
	const consumed = 2;
	const rowsStep = steps[1];
	if (id === "casedb" || id === companionSearch || id.startsWith("results:")) {
		const companionResults = id === companionSearch;
		if (companionSearch && id !== "casedb" && !companionResults)
			refuse(
				"search-results-remote",
				whole,
				"This lookup reads the results from its own Search.",
			);
		if (
			!plain(steps[0], id === "casedb" ? "casedb" : "results") ||
			rowsStep === undefined ||
			name(rowsStep.node)?.name !== "case"
		)
			refuse(
				"instance-unknown",
				whole,
				`The records in ${id} are at instance('${id}')/${id === "casedb" ? "casedb" : "results"}/case.`,
			);
		predicates = rowsStep.where;
		const last = predicates.at(-1);
		const inResultColumn =
			id !== "casedb" &&
			context.slot.slot === "case_list_column_expression" &&
			context.slot.member.branch === "search-result";
		const promptCaseQuery =
			id === "casedb" && isSearchPromptDeviceExpression(context.slot.slot);
		const position =
			(inResultColumn ||
				promptCaseQuery ||
				(id === "casedb" &&
					context.ruleSet === "record" &&
					(serverOnlySearchSlot(context.profile) ||
						(binder.scope.reading !== undefined &&
							predicates.length === 2)))) &&
			last?.kind === "number" &&
			Number.isInteger(last.value) &&
			last.value >= 1 &&
			last.value <= 2_147_483_647 &&
			(inResultColumn || promptCaseQuery || steps.length === consumed + 1)
				? last.value
				: undefined;
		if (position !== undefined) predicates = predicates.slice(0, -1);
		const resultSupplier = form?.searchSuppliers?.find(
			(search) => inlineSearchInstance(search.resultsName) === id,
		);
		let includeRelated = false;
		if (
			(companionResults || id.startsWith("results:")) &&
			!readsProjectSearchResults(context, resultSupplier?.module)
		) {
			const guard = predicates[0];
			const expected =
				guard?.kind === "call" &&
				guard.name === "not" &&
				guard.args.length === 1
					? guard.args[0]
					: undefined;
			const excluded =
				expected?.kind === "binary" &&
				expected.op === "=" &&
				expected.left.kind === "name" &&
				expected.left.name === "commcare_is_related_case" &&
				expected.right.kind === "call" &&
				expected.right.name === "true" &&
				expected.right.args.length === 0;
			if (excluded) predicates = predicates.slice(1);
			else includeRelated = true;
		}
		if (id.startsWith("results:") && form && resultSupplier === undefined)
			refuse(
				"search-results-remote",
				whole,
				"This form’s entry has not loaded that search.",
			);
		const currentSearchResultRow =
			inResultColumn && rowsStep.where.length === 0;
		const wholeRoster =
			inResultColumn &&
			predicates.length === 1 &&
			position === undefined &&
			last?.kind === "call" &&
			last.name === "true" &&
			last.args.length === 0;
		if (wholeRoster) predicates = [];
		base = {
			kind: "cases",
			...(resultSupplier !== undefined &&
				resultSupplier.module !== form?.moduleUuid && {
					supplier: resultSupplier.module,
				}),
			source: id === "casedb" ? "casedb" : "search-results",
			where: [],
			...(includeRelated && { includeRelatedSearchRows: true }),
			...(currentSearchResultRow && {
				currentSearchResultRow: true,
				includeRelatedSearchRows: true,
			}),
			...(position === 1 && { first: true }),
			...(position !== undefined &&
				position > 1 && { restoredPosition: position }),
		};
		// First bind only the predicates that establish a row identity. The
		// checker owns the same inference used when admitting the final tree.
		const neutral = pushRowScope(context, {
			kind: "case",
			root: id === "casedb" ? "casedb" : "results:inline",
		});
		const groupedOperands =
			id === "casedb" &&
			context.form !== undefined &&
			context.ruleSet === "form";
		const unboundIds = new Set<Expression>();
		const identityPredicates = caseRowIdentities(
			predicates,
			groupedOperands,
			name,
		).map((identity) => {
			// Only an unchanged equality can supply the existing row binding.
			// The second pass always binds the actual operands in that row.
			const { test } = identity;
			const saved = groupedOperands ? binder.hint(test) : undefined;
			if (saved?.kind === "eq") {
				if ("attribute" in identity)
					binder.savedCaseIds.add(identity.attribute);
				return identityKey(saved);
			}
			const predicate = identityKey(binder.bind(test, neutral));
			unboundIds.add(predicate);
			return predicate;
		});
		const inferred = expressionRowScope(
			{ ...base, where: identityPredicates },
			context,
			unboundIds,
		);
		const typed: CaseRowScope =
			inferred?.kind === "case"
				? inferred
				: { kind: "case", root: id === "casedb" ? "casedb" : "results:inline" };
		row = typed;
	} else if (
		(id === "groups" || id === "locations") &&
		steps.length === 1 &&
		name(steps[0].node)?.name === id &&
		!name(steps[0].node)?.attribute
	) {
		const root: Extract<Expression, { kind: "worker-groups" | "locations" }> = {
			kind: id === "groups" ? "worker-groups" : "locations",
			rootOnly: true,
			where: [],
		};
		const scoped = withProjectedNode(context, root);
		return binder.remember(
			{
				...root,
				where: steps[0].where.map((test) => binder.bind(test, scoped)),
			},
			whole,
		);
	} else if (id === "groups") {
		// HQ's UserGroupsFixtureProvider creates one group element per
		// membership and no other children. Keep the Search field's own
		// spelling so that a save preserves the editor's path exactly.
		const anyChildRow =
			searchChoice && rowsStep !== undefined && anyChild(rowsStep.node);
		if (
			!plain(steps[0], "groups") ||
			!rowsStep ||
			(!anyChildRow &&
				(name(rowsStep.node)?.name !== "group" ||
					name(rowsStep.node)?.attribute))
		)
			refuse(
				"instance-unknown",
				whole,
				"The worker’s groups are at instance('groups')/groups/group.",
			);
		base = {
			kind: "worker-groups",
			...(anyChildRow && { anyChildRow: true as const }),
			where: [],
		};
		row = { kind: "worker-group", root: "worker-groups" };
		predicates = rowsStep.where;
	} else if (id === "locations") {
		if (
			!plain(steps[0], "locations") ||
			rowsStep === undefined ||
			name(rowsStep.node)?.name !== "location"
		)
			refuse(
				"instance-unknown",
				whole,
				"Places are at instance('locations')/locations/location.",
			);
		base = { kind: "locations", where: [] };
		row = { kind: "location", root: "locations" };
		predicates = rowsStep.where;
	} else {
		// In HQ source an unregistered bare id has no factory. The authoring
		// parser may still use the local id Nova will declare for its table.
		if (binder.scope.reading !== undefined && !id.startsWith("item-list:"))
			refuse(
				"instance-unknown",
				whole,
				`CommCare can't load instance('${localId}') without a matching declaration.`,
			);
		const tag = id.startsWith("item-list:")
			? id.slice("item-list:".length)
			: id;
		if (binder.scope.lookup === "unavailable")
			refuse(
				"lookup-unavailable",
				whole,
				`Project data is still loading, so this read of ${tag} can't be checked yet. You can try again in a moment.`,
			);
		const tables = [...binder.scope.lookup.values()].filter(
			(table) => table.tag === tag,
		);
		if (tables.length !== 1)
			refuse(
				"instance-unknown",
				whole,
				`This form can't read ${id}. A form can read records (casedb), the session (commcaresession), the Project's data tables by their tag, and places (locations).`,
			);
		const table = tables[0];
		const anyChildRow =
			rowsStep !== undefined &&
			(isQueriedChoiceSlot(context.slot.slot) ||
				isSearchPromptDeviceExpression(context.slot.slot) ||
				serverOnlySearchSlot(context.profile)) &&
			anyChild(rowsStep.node);
		if (
			!plain(steps[0], `${tag}_list`) ||
			rowsStep === undefined ||
			(!anyChildRow && name(rowsStep.node)?.name !== tag)
		)
			refuse(
				"table-path-mismatch",
				whole,
				`The rows of ${tag} are at instance('${localId}')/${tag}_list/${tag}.`,
			);
		base = {
			kind: "table-rows",
			tableId: table.id,
			where: [],
			...(anyChildRow && { anyChildRow: true as const }),
		};
		row = { kind: "table", root: "table", tableId: table.id };
		predicates = rowsStep.where;
	}
	const rowContext = pushRowScope(context, row);
	const projected = steps.slice(consumed);
	const last = predicates.at(-1);
	// A reading of an app made in CommCare HQ binds a record slot's first
	// row's column with no filter as the lookup of every row, which Nova
	// prints with no filter (`fromExpression.ts`, `table-lookup`).
	const firstOfAll =
		predicates.length === 1 &&
		binder.scope.reading !== undefined &&
		context.ruleSet === "record";
	// A lookup names its rows by the table's tag; rows read through `*` keep
	// that spelling as a projection of the rows.
	if (
		base.kind === "table-rows" &&
		!base.anyChildRow &&
		(predicates.length === 2 || firstOfAll) &&
		last?.kind === "number" &&
		last.value === 1 &&
		projected.length > 0
	) {
		const value = rowValue(binder, projected, rowContext, whole);
		if (value.kind === "table-column")
			return binder.remember(
				{
					kind: "table-lookup",
					tableId: base.tableId,
					resultColumnId: value.columnId,
					where:
						predicates.length === 2
							? binder.bind(predicates[0], rowContext)
							: { kind: "match-all" },
				},
				whole,
			);
	}
	base = {
		...base,
		where: predicates.map((predicate) => binder.bind(predicate, rowContext)),
	};
	binder.remember(base, {
		from: root.from,
		to:
			projected[0]?.node.from === undefined
				? whole.to
				: (steps[consumed - 1]?.where.at(-1)?.to ??
					steps[consumed - 1].node.to),
	});
	if (projected.length === 0) return base;
	const restoredPosition = positionedRestoredSearchCase(base);
	if (
		context.ruleSet === "record" &&
		serverOnlySearchSlot(context.profile) &&
		restoredPosition !== undefined &&
		row.kind === "case" &&
		row.caseType === undefined &&
		projected.length === 1 &&
		projected[0].where.length === 0
	) {
		const leaf = name(projected[0].node);
		if (
			leaf &&
			(!leaf.attribute ||
				CASE_NODE_ATTRIBUTE_PROPERTIES.has(leaf.name) ||
				restoredCaseAttribute(leaf.name))
		)
			return binder.remember(
				{
					kind: "project",
					of: base,
					value: {
						kind: "restored-property",
						name: leaf.name,
						...(leaf.attribute && { attribute: true }),
					},
				},
				whole,
			);
	}
	const formDefault =
		context.ruleSet === "form" && context.slot.slot === "default_value";
	if (
		(context.profile.scope === "submission" ||
			context.slot.slot === "calculate" ||
			formDefault) &&
		projected.length === 1 &&
		projected[0].where.length === 0 &&
		!anyChild(projected[0].node)
	) {
		const leaf = name(projected[0].node);
		const typedId =
			leaf?.attribute &&
			leaf.name === "case_id" &&
			(context.slot.slot === "case_operation_target_expression" ||
				context.slot.slot === "case_operation_link_target_expression");
		if (
			leaf &&
			!(formDefault && leaf.attribute) &&
			restoredLeafType(leaf.name, !!leaf.attribute) &&
			restoredCaseKey(base, formDefault, typedId)
		)
			return binder.remember(
				{
					kind: "project",
					of: base,
					value: {
						kind: "restored-property",
						name: leaf.name,
						...(leaf.attribute && { attribute: true }),
					},
				},
				whole,
			);
	}
	return projectedExpression(binder, projected, rowContext, whole, base);
}

export function bindFormPath(
	binder: FormPathBinder,
	whole: FormSyntax,
	context: ExpressionContext,
): Expression {
	const path = flatten(whole);
	const reading = binder.scope.reading;
	if (reading !== undefined && path.steps[0]?.node.kind === "hashtag")
		refuseReadHashtag(path.steps[0].node);
	if (path.root?.kind === "call" && path.root.name === "instance") {
		// An ID test binds first against a neutral row, then against the
		// inferred one. A nested case instance supplies its own row in both
		// passes. Reuse only that complete query at this exact syntax site,
		// never a relative step, predicate or lookup capturing the outer row.
		const prior = binder.caseQueries.get(whole);
		if (prior !== undefined) return prior;
		const result = instancePath(binder, path, context, whole);
		if (
			result.kind === "cases" ||
			(result.kind === "project" && result.of.kind === "cases")
		)
			binder.caseQueries.set(whole, result);
		return result;
	}
	// HQ writes `current()` for the listed case in a slot that has no form and
	// lists cases (`EntriesHelper.get_filter_xpath`): its steps are that row's.
	// Core keeps the first row a predicate rescopes to as `current()` through
	// every nested predicate (`EvaluationContext.rescope`), so the steps are
	// the slot's own row's at any depth. Inside a table's rows a case value is
	// that captured row's; inside another query of cases Nova has no tree for
	// it, so the bound read is the inner row's, whose print differs, and the
	// reading is told (`FormReadingHooks.listedCaseInQuery`), which refuses the
	// slot under its own entry where no other cause explains the difference.
	const listed = context.rows[0];
	if (
		reading !== undefined &&
		context.form === undefined &&
		listed?.kind === "case" &&
		path.root?.kind === "call" &&
		path.root.name === "current" &&
		path.root.args.length === 0 &&
		path.steps.length > 0
	) {
		const value = rowValue(
			binder,
			path.steps,
			{ ...context, rows: [listed] },
			whole,
		);
		if (context.rows.slice(1).some((row) => row.kind === "case")) {
			if (
				context.slot.slot === "case_list_column_expression" &&
				context.slot.member.branch === "search-result" &&
				value.kind === "prop" &&
				value.via === undefined
			)
				return binder.term({ ...value, listedCase: true }, whole);
			reading.listedCaseInQuery?.();
		}
		return binder.term(value, whole);
	}
	if (reading !== undefined && path.root?.kind === "root") {
		const generated = generatedValuePath(path);
		const expanding = expandingGenerated.get(binder) ?? new Set<string>();
		const calculate =
			generated === undefined || expanding.has(generated)
				? undefined
				: reading.generatedValue(generated);
		if (generated !== undefined && calculate !== undefined) {
			try {
				return bindFormNodePath(binder, path, context, whole);
			} catch (error) {
				if (!(error instanceof FormParseRefusal)) throw error;
				expanding.add(generated);
				expandingGenerated.set(binder, expanding);
				try {
					return bindGeneratedValue(binder, calculate, context, whole);
				} finally {
					expanding.delete(generated);
				}
			}
		}
	}
	return bindFormNodePath(binder, path, context, whole);
}

/** The generated values a binding is expanding, so a calculate that reads
 *  its own node binds that read plainly instead of expanding it again. */
const expandingGenerated = new WeakMap<FormPathBinder, Set<string>>();

/** The text an absolute read with no predicate and plain named steps spells,
 *  `/data/…`, the key a generated sibling's calculate is set aside under. */
function generatedValuePath(path: ReadPath): string | undefined {
	const names: string[] = [];
	for (const step of path.steps) {
		if (step.where.length > 0 || step.node.kind !== "name") return undefined;
		if (step.node.wildcard) return undefined;
		names.push(step.node.name);
	}
	return names.length === 0 ? undefined : `/${names.join("/")}`;
}

/** A generated sibling's calculate bound in place of the read of it, under
 *  the read's own context. Its nodes take the read's bounds, so every span
 *  the binding records indexes the text being read. */
function bindGeneratedValue(
	binder: FormPathBinder,
	calculate: string,
	context: ExpressionContext,
	whole: FormSyntax,
): Expression {
	const syntax = readFormSyntax(calculate);
	if (!syntax.ok || syntax.node === undefined)
		refuse(
			"syntax",
			whole,
			"This expression reads a value the form works out, and that value's own expression can't be read.",
		);
	return binder.bind(atBounds(syntax.node, whole), context);
}

function atBounds(node: FormSyntax, bounds: FormSyntax): FormSyntax {
	const at = { from: bounds.from, to: bounds.to };
	switch (node.kind) {
		case "group":
		case "negative":
			return { ...node, ...at, value: atBounds(node.value, bounds) };
		case "axis":
			return { ...node, ...at, value: atBounds(node.value, bounds) };
		case "child":
			return {
				...node,
				...at,
				...(node.left === undefined
					? {}
					: { left: atBounds(node.left, bounds) }),
				step: atBounds(node.step, bounds),
			};
		case "filter":
			return {
				...node,
				...at,
				base: atBounds(node.base, bounds),
				where: atBounds(node.where, bounds),
			};
		case "binary":
			return {
				...node,
				...at,
				left: atBounds(node.left, bounds),
				right: atBounds(node.right, bounds),
			};
		case "call":
			return {
				...node,
				...at,
				args: node.args.map((arg) => atBounds(arg, bounds)),
			};
		default:
			return { ...node, ...at };
	}
}

/** A hashtag in a reading of CommCare HQ's app: Core's lexer has no token
 *  for `#`, so the text never ran as written. */
export function refuseReadHashtag(node: FormSyntax): never {
	return refuse(
		"unknown-hashtag",
		node,
		"CommCare can't run a # reference written into an expression. It needs the path the reference stands for, such as /data/question.",
	);
}

/** A submission's outer case row supplies record references. Core evaluates
 * a climb from the bind itself (Triggerable.apply, XPathPathExpr.eval).
 * Inside a predicate the candidate supplies the context instead. */
function climbsFromCaseBind(
	scope: FormParseScope,
	context: ExpressionContext,
	steps: readonly Step[],
): boolean {
	const { slot } = scope;
	if (
		slot.entity !== "form" ||
		context.profile.scope !== "submission" ||
		(scope.sourceNode?.kind !== "form-case-effect" && !scope.sourceSuffix) ||
		context.contextNode !== scope.sourceNode ||
		context.inFormStepTest ||
		context.inRecordPredicate ||
		context.projectedNode !== undefined ||
		context.rows.length !== 1 ||
		context.rows[0]?.kind !== "case"
	)
		return false;
	const first = steps.find(({ node }) => contextStep(node) !== "self");
	return first !== undefined && contextStep(first.node) === "parent";
}

/** A guard calculation starts below the named form graph. Reach the
 * graph before resolving any child, or a short climb could silently
 * select a question beside the guard's ancestor. */
function climbToNamedNode(
	steps: Step[],
	suffix: readonly string[],
	whole: FormSyntax,
): Step[] {
	let climbed = 0;
	for (const [index, step] of steps.entries()) {
		const move = contextStep(step.node);
		if (move === undefined || step.where.length) break;
		if (move === "parent") climbed++;
		if (climbed === suffix.length) return steps.slice(index + 1);
	}
	return refuse(
		"relative-unknown",
		whole,
		"This path stays inside the generated case check. You can use the full path to an answer in the form.",
	);
}

function bindFormNodePath(
	binder: FormPathBinder,
	path: ReadPath,
	context: ExpressionContext,
	whole: FormSyntax,
): Expression {
	if (
		path.root !== undefined &&
		path.root.kind !== "root" &&
		!(
			path.root.kind === "call" &&
			path.root.name === "current" &&
			path.root.args.length === 0
		)
	)
		refuse(
			"filter-root",
			whole,
			"This path needs to start at a question, a record list or a data table. You can name that path directly.",
		);
	const first = path.steps[0];
	const row = activeRowScope(context);
	if (
		path.root?.kind === "call" &&
		path.root.name === "current" &&
		path.root.args.length === 0 &&
		path.steps.length === 0 &&
		row === undefined &&
		context.projectedNode === undefined &&
		context.slot.entity === "module" &&
		context.slot.slot === "search_input_validation_rule"
	)
		return binder.term(
			{
				kind: "input",
				searchInputUuid: context.slot.member.searchInputUuid,
				originalSearchContext: true,
			},
			whole,
		);
	if (
		path.root === undefined &&
		path.steps.length > 0 &&
		path.steps.every(
			({ node, where }) => where.length === 0 && contextStep(node) === "self",
		) &&
		row === undefined &&
		context.projectedNode === undefined &&
		context.slot.entity === "module" &&
		context.slot.slot === "search_input_validation_rule"
	)
		return binder.term(
			{
				kind: "input",
				searchInputUuid: context.slot.member.searchInputUuid,
				relativeToAnswer: true,
			},
			whole,
		);
	if (
		path.root === undefined &&
		(context.projectedNode ||
			(context.slot.slot !== "choice_rows" &&
				context.slot.slot !== "search_choice_rows" &&
				isQueriedChoiceSlot(context.slot.slot)))
	) {
		if (
			context.projectedRestoredCase &&
			isSearchPromptDeviceExpression(context.slot.slot) &&
			path.steps.length === 2 &&
			first?.node.kind === "parent" &&
			path.steps.every((step) => !step.where.length)
		) {
			const member = name(path.steps[1].node);
			if (member)
				return binder.term(
					{
						kind: "restored-property",
						name: member.name,
						parentRow: true,
						...(member.attribute && { attribute: true }),
					},
					whole,
				);
		}
		const lookupValue = context.projectedLookupColumn;
		if (lookupValue && first?.node.kind === "parent") {
			const parents = path.steps.findIndex(
				({ node, where }) => node.kind !== "parent" || where.length > 0,
			);
			if (parents === lookupValue.parentRowDepth) {
				const value = rowValue(
					binder,
					path.steps.slice(parents),
					pushRowScope(context, {
						kind: "table",
						root: "table",
						tableId: lookupValue.tableId,
					}),
					whole,
				);
				if (value.kind === "table-column")
					return binder.term(
						{ ...value, lookupRowParentDepth: lookupValue.parentRowDepth },
						whole,
					);
			}
		}
		// Form emission writes the predicate's "." as "./." so HQ keeps
		// the row context when it processes the expression.
		if (
			first?.node.kind === "self" &&
			path.steps.length <= 2 &&
			path.steps.every(
				(step) => step.node.kind === "self" && !step.where.length,
			)
		)
			return binder.term({ kind: "choice-row-node" }, whole);
		if (
			path.steps.length === 1 &&
			first &&
			!first.where.length &&
			context.projectedNode === "search-field"
		) {
			const detail = name(first.node);
			if (detail?.attribute && detail.name === "name")
				return binder.term(
					{ kind: "choice-row-node", detail: "search-field-name" },
					whole,
				);
		}
		if (
			path.steps.length === 1 &&
			first &&
			!first.where.length &&
			context.projectedLookupColumn
		) {
			const detail = name(first.node);
			const { tableId, columnId } = context.projectedLookupColumn;
			if (
				detail?.attribute &&
				columnId !== undefined &&
				binder.scope.lookup !== "unavailable"
			) {
				const table = binder.scope.lookup.get(tableId);
				const member = table?.columns
					.find((c) => c.id === columnId)
					?.properties?.find((property) => property.wireName === detail.name);
				const propertyId =
					member?.id ??
					sourceLookupProperty(binder, tableId, columnId, detail.name);
				if (propertyId)
					return binder.term(
						{
							kind: "table-column",
							tableId,
							columnId: { columnId, propertyId },
							relativeToValue: true,
						},
						whole,
					);
			}
		}
		if (
			!row &&
			path.steps.length === 1 &&
			first &&
			!first.where.length &&
			(context.projectedNode === "link" ||
				context.projectedNode === "group-detail")
		) {
			const detail = name(first.node);
			if (
				detail?.attribute &&
				((context.projectedNode === "link" &&
					(detail.name === "case_type" || detail.name === "relationship")) ||
					(context.projectedNode === "group-detail" && detail.name === "key"))
			)
				return binder.term(
					{
						kind: "choice-row-node",
						detail:
							detail.name === "key"
								? "group-key"
								: detail.name === "case_type"
									? "record-type"
									: "relationship",
					},
					whole,
				);
		}
		if (
			!row &&
			context.contextNode === undefined &&
			first?.node.kind !== "hashtag"
		)
			refuse(
				"row-step-after-value",
				whole,
				"Use the selected value itself here.",
			);
	}
	if (
		path.root === undefined &&
		first?.node.kind !== "hashtag" &&
		row !== undefined &&
		row.kind !== "repeat" &&
		!climbsFromCaseBind(binder.scope, context, path.steps)
	)
		return projectedExpression(
			binder,
			context.ruleSet === "record" &&
				first?.node.kind === "self" &&
				first.where.length === 0 &&
				path.steps.length > 1
				? path.steps.slice(1)
				: path.steps,
			context,
			whole,
		);
	const form = context.form;
	const projection = binder.projection;
	if (form === undefined || projection === undefined)
		refuse(
			"relative-no-context",
			whole,
			"This expression runs after the form has closed, so it has no current question. You can read a record property or a session value instead.",
		);
	let spelling: FieldSpelling | undefined =
		path.root?.kind === "root"
			? "absolute"
			: path.root?.kind === "call"
				? "current"
				: "relative";
	// A reading of CommCare HQ's form binds an absolute path through the
	// source's own node names, wire-only steps included (a model-iteration
	// repeat's `item`); authoring binds it by the fields' logical ids.
	let logical =
		spelling === "absolute" &&
		binder.scope.reading === undefined &&
		!path.steps.some((step) => anyChild(step.node));
	let logicalPath: readonly string[] = [];
	let current =
		spelling === "absolute"
			? projection.graph.root
			: spelling === "current"
				? context.sourceNode
				: context.contextNode;
	const filters: FormStepFilter[] = [];
	let rootWildcard = false;
	let hasName = false;
	let steps = path.steps;
	if (spelling === "absolute") {
		const root = steps[0];
		rootWildcard = root !== undefined && anyChild(root.node);
		const rootName =
			root === undefined || rootWildcard ? undefined : name(root.node);
		if (
			root === undefined ||
			(!rootWildcard &&
				(rootName?.attribute ||
					rootName?.name !== (form.dataRootName ?? "data")))
		)
			refuse(
				"unknown-field",
				whole,
				`This form's absolute answer path starts at /${form.dataRootName ?? "data"}. You can also use #form/question.`,
			);
		if (root.where.length > 0) {
			const filterContext = {
				...withFormContextNode(context, projection.graph.root),
				inFormStepTest: true as const,
				rows: [],
			};
			filters.push({
				step: projection.graph.root,
				where: root.where.map((predicate) =>
					binder.bind(predicate, filterContext),
				) as [Expression, ...Expression[]],
			});
		}
		steps = steps.slice(1);
	}
	if (
		steps[0]?.node.kind === "hashtag" &&
		steps[0].node.namespace === "form" &&
		steps[0].node.segments.length === 0 &&
		!steps[0].where.length
	) {
		current = projection.graph.root;
		spelling = "absolute";
		steps = steps.slice(1);
	}
	if (steps[0]?.node.kind === "hashtag") {
		const hashtag = steps[0].node;
		if (hashtag.namespace !== "form")
			refuse(
				"unknown-hashtag",
				hashtag,
				"This path needs a #form/<path> answer reference.",
			);
		const exact = binder.scope.authoring?.resolveFormExactName?.(
			hashtag.segments,
		);
		let uuid = exact === undefined ? undefined : asUuid(exact);
		if (uuid === undefined) {
			let parent = form.formUuid;
			for (const segment of hashtag.segments) {
				const matches = (form.fieldOrder.get(parent) ?? []).filter(
					(id) => form.fields.get(id)?.id === segment,
				);
				if (matches.length !== 1) {
					uuid = undefined;
					break;
				}
				uuid = matches[0];
				parent = uuid;
			}
		}
		const short =
			uuid === undefined
				? binder.scope.authoring?.resolveFormShortName(hashtag.segments)
				: undefined;
		if (short !== undefined) uuid = asUuid(short);
		if (uuid === undefined || !form.fields.has(uuid))
			refuse(
				"unknown-field",
				hashtag,
				`There's no question at #form/${hashtag.segments.join("/")} in this form. You can write its full path, such as #form/group/question.`,
			);
		current = { kind: "field", uuid };
		spelling = undefined;
		logical = true;
		logicalPath = hashtag.segments;
		hasName = true;
		const filterContext = {
			...withFormContextNode(context, current),
			inFormStepTest: true as const,
			rows: [],
		};
		if (steps[0].where.length > 0)
			filters.push({
				step: current,
				where: steps[0].where.map((predicate) =>
					binder.bind(predicate, filterContext),
				) as [Expression, ...Expression[]],
			});
		steps = steps.slice(1);
	}
	if (current === undefined)
		refuse(
			"relative-no-context",
			whole,
			"This expression has no current question. You can read a record property or a session value instead.",
		);
	if (
		binder.scope.sourceSuffix &&
		(spelling === "current" ||
			(spelling === "relative" && !context.inFormStepTest))
	)
		steps = climbToNamedNode(steps, binder.scope.sourceSuffix, whole);
	for (const step of steps) {
		let node = step.node;
		if (
			node.kind === "axis" &&
			(node.axis === "self" || node.axis === "parent")
		) {
			const kind = contextStep(node);
			if (kind === undefined)
				refuse(
					"axis",
					node,
					"This axis needs a direct named path. You can use . or .. instead.",
				);
			node = { ...node, kind };
		}
		if (node.kind === "parent") {
			if (hasName)
				refuse(
					"parent-after-name",
					node,
					"This path goes down to a named step and back up again. You can write the path to its destination directly.",
				);
			const parent = projection.graph.parent(current);
			if (parent === undefined)
				refuse(
					"relative-above-form",
					node,
					"This path climbs above the form. You can start it at #form/ instead.",
				);
			current = parent;
		} else if (node.kind !== "self") {
			const metadataChildren =
				current.kind === "form-meta" &&
				current.role === "container" &&
				anyChild(node) &&
				step === steps.at(-1);
			const wildcard = anyChild(node);
			const named = wildcard ? { name: "*", attribute: false } : name(node);
			if (named === undefined)
				refuse(
					"axis",
					node,
					"This path needs one named step at a time. You can write each step, such as ../group/question.",
				);
			let matches: FormNodeRef[];
			if (metadataChildren && current.kind === "form-meta") {
				matches = [{ ...current, role: "children" }];
			} else if (current.kind === "form-child-path") {
				const dynamic = wildcard
					? { kind: "children" as const }
					: {
							kind: named.attribute
								? ("attribute" as const)
								: ("child" as const),
							name: named.name,
						};
				matches = [{ ...current, steps: [...current.steps, dynamic] }];
			} else if (wildcard) {
				matches = [
					{
						kind: "form-child-path",
						anchor: current,
						steps: [{ kind: "children" }],
					},
				];
			} else if (
				logical &&
				!named.attribute &&
				!(current.kind === "form-root" && named.name === "meta") &&
				(current.kind === "field" || current.kind === "form-root") &&
				!(
					current.kind === "field" &&
					form.fields.get(current.uuid)?.kind === "connect_activity"
				)
			) {
				const parent = current.kind === "field" ? current.uuid : current.form;
				logicalPath = [...logicalPath, named.name];
				const alias =
					binder.scope.authoring?.resolveFormExactName?.(logicalPath);
				matches = (form.fieldOrder.get(parent) ?? [])
					.filter((id) =>
						alias === undefined
							? form.fields.get(id)?.id === named.name
							: id === alias,
					)
					.map((uuid) => ({ kind: "field", uuid }));
				if (matches.length === 0 && alias === undefined)
					matches = projection.graph
						.children(current)
						.filter(
							(candidate) =>
								candidate.kind === "repeat" &&
								candidate.role === "count-result" &&
								projection.step(candidate)?.name === named.name,
						);
			} else
				matches = projection.graph.children(current).filter((candidate) => {
					const value = projection.step(candidate);
					return (
						value?.name === named.name &&
						Boolean(value.attribute) === named.attribute
					);
				});
			if (matches.length === 0) {
				matches = (projection.caseEffectChildren?.(current) ?? []).filter(
					(candidate) => {
						const value = projection.step(candidate);
						return (
							value?.name === named.name &&
							Boolean(value.attribute) === named.attribute
						);
					},
				);
			}
			if (matches.length !== 1)
				refuse(
					spelling === undefined || spelling === "absolute"
						? "unknown-field"
						: "relative-unknown",
					node,
					`From this question, ${named.attribute ? "@" : ""}${named.name} doesn't reach an available value. If you meant text, you can put it in quotes.`,
				);
			current = matches[0];
			hasName = true;
		}
		if (step.where.length > 0) {
			if (
				current.kind === "form-root" ||
				node.kind === "self" ||
				node.kind === "parent"
			)
				refuse(
					"filter-root",
					step.node,
					"This filter needs a named step. You can move the [ ] onto the question or attribute name.",
				);
			const filterContext = {
				...withFormContextNode(context, current),
				inFormStepTest: true as const,
				rows: [],
			};
			filters.push({
				step: current,
				where: step.where.map((predicate) =>
					binder.bind(predicate, filterContext),
				) as [Expression, ...Expression[]],
			});
		}
	}
	if (
		(current.kind === "form-child-path" ||
			current.kind === "form-case-effect") &&
		spelling === undefined
	)
		spelling = "absolute";
	const filterProperty =
		filters.length === 0
			? {}
			: { filters: filters as [FormStepFilter, ...FormStepFilter[]] };
	const rootProperty = rootWildcard ? { rootWildcard: true as const } : {};
	if (current.kind === "field")
		return binder.term(
			{
				...current,
				...(spelling === undefined ? {} : { spelling }),
				...rootProperty,
				...filterProperty,
			},
			whole,
		);
	if (current.kind === "repeat-row")
		return binder.term(
			{
				...current,
				...(spelling === undefined ? {} : { spelling }),
				...rootProperty,
				...filterProperty,
			},
			whole,
		);
	if (
		spelling !== "relative" &&
		spelling !== "current" &&
		!(
			spelling === "absolute" &&
			("activity" in current ||
				current.kind === "form-meta" ||
				current.kind === "form-root" ||
				current.kind === "form-child-path" ||
				current.kind === "form-case-effect" ||
				(current.kind === "repeat" && current.role === "count-result"))
		)
	)
		refuse(
			"unknown-field",
			whole,
			"This generated value needs a relative path from the question that reads it.",
		);
	return binder.term(
		{
			kind: "form-node",
			node: current,
			spelling,
			...rootProperty,
			...filterProperty,
		},
		whole,
	);
}
