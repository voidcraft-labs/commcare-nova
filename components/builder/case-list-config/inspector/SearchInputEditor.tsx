// components/builder/case-list-config/inspector/SearchInputEditor.tsx
//
// Inspector body for one search field. ONE view serves every author:
// Label and hint → what it searches → how the field looks → how it matches →
// what it starts with → whether an answer is required → one check on the
// answer. The internal reference name is still available behind one quiet
// Advanced disclosure; storage vocabulary should not compete with the
// worker-facing choices in the normal flow. Writing a custom condition
// remains the last choice in the Match picker. The rail summarizes it and
// opens the center workbench; picking any standard match brings the standard
// controls back here. The required condition and the check rule follow the
// same rule: a summary here, the full editor in the center.
//
// A hidden value is a different thing (no widget, no match, never shown), so
// a row of that kind renders `HiddenSearchValueEditor` instead of this view.
//
// A choice widget (`select` / `multi-select`) needs a Project data table
// before it can exist, so choosing one for a field that has no choices yet
// STAGES the type change: the table and columns are chosen first and the
// field changes type in one commit once they are complete. Cancel leaves the
// field as it was. Nothing here can land a choice field without its table.
//
// Under the hood the schema still splits into two arms (`simple`
// carries `(property, mode, via)`; `advanced` carries a predicate
// AST), but that split is storage shape, not UI shape. The Match
// picker is the only place the two arms meet:
//
//   - picking "Custom condition" converts to the advanced arm,
//     seeds `property = typed value`, and opens the center workbench so the
//     author edits the behavior they already had;
//   - picking a standard match converts back, recovering the
//     property the condition was anchored on when it still has the
//     round-trip shape.
//
// Inline diagnostics (empty / duplicate names, empty labels, unbound
// or dangling properties, type-coupling mismatches) come from the
// shared `searchInputResolution` derivation: the same source the
// search canvas's error badges and the workspace's preview gate
// read, so the three surfaces can't disagree.

"use client";
import { Icon } from "@iconify/react/offline";
import tablerChevronDown from "@iconify-icons/tabler/chevron-down";
import tablerChevronRight from "@iconify-icons/tabler/chevron-right";
import tablerDatabase from "@iconify-icons/tabler/database";
import tablerExclamationCircle from "@iconify-icons/tabler/exclamation-circle";
import tablerPlus from "@iconify-icons/tabler/plus";
import tablerWand from "@iconify-icons/tabler/wand";
import {
	type RefObject,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	type SearchableChoice,
	SearchableChoiceCombobox,
} from "@/components/builder/case-list-config/SearchableChoiceCombobox";
import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";
import { useSourceLanguageBehindLens } from "@/components/builder/localization/BuilderLocalizationProvider";
import { ControlWording } from "@/components/builder/localization/ControlWording";
import { useBuilderLookupCatalog } from "@/components/builder/lookup/BuilderLookupCatalogProvider";
import { LookupChoiceNameOption } from "@/components/builder/lookup/LookupChoiceNameOption";
import { firstComparisonDefault } from "@/components/builder/shared/cards/comparisonSeed";
import { ExpressionSlotEditor } from "@/components/builder/shared/ExpressionSlotEditors";
import { editorAxesOf } from "@/components/builder/shared/editorAxes";
import {
	buildValidityIndex,
	EditorVocabularyProvider,
} from "@/components/builder/shared/editorContext";
import type { PredicateEditContext } from "@/components/builder/shared/editorSchemas";
import { BlurCommitTextInput } from "@/components/builder/shared/primitives/BlurCommitTextInput";
import { InlineError } from "@/components/builder/shared/primitives/CardShell";
import { XPathField } from "@/components/builder/XPathField";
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
import { Button } from "@/components/shadcn/button";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/shadcn/collapsible";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/shadcn/dropdown-menu";
import { Label } from "@/components/shadcn/label";
import {
	Select,
	SelectContent,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { fixedSearchRangeDates } from "@/lib/doc/expressionText";
import { expressionEditVerdict } from "@/lib/doc/hooks/predicateVerdicts";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useModule } from "@/lib/doc/hooks/useEntity";
import {
	useExpressionSlotContext,
	useExpressionSlotContextBuilder,
} from "@/lib/doc/hooks/useExpressionSlotContext";
import {
	EXPRESSION_PLATFORM_FEATURES,
	useOwnerPlatformFeatures,
} from "@/lib/doc/hooks/usePlatformNotes";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import {
	useExpressionEditorContext,
	useExpressionProjection,
	useParseFormExpression,
} from "@/lib/doc/hooks/useXPathSlots";
import {
	type AddressSearchInput,
	advancedSearchInputDef,
	applicableSearchModes,
	type CaseProperty,
	type CasePropertyDataType,
	type CaseType,
	COMMCARE_SEARCH_INVALID_MESSAGE,
	type CommitOutcome,
	canSubscribeToSearchAddress,
	DEFAULT_SEARCH_MODE_KIND,
	effectiveDataType,
	isSelectSearchInput,
	isSelectSearchInputType,
	type LookupOptionsSource,
	multiSelectSearchInputRefusal,
	type OrdinarySearchInputOptions,
	type QueriedSearchInputOptions,
	SEARCH_ADDRESS_PARTS,
	SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE,
	SEARCH_INPUT_TYPE_PROPERTY_TYPES,
	SEARCH_INPUT_TYPES,
	SEARCH_MODE_PROPERTY_TYPES,
	type SearchAddressReceiver,
	type SearchInputDef,
	type SearchInputGroup,
	type SearchInputLookupOptions,
	type SearchInputMode,
	type SearchInputRequired,
	type SearchInputType,
	type SearchInputValidation,
	type SelectSearchInputType,
	type SimpleSearchInputDef,
	sameSearchAddressEvent,
	searchAddressReceiveExpression,
	searchAddressReceiverSources,
	searchInputDefault,
	searchInputLookupSortColumnId,
	searchInputNameRefusal,
	searchInputOptions,
	searchInputRequestKey,
	simpleSearchInputDef,
	type UserProperty,
	type Uuid,
	type VisibleSearchInputDef,
} from "@/lib/domain";
import { hasAuthoredCasePropertyName } from "@/lib/domain/casePropertyName";
import {
	ancestorPath,
	type Expression,
	type ExpressionContext,
	type ExpressionSlotRef,
	type RelationPath,
	relationStep,
	tableColumn,
	term,
} from "@/lib/domain/expression";
import { languageDisplayLabel } from "@/lib/domain/languageRegistry";
import {
	hiddenSearchFieldBlankPickers,
	hiddenSearchFieldRefusal,
	parentPathSearchRequestKey,
	projectSearchOf,
	projectSpaceMatchingFits,
	searchForBlankRefusal,
	takesMultipleSearchChoices,
} from "@/lib/domain/modules";
import {
	type Platform,
	type PlatformFeatureId,
	platformPickerLine,
	platformRefusal,
} from "@/lib/domain/platforms";
import {
	friendlyPropertyDisambiguator,
	propertyDisplayLabel,
	propertyDisplayLabelForName,
	propertyFallbackDisplayLabel,
	propertyTypeLabel,
} from "@/lib/domain/propertyDisplay";
import { isDeviceOnlyCaseProperty } from "@/lib/domain/standardCaseProperties";
import { useCanEdit } from "@/lib/session/hooks";
import { DISCLOSURE_ROW_CLS } from "@/lib/styles";
import { PlatformNoteRow } from "../../shared/PlatformNoteRow";
import {
	type PredicateSummaryContext,
	summarizeFilter,
} from "../predicateSummary";
import {
	buildMode,
	canSeedCustomConditionFaithfully,
	constraintForDefault,
	effectiveModeKind,
	modeCandidate,
	NO_SEARCH_INPUTS,
	type PropertyState,
	type ResolvedRow,
	recoverAnchoredProperty,
	resolveDestinationCaseType,
	resolveProperty,
	resolveRows,
	SEARCH_INPUT_TYPE_DESCRIPTIONS,
	SEARCH_INPUT_TYPE_ICONS,
	SEARCH_INPUT_TYPE_LABELS,
	SEARCH_MODE_DESCRIPTIONS,
	SEARCH_MODE_LABELS,
	searchFieldBlankRefusal,
	searchFieldCandidateRefusal,
	searchInputDecls,
	seedCustomCondition,
	seedDefaultExpression,
	typeCandidate,
	withAddressPickerChange,
	withAddressReceiver,
	withSearchForBlankItCanCarry,
} from "../searchInputResolution";
import {
	labelFromProperty,
	pickSeedProperty,
	uniqueInputName,
	widgetTypeForProperty,
	xmlNameFromProperty,
} from "../seeds";
import type { SearchConditionSlot } from "../workspaceSelection";
import { HiddenSearchValueEditor } from "./HiddenSearchValueEditor";
import { SearchChoiceSourceEditor } from "./SearchChoiceSourceEditor";
import { SearchRangeStartingDates } from "./SearchRangeStartingDates";
import { FieldRow } from "./searchInputFieldRow";

// ── Public types ──────────────────────────────────────────────────

export interface SearchInputEditorProps {
	/** The input being edited. Must be a member of `siblings`. */
	readonly moduleUuid: Uuid | undefined;
	readonly value: SearchInputDef;
	/** Position of `value` within `siblings`: drives the duplicate-
	 *  name diagnostic and aria labels. */
	readonly index: number;
	/** The full search-input list. Sibling names feed the duplicate
	 *  check and the `input(...)` references the inner editors may
	 *  resolve. */
	readonly siblings: readonly SearchInputDef[];
	readonly groups?: readonly SearchInputGroup[];
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly userProperties?: readonly UserProperty[];
	/** Saves `next` in place of this field, and each of `alsoChanged` in place
	 *  of the sibling with its id, in one edit. */
	readonly onChange: (
		next: SearchInputDef,
		alsoChanged?: readonly SearchInputDef[],
	) => CommitOutcome | undefined;
	/** Opens one of this field's conditions in the center-canvas workbench:
	 *  the custom match, the required condition, or the check rule. */
	readonly onEditCondition: (slot: SearchConditionSlot) => void;
	readonly addressRemovalReview?: {
		readonly sourceLabel: string;
		readonly token: number;
		readonly onReturn: () => void;
	};
}

/** Placeholder a fresh check carries until the author writes the real one. */
export const SEARCH_INPUT_CHECK_SEED_MESSAGE =
	"Check this answer and try again";

/** What a free-text answer holding both quote marks does on Android: the
 *  search it sends finds nothing (`lib/commcare/csql/emitter.ts`,
 *  the quote cascade's closed arm). Said only where the app runs on
 *  Android. */
function freeTextQuoteMarksHint(
	platforms: readonly Platform[],
): string | undefined {
	return platforms.includes("android")
		? "On Android, an answer that holds both ' and \" finds nothing."
		: undefined;
}

/** What a Search field's platform note can state: its hint, its checks, a
 *  barcode or hidden field, and the expression-leaf features of its values. */
const SEARCH_INPUT_NOTE_FEATURES: readonly PlatformFeatureId[] = [
	"search-screen-text",
	"search-field-checks",
	"search-starting-dates",
	"barcode-search-field",
	"search-for-blank",
	"hidden-search-field",
	...EXPRESSION_PLATFORM_FEATURES,
];

/** The platform note row of one Search field. */
function SearchInputPlatformNotes({
	moduleUuid,
	inputUuid,
}: {
	readonly moduleUuid: Uuid | undefined;
	readonly inputUuid: Uuid;
}) {
	const features = useOwnerPlatformFeatures(
		moduleUuid === undefined
			? undefined
			: { kind: "search-input", moduleUuid, inputUuid },
		SEARCH_INPUT_NOTE_FEATURES,
	);
	return <PlatformNoteRow features={features} />;
}

/** Where a simple row's property lives: this case, the parent case,
 *  or a non-canonical relation walk authored elsewhere (chat, MCP). */
type BindingScope = "self" | "parent" | "custom";

type TransitionFocus = "binding" | "type" | "match" | "address";

interface PendingInputTransition {
	readonly source: SearchInputDef;
	readonly next: VisibleSearchInputDef;
	readonly blankPickers?: readonly AddressSearchInput[];
	readonly focus: TransitionFocus;
	readonly title: string;
	readonly description: string;
}

interface PendingStandardReplacement {
	readonly source: SearchInputDef;
	readonly next: SimpleSearchInputDef;
	readonly resultingMode: SearchInputMode["kind"];
	readonly modeAdjustment?: string;
	readonly meaningfulDefaultRemoved: boolean;
	/** The replacement can't search for blank, so Also find blank turns off. */
	readonly searchForBlankRemoved: boolean;
}

const PICKER_TRIGGER_CLS =
	"nova-focusable flex h-auto min-h-11 w-full cursor-pointer items-center gap-2 rounded-lg border border-white/[0.08] bg-nova-deep/30 px-3 py-2 text-[14px] text-nova-text-secondary whitespace-normal transition-colors outline-none not-disabled:hover:border-nova-violet/30 not-disabled:hover:bg-nova-violet/[0.04]";

function classifyVia(via: RelationPath | undefined): BindingScope {
	if (via === undefined || via.kind === "self") return "self";
	if (
		via.kind === "ancestor" &&
		via.via.length === 1 &&
		via.via[0].throughCaseType === undefined
	) {
		return "parent";
	}
	return "custom";
}

/**
 * Inspector body for one search field. Every control labeled, every
 * target full-size, one view for all authors. A hidden value is its own
 * surface; every visible widget shares the one below.
 */
