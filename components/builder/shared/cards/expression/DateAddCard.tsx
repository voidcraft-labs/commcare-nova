// components/builder/shared/cards/expression/DateAddCard.tsx
//
// Renders the `date-add` Expression: `date + (interval ×
// quantity)`. Three slots:
//
//   - `date`: `Expression` resolving to a date or datetime.
//     Recursive `ExpressionPicker` so authors can compose `today() +
//     7 days`, `prop(...) - 1 month`, etc.
//   - `interval`: closed enum (`seconds` / `minutes` / `hours` /
//     `days` / `weeks` / `months` / `years`). Plain dropdown.
//   - `quantity`: `Expression` resolving to a numeric type.
//     Recursive `ExpressionPicker` keyed to `int` / `decimal`.
//
// Type-checker rules (per `checkExpression`'s `case "date-add"`):
//   - `date` must be `date` or `datetime`. The result type follows
//     the operand: `date + days = date`, `datetime + hours = datetime`.
//   - `quantity` must be `int` or `decimal`. The error path is
//     `[..., "quantity"]`; the editor's slot-side `useEditorErrorsAt`
//     captures it inline.

"use client";

import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import type { ExpressionOfKind } from "@/lib/domain/expression";
import {
	ANY_CONSTRAINT,
	DATE_ADD_INTERVALS,
	type DateAddInterval,
	dateAdd,
	dateAddOperandConstraint,
	type Expression,
	literal,
	numericConstraint,
	type SlotConstraint,
	term,
	today,
} from "@/lib/domain/expression";
import { usePredicateEditContext } from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { appendSlot, type EditorPath } from "../../path";
import { InlineError } from "../../primitives/CardShell";
import { ExpressionPicker } from "../../primitives/ExpressionPicker";

/** The quantity is always numeric. The date operand's exact temporal type
 * follows the parent result slot and is derived inside the component. */
const QUANTITY_CONSTRAINT = numericConstraint();

const INTERVAL_LABELS: Record<DateAddInterval, string> = {
	seconds: "Seconds",
	minutes: "Minutes",
	hours: "Hours",
	days: "Days",
	weeks: "Weeks",
	months: "Months",
	years: "Years",
};

/** Default `date-add` value: `today() + 7 days`. The seven-day
 *  default is the most authored shape (relative-date filters); the
 *  type checker validates both operands so the default lands clean. */
export function dateAddDefault(
	_ctx: ExpressionEditContext,
): ExpressionOfKind<"date-add"> {
	return dateAdd(today(), "days", term(literal(7)));
}

interface DateAddCardProps {
	readonly value: ExpressionOfKind<"date-add">;
	readonly onChange: (next: Expression) => void;
	readonly path: EditorPath;
	/** `date-add` returns the exact type of its date operand, so the parent
	 *  result constraint must narrow that operand to date or datetime. */
	readonly constraint?: SlotConstraint;
}

