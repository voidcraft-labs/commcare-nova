import type { LookupOptionsSourceCarrier } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { fieldCaseWriteViews } from "@/lib/domain/caseWriteViews";
import { fixedChoiceText } from "@/lib/domain/expression/choiceValue";
import {
	type FormExpressionFacts,
	formExpressionFacts,
	slotContext,
} from "@/lib/domain/expression/context";
import type { Expression } from "@/lib/domain/expression/types";
import { functionRow } from "@/lib/domain/expression/vocabulary/functions";
import {
	walkExpression,
	walkExpressionTerms,
} from "@/lib/domain/expression/walk";
import { coreAnswerType, realmTimeZone } from "@/lib/preview/engine/answerCast";
import { calculatedAnswer } from "@/lib/preview/engine/calculatedAnswer";
import { DataInstance } from "@/lib/preview/engine/dataInstance";
import { PreviewDataRefusal } from "@/lib/preview/engine/dataRefusal";
import { formFieldTrees } from "@/lib/preview/engine/fieldTree";
import { previewFormNodeProjection } from "@/lib/preview/engine/formExpressionRuntime";
import {
	toBoolean,
	XPathDateConversionError,
} from "@/lib/preview/xpath/coerce";
import { UnknownDayNumberEpochError } from "@/lib/preview/xpath/coreDays";
import { evaluateRuntime } from "@/lib/preview/xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "@/lib/preview/xpath/generatedJavaRosaFunctions";
import { PreviewXPathRuntimeError } from "@/lib/preview/xpath/runtimeError";
import {
	isXPathFunctionInputError,
	isXPathNodeSet,
	unpackXPathRuntimeValue,
	XPathInvalidPathError,
	XPathNodesetCardinalityError,
} from "@/lib/preview/xpath/runtimeValues";
import { CoreUnroundableDateError } from "@/lib/preview/xpath/types";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import { chargeWork } from "../workMeter";
import { fieldBindType } from "../xform/bindType";
import { toWire } from "../xpath/wire/fromExpression";
import { serializeWire } from "../xpath/wire/serialize";

/** The most work one pass of the reachable-choice check does over a table
 * while it enumerates earlier answers: each evaluation of a filter part for a
 * row under some of their values, and each combination a row is reached
 * under. Export and publish run it while serving a request and outside any
 * work meter, so it is sized for seconds of work, not minutes. Past it,
 * `ChoiceAnswerLimitReached` stops the pass, and the caller checks every row
 * as a superset (`answerCombinations`): a clean table is clean under every
 * answer, and a finding there is reported unverified. A row projection that
 * past this limit stays unverified on each reachable row. */
export const CHOICE_ANSWER_CHECK_LIMIT = 100_000;

export class ChoiceAnswerLimitReached extends Error {
	constructor() {
		super(
			"The reachable-choice check reached its limit of earlier-answer combinations.",
		);
		this.name = "ChoiceAnswerLimitReached";
	}
}

/** The questions an external Android app's result writes. */
export function externalResultQuestions(
	doc: BlueprintDoc,
	fields: Iterable<Uuid> = Object.keys(doc.fields) as Uuid[],
) {
	const results = new Set<Uuid>();
	for (const uuid of fields) {
		const field = doc.fields[uuid];
		if (
			!field ||
			!("androidApp" in field) ||
			field.androidApp?.kind !== "open-app"
		)
			continue;
		for (const result of field.androidApp.receive) results.add(result.question);
	}
	return results;
}

/** The text a fixed default gives: a choice, or text literals. */
function fixedSeedText(
	doc: BlueprintDoc,
	seed: Expression,
): string | undefined {
	if (seed.kind !== "term" || seed.term.kind !== "choice")
		return fixedChoiceText(seed);
	const owner = doc.fields[seed.term.field];
	if (
		!owner ||
		!("optionsSource" in owner) ||
		owner.optionsSource.kind !== "inline"
	)
		return;
	const options = owner.optionsSource.options;
	const values = seed.term.options.map(
		(uuid) => options.find((option) => option.uuid === uuid)?.value,
	);
	return values.every((value) => value !== undefined)
		? values.join(" ")
		: undefined;
}

