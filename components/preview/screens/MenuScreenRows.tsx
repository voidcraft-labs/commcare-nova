"use client";
import { Icon } from "@iconify/react/offline";
import tablerListDetails from "@iconify-icons/tabler/list-details";
import { motion } from "motion/react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { ProjectMediaImage } from "@/components/builder/media/ProjectMediaResource";
import { Badge } from "@/components/shadcn/badge";
import { usePreviewNavigationIconResetSource } from "@/lib/doc/hooks/usePreviewNavigationIconResetSource";
import type { Form } from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { formTypeIcons } from "@/lib/domain/formTypeIcons";
import {
	isNavigationIconAddress,
	isRelativeNavigationIconAddress,
} from "@/lib/domain/navigationMedia";
import type { PreviewCaseListMenuEntry } from "@/lib/preview/menuProjection";
import { usePreviewPlatform } from "@/lib/session/hooks";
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
	const platform = usePreviewPlatform();
	const backgroundSize = useMenuIconFit();
	const stopAndroidMenu = useContext(AndroidNavigationIconScope);
	const online = address !== undefined && isNavigationIconAddress(address);
	const relative =
		address !== undefined && isRelativeNavigationIconAddress(address);
	if (
		platform === "android" &&
		(online || relative) &&
		stopAndroidMenu !== undefined
	)
		return (
			<AndroidUnavailableNavigationIcon
				className={className}
				report={stopAndroidMenu}
				reason={relative ? "relative" : "network"}
				loadWithScreen={loadWithScreen}
			/>
		);
	if (assetId)
		return <ProjectMediaImage assetId={assetId} alt="" className={className} />;
	if (!online || platform !== "web-apps" || !address.startsWith("http://"))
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

type UnavailableIconReason = "relative" | "network";
type ReportAndroidNavigationIcon = (
	icon: symbol,
	failure: UnavailableIconReason | null,
) => void;
const AndroidNavigationIconScope = createContext<
	ReportAndroidNavigationIcon | undefined
>(undefined);

/** Menus bind a whole row when it enters the viewport. The case list can
 * load the Register icon sooner, when it assembles the screen's options. */
function AndroidUnavailableNavigationIcon({
	className,
	report,
	reason,
	loadWithScreen,
}: {
	readonly className: string;
	readonly report: ReportAndroidNavigationIcon;
	readonly reason: UnavailableIconReason;
	readonly loadWithScreen: boolean;
}) {
	const element = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const marker = element.current;
		if (!marker) return;
		const icon = Symbol();
		if (loadWithScreen) {
			report(icon, reason);
			return () => report(icon, null);
		}
		let bound = false;
		let observing = true;
		const observer = new IntersectionObserver((entries) => {
			if (!observing || bound || !entries.some((entry) => entry.isIntersecting))
				return;
			bound = true;
			report(icon, reason);
			observer.disconnect();
		});
		observer.observe(marker.closest("button") ?? marker);
		return () => {
			observing = false;
			observer.disconnect();
			if (bound) report(icon, null);
		};
	}, [report, reason, loadWithScreen]);
	return <span ref={element} className={className} aria-hidden="true" />;
}

export function PreviewNetworkIconScope({
	children,
	enabled,
	screenKey,
	worker,
	language,
	profileUuid,
}: {
	readonly children: ReactNode;
	readonly enabled: boolean;
	readonly screenKey: string;
	readonly worker: unknown;
	readonly language: string;
	readonly profileUuid?: string;
}) {
	const mediaSource = usePreviewNavigationIconResetSource();
	const platform = usePreviewPlatform();
	const observing = enabled && platform === "android";
	const context = useMemo(
		() => ({
			observing,
			screenKey,
			worker,
			language,
			profileUuid,
			mediaSource,
		}),
		[observing, screenKey, worker, language, profileUuid, mediaSource],
	);
	const [failedIcons, setFailedIcons] = useState(
		() =>
			new Map<
				symbol,
				{ context: typeof context; reason: UnavailableIconReason }
			>(),
	);
	const report = useCallback<ReportAndroidNavigationIcon>(
		(icon, reason) =>
			setFailedIcons((previous) => {
				if (!reason && !previous.has(icon)) return previous;
				const next = new Map(previous);
				if (reason) next.set(icon, { context, reason });
				else next.delete(icon);
				return next;
			}),
		[context],
	);
	const failure = observing
		? [...failedIcons.values()].find((icon) => icon.context === context)
		: undefined;
	const stopped = failure !== undefined;
	return (
		<AndroidNavigationIconScope.Provider value={observing ? report : undefined}>
			{stopped && (
				<section
					className="sticky top-0 mx-auto max-w-sm space-y-3 bg-pv-bg px-4 py-8"
					role="status"
				>
					<h2 className="text-sm font-medium">
						CommCare for Android can’t open this screen
					</h2>
					<p className="text-sm text-nova-text-muted">
						{failure?.reason === "relative"
							? "An icon on this screen uses a relative path Android can’t open from a menu."
							: "An icon on this screen uses a web address."}{" "}
						You can replace the icon with an uploaded image.
					</p>
				</section>
			)}
			<div
				className="contents"
				inert={stopped}
				style={stopped ? { visibility: "hidden" } : undefined}
			>
				{children}
			</div>
		</AndroidNavigationIconScope.Provider>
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
