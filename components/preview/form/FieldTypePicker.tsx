"use client";
import { Menu } from "@base-ui/react/menu";
import { Icon, type IconifyIcon } from "@iconify/react/offline";
import tablerCalendar from "@iconify-icons/tabler/calendar";
import tablerChevronRight from "@iconify-icons/tabler/chevron-right";
import tablerCircleDot from "@iconify-icons/tabler/circle-dot";
import tablerClipboardCheck from "@iconify-icons/tabler/clipboard-check";
import tablerFolder from "@iconify-icons/tabler/folder";
import tablerForms from "@iconify-icons/tabler/forms";
import tablerPhone from "@iconify-icons/tabler/phone";
import tablerPhoto from "@iconify-icons/tabler/photo";
import { Fragment, useCallback, useContext, useEffect } from "react";
import { useScrollIntoView } from "@/components/builder/contexts/ScrollRegistryContext";
import { announceDatetimeAsTwoQuestions } from "@/components/builder/shared/datetimeSplitNotice";
import {
	formSectionsOf,
	landingFieldListOf,
} from "@/lib/doc/formSectionVerdicts";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import {
	useCanAskConnectRecipient,
	useConnectRoles,
} from "@/lib/doc/hooks/useConnectRoles";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { BlueprintDocContext } from "@/lib/doc/provider";
import type { Uuid } from "@/lib/doc/types";
import { type FieldKind, fieldKinds, fieldRegistry } from "@/lib/domain";
import {
	type ConnectActivity,
	connectActivityRole,
} from "@/lib/domain/fields/connectActivity";
import {
	featureForFieldKind,
	platformPickerLine,
	platformRefusal,
} from "@/lib/domain/platforms";
import { useSelect } from "@/lib/routing/hooks";
import { useMarkNewField } from "@/lib/session/hooks";
import {
	FLOATING_LAYER_CLS,
	MENU_ITEM_CLS,
	MENU_ITEM_DISABLED_CLS,
	MENU_POPUP_CLS,
	MENU_POSITIONER_CLS,
	MENU_SUBMENU_POSITIONER_CLS,
} from "@/lib/styles";
import {
	NEW_FIELD_BUILDERS,
	newConnectActivity,
	newPageRepeat,
	newPhoneNumber,
} from "./newFieldDefaults";
import {
	type SectionGestureItem,
	sectionGestureItems,
} from "./sectionGestureItems";

/* ── Insertion menu organization ────────────────────────────────────────
 * Menu-layout-only concern: which kinds group into submenus, which kinds
 * render as direct level-1 items. The picker is the single consumer:
 * co-located rather than pulled into the domain layer because field
 * grouping is a UI decision, not a data-model invariant.
 *
 * Categories with 2+ types render as submenus; top-level items render as
 * direct `Menu.Item`s (e.g. Hidden: single-purpose types that don't
 * belong in a family).
 *
 * `section` is never a flat kind here: a page's place is PLANNED (it
 * lives only at the root, and once a form has one the whole root is
 * pages), so the Structure submenu offers the page gestures
 * `sectionGestureItems` computes for the gap instead, and the gap at the
 * root of a sectioned form offers pages and enabled Connect activities. */

/** One row of the picker: a kind, or a kind born with a preset of its own
 *  settings. A preset is one stored thing: the Phone number row inserts a
 *  Text question holding `keypad: "numbers"`. */
type FieldPickerItem = {
	readonly kind: Exclude<FieldKind, "case_change">;
	readonly preset?: "phone-number" | ConnectActivity["kind"];
};

