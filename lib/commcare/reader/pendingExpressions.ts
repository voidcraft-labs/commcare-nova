import { literal, matchAll, term } from "@/lib/domain/expression/builders";
import type { Expression, SlotContextRef } from "@/lib/domain/expression/types";
import type { HqPlace } from "@/lib/publish/hqFindings";
import type { HqInterpolation } from "../hqJson/xpath";
import type { ClaimSite } from "./accounting";
import type { ExpressionClaim } from "./expressions";
import type { PrintLevel } from "./expressions/printLevel";

/** How an expression's text is printed and compared: the XForm attribute it
 *  was read from, or an HQ JSON slot under the interpolation HQ's build
 *  applies to it. */
export type ReadMode =
	/** `constraint`: the attribute is a validation condition, where the printer writes a
	 *  predicate's own node as `.` and elsewhere as `./.` (`xpath/wire/CLAUDE.md`, "Printing"). */
	| { readonly target: "xform"; readonly constraint: boolean }
	| {
			readonly target: "hq-json";
			readonly interpolation: HqInterpolation;
	  };

/** One expression a structure reader found, registered for the expression
 *  stage, which binds every registration against the finished structure. */
export interface PendingExpression {
	/** The slot the expression belongs to, which exists in the document. */
	readonly ref: SlotContextRef;
	/** HQ's text, as the source holds it. */
	readonly text: string;
	/** A different spelling at the second site of a joined column. Both
	 * occurrences bind to one slot, but each owns the uses of its syntax. */
	readonly alsoText?: string;
	readonly mode: ReadMode;
	readonly place: HqPlace;
	/** The surface key the claim is logged under: `xform:model/bind@relevant`, `schema:Detail.filter`. */
	readonly key: string;
	/** The expression stage's refusal of this registration waits for the stage that registered
	 *  it, which applies it at its settle or names there what else keeps the slot out
	 *  (`provisional.ts::settleDeferredRefusal`). A saved Search message can
	 *  suggest a guard that the actual request never generates. */
	readonly deferRefusal?: true;
	/** The claims the expression stage makes of this registration where it holds a tree wait for
	 *  the stage that registered it. A Search check may contain a guard even
	 *  when its whole test binds and its message is custom. The published
	 *  request determines which clauses belong to the field's own rule. */
	readonly deferClaims?: true;
	/** The text is one Nova's emitter writes, which the reader recognized as its own and no slot
	 *  holds (a Save to Case block's generated binds and setvalues): the expression stage binds
	 *  nothing of it and claims each use its syntax makes, at the node it was read from, under the
	 *  slot `ref` names for the form it stands in. */
	readonly usesOnly?: true;
	/** A translated output has its own value and the same checking site as the source. */
	readonly translatedOutput?: true;
	/** The tree is one Nova derives from a node its registrar's own read claims (the property a
	 *  non-calculated `translatable-enum` column names, which Nova holds as a calculation over
	 *  it): the expression stage binds the tree and claims nothing at the node, whose claims are
	 *  the registrar's. */
	readonly readerClaimed?: true;
	/** The tree is an expansion of a property name the node holds (a non-calculated
	 *  `translatable-enum` column's own property or its walk to a related record), never XPath
	 *  the node writes: no use inside it is the app's, so the expression stage records none of
	 *  its claims at the node. A reader-claimed tree without it is the node's own XPath, whose
	 *  uses the stage records beside the registrar's claim of the node. */
	readonly expandsAPropertyName?: true;
	/** This projection shares a single stored XPath with another slot. Account
	 * for each XPath class used by either branch at that same source node. */
	readonly sharedSourceClasses?: true;
	/** HQ's build names a fixture where it interpolates the text, so `$fixture_value` is one of the
	 *  patterns it replaces there: a form's display condition in a menu whose lookup table
	 *  selection is active (`menus.py`, `fixture_xpath`). */
	readonly fixtureValue?: true;
	/** The text HQ's build interpolates (`xpath.py::interpolate_xpath`) at the node the claims are
	 *  recorded at, where the registration's text is only a part of it: the whole stored filter a
	 *  list filter's operand or an owner clause stands in, a Search field's whole validation
	 *  condition beside the rule read apart from Nova's guard. Its shorthand is what the slot uses,
	 *  and a hashtag in it, which Core's lexer refuses, leaves the slot no grammar of its own.
	 *  `null` where that node is no slot HQ interpolates (an owner clause whose claims land on the
	 *  menu's `case_details`), so the text's shorthand is no use there. */
	readonly slotText?: string | null;
	/** Physical screens at which the worker evaluates this column. */
	readonly suiteDetails?: readonly string[];
	/** The menu contributions or entries actually evaluating this slot. */
	readonly suiteNavigation?: readonly string[];
	/** HQ copies the XPath under lookup but does not scan it for declarations. */
	readonly lookupUsesDeclaredInstances?: true;
	/** The lookup sends a session read none of its observed routes loads.
	 * Only its argument expressions can bind against Nova's candidate session. */
	readonly lookupNeedsSession?: true;
	/** Direct declarations on the observed navigation scopes that evaluate this slot. */
	readonly navigationSources?: ReadonlyMap<string, string | null>;
	/** Additional declarations supplied by other inputs of the same physical entry. */
	readonly suiteSources?: ReadonlyMap<string, string>;
}

