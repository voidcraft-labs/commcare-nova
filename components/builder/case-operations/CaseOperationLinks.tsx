// components/builder/case-operations/CaseOperationLinks.tsx
//
// How a change connects its case to another one, and how it breaks a
// connection.
//
// The wire calls this an index and the platform's own UI calls it
// "Link / Unlink"; both name the mechanism. An author is deciding
// something about their data ("this referral belongs to this client"),
// so the surface asks about relationships and treats unlinking as a
// target choice rather than a separate mode, which is also exactly what
// the wire does: an empty target removes the connection.
//
// The two relationship kinds are genuinely different and an author has
// to be able to tell them apart, so each states what the edge means: a
// child belongs to its parent, while an extension names a host. Do not
// promise a close cascade here: Nova and a default HQ domain close only
// the case explicitly named by the submission.

"use client";

import { Icon } from "@iconify/react/offline";
import tablerChevronDown from "@iconify-icons/tabler/chevron-down";
import tablerPlus from "@iconify-icons/tabler/plus";
import tablerTrash from "@iconify-icons/tabler/trash";
import { type ComponentProps, useMemo, useRef, useState } from "react";
import { CaseTypePicker } from "@/components/builder/shared/CaseTypePicker";
import type { ExpressionCardEditor } from "@/components/builder/shared/ExpressionCardEditor";
import { ExpressionSlotEditor } from "@/components/builder/shared/ExpressionSlotEditors";
import type { EditorFormFieldDecl } from "@/components/builder/shared/formFieldPresentation";
import { BlurCommitTextInput } from "@/components/builder/shared/primitives/BlurCommitTextInput";
import { Button } from "@/components/shadcn/button";
import {
	DropdownMenu,
	DropdownMenuItem,
	DropdownMenuPopup,
	DropdownMenuPortal,
	DropdownMenuPositioner,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import { FieldError } from "@/components/shadcn/field";
import { retargetCaseOperationLink } from "@/lib/doc/caseOperationIntents";
import { caseOperationLinkIdentifierVerdict } from "@/lib/doc/identifierVerdicts";
import type { Uuid } from "@/lib/domain";
import {
	type CaseOperation,
	type CaseOperationLink,
	RESERVED_CASE_OPERATION_TYPES,
} from "@/lib/domain";
import { type Expression, literal, term } from "@/lib/domain/expression";
import { useRemovedRowFocus } from "@/lib/ui/hooks/useRemovedRowFocus";
import { CaseTargetPicker, type TargetChoiceContext } from "./CaseTargetPicker";
import {
	caseOperationRuntimeTargetConstraint,
	RUNTIME_TARGET_OPERATION_SCOPE,
} from "./editorScope";
import { nextLinkIdentifier, seedCaseOperationLink } from "./seeds";

/** What a LINK's target picker needs: everything but the two axes the link
 *  itself fixes (never a new case, always able to unlink). */
type LinkTargetContext = Omit<TargetChoiceContext, "newOnly" | "allowsNone">;
/** The only editor a link mounts is its RUNTIME TARGET, so `operationScope`
 * is deliberately absent from what the parent hands down: this file fixes it
 * to the target scope, which withholds `id-of`; owner sentinels are also
 * unavailable because this is not an owner-value slot. */
type LinkEditorScope = Pick<
	ComponentProps<typeof ExpressionCardEditor>,
	"caseTypes" | "currentCaseType" | "userProperties" | "formFields"
>;

type RelationshipQuestionChoice = Pick<
	EditorFormFieldDecl,
	"uuid" | "label" | "id"
> & {
	readonly displayPath?: string;
};

const RELATIONSHIP_LABEL = {
	child: "Belongs to that case",
	extension: "Uses that case as its host",
} as const;

const RELATIONSHIP_DETAIL = {
	child: "The connected case is this one's parent. Ordinary ownership.",
	extension:
		"The connected case is this one's host. Closing the host does not close this case.",
} as const;

export function CaseOperationLinks({
	formUuid,
	operation,
	targetContext,
	defaultTargetType,
	precedingOperations,
	initialSessionCaseType,
	editorScope,
	relationshipFields,
	canEdit,
	editVerdict,
	onChange,
}: {
	readonly formUuid: Uuid;
	readonly operation: CaseOperation;
	readonly targetContext: LinkTargetContext;
	/** The rolling session-case type at this operation's exact insertion point,
	 *  not this change's destination type. Defaulting to the destination would
	 *  make the next target click a mismatch the author never asked for. */
	readonly defaultTargetType: string;
	readonly precedingOperations: readonly CaseOperation[];
	readonly initialSessionCaseType: string | undefined;
	readonly editorScope: LinkEditorScope;
	readonly relationshipFields: readonly RelationshipQuestionChoice[];
	readonly canEdit: boolean;
	readonly editVerdict: (
		links: CaseOperationLink[] | undefined,
	) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
	/** The stored slot is a mutable array, so the callback hands one back
	 *  rather than a readonly view the document could not hold. */
	readonly onChange: (links: CaseOperationLink[] | undefined) => void;
}) {
	const links = operation.links ?? [];
	const identifiers = useMemo(
		() => new Set(links.map((link) => link.identifier)),
		[links],
	);

	const replace = (index: number, next: CaseOperationLink) =>
		onChange(links.map((link, i) => (i === index ? next : link)));
	const addedLink = seedCaseOperationLink(
		nextLinkIdentifier(identifiers),
		defaultTargetType,
	);
	/* The Remove button unmounts with the row it removes, so focus goes to the
	 * next connection, then the previous, then Connect to another case. */
	const rowFocus = useRemovedRowFocus(links.length);
	const addVerdict = canEdit
		? editVerdict([...links, addedLink])
		: ({ ok: true } as const);

	return (
		<div className="space-y-3">
			{/* Without this the card is a heading and a description over an empty
			 *  div for a viewer, or for a read-only change: "connects to nothing"
			 *  and "this panel failed to load" look identical. */}
			{links.length === 0 && !canEdit && (
				<p className="text-[13px] leading-relaxed text-nova-text-muted">
					This change connects to no other cases.
				</p>
			)}
			{links.map((link, index) => (
				<LinkRow
					formUuid={formUuid}
					operation={operation}
					key={link.identifier}
					link={link}
					siblings={identifiers}
					targetContext={targetContext}
					precedingOperations={precedingOperations}
					initialSessionCaseType={initialSessionCaseType}
					editorScope={editorScope}
					relationshipFields={relationshipFields}
					canEdit={canEdit}
					targetTypeVerdict={(targetType) =>
						editVerdict(
							links.map((candidate, i) =>
								i === index ? { ...candidate, targetType } : candidate,
							),
						)
					}
					linkVerdict={(candidate) =>
						editVerdict(
							links.map((existing, i) => (i === index ? candidate : existing)),
						)
					}
					onChange={(next) => replace(index, next)}
					removeRef={rowFocus.register(index)}
					onRemove={() => {
						rowFocus.onRemoved(index);
						const remaining = links.filter((_, i) => i !== index);
						onChange(remaining.length === 0 ? undefined : remaining);
					}}
				/>
			))}
			{canEdit && (
				<Button
					ref={rowFocus.addRef}
					type="button"
					variant="ghost"
					data-case-operation-add-link
					disabled={!addVerdict.ok}
					onClick={() => onChange([...links, addedLink])}
					className="nova-add-slot w-full gap-2"
				>
					<Icon icon={tablerPlus} width="14" height="14" />
					<span className="flex-1 text-left">
						<span className="block">Connect to another case</span>
						{!addVerdict.ok && (
							<span className="mt-0.5 block text-xs font-normal text-nova-text-muted">
								{addVerdict.reason}
							</span>
						)}
					</span>
				</Button>
			)}
		</div>
	);
}

function LinkRow({
	formUuid,
	operation,
	link,
	siblings,
	targetContext,
	precedingOperations,
	initialSessionCaseType,
	editorScope,
	relationshipFields,
	canEdit,
	targetTypeVerdict,
	linkVerdict,
	onChange,
	onRemove,
	removeRef,
}: {
	readonly formUuid: Uuid;
	readonly operation: CaseOperation;
	readonly removeRef?: React.Ref<HTMLButtonElement>;
	readonly link: CaseOperationLink;
	readonly siblings: ReadonlySet<string>;
	readonly targetContext: LinkTargetContext;
	readonly precedingOperations: readonly CaseOperation[];
	readonly initialSessionCaseType: string | undefined;
	readonly editorScope: LinkEditorScope;
	readonly relationshipFields: readonly RelationshipQuestionChoice[];
	readonly canEdit: boolean;
	readonly targetTypeVerdict: (
		targetType: string,
	) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
	readonly linkVerdict: (
		candidate: CaseOperationLink,
	) => { readonly ok: true } | { readonly ok: false; readonly reason: string };
	readonly onChange: (next: CaseOperationLink) => void;
	readonly onRemove: () => void;
}) {
	const [rejection, setRejection] = useState<string | undefined>(undefined);
	const [targetDraft, setTargetDraft] = useState<Expression | undefined>();
	const taken = useMemo(() => {
		const others = new Set(siblings);
		others.delete(link.identifier);
		return others;
	}, [siblings, link.identifier]);
	const retarget = (target: CaseOperationLink["target"]) =>
		target?.kind === "new"
			? link
			: retargetCaseOperationLink(
					link,
					target,
					precedingOperations,
					initialSessionCaseType,
				);
	const runtimeTargetExpression =
		link.target?.kind === "expression" ? link.target.expr : targetDraft;

	return (
		<div className="space-y-3 rounded-xl border border-white/[0.07] bg-nova-deep/30 p-3 @sm:p-4">
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0 flex-1 space-y-1.5">
					<p className="text-[13px] font-medium text-nova-text-secondary">
						What this connection is called
					</p>
					{canEdit ? (
						<BlurCommitTextInput
							value={link.identifier}
							ariaLabel="Name of this connection"
							onCommit={(next) => {
								const verdict = caseOperationLinkIdentifierVerdict(
									next,
									taken,
									"free-here",
									true,
								);
								if (!verdict.ok) {
									setRejection(verdict.userMessage);
									return;
								}
								const candidate = { ...link, identifier: next.trim() };
								const result = linkVerdict(candidate);
								if (!result.ok) {
									setRejection(result.reason);
									return;
								}
								setRejection(undefined);
								onChange(candidate);
							}}
						/>
					) : (
						<p className="text-[14px] text-nova-text">{link.identifier}</p>
					)}
					{rejection !== undefined && (
						<FieldError className="text-[13px] text-nova-rose">
							{rejection}
						</FieldError>
					)}
				</div>
				{canEdit && (
					<Button
						ref={removeRef}
						type="button"
						variant="ghost-destructive"
						onClick={onRemove}
						aria-label={`Remove the connection “${link.identifier}”`}
					>
						<Icon icon={tablerTrash} width="14" height="14" />
						Remove
					</Button>
				)}
			</div>

			<div className="space-y-1.5">
				<p className="text-[13px] font-medium text-nova-text-secondary">
					Connect to
				</p>
				<CaseTargetPicker
					value={link.target}
					ariaLabel="Connect to"
					disabled={!canEdit}
					context={{ ...targetContext, newOnly: false, allowsNone: true }}
					choiceVerdict={(target) => linkVerdict(retarget(target))}
					onRequestExpression={() => setTargetDraft(term(literal("")))}
					onChange={(target) => {
						setTargetDraft(undefined);
						setRejection(undefined);
						onChange(retarget(target));
					}}
				/>
				{runtimeTargetExpression !== undefined && (
					<div className="mt-3 rounded-lg border border-white/[0.06] bg-nova-deep/35 p-3">
						<div className="mb-2 flex items-start justify-between gap-2">
							<p className="text-[13px] leading-relaxed text-nova-text-muted">
								Work out the id of the case at the other end.
							</p>
							{link.target?.kind !== "expression" && canEdit && (
								<Button
									type="button"
									variant="ghost"
									onClick={() => {
										setTargetDraft(undefined);
										setRejection(undefined);
									}}
								>
									Cancel
								</Button>
							)}
						</div>
						<ExpressionSlotEditor
							slot={{
								entity: "form",
								uuid: formUuid,
								slot: "case_operation_link_target_expression",
								member: {
									operationUuid: operation.uuid,
									identifier: link.identifier,
								},
							}}
							candidate={{
								entity: "case-operation",
								value: {
									...operation,
									links: (operation.links ?? []).map((item) =>
										item.identifier === link.identifier
											? {
													...item,
													target: {
														kind: "expression",
														expr: runtimeTargetExpression,
													},
												}
											: item,
									),
								},
							}}
							value={runtimeTargetExpression}
							onChange={(expr) => {
								if (link.target?.kind === "expression") {
									const candidate = {
										...link,
										target: { kind: "expression", expr } as const,
									};
									const verdict = linkVerdict(candidate);
									if (!verdict.ok) {
										setRejection(verdict.reason);
										return;
									}
									setRejection(undefined);
									onChange(candidate);
									return;
								}
								setTargetDraft(expr);
								const candidate = retarget({ kind: "expression", expr });
								const verdict = linkVerdict(candidate);
								if (!verdict.ok) {
									setRejection(verdict.reason);
									return;
								}
								setRejection(undefined);
								onChange(candidate);
								setTargetDraft(undefined);
							}}
							constraint={caseOperationRuntimeTargetConstraint()}
							{...editorScope}
							operationScope={RUNTIME_TARGET_OPERATION_SCOPE}
						/>
					</div>
				)}
				{link.target === null && (
					<p className="text-[13px] leading-relaxed text-nova-text-muted">
						Submitting this form breaks the “{link.identifier}” connection
						instead of making one.
					</p>
				)}
			</div>

			<div className="space-y-1.5">
				<p className="text-[13px] font-medium text-nova-text-secondary">
					{link.keepTargetId
						? "Saved case type label"
						: "Kind of case at the other end"}
				</p>
				{(link.keepTargetId || link.target?.kind === "op") && (
					<p className="text-[13px] text-nova-text-muted">
						The target above supplies the case ID. CommCare keeps this label on
						the connection.
					</p>
				)}
				<CaseTypePicker
					value={link.targetType}
					disabled={!canEdit}
					exclude={RESERVED_CASE_OPERATION_TYPES}
					ariaLabel={
						link.keepTargetId
							? "Saved case type label"
							: "Kind of case at the other end"
					}
					choiceVerdict={targetTypeVerdict}
					onChange={(targetType) => onChange({ ...link, targetType })}
				/>
			</div>

			<div className="space-y-1.5">
				<p className="text-[13px] font-medium text-nova-text-secondary">
					How they are related
				</p>
				<RelationshipMenu
					link={link}
					canEdit={canEdit}
					fields={relationshipFields}
					onChange={(relationship, relationshipQuestion) => {
						const candidate = { ...link, relationship, relationshipQuestion };
						const verdict = linkVerdict(candidate);
						if (!verdict.ok) {
							setRejection(verdict.reason);
							return;
						}
						setRejection(undefined);
						onChange(candidate);
					}}
				/>
				{link.relationshipQuestion !== undefined && (
					<p className="text-[13px] text-nova-text-muted">
						This answer gives the connection kind as child or extension.
					</p>
				)}
			</div>
		</div>
	);
}

function RelationshipMenu({
	link,
	canEdit,
	fields,
	onChange,
}: {
	readonly link: CaseOperationLink;
	readonly canEdit: boolean;
	readonly fields: readonly RelationshipQuestionChoice[];
	readonly onChange: (
		next: CaseOperationLink["relationship"],
		question?: Uuid,
	) => void;
}) {
	const triggerRef = useRef<HTMLButtonElement>(null);
	const question = link.relationshipQuestion;
	const selected = fields.find(({ uuid }) => uuid === question);
	const label =
		question === undefined
			? RELATIONSHIP_LABEL[link.relationship]
			: selected === undefined
				? "From a form answer"
				: `${selected.label} (${selected.displayPath ?? selected.id})`;
	const canChooseQuestion =
		fields.length > 0 &&
		(link.target?.kind === "session" ||
			(link.target?.kind === "expression" &&
				link.target.expr.kind === "term" &&
				link.target.expr.term.kind === "session-datum"));
	const [questionMenuOpen, setQuestionMenuOpen] = useState(false);
	const labelCounts = new Map<string, number>();
	if (questionMenuOpen)
		for (const field of fields) {
			const name = field.label.trim();
			labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
		}
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				ref={triggerRef}
				disabled={!canEdit}
				aria-label={`How they are related: ${label}`}
				render={
					<Button type="button" variant="field" className="group w-full" />
				}
			>
				<span className="min-w-0 flex-1 break-words text-left text-nova-violet-bright">
					{label}
				</span>
				<Icon
					icon={tablerChevronDown}
					width="14"
					height="14"
					className="shrink-0 text-nova-text-muted transition-transform group-data-[popup-open]:rotate-180"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuPortal>
				<DropdownMenuPositioner
					side="bottom"
					align="start"
					sideOffset={4}
					anchor={triggerRef}
					style={{ minWidth: "var(--anchor-width)" }}
				>
					<DropdownMenuPopup className="min-w-0">
						{(["child", "extension"] as const).map((relationship) => (
							<DropdownMenuItem
								key={relationship}
								onClick={() => onChange(relationship)}
								className={
									question === undefined && relationship === link.relationship
										? "bg-nova-violet/10 text-nova-violet-bright"
										: ""
								}
							>
								<span className="min-w-0 flex-1 text-left">
									<span className="block break-words">
										{RELATIONSHIP_LABEL[relationship]}
									</span>
									<span className="block break-words text-xs text-nova-text-muted">
										{RELATIONSHIP_DETAIL[relationship]}
									</span>
								</span>
							</DropdownMenuItem>
						))}
						{canChooseQuestion && (
							<DropdownMenuSub onOpenChange={setQuestionMenuOpen}>
								<DropdownMenuSubTrigger>
									From a form answer
								</DropdownMenuSubTrigger>
								<DropdownMenuSubContent>
									{fields.map((field) => {
										const name = field.label.trim();
										const label = name || field.id;
										const repeatedLabel =
											name !== "" && (labelCounts.get(name) ?? 0) > 1;
										return (
											<DropdownMenuItem
												key={field.uuid}
												onClick={() => onChange("child", field.uuid)}
											>
												{label}
												{repeatedLabel
													? ` (${field.displayPath ?? field.id})`
													: ""}
											</DropdownMenuItem>
										);
									})}
								</DropdownMenuSubContent>
							</DropdownMenuSub>
						)}
					</DropdownMenuPopup>
				</DropdownMenuPositioner>
			</DropdownMenuPortal>
		</DropdownMenu>
	);
}
