// components/builder/case-list-config/columnCellRenderer.tsx
//
// Shared per-cell render helpers for the running case-list Preview. Edit mode
// composes labels and reading order without inventing a sample row; real case
// values reach this renderer only in Preview, where their full row context is
// available.
//
// Each column kind has its own render path. This is the running Preview, so
// interactions and formatting follow the same authored semantics Nova emits:
// phone values are actionable, date patterns use JavaRosa's supported tokens,
// and interval thresholds share the emitter's exact unit divisors.
//
// Calculated columns project their result through the case-store's
// `query` SELECT slot (under the optional `calculated` projection
// arg); the value lands on `row.calculated[col.uuid]` per the v2
// case-store contract. The dispatcher reads the slot and routes
// through `renderCalculatedCell`.

"use client";
import { Icon } from "@iconify/react/offline";
import archiveIcon from "@iconify-icons/tabler/archive";
import infoIcon from "@iconify-icons/tabler/info-circle";
import { useState } from "react";
import { ProjectMediaImage } from "@/components/builder/media/ProjectMediaResource";
import { AndroidUnavailableScreenMedia } from "@/components/preview/shared/AndroidScreenMediaScope";
import {
	Popover,
	PopoverContent,
	PopoverDescription,
	PopoverHeader,
	PopoverTitle,
	PopoverTrigger,
} from "@/components/shadcn/popover";
import { SimpleTooltip } from "@/components/shadcn/tooltip";
import type { Column } from "@/lib/domain";
import type { LanguageTag } from "@/lib/domain/localization";
import { isOpenableAddress } from "@/lib/links/openableAddress";
import { PREVIEW_LABEL_RENDERING, PreviewMarkdown } from "@/lib/markdown";
import {
	type CalculatedTemporalType,
	type ColumnDisplayContext,
	columnRawText,
	type PreviewFormattedValue,
	projectCalculatedValue,
	projectColumnDisplay,
} from "@/lib/preview/columnDisplay";
import type {
	CalculatedValue,
	CaseRowWithCalculated,
} from "@/lib/preview/engine/caseDataBindingTypes";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { parsePoint } from "@/lib/preview/xpath/javaRosaGeo";
import { NativeTileText } from "./NativeTileText";
/**
 * Render one column's cell for one row. Dispatches on the
 * column's `kind` discriminator; each branch handles the
 * authored shape with a best-effort runtime-mirroring format.
 *
 * The exhaustive `switch` forces a branch per kind: adding a
 * new column kind to the discriminated union surfaces here as a
 * type error first, not a silent rendering regression.
 *
 * Calculated arm reads `row.calculated[column.uuid]`: the case-
 * store's `query` keys results by the column's uuid (the wire-side
 * stable handle). Other arms read the case property named by
 * `column.field` via the shared display-value helper.
 */
