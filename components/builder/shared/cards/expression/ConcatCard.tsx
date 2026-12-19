// components/builder/shared/cards/expression/ConcatCard.tsx
//
// Renders the `concat` Expression: variadic string
// concatenation. Each `parts[i]` is a recursive `Expression`;
// the result type is always `text`. Drag-and-drop reorders the
// parts in place via the shared `useReorderableList`
// + `<ReorderableRow>` primitives.
//
// Schema invariant: `parts` is non-empty (`z.tuple([first], rest)`).
// The card refuses to remove the last remaining row so the AST
// never enters an unparseable state. Adding rows appends an empty
// text-literal seed; the type checker has nothing to flag for the
// concat operator beyond per-part resolution failures.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerGripVertical from "@iconify-icons/tabler/grip-vertical";
import tablerPlus from "@iconify-icons/tabler/plus";
import { useId, useState } from "react";
import { Button } from "@/components/shadcn/button";
import type { ExpressionOfKind } from "@/lib/domain/expression";
import {
	concat,
	concatPartConstraint,
	type Expression,
	literal,
	term,
} from "@/lib/domain/expression";
import {
	type ExpressionChangeAdmission,
	usePredicateEditContext,
} from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { expressionCardSchemas } from "../../expressionEditorSchemas";
import { appendSlotIndex, type EditorPath } from "../../path";
import { InlineError } from "../../primitives/CardShell";
import { ExpressionPicker } from "../../primitives/ExpressionPicker";
import type { StableListOperation } from "../../stableListIdentity";
import { useExpressionEdit } from "../../useExpressionEdit";
import {
	ReorderableRow,
	type ReorderKeyboardKey,
	reorderByKeyboard,
	useReorderableList,
} from "../../useReorderableList";
import { useStableListIdentity } from "../../useStableListIdentity";

/** Default `concat`: two empty text literals. The schema rejects
 *  empty parts; seeding two rows lets the user immediately see the
 *  multi-row structure rather than having to discover the "Add part"
 *  affordance. */
export function concatDefault(
	_ctx: ExpressionEditContext,
): ExpressionOfKind<"concat"> {
	return concat(term(literal("")), term(literal("")));
}

/** Every part casts to text at evaluation, so the part slot accepts
 *  any value type: module-const for a stable identity across renders. */
const PART_CONSTRAINT = concatPartConstraint();

interface ConcatCardProps {
	readonly value: ExpressionOfKind<"concat">;
	readonly onChange: (next: Expression) => void;
	readonly admitReplacement?: (next: Expression) => ExpressionChangeAdmission;
	readonly path: EditorPath;
}