/** Every value a single choice can hold, where Nova can list them: blank,
 * each inline choice, and a fixed default, which the form sets once when it
 * opens. Choices from a table, a received answer or a computed default can
 * hold values the list does not name. */
export function listedChoiceValues(
	doc: BlueprintDoc,
	field: BlueprintDoc["fields"][string] | undefined,
	externalResults: ReadonlySet<Uuid>,
): readonly string[] | undefined {
	if (
		field?.kind !== "single_select" ||
		field.optionsSource.kind !== "inline" ||
		field.receiveFrom ||
		externalResults.has(field.uuid)
	)
		return;
	let seeded: string[] = [];
	if (field.default_value) {
		const text = fixedSeedText(doc, field.default_value);
		if (text === undefined) return;
		seeded = [text];
	}
	return [
		...new Set([
			"",
			...field.optionsSource.options.map((option) => option.value),
			...seeded,
		]),
	];
}

class UnknownChoiceValueError extends Error {}

/** Core uses the device locale. Guard the converted text only if this
 * assignment reaches the call, after earlier operands and lazy branches. */
export const choiceEvaluation = {
	invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
	dayNumberEpoch: "unknown" as const,
	checkCaseConversion(name: "upper-case" | "lower-case", text: string) {
		const sensitive = name === "upper-case" ? "i" : "I";
		if (text.includes(sensitive) || /[^ -~]/.test(text))
			throw new UnknownChoiceValueError();
	},
};

export function unknownChoiceContext(error: unknown) {
	return (
		error instanceof UnknownDayNumberEpochError ||
		error instanceof UnknownChoiceValueError
	);
}

function unresolvedExpression(error: unknown) {
	return (
		unknownChoiceContext(error) ||
		isXPathFunctionInputError(error) ||
		error instanceof PreviewDataRefusal ||
		error instanceof PreviewXPathRuntimeError ||
		error instanceof XPathInvalidPathError ||
		error instanceof XPathNodesetCardinalityError ||
		error instanceof XPathDateConversionError ||
		error instanceof CoreUnroundableDateError
	);
}

type CalculatedChoice = ReturnType<typeof calculatedAnswer> | null;

/** An unresolved calculation still has a node. Preserve it through later
 * calculations and row checks. Only a branch that reads its value needs
 * the device, just as if the conversion were in that branch itself. */
class ChoiceDataInstance extends DataInstance {
	private readonly unresolved = new Set<string>();

	override get(path: string) {
		if (this.unresolved.has(path)) throw new UnknownChoiceValueError();
		return super.get(path);
	}

	write(path: string, value: string | CalculatedChoice) {
		if (value === null) this.unresolved.add(path);
		else this.unresolved.delete(path);
		if (typeof value === "string") this.set(path, value);
		else this.set(path, value?.text ?? "", value?.scalar);
	}

	calculation(path: string): CalculatedChoice {
		if (this.unresolved.has(path)) return null;
		return { text: this.get(path) ?? "", scalar: this.calculatedScalar(path) };
	}
}

export function choiceFormEntry(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
) {
	const form = carrier.location.formUuid;
	if (!form || carrier.owner.kind !== "field")
		throw new Error("A form supplies the answers to this choice filter.");
	const root = doc.forms[form].dataRootName ?? "data";
	const instance = new ChoiceDataInstance(undefined, root);
	instance.initFromFields(
		formFieldTrees(form, doc.fields, doc.fieldOrder, `/${root}`).submitted,
	);
	const projection = previewFormNodeProjection(doc, form);
	const pathOf = (uuid: Uuid) => {
		const path = projection.path({ kind: "field", uuid });
		if (!path) throw new Error("The choice question has no form path.");
		return path.toXPath();
	};
	const mainInstance = instance.asXPathInstance();
	const contextPath = pathOf(carrier.owner.fieldUuid);
	const outer = {
		mainInstance,
		...choiceEvaluation,
		contextPath,
		getValue: (path: string) => instance.get(path),
		position: undefined,
	};
	const question = evaluateRuntime(contextPath, outer);
	if (!isXPathNodeSet(question) || question.nodes.length !== 1)
		throw new Error("The choice question needs one form occurrence.");
	const context = {
		...outer,
		contextNode: question.nodes[0],
		originalContextNode: question.nodes[0],
	};
	return { instance, projection, pathOf, context };
}

