// components/builder/case-operations/CaseOperationDetailCanvas.tsx
//
// One case change, opened.
//
// The division with the rail is a rule, not a layout accident: if it is
// a recursive AST, it is here in the centre canvas where it has width; if
// it is a discrete choice, it is in the rail. That is the same split the
// case-list workspace keeps (the rail holds a field's source and format,
// the canvas holds "Cases available"), and the display-condition screens
// before it.
//
// Every expression slot here mounts with the operation's own scope: the
// form answers this change may read (narrowed by its multiplicity, see
// `formFieldScope.ts`), the app's worker information, the submission's own
// vocabulary (the acting user, no owner, an earlier create's case), and
// what the slot may read against a case row. Together they are what let
// the shared editor offer a form answer at all, and what stop it
// offering a case read this module can never make, or an earlier create's
// id inside a runtime target. `editorScope.ts` owns the last two, because
// the target slots deliberately do NOT get the same scope as the rest.
//
// The form's own case opens here like any change. Its case type is its
// menu's and the case it acts on follows the form's type, so it has no
// condition of its own and no runtime target: when it runs is the form's
// (its close condition is in the form's settings). Its name, owner,
// writes and links are edited exactly as another change's are, and each
// write is the same one a question's "Saves to" row shows. On a follow-up or
// close form each of its writes also has an overflow menu
// (`ownWriteMenuModel.ts`): save it to a case above the form's case instead,
// and save only a changed answer. No other change's writes may do either.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerAlertCircle from "@iconify-icons/tabler/alert-circle";
import tablerArrowLeft from "@iconify-icons/tabler/arrow-left";
import tablerChevronLeft from "@iconify-icons/tabler/chevron-left";
import tablerChevronRight from "@iconify-icons/tabler/chevron-right";
import tablerDots from "@iconify-icons/tabler/dots";
import tablerPlus from "@iconify-icons/tabler/plus";
import tablerTrash from "@iconify-icons/tabler/trash";
import { useEffect, useMemo, useRef, useState } from "react";
import { ContentFrame } from "@/components/builder/ContentFrame";
import {
	ancestorCaseWriteChoices,
	SAVE_ONLY_IF_CHANGED_LINE,
} from "@/components/builder/editor/fields/caseWriteRowModel";
import { LocationChoiceSelect } from "@/components/builder/LocationChoiceSelect";
import { ClearConditionButton } from "@/components/builder/shared/ClearConditionButton";
import { firstComparisonDefault } from "@/components/builder/shared/cards/comparisonSeed";
import {
	ConditionSlotEditor,
	ExpressionSlotEditor,
} from "@/components/builder/shared/ExpressionSlotEditors";
import { editorAxesOf } from "@/components/builder/shared/editorAxes";
import type { OperationValueScope } from "@/components/builder/shared/expressionEditorSchemas";
import { formFieldDisplayLabel } from "@/components/builder/shared/formFieldPresentation";
import { Button } from "@/components/shadcn/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import {
	caseOperationTargetTypeAfter,
	retargetCaseOperation,
} from "@/lib/doc/caseOperationIntents";
import {
	useFormHasSessionCase,
	useModuleCaseType,
} from "@/lib/doc/hooks/useCaseOperationFacts";
import { useCaseOperations } from "@/lib/doc/hooks/useCaseOperations";
import { useCasePlacements } from "@/lib/doc/hooks/useCasePlacements";
import { useEffectiveCaseTypes } from "@/lib/doc/hooks/useCaseTypes";
import { useExpressionSlotContext } from "@/lib/doc/hooks/useExpressionSlotContext";
import { useFormFieldEntries } from "@/lib/doc/hooks/useFormFieldEntries";
import {
	useOrganizationLevels,
	useOrganizationRuleInputs,
} from "@/lib/doc/hooks/useOrganizationCollections";
import { useUserProperties } from "@/lib/doc/hooks/useUserCollections";
import type { Uuid } from "@/lib/doc/types";
import {
	ancestorLevels,
	asUuid,
	type CaseOperation,
	type CaseOperationWrite,
	type CasePropertyDataType,
	canSetOwnerAfterCreate,
	caseTypeChoiceRunConditionReason,
	levelOwnsCases,
	operationTarget,
} from "@/lib/domain";
import type { ExpressionSlotRef } from "@/lib/domain/expression";
import {
	actingUser,
	type Expression,
	fixedLocation,
	formField,
	ownerLocationAtLevel,
	storageAssignmentConstraint,
	term,
} from "@/lib/domain/expression";
import { resolveRelationDestination } from "@/lib/domain/expression/relationDestination";
import { readPlaceRuleIssuesAction } from "@/lib/organization/actions";
import {
	fixedLocationOwnerIssue,
	placeRuleRequest,
	reverseLocationOwnerRefusal,
} from "@/lib/organization/ownerTargetVerdicts";
import { useOrganization } from "@/lib/organization/useOrganization";
import { useNavigate } from "@/lib/routing/hooks";
import { useAppId, useCanEdit } from "@/lib/session/hooks";
import { useClearedSlotFocus } from "@/lib/ui/hooks/useClearedSlotFocus";
import { useRemovedRowFocus } from "@/lib/ui/hooks/useRemovedRowFocus";
import { managedPlacesContext } from "../app-setup/organizationUi";
import { ToggleRow } from "../inspector/inspectorChrome";
import { CaseOperationLinks } from "./CaseOperationLinks";
import { useCaseTargetDraft } from "./CaseTargetDraftContext";
import {
	type CaseOwnerModeDraft,
	caseOwnerCopy,
	caseOwnerMode,
	caseOwnerModeChange,
	fixedOwnerModeIssue,
	organizationOwnerModeIssue,
	pendingFixedOwnerLabel,
} from "./caseOwnerUi";
import {
	caseOperationRuntimeTargetConstraint,
	caseOperationTextConstraint,
	RUNTIME_TARGET_OPERATION_SCOPE,
} from "./editorScope";
import {
	type FacetOnlyIfChangedSwitch,
	facetOnlyIfChangedSwitch,
	withOwner,
} from "./facetOnlyIfChangedModel";
import { operationFormFieldDecls } from "./formFieldScope";
import {
	casePropertyLabel,
	caseTypePhrase,
	operationSentence,
} from "./operationSentence";
import {
	destinationWrittenProperties,
	type OwnWriteMenuInput,
	ownWriteForMenu,
	ownWriteMenu,
	viaDestinationLine,
} from "./ownWriteMenuModel";
import { seedCaseOperationWrite, seedRenameValue } from "./seeds";
import { useOperationSentenceContext } from "./useOperationSentenceContext";
import { WritePropertyPicker } from "./WritePropertyPicker";

