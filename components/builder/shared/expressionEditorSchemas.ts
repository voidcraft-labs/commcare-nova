import { CaseTextCard } from "./cards/expression/CaseTextCard";
import { editorLookupReads } from "./lookupTablePresentation";
// components/builder/shared/expressionEditorSchemas.ts
//
// Declarative registry mapping every Expression kind to its
// card component, label, icon, default-value factory. Mirrors `editorSchemas.ts` (the
// Expression-side registry): both registries follow the same
// per-kind shape so a single mapped-type guard catches a kind
// added to the AST without a parallel UI entry.
//
// Why per-kind entries (instead of per-card-file entries): a card
// COMPONENT can serve multiple Expression kinds: `TodayCard`
// + `NowCard` share `DateConstantCards.tsx`, `DateCoerceCard` +
// `DatetimeCoerceCard` share `DateCoerceCard.tsx`, but each kind
// needs its own picker entry (label, icon, default-value,
// applicability filter) so the kind-picker menu reads correctly.
// Sharing a component across kinds is purely a code-organization
// choice; the registry's per-kind keying preserves the
// exhaustivity check independent of file layout.

import type { IconifyIcon } from "@iconify/react/offline";
import tablerAbc from "@iconify-icons/tabler/abc";
import tablerArrowsShuffle from "@iconify-icons/tabler/arrows-shuffle";
import tablerCalculator from "@iconify-icons/tabler/calculator";
import tablerCalendarEvent from "@iconify-icons/tabler/calendar-event";
import tablerCalendarPlus from "@iconify-icons/tabler/calendar-plus";
import tablerCalendarStats from "@iconify-icons/tabler/calendar-stats";
import tablerClock from "@iconify-icons/tabler/clock";
import tablerCopy from "@iconify-icons/tabler/copy";
import tablerGitMerge from "@iconify-icons/tabler/git-merge";
import tablerHash from "@iconify-icons/tabler/hash";
import tablerLink from "@iconify-icons/tabler/link";
import tablerListSearch from "@iconify-icons/tabler/list-search";
import tablerMapPin from "@iconify-icons/tabler/map-pin";
import tablerMathFunction from "@iconify-icons/tabler/math-function";
import tablerSearch from "@iconify-icons/tabler/search";
import tablerSwitch from "@iconify-icons/tabler/switch";
import tablerUser from "@iconify-icons/tabler/user";
import tablerUserOff from "@iconify-icons/tabler/user-off";
import tablerVariable from "@iconify-icons/tabler/variable";
import type { ComponentType } from "react";
import type { CaseType, UserProperty, Uuid } from "@/lib/domain";
import {
	ANY_CONSTRAINT,
	admitsCallAt,
	caseListSearchTextReachable,
	type Expression,
	type ExpressionContext,
	type ExpressionOfKind,
	held,
	hereCell,
	offeredCalls,
	type SearchInputDecl,
	type SlotConstraint,
	serverOnlySearchSlot,
	type ValueArm,
} from "@/lib/domain/expression";
import { ArithCard, arithDefault } from "./cards/expression/ArithCard";
import { CoalesceCard, coalesceDefault } from "./cards/expression/CoalesceCard";
import { ConcatCard, concatDefault } from "./cards/expression/ConcatCard";
import { CountCard, countDefault } from "./cards/expression/CountCard";
import { DateAddCard, dateAddDefault } from "./cards/expression/DateAddCard";
import {
	DateCoerceCard,
	dateCoerceDefault,
	datetimeCoerceDefault,
} from "./cards/expression/DateCoerceCard";
import {
	NowCard,
	nowDefault,
	TodayCard,
	todayDefault,
} from "./cards/expression/DateConstantCards";
import { DoubleCard, doubleDefault } from "./cards/expression/DoubleCard";
import {
	FormatDateCard,
	formatDateDefault,
} from "./cards/expression/FormatDateCard";
import {
	FunctionCallCard,
	functionCallDefault,
} from "./cards/expression/FunctionCallCard";
import {
	CaseListLookupCountCard,
	CaseListSearchTextCard,
	DetailLanguageCard,
	HereCard,
	NegateCard,
	ValueListCard,
	valueListDefault,
} from "./cards/expression/GeneralValueCards";
import { IdOfCard, idOfDefault } from "./cards/expression/IdOfCard";
import { IfCard, ifDefault } from "./cards/expression/IfCard";
import {
	ActingUserCard,
	actingUserDefault,
	UnownedCard,
	unownedDefault,
} from "./cards/expression/OwnerValueCards";
import { SwitchCard, switchDefault } from "./cards/expression/SwitchCard";
import {
	TableLookupCard,
	tableLookupDefault,
} from "./cards/expression/TableLookupCard";
import { TermCard, termDefault } from "./cards/expression/TermCard";
import { editorAxesOf } from "./editorAxes";
import type { EvaluationTarget } from "./editorSchemas";
import type { EditorFormFieldDecl } from "./formFieldPresentation";
import type {
	EditorLookupTableDecl,
	EditorLookupTableScope,
} from "./lookupTablePresentation";

