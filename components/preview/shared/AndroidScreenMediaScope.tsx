"use client";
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
import { usePreviewNavigationIconResetSource } from "@/lib/doc/hooks/usePreviewNavigationIconResetSource";
import { usePreviewPlatformRules } from "@/lib/session/hooks";

type UnavailableMediaReason =
	| "relative-icon"
	| "network-icon"
	| "relative-recording"
	| "relative-case-image"
	| "network-case-image";
const MEDIA_FAILURE = {
	"relative-icon":
		"An icon on this screen uses a relative path Android can’t open from a menu.",
	"network-icon": "An icon on this screen uses a web address.",
	"relative-recording":
		"A recording on this screen uses a relative path Android can’t open from a menu.",
	"relative-case-image":
		"A case image on this screen uses a relative path Android can’t open.",
	"network-case-image":
		"A case image on this screen uses a web address Android can’t load here.",
} satisfies Record<UnavailableMediaReason, string>;
type ReportAndroidScreenMedia = (
	icon: symbol,
	failure: UnavailableMediaReason | null,
) => void;
const AndroidMediaContext = createContext<ReportAndroidScreenMedia | undefined>(
	undefined,
);

/** Menus bind a whole row when it enters the viewport. The case list can
 * load the Register icon sooner, when it assembles the screen's options. */
export function AndroidUnavailableScreenMedia({
	children,
	className,
	reason,
	loadWithScreen = false,
}: {
	readonly children?: ReactNode;
	readonly className?: string;
	readonly reason: UnavailableMediaReason;
	readonly loadWithScreen?: boolean;
}) {
	const report = useContext(AndroidMediaContext);
	const element = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		const marker = element.current;
		if (!marker || !report) return;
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
		observer.observe(marker.closest("button, [data-menu-choice]") ?? marker);
		return () => {
			observing = false;
			observer.disconnect();
			if (bound) report(icon, null);
		};
	}, [report, reason, loadWithScreen]);
	return report ? (
		<span ref={element} className={className} aria-hidden="true" />
	) : (
		children
	);
}

/** A media failure caused by a worker action lasts only while this screen
 * is active. An Activity that hides the screen releases the report. */
export function useAndroidScreenMediaFailure(reason: UnavailableMediaReason) {
	const report = useContext(AndroidMediaContext);
	const [marker] = useState(() => Symbol());
	useEffect(() => () => report?.(marker, null), [report, marker]);
	return () => report?.(marker, reason);
}

export function AndroidScreenMediaScope({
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
	const { addressedMedia } = usePreviewPlatformRules();
	const observing = enabled && addressedMedia === "media-mount";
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
	const [failedMedia, setFailedMedia] = useState(
		() =>
			new Map<
				symbol,
				{ context: typeof context; reason: UnavailableMediaReason }
			>(),
	);
	const report = useCallback<ReportAndroidScreenMedia>(
		(icon, reason) =>
			setFailedMedia((previous) => {
				if (!reason && previous.get(icon)?.context !== context) return previous;
				const next = new Map(previous);
				if (reason) next.set(icon, { context, reason });
				else next.delete(icon);
				return next;
			}),
		[context],
	);
	const failure = observing
		? [...failedMedia.values()].find((icon) => icon.context === context)
		: undefined;
	const stopped = failure !== undefined;
	return (
		<AndroidMediaContext.Provider value={observing ? report : undefined}>
			{stopped && (
				<section
					className="sticky top-0 mx-auto max-w-sm space-y-3 bg-pv-bg px-4 py-8"
					role="status"
				>
					<h2 className="text-sm font-medium">
						CommCare for Android can’t open this screen
					</h2>
					<p className="text-sm text-nova-text-muted">
						{failure && MEDIA_FAILURE[failure.reason]}{" "}
						{failure?.reason === "relative-recording"
							? "You can replace the recording with an uploaded audio file."
							: "You can replace the image with an uploaded file."}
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
		</AndroidMediaContext.Provider>
	);
}