export type ChoiceFormEntry = ReturnType<typeof choiceFormEntry> & {
	readonly possibleOnly?: "unverified" | "limit";
	readonly skipFilter?: boolean;
};

/** Null is an irrelevant node. An empty string is a present, unanswered
 * node. Core's XPathLazyNodeset.performEvaluation removes only the first. */
export type ChoiceAnswer = string | null;

/** User patterns need the async worker, unlike generated patterns
 * such as normalize-space. Device-sensitive conversions are checked
 * as the evaluator reaches them. */
export function choiceNeedsWorker(expression: Expression): boolean {
	let unknown = false;
	walkExpression(expression, {
		visitExpression(node) {
			if (
				node.kind === "matches-pattern" ||
				node.kind === "format-date" ||
				node.kind === "date-coerce" ||
				node.kind === "today" ||
				node.kind === "now"
			)
				unknown = true;
			if (node.kind !== "call") return;
			const row = functionRow(node.fn);
			if (
				node.fn === "replace" ||
				row?.effect !== "pure" ||
				row.family === "date" ||
				row.surface.kind === "handler"
			)
				unknown = true;
		},
	});
	return unknown;
}

/** When comparing conditions on different owners, require the same
 * absolute inputs without an implicit context or repeat binding. */
function evaluableOverAnswers(
	expression: Expression,
	acrossOwners?: FormExpressionFacts,
): boolean {
	if (choiceNeedsWorker(expression)) return false;
	let pure = true;
	walkExpression(expression, {
		visitExpression(e) {
			switch (e.kind) {
				case "match-all":
				case "match-none":
				case "switch":
				case "term":
				case "and":
				case "or":
				case "not":
				case "eq":
				case "neq":
				case "lt":
				case "lte":
				case "gt":
				case "gte":
				case "is-blank":
				case "in":
				case "between":
				case "multi-select-contains":
				case "match":
				case "concat":
				case "coalesce":
				case "if":
				case "arith":
				case "negate":
				case "double":
					return;
				case "call":
					if (
						functionRow(e.fn)?.effect !== "pure" ||
						(acrossOwners && !e.args.length)
					)
						pure = false;
					return;
				default:
					pure = false;
			}
		},
		visitTerm(term) {
			if (term.kind === "literal" || term.kind === "choice") return;
			if (
				term.kind === "field" &&
				!term.filters &&
				!term.role &&
				(!acrossOwners ||
					((!term.spelling || term.spelling === "absolute") &&
						acrossOwners.fields.get(term.uuid)?.repeats.length === 0))
			)
				return;
			pure = false;
		},
	});
	return pure;
}

/** One connected set of display conditions. For each tuple of filter
 * answers they read, keep the alternatives for which other answers must
 * be blank. A missing tuple means the choice question cannot show. */
export interface ChoiceDisplayGate {
	/** A filter reading a calculation directly gets an opaque key for each
	 * typed value, so text "0" and boolean false never become one answer. */
	readonly calculations: ReadonlyMap<Uuid, CalculatedChoices>;
	readonly reads: readonly Uuid[];
	readonly targets: readonly Uuid[];
	readonly hidden: ReadonlyMap<string, readonly (readonly Uuid[])[]>;
	/** Masks supported only by a device-dependent display condition. */
	readonly uncertain?: ReadonlySet<readonly Uuid[]>;
	readonly work: number;
}

type CalculatedChoices = ReadonlyMap<string, CalculatedChoice>;

export function calculatedChoices(
	gates: readonly ChoiceDisplayGate[],
	uuid: Uuid,
) {
	for (const gate of gates) {
		const choices = gate.calculations.get(uuid);
		if (choices) return choices;
	}
}

