// components/builder/case-list-config/cards/column/CalculatedColumnCard.tsx
//
// Renders the `calculated` Column kind: an author-defined
// `Expression` that yields a derived per-row value
// (e.g. "days since last visit", "concatenated full name").
// Calculated columns have NO `field` slot; the expression is the
// source. The wire emitter lowers the expression into a Postgres
// expression / on-device XPath fragment.
//
// Slots:
//   - `header`: column display label.
//   - `expression`: a `Expression` AST edited through the
//     shared `ExpressionCardEditor`. Cross-family recursion (`if.cond`
//     / `count.where` carrying Expression operands) flows naturally
//     through that editor's existing context plumbing.
//
// Header + expression are the only authored fields. The card mounts
// inside `ColumnEditor`'s kind-dispatch alongside the other column
// cards, so the surrounding `CardShell` chrome (icon / kind label /
// kind-replace menu) is identical to every other kind's card.

"use client";
import { v4 } from "uuid";
import {
	INSPECTOR_LABEL_CLS,
	SegmentedRow,
} from "@/components/builder/inspector/inspectorChrome";
import { ExpressionSlotEditor } from "@/components/builder/shared/ExpressionSlotEditors";
import { BlurCommitTextInput } from "@/components/builder/shared/primitives/BlurCommitTextInput";
import { Button } from "@/components/shadcn/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { deepEqual } from "@/lib/doc/deepEqual";
import { columnExpressionOptions } from "@/lib/doc/hooks/predicateVerdicts";
import { useAppSettings } from "@/lib/doc/hooks/useAppSettings";
import { useModule } from "@/lib/doc/hooks/useEntity";
import type { Column } from "@/lib/domain";
import {
	type Expression,
	literal,
	term,
	walkExpressionNodes,
} from "@/lib/domain/expression";
import {
	readsSearchInstance,
	resolveSearchResultDetailText,
	searchResultAlwaysReadsAnswer,
	searchResultCalculationCanRun,
	searchResultCalculationNeedsWebApps,
} from "@/lib/domain/searchResultDetail";
import { asUuid } from "@/lib/domain/uuid";
import type { ColumnEditContext } from "../../columnEditorSchemas";
import { deriveSearchInputDecl } from "../../searchInputResolution";

interface CalculatedColumnCardProps {
	readonly value: Extract<Column, { kind: "calculated" }>;
	readonly onChange: (next: Column) => void;
	readonly ctx: ColumnEditContext;
	readonly errors?: readonly string[];
}

/**
 * Calculated column card. Routes every mutation through
 * `calculatedColumn` so the constructed shape always matches the
 * schema. Mounts the shared `ExpressionCardEditor` for the
 * expression slot: the same editor surface every other
 * Expression authoring site uses, so a calc-column's
 * expression UI is identical to (e.g.) a search-input's default
 * value editor.
 */
