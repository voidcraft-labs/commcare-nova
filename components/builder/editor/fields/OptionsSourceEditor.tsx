/**
 * The one source editor for select choices.
 *
 * A select persists exactly one required `optionsSource` arm. Inline choices
 * and Project-table choices are never parallel, nullable, dormant, or used as
 * fallbacks for one another. Switching arms is therefore staged locally and
 * replaces the complete source only when the author confirms a valid target;
 * Cancel leaves the committed source byte-for-byte untouched.
 */
"use client";

import { Icon } from "@iconify/react/offline";
import tablerFilter from "@iconify-icons/tabler/filter";
import { useCallback, useId, useMemo, useState } from "react";
import { useBuilderLookupCatalog } from "@/components/builder/lookup/catalogContext";
import { LookupChoiceNameOption } from "@/components/builder/lookup/LookupChoiceNameOption";
import { RejectionInline } from "@/components/builder/RejectionNotice";
import { firstComparisonDefault } from "@/components/builder/shared/cards/comparisonSeed";
import { editorAxesOf } from "@/components/builder/shared/editorAxes";
import type { EditorFormFieldDecl } from "@/components/builder/shared/formFieldPresentation";
import { LookupValuePicker } from "@/components/builder/shared/LookupValuePicker";
import { PredicateWorkbench } from "@/components/builder/shared/PredicateWorkbench";
import { XPathField } from "@/components/builder/XPathField";
import { Button } from "@/components/shadcn/button";
import { FieldError } from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import { Label } from "@/components/shadcn/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { lookupFilterEligibleFormFields } from "@/lib/doc/formFieldEntries";
import { useEffectiveCaseTypes } from "@/lib/doc/hooks/useCaseTypes";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useExpressionSlotContext } from "@/lib/doc/hooks/useExpressionSlotContext";
import { useFormFieldEntries } from "@/lib/doc/hooks/useFormFieldEntries";
import { useUserProperties } from "@/lib/doc/hooks/useUserCollections";
import {
	useExpressionEditorContext,
	useExpressionProjection,
	useParseFormExpression,
} from "@/lib/doc/hooks/useXPathSlots";
import {
	type AvailableCasesOptionsSource,
	availableCasePropertyMatchSchema,
	availableCasesOptionsSourceSchema,
	type CommitOutcome,
	type InlineOptionsSource,
	type LookupOptionsSource,
	type LookupTableId,
	type MultiSelectField,
	type QueriedOptionsSource,
	type SelectOptionsSource,
	type SingleSelectField,
} from "@/lib/domain";
import { authoredCasePropertyNameSchema } from "@/lib/domain/casePropertyName";
import type { Expression } from "@/lib/domain/expression";
import type { FieldEditorComponentProps } from "@/lib/domain/kinds";
import type { Platform } from "@/lib/domain/platforms";
import { webChoiceWidgetUsesLabels } from "@/lib/domain/questionDisplay";
import { useSelectedFormContext } from "@/lib/routing/hooks";
import { useCanEdit } from "@/lib/session/hooks";
import { CaseOptionsEditor } from "./CaseOptionsEditor";
import { OptionsEditorWidget } from "./OptionsEditor";
import {
	beginOptionsSource,
	caseChoicePropertyRefusal,
	completeLookupSource,
	type LookupSourceDraft,
	type SourceDraft,
	withoutFilter,
} from "./optionsSourceModel";

const INLINE = "inline";

/**
 * Generic across only the two select kinds. Both declare the same canonical
 * source union; a non-select field cannot type-check at this boundary.
 */
export function OptionsSourceEditor<
	F extends SingleSelectField | MultiSelectField,
