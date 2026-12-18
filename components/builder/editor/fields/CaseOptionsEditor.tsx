"use client";

import { useId, useMemo } from "react";
import type { EditorFormFieldDecl } from "@/components/builder/shared/formFieldPresentation";
import type { EditorLookupTableDecl } from "@/components/builder/shared/lookupTablePresentation";
import { PredicateWorkbench } from "@/components/builder/shared/PredicateWorkbench";
import { Button } from "@/components/shadcn/button";
import {
	Field,
	FieldDescription,
	FieldGroup,
	FieldLabel,
} from "@/components/shadcn/field";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	type CaseOptionsSource,
	type CaseType,
	caseSelectionCardinality,
	type Form,
	formOpensWithOneCase,
	hasAuthoredCasePropertyName,
	type Module,
	reachableCaseTypes,
	type UserProperty,
} from "@/lib/domain";
import {
	and,
	checkExpression,
	type Expression,
	type ExpressionContext,
	eq,
	exists,
	matchAll,
	prop,
	term,
} from "@/lib/domain/expression";
import type { Platform } from "@/lib/domain/platforms";
import { propertyDisplayLabel } from "@/lib/domain/propertyDisplay";
import { useCanEdit } from "@/lib/session/hooks";
import {
	caseChoicePropertyRefusal,
	freshCaseSource,
} from "./optionsSourceModel";