/** Each preset's row: its name, icon and the base of its new question's id. */
const PRESET_ROWS = {
	"learning-module": {
		label: "Learning module",
		icon: tablerClipboardCheck,
		idBase: "learning_module",
	},
	assessment: {
		label: "Assessment",
		icon: tablerClipboardCheck,
		idBase: "learning_assessment",
	},
	delivery: {
		label: "Delivery",
		icon: tablerClipboardCheck,
		idBase: "delivery_unit",
	},
	"assigned-task": {
		label: "Assigned task",
		icon: tablerClipboardCheck,
		idBase: "assigned_task",
	},
	"phone-number": {
		label: "Phone number",
		icon: tablerPhone,
		idBase: "phone_number",
	},
} as const satisfies Record<
	NonNullable<FieldPickerItem["preset"]>,
	{ label: string; icon: IconifyIcon; idBase: string }
>;

/** A row's React key. */
function itemKey(item: FieldPickerItem): string {
	return item.preset ?? item.kind;
}

function kindItems(
	kinds: readonly Exclude<FieldKind, "case_change">[],
): readonly FieldPickerItem[] {
	return kinds.map((kind) => ({ kind }));
}

interface InsertionCategory {
	/** Human label shown on the submenu trigger. */
	label: string;
	/** Representative icon for the category trigger row. */
	icon: IconifyIcon;
	/** The rows surfaced inside the submenu. */
	types: readonly FieldPickerItem[];
}

/** The container kinds offered as plain kinds: the boxed ones. A page is
 *  a gesture (`sectionGestureItems`), never a flat kind, so it is the one
 *  container left out. */
const BOXED_CONTAINER_KINDS = fieldKinds.filter(
	(kind): kind is Exclude<FieldKind, "case_change"> =>
		kind !== "case_change" &&
		fieldRegistry[kind].isContainer &&
		kind !== "section",
);

/** Grouped families: each becomes a submenu in the insertion menu. */
const INSERTION_CATEGORIES: readonly InsertionCategory[] = [
	{
		label: "CommCare Connect",
		icon: tablerClipboardCheck,
		types: [
			{ kind: "connect_activity", preset: "learning-module" },
			{ kind: "connect_activity", preset: "assessment" },
			{ kind: "connect_activity", preset: "delivery" },
			{ kind: "connect_activity", preset: "assigned-task" },
		],
	},
	{
		label: "Input",
		icon: tablerForms,
		types: [
			{ kind: "text" },
			{ kind: "text", preset: "phone-number" },
			{ kind: "int" },
			{ kind: "decimal" },
			{ kind: "secret" },
		],
	},
	{
		label: "Date & Time",
		icon: tablerCalendar,
		types: kindItems(["date", "time", "datetime"]),
	},
	{
		label: "Choice",
		icon: tablerCircleDot,
		types: kindItems(["single_select", "multi_select"]),
	},
	{
		// Barcode rides here rather than under Input: it is a scan, not
		// something the worker types. It is not a capture kind, its answer
		// is the scanned text, not an attachment.
		label: "Attachments and scanning",
		icon: tablerPhoto,
		types: kindItems([
			"image",
			"audio",
			"video",
			"file",
			"signature",
			"barcode",
		]),
	},
	{
		label: "Structure",
		icon: tablerFolder,
		types: kindItems(BOXED_CONTAINER_KINDS),
	},
];

/** The Structure submenu's label: the page gestures ride in it. */
const STRUCTURE_LABEL = "Structure";

/** Standalone kinds rendered as level-1 items (no submenu needed). */
const INSERTION_TOP_LEVEL: readonly FieldPickerItem[] = kindItems([
	"geopoint",
	"label",
	"hidden",
]);

/** A fresh `new_<base>` id no field of the app holds yet, the base a kind
 *  or a preset's id base. CommCare requires unique ids across the entire
 *  form, not just siblings, so it scans the full field entity map. */
function uniqueFieldId(
	doc: {
		readonly fields: Readonly<Record<string, { id: string } | undefined>>;
	},
	base: string,
): string {
	const existingIds = new Set<string>();
	for (const f of Object.values(doc.fields)) {
		if (f) existingIds.add(f.id);
	}
	let newId = `new_${base}`;
	if (existingIds.has(newId)) {
		let counter = 2;
		while (existingIds.has(`new_${base}_${counter}`)) counter++;
		newId = `new_${base}_${counter}`;
	}
	return newId;
}