>({ field, value, onChange }: FieldEditorComponentProps<F, "optionsSource">) {
	const modeId = useId();
	const caseStatusId = useId();
	const valueColumnSelectId = useId();
	const labelColumnSelectId = useId();
	const sortColumnSelectId = useId();
	const canEdit = useCanEdit();
	const catalog = useBuilderLookupCatalog();
	const platforms = useDeclaredPlatforms();
	const formContext = useSelectedFormContext();
	const formUuid = formContext?.form.uuid;
	const entries = useFormFieldEntries(formUuid ?? field.uuid);
	const caseTypes = useEffectiveCaseTypes();
	const userProperties = useUserProperties();
	const source = value as SelectOptionsSource;
	const [draft, setDraft] = useState<SourceDraft | null>(null);
	const [rejection, setRejection] = useState<string | null>(null);

	const tables = catalog.kind === "ready" ? catalog.definitions : [];
	const tablesById =
		catalog.kind === "ready"
			? catalog.byId
			: new Map<LookupTableId, (typeof tables)[number]>();
	const active = draft ?? source;
	const activeLookup = active.kind === "lookup" ? active : undefined;
	const table =
		activeLookup === undefined
			? undefined
			: tablesById.get(activeLookup.tableId);
	const tableScope =
		table === undefined
			? undefined
			: { tableId: table.id, columns: table.columns };
	const completeSource =
		active.kind === "lookup" ? completeLookupSource(active, table) : active;
	const expressionContext = useExpressionSlotContext(
		completeSource?.kind === "cases" || completeSource?.kind === "lookup"
			? { entity: "field", uuid: field.uuid, slot: "lookup_options_source" }
			: undefined,
		completeSource === undefined
			? undefined
			: {
					entity: "field",
					value: { ...field, optionsSource: completeSource },
				},
	);
	const formFields = useMemo<readonly EditorFormFieldDecl[]>(
		() =>
			formUuid === undefined
				? []
				: lookupFilterEligibleFormFields(entries, field.uuid).map((entry) => ({
						uuid: entry.uuid,
						id: entry.id,
						label: entry.label,
						dataType: entry.dataType,
					})),
		[entries, field.uuid, formUuid],
	);

	const commit = useCallback(
		(next: SelectOptionsSource) => {
			const outcome = onChange(next);
			setRejection(outcome.ok ? null : (outcome.messages[0] ?? null));
			if (outcome.ok) setDraft(null);
			return outcome;
		},
		[onChange],
	);

	const selectedSource =
		active.kind === "lookup" ? active.tableId : active.kind;

	const beginSource = (next: string | null): void => {
		const transition = beginOptionsSource(source, next, tables, caseTypes);
		if (transition.kind === "unchanged") return;
		if (transition.kind === "refused") {
			setRejection(transition.reason);
			return;
		}
		setRejection(null);
		setDraft(transition.draft);
	};

	const writeLookup = (next: LookupSourceDraft | LookupOptionsSource): void => {
		if (draft?.kind === "lookup") {
			setDraft(next);
			setRejection(null);
			return;
		}
		if (next.valueColumnId === undefined || next.labelColumnId === undefined) {
			setRejection(
				"Choose both the saved-value column and the display column.",
			);
			return;
		}
		commit({
			kind: "lookup",
			tableId: next.tableId,
			valueColumnId: next.valueColumnId,
			labelColumnId: next.labelColumnId,
			...(next.filter === undefined ? {} : { filter: next.filter }),
			...(next.sortColumnId === undefined
				? {}
				: { sortColumnId: next.sortColumnId }),
		});
	};

	const changeFilter = (next: Expression | undefined): void => {
		if (activeLookup === undefined) return;
		const identity = withoutFilter(activeLookup);
		writeLookup(next === undefined ? identity : { ...identity, filter: next });
	};

	const completeLookupDraft = useMemo(
		() => completeLookupSource(draft, table),
		[draft, table],
	);

	return (
		<div className="space-y-3" data-field-id="options-source">
			<div>
				<Label htmlFor={modeId} className="text-[13px]">
					Where the choices come from
				</Label>
				<Select<string>
					value={selectedSource}
					disabled={!canEdit}
					onValueChange={beginSource}
				>
					<SelectTrigger id={modeId} wrapValue className="mt-1 min-h-11 w-full">
						<SelectValue>
							{(selected) => {
								if (selected === INLINE) return "Options in this question";
								if (selected === "query") return "Query worker data";
								if (selected === "cases")
									return "Cases available to the worker";
								if (selected === "available-cases")
									return "All available cases";
								const selectedTable = tables.find(
									(candidate) => candidate.id === selected,
								);
								if (selectedTable !== undefined) return selectedTable.name;
								if (catalog.kind === "loading") {
									return "Loading Project data tables…";
								}
								if (catalog.kind === "error") {
									return "Project data tables didn't load";
								}
								return "A data table that is no longer available";
							}}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={INLINE}>Options in this question</SelectItem>
						<SelectItem value="cases">Cases available to the worker</SelectItem>
						<SelectItem value="query">Query worker data</SelectItem>
						{field.kind === "single_select" ? (
							<SelectItem value="available-cases">
								All available cases
							</SelectItem>
						) : null}
						{/* Keep a missing saved identity represented. Base UI otherwise
						 * treats catalog removal as a value change and restores the initial
						 * inline option, which would incorrectly stage a new source. */}
						{activeLookup !== undefined &&
						!tablesById.has(activeLookup.tableId) ? (
							<SelectItem value={activeLookup.tableId} disabled>
								A data table that is no longer available
							</SelectItem>
						) : null}
						{tables.map((candidate) => (
							<LookupChoiceNameOption
								key={candidate.id}
								value={candidate.id}
								name={candidate.tag}
								label={candidate.name}
								part="tag"
								slot="lookup_options_source"
								platforms={platforms}
							/>
						))}
					</SelectContent>
				</Select>
			</div>

			{platforms.includes("web-apps") && webChoiceWidgetUsesLabels(field) && (
				<p className="text-[12px] leading-snug text-nova-text-muted">
					When choices have the same label in Web Apps, selecting one saves the
					value of the first matching choice shown.
				</p>
			)}

			{catalog.kind === "loading" ? (
				<p
					role="status"
					className="text-[12px] leading-snug text-nova-text-muted"
				>
					Loading this Project's data-table definitions…
				</p>
			) : catalog.kind === "error" ? (
				<div
					role="alert"
					className="rounded-lg border border-nova-rose/30 bg-nova-rose/[0.06] p-3"
				>
					<p className="text-[13px] leading-relaxed text-nova-text-secondary">
						{catalog.message}
					</p>
					<Button
						type="button"
						variant="outline"
						className="mt-2"
						onClick={() => void catalog.retry()}
					>
						Try again
					</Button>
				</div>
			) : null}

			{active.kind === "inline" ? (
				<>
					<OptionsEditorWidget
						key={draft?.kind === "inline" ? "draft-inline" : "current-inline"}
						options={active.options}
						slotKeyBase={field.uuid}
						// A drafted list is not in the document yet, so its labels
						// have no slot to hold a calculated value in.
						fieldUuid={draft?.kind === "inline" ? undefined : field.uuid}
						onSave={(options) => {
							const next: InlineOptionsSource = { kind: "inline", options };
							if (draft?.kind === "inline") {
								setDraft(next);
								setRejection(null);
								return { ok: true };
							}
							return commit(next);
						}}
					/>
					{draft?.kind === "inline" ? (
						<div className="flex justify-end gap-2">
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									setDraft(null);
									setRejection(null);
								}}
							>
								Cancel
							</Button>
							<Button
								type="button"
								disabled={!canEdit || draft.options.length < 1}
								onClick={() => commit(draft)}
							>
								Use these options
							</Button>
						</div>
					) : null}
				</>
			) : active.kind === "cases" ? (
				<CaseOptionsEditor
					expressionContext={expressionContext}
					source={active}
					platforms={platforms}
					caseTypes={caseTypes}
					formContext={formContext}
					formFields={formFields}
					userProperties={userProperties}
					tables={tables}
					staged={draft?.kind === "cases"}
					onChange={(next) => {
						if (draft?.kind === "cases") setDraft(next);
						else commit(next);
					}}
					onCommit={() => commit(active)}
					onCancel={() => {
						setDraft(null);
						setRejection(null);
					}}
				/>
			) : active.kind === "query" ? (
				<div className="space-y-2">
					{(["rows", "rowLabel", "rowValue", "rowSort"] as const).map(
						(part) => (
							<ChoiceQueryExpression
								key={part}
								field={field}
								canEdit={canEdit}
								source={active}
								part={part}
								save={(next) => {
									setDraft(next);
									return { ok: true };
								}}
							/>
						),
					)}
					{draft?.kind === "query" && (
						<div className="flex gap-2">
							<Button variant="ghost" onClick={() => setDraft(null)}>
								Cancel
							</Button>
							<Button disabled={!canEdit} onClick={() => commit(active)}>
								Use these choices
							</Button>
						</div>
					)}
				</div>
			) : active.kind === "available-cases" ? (
				<div className="space-y-3">
					<p className="text-sm text-nova-text-secondary">
						Choose from cases restored for the worker across all case types.
						Each choice saves the case ID.
					</p>
					<div className="space-y-2">
						<Label htmlFor={caseStatusId}>Cases to offer</Label>
						<Select
							items={{
								all: "All available cases",
								open: "Open cases only",
								closed: "Closed cases only",
							}}
							value={active.status ?? "all"}
							onValueChange={(selection) => {
								if (
									selection !== "all" &&
									selection !== "open" &&
									selection !== "closed"
								)
									return;
								const next = { ...active };
								if (selection === "all") delete next.status;
								else next.status = selection;
								if (draft?.kind === "available-cases") setDraft(next);
								else commit(next);
							}}
						>
							<SelectTrigger id={caseStatusId} disabled={!canEdit}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all">All available cases</SelectItem>
								<SelectItem value="open">Open cases only</SelectItem>
								<SelectItem value="closed">Closed cases only</SelectItem>
							</SelectContent>
						</Select>
					</div>
					{(["labelProperty", "sortProperty"] as const).map((key) => {
						const id = modeId + key;
						const value = active[key] ?? "";
						const refusal = caseChoicePropertyRefusal(value, platforms);
						return (
							<div key={key} className="space-y-2">
								<Label htmlFor={id}>
									{key === "labelProperty"
										? "Choice label property"
										: "Sort property"}
								</Label>
								<Input
									id={id}
									value={value}
									placeholder={
										key === "labelProperty" ? "case_name" : "Device order"
									}
									disabled={!canEdit}
									aria-describedby={refusal ? `${id}-error` : undefined}
									aria-invalid={
										value !== "" &&
										(!!refusal ||
											!authoredCasePropertyNameSchema.safeParse(value).success)
									}
									onChange={(event) => {
										const next = { ...active };
										const property = event.currentTarget.value;
										if (property === "") delete next[key];
										else next[key] = property;
										setDraft(next);
									}}
								/>
								<FieldError id={`${id}-error`}>{refusal}</FieldError>
							</div>
						);
					})}
					<AvailableCasePropertyMatchEditor
						key={JSON.stringify(active.propertyMatch ?? null)}
						value={active.propertyMatch}
						platforms={platforms}
						canEdit={canEdit}
						onChange={(propertyMatch) => {
							const next = { ...active };
							if (propertyMatch === undefined) delete next.propertyMatch;
							else next.propertyMatch = propertyMatch;
							if (draft?.kind === "available-cases") setDraft(next);
							else commit(next);
						}}
					/>
					{draft?.kind === "available-cases" ? (
						<div className="flex justify-end gap-2">
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									setDraft(null);
									setRejection(null);
								}}
							>
								Cancel
							</Button>
							<Button
								type="button"
								disabled={
									!canEdit ||
									!availableCasesOptionsSourceSchema.safeParse(active)
										.success ||
									[
										active.labelProperty,
										active.sortProperty,
										active.propertyMatch?.property,
										active.propertyMatch?.alternateProperty,
									].some((name) => caseChoicePropertyRefusal(name, platforms))
								}
								onClick={() => commit(active)}
							>
								Use these cases
							</Button>
						</div>
					) : null}
				</div>
			) : table === undefined ? (
				catalog.kind === "ready" ? (
					<p
						role="alert"
						className="text-[13px] leading-relaxed text-nova-rose"
					>
						This question points at a data table that isn't in this Project
						anymore. Choose another table or author new inline options.
					</p>
				) : null
			) : (
				<>
					<LookupValuePicker
						questionChoice
						id={valueColumnSelectId}
						label="Value that gets saved"
						table={table}
						value={active.valueColumnId}
						disabled={!canEdit}
						names={{ slot: "lookup_options_source", platforms }}
						onChange={(read) => writeLookup({ ...active, valueColumnId: read })}
					/>
					<LookupValuePicker
						questionChoice
						id={labelColumnSelectId}
						label="Value people see"
						table={table}
						value={active.labelColumnId}
						disabled={!canEdit}
						names={{ slot: "lookup_options_source", platforms }}
						onChange={(read) => writeLookup({ ...active, labelColumnId: read })}
					/>
					<LookupValuePicker
						questionChoice
						id={sortColumnSelectId}
						table={table}
						value={active.sortColumnId}
						label="Order of the choices"
						disabled={!canEdit}
						names={{ slot: "lookup_options_source", platforms }}
						defaultChoice={{
							label: "The table's row order",
							select: () => {
								const { sortColumnId: _sort, ...rest } = active;
								writeLookup(rest);
							},
						}}
						onChange={(read) => writeLookup({ ...active, sortColumnId: read })}
					/>

					<div className="space-y-3 rounded-lg border border-nova-border bg-nova-elevated p-3">
						<p className="flex items-start gap-2 text-[13px] font-medium text-nova-text">
							<Icon
								icon={tablerFilter}
								width="16"
								height="16"
								className="mt-0.5 shrink-0 text-nova-text-muted"
								aria-hidden="true"
							/>
							Rows people can choose
						</p>
						{expressionContext === undefined ? (
							<p role="status" className="text-[13px] text-nova-text-muted">
								Choose the saved-value and display columns to add a row rule.
							</p>
						) : active.filter === undefined ? (
							<>
								<p className="text-[13px] leading-relaxed text-nova-text-secondary">
									Every row of “{table.name}” is offered. Add a rule to match
									this table's columns against an earlier answer, fixed value,
									or current-user information.
								</p>
								{table.columns.length === 0 ? (
									<p
										role="status"
										className="text-[12px] leading-snug text-nova-text-muted"
									>
										Add a column to this table before authoring a row rule.
									</p>
								) : canEdit ? (
									<Button
										type="button"
										variant="ghost"
										className="nova-add-slot w-full"
										onClick={() => {
											if (tableScope === undefined) return;
											changeFilter(
												firstComparisonDefault({
													expressionContext,
													caseTypes,
													currentCaseType: "",
													knownInputs: [],
													userProperties,
													formFields,
													lookupTables: tables,
													...editorAxesOf(expressionContext, tables),
												}),
											);
										}}
									>
										Add row rule
									</Button>
								) : null}
							</>
						) : (
							<>
								<p className="text-[13px] leading-relaxed text-nova-text-secondary">
									Only matching rows are offered. These choices are built before
									there is a case row or a search screen, so case data and
									case-search answers are unavailable here, as are later answers
									and answers inside a child or sibling repeat.
								</p>
								<fieldset disabled={!canEdit} className="contents">
									<PredicateWorkbench
										expressionContext={expressionContext}
										value={active.filter}
										onChange={changeFilter}
										onRemoveRoot={() => changeFilter(undefined)}
										removeRootLabel="Offer every row"
										rootLabel="Row rule"
										caseTypes={caseTypes}
										currentCaseType=""
										knownInputs={[]}
										userProperties={userProperties}
										formFields={formFields}
										lookupTables={tables}
									/>
								</fieldset>
							</>
						)}
					</div>

					{draft?.kind === "lookup" ? (
						<div className="flex justify-end gap-2">
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									setDraft(null);
									setRejection(null);
								}}
							>
								Cancel
							</Button>
							<Button
								type="button"
								disabled={!canEdit || completeLookupDraft === undefined}
								onClick={() => {
									if (completeLookupDraft !== undefined) {
										commit(completeLookupDraft);
									}
								}}
							>
								Use this table
							</Button>
						</div>
					) : null}
				</>
			)}

			<RejectionInline message={rejection} />
		</div>
	);
}