/**
 * Inputs available at the time `defaultValue` runs.
 * Reuses the same context shape as the Expression-side editor, the
 * editor's React context provides values in this shape via
 * `usePredicateEditContext`. Reusing the type lets either editor
 * mount over the other's context without translation.
 */
export interface ExpressionEditContext {
	readonly expressionContext: ExpressionContext;
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly knownInputs: readonly SearchInputDecl[];
	/** Custom worker information available to identity-backed user terms:
	 *  the catalog a saved `session-user-property` read resolves through. */
	readonly userProperties?: readonly UserProperty[];
	/** Form answers this slot may read, already narrowed to the ones its
	 *  surface admits. Absent means the slot reads no form answers. */
	readonly formFields?: readonly EditorFormFieldDecl[];
	readonly formCaseTypes?: ReadonlySet<string>;
	readonly lookupTables?: readonly EditorLookupTableDecl[];
	readonly tableScope?: EditorLookupTableScope;
	/** Present only inside a case operation, where the submission's own
	 *  vocabulary: the acting user, no owner, and the case an earlier
	 *  create made: is available. `creates` lists the operations already
	 *  in scope, in execution order. */
	readonly operationScope?: OperationValueScope;
	/** Present only for the owner facet of a case operation. */
	readonly ownerValues?: boolean;
	/** The runtimes the slot names, read from its profile (`editorAxes.ts`). */
	readonly evaluationTarget?: EvaluationTarget;
	/** The place is inside a row query the slot does not read itself
	 *  (`functionOffers.ts::insideRowQuery`). */
	readonly insideRowQuery?: boolean;
}

/** The submission-local vocabulary a case-operation expression may use. */
export interface OperationValueScope {
	readonly creates: readonly { readonly uuid: Uuid; readonly label: string }[];
}

/**
 * One registry entry. Generic over `K` (the Expression kind
 * discriminator) so each entry's `component` and `defaultValue`
 * carry the precise per-arm shape: `ArithCard`'s component
 * receives the `arith`-arm subtype, `IfCard`'s receives the
 * `if`-arm, etc. The signed exhaustiveness lives at the
 * `expressionCardSchemas` declaration (a `Record<CardValueKind,
 * ...>`): adding a kind without an entry breaks the build.
 *
 * Contextual availability lives in isAuthorableExpressionKind and the actual
 * slot-choice planner in ExpressionPicker, without a parallel type oracle.
 */
export type CardValueKind = Exclude<ValueArm["kind"], "itext" | "choice-name">;

export function isCardValue(
	value: Expression,
): value is ExpressionOfKind<CardValueKind> {
	// The source row position keeps its own editor, which reads the
	// candidate or one question's repeat.
	if (value.kind === "call" && value.fn === "position")
		return (
			value.args.length === 0 ||
			(value.args.length === 1 &&
				value.args[0].kind === "term" &&
				value.args[0].term.kind === "field")
		);
	return Object.hasOwn(expressionCardSchemas, value.kind);
}