export function SearchInputEditor(props: SearchInputEditorProps) {
	if (props.value.kind === "hidden") {
		const value = props.value;
		return (
			<div className="space-y-5">
				{value.startingValueInactive && value.value !== undefined && (
					<p className="text-sm">
						The connected project space keeps this value saved and leaves the
						field empty when Search opens.
					</p>
				)}
				<HiddenSearchValueEditor
					moduleUuid={props.moduleUuid}
					value={props.value}
					index={props.index}
					siblings={props.siblings}
					caseTypes={props.caseTypes}
					currentCaseType={props.currentCaseType}
					userProperties={props.userProperties}
					onChange={props.onChange}
				/>
				<AddressFillSetting
					hidden
					inputs={props.siblings}
					receiver={value.addressReceiver}
					review={props.addressRemovalReview}
					onChange={(addressReceiver) => {
						const { addressReceiver: _previous, ...input } = value;
						props.onChange({
							...input,
							...(addressReceiver && { addressReceiver }),
						});
					}}
				/>
				<SearchInputPlatformNotes
					moduleUuid={props.moduleUuid}
					inputUuid={props.value.uuid}
				/>
			</div>
		);
	}
	if (props.value.kind === "address")
		return <AddressPickerEditor {...props} value={props.value} />;
	return <VisibleSearchInputEditor {...props} value={props.value} />;
}

/**
 * Inspector body for an address picker. Showing the picker or its blank
 * checkbox makes the box tick each hidden choice field that receives its
 * address, so where such a field can't search for blank
 * (`withAddressPickerChange`), the change names those fields and turns their
 * Also find blank off in the same edit, as the receiver's own side does.
 */
function AddressPickerEditor(
	props: Omit<SearchInputEditorProps, "value"> & {
		readonly value: AddressSearchInput;
	},
) {
	const input = props.value;
	const [pending, setPending] = useState<{
		readonly source: AddressSearchInput;
		readonly change: ReturnType<typeof withAddressPickerChange>;
		readonly title: string;
	} | null>(null);
	const change = (next: AddressSearchInput, title: string) => {
		const result = withAddressPickerChange(next, props.siblings);
		if (result.turnedOff.length === 0) {
			props.onChange(next);
			return;
		}
		setPending({ source: input, change: result, title });
	};
	const turnedOff = pending?.change.turnedOff ?? [];
	const confirm = () => {
		setPending(null);
		if (!pending || !searchInputsMatch(pending.source, input)) return;
		// A teammate can edit a receiver or link another one while the dialog
		// is open. Commit only the change the author actually reviewed.
		const current = withAddressPickerChange(
			pending.change.picker,
			props.siblings,
		);
		if (
			current.turnedOff.length !== turnedOff.length ||
			current.turnedOff.some(
				({ row, reason }, index) =>
					reason !== turnedOff[index].reason ||
					!searchInputsMatch(row, turnedOff[index].row),
			)
		)
			return;
		props.onChange(
			current.picker,
			current.turnedOff.map(({ row }) => row),
		);
	};
	const names = new Intl.ListFormat("en", {
		style: "long",
		type: "conjunction",
	}).format(turnedOff.map(({ row }) => `“${row.label || row.name}”`));
	const description =
		turnedOff.length === 0
			? ""
			: [
					`Also find blank will be turned off on ${names}. In Web Apps, this picker’s blank checkbox ticks ${turnedOff.length === 1 ? "that hidden field once its" : "those hidden fields once their"} choices refresh.`,
					...new Set(turnedOff.map(({ reason }) => reason)),
					"You can undo this change.",
				].join(" ");
	return (
		<div className="space-y-5">
			{props.moduleUuid && <ControlWording owner={input.uuid} />}
			<FieldRow label="Label">
				<BlurCommitTextInput
					value={input.label}
					onCommit={(label) => props.onChange({ ...input, label })}
					ariaLabel="Address search label"
				/>
			</FieldRow>
			<FieldRow label="Hint">
				<BlurCommitTextInput
					value={input.hint ?? ""}
					onCommit={(hint) =>
						props.onChange({ ...input, hint: hint.trim() || undefined })
					}
					ariaLabel="Address search hint"
				/>
			</FieldRow>
			<ToggleRow
				label="Hide the address picker"
				description="Web Apps keeps the picker’s settings and hides it from workers."
				checked={input.hidden === true}
				onChange={(hidden) => {
					const { hidden: _hidden, ...shown } = input;
					change(
						hidden ? { ...shown, hidden: true } : shown,
						"Show the address picker?",
					);
				}}
			/>

			<ToggleRow
				label="Show the blank checkbox"
				description="The picker’s box can also mark connected fields to include blank answers when Web Apps refreshes them."
				checked={input.allowBlank === true}
				onChange={(enabled) => {
					const { allowBlank: _blank, ...rest } = input;
					change(
						enabled ? { ...rest, allowBlank: true } : rest,
						"Show the blank checkbox?",
					);
				}}
			/>
			<DefaultValueSlot
				slot={
					props.moduleUuid
						? {
								entity: "module",
								uuid: props.moduleUuid,
								slot: "search_input_default",
								member: { searchInputUuid: input.uuid },
							}
						: undefined
				}
				candidate={input}
				value={searchInputDefault(input)}
				inputType="text"
				caseTypes={props.caseTypes}
				currentCaseType={props.currentCaseType}
				userProperties={props.userProperties ?? []}
				rowIndex={props.index}
				onChange={(next) => {
					const { savedDefault: _saved, ...rest } = input;
					props.onChange({ ...rest, default: next });
				}}
			/>
			<SearchInputPlatformNotes
				moduleUuid={props.moduleUuid}
				inputUuid={input.uuid}
			/>
			<AlertDialog
				open={pending !== null}
				onOpenChange={(open) => {
					if (!open) setPending(null);
				}}
			>
				<AlertDialogContent className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle>{pending?.title}</AlertDialogTitle>
						<AlertDialogDescription className="text-left">
							{description}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction variant="destructive" onClick={confirm}>
							Change
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</div>
	);
}

interface VisibleSearchInputEditorProps
	extends Omit<SearchInputEditorProps, "value"> {
	readonly value: VisibleSearchInputDef;
}