const QUERY_PARTS = {
	rows: ["choice_rows", "Choice rows"],
	rowLabel: ["choice_row_label", "Choice label"],
	rowValue: ["choice_row_value", "Saved value"],
	rowSort: ["choice_row_sort", "Sort value (optional)"],
} as const;

function ChoiceQueryExpression({
	field,
	source,
	canEdit,
	part,
	save,
}: {
	field: SingleSelectField | MultiSelectField;
	source: QueriedOptionsSource;
	canEdit: boolean;
	part: keyof typeof QUERY_PARTS;
	save: (next: QueriedOptionsSource) => CommitOutcome;
}) {
	const [slotName, label] = QUERY_PARTS[part];
	const slot = { entity: "field", uuid: field.uuid, slot: slotName } as const;
	const candidate = {
		entity: "field",
		value: { ...field, optionsSource: source },
	} as const;
	const projection = useExpressionProjection(source[part], slot, candidate);
	const parse = useParseFormExpression(slot, candidate);
	const context = useExpressionEditorContext(slot, candidate);
	return (
		<div>
			<span>{label}</span>
			<XPathField
				value={projection.text}
				getEditorContext={context}
				onSave={
					!canEdit
						? undefined
						: (text) => {
								if (!text.trim() && part === "rowSort") {
									const { rowSort: _sort, ...rest } = source;
									return save(rest);
								}
								return save({ ...source, [part]: parse(text) });
							}
				}
			/>
		</div>
	);
}