export function ConcatCard({
	value,
	onChange,
	admitReplacement,
	path,
}: ConcatCardProps) {
	const containerKey = useId();
	const [moveAnnouncement, setMoveAnnouncement] = useState("");
	const rowIdentity = useStableListIdentity(value.parts);
	const ctx = usePredicateEditContext();
	const edit = useExpressionEdit(
		value,
		admitReplacement ?? ((next) => ctx.admitExpressionChange?.(path, next)),
	);

	// Build the next concat from a transformed parts array. Every
	// code path here guarantees `parts.length >= 1` (the "Add" button
	// only appends; the "Remove" button refuses to delete the last
	// remaining row), so destructuring `[first, ...rest]` is sound at
	// runtime; the `concat` builder's variadic-with-required-first
	// signature ties the call together. `concat`'s declared return
	// type is the precise `ExpressionOfKind<"concat">`
	// arm: no narrowing cast needed.
	const apply = (
		parts: readonly Expression[],
		operation: StableListOperation,
	) => {
		const [first, ...rest] = parts;
		const next = concat(first, ...rest);
		// A change to the order of fixed text can select another switch case.
		if (operation.kind !== "replace" && !edit.allows(next)) {
			setMoveAnnouncement("");
			return false;
		}
		rowIdentity.stage(parts, operation);
		onChange(next);
		return true;
	};

	const { pendingDrop } = useReorderableList({
		containerKey,
		containerKind: "concat",
		items: value.parts,
		itemKeys: rowIdentity.keys,
		onReorder: (next, move) => {
			apply(next, {
				kind: "move",
				fromIndex: move.fromIndex,
				toIndex: move.toIndex,
			});
		},
	});

	const updatePart = (index: number, next: Expression) => {
		const updated = value.parts.map((part, partIndex) =>
			partIndex === index ? next : part,
		);
		apply(updated, { kind: "replace" });
	};

	const removePart = (index: number) => {
		// Schema requires non-empty; refuse the last row's removal.
		if (value.parts.length === 1) return;
		const filtered = value.parts.filter((_, i) => i !== index);
		apply(filtered, {
			kind: "splice",
			index,
			deleteCount: 1,
			insertCount: 0,
		});
	};

	const append = () => {
		const next = [...value.parts, term(literal(""))];
		apply(next, {
			kind: "splice",
			index: value.parts.length,
			deleteCount: 0,
			insertCount: 1,
		});
	};

	const movePart = (index: number, key: ReorderKeyboardKey) => {
		const result = reorderByKeyboard(value.parts, index, key);
		const towardStart = key === "ArrowUp" || key === "Home";
		if (result === undefined) {
			setMoveAnnouncement(
				`Value ${index + 1} is already at the ${towardStart ? "beginning" : "end"}`,
			);
			return;
		}
		const moved = apply(result.items, {
			kind: "move",
			fromIndex: result.move.fromIndex,
			toIndex: result.move.toIndex,
		});
		if (!moved) return;
		setMoveAnnouncement(
			`Value ${index + 1} moved ${towardStart ? "earlier" : "later"}`,
		);
	};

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
				Join these values in order
			</div>
			{value.parts.map((part, i) => (
				<ReorderableRow
					key={rowIdentity.keys[i]}
					index={i}
					itemKey={rowIdentity.keys[i]}
					containerKey={containerKey}
					containerKind="concat"
					pendingDrop={pendingDrop}
					preview={<ConcatPartDragPreview index={i} />}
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
							<PartRow
								part={part}
								partIndex={i}
								isOnlyOne={value.parts.length === 1}
								onUpdate={(next) => updatePart(i, next)}
								onRemove={() => removePart(i)}
								setHandleEl={setHandleEl}
								onMove={(key) => movePart(i, key)}
								reorderLabel={`Move value ${i + 1} of ${value.parts.length}`}
								path={appendSlotIndex(path, "parts", i)}
							/>
							{previewPortal}
						</div>
					)}
				</ReorderableRow>
			))}
			<InlineError errors={edit.errors} />
			<Button
				type="button"
				variant="ghost"
				onClick={append}
				data-removal-focus-fallback
				className="nova-add-slot w-full"
			>
				<Icon icon={tablerPlus} width="14" height="14" />
				<span>Add value</span>
			</Button>
		</div>
	);
}

interface PartRowProps {
	readonly part: Expression;
	readonly partIndex: number;
	readonly isOnlyOne: boolean;
	readonly onUpdate: (next: Expression) => void;
	readonly onRemove: () => void;
	readonly setHandleEl: (el: HTMLElement | null) => void;
	readonly onMove: (key: ReorderKeyboardKey) => void;
	readonly reorderLabel: string;
	readonly path: EditorPath;
}

function PartRow({
	part,
	isOnlyOne,
	onUpdate,
	onRemove,
	setHandleEl,
	onMove,
	reorderLabel,
	path,
}: PartRowProps) {
	// Per-part errors render via the `ExpressionPicker` shell's
	// `CardShell` footer at the matching slot path: no parallel
	// `<InlineError>` is needed here.
	return (
		<ExpressionPicker
			value={part}
			onChange={onUpdate}
			path={path}
			// Each part casts to text at evaluation, so every value type
			// is admissible here: the constraint admits everything.
			constraint={PART_CONSTRAINT}
			variant="nested"
			dragHandleRef={setHandleEl}
			onMove={onMove}
			reorderLabel={reorderLabel}
			onRemove={isOnlyOne ? undefined : onRemove}
		/>
	);
}

/** Custom drag preview rendered in place of the browser's default
 *  source snapshot. Without it, the browser would snapshot the
 *  14×14 grip icon and the user couldn't see what's being moved.
 *  Mirrors `ClauseDragPreview` in `LogicalGroupCard`. */
function ConcatPartDragPreview({ index }: { readonly index: number }) {
	const schema = expressionCardSchemas.concat;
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
			<span className="max-w-[240px] truncate">Part {index + 1}</span>
		</div>
	);
}
