// components/builder/case-list-config/ColumnEditor.tsx
//
// Inspector body for one `Column`. The rail owns the field's data source and
// formatting: the properties that cannot be manipulated in the running-app
// composition. Results/Details membership and order, and the list's default
// ordering, each live once in the center canvas where their effect is visible.
//
// Every control carries a visible text label and a full-size target.
// The kind-vs-property applicability check surfaces inline next to
// the field picker AND propagates to the parent's `onValidityChange`
// so the surrounding save affordance can gate.

"use client";
import { Icon } from "@iconify/react/offline";
import tablerCheck from "@iconify-icons/tabler/check";
import tablerChevronDown from "@iconify-icons/tabler/chevron-down";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	CONSOLE_MENU_ITEM_CLS,
	CONSOLE_TRIGGER_CLS,
	InspectorSection,
} from "@/components/builder/inspector/inspectorChrome";
import { ControlWording } from "@/components/builder/localization/ControlWording";
import { EditorVocabularyProvider } from "@/components/builder/shared/editorContext";
import { useValidityPropagator } from "@/components/builder/shared/useInnerValidityShadow";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/shadcn/alert-dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useColumnSearchPlacement } from "@/lib/doc/hooks/useEntity";
import { useExpressionSlotContextBuilder } from "@/lib/doc/hooks/useExpressionSlotContext";
import {
	EXPRESSION_PLATFORM_FEATURES,
	useOwnerPlatformFeatures,
} from "@/lib/doc/hooks/usePlatformNotes";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import type {
	CaseType,
	Column,
	ColumnKind,
	UserProperty,
	Uuid,
} from "@/lib/domain";
import { columnKindPropertyRequirement } from "@/lib/domain";
import { bindWorkerColumn } from "@/lib/domain/columnRelation";
import {
	PLATFORMS,
	type PlatformFeatureId,
	platformPickerLine,
	platformRefusal,
} from "@/lib/domain/platforms";
import { propertyDisplayLabel } from "@/lib/domain/propertyDisplay";
import { PlatformNoteRow } from "../shared/PlatformNoteRow";
import {
	columnKindChangeConsequence,
	nextColumnDisplay,
} from "./columnDisplayState";
import {
	type ColumnCardSchema,
	type ColumnEditContext,
	canReuseColumnProperty,
	canSeedColumnKind,
	columnCardSchemaList,
	columnCardSchemas,
	resolveColumnProperty,
} from "./columnEditorSchemas";
import { caseViewWorkerRecord } from "./columnSources";
import { NO_SEARCH_INPUTS } from "./searchInputResolution";
import {
	type ColumnPropertyContext,
	SAVED_FIELD_SORT_REASON,
	savedFieldSortBlocksDisplay,
} from "./seeds";

/**
 * Module-scoped empty validity-index passed to the predicate
 * provider. The column editor surfaces applicability errors via
 * the `errors` prop on each card (NOT through the
 * `useEditorErrorsAt` lookup the predicate / expression editors
 * use), so the index is unused at this level. Calculated columns'
 * inner `ExpressionCardEditor` builds its own validity index
 * downstream: this one only governs the column-card pickers.
 */
const EMPTY_VALIDITY_INDEX = new Map<string, readonly string[]>();

interface ColumnEditorProps {
	readonly moduleUuid: Uuid | undefined;
	/** Current column AST node. */
	readonly value: Column;
	/** Fired with the next AST whenever the user mutates the
	 *  column. */
	readonly onChange: (next: Column) => void;
	/** Blueprint case-type definitions. Drives the property
	 *  picker's dropdown content. */
	readonly caseTypes: readonly CaseType[];
	/** The current screen's row, before following any links. */
	readonly currentCaseType: string;
	readonly otherRows?: ColumnPropertyContext["otherRows"];
	readonly userProperties?: readonly UserProperty[];
	/** Whether the module currently emits the Search workflow. */
	readonly searchIsEffective?: boolean;
	/** A hidden list field and a Details order field each store the raw name. */
	readonly needsRawField?: boolean;
	readonly detailOrderField?: boolean;
	/** Whether the list orders by this column's mapping table. */
	readonly ordersByMapping?: boolean;
	/**
	 * Reports whether the supplied field/display pair satisfies the
	 * same admission predicate as the kind and property pickers.
	 */
	readonly onValidityChange?: (valid: boolean) => void;
}