export function hiddenChoiceAnswers(gates: readonly ChoiceDisplayGate[]) {
	const hidden = new Set<Uuid>();
	for (const gate of gates)
		for (const masks of gate.hidden.values())
			for (const mask of masks) for (const uuid of mask) hidden.add(uuid);
	return hidden;
}

export function choiceAnswerWriter(
	entry: ChoiceFormEntry,
	gates: readonly ChoiceDisplayGate[],
	uuid: Uuid,
) {
	const path = entry.pathOf(uuid);
	const calculated = calculatedChoices(gates, uuid);
	return (key: ChoiceAnswer) => {
		entry.instance.setGeneratedRelevance(path, key !== null);
		const value = key === null ? undefined : calculated?.get(key);
		entry.instance.write(path, value === undefined ? (key ?? "") : value);
	};
}

interface Condition {
	owner: Uuid;
	expression: Expression;
}

interface DisplayAnswer {
	path: string;
	conditions: Condition[];
	values?: readonly string[];
	calculate?: () => ReturnType<typeof calculatedAnswer>;
}

/** Use the same node for relative paths and current() as the bind does. */
function entryExpression(
	doc: BlueprintDoc,
	entry: ChoiceFormEntry,
	owner: Uuid,
	slot: "relevant" | "calculate",
	expression: Expression,
) {
	const types = slotContext(
		doc,
		{ entity: "field", uuid: owner, slot },
		new Map(),
	);
	if (!types) throw new Error("The choice expression has no form context.");
	const { text } = serializeWire(
		toWire(expression, { target: "preview", types, form: entry.projection }),
		{ target: "preview" },
	);
	const contextPath = entry.pathOf(owner);
	const outer = { ...entry.context, contextPath };
	const node = evaluateRuntime(contextPath, outer);
	if (!isXPathNodeSet(node) || node.nodes.length !== 1)
		throw new Error("The choice expression needs one form occurrence.");
	const context = {
		...outer,
		contextNode: node.nodes[0],
		originalContextNode: node.nodes[0],
	};
	return () => evaluateRuntime(text, context);
}

/** Row projections keep an independent finite domain even when visibility
 * alone cannot be settled. Record just the nodes whose relevance is unknown. */
export interface ProjectionVisibility {
	/** Cost of checking the projection even if remaining display gates
	 * cannot be settled. Reserve it before spending work on those gates. */
	reserve(
		gates: readonly ChoiceDisplayGate[],
		pending: ReadonlySet<Uuid>,
	): number;
	unknown: Set<Uuid>;
	possibleOnly?: "limit" | "unverified";
	discardedWork?: number;
}

function displayConditions(
	doc: BlueprintDoc,
	structure: FormExpressionFacts,
	choice: Uuid,
) {
	// Two questions can carry the same switch independently of any common
	// group. Under one assignment that switch has one outcome, even when
	// the worker's locale or a free-text answer keeps us from knowing it.
	const byOwner = new Map<Uuid, Condition>();
	const shared = new Map<string, Condition>();
	const conditionOf = (owner: Uuid, expression: Expression) => {
		const known = byOwner.get(owner);
		if (known) return known;
		let condition = { owner, expression };
		if (
			structure.fields.get(owner)?.repeats.length === 0 &&
			evaluableOverAnswers(expression, structure)
		) {
			const key = canonicalJsonText(expression);
			condition = shared.get(key) ?? condition;
			shared.set(key, condition);
		}
		byOwner.set(owner, condition);
		return condition;
	};
	const conditionsOf = (uuid: Uuid) => {
		const conditions: Condition[] = [];
		for (
			let at: Uuid | undefined = uuid;
			at !== undefined && structure.fields.has(at);
			at = structure.fields.get(at)?.parent
		) {
			const field = doc.fields[at];
			if (field && "relevant" in field && field.relevant)
				conditions.push(conditionOf(at, field.relevant));
		}
		return conditions.reverse();
	};
	const choiceConditions = conditionsOf(choice);
	// Reaching the choice proves its own and its groups' switches true.
	const required = new Set(choiceConditions.map(({ owner }) => owner));
	const answerConditions = (uuid: Uuid) =>
		conditionsOf(uuid).filter(({ owner }) => !required.has(owner));
	return { choiceConditions, required, answerConditions };
}

