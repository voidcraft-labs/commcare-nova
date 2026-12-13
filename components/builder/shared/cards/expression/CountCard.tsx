// components/builder/shared/cards/expression/CountCard.tsx
//
// Renders counts of device rows, Search answers or related cases.
// Related cases use two slots:
//
//   - `via`: `RelationPath` to walk along. Routes through the
//     shared `RelationPathBuilder` primitive so non-canonical walks
//     (multi-hop ancestor, qualified subcase, any-relation) remain
//     editable through the complete path builder.
//   - `where`: optional `Expression`. When present, the count is
//     filtered to related cases where the predicate holds. Routes
//     through `ChildPredicateEditor` so the full Expression-side
//     editor is reachable inline.
//
// Type-checker rules (per `checkExpression`'s `case "count":`):
//   - The `via` walk must resolve to a destination case type.
//   - The `where` clause type-checks in the destination scope (per
//     `checkInDestinationScope`).
//   - `via.kind === "self"` counts the current case (1, or 0/1 when
//     filtered) and is valid across the expression emitters.
//
// Path encoding: errors emit at `[..., "count"]` (operator-level,
// e.g. "missing scope"), `[..., "count", "via"]`, `[..., "count",
// "where"]`. Use `appendKind(path, "count")` for operator-level and
// `appendKindSlot(path, "count", slot)` for sub-slots.

"use client";

import { useId, useMemo } from "react";
import { Button } from "@/components/shadcn/button";
import { FieldDescription } from "@/components/shadcn/field";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import type { ExpressionOfKind } from "@/lib/domain/expression";
import {
	ancestorPath,
	count,
	type Expression,
	eq,
	input,
	isRelationPath,
	literal,
	prop,
	type RelationPath,
	relationStep,
	selfPath,
	subcasePath,
	term,
} from "@/lib/domain/expression";
import {
	isSearchPromptConstraint,
	serverOnlySearchSlot,
} from "@/lib/domain/expression/profiles";
import {
	countedSearchAnswer,
	restoredCasePropertyMatch,
} from "@/lib/domain/expression/ruleSets";
import { expressionRowScope } from "@/lib/domain/expression/typeChecker";
import {
	CONDITION_SEED_UNAVAILABLE_REASON,
	relatedConditionSeed,
} from "../../conditionSeed";
import {
	useEditorErrorsAt,
	usePredicateEditContext,
	WithCurrentCaseType,
} from "../../editorContext";
import type { ExpressionEditContext } from "../../expressionEditorSchemas";
import { appendKind, appendKindSlot, type EditorPath } from "../../path";
import { BlurCommitTextInput } from "../../primitives/BlurCommitTextInput";
import { InlineError } from "../../primitives/CardShell";
import { RelationPathBuilder } from "../../primitives/RelationPathBuilder";
import {
	relatedPathEditAdmission,
	replaceRelatedPath,
} from "../../relatedPathEdit";
import { resolveRelationDestination } from "../../relationDestination";
import { searchInputDisplayLabel } from "../../searchInputPresentation";
import { useStableListIdentity } from "../../useStableListIdentity";
import { PredicateFocusBoundary } from "../ChildPredicateEditor";

function menuCountSources(
	ctx: Pick<ExpressionEditContext, "expressionContext">,
) {
	const slot = ctx.expressionContext.slot.slot;
	return [
		"module_badge",
		"form_badge",
		"module_display_condition",
		"form_display_condition",
	].includes(slot);
}

export function searchDeviceCountAvailable(
	context: ExpressionEditContext["expressionContext"],
) {
	return (
		serverOnlySearchSlot(context.profile) ||
		context.slot.slot === "search_input_default" ||
		context.slot.slot === "search_input_hidden_value"
	);
}

function deviceCaseCountAvailable(
	ctx: Pick<ExpressionEditContext, "expressionContext">,
) {
	return (
		ctx.expressionContext.slot.slot === "search_button_display_condition" ||
		searchDeviceCountAvailable(ctx.expressionContext) ||
		(menuCountSources(ctx) && ctx.expressionContext.profile.caseData)
	);
}

export function relatedSearchCount(
	ctx: Pick<ExpressionEditContext, "caseTypes" | "currentCaseType">,
): ExpressionOfKind<"count"> | undefined {
	const child = ctx.caseTypes.find(
		(type) => type.parent_type === ctx.currentCaseType,
	);
	return child && count(subcasePath("parent", child.name));
}

