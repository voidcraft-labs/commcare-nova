/**
 * InteractiveFormRenderer: recursive renderer for preview mode.
 *
 * Mode matrix:
 *
 *   mode === "edit"    (form root)  → VirtualFormList
 *   mode === "preview"              → this renderer
 *
 * Interactive semantics that distinguish it from the edit view:
 *
 *   - **Answer-driven visibility.** Fields whose engine state is
 *     `visible: false` are removed from the render entirely (relevance
 *     expressions drive visibility). The edit view always shows every
 *     field so the author can edit structure regardless of relevance.
 *   - **Hidden-kind fields disappear.** The edit view renders them as
 *     a compact card so authors can edit them; the live / preview view
 *     must not expose them to the data-entering user.
 *   - **Real repeat instances.** `RepeatField` renders `count` instances,
 *     each a full recursive sub-tree. The edit view shows a single
 *     template instance only.
 *   - **Values + validation show.** `displayState` equals the raw engine
 *     state (not the blanked-out edit display) so the user can actually
 *     complete the form; `data-invalid` surfaces validation errors.
 *
 * Non-semantic differences from the legacy recursive `FormRenderer`:
 *   - No `useSortable` / `DragDropProvider`: nothing is reorderable here.
 *   - No `EditableFieldWrapper`: selection is an edit-time affordance.
 *   - No `InsertionPoint`: insertion is an edit-time affordance.
 *
 * **Flipbook parity.** Every row renders at `paddingLeft: depthPadding(depth)`
 * with `paddingRight: depthPadding(depth)`, the same gutter formula the
 * virtualized edit view uses. `leadingGap` adds a 24px top pad at the
 * container, matching edit mode's `insertion(0)` row. Together these give
 * the two modes pixel-identical layout at every level of nesting so a
 * user flipping between edit and live never sees a layout jump.
 */

"use client";
import {
	type CSSProperties,
	createContext,
	memo,
	useContext,
	useId,
} from "react";
import { useDeploymentTargetFacts } from "@/components/builder/DeploymentTargetProvider";
import { useBuilderLanguage } from "@/components/builder/localization/BuilderLocalizationProvider";
import { MediaDisplay } from "@/components/builder/media/MediaDisplay";
import { type FieldPath, fpath } from "@/lib/doc/fieldPath";
import { useFieldTextForm } from "@/lib/doc/hooks/useFieldTextForm";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	asUuid,
	EMPTY_PROSE_TEMPLATE,
	fieldProseTemplate,
	helpShowsAsTyped,
	isCaptureFieldKind,
	labelShowsAsTyped,
	type Uuid,
} from "@/lib/domain";
import { formRootName } from "@/lib/domain/formAnswerRoot";
import { choiceLayoutForPlatform } from "@/lib/domain/questionDisplay";
import { androidDrawsCompact } from "@/lib/preview/androidCompact";
import { inlineChoiceUnavailable } from "@/lib/preview/engine/choiceAnswerDiagnostic";
import type { RepeatInstanceIdentity } from "@/lib/preview/engine/engineController";
import {
	rebaseOntoContext,
	stripIndices,
} from "@/lib/preview/engine/instancePaths";
import { useEngineController } from "@/lib/preview/hooks/useEngineController";
import { useEngineStateAt } from "@/lib/preview/hooks/useEngineState";
import { usePresentationSelector } from "@/lib/preview/hooks/usePresentationDocument";
import {
	usePresentationField,
	useVisibleFieldOrder,
} from "@/lib/preview/hooks/useVisibleFieldOrder";
import {
	labelPresentation,
	presentedLabelText,
} from "@/lib/preview/labelPresentation";
import { requiredMarkShown } from "@/lib/preview/platform";
import { questionRows } from "@/lib/preview/questionRows";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { workerFieldProseSlot } from "@/lib/preview/workerProse";
import { LabelContent } from "@/lib/references/LabelContent";
import {
	useAppId,
	usePreviewPlatform,
	usePreviewPlatformRules,
} from "@/lib/session/hooks";
import { FieldHelp } from "./FieldHelp";
import { FieldRenderer } from "./FieldRenderer";
import { useAdvanceOnChoice, useFormScreenScope } from "./FormScreenScope";
import { FIELD_STYLES } from "./fieldStyles";
import { GroupField } from "./fields/GroupField";
import { RepeatEntriesWithoutChrome, RepeatField } from "./fields/RepeatField";
import { LabelQrCode, LabelSpeechButton } from "./LabelExtras";
import { SectionHeading } from "./sections/SectionHeading";
import { depthPadding } from "./virtual/rowStyles";

