// components/builder/case-list-config/cards/column/ColumnFieldRow.tsx
//
// Shared "field + header" row used by the six field-bearing column
// cards (`plain`, `date`, `phone`, `id-mapping`, `image-map`,
// `interval`). The `calculated` arm has no `field` slot: the
// expression is the source, so it skips this row and renders
// header + expression directly. Factoring the field/header pair
// keeps the per-card body focused on the kind-specific extras (date
// pattern, threshold, mapping table) rather than re-implementing
// the same two inputs six times.
//
// Wraps:
//   - Property picker (`PropertyPicker`) constrained by the kind's
//     `applicableForProperty` predicate. Surfaces an inline error
//     when the resolved property's data type doesn't satisfy the
//     kind: e.g. Late Flag on a text-typed property.
//   - A "From" picker over the case the information is read from: this
//     case, or a case above it through the catalog's parent chain (and the
//     column's own walk, where it names another link). The property picker
//     then lists that case type's properties.
//   - Header text input via the shared `BlurCommitTextInput`
//     primitive at `primitives/BlurCommitTextInput.tsx`. Plain
//     text; commits on blur. CommCare allows any header string at
//     the wire layer, so the row enforces no client-side rejection.
//
// Validity: per-row applicability errors flow through the
// `errors` prop into the inline error surface. The surrounding
// card mounts inside `PredicateEditProvider` so the
// `PropertyPicker` reads `currentCaseType` from the same context
// that drives the predicate / expression editors. A column-only
// surface (no Expression / Expression provider available) must
// mount its own provider: the top-level `ColumnEditor` handles
// this.

"use client";
import { useId, useMemo, useState } from "react";
import { INSPECTOR_LABEL_CLS } from "@/components/builder/inspector/inspectorChrome";
import { useEditorVocabulary } from "@/components/builder/shared/editorContext";
import { BlurCommitTextInput } from "@/components/builder/shared/primitives/BlurCommitTextInput";
import { InlineError } from "@/components/builder/shared/primitives/CardShell";
import { PropertyPicker } from "@/components/builder/shared/primitives/PropertyPicker";
import { Button } from "@/components/shadcn/button";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	type CaseListOrderProperty,
	type CaseProperty,
	type ColumnVia,
	columnPropertyCaseType,
	type PropertyColumn,
	sameColumnVia,
} from "@/lib/domain";
import { CASE_LIST_LINK_NAME_PATTERN } from "@/lib/domain/caseRelations";
import { propertiesReachedByColumn } from "@/lib/domain/columnRelation";
import { platformPickerLine } from "@/lib/domain/platforms";
import { propertyDisplayLabelForName } from "@/lib/domain/propertyDisplay";
import { columnSources } from "../../columnSources";
import {
	type ColumnPropertyContext,
	columnPropertyIssue,
	plainColumnDisplay,
	SAVED_FIELD_SORT_REASON,
} from "../../seeds";

const COLUMN_NAME_HINT =
	"CommCare HQ can’t keep this property name in a case list field. You can choose another property or use a calculated value.";

function issueLine(issue: NonNullable<ReturnType<typeof columnPropertyIssue>>) {
	if (issue === "saved-field-sort") return SAVED_FIELD_SORT_REASON;
	if (issue === "other-row")
		return "This information isn’t available for every case that uses this field. You can choose another property.";
	return issue === "field" ? COLUMN_NAME_HINT : platformPickerLine(issue);
}

interface ColumnFieldRowProps {
	readonly column: PropertyColumn;
	readonly context: ColumnPropertyContext;
	/** Fired when the user picks a property from the dropdown. */
	readonly onFieldChange: (next: string) => void;
	/** Fired when the user commits a new header on blur. */
	readonly onHeaderChange: (next: string) => void;
	/** Optional dropdown filter narrowing the picker's content
	 *  (text-shaped for Phone, date-typed for Date / Interval).
	 *  Plain / ID-Mapping pass no filter so every property
	 *  surfaces. */
	readonly propertyFilter?: (p: CaseProperty) => boolean;
	/** Inline error rows surfaced beneath the picker: typically
	 *  the kind-vs-property-type applicability mismatch hint. */
	readonly errors?: readonly string[];
	/** Reading from another case keeps the property where it still fits. */
	readonly onSourceChange?: (
		via: ColumnVia | undefined,
		field: string,
		readFrom?: "worker-record",
		showOwner?: "name",
	) => void;
}

type Source = Pick<PropertyColumn, "via" | "readFrom">;

// Choosing a different case can require a second choice. Keep both local
// until the author picks the property, even for a link typed by name.
interface SourceDraft {
	readonly column: PropertyColumn;
	readonly origin: string | undefined;
	readonly caseType: string | undefined;
	readonly destination?: Source;
	readonly link?: string;
	readonly property?: string;
}

/**
 * Field + header pair shared by every column card. The picker
 * surfaces the kind's applicable properties; the header input
 * commits on blur.
 */