interface FieldTypePickerPopupProps {
	/** Insertion index within the parent's children array. */
	atIndex: number;
	/** UUID of the parent container (form for root-level, group/repeat uuid for nested). */
	parentUuid: Uuid;
	/** Reports which insertion location the menu is open for (null on close).
	 *  Fired from inside `Menu.Popup`, whose mount is exactly the menu's open
	 *  lifetime: the anchor InsertionPoint pins its line while this matches. */
	onActiveTargetChange: (
		target: { atIndex: number; parentUuid: Uuid } | null,
	) => void;
}

/**
 * Popup content for the field insertion menu.
 *
 * Renders the portal, positioner, popup shell, and categorised menu items.
 * Rendered as a child of the shared `Menu.Root` in `FormRenderer`, each
 * `InsertionPoint` sends its context (`atIndex`, `parentUuid`) as payload
 * via detached `Menu.Trigger`s connected through `Menu.createHandle()`.
 * Base UI's `FloatingTreeStore` is initialised by the root `Menu.Root`,
 * allowing submenus to register as tree children and preventing spurious
 * dismiss events during submenu hover transitions.
 *
 * Menu close is handled automatically by `Menu.Item`'s `closeOnClick` default:
 * no explicit close callback is needed.
 */
export function FieldTypePickerPopup({
	atIndex,
	parentUuid,
	onActiveTargetChange,
}: FieldTypePickerPopupProps) {
	const { setPending } = useScrollIntoView();
	const select = useSelect();
	const {
		addField,
		addDeliveryWithRecipient,
		addDatetimeAsTwoQuestions,
		applyFormSectionPlan,
	} = useBlueprintMutations();
	const platforms = useDeclaredPlatforms();
	/* A kind a platform the app runs on can't run stays in the menu, disabled
	 * with that platform's picker line, never hidden. */
	const roles = useConnectRoles();
	const kindRefusal = ({
		kind,
		preset,
	}: FieldPickerItem): string | undefined => {
		if (
			kind === "connect_activity" &&
			preset !== undefined &&
			preset !== "phone-number"
		) {
			const role = connectActivityRole(preset);
			const roleName = role === "learn" ? "Learn" : "Deliver";
			// An app that runs only where Connect doesn't can't turn a role on.
			const onlyOffConnect =
				platforms.length === 1 &&
				platformRefusal("connect-app", platforms) !== undefined;
			if (!roles.includes(role))
				return !onlyOffConnect
					? `You can turn on ${roleName} in App settings to add this activity.`
					: `You can add this activity once the app runs only on Android and ${roleName} is on in App settings.`;
		}
		const feature = featureForFieldKind(kind);
		const refusal =
			feature === undefined ? undefined : platformRefusal(feature, platforms);
		return refusal === undefined ? undefined : platformPickerLine(refusal);
	};
	const markNewField = useMarkNewField();
	const docStore = useContext(BlueprintDocContext);
	const offersRecipientQuestion = useCanAskConnectRecipient(parentUuid);

	/* What THIS gap can do, read once per open (the popup mounts per open).
	 * A sectioned root offers pages and enabled Connect activities; a page offers the kinds plus
	 * a split; a sectionless root offers the kinds plus "Split into
	 * sections". Reading the doc imperatively here matches `handleSelect`. */
	const gestures = docStore
		? sectionGestureItems(docStore.getState().doc, parentUuid, atIndex)
		: undefined;

	const pageGap = gestures?.context === "sectioned-root";
	const categories = pageGap
		? INSERTION_CATEGORIES.filter(
				(category) =>
					roles.length > 0 &&
					category.types.every((item) => item.kind === "connect_activity"),
			)
		: INSERTION_CATEGORIES;

	/** Apply a page gesture and land on the page it produced: the one
	 *  section uuid that did not exist before the plan, else the first. */
	const handleGesture = useCallback(
		(item: SectionGestureItem) => {
			if (!docStore) return;
			const doc = docStore.getState().doc;
			const formUuid =
				doc.forms[parentUuid] !== undefined
					? parentUuid
					: doc.fieldParent[parentUuid];
			const before = new Set(
				formUuid === undefined ? [] : formSectionsOf(doc, formUuid),
			);
			const outcome = applyFormSectionPlan(item.plan(doc));
			if (!outcome.ok) return;
			/* Land on the page the gesture created AT THE GAP. A whole-form
			 * split mints page one too, so the page the user aimed at is
			 * the LAST new uuid (a split's second half, an added page). */
			const minted = (outcome.sectionUuids ?? []).filter(
				(uuid) => !before.has(uuid),
			);
			const landed = minted[minted.length - 1] ?? outcome.sectionUuids?.[0];
			if (landed === undefined) return;
			markNewField(landed);
			setPending(landed, "smooth", false);
			select(landed);
		},
		[
			docStore,
			parentUuid,
			applyFormSectionPlan,
			markNewField,
			setPending,
			select,
		],
	);

	/** Generate a unique ID, create the field, and select it.
	 *  Reads the doc store imperatively at insert time: avoids N
	 *  reactive subscriptions to entity maps that would fire on every
	 *  unrelated field edit. */
	const handleSelect = useCallback(
		(item: FieldPickerItem) => {
			if (!docStore) return;
			const { kind, preset } = item;

			/* Collect all existing field IDs to generate a unique name.
			 * CommCare requires unique IDs across the entire form, not just
			 * siblings, so we scan the full field entity map. */
			const newId = uniqueFieldId(
				docStore.getState().doc,
				preset === undefined ? kind : PRESET_ROWS[preset].idBase,
			);

			// Build the kind's starter field through the typed per-kind builder
			// map: each kind's shape is checked against its own schema, so an
			// invalid default (e.g. a `label` on `hidden`) can't be minted. The
			// label mirrors the kind's human-readable name (e.g. "New Text",
			// "New Single Select") so a freshly-added field is self-describing;
			// kinds with no label slot ignore it.
			/* A repeat born on one screen (a page, or a group that shows its
			 * questions together) must be count-bound, since the device can't
			 * add entries there, so the picker seeds the legal variant
			 * instead of offering a guaranteed refusal. */
			const onOneScreen =
				docStore !== null &&
				landingFieldListOf(docStore.getState().doc, parentUuid) !== undefined;
			const newField =
				preset === "phone-number"
					? newPhoneNumber(newId, "New Phone Number")
					: preset !== undefined
						? newConnectActivity(newId, preset)
						: kind === "repeat" && onOneScreen
							? newPageRepeat(newId, `New ${fieldRegistry.repeat.label}`)
							: NEW_FIELD_BUILDERS[kind](
									newId,
									`New ${fieldRegistry[kind].label}`,
								);

			const outcome =
				preset === "delivery" && offersRecipientQuestion
					? addDeliveryWithRecipient(parentUuid, newId, atIndex)
					: addField(parentUuid, newField, { atIndex });
			/* A rejected insert (the commit gate refused the batch: the
			 * rejection toast already names the findings) must not navigate:
			 * there is no new field to mark, scroll to, or select, and
			 * re-selecting a phantom would kick the user off the field they
			 * had open. */
			if (!outcome.ok) return;

			/* Mark as new field so the UI can apply entry animations, then
			 * select and scroll to the newly-inserted field. */
			markNewField(outcome.uuid);
			setPending(outcome.uuid, "smooth", false);
			select(outcome.uuid);
		},
		[
			parentUuid,
			atIndex,
			addField,
			addDeliveryWithRecipient,
			offersRecipientQuestion,
			markNewField,
			setPending,
			select,
			docStore,
		],
	);

	/** Insert a date and a time as two questions joined in a hidden value,
	 *  and land on the date question. */
	const handleTwoQuestions = useCallback(() => {
		if (!docStore) return;
		const id = uniqueFieldId(docStore.getState().doc, "datetime");
		const outcome = addDatetimeAsTwoQuestions(
			parentUuid,
			{ id, label: `New ${fieldRegistry.datetime.label}` },
			{ atIndex },
		);
		if (!outcome.ok) return;
		markNewField(outcome.dateUuid);
		setPending(outcome.dateUuid, "smooth", false);
		select(outcome.dateUuid);
		announceDatetimeAsTwoQuestions();
	}, [
		docStore,
		parentUuid,
		atIndex,
		addDatetimeAsTwoQuestions,
		markNewField,
		setPending,
		select,
	]);

	return (
		<Menu.Portal>
			<Menu.Positioner
				className={`${FLOATING_LAYER_CLS} ${MENU_POSITIONER_CLS}`}
				sideOffset={8}
				collisionPadding={8}
			>
				<Menu.Popup className={MENU_POPUP_CLS} style={{ minWidth: 192 }}>
					<ActiveTargetReporter
						atIndex={atIndex}
						parentUuid={parentUuid}
						onChange={onActiveTargetChange}
					/>
					{pageGap &&
						gestures.items.map((item) => (
							<GestureMenuItem
								key={item.key}
								item={item}
								onSelect={handleGesture}
							/>
						))}
					{/* ── Category submenus ── */}
					{categories.map((cat) => (
						<Menu.SubmenuRoot key={cat.label}>
							<Menu.SubmenuTrigger className={MENU_ITEM_CLS}>
								<Icon
									icon={cat.icon}
									width="16"
									height="16"
									className="text-nova-text-muted shrink-0"
								/>
								<span className="flex-1 text-left">{cat.label}</span>
								<Icon
									icon={tablerChevronRight}
									width="14"
									height="14"
									className="text-nova-text-muted shrink-0 -mr-0.5"
								/>
							</Menu.SubmenuTrigger>
							<Menu.Portal>
								<Menu.Positioner
									className={`${FLOATING_LAYER_CLS} ${MENU_SUBMENU_POSITIONER_CLS}`}
									sideOffset={4}
								>
									<Menu.Popup className={MENU_POPUP_CLS}>
										{cat.types.map((item) => (
											<Fragment key={itemKey(item)}>
												<TypeMenuItem
													item={item}
													onSelect={handleSelect}
													disabledReason={kindRefusal(item)}
													labelOverride={
														item.preset === "delivery" &&
														offersRecipientQuestion
															? "Delivery with a person or place ID"
															: undefined
													}
												/>
												{/* Where a declared platform can't ask a date and
												 *  time as one question, it is offered as two. */}
												{item.kind === "datetime" &&
													kindRefusal(item) !== undefined && (
														<TwoQuestionsMenuItem
															onSelect={handleTwoQuestions}
														/>
													)}
											</Fragment>
										))}
										{/* The page gestures ride in Structure: a split
										 *  or a new page is structure, not a question. */}
										{cat.label === STRUCTURE_LABEL &&
											gestures !== undefined &&
											gestures.items.length > 0 && (
												<>
													<Menu.Separator className="mx-2 h-px bg-white/[0.06]" />
													{gestures.items.map((item) => (
														<GestureMenuItem
															key={item.key}
															item={item}
															onSelect={handleGesture}
														/>
													))}
												</>
											)}
									</Menu.Popup>
								</Menu.Positioner>
							</Menu.Portal>
						</Menu.SubmenuRoot>
					))}

					{!pageGap && <Menu.Separator className="mx-2 h-px bg-white/[0.06]" />}

					{/* ── Top-level items (no submenu) ── */}
					{!pageGap &&
						INSERTION_TOP_LEVEL.map((item) => (
							<TypeMenuItem
								key={itemKey(item)}
								item={item}
								onSelect={handleSelect}
								disabledReason={kindRefusal(item)}
								labelOverride={
									item.preset === "delivery" && offersRecipientQuestion
										? "Delivery with a person or place ID"
										: undefined
								}
							/>
						))}
				</Menu.Popup>
			</Menu.Positioner>
		</Menu.Portal>
	);
}

