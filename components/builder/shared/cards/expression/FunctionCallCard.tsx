// components/builder/shared/cards/expression/FunctionCallCard.tsx
//
// Renders the `call` Expression: one CommCare function and its arguments.
// The function menu lists exactly the functions the place offers
// (`functionCallModel.ts::functionMenu`, read from the admission cells), by
// family; each argument is edited by its own picker, typed by the row's
// parameter type, and `cond()`'s tests by the condition editor. The number
// of arguments follows the row: a variadic function grows by its step and
// keeps at least its least arity.
//
// The source row position keeps its own editor (`ChoicePositionCard`),
// which chooses between the candidate and a question's repeat.
//
// Checker paths: each argument's errors land at `[..., "call", "args", i]`,
// where the argument's own picker shows them.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerChevronDown from "@iconify-icons/tabler/chevron-down";
import tablerPlus from "@iconify-icons/tabler/plus";
import { useRef } from "react";
import { Button } from "@/components/shadcn/button";
import {
	DropdownMenu,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuPopup,
	DropdownMenuPortal,
	DropdownMenuPositioner,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import {
	ANY_CONSTRAINT,
	type CallFunction,
	type Expression,
	type ExpressionOfKind,
	functionCallSeed,
	reasonFor,
	type SlotConstraint,
} from "@/lib/domain/expression";
import { platformPickerLine } from "@/lib/domain/platforms";
import {
	type ExpressionChangeAdmission,
	usePredicateEditContext,
} from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { argumentName, FUNCTION_COPY } from "../../functionCallCopy";
import {
	addArgument,
	argumentBounds,
	canAddArgument,
	canRemoveArgument,
	changeFunction,
	editedCallArguments,
	functionFitsConstraint,
	functionIsVolatile,
	functionMenu,
	functionTextArgumentNote,
	removeArgument,
} from "../../functionCallModel";
import type { EditorPath } from "../../path";
import { InlineError } from "../../primitives/CardShell";
import { ExpressionPicker } from "../../primitives/ExpressionPicker";
import { useExpressionEdit } from "../../useExpressionEdit";
import { PredicateFocusBoundary } from "../ChildPredicateEditor";
import { ChoicePositionCard } from "./GeneralValueCards";

interface FunctionCallCardProps {
	readonly value: ExpressionOfKind<"call">;
	readonly onChange: (next: Expression) => void;
	readonly admitReplacement?: (next: Expression) => ExpressionChangeAdmission;
	readonly path: EditorPath;
	readonly constraint?: SlotConstraint;
}

/** The commit gate's verdict on `candidate` standing at `path`. */
function useCallAdmission(path: EditorPath) {
	const ctx = usePredicateEditContext();
	return (candidate: Expression) =>
		ctx.admitExpressionChange?.(path, candidate) ??
		(() => {
			const verdict = expressionEditVerdict(candidate, ctx.expressionContext);
			return verdict.ok
				? { admitted: true as const }
				: {
						admitted: false as const,
						reason: verdict.reason,
						...(verdict.platform !== undefined && {
							platform: verdict.platform,
						}),
					};
		})();
}

/** The first function `ctx` offers that fits `constraint` and the gate
 *  admits, seeded at its least arity; undefined where none does. */
export function functionCallDefault(
	ctx: Pick<ExpressionEditContext, "expressionContext">,
	constraint: SlotConstraint,
	admit: (candidate: Expression) => boolean,
	nested: boolean,
): ExpressionOfKind<"call"> | undefined {
	for (const group of functionMenu(ctx.expressionContext, admit, nested))
		for (const offer of group.offers) {
			if (!functionFitsConstraint(offer.name, constraint)) continue;
			const seed = functionCallSeed(offer.name);
			if (admit(seed)) return seed;
		}
	return undefined;
}

export function FunctionCallCard({
	value,
	onChange,
	admitReplacement,
	path,
	constraint = ANY_CONSTRAINT,
}: FunctionCallCardProps) {
	const ctx = usePredicateEditContext();
	const edit = useExpressionEdit(
		value,
		admitReplacement ?? ((next) => ctx.admitExpressionChange?.(path, next)),
	);
	const changeArguments = (next: Expression) => {
		if (edit.allows(next)) onChange(next);
	};
	if (value.fn === "position")
		return <ChoicePositionCard value={value} onChange={onChange} path={path} />;
	const uses = editedCallArguments(value, ctx.expressionContext, constraint);
	const textArgumentNote = functionTextArgumentNote(value.fn);
	const argumentPath = (index: number): EditorPath => [
		...path,
		"call",
		"args",
		index,
	];
	const setArgument = (index: number, next: Expression) =>
		onChange({
			...value,
			args: value.args.map((argument, at) => (at === index ? next : argument)),
		});
	const { step } = argumentBounds(value.fn);
	const nextName = argumentName(
		value.fn,
		value.fn === "cond" ? value.args.length - 1 : value.args.length,
		value.args.length + step,
	);
	return (
		<div className="space-y-2">
			<FunctionMenu
				value={value}
				onChange={onChange}
				path={path}
				constraint={constraint}
			/>
			<p className="text-[13px] text-nova-text-muted">
				{FUNCTION_COPY[value.fn].description}
			</p>
			{functionIsVolatile(value.fn) && (
				<p className="text-[13px] text-nova-text-muted">
					CommCare works this out again each time it reads it, so its value can
					change between reads.
				</p>
			)}
			{textArgumentNote !== undefined && (
				<p className="text-[13px] text-nova-text-muted">{textArgumentNote}</p>
			)}
			{uses.map((use, index) => {
				const argument = value.args[index];
				if (argument === undefined) return null;
				const remove = canRemoveArgument(value, index)
					? () => changeArguments(removeArgument(value, index))
					: undefined;
				return (
					<div
						// Arguments are positional: the function reads each by its place.
						// biome-ignore lint/suspicious/noArrayIndexKey: an argument's identity is its position.
						key={index}
						className="space-y-1.5"
					>
						<div className="text-[13px] font-medium text-nova-text-secondary">
							{use.name}
						</div>
						{use.kind === "condition" ? (
							<PredicateFocusBoundary
								value={argument}
								onChange={(next) => setArgument(index, next)}
								path={argumentPath(index)}
								variant="nested"
								onRemove={remove}
								removeLabel={`Remove ${use.name.toLowerCase()} ${index + 1}`}
							/>
						) : (
							<ExpressionPicker
								value={argument}
								onChange={(next) => setArgument(index, next)}
								path={argumentPath(index)}
								constraint={use.constraint}
								variant="nested"
								onRemove={remove}
								removeLabel={`Remove ${use.name.toLowerCase()} ${index + 1}`}
							/>
						)}
					</div>
				);
			})}
			<InlineError errors={edit.errors} />
			{canAddArgument(value) && (
				<Button
					type="button"
					variant="ghost"
					onClick={() => changeArguments(addArgument(value, constraint))}
				>
					<Icon icon={tablerPlus} width="14" height="14" />
					<span>Add {nextName.toLowerCase()}</span>
				</Button>
			)}
		</div>
	);
}

/** The menu that changes which function the card holds: the functions the
 *  place offers, by family. A function whose result the slot can't hold, or
 *  the gate refuses with these arguments, stays listed and disabled with
 *  the reason. */
function FunctionMenu({
	value,
	onChange,
	path,
	constraint,
}: FunctionCallCardProps & { readonly constraint: SlotConstraint }) {
	const triggerRef = useRef<HTMLButtonElement>(null);
	const ctx = usePredicateEditContext();
	const admission = useCallAdmission(path);
	const groups = functionMenu(
		ctx.expressionContext,
		(candidate) => admission(candidate).admitted,
		path.length > 0,
	);
	const listed = groups.some((group) =>
		group.offers.some((offer) => offer.name === value.fn),
	);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				ref={triggerRef}
				aria-label="Choose a function"
				render={<Button type="button" variant="outline" className="group" />}
			>
				<span>{FUNCTION_COPY[value.fn].label}</span>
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
					align="start"
					sideOffset={4}
					anchor={triggerRef}
					style={{ minWidth: "18rem", maxHeight: 360 }}
				>
					<DropdownMenuPopup className="max-h-80 min-w-0 overflow-y-auto">
						{!listed && (
							<DropdownMenuGroup>
								<FunctionItem fn={value.fn} current reason={undefined} />
							</DropdownMenuGroup>
						)}
						{groups.map((group) => (
							<DropdownMenuGroup key={group.family}>
								<DropdownMenuLabel>{group.label}</DropdownMenuLabel>
								{group.offers.map((offer) => {
									const current = offer.name === value.fn;
									const candidate = current
										? value
										: changeFunction(value, offer.name);
									const verdict = current
										? { admitted: true as const }
										: admission(candidate);
									const fits = functionFitsConstraint(offer.name, constraint);
									const reason = !fits
										? reasonFor(constraint)
										: verdict.admitted
											? undefined
											: verdict.platform !== undefined
												? platformPickerLine(verdict.platform)
												: verdict.reason;
									return (
										<FunctionItem
											key={offer.name}
											fn={offer.name}
											current={current}
											reason={reason}
											onSelect={() => onChange(candidate)}
										/>
									);
								})}
							</DropdownMenuGroup>
						))}
					</DropdownMenuPopup>
				</DropdownMenuPositioner>
			</DropdownMenuPortal>
		</DropdownMenu>
	);
}

function FunctionItem({
	fn,
	current,
	reason,
	onSelect,
}: {
	readonly fn: CallFunction;
	readonly current: boolean;
	readonly reason: string | undefined;
	readonly onSelect?: () => void;
}) {
	const copy = FUNCTION_COPY[fn];
	return (
		<DropdownMenuItem
			disabled={current || reason !== undefined}
			onClick={onSelect}
			className={current ? "bg-nova-violet/10 text-nova-violet-bright" : ""}
		>
			<span className="min-w-0 flex-1 text-left">
				<div className="break-words">{copy.label}</div>
				<div
					className={`break-words text-xs ${
						current ? "text-nova-violet-bright" : "text-nova-text-muted"
					}`}
				>
					{reason ?? copy.description}
				</div>
			</span>
		</DropdownMenuItem>
	);
}
