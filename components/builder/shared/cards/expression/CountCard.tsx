// components/builder/shared/cards/expression/CountCard.tsx
//
// Renders counts of device rows, their values, Search answers or related cases.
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

import { useId, useMemo, useState } from "react";
import { Button } from "@/components/shadcn/button";
import {
	FieldDescription,
	FieldLegend,
	FieldSet,
} from "@/components/shadcn/field";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { deepEqual } from "@/lib/domain/deepEqual";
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
	type SearchInputDecl,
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
import {
	type CountFilterGroup,
	restoredPropertyCount,
} from "../../restoredPropertyCount";
import { replaceExpressionNodeAtPath } from "../../ruleNavigation";
import {
	type EditorSearchInputDecl,
	searchInputLabels,
} from "../../searchInputPresentation";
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

type PropertyMatch = Pick<
	NonNullable<ReturnType<typeof restoredCasePropertyMatch>>,
	"property" | "match"
>;

function typeRows(
	caseType: string,
	filter?: PropertyMatch,
): ExpressionOfKind<"cases"> {
	const where: Expression[] = [
		eq({ kind: "case-row-type" }, { kind: "case-type", caseType }),
	];
	if (filter) {
		const { property, match } = filter;
		where.push(
			eq(
				prop(caseType, property),
				match.kind === "property"
					? prop(caseType, match.value)
					: literal(match.value),
			),
		);
	}
	return { kind: "cases", source: "casedb", where };
}

function countableAnswers(
	knownInputs: readonly EditorSearchInputDecl[],
	declarations: readonly SearchInputDecl[],
) {
	// The checker resolves the first declaration for an identity.
	const eligible = new Map<SearchInputDecl["uuid"], boolean>();
	for (const { uuid, matchingOnly, supplier } of declarations)
		if (!eligible.has(uuid))
			eligible.set(uuid, !matchingOnly && supplier === undefined);
	return knownInputs.filter(({ uuid }) => eligible.get(uuid));
}

export function searchAnswerCountOptions(
	knownInputs: readonly EditorSearchInputDecl[],
	declarations: readonly SearchInputDecl[],
) {
	const label = searchInputLabels(knownInputs);
	return countableAnswers(knownInputs, declarations).map(({ uuid }) => ({
		id: `input:${uuid}`,
		label: `Search answer · ${label(uuid)}`,
		rows: term(input(uuid)),
	}));
}