/** Reports the menu's open target for the lifetime of `Menu.Popup`'s mount:
 *  Base UI unmounts the popup on close (default `keepMounted: false`), so the
 *  effect's setup/cleanup brackets exactly the open window, independent of
 *  HOW the menu was opened or closed. Renders nothing. */
function ActiveTargetReporter({
	atIndex,
	parentUuid,
	onChange,
}: {
	atIndex: number;
	parentUuid: Uuid;
	onChange: FieldTypePickerPopupProps["onActiveTargetChange"];
}) {
	useEffect(() => {
		onChange({ atIndex, parentUuid });
		return () => onChange(null);
	}, [atIndex, parentUuid, onChange]);
	return null;
}

/* ── A page gesture: split here, or a new page ─────────────────────── */

function GestureMenuItem({
	item,
	onSelect,
}: {
	item: SectionGestureItem;
	onSelect: (item: SectionGestureItem) => void;
}) {
	const disabled = item.disabledReason !== undefined;
	return (
		<Menu.Item
			disabled={disabled}
			onClick={disabled ? undefined : () => onSelect(item)}
			className={disabled ? MENU_ITEM_DISABLED_CLS : MENU_ITEM_CLS}
		>
			<Icon
				icon={fieldRegistry.section.icon}
				width="16"
				height="16"
				className="text-nova-text-muted shrink-0"
			/>
			<span className="flex min-w-0 flex-1 flex-col text-left">
				<span>{item.label}</span>
				{item.disabledReason !== undefined && (
					<span className="text-xs text-nova-text-muted">
						{item.disabledReason}
					</span>
				)}
			</span>
		</Menu.Item>
	);
}

