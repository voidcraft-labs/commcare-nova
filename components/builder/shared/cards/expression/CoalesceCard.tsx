// components/builder/shared/cards/expression/CoalesceCard.tsx
//
// Renders the `coalesce` Expression: first-non-empty fallback
// chain. Each `values[i]` is a recursive `Expression`. A column can
// display different scalar fallbacks. In typed positions their types
// must agree. Drag-and-drop reorders the values via `useReorderableList`
// + `<ReorderableRow>` primitives.
//
// Schema invariant: `values` is non-empty (`z.tuple([first], rest)`).
// The final fallback can become the result even when blank. Check
// edits in their containing rule before changing the list.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerGripVertical from "@iconify-icons/tabler/grip-vertical";
import tablerPlus from "@iconify-icons/tabler/plus";
import { useId, useMemo, useState } from "react";
import { Button } from "@/components/shadcn/button";
import type { ExpressionOfKind } from "@/lib/domain/expression";
import {
	ANY_CONSTRAINT,
	branchConstraint,
	coalesce,
	type Expression,
	literal,
	type SlotConstraint,
	term,
} from "@/lib/domain/expression";
import { platformPickerLine } from "@/lib/domain/platforms";
import { type CoalesceEdit, planCoalesceEdit } from "../../coalesceModel";
import {
	type ExpressionChangeAdmission,
	usePredicateEditContext,
} from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { expressionCardSchemas } from "../../expressionEditorSchemas";
import { appendSlotIndex, type EditorPath } from "../../path";
import { InlineError } from "../../primitives/CardShell";
import { ExpressionPicker } from "../../primitives/ExpressionPicker";
import {
	ReorderableRow,
	type ReorderKeyboardKey,
	reorderByKeyboard,
	useReorderableList,
} from "../../useReorderableList";
import { useStableListIdentity } from "../../useStableListIdentity";
import { resolveExpressionType } from "../reseed";

/** Default `coalesce`: two null literals. Both values resolve to
 *  the `_any` sentinel so the `accumulateBranchType` agreement
 *  check accepts the seed clean. Authors flip values via the per-
 *  row picker. */
export function coalesceDefault(
	_ctx: ExpressionEditContext,
): ExpressionOfKind<"coalesce"> {
	return coalesce(term(literal(null)), term(literal(null)));
}

interface CoalesceCardProps {
	readonly value: ExpressionOfKind<"coalesce">;
	readonly onChange: (next: Expression) => void;
	readonly admitReplacement?: (next: Expression) => ExpressionChangeAdmission;
	readonly path: EditorPath;
	/** The coalesce's own result constraint propagates to every value:
	 *  the result is whichever value resolves first, so each must
	 *  satisfy the slot. */
	readonly constraint?: SlotConstraint;
}

