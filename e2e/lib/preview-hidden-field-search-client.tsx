import { Activity, useDeferredValue, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { testUuid } from "@/__tests__/helpers/uuid";
import { BuilderLocalizationProvider } from "@/components/builder/localization/BuilderLocalizationProvider";
import { CaseListScreen } from "@/components/preview/screens/CaseListScreen";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	hiddenSearchInputDef,
	plainColumn,
	proseText,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	matchAll,
	matchesPattern,
	prop,
	sessionContext,
	term,
	whenInput,
} from "@/lib/domain/expression";
import { admittedControllerDoc } from "@/lib/preview/engine/__tests__/fixtures/controllerDoc";
import { BuilderFormEngineProvider } from "@/lib/preview/engine/provider";
import { usePreviewSearchArrival } from "@/lib/preview/hooks/usePreviewSearchArrival";
import { usePreviewSelectionsArrival } from "@/lib/preview/hooks/usePreviewSelectionsArrival";
import { useLocation, useNavigate } from "@/lib/routing/hooks";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import { useClearPreviewNavigation } from "@/lib/session/hooks";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";
import { searchReads } from "./preview-search-reads-boundary";

/* Web Apps hides Region in both cases. The text prompt starts at north.
 * The calculated hidden prompt has a starting value that fails a generated
 * check guarded by a worker pattern. */
const params = new URLSearchParams(location.search);
const skip = params.has("skip");
const blocked = params.has("blocked");
const navigation = params.has("navigation");
const clinic = testUuid("hidden-field-search-clinic");
const moduleUuid = testUuid("hidden-field-search-module");
const region = testUuid("hidden-field-search-region");
const prompt = blocked
	? hiddenSearchInputDef(
			region,
			"region",
			"Region",
			term(literal(`O'Brien "South"`)),
		)
	: simpleSearchInputDef(region, "region", "Region", "text", "region", {
			hidden: true,
			default: term(literal("north")),
		});
const fixture = buildDoc({
	appId: "native-cases",
	appName: "Hidden field search",
	caseTypes: [
		{
			name: "patient",
			properties: [
				{ name: "case_name", label: proseText("Name"), data_type: "text" },
				{ name: "region", label: proseText("Region"), data_type: "text" },
			],
		},
	],
	modules: [
		...(navigation
			? [
					{
						uuid: clinic,
						name: "Clinic",
						forms: [
							{
								name: "Report",
								type: "survey" as const,
								fields: [{ kind: "text" as const, id: "note", label: "Note" }],
							},
						],
					},
				]
			: []),
		{
			uuid: moduleUuid,
			name: "Clients",
			caseType: "patient",
			caseListConfig: {
				columns: [
					plainColumn(
						testUuid("hidden-field-search-name"),
						"case_name",
						"Name",
					),
				],
				searchInputs: [prompt],
				...(blocked && {
					searchCondition: ifExpr(
						matchesPattern(sessionContext("username"), "^.+$"),
						whenInput(
							input(region),
							eq(prop("patient", "region"), input(region)),
						),
						matchAll(),
					),
				}),
			},
			...(skip && { caseSearchConfig: { workflow: "skipToResults" } }),
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [{ kind: "text", id: "notes", label: "Notes" }],
				},
			],
		},
	],
});
const doc = admittedControllerDoc(
	navigation
		? editDoc(fixture, (draft) => {
				draft.modules[moduleUuid].parentModuleUuid = clinic;
			})
		: fixture,
);

/* Keep the list mounted across navigation, as PreviewShell does. The
 * session and history hooks handle Home and return visits. */
function RetainedSearch() {
	const loc = useLocation();
	const navigate = useNavigate();
	const clearNavigation = useClearPreviewNavigation();
	const current = loc.kind === "cases";
	/* PreviewShell switches current before it hides the list. The test
	 * can keep the old screen visible until the Home task has committed. */
	const [holdHome, setHoldHome] = useState(params.has("defer"));
	const openingHome = loc.kind === "home" && holdHome;
	const visible = useDeferredValue(current || openingHome);
	useLayoutEffect(() => {
		if (loc.kind === "home") clearNavigation();
	}, [clearNavigation, loc.kind]);
	usePreviewSelectionsArrival("preview", loc);
	usePreviewSearchArrival("preview", loc, current ? moduleUuid : undefined);
	return (
		<>
			{loc.kind !== "home" && (
				<button type="button" onClick={navigate.goHome}>
					Home
				</button>
			)}
			{openingHome ? (
				<button type="button" onClick={() => setHoldHome(false)}>
					Finish opening Home
				</button>
			) : loc.kind === "module" ? (
				<button type="button" onClick={() => navigate.openCaseList(moduleUuid)}>
					Clients
				</button>
			) : current || !visible ? (
				<button type="button" onClick={() => navigate.openModule(clinic)}>
					Clinic
				</button>
			) : null}
			<Activity mode={visible ? "visible" : "hidden"}>
				<CaseListScreen
					screen={{ type: "caseList", moduleUuid }}
					current={current}
				/>
			</Activity>
		</>
	);
}

const session = createBuilderSessionStore({
	appId: "native-cases",
	projectId: "native-project",
	role: "editor",
	canEdit: true,
});
session.getState().setPreviewing(true);
session.getState().setPreviewPlatform("web-apps");
const element = document.getElementById("root");
if (!element) throw new Error("Missing root");
const root = createRoot(element);
pushBuilderHistory(`/build/native-cases/${moduleUuid}/results`);
root.render(
	<BuilderSessionContext value={session}>
		<BlueprintDocProvider appId="native-cases" initialDoc={doc}>
			<BuilderLocalizationProvider>
				<BuilderFormEngineProvider>
					{navigation ? (
						<RetainedSearch />
					) : (
						<CaseListScreen screen={{ type: "caseList", moduleUuid }} current />
					)}
				</BuilderFormEngineProvider>
			</BuilderLocalizationProvider>
		</BlueprintDocProvider>
	</BuilderSessionContext>,
);
window.previewHiddenFieldSearch = {
	reads: () => searchReads,
	dispose: () => root.unmount(),
};
declare global {
	interface Window {
		previewHiddenFieldSearch: {
			reads(): typeof searchReads;
			dispose(): void;
		};
	}
}
