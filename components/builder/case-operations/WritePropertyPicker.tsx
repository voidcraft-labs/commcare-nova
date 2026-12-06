// components/builder/case-operations/WritePropertyPicker.tsx
//
// Which case property a change saves onto.
//
// Chooser-first, like every other add affordance in the builder: pick
// the property, and the row lands already holding a value that would
// actually submit. A brand-new property is allowed here: the commit
// batch declares it in the catalog alongside the write
// (`caseOperationCatalogMutations`), but the name is adjudicated
// inline, so an illegal or already-saved one is refused before the
// gesture rather than after it.
//
// A STORED value is stricter than a compared one, so "an empty value of
// the right type" is not a seed: an empty temporal literal is not
// portable, and no literal can hold a multi-select or a geopoint. A
// property this form cannot yet fill is offered WITH that reason rather
// than seeded into a write the gate would refuse.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerDatabase from "@iconify-icons/tabler/database";
import tablerPlus from "@iconify-icons/tabler/plus";
import { useId, useMemo, useState } from "react";
import type { EditorFormFieldDecl } from "@/components/builder/shared/formFieldPresentation";
import { Button } from "@/components/shadcn/button";
import { FieldError } from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/shadcn/popover";
import {
	useEffectiveCaseTypes,
	useWorkerRecordCaseType,
} from "@/lib/doc/hooks/useCaseTypes";
import {
	caseOperationWritePropertyVerdict,
	isReservedCaseOperationProperty,
} from "@/lib/doc/identifierVerdicts";
import { CASE_OPENED_DAY_PROPERTY, proseText, slugifyId } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression";
import {
	USERCASE_CASE_TYPE,
	workerRecordWriteNameAllowed,
} from "@/lib/domain/usercase";
import { casePropertyLabel, caseTypePhrase } from "./operationSentence";
import { seedWriteValue, writeSeedUnavailableReason } from "./seeds";

