"use client";

import type { Column } from "@/lib/domain";
import type { ColumnEditContext } from "../../columnEditorSchemas";
import { columnWithSource } from "../../columnSources";
import { ColumnFieldRow } from "./ColumnFieldRow";

export function FormattedTextColumnCard({
	value,
	onChange,
	ctx,
	errors,
}: {
	value: Extract<
		Column,
		{
			kind: "formatted-text" | "worker-distance" | "map-location" | "map-layer";
		}
	>;
	onChange: (next: Column) => void;
	ctx: ColumnEditContext;
	errors?: readonly string[];
}) {
	return (
		<ColumnFieldRow
			column={value}
			context={ctx}
			onSourceChange={(via, field, readFrom, showOwner) =>
				onChange(columnWithSource(value, via, field, readFrom, showOwner))
			}
			onFieldChange={(field) => onChange({ ...value, field })}
			onHeaderChange={(header) => onChange({ ...value, header })}
			errors={errors}
		/>
	);
}