export function renderColumnCell(
	column: Column,
	row: CaseRowWithCalculated,
	context: ColumnDisplayContext,
): React.ReactNode {
	const displayed = projectColumnDisplay(column, row, context);
	if (displayed.kind === "unavailable-image")
		return (
			<AndroidUnavailableScreenMedia
				className="inline-block size-5"
				reason={
					displayed.reason === "network"
						? "network-case-image"
						: "relative-case-image"
				}
			/>
		);
	const presentation = context.caseImagePresentation;
	if (displayed.kind === "missing-image")
		return <AndroidMissingCaseImage presentation={presentation} />;
	const shownImage =
		displayed.kind === "image" && displayed.address && presentation ? (
			<AndroidNetworkCaseImage
				key={displayed.address}
				address={displayed.address}
				alt={displayed.altText ?? displayed.text}
				presentation={presentation}
			/>
		) : undefined;
	if (
		column.kind === "image-map" &&
		column.entryPointUuid &&
		displayed.kind === "image" &&
		context.listIconAction
	) {
		const action = context.listIconAction;
		const id = action.groupCaseId ?? row.case_id;
		const target = action.targetColumn ? action.targetColumn(column) : column;
		return (
			<button
				type="button"
				disabled={action.disabled || !id || !target}
				aria-label={displayed.altText || column.header || displayed.text}
				className="inline-flex min-h-11 min-w-11 items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-nova-violet"
				onClick={(event) => {
					event.stopPropagation();
					if (target) action.run(target, id);
				}}
			>
				{shownImage ?? renderPreviewValue(displayed, context.language)}
			</button>
		);
	}
	if (
		column.kind === "formatted-text" ||
		(column.kind === "calculated" && column.showAs === "formatted-text")
	) {
		return renderFormattedPreviewCell(displayed, context);
	}
	if (column.kind === "link" && context.linkColumnInList === "raw-text") {
		/* Android's list draws the column's markdown as written. */
		return displayed.text === ""
			? renderEmptyCell(context.language)
			: displayed.text;
	}
	if (column.kind === "link") {
		// The address is the raw property value, not the projected text —
		// which is the label. An empty property renders an empty cell rather
		// than a link to nowhere, matching what the emitted `if(… = '', '', …)`
		// guard does on the device.
		const address = columnRawText(column, row, context.reading).trim();
		return isOpenableAddress(address) ? (
			<a
				href={address}
				target="_blank"
				rel="noopener noreferrer"
				className="inline-flex min-h-11 min-w-11 items-center text-nova-violet-bright underline decoration-current/50 underline-offset-2 [overflow-wrap:anywhere]"
			>
				{displayed.text}
			</a>
		) : address ? (
			// A value that is not a web address still shows, as text. The
			// property holds what a worker submitted, so the honest render
			// of an unopenable value is the value — never a dead link, and
			// never a blank cell that hides real case data.
			address
		) : (
			renderEmptyCell(context.language)
		);
	}
	if (
		column.kind === "map-location" &&
		context.caseLocationDetail === "show-address" &&
		!context.linkColumnInList &&
		!context.tileText
	) {
		const address = columnRawText(column, row, context.reading);
		let target = `geo:0,0?q=${encodeURIComponent(address)}`;
		try {
			const point = parsePoint(address);
			const pair = `${point.latitude},${point.longitude}`;
			target = `geo:${pair}?q=${pair}`;
		} catch {
			// Android asks its map app to search for a non-coordinate address.
		}
		return (
			<span className="inline-flex flex-wrap items-center gap-2">
				{address}
				<a
					href={target}
					className="inline-flex min-h-11 items-center text-nova-violet-bright underline"
				>
					{runtimeMessage(context.language, "showCaseAddress")}
				</a>
			</span>
		);
	}

	if (column.kind === "phone") {
		const phoneNumber = displayed.text.trim();
		return phoneNumber ? (
			<a
				href={`tel:${phoneNumber}`}
				aria-label={runtimeMessage(context.language, "callPhone", {
					number: phoneNumber,
				})}
				className="inline-flex min-h-11 min-w-11 items-center text-nova-violet-bright underline decoration-current/50 underline-offset-2 [overflow-wrap:anywhere]"
			>
				{displayed.text}
			</a>
		) : (
			renderEmptyCell(context.language)
		);
	}
	return shownImage ?? renderPreviewValue(displayed, context.language);
}

function AndroidMissingCaseImage({
	presentation,
}: {
	readonly presentation: ColumnDisplayContext["caseImagePresentation"];
}) {
	if (!presentation || presentation === "detail") return null;
	return (
		<Icon
			icon={presentation === "row" ? archiveIcon : infoIcon}
			aria-hidden="true"
			className="inline-block size-5 text-nova-text-muted"
		/>
	);
}

