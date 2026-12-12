"use client";
import { type Field, isCaptureField } from "@/lib/domain";
import type { QuestionMessage } from "@/lib/preview/displayMessages";
import type { CaptureAnswerCommit } from "@/lib/preview/engine/engineController";
import type { FieldState } from "@/lib/preview/engine/types";
import { usePreviewPlatformRules } from "@/lib/session/hooks";
import { assertNever } from "@/lib/utils/assertNever";
import { AddressEntryField } from "./fields/AddressEntryField";
import { AndroidAppField } from "./fields/AndroidAppField";
import { AttachmentField } from "./fields/attachment/AttachmentField";
import { BarcodeField } from "./fields/BarcodeField";
import { DateField } from "./fields/DateField";
import { GeopointField } from "./fields/geopoint/GeopointField";
import { LabelField } from "./fields/LabelField";
import { NumberField } from "./fields/NumberField";
import { SelectMultiField } from "./fields/SelectMultiField";
import { SelectOneField } from "./fields/SelectOneField";
import { TextField } from "./fields/TextField";

interface FieldRendererProps {
	/** Domain field entity: discriminated union narrowed by `kind` below. */
	field: Field;
	state: FieldState;
	/** ID of the already-rendered visible question label, when present. */
	labelledBy?: string;
	/**
	 * Concrete engine path: carries the repeat index, so a capture
	 * question's replace targets exactly one instance.
	 *
	 * Optional because the EDIT-mode row renderer passes none: edit-mode
	 * rows have no instance dimension, and a capture there renders the
	 * static authoring card rather than a live control. An interactive row
	 * always supplies it, and a capture control with no path treats itself
	 * as not-yet-ready rather than guessing one.
	 */
	path?: string;
	/** App the attachment lane writes to; absent outside a loaded app. */
	appId?: string | undefined;
	/** This form entry's attachment scope (see `EngineController.entryKey`). */
	entryKey?: string | undefined;
	/** Stable capture identity, independent of positional repeat indices. */
	attachmentSlotKey?: string | undefined;
	/** Prompt association for capture accessibility. */
	questionLabelId?: string | undefined;
	questionLabelledBy?: string | undefined;
	questionDescriptionIds?: string | undefined;
	questionLabel?: string | undefined;
	onChange: (value: string, positions?: readonly number[]) => Promise<boolean>;
	onBlur: () => void;
	onChangeAt?: ((path: string, value: string) => void) | undefined;
	onBlurAt?: ((path: string) => void) | undefined;
	onCommitCapture?: CaptureAnswerCommit;
	/** Sends a Web Apps address choice, or its clearing, to the question's channels. */
	onCommitAddress?: (
		value: string,
		message?: QuestionMessage,
	) => Promise<boolean>;
}

/**
 * Interactive-mode field renderer. Dispatches on `kind` to the
 * kind-specific widget.
 *
 * Structural kinds (`group`, `repeat`) and authoring-only kinds
 * (`hidden`) never reach this component: the caller checks for them
 * and renders its own affordance. They appear here as explicit cases
 * returning `null` so the `default` branch stays an exhaustiveness
 * check rather than a silent escape hatch: every `FieldKind` is
 * consciously decided, and a new kind added to `fieldKinds` produces a
 * `tsc` error on the `assertNever` call until it's wired.
 */
export function FieldRenderer({
	field,
	state,
	labelledBy,
	path,
	appId,
	entryKey,
	attachmentSlotKey,
	questionLabelId,
	questionLabelledBy,
	questionDescriptionIds,
	questionLabel,
	onChange,
	onBlur,
	onChangeAt,
	onBlurAt,
	onCommitCapture,
	onCommitAddress,
}: FieldRendererProps) {
	const rules = usePreviewPlatformRules();
	if (rules.androidAppAnswers && "androidApp" in field && field.androidApp) {
		if (path && appId && entryKey)
			return (
				<AndroidAppField
					path={path}
					appId={appId}
					entryKey={entryKey}
					value={state.value}
					label={questionLabel ?? field.id}
				/>
			);
		return (
			<span className="text-sm text-muted-foreground">Open Android app</span>
		);
	}

	// Capture kinds route to the real attachment control. Narrowed through
	// the domain predicate rather than a case list so the two cannot drift:
	// a new capture kind is a capture here the moment it is one there.
	if (isCaptureField(field)) {
		return (
			<AttachmentField
				field={field}
				state={state}
				path={path}
				appId={appId}
				entryKey={entryKey}
				attachmentSlotKey={attachmentSlotKey}
				questionLabelId={questionLabelId}
				questionLabelledBy={questionLabelledBy}
				questionDescriptionIds={questionDescriptionIds}
				questionLabel={questionLabel}
				onChangeAt={onChangeAt}
				onBlurAt={onBlurAt}
				onCommitCapture={onCommitCapture}
			/>
		);
	}
	/* Web Apps builds its address search for a text, password or barcode
	 * question whose appearance asks for it (`entries.js::getEntry`); Android
	 * reads the question as ordinary text. */
	if (
		rules.addressQuestion === "search" &&
		onCommitAddress !== undefined &&
		(field.kind === "text" ||
			field.kind === "secret" ||
			field.kind === "barcode") &&
		field.addressLookup === true
	) {
		return (
			<AddressEntryField
				key={`${entryKey ?? ""}:${path ?? ""}`}
				field={field}
				state={state}
				labelledBy={labelledBy}
				onCommit={onCommitAddress}
				onBlur={onBlur}
			/>
		);
	}
	switch (field.kind) {
		case "text":
		case "secret":
			return (
				<TextField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		case "int":
		case "decimal":
			return (
				<NumberField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		case "date":
		case "time":
		case "datetime":
			return (
				<DateField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		case "single_select":
			return (
				<SelectOneField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		case "multi_select":
			return (
				<SelectMultiField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		case "label":
			return (
				<LabelField
					field={field}
					state={state}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		// Geopoint draws the location question of the platform Preview plays:
		// Web Apps' map and address search, or Android's Record location.
		case "geopoint":
			return (
				<GeopointField
					field={field}
					state={state}
					labelledBy={labelledBy}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		// Barcode is NOT a capture: its answer is the barcode's text, typed
		// on both platforms and scanned on Android, so a form with a required
		// barcode question can be submitted in Preview. The capture kinds are
		// absent from this switch because the narrowing above already took
		// them; TypeScript proves that, so a new capture kind needs no change
		// here at all.
		case "barcode":
			return (
				<BarcodeField
					field={field}
					state={state}
					labelledBy={labelledBy}
					questionLabel={questionLabel}
					onChange={onChange}
					onBlur={onBlur}
				/>
			);
		// Structural + authoring-only kinds: caller renders them directly
		// (group/repeat via GroupField/RepeatField, hidden via HiddenField
		// in edit mode or dropped entirely in interactive mode). Listed
		// here so the exhaustiveness check below stays tight.
		case "group":
		case "repeat":
		case "section":
		case "case_change":
		case "connect_activity":
		case "hidden":
			return null;
		default:
			return assertNever(field, "FieldRenderer");
	}
}
