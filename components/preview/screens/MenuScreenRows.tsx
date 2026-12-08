"use client";
import { Icon } from "@iconify/react/offline";
import tablerListDetails from "@iconify-icons/tabler/list-details";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { ProjectMediaImage } from "@/components/builder/media/ProjectMediaResource";
import { Badge } from "@/components/shadcn/badge";
import type { Form } from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { formTypeIcons } from "@/lib/domain/formTypeIcons";
import {
	isNavigationIconAddress,
	isRelativeNavigationIconAddress,
} from "@/lib/domain/navigationMedia";
import type { PreviewCaseListMenuEntry } from "@/lib/preview/menuProjection";
import { usePreviewPlatformRules } from "@/lib/session/hooks";
import { AndroidUnavailableScreenMedia } from "../shared/AndroidScreenMediaScope";
import { PreviewMenuChoice, useMenuIconFit } from "./MenuLayout";

const ROW_CLASS =
	"nova-focusable w-full flex items-center gap-3 p-3 rounded-lg bg-pv-surface border border-pv-input-border hover:border-pv-input-focus transition-all duration-200 cursor-pointer text-left group";

function rowTransition(index: number) {
	return {
		delay: index * 0.06,
		duration: 0.3,
		ease: [0.16, 1, 0.3, 1] as const,
	};
}

/** The worker resolves a locale image to a packaged file or a supported URL. */
export function PreviewNavigationIcon({
	assetId,
	address,
	className,
	fallback,
	loadWithScreen = false,
}: {
	readonly assetId?: IconRef;
	readonly address?: string;
	readonly className: string;
	readonly fallback: ReactNode;
	readonly loadWithScreen?: boolean;
}) {
	const { addressedMedia } = usePreviewPlatformRules();
	const backgroundSize = useMenuIconFit();
	const online = address !== undefined && isNavigationIconAddress(address);
	const relative =
		address !== undefined && isRelativeNavigationIconAddress(address);
	if (addressedMedia === "media-mount" && (online || relative))
		return (
			<AndroidUnavailableScreenMedia
				className={className}
				reason={relative ? "relative-icon" : "network-icon"}
				loadWithScreen={loadWithScreen}
			>
				{fallback}
			</AndroidUnavailableScreenMedia>
		);
	if (assetId)
		return <ProjectMediaImage assetId={assetId} alt="" className={className} />;
	if (!online || addressedMedia !== "browser" || !address.startsWith("http://"))
		return fallback;
	// Web Apps paints a direct address as a menu background, including
	// the browser's loading and blank result when the image is unavailable.
	return (
		<span
			aria-hidden="true"
			className={`${className} inline-block bg-center bg-no-repeat`}
			style={{ backgroundImage: `url('${address}')`, backgroundSize }}
		/>
	);
}

/** The image on a form command in any worker menu, with the type glyph as fallback. */
export function PreviewFormChoiceIcon({
	form,
	iconAddress,
}: {
	readonly form: Pick<Form, "icon" | "type">;
	readonly iconAddress?: string;
}) {
	return (
		<PreviewNavigationIcon
			assetId={form.icon}
			address={iconAddress}
			className="size-7 rounded-lg object-cover shrink-0"
			fallback={
				<Icon
					icon={formTypeIcons[form.type]}
					width="18"
					height="18"
					className="text-nova-text-muted group-hover:text-pv-accent-bright transition-colors shrink-0"
				/>
			}
		/>
	);
}

/** One form a running screen lists: the form's name, icon and type glyph,
 *  whichever menu holds it. */
export function PreviewFormRow({
	form,
	audioAddress,
	iconAddress,
	badge,
	label,
	index,
	onClick,
}: {
	readonly audioAddress?: string;
	readonly iconAddress?: string;
	readonly badge?: string | undefined;
	readonly form: Pick<Form, "uuid" | "icon" | "type" | "audioLabel">;
	readonly label: string;
	readonly index: number;
	readonly onClick: () => void;
}) {
	return (
		<PreviewMenuChoice
			audioLabel={form.audioLabel}
			audioAddress={audioAddress}
			label={label}
		>
			<motion.button
				type="button"
				data-menu-screen-form={form.uuid}
				initial={{ opacity: 0, y: 12 }}
				animate={{ opacity: 1, y: 0 }}
				transition={rowTransition(index)}
				onClick={onClick}
				className={ROW_CLASS}
			>
				<PreviewFormChoiceIcon form={form} iconAddress={iconAddress} />
				<div className="flex-1 min-w-0">
					<div className="text-sm font-medium text-nova-text">{label}</div>
				</div>
				{badge && <Badge variant="muted">{badge}</Badge>}
			</motion.button>
		</PreviewMenuChoice>
	);
}

/** One menu's case list entry a running screen lists, after that menu's
 *  forms (`menuProjection.ts::previewCaseListMenuEntry`). */
export function PreviewCaseListRow({
	entry,
	audioAddress,
	iconAddress,
	label,
	index,
	onClick,
}: {
	readonly audioAddress?: string;
	readonly iconAddress?: string;
	readonly entry: Pick<PreviewCaseListMenuEntry, "icon" | "audioLabel">;
	readonly label: string;
	readonly index: number;
	readonly onClick: () => void;
}) {
	return (
		<PreviewMenuChoice
			audioLabel={entry.audioLabel}
			audioAddress={audioAddress}
			label={label}
		>
			<motion.button
				type="button"
				data-case-list-menu-entry
				initial={{ opacity: 0, y: 12 }}
				animate={{ opacity: 1, y: 0 }}
				transition={rowTransition(index)}
				onClick={onClick}
				className={ROW_CLASS}
			>
				<PreviewNavigationIcon
					assetId={entry.icon}
					address={iconAddress}
					className="size-7 rounded-lg object-cover shrink-0"
					fallback={
						<Icon
							icon={tablerListDetails}
							width="18"
							height="18"
							className="text-nova-text-muted group-hover:text-pv-accent-bright transition-colors shrink-0"
						/>
					}
				/>
				<div className="flex-1 min-w-0">
					<div className="text-sm font-medium text-nova-text">{label}</div>
				</div>
			</motion.button>
		</PreviewMenuChoice>
	);
}