/** What a column's platform note can state: a link's text, a column left off
 *  Results, formatted text, an image's description, the map's locations and
 *  layers, and the expression-leaf features of its value. */
const COLUMN_NOTE_FEATURES: readonly PlatformFeatureId[] = [
	"link-column",
	"column-hidden-from-results",
	"formatted-case-text",
	"case-image-descriptions",
	"case-map-location",
	"case-map-fallback-locations",
	"case-map-layers",
	...EXPRESSION_PLATFORM_FEATURES,
];

/**
 * Column inspector body: display kind and the selected kind's own properties.
 */
export function ColumnEditor({
	moduleUuid,
	value,
	onChange,
	caseTypes,
	currentCaseType,
	otherRows,
	userProperties = [],
	searchIsEffective = false,
	needsRawField = false,
	detailOrderField = false,
	ordersByMapping = false,
	onValidityChange,
}: ColumnEditorProps) {
	const changeColumn = (next: Column) => {
		if (
			next.kind !== "calculated" &&
			value.kind !== "calculated" &&
			(next.field !== value.field || next.readFrom !== value.readFrom)
		) {
			const { workerPropertyUuid: _old, ...changed } = next;
			onChange(bindWorkerColumn(changed, userProperties));
		} else onChange(bindWorkerColumn(next, userProperties));
	};
	const projectProse = useProseProjection();
	const platforms = useDeclaredPlatforms();
	const buildContext = useExpressionSlotContextBuilder();
	// Retained displays inherit this column's visibility, tile and sort.
	const searchPlacement = useColumnSearchPlacement(moduleUuid, value);
	const noteFeatures = useOwnerPlatformFeatures(
		moduleUuid === undefined
			? undefined
			: { kind: "column", moduleUuid, columnUuid: value.uuid },
		COLUMN_NOTE_FEATURES,
	);
	const expressionContextForColumn = useCallback(
		(column: Column, branch?: "search-result") =>
			moduleUuid === undefined
				? undefined
				: buildContext(
						{
							entity: "module",
							uuid: moduleUuid,
							slot: "case_list_column_expression",
							member: { columnUuid: column.uuid, ...(branch && { branch }) },
						},
						{ entity: "column", value: column },
					),
		[moduleUuid, buildContext],
	);
	const sourceCaseTypes = useMemo(
		() => Object.freeze([...caseTypes, caseViewWorkerRecord(userProperties)]),
		[caseTypes, userProperties],
	);
	const ctx = useMemo<ColumnEditContext>(
		() => ({
			moduleUuid,
			expressionContextForColumn,
			searchPlacement,
			caseTypes: sourceCaseTypes,
			currentCaseType,
			otherRows,
			userProperties,
			searchIsEffective,
			needsRawField,
			detailOrderField,
			currentKind: value.kind,
			sort: value.sort,
			platforms,
			ordersByMapping,
		}),
		[
			moduleUuid,
			expressionContextForColumn,
			searchPlacement,
			sourceCaseTypes,
			currentCaseType,
			otherRows,
			userProperties,
			searchIsEffective,
			needsRawField,
			detailOrderField,
			value.kind,
			value.sort,
			platforms,
			ordersByMapping,
		],
	);

	// Per-kind applicability check. Calculated columns have no
	// `field` slot to validate, so the check is skipped. For every
	// other kind, the schema's `applicableForProperty` predicate
	// against the resolved property is the structural gate;
	// mismatches surface inline next to the field picker.
	const applicabilityErrors = useMemo(() => {
		if (value.kind === "calculated") return [] as const;
		const property = resolveColumnProperty(
			ctx,
			value.field,
			value.via,
			value.readFrom,
		);
		const schema = columnCardSchemas[value.kind];
		if (schema.applicableForProperty(property)) return [] as const;
		const information =
			property !== undefined
				? propertyDisplayLabel(property, projectProse)
				: "This information";
		// Keyed off the requirement the schema actually states, not off
		// the kind — a two-way "phone or else a date" fork sent every new
		// text-shaped kind down the date branch and told its author the
		// opposite of what it needs.
		const guidance =
			columnKindPropertyRequirement(value.kind) === "text-shaped"
				? "Choose information saved as text or a choice."
				: "Choose information saved as a date or date and time.";
		return [
			`${information} can't use ${schema.label.toLowerCase()} formatting. ${guidance}`,
		] as const;
	}, [ctx, value, projectProse]);

	// Standardized parent-validity propagation: fires on mount + on
	// every transition. The helper ref-stashes the callback so a
	// fresh-each-render parent identity doesn't trip the effect on
	// non-transitions.
	const isValid = applicabilityErrors.length === 0;
	useValidityPropagator({ isValid, onValidityChange });

	const schema = columnCardSchemas[value.kind];
	// Discriminated-union dispatch: each registry entry's
	// `component` is typed for its specific kind
	// (`Extract<Column, { kind: K }>`); the cast widens to the
	// `Column` union so the per-kind `value` / `onChange` types
	// land at the call site. TypeScript can't narrow per-kind
	// across a union dispatch (no flow-typing through an indexed
	// `record[discriminator]` access), so the same cast pattern
	// applies in `ChildPredicateEditor` and `ExpressionPicker`. The
	// `errors?: readonly string[]` slot is on the registry's
	// component type so a card that forgets to accept it fails to
	// compile rather than silently ignoring the prop.
	const Component = schema.component as React.ComponentType<{
		value: Column;
		onChange: (next: Column) => void;
		ctx: ColumnEditContext;
		errors?: readonly string[];
	}>;

	return (
		<EditorVocabularyProvider
			caseTypes={sourceCaseTypes}
			currentCaseType={currentCaseType}
			knownInputs={NO_SEARCH_INPUTS}
			userProperties={userProperties}
			validityIndex={EMPTY_VALIDITY_INDEX}
		>
			<InspectorSection label="Display as">
				<KindPicker
					key={`kind:${value.uuid}`}
					currentValue={value}
					onChange={changeColumn}
					ctx={ctx}
				/>
				<Component
					key={`card:${value.uuid}`}
					value={value}
					onChange={changeColumn}
					ctx={ctx}
					errors={applicabilityErrors}
				/>
				<PlatformNoteRow features={noteFeatures} />
				{moduleUuid && <ControlWording owner={value.uuid} />}
			</InspectorSection>
		</EditorVocabularyProvider>
	);
}