export function ColumnFieldRow({
	column,
	context,
	onFieldChange,
	onHeaderChange,
	propertyFilter,
	errors,
	onSourceChange,
}: ColumnFieldRowProps) {
	const { field, header, via, readFrom, showOwner } = column;
	const [draft, setDraft] = useState<SourceDraft>();
	const destination = draft?.destination;
	const selected = destination ?? column;
	const link = draft?.link ?? "";
	const propertyName = draft?.property ?? "";
	const id = useId();
	const fieldInvalid = errors !== undefined && errors.length > 0;
	const { caseTypes, currentCaseType } = useEditorVocabulary();
	const projectProse = useProseProjection();
	const sources = useMemo(
		() => columnSources(currentCaseType, caseTypes, selected.via),
		[currentCaseType, caseTypes, selected.via],
	);
	const source =
		sources.find(
			(one) =>
				one.readFrom === selected.readFrom &&
				sameColumnVia(one.via, selected.via),
		) ?? sources[0];
	const readCaseType = source.caseType;
	const startingPoint = {
		column,
		origin: currentCaseType,
		caseType: readCaseType,
	};
	const stale =
		draft !== undefined &&
		(draft.column !== column ||
			draft.origin !== currentCaseType ||
			draft.caseType !== readCaseType);
	const sourceProperties = (one: Source) =>
		propertiesReachedByColumn(one, currentCaseType, caseTypes, field);
	const issueFor = (property: CaseListOrderProperty, one: Source) =>
		columnPropertyIssue(
			property,
			column.kind === "plain"
				? plainColumnDisplay(column, property, context, one.via, one.readFrom)
				: column,
			context,
			one.via,
			one.readFrom,
		);
	const canChoose = (property: CaseProperty, one: Source) =>
		!issueFor(property, one) && (propertyFilter?.(property) ?? true);
	// Two links to the same case on this screen may reach different
	// cases from the other screen. Only share identical destinations.
	const byName = new Map(caseTypes.map((type) => [type.name, type]));
	const linked = new Map<string, boolean>();
	const offersFields = (one: (typeof sources)[number]) => {
		if (one.caseType === undefined) return false;
		const key =
			one.via &&
			JSON.stringify([
				one.caseType,
				context.otherRows?.(one.via).map((row) => row.key),
			]);
		const known = key === undefined ? undefined : linked.get(key);
		if (known !== undefined) return known;
		const available =
			byName
				.get(one.caseType)
				?.properties.some((property) => canChoose(property, one)) ?? false;
		if (key !== undefined) linked.set(key, available);
		return available;
	};
	// Only the saved source owns the current label. A pending source
	// offers its own eligible properties with no implicit selection.
	const savedProperties = sourceProperties(column);
	const properties = (
		destination ? sourceProperties(source) : savedProperties
	).filter((property) => {
		if (!destination && property.name === field) return true;
		const issue = issueFor(property, source);
		return issue !== "field" && issue !== "other-row";
	});
	const nameIssue = issueFor({ name: propertyName }, source);
	const chooseProperty = (next: string) => {
		if (stale) return;
		if (destination)
			onSourceChange?.(
				destination.via,
				next,
				destination.readFrom,
				next === field ? showOwner : undefined,
			);
		else if (showOwner && next !== field && onSourceChange)
			onSourceChange(via, next, readFrom);
		else onFieldChange(next);
		setDraft(undefined);
	};
	const changeSource = (next: Source) => {
		if (stale || !onSourceChange) return;
		if (
			sourceProperties(next).some((p) => p.name === field && canChoose(p, next))
		) {
			onSourceChange(next.via, field, next.readFrom, showOwner);
			setDraft(undefined);
		} else {
			setDraft({
				...startingPoint,
				destination: next,
				caseType: columnPropertyCaseType(next, currentCaseType, caseTypes),
			});
		}
	};
	const chooseSource = (key: string | null) => {
		if (key === "add-link") {
			setDraft({ ...startingPoint, link: "" });
			return;
		}
		const next = sources.find((one) => one.key === key);
		if (next) changeSource(next);
	};
	const linkValid =
		CASE_LIST_LINK_NAME_PATTERN.test(link) &&
		(via !== undefined || link !== "user");
	const newLink =
		draft?.link !== undefined && linkValid
			? ([...(via ?? []), { identifier: link }] as ColumnVia)
			: undefined;
	const canLink =
		newLink &&
		sourceProperties({ via: newLink }).some((property) =>
			canChoose(property, { via: newLink }),
		);

	const inheritedHeader = propertyDisplayLabelForName(
		field,
		savedProperties,
		projectProse,
	);
	const usesInheritedHeader = header.trim() === "";
	return (
		<div className="space-y-4 [&_button]:!text-[14px] [&_input]:!text-[14px]">
			{onSourceChange !== undefined && currentCaseType !== undefined ? (
				<div>
					<div className={`mb-2 ${INSPECTOR_LABEL_CLS}`}>From</div>
					<Select
						value={source.key}
						onValueChange={chooseSource}
						disabled={draft !== undefined}
					>
						<SelectTrigger
							className="min-h-11 w-full"
							aria-label="Read information from"
						>
							<SelectValue>{source?.label ?? "This case"}</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{sources.map((one) => (
								<SelectItem
									key={one.key}
									value={one.key}
									disabled={!offersFields(one)}
									wrap
								>
									{one.label}
								</SelectItem>
							))}
							<SelectItem value="add-link">
								{via === undefined
									? "Choose another link"
									: "Follow another link"}
							</SelectItem>
						</SelectContent>
					</Select>
					{draft?.link !== undefined && (
						<div className="mt-2 space-y-2">
							<label htmlFor={`${id}-link`} className="text-sm">
								Link name on the case
							</label>
							<Input
								id={`${id}-link`}
								value={link}
								disabled={stale}
								onChange={(event) =>
									setDraft({ ...draft, link: event.target.value })
								}
							/>
							{link && !linkValid && (
								<p className="text-xs text-nova-rose">
									A case link starts with a letter. It can include numbers,
									hyphens and underscores. The first link uses the name saved on
									the case.
								</p>
							)}
							<div className="flex gap-2">
								<Button
									disabled={stale || !canLink}
									onClick={() => {
										if (newLink && canLink) changeSource({ via: newLink });
									}}
								>
									Use this link
								</Button>
								<Button variant="ghost" onClick={() => setDraft(undefined)}>
									Cancel
								</Button>
							</div>
						</div>
					)}
					<p
						role="status"
						className="mt-1.5 text-[12px] leading-4 text-nova-text-muted"
					>
						{stale
							? "This column changed. You can cancel and choose again."
							: destination
								? `This column still uses “${inheritedHeader}”. Choose information from this source to finish the change.`
								: "Choose whose information appears in this column."}
					</p>
				</div>
			) : null}
			<div>
				<div className={`mb-2 ${INSPECTOR_LABEL_CLS}`}>Information from</div>
				{!stale && (
					<PropertyPicker
						caseType={readCaseType}
						sourceProperties={properties}
						onCreateNew={
							!source.via ||
							readCaseType !== undefined ||
							draft?.link !== undefined
								? undefined
								: () =>
										setDraft({
											...startingPoint,
											destination,
											property: destination ? "" : field,
										})
						}
						createNewLabel="Use a property by name"
						value={destination || field === "" ? undefined : field}
						onChange={chooseProperty}
						filter={propertyFilter}
						admit={(property) => {
							const issue = issueFor(property, source);
							return issue
								? { admitted: false, reason: issueLine(issue) }
								: { admitted: true };
						}}
						invalid={fieldInvalid}
						ariaLabel="Information from"
					/>
				)}
				{destination && draft?.property === undefined && (
					<Button
						className="mt-2"
						variant="ghost"
						onClick={() => setDraft(undefined)}
					>
						Cancel
					</Button>
				)}
				{draft?.property !== undefined && (
					<div className="mt-2 space-y-2">
						<label htmlFor={`${id}-property`} className="text-sm">
							Property name on the related case
						</label>
						<Input
							id={`${id}-property`}
							value={propertyName}
							disabled={stale}
							onChange={(event) =>
								setDraft({ ...draft, property: event.target.value })
							}
						/>
						{propertyName && nameIssue && (
							<p className="text-xs text-nova-rose">{issueLine(nameIssue)}</p>
						)}
						<div className="flex gap-2">
							<Button
								disabled={stale || nameIssue !== undefined}
								onClick={() => chooseProperty(propertyName)}
							>
								Use this property
							</Button>
							<Button variant="ghost" onClick={() => setDraft(undefined)}>
								Cancel
							</Button>
						</div>
					</div>
				)}
				<InlineError errors={errors ?? []} />
				{!draft && field === "owner_id" && onSourceChange && (
					<div className="mt-3">
						<div className={`mb-2 ${INSPECTOR_LABEL_CLS}`}>Show owner as</div>
						<Select
							value={showOwner ?? "id"}
							onValueChange={(next) =>
								onSourceChange(
									via,
									field,
									readFrom,
									next === "name" ? "name" : undefined,
								)
							}
						>
							<SelectTrigger aria-label="Show owner as">
								<SelectValue>{showOwner ? "Name" : "ID"}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="name">Name</SelectItem>
								<SelectItem value="id">ID</SelectItem>
							</SelectContent>
						</Select>
					</div>
				)}
			</div>
			<div>
				<div className="mb-2 flex items-baseline justify-between gap-3">
					<div className={INSPECTOR_LABEL_CLS}>Label</div>
					{usesInheritedHeader ? (
						<span className="text-right text-[12px] leading-4 text-nova-text-muted">
							Uses information label
						</span>
					) : null}
				</div>
				<BlurCommitTextInput
					value={usesInheritedHeader ? inheritedHeader : header}
					onCommit={onHeaderChange}
					ariaLabel="Display label"
				/>
			</div>
		</div>
	);
}
