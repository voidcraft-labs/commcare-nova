import { namedEntrySupplies } from "@/lib/domain/advancedEntryDatums";
import { expressionChildren } from "@/lib/domain/expression/children";
import { fixedChoiceText } from "@/lib/domain/expression/choiceValue";
import {
	type ExpressionContext,
	withProjectedNode,
} from "@/lib/domain/expression/context";
import { keepDeviceComparisons } from "@/lib/domain/expression/heldComparisons";
import { readingHoldsCoreComparison } from "@/lib/domain/expression/instantOperand";
import { printFormExpression } from "@/lib/domain/expression/print";
import { type ExpressionSpans, spanKey } from "@/lib/domain/expression/spans";
import { xpathLiteralParts } from "@/lib/domain/expression/stringLiteral";
import {
	readingHoldsCoreOrdering,
	typeOf,
} from "@/lib/domain/expression/typeChecker";
import {
	CALL_FUNCTIONS,
	type CallFunction,
	type CheckPath,
	type Expression,
	type Term,
} from "@/lib/domain/expression/types";
import {
	FUNCTION_REGISTRY,
	functionArityIssue,
} from "@/lib/domain/expressionFunctions";
import { readCaseReference } from "@/lib/domain/hashtagSegments";
import { organizationLevelsOf } from "@/lib/domain/organization";
import {
	CASE_LIST_LOOKUP_COUNT_DATA_NAME,
	companionOpeningCanHaveResults,
	hasCompanionOpeningValue,
	SHARED_COMPANION_VALUES_MESSAGE,
} from "../sessionContext";
import { caseTextWireKey } from "../suite/case-list/calculationText";
import { itextIdFor, itextUnitForId } from "../xform/itextIds";
import { formNodeProjection } from "./formNodeProjection";
import {
	type FormParseIssue,
	FormParseRefusal,
	refuse,
} from "./formParseIssues";
import type { FoldApi, FormParseScope } from "./formParseScope";
import {
	bindFormPath,
	type FormPathBinder,
	refuseReadHashtag,
} from "./formPathBinding";
import { formPrintContext, formScopeContext } from "./formPrintContext";
import {
	type FormSyntax,
	formSyntaxKey,
	matchFormSyntax,
	readFormSyntax,
} from "./formSyntax";
import { formUserProperty } from "./referenceBindings";

export type { FormParseIssue, FormParseIssueCode } from "./formParseIssues";
export type {
	FoldApi,
	FormParseScope,
	FormReadingHooks,
	ResolveFieldPath,
} from "./formParseScope";
export type FormParseResult =
	| {
			readonly ok: true;
			readonly expression: Expression | undefined;
			readonly spans: ExpressionSpans;
	  }
	| { readonly ok: false; readonly issues: readonly FormParseIssue[] };

type Bounds = { readonly from: number; readonly to: number };
const comparisons = {
	"=": "eq",
	"!=": "neq",
	">": "gt",
	">=": "gte",
	"<": "lt",
	"<=": "lte",
} as const;
const arithmetic = new Set(["+", "-", "*", "div", "mod"]);

/** The shape a record reference takes, said when a hashtag names none. */
const RECORD_REFERENCE_SHAPE =
	"A record reference names one property: #<record-type>/<property>, or #record/<record-type>/<property>, which reads any record type. A worker's detail is #user/<property>.";

/** Parse source into identities and structured operators. No source text,
 * unresolved names or grouping trivia can enter the returned tree. */
export function parseFormExpression(
	source: string,
	scope: FormParseScope,
): FormParseResult {
	let syntax: ReturnType<typeof readFormSyntax>;
	try {
		syntax = readFormSyntax(source);
	} catch {
		return {
			ok: false,
			issues: [
				{
					code: "syntax",
					from: 0,
					to: source.length,
					message:
						"This expression can't be read. A bracket, a quote or an operator may be missing.",
				},
			],
		};
	}
	if (!syntax.ok)
		return {
			ok: false,
			issues: syntax.issues.map((issue) => ({ code: "syntax", ...issue })),
		};
	if (syntax.node === undefined)
		return { ok: true, expression: undefined, spans: new Map() };
	return bindFormSyntax(source, scope, syntax.node);
}

