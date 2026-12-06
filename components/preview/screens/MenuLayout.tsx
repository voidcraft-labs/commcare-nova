"use client";

import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { ProjectMediaAudio } from "@/components/builder/media/ProjectMediaResource";
import {
	type BlueprintDoc,
	type MediaAssetId,
	type MenuScreen,
	menuScreenLayout,
} from "@/lib/domain";
import { isRelativeNavigationIconAddress } from "@/lib/domain/navigationMedia";
import { playAndroidPreviewNavigationRecording } from "@/lib/preview/androidCompanion";
import { previewPlatformRules } from "@/lib/preview/platform";
import { usePreviewPlatform } from "@/lib/session/hooks";
import { AndroidUnavailableScreenMedia } from "../shared/AndroidScreenMediaScope";

const MenuIconFit = createContext<"cover" | "contain">("cover");

export function useMenuIconFit() {
	return useContext(MenuIconFit);
}

const MenuAudio = createContext<"hidden" | "control" | "hold">("hidden");

/** Keep the same native buttons, names and tab order in either layout. */
export function PreviewMenuChoices({
	doc,
	screen,
	children,
}: {
	readonly doc: BlueprintDoc;
	readonly screen: MenuScreen;
	readonly children: ReactNode;
}) {
	const layout = menuScreenLayout(doc, screen);
	const platform = usePreviewPlatform();
	return (
		<MenuAudio
			value={
				layout === "list"
					? "control"
					: previewPlatformRules(platform).gridMenuAudio === "hold"
						? "hold"
						: "hidden"
			}
		>
			<div
				data-menu-layout={layout}
				className={
					layout === "grid"
						? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-3 [&_[data-menu-choice]>button]:flex-1 [&_[data-menu-choice]>button]:min-h-24 [&_[data-menu-choice]>button]:flex-col [&_[data-menu-choice]>button]:justify-center [&_[data-menu-choice]>button]:text-center"
						: "grid gap-2"
				}
			>
				<MenuIconFit value={layout === "grid" ? "contain" : "cover"}>
					{children}
				</MenuIconFit>
			</div>
		</MenuAudio>
	);
}

/** A spoken label beside its entry. In a list it is a separate control, so
 * playing it never opens the entry. On an Android grid a hold plays it, and
 * releasing then opens the entry as a tap does: `MenuGrid.onItemLongClick`
 * starts its own `MediaPlayer` and returns false, so the grid still delivers
 * the item click when the worker lets go. The label therefore plays from an
 * element outside the screen, which keeps playing once the entry opens. */
export function PreviewMenuChoice({
	audioLabel,
	audioAddress,
	label,
	children,
}: {
	readonly audioLabel?: MediaAssetId;
	readonly audioAddress?: string;
	readonly label: string;
	readonly children: ReactNode;
}) {
	const audio = useContext(MenuAudio);
	const platform = usePreviewPlatform();
	const networkRecording =
		audio === "hold" && audioAddress && /^https?:\/\//i.test(audioAddress)
			? audioAddress
			: undefined;
	const webListAddress =
		platform === "web-apps" && audio === "control" ? audioAddress : undefined;
	const relativeAndroidRecording =
		platform === "android" &&
		audioAddress !== undefined &&
		isRelativeNavigationIconAddress(audioAddress);
	const [unopenedRecording, setUnopenedRecording] = useState<string>();
	const failedGridRecording =
		audio === "hold" &&
		relativeAndroidRecording &&
		unopenedRecording === audioAddress;
	const choice = useRef<HTMLDivElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	/* The hold played the label: the release opens the entry. */
	const held = useRef(false);
	/* The release opened it, so the browser's own click, where it sends one
	 * after a long press, is not a second tap. */
	const opened = useRef(false);
	const stop = () => {
		clearTimeout(timer.current);
		timer.current = undefined;
	};
	useEffect(() => () => clearTimeout(timer.current), []);
	return (
		<div
			ref={choice}
			data-menu-choice
			className="min-w-0 flex flex-col"
			onPointerDown={(event) => {
				stop();
				held.current = false;
				opened.current = false;
				if (
					audio !== "hold" ||
					(audioLabel === undefined &&
						networkRecording === undefined &&
						!relativeAndroidRecording) ||
					event.button !== 0 ||
					!(event.target instanceof Element) ||
					!event.target.closest("button")
				)
					return;
				timer.current = setTimeout(() => {
					if (relativeAndroidRecording) {
						setUnopenedRecording(audioAddress);
						return;
					}
					const player = choice.current?.querySelector("audio");
					const source = networkRecording || player?.currentSrc || player?.src;
					if (!source) return;
					held.current = true;
					if (
						networkRecording &&
						playAndroidPreviewNavigationRecording(networkRecording)
					)
						return;
					// A browser that wants a gesture on the player itself refuses this play; the release still opens the entry.
					new Audio(source).play().catch(() => undefined);
				}, 500);
			}}
			onPointerUp={(event) => {
				stop();
				if (!held.current) return;
				held.current = false;
				const entry =
					event.target instanceof Element
						? event.target.closest("button")
						: null;
				if (!entry) return;
				opened.current = true;
				entry.click();
			}}
			onPointerCancel={() => {
				stop();
				held.current = false;
			}}
			onPointerLeave={() => {
				stop();
				held.current = false;
			}}
			onClickCapture={(event) => {
				if (event.detail === 0 || !opened.current) return;
				opened.current = false;
				event.preventDefault();
				event.stopPropagation();
			}}
		>
			{children}
			{((relativeAndroidRecording && audio === "control") ||
				failedGridRecording) && (
				<AndroidUnavailableScreenMedia
					reason="relative-recording"
					loadWithScreen={failedGridRecording}
				/>
			)}
			{webListAddress !== undefined && (
				// biome-ignore lint/a11y/useMediaCaption: This recording repeats the text of the adjacent menu entry.
				<audio
					src={
						webListAddress.startsWith("http://") ? webListAddress : undefined
					}
					controls
					preload="none"
					aria-label={label}
					className="w-full max-w-72 h-9"
				/>
			)}
			{audio !== "hidden" && audioLabel !== undefined && (
				<ProjectMediaAudio
					assetId={audioLabel}
					controls
					preload="none"
					aria-label={label}
					className="w-full max-w-72 h-9"
				/>
			)}
		</div>
	);
}