// ── Props ─────────────────────────────────────────────────────────────

interface InteractiveFormRendererProps {
	/** Entity uuid that owns this level's children: formUuid at the root,
	 *  group/repeat uuid inside a nested container. */
	readonly parentEntityId: string;
	/** XForm data path prefix for descendants. Defaults to `"/data"` at the
	 *  root, threaded through nested containers by `GroupField` /
	 *  `RepeatField`. */
	readonly prefix?: string;
	/** Blueprint field path of the parent, used by descendants to build
	 *  engine-state keys. Absent at the form root. */
	readonly parentPath?: FieldPath;
	/** Nesting depth of the children this renderer is about to emit.
	 *  Rows inside a group-at-depth-N render at depth N+1. */
	readonly depth?: number;
	/** Emit a 24px top pad equivalent to edit mode's `insertion(0)` row.
	 *  Default on; callers that own their own leading spacer (e.g. the
	 *  repeat instance divider) pass `false`. */
	readonly leadingGap?: boolean;
	/** Stable identities of enclosing repeat instances. Concrete indices
	 * compact; this key does not. */
	readonly instanceScopeKey?: string;
	readonly repeatInstances?: readonly RepeatInstanceIdentity[];
	/** IDs that name enclosing sections/repeat instances for controls whose
	 * visible prompts may otherwise be duplicates. */
	readonly accessibleContext?: string;
}

const NO_REPEAT_INSTANCES: readonly RepeatInstanceIdentity[] = [];

/** Whether the questions below sit under an Android compact group, at any
 *  depth (`FormController.indexIsInCompact`). */
const AndroidCompactGroup = createContext(false);

// ── Component ─────────────────────────────────────────────────────────

/**
 * Numbers the rendered siblings at this nesting level. Hidden calculations
 * and irrelevant fields do not occupy a spoken question/section position.
 * Value-only engine updates leave the visible UUID sequence unchanged.
 */
export const InteractiveFormRenderer = memo(function InteractiveFormRenderer({
	parentEntityId,
	prefix: suppliedPrefix,
	parentPath,
	depth = 0,
	leadingGap = true,
	instanceScopeKey = "",
	repeatInstances = NO_REPEAT_INSTANCES,
	accessibleContext = "",
}: InteractiveFormRendererProps) {
	const prefix = usePresentationSelector(
		(doc) => suppliedPrefix ?? `/${formRootName(doc.forms[parentEntityId])}`,
	);
	const fieldUuids = useVisibleFieldOrder(asUuid(parentEntityId), prefix);

	// `flow-root` creates a new block formatting context so the last child's
	// `mb-6` stays contained inside this renderer's box instead of collapsing
	// out through the bottom edge into the surrounding rail / close cap.
	const containerClass = `flow-root pointer-events-auto${leadingGap ? " pt-6" : ""}`;

	const { questionsPerRow } = usePreviewPlatformRules();
	const counts = usePresentationSelector(
		(doc) =>
			fieldUuids.map((uuid) => {
				const field = doc.fields[asUuid(uuid)];
				return field && "itemsPerRow" in field
					? (field.itemsPerRow ?? null)
					: null;
			}),
		(a, b) => a.length === b.length && a.every((count, i) => count === b[i]),
	);
	const parentRepeatCount = usePresentationSelector((doc) => {
		const parent = doc.fields[asUuid(parentEntityId)];
		return parent?.kind === "group" ? parent.repeatsPerRow : undefined;
	});
	const render = (rawUuid: string, index: number) => {
		const uuid = asUuid(rawUuid);
		return (
			<InteractiveField
				key={uuid}
				uuid={uuid}
				prefix={prefix}
				parentPath={parentPath}
				depth={depth}
				instanceScopeKey={instanceScopeKey}
				repeatInstances={repeatInstances}
				accessibleContext={accessibleContext}
				position={index + 1}
				siblingCount={fieldUuids.length}
				repeatsPerRow={questionsPerRow ? parentRepeatCount : undefined}
			/>
		);
	};
	if (!questionsPerRow || !counts.some((count) => count !== null))
		return <div className={containerClass}>{fieldUuids.map(render)}</div>;
	const rows = questionRows(
		fieldUuids.map((uuid, index) => ({ uuid, index })),
		({ index }) => counts[index] ?? undefined,
	);
	return (
		<div className={containerClass}>
			{rows.map((row) => (
				<div key={row[0].item.uuid} className="md:grid md:grid-cols-12">
					{row.map(({ item, columns }) => (
						<div
							key={item.uuid}
							style={{ "--question-columns": columns } as CSSProperties}
							className="min-w-0 md:col-span-(--question-columns)"
						>
							{render(item.uuid, item.index)}
						</div>
					))}
				</div>
			))}
		</div>
	);
});