/** Bind an existing syntax tree to the identities of this slot. */
export function bindFormSyntax(
	source: string,
	scope: FormParseScope,
	rootNode: FormSyntax,
): FormParseResult {
	const context = formScopeContext(scope);
	if (context === undefined)
		return {
			ok: false,
			issues: [
				{
					code: "relative-no-context",
					from: 0,
					to: source.length,
					message:
						"This expression's question or form is no longer available. You can reopen it and try again.",
				},
			],
		};
	const positions = new WeakMap<object, Bounds>();
	const hints = new Map<object, Expression | Term>();
	const printed =
		scope.current === undefined
			? undefined
			: printFormExpression(
					scope.current,
					formPrintContext({
						...scope,
						form: undefined,
						sourceProjection: undefined,
					}),
				);
	if (
		scope.current !== undefined &&
		printed !== undefined &&
		printed.unresolved.length === 0
	) {
		const before = readFormSyntax(printed.text);
		if (before.ok && before.node !== undefined) {
			const byBounds = new Map<string, Expression | Term>();
			const collect = (node: Expression | Term, path: CheckPath): void => {
				const span = printed.spans.get(spanKey(path));
				if (span !== undefined)
					byBounds.set(
						`${span.from}:${span.to}`,
						node.kind === "term" ? node.term : node,
					);
				for (const child of expressionChildren(node, path))
					if (child.kind !== "relation") collect(child.value, child.path);
			};
			collect(scope.current, []);
			matchFormSyntax(before.node, rootNode, (oldNode, newNode) => {
				if (formSyntaxKey(oldNode) !== formSyntaxKey(newNode)) return;
				const hint = byBounds.get(`${oldNode.from}:${oldNode.to}`);
				if (hint !== undefined) hints.set(newNode, hint);
			});
		}
	}
	const remember = <T extends Expression | Term>(value: T, node: Bounds): T => {
		positions.set(value, node);
		return value;
	};
	const term = (value: Term, node: Bounds): Expression =>
		remember({ kind: "term", term: remember(value, node) }, node);
	const literal = (value: string | number, node: Bounds): Expression =>
		term({ kind: "literal", value }, node);
	const expressionTerm = (value: Expression): Term | undefined =>
		value.kind === "term" ? value.term : undefined;
	function bindMany(
		nodes: readonly FormSyntax[],
		ctx: ExpressionContext,
	): Expression[] {
		const results: Expression[] = [];
		const issues: FormParseIssue[] = [];
		for (const node of nodes) {
			try {
				results.push(bind(node, ctx));
			} catch (error) {
				if (!(error instanceof FormParseRefusal)) throw error;
				issues.push(...error.issues);
			}
		}
		if (issues.length > 0) throw new FormParseRefusal(issues);
		return results;
	}
	function choiceFor(
		value: Expression,
		opposite: Expression,
		ctx: ExpressionContext,
	): Expression {
		const other = expressionTerm(opposite);
		const bounds = positions.get(value) ?? rootNode;
		const scalar = expressionTerm(value);
		if (scalar?.kind === "literal" && typeof scalar.value === "string") {
			if (other?.kind === "case-row-type")
				return term({ kind: "case-type", caseType: scalar.value }, bounds);
			if (other?.kind === "location-field" && other.field === "type") {
				const code = scalar.value;
				const levels = Object.values(organizationLevelsOf(scope.doc)).filter(
					(level) => level.code === code,
				);
				if (levels.length !== 1)
					refuse(
						"unknown-level",
						bounds,
						`There's no organization level with the code ${code}. You can check the level codes in App setup, Organization.`,
					);
				return term(
					{ kind: "location-level", levelUuid: levels[0].uuid },
					bounds,
				);
			}
		}
		if (other?.kind !== "field" || other.role !== undefined) return value;
		const field = ctx.form?.fields.get(other.uuid);
		if (field?.choices?.kind !== "inline") return value;
		const text = fixedChoiceText(value);
		if (text === undefined) return value;
		const prior = hints.get(bounds);
		const priorTerm = prior?.kind === "term" ? prior.term : prior;
		if (
			priorTerm?.kind === "choice" &&
			priorTerm.field === other.uuid &&
			priorTerm.options.every(
				(uuid) =>
					field.choices?.kind === "inline" &&
					field.choices.options.some((option) => option.uuid === uuid),
			)
		)
			return term(priorTerm, bounds);
		const values = field.kind === "multi_select" ? text.split(" ") : [text];
		const options = values.map((selected) =>
			field.choices?.kind === "inline"
				? field.choices.options.find((option) => option.value === selected)
						?.uuid
				: undefined,
		);
		if (
			options.length === 0 ||
			!options.every(
				(uuid): uuid is NonNullable<typeof uuid> => uuid !== undefined,
			)
		)
			return value;
		return term(
			{
				kind: "choice",
				field: other.uuid,
				options: options as [typeof other.uuid, ...(typeof other.uuid)[]],
			},
			bounds,
		);
	}
	function hashtag(
		node: Extract<FormSyntax, { kind: "hashtag" }>,
		ctx: ExpressionContext,
	): Expression {
		if (scope.reading !== undefined) refuseReadHashtag(node);
		if (node.namespace === "form") return bindFormPath(binder, node, ctx);
		if (node.namespace === "row")
			refuse(
				"unknown-hashtag",
				node,
				"#row reads the record or the table row a filter is testing, so it has nothing to read in this formula. A record's value is #<record-type>/<property>, and a record type called row is #record/row/<property>.",
			);
		if (
			node.namespace === "user" ||
			node.namespace === "search" ||
			node.namespace === "case"
		) {
			if (
				node.segments.length !== 1 &&
				!(node.namespace === "search" && node.segments.length === 2)
			)
				refuse("unknown-hashtag", node, RECORD_REFERENCE_SHAPE);
			const property = node.segments[node.segments.length - 1];
			if (node.namespace === "user")
				return term(formUserProperty(scope, property, "worker-record"), node);
			if (node.namespace === "search") {
				const matches = (
					ctx.form?.searchInputs ?? ctx.profile.searchInputs
				).filter(
					(input) =>
						input.name === property &&
						input.supplierId ===
							(node.segments.length === 2 ? node.segments[0] : undefined),
				);
				if (matches.length !== 1)
					refuse(
						"unknown-search-input",
						node,
						`This menu's search has no field called ${property}.`,
					);
				return term(
					{
						kind: "input",
						searchInputUuid: matches[0].uuid,
						...(matches[0].supplier !== undefined && {
							supplier: matches[0].supplier,
						}),
					},
					node,
				);
			}
			const selected = scope.authoring?.selectedCaseType;
			if (selected === undefined)
				refuse(
					"case-alias-unbound",
					node,
					"This formula has no selected record for #case to read. You can name the record type, as in #<record-type>/<property>. A record type called case is #record/case/<property>.",
				);
			return term({ kind: "form-case", caseType: selected, property }, node);
		}
		const read = readCaseReference(node.namespace, node.segments);
		if (read === undefined)
			refuse("unknown-hashtag", node, RECORD_REFERENCE_SHAPE);
		return term(
			{ kind: "form-case", caseType: read.caseType, property: read.property },
			node,
		);
	}
	function call(
		node: Extract<FormSyntax, { kind: "call" }>,
		ctx: ExpressionContext,
	): Expression {
		if (!scope.reading && node.name === "record-property") {
			const [property, type, source] = node.args;
			if (
				node.args.length !== 3 ||
				property?.kind !== "string" ||
				type?.kind !== "string" ||
				source?.kind !== "string" ||
				source.value !== "form"
			)
				refuse(
					"arity",
					node,
					"Use record-property('property', 'record type', 'form') to read a record this form opens.",
				);
			return term(
				{ kind: "form-case", caseType: type.value, property: property.value },
				node,
			);
		}
		if (!scope.reading && node.name === "detail-language") {
			const arity = functionArityIssue(node.name, node.args.length, {
				minArgs: 0,
				maxArgs: 0,
			});
			if (arity !== undefined) refuse("arity", node, arity);
			return remember({ kind: "detail-language" }, node);
		}
		if (!scope.reading && node.name === "search") {
			const identity = node.args[0];
			const input =
				node.args.length === 1 && identity?.kind === "string"
					? (ctx.form?.searchInputs ?? ctx.profile.searchInputs).find(
							({ uuid }) => uuid === identity.value,
						)
					: undefined;
			if (input === undefined)
				refuse(
					"unknown-search-input",
					node,
					"Choose a Search field available to this form.",
				);
			return term(
				{
					kind: "input",
					searchInputUuid: input.uuid,
					...(input.supplier !== undefined && { supplier: input.supplier }),
				},
				node,
			);
		}
		if (
			!scope.reading &&
			(node.name === "form-start-time" || node.name === "form-completion-time")
		) {
			if (node.args.length !== 0)
				refuse("arity", node, "The form time takes no arguments.");
			return remember(
				{
					kind: "now",
					clock:
						node.name === "form-start-time" ? "form-start" : "form-completion",
				},
				node,
			);
		}
		if (
			!scope.reading &&
			(node.name === "case-list-lookup-counts" ||
				node.name === "case-list-lookup-values")
		) {
			const includesOpeningValue = node.name === "case-list-lookup-values";
			const form = ctx.form;
			const hasOpeningValue =
				form !== undefined &&
				hasCompanionOpeningValue(scope.doc, form.formUuid);
			const sharesOpeningSlot =
				hasOpeningValue &&
				companionOpeningCanHaveResults(
					scope.doc,
					form.moduleUuid,
					form.formUuid,
				);
			if (hasOpeningValue && !sharesOpeningSlot && !includesOpeningValue)
				refuse(
					"unknown-datum",
					node,
					"This form's opening value holds this entry. You can choose the opening value by name.",
				);
			if (includesOpeningValue !== sharesOpeningSlot)
				refuse(
					"unknown-datum",
					node,
					sharesOpeningSlot
						? SHARED_COMPANION_VALUES_MESSAGE
						: "This entry needs an opening value that shares its slot with the companion results.",
				);
			const first = node.args[0];
			const position = first?.kind === "number" ? first.value : undefined;
			if (
				node.args.length > 1 ||
				(first !== undefined &&
					(position === undefined ||
						!Number.isInteger(position) ||
						position < 1 ||
						position > 2_147_483_647))
			)
				refuse(
					"syntax",
					node,
					"Use a whole-number lookup position from 1 to 2,147,483,647.",
				);
			return remember(
				{
					kind: "case-list-lookup-counts",
					...(includesOpeningValue && { includesOpeningValue: true }),
					...(position !== undefined && { position }),
				},
				node,
			);
		}
		if (!scope.reading && node.name === "case-list-lookup-count") {
			const module = ctx.caseListLookupCountSource;
			if (
				module !== undefined &&
				ctx.form &&
				hasCompanionOpeningValue(scope.doc, ctx.form.formUuid)
			)
				refuse("unknown-datum", node, SHARED_COMPANION_VALUES_MESSAGE);
			if (node.args.length !== 0 || module === undefined)
				refuse(
					"unknown-datum",
					node,
					"This form needs to open directly from one case list with a companion lookup before it can read the lookup count.",
				);
			return remember({ kind: "case-list-lookup-count", module }, node);
		}
		if (
			!scope.reading &&
			(node.name === "opening-record" || node.name === "opening-value")
		) {
			const label = node.args[0];
			if (node.args.length !== 1 || label?.kind !== "string" || !ctx.form)
				refuse(
					"unknown-datum",
					node,
					"An opening value needs one record or value name in quotes.",
				);
			const kind =
				node.name === "opening-record" ? "form-selection" : "entry-value";
			const supplies = namedEntrySupplies(scope.doc, ctx.form.formUuid).filter(
				(row) => row.ref.kind === kind,
			);
			const identity = supplies.find((row) => row.uuid === label.value);
			const matches = identity
				? [identity]
				: supplies.filter((row) => row.name === label.value);
			if (matches.length !== 1)
				refuse(
					"unknown-datum",
					node,
					matches.length
						? "Several supplies have this name. You can use the stable ID of the one you mean."
						: "This form has no opening record or value with that name. You can choose one of the form’s opening supplies.",
				);
			const ref = matches[0].ref;
			if (
				ref.kind === "entry-value" &&
				scope.doc.forms[ctx.form.formUuid]?.computedDatums?.some(
					(datum) =>
						datum.uuid === ref.datum &&
						datum.key === CASE_LIST_LOOKUP_COUNT_DATA_NAME,
				) &&
				companionOpeningCanHaveResults(
					scope.doc,
					ctx.form.moduleUuid,
					ctx.form.formUuid,
				)
			)
				refuse("unknown-datum", node, SHARED_COMPANION_VALUES_MESSAGE);
			return term({ kind: "session-datum", datum: ref }, node);
		}
		const special =
			node.name === "jr:itext"
				? { minArgs: 1, maxArgs: 1, returnType: "string" as const }
				: node.name === "jr:choice-name"
					? { minArgs: 2, maxArgs: 2, returnType: "string" as const }
					: // A case list's location handler, not a registry function:
						// a call would not carry its slot admission.
						node.name === "here"
						? { minArgs: 0, maxArgs: 0, returnType: "string" as const }
						: // Nova's link to a captured file, which a case change saves;
							// no runtime evaluates it, so it is no registry function.
							node.name === "capture-link"
							? { minArgs: 1, maxArgs: 1, returnType: "string" as const }
							: undefined;
		if (scope.reading !== undefined && !scope.reading.functions.has(node.name))
			refuse(
				"unknown-function",
				node,
				`CommCare has no function called ${node.name}(), so this expression can't run on a device. You can use one of the functions CommCare runs.`,
			);
		const spec =
			node.name === "device-date"
				? FUNCTION_REGISTRY.get("date")
				: (special ?? FUNCTION_REGISTRY.get(node.name));
		if (spec === undefined)
			refuse(
				"unknown-function",
				node,
				`There is no form expression function called ${node.name}(). The expressions guide lists the functions you can use.`,
			);
		const arity = functionArityIssue(node.name, node.args.length, spec);
		if (arity !== undefined) refuse("arity", node, arity);
		if (node.name === "current" || node.name === "instance")
			return bindFormPath(binder, node, ctx);
		if (node.name === "here") return remember({ kind: "here" }, node);
		if (node.name === "capture-link") {
			// The argument names the question by its path; whether it captures
			// a file, and where the link may stand, is the checker's.
			const question = expressionTerm(bind(node.args[0], ctx));
			if (
				question?.kind !== "field" ||
				question.role !== undefined ||
				question.filters !== undefined
			)
				refuse(
					"capture-link-not-a-question",
					node.args[0],
					"capture-link reads one question that captures a file, such as capture-link(#form/photo).",
				);
			return term(
				{
					kind: "capture-link",
					field: question.uuid,
					...(ctx.slot.entity === "field" &&
						question.spelling !== undefined && { spelling: question.spelling }),
				},
				node,
			);
		}
		if (node.name === "jr:itext") {
			const prior = hints.get(node);
			if (
				prior?.kind === "itext" &&
				itextIdFor(scope.doc, prior.unit, ctx.form) !== undefined
			)
				return remember(prior, node);
			const id = node.args[0];
			const unit =
				id.kind !== "string" || ctx.form === undefined
					? undefined
					: scope.reading !== undefined
						? scope.reading.itextUnit(id.value)
						: itextUnitForId(scope.doc, ctx.form.formUuid, id.value, ctx.form);
			if (unit === undefined)
				refuse(
					"unknown-itext",
					id,
					`This form has no translated text with that id. You can check the id against this form's translations.`,
				);
			return remember({ kind: "itext", unit }, node);
		}
		if (node.name === "jr:choice-name") {
			const pathArg = node.args[1];
			if (pathArg.kind !== "string")
				refuse(
					"choice-name-not-a-select",
					pathArg,
					"The choice label needs a select question's path in quotes, such as '#form/question'.",
				);
			const parsedPath = readFormSyntax(pathArg.value);
			if (!parsedPath.ok || parsedPath.node === undefined)
				refuse(
					"choice-name-not-a-select",
					pathArg,
					"The choice label needs a select question's path in quotes, such as '#form/question'.",
				);
			const fieldValue = bindFormPath(binder, parsedPath.node, ctx);
			const field = expressionTerm(fieldValue);
			if (
				field?.kind !== "field" ||
				!["single_select", "multi_select"].includes(
					ctx.form?.fields.get(field.uuid)?.kind ?? "",
				)
			)
				refuse(
					"choice-name-not-a-select",
					pathArg,
					"This question has no choices, so its choice label can't be read. You can show the answer itself instead.",
				);
			return remember(
				{
					kind: "choice-name",
					field: field.uuid,
					value: bind(node.args[0], ctx),
				},
				node,
			);
		}
		const args = bindMany(node.args, ctx);
		switch (node.name) {
			case "true":
				return remember({ kind: "match-all" }, node);
			case "false":
				return remember({ kind: "match-none" }, node);
			case "today":
				return remember({ kind: "today" }, node);
			case "now":
				return remember({ kind: "now" }, node);
			case "date":
			case "device-date":
				return remember(
					{
						kind: "date-coerce",
						value: args[0],
						...(node.name === "device-date" && {
							deviceReading: true as const,
						}),
					},
					node,
				);
			case "double":
				return remember({ kind: "double", value: args[0] }, node);
			case "not":
				return remember({ kind: "not", clause: args[0] }, node);
			case "is-blank":
				return remember({ kind: "is-blank", left: args[0] }, node);
			case "concat": {
				if (args.length === 0) return literal("", node);
				// Reopening a formula keeps a text literal whose only XPath spelling
				// uses both delimiters. Other concatenations remain authored calls.
				if (node.args.every((part) => part.kind === "string")) {
					const pieces = node.args.map((part) => part.value);
					const value = pieces.join("");
					const encoded = xpathLiteralParts(value);
					if (
						encoded.length > 1 &&
						encoded.length === pieces.length &&
						encoded.every((piece, i) => piece === pieces[i])
					)
						return literal(value, node);
				}
				return remember(
					{ kind: "concat", parts: args as [Expression, ...Expression[]] },
					node,
				);
			}
			case "coalesce":
				return remember(
					{ kind: "coalesce", values: args as [Expression, ...Expression[]] },
					node,
				);
			case "if":
				return remember(
					// biome-ignore lint/suspicious/noThenProperty: The persisted branch is data, not a callable thenable.
					{ kind: "if", cond: args[0], then: args[1], else: args[2] },
					node,
				);
			case "count":
				return remember({ kind: "count", via: args[0] }, node);
			case "starts-with":
				return remember(
					{
						kind: "match",
						property:
							args[0].kind === "term" && args[0].term.kind === "prop"
								? args[0].term
								: args[0],
						value: args[1],
						mode: "starts-with",
					},
					node,
				);
			case "regex":
				return remember(
					{
						kind: "matches-pattern",
						left: args[0],
						pattern:
							args[1].kind === "term" &&
							args[1].term.kind === "literal" &&
							typeof args[1].term.value === "string"
								? args[1].term.value
								: args[1],
					},
					node,
				);
			case "format-date": {
				const pattern = args[1];
				const scalar = expressionTerm(pattern);
				return remember(
					{
						kind: "format-date",
						date: args[0],
						pattern:
							scalar?.kind === "literal" &&
							typeof scalar.value === "string" &&
							!["short", "long", "iso"].includes(scalar.value)
								? scalar.value
								: pattern,
					},
					node,
				);
			}
			case "is-selected":
				return remember(
					{
						kind: "call",
						fn: "is-selected",
						args: [args[0], choiceFor(args[1], args[0], ctx)],
					},
					node,
				);
			case "selected": {
				const selected = choiceFor(args[1], args[0], ctx);
				return remember(
					{
						kind: "multi-select-contains",
						property:
							args[0].kind === "term" && args[0].term.kind === "prop"
								? args[0].term
								: args[0],
						values: [
							selected.kind === "term" &&
							(selected.term.kind === "literal" ||
								selected.term.kind === "choice")
								? selected.term
								: selected,
						],
						quantifier: "any",
					},
					node,
				);
			}
			default:
				if (!CALL_FUNCTIONS.includes(node.name as CallFunction))
					refuse(
						"unknown-function",
						node,
						`The form expression ${node.name}() isn't available here. The expressions guide lists the functions you can use.`,
					);
				return remember(
					{ kind: "call", fn: node.name as CallFunction, args },
					node,
				);
		}
	}
	function bind(node: FormSyntax, ctx: ExpressionContext): Expression {
		const folded = scope.reading?.fold(node, ctx, foldApi);
		if (folded !== undefined) return folded;
		switch (node.kind) {
			case "group":
				return bind(node.value, ctx);
			case "number":
				if (!Number.isFinite(node.value))
					refuse(
						"syntax",
						node,
						"This number is too large to store. You can write a finite number instead.",
					);
				return literal(node.value, node);
			case "string":
				return literal(node.value, node);
			case "hashtag":
				return hashtag(node, ctx);
			case "negative": {
				// A minus sign written before a number is that negative number,
				// which prints back as the same text. Before another minus sign it
				// negates the number that sign gives, and before zero it stays a
				// negation, since no stored number is negative zero.
				let written: FormSyntax = node.value;
				while (written.kind === "group") written = written.value;
				if (
					written.kind === "number" &&
					Number.isFinite(written.value) &&
					written.value !== 0
				)
					return literal(-written.value, node);
				return remember({ kind: "negate", value: bind(node.value, ctx) }, node);
			}
			case "variable": {
				const piece = ctx.caseTexts?.find(
					(item) => caseTextWireKey(item.uuid) === node.name,
				);
				if (piece)
					return remember({ kind: "case-text", textUuid: piece.uuid }, node);
				if (scope.reading && node.name === "lang" && ctx.profile.detailLanguage)
					return remember({ kind: "detail-language" }, node);
				return refuse(
					"variable",
					node,
					`Form expressions have no variables like $${node.name}. You can read the question or property that holds the value.`,
				);
			}
			case "binary": {
				if (node.op === "|")
					refuse(
						"union",
						node,
						"Two lists can't be joined with | here. You can test each list on its own and combine the results with or.",
					);
				if (node.op === "and" || node.op === "or") {
					const parts: FormSyntax[] = [];
					const collect = (part: FormSyntax): void => {
						if (part.kind === "binary" && part.op === node.op) {
							collect(part.left);
							collect(part.right);
						} else parts.push(part);
					};
					collect(node);
					return remember(
						{
							kind: node.op,
							clauses: bindMany(parts, ctx) as [Expression, ...Expression[]],
						},
						node,
					);
				}
				const [rawLeft, rawRight] = bindMany([node.left, node.right], ctx);
				if (arithmetic.has(node.op))
					return remember(
						{
							kind: "arith",
							op: node.op as "+" | "-" | "*" | "div" | "mod",
							left: rawLeft,
							right: rawRight,
						},
						node,
					);
				const kind = comparisons[node.op as keyof typeof comparisons];
				if (kind === undefined)
					refuse(
						"syntax",
						node,
						"This expression needs a supported comparison or arithmetic operator.",
					);
				const left = choiceFor(rawLeft, rawRight, ctx);
				const right = choiceFor(rawRight, rawLeft, ctx);
				const comparison = { kind, left, right };
				if (
					scope.reading !== undefined &&
					readingHoldsCoreComparison(comparison, ctx)
				)
					return remember(
						{ ...comparison, heldCoreComparison: true as const },
						node,
					);
				if (ctx.ruleSet !== "form" || kind === "eq" || kind === "neq")
					return remember(comparison, node);
				// Whether the ordering is Core's own is worked out from its
				// operands' types wherever it is read
				// (`typeChecker.ts::coreNumericOrdering`). A reading of CommCare
				// HQ's source keeps Core's ordering wherever Core orders numbers,
				// and stores only what an author's same text would not bind.
				const held =
					scope.reading !== undefined &&
					readingHoldsCoreOrdering(
						{ kind, left, right },
						typeOf(left, ctx),
						typeOf(right, ctx),
					);
				return remember(
					{
						...comparison,
						...(held && { heldCoreOrdering: true as const }),
					},
					node,
				);
			}
			case "call":
				return call(node, ctx);
			case "filter": {
				let root: FormSyntax = node.base;
				while (root.kind === "filter" || root.kind === "group")
					root = root.kind === "filter" ? root.base : root.value;
				if (
					root.kind === "call" &&
					(root.name === "case-list-lookup-counts" ||
						root.name === "case-list-lookup-values" ||
						root.name === "opening-value")
				) {
					const of = bind(node.base, ctx);
					const where = bind(node.where, withProjectedNode(ctx, of));
					if (root.name === "opening-value" && of.kind === "filtered-nodes")
						return remember({ ...of, where: [...of.where, where] }, node);
					return remember({ kind: "filtered-nodes", of, where: [where] }, node);
				}
				return bindFormPath(binder, node, ctx);
			}
			case "name":
			case "self":
			case "parent":
			case "root":
			case "axis":
			case "child":
				return bindFormPath(binder, node, ctx);
		}
	}
	const foldApi: FoldApi = { bind, term, remember };
	const binder: FormPathBinder = {
		scope,
		projection:
			scope.sourceProjection ??
			(context.form === undefined
				? undefined
				: formNodeProjection(scope.doc, context.form, {
						surface: "authoring",
						tolerateInvalidCaseLayout: true,
					})),
		bind,
		term,
		remember,
		hint: (node) => hints.get(node),
		worker: (slug, source) => formUserProperty(scope, slug, source),
	};
	try {
		let expression = bind(
			rootNode,
			binder.projection === undefined
				? context
				: { ...context, formNodeGraph: binder.projection.graph },
		);
		if (scope.slot.entity === "field" && scope.slot.slot === "default_value")
			expression = choiceFor(
				expression,
				term({ kind: "field", uuid: scope.slot.uuid }, rootNode),
				context,
			);
		const spans = new Map<string, Bounds>();
		const visit = (
			node: Expression | Term,
			path: CheckPath,
			inherited: Bounds,
		): void => {
			const bounds = positions.get(node) ?? inherited;
			spans.set(spanKey(path), bounds);
			for (const child of expressionChildren(node, path))
				if (child.kind !== "relation") visit(child.value, child.path, bounds);
		};
		visit(expression, [], rootNode);
		if (scope.reading === undefined)
			expression = keepDeviceComparisons(expression, scope.current);
		return { ok: true, expression, spans };
	} catch (error) {
		if (!(error instanceof FormParseRefusal)) throw error;
		return { ok: false, issues: error.issues };
	}
}
