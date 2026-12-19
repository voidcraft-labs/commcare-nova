// components/builder/shared/primitives/ExpressionPicker.tsx
//
// Recursive dispatch shell for a single Expression node, the
// Expression-side analogue of `cards/ChildPredicateEditor.tsx`.
// Looks up the schema entry for `value.kind`, delegates rendering to
// the matched card, and frames the card with a kind-replacing menu
// so authors can swap an expression's discriminator without
// re-creating the surrounding structure.
//
// The shell is the recursive entry point used by every Expression
// card that holds a nested value slot (`arith.left` / `right`,
// `date-add.date` / `quantity`, `concat.parts[i]`, `coalesce.values[i]`,
// `if.then` / `else`, `switch.on` / `cases[i].then` / `fallback`,
// `count.where` is a Expression slot: that uses ChildPredicateEditor).
// The Expression-side cards (ComparisonCard.right, BetweenCard's bound
// editors, MatchCard's value, WithinDistanceCard's center) ALSO mount
// this shell at their value slots; both editors share one type-check
// context via the `usePredicateEditContext` provider, so the shell
// works identically in either tree.
//
// Valid by construction: the shell takes a `SlotConstraint` naming the
// types the slot may hold (computed by the parent card from its
// subject's resolved type) and offers ONLY the kinds whose result can
// satisfy it: every inadmissible kind is disabled WITH A REASON, never
// dimmed-but-clickable. A `termOnly` slot offers no computed kinds at
// all. The constraint flows down to `TermCard`, which gates its value
// sources the same way, so no sequence of picker choices can author a
// type the checker would reject.
//
// Structure preservation is explicit: every current Expression
// kind has a card, and the kind-replace menu carries compatible
// operands (the unary coercions and ordered value lists) so an
// intentional kind swap does not drop authored content.
//
// Term values (a typed value, a property, a search field: the
// overwhelmingly common case) render UNBOXED: no card shell, no slot
// title, because inside a condition sentence the value is just the
// object of the verb. The computed kinds (math, if–then, today, …)
// fold into the term's own source dropdown as a "Calculated" group:
// one menu answers "what is this value?". Calculated kinds, once
// picked, render as titled container cards (their structure isn't
// expressible inline).

"use client";