export function DateAddCard({
	value,
	onChange,
	path,
	constraint = ANY_CONSTRAINT,
}: DateAddCardProps) {
	const ctx = usePredicateEditContext();
	// Per-slot errors render via each `ExpressionPicker` shell's
	// `CardShell` footer at the matching slot path. The type checker
	// emits at `[..., "date"]` and `[..., "quantity"]`; the picker
	// mounted at each slot looks up the same path.

	const setDate = (next: Expression) => {
		onChange({ ...value, date: next });
	};

	const setInterval = (next: DateAddInterval | Expression) => {
		onChange({ ...value, interval: next });
	};

	const setQuantity = (next: Expression) => {
		onChange({ ...value, quantity: next });
	};
	const parentDateConstraint = dateAddOperandConstraint(constraint);
	const parentAcceptsDate =
		parentDateConstraint.accepts === "any" ||
		parentDateConstraint.accepts.has("date");
	const dateConstraint =
		ctx.evaluationTarget === "case-search"
			? parentDateConstraint
			: {
					accepts: new Set(parentAcceptsDate ? (["date"] as const) : []),
				};
	const admissionFor = (interval: DateAddInterval | Expression) =>
		ctx.admitExpressionChange?.(path, { ...value, interval }) ?? {
			admitted: true as const,
		};
	const onSearch = ctx.evaluationTarget === "case-search";
	const calculated = typeof value.interval !== "string";
	const mode = typeof value.interval === "string" ? value.interval : "days";
	const calcAdmission = onSearch
		? admissionFor(term(literal(mode)))
		: undefined;
	const currentAdmission = admissionFor(value.interval);
	const runtimeErrors =
		currentAdmission.admitted ||
		(!currentAdmission.reason.startsWith("Date and time") &&
			!currentAdmission.reason.startsWith("Month and year"))
			? []
			: [currentAdmission.reason];

	return (
		<div className="space-y-3">
			<div>
				<div className="mb-1.5 text-[13px] font-medium text-nova-text-secondary">
					Starting date
				</div>
				<ExpressionPicker
					value={value.date}
					onChange={setDate}
					path={appendSlot(path, "date")}
					constraint={dateConstraint}
					variant="nested"
				/>
			</div>

			<div>
				<div className="mb-1.5 text-[13px] font-medium text-nova-text-secondary">
					Change by
				</div>
				<div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
					<ExpressionPicker
						value={value.quantity}
						onChange={setQuantity}
						path={appendSlot(path, "quantity")}
						constraint={QUANTITY_CONSTRAINT}
						variant="nested"
					/>
					<IntervalMenu
						interval={
							typeof value.interval === "string" ? value.interval : undefined
						}
						setInterval={setInterval}
						admissionFor={admissionFor}
						canCalculate={
							onSearch && (calculated || calcAdmission?.admitted === true)
						}
						setCalculated={() => setInterval(term(literal(mode)))}
					/>
				</div>
				{typeof value.interval !== "string" ? (
					<div className="mt-2">
						<div className="mb-1.5 text-[13px] font-medium text-nova-text-secondary">
							Calculated interval
						</div>
						<ExpressionPicker
							value={value.interval}
							onChange={setInterval}
							path={appendSlot(path, "interval")}
							constraint={INTERVAL_CONSTRAINT}
							variant="nested"
						/>
					</div>
				) : null}
				<InlineError errors={runtimeErrors} />
			</div>
		</div>
	);
}

const INTERVAL_CONSTRAINT: SlotConstraint = {
	accepts: new Set(["text", "single_select"]),
};

interface IntervalMenuProps {
	readonly interval?: DateAddInterval;
	readonly canCalculate: boolean;
	readonly setCalculated: () => void;
	readonly setInterval: (interval: DateAddInterval) => void;
	readonly admissionFor: (
		interval: DateAddInterval,
	) =>
		| { readonly admitted: true }
		| { readonly admitted: false; readonly reason: string };
}

function IntervalMenu({
	interval,
	setInterval,
	admissionFor,
	canCalculate,
	setCalculated,
}: IntervalMenuProps) {
	const currentAdmission =
		interval === undefined ? undefined : admissionFor(interval);
	const label =
		interval === undefined ? "Calculated" : INTERVAL_LABELS[interval];
	return (
		<Select
			value={interval ?? "calculated"}
			onValueChange={(next) => {
				if (next === "calculated" && interval !== undefined) setCalculated();
				if (
					next === "seconds" ||
					next === "minutes" ||
					next === "hours" ||
					next === "days" ||
					next === "weeks" ||
					next === "months" ||
					next === "years"
				) {
					setInterval(next);
				}
			}}
		>
			<SelectTrigger
				aria-label={`Interval ${label}`}
				aria-invalid={currentAdmission?.admitted === false}
				className="h-11 border-white/[0.06] bg-nova-deep/50 px-3 text-sm text-nova-violet-bright not-disabled:hover:border-nova-violet/30 dark:bg-nova-deep/50 dark:not-disabled:hover:bg-nova-deep/50"
			>
				<SelectValue>{label}</SelectValue>
			</SelectTrigger>
			<SelectContent align="end">
				{canCalculate ? (
					<SelectItem value="calculated">Calculated</SelectItem>
				) : null}
				{DATE_ADD_INTERVALS.map((nextInterval) => {
					const admission = admissionFor(nextInterval);
					return (
						<SelectItem
							key={nextInterval}
							value={nextInterval}
							disabled={!admission.admitted}
							wrap
						>
							<span className="min-w-0">
								<span className="block">{INTERVAL_LABELS[nextInterval]}</span>
								{!admission.admitted ? (
									<span className="block text-xs font-normal text-nova-text-muted">
										{admission.reason}
									</span>
								) : null}
							</span>
						</SelectItem>
					);
				})}
			</SelectContent>
		</Select>
	);
}
