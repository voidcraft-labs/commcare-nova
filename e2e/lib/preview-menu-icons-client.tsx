import { Activity, useState } from "react";
import { createRoot } from "react-dom/client";
import { testMediaAssetId, testUuid } from "@/__tests__/helpers/uuid";
import { PreviewMenuChoices } from "@/components/preview/screens/MenuLayout";
import {
	PreviewNavigationIcon,
	PreviewNetworkIconScope,
} from "@/components/preview/screens/MenuScreenRows";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { BlueprintDocContext } from "@/lib/doc/provider";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { LanguageTag } from "@/lib/domain";
import { previewNavigationMedia } from "@/lib/preview/engine/navigationMedia";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";

const moduleUuid = testUuid("preview-menu-icons");
const doc = buildDoc({
	appId: "preview-menu-icons",
	appName: "Visit",
	modules: [{ uuid: moduleUuid, name: "Visit", forms: [] }],
});
const icon = testMediaAssetId("label-media-eng");
const carrier = {
	icon,
	mediaByLanguage: {
		eng: { icon },
		spa: { iconAddressOverride: "https://menu-icons.example.test/visit.png" },
	},
};
const docStore = createBlueprintDocStore();
docStore.getState().load(doc);
const session = createBuilderSessionStore({
	appId: doc.appId,
	projectId: "project-a",
	role: "editor",
	canEdit: true,
});
session.getState().setPreviewPlatform("android");

function Menu() {
	const [language, setLanguage] = useState<LanguageTag>("eng");
	const [screen, setScreen] = useState("home");
	const [showEarlierVisit, setShowEarlierVisit] = useState(true);
	const [loadWithScreen, setLoadWithScreen] = useState(false);
	const [http, setHttp] = useState(false);
	const [grid, setGrid] = useState(false);
	const activeCarrier = http
		? {
				...carrier,
				mediaByLanguage: {
					...carrier.mediaByLanguage,
					spa: {
						iconAddressOverride: "http://menu-icons.example.test/visit.png",
					},
				},
			}
		: carrier;
	const media = previewNavigationMedia(doc, language);
	return (
		<>
			<nav>
				<button type="button" onClick={() => setLanguage("eng")}>
					English
				</button>
				<button type="button" onClick={() => setLanguage("spa")}>
					Español
				</button>
				<button
					type="button"
					onClick={() => session.getState().setPreviewPlatform("web-apps")}
				>
					Web Apps
				</button>
				<button
					type="button"
					onClick={() => session.getState().setPreviewPlatform("android")}
				>
					Android
				</button>
				<button type="button" onClick={() => setScreen("home")}>
					Home
				</button>
				<button
					type="button"
					onClick={() => setShowEarlierVisit((shown) => !shown)}
				>
					Change selected case
				</button>
				<button
					type="button"
					onClick={() => setLoadWithScreen((eager) => !eager)}
				>
					Load icon with options
				</button>
				<button type="button" onClick={() => setHttp(true)}>
					Use an HTTP icon
				</button>
				<button type="button" onClick={() => setGrid(true)}>
					Use grid layout
				</button>
			</nav>
			<Activity mode={screen === "home" ? "visible" : "hidden"}>
				<PreviewNetworkIconScope
					enabled
					screenKey="home"
					worker={null}
					language={language}
				>
					<section aria-label="Menu" style={{ height: 220, overflow: "auto" }}>
						<button type="button" onClick={() => setScreen("visit")}>
							Start visit
						</button>
						<div style={{ height: 700 }} aria-hidden="true" />
						<PreviewMenuChoices
							doc={
								grid
									? {
											...doc,
											appSettings: {
												...doc.appSettings,
												firstMenuLayout: "grid",
											},
										}
									: doc
							}
							screen={{ kind: "first-menu" }}
						>
							{showEarlierVisit && (
								<button type="button">
									<PreviewNavigationIcon
										assetId={media.projected(activeCarrier).icon}
										address={media.iconAddressAt(activeCarrier)}
										className="inline-block size-7"
										fallback={<span data-menu-fallback />}
										loadWithScreen={loadWithScreen}
									/>
									Check an earlier visit
								</button>
							)}
						</PreviewMenuChoices>
					</section>
				</PreviewNetworkIconScope>
			</Activity>
			{screen === "visit" && <h1>Safe visit</h1>}
		</>
	);
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
createRoot(root).render(
	<BuilderSessionContext value={session}>
		<BlueprintDocContext value={docStore}>
			<Menu />
		</BlueprintDocContext>
	</BuilderSessionContext>,
);