export function CaseOptionsEditor({
	expressionContext,
	source,
	platforms,
	caseTypes,
	formContext,
	formFields,
	userProperties,
	tables,
	staged,
	onChange,
	onCommit,
	onCancel,
}: {
	expressionContext: ExpressionContext | undefined;
	source: CaseOptionsSource;
	platforms: readonly Platform[];
	caseTypes: readonly CaseType[];
	formContext: { form: Form; module: Module } | null;
	formFields: readonly EditorFormFieldDecl[];
	userProperties: readonly UserProperty[];
	tables: readonly EditorLookupTableDecl[];
	staged: boolean;
	onChange: (next: CaseOptionsSource) => void;
	onCommit: () => void;
	onCancel: () => void;
}) {
	const canEdit = useCanEdit();
	const project = useProseProjection();
	const typeId = useId();
	const labelId = useId();
	const sortId = useId();
	const type = caseTypes.find((type) => type.name === source.caseType);
	const choices = type?.properties.filter(hasAuthoredCasePropertyName);
	const canChoose = (name: string) =>
		choices?.some((property) => property.name === name) &&
		!caseChoicePropertyRefusal(name, platforms);
	const items = choices?.map((property) => {
		const refusal = caseChoicePropertyRefusal(property.name, platforms);
		return (
			<SelectItem
				key={property.name}
				value={property.name}
				disabled={!!refusal}
				wrap
			>
				<span>
					{propertyDisplayLabel(property, project)}
					{refusal && <span className="block text-xs">{refusal}</span>}
				</span>
			</SelectItem>
		);
	});
	const labelProperty = type?.properties.find(
		(property) => property.name === source.labelProperty,
	);
	const sortProperty = type?.properties.find(
		(property) => property.name === source.sortProperty,
	);
	const selectedType =
		formContext &&
		formOpensWithOneCase(
			formContext.form.type,
			caseSelectionCardinality(formContext.module),
		)
			? formContext.module.caseType
			: undefined;
	const formCaseTypes = useMemo(
		() =>
			new Set(
				reachableCaseTypes(selectedType, caseTypes).map((type) => type.name),
			),
		[selectedType, caseTypes],
	);
	const setFilter = (filter: Expression | undefined) => {
		const { filter: _old, ...identity } = source;
		onChange(filter === undefined ? identity : { ...identity, filter });
	};
	const valid =
		expressionContext !== undefined &&
		canChoose(source.labelProperty) &&
		(source.sortProperty === undefined || canChoose(source.sortProperty)) &&
		(source.filter === undefined ||
			checkExpression(source.filter, expressionContext).errors.length === 0);
	return (
		<FieldGroup>
			<FieldDescription>
				Choices come from cases available to this worker. A filter narrows those
				cases; it doesn't fetch more or change access.
			</FieldDescription>
			<Field>
				<FieldLabel htmlFor={typeId}>Record type</FieldLabel>
				<Select
					value={source.caseType}
					disabled={!canEdit}
					onValueChange={(next) => {
						if (next && caseTypes.some((type) => type.name === next))
							onChange(freshCaseSource(next));
					}}
				>
					<SelectTrigger id={typeId} wrapValue>
						<SelectValue>{source.caseType}</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{caseTypes.map((type) => (
							<SelectItem key={type.name} value={type.name}>
								{type.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</Field>
			<Field>
				<FieldLabel htmlFor={labelId}>Label people see</FieldLabel>
				<Select
					value={source.labelProperty}
					disabled={!canEdit}
					onValueChange={(next) => {
						if (next && canChoose(next))
							onChange({ ...source, labelProperty: next });
					}}
				>
					<SelectTrigger id={labelId} wrapValue>
						<SelectValue>
							{labelProperty
								? propertyDisplayLabel(labelProperty, project)
								: source.labelProperty}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>{items}</SelectContent>
				</Select>
				<FieldDescription>
					Each answer saves the record's unique ID. Labels are record data and
					keep their saved wording in every app language.
				</FieldDescription>
			</Field>
			<Field>
				<FieldLabel htmlFor={sortId}>Order of the choices</FieldLabel>
				<Select
					value={source.sortProperty ?? "-"}
					disabled={!canEdit}
					onValueChange={(next) => {
						if (next === "-") {
							const { sortProperty: _old, ...remaining } = source;
							onChange(remaining);
						} else if (next && canChoose(next)) {
							onChange({ ...source, sortProperty: next });
						}
					}}
				>
					<SelectTrigger id={sortId} wrapValue>
						<SelectValue>
							{sortProperty
								? propertyDisplayLabel(sortProperty, project)
								: "Device record order"}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="-">Device record order</SelectItem>
						{items}
					</SelectContent>
				</Select>
			</Field>
			<div className="space-y-3 rounded-lg border border-nova-border bg-nova-elevated p-3">
				{expressionContext === undefined ? (
					<p role="status">
						This question is no longer available for a case-choice rule.
					</p>
				) : source.filter ? (
					<PredicateWorkbench
						expressionContext={expressionContext}
						value={source.filter}
						onChange={setFilter}
						onRemoveRoot={() => setFilter(undefined)}
						removeRootLabel="Offer all available records"
						rootLabel="Case choices"
						caseTypes={caseTypes}
						currentCaseType={source.caseType}
						formCaseTypes={formCaseTypes}
						formFields={formFields}
						userProperties={userProperties}
						lookupTables={tables}
					/>
				) : (
					<>
						<p className="text-sm text-nova-text-secondary">
							Every available record of this type is offered, including closed
							records.
						</p>
						<Button
							type="button"
							variant="ghost"
							disabled={!canEdit}
							onClick={() => setFilter(freshCaseSource(source.caseType).filter)}
						>
							Add an open-record rule
						</Button>
					</>
				)}
				{canEdit && selectedType && type?.parent_type === selectedType ? (
					<Button
						type="button"
						variant="outline"
						onClick={() =>
							setFilter(
								and(
									source.filter ?? matchAll(),
									exists(
										{
											kind: "ancestor",
											via: [
												{ identifier: "parent", throughCaseType: selectedType },
											],
										},
										eq(
											prop(selectedType, "case_id"),
											term({
												kind: "form-case",
												caseType: selectedType,
												property: "case_id",
											}),
										),
									),
								),
							)
						}
					>
						Children of the selected record
					</Button>
				) : null}
			</div>
			{staged && (
				<div className="flex justify-end gap-2">
					<Button type="button" variant="ghost" onClick={onCancel}>
						Cancel
					</Button>
					<Button
						type="button"
						disabled={!canEdit || !valid}
						onClick={onCommit}
					>
						Use these cases
					</Button>
				</div>
			)}
		</FieldGroup>
	);
}