/** What a slot that must hold a tree holds until the expression stage fills
 *  it: `match-all` for a condition, the empty string for a value. */
export function pendingPlaceholder(
	expectation: "condition" | "value",
): Expression {
	return expectation === "condition" ? matchAll() : term(literal(""));
}

/** A default's event: when the form sets it. */
export type DefaultEvent = "xforms-ready" | "jr-insert";

/** What the expression stage answered for one registration. */
export interface PendingOutcome {
	readonly expression: Expression | undefined;
	readonly claim: ExpressionClaim | undefined;
	/** The claims on this registration's primary source, including the slot
	 *  itself and each use made by its text. */
	readonly claims: readonly ExpressionClaim[];
	/** The level the tree was held at, where it is not exact (`expressions/printLevel.ts`): a stage
	 *  that prints the slot again prints it through `levelControl` of it. */
	readonly level?: PrintLevel;
}

/**
 * Whether the expression stage handed the registration's slot to project data (a read of a table
 * the catalog lacks): the slot holds no tree of the source's, so its own print is project data's
 * one finding at the table, never a difference of what prints it.
 */
export function handedOff(outcome: PendingOutcome): boolean {
	const claim = outcome.claim;
	return (claim?.handOff ?? claim?.refusal?.handOff) !== undefined;
}

/**
 * Every expression a structure stage registered, with what the record does not
 * hold: the node it was read from, a default's event, and what the expression
 * stage answered for it. Stages read a registration's result through it and no
 * other way.
 */
export interface PendingRegistry {
	/** Register one expression with the node it was read from. Returns the registration's index. */
	register(
		expression: PendingExpression,
		at: ClaimSite,
		options?: RegistrationOptions,
	): number;
	/** Every registration, in registration order: what `readExpressions` takes. */
	list(): readonly PendingExpression[];
	/**
	 * The index of each registration of one entity's slots (`ref.entity` and `ref.uuid`), in
	 * registration order: what a settle of one menu, form or field reads of its own slots.
	 */
	of(entity: SlotContextRef["entity"], uuid: string): readonly number[];
	/** The index of the first registration read from `attribute` of `element`, where one was. */
	firstAt(element: object, attribute: string): number | undefined;
	/** The node the registration at `index` was read from, and its event where it is a default. */
	site(index: number): RegistrationOptions & { readonly at: ClaimSite };
	/** What the expression stage answered for the registration at `index`. */
	outcome(index: number): PendingOutcome;
}

interface RegistrationOptions {
	readonly event?: DefaultEvent;
	/** A second physical occurrence of the same expression. Results and Details
	 * can share a column but each owns its uses and first-publish changes. */
	readonly alsoAt?: Extract<ClaimSite, { readonly json: unknown }>;
}