import { Icon } from "@iconify/react/offline";
import tablerChevronDown from "@iconify-icons/tabler/chevron-down";
import { useCallback, useRef, useState } from "react";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/shadcn/alert-dialog";
import { Button } from "@/components/shadcn/button";
import {
	DropdownMenu,
	DropdownMenuItem,
	DropdownMenuPopup,
	DropdownMenuPortal,
	DropdownMenuPositioner,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import { effectiveDataType } from "@/lib/domain";
import type { ExpressionOfKind } from "@/lib/domain/expression";
import {
	ANY_CONSTRAINT,
	acceptsType,
	admitsValueExpressionKind,
	coalesce,
	dateAddOperandConstraint,
	type Expression,
	formField,
	ifExpr,
	input,
	insideRowQuery,
	isConditionArm,
	literal,
	now,
	prop,
	type SlotConstraint,
	sessionContext,
	switchCase,
	switchExpr,
	tableColumn,
	term,
	valueList,
} from "@/lib/domain/expression";
import { readChosenCaseProperty } from "@/lib/domain/expression/chosenCase";
import { isSearchPromptConstraint } from "@/lib/domain/expression/profiles";
import { platformPickerLine } from "@/lib/domain/platforms";
import { PredicateFocusBoundary } from "../cards/ChildPredicateEditor";
import {
	hasCountableRelation,
	relatedSearchCount,
	searchDeviceCountAvailable,
} from "../cards/expression/CountCard";
import { functionCallDefault } from "../cards/expression/FunctionCallCard";
import { tableLookupDefault } from "../cards/expression/TableLookupCard";
import {
	TermCard,
	termHasMeaningfulContent,
} from "../cards/expression/TermCard";
import { reseedValueForConstraint } from "../cards/reseed";
import type { StaticSelectSubject } from "../choiceValueModel";
import {
	type ExpressionChangeAdmission,
	editorExpressionContext,
	useEditorErrorsAt,
	useEditorErrorsBelow,
	useExpressionFocusTarget,
	usePredicateEditContext,
	WithExpressionContext,
} from "../editorContext";
import {
	type CardValueKind,
	type ExpressionCardSchema,
	type ExpressionEditContext,
	expressionCardSchemaList,
	expressionCardSchemas,
	isAuthorableExpressionKind,
	isCardValue,
} from "../expressionEditorSchemas";
import { planPreservedExpressionReplacement } from "../expressionReplacement";
import { editorLookupReads } from "../lookupTablePresentation";
import type { EditorPath } from "../path";
import {
	expressionFocusDescription,
	expressionFocusTitle,
	pathsEqual,
	RuleFocusSummary,
	useRuleFocusContext,
} from "../RuleFocusContext";
import type { ReorderKeyboardKey } from "../useReorderableList";
import { CardShell, InlineError, PredicateRowShell } from "./CardShell";

interface ExpressionPickerProps {
	readonly value: Expression;
	readonly onChange: (next: Expression) => void;
	readonly path: EditorPath;
	/**
	 * The type constraint on this slot: the kinds whose result can
	 * satisfy it are offered; every other kind is disabled with a
	 * reason. Defaults to `ANY_CONSTRAINT` (no narrowing). The parent
	 * card computes it from its subject's resolved type
	 * (`comparisonObjectConstraint(kind, useResolvedType(left))`, etc.); a
	 * `termOnly` constraint suppresses the computed kinds entirely.
	 */
	readonly constraint?: SlotConstraint;
	/** The semantic role this expression plays. Subject slots keep the
	 *  common property source primary and phrase its source menu as
	 *  "A property"; ordinary value slots use "Another property". */
	readonly presentation?: "value" | "subject";
	/**
	 * Optional remove handler: when provided, the card surfaces a
	 * "Delete" item in its kebab menu. List-shaped containers
	 * (`concat.parts` / `coalesce.values` / `switch.cases`) thread
	 * one through; single-slot operands and the top-level editor
	 * pass undefined.
	 */
	readonly onRemove?: () => void;
	/** The remove action's accessible name, when a list names each row
	 *  ("Remove value 2"); "Remove value" otherwise. */
	readonly removeLabel?: string;
	/**
	 * Display variant: `"normal"` (default) renders the standard
	 * glass surface; `"nested"` shifts the violet accent up for
	 * cards inside a parent group's list.
	 */
	readonly variant?: "normal" | "nested";
	/**
	 * Optional ref-callback the parent installs on the card shell's
	 * grip handle for native drag binding. When undefined, the grip
	 * does not render.
	 */
	readonly dragHandleRef?: (el: HTMLElement | null) => void;
	/** Keyboard alternative to drag supplied by list-shaped owners. */
	readonly onMove?: (key: ReorderKeyboardKey) => void;
	readonly reorderLabel?: string;
	/** The owner's verdict for replacing this whole value, judged as the
	 * owner would rebuild its expression. Passed to the value's source menu. */
	readonly admitReplacement?: (next: Expression) => ExpressionChangeAdmission;
	/** The select question this value is compared with, when its choices are
	 * written in the form: the value's source menu then offers "A choice of
	 * this question". */
	readonly choiceSubject?: StaticSelectSubject;
}

function termSourceLabel(value: ExpressionOfKind<"term">) {
	switch (value.term.kind) {
		case "prop":
			return "property";
		case "input":
			return "search answer";
		case "session-context":
			return "app information";
		case "session-user":
		case "session-user-property":
			return "user information";
		case "field":
			return "form answer";
		case "literal":
			return "value";
		case "session-datum":
			return "chosen case";
		case "case-row-type":
			return "case type";
		case "choice":
			return "choice";
		default:
			return "saved information";
	}
}

/**
 * Render one Expression as a card. Looks up the registry entry
 * by `value.kind` and dispatches to the matching card component;
 * routes operator-level errors (path === self) to the shell's error
 * footer; passes a kind-replacing menu in the kebab.
 */
export function ExpressionPicker(props: ExpressionPickerProps) {
	// A displayed yes or no can itself be a comparison or another rule.
	// Reuse its condition controls, whose operands have their own constraints.
	if (props.constraint?.columnOutput && isConditionArm(props.value))
		return <PredicateFocusBoundary {...props} constraint={ANY_CONSTRAINT} />;
	// A property of the case chosen in a menu is a keyed casedb read, edited
	// in the value's own source menu beside the case itself.
	const chosenRead = readChosenCaseProperty(props.value);
	if (chosenRead !== undefined) {
		return (
			<WithExpressionContext path={props.path}>
				<ExpressionPickerBody
					{...props}
					value={term(chosenRead.datum)}
					chosenProperty={chosenRead.property}
				/>
			</WithExpressionContext>
		);
	}
	if (!isCardValue(props.value)) {
		// Held reads (casedb, table rows, places) that came with an imported
		// app: kept and emitted as they are, authored by no menu.
		return <PreservedExpression />;
	}
	return (
		<WithExpressionContext path={props.path}>
			<ExpressionPickerBody {...props} value={props.value} />
		</WithExpressionContext>
	);
}

/** The kind menus' context with the gate's verdict on a function standing
 * where the menu edits (`isAuthorableExpressionKind("call", …)`). */
function functionMenuContext(
	ctx: ReturnType<typeof usePredicateEditContext>,
	path: EditorPath,
	admitReplacement:
		| ((next: Expression) => ExpressionChangeAdmission)
		| undefined,
) {
	return {
		...ctx,
		admitCall: (candidate: Expression) =>
			(
				admitReplacement?.(candidate) ??
				ctx.admitExpressionChange?.(path, candidate)
			)?.admitted ?? true,
		insideRowQuery: insideRowQuery(
			ctx.expressionContext,
			ctx.rootExpressionContext,
		),
	};
}

function PreservedExpression() {
	return (
		<div role="status" className="text-[13px] text-nova-text-muted">
			This value came with the app and is kept as it is.
		</div>
	);
}

function ExpressionPickerBody({
	value,
	onChange,
	path,
	constraint = ANY_CONSTRAINT,
	presentation = "value",
	onRemove,
	removeLabel = "Remove value",
	variant = "normal",
	dragHandleRef,
	onMove,
	reorderLabel,
	admitReplacement,
	chosenProperty,
	choiceSubject,
}: ExpressionPickerProps & {
	readonly value: ExpressionOfKind<CardValueKind>;
	readonly chosenProperty?: string;
}) {
	const operatorErrors = useEditorErrorsAt(path);
	const descendantErrors = useEditorErrorsBelow(path);
	const focus = useRuleFocusContext();
	const ctx = usePredicateEditContext();
	const termRootRef = useRef<HTMLDivElement>(null);
	const replacementFocusFallbackRef = useRef<HTMLElement | null>(null);
	const { resolve: resolveExpressionFocusTarget, focusAfterReplacement } =
		useExpressionFocusTarget(path);
	const [pendingTermReplacement, setPendingTermReplacement] = useState<{
		readonly source: ExpressionOfKind<"term">;
		readonly target: ExpressionCardSchema<CardValueKind>;
	} | null>(null);
	const schema = expressionCardSchemas[value.kind];
	const Component = schema.component as React.ComponentType<{
		value: Expression;
		onChange: (next: Expression) => void;
		admitReplacement?: ExpressionPickerProps["admitReplacement"];
		path: EditorPath;
		constraint?: SlotConstraint;
	}>;

	// A calculated child becomes a compact semantic row while its parent is in
	// focus. Opening that row promotes the exact subtree into this same
	// full-width editor. Term values stay inline because they are the readable
	// nouns in a condition sentence, not nested structures.
	if (
		focus !== null &&
		value.kind !== "term" &&
		!pathsEqual(path, focus.activePath)
	) {
		return (
			<PredicateRowShell
				variant={variant}
				onRemove={onRemove}
				dragHandleRef={dragHandleRef}
				onMove={onMove}
				reorderLabel={reorderLabel}
				errors={operatorErrors}
			>
				<RuleFocusSummary
					path={path}
					icon={schema.icon}
					title={expressionFocusTitle(value)}
					description={expressionFocusDescription(value)}
					hasErrors={operatorErrors.length > 0 || descendantErrors.length > 0}
				/>
			</PredicateRowShell>
		);
	}

	// Term values render unboxed: see the file header. The computed
	// kinds ride the term's source menu as injected items, each gated
	// by whether its result type can satisfy the slot's constraint; a
	// `termOnly` slot offers no computed kinds at all. Inside a
	// reorderable list (concat parts, coalesce values) the row shell
	// still wraps the term so the grab rail and Delete stay; a plain
	// value slot renders the bare controls.
	if (value.kind === "term") {
		const editCtx: ExpressionEditContext = {
			expressionContext: ctx.expressionContext,
			caseTypes: ctx.caseTypes,
			currentCaseType: ctx.currentCaseType,
			knownInputs: ctx.knownInputs,
			userProperties: ctx.userProperties,
			formFields: ctx.formFields,
			lookupTables: ctx.lookupTables,
			tableScope: ctx.tableScope,
			operationScope: ctx.operationScope,
			ownerValues: ctx.ownerValues,
			evaluationTarget: ctx.evaluationTarget,
			insideRowQuery: insideRowQuery(
				ctx.expressionContext,
				ctx.rootExpressionContext,
			),
		};
		const typeCtx = editorExpressionContext(ctx);
		const menuCtx = functionMenuContext(ctx, path, admitReplacement);
		const pendingTermSourceLabel = termSourceLabel(
			pendingTermReplacement?.source ?? value,
		);
		const computedItems = constraint.termOnly
			? undefined
			: expressionCardSchemaList
					.filter(
						(schema) =>
							schema.kind !== "term" &&
							isAuthorableExpressionKind(schema.kind, menuCtx),
					)
					.map((s) => {
						const copy = expressionChoiceCopy(s, editCtx);
						const typeAdmission = admitsValueExpressionKind(s.kind, constraint);
						const contextAdmission = expressionSeedContextAdmission(
							s.kind,
							editCtx,
							constraint,
						);
						const preserved = planPreservedExpressionReplacement(
							value,
							s.kind,
							typeCtx,
						);
						const candidate =
							typeAdmission.admitted && contextAdmission.admitted
								? (preserved ??
									defaultExpressionForSlot(
										s,
										editCtx,
										constraint,
										presentation,
										(next) =>
											admitReplacement?.(next) ??
											ctx.admitExpressionChange?.(path, next),
									))
								: undefined;
						const ruleAdmission =
							candidate === undefined
								? undefined
								: (admitReplacement?.(candidate) ??
									ctx.admitExpressionChange?.(path, candidate));
						const admitted =
							typeAdmission.admitted &&
							contextAdmission.admitted &&
							(ruleAdmission?.admitted ?? true);
						const reason = !contextAdmission.admitted
							? contextAdmission.reason
							: ruleAdmission?.admitted === false
								? ruleAdmission.platform !== undefined
									? platformPickerLine(ruleAdmission.platform)
									: ruleAdmission.reason
								: typeAdmission.reason;
						return (
							<DropdownMenuItem
								key={s.kind}
								disabled={!admitted}
								onClick={() => {
									if (preserved !== null) {
										onChange(preserved);
										return;
									}
									if (!termHasMeaningfulContent(value.term)) {
										onChange(
											defaultExpressionForSlot(
												s,
												editCtx,
												constraint,
												presentation,
												(next) =>
													admitReplacement?.(next) ??
													ctx.admitExpressionChange?.(path, next),
											),
										);
										return;
									}
									replacementFocusFallbackRef.current =
										termRootRef.current
											?.closest<HTMLElement>("[data-workbench-focus-id]")
											?.querySelector<HTMLElement>(
												"[data-workbench-active-heading]",
											) ?? null;
									setPendingTermReplacement({ source: value, target: s });
								}}
							>
								<Icon
									icon={s.icon}
									width="14"
									height="14"
									className="text-nova-text-muted"
								/>
								<span className="flex-1 text-left min-w-0">
									<div className="break-words">{copy.label}</div>
									<div className="break-words text-xs text-nova-text-muted">
										{admitted ? copy.description : reason}
									</div>
								</span>
							</DropdownMenuItem>
						);
					});
		const termBody = (
			<div ref={termRootRef} className="space-y-1">
				<TermCard
					value={value}
					onChange={onChange}
					path={path}
					constraint={constraint}
					sourceContext={presentation}
					computedItems={computedItems}
					chosenProperty={chosenProperty}
					admitReplacement={admitReplacement}
					choiceSubject={choiceSubject}
				/>
				<InlineError errors={[...operatorErrors]} />
				<AlertDialog
					open={pendingTermReplacement !== null}
					onOpenChange={(open) => {
						if (open) return;
						setPendingTermReplacement(null);
					}}
				>
					<AlertDialogContent
						finalFocus={() =>
							resolveExpressionFocusTarget() ??
							replacementFocusFallbackRef.current
						}
						className="text-left"
					>
						<AlertDialogHeader>
							<AlertDialogTitle className="font-display tracking-tighter">
								Use “
								{pendingTermReplacement === null
									? "a calculated value"
									: expressionChoiceCopy(pendingTermReplacement.target, editCtx)
											.label}
								” instead?
							</AlertDialogTitle>
							<AlertDialogDescription className="text-left">
								This replaces the saved {pendingTermSourceLabel} and removes its
								current settings. Saved case data won't change. You can undo
								this change.
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>Cancel</AlertDialogCancel>
							<AlertDialogAction
								variant="destructive"
								onClick={() => {
									const pending = pendingTermReplacement;
									setPendingTermReplacement(null);
									if (pending === null || pending.source !== value) return;
									onChange(
										defaultExpressionForSlot(
											pending.target,
											editCtx,
											constraint,
											presentation,
											(next) =>
												admitReplacement?.(next) ??
												ctx.admitExpressionChange?.(path, next),
										),
									);
									focusAfterReplacement(replacementFocusFallbackRef.current);
								}}
							>
								Replace
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			</div>
		);
		if (dragHandleRef !== undefined || onRemove !== undefined) {
			return (
				<PredicateRowShell
					variant={variant}
					dragHandleRef={dragHandleRef}
					onMove={onMove}
					reorderLabel={reorderLabel}
					onRemove={onRemove}
					removeLabel={removeLabel}
				>
					{termBody}
				</PredicateRowShell>
			);
		}
		return termBody;
	}

	return (
		<CardShell
			icon={schema.icon}
			label={expressionChoiceCopy(schema, ctx).label}
			variant={variant}
			onRemove={onRemove}
			removeLabel={removeLabel}
			dragHandleRef={dragHandleRef}
			onMove={onMove}
			reorderLabel={reorderLabel}
			errors={operatorErrors}
			kindAccent={
				<KindReplaceMenu
					admitReplacement={admitReplacement}
					currentValue={value}
					onChange={onChange}
					path={path}
					constraint={constraint}
					presentation={presentation}
				/>
			}
		>
			<Component
				value={value}
				onChange={onChange}
				admitReplacement={admitReplacement}
				path={path}
				constraint={constraint}
			/>
		</CardShell>
	);
}

function expressionChoiceCopy(
	schema: Pick<
		ExpressionCardSchema<CardValueKind>,
		"kind" | "label" | "description"
	>,
	context: Pick<ExpressionEditContext, "expressionContext">,
) {
	if (
		schema.kind === "count" &&
		isSearchPromptConstraint(context.expressionContext.slot.slot)
	) {
		return {
			label: "Count answers or cases",
			description:
				"Whether a Search field has an answer or how many cases match on this device",
		};
	}
	if (
		schema.kind === "count" &&
		context.expressionContext.slot.slot === "search_button_display_condition"
	) {
		return {
			label: "Count cases on this device",
			description: "How many of the worker’s available cases match a condition",
		};
	}
	if (
		schema.kind === "count" &&
		searchDeviceCountAvailable(context.expressionContext)
	) {
		return {
			label: "Count rows on this device",
			description:
				"How many of the worker’s cases, lookup rows, or places match a condition",
		};
	}

	return schema;
}

interface KindReplaceMenuProps {
	readonly admitReplacement?: (next: Expression) => ExpressionChangeAdmission;
	readonly currentValue: ExpressionOfKind<CardValueKind>;
	readonly onChange: (next: Expression) => void;
	readonly path: EditorPath;
	readonly constraint: SlotConstraint;
	readonly presentation: "value" | "subject";
}

/** Pick a working Term seed for this slot. Expression subjects prefer a
 * property so the common condition remains compact and meaningful; typed
 * slots fall back through a matching search input, session information,
 * then a checker-compatible literal. */
function termSeedForSlot(
	ctx: ExpressionEditContext,
	constraint: SlotConstraint,
	presentation: "value" | "subject",
): Expression {
	// A `nonEmpty` slot DECLARES that an empty string is invalid in it:
	// a case name, a rename, an explicit owner, all of which CommCare
	// refuses blank. Seeding `literal("")` there offers a choice the
	// commit gate refuses the instant it is picked, so seed something
	// non-blank by construction instead.
	//
	// Deliberately not the property-first cascade below: a case read is
	// refused outright in a `global` slot (an operation on a form whose
	// module selects no case), and this seed has no way to see that
	// scope. A form answer and a session value are in scope wherever the
	// surface offered them at all.
	if (constraint.nonEmpty === true) {
		const answer = ctx.formFields?.find(
			(candidate) =>
				constraint.accepts === "any" ||
				acceptsType(constraint, candidate.dataType ?? "text"),
		);
		if (answer !== undefined) return term(formField(answer.uuid));

		if (constraint.accepts === "any" || acceptsType(constraint, "text")) {
			return term(sessionContext("userid"));
		}
	}

	if (presentation === "subject") {
		const tableColumnDecl = editorLookupReads(ctx.tableScope).find(
			(candidate) =>
				constraint.accepts === "any" ||
				acceptsType(constraint, candidate.dataType),
		);
		if (ctx.tableScope !== undefined && tableColumnDecl !== undefined) {
			return term(tableColumn(ctx.tableScope.tableId, tableColumnDecl.id));
		}

		const caseType = ctx.caseTypes.find(
			(candidate) => candidate.name === ctx.currentCaseType,
		);
		const property = caseType?.properties.find(
			(candidate) =>
				constraint.accepts === "any" ||
				acceptsType(constraint, effectiveDataType(candidate)),
		);
		if (property !== undefined) {
			return term(prop(ctx.currentCaseType, property.name));
		}

		const searchInput = ctx.knownInputs.find(
			(candidate) =>
				constraint.accepts === "any" ||
				acceptsType(constraint, candidate.data_type ?? "text"),
		);
		if (searchInput !== undefined) return term(input(searchInput.uuid));

		if (constraint.accepts === "any" || acceptsType(constraint, "text")) {
			return term(sessionContext("userid"));
		}
	}

	return constraint.accepts === "any"
		? term(literal(""))
		: reseedValueForConstraint(term(literal("")), constraint.accepts);
}

function expressionSeedContextAdmission(
	kind: CardValueKind,
	ctx: ExpressionEditContext,
	constraint: SlotConstraint,
):
	| { readonly admitted: true }
	| { readonly admitted: false; readonly reason: string } {
	if (kind === "count" && !hasCountableRelation(ctx)) {
		return {
			admitted: false,
			reason: "Add a parent or child case type before counting related cases",
		};
	}
	if (
		kind === "table-lookup" &&
		!(ctx.lookupTables ?? []).some((table) =>
			editorLookupReads(table).some(
				(column) =>
					constraint.accepts === "any" ||
					acceptsType(constraint, column.dataType),
			),
		)
	) {
		return {
			admitted: false,
			reason: "Add a Project data column that fits this value first",
		};
	}
	return { admitted: true };
}

/** Registry defaults are intentionally context-only. Depend-on-input kinds
 * (`term`, `if`, `switch`) need their result-bearing leaves reseeded for a
 * typed slot at selection time; otherwise choosing a calculated numeric
 * subject could transiently author a text expression.
 *
 * Exported so an invariant test can drive the EXACT value a kind menu
 * would commit, rather than the registry default the menu never uses on
 * its own. */
export function defaultExpressionForSlot<K extends CardValueKind>(
	schema: ExpressionCardSchema<K>,
	ctx: ExpressionEditContext,
	constraint: SlotConstraint,
	presentation: "value" | "subject",
	admit?: (value: Expression) => ExpressionChangeAdmission | undefined,
): Expression {
	if (schema.kind === "term") {
		return termSeedForSlot(ctx, constraint, presentation);
	}
	if (schema.kind === "table-lookup") {
		return tableLookupDefault(ctx, constraint);
	}
	if (schema.kind === "call") {
		const seed = functionCallDefault(
			ctx,
			constraint,
			(candidate) => admit?.(candidate)?.admitted ?? true,
			ctx.insideRowQuery === true,
		);
		if (seed !== undefined) return seed;
	}

	// Widen the generic registry return to the discriminated union so the
	// kind checks below narrow the corresponding AST arm normally.
	const seed: Expression = schema.defaultValue(ctx);
	if (
		seed.kind === "count" &&
		searchDeviceCountAvailable(ctx.expressionContext) &&
		admit?.(seed)?.admitted === false
	) {
		const related = relatedSearchCount(ctx);
		if (related && admit(related)?.admitted === true) return related;
	}

	const branchSeed = () => termSeedForSlot(ctx, constraint, "value");

	if (seed.kind === "if") {
		return ifExpr(seed.cond, branchSeed(), branchSeed());
	}
	if (seed.kind === "switch") {
		const [first, ...rest] = seed.cases;
		return switchExpr(
			seed.on,
			[
				switchCase(first.when, branchSeed()),
				...rest.map((item) => switchCase(item.when, branchSeed())),
			],
			branchSeed(),
		);
	}
	if (seed.kind === "coalesce") {
		// Every value is result-bearing: the coalesce resolves to whichever
		// one is first non-empty, so a typed slot needs each seeded for the
		// slot, exactly as `if`'s branches and `switch`'s cases are. The
		// registry's untyped `null` is not storable anywhere.
		const [first, ...rest] = seed.values.map(() => branchSeed());
		return coalesce(first, ...rest);
	}
	if (seed.kind === "value-list") {
		// Each value is compared with the same case value, so each is seeded
		// for the slot the list stands in.
		const [first, ...rest] = seed.items.map(() => branchSeed());
		return valueList(first, ...rest);
	}
	if (seed.kind === "date-add") {
		const dateConstraint = dateAddOperandConstraint(constraint);
		// The standard seed is `today() + 7 days`. In a datetime-only parent
		// slot, adapt the result-following operand before the AST reaches the
		// commit gate; `date-add` returns exactly its starting value's type.
		if (
			dateConstraint.accepts !== "any" &&
			!dateConstraint.accepts.has("date") &&
			dateConstraint.accepts.has("datetime")
		) {
			return { ...seed, date: now() };
		}
	}
	return seed;
}

/**
 * Replace the current calculated value without hiding data loss. Compatible
 * carriers retain every authored child immediately; incompatible shapes open
 * a consequence-first confirmation and only create a new target default after
 * the author chooses Replace. Cancel leaves the exact source object untouched.
 */
function KindReplaceMenu({
	admitReplacement,
	currentValue,
	onChange,
	path,
	constraint,
	presentation,
}: KindReplaceMenuProps) {
	const triggerRef = useRef<HTMLButtonElement>(null);
	const replacementFocusFallbackRef = useRef<HTMLElement | null>(null);
	const {
		register: registerExpressionFocusTarget,
		resolve,
		focusAfterReplacement,
	} = useExpressionFocusTarget(path);
	const setTriggerRef = useCallback(
		(target: HTMLButtonElement | null) => {
			triggerRef.current = target;
			registerExpressionFocusTarget(target);
		},
		[registerExpressionFocusTarget],
	);
	const [pendingReplacement, setPendingReplacement] = useState<{
		readonly source: ExpressionOfKind<CardValueKind>;
		readonly target: ExpressionCardSchema<CardValueKind>;
	} | null>(null);
	const ctx = usePredicateEditContext();
	const editCtx: ExpressionEditContext = {
		expressionContext: ctx.expressionContext,
		caseTypes: ctx.caseTypes,
		currentCaseType: ctx.currentCaseType,
		knownInputs: ctx.knownInputs,
		userProperties: ctx.userProperties,
		formFields: ctx.formFields,
		lookupTables: ctx.lookupTables,
		tableScope: ctx.tableScope,
		operationScope: ctx.operationScope,
		ownerValues: ctx.ownerValues,
		evaluationTarget: ctx.evaluationTarget,
		insideRowQuery: insideRowQuery(
			ctx.expressionContext,
			ctx.rootExpressionContext,
		),
	};
	const typeCtx = editorExpressionContext(ctx);
	const menuCtx = functionMenuContext(ctx, path, admitReplacement);
	const currentKind = currentValue.kind;
	const pendingSourceLabel =
		pendingReplacement === null
			? "saved value"
			: expressionChoiceCopy(
					expressionCardSchemas[pendingReplacement.source.kind],
					editCtx,
				).label;
	const pendingTargetLabel =
		pendingReplacement === null
			? "new value"
			: expressionChoiceCopy(pendingReplacement.target, editCtx).label;

	const requestReplacement = (schema: ExpressionCardSchema<CardValueKind>) => {
		const preserved = planPreservedExpressionReplacement(
			currentValue,
			schema.kind,
			typeCtx,
		);
		if (preserved !== null) {
			onChange(preserved);
			return;
		}
		replacementFocusFallbackRef.current =
			triggerRef.current
				?.closest<HTMLElement>("[data-workbench-focus-id]")
				?.querySelector<HTMLElement>("[data-workbench-active-heading]") ?? null;
		setPendingReplacement({ source: currentValue, target: schema });
	};

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={setTriggerRef}
					aria-label="Change value type"
					render={<Button type="button" variant="ghost" className="group" />}
				>
					<span>Change</span>
					<Icon
						icon={tablerChevronDown}
						width="14"
						height="14"
						className="shrink-0 transition-transform group-data-[popup-open]:rotate-180"
					/>
				</DropdownMenuTrigger>
				<DropdownMenuPortal>
					<DropdownMenuPositioner
						side="bottom"
						align="end"
						sideOffset={4}
						anchor={triggerRef}
						style={{ minWidth: "18rem", maxHeight: 360 }}
					>
						<DropdownMenuPopup className="max-h-80 min-w-0 overflow-y-auto">
							{expressionCardSchemaList
								.filter(
									(schema) =>
										schema.kind === currentKind ||
										isAuthorableExpressionKind(schema.kind, menuCtx),
								)
								.map((schema) => {
									const copy = expressionChoiceCopy(schema, editCtx);
									const isCurrent = schema.kind === currentKind;
									const typeAdmission = isCurrent
										? { admitted: true, reason: undefined }
										: admitsValueExpressionKind(schema.kind, constraint);
									const contextAdmission = isCurrent
										? { admitted: true as const }
										: expressionSeedContextAdmission(
												schema.kind,
												editCtx,
												constraint,
											);
									const candidate = isCurrent
										? currentValue
										: typeAdmission.admitted && contextAdmission.admitted
											? (planPreservedExpressionReplacement(
													currentValue,
													schema.kind,
													typeCtx,
												) ??
												defaultExpressionForSlot(
													schema,
													editCtx,
													constraint,
													presentation,
													(next) =>
														admitReplacement?.(next) ??
														ctx.admitExpressionChange?.(path, next),
												))
											: undefined;
									const ruleAdmission = isCurrent
										? { admitted: true as const }
										: candidate === undefined
											? undefined
											: (admitReplacement?.(candidate) ??
												ctx.admitExpressionChange?.(path, candidate));
									const admitted =
										typeAdmission.admitted &&
										contextAdmission.admitted &&
										(ruleAdmission?.admitted ?? true);
									const reason = !contextAdmission.admitted
										? contextAdmission.reason
										: ruleAdmission?.admitted === false
											? ruleAdmission.platform !== undefined
												? platformPickerLine(ruleAdmission.platform)
												: ruleAdmission.reason
											: typeAdmission.reason;
									return (
										<DropdownMenuItem
											key={schema.kind}
											onClick={() => requestReplacement(schema)}
											disabled={isCurrent || !admitted}
											className={
												isCurrent
													? "bg-nova-violet/10 text-nova-violet-bright"
													: ""
											}
										>
											<Icon
												icon={schema.icon}
												width="14"
												height="14"
												className={
													isCurrent
														? "text-nova-violet-bright"
														: "text-nova-text-muted"
												}
											/>
											<span className="min-w-0 flex-1 text-left">
												<div className="break-words">{copy.label}</div>
												<div
													className={`break-words text-xs ${
														isCurrent
															? "text-nova-violet-bright"
															: "text-nova-text-muted"
													}`}
												>
													{admitted ? copy.description : reason}
												</div>
											</span>
										</DropdownMenuItem>
									);
								})}
						</DropdownMenuPopup>
					</DropdownMenuPositioner>
				</DropdownMenuPortal>
			</DropdownMenu>

			<AlertDialog
				open={pendingReplacement !== null}
				onOpenChange={(open) => {
					if (open) return;
					setPendingReplacement(null);
				}}
			>
				<AlertDialogContent
					finalFocus={() => resolve() ?? replacementFocusFallbackRef.current}
					className="text-left"
				>
					<AlertDialogHeader>
						<AlertDialogTitle className="font-display tracking-tighter">
							Replace “{pendingSourceLabel}” with “{pendingTargetLabel}”?
						</AlertDialogTitle>
						<AlertDialogDescription className="text-left">
							Its current values and settings will be removed. Saved case data
							won't change. You can undo this change.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								const pending = pendingReplacement;
								setPendingReplacement(null);
								if (pending === null || pending.source !== currentValue) return;
								onChange(
									defaultExpressionForSlot(
										pending.target,
										editCtx,
										constraint,
										presentation,
										(next) =>
											admitReplacement?.(next) ??
											ctx.admitExpressionChange?.(path, next),
									),
								);
								if (pending.target.kind === "term") {
									focusAfterReplacement(replacementFocusFallbackRef.current);
								}
							}}
						>
							Replace
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}