export function hasCountableRelation(ctx: ExpressionEditContext): boolean {
	if (isSearchPromptConstraint(ctx.expressionContext.slot.slot)) {
		const declarations = ctx.expressionContext.profile.searchInputs;
		return (
			ctx.caseTypes.length > 0 ||
			countableAnswers(ctx.knownInputs, declarations).length > 0
		);
	}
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
		const answer = countableAnswers(
			ctx.knownInputs,
			ctx.expressionContext.profile.searchInputs,
		)[0];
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

interface CountSource {
	readonly id: string;
	readonly label: string;
	readonly rows: ExpressionOfKind<
		"cases" | "table-rows" | "locations" | "term"
	>;
}

function CountSourceSelect({
	groups,
	sourceId,
	available,
	onSelect,
}: {
	readonly groups: readonly CountSource[][];
	readonly sourceId: string;
	readonly available?: (option: CountSource) => boolean;
	readonly onSelect: (option: CountSource) => void;
}) {
	const [open, setOpen] = useState(false);
	const [focused, setFocused] = useState(false);
	// Select also matches typing on the focused trigger. Its hidden items
	// can stay mounted after blur, when they no longer need a verdict.
	const active = open || focused;
	const options = groups.flat();
	const chosen = options.find((option) => option.id === sourceId);
	const items = useMemo(
		() =>
			groups.flatMap((group) => {
				// A prompt can accept an answer count as a logical test while
				// refusing a case count. Within each group the source is already
				// in scope and the containing rule sees the same count shape.
				const disabled =
					active && group.length > 0 && available?.(group[0]) === false;
				return group.map(({ id, label }) => (
					<SelectItem key={id} value={id} disabled={disabled}>
						{label}
					</SelectItem>
				));
			}),
		[active, available, groups],
	);
	return (
		<Select
			value={chosen?.id ?? ""}
			onOpenChange={setOpen}
			onValueChange={(id) => {
				const next = options.find((option) => option.id === id);
				if (next && available?.(next) !== false) onSelect(next);
			}}
		>
			<SelectTrigger
				aria-label={available ? "What to count" : "Records to count"}
				onFocus={() => setFocused(true)}
				onBlur={() => setFocused(false)}
			>
				<SelectValue>{chosen?.label ?? "Choose records"}</SelectValue>
			</SelectTrigger>
			<SelectContent>{items}</SelectContent>
		</Select>
	);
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
	const declarations = ctx.expressionContext.profile.searchInputs;
	const { knownInputs } = ctx;
	const answers = useMemo(() => {
		if (!searchCheck) return [];
		return searchAnswerCountOptions(knownInputs, declarations);
	}, [searchCheck, knownInputs, declarations]);
	const groups: CountSource[][] = [
		answers,
		allCases && !singleCaseType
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
			: [],
		allCases || singleCaseType
			? kinds.map((type) => ({
					id: `case:${type.name}`,
					label: type.name,
					rows: typeRows(type.name),
				}))
			: [],
		searchSource
			? [
					{
						id: "places",
						label: "Places on this device",
						rows: { kind: "locations" as const, where: [] },
					},
				]
			: [],

		tables.map((table) => ({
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
	const offersProperty = (property: string) =>
		textProperties.some(({ name }) => name === property);
	// The case selector already edits this first test on a requirement.
	// Keep it in the saved query and in the paths of all later conditions.
	const typeSelected =
		slot === "search_input_required_when" &&
		requiredCaseType !== undefined &&
		rows.kind === "cases" &&
		deepEqual(rows.where[0], typeRows(requiredCaseType).where[0]);
	// The requirement's property picker rewrites the entire query. Only
	// use it when every saved condition survives a round trip through it.
	const simpleFilter =
		columnCount ||
		(requiredCaseType !== undefined &&
			deepEqual(rows, typeRows(requiredCaseType, propertyMatch)) &&
			(!propertyMatch ||
				(offersProperty(propertyMatch.property) &&
					(propertyMatch.match.kind === "text" ||
						offersProperty(propertyMatch.match.value)))));
	const setPropertyMatch = (
		property: string,
		match: PropertyMatch["match"],
	) => {
		if (requiredCaseType === undefined) return;
		onChange({
			...value,
			via: typeRows(
				requiredCaseType,
				property === "$any" ? undefined : { property, match },
			),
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
			<CountSourceSelect
				groups={groups}
				sourceId={sourceId}
				available={
					searchCheck
						? (option) =>
								ctx.admitExpressionChange?.(path, count(option.rows))
									?.admitted !== false
						: undefined
				}
				onSelect={(next) => {
					if (slot === "search_input_required_when" && next.id === sourceId)
						return;
					// Changing the source starts a new filter list. An answer has
					// no rows, while a case type starts with its type condition.
					conditionIdentity.stage(
						next.rows.kind === "term" ? [] : next.rows.where,
						{ kind: "reset" },
					);
					onChange({ ...value, via: next.rows });
				}}
			/>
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

			{simpleFilter && textProperties.length > 0 && (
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
			{!simpleFilter && rows.kind !== "term" && (
				<>
					{rows.where.map((condition, index) => {
						if (index === 0 && typeSelected) return null;
						return (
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
						);
					})}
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

function PropertyCountConditions({
	value,
	path,
	onChange,
	group,
}: CountCardProps & { readonly group: CountFilterGroup }) {
	const { expressionContext } = usePredicateEditContext();
	const { where } = group.source;
	const identity = useStableListIdentity(where);
	if (!where.length) return null;
	const scope = expressionRowScope(group.source, expressionContext);
	return (
		<FieldSet className="gap-2">
			<FieldLegend variant="label">{group.label}</FieldLegend>
			<WithCurrentCaseType
				caseType={scope?.kind === "case" ? (scope.caseType ?? "") : ""}
			>
				{where.map((condition, index) => (
					<PredicateFocusBoundary
						key={identity.keys[index]}
						value={condition}
						path={[...path, ...group.path, index]}
						onChange={(next) => {
							const updated = [...where];
							updated[index] = next;
							identity.stage(updated, { kind: "replace" });
							onChange(
								replaceExpressionNodeAtPath(value, [...group.path, index], {
									family: "predicate",
									value: next,
								}),
							);
						}}
					/>
				))}
			</WithCurrentCaseType>
		</FieldSet>
	);
}

export function CountCard(props: CountCardProps) {
	const property = restoredPropertyCount(props.value);
	if (property)
		return (
			<div className="space-y-3">
				<FieldDescription>{property.description}</FieldDescription>
				{property.groups.map((group) => (
					<PropertyCountConditions
						key={group.source.kind}
						{...props}
						group={group}
					/>
				))}
			</div>
		);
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
