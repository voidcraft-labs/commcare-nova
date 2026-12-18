"use client";

import {
	INSPECTOR_LABEL_CLS,
	InspectorHint,
	SegmentedRow,
} from "@/components/builder/inspector/inspectorChrome";
import type { Column, ColumnVia } from "@/lib/domain";
import { hasColumnPropertyName } from "@/lib/domain/casePropertyName";
import { propertiesReachedByColumn } from "@/lib/domain/columnRelation";
import {
	type ColumnEditContext,
	resolveColumnProperty,
} from "../../columnEditorSchemas";
import { columnWithSource } from "../../columnSources";
import {
	columnPropertyIssue,
	columnUsesChoice,
	plainColumnDisplay,
	SAVED_FIELD_SORT_REASON,
} from "../../seeds";
import { ColumnFieldRow } from "./ColumnFieldRow";

interface PlainColumnCardProps {
	readonly value: Extract<Column, { kind: "plain" }>;
	readonly onChange: (next: Column) => void;
	readonly ctx: ColumnEditContext;
	readonly errors?: readonly string[];
}

export function PlainColumnCard({
	value,
	onChange,
	ctx,
	errors,
}: PlainColumnCardProps) {
	const { showChoice, ...automatic } = value;
	const property = resolveColumnProperty(
		ctx,
		value.field,
		value.via,
		value.readFrom,
	) ?? { name: value.field };
	const labelIssue = columnPropertyIssue(
		property,
		automatic,
		ctx,
		value.via,
		value.readFrom,
	);
	const canShowSavedValue =
		hasColumnPropertyName(property) &&
		columnUsesChoice(property, ctx, value.via, value.readFrom);
	const setSource = (
		via: ColumnVia | undefined,
		field: string,
		readFrom?: "worker-record",
		showOwner?: "name",
	) =>
		onChange(
			columnWithSource(
				plainColumnDisplay(
					value,
					propertiesReachedByColumn(
						{ via, readFrom },
						ctx.currentCaseType,
						ctx.caseTypes,
						field,
					).find((candidate) => candidate.name === field) ?? { name: field },
					ctx,
					via,
					readFrom,
				),
				via,
				field,
				readFrom,
				showOwner,
			),
		);
	return (
		<div className="space-y-4">
			<ColumnFieldRow
				column={value}
				context={ctx}
				onSourceChange={setSource}
				onFieldChange={(field) =>
					setSource(
						value.via,
						field,
						value.readFrom,
						field === value.field ? value.showOwner : undefined,
					)
				}
				onHeaderChange={(header) => onChange({ ...value, header })}
				errors={errors}
			/>
			{canShowSavedValue && (
				<div>
					<div className={`mb-2 ${INSPECTOR_LABEL_CLS}`}>Show choices as</div>
					{labelIssue ? (
						<InspectorHint>
							Saved values are shown.{" "}
							{labelIssue === "saved-field-sort"
								? SAVED_FIELD_SORT_REASON
								: value.via && ctx.searchIsEffective
									? "Search results can’t show choice labels from a linked case."
									: "Choice labels aren’t available for every case that uses this field."}
						</InspectorHint>
					) : (
						<SegmentedRow
							legend="Show choices as"
							options={[
								{ value: "label", label: "Choice labels" },
								{ value: "saved-value", label: "Saved values" },
							]}
							value={showChoice ?? "label"}
							onChange={(display) =>
								onChange(
									display === "saved-value"
										? { ...automatic, showChoice: display }
										: automatic,
								)
							}
						/>
					)}
				</div>
			)}
		</div>
	);
}