function AddressFillSetting({
	hidden,
	inputs,
	receiver,
	onChange,
	review,
}: {
	readonly inputs: readonly SearchInputDef[];
	readonly receiver: SearchAddressReceiver | undefined;
	readonly onChange: (receiver: SearchAddressReceiver | undefined) => void;
	readonly review?: SearchInputEditorProps["addressRemovalReview"];
	readonly hidden?: boolean;
}) {
	const triggerRef = useRef<HTMLButtonElement>(null);
	const reviewToken = review?.token;
	useEffect(() => {
		if (reviewToken === undefined) return;
		const frame = requestAnimationFrame(() => triggerRef.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [reviewToken]);
	const addresses = inputs.filter(
		(input) =>
			input.kind === "address" && canSubscribeToSearchAddress(input.name),
	);
	if (addresses.length === 0 && receiver === undefined && review === undefined)
		return null;
	const linked =
		receiver?.kind === "address" || receiver?.kind === "address-events"
			? receiver
			: undefined;
	const subscriptionFor = (picker: SearchInputDef) => {
		const otherSources = addresses
			.filter(
				(input) =>
					input.uuid !== picker.uuid &&
					sameSearchAddressEvent(input.name, picker.name),
			)
			.map(({ uuid }) => uuid);
		return {
			kind: "picker" as const,
			source: picker.uuid,
			...(otherSources.length > 0 && { otherSources, eventName: picker.name }),
		};
	};
	const sourceIds = searchAddressReceiverSources(receiver);
	const selection = addresses.filter((input) => sourceIds.includes(input.uuid));
	const selector = searchAddressReceiveExpression(receiver, inputs);
	const clearing = receiver?.kind === "address-clear" ? receiver : undefined;
	const group = linked
		? inputs.filter(
				(input) =>
					input.kind !== "address" &&
					searchAddressReceiveExpression(input.addressReceiver, inputs) ===
						selector,
			)
		: [];
	const first = group[0];
	const assignsPosition =
		first &&
		first.kind !== "hidden" &&
		first.kind !== "address" &&
		first.type === "select" &&
		!group.some(
			(input) =>
				input.kind === "hidden" ||
				(input.kind !== "address" && input.type === "text"),
		);
	const source = selection.length === 1 ? selection[0] : undefined;
	const removable = selection.filter(
		(picker) => !subscriptionFor(picker).otherSources?.length,
	);
	const label = selection.length
		? selection.map((input) => input.label || input.name).join(", ")
		: undefined;
	const additional = addresses.filter(
		(input) => !sourceIds.includes(input.uuid),
	);
	const savedTopic =
		receiver?.kind === "unsubscribed" || receiver?.kind === "unsubscribed-topic"
			? receiver.topic
			: receiver?.kind === "dormant-subscription"
				? receiver.selector
				: receiver?.kind === "address-events" && selection.length === 0
					? selector
					: undefined;
	return (
		<FieldRow
			label="Fill from an address"
			hint={
				clearing
					? "Picking or clearing this address clears the answer in Web Apps."
					: savedTopic === undefined
						? hidden
							? "Picking an address fills this hidden answer in Web Apps."
							: "Workers can still edit the answer in Web Apps."
						: "This saved topic has no address field to fill the answer. You can choose a field below."
			}
		>
			{group.length > 1 && (
				<p className="text-sm text-muted-foreground">
					These fields receive the address together in Web Apps. A text field
					gives the group the address text. When all fields are choices, their
					labels are matched together and the first field determines the
					selection.
				</p>
			)}
			{assignsPosition && (
				<p className="text-sm text-muted-foreground">
					Web Apps fills the saved value matching the label’s position, starting
					at 0. This can select a different choice or clear the field. When no
					label matches uniquely, Web Apps looks for the value -1.
				</p>
			)}
			{review && (
				<p className="text-[12px] text-nova-text-muted">
					Choose No address field or another address field to remove the link to{" "}
					{review.sourceLabel}.
				</p>
			)}
			<DropdownMenu>
				<DropdownMenuTrigger
					ref={triggerRef}
					render={<Button type="button" variant="outline" />}
				>
					{label ?? savedTopic ?? "No address field"}
				</DropdownMenuTrigger>
				<DropdownMenuContent>
					<DropdownMenuRadioGroup
						value={source?.uuid ?? savedTopic ?? (receiver ? "linked" : "")}
						onValueChange={(choice) => {
							if (choice === source?.uuid) return;
							const selected = addresses.find((input) => input.uuid === choice);
							if (!selected) {
								onChange(undefined);
								return;
							}
							const event = subscriptionFor(selected);
							const parts =
								linked?.parts ?? (clearing ? [clearing.component] : ["city"]);
							const suffix = linked?.suffix ?? clearing?.suffix;
							const fields = { parts, ...(suffix !== undefined && { suffix }) };
							if (event.otherSources) {
								onChange({
									kind: "address-events",
									subscriptions: [{ before: "", event }],
									trailingSpace: "",
									...fields,
								});
							} else if (clearing) {
								onChange({ ...clearing, source: selected.uuid });
							} else {
								onChange({ kind: "address", source: selected.uuid, ...fields });
							}
						}}
					>
						<DropdownMenuRadioItem value="" closeOnClick>
							No address field
						</DropdownMenuRadioItem>
						{addresses.map((input) => (
							<DropdownMenuRadioItem
								key={input.uuid}
								value={input.uuid}
								closeOnClick
							>
								{input.label || input.name}
							</DropdownMenuRadioItem>
						))}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
			{linked?.kind === "address-events" &&
				selection.length > 1 &&
				removable.length > 0 && (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={<Button type="button" variant="ghost" />}
						>
							Remove an address field
						</DropdownMenuTrigger>
						<DropdownMenuContent>
							<DropdownMenuRadioGroup
								value=""
								onValueChange={(choice) => {
									const subscriptions = linked.subscriptions.filter(
										({ event }) =>
											event.kind !== "picker" || event.source !== choice,
									);
									const [remaining] = subscriptions;
									if (
										subscriptions.length === 1 &&
										remaining?.event.kind === "picker" &&
										remaining.event.namespace === undefined &&
										remaining.event.otherSources === undefined &&
										remaining.event.eventName === undefined &&
										remaining.before === "" &&
										linked.trailingSpace === ""
									) {
										onChange({
											kind: "address",
											source: remaining.event.source,
											parts: linked.parts,
											...(linked.suffix === undefined
												? {}
												: { suffix: linked.suffix }),
										});
									} else if (subscriptions.length > 0) {
										onChange({ ...linked, subscriptions });
									}
								}}
							>
								{removable.map((input) => (
									<DropdownMenuRadioItem
										key={input.uuid}
										value={input.uuid}
										closeOnClick
									>
										{input.label || input.name}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
			{linked && additional.length > 0 && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={<Button type="button" variant="ghost" />}
					>
						Add another address field
					</DropdownMenuTrigger>
					<DropdownMenuContent>
						<DropdownMenuRadioGroup
							value=""
							onValueChange={(choice) => {
								const added = additional.find((input) => input.uuid === choice);
								if (!added) return;
								const subscriptions =
									linked.kind === "address-events"
										? linked.subscriptions
										: [
												{
													before: "",
													event: {
														kind: "picker" as const,
														source: linked.source,
													},
												},
											];
								onChange({
									kind: "address-events",
									parts: linked.parts,
									...(linked.suffix !== undefined && { suffix: linked.suffix }),
									subscriptions: [
										...subscriptions,
										{
											before: " ",
											event: subscriptionFor(added),
										},
									],
									trailingSpace:
										linked.kind === "address-events"
											? linked.trailingSpace
											: "",
								});
							}}
						>
							{additional.map((input) => (
								<DropdownMenuRadioItem
									key={input.uuid}
									value={input.uuid}
									closeOnClick
								>
									{input.label || input.name}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			)}
			{review && (
				<Button
					type="button"
					variant="outline"
					className="h-auto min-h-11 whitespace-normal break-words"
					onClick={review.onReturn}
				>
					Back to {review.sourceLabel} search field
				</Button>
			)}
			{linked?.parts.map((part, index) => (
				<DropdownMenu
					key={`${part}-${linked.parts.slice(0, index).filter((value) => value === part).length}`}
				>
					<DropdownMenuTrigger
						render={<Button type="button" variant="outline" />}
					>
						{index === 0 ? "Address part" : "If unavailable"} ·{" "}
						{part.replaceAll("_", " ")}
					</DropdownMenuTrigger>
					<DropdownMenuContent>
						<DropdownMenuRadioGroup
							value={part}
							onValueChange={(choice) => {
								const selected = SEARCH_ADDRESS_PARTS.find(
									(value) => value === choice,
								);
								const parts =
									selected === undefined
										? linked.parts.filter((_, position) => position !== index)
										: linked.parts.map((value, position) =>
												position === index ? selected : value,
											);
								if (parts.length > 0) onChange({ ...linked, parts });
							}}
						>
							{index > 0 && (
								<DropdownMenuRadioItem value="">
									Remove fallback
								</DropdownMenuRadioItem>
							)}
							{SEARCH_ADDRESS_PARTS.filter(
								(candidate) =>
									candidate === part || !linked.parts.includes(candidate),
							).map((value) => (
								<DropdownMenuRadioItem key={value} value={value}>
									{value.replaceAll("_", " ")}
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			))}
			{linked &&
				SEARCH_ADDRESS_PARTS.some((part) => !linked.parts.includes(part)) && (
					<DropdownMenu>
						<DropdownMenuTrigger
							render={<Button type="button" variant="ghost" />}
						>
							Add fallback
						</DropdownMenuTrigger>
						<DropdownMenuContent>
							<DropdownMenuRadioGroup
								value=""
								onValueChange={(choice) => {
									const part = SEARCH_ADDRESS_PARTS.find(
										(value) => value === choice,
									);
									if (part !== undefined)
										onChange({ ...linked, parts: [...linked.parts, part] });
								}}
							>
								{SEARCH_ADDRESS_PARTS.filter(
									(value) => !linked.parts.includes(value),
								).map((value) => (
									<DropdownMenuRadioItem key={value} value={value}>
										{value.replaceAll("_", " ")}
									</DropdownMenuRadioItem>
								))}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
				)}
		</FieldRow>
	);
}

function VisibleSearchInputEditor({
	addressRemovalReview,
	moduleUuid,
	value,
	index,
	siblings,
	groups = [],
	caseTypes,
	currentCaseType,
	userProperties = [],
	onChange,
	onEditCondition,
}: VisibleSearchInputEditorProps) {
	const hintSuppliesCaption = (candidate: VisibleSearchInputDef) => {
		const hintKey = `${searchInputRequestKey(candidate)}.hint`;
		return (
			siblings.some((input) => searchInputRequestKey(input) === hintKey) ||
			groups.some((group) => group.savedGroupKey === hintKey)
		);
	};
	const hiddenFieldRefusal = (candidate: VisibleSearchInputDef) =>
		hiddenSearchFieldRefusal(candidate, hintSuppliesCaption(candidate));
	function rebuild(
		row: SimpleSearchInputDef,
		patch: RowPatch,
	): SimpleSearchInputDef;
	function rebuild(
		row: VisibleSearchInputDef,
		patch: RowPatch,
	): VisibleSearchInputDef;
	function rebuild(
		row: VisibleSearchInputDef,
		patch: RowPatch,
	): VisibleSearchInputDef {
		return rebuildRow(row, patch, siblings);
	}
	const [pendingStandardReplacement, setPendingStandardReplacement] =
		useState<PendingStandardReplacement | null>(null);
	const [pendingInputTransition, setPendingInputTransition] =
		useState<PendingInputTransition | null>(null);
	const [pendingCustomConversion, setPendingCustomConversion] =
		useState<SimpleSearchInputDef | null>(null);
	/* A choice widget chosen for a field that has no choice list yet. The type
	 * picker shows it while the table is being chosen; the field itself does
	 * not change until the source is complete. */
	const [pendingChoiceType, setPendingChoiceType] =
		useState<SelectSearchInputType | null>(null);
	const bindingTriggerRef = useRef<HTMLButtonElement>(null);
	const typeTriggerRef = useRef<HTMLButtonElement>(null);
	const matchTriggerRef = useRef<HTMLButtonElement>(null);
	const projectProse = useProseProjection();
	const usesProjectSearch =
		projectSearchOf(useModule(moduleUuid)) !== undefined;
	const parentKey = parentPathSearchRequestKey(value);
	const parentCandidate =
		value.kind === "simple"
			? parentPathSearchRequestKey({ ...value, matching: "project-space" })
			: undefined;
	const transitionFocusRef = useRef<TransitionFocus>("type");
	const resolved: ResolvedRow = useMemo(() => {
		const rows = resolveRows(
			siblings,
			caseTypes,
			currentCaseType,
			projectProse,
		);
		return (
			rows[index] ?? {
				nameState: { kind: "ok" } as const,
				labelEmpty: value.label === "",
				propertyState: { kind: "ok" } as const,
				typeCouplingErrors: [] as readonly string[],
			}
		);
	}, [siblings, index, caseTypes, currentCaseType, projectProse, value.label]);

	// Every named row is in scope: the edited row included. A custom
	// condition is keyed to its OWN input via the when-input-present
	// envelope `seedCustomCondition` produces, so the row must resolve
	// its own `input(name)`. `slotContext` applies the actual slot's
	// answer availability to this shared editor vocabulary.
	const knownInputs = useMemo(() => searchInputDecls(siblings), [siblings]);
	const buildExpressionContext = useExpressionSlotContextBuilder();
	const inputSlot = (
		slot:
			| "search_input_default"
			| "search_input_options"
			| "search_input_required_when"
			| "search_input_validation_rule",
	): ExpressionSlotRef | undefined =>
		moduleUuid === undefined
			? undefined
			: {
					entity: "module",
					uuid: moduleUuid,
					slot,
					member: { searchInputUuid: value.uuid },
				};
	const requiredContext = useExpressionSlotContext(
		inputSlot("search_input_required_when"),
		{ entity: "search-input", value },
	);
	const validationContext = useExpressionSlotContext(
		inputSlot("search_input_validation_rule"),
		{ entity: "search-input", value },
	);
	const defaultFits = (candidate: VisibleSearchInputDef): boolean => {
		const expression = searchInputDefault(candidate);
		if (expression === undefined) return true;
		const slot = inputSlot("search_input_default");
		if (slot === undefined) return false;
		const context = buildExpressionContext(slot, {
			entity: "search-input",
			value: candidate,
		});
		return (
			context !== undefined && expressionEditVerdict(expression, context).ok
		);
	};

	// ── Common-slot mutators ──

	/* A rename the gate would refuse is held with its reason instead of
	 * bouncing off the gate: a name outside the Search field name grammar
	 * (`searchInputNameRefusal`, the schema's own sentence), or a name that
	 * would stop a multiple-choice field sending all its values. */
	const [nameRefusal, setNameRefusal] = useState<string | null>(null);
	const setName = (name: string) => {
		// An empty name is the row's own empty state, which the row says below.
		const grammarRefusal =
			name.length === 0 ? undefined : searchInputNameRefusal(name);
		if (grammarRefusal !== undefined) {
			setNameRefusal(grammarRefusal);
			return;
		}
		if (value.kind === "simple" && takesMultipleSearchChoices(value.type)) {
			const refusal = multiSelectSearchInputRefusal({ ...value, name });
			if (refusal !== undefined) {
				setNameRefusal(refusal);
				return;
			}
		}
		// A hidden text field searches the property of its own name.
		const hiddenRefusal =
			value.hidden === true
				? hiddenFieldRefusal(rebuild(value, { name }))
				: undefined;
		if (hiddenRefusal !== undefined) {
			setNameRefusal(hiddenRefusal);
			return;
		}
		setNameRefusal(null);
		onChange(rebuild(value, { name }));
	};
	/* The reason a multiple-choice widget is withheld from this row, if any:
	 * the same verdict the commit gate applies. */
	const multiSelectRefusal =
		value.kind === "simple" && !takesMultipleSearchChoices(value.type)
			? multiSelectSearchInputRefusal(value)
			: undefined;
	/* The field types a platform the app runs on can't show, each with that
	 * platform's picker line; a stored choice shows as it is. */
	const platforms = useDeclaredPlatforms();
	const platformRefusals = useMemo(() => {
		const refusals: Partial<Record<SearchInputType, string>> = {};
		for (const [type, feature] of [
			["date", "search-field-single-date"],
			["multi-select", "search-field-multiple-choice"],
		] as const) {
			const refusal = platformRefusal(feature, platforms);
			if (refusal !== undefined && value.type !== type)
				refusals[type] = platformPickerLine(refusal);
		}
		return refusals;
	}, [platforms, value.type]);
	const setLabel = (label: string) => onChange(rebuild(value, { label }));
	const requestInputTransition = (
		next: VisibleSearchInputDef,
		focus: TransitionFocus,
		targetDescription: string,
	) => {
		if (searchInputsMatch(value, next)) return;
		const currentDefault = searchInputDefault(value);
		const nextDefault = searchInputDefault(next);
		const modeChanged =
			value.kind === "simple" &&
			next.kind === "simple" &&
			value.mode !== undefined &&
			!searchModesMatch(value.mode, next.mode);
		const meaningfulDefaultRemoved =
			currentDefault !== undefined &&
			nextDefault === undefined &&
			expressionHasMeaningfulContent(currentDefault);
		const choicesRemoved = "options" in value && !("options" in next);
		const hiddenRemoved = value.hidden === true && next.hidden !== true;
		if (
			!modeChanged &&
			!meaningfulDefaultRemoved &&
			!choicesRemoved &&
			!hiddenRemoved
		) {
			onChange(next);
			return;
		}
		transitionFocusRef.current = focus;

		const consequences: string[] = [];
		if (modeChanged && value.kind === "simple" && next.kind === "simple") {
			consequences.push(
				`“${searchModeDescription(value.mode, value.type)}” will become “${searchModeDescription(next.mode, next.type)}”.`,
			);
		}
		if (meaningfulDefaultRemoved) {
			consequences.push(
				`The starting value will be removed because ${targetDescription} can't use it.`,
			);
		}
		if (choicesRemoved) {
			consequences.push(
				`The choice list will be removed because ${targetDescription} doesn't offer choices.`,
			);
		}
		if (hiddenRemoved) {
			consequences.push(
				"Web Apps will show the field, because a hidden text field can only search the property of its own name exactly.",
			);
		}
		consequences.push("You can undo this change.");
		setPendingInputTransition({
			source: value,
			next,
			focus,
			title: `Change to “${targetDescription}”?`,
			description: consequences.join(" "),
		});
	};

	const applyType = (type: SearchInputType, options?: LookupOptionsSource) => {
		const keepMode =
			value.kind !== "simple" ||
			value.mode === undefined ||
			applicableSearchModes(type).includes(value.mode.kind);
		const currentDefault = searchInputDefault(value);
		const keepDefault =
			currentDefault === undefined ||
			((type === "date-range") === (value.type === "date-range") &&
				defaultFits(
					rebuild(value, {
						type,
						...(options === undefined ? {} : { options }),
					}),
				));
		const next = rebuild(value, {
			type,
			...(options === undefined ? {} : { options }),
			...(keepMode ? {} : { mode: undefined }),
			...(keepDefault ? {} : { default: undefined }),
		});
		requestInputTransition(next, "type", SEARCH_INPUT_TYPE_LABELS[type]);
	};
	const setType = (type: SearchInputType) => {
		if (type === value.type) {
			setPendingChoiceType(null);
			return;
		}
		// A choice widget cannot exist without its table. When the field already
		// offers choices the list carries over; otherwise the change waits for
		// the source editor to complete it.
		if (
			isSelectSearchInputType(type) &&
			(!isSelectSearchInput(value) ||
				(value.options.kind === "restored-case-names" && type !== "select"))
		) {
			setPendingChoiceType(type);
			return;
		}
		setPendingChoiceType(null);
		applyType(type);
	};
	const setDefault = (next: Expression | undefined) =>
		onChange(rebuild(value, { default: next }));
	const setHint = (hint: string) =>
		onChange(rebuild(value, { hint: hint === "" ? undefined : hint }));
	const setRequired = (required: SearchInputRequired | undefined) =>
		onChange(rebuild(value, { required }));
	const setValidation = (validation: SearchInputValidation | undefined) =>
		onChange(rebuild(value, { validation }));
	const setOptions = (options: LookupOptionsSource) =>
		onChange(rebuild(value, { options }));

	// ── Simple-arm mutators ──

	/**
	 * Bind the row to `(property, scope)` in one write. The rest of
	 * the row follows the property: a widget the property can't run
	 * (a calendar over a text property, say) self-corrects to one it
	 * can, an inadmissible match drops back to the type's default,
	 * and the label / name update only while they still read as
	 * derived from the previous property: hand-typed values are the
	 * author's and are never overwritten.
	 */
	const setBinding = (property: string, scope: "self" | "parent") => {
		if (value.kind !== "simple") return;
		const via: RelationPath | undefined =
			scope === "self"
				? undefined
				: classifyVia(value.via) === "parent"
					? value.via
					: ancestorPath(relationStep("parent"));

		const patch: {
			property: string;
			via: RelationPath | undefined;
			type?: SearchInputType;
			mode?: SearchInputMode | undefined;
			default?: Expression | undefined;
			label?: string;
			name?: string;
		} = { property, via };
		let nextType = value.type;

		const destination = resolveDestinationCaseType(
			caseTypes,
			via,
			currentCaseType,
		);
		const propertyDef = (
			caseTypes.find((c) => c.name === destination)?.properties ?? []
		).find((p) => p.name === property);
		if (
			value.label === "" ||
			value.label === labelFromProperty(value.property)
		) {
			patch.label =
				propertyDef !== undefined
					? propertyDisplayLabel(propertyDef, projectProse)
					: labelFromProperty(property);
		}
		const oldBase = xmlNameFromProperty(value.property);
		const nameDerived =
			value.name === "" ||
			value.name === oldBase ||
			new RegExp(`^${oldBase}_\\d+$`).test(value.name);
		if (nameDerived) {
			patch.name = uniqueInputName(
				xmlNameFromProperty(property),
				siblings.filter((s) => s.uuid !== value.uuid),
			);
		}

		// The project space matches a field it still fits whatever the
		// property's type, so the widget and the match stay as they are.
		const keepsProjectSpaceMatching =
			value.matching === "project-space" &&
			projectSpaceMatchingFits({
				name: patch.name ?? value.name,
				property,
				via,
				type: value.type,
				mode: value.mode,
			});
		if (propertyDef !== undefined && !keepsProjectSpaceMatching) {
			const dataType = effectiveDataType(propertyDef);
			// A multiple-choice field also has to keep riding the bare prompt
			// (this case, a name equal to the property); a binding that breaks
			// that falls back to the property's natural widget, and the
			// transition names the choice list it drops.
			const typeAllowed =
				(SEARCH_INPUT_TYPE_PROPERTY_TYPES[value.type]?.includes(dataType) ??
					true) &&
				(!takesMultipleSearchChoices(value.type) ||
					multiSelectSearchInputRefusal({
						name: patch.name ?? value.name,
						property,
						via,
					}) === undefined);
			nextType = typeAllowed ? value.type : widgetTypeForProperty(propertyDef);
			if (nextType !== value.type) patch.type = nextType;
			const modeAllowed =
				value.mode === undefined ||
				(applicableSearchModes(nextType).includes(value.mode.kind) &&
					(SEARCH_MODE_PROPERTY_TYPES[value.mode.kind]?.includes(dataType) ??
						true));
			if (!modeAllowed) {
				const fuzzyAdmitted =
					SEARCH_MODE_PROPERTY_TYPES.fuzzy?.includes(dataType) ?? true;
				patch.mode =
					nextType === "text" && fuzzyAdmitted ? buildMode("fuzzy") : undefined;
			}
		}
		const currentDefault = searchInputDefault(value);
		if (currentDefault !== undefined && !defaultFits(rebuild(value, patch))) {
			patch.default = undefined;
		}

		const bound = rebuild(value, patch);
		// A hidden text field that no longer searches the property of its own
		// name can't stay hidden: the transition says Web Apps will show it.
		const next =
			bound.hidden === true && hiddenFieldRefusal(bound) !== undefined
				? rebuild(bound, { hidden: undefined })
				: bound;
		const targetLabel =
			propertyDef === undefined
				? propertyFallbackDisplayLabel(property)
				: propertyDisplayLabel(propertyDef, projectProse);
		requestInputTransition(next, "binding", targetLabel);
	};

	/** Store the picked match. The type's own default stores as an
	 *  absent slot so the saved doc stays minimal; everything else
	 *  stores explicitly. */
	const setModeKind = (kind: SearchInputMode["kind"]) => {
		if (value.kind !== "simple") return;
		// Between dates consumes the date-range widget's paired answer. Keep
		// that coupling structural: choosing the match behavior changes the
		// widget in the same row replacement instead of saving a date+range
		// combination that Preview and CommCare interpret differently.
		if (kind === "range" && value.type !== "date-range") {
			const next = rebuild(value, {
				type: "date-range",
				mode: undefined,
				default: undefined,
			});
			requestInputTransition(next, "match", SEARCH_MODE_LABELS.range);
			return;
		}
		const mode =
			kind === DEFAULT_SEARCH_MODE_KIND[value.type]
				? undefined
				: buildMode(kind);
		onChange(rebuild(value, { mode }));
	};

	// ── Match-picker arm conversion ──
	//
	// "Custom condition" replaces the row with the advanced arm,
	// seeding `property = typed value` (the behavior the row already
	// had) so the author edits forward rather than starting blank.
	// The `via` slot drops: the condition AST encodes relation walks
	// inside its own structure when needed.
	//
	// Picking a standard match from the custom state converts back,
	// recovering the property when the condition is still anchored on
	// a self property (the round-trip shape the seed produces).

	const applyCustomConversion = (source: SimpleSearchInputDef) => {
		if (!searchInputsMatch(source, value)) return;
		const options = isSelectSearchInput(source) ? source.options : undefined;
		onChange(
			advancedSearchInputDef(
				source.uuid,
				source.name,
				source.label,
				source.type,
				seedCustomCondition(source, currentCaseType),
				{
					...visibleSlotsOf(source),
					default: searchInputDefault(source),
					...(options === undefined ? {} : { options }),
				},
			),
		);
		onEditCondition("match");
	};

	const toCustomCondition = () => {
		if (value.kind === "parameter") return;
		if (value.kind === "advanced") {
			onEditCondition("match");
			return;
		}
		if (!canSeedCustomConditionFaithfully(value)) {
			setPendingCustomConversion(value);
			return;
		}
		applyCustomConversion(value);
	};

	const buildStandardReplacement = (
		kind: SearchInputMode["kind"],
	): PendingStandardReplacement | null => {
		if (value.kind !== "advanced") return null;
		// Land a WORKING row, same bar as the add seed: an unbound
		// row matches nothing at runtime. Recover the condition's
		// anchor property when it has the round-trip shape; otherwise
		// seed the way a fresh field would.
		const ct = caseTypes.find((c) => c.name === currentCaseType);
		const properties = ct?.properties ?? [];
		const used = new Set(
			siblings.flatMap((s) =>
				s.kind === "simple" && s.uuid !== value.uuid ? [s.property] : [],
			),
		);
		const recovered = recoverAnchoredProperty(value.predicate);
		const propertyDef =
			(recovered !== undefined
				? properties.find((p) => p.name === recovered)
				: undefined) ?? pickSeedProperty(ct, used);
		if (propertyDef === undefined) return null;
		const dataType = effectiveDataType(propertyDef);
		const currentOptions = isSelectSearchInput(value)
			? value.options
			: undefined;
		// A choice list survives the conversion while the recovered property can
		// still hold a chosen token; otherwise the widget follows the property.
		const keepChoices =
			currentOptions !== undefined &&
			isSelectSearchInputType(value.type) &&
			(SEARCH_INPUT_TYPE_PROPERTY_TYPES[value.type]?.includes(dataType) ??
				true);
		const inferredType = keepChoices
			? value.type
			: widgetTypeForProperty(propertyDef);
		const type =
			kind === "range" &&
			(dataType === undefined || dataType === "date" || dataType === "datetime")
				? "date-range"
				: inferredType;
		const kindAdmitted =
			applicableSearchModes(type).includes(kind) &&
			(dataType === undefined ||
				(SEARCH_MODE_PROPERTY_TYPES[kind]?.includes(dataType) ?? true));
		const mode = !kindAdmitted
			? undefined
			: kind === DEFAULT_SEARCH_MODE_KIND[type]
				? undefined
				: buildMode(kind);
		const currentDefault = searchInputDefault(value);
		const visible = visibleSlotsOf(value);
		const withDefault =
			type === "date-range"
				? simpleSearchInputDef(
						value.uuid,
						value.name,
						value.label,
						type,
						propertyDef.name,
						{
							...visible,
							default: value.type === "date-range" ? currentDefault : undefined,
							mode: { kind: "range" },
						},
					)
				: isSelectSearchInputType(type) && currentOptions !== undefined
					? simpleSearchInputDef(
							value.uuid,
							value.name,
							value.label,
							type,
							propertyDef.name,
							{
								...visible,
								options: currentOptions,
								default: currentDefault,
							},
						)
					: simpleSearchInputDef(
							value.uuid,
							value.name,
							value.label,
							type,
							propertyDef.name,
							{
								...visible,
								default: currentDefault,
								...(mode !== undefined && mode.kind !== "range"
									? { mode }
									: {}),
							},
						);
		const keepDefault = defaultFits(withDefault);
		const { row: next, removed: searchForBlankRemoved } =
			withSearchForBlankItCanCarry(
				keepDefault
					? withDefault
					: rebuild(withDefault, { default: undefined }),
				siblings,
			);
		const resultingMode = effectiveModeKind(next);
		const targetPropertyLabel = propertyDisplayLabel(propertyDef, projectProse);
		return {
			source: value,
			next,
			resultingMode,
			...(resultingMode === kind
				? {}
				: {
						modeAdjustment: `“${SEARCH_MODE_LABELS[kind]}” can't search ${targetPropertyLabel}, so the replacement will use “${SEARCH_MODE_LABELS[resultingMode]}”.`,
					}),
			meaningfulDefaultRemoved:
				!keepDefault &&
				currentDefault !== undefined &&
				expressionHasMeaningfulContent(currentDefault),
			searchForBlankRemoved,
		};
	};

	const requestStandardMode = (kind: SearchInputMode["kind"]) => {
		const pending = buildStandardReplacement(kind);
		if (pending !== null) setPendingStandardReplacement(pending);
	};

	const emptyValidityIndex = useMemo(() => buildValidityIndex([]), []);

	/* The bound property's effective data type: the Field type and
	 * Match pickers use it to disable choices the validator would
	 * reject (fuzzy on a number, say) instead of letting the author
	 * pick into an error. */
	const propertyDataType = useMemo<CasePropertyDataType | undefined>(() => {
		if (value.kind !== "simple") return undefined;
		const def = resolveProperty(caseTypes, value, currentCaseType);
		return def === undefined ? undefined : effectiveDataType(def);
	}, [value, caseTypes, currentCaseType]);

	const duplicateOf =
		resolved.nameState.kind === "duplicate"
			? siblings[resolved.nameState.firstIndex]
			: undefined;

	return (
		<EditorVocabularyProvider
			caseTypes={caseTypes}
			currentCaseType={currentCaseType}
			knownInputs={knownInputs}
			userProperties={userProperties}
			validityIndex={emptyValidityIndex}
		>
			<div className="space-y-5">
				{moduleUuid && <ControlWording owner={value.uuid} />}
				<FieldRow label="Label" hint="Shown above the field">
					<BlurCommitTextInput
						value={value.label}
						onCommit={setLabel}
						ariaLabel={`Search field ${index + 1} label`}
					/>
					{resolved.labelEmpty && <InlineError errors={["Enter a label"]} />}
				</FieldRow>

				{/* A field Web Apps hides shows no hint, requirement or check
				    (`hiddenSearchFieldRefusal`): each is offered on a hidden
				    field only while it is still there to remove. */}
				{(value.hidden !== true || value.hint !== undefined) && (
					<FieldRow
						label="Hint"
						hint="A short line under the label, if it helps"
					>
						<BlurCommitTextInput
							value={value.hint ?? ""}
							onCommit={setHint}
							placeholder="Optional"
							ariaLabel={`Search field ${index + 1} hint`}
						/>
					</FieldRow>
				)}

				{(value.type === "text" ||
					value.type === "select" ||
					value.type === "multi-select") && (
					<AddressFillSetting
						hidden={value.hidden}
						inputs={siblings}
						receiver={value.addressReceiver}
						review={addressRemovalReview}
						onChange={(addressReceiver) => {
							const { row: next, searchForBlankRemoved } = withAddressReceiver(
								value,
								addressReceiver,
								siblings,
							);
							if (!searchForBlankRemoved) {
								onChange(next);
								return;
							}
							// A picker's box ticks a hidden choice field's search for
							// blank (`hiddenSearchFieldSendsBlank`), which this field's
							// search can't carry: name the change first.
							const reason =
								value.kind === "simple" || value.kind === "parameter"
									? searchFieldBlankRefusal(
											{ ...value, addressReceiver },
											siblings,
										)
									: undefined;
							transitionFocusRef.current = "address";
							setPendingInputTransition({
								source: value,
								next,
								blankPickers: hiddenSearchFieldBlankPickers(next, siblings),
								focus: "address",
								title: "Fill this field from the address?",
								description: [
									"Also find blank will be turned off. In Web Apps, the address picker's own Also find blank box ticks it on this hidden choice field once its choices refresh.",
									...(reason === undefined ? [] : [reason]),
									"You can undo this change.",
								].join(" "),
							});
						}}
					/>
				)}
				{value.kind === "simple" && (
					<FieldRow label="Case information">
						<BindingPicker
							row={value}
							caseTypes={caseTypes}
							currentCaseType={currentCaseType}
							onPick={setBinding}
							rowIndex={index}
							triggerRef={bindingTriggerRef}
						/>
						<InlineError errors={propertyErrors(resolved.propertyState)} />
					</FieldRow>
				)}

				<FieldRow
					label="Field type"
					hint={
						pendingChoiceType !== null
							? "Choose the table the choices come from to finish this change"
							: value.type === "text"
								? freeTextQuoteMarksHint(platforms)
								: value.type === "date-range" &&
										value.kind === "parameter" &&
										!usesProjectSearch &&
										value.sendAnswer &&
										value.name.includes("/")
									? "CommCare checks the date on the result case using this whole field name."
									: undefined
					}
				>
					<TypePicker
						value={pendingChoiceType ?? value.type}
						onChange={setType}
						candidateRefusal={(type) =>
							type === value.type
								? undefined
								: searchFieldCandidateRefusal(
										typeCandidate(value, type),
										propertyDataType,
										hintSuppliesCaption(value),
									)
						}
						multiSelectRefusal={multiSelectRefusal}
						platformRefusals={platformRefusals}
						rowIndex={index}
						triggerRef={typeTriggerRef}
					/>
				</FieldRow>

				{pendingChoiceType !== null ? (
					<FieldRow label="Choices">
						<SearchChoiceSourceEditor
							slot={inputSlot("search_input_options")}
							candidateForSource={(options) =>
								rebuild(value, { type: pendingChoiceType, options })
							}
							value={undefined}
							caseTypes={caseTypes}
							userProperties={userProperties}
							rowIndex={index}
							onCommit={(options) => {
								setPendingChoiceType(null);
								applyType(pendingChoiceType, options);
							}}
							onCancel={() => setPendingChoiceType(null)}
						/>
					</FieldRow>
				) : isSelectSearchInputType(value.type) ? (
					<FieldRow
						label="Choices"
						hint={
							value.kind === "parameter"
								? "Search can use the selected values as answers"
								: takesMultipleSearchChoices(value.type)
									? "People tick any that apply, and a case matches when it holds one of them"
									: "People pick one, and a case matches when it holds that value"
						}
					>
						{"options" in value &&
						value.options.kind === "restored-case-names" ? (
							<p className="text-sm text-muted-foreground">
								{value.options.status === "closed" ? "Closed" : "Open"}{" "}
								{value.options.caseType} records on the worker’s device
							</p>
						) : isSelectSearchInput(value) && value.options.kind === "query" ? (
							<SearchChoiceQueryEditor
								moduleUuid={moduleUuid}
								value={value}
								source={value.options}
								onChange={(options) => onChange(rebuild(value, { options }))}
							/>
						) : (
							<>
								<SearchChoiceSourceEditor
									slot={inputSlot("search_input_options")}
									candidateForSource={(options) => rebuild(value, { options })}
									value={searchInputOptions(value)}
									caseTypes={caseTypes}
									userProperties={userProperties}
									rowIndex={index}
									onCommit={setOptions}
								/>
								{isSelectSearchInput(value) &&
								value.options.kind === "lookup" &&
								moduleUuid !== undefined ? (
									<UseCalculatedSearchChoices
										source={value.options}
										onChange={(options) =>
											onChange(rebuild(value, { options }))
										}
									/>
								) : null}
							</>
						)}
					</FieldRow>
				) : null}

				{value.kind === "parameter" ? (
					<ToggleRow
						label="Send this answer"
						description="Search receives the answer under this field’s name. With this off, other named values can still use the answer."
						checked={value.sendAnswer}
						onChange={(sendAnswer) => onChange({ ...value, sendAnswer })}
					/>
				) : (
					<FieldRow
						label="How it matches"
						hint={
							value.kind === "advanced"
								? "The condition below decides which cases match"
								: SEARCH_MODE_DESCRIPTIONS[effectiveModeKind(value)]
						}
					>
						<MatchPicker
							value={value}
							candidateRefusal={(kind) =>
								value.kind === "simple"
									? searchFieldCandidateRefusal(
											modeCandidate(value, kind),
											propertyDataType,
											hintSuppliesCaption(value),
										)
									: undefined
							}
							customRefusal={
								value.kind === "simple" && value.hidden === true
									? hiddenFieldRefusal({
											...value,
											kind: "advanced",
											predicate: { kind: "match-all" },
										})
									: undefined
							}
							invalid={resolved.typeCouplingErrors.length > 0}
							rowIndex={index}
							triggerRef={matchTriggerRef}
							onPickMode={
								value.kind === "simple" ? setModeKind : requestStandardMode
							}
							onPickCustom={toCustomCondition}
						/>
					</FieldRow>
				)}

				{/* Match directly by the field’s property key or a typed parent path. */}
				{value.kind === "simple" &&
					projectSpaceMatchingFits(value) &&
					(effectiveModeKind(value) === "exact" ||
						value.type === "date-range") && (
						<ToggleRow
							label="Use project space matching"
							description={
								parentCandidate === undefined
									? "Send the answer to the project space using this field’s name."
									: `Match the answer using the linked case property ${parentCandidate}.`
							}
							checked={value.matching === "project-space"}
							onChange={(enabled) =>
								onChange(
									rebuild(value, {
										matching: enabled ? "project-space" : undefined,
									}),
								)
							}
						/>
					)}

				<ToggleRow
					label="Hidden in Web Apps"
					description="Web Apps searches with the starting value without showing the field. Android still shows it, where people can change it."
					checked={value.hidden === true}
					onChange={(enabled) =>
						onChange(
							rebuild(value, {
								hidden: enabled ? true : undefined,
							}),
						)
					}
					disabledReason={
						value.hidden === true ? undefined : hiddenFieldRefusal(value)
					}
				/>

				{(value.allowBlank === true ||
					(value.kind === "simple" &&
						value.hidden !== true &&
						searchForBlankRefusal(value, siblings) === undefined)) && (
					<ToggleRow
						label="Also find blank"
						description="In Web Apps, people can include cases where this is blank."
						checked={value.allowBlank === true}
						onChange={(enabled) =>
							onChange(
								rebuild(value, {
									allowBlank: enabled ? true : undefined,
								}),
							)
						}
					/>
				)}

				{value.kind === "advanced" && (
					<FieldRow
						label="Custom condition"
						hint="Use what the person enters to decide which cases match"
					>
						<div className="rounded-xl border border-white/[0.07] bg-nova-deep/30 p-3">
							<p className="text-[13px] leading-relaxed text-nova-text-secondary">
								{summarizeFilter(value.predicate, {
									caseTypes,
									currentCaseType,
									knownInputs,
									projectProse,
								}) ?? "Every case matches"}
							</p>
							<Button
								data-condition-origin
								type="button"
								variant="outline"
								onClick={() => onEditCondition("match")}
								className="mt-3 w-full"
							>
								Edit condition
							</Button>
						</div>
					</FieldRow>
				)}

				<InlineError errors={resolved.typeCouplingErrors} />

				<DefaultValueSlot
					slot={inputSlot("search_input_default")}
					candidate={value}
					value={searchInputDefault(value)}
					inputType={value.type}
					caseTypes={caseTypes}
					currentCaseType={currentCaseType}
					userProperties={userProperties}
					rowIndex={index}
					onChange={setDefault}
				/>

				{(value.hidden !== true || value.required !== undefined) && (
					<RequiredSlot
						expressionContext={requiredContext}
						value={value.required}
						rowIndex={index}
						summaryContext={{
							caseTypes,
							currentCaseType,
							knownInputs,
							projectProse,
						}}
						onChange={setRequired}
						onEditCondition={() => onEditCondition("required")}
					/>
				)}

				{(value.hidden !== true || value.validation !== undefined) && (
					<CheckSlot
						expressionContext={validationContext}
						value={value.validation}
						rowIndex={index}
						summaryContext={{
							caseTypes,
							currentCaseType,
							knownInputs,
							projectProse,
						}}
						onChange={setValidation}
						onEditRule={() => onEditCondition("validation")}
					/>
				)}

				<SearchInputPlatformNotes
					moduleUuid={moduleUuid}
					inputUuid={value.uuid}
				/>

				<AdvancedInputSettings active={resolved.nameState.kind !== "ok"}>
					<FieldRow
						label={
							parentKey === undefined
								? "Name used in other conditions"
								: "Field name"
						}
						hint={
							parentKey === undefined
								? "A unique name for this search answer"
								: "Changing this name keeps the parent property the field searches."
						}
					>
						<BlurCommitTextInput
							value={value.name}
							onCommit={setName}
							ariaLabel={
								parentKey === undefined
									? `Search field ${index + 1} name used in other conditions`
									: `Search field ${index + 1} name`
							}
						/>
						{nameRefusal !== null && <InlineError errors={[nameRefusal]} />}
						{resolved.nameState.kind === "empty" && (
							<InlineError errors={["Enter a name used in other conditions"]} />
						)}
						{duplicateOf !== undefined && (
							<InlineError
								errors={[
									`That name is already used by “${duplicateOf.label || duplicateOf.name}”. Choose another name`,
								]}
							/>
						)}
					</FieldRow>
				</AdvancedInputSettings>
			</div>
			<AlertDialog
				open={pendingStandardReplacement !== null}
				onOpenChange={(open) => {
					if (open) return;
					setPendingStandardReplacement(null);
				}}
			>
				<AlertDialogContent finalFocus={matchTriggerRef} className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle className="font-display tracking-tighter">
							{pendingStandardReplacement === null
								? "Replace the custom condition?"
								: `Replace the custom condition with “${SEARCH_MODE_LABELS[pendingStandardReplacement.resultingMode]}”?`}
						</AlertDialogTitle>
						<AlertDialogDescription className="text-left">
							{standardReplacementConsequence(pendingStandardReplacement)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								const pending = pendingStandardReplacement;
								setPendingStandardReplacement(null);
								if (
									pending !== null &&
									searchInputsMatch(pending.source, value)
								) {
									onChange(pending.next);
								}
							}}
						>
							Replace
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<AlertDialog
				open={pendingCustomConversion !== null}
				onOpenChange={(open) => {
					if (open) return;
					setPendingCustomConversion(null);
				}}
			>
				<AlertDialogContent finalFocus={matchTriggerRef} className="text-left">
					<AlertDialogHeader>
						<AlertDialogTitle>
							{pendingCustomConversion === null
								? "Use a custom condition?"
								: `Replace ${customConversionModeLabel(pendingCustomConversion)} with a custom condition?`}
						</AlertDialogTitle>
						<AlertDialogDescription className="text-left">
							{customConversionConsequence(pendingCustomConversion)}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								const pending = pendingCustomConversion;
								setPendingCustomConversion(null);
								if (pending !== null) applyCustomConversion(pending);
							}}
						>
							Replace
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
			<AlertDialog
				open={pendingInputTransition !== null}
				onOpenChange={(open) => {
					if (open) return;
					setPendingInputTransition(null);
				}}
			>
				<AlertDialogContent
					finalFocus={
						transitionFocusRef.current === "binding"
							? bindingTriggerRef
							: transitionFocusRef.current === "match"
								? matchTriggerRef
								: transitionFocusRef.current === "address"
									? undefined
									: typeTriggerRef
					}
					className="text-left"
				>
					<AlertDialogHeader>
						<AlertDialogTitle>{pendingInputTransition?.title}</AlertDialogTitle>
						<AlertDialogDescription className="text-left">
							{pendingInputTransition?.description}
						</AlertDialogDescription>
					</AlertDialogHeader>
					<AlertDialogFooter>
						<AlertDialogCancel>Cancel</AlertDialogCancel>
						<AlertDialogAction
							variant="destructive"
							onClick={() => {
								const pending = pendingInputTransition;
								setPendingInputTransition(null);
								if (!pending || !searchInputsMatch(pending.source, value))
									return;
								// Linking a receiver can turn off its own blank option only
								// while the same pickers still supply their blank checkbox.
								if (pending.blankPickers) {
									const current = hiddenSearchFieldBlankPickers(
										pending.next,
										siblings,
									);
									if (
										current.length !== pending.blankPickers.length ||
										pending.blankPickers.some(
											(picker, index) =>
												!searchInputsMatch(picker, current[index]),
										)
									)
										return;
								}
								onChange(pending.next);
							}}
						>
							Change
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</EditorVocabularyProvider>
	);
}

function AdvancedInputSettings({
	active,
	children,
}: {
	readonly active: boolean;
	readonly children: React.ReactNode;
}) {
	const [opened, setOpened] = useState(false);
	const open = opened || active;
	return (
		<section className="border-t border-white/[0.06] pt-1">
			<Collapsible
				open={open}
				onOpenChange={(nextOpen) => {
					if (!active) setOpened(nextOpen);
				}}
			>
				<CollapsibleTrigger
					render={<button type="button" className={DISCLOSURE_ROW_CLS} />}
				>
					<Icon
						icon={tablerChevronRight}
						width="13"
						height="13"
						className="shrink-0 text-nova-text-muted transition-transform group-data-[panel-open]:rotate-90"
					/>
					<span className="text-[14px] font-medium text-nova-text-secondary transition-colors group-hover:text-nova-text">
						More settings
					</span>
					{active && (
						<span className="ml-auto text-[12px] text-nova-rose">
							Needs attention
						</span>
					)}
				</CollapsibleTrigger>
				<CollapsibleContent className="pb-1 pt-2">
					{children}
				</CollapsibleContent>
			</Collapsible>
		</section>
	);
}

// ── Required + check slots ────────────────────────────────────────
//
// Both evaluate on the Search screen itself, where every sibling answer is
// readable, and both are enforced by Web Apps only: Android never checks a
// prompt before it searches. The rail holds the choice and the message; a
// condition or rule opens in the center canvas like the custom match does.

type RequiredChoice = "optional" | "always" | "conditional";

function requiredChoiceOf(
	required: SearchInputRequired | undefined,
): RequiredChoice {
	if (required === undefined) return "optional";
	return required.when === undefined ? "always" : "conditional";
}

const REQUIRED_CHOICE_LABELS: Record<RequiredChoice, string> = {
	optional: "Optional",
	always: "Always required",
	conditional: "Required under a condition",
};

const REQUIRED_CHOICE_DESCRIPTIONS: Record<RequiredChoice, string> = {
	optional: "People can search without answering",
	always: "People must answer before they search",
	conditional: "Required only while a condition holds",
};

const REQUIRED_CHOICES: readonly RequiredChoice[] = [
	"optional",
	"always",
	"conditional",
];

interface RequiredSlotProps {
	readonly expressionContext: ExpressionContext | undefined;
	readonly value: SearchInputRequired | undefined;
	readonly rowIndex: number;
	readonly summaryContext: PredicateSummaryContext;
	readonly onChange: (next: SearchInputRequired | undefined) => void;
	readonly onEditCondition: () => void;
}

/** What leaving a message blank shows, under a language other than the
 *  source: that language takes the source's message (the Builder clears its
 *  own translation), not CommCare's or Nova's standard sentence. Undefined
 *  under the source, whose own line says what a blank shows. */
function useBlankMessageLine(): string | undefined {
	const sourceLanguage = useSourceLanguageBehindLens();
	if (sourceLanguage === undefined) return undefined;
	const source = languageDisplayLabel(sourceLanguage);
	return source === undefined
		? "Leave it blank to show the source language's message"
		: `Leave it blank to show the ${source} message`;
}

function RequiredSlot({
	expressionContext,
	value,
	rowIndex,
	summaryContext,
	onChange,
	onEditCondition,
}: RequiredSlotProps) {
	const blankMessageLine = useBlankMessageLine();
	const choice = requiredChoiceOf(value);
	const pick = (next: RequiredChoice) => {
		if (next === choice) return;
		switch (next) {
			case "optional":
				onChange(undefined);
				return;
			case "always":
				onChange(messageOf(value));
				return;
			case "conditional": {
				if (expressionContext === undefined) return;
				const when = firstComparisonDefault(
					summaryContextToEditContext(summaryContext, expressionContext),
				);
				onChange({ ...messageOf(value), when });
				onEditCondition();
				return;
			}
		}
	};
	return (
		<FieldRow label="Required">
			<DropdownMenu>
				<DropdownMenuTrigger
					render={<Button type="button" variant="outline" />}
					aria-label={`Search field ${rowIndex + 1} required: ${REQUIRED_CHOICE_LABELS[choice]}`}
					className={PICKER_TRIGGER_CLS}
				>
					<span className="flex-1 min-w-0 text-left">
						<span className="block text-nova-text">
							{REQUIRED_CHOICE_LABELS[choice]}
						</span>
						<span className="block break-words text-[13px] text-nova-text-muted">
							{REQUIRED_CHOICE_DESCRIPTIONS[choice]}
						</span>
					</span>
					<Icon
						icon={tablerChevronDown}
						width="15"
						height="15"
						className="shrink-0 text-nova-text-muted transition-transform group-data-[popup-open]:rotate-180"
					/>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" preferredMinWidth="17rem">
					<DropdownMenuRadioGroup
						value={choice}
						onValueChange={(next) => pick(next as RequiredChoice)}
					>
						{REQUIRED_CHOICES.map((candidate) => {
							const isActive = candidate === choice;
							return (
								<DropdownMenuRadioItem
									key={candidate}
									value={candidate}
									className={
										isActive ? "text-nova-violet-bright bg-nova-violet/10" : ""
									}
								>
									<span className="flex-1 text-left">
										<div>{REQUIRED_CHOICE_LABELS[candidate]}</div>
										<div
											className={`text-[13px] leading-relaxed ${
												isActive
													? "text-nova-violet-bright"
													: "text-nova-text-muted"
											}`}
										>
											{REQUIRED_CHOICE_DESCRIPTIONS[candidate]}
										</div>
									</span>
								</DropdownMenuRadioItem>
							);
						})}
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>

			{value !== undefined && (
				<div className="space-y-3 rounded-xl border border-white/[0.06] bg-nova-deep/30 p-3">
					{value.when !== undefined && (
						<div>
							<p className="text-[13px] leading-relaxed text-nova-text-secondary">
								{summarizeFilter(value.when, summaryContext) ??
									"Always, until the condition is edited"}
							</p>
							<Button
								data-condition-origin
								type="button"
								variant="outline"
								onClick={onEditCondition}
								className="mt-3 w-full"
							>
								Edit condition
							</Button>
						</div>
					)}
					{value.noMessage === true ? (
						<div className="flex flex-col gap-2">
							<div className="text-[13px] font-medium leading-5 text-nova-text-secondary">
								Message when unanswered
							</div>
							<p className="text-[13px] leading-relaxed text-nova-text-muted">
								No message. In Web Apps the search waits until this field is
								answered, and the field shows as needing attention without
								saying why.
							</p>
							<Button
								type="button"
								variant="outline"
								onClick={() =>
									onChange(value.when === undefined ? {} : { when: value.when })
								}
								className="w-full"
								aria-label={`Show a message for search field ${rowIndex + 1} when it's unanswered`}
							>
								Show a message
							</Button>
						</div>
					) : (
						<div className="flex flex-col gap-2">
							<div className="text-[13px] font-medium leading-5 text-nova-text-secondary">
								Message when unanswered
							</div>
							<BlurCommitTextInput
								value={value.message ?? ""}
								onCommit={(message) =>
									onChange({
										...(value.when === undefined ? {} : { when: value.when }),
										...(message === "" ? {} : { message }),
									})
								}
								placeholder={SEARCH_INPUT_REQUIRED_DEFAULT_MESSAGE}
								ariaLabel={`Search field ${rowIndex + 1} required message`}
							/>
							<p className="text-[13px] leading-relaxed text-nova-text-muted">
								{blankMessageLine ??
									"Leave it blank to use the standard message"}
							</p>
						</div>
					)}
				</div>
			)}
		</FieldRow>
	);
}

/** A requirement's message settings, carried across a change of when it applies. */
function messageOf(
	required: SearchInputRequired | undefined,
): SearchInputRequired {
	if (required?.noMessage === true) return { noMessage: true };
	return required?.message === undefined ? {} : { message: required.message };
}

interface CheckSlotProps {
	readonly expressionContext: ExpressionContext | undefined;
	readonly value: SearchInputValidation | undefined;
	readonly rowIndex: number;
	readonly summaryContext: PredicateSummaryContext;
	readonly onChange: (next: SearchInputValidation | undefined) => void;
	readonly onEditRule: () => void;
}

function CheckSlot({
	expressionContext,
	value,
	rowIndex,
	summaryContext,
	onChange,
	onEditRule,
}: CheckSlotProps) {
	const blankMessageLine = useBlankMessageLine();
	return (
		<FieldRow
			label="Check on the answer"
			hint={
				value === undefined
					? "One rule an answer must pass before the search runs"
					: "Checked once an answer is given"
			}
		>
			{value === undefined ? (
				<Button
					type="button"
					onClick={() => {
						if (expressionContext === undefined) return;
						onChange({
							rule: firstComparisonDefault(
								summaryContextToEditContext(summaryContext, expressionContext),
							),
							message: SEARCH_INPUT_CHECK_SEED_MESSAGE,
						});
						onEditRule();
					}}
					variant="ghost"
					className="nova-add-slot w-full"
					aria-label={`Add a check for search field ${rowIndex + 1}`}
				>
					<Icon icon={tablerPlus} width="13" height="13" />
					<span>Add check</span>
				</Button>
			) : (
				<div className="space-y-3 rounded-xl border border-white/[0.06] bg-nova-deep/30 p-3">
					<div>
						<p className="text-[13px] leading-relaxed text-nova-text-secondary">
							{summarizeFilter(value.rule, summaryContext) ??
								"Every answer passes, until the rule is edited"}
						</p>
						<Button
							data-condition-origin
							type="button"
							variant="outline"
							onClick={onEditRule}
							className="mt-3 w-full"
						>
							Edit rule
						</Button>
					</div>
					<div className="flex flex-col gap-2">
						<div className="text-[13px] font-medium leading-5 text-nova-text-secondary">
							Message when the check fails
						</div>
						<BlurCommitTextInput
							value={value.message ?? ""}
							onCommit={(message) =>
								onChange({
									rule: value.rule,
									...(message === "" ? {} : { message }),
								})
							}
							placeholder={COMMCARE_SEARCH_INVALID_MESSAGE}
							ariaLabel={`Search field ${rowIndex + 1} check message`}
						/>
						<p className="text-[13px] leading-relaxed text-nova-text-muted">
							{blankMessageLine ??
								"Leave it blank to show CommCare's own message"}
						</p>
					</div>
					<Button
						type="button"
						onClick={() => onChange(undefined)}
						variant="destructive"
						className="w-full px-3 text-[14px]"
						aria-label={`Remove the check for search field ${rowIndex + 1}`}
					>
						Remove check
					</Button>
				</div>
			)}
		</FieldRow>
	);
}

/** The seed context for a Search-screen condition: every named sibling is
 *  readable, and the slot says what else is (`shared/editorAxes.ts`). */
function summaryContextToEditContext(
	context: PredicateSummaryContext,
	expressionContext: ExpressionContext,
): PredicateEditContext {
	return {
		expressionContext,
		...editorAxesOf(expressionContext),
		caseTypes: context.caseTypes ?? [],
		currentCaseType: context.currentCaseType ?? "",
		knownInputs: context.knownInputs ?? [],
	};
}

/** The person-to-person line under a dangling property:
 *  names what's wrong AND what it costs at runtime. */
function propertyErrors(state: PropertyState): readonly string[] {
	switch (state.kind) {
		case "ok":
			return [];
		case "dangling":
			return [
				"That information is no longer available. Choose something else.",
			];
	}
}

// ── Binding picker: property + where it lives, one control ───────

interface BindingPickerProps {
	readonly row: SimpleSearchInputDef;
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly onPick: (property: string, scope: "self" | "parent") => void;
	readonly rowIndex: number;
	readonly triggerRef: RefObject<HTMLButtonElement | null>;
}

/**
 * One picker answers "what does this field search?": the case's own
 * properties, and the parent case's when the case type has a parent.
 * Picking a parent property carries the relation walk implicitly; no
 * separate control, no walk vocabulary.
 *
 * A row whose walk was authored elsewhere with a shape this picker
 * can't express (a child-case walk, a multi-step walk) keeps working:
 * the picker says so in plain words and offers the way back.
 */
function BindingPicker({
	row,
	caseTypes,
	currentCaseType,
	onPick,
	rowIndex,
	triggerRef,
}: BindingPickerProps) {
	const projectProse = useProseProjection();
	const scope = classifyVia(row.via);
	const ct = caseTypes.find((c) => c.name === currentCaseType);
	const parentCt =
		ct?.parent_type !== undefined
			? caseTypes.find((c) => c.name === ct.parent_type)
			: undefined;

	// A case's location is no property HQ's case search holds, so a search
	// field can't offer it (`CASE_LIST_SEARCH_INPUT_DEVICE_ONLY_PROPERTY`).
	const thisCaseProperties = useMemo(
		() =>
			(ct?.properties ?? []).filter(
				(property) =>
					hasAuthoredCasePropertyName(property) &&
					!isDeviceOnlyCaseProperty(property.name),
			),
		[ct],
	);
	const parentCaseProperties = useMemo(
		() =>
			(parentCt?.properties ?? []).filter(
				(property) =>
					hasAuthoredCasePropertyName(property) &&
					!isDeviceOnlyCaseProperty(property.name),
			),
		[parentCt],
	);
	const hasAnyProperties =
		thisCaseProperties.length + parentCaseProperties.length > 0;
	const destinationProperties =
		scope === "parent" ? parentCaseProperties : thisCaseProperties;
	const selectedDef = destinationProperties.find(
		(p) => p.name === row.property,
	);
	const selectedPropertyName = row.property;
	const selectedLabel =
		scope === "custom"
			? propertyFallbackDisplayLabel(row.property)
			: selectedDef === undefined
				? propertyDisplayLabelForName(
						row.property,
						destinationProperties,
						projectProse,
					)
				: propertyDisplayLabel(selectedDef, projectProse);
	const selectedQualifier =
		scope === "custom" || selectedDef === undefined
			? undefined
			: friendlyPropertyDisambiguator(
					selectedDef,
					destinationProperties,
					projectProse,
				);
	const parentDepth =
		row.via?.kind === "ancestor" &&
		row.via.via.every((step) => step.identifier === "parent") &&
		parentPathSearchRequestKey(row) !== undefined
			? row.via.via.length
			: 0;
	const linkedSource =
		parentDepth === 3
			? "Great-grandparent case"
			: parentDepth === 2
				? "Grandparent case"
				: "Linked case";
	const sourceLabel =
		scope === "custom"
			? linkedSource
			: scope === "parent"
				? "Parent case"
				: "This case";
	const choices = useMemo<
		readonly SearchableChoice<{
			readonly property: CaseProperty;
			readonly scope: "self" | "parent";
		}>[]
	>(
		() => [
			...thisCaseProperties.map((property) => ({
				id: `self:${property.name}`,
				label: propertyDisplayLabel(property, projectProse),
				detail: [
					friendlyPropertyDisambiguator(
						property,
						thisCaseProperties,
						projectProse,
					),
					propertyTypeLabel(property),
				]
					.filter((part): part is string => part !== undefined)
					.join(" · "),
				group: "This case",
				icon: tablerDatabase,
				searchText: property.name,
				value: { property, scope: "self" as const },
			})),
			...parentCaseProperties.map((property) => ({
				id: `parent:${property.name}`,
				label: propertyDisplayLabel(property, projectProse),
				detail: [
					friendlyPropertyDisambiguator(
						property,
						parentCaseProperties,
						projectProse,
					),
					propertyTypeLabel(property),
				]
					.filter((part): part is string => part !== undefined)
					.join(" · "),
				group: "Parent case",
				icon: tablerDatabase,
				searchText: property.name,
				value: { property, scope: "parent" as const },
			})),
		],
		[thisCaseProperties, parentCaseProperties, projectProse],
	);
	const selectedId =
		scope === "self" || scope === "parent"
			? `${scope}:${selectedPropertyName}`
			: undefined;

	return (
		<SearchableChoiceCombobox
			choices={choices}
			onChoose={(choice) =>
				onPick(choice.value.property.name, choice.value.scope)
			}
			selectedId={selectedId}
			trigger={
				<Button
					ref={triggerRef}
					type="button"
					variant="outline"
					className={PICKER_TRIGGER_CLS}
				/>
			}
			triggerLabel={`Search field ${rowIndex + 1} information`}
			triggerContent={
				<>
					<Icon
						icon={tablerDatabase}
						width="16"
						height="16"
						className="text-nova-violet-bright shrink-0"
					/>
					<span className="flex-1 min-w-0 text-left">
						<span className="block break-words font-medium text-nova-text">
							{selectedLabel}
						</span>
						<span className="block break-words text-[12px] text-nova-text-muted">
							{[
								sourceLabel,
								selectedQualifier,
								scope === "custom" || selectedDef === undefined
									? undefined
									: propertyTypeLabel(selectedDef),
							]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</span>
				</>
			}
			heading="Choose information"
			description="Choose what this field searches"
			searchLabel="Search information"
			searchPlaceholder="Search information"
			emptyTitle={
				hasAnyProperties ? "No matching information" : "No case information yet"
			}
			emptyDescription={
				hasAnyProperties
					? "Try a different search"
					: "Add case information before choosing what this field searches"
			}
			contentClassName="max-h-[min(20rem,var(--available-height))]"
		/>
	);
}

function searchInputsMatch(
	left: SearchInputDef,
	right: SearchInputDef,
): boolean {
	if (left === right) return true;
	return JSON.stringify(left) === JSON.stringify(right);
}

function searchModesMatch(
	left: SearchInputMode | undefined,
	right: SearchInputMode | undefined,
): boolean {
	if (left === right) return true;
	return JSON.stringify(left) === JSON.stringify(right);
}

function expressionHasMeaningfulContent(value: Expression): boolean {
	if (value.kind !== "term") return true;
	switch (value.term.kind) {
		case "literal":
			return typeof value.term.value === "string"
				? value.term.value.length > 0
				: true;
		case "prop":
			return value.term.property.length > 0 || value.term.via !== undefined;
		case "form-case":
		case "field":
			return true;
		case "input":
			return true;
		case "session-context":
			return true;
		case "session-user":
			return value.term.field.length > 0;
		case "session-user-property":
			return true;
		case "fixed-location":
		case "owner-location-at-level":
			return true;
		default:
			return true;
	}
}

function searchModeDescription(
	mode: SearchInputMode | undefined,
	type: SearchInputType,
): string {
	const kind = mode?.kind ?? DEFAULT_SEARCH_MODE_KIND[type];
	return SEARCH_MODE_LABELS[kind];
}

function customConversionModeLabel(row: SimpleSearchInputDef | null): string {
	if (row === null) return "saved match";
	return `“${searchModeDescription(row.mode, row.type)}”`;
}

function standardReplacementConsequence(
	pending: PendingStandardReplacement | null,
): string {
	if (pending === null) {
		return "The custom condition will be removed. You can undo this change.";
	}
	const match = SEARCH_MODE_LABELS[pending.resultingMode];
	const modeAdjustment = pending.modeAdjustment ?? "";
	const defaultConsequence = pending.meaningfulDefaultRemoved
		? ` The starting value will also be removed because ${SEARCH_INPUT_TYPE_LABELS[pending.next.type]} can't use it.`
		: "";
	const blankConsequence = pending.searchForBlankRemoved
		? " Also find blank will be turned off because this match can't search for blank."
		: "";
	return `${modeAdjustment}${modeAdjustment === "" ? "" : " "}Some parts of the custom condition don't fit “${match}” and will be removed.${defaultConsequence}${blankConsequence} You can undo this change.`;
}

function customConversionConsequence(row: SimpleSearchInputDef | null): string {
	if (row === null) {
		return "This replaces the saved match. You can undo this change.";
	}
	if (effectiveModeKind(row) === "range") {
		return "The new condition will start with “Exact value” because it can't keep both dates in the range. You can edit it next. You can undo this change.";
	}
	return `The new condition will start with “Exact value” because it can't keep the full list from ${customConversionModeLabel(row)}. You can edit it next. You can undo this change.`;
}

// ── Row rebuild helper ────────────────────────────────────────────
//
// Single shape every per-slot mutator routes through. The simple +
// advanced arms have different per-arm slots; the helper preserves
// the row's existing arm and threads the patch through the matching
// builder so the output shape stays in lockstep with the schema.

interface RowPatch {
	readonly name?: string;
	readonly label?: string;
	readonly type?: SearchInputType;
	readonly property?: string;
	readonly via?: RelationPath | undefined;
	readonly mode?: SearchInputMode | undefined;
	readonly matching?: "project-space" | undefined;
	readonly default?: Expression | undefined;
	readonly hint?: string | undefined;
	readonly required?: SearchInputRequired | undefined;
	readonly validation?: SearchInputValidation | undefined;
	readonly options?: OrdinarySearchInputOptions;
	readonly allowBlank?: true | undefined;
	readonly hidden?: true | undefined;
}

/** The slots every visible prompt carries beside its widget. */
function visibleSlotsOf(value: VisibleSearchInputDef): {
	readonly hint?: string;
	readonly required?: SearchInputRequired;
	readonly validation?: SearchInputValidation;
} {
	return {
		...(value.hint === undefined ? {} : { hint: value.hint }),
		...(value.required === undefined ? {} : { required: value.required }),
		...(value.validation === undefined ? {} : { validation: value.validation }),
		...(value.allowBlank === true && { allowBlank: true as const }),
		...(value.hidden === true && { hidden: true as const }),
	};
}

/** `value` with `patch` applied. `inputs` is the menu's Search field list,
 *  which says whether an address picker's box ticks a hidden field's
 *  (`hiddenSearchFieldSendsBlank`). */
function rebuildRow(
	value: SimpleSearchInputDef,
	patch: RowPatch,
	inputs: readonly SearchInputDef[],
): SimpleSearchInputDef;
function rebuildRow(
	value: VisibleSearchInputDef,
	patch: RowPatch,
	inputs: readonly SearchInputDef[],
): VisibleSearchInputDef;
function rebuildRow(
	value: VisibleSearchInputDef,
	patch: RowPatch,
	inputs: readonly SearchInputDef[],
): VisibleSearchInputDef {
	const type = patch.type ?? value.type;
	const name = patch.name ?? value.name;
	const label = patch.label ?? value.label;
	const hint = "hint" in patch ? patch.hint : value.hint;
	const required = "required" in patch ? patch.required : value.required;
	const validation =
		"validation" in patch ? patch.validation : value.validation;
	const allowBlank =
		"allowBlank" in patch ? patch.allowBlank : value.allowBlank;
	const hidden = "hidden" in patch ? patch.hidden : value.hidden;
	const addressReceiver =
		type === "text" || type === "select" || type === "multi-select"
			? value.addressReceiver
			: undefined;
	const visible = {
		...(addressReceiver === undefined ? {} : { addressReceiver }),
		...(hint === undefined ? {} : { hint }),
		...(required === undefined ? {} : { required }),
		...(validation === undefined ? {} : { validation }),
		...(allowBlank === true && { allowBlank }),
		...(hidden === true && { hidden }),
	};
	const dflt = "default" in patch ? patch.default : searchInputDefault(value);

	// A choice widget's list rides along whenever the target is still a choice
	// widget; every other widget drops it. The type picker stages a choice
	// widget until a list exists, so a select without options never reaches here.
	const options = isSelectSearchInputType(type)
		? (patch.options ??
			(isSelectSearchInput(value) ? value.options : undefined))
		: undefined;
	if (isSelectSearchInputType(type) && options === undefined) {
		throw new Error(
			"A choice search field cannot be rebuilt without its lookup source.",
		);
	}
	if (value.kind === "parameter") {
		const common = {
			uuid: value.uuid,
			kind: "parameter" as const,
			name,
			label,
			sendAnswer: value.sendAnswer,
			...visible,
		};
		if (isSelectSearchInputType(type)) {
			if (options === undefined)
				throw new Error("A Search choice field needs a source.");
			return { ...common, type, options, ...(dflt && { default: dflt }) };
		}
		return { ...common, type, ...(dflt && { default: dflt }) };
	}
	if (value.kind === "simple") {
		const property = patch.property ?? value.property;
		const via = "via" in patch ? patch.via : value.via;
		const mode = "mode" in patch ? patch.mode : value.mode;
		const matching = "matching" in patch ? patch.matching : value.matching;
		const native =
			matching &&
			projectSpaceMatchingFits({
				name,
				property,
				via,
				type,
				mode: type === "date-range" ? { kind: "range" } : mode,
			})
				? { matching }
				: {};
		// A change that leaves the field no way to search for blank (a linked
		// case, another name, a matching option) turns the search for blank off
		// in the same edit, so the edit never makes the field refused.
		if (
			visible.allowBlank === true &&
			searchForBlankRefusal(
				{
					name,
					property,
					via,
					type,
					mode: type === "date-range" ? { kind: "range" } : mode,
					...native,
					...(hidden === true && { hidden }),
					...(addressReceiver !== undefined && { addressReceiver }),
				},
				inputs,
			) !== undefined
		)
			delete (visible as { allowBlank?: true }).allowBlank;
		if (type === "date-range") {
			return simpleSearchInputDef(value.uuid, name, label, type, property, {
				...visible,
				...native,
				default: dflt,
				via,
				mode: { kind: "range" },
			});
		}
		if (isSelectSearchInputType(type) && options !== undefined) {
			return simpleSearchInputDef(value.uuid, name, label, type, property, {
				...visible,
				...native,
				via,
				options,
				default: dflt,
			});
		}
		return simpleSearchInputDef(value.uuid, name, label, type, property, {
			...visible,
			...native,
			via,
			...(mode !== undefined && mode.kind !== "range" ? { mode } : {}),
			default: dflt,
		});
	}
	if (type === "date-range") {
		return advancedSearchInputDef(
			value.uuid,
			name,
			label,
			type,
			value.predicate,
			{ ...visible, default: dflt },
		);
	}
	return advancedSearchInputDef(
		value.uuid,
		name,
		label,
		type,
		value.predicate,
		{
			...visible,
			default: dflt,
			...(options === undefined ? {} : { options }),
		},
	);
}

const SEARCH_CHOICE_QUERY_PARTS = {
	rows: ["search_choice_rows", "Choice rows"],
	rowLabel: ["search_choice_label", "Choice label"],
	rowValue: ["search_choice_value", "Saved value"],
	rowSort: ["search_choice_sort", "Sort value (optional)"],
} as const;

type SearchChoiceQueryEditorProps = {
	moduleUuid: Uuid | undefined;
	value: VisibleSearchInputDef;
	source: QueriedSearchInputOptions;
	onChange: (source: QueriedSearchInputOptions) => CommitOutcome | undefined;
};

function UseCalculatedSearchChoices({
	source,
	onChange,
}: {
	source: SearchInputLookupOptions;
	onChange: (source: QueriedSearchInputOptions) => CommitOutcome | undefined;
}) {
	const canEdit = useCanEdit();
	const [failure, setFailure] = useState<string>();
	if (!canEdit) return null;
	return (
		<>
			<Button
				type="button"
				variant="ghost"
				onClick={() => {
					const { tableId, filter, labelColumnId, valueColumnId } = source;
					const outcome = onChange({
						kind: "query",
						tableId,
						rows: {
							kind: "table-rows",
							tableId,
							where: filter === undefined ? [] : [filter],
						},
						rowLabel: term(tableColumn(tableId, labelColumnId)),
						rowValue: term(tableColumn(tableId, valueColumnId)),
						rowSort: term(
							tableColumn(tableId, searchInputLookupSortColumnId(source)),
						),
					});
					setFailure(outcome?.ok === false ? outcome.messages[0] : undefined);
				}}
			>
				Calculate choices
			</Button>
			{failure && <p role="alert">{failure}</p>}
		</>
	);
}

function SearchChoiceQueryEditor(props: SearchChoiceQueryEditorProps) {
	const tableId = useId();
	const catalog = useBuilderLookupCatalog();
	const platforms = useDeclaredPlatforms();
	const canEdit = useCanEdit();
	const [failure, setFailure] = useState<readonly string[]>([]);
	const tables = catalog.kind === "ready" ? catalog.definitions : [];
	const source = props.source;
	const change = (next: QueriedSearchInputOptions) => {
		const result = props.onChange(next);
		setFailure(result?.ok === false ? result.messages : []);
	};
	return (
		<div className="space-y-3">
			<div>
				<Label htmlFor={tableId}>Table selected in CommCare HQ</Label>
				<Select
					value={source.tableId}
					disabled={!canEdit || catalog.kind !== "ready"}
					onValueChange={(selected) => {
						const table = tables.find(({ id }) => id === selected);
						if (table && table.id !== source.tableId)
							change({ ...source, tableId: table.id });
					}}
				>
					<SelectTrigger id={tableId} wrapValue className="mt-1 w-full">
						<SelectValue>
							{(selected) =>
								tables.find(({ id }) => id === selected)?.name ??
								(catalog.kind === "loading"
									? "Loading Project data tables"
									: "Table unavailable")
							}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{tables.map((table) => (
							<LookupChoiceNameOption
								key={table.id}
								value={table.id}
								name={table.tag}
								label={table.name}
								part="tag"
								slot="search_input_options"
								platforms={platforms}
							/>
						))}
					</SelectContent>
				</Select>
			</div>
			{source.labelAsTranslationId && (
				<div className="space-y-2">
					<p className="text-sm text-muted-foreground">
						This field uses translation keys. Web Apps shows its choice labels
						as blank.
					</p>
					{canEdit && (
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								const { labelAsTranslationId: _marker, ...plain } = source;
								change(plain);
							}}
						>
							Use choice labels as text
						</Button>
					)}
				</div>
			)}
			<InlineError errors={failure} />
			{(
				Object.keys(
					SEARCH_CHOICE_QUERY_PARTS,
				) as (keyof typeof SEARCH_CHOICE_QUERY_PARTS)[]
			).map((part) => (
				<SearchChoiceQueryExpression key={part} {...props} part={part} />
			))}
		</div>
	);
}

function SearchChoiceQueryExpression({
	moduleUuid,
	value,
	source,
	onChange,
	part,
}: SearchChoiceQueryEditorProps & {
	part: keyof typeof SEARCH_CHOICE_QUERY_PARTS;
}) {
	const canEdit = useCanEdit();
	const [name, label] = SEARCH_CHOICE_QUERY_PARTS[part];
	const slot =
		moduleUuid === undefined
			? undefined
			: ({
					entity: "module",
					uuid: moduleUuid,
					slot: name,
					member: { searchInputUuid: value.uuid },
				} as const);
	const candidate = { entity: "search-input", value } as const;
	const projection = useExpressionProjection(source[part], slot, candidate);
	const parse = useParseFormExpression(slot, candidate);
	const context = useExpressionEditorContext(slot, candidate);
	return (
		<div>
			<span>{label}</span>
			<XPathField
				value={projection.text}
				getEditorContext={context}
				onSave={
					canEdit && slot !== undefined
						? (text) => {
								if (part === "rowSort" && !text.trim()) {
									const { rowSort: _sort, ...rest } = source;
									return onChange(rest);
								}
								return onChange({ ...source, [part]: parse(text) });
							}
						: undefined
				}
			/>
		</div>
	);
}

// ── Field-type picker ─────────────────────────────────────────────

interface TypePickerProps {
	readonly value: SearchInputType;
	readonly onChange: (next: SearchInputType) => void;
	/** Why the gate would refuse the row a field type makes
	 *  (`searchFieldCandidateRefusal`): the type over the bound property,
	 *  or a hidden field it can't keep hidden. */
	readonly candidateRefusal: (type: SearchInputType) => string | undefined;
	/** Why a multiple-choice widget is withheld from this row, when it is:
	 *  the commit gate's own reason, shown on the disabled item. */
	readonly multiSelectRefusal?: string;
	/** The field types a platform the app runs on can't show, each with that
	 *  platform's picker line; it comes before any other reason. */
	readonly platformRefusals: Partial<Record<SearchInputType, string>>;
	readonly rowIndex: number;
	readonly triggerRef: RefObject<HTMLButtonElement | null>;
}

function TypePicker({
	value,
	onChange,
	candidateRefusal,
	multiSelectRefusal,
	platformRefusals,
	rowIndex,
	triggerRef,
}: TypePickerProps) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				ref={triggerRef}
				render={<Button type="button" variant="outline" />}
				aria-label={`Search field ${rowIndex + 1} type: ${SEARCH_INPUT_TYPE_LABELS[value]}`}
				className={PICKER_TRIGGER_CLS}
			>
				<Icon
					icon={SEARCH_INPUT_TYPE_ICONS[value]}
					width="16"
					height="16"
					className="text-nova-violet-bright shrink-0"
				/>
				<span className="flex-1 min-w-0 text-left">
					<span className="block text-nova-text">
						{SEARCH_INPUT_TYPE_LABELS[value]}
					</span>
					<span className="block break-words text-[13px] text-nova-text-muted">
						{SEARCH_INPUT_TYPE_DESCRIPTIONS[value]}
					</span>
				</span>
				<Icon
					icon={tablerChevronDown}
					width="15"
					height="15"
					className="shrink-0 text-nova-text-muted transition-transform group-data-[popup-open]:rotate-180"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" preferredMinWidth="16rem">
				<DropdownMenuRadioGroup
					value={value}
					onValueChange={(next) => onChange(next as SearchInputType)}
				>
					{SEARCH_INPUT_TYPES.map((t) => {
						const isActive = t === value;
						// Property-level gate: a field the bound property's
						// data type can't run (a calendar over a text
						// property, say) is disabled with the reason rather
						// than selectable into a validation error.
						const refusal =
							platformRefusals[t] ??
							(takesMultipleSearchChoices(t)
								? multiSelectRefusal
								: undefined) ??
							candidateRefusal(t);
						const admitted = refusal === undefined;
						return (
							<DropdownMenuRadioItem
								key={t}
								value={t}
								disabled={!admitted}
								className={
									isActive ? "text-nova-violet-bright bg-nova-violet/10" : ""
								}
							>
								<Icon
									icon={SEARCH_INPUT_TYPE_ICONS[t]}
									width="15"
									height="15"
									className={
										isActive
											? "text-nova-violet-bright"
											: "text-nova-text-muted"
									}
								/>
								<span className="flex-1 text-left">
									<div>{SEARCH_INPUT_TYPE_LABELS[t]}</div>
									<div
										className={`text-[13px] leading-relaxed ${
											isActive
												? "text-nova-violet-bright"
												: "text-nova-text-muted"
										}`}
									>
										{refusal ?? SEARCH_INPUT_TYPE_DESCRIPTIONS[t]}
									</div>
								</span>
							</DropdownMenuRadioItem>
						);
					})}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

// ── Match picker: standard modes + the custom arm, one menu ──────

interface MatchPickerProps {
	readonly value: VisibleSearchInputDef;
	/** Why the gate would refuse the row a standard match makes
	 *  (`searchFieldCandidateRefusal`); a custom condition's row gates
	 *  nothing here, as the validator skips it. */
	readonly candidateRefusal: (
		kind: SearchInputMode["kind"],
	) => string | undefined;
	/** Why the row can't become a custom condition: a hidden text field
	 *  only searches the property of its own name. */
	readonly customRefusal?: string;
	readonly invalid: boolean;
	readonly rowIndex: number;
	readonly triggerRef: RefObject<HTMLButtonElement | null>;
	readonly onPickMode: (kind: SearchInputMode["kind"]) => void;
	readonly onPickCustom: () => void;
}

function MatchPicker({
	value,
	candidateRefusal,
	customRefusal,
	invalid,
	rowIndex,
	triggerRef,
	onPickMode,
	onPickCustom,
}: MatchPickerProps) {
	const isCustom = value.kind === "advanced";
	const applicable = applicableSearchModes(value.type);
	const choices =
		value.type === "date" ? ([...applicable, "range"] as const) : applicable;
	const effectiveKind =
		value.kind === "simple" ? effectiveModeKind(value) : null;
	const triggerLabel = isCustom
		? "Custom condition"
		: SEARCH_MODE_LABELS[effectiveKind ?? "exact"];

	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				ref={triggerRef}
				render={<Button type="button" variant="outline" />}
				aria-label={`Search field ${rowIndex + 1} match: ${triggerLabel}`}
				className={`${PICKER_TRIGGER_CLS} ${
					invalid ? "border-nova-rose/40 hover:border-nova-rose/60" : ""
				}`}
			>
				<span className="flex-1 min-w-0 text-left flex items-center gap-2">
					<span className={invalid ? "text-nova-rose" : "text-nova-text"}>
						{triggerLabel}
					</span>
					{invalid && (
						<Icon
							icon={tablerExclamationCircle}
							width="14"
							height="14"
							className="text-nova-rose"
							aria-hidden="true"
						/>
					)}
				</span>
				<Icon
					icon={tablerChevronDown}
					width="15"
					height="15"
					className="shrink-0 text-nova-text-muted transition-transform group-data-[popup-open]:rotate-180"
				/>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start" preferredMinWidth="17rem">
				<DropdownMenuRadioGroup
					value={isCustom ? "custom" : (effectiveKind ?? "exact")}
					onValueChange={(next) => {
						if (next === "custom") onPickCustom();
						else onPickMode(next as SearchInputMode["kind"]);
					}}
				>
					{choices.map((kind) => {
						const isActive = !isCustom && effectiveKind === kind;
						// Property-level gate: picking a match the bound
						// property's data type can't run would only land the
						// row in a validation error, so the item is disabled
						// and says why instead.
						const refusal = candidateRefusal(kind);
						const admitted = refusal === undefined;
						return (
							<DropdownMenuRadioItem
								key={kind}
								value={kind}
								disabled={!admitted}
								className={
									isActive ? "text-nova-violet-bright bg-nova-violet/10" : ""
								}
							>
								<span className="flex-1 text-left">
									<div>{SEARCH_MODE_LABELS[kind]}</div>
									<div
										className={`text-[13px] leading-relaxed ${
											isActive
												? "text-nova-violet-bright"
												: "text-nova-text-muted"
										}`}
									>
										{refusal ?? SEARCH_MODE_DESCRIPTIONS[kind]}
									</div>
								</span>
							</DropdownMenuRadioItem>
						);
					})}
					<DropdownMenuSeparator />
					<DropdownMenuRadioItem
						value="custom"
						disabled={customRefusal !== undefined}
						className={
							isCustom ? "text-nova-violet-bright bg-nova-violet/10" : ""
						}
					>
						<Icon
							icon={tablerWand}
							width="15"
							height="15"
							className={
								isCustom ? "text-nova-violet-bright" : "text-nova-text-muted"
							}
						/>
						<span className="flex-1 text-left">
							<div>Custom condition</div>
							<div
								className={`text-[13px] leading-relaxed ${
									isCustom ? "text-nova-violet-bright" : "text-nova-text-muted"
								}`}
							>
								{customRefusal ??
									"Combine case information to decide what matches"}
							</div>
						</span>
					</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

// ── Default-value slot ────────────────────────────────────────────

interface DefaultValueSlotProps {
	readonly slot: ExpressionSlotRef | undefined;
	readonly candidate: SearchInputDef;
	readonly value: Expression | undefined;
	readonly inputType: SearchInputType;
	readonly caseTypes: readonly CaseType[];
	readonly currentCaseType: string;
	readonly userProperties: readonly UserProperty[];
	readonly rowIndex: number;
	readonly onChange: (next: Expression | undefined) => void;
}

function DefaultValueSlot({
	slot,
	candidate,
	value,
	inputType,
	caseTypes,
	currentCaseType,
	userProperties,
	rowIndex,
	onChange,
}: DefaultValueSlotProps) {
	const constraint = constraintForDefault(inputType);
	const inactive =
		value !== undefined && candidate.startingValueInactive === true;
	const inactiveHint =
		"The connected project space keeps this value saved and leaves the field empty when Search opens.";
	const [editingDates, setEditingDates] = useState(false);
	const [editingCalculation, setEditingCalculation] = useState(false);
	const fixed =
		inputType === "date-range" ? fixedSearchRangeDates(value) : undefined;
	if (
		inputType === "date-range" &&
		(editingDates || (!editingCalculation && (value === undefined || fixed)))
	) {
		return (
			<FieldRow
				label="Starting dates"
				hint={
					inactive
						? inactiveHint
						: "People can change these dates before searching"
				}
			>
				{editingDates ? (
					<SearchRangeStartingDates
						initial={fixed}
						onChange={onChange}
						onClose={() => setEditingDates(false)}
					/>
				) : (
					<div className="space-y-2">
						{fixed && (
							<p>
								{fixed.from} to {fixed.to}
							</p>
						)}
						<Button
							type="button"
							variant="outline"
							onClick={() => setEditingDates(true)}
						>
							{fixed ? "Change dates" : "Choose dates"}
						</Button>
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								setEditingCalculation(true);
								if (!value) onChange(seedDefaultExpression(inputType));
							}}
						>
							Use a calculation
						</Button>
						{value && (
							<Button
								type="button"
								variant="ghost"
								onClick={() => {
									setEditingCalculation(false);
									onChange(undefined);
								}}
							>
								Remove starting dates
							</Button>
						)}
					</div>
				)}
			</FieldRow>
		);
	}
	return (
		<FieldRow
			label="Starting value"
			hint={
				inactive
					? inactiveHint
					: candidate.kind === "address"
						? "Web Apps can read this value when Search opens. The address box opens empty."
						: "Pre-fills the field, and people can change it before searching"
			}
		>
			{value === undefined ? (
				<Button
					type="button"
					onClick={() => onChange(seedDefaultExpression(inputType))}
					variant="ghost"
					className="nova-add-slot w-full"
					aria-label={`Add a starting value for search field ${rowIndex + 1}`}
				>
					<Icon icon={tablerPlus} width="13" height="13" />
					<span>Add starting value</span>
				</Button>
			) : (
				<div className="space-y-3 rounded-xl border border-white/[0.06] bg-nova-deep/30 p-3">
					{inputType === "date-range" && (
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								setEditingCalculation(false);
								setEditingDates(true);
							}}
						>
							Choose dates
						</Button>
					)}
					{/* Forbids input refs: the default fills the field before
				    the search screen opens. See NO_SEARCH_INPUTS. */}
					{slot === undefined ? (
						<p role="status">This value's owner is no longer available.</p>
					) : (
						<ExpressionSlotEditor
							slot={slot}
							candidate={{ entity: "search-input", value: candidate }}
							value={value}
							onChange={onChange}
							caseTypes={caseTypes}
							currentCaseType={currentCaseType}
							knownInputs={NO_SEARCH_INPUTS}
							userProperties={userProperties}
							constraint={constraint}
						/>
					)}
					<Button
						type="button"
						onClick={() => {
							setEditingCalculation(false);
							onChange(undefined);
						}}
						variant="destructive"
						className="w-full px-3 text-[14px]"
						aria-label={`Remove the starting value for search field ${rowIndex + 1}`}
					>
						Remove starting value
					</Button>
				</div>
			)}
		</FieldRow>
	);
}