/** Which answers might be hidden while the choice shows, even when the
 * check cannot afford to evaluate the conditions themselves. */
export function choiceAnswersWithDisplay(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	answers: Iterable<Uuid>,
): Set<Uuid> {
	const form = carrier.location.formUuid;
	const structure = form && formExpressionFacts(doc, form);
	if (!structure || carrier.owner.kind !== "field") return new Set(answers);
	const { answerConditions } = displayConditions(
		doc,
		structure,
		carrier.owner.fieldUuid,
	);
	return new Set([...answers].filter((id) => answerConditions(id).length));
}

/** Conditions on the lookup question and on the answers a filter or row
 * expression reads. Follow each condition through its inputs' groups,
 * relevance and calculations. Inputs that can vary together must be tried
 * together, even when the filter itself never mentions their switch. */
export function choiceDisplayGates(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	answers: ReadonlyMap<Uuid, readonly string[] | undefined>,
	projection?: ProjectionVisibility,
): readonly ChoiceDisplayGate[] | "unverified" | "limit" {
	const form = carrier.location.formUuid;
	if (carrier.owner.kind !== "field" || !form) return [];
	const choice = carrier.owner.fieldUuid;
	const structure = formExpressionFacts(doc, form);
	if (!structure) return "unverified";
	const facts = structure.fields;
	const { choiceConditions, required, answerConditions } = displayConditions(
		doc,
		structure,
		choice,
	);
	const targets = [choice, ...answers.keys()]
		.map((uuid) => ({
			uuid,
			conditions: uuid === choice ? choiceConditions : answerConditions(uuid),
		}))
		.filter(
			(target) =>
				target.conditions.length || doc.fields[target.uuid]?.kind === "hidden",
		);
	if (!targets.length) return [];
	if (facts.get(choice)?.repeats.length !== 0) return "unverified";
	const entry = choiceFormEntry(doc, carrier);
	const external = externalResultQuestions(doc, facts.keys());
	const sources = new Map<Uuid, DisplayAnswer>();
	const tests = new Map<Uuid, () => boolean>();
	let zone: string | undefined;
	// Add each input after the answers its own value depends on. A hidden
	// calculation runs in that order and keeps the scalar class Core stores.
	function dependencies(
		conditions: Condition[],
		ordered: Set<Uuid>,
		active: Set<Uuid>,
		calculation?: Expression,
		directCalculation?: Uuid,
	): boolean {
		const expressions = conditions.map((condition) => condition.expression);
		if (calculation) expressions.push(calculation);
		const inputs = new Set<Uuid>();
		if (directCalculation) inputs.add(directCalculation);
		for (const expression of expressions) {
			if (!evaluableOverAnswers(expression)) return false;
			walkExpressionTerms(expression, (term) => {
				if (term.kind === "field") inputs.add(term.uuid);
			});
		}
		for (const uuid of inputs) {
			if (ordered.has(uuid)) continue;
			const field = doc.fields[uuid];
			if (
				uuid === choice ||
				active.has(uuid) ||
				facts.get(uuid)?.repeats.length !== 0 ||
				facts.get(uuid)?.receivesOpeningAssignment ||
				external.has(uuid) ||
				!field
			)
				return false;
			const conditions = answerConditions(uuid);
			const formula = field.kind === "hidden" ? field.calculate : undefined;
			active.add(uuid);
			if (!dependencies(conditions, ordered, active, formula)) return false;
			active.delete(uuid);
			ordered.add(uuid);
			if (sources.has(uuid)) continue;
			const path = entry.pathOf(uuid);
			if (formula) {
				const evaluate = entryExpression(
					doc,
					entry,
					uuid,
					"calculate",
					formula,
				);
				const type = coreAnswerType(
					fieldBindType(
						field,
						doc.caseTypes ?? [],
						fieldCaseWriteViews(doc, uuid),
					),
					field.kind,
				);
				zone ??= realmTimeZone();
				const castZone = zone;
				sources.set(uuid, {
					path,
					conditions,
					calculate: () =>
						calculatedAnswer(
							field,
							type,
							unpackXPathRuntimeValue(evaluate()),
							castZone,
						),
				});
			} else if (field.kind === "hidden") {
				// A default is assigned once at open. It cannot be recomputed
				// from the later answers the worker gives.
				const seed = field.default_value
					? fixedSeedText(doc, field.default_value)
					: "";
				if (
					seed === undefined ||
					(field.answerType && field.answerType !== "text")
				)
					return false;
				sources.set(uuid, { path, conditions, values: [seed] });
			} else {
				const values = answers.has(uuid)
					? answers.get(uuid)
					: listedChoiceValues(doc, field, external);
				if (!values || ("validate" in field && field.validate)) return false;
				sources.set(uuid, { path, conditions, values });
			}
		}
		for (const { owner, expression } of conditions) {
			if (tests.has(owner)) continue;
			const evaluate = entryExpression(
				doc,
				entry,
				owner,
				"relevant",
				expression,
			);
			tests.set(owner, () => toBoolean(evaluate()));
		}
		return true;
	}
	const groups: { targets: typeof targets; ordered: Set<Uuid> }[] = [];
	for (const target of targets) {
		const ordered = new Set<Uuid>();
		if (
			facts.get(target.uuid)?.repeats.length !== 0 ||
			!dependencies(
				target.conditions,
				ordered,
				new Set(),
				undefined,
				doc.fields[target.uuid]?.kind === "hidden" ? target.uuid : undefined,
			)
		) {
			if (!projection || doc.fields[target.uuid]?.kind === "hidden")
				return "unverified";
			projection.possibleOnly = "unverified";
			projection.unknown.add(target.uuid);
			continue;
		}
		const joined = { targets: [target], ordered };
		for (let i = groups.length - 1; i >= 0; i--) {
			const other = groups[i];
			if (![...other.ordered].some((uuid) => ordered.has(uuid))) continue;
			joined.targets.push(...other.targets);
			for (const uuid of other.ordered) ordered.add(uuid);
			groups.splice(i, 1);
		}
		groups.push(joined);
	}
	let work = 0;
	let limit = CHOICE_ANSWER_CHECK_LIMIT;
	const charge = () => {
		if (work >= limit) throw new ChoiceAnswerLimitReached();
		work++;
		chargeWork("visit", 1);
	};
	const gates: ChoiceDisplayGate[] = [];
	let optional = groups.length;
	if (projection) {
		// Keep finite calculated domains if a separate visibility-only
		// group later runs out of work or cannot run in Preview.
		const calculates = (group: (typeof groups)[number]) =>
			group.targets.some(({ uuid }) => doc.fields[uuid]?.kind === "hidden");
		groups.sort((a, b) => Number(calculates(b)) - Number(calculates(a)));
		optional = groups.filter(calculates).length;
	}
	try {
		for (const group of groups) {
			if (projection && gates.length === optional) {
				const pending = new Set(projection.unknown);
				for (const rest of groups.slice(optional))
					for (const target of rest.targets) pending.add(target.uuid);
				limit -= projection.reserve(gates, pending);
			}
			const start = work;
			const reads = [...group.ordered].filter((uuid) => answers.has(uuid));
			const calculations = new Map<Uuid, CalculatedChoices>();
			const values = reads.map((uuid) => {
				const path = entry.pathOf(uuid);
				if (doc.fields[uuid]?.kind !== "hidden")
					return () => entry.instance.get(path) ?? "";
				const options = new Map<string, CalculatedChoice>();
				calculations.set(uuid, options);
				return () => {
					if (!entry.instance.isGeneratedRelevant(path)) return "";
					const value = entry.instance.calculation(path);
					const key = JSON.stringify(
						value && [typeof value.scalar, value.text],
					);
					options.set(key, value);
					return key;
				};
			});
			const targets = group.targets.filter(({ uuid }) => uuid !== choice);
			const lookup = group.targets.find(({ uuid }) => uuid === choice);
			const inputs = [...group.ordered].map((uuid) => {
				const source = sources.get(uuid);
				if (!source) throw new Error("A display condition has no source.");
				return source;
			});
			const combinations = inputs.reduce(
				(count, input) => count * (input.values?.length ?? 1),
				1,
			);
			if (combinations > limit - work) throw new ChoiceAnswerLimitReached();
			const hidden = new Map<string, Map<string, Uuid[]>>();
			const uncertain = new Set<readonly Uuid[]>();
			const shown = new Map<Uuid, boolean>();
			// A device-dependent switch can hide an input to a calculation.
			// Try both outcomes under this assignment, sharing the decision
			// across the whole group. Each replay charges the usual work.
			const decisions: boolean[] = [];
			let nextDecision = 0;
			let possibleOnly = false;
			const visible = (conditions: Condition[]) =>
				conditions.every(({ owner }) => {
					const known = shown.get(owner);
					if (known !== undefined) return known;
					const test = tests.get(owner);
					if (!test) throw new Error("A display condition has no test.");
					charge();
					let result: boolean;
					try {
						result = test();
					} catch (error) {
						if (!unresolvedExpression(error)) throw error;
						possibleOnly = true;
						// The choice cannot offer rows on the hidden branch.
						if (required.has(owner)) return true;
						if (!projection) throw error;
						if (nextDecision === decisions.length) decisions.push(false);
						result = decisions[nextDecision++];
					}
					shown.set(owner, result);
					return result;
				});
			const check = (combination: number) => {
				shown.clear();
				nextDecision = 0;
				possibleOnly = false;
				let index = combination;
				for (const input of inputs) {
					const size = input.values?.length ?? 1;
					const value = input.values?.[index % size] ?? "";
					index = Math.floor(index / size);
					const relevant = visible(input.conditions);
					entry.instance.setGeneratedRelevance(input.path, relevant);
					if (!relevant) entry.instance.write(input.path, "");
					else if (input.calculate) {
						charge();
						try {
							entry.instance.write(input.path, input.calculate());
						} catch (error) {
							if (!projection || !unresolvedExpression(error)) throw error;
							entry.instance.write(input.path, null);
						}
					} else entry.instance.write(input.path, value);
				}
				if (lookup && !visible(lookup.conditions)) return;
				const key = JSON.stringify(values.map((value) => value()));
				const blank = targets
					.filter((target) => !visible(target.conditions))
					.map(({ uuid }) => uuid);
				const alternatives = hidden.get(key) ?? new Map<string, Uuid[]>();
				// One definite witness is enough for this answer and mask,
				// even if another path needs the worker's locale or zone.
				const mask = JSON.stringify(blank);
				const prior = alternatives.get(mask);
				if (prior) {
					if (!possibleOnly) uncertain.delete(prior);
				} else {
					if (possibleOnly) uncertain.add(blank);
					alternatives.set(mask, blank);
				}
				hidden.set(key, alternatives);
			};
			for (let i = 0; i < combinations; i++) {
				do {
					check(i);
					// Backtrack to the last switch we have only tried hidden.
					while (decisions.at(-1)) decisions.pop();
					if (decisions.length) decisions[decisions.length - 1] = true;
				} while (decisions.length);
			}
			if (!projection && uncertain.size) return "unverified";
			gates.push({
				...(uncertain.size && { uncertain }),
				calculations,
				reads,
				targets: targets.map(({ uuid }) => uuid),
				hidden: new Map(
					[...hidden].map(([key, masks]) => [key, [...masks.values()]]),
				),
				work: work - start,
			});
		}
	} catch (error) {
		const reason =
			error instanceof ChoiceAnswerLimitReached
				? "limit"
				: unresolvedExpression(error)
					? "unverified"
					: undefined;
		if (!reason) throw error;
		if (!projection) return reason;
		// A partial visibility pass cannot consume the work reserved for
		// projection, including extra alternatives from its completed gates.
		if (reason === "limit") gates.splice(optional);
		projection.discardedWork =
			work - gates.reduce((n, gate) => n + gate.work, 0);
		projection.possibleOnly = reason;
		for (const group of groups.slice(gates.length)) {
			for (const { uuid } of group.targets) {
				if (doc.fields[uuid]?.kind === "hidden") return reason;
				projection.unknown.add(uuid);
			}
		}
	}
	// Completed gates can require inspecting multiple masks per answer.
	// If that erases the reserve, drop the optional gates and keep the
	// spent work charged even though we check the wider set of answers.
	if (
		projection &&
		gates.length > optional &&
		gates.every((gate) => gate.hidden.size) &&
		projection.reserve(gates, projection.unknown) >
			CHOICE_ANSWER_CHECK_LIMIT - work
	) {
		projection.possibleOnly = "limit";
		for (const gate of gates.splice(optional)) {
			projection.discardedWork = (projection.discardedWork ?? 0) + gate.work;
			for (const id of gate.targets) projection.unknown.add(id);
		}
	}
	return gates;
}