export function CalculatedColumnCard({
	value,
	onChange,
	ctx,
}: CalculatedColumnCardProps) {
	const appSettings = useAppSettings();
	const module = useModule(ctx.moduleUuid);
	const expressionOptions = columnExpressionOptions(value, ctx.searchPlacement);
	const searchResult = value.searchResultDetail;
	const resultCalculation = value.searchResultCalculation;
	const needsSearch =
		ctx.searchPlacement?.opensWithoutInlineSearch &&
		readsSearchInstance(value.expression);
	const cannotRestore =
		needsSearch ||
		(ctx.searchPlacement?.activeInlineSearch &&
			appSettings.runsOnlyOn !== "web-apps" &&
			searchResultAlwaysReadsAnswer(value.expression));
	// The imported property spelling would override a new Results formula.
	const { inlineResultProperty: _inlineResultProperty, ...ordinary } = value;
	const canOffer = (calculation: NonNullable<typeof resultCalculation>) =>
		module &&
		searchResultCalculationCanRun(module, {
			...ordinary,
			searchResultCalculation: calculation,
		}) &&
		(appSettings.runsOnlyOn === "web-apps" ||
			!searchResultCalculationNeedsWebApps(module, calculation));
	const proposedResult = { expression: value.expression };
	const canAddResultCalculation =
		!resultCalculation && !needsSearch && canOffer(proposedResult);
	const searchOnlyCalculation =
		resultCalculation === undefined
			? undefined
			: { ...resultCalculation, searchOnly: true as const };
	const canLimitToSearch =
		searchOnlyCalculation && canOffer(searchOnlyCalculation);
	const searchPrompt =
		searchResult && "prefix" in searchResult ? searchResult : undefined;
	const boundPromptUuid =
		searchPrompt && "inputUuid" in searchPrompt
			? searchPrompt.inputUuid
			: undefined;
	const unboundInputName =
		searchPrompt && "unboundInputName" in searchPrompt
			? searchPrompt.unboundInputName
			: undefined;
	const onList =
		value.visibleInDetail === false && value.visibleInList !== false;
	const resultText =
		searchResult && "text" in searchResult ? searchResult.text : undefined;
	const detailColumn =
		value.visibleInList === false
			? { ...value, notOnList: true as const }
			: value;
	const offered = (module?.caseListConfig?.searchInputs ?? []).filter(
		(prompt) =>
			module &&
			resolveSearchResultDetailText({ appSettings }, module, detailColumn, {
				inputUuid: prompt.uuid,
				prefix: searchPrompt?.prefix ?? "",
				suffix: searchPrompt?.suffix ?? "",
				...(onList && { onList: true }),
			}),
	);
	const canSetResultText =
		module &&
		resolveSearchResultDetailText({ appSettings }, module, detailColumn, {
			text: resultText ?? "",
		}) !== undefined;
	const selectedPrompt = offered.find(
		(prompt) => prompt.uuid === boundPromptUuid,
	);
	const localText =
		value.expression.kind === "term" &&
		value.expression.term.kind === "literal" &&
		typeof value.expression.term.value === "string"
			? value.expression.term.value
			: undefined;
	const usesDefaultHeader = value.header.trim() === "";
	const setHeader = (header: string) => onChange({ ...value, header });
	const setExpression = (expression: Expression) =>
		onChange({
			...(deepEqual(expression, value.expression) ? value : ordinary),
			expression,
		});
	const { showAs, texts, ...plain } = ordinary;
	const used = new Set<string>();
	for (const calculation of [value.expression, resultCalculation?.expression]) {
		if (!calculation) continue;
		walkExpressionNodes(calculation, (node) => {
			if (node.kind === "case-text") used.add(node.textUuid);
		});
	}
	const pieces = texts ?? [];

	return (
		<div className="space-y-4">
			{pieces.length === 0 && searchResult === undefined && (
				<SegmentedRow
					legend="Show as"
					options={[
						{ value: "plain", label: "Plain text" },
						{ value: "formatted-text", label: "Formatted text" },
						{ value: "translated", label: "Translated text" },
					]}
					value={texts !== undefined ? "translated" : (showAs ?? "plain")}
					onChange={(mode) => {
						if (mode === "translated") onChange({ ...plain, texts: [] });
						else if (mode === "formatted-text")
							onChange({ ...plain, showAs: mode });
						else onChange(value.inlineResultProperty ? value : plain);
					}}
				/>
			)}
			<div className="[&_input]:!text-[14px]">
				<div className="mb-2 flex items-baseline justify-between gap-3">
					<div className={INSPECTOR_LABEL_CLS}>Label</div>
					{usesDefaultHeader ? (
						<span className="text-[12px] leading-4 text-nova-text-muted">
							Default
						</span>
					) : null}
				</div>
				<BlurCommitTextInput
					value={usesDefaultHeader ? "Calculated value" : value.header}
					onCommit={setHeader}
					ariaLabel="Display label"
				/>
			</div>
			{texts !== undefined && (
				<div className="space-y-2">
					<div className={INSPECTOR_LABEL_CLS}>Translated text</div>
					{pieces.map((piece, index) => (
						<div key={piece.uuid} className="flex items-center gap-2">
							<BlurCommitTextInput
								ariaLabel={`Translated text ${index + 1}`}
								value={piece.label}
								onCommit={(label) =>
									onChange({
										...value,
										texts: pieces.map((item) =>
											item.uuid === piece.uuid ? { ...item, label } : item,
										),
									})
								}
							/>
							<Button
								variant="ghost"
								type="button"
								disabled={used.has(piece.uuid)}
								title={
									used.has(piece.uuid)
										? "This calculation uses this text"
										: undefined
								}
								aria-label={`Remove text ${index + 1}`}
								onClick={() =>
									onChange({
										...value,
										texts: pieces.filter((item) => item.uuid !== piece.uuid),
									})
								}
							>
								Remove
							</Button>
						</div>
					))}
					<Button
						variant="outline"
						type="button"
						onClick={() =>
							onChange({
								...value,
								texts: [...pieces, { uuid: asUuid(v4()), label: "" }],
							})
						}
					>
						Add translated text
					</Button>
				</div>
			)}
			{!resultCalculation &&
				(offered.length > 0 ||
					canSetResultText ||
					searchResult !== undefined) && (
					<div className="space-y-3">
						<div className={INSPECTOR_LABEL_CLS}>Submitted Search answer</div>
						<Select
							value={
								boundPromptUuid ??
								(unboundInputName !== undefined
									? "unbound"
									: resultText === undefined
										? "none"
										: "text")
							}
							onValueChange={(inputUuid) => {
								if (inputUuid === "none") {
									const { searchResultDetail: _branch, ...ordinary } = value;
									onChange(ordinary);
									return;
								}
								if (inputUuid === "text") {
									onChange({
										...detailColumn,
										searchResultDetail: { text: resultText ?? "" },
									});
									return;
								}
								const prompt = offered.find((item) => item.uuid === inputUuid);
								if (prompt)
									onChange({
										...detailColumn,
										searchResultDetail: {
											inputUuid: prompt.uuid,
											prefix: searchPrompt?.prefix ?? "",
											suffix: searchPrompt?.suffix ?? "",
											...(onList && { onList: true }),
											...(searchPrompt &&
												"explicitString" in searchPrompt &&
												searchPrompt.explicitString && {
													explicitString: true,
												}),
										},
									});
							}}
						>
							<SelectTrigger aria-label="Submitted Search answer">
								<SelectValue>
									{selectedPrompt?.label ??
										unboundInputName ??
										(resultText === undefined ? "None" : "Fixed text")}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="none">None</SelectItem>
								{unboundInputName !== undefined && (
									<SelectItem value="unbound" disabled>
										{unboundInputName}
									</SelectItem>
								)}
								{canSetResultText && (
									<SelectItem value="text">Fixed text</SelectItem>
								)}
								{offered.map((prompt) => (
									<SelectItem key={prompt.uuid} value={prompt.uuid}>
										{prompt.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{searchResult && (
							<div className="space-y-2">
								{resultText !== undefined && (
									<BlurCommitTextInput
										ariaLabel="Text on Search results"
										value={resultText}
										onCommit={(text) =>
											onChange({ ...value, searchResultDetail: { text } })
										}
									/>
								)}
								{searchPrompt && (
									<>
										<BlurCommitTextInput
											ariaLabel="Text before the answer"
											value={searchPrompt.prefix}
											onCommit={(prefix) =>
												onChange({
													...value,
													searchResultDetail: { ...searchPrompt, prefix },
												})
											}
										/>
										<BlurCommitTextInput
											ariaLabel="Text after the answer"
											value={searchPrompt.suffix}
											onCommit={(suffix) =>
												onChange({
													...value,
													searchResultDetail: { ...searchPrompt, suffix },
												})
											}
										/>
									</>
								)}
								{!onList && (
									<>
										<div className={INSPECTOR_LABEL_CLS}>Saved alternative</div>
										<BlurCommitTextInput
											ariaLabel="Saved alternative"
											value={localText ?? ""}
											onCommit={(text) => setExpression(term(literal(text)))}
										/>
										<p className="text-xs text-nova-text-muted">
											Choosing None restores this text.
											{searchPrompt &&
												" If the worker skips the prompt, only the text around the answer appears."}
										</p>
									</>
								)}
							</div>
						)}
					</div>
				)}
			{searchResult === undefined && !resultCalculation?.searchOnly && (
				<div className="space-y-3 rounded-lg border border-white/[0.04] bg-nova-deep/30 p-3.5">
					<div className={INSPECTOR_LABEL_CLS}>
						{resultCalculation ? "Saved alternative" : "Calculation"}
					</div>
					{resultCalculation && (
						<p className="text-xs text-nova-text-muted">
							CommCare uses the Search calculation even for local cases.
							Removing the Search calculation restores this value.
						</p>
					)}
					{ctx.moduleUuid === undefined ? (
						<p role="status">This field is no longer available.</p>
					) : (
						<ExpressionSlotEditor
							{...expressionOptions}
							slot={{
								entity: "module",
								uuid: ctx.moduleUuid,
								slot: "case_list_column_expression",
								member: { columnUuid: value.uuid },
							}}
							candidate={{ entity: "column", value }}
							value={value.expression}
							onChange={setExpression}
							caseTypes={ctx.caseTypes}
							currentCaseType={ctx.currentCaseType}
							userProperties={ctx.userProperties}
						/>
					)}
				</div>
			)}
			{canAddResultCalculation && (
				<Button
					type="button"
					variant="outline"
					onClick={() =>
						onChange({ ...ordinary, searchResultCalculation: proposedResult })
					}
				>
					Add calculation for Search results
				</Button>
			)}
			{resultCalculation && ctx.moduleUuid !== undefined && (
				<div className="space-y-3 rounded-lg border border-white/[0.04] bg-nova-deep/30 p-3.5">
					<div className={INSPECTOR_LABEL_CLS}>
						Calculation on Search results
					</div>
					<ExpressionSlotEditor
						{...expressionOptions}
						slot={{
							entity: "module",
							uuid: ctx.moduleUuid,
							slot: "case_list_column_expression",
							member: { columnUuid: value.uuid, branch: "search-result" },
						}}
						candidate={{ entity: "column", value }}
						knownInputs={(module?.caseListConfig?.searchInputs ?? [])
							.filter((input) => input.kind !== "address")
							.map(deriveSearchInputDecl)}
						value={resultCalculation.expression}
						onChange={(expression) =>
							onChange({
								...value,
								searchResultCalculation: { ...resultCalculation, expression },
							})
						}
						caseTypes={ctx.caseTypes}
						currentCaseType={ctx.currentCaseType}
						userProperties={ctx.userProperties}
					/>
					{resultCalculation.searchOnly ? (
						<Button
							type="button"
							variant="outline"
							onClick={() => {
								const { searchOnly: _searchOnly, ...withFallback } =
									resultCalculation;
								onChange({ ...value, searchResultCalculation: withFallback });
							}}
						>
							Include a saved alternative
						</Button>
					) : (
						canLimitToSearch && (
							<Button
								type="button"
								variant="outline"
								onClick={() =>
									onChange({
										...ordinary,
										searchResultCalculation: searchOnlyCalculation,
									})
								}
							>
								Publish only the Search calculation
							</Button>
						)
					)}
					<Button
						type="button"
						variant="ghost"
						disabled={cannotRestore}
						onClick={() => {
							const { searchResultCalculation: _removed, ...next } = value;
							onChange(next);
						}}
					>
						Remove Search calculation
					</Button>
					{cannotRestore && (
						<p className="text-xs text-nova-text-muted">
							{needsSearch
								? "This column can open without Search. You can use a case property in the saved alternative before removing the Search calculation."
								: "Android can’t read this Search answer. You can use a case property in the saved alternative before removing the Search calculation."}
						</p>
					)}
				</div>
			)}
		</div>
	);
}