export interface ExpressionCardSchema<K extends CardValueKind> {
	readonly kind: K;
	readonly label: string;
	readonly icon: IconifyIcon;
	readonly description: string;
	readonly component: ComponentType<{
		readonly value: ExpressionOfKind<K>;
		readonly onChange: (next: Expression) => void;
		readonly path: readonly (string | number)[];
		/** The slot's type constraint: the card computes its inner
		 *  slots' constraints from it ("depends" kinds propagate it; the
		 *  hard-typed kinds fix their operands). Defaults to
		 *  `ANY_CONSTRAINT` when the dispatch shell omits it. */
		readonly constraint?: SlotConstraint;
	}>;
	readonly defaultValue: (ctx: ExpressionEditContext) => ExpressionOfKind<K>;
}

// ── Registry ────────────────────────────────────────────────────────────

/**
 * Per-kind editor schema keyed by `CardValueKind`. The
 * mapped-type shape forces TypeScript to fail compilation if a new
 * kind lands in the Expression union without a parallel entry:
 * the registry's exhaustivity is the structural guarantee that
 * the editor never silently bypasses a kind.
 */
export const expressionCardSchemas: {
	readonly [K in CardValueKind]: ExpressionCardSchema<K>;
} = {
	call: {
		kind: "call",
		label: "Function",
		icon: tablerMathFunction,
		description: "Round, reshape or test a value with a CommCare function",
		component: FunctionCallCard,
		defaultValue: (ctx) =>
			functionCallDefault(
				ctx,
				ANY_CONSTRAINT,
				admitsCallAt(ctx.expressionContext),
				false,
			) ?? {
				kind: "call",
				fn: "position",
				args: [],
			},
	},
	negate: {
		kind: "negate",
		label: "Negative of",
		icon: tablerCalculator,
		description: "The same number with its sign reversed",
		component: NegateCard,
		defaultValue: () => ({
			kind: "negate",
			value: { kind: "term", term: { kind: "literal", value: 0 } },
		}),
	},
	"case-text": {
		kind: "case-text",
		label: "Translated text",
		icon: tablerVariable,
		description: "Use this field’s wording in the worker’s language",
		component: CaseTextCard,
		defaultValue: (ctx) => {
			const first = ctx.expressionContext.caseTexts?.[0];
			if (!first)
				throw new Error("Add translated text to this calculated field first.");
			return { kind: "case-text", textUuid: first.uuid };
		},
	},
	here: {
		kind: "here",
		label: "Where you are now",
		icon: tablerMapPin,
		description: "The worker's location when the case list shows",
		component: HereCard,
		defaultValue: () => ({ kind: "here" }),
	},
	"case-list-lookup-count": {
		kind: "case-list-lookup-count",
		label: "Companion lookup count",
		icon: tablerHash,
		description: "How many distinct results the Android companion app returned",
		component: CaseListLookupCountCard,
		defaultValue: ({ expressionContext }) => {
			const module = expressionContext.caseListLookupCountSource;
			if (module === undefined)
				throw new Error(
					"This form does not open from a single supported companion lookup.",
				);
			return { kind: "case-list-lookup-count", module };
		},
	},
	"detail-language": {
		kind: "detail-language",
		label: "Language value",
		icon: tablerVariable,
		description:
			"Use the language value the app provides to calculated case columns",
		component: DetailLanguageCard,
		defaultValue: () => ({ kind: "detail-language" }),
	},
	"case-list-search-text": {
		kind: "case-list-search-text",
		label: "Case list search text",
		icon: tablerSearch,
		description: "What the worker typed into the case list's search box",
		component: CaseListSearchTextCard,
		defaultValue: () => ({ kind: "case-list-search-text" }),
	},
	"value-list": {
		kind: "value-list",
		label: "A list of values",
		icon: tablerListSearch,
		description: "Several values, any one of which matches",
		component: ValueListCard,
		defaultValue: valueListDefault,
	},
	// ── Term lift (universal value carrier) ─────────────────────────
	term: {
		kind: "term",
		label: "Value",
		icon: tablerVariable,
		description: "Enter a value or use information already in the app",
		component: TermCard,
		defaultValue: termDefault,
	},
	"id-of": {
		kind: "id-of",
		label: "Created case ID",
		icon: tablerLink,
		description: "Use the case created by an earlier operation",
		component: IdOfCard,
		defaultValue: idOfDefault,
	},
	"acting-user": {
		kind: "acting-user",
		label: "Person using the app",
		icon: tablerUser,
		description: "Assign the case to the person using the app",
		component: ActingUserCard,
		defaultValue: actingUserDefault,
	},
	unowned: {
		kind: "unowned",
		label: "No owner",
		icon: tablerUserOff,
		description: "Leave the case without an owner",
		component: UnownedCard,
		defaultValue: unownedDefault,
	},

	// ── Date / time constants ────────────────────────────────────────
	today: {
		kind: "today",
		label: "Today's date",
		icon: tablerCalendarEvent,
		description: "Use the date when the app runs",
		component: TodayCard,
		defaultValue: todayDefault,
	},
	now: {
		kind: "now",
		label: "Current date and time",
		icon: tablerClock,
		description: "Use the date and time when the app runs",
		component: NowCard,
		defaultValue: nowDefault,
	},

	// ── Date arithmetic / coercion ───────────────────────────────────
	"date-add": {
		kind: "date-add",
		label: "Adjust a date",
		icon: tablerCalendarPlus,
		description: "Move a date or time forward or backward",
		component: DateAddCard,
		defaultValue: dateAddDefault,
	},
	"date-coerce": {
		kind: "date-coerce",
		label: "Read as a date",
		icon: tablerCalendarStats,
		description: "Treat text or a number of days as a date",
		component: DateCoerceCard,
		defaultValue: dateCoerceDefault,
	},
	"datetime-coerce": {
		kind: "datetime-coerce",
		label: "Read as a date and time",
		icon: tablerCalendarStats,
		description: "Treat text or a number of days as a date and time",
		component: DateCoerceCard,
		defaultValue: datetimeCoerceDefault,
	},

	// ── Numeric ──────────────────────────────────────────────────────
	double: {
		kind: "double",
		label: "Read as a number",
		icon: tablerHash,
		description: "Treat a value as a number",
		component: DoubleCard,
		defaultValue: doubleDefault,
	},
	arith: {
		kind: "arith",
		label: "Math",
		icon: tablerCalculator,
		description: "Add, subtract, multiply, or divide two values",
		component: ArithCard,
		defaultValue: arithDefault,
	},

	// ── Text ─────────────────────────────────────────────────────────
	concat: {
		kind: "concat",
		label: "Combine text",
		icon: tablerAbc,
		description: "Join several pieces of text into one",
		component: ConcatCard,
		defaultValue: concatDefault,
	},

	// ── Conditional / dispatch ───────────────────────────────────────
	coalesce: {
		kind: "coalesce",
		label: "First available value",
		icon: tablerCopy,
		description: "The first value in the list that isn't blank",
		component: CoalesceCard,
		defaultValue: coalesceDefault,
	},
	if: {
		kind: "if",
		label: "Choose by condition",
		icon: tablerGitMerge,
		description: "One value when a condition holds, another when it doesn't",
		component: IfCard,
		defaultValue: ifDefault,
	},
	switch: {
		kind: "switch",
		label: "Choose by matching",
		icon: tablerSwitch,
		description: "Use a different value for each match",
		component: SwitchCard,
		defaultValue: switchDefault,
	},

	// ── Aggregation ──────────────────────────────────────────────────
	count: {
		kind: "count",
		label: "Count related cases",
		icon: tablerListSearch,
		description: "How many connected cases match a condition",
		component: CountCard,
		defaultValue: countDefault,
	},

	// ── Project data lookup ──────────────────────────────────────────
	"table-lookup": {
		kind: "table-lookup",
		label: "Look up a table value",
		icon: tablerListSearch,
		description: "Use a column from the first matching Project data row",
		component: TableLookupCard,
		defaultValue: tableLookupDefault,
	},

	// ── Date formatting ──────────────────────────────────────────────
	"format-date": {
		kind: "format-date",
		label: "Write a date as text",
		icon: tablerArrowsShuffle,
		description: "Write a date as text in a format you choose",
		component: FormatDateCard,
		defaultValue: formatDateDefault,
	},
};