/** For a concrete assignment there need only be one way for all nonblank
 * answers to show together. A prefix or substring can leave the answer
 * unbound. Then keep the possible branches as separate partitions, so two
 * rows must share one branch as well as compatible text. */
export function choiceDisplayTest(
	gates: readonly ChoiceDisplayGate[],
	literal?: (text: string) => string,
	charge?: (amount: number) => void,
	structural = false,
	markUncertain?: () => void,
) {
	const blank = literal ? literal("") : "";
	const tests = gates.map(({ reads, targets, hidden, uncertain }) => {
		if (structural && !literal) return { reads, targets, hidden, uncertain };
		// A streamed equality compares digests without retaining cell bodies.
		// For scalar reads, one all-visible alternative admits every assignment.
		// Collapse it once, so a large set of alternatives isn't scanned per row.
		const mapped = new Map<string, readonly (readonly Uuid[])[]>();
		for (const [key, masks] of hidden)
			mapped.set(
				literal
					? JSON.stringify((JSON.parse(key) as string[]).map(literal))
					: key,
				!structural && masks.some((mask) => !mask.length) ? [[]] : masks,
			);
		return { reads, targets, hidden: mapped, uncertain };
	});
	return (
		answerOf: (uuid: Uuid) => ChoiceAnswer | undefined,
		requiresText?: (uuid: Uuid) => boolean,
		// When a streamed collision reopens a representative, verify its
		// one registered branch instead of expanding the entire product.
		reopen?: string,
	): readonly string[] | undefined => {
		const selected = reopen?.split(":");
		let depth = 0;
		let branches = [""];
		for (const { reads, targets, hidden, uncertain } of tests) {
			const masks = hidden.get(
				JSON.stringify(reads.map((uuid) => answerOf(uuid) ?? blank)),
			);
			if (!masks) return;
			if (!structural && masks.length === 1 && !masks[0].length) continue;
			const split =
				masks.length > 1 &&
				requiresText &&
				targets.some((uuid) => answerOf(uuid) === undefined);
			const canHide = (uuid: Uuid) => {
				const value = answerOf(uuid);
				return value === undefined ? !requiresText?.(uuid) : value === blank;
			};
			if (split && selected) {
				const mask = masks[Number(selected[++depth])];
				if (!mask?.every(canHide)) return;
				continue;
			}
			// When all the answers in a gate are equalities, the verified
			// partition already fixes every one of them for the prior row.
			if (selected && masks.length > 1) continue;
			const matches: number[] = [];
			for (const [index, mask] of masks.entries()) {
				if (masks.length > 1) {
					charge?.(1);
					chargeWork("visit", 1);
				}
				if (structural) {
					if (
						targets.every(
							(uuid) => mask.includes(uuid) === (answerOf(uuid) === null),
						)
					) {
						if (uncertain?.has(mask)) markUncertain?.();
						matches.push(index);
						break;
					}
				} else if (mask.every(canHide)) {
					matches.push(index);
					if (!split) break;
				}
			}
			if (!matches.length) return;
			if (split) {
				charge?.(branches.length * matches.length);
				branches = branches.flatMap((prefix) =>
					matches.map((index) => `${prefix}:${index}`),
				);
			}
		}
		if (selected && reopen !== undefined)
			return depth + 1 === selected.length ? [reopen] : undefined;
		return branches;
	};
}