export function CoalesceCard({
	value,
	onChange,
	admitReplacement,
	path,
	constraint = ANY_CONSTRAINT,
}: CoalesceCardProps) {
	const containerKey = useId();
	const [moveAnnouncement, setMoveAnnouncement] = useState("");
	const [refusal, setRefusal] = useState<{
		readonly source: typeof value;
		readonly message: string;
	}>();
	const ctx = usePredicateEditContext();
	const rowIdentity = useStableListIdentity(value.values);
	const valueTypes = useMemo(
		() =>
			constraint.columnOutput
				? []
				: value.values.map((item) => resolveExpressionType(item, ctx)),
		[constraint.columnOutput, value.values, ctx],
	);

	const apply = (edit: CoalesceEdit) => {
		const plan = planCoalesceEdit(
			value,
			edit,
			admitReplacement ?? ((next) => ctx.admitExpressionChange?.(path, next)),
		);
		if (!plan) return false;
		if (!plan.admitted) {
			setMoveAnnouncement("");
			const message = plan.platform
				? platformPickerLine(plan.platform)
				: plan.reason;
			setRefusal({ source: value, message });
			return false;
		}
		setRefusal(undefined);
		rowIdentity.stage(plan.next.values, plan.operation);
		onChange(plan.next);
		return true;
	};

	const { pendingDrop } = useReorderableList({
		containerKey,
		containerKind: "coalesce",
		items: value.values,
		itemKeys: rowIdentity.keys,
		onReorder: (items, move) => {
			apply({ kind: "move", items, move });
		},
	});

	const moveValue = (index: number, key: ReorderKeyboardKey) => {
		const result = reorderByKeyboard(value.values, index, key);
		const towardStart = key === "ArrowUp" || key === "Home";
		if (result === undefined) {
			setMoveAnnouncement(
				`Fallback ${index + 1} is already at the ${towardStart ? "beginning" : "end"}`,
			);
			return;
		}
		if (!apply({ kind: "move", ...result })) return;
		setMoveAnnouncement(
			`Fallback ${index + 1} moved ${towardStart ? "earlier" : "later"}`,
		);
	};

	const errors = refusal?.source === value ? [refusal.message] : [];
	return (
		<div className="space-y-2">
			<p
				role="status"
				aria-live="polite"
				aria-atomic="true"
				className="sr-only"
			>
				{moveAnnouncement}
			</p>
			<div className="text-[13px] leading-relaxed text-nova-text-muted">
				Use the first value that isn't blank
			</div>
			{value.values.map((v, i) => (
				<ReorderableRow
					key={rowIdentity.keys[i]}
					index={i}
					itemKey={rowIdentity.keys[i]}
					containerKey={containerKey}
					containerKind="coalesce"
					pendingDrop={pendingDrop}
					preview={<CoalesceValueDragPreview index={i} />}
				>
					{({
						wrapperRef,
						setHandleEl,
						closestEdge,
						previewPortal,
						beingMoved,
					}) => (
						<div
							ref={wrapperRef}
							data-removal-focus-row
							className={`relative ${beingMoved ? "opacity-50" : ""}`}
						>
							{closestEdge !== null && (
								<div
									aria-hidden="true"
									className="absolute left-0 right-0 h-0.5 bg-nova-violet rounded-full"
									style={{
										top: closestEdge === "top" ? -3 : undefined,
										bottom: closestEdge === "bottom" ? -3 : undefined,
									}}
								/>
							)}
							<ValueRow
								valueExpr={v}
								isOnlyOne={value.values.length === 1}
								onUpdate={(next) =>
									apply({ kind: "replace", index: i, value: next })
								}
								onRemove={() => apply({ kind: "remove", index: i })}
								setHandleEl={setHandleEl}
								onMove={(key) => moveValue(i, key)}
								reorderLabel={`Move fallback ${i + 1} of ${value.values.length}`}
								path={appendSlotIndex(path, "values", i)}
								constraint={branchConstraint(
									constraint,
									...valueTypes.filter((_, valueIndex) => valueIndex !== i),
								)}
							/>
							{previewPortal}
						</div>
					)}
				</ReorderableRow>
			))}
			<InlineError errors={errors} />
			<Button
				type="button"
				variant="ghost"
				onClick={() => apply({ kind: "append", constraint, valueTypes })}
				data-removal-focus-fallback
				className="nova-add-slot w-full"
			>
				<Icon icon={tablerPlus} width="14" height="14" />
				<span>Add another value</span>
			</Button>
		</div>
	);
}

interface ValueRowProps {
	readonly valueExpr: Expression;
	readonly isOnlyOne: boolean;
	readonly onUpdate: (next: Expression) => void;
	readonly onRemove: () => void;
	readonly setHandleEl: (el: HTMLElement | null) => void;
	readonly onMove: (key: ReorderKeyboardKey) => void;
	readonly reorderLabel: string;
	readonly path: EditorPath;
	readonly constraint: SlotConstraint;
}

function ValueRow({
	valueExpr,
	isOnlyOne,
	onUpdate,
	onRemove,
	setHandleEl,
	onMove,
	reorderLabel,
	path,
	constraint,
}: ValueRowProps) {
	// Per-value errors render via the `ExpressionPicker` shell's
	// `CardShell` footer at the matching slot path: no parallel
	// `<InlineError>` is needed here.
	return (
		<ExpressionPicker
			value={valueExpr}
			onChange={onUpdate}
			path={path}
			constraint={constraint}
			variant="nested"
			dragHandleRef={setHandleEl}
			onMove={onMove}
			reorderLabel={reorderLabel}
			onRemove={isOnlyOne ? undefined : onRemove}
		/>
	);
}

function CoalesceValueDragPreview({ index }: { readonly index: number }) {
	const schema = expressionCardSchemas.coalesce;
	return (
		<div className="inline-flex items-center gap-1.5 rounded-lg border border-nova-violet/40 bg-nova-surface/95 px-3 py-1.5 text-sm text-nova-text shadow-lg backdrop-blur-sm">
			<Icon
				icon={tablerGripVertical}
				width="14"
				height="14"
				className="text-nova-text-muted"
			/>
			<Icon
				icon={schema.icon}
				width="14"
				height="14"
				className="text-nova-violet-bright"
			/>
			<span className="max-w-[240px] truncate">Fallback {index + 1}</span>
		</div>
	);
}