export function WritePropertyPicker({
	caseTypeName,
	alreadyWritten,
	formFields,
	onChoose,
	triggerRef,
	inMenu,
}: {
	/** Where focus lands when the last saved value is removed. */
	readonly triggerRef?: React.Ref<HTMLButtonElement>;
	readonly inMenu?: true;
	readonly caseTypeName: string;
	readonly alreadyWritten: ReadonlySet<string>;
	/** The answers this change may read: what a write can be seeded from. */
	readonly formFields: readonly EditorFormFieldDecl[];
	readonly onChoose: (
		property: string,
		value: Expression,
	) => string | undefined;
}) {
	const caseTypes = useEffectiveCaseTypes();
	const workerCase = caseTypeName === USERCASE_CASE_TYPE;
	const workerType = useWorkerRecordCaseType(workerCase);
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState("");
	const [choiceRefusal, setChoiceRefusal] = useState<string>();
	const inputId = useId();
	const errorId = `${inputId}-error`;
	/* The name can be refused AND its type can be unseedable at the same time
	 * (an already-written property whose type has no starting value), so the
	 * two explanations are separate elements and the input names both. */
	const seedErrorId = `${inputId}-seed-error`;

	const declaredProperties = useMemo(() => {
		const caseType =
			workerType ??
			caseTypes.find((candidate) => candidate.name === caseTypeName);
		const properties = caseType?.properties ?? [];
		const offered =
			workerCase ||
			properties.some(({ name }) => name === CASE_OPENED_DAY_PROPERTY)
				? properties
				: [
						...properties,
						{
							name: CASE_OPENED_DAY_PROPERTY,
							label: proseText("Date opened"),
							data_type: "date" as const,
						},
					];
		return offered.filter((property) =>
			workerCase
				? workerRecordWriteNameAllowed(property.name)
				: !isReservedCaseOperationProperty(property.name),
		);
	}, [caseTypes, caseTypeName, workerCase, workerType]);
	const available = useMemo(() => {
		return declaredProperties
			.filter((property) => !alreadyWritten.has(property.name))
			.map((property) => {
				// Missing metadata is not proof of "text" for an authoring
				// compatibility choice. Keep it unknown so the operation writer
				// can establish the property's effective type.
				const dataType = property.data_type;
				return {
					property,
					dataType,
					seed: seedWriteValue(dataType, formFields),
				};
			});
	}, [declaredProperties, alreadyWritten, formFields]);

	const candidate = workerCase ? draft.trim() : slugifyId(draft, "");
	const verdict = caseOperationWritePropertyVerdict(candidate, alreadyWritten);
	const showError = draft.trim().length > 0 && !verdict.ok;

	/* Typing the name of a property that ALREADY EXISTS is not "something new".
	 * The identifier verdict cannot see that: it checks grammar, length,
	 * reserved names, and what this change already writes, never a declared
	 * type, so without this the box seeds an empty text value for a declared
	 * `date`, and the commit gate refuses the batch with
	 * CASE_OPERATION_EXPRESSION_TYPE. Worse, the property may be sitting in the
	 * list directly above as a DISABLED row carrying its reason, while the box
	 * below offers an enabled button for the identical write. Seed from the
	 * declared type and inherit that same refusal. */
	const declared = declaredProperties.find(
		(property) => property.name === candidate,
	);
	const candidateSeed = seedWriteValue(
		declared?.data_type ?? (workerCase ? "text" : undefined),
		formFields,
	);
	const candidateSeedReason =
		candidateSeed === undefined && declared?.data_type !== undefined
			? writeSeedUnavailableReason(declared.data_type)
			: undefined;

	const choose = (property: string, value: Expression) => {
		const refusal = onChoose(property, value);
		setChoiceRefusal(refusal || undefined);
		if (refusal) return;
		setOpen(false);
		setDraft("");
	};

	const content = (
		<>
			<p className="px-1 pt-1 pb-2 text-[13px] leading-relaxed text-nova-text-secondary">
				{caseTypeName === ""
					? "Which text property on the case this form creates?"
					: `Which property on the ${caseTypePhrase(caseTypeName)} case?`}
			</p>
			<div className="max-h-64 space-y-1 overflow-y-auto">
				{available.map(({ property, dataType, seed }) => (
					<Button
						key={property.name}
						type="button"
						variant="ghost"
						disabled={seed === undefined}
						onClick={() => seed !== undefined && choose(property.name, seed)}
						className="h-auto min-h-11 w-full justify-start gap-2 rounded-lg px-3 py-2.5 text-left whitespace-normal"
					>
						<Icon
							icon={tablerDatabase}
							width="14"
							height="14"
							className="shrink-0 text-nova-text-muted"
						/>
						<span className="min-w-0 flex-1 text-left">
							<span className="block break-words text-sm text-nova-text">
								{casePropertyLabel(property.name)}
							</span>
							{seed === undefined && dataType !== undefined && (
								<span className="block break-words text-xs text-nova-text-muted">
									{writeSeedUnavailableReason(dataType)}
								</span>
							)}
						</span>
					</Button>
				))}
				{available.length === 0 && (
					<p className="px-3 py-2 text-[13px] leading-relaxed text-nova-text-muted">
						{declaredProperties.length === 0
							? caseTypeName === ""
								? "Add a property this form can fill with text."
								: `The ${caseTypePhrase(caseTypeName)} case has no custom properties yet. Add one below.`
							: `This change already saves every available property on the ${caseTypePhrase(caseTypeName)} case. Add a new one below.`}
					</p>
				)}
			</div>
			<div className="mt-2 space-y-2 border-t border-white/[0.06] px-1 pt-3">
				<label
					htmlFor={inputId}
					className="block text-[13px] font-medium text-nova-text-secondary"
				>
					Or save something new
				</label>
				<Input
					id={inputId}
					value={draft}
					onChange={(event) => {
						setDraft(event.target.value);
						setChoiceRefusal(undefined);
					}}
					placeholder="visit_outcome"
					autoComplete="off"
					data-1p-ignore
					aria-invalid={showError || undefined}
					aria-describedby={
						[
							showError ? errorId : undefined,
							candidateSeedReason !== undefined ? seedErrorId : undefined,
						]
							.filter(Boolean)
							.join(" ") || undefined
					}
				/>
				{showError && !verdict.ok && (
					<FieldError id={errorId} className="text-[13px] text-nova-rose">
						{verdict.userMessage}
					</FieldError>
				)}
				{candidateSeedReason !== undefined && (
					<FieldError id={seedErrorId} className="text-[13px] text-nova-rose">
						{casePropertyLabel(candidate)} already exists on this case.{" "}
						{candidateSeedReason}
					</FieldError>
				)}
				{choiceRefusal !== undefined && (
					<FieldError className="text-[13px] text-nova-rose">
						{choiceRefusal}
					</FieldError>
				)}
				<Button
					type="button"
					variant="outline"
					disabled={!verdict.ok || candidateSeed === undefined}
					onClick={() =>
						// A brand-new property is declared by this batch, so it has no
						// declared type yet and any storable value fits; an existing one
						// is seeded from the type it already has.
						candidateSeed !== undefined && choose(candidate, candidateSeed)
					}
					className="w-full"
				>
					Save this property
				</Button>
			</div>
		</>
	);
	if (inMenu) return content;

	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) {
					setDraft("");
					setChoiceRefusal(undefined);
				}
			}}
		>
			<PopoverTrigger
				ref={triggerRef}
				render={
					<Button
						type="button"
						variant="ghost"
						data-case-operation-add-write
						className="nova-add-slot w-full gap-2"
					/>
				}
			>
				<Icon icon={tablerPlus} width="14" height="14" />
				<span className="flex-1 text-left">Save a value</span>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-[22rem] p-2">
				{content}
			</PopoverContent>
		</Popover>
	);
}
