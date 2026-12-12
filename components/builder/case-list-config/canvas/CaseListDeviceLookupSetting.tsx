"use client";

import { useId, useState } from "react";
import { v4 } from "uuid";
import { SingleAssetSlot } from "@/components/builder/media/MediaSlot";
import { ExpressionSlotEditor } from "@/components/builder/shared/ExpressionSlotEditors";
import { Button } from "@/components/shadcn/button";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { useModuleCaseType } from "@/lib/doc/hooks/useCaseOperationFacts";
import { useEffectiveCaseTypes } from "@/lib/doc/hooks/useCaseTypes";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	type CaseListDeviceLookup,
	type CaseListLookupWorkerField,
	type CommitOutcome,
	caseListDeviceLookupSchema,
	caseListLookupResultPropertySchema,
	type Uuid,
} from "@/lib/domain";
import { type Expression, literal, prop, term } from "@/lib/domain/expression";
import { asUuid } from "@/lib/domain/uuid";
import {
	holdEvaluationControls,
	placeEvaluationControls,
} from "./deviceLookupEvaluationControls";

const FORMULA_RESULT_KEY = "=formula";

const VALUE_SOURCES = {
	replaced: "Replaced by a later row",
	legacy: "Saved legacy text",
	text: "Fixed text",
	sum: "Sum of two whole numbers",
	formula: "Calculation",
	username: "Worker username",
	userid: "Worker ID",
};

function row(
	name = "",
	value = "",
	field?: CaseListLookupWorkerField,
	sum?: readonly [string, string],
	compactSum?: true,
) {
	return {
		id: asUuid(v4()),
		name,
		value,
		field,
		sum,
		compactSum,
		formula: undefined as Expression | undefined,
		savedSpelling: undefined as string | undefined,
		shadowedText: undefined as string | undefined,
		legacyText: undefined as string | undefined,
		legacyLiteral: undefined as true | undefined,
	};
}

const wholeNumber = (value: string) => ({
	kind: "term" as const,
	term: {
		kind: "literal" as const,
		value: value.trim() === "" ? Number.NaN : Number(value),
	},
});

function edit(value?: CaseListDeviceLookup) {
	const extras = value?.extras.map((extra) => {
		if ("shadowedText" in extra)
			return { ...row(extra.name), shadowedText: extra.shadowedText };
		if ("legacyText" in extra)
			return {
				...row(extra.name),
				legacyText: extra.legacyText,
				legacyLiteral: extra.legacyLiteral,
			};
		const initial =
			"formula" in extra
				? { ...row(extra.name), id: extra.uuid, formula: extra.formula }
				: "value" in extra
					? row(extra.name, extra.value)
					: extra.expression.kind === "term"
						? row(extra.name, "", extra.expression.term.field)
						: row(
								extra.name,
								"",
								undefined,
								[
									String(extra.expression.left.term.value),
									String(extra.expression.right.term.value),
								],
								"compactSum" in extra ? extra.compactSum : undefined,
							);
		return { ...initial, savedSpelling: extra.savedSpelling };
	}) ?? [row()];
	return {
		id: v4(),
		action: value?.action ?? "",
		label: value?.label ?? "",
		icon: value?.icon,
		resultHeading: value?.resultHeading,
		resultProperty: value?.resultProperty,
		resultFormula: value?.resultFormula,
		resultKeyPrefix: value?.resultKeyAffixes?.prefix ?? "",
		resultKeySuffix: value?.resultKeyAffixes?.suffix ?? "",
		automatic: value?.automatic,
		evaluateExtras: value?.evaluateExtras,
		evaluationControls:
			value?.evaluationControls &&
			holdEvaluationControls(
				value.evaluationControls,
				extras.map((extra) => extra.id),
			),
		extras,
		responses: value?.responses.map((name) => row(name)) ?? [row()],
	};
}

interface Props {
	readonly moduleUuid: Uuid;
	readonly disabled: boolean;
	readonly resultColumnHidden: boolean;
	readonly additionalCaseTypes?: readonly string[];
	readonly value: CaseListDeviceLookup | undefined;
	readonly canEdit: boolean;
	readonly onChange: (lookup: CaseListDeviceLookup | null) => CommitOutcome;
}