function allDeviceCases(): ExpressionOfKind<"count"> {
	return count({ kind: "cases", source: "casedb", where: [] });
}

function typeRows(caseType: string): ExpressionOfKind<"cases"> {
	return {
		kind: "cases",
		source: "casedb",
		where: [eq({ kind: "case-row-type" }, { kind: "case-type", caseType })],
	};
}

function countableAnswers(
	ctx: Pick<ExpressionEditContext, "expressionContext" | "knownInputs">,
) {
	if (!isSearchPromptConstraint(ctx.expressionContext.slot.slot)) return [];
	return ctx.knownInputs.filter(({ uuid }) =>
		ctx.expressionContext.profile.searchInputs.some(
			(field) =>
				field.uuid === uuid &&
				!field.matchingOnly &&
				field.supplier === undefined,
		),
	);
}

export function hasCountableRelation(ctx: ExpressionEditContext): boolean {
	if (isSearchPromptConstraint(ctx.expressionContext.slot.slot))
		return countableAnswers(ctx).length > 0 || ctx.caseTypes.length > 0;
	const current = ctx.caseTypes.find(
		(caseType) => caseType.name === ctx.currentCaseType,
	);
	const hasParent =
		current?.parent_type !== undefined &&
		ctx.caseTypes.some((caseType) => caseType.name === current.parent_type);
	const hasChild = ctx.caseTypes.some(
		(caseType) => caseType.parent_type === ctx.currentCaseType,
	);
	return (
		hasParent ||
		hasChild ||
		deviceCaseCountAvailable(ctx) ||
		(menuCountSources(ctx) && Boolean(ctx.lookupTables?.length))
	);
}

/** Seed the first real catalog connection: parent first, then the first child.
 * A no-relation fallback remains valid for the total registry factory, but the
 * new-target menu disables Count in that scope with a specific explanation. */
export function countDefault(
	ctx: ExpressionEditContext,
): ExpressionOfKind<"count"> {
	if (isSearchPromptConstraint(ctx.expressionContext.slot.slot)) {
		const answer = countableAnswers(ctx)[0];
		if (answer) return count(term(input(answer.uuid)));
		const caseType =
			ctx.caseTypes.find((type) => type.name === ctx.currentCaseType) ??
			ctx.caseTypes[0];
		if (caseType !== undefined) return count(typeRows(caseType.name));
	}
	if (deviceCaseCountAvailable(ctx)) return allDeviceCases();
	if (menuCountSources(ctx)) {
		const first = ctx.lookupTables?.[0];
		if (first)
			return {
				kind: "count",
				via: { kind: "table-rows", tableId: first.id, where: [] },
			};
	}
	const current = ctx.caseTypes.find(
		(caseType) => caseType.name === ctx.currentCaseType,
	);
	if (
		current?.parent_type !== undefined &&
		ctx.caseTypes.some((caseType) => caseType.name === current.parent_type)
	) {
		return count(ancestorPath(relationStep("parent")));
	}

	const child = ctx.caseTypes.find(
		(caseType) => caseType.parent_type === ctx.currentCaseType,
	);
	if (child !== undefined) {
		return count(subcasePath("parent", child.name));
	}

	return count(selfPath());
}

interface CountCardProps {
	readonly value: ExpressionOfKind<"count">;
	readonly onChange: (next: Expression) => void;
	readonly path: EditorPath;
}

/** The worker can count all restored cases, one case type, or a data table.
 * A Search can also count places the worker has. Conditions stay with the source that binds them. */