/**
 * Convenience array: every schema in declaration order, used by the
 * kind-picker UI to render the menu.
 */
export const expressionCardSchemaList: readonly ExpressionCardSchema<CardValueKind>[] =
	Object.values(
		expressionCardSchemas,
	) as readonly ExpressionCardSchema<CardValueKind>[];

/** Contextual vocabulary boundary for the three submission-local leaves,
 * table lookup, "Where you are now", "Case list search text" and the list of
 * values. Every other registered kind ("Negative of" among them) is
 * authorable everywhere its type and execution target admit it. */
export function isAuthorableExpressionKind(
	kind: CardValueKind,
	ctx?: Pick<
		ExpressionEditContext,
		"operationScope" | "ownerValues" | "lookupTables" | "tableScope"
	> &
		Partial<Pick<ExpressionEditContext, "expressionContext">> & {
			/** The gate's verdict on a function call standing where the menu
			 *  edits, and whether that place is inside a row query the slot
			 *  does not read itself (`functionOffers.ts::insideRowQuery`). */
			readonly admitCall?: (candidate: Expression) => boolean;
			readonly insideRowQuery?: boolean;
		},
): boolean {
	// A list of values is offered where the slot's profile is CommCare's
	// server search's alone (`profiles.ts::serverOnlySearchSlot`), today an
	// advanced Search field's condition; the gate's own placement rule
	// disables it beside a verb other than "is" and "isn't".
	if (kind === "value-list")
		return (
			ctx?.expressionContext !== undefined &&
			serverOnlySearchSlot(ctx.expressionContext.profile)
		);
	// A function is offered where the place offers one
	// (`functionOffers.ts::offeredCalls`). Inside a row query the slot does
	// not read itself, the gate's verdict on each function's seed decides.
	if (kind === "call")
		return (
			ctx?.expressionContext !== undefined &&
			offeredCalls(
				ctx.expressionContext,
				ctx.admitCall ?? admitsCallAt(ctx.expressionContext),
				{ nested: ctx.insideRowQuery === true },
			).length > 0
		);
	if (kind === "detail-language")
		return ctx?.expressionContext?.profile.detailLanguage === true;
	if (kind === "case-text")
		return Boolean(ctx?.expressionContext?.caseTexts?.length);
	// The worker's location has a handler only in a case list's calculated column.
	if (kind === "here")
		return (
			ctx?.expressionContext !== undefined &&
			held(hereCell(ctx.expressionContext.slot.slot))
		);
	// A case list's search text reaches a form's questions and Connect
	// settings after exactly one case list
	// (`typeChecker.ts::caseListSearchTextReachable`). A declared platform
	// that lacks it leaves the choice offered, disabled by the rule
	// admission with that platform's picker line.
	if (kind === "case-list-lookup-count")
		return ctx?.expressionContext?.caseListLookupCountSource !== undefined;
	if (kind === "case-list-search-text")
		return (
			ctx?.expressionContext !== undefined &&
			caseListSearchTextReachable(ctx.expressionContext)
		);
	if (kind === "id-of") {
		return (ctx?.operationScope?.creates.length ?? 0) > 0;
	}
	// Related cases are counted from the form's case, so a case change of a
	// form that opens with none has nothing to count from
	// (`rules/caseOperations.ts`, `CASE_OPERATION_SESSION_UNAVAILABLE`).
	if (
		kind === "count" &&
		ctx?.expressionContext?.profile.scope === "submission" &&
		editorAxesOf(ctx.expressionContext).caseDataScope === "global"
	)
		return false;
	// The submitting worker is a case change's owner or the worker it
	// records (`profiles.ts::SlotProfile.actingUser`); "No owner" is an owner
	// alone.
	if (kind === "acting-user")
		return (
			ctx?.ownerValues === true ||
			ctx?.expressionContext?.profile.actingUser === true
		);
	if (kind === "unowned") return ctx?.ownerValues === true;
	if (kind === "table-lookup") {
		return (
			ctx?.tableScope === undefined &&
			(ctx?.lookupTables ?? []).some(
				(table) => editorLookupReads(table).length > 0,
			)
		);
	}
	return true;
}