function AvailableCasePropertyMatchEditor({
	value,
	platforms,
	canEdit,
	onChange,
}: {
	value: AvailableCasesOptionsSource["propertyMatch"];
	platforms: readonly Platform[];
	canEdit: boolean;
	onChange: (value: AvailableCasesOptionsSource["propertyMatch"]) => void;
}) {
	const [property, setProperty] = useState(value?.property ?? "");
	const [text, setText] = useState(value?.text ?? "");
	const [alternateText, setAlternateText] = useState(
		value?.alternateText ?? "",
	);
	const [alternateProperty, setAlternateProperty] = useState(
		value?.alternateProperty ?? "",
	);
	const [requireBoth, setRequireBoth] = useState(value?.requireBoth === true);
	const propertyId = useId();
	const valueId = useId();
	const alternatePropertyId = useId();
	const alternateValueId = useId();
	const requirementsId = useId();
	const both = requireBoth && alternateText !== "";
	const refusal = caseChoicePropertyRefusal(property, platforms);
	const alternateRefusal = caseChoicePropertyRefusal(
		alternateProperty,
		platforms,
	);
	const match = availableCasePropertyMatchSchema.safeParse({
		property,
		text,
		...(alternateText !== "" && { alternateText }),
		...(alternateProperty !== "" && { alternateProperty }),
		...(both && { requireBoth: true }),
	});
	return (
		<div className="space-y-2">
			<Label htmlFor={propertyId}>Match a case property</Label>
			<Input
				id={propertyId}
				value={property}
				aria-invalid={!!refusal}
				aria-describedby={refusal ? `${propertyId}-error` : undefined}
				disabled={!canEdit}
				onChange={(event) => setProperty(event.currentTarget.value)}
			/>
			<FieldError id={`${propertyId}-error`}>{refusal}</FieldError>
			<Label htmlFor={valueId}>Stored value</Label>
			<Input
				id={valueId}
				value={text}
				disabled={!canEdit}
				onChange={(event) => setText(event.currentTarget.value)}
			/>
			<Label htmlFor={alternatePropertyId}>
				{both ? "Other property" : "Other property (optional)"}
			</Label>
			<Input
				id={alternatePropertyId}
				value={alternateProperty}
				aria-invalid={!!alternateRefusal}
				aria-describedby={
					alternateRefusal ? `${alternatePropertyId}-error` : undefined
				}
				disabled={!canEdit}
				onChange={(event) => setAlternateProperty(event.currentTarget.value)}
			/>
			<FieldError id={`${alternatePropertyId}-error`}>
				{alternateRefusal}
			</FieldError>
			<Label htmlFor={alternateValueId}>Other stored value (optional)</Label>
			<Input
				id={alternateValueId}
				value={alternateText}
				disabled={!canEdit}
				onChange={(event) => setAlternateText(event.currentTarget.value)}
			/>
			{alternateText !== "" && (
				<>
					<Label htmlFor={requirementsId}>Which values need to match?</Label>
					<Select
						value={requireBoth ? "both" : "either"}
						items={{ either: "Either value", both: "Both values" }}
						onValueChange={(next) => setRequireBoth(next === "both")}
						disabled={!canEdit}
					>
						<SelectTrigger id={requirementsId}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="either">Either value</SelectItem>
							<SelectItem value="both">Both values</SelectItem>
						</SelectContent>
					</Select>
				</>
			)}
			<div className="flex gap-2">
				<Button
					type="button"
					variant="outline"
					disabled={
						!canEdit ||
						!match.success ||
						!!refusal ||
						!!alternateRefusal ||
						(value?.property === property &&
							value?.text === text &&
							(value.alternateText ?? "") === alternateText &&
							(value.alternateProperty ?? "") === alternateProperty &&
							(value.requireBoth === true) === both)
					}
					onClick={() => {
						if (match.success) onChange(match.data);
					}}
				>
					Apply filter
				</Button>
				{value ? (
					<Button
						type="button"
						variant="ghost"
						disabled={!canEdit}
						onClick={() => onChange(undefined)}
					>
						Clear filter
					</Button>
				) : null}
			</div>
		</div>
	);
}