export function CaseListDeviceLookupSetting({
	moduleUuid,
	disabled,
	resultColumnHidden,
	additionalCaseTypes,
	value,
	canEdit,
	onChange,
}: Props) {
	const heading = useId();
	const projectProse = useProseProjection();
	const caseTypes = useEffectiveCaseTypes();
	const caseType = useModuleCaseType(moduleUuid);
	const platforms = useDeclaredPlatforms();
	const [draft, setDraft] = useState<ReturnType<typeof edit>>();
	const [base, setBase] = useState<CaseListDeviceLookup | undefined>();
	const [error, setError] = useState<string>();
	const offeredTypes = new Set([caseType, ...(additionalCaseTypes ?? [])]);
	const resultProperties = Array.from(
		new Map(
			caseTypes.flatMap((type) =>
				offeredTypes.has(type.name)
					? type.properties.map(
							(property) => [property.name, property] as const,
						)
					: [],
			),
		).values(),
	).filter(
		(property) =>
			property.name !== "case_name" &&
			caseListLookupResultPropertySchema.safeParse(property.name).success,
	);

	const resultKeyOptions = [
		{ value: "case_id", label: "Record ID" },
		{ value: "case_name", label: "Record name" },
		...resultProperties.map((property) => ({
			value: property.name,
			label: projectProse(property.label) || property.name,
		})),
		{ value: FORMULA_RESULT_KEY, label: "Calculation" },
	];

	const commit = (next: CaseListDeviceLookup | null) => {
		if (base !== value) {
			setError(
				"Someone changed the lookup. You can close these settings and open the latest version.",
			);
			return;
		}
		const saved = onChange(next);
		if (saved.ok) {
			setDraft(undefined);
			setError(undefined);
		} else {
			setError(saved.messages.join(" "));
		}
	};

	if (disabled && value === undefined && draft === undefined) return null;
	return (
		<section aria-labelledby={heading} className="max-w-xl space-y-3">
			<h2
				id={heading}
				className="font-display tracking-tighter text-[17px] font-semibold text-nova-text"
			>
				Case lookup with an Android app
			</h2>
			<p className="text-[13px] leading-relaxed text-nova-text-muted">
				Workers can use a companion app’s answer to search this list on Android.
			</p>
			{value && draft === undefined && (
				<p className="text-sm text-nova-text">{value.label}</p>
			)}
			{canEdit && draft === undefined && (
				<Button
					type="button"
					variant="outline"
					onClick={() => {
						setBase(value);
						setDraft(edit(value));
						setError(undefined);
					}}
				>
					{value ? "Edit lookup" : "Add lookup"}
				</Button>
			)}
			{draft !== undefined && canEdit && (
				<form
					className="space-y-4"
					onSubmit={(event) => {
						event.preventDefault();
						const parsed = caseListDeviceLookupSchema.safeParse({
							action: draft.action,
							label: draft.label,
							...(draft.icon !== undefined && { icon: draft.icon }),
							...(draft.resultHeading !== undefined && {
								resultHeading: draft.resultHeading,
								...(draft.resultFormula !== undefined && {
									resultFormula: draft.resultFormula,
								}),
								...(draft.resultProperty !== undefined && {
									resultProperty: draft.resultProperty,
								}),
								...((draft.resultKeyPrefix !== "" ||
									draft.resultKeySuffix !== "") && {
									resultKeyAffixes: {
										...(draft.resultKeyPrefix !== "" && {
											prefix: draft.resultKeyPrefix,
										}),
										...(draft.resultKeySuffix !== "" && {
											suffix: draft.resultKeySuffix,
										}),
									},
								}),
							}),
							...(draft.automatic !== undefined && {
								automatic: draft.automatic,
							}),
							...(draft.evaluationControls
								? {
										evaluationControls: placeEvaluationControls(
											draft.evaluationControls,
											draft.extras.map((extra) => extra.id),
										),
									}
								: draft.evaluateExtras && { evaluateExtras: true }),
							extras: draft.extras.map(
								({
									id,
									name,
									value,
									field,
									sum,
									compactSum,
									formula,
									savedSpelling,
									shadowedText,
									legacyText,
									legacyLiteral,
								}) => {
									if (shadowedText !== undefined) return { name, shadowedText };
									if (legacyText !== undefined)
										return {
											name,
											legacyText,
											...(legacyLiteral && { legacyLiteral }),
										};
									const spelling =
										savedSpelling === undefined ? {} : { savedSpelling };
									if (formula !== undefined)
										return { name, uuid: id, formula, ...spelling };
									if (sum !== undefined)
										return {
											name,
											...spelling,
											...(compactSum && { compactSum }),
											expression: {
												kind: "arith",
												op: "+",
												left: wholeNumber(sum[0]),
												right: wholeNumber(sum[1]),
											},
										};
									if (field === undefined) return { name, value, ...spelling };
									return {
										name,
										...spelling,
										expression: {
											kind: "term",
											term: { kind: "session-context", field },
										},
									};
								},
							),
							responses: draft.responses.map(({ name }) => name),
						});
						if (!parsed.success) {
							setError(
								parsed.error.issues.some(
									({ path }) =>
										path[0] === "extras" &&
										typeof path[1] === "number" &&
										draft.extras[path[1]]?.sum !== undefined,
								)
									? "The two nonnegative whole numbers can add up to 2,147,483,647 or less."
									: "Add an action, a lookup name and a response. Enter the values to send in the order the companion expects.",
							);
							return;
						}
						commit(parsed.data);
					}}
				>
					<LookupInput
						label="Android action"
						value={draft.action}
						onChange={(action) => setDraft({ ...draft, action })}
					/>
					<LookupInput
						label="Lookup name"
						value={draft.label}
						onChange={(label) => setDraft({ ...draft, label })}
					/>
					<div className="space-y-1">
						<p className="text-sm text-nova-text">Button icon</p>
						<SingleAssetSlot
							kind="image"
							value={draft.icon}
							onChange={(icon) =>
								setDraft((latest) =>
									latest?.id === draft.id ? { ...latest, icon } : latest,
								)
							}
							slotKey={`case-list-lookup:${moduleUuid}:${draft.id}`}
							ariaLabel="Case lookup button icon"
						/>
					</div>
					<label className="flex gap-2 text-sm text-nova-text">
						<input
							type="checkbox"
							checked={draft.automatic === true}
							onChange={(event) =>
								setDraft({
									...draft,
									automatic: event.currentTarget.checked ? true : undefined,
								})
							}
						/>
						Open the companion automatically
					</label>
					<label className="flex gap-2 text-sm text-nova-text">
						<input
							type="checkbox"
							checked={
								draft.evaluationControls
									? draft.evaluationControls.at(-1)?.value === "yes"
									: draft.evaluateExtras === true
							}
							onChange={(event) => {
								const checked = event.currentTarget.checked;
								const controls = draft.evaluationControls;
								setDraft({
									...draft,
									evaluateExtras: !controls && checked ? true : undefined,
									evaluationControls: controls?.map((control, index) =>
										index === controls.length - 1
											? { ...control, value: checked ? "yes" : "" }
											: control,
									),
								});
							}}
						/>
						Evaluate the values before sending them
					</label>
					<label className="flex gap-2 text-sm text-nova-text">
						<input
							type="checkbox"
							checked={draft.resultHeading !== undefined}
							onChange={(event) =>
								setDraft({
									...draft,
									resultHeading: event.currentTarget.checked ? "" : undefined,
									resultFormula: event.currentTarget.checked
										? draft.resultFormula
										: undefined,
									resultProperty: event.currentTarget.checked
										? draft.resultProperty
										: undefined,
									resultKeyPrefix: event.currentTarget.checked
										? draft.resultKeyPrefix
										: "",
									resultKeySuffix: event.currentTarget.checked
										? draft.resultKeySuffix
										: "",
								})
							}
						/>
						{resultColumnHidden
							? "Match cases using returned keys"
							: "Show match confidence"}
					</label>
					{draft.resultHeading !== undefined && (
						<>
							{resultColumnHidden && (
								<p className="text-sm text-nova-text-muted">
									Android filters the tiles using these keys. It shows the
									heading in a row layout.
								</p>
							)}
							<LookupInput
								label={
									resultColumnHidden
										? "Heading for row layout (optional)"
										: "Confidence column heading (optional)"
								}
								value={draft.resultHeading}
								onChange={(resultHeading) =>
									setDraft({ ...draft, resultHeading })
								}
							/>
							<div className="space-y-1">
								<p className="text-sm text-nova-text">Match returned keys by</p>
								<Select
									items={resultKeyOptions}
									value={
										draft.resultFormula !== undefined
											? FORMULA_RESULT_KEY
											: (draft.resultProperty ?? "case_id")
									}
									onValueChange={(property) => {
										const formula = property === FORMULA_RESULT_KEY;
										setDraft({
											...draft,
											resultFormula: formula
												? term(
														caseType ? prop(caseType, "case_id") : literal(""),
													)
												: undefined,
											resultProperty:
												formula || property === "case_id"
													? undefined
													: (property ?? undefined),
											resultKeyPrefix: formula ? "" : draft.resultKeyPrefix,
											resultKeySuffix: formula ? "" : draft.resultKeySuffix,
										});
									}}
								>
									<SelectTrigger aria-label="Match returned keys by">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{resultKeyOptions.map((option) => (
											<SelectItem key={option.value} value={option.value}>
												{option.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							{draft.resultFormula !== undefined ? (
								<ExpressionSlotEditor
									slot={{
										entity: "module",
										uuid: moduleUuid,
										slot: "device_lookup_result_key",
									}}
									value={draft.resultFormula}
									onChange={(resultFormula) =>
										setDraft({ ...draft, resultFormula })
									}
									caseTypes={caseTypes}
									currentCaseType={caseType ?? ""}
								/>
							) : (
								<>
									<LookupInput
										label="Text before the key"
										value={draft.resultKeyPrefix}
										onChange={(resultKeyPrefix) =>
											setDraft({ ...draft, resultKeyPrefix })
										}
									/>
									<LookupInput
										label="Text after the key"
										value={draft.resultKeySuffix}
										onChange={(resultKeySuffix) =>
											setDraft({ ...draft, resultKeySuffix })
										}
									/>
								</>
							)}
						</>
					)}
					<LookupRows
						kind="extras"
						moduleUuid={moduleUuid}
						workerNote={
							resultColumnHidden && platforms.includes("android")
								? TILED_WORKER_NOTE
								: undefined
						}
						rows={draft.extras}
						onChange={(extras) => setDraft({ ...draft, extras })}
					/>
					<LookupRows
						kind="responses"
						rows={draft.responses}
						onChange={(responses) => setDraft({ ...draft, responses })}
					/>
					{error && (
						<p role="alert" className="text-sm text-destructive">
							{error}
						</p>
					)}
					<div className="flex flex-wrap gap-2">
						<Button type="submit">Save lookup</Button>
						<Button
							type="button"
							variant="ghost"
							onClick={() => setDraft(undefined)}
						>
							Cancel
						</Button>
						{value && (
							<Button
								type="button"
								variant="ghost"
								onClick={() => commit(null)}
							>
								Remove lookup
							</Button>
						)}
					</div>
				</form>
			)}
		</section>
	);
}

/** Nova loads the worker's details for a list's lookup with a hidden column
 *  (`lib/commcare/suite/case-list/lookupSessionColumn.ts`), which a list with
 *  a tile layout cannot hold. Whether something else loads them depends on
 *  every route into the list, which the commit gate decides
 *  (`validator/rules/case-list/caseListDeviceLookupSession.ts`) and says
 *  when it refuses, so the note states the condition, not a verdict. */
const TILED_WORKER_NOTE =
	"On Android, a list with a tile layout can send the worker's details only when something else on the list or its forms loads them, such as a tile cell that shows them. If nothing does, Nova tells you when you save.";

function LookupRows({
	kind,
	moduleUuid,
	workerNote,
	rows,
	onChange,
}: {
	readonly kind: "extras" | "responses";
	readonly moduleUuid?: Uuid;
	/** Said beside a value read from the worker's details. */
	readonly workerNote?: string;
	readonly rows: ReturnType<typeof row>[];
	readonly onChange: (rows: ReturnType<typeof row>[]) => void;
}) {
	const sending = kind === "extras";
	const noun = sending ? "value" : "response";
	const update = (
		id: string,
		patch: Partial<Omit<ReturnType<typeof row>, "id">>,
	) =>
		onChange(rows.map((one) => (one.id === id ? { ...one, ...patch } : one)));
	return (
		<fieldset className="space-y-2">
			<legend className="text-sm font-medium text-nova-text">
				{sending ? "Values to send" : "Response names, in order"}
			</legend>
			{rows.map(
				({
					id,
					name,
					value,
					field,
					sum,
					formula,
					shadowedText,
					legacyText,
				}) => (
					<div className="flex flex-wrap items-end gap-2" key={id}>
						<LookupInput
							label="Name"
							value={name}
							onChange={(name) => update(id, { name })}
						/>
						{sending && (
							<Select
								items={VALUE_SOURCES}
								value={
									shadowedText !== undefined
										? "replaced"
										: legacyText !== undefined
											? "legacy"
											: formula !== undefined
												? "formula"
												: sum
													? "sum"
													: (field ?? "text")
								}
								onValueChange={(source) =>
									update(id, {
										field:
											source === "username" || source === "userid"
												? source
												: undefined,
										sum: source === "sum" ? ["0", "0"] : undefined,
										formula:
											source === "formula" ? term(literal(value)) : undefined,
										compactSum: undefined,
										savedSpelling: undefined,
										shadowedText: undefined,
										legacyText: undefined,
										legacyLiteral: undefined,
									})
								}
							>
								<SelectTrigger aria-label="Value source">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{Object.entries(VALUE_SOURCES).map(([key, label]) => {
										if (key === "replaced" && shadowedText === undefined)
											return null;
										if (key === "legacy" && legacyText === undefined)
											return null;
										return (
											<SelectItem key={key} value={key}>
												{label}
											</SelectItem>
										);
									})}
								</SelectContent>
							</Select>
						)}
						{sending && field !== undefined && workerNote !== undefined && (
							<p className="w-full text-[13px] leading-relaxed text-nova-text-muted">
								{workerNote}
							</p>
						)}
						{sending && shadowedText !== undefined && (
							<LookupInput label="Saved value" value={shadowedText} readOnly />
						)}
						{sending && legacyText !== undefined && (
							<LookupInput
								label="Saved legacy text"
								value={legacyText}
								readOnly
							/>
						)}

						{sending && sum !== undefined && (
							<>
								<LookupInput
									label="First whole number"
									value={sum[0]}
									onChange={(value) => update(id, { sum: [value, sum[1]] })}
								/>
								<LookupInput
									label="Second whole number"
									value={sum[1]}
									onChange={(value) => update(id, { sum: [sum[0], value] })}
								/>
							</>
						)}
						{moduleUuid !== undefined && formula !== undefined && (
							<div className="w-full">
								<ExpressionSlotEditor
									slot={{
										entity: "module",
										uuid: moduleUuid,
										slot: "device_lookup_extra_value",
										member: { extraUuid: id },
									}}
									value={formula}
									onChange={(formula) =>
										update(id, { formula, savedSpelling: undefined })
									}
									caseTypes={[]}
									currentCaseType=""
								/>
							</div>
						)}
						{sending &&
							field === undefined &&
							sum === undefined &&
							formula === undefined &&
							shadowedText === undefined &&
							legacyText === undefined && (
								<LookupInput
									label="Text"
									value={value}
									onChange={(value) =>
										update(id, { value, savedSpelling: undefined })
									}
								/>
							)}
						<Button
							type="button"
							variant="ghost"
							disabled={rows.length === 1}
							onClick={() => onChange(rows.filter((one) => one.id !== id))}
						>
							Remove {noun}
						</Button>
					</div>
				),
			)}
			<Button
				type="button"
				variant="ghost"
				onClick={() => onChange([...rows, row()])}
			>
				Add {noun}
			</Button>
		</fieldset>
	);
}

function LookupInput({
	label,
	value,
	onChange,
	readOnly,
}: {
	readonly label: string;
	readonly value: string;
	readonly onChange?: (value: string) => void;
	readonly readOnly?: boolean;
}) {
	const id = useId();
	return (
		<label
			htmlFor={id}
			className="block min-w-0 flex-1 space-y-1 text-sm text-nova-text"
		>
			<span>{label}</span>
			<Input
				id={id}
				value={value}
				readOnly={readOnly}
				onChange={(event) => onChange?.(event.currentTarget.value)}
			/>
		</label>
	);
}