/* ── Reusable menu item for a single picker row ─────────────────────── */

function TypeMenuItem({
	item,
	onSelect,
	disabledReason,
	labelOverride,
}: {
	item: FieldPickerItem;
	onSelect: (item: FieldPickerItem) => void;
	/** Why the kind is withheld, shown on a second line, as a page gesture's. */
	disabledReason?: string;
	labelOverride?: string;
}) {
	const { icon, label } =
		item.preset === undefined
			? fieldRegistry[item.kind]
			: PRESET_ROWS[item.preset];
	const disabled = disabledReason !== undefined;
	return (
		<Menu.Item
			disabled={disabled}
			className={disabled ? MENU_ITEM_DISABLED_CLS : MENU_ITEM_CLS}
			onClick={disabled ? undefined : () => onSelect(item)}
		>
			<Icon
				icon={icon}
				width="16"
				height="16"
				className="text-nova-text-muted shrink-0"
			/>
			<span className="flex min-w-0 flex-1 flex-col text-left">
				<span>{labelOverride ?? label}</span>
				{disabled && (
					<span className="text-xs text-nova-text-muted">{disabledReason}</span>
				)}
			</span>
		</Menu.Item>
	);
}

/* ── A date and a time, as two questions ───────────────────────────── */

function TwoQuestionsMenuItem({ onSelect }: { onSelect: () => void }) {
	return (
		<Menu.Item className={MENU_ITEM_CLS} onClick={onSelect}>
			<Icon
				icon={fieldRegistry.datetime.icon}
				width="16"
				height="16"
				className="text-nova-text-muted shrink-0"
			/>
			<span className="flex min-w-0 flex-1 flex-col text-left">
				<span>Date and time (as two questions)</span>
				<span className="text-xs text-nova-text-muted">
					A date question and a time question, joined in a hidden value
				</span>
			</span>
		</Menu.Item>
	);
}