export function CaseOperationDetailCanvas({
	moduleUuid,
	formUuid,
	operationUuid,
}: {
	readonly moduleUuid: Uuid;
	readonly formUuid: Uuid;
	readonly operationUuid: Uuid;
}) {
	const view = useCaseOperations(formUuid);
	const sentenceContext = useOperationSentenceContext(formUuid);
	const navigate = useNavigate();
	const canEdit = useCanEdit();
	const caseTypes = useEffectiveCaseTypes();
	const headingRef = useRef<HTMLHeadingElement>(null);
	const [refusal, setRefusal] = useState<string | undefined>(undefined);
	const targetDraft = useCaseTargetDraft(formUuid, operationUuid);
	const conditionSlot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_condition",
		member: { operationUuid },
	} as const;
	const conditionContext = useExpressionSlotContext(conditionSlot);
	const retypeConditionSlot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_retype_condition",
		member: { operationUuid },
	} as const;
	const retypeConditionContext = useExpressionSlotContext(retypeConditionSlot);
	const renameConditionSlot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_rename_condition",
		member: { operationUuid },
	} as const;
	const renameConditionContext = useExpressionSlotContext(renameConditionSlot);
	const laterOwnerConditionSlot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_later_owner_condition",
		member: { operationUuid },
	} as const;
	const laterOwnerConditionContext = useExpressionSlotContext(
		laterOwnerConditionSlot,
	);

	const operations = view.operations;
	const index = operations.findIndex(
		(candidate) => candidate.uuid === operationUuid,
	);
	const operation = index < 0 ? undefined : operations[index];

	const fieldEntries = useFormFieldEntries(formUuid);
	const userProperties = useUserProperties();
	const placements = useCasePlacements(formUuid);
	const sessionCaseAvailable = useFormHasSessionCase(moduleUuid, formUuid);
	/* Clearing the condition unmounts the control that cleared it, so focus
	 * has to be handed forward to the Add button that replaces the editor. */
	const conditionCleared = useClearedSlotFocus(operation?.condition);
	/* Same shape for a removed row: the button pressed goes away with it. */
	const writeFocus = useRemovedRowFocus((operation?.writes ?? []).length);
	/* The scope an operation EXPRESSION resolves against is the module's case
	 * type: what `rules/caseOperations.ts::expressionContext` hands the
	 * checker, not the operation's destination type. The destination decides
	 * which PROPERTY a write may target; it never decides what the value may
	 * read. A module with no case type has no walkable origin, and the empty
	 * string is how the editor says so. */
	const expressionCaseType = useModuleCaseType(moduleUuid) ?? "";
	/* A link may point at "the case this form opened" only where this exact
	 * form loads one: the same rule the validator applies to a session target. */
	const sessionUnavailableReason = sessionCaseAvailable
		? undefined
		: "This form doesn't open with a case in hand";
	const formFields = useMemo(
		() =>
			operationFormFieldDecls(
				fieldEntries,
				operation?.forEach?.repeat,
				conditionContext?.form,
			),
		[fieldEntries, operation?.forEach?.repeat, conditionContext?.form],
	);

	/* Only the creates BEFORE this one are in scope: the same set the
	 * checker admits, so an `id-of` value can never name a case that does
	 * not exist yet at this point in the sequence. */
	const registers = sentenceContext.formType === "registration";
	const operationScope = useMemo<OperationValueScope>(() => {
		const creates: { uuid: Uuid; label: string }[] = [];
		for (const candidate of operations) {
			if (candidate.uuid === operationUuid) break;
			// A registration's own case is the case the form creates, which
			// later changes name as they name any earlier create's.
			if (
				candidate.action === "create" ||
				(candidate.action === "own" && registers)
			) {
				creates.push({ uuid: candidate.uuid, label: candidate.id });
			}
		}
		return { creates };
	}, [operations, operationUuid, registers]);

	useEffect(() => {
		headingRef.current?.focus();
	}, []);

	const backToList = () => navigate.openFormOperations(moduleUuid, formUuid);

	if (operation === undefined || conditionContext === undefined) {
		/* The recovery effect scrubs a stale uuid on the next tick; until it
		 * does, say what happened rather than rendering a blank. */
		return (
			<ContentFrame width="3xl" className="px-6 pb-24 pt-6">
				<p className="text-[14px] leading-relaxed text-nova-text-muted">
					That change is no longer part of this form.
				</p>
			</ContentFrame>
		);
	}

	const own = operation.action === "own";
	const caseTypeFormula =
		operation.action === "create"
			? operation.typeExpression
			: operation.retypeExpression;
	const computesType = caseTypeFormula !== undefined;
	const caseTypeFields = formFields.filter(
		({ dataType }) =>
			dataType === undefined ||
			dataType === "text" ||
			dataType === "single_select" ||
			dataType === "multi_select",
	);
	const runConditionReason =
		operation.action === "create"
			? caseTypeChoiceRunConditionReason(operation.typeChoice)
			: undefined;
	const formType = sentenceContext.formType ?? "followup";
	const destination = computesType
		? ""
		: (operation.retype ?? view.caseTypeOf(operation) ?? expressionCaseType);
	const target = operationTarget(operation, formType);
	const destinationType = caseTypes.find(
		(caseType) => caseType.name === destination,
	);
	const sentence = operationSentence(operation, sentenceContext);

	const operationCanEdit = canEdit;
	const commit = (next: CaseOperation): boolean => {
		if (!operationCanEdit) return false;
		const outcome = view.update(next);
		/* A change that moves where CommCare HQ keeps published answers waits
		 * in the identity-move dialog: no message, and nothing refused. */
		setRefusal(
			outcome.ok || outcome.messages.length === 0
				? undefined
				: outcome.messages.join(" "),
		);
		return outcome.ok;
	};
	const runtimeTargetExpression = own
		? undefined
		: target.kind === "expression"
			? target.expr
			: targetDraft.expression;

	const editorScope = {
		caseTypes,
		currentCaseType: expressionCaseType,
		userProperties,
		formFields,
		operationScope,
	} as const;

	const relationshipPlacement = own
		? placements.own?.placement
		: placements.operations.find(
				(entry) => entry.operationUuid === operation.uuid,
			)?.entry.placement;
	const relationshipFields =
		relationshipPlacement?.kind === "advanced" &&
		(operation.action === "create" || (own && formType === "registration"))
			? fieldEntries.filter(
					({ repeat, kind }) =>
						repeat === undefined &&
						kind !== "group" &&
						kind !== "repeat" &&
						kind !== "section",
				)
			: [];
	/* The own arm's writes on a follow-up or close form may save to a case
	 * above the form's case and keep only a changed answer; no other change's
	 * writes may. */
	const ancestors =
		operation.action === "own"
			? ancestorCaseWriteChoices(
					caseTypes,
					expressionCaseType || undefined,
					formType,
					placements.own?.placement.kind === "basic",
				)
			: [];
	const writeMenu = (writeIndex: number): OwnWriteMenuInput | undefined =>
		operation.action === "own" && operationCanEdit
			? {
					formType,
					own: operation,
					writeIndex,
					ancestors,
					ownHome: placements.own?.home,
					verdict: view.editVerdict,
				}
			: undefined;
	/* Whether the rename and the owner are saved only when changed: offered
	 * where CommCare HQ applies the mode to them (`facetOnlyIfChangedModel`). */
	const facetSwitch = (facet: "name" | "owner") =>
		operationCanEdit
			? facetOnlyIfChangedSwitch({
					facet,
					operation,
					formType,
					inSaveToCase:
						(own
							? placements.own?.home
							: placements.operations.find(
									(entry) => entry.operationUuid === operation.uuid,
								)?.entry.home) === "save-to-case",
					verdict: view.editVerdict,
				})
			: undefined;
	const nameSwitch = facetSwitch("name");
	const ownerSwitch = facetSwitch("owner");
	/** The case type a write lands on: the operation's, or the one its `via`
	 *  reaches from the form's case. */
	const writeCaseType = (write: CaseOperationWrite): string => {
		if (write.via === undefined) return destination;
		const reached = resolveRelationDestination(
			{ kind: "ancestor", via: write.via },
			expressionCaseType || undefined,
			caseTypes,
		);
		return reached.ok ? reached.caseType : destination;
	};

	return (
		<ContentFrame width="3xl" className="px-6 pb-24 pt-6">
			<div className="mb-5 flex flex-wrap items-center gap-2">
				<Button
					type="button"
					variant="ghost"
					onClick={backToList}
					className="-ml-2"
				>
					<Icon icon={tablerArrowLeft} width="16" height="16" />
					All case changes
				</Button>
				<span className="text-[13px] text-nova-text-muted">
					{index + 1} of {operations.length}
				</span>
				<span className="ml-auto flex gap-1">
					<Button
						type="button"
						variant="ghost"
						disabled={index === 0}
						aria-label="Previous change"
						onClick={() => {
							const previous = operations[index - 1];
							if (previous !== undefined) {
								navigate.openFormOperations(
									moduleUuid,
									formUuid,
									previous.uuid,
								);
							}
						}}
					>
						<Icon icon={tablerChevronLeft} width="16" height="16" />
						Previous
					</Button>
					<Button
						type="button"
						variant="ghost"
						disabled={index === operations.length - 1}
						aria-label="Next change"
						onClick={() => {
							const next = operations[index + 1];
							if (next !== undefined) {
								navigate.openFormOperations(moduleUuid, formUuid, next.uuid);
							}
						}}
					>
						Next
						<Icon icon={tablerChevronRight} width="16" height="16" />
					</Button>
				</span>
			</div>

			<header className="mb-7">
				<p className="text-[13px] font-medium text-nova-text-muted">
					{operation.id}
				</p>
				<h1
					ref={headingRef}
					tabIndex={-1}
					className="mt-1 font-display text-2xl font-semibold tracking-tighter text-nova-text outline-none"
				>
					{sentence.lead}
				</h1>
				<p className="mt-2 max-w-2xl text-[14px] leading-relaxed text-nova-text-muted">
					{own
						? "Everything this form saves to its own case when it is submitted. Each value a question saves here also shows on that question as where it saves to."
						: "Everything this change works out when the form is submitted. What kind of change it is, and which case it acts on, are in the panel beside this screen."}
				</p>
			</header>

			{refusal !== undefined && (
				<div
					role="alert"
					className="mb-4 flex gap-2 rounded-xl border border-nova-rose/25 bg-nova-rose/[0.06] px-3 py-2.5 text-[13px] leading-relaxed text-nova-text-secondary"
				>
					<Icon
						icon={tablerAlertCircle}
						width="16"
						height="16"
						className="mt-0.5 shrink-0 text-nova-rose"
					/>
					<span>{refusal}</span>
				</div>
			)}

			<fieldset disabled={!operationCanEdit} className="contents">
				{!own && (
					<Section
						title="When this runs"
						description={
							runConditionReason ??
							(operation.condition === undefined
								? "Every time this form is submitted."
								: "Only when this is true of the submitted answers.")
						}
						action={
							operation.condition !== undefined && operationCanEdit ? (
								<ClearConditionButton
									label="Always run"
									title="Always run this change?"
									consequence="It will happen on every submission of this form."
									finalFocus={() => conditionCleared.addRef.current}
									onConfirm={() => {
										conditionCleared.onCleared();
										commit({ ...operation, condition: undefined });
									}}
								/>
							) : undefined
						}
					>
						{operation.condition === undefined ? (
							<AddSlotButton
								ref={conditionCleared.addRef}
								label="Add a condition"
								disabled={!operationCanEdit || runConditionReason !== undefined}
								onClick={() =>
									commit({
										...operation,
										condition: firstComparisonDefault({
											expressionContext: conditionContext,
											caseTypes,
											currentCaseType: expressionCaseType,
											knownInputs: [],
											userProperties,
											formFields,
											operationScope,
											// What the slot may read: a case-loading form's case,
											// else no case (`shared/editorAxes.ts`).
											...editorAxesOf(conditionContext),
										}),
									})
								}
							/>
						) : (
							<ConditionSlotEditor
								slot={conditionSlot}
								value={operation.condition}
								onChange={(condition: Expression) =>
									commit({ ...operation, condition })
								}
								rootLabel="when this runs"
								caseTypes={caseTypes}
								currentCaseType={expressionCaseType}
								userProperties={userProperties}
								formFields={formFields}
								operationScope={operationScope}
							/>
						)}
					</Section>
				)}

				{operation.action !== "own" &&
					runtimeTargetExpression !== undefined && (
						<Section
							title="Which case to change"
							description="Work out the case this change acts on. The result must be a case id."
							action={
								operation.target.kind !== "expression" && operationCanEdit ? (
									<Button
										type="button"
										variant="ghost"
										onClick={targetDraft.clear}
									>
										Cancel
									</Button>
								) : undefined
							}
						>
							<ExpressionSlotEditor
								slot={{
									entity: "form",
									uuid: formUuid,
									slot: "case_operation_target_expression",
									member: { operationUuid },
								}}
								candidate={{
									entity: "case-operation",
									value: {
										...operation,
										target: {
											kind: "expression" as const,
											expr: runtimeTargetExpression,
										},
									},
								}}
								value={runtimeTargetExpression}
								onChange={(expr: Expression) => {
									if (operation.target.kind === "expression") {
										commit({
											...operation,
											target: { kind: "expression" as const, expr },
										});
										return;
									}
									targetDraft.update(expr);
									const next = retargetCaseOperation(
										operation,
										{ kind: "expression", expr },
										operations.slice(0, index),
										sessionCaseAvailable ? expressionCaseType : undefined,
									);
									if (commit(next)) targetDraft.clear();
								}}
								constraint={caseOperationRuntimeTargetConstraint()}
								{...editorScope}
								// A runtime target may not name a create's output: target
								// that create directly instead. Owner sentinels are withheld
								// because this is not an owner-value slot.
								operationScope={RUNTIME_TARGET_OPERATION_SCOPE}
							/>
						</Section>
					)}

				{caseTypeFormula !== undefined && (
					<Section
						title="How this form chooses the case type"
						description="The case uses the type this formula returns."
					>
						<ExpressionSlotEditor
							slot={{
								entity: "form",
								uuid: formUuid,
								slot:
									operation.action === "create"
										? "case_operation_type_expression"
										: "case_operation_retype_expression",
								member: { operationUuid },
							}}
							value={caseTypeFormula}
							onChange={(formula) => {
								if (operation.action === "create")
									commit({ ...operation, typeExpression: formula });
								else if (operation.action === "update")
									commit({ ...operation, retypeExpression: formula });
							}}
							constraint={caseOperationTextConstraint()}
							{...editorScope}
						/>
					</Section>
				)}

				{((operation.action === "create" &&
					operation.typeChoice === undefined &&
					operation.typeCalculation === undefined) ||
					operation.action === "update") &&
					caseTypeFormula === undefined &&
					operationCanEdit &&
					caseTypeFields.length > 0 && (
						<Section
							title="Choose the case type from an answer"
							description="Pick a question that supplies the case type. You can then edit the formula."
						>
							<DropdownMenu>
								<DropdownMenuTrigger
									render={<Button type="button" variant="outline" />}
								>
									Choose a question
									<Icon icon={tablerChevronRight} width="14" height="14" />
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start">
									{caseTypeFields.map(({ uuid }) => {
										const formula = term(formField(uuid));
										const next =
											operation.action === "create"
												? {
														...operation,
														caseType: "",
														typeExpression: formula,
													}
												: {
														...operation,
														retype: undefined,
														retypeExpression: formula,
													};
										const verdict = view.editVerdict(next);
										return (
											<DropdownMenuItem
												key={uuid}
												disabled={!verdict.ok}
												onClick={() => commit(next)}
											>
												{formFieldDisplayLabel(uuid, formFields)}
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuContent>
							</DropdownMenu>
						</Section>
					)}

				{(operation.action === "create" ||
					(own && formType === "registration")) &&
					operation.name !== undefined && (
						<Section
							title="The case's name"
							description="What people will see this case called in lists."
						>
							<ExpressionSlotEditor
								slot={{
									entity: "form",
									uuid: formUuid,
									slot: "case_operation_name",
									member: { operationUuid },
								}}
								value={operation.name}
								onChange={(name: Expression) => commit({ ...operation, name })}
								constraint={caseOperationTextConstraint()}
								{...editorScope}
							/>
						</Section>
					)}

				{operation.action === "create" &&
					operation.retypeExpression !== undefined && (
						<Section
							title="Type after creating the case"
							description="The created case changes to the type this formula returns."
						>
							<ExpressionSlotEditor
								slot={{
									entity: "form",
									uuid: formUuid,
									slot: "case_operation_retype_expression",
									member: { operationUuid },
								}}
								value={operation.retypeExpression}
								onChange={(retypeExpression) =>
									commit({ ...operation, retypeExpression })
								}
								constraint={caseOperationTextConstraint()}
								{...editorScope}
							/>
						</Section>
					)}

				{operation.action === "create" &&
					operation.retypeExpression === undefined &&
					operationCanEdit &&
					caseTypeFields.length > 0 && (
						<Section
							title="Choose the type after creating the case"
							description="Pick an answer to change the created case's type. You can then edit the formula."
						>
							<DropdownMenu>
								<DropdownMenuTrigger
									render={<Button type="button" variant="outline" />}
								>
									Choose a question
									<Icon icon={tablerChevronRight} width="14" height="14" />
								</DropdownMenuTrigger>
								<DropdownMenuContent align="start">
									{caseTypeFields.map(({ uuid }) => {
										const next = {
											...operation,
											retype: undefined,
											retypeExpression: term(formField(uuid)),
										};
										return (
											<DropdownMenuItem
												key={uuid}
												disabled={!view.editVerdict(next).ok}
												onClick={() => commit(next)}
											>
												{formFieldDisplayLabel(uuid, formFields)}
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuContent>
							</DropdownMenu>
						</Section>
					)}

				{(operation.action === "create" || operation.action === "update") &&
					(operation.retype !== undefined ||
						operation.retypeExpression !== undefined) && (
						<Section
							title="When the type changes"
							description="Other case changes still run when this condition is false."
							action={
								operation.retypeCondition && (
									<Button
										type="button"
										variant="ghost"
										disabled={!operationCanEdit}
										onClick={() =>
											commit({ ...operation, retypeCondition: undefined })
										}
									>
										Always change the type
									</Button>
								)
							}
						>
							{operation.retypeCondition === undefined ? (
								<AddSlotButton
									label="Add a condition"
									disabled={
										!operationCanEdit || retypeConditionContext === undefined
									}
									onClick={() => {
										if (retypeConditionContext === undefined) return;
										commit({
											...operation,
											retypeCondition: firstComparisonDefault({
												expressionContext: retypeConditionContext,
												caseTypes,
												currentCaseType: expressionCaseType,
												knownInputs: [],
												userProperties,
												formFields,
												operationScope,
												...editorAxesOf(retypeConditionContext),
											}),
										});
									}}
								/>
							) : (
								<ConditionSlotEditor
									slot={retypeConditionSlot}
									value={operation.retypeCondition}
									onChange={(retypeCondition) =>
										commit({ ...operation, retypeCondition })
									}
									rootLabel="when the type changes"
									caseTypes={caseTypes}
									currentCaseType={expressionCaseType}
									userProperties={userProperties}
									formFields={formFields}
									operationScope={operationScope}
								/>
							)}
						</Section>
					)}

				{own && formType !== "registration" && (
					<OptionalExpressionSection
						slot={{
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_name",
							member: { operationUuid },
						}}
						title="Give the case a new name"
						description="Changes what people see this case called."
						addLabel="Set a new name"
						clearLabel="Leave the name alone"
						clearTitle="Leave the name alone?"
						clearConsequence="This form will stop renaming its case."
						value={operation.name}
						canEdit={operationCanEdit}
						seed={() => seedRenameValue(destination, formFields)}
						onChange={(name) => commit({ ...operation, name })}
						constraint={caseOperationTextConstraint()}
						editorScope={editorScope}
						footer={
							nameSwitch !== undefined && (
								<FacetOnlyIfChangedToggle
									toggle={nameSwitch}
									onCommit={commit}
								/>
							)
						}
					/>
				)}

				{(operation.action === "update" || operation.action === "create") && (
					<OptionalExpressionSection
						slot={{
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_rename",
							member: { operationUuid },
						}}
						title={
							operation.action === "create"
								? "Rename after creation"
								: "Give the case a new name"
						}
						description="Changes what people see this case called."
						addLabel="Set a new name"
						clearLabel="Leave the name alone"
						clearTitle="Leave the name alone?"
						clearConsequence="This change will stop renaming the case."
						value={operation.rename}
						canEdit={operationCanEdit}
						seed={() => seedRenameValue(destination, formFields)}
						onChange={(rename) =>
							commit({
								...operation,
								rename,
								...(rename === undefined && { renameCondition: undefined }),
							})
						}
						constraint={caseOperationTextConstraint()}
						editorScope={editorScope}
						footer={
							<>
								{nameSwitch !== undefined && (
									<FacetOnlyIfChangedToggle
										toggle={nameSwitch}
										onCommit={commit}
									/>
								)}
								{operation.renameCondition !== undefined ? (
									<ConditionSlotEditor
										slot={renameConditionSlot}
										value={operation.renameCondition}
										onChange={(renameCondition) =>
											commit({ ...operation, renameCondition })
										}
										rootLabel="rename only when this is true"
										{...editorScope}
									/>
								) : (
									operation.rename !== undefined &&
									nameSwitch === undefined && (
										<AddSlotButton
											label="Add a rename condition"
											disabled={
												!operationCanEdit ||
												renameConditionContext === undefined
											}
											onClick={() => {
												if (!renameConditionContext) return;
												commit({
													...operation,
													renameCondition: firstComparisonDefault({
														expressionContext: renameConditionContext,
														...editorScope,
														...editorAxesOf(renameConditionContext),
														knownInputs: [],
													}),
												});
											}}
										/>
									)
								)}
							</>
						}
					/>
				)}

				{operation.action !== "close" && (
					<CaseOwnerSection
						slot={{
							entity: "form",
							uuid: formUuid,
							slot: "case_operation_owner",
							member: { operationUuid },
						}}
						action={
							operation.action === "own"
								? formType === "registration"
									? "create"
									: "update"
								: operation.action
						}
						value={operation.owner}
						canEdit={operationCanEdit}
						onChange={(owner) => commit(withOwner(operation, owner, formType))}
						editorScope={editorScope}
						footer={
							ownerSwitch !== undefined && (
								<FacetOnlyIfChangedToggle
									toggle={ownerSwitch}
									onCommit={commit}
								/>
							)
						}
					/>
				)}

				{((operation.action === "update" && operation.owner !== undefined) ||
					operation.action === "create") &&
					operation.ownerOnlyIfChanged === undefined &&
					operation.ownerAfterCreate === undefined && (
						<OwnerConditionSection
							slot={{
								entity: "form",
								uuid: formUuid,
								slot: "case_operation_owner_condition",
								member: { operationUuid },
							}}
							value={operation.ownerCondition}
							canEdit={operationCanEdit}
							onChange={(ownerCondition) =>
								commit({ ...operation, ownerCondition })
							}
							editorScope={editorScope}
							createsCase={operation.action === "create"}
						/>
					)}

				{operation.action === "create" &&
					canSetOwnerAfterCreate(
						operation,
						formType,
						operations.length === 1,
					) && (
						<CaseOwnerSection
							slot={{
								entity: "form",
								uuid: formUuid,
								slot: "case_operation_later_owner",
								member: { operationUuid },
							}}
							action="update"
							title="Change the owner after creation"
							value={operation.ownerAfterCreate?.value}
							canEdit={
								operationCanEdit && laterOwnerConditionContext !== undefined
							}
							onChange={(value) => {
								if (value === undefined) {
									commit({ ...operation, ownerAfterCreate: undefined });
									return;
								}
								commit({
									...operation,
									ownerAfterCreate: { ...operation.ownerAfterCreate, value },
								});
							}}
							editorScope={editorScope}
							footer={
								operation.ownerAfterCreate?.condition !== undefined ? (
									<ConditionSlotEditor
										slot={laterOwnerConditionSlot}
										value={operation.ownerAfterCreate.condition}
										onChange={(condition) => {
											if (operation.ownerAfterCreate === undefined) return;
											commit({
												...operation,
												ownerAfterCreate: {
													...operation.ownerAfterCreate,
													condition,
												},
											});
										}}
										rootLabel="when the initial owner changes"
										{...editorScope}
									/>
								) : (
									operation.ownerAfterCreate !== undefined && (
										<AddSlotButton
											label="Add an owner change condition"
											disabled={
												!operationCanEdit ||
												laterOwnerConditionContext === undefined
											}
											onClick={() => {
												if (
													!laterOwnerConditionContext ||
													!operation.ownerAfterCreate
												)
													return;
												commit({
													...operation,
													ownerAfterCreate: {
														...operation.ownerAfterCreate,
														condition: firstComparisonDefault({
															expressionContext: laterOwnerConditionContext,
															...editorScope,
															...editorAxesOf(laterOwnerConditionContext),
															knownInputs: [],
														}),
													},
												});
											}}
										/>
									)
								)
							}
						/>
					)}

				<Section
					title="What it saves"
					description={
						computesType
							? "Text values saved onto the case this form creates."
							: destinationType === undefined
								? `Values saved onto the ${caseTypePhrase(destination)} case.`
								: `Values saved onto the ${caseTypePhrase(destination)} case. They stay on the case after the form is submitted.`
					}
				>
					<div className="space-y-3">
						{(operation.writes ?? []).length === 0 && !operationCanEdit && (
							<p className="text-[13px] leading-relaxed text-nova-text-muted">
								This change saves no values.
							</p>
						)}
						{(operation.writes ?? []).map((write, writeIndex) => (
							<WriteRow
								formUuid={formUuid}
								operationUuid={operationUuid}
								key={JSON.stringify([write.property, write.via ?? null])}
								write={write}
								canEdit={operationCanEdit}
								editorScope={editorScope}
								removeRef={writeFocus.register(writeIndex)}
								destinationType={
									write.fromLinkedRecord
										? undefined
										: computesType
											? "text"
											: view.writeValueType(
													operation.uuid,
													writeCaseType(write),
													write.property,
												)
								}
								viaLine={
									write.via === undefined
										? undefined
										: write.fromLinkedRecord
											? `The record linked by ${write.via.map((step) => step.identifier).join(", then ")}`
											: viaDestinationLine(writeCaseType(write), write.via)
								}
								menu={writeMenu(writeIndex)}
								onReplace={commit}
								onChange={(next) =>
									commit({
										...operation,
										writes: (operation.writes ?? []).map((candidate, i) =>
											i === writeIndex ? next : candidate,
										),
									})
								}
								onRemove={() => {
									writeFocus.onRemoved(writeIndex);
									commit({
										...operation,
										writes: (operation.writes ?? []).filter(
											(_, i) => i !== writeIndex,
										),
									});
								}}
							/>
						))}
						{operationCanEdit && (
							<WritePropertyPicker
								triggerRef={writeFocus.addRef}
								caseTypeName={destination}
								alreadyWritten={destinationWrittenProperties(operation)}
								formFields={formFields}
								onChoose={(property, value) => {
									commit({
										...operation,
										writes: [
											...(operation.writes ?? []),
											seedCaseOperationWrite(property, value),
										],
									});
									return undefined;
								}}
							/>
						)}
					</div>
				</Section>

				<Section
					title="Change attribution"
					description="Set the date, time or worker recorded for this case change."
				>
					{(
						[
							{
								property: "modifiedAt",
								slot: "case_operation_modified_at",
								title: "Change date and time",
								defaultLabel: "Use the form’s completion time",
								seed: () =>
									({ kind: "now", clock: "form-completion" }) as const,
							},
							{
								property: "modifiedBy",
								slot: "case_operation_modified_by",
								title: "Recorded worker",
								defaultLabel: "Use the submitting worker",
								seed: actingUser,
							},
						] as const
					).map(({ property, slot, title, defaultLabel, seed }) => {
						const value = operation[property];
						const next = { ...operation, [property]: seed() };
						return value === undefined ? (
							<AddSlotButton
								key={property}
								label={`Set ${title.toLowerCase()}`}
								disabled={!operationCanEdit || !view.editVerdict(next).ok}
								onClick={() => commit(next)}
							/>
						) : (
							<div key={property} className="space-y-2">
								<h3 className="text-sm">{title}</h3>
								<ExpressionSlotEditor
									slot={{
										entity: "form",
										uuid: formUuid,
										slot,
										member: { operationUuid },
									}}
									value={value}
									onChange={(expression) =>
										commit({ ...operation, [property]: expression })
									}
									{...editorScope}
								/>
								<Button
									type="button"
									variant="ghost"
									disabled={!operationCanEdit}
									onClick={() =>
										commit({ ...operation, [property]: undefined })
									}
								>
									{defaultLabel}
								</Button>
							</div>
						);
					})}
				</Section>

				{operation.action !== "close" && (
					<Section
						title="Connections to other cases"
						description="How this case relates to another one. A connection can also be broken here, that is what an author reaches for when a temporary grouping has served its purpose."
					>
						<CaseOperationLinks
							formUuid={formUuid}
							operation={operation}
							placement={relationshipPlacement}
							canEdit={operationCanEdit}
							relationshipFields={relationshipFields}
							defaultTargetType={
								(caseOperationTargetTypeAfter(
									operations.slice(0, index),
									{ kind: "session" },
									expressionCaseType || undefined,
								) ??
									expressionCaseType) ||
								destination
							}
							precedingOperations={operations.slice(0, index)}
							initialSessionCaseType={
								sessionCaseAvailable
									? expressionCaseType || undefined
									: undefined
							}
							// The only editor a link mounts is a runtime target, so
							// `operationScope` is withheld here rather than overridden
							// there: the rows fix it to the target scope themselves.
							editorScope={{
								caseTypes,
								currentCaseType: expressionCaseType,
								userProperties,
								formFields,
							}}
							targetContext={{
								priorCreates: operationScope.creates,
								sessionUnavailableReason,
								// A case cannot connect to itself, so the change's own
								// target is withheld with that reason.
								excludes: target,
							}}
							editVerdict={(links) => view.editVerdict({ ...operation, links })}
							onChange={(links) => commit({ ...operation, links })}
						/>
					</Section>
				)}
			</fieldset>
		</ContentFrame>
	);
}

type LocationOwnerExpression = Extract<Expression, { kind: "term" }> & {
	readonly term:
		| { readonly kind: "fixed-location"; readonly locationUuid: Uuid }
		| {
				readonly kind: "owner-location-at-level";
				readonly levelUuid: Uuid;
				readonly ownerCaseType: string;
		  };
};

function locationOwnerExpression(
	value: Expression | undefined,
): LocationOwnerExpression | undefined {
	if (
		value?.kind !== "term" ||
		(value.term.kind !== "fixed-location" &&
			value.term.kind !== "owner-location-at-level")
	) {
		return undefined;
	}
	return value as LocationOwnerExpression;
}

/**
 * A case owner is the one expression slot whose choices include organization
 * rows. Those identities live outside the blueprint, so this small owner owns
 * their picker instead of teaching the generic expression menu to fetch an
 * app-scoped store it otherwise never needs.
 */
export function CaseOwnerSection({
	slot,
	action,
	title = "Who owns the case",
	value,
	canEdit,
	onChange,
	editorScope,
	footer,
}: {
	readonly action: "create" | "update";
	readonly title?: string;
	readonly slot: ExpressionSlotRef;
	readonly value: Expression | undefined;
	readonly canEdit: boolean;
	readonly onChange: (next: Expression | undefined) => void;
	readonly editorScope: EditorScope;
	/** Shown under the owner, such as its Save only if changed switch. */
	readonly footer?: React.ReactNode;
}) {
	const appId = useAppId();
	const organization = useOrganization(appId ?? "");
	const organizationIssue = organizationOwnerModeIssue(organization);
	const organizationReady = organizationIssue === undefined;
	const doc = useOrganizationRuleInputs();
	const levels = useOrganizationLevels();
	const levelRecord = useMemo(
		() => Object.fromEntries(levels.map((level) => [level.uuid, level])),
		[levels],
	);
	const fixedLocationCandidates = useMemo(
		() =>
			organization.locations.filter((location) => {
				if (location.archivedAt !== null) return false;
				const level = levelRecord[location.levelUuid];
				return level !== undefined && levelOwnsCases(level);
			}),
		[levelRecord, organization.locations],
	);
	const reverseLevels = useMemo(
		() =>
			levels.filter(
				(level) =>
					levelOwnsCases(level) &&
					ancestorLevels(level, levelRecord).some(levelOwnsCases),
			),
		[levelRecord, levels],
	);
	// Following the current owner needs the form's case, which only a
	// case-loading form opens with.
	const ownerContext = useExpressionSlotContext(slot);
	const reverseAvailable =
		ownerContext !== undefined &&
		editorAxesOf(ownerContext).caseDataScope !== "global";
	// Where CommCare HQ manages the places, a source with no destination or
	// two is answered in CommCare HQ and a refresh, as the commit answers it.
	const remoteQuery = useMemo(
		() =>
			organization.paged && reverseLevels.length
				? JSON.stringify(
						placeRuleRequest(
							doc,
							organization.revision,
							reverseLevels.map((level) => level.uuid),
						),
					)
				: undefined,
		[organization.paged, organization.revision, doc, reverseLevels],
	);
	const [checked, setChecked] = useState<{
		key: string;
		error?: string;
		issues?: Record<string, string>;
	}>();
	useEffect(() => {
		if (!remoteQuery || !appId) return;
		let live = true;
		readPlaceRuleIssuesAction(appId, JSON.parse(remoteQuery)).then(
			(response) => {
				if (live)
					setChecked(
						response.success
							? {
									key: remoteQuery,
									issues: response.data.reverse,
									error: response.data.assignment,
								}
							: { key: remoteQuery, error: response.message },
					);
			},
			() => {
				if (live)
					setChecked({
						key: remoteQuery,
						error:
							"Nova couldn’t check these places. Open Organization to refresh them.",
					});
			},
		);
		return () => {
			live = false;
		};
	}, [appId, remoteQuery]);
	const reverseLevelIssues = useMemo(() => {
		if (remoteQuery)
			return new Map(
				reverseLevels.map((level) => [
					level.uuid,
					checked?.key === remoteQuery
						? (checked.error ?? checked.issues?.[level.uuid])
						: "Checking the places at this level.",
				]),
			);
		const managed = managedPlacesContext(organization.hq);
		return new Map(
			reverseLevels.map((level) => [
				level.uuid,
				reverseLocationOwnerRefusal(
					doc,
					organization.locations,
					level.uuid,
					managed,
				),
			]),
		);
	}, [
		doc,
		organization.hq,
		organization.locations,
		reverseLevels,
		remoteQuery,
		checked,
	]);
	const fixedModeIssue = fixedOwnerModeIssue(
		organization,
		fixedLocationCandidates.length,
	);
	const reverseModeIssue =
		organizationIssue ??
		(!reverseAvailable
			? "This form does not open a case, so there is no current owner to start from."
			: editorScope.currentCaseType === ""
				? "This case change has no current case type to follow."
				: reverseLevels.length === 0
					? "Add a case-owning level beneath another case-owning level first."
					: undefined);
	const selected = locationOwnerExpression(value);
	const selectedFixedLocationUuid =
		selected?.term.kind === "fixed-location"
			? selected.term.locationUuid
			: undefined;
	const fixedOwnerPendingLabel =
		selectedFixedLocationUuid !== undefined &&
		!fixedLocationCandidates.some(
			(location) => location.id === selectedFixedLocationUuid,
		)
			? pendingFixedOwnerLabel(organization)
			: undefined;
	const selectedLevelUuid =
		selected?.term.kind === "owner-location-at-level"
			? selected.term.levelUuid
			: undefined;
	const selectedLevelName =
		selectedLevelUuid !== undefined
			? (levels.find((level) => level.uuid === selectedLevelUuid)?.name ??
				"A level that no longer exists")
			: undefined;
	const [draftMode, setDraftMode] = useState<CaseOwnerModeDraft>();
	const displayedMode = caseOwnerMode(value, draftMode);
	const displayedModeLabel =
		displayedMode === "fixed"
			? "A particular place"
			: displayedMode === "reverse"
				? "A place beneath the current case owner"
				: "A person, form answer, or case value";
	const copy = caseOwnerCopy(action);
	const { addRef, onCleared } = useClearedSlotFocus(value);

	const changeMode = (next: unknown) => {
		const change = caseOwnerModeChange(next, value, {
			fixed: fixedModeIssue,
			reverse: reverseModeIssue,
		});
		if (change.kind === "change") {
			setDraftMode(undefined);
			onChange(change.value);
		} else if (change.kind === "stage") {
			setDraftMode(change.draft);
		}
	};

	return (
		<Section
			title={title}
			description={copy.description}
			action={
				value !== undefined && canEdit ? (
					<ClearConditionButton
						label={copy.clearLabel}
						title={copy.clearTitle}
						consequence={copy.clearConsequence}
						finalFocus={() => addRef.current}
						onConfirm={() => {
							setDraftMode(undefined);
							onCleared();
							onChange(undefined);
						}}
					/>
				) : undefined
			}
		>
			{organization.loading && (
				<p className="mb-3 text-[12px] text-nova-text-muted">Loading places…</p>
			)}
			{organization.error !== undefined && (
				<p
					role="alert"
					className="mb-3 text-[12px] leading-relaxed text-nova-red"
				>
					Places could not be loaded: {organization.error}{" "}
					<Button
						type="button"
						variant="ghost"
						className="min-h-11 px-2 text-[12px] text-nova-violet-bright"
						onClick={organization.reload}
					>
						Try again
					</Button>
				</p>
			)}
			{organization.warning !== undefined && (
				<p
					role="status"
					className="mb-3 rounded-lg border border-nova-amber/40 bg-nova-amber/[0.06] px-3 py-2 text-[12px] leading-relaxed text-nova-text-secondary"
				>
					Saved places could not be refreshed, so place-based owner choices are
					paused. {organization.warning}{" "}
					<Button
						type="button"
						variant="ghost"
						className="min-h-11 px-2 text-[12px] text-nova-violet-bright"
						onClick={organization.reload}
					>
						Try again
					</Button>
				</p>
			)}
			{organization.refreshing && organization.warning === undefined && (
				<p role="status" className="mb-3 text-[12px] text-nova-text-muted">
					Refreshing places…
				</p>
			)}
			{value === undefined ? (
				<AddSlotButton
					ref={addRef}
					label="Choose an owner"
					disabled={!canEdit}
					onClick={() => {
						setDraftMode(undefined);
						onChange(actingUser());
					}}
				/>
			) : (
				<div className="space-y-3">
					<div>
						<p className="mb-1.5 text-[12px] font-medium text-nova-text-secondary">
							How to choose the owner
						</p>
						<Select
							value={displayedMode}
							onValueChange={changeMode}
							disabled={!canEdit}
						>
							<SelectTrigger
								wrapValue
								className="w-full"
								aria-label="How to choose the owner"
							>
								<SelectValue>{displayedModeLabel}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="expression">
									A person, form answer, or case value
								</SelectItem>
								<OwnerIssueSelectItem value="fixed" issue={fixedModeIssue}>
									A particular place
								</OwnerIssueSelectItem>
								<OwnerIssueSelectItem value="reverse" issue={reverseModeIssue}>
									A place beneath the current case owner
								</OwnerIssueSelectItem>
							</SelectContent>
						</Select>
					</div>

					{displayedMode === "fixed" ? (
						<div>
							<p className="mb-1.5 text-[12px] font-medium text-nova-text-secondary">
								Place that owns the case
							</p>
							<LocationChoiceSelect
								remote={
									organization.paged && appId
										? {
												appId,
												revision: organization.revision,
												activeOnly: true,
												levelIds: levels
													.filter(levelOwnsCases)
													.map((level) => level.uuid),
											}
										: undefined
								}
								locations={fixedLocationCandidates}
								value={
									selected?.term.kind === "fixed-location"
										? selected.term.locationUuid
										: ""
								}
								onValueChange={(locationUuid) => {
									setDraftMode(undefined);
									onChange(term(fixedLocation(asUuid(locationUuid))));
								}}
								ariaLabel="Place that owns the case"
								placeholder="Choose a place"
								disabled={!canEdit || fixedModeIssue !== undefined}
								triggerContent={
									fixedOwnerPendingLabel === undefined ? undefined : (
										<span>{fixedOwnerPendingLabel}</span>
									)
								}
								issueFor={(location) =>
									fixedLocationOwnerIssue(
										doc,
										location.path
											? [...organization.locations, ...location.path, location]
											: organization.locations,
										location.id,
									)
								}
							/>
							<p className="mt-2 text-[12px] leading-relaxed text-nova-text-muted">
								The place is stored by identity, so renaming it will not change
								this rule.
							</p>
						</div>
					) : displayedMode === "reverse" ? (
						<div>
							<p className="mb-1.5 text-[12px] font-medium text-nova-text-secondary">
								Level to find beneath the current owner
							</p>
							<Select
								value={
									selected?.term.kind === "owner-location-at-level"
										? selected.term.levelUuid
										: ""
								}
								onValueChange={(levelUuid) => {
									if (
										typeof levelUuid !== "string" ||
										!reverseLevels.some((level) => level.uuid === levelUuid) ||
										reverseLevelIssues.get(asUuid(levelUuid)) !== undefined
									) {
										return;
									}
									setDraftMode(undefined);
									onChange(
										term(
											ownerLocationAtLevel(
												asUuid(levelUuid),
												editorScope.currentCaseType,
											),
										),
									);
								}}
								disabled={!canEdit || !organizationReady}
							>
								<SelectTrigger
									wrapValue
									className="w-full"
									aria-label="Level to find beneath the current owner"
								>
									<SelectValue placeholder="Choose a level">
										{selectedLevelName}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{reverseLevels.map((level) => (
										<OwnerIssueSelectItem
											key={level.uuid}
											value={level.uuid}
											issue={reverseLevelIssues.get(level.uuid)}
										>
											{level.name}
										</OwnerIssueSelectItem>
									))}
								</SelectContent>
							</Select>
							<p className="mt-2 text-[12px] leading-relaxed text-nova-text-muted">
								Uses the current case owner to find the matching place at this
								level.
							</p>
						</div>
					) : (
						<ExpressionSlotEditor
							slot={slot}
							value={value}
							onChange={onChange}
							constraint={caseOperationTextConstraint()}
							{...editorScope}
						/>
					)}
				</div>
			)}
			{footer}
		</Section>
	);
}

function OwnerIssueSelectItem({
	value,
	issue,
	children,
}: {
	readonly value: string;
	readonly issue?: string;
	readonly children: React.ReactNode;
}) {
	return (
		<SelectItem wrap value={value} disabled={issue !== undefined}>
			<span className="flex min-w-0 flex-col gap-0.5">
				<span>{children}</span>
				{issue !== undefined && (
					<span className="whitespace-normal text-[11px] leading-snug text-nova-red">
						{issue}
					</span>
				)}
			</span>
		</SelectItem>
	);
}

function Section({
	title,
	description,
	action,
	children,
}: {
	readonly title: string;
	readonly description: string;
	readonly action?: React.ReactNode;
	readonly children: React.ReactNode;
}) {
	return (
		<section className="mb-6 rounded-2xl border border-white/[0.08] bg-nova-surface/25 p-4 @sm:p-5">
			<div className="mb-4 flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0">
					<h2 className="font-display tracking-tighter text-[17px] font-semibold text-nova-text">
						{title}
					</h2>
					<p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-nova-text-muted">
						{description}
					</p>
				</div>
				{action}
			</div>
			{children}
		</section>
	);
}

function AddSlotButton({
	label,
	disabled,
	onClick,
	ref,
}: {
	readonly label: string;
	readonly disabled: boolean;
	readonly onClick: () => void;
	/** So a clear can hand focus to the control that replaced its editor. */
	readonly ref?: React.Ref<HTMLButtonElement>;
}) {
	return (
		<Button
			ref={ref}
			type="button"
			variant="ghost"
			disabled={disabled}
			onClick={onClick}
			className="nova-add-slot w-full"
		>
			<Icon icon={tablerPlus} width="14" height="14" />
			{label}
		</Button>
	);
}

interface EditorScope {
	readonly caseTypes: ReturnType<typeof useEffectiveCaseTypes>;
	readonly currentCaseType: string;
	readonly userProperties: ReturnType<typeof useUserProperties>;
	readonly formFields: ReturnType<typeof operationFormFieldDecls>;
	readonly operationScope: OperationValueScope;
}

/** A slot that is either absent or a full expression, with one gesture
 *  each way. Absence is a real authored state, so removing is confirmed. */
function OptionalExpressionSection({
	slot,
	title,
	description,
	addLabel,
	clearLabel,
	clearTitle,
	clearConsequence,
	value,
	canEdit,
	seed,
	onChange,
	constraint,
	editorScope,
	footer,
}: {
	readonly slot: ExpressionSlotRef;
	readonly title: string;
	readonly description: string;
	readonly addLabel: string;
	readonly clearLabel: string;
	readonly clearTitle: string;
	readonly clearConsequence: string;
	readonly value: Expression | undefined;
	readonly canEdit: boolean;
	readonly seed: () => Expression;
	readonly onChange: (next: Expression | undefined) => void;
	readonly constraint: ReturnType<typeof storageAssignmentConstraint>;
	readonly editorScope: EditorScope;
	/** Shown under the value, such as its Save only if changed switch. */
	readonly footer?: React.ReactNode;
}) {
	const { addRef, onCleared } = useClearedSlotFocus(value);
	return (
		<Section
			title={title}
			description={description}
			action={
				value !== undefined && canEdit ? (
					<ClearConditionButton
						label={clearLabel}
						title={clearTitle}
						consequence={clearConsequence}
						finalFocus={() => addRef.current}
						onConfirm={() => {
							onCleared();
							onChange(undefined);
						}}
					/>
				) : undefined
			}
		>
			{value === undefined ? (
				<AddSlotButton
					ref={addRef}
					label={addLabel}
					disabled={!canEdit}
					onClick={() => onChange(seed())}
				/>
			) : (
				<ExpressionSlotEditor
					slot={slot}
					value={value}
					onChange={onChange}
					constraint={constraint}
					{...editorScope}
				/>
			)}
			{value !== undefined && footer}
		</Section>
	);
}

function OwnerConditionSection({
	slot,
	value,
	canEdit,
	onChange,
	editorScope,
	createsCase,
}: {
	readonly slot: ExpressionSlotRef;
	readonly value: Expression | undefined;
	readonly canEdit: boolean;
	readonly onChange: (next: Expression | undefined) => void;
	readonly editorScope: EditorScope;
	readonly createsCase: boolean;
}) {
	const expressionContext = useExpressionSlotContext(slot);
	const { addRef, onCleared } = useClearedSlotFocus(value);
	return (
		<Section
			title="When to assign the owner"
			description={
				createsCase
					? "If the condition is false, the submitting worker owns the new case."
					: "If the condition is false, the case keeps its current owner."
			}
			action={
				value !== undefined && canEdit ? (
					<ClearConditionButton
						label="Always assign"
						title="Always assign the owner?"
						consequence="The owner will be assigned every time this change runs."
						finalFocus={() => addRef.current}
						onConfirm={() => {
							onCleared();
							onChange(undefined);
						}}
					/>
				) : undefined
			}
		>
			{value === undefined ? (
				<AddSlotButton
					ref={addRef}
					label="Add an owner condition"
					disabled={!canEdit || expressionContext === undefined}
					onClick={() => {
						if (expressionContext === undefined) return;
						onChange(
							firstComparisonDefault({
								expressionContext,
								...editorScope,
								...editorAxesOf(expressionContext),
								knownInputs: [],
							}),
						);
					}}
				/>
			) : (
				<ConditionSlotEditor
					slot={slot}
					value={value}
					onChange={onChange}
					rootLabel="when the owner is assigned"
					{...editorScope}
				/>
			)}
		</Section>
	);
}

function WriteRow({
	formUuid,
	operationUuid,
	write,
	canEdit,
	editorScope,
	destinationType,
	viaLine,
	menu,
	onChange,
	onReplace,
	onRemove,
	removeRef,
}: {
	readonly formUuid: Uuid;
	readonly operationUuid: Uuid;
	readonly write: CaseOperationWrite;
	readonly canEdit: boolean;
	readonly editorScope: EditorScope;
	/** The declared type of the property being written, when the catalog
	 *  knows one. Absent means a brand-new property: the batch declares
	 *  it, so any storable value is admissible. */
	readonly destinationType: CasePropertyDataType | undefined;
	/** Where a write through `via` saves, stated under its name. */
	readonly viaLine?: string;
	/** The own arm's overflow menu, on a follow-up or close form only. */
	readonly menu?: OwnWriteMenuInput;
	readonly onChange: (next: CaseOperationWrite) => void;
	/** Commits a whole operation an overflow item planned. */
	readonly onReplace: (next: CaseOperation) => void;
	readonly onRemove: () => void;
	readonly removeRef?: React.Ref<HTMLButtonElement>;
}) {
	const conditionCleared = useClearedSlotFocus(write.condition);
	/* A write's key is its property and its `via`, so the slot's member
	 * names both. */
	const member = {
		operationUuid,
		property: write.property,
		...(write.via !== undefined && { via: write.via }),
	};
	const conditionSlot = {
		entity: "form",
		uuid: formUuid,
		slot: "case_operation_write_condition",
		member,
	} as const;
	const expressionContext = useExpressionSlotContext(conditionSlot);
	if (expressionContext === undefined)
		return <p role="status">This saved-value rule is no longer available.</p>;
	return (
		<div className="rounded-xl border border-white/[0.07] bg-nova-deep/30 p-3 @sm:p-4">
			<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
				<div className="min-w-0">
					<h3 className="break-words text-[14px] font-semibold text-nova-text">
						{casePropertyLabel(write.property)}
					</h3>
					{viaLine !== undefined && (
						<p
							className="mt-0.5 text-[13px] leading-relaxed text-nova-text-muted"
							data-case-write-via
						>
							{viaLine}
						</p>
					)}
					{write.onlyIfChanged === true && (
						<p
							className="mt-0.5 text-[13px] leading-relaxed text-nova-text-muted"
							data-case-write-only-if-changed
						>
							{SAVE_ONLY_IF_CHANGED_LINE}
						</p>
					)}
				</div>
				{canEdit && (
					<span className="flex flex-wrap items-center gap-1">
						<Button
							ref={removeRef}
							type="button"
							variant="ghost-destructive"
							onClick={onRemove}
							aria-label={`Stop saving ${write.property}`}
						>
							<Icon icon={tablerTrash} width="14" height="14" />
							Stop saving this
						</Button>
						{menu !== undefined && (
							<OwnWriteOverflow
								property={write.property}
								menu={menu}
								onReplace={onReplace}
							/>
						)}
					</span>
				)}
			</div>
			<ExpressionSlotEditor
				slot={{
					entity: "form",
					uuid: formUuid,
					slot: "case_operation_write_value",
					member,
				}}
				value={write.value}
				onChange={(value: Expression) => onChange({ ...write, value })}
				constraint={storageAssignmentConstraint(
					destinationType === undefined ? [] : [destinationType],
				)}
				{...editorScope}
			/>
			<div className="mt-3 border-t border-white/[0.06] pt-3">
				{write.condition === undefined ? (
					<AddSlotButton
						ref={conditionCleared.addRef}
						label="Only save this sometimes"
						disabled={!canEdit}
						onClick={() =>
							onChange({
								...write,
								condition: firstComparisonDefault({
									expressionContext,
									...editorScope,
									...editorAxesOf(expressionContext),
									knownInputs: [],
								}),
							})
						}
					/>
				) : (
					<div className="space-y-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<p className="text-[13px] font-medium text-nova-text-secondary">
								Only saved when
							</p>
							{canEdit && (
								<ClearConditionButton
									label="Always save it"
									title="Always save this value?"
									consequence="It will be saved every time this change runs."
									finalFocus={() => conditionCleared.addRef.current}
									onConfirm={() => {
										conditionCleared.onCleared();
										onChange({ ...write, condition: undefined });
									}}
								/>
							)}
						</div>
						<ConditionSlotEditor
							slot={conditionSlot}
							value={write.condition}
							onChange={(condition: Expression) =>
								onChange({ ...write, condition })
							}
							rootLabel={`when ${write.property} is saved`}
							caseTypes={editorScope.caseTypes}
							currentCaseType={editorScope.currentCaseType}
							userProperties={editorScope.userProperties}
							formFields={editorScope.formFields}
							operationScope={editorScope.operationScope}
						/>
					</div>
				)}
			</div>
		</div>
	);
}

/** The Save only if changed switch under a new name or an owner. */
function FacetOnlyIfChangedToggle({
	toggle,
	onCommit,
}: {
	readonly toggle: FacetOnlyIfChangedSwitch;
	readonly onCommit: (next: CaseOperation) => boolean;
}) {
	return (
		<div className="mt-3" data-facet-only-if-changed={toggle.on ? "on" : "off"}>
			<ToggleRow
				label={toggle.label}
				description={toggle.line}
				checked={toggle.on}
				{...(toggle.disabledReason !== undefined && {
					disabledReason: toggle.disabledReason,
				})}
				onChange={() => onCommit(toggle.next)}
			/>
		</div>
	);
}

/**
 * The overflow of one write of the form's own case: which case it saves to,
 * this form's or one above it, and whether it saves only a changed answer.
 * Every item is one whole own operation the gate already admitted, or is
 * disabled with the gate's reason.
 */
export function OwnWriteOverflow({
	property,
	menu,
	onReplace,
}: {
	readonly property: string;
	readonly menu: OwnWriteMenuInput;
	readonly onReplace: (next: CaseOperation) => void;
}) {
	if (!ownWriteForMenu(menu)) return null;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={<Button type="button" variant="ghost" size="icon" />}
				aria-label={`More for ${property}`}
				data-case-write-overflow
			>
				<Icon icon={tablerDots} width="16" height="16" />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" preferredMinWidth="16rem">
				<OwnWriteItems input={menu} onReplace={onReplace} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

// The portal only mounts its children when opened. Build the candidate
// operations here so closed rows never serialize writes or run the gate.
function OwnWriteItems({
	input,
	onReplace,
}: {
	readonly input: OwnWriteMenuInput;
	readonly onReplace: (next: CaseOperation) => void;
}) {
	const menu = ownWriteMenu(input);
	if (!menu) return null;
	const { above, onlyIfChanged } = menu;
	return (
		<>
			<DropdownMenuSub>
				<DropdownMenuSubTrigger
					disabled={above.unavailableReason !== undefined}
					data-case-write-above
				>
					<span className="min-w-0 flex-1 text-left">
						<span className="block break-words">{above.label}</span>
						{above.unavailableReason !== undefined && (
							<span className="block break-words text-xs text-nova-text-muted">
								{above.unavailableReason}
							</span>
						)}
					</span>
				</DropdownMenuSubTrigger>
				<DropdownMenuSubContent preferredMinWidth="14rem">
					<DropdownMenuRadioGroup
						value={above.items.find((item) => item.current)?.label}
						onValueChange={(label) => {
							const item = above.items.find(
								(candidate) => candidate.label === label,
							);
							if (item !== undefined && !item.current) onReplace(item.next);
						}}
					>
						{above.items.map((item) => (
							<DropdownMenuRadioItem
								key={item.label}
								value={item.label}
								disabled={item.disabledReason !== undefined}
								data-case-write-above-choice={item.label}
							>
								<span className="min-w-0 flex-1 text-left">
									<span className="block break-words [overflow-wrap:anywhere]">
										{item.label}
									</span>
									{item.disabledReason !== undefined && (
										<span className="block break-words text-xs text-nova-text-muted">
											{item.disabledReason}
										</span>
									)}
								</span>
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuSubContent>
			</DropdownMenuSub>
			<DropdownMenuCheckboxItem
				checked={onlyIfChanged.on}
				disabled={onlyIfChanged.disabledReason !== undefined}
				data-case-write-only-if-changed-item
				onCheckedChange={() => onReplace(onlyIfChanged.next)}
			>
				<span className="min-w-0 flex-1 text-left">
					<span className="block break-words">{onlyIfChanged.label}</span>
					<span className="block break-words text-xs text-nova-text-muted">
						{onlyIfChanged.disabledReason ?? onlyIfChanged.line}
					</span>
				</span>
			</DropdownMenuCheckboxItem>
		</>
	);
}
