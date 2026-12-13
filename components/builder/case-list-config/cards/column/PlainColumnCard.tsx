"use client";

import {
	INSPECTOR_LABEL_CLS,
	InspectorHint,
	SegmentedRow,
} from "@/components/builder/inspector/inspectorChrome";
import type { Column, ColumnVia } from "@/lib/domain";
import { hasColumnPropertyName } from "@/lib/domain/casePropertyName";
import {
	type ColumnEditContext,
	resolveColumnProperty,
} from "../../columnEditorSchemas";
import { columnWithSource } from "../../columnSources";
import { columnPropertyIssue, SAVED_FIELD_SORT_REASON } from "../../seeds";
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
	const isChoice = (property: ReturnType<typeof resolveColumnProperty>) =>
		property?.data_type === "single_select" ||
		property?.data_type === "multi_select";
	const { showChoice, ...automatic } = value;
	const property = resolveColumnProperty(
		ctx,
		value.field,
		value.via,
		value.readFrom,
	);
	const labelBlocked =
		property &&
		columnPropertyIssue(property, automatic, ctx, value.via) ===
			"saved-field-sort";
	const canShowSavedValue =
		hasColumnPropertyName({ name: value.field }) && isChoice(property);
	const setSource = (
		via: ColumnVia | undefined,
		field: string,
		readFrom?: "worker-record",
		showOwner?: "name",
	) =>
		onChange(
			columnWithSource(
				isChoice(resolveColumnProperty(ctx, field, via, readFrom))
					? value
					: automatic,
				via,
				field,
				readFrom,
				showOwner,
			),
		);
	return (
		<div className="space-y-4">
			<ColumnFieldRow
				expressionField={{ column: value, context: ctx }}
				via={value.via}
				readFrom={value.readFrom}
				showOwner={value.showOwner}
				onSourceChange={setSource}
				field={value.field}
				onFieldChange={(field) =>
					setSource(
						value.via,
						field,
						value.readFrom,
						field === value.field ? value.showOwner : undefined,
					)
				}
				header={value.header}
				onHeaderChange={(header) => onChange({ ...value, header })}
				errors={errors}
			/>
			{canShowSavedValue && (
				<div>
					<div className={`mb-2 ${INSPECTOR_LABEL_CLS}`}>Show choices as</div>
					{labelBlocked ? (
						<InspectorHint>
							Saved values are shown. {SAVED_FIELD_SORT_REASON}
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