function AndroidNetworkCaseImage({
	address,
	alt,
	presentation,
}: {
	readonly address: string;
	readonly alt: string;
	readonly presentation: ColumnDisplayContext["caseImagePresentation"];
}) {
	const [failed, setFailed] = useState(false);
	if (failed) return <AndroidMissingCaseImage presentation={presentation} />;
	return (
		// biome-ignore lint/performance/noImgElement: Resolve the worker’s image in the browser.
		<img
			src={address}
			referrerPolicy="no-referrer"
			alt={alt}
			onError={() => setFailed(true)}
			className="inline-block size-5 rounded-sm object-cover"
		/>
	);
}

function renderFormattedPreviewCell(
	displayed: PreviewFormattedValue,
	context: ColumnDisplayContext,
): React.ReactNode {
	if (!displayed.text || displayed.kind !== "value")
		return renderPreviewValue(displayed, context.language);
	if (context.tileText === "html")
		return <NativeTileText value={displayed.text} />;
	if (context.linkColumnInList === "raw-text") return displayed.text;
	return (
		<PreviewMarkdown
			rendering={context.markdownRendering ?? PREVIEW_LABEL_RENDERING}
			inline
		>
			{displayed.text}
		</PreviewMarkdown>
	);
}

export function renderCalculatedDetailCell(
	column: Extract<Column, { kind: "calculated" }>,
	value: CalculatedValue | undefined,
	context: ColumnDisplayContext,
): React.ReactNode {
	const displayed = projectCalculatedValue(
		value,
		context.calculatedTemporalTypes.get(column.uuid),
	);
	return column.showAs === "formatted-text"
		? renderFormattedPreviewCell(displayed, context)
		: renderPreviewValue(displayed, context.language);
}

export function renderCalculatedCell(
	value: CalculatedValue | undefined,
	temporalType?: CalculatedTemporalType,
): React.ReactNode {
	return renderPreviewValue(projectCalculatedValue(value, temporalType));
}

function renderPreviewValue(
	value: PreviewFormattedValue,
	language?: LanguageTag,
): React.ReactNode {
	if (
		value.kind !== "image" &&
		value.kind !== "value" &&
		value.kind !== "fallback"
	)
		return null;
	if (value.kind === "image") {
		return (
			<SimpleTooltip content={value.text}>
				{value.assetId ? (
					<ProjectMediaImage
						assetId={value.assetId}
						alt={value.altText ?? value.text}
						className="inline-block size-5 rounded-sm object-cover"
					/>
				) : (
					// biome-ignore lint/performance/noImgElement: Resolve the worker’s image in the browser.
					<img
						src={value.address}
						referrerPolicy="no-referrer"
						alt={value.altText ?? value.text}
						className="inline-block size-5 rounded-sm object-cover"
					/>
				)}
			</SimpleTooltip>
		);
	}
	if (value.kind === "value") {
		if (!value.text) return renderEmptyCell(language);
		return value.dateTime === undefined ? (
			<span>{value.text}</span>
		) : (
			<time dateTime={value.dateTime}>{value.text}</time>
		);
	}
	return (
		<Popover>
			<PopoverTrigger
				render={
					// The value itself is the affordance: a cell reads as its own
					// text, and a keycap around it would claim the row. The dotted
					// underline is what says there is more to see.
					<button
						type="button"
						className="nova-focusable inline-flex min-h-11 min-w-11 max-w-full cursor-pointer items-center rounded-lg text-left underline decoration-nova-text-muted decoration-dotted [overflow-wrap:anywhere]"
					/>
				}
				aria-label={`${value.text}. More information`}
			>
				{value.text}
			</PopoverTrigger>
			<PopoverContent align="start" className="w-64">
				<PopoverHeader>
					<PopoverTitle>Why this value is shown</PopoverTitle>
				</PopoverHeader>
				<PopoverDescription>{value.message}</PopoverDescription>
			</PopoverContent>
		</Popover>
	);
}

function renderEmptyCell(language?: LanguageTag): React.ReactNode {
	return (
		<span>
			<span aria-hidden="true" className="text-nova-text-muted">
				–
			</span>
			<span className="sr-only">{runtimeMessage(language, "noValue")}</span>
		</span>
	);
}
