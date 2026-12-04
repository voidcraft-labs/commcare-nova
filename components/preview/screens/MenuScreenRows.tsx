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
import { useBlueprintDocShallow } from "@/lib/doc/hooks/useBlueprintDoc";
import type { Form } from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import { formTypeIcons } from "@/lib/domain/formTypeIcons";
import type { PreviewCaseListMenuEntry } from "@/lib/preview/menuProjection";
import { usePreviewPlatform } from "@/lib/session/hooks";
import { PreviewMenuChoice } from "./MenuLayout";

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
}: {
	readonly assetId?: IconRef;
	readonly address?: string;
	readonly className: string;
	readonly fallback: ReactNode;
}) {
	const platform = usePreviewPlatform();
	const [failed, setFailed] = useState<string>();
	const stopAndroidMenu = useContext(AndroidNavigationIconScope);
	if (platform === "android" && address && stopAndroidMenu !== undefined)
		return (
			<AndroidNetworkIcon className={className} onVisible={stopAndroidMenu} />
		);
	if (assetId)
		return <ProjectMediaImage assetId={assetId} alt="" className={className} />;
	if (!address || platform !== "web-apps" || !address.startsWith("http://"))
		return fallback;
	if (address === failed)
		return <span className={className} aria-hidden="true" />;
	return (
		// biome-ignore lint/performance/noImgElement: Load the worker’s image in the browser without a Nova server fetch.
		<img
			src={address}
			referrerPolicy="no-referrer"
			alt=""
			className={className}
			onError={() => setFailed(address)}
		/>
	);
}

const AndroidNavigationIconScope = createContext<(() => void) | undefined>(
	undefined,
);

/** Android binds list and grid rows as they enter the rendered viewport.
 * Keep the worker's other screens and off-screen choices available. */
function AndroidNetworkIcon({
	className,
	onVisible,
}: {
	readonly className: string;
	readonly onVisible: () => void;
}) {
	const element = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const marker = element.current;
		if (!marker) return;
		let observing = true;
		const observer = new IntersectionObserver((entries) => {
			if (observing && entries.some((entry) => entry.isIntersecting))
				onVisible();
		});
		observer.observe(marker);
		return () => {
			observing = false;
			observer.disconnect();
		};
	}, [onVisible]);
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
	const mediaSource = useBlueprintDocShallow((doc) => ({
		modules: doc.modules,
		forms: doc.forms,
		localization: doc.localization,
	}));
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
	const [stopped, setStopped] = useState<typeof context>();
	const onVisible = useCallback(() => setStopped(context), [context]);
	if (observing && stopped === context) {
		return (
			<section className="mx-auto my-8 max-w-sm space-y-3 px-4" role="status">
				<h2 className="text-sm font-medium">
					CommCare for Android can’t open this screen
				</h2>
				<p className="text-sm text-nova-text-muted">
					An icon on this screen uses a web address. You can replace the icon
					with an uploaded image.
				</p>
			</section>
		);
	}
	return (
		<AndroidNavigationIconScope.Provider
			value={observing ? onVisible : undefined}
		>
			{children}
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