/**
 * Full-width "Display as" picker: swaps the column's kind while
 * preserving the header (every kind shares the slot) and the
 * kind-specific extras across structural-twin transitions (see
 * `preservedColumnSwap`).
 *
 * Kinds the current property can't run (a date format over text information,
 * say) stay visible so authors can understand the available presentation
 * choices, but are disabled with a plain-language reason. A display choice
 * must never look selectable and then bounce back from the document gate.
 */
function KindPicker({
	currentValue,
	onChange,
	ctx,
}: {
	readonly currentValue: Column;
	readonly onChange: (next: Column) => void;
	readonly ctx: ColumnEditContext;
}) {
	const [pendingKind, setPendingKind] = useState<ColumnKind | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	/* A style experiment should be reversible while this inspector remains
	 * open. The document stores only the active column arm, so retain exact
	 * per-kind drafts locally and merge the current common display slots back
	 * in when an author returns to one. The confirmation below still tells the
	 * truth about the persisted change: leaving the inspector commits only the
	 * active style, while ordinary Undo remains available at document level. */
	const draftsByKindRef = useRef(new Map<ColumnKind, Column>());
	useEffect(() => {
		draftsByKindRef.current.set(currentValue.kind, currentValue);
	}, [currentValue]);
	const property =
		currentValue.kind === "calculated"
			? undefined
			: resolveColumnProperty(
					ctx,
					currentValue.field,
					currentValue.via,
					currentValue.readFrom,
				);
	const currentKind = currentValue.kind;
	const currentSchema = columnCardSchemas[currentKind];
	/* A worker's distance needs their location, which only Android knows:
	 * where the app runs elsewhere too, the choice stays visible with the
	 * platform's reason, as the gate refuses it. */
	const distanceRefusal = platformRefusal(
		"worker-distance",
		ctx.platforms ?? PLATFORMS,
	);

	const nextFor = (targetKind: ColumnKind): Column | undefined =>
		nextColumnDisplay(currentValue, targetKind, ctx, draftsByKindRef.current);
	const replaceWith = <K extends ColumnKind>(schema: ColumnCardSchema<K>) => {
		const next = nextFor(schema.kind);
		if (next === undefined) return;
		const consequence = columnKindChangeConsequence(
			currentValue,
			schema.kind,
			ctx,
		);
		if (consequence !== null) {
			setPendingKind(schema.kind);
			return;
		}
		onChange(next);
	};
	const pendingSchema =
		pendingKind === null ? null : columnCardSchemas[pendingKind];
	const pendingConsequence =
		pendingKind === null
			? null
			: columnKindChangeConsequence(currentValue, pendingKind, ctx);

	return (
		<>
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={triggerRef}
					aria-label={`Display as: ${currentSchema.label}`}
					className={CONSOLE_TRIGGER_CLS}
				>
					<Icon
						icon={currentSchema.icon}
						width="16"
						height="16"
						className="text-nova-violet-bright shrink-0"
					/>
					<span className="flex-1 min-w-0 text-left">
						<span className="block text-nova-text">{currentSchema.label}</span>
						<span className="block whitespace-normal break-words text-[13px] leading-5 text-nova-text-muted">
							{currentSchema.description}
						</span>
					</span>
					<Chevron />
				</DropdownMenuTrigger>
				<DropdownMenuContent
					align="start"
					sideOffset={4}
					preferredMinWidth="19rem"
					className="max-h-[min(22.5rem,var(--available-height))] overflow-y-auto"
				>
					{columnCardSchemaList.map((s) => {
						const isCurrent = s.kind === currentKind;
						const refusal =
							s.kind === "worker-distance" ? distanceRefusal : undefined;
						const fits = (context: ColumnEditContext) =>
							currentValue.kind === "calculated"
								? canSeedColumnKind(context, s.kind)
								: canReuseColumnProperty(
										context,
										currentValue,
										property,
										s.kind,
									);
						const isApplicable = fits(ctx);
						const blockedBySort =
							!isCurrent &&
							!isApplicable &&
							(savedFieldSortBlocksDisplay(ctx.sort, currentKind, s.kind) ||
								(ctx.sort?.savedFieldSort &&
									fits({ ...ctx, sort: undefined })));
						return (
							<DropdownMenuItem
								key={s.kind}
								onClick={() => replaceWith(s)}
								disabled={isCurrent || !isApplicable || refusal !== undefined}
								className={`${CONSOLE_MENU_ITEM_CLS} ${
									isCurrent ? "text-nova-violet-bright bg-nova-violet/10" : ""
								}`}
							>
								<Icon
									icon={s.icon}
									width="15"
									height="15"
									className={
										isCurrent
											? "text-nova-violet-bright"
											: "text-nova-text-muted"
									}
								/>
								<span className="flex-1 text-left min-w-0">
									<div className="whitespace-normal break-words">{s.label}</div>
									<div
										className={`whitespace-normal break-words text-[13px] leading-5 ${
											isCurrent
												? "text-nova-violet-bright"
												: "text-nova-text-muted"
										}`}
									>
										{blockedBySort
											? SAVED_FIELD_SORT_REASON
											: refusal !== undefined && !isCurrent
												? platformPickerLine(refusal)
												: isCurrent || isApplicable
													? s.description
													: `Choose ${s.applicabilityRequirement ?? "different information"}`}
									</div>
								</span>
								{isCurrent && (
									<Icon
										icon={tablerCheck}
										width="14"
										height="14"
										className="text-nova-violet-bright"
									/>
								)}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>

			<AlertDialog
				open={pendingSchema !== null}
				onOpenChange={(open) => {
					if (open) return;
					setPendingKind(null);
				}}
			>
				<AlertDialogContent finalFocus={triggerRef} className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle className="font-display tracking-tighter">
							Change display to {pendingSchema?.label ?? "another style"}?
						</AlertDialogTitle>
						<AlertDialogDescription>
							{pendingConsequence ?? "This replaces the current display setup"}.
							Saved case information won't change.
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								if (pendingKind === null) return;
								const next = nextFor(pendingKind);
								if (next === undefined) return;
								onChange(next);
								setPendingKind(null);
							}}
						>
							Change display
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</>
	);
}

function Chevron() {
	return (
		<Icon
			icon={tablerChevronDown}
			aria-hidden="true"
			width="14"
			height="14"
			className="shrink-0 text-nova-text-muted transition-transform group-data-[popup-open]:rotate-180"
		/>
	);
}