function DeviceCountCard({
	value,
	onChange,
	path,
}: CountCardProps & {
	value: CountCardProps["value"] & {
		via: ExpressionOfKind<"cases" | "table-rows" | "locations" | "term">;
	};
}) {
	const ctx = usePredicateEditContext();
	const rows = value.via;
	const conditionIdentity = useStableListIdentity(
		rows.kind === "term" ? [] : rows.where,
	);
	const slot = ctx.expressionContext.slot.slot;
	const isSearchButton = slot === "search_button_display_condition";
	const searchSource =
		ctx.expressionContext !== undefined &&
		searchDeviceCountAvailable(ctx.expressionContext);
	const columnCount =
		slot === "case_list_column_expression" && rows.kind === "cases";
	const searchCheck = isSearchPromptConstraint(slot);
	const singleCaseType = columnCount || slot === "search_input_required_when";
	const columnRow = ctx.expressionContext?.rows[0];
	const ownType = columnRow?.kind === "case" ? columnRow.caseType : undefined;
	const kinds = (ctx.caseTypes ?? []).filter(
		(kind) => !columnCount || kind.name === ownType,
	);
	const related =
		searchSource &&
		slot !== "search_input_default" &&
		slot !== "search_input_hidden_value"
			? relatedSearchCount({
					caseTypes: ctx.caseTypes ?? [],
					currentCaseType: ctx.currentCaseType ?? "",
				})
			: undefined;
	const canCountRelated =
		related !== undefined &&
		ctx.admitExpressionChange?.(path, related)?.admitted !== false;

	const allCases =
		isSearchButton ||
		searchCheck ||
		searchSource ||
		ctx.expressionContext.profile.caseData;
	const tables =
		isSearchButton || searchCheck || singleCaseType
			? []
			: (ctx.lookupTables ?? []);
	const options = [
		...countableAnswers(ctx).map(({ uuid }) => ({
			id: `input:${uuid}`,
			label: `Search answer · ${searchInputDisplayLabel(uuid, ctx.knownInputs)}`,
			rows: term(input(uuid)),
		})),
		...(allCases && !singleCaseType
			? [
					{
						id: "all",
						label: "All cases on this device",
						rows: {
							kind: "cases" as const,
							source: "casedb" as const,
							where: [],
						},
					},
				]
			: []),
		...(allCases || singleCaseType
			? kinds.map((type) => ({
					id: `case:${type.name}`,
					label: type.name,
					rows: typeRows(type.name),
				}))
			: []),
		...(searchSource
			? [
					{
						id: "places",
						label: "Places on this device",
						rows: { kind: "locations" as const, where: [] },
					},
				]
			: []),

		...tables.map((table) => ({
			id: `table:${table.id}`,
			label: table.name,
			rows: { kind: "table-rows" as const, tableId: table.id, where: [] },
		})),
	];
	const scope =
		ctx.expressionContext && expressionRowScope(rows, ctx.expressionContext);
	const answer = countedSearchAnswer(value);
	const sourceId = answer
		? `input:${answer.searchInputUuid}`
		: rows.kind === "table-rows"
			? `table:${rows.tableId}`
			: rows.kind === "locations"
				? "places"
				: scope?.kind === "case" && scope.caseType
					? `case:${scope.caseType}`
					: "all";
	const chosen = options.find((option) => option.id === sourceId);
	const available = (option: (typeof options)[number]) =>
		!searchCheck ||
		ctx.admitExpressionChange?.(path, count(option.rows))?.admitted !== false;
	const requiredCaseType =
		singleCaseType && scope?.kind === "case" ? scope.caseType : undefined;
	const propertyMatch = singleCaseType
		? restoredCasePropertyMatch(rows)
		: undefined;
	const textProperties =
		kinds
			.find(({ name }) => name === requiredCaseType)
			?.properties.filter(
				({ data_type }) => (data_type ?? "text") === "text",
			) ?? [];
	const setPropertyMatch = (
		property: string,
		match: NonNullable<typeof propertyMatch>["match"],
	) => {
		if (requiredCaseType === undefined) return;
		const typed = typeRows(requiredCaseType);
		onChange({
			...value,
			via:
				property === "$any"
					? typed
					: {
							...typed,
							where: [
								...typed.where,
								eq(
									prop(requiredCaseType, property),
									match.kind === "property"
										? prop(requiredCaseType, match.value)
										: literal(match.value),
								),
							],
						},
		});
	};
	const setRows = (
		where: Expression[],
		edit: Parameters<typeof conditionIdentity.stage>[1],
	) => {
		if (rows.kind === "term") return;
		conditionIdentity.stage(where, edit);
		onChange({ ...value, via: { ...rows, where } });
	};
	return (
		<div className="space-y-2">
			<Select
				value={chosen?.id ?? ""}
				onValueChange={(id) => {
					const next = options.find((option) => option.id === id);
					if (!next || !available(next)) return;
					if (next.rows.kind !== "term")
						conditionIdentity.stage(next.rows.where, { kind: "replace" });
					onChange({ ...value, via: next.rows });
				}}
			>
				<SelectTrigger
					aria-label={searchCheck ? "What to count" : "Records to count"}
				>
					<SelectValue>{chosen?.label ?? "Choose records"}</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{options.map((option) => (
						<SelectItem
							key={option.id}
							value={option.id}
							disabled={!available(option)}
						>
							{option.label}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{answer && (
				<FieldDescription>
					An answer counts as 1, including Search for blank. A skipped field
					counts as 0.
				</FieldDescription>
			)}
			{canCountRelated && (
				<Button type="button" variant="ghost" onClick={() => onChange(related)}>
					Count related cases
				</Button>
			)}

			{singleCaseType && textProperties.length > 0 && (
				<>
					<Select
						value={propertyMatch?.property ?? "$any"}
						onValueChange={(property) => {
							if (property !== null)
								setPropertyMatch(
									property,
									propertyMatch?.match ?? { kind: "text", value: "" },
								);
						}}
					>
						<SelectTrigger aria-label="Text property to match">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="$any">Any value</SelectItem>
							{textProperties.map(({ name }) => (
								<SelectItem key={name} value={name}>
									{name}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{propertyMatch && (
						<>
							{searchCheck && (
								<Select
									value={
										propertyMatch.match.kind === "property"
											? propertyMatch.match.value
											: "$text"
									}
									onValueChange={(choice) => {
										if (choice !== null)
											setPropertyMatch(
												propertyMatch.property,
												choice === "$text"
													? { kind: "text", value: "" }
													: { kind: "property", value: choice },
											);
									}}
								>
									<SelectTrigger aria-label="Compare with">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="$text">Entered text</SelectItem>
										{textProperties.map(({ name }) => (
											<SelectItem key={name} value={name}>
												{name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
							{propertyMatch.match.kind === "text" && (
								<BlurCommitTextInput
									ariaLabel="Text to match"
									value={propertyMatch.match.value}
									onCommit={(text) =>
										setPropertyMatch(propertyMatch.property, {
											kind: "text",
											value: text,
										})
									}
								/>
							)}
						</>
					)}
				</>
			)}
			{!singleCaseType && rows.kind !== "term" && (
				<>
					{rows.where.map((condition, index) => (
						<div key={conditionIdentity.keys[index]}>
							<PredicateFocusBoundary
								value={condition}
								path={[...path, "count", "via", rows.kind, "where", index]}
								onChange={(next) =>
									setRows(
										rows.where.map((old, i) => (index === i ? next : old)),
										{ kind: "replace" },
									)
								}
							/>
							<Button
								type="button"
								variant="ghost"
								onClick={() =>
									setRows(
										rows.where.filter((_, i) => i !== index),
										{ kind: "splice", index, deleteCount: 1, insertCount: 0 },
									)
								}
							>
								Remove condition
							</Button>
						</div>
					))}
					<Button
						type="button"
						variant="ghost"
						onClick={() =>
							setRows([...rows.where, { kind: "match-all" }], {
								kind: "splice",
								index: rows.where.length,
								deleteCount: 0,
								insertCount: 1,
							})
						}
					>
						Add condition
					</Button>
				</>
			)}
		</div>
	);
}

export function CountCard(props: CountCardProps) {
	if (
		(props.value.via.kind === "term" &&
			props.value.via.term.kind === "input") ||
		props.value.via.kind === "table-rows" ||
		props.value.via.kind === "locations" ||
		(props.value.via.kind === "cases" && props.value.via.source === "casedb")
	)
		return (
			<DeviceCountCard
				{...props}
				value={{ ...props.value, via: props.value.via }}
			/>
		);
	if (!isRelationPath(props.value.via))
		return (
			<p role="status">This saved expression cannot be edited here yet.</p>
		);
	return (
		<EditableCountCard
			{...props}
			value={{ ...props.value, via: props.value.via }}
		/>
	);
}

function EditableCountCard({
	value,
	onChange,
	path,
}: CountCardProps & {
	readonly value: CountCardProps["value"] & { readonly via: RelationPath };
}) {
	const ctx = usePredicateEditContext();
	const operatorErrors = useEditorErrorsAt(appendKind(path, "count"));
	const viaErrors = useEditorErrorsAt(appendKindSlot(path, "count", "via"));
	const unavailableReasonId = useId();

	const device = allDeviceCases();
	const canCountDevice =
		ctx.expressionContext !== undefined &&
		searchDeviceCountAvailable(ctx.expressionContext) &&
		ctx.admitExpressionChange?.(path, device)?.admitted !== false;

	const admitVia = (next: RelationPath) => {
		const local = relatedPathEditAdmission(value, next, ctx);
		return local.admitted
			? (ctx.admitExpressionChange?.(path, replaceRelatedPath(value, next)) ??
					local)
			: local;
	};
	const setVia = (next: RelationPath) => {
		if (admitVia(next).admitted) onChange(replaceRelatedPath(value, next));
	};

	const setWhere = (next: Expression | undefined) => {
		// `count` builder's absent-not-undefined contract: passing
		// undefined produces `{ kind: "count", via }` with no `where`
		// key (rather than `where: undefined`), matching the schema's
		// `.optional()` strip behavior on parse.
		onChange(next === undefined ? count(value.via) : count(value.via, next));
	};

	// Resolve the destination case type from the relation path so
	// nested property pickers in the `where` clause show the
	// destination's properties. Same shared helper drives the
	// destination resolution in `ExistsCard`.
	const destinationCaseType = useMemo(
		() =>
			resolveRelationDestination(value.via, ctx.currentCaseType, ctx.caseTypes),
		[value.via, ctx.currentCaseType, ctx.caseTypes],
	);
	const whereSeed = useMemo(
		() => relatedConditionSeed(ctx, destinationCaseType, value.via),
		[ctx, destinationCaseType, value.via],
	);
	const addWhere = () => {
		if (whereSeed === undefined) return;
		setWhere(whereSeed);
	};
	const addWhereUnavailable =
		value.where === undefined && whereSeed === undefined;

	return (
		<div className="space-y-2">
			<div>
				<RelationPathBuilder
					value={value.via}
					onChange={setVia}
					admitChange={admitVia}
					invalid={operatorErrors.length > 0 || viaErrors.length > 0}
					allowSelf
				/>
				<InlineError errors={viaErrors} />
				{operatorErrors.length > 0 && <InlineError errors={operatorErrors} />}
			</div>

			{canCountDevice && (
				<Button type="button" variant="ghost" onClick={() => onChange(device)}>
					Count rows on this device
				</Button>
			)}

			<div className="space-y-1.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<p className="text-[13px] font-medium text-nova-text-secondary">
							Cases to count
						</p>
						<p className="mt-0.5 text-[13px] leading-relaxed text-nova-text-muted">
							Without a condition, every case on this connection is counted
						</p>
					</div>
					<Button
						type="button"
						variant="ghost"
						disabled={addWhereUnavailable}
						aria-describedby={
							addWhereUnavailable ? unavailableReasonId : undefined
						}
						onClick={() =>
							value.where === undefined ? addWhere() : setWhere(undefined)
						}
						className={
							value.where === undefined
								? "text-nova-text-secondary"
								: "text-nova-rose not-disabled:hover:bg-nova-rose/[0.08] not-disabled:hover:text-nova-rose"
						}
					>
						{value.where === undefined ? "Add condition" : "Delete condition"}
					</Button>
				</div>
				{addWhereUnavailable ? (
					<FieldDescription
						id={unavailableReasonId}
						className="text-[13px] leading-relaxed text-nova-text-muted"
					>
						{CONDITION_SEED_UNAVAILABLE_REASON}
					</FieldDescription>
				) : null}
				{value.where !== undefined && destinationCaseType !== undefined && (
					<WithCurrentCaseType caseType={destinationCaseType}>
						<PredicateFocusBoundary
							value={value.where}
							onChange={(next) => setWhere(next)}
							path={appendKindSlot(path, "count", "where")}
							variant="nested"
						/>
					</WithCurrentCaseType>
				)}
				{value.where !== undefined && destinationCaseType === undefined && (
					<div className="rounded-lg border border-dashed border-white/[0.06] px-3 py-2 text-[13px] text-nova-text-muted">
						Pick a valid connection before narrowing it with a condition
					</div>
				)}
			</div>
		</div>
	);
}