// ── InteractiveField ───────────────────────────────────────────────

interface InteractiveFieldProps {
	readonly repeatsPerRow?: string;
	readonly uuid: Uuid;
	readonly prefix: string;
	readonly parentPath?: FieldPath;
	readonly depth: number;
	readonly instanceScopeKey: string;
	readonly repeatInstances: readonly RepeatInstanceIdentity[];
	readonly accessibleContext: string;
	readonly position: number;
	/** Visible siblings at this level: a section's "Section k of n". */
	readonly siblingCount: number;
}

/**
 * Per-field renderer for preview mode. Owns the per-entity doc
 * subscription, engine state subscription, and visibility gating; does
 * NOT own edit-mode affordances (selection, dnd, insertion).
 *
 * Leaf fields are wrapped in a single depth-padded block; groups and
 * repeats emit multiple sibling blocks (header, rail-wrapped children,
 * close cap) so the nesting rails can span the full height of the group
 * while each block still aligns to the same `depthPadding(depth)` gutter.
 * The outer `mb-6` provides the 24px trailing gap that matches edit
 * mode's between-row `insertion` spacing.
 */
const InteractiveField = memo(function InteractiveField({
	uuid,
	prefix,
	parentPath,
	depth,
	instanceScopeKey,
	repeatInstances,
	accessibleContext,
	position,
	siblingCount,
	repeatsPerRow,
}: InteractiveFieldProps) {
	const { language } = useBuilderLanguage();
	const rules = usePreviewPlatformRules();
	const platform = usePreviewPlatform();
	/* Web Apps places or hides a hint by its setting; Android keeps it below
	 * the question (`lib/preview/platform.ts`, `hintPlacement`). */
	const readsHintPlacement = rules.hintPlacement === "as-authored";
	const inCompactGroup = useContext(AndroidCompactGroup);
	const screen = useFormScreenScope();
	const advance = useAdvanceOnChoice();
	const field = usePresentationField(uuid);
	// The form's text formatting switch, read beside each text's own setting.
	const textForm = useFieldTextForm(uuid);
	// Engine state is keyed by the CONCRETE path so each repeat instance
	// carries its own value / visibility / validity; the uuid covers the
	// render before the doc row resolves.
	const controller = useEngineController();
	const savedPath = controller.getPath(uuid);
	const enginePath =
		savedPath === undefined
			? field && `${prefix}/${field.id}`
			: rebaseOntoContext(stripIndices(savedPath), prefix);
	const state = useEngineStateAt(uuid, enginePath);
	/* The asterisk, and the word a screen reader reads for it, as the platform
	 * Preview plays draws them: every required question in Web Apps, and on
	 * Android only where the reached project space's
	 * `cc-label-required-questions-with-asterisk` is on. With no facts Android
	 * shows Nova's own value, `no`. What required means does not change: the
	 * worker is still stopped and told. */
	const targetFacts = useDeploymentTargetFacts();
	const requiredMarked =
		state.required &&
		requiredMarkShown(
			rules.requiredMark,
			targetFacts?.markRequiredQuestions ?? null,
		);
	const entryKey = controller.entryKey;
	const projectProse = useProseProjection();
	// Capture questions stage bytes against the app; every other kind
	// ignores it.
	const appId = useAppId();
	// Repeat instances reuse the authored field UUID, so every DOM identity
	// below must be per mounted field instance rather than UUID-derived.
	const questionLabelId = useId();
	const hintId = useId();
	const transparentSectionId = useId();

	// Keep the per-field guard during blueprint/runtime transitions. The parent
	// projects the same visibility for spoken positions; values and validation
	// still subscribe here rather than rerendering every sibling.
	if (!field) return null;
	// `hidden` fields are authoring-time only: they never render in
	// interactive mode. The edit view keeps a compact card so authors
	// can still edit them.
	if (
		field.kind === "hidden" ||
		field.kind === "connect_activity" ||
		field.kind === "case_change"
	)
		return null;
	if (!state.visible) return null;

	const fieldId = field.id;
	const path = enginePath ?? `${prefix}/${fieldId}`;
	const fieldPath = fpath(fieldId, parentPath);
	/* Android paging an unsectioned form one screen at a time: a row off the
	 * screen draws nothing (`FormScreenScope`). */
	if (
		screen !== null &&
		!controller.containsControl(screen, path) &&
		!controller.containsControl(path, screen)
	)
		return null;

	const containerTitle =
		field.kind === "group" || field.kind === "section"
			? presentedLabelText(field, labelShowsAsTyped(textForm, field), state)
			: undefined;

	// Transparent group: an empty/absent label means the group has no UI
	// chrome at runtime: matches CommCare's behavior for unlabeled
	// `<group>` elements. Render the children inline at the same depth as
	// the group's siblings (so visible children appear flush with the
	// surrounding form structure, not inside an empty section); hidden-
	// only contents disappear entirely. We skip the outer `mb-6` wrapper
	// too: siblings of the parent contribute their own row spacing, so
	// the transparent group adds zero visual footprint.
	//
	// Edit-mode rendering still surfaces empty-labeled groups via
	// `VirtualFormList` → `GroupBracket` so authors can select and edit
	// them; this transparency only applies to interactive/preview mode.
	//
	// Running as Android, every group is transparent too: Android draws no
	// group card, and a screen's enclosing groups read as the one header line
	// above it (`groupLabel: "screen-header"`), which the pager draws.
	if (
		field.kind === "group" &&
		((!containerTitle && !field.border) || rules.groupLabel === "screen-header")
	) {
		const childContext = [accessibleContext, transparentSectionId]
			.filter(Boolean)
			.join(" ");
		const children = (
			<InteractiveFormRenderer
				parentEntityId={field.uuid}
				prefix={path}
				parentPath={fieldPath}
				depth={depth}
				leadingGap={false}
				instanceScopeKey={instanceScopeKey}
				repeatInstances={repeatInstances}
				accessibleContext={childContext}
			/>
		);
		return (
			<>
				<span id={transparentSectionId} className="sr-only">
					{runtimeMessage(language, "sectionPosition", { position })}
				</span>
				{/* Android draws every question under a compact group, at any
				 *  depth, as a compact widget (`FormController.indexIsInCompact`),
				 *  still one question per screen: the context lays a text or
				 *  number question out beside its label (`androidCompact.ts`),
				 *  and the marker gives its keyboard the compact action
				 *  (`WorkerKeyboard.ts`). */}
				{rules.compactGroup === "beside-label" && field.compact ? (
					<AndroidCompactGroup value={true}>
						<div className="contents" data-compact-entries="">
							{children}
						</div>
					</AndroidCompactGroup>
				) : (
					children
				)}
			</>
		);
	}

	// Running as Android, a repeat draws no card either, and Android offers
	// no add or delete on a screen that holds one (a user-added repeat's add
	// is the pager's prompt): its live entries' questions draw in place.
	if (field.kind === "repeat" && rules.repeatAdd === "prompt") {
		return (
			<RepeatEntriesWithoutChrome
				field={field}
				path={path}
				fieldPath={fieldPath}
				depth={depth}
				instanceScopeKey={instanceScopeKey}
				repeatInstances={repeatInstances}
				accessibleContext={accessibleContext}
			/>
		);
	}

	// A section reached here (Web Apps' one screen, which draws every section
	// of the form as a titled group) renders the same heading box as the
	// edit canvas and the Android pager, not focusable as a page, over its
	// children inline at the same depth. The heading block names its section
	// (`useScrolledSection`) so scrolling the screen records the section in
	// view for the edit canvas.
	if (field.kind === "section") {
		return (
			<>
				<div
					className="mb-6"
					data-section-uuid={field.uuid}
					style={{
						paddingLeft: depthPadding(depth),
						paddingRight: depthPadding(depth),
					}}
				>
					<div className="px-3">
						<SectionHeading
							language={language}
							as="h2"
							index={position - 1}
							count={siblingCount}
							pageBreak={position > 1}
							titleInset
							title={
								containerTitle ? (
									<LabelContent
										label={containerTitle.template}
										resolvedLabel={containerTitle.resolved}
										isEditMode={false}
										rendering={rules.labelMarkdown}
										plainLabel={labelShowsAsTyped(textForm, field)}
										className="text-lg font-semibold leading-7 text-nova-text"
									/>
								) : null
							}
						/>
					</div>
				</div>
				<InteractiveFormRenderer
					parentEntityId={field.uuid}
					prefix={path}
					parentPath={fieldPath}
					depth={depth}
					leadingGap={false}
					instanceScopeKey={instanceScopeKey}
					repeatInstances={repeatInstances}
					accessibleContext={accessibleContext}
				/>
			</>
		);
	}

	const showInvalid = state.touched && !state.valid;
	// Point interactive controls at the label workers already see. This keeps
	// the accessible name on the same resolved/fallback path as LabelContent
	// without maintaining a second copy. A blank authored label stays blank,
	// and the sr-only fallback below carries the position instead.
	// Always the question node's id, never gated on the label being
	// authored: that node exists either way, it holds the visible label
	// when there is one and the sr-only "Question N." fallback when
	// there is not. Gating it left a blank-labelled question's control
	// with no accessible name at all, which is strictly worse than the
	// position the fallback already provides.
	const labelId = questionLabelId;
	// The capture control names itself with the FULL context, its recovery
	// messages are read out of the question's flow, so they need the ancestor
	// trail. An ordinary control points at the visible question alone, so a
	// repeated instance's accessible name is exactly the question a worker
	// reads. Deliberately two values: joining them would rename every ordinary
	// control in the running preview.
	const questionLabelledBy = [accessibleContext, questionLabelId]
		.filter(Boolean)
		.join(" ");
	const shownLabel = labelPresentation(
		field,
		labelShowsAsTyped(textForm, "plainLabel" in field ? field : {}),
		rules,
		state,
		projectProse,
	);
	const questionLabelText = shownLabel.text
		? (shownLabel.text.resolved ?? projectProse(shownLabel.text.template))
		: undefined;
	const helpAsTyped = helpShowsAsTyped(
		textForm,
		"plainHelp" in field ? field : {},
	);

	const hint = fieldProseTemplate(
		field,
		workerFieldProseSlot(field, "hint", textForm, platform),
	);
	const help =
		fieldProseTemplate(
			field,
			workerFieldProseSlot(field, "help", textForm, platform),
		) ??
		(fieldProseTemplate(field, "extended_help") === undefined
			? undefined
			: EMPTY_PROSE_TEMPLATE);

	// Discriminated union narrowing on `field.kind` so each branch sees
	// the kind-specific entity shape. `label` is absent from the `hidden`
	// field kind but we've already guarded against that above.
	let content: React.ReactNode;
	if (field.kind === "group") {
		content = (
			<GroupField
				field={field}
				path={path}
				fieldPath={fieldPath}
				depth={depth}
				instanceScopeKey={instanceScopeKey}
				repeatInstances={repeatInstances}
				accessibleContext={accessibleContext}
				position={position}
			/>
		);
	} else if (field.kind === "repeat") {
		content = (
			<RepeatField
				repeatsPerRow={repeatsPerRow}
				field={field}
				path={path}
				fieldPath={fieldPath}
				depth={depth}
				instanceScopeKey={instanceScopeKey}
				repeatInstances={repeatInstances}
				accessibleContext={accessibleContext}
				position={position}
			/>
		);
	} else {
		const control = (
			<FieldRenderer
				field={field}
				state={state}
				labelledBy={labelId}
				path={path}
				appId={appId}
				entryKey={entryKey}
				attachmentSlotKey={`${field.uuid}\u0000${instanceScopeKey}`}
				questionLabelId={labelId}
				questionLabelledBy={questionLabelledBy}
				questionDescriptionIds={
					hint && !(readsHintPlacement && field.hintPlacement) ? hintId : ""
				}
				questionLabel={questionLabelText}
				onCommitCapture={async (value, gate, onAccepted, originalFilename) => {
					if (entryKey === undefined || !isCaptureFieldKind(field.kind))
						return false;
					return controller.commitCaptureAnswer(
						entryKey,
						{ fieldUuid: field.uuid, kind: field.kind, repeatInstances },
						value,
						gate,
						onAccepted,
						originalFilename,
					);
				}}
				onChange={async (value, positions) => {
					if (controller.entryKey !== entryKey) return false;
					const applied = await controller.setValueAtAsync(
						path,
						value,
						positions,
					);
					if (
						applied &&
						field.kind === "single_select" &&
						advance &&
						controller.entryKey === entryKey
					) {
						const layout = choiceLayoutForPlatform(field, platform);
						if (
							layout?.kind === "advance-on-choice" ||
							(layout?.kind === "grid" && layout.advanceOnChoice)
						)
							await advance();
					}
					return applied;
				}}
				onBlur={() => controller.touchAtAsync(path)}
				onCommitAddress={async (value, message) =>
					entryKey !== undefined &&
					controller.commitAddressAnswer(
						entryKey,
						{ fieldUuid: field.uuid, repeatInstances },
						value,
						message,
					)
				}
				onChangeAt={(targetPath, value) =>
					controller.setValueAtAsync(targetPath, value)
				}
				onBlurAt={(targetPath) => controller.touchAtAsync(targetPath)}
			/>
		);
		/* Android draws a text or number question under a compact group as
		 * its label's one line beside a fixed-width answer box, with no
		 * media, hint or help (`androidCompact.ts`). */
		if (
			rules.compactGroup === "beside-label" &&
			inCompactGroup &&
			androidDrawsCompact(field)
		) {
			content = (
				<div
					className="flex items-center gap-3"
					data-android-compact=""
					style={{
						paddingLeft: depthPadding(depth),
						paddingRight: depthPadding(depth),
					}}
				>
					<div
						id={questionLabelId}
						className="flex min-w-0 flex-1 items-center gap-1 px-[5px] py-[5px]"
					>
						<span className="sr-only">
							{runtimeMessage(language, "questionPosition", { position })}{" "}
						</span>
						<span className={`truncate ${FIELD_STYLES.label}`}>
							{questionLabelText ?? ""}
						</span>
						{requiredMarked ? (
							<>
								<span
									aria-hidden="true"
									className="shrink-0 text-xs text-nova-rose"
								>
									*
								</span>
								<span className="sr-only">
									{" "}
									{runtimeMessage(language, "requiredLabel")}
								</span>
							</>
						) : null}
					</div>
					<div className="w-40 shrink-0">{control}</div>
				</div>
			);
		} else
			content = (
				<div
					className="block space-y-1.5"
					style={{
						paddingLeft: depthPadding(depth),
						paddingRight: depthPadding(depth),
					}}
				>
					{/* Label media: image above the prompt / audio / video, the way
				    CommCare renders a question's `<value form="image">`. Live
				    controls in preview mode; mounted at the same position as the
				    edit-mode `FieldRow` so the flipbook doesn't drift. */}
					<MediaDisplay media={shownLabel.media} interactive />
					{shownLabel.qrCode !== undefined ? (
						<LabelQrCode text={shownLabel.qrCode} />
					) : null}
					{shownLabel.text ? (
						<div className="min-w-0">
							{/* `px-[5px] py-[5px]` matches TextEditable's idle
							 *  wrapper in edit mode for flipbook parity. Without
							 *  this, every leaf field is 10px shorter in live
							 *  mode than in edit mode: see the matching note
							 *  in `GroupField`. */}
							<div
								id={questionLabelId}
								className={`flex items-center gap-1 px-[5px] py-[5px] ${rules.questionAlignment && field.textAlignment === "center" ? "justify-center text-center" : rules.questionAlignment && field.textAlignment === "right" ? "justify-end text-right" : ""}`}
							>
								<span className="sr-only">
									{runtimeMessage(language, "questionPosition", {
										position,
									})}{" "}
								</span>
								<LabelContent
									label={shownLabel.text.template}
									resolvedLabel={shownLabel.text.resolved}
									isEditMode={false}
									rendering={rules.labelMarkdown}
									plainLabel={labelShowsAsTyped(textForm, field)}
									className={FIELD_STYLES.label}
									proseSlot={{
										entity: "field",
										uuid: field.uuid,
										slot: shownLabel.text.slot,
									}}
								/>
								{shownLabel.speech !== undefined ? (
									<LabelSpeechButton
										text={shownLabel.speech}
										questionLabel={questionLabelText}
									/>
								) : null}
								{requiredMarked ? (
									<>
										<span
											aria-hidden="true"
											className="shrink-0 text-xs text-nova-rose"
										>
											*
										</span>
										<span className="sr-only">
											{" "}
											{runtimeMessage(language, "requiredLabel")}
										</span>
									</>
								) : null}
								<FieldHelp
									help={help}
									resolvedHelp={state.resolvedHelp}
									helpMedia={
										"help_media" in field ? field.help_media : undefined
									}
									asTyped={helpAsTyped}
									interactive
									questionLabel={questionLabelText}
									placement="label"
								/>
							</div>
						</div>
					) : (
						<span id={questionLabelId} className="sr-only">
							{runtimeMessage(language, "questionPosition", { position })}
							{requiredMarked
								? ` ${runtimeMessage(language, "requiredLabel")}`
								: ""}
						</span>
					)}
					{hint &&
						!(readsHintPlacement && field.hintPlacement) &&
						(rules.hint === "markdown" ? (
							<div id={hintId} className="px-[5px] py-[5px]">
								<LabelContent
									label={hint}
									resolvedLabel={state.resolvedHint}
									isEditMode={false}
									rendering={rules.labelMarkdown}
									className={FIELD_STYLES.hint}
								/>
							</div>
						) : (
							/* Android draws the hint as plain text
							 * (`QuestionWidget::addHintText`): markdown shows as
							 * written. */
							<p
								id={hintId}
								className="px-[5px] py-[5px] text-xs italic whitespace-pre-wrap text-nova-text-muted"
							>
								{state.resolvedHint ?? projectProse(hint)}
							</p>
						))}
					{/* Help plays each runtime's button and dialog: Web Apps' sits on
				    the label line above (or here, for an unlabeled question),
				    Android's right-aligned under the question below. Both slots
				    are input-kind only, so guard the access. */}
					{field.label ? null : (
						<FieldHelp
							help={help}
							resolvedHelp={state.resolvedHelp}
							helpMedia={"help_media" in field ? field.help_media : undefined}
							asTyped={helpAsTyped}
							interactive
							questionLabel={questionLabelText}
							placement="label"
						/>
					)}
					<div
						className={
							rules.inputWidth && "inputWidth" in field
								? field.inputWidth === "short"
									? "md:w-1/6"
									: field.inputWidth === "medium"
										? "md:w-1/3"
										: undefined
								: undefined
						}
					>
						{control}
					</div>
					<FieldHelp
						help={help}
						resolvedHelp={state.resolvedHelp}
						helpMedia={"help_media" in field ? field.help_media : undefined}
						asTyped={helpAsTyped}
						interactive
						questionLabel={questionLabelText}
						placement="below"
					/>
				</div>
			);
	}

	if (rules.questionBanner && field.kind === "label" && field.banner)
		return null;

	return (
		<div
			className="relative mb-6"
			data-invalid={showInvalid ? "true" : undefined}
			data-field-uuid={uuid}
			data-instance-path={path}
			tabIndex={showInvalid ? -1 : undefined}
		>
			{content}
			{rules.unavailableInlineChoice === "summary-or-restore" &&
				inlineChoiceUnavailable(field, state.value) && (
					<p className="px-2 pt-1 text-xs text-nova-text-muted">
						Saved answer “{state.value}” is no longer offered. You can choose
						from the available answers.
					</p>
				)}
		</div>
	);
});