/** The registry a reading holds, with the one write the expression stage makes. */
export interface AnsweredPendingRegistry extends PendingRegistry {
	/** Record a slot bound when its registrar split a combined source expression. */
	replaceOutcome(index: number, outcome: PendingOutcome): void;
	/** The same itemset attribute, now interpreted as its full row selection. */
	registerFullChoiceRows(index: number, text: string): void;
	/**
	 * Records the expression stage's answer: per registration, the tree it held
	 * (`bound[i]`) and the slot's own claim, the one whose `source` is `i` and
	 * whose `key` is the registration's own, and, by registration, the level a tree held other
	 * than exact was held at. A slot refused under an entry that names the key of a use the
	 * text makes and not the slot's own key is still refused: its own claim stands under the
	 * slot's allowing entry and carries the refusal (`ExpressionClaim.refusal`), and no tree is
	 * bound. Answering again replaces the answer.
	 */
	answer(
		bound: readonly (Expression | undefined)[],
		claims: readonly ExpressionClaim[],
		levels?: ReadonlyMap<number, PrintLevel>,
	): void;
}

const NOTHING_BOUND: PendingOutcome = Object.freeze({
	expression: undefined,
	claim: undefined,
	claims: [],
});

export function pendingRegistry(): AnsweredPendingRegistry {
	const expressions: PendingExpression[] = [];
	const sites: ReturnType<PendingRegistry["site"]>[] = [];
	let outcomes: PendingOutcome[] = [];
	const byEntity = new Map<string, number[]>();
	const entityKey = (entity: string, uuid: string) => `${entity}/${uuid}`;
	const byAttribute = new WeakMap<object, Map<string, number>>();
	const inRange = (index: number) => {
		if (!Number.isInteger(index) || index < 0 || index >= expressions.length)
			throw new RangeError(
				`No expression is registered at ${index}; the registry holds ${expressions.length}. Read a registration by the index register returned for it.`,
			);
	};
	return {
		register(expression, at, options) {
			expressions.push(expression);
			sites.push({ at, ...options });
			const index = expressions.length - 1;
			const key = entityKey(expression.ref.entity, expression.ref.uuid);
			const indices = byEntity.get(key);
			if (indices === undefined) byEntity.set(key, [index]);
			else indices.push(index);
			if ("element" in at && at.attribute !== undefined) {
				const attributes =
					byAttribute.get(at.element) ?? new Map<string, number>();
				if (!attributes.has(at.attribute)) attributes.set(at.attribute, index);
				byAttribute.set(at.element, attributes);
			}
			return index;
		},
		registerFullChoiceRows(index, text) {
			inRange(index);
			const original = expressions[index];
			if (
				original.ref.entity !== "field" ||
				original.ref.slot !== "lookup_options_source"
			)
				throw new Error(
					"A choice query must replace the same question’s candidate filter.",
				);
			expressions[index] = {
				...original,
				ref: { ...original.ref, slot: "choice_rows" },
				text,
			};
		},
		list: () => expressions,
		of: (entity, uuid) => byEntity.get(entityKey(entity, uuid)) ?? [],
		firstAt: (element, attribute) => byAttribute.get(element)?.get(attribute),
		site(index) {
			inRange(index);
			return sites[index] as (typeof sites)[number];
		},
		outcome(index) {
			inRange(index);
			return outcomes[index] ?? NOTHING_BOUND;
		},
		replaceOutcome(index, outcome) {
			inRange(index);
			outcomes[index] = outcome;
		},
		answer(bound, claims, levels) {
			const own = new Map<number, ExpressionClaim>();
			const every = new Map<number, ExpressionClaim[]>();
			for (const claim of claims) {
				if (claim.occurrence === "second") continue;
				const all = every.get(claim.source);
				if (all === undefined) every.set(claim.source, [claim]);
				else all.push(claim);
				const registration = expressions[claim.source];
				if (
					registration !== undefined &&
					claim.key === registration.key &&
					!own.has(claim.source)
				)
					own.set(claim.source, claim);
			}
			outcomes = expressions.map((_, index) => {
				const expression = bound[index];
				const claim = own.get(index);
				const level = expression === undefined ? undefined : levels?.get(index);
				return expression === undefined && claim === undefined
					? NOTHING_BOUND
					: {
							expression,
							claim,
							claims: every.get(index) ?? [],
							...(level === undefined ? {} : { level }),
						};
			});
		},
	};
}
