import { useState } from "react";
import { createRoot } from "react-dom/client";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	BuilderLocalizationProvider,
	useBuilderLanguage,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { CaseListScreen } from "@/components/preview/screens/CaseListScreen";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	calculatedColumn,
	phoneColumn,
	plainColumn,
	proseText,
} from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { eq, literal, sessionUser, term } from "@/lib/domain/expression";
import { admittedControllerDoc } from "@/lib/preview/engine/__tests__/fixtures/controllerDoc";
import { BuilderFormEngineProvider } from "@/lib/preview/engine/provider";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";
import {
	configureSeveralCasePopulation,
	unavailableColumnUuid,
} from "./preview-cases-boundary";

const moduleUuid = testUuid("native-cases-module");
export const longModuleName =
	"CommunityFollowUpAndMedicationAdministrationResultsForTheNorthernServiceArea";
export const longFormName =
	"CompleteTheCommunityFollowUpAndMedicationReconciliationWorkflow";
function fixture(count: number) {
	const columns = [
		plainColumn(testUuid("native-case-name"), "case_name", "Name"),
		phoneColumn(testUuid("native-case-phone"), "phone", "Phone"),
		calculatedColumn(unavailableColumnUuid, "Status", term(literal(""))),
		...Array.from({ length: Math.max(0, count - 3) }, (_, index) =>
			plainColumn(
				testUuid(`native-case-column-${index + 4}`),
				`field_${index + 4}`,
				`Field ${index + 4}`,
			),
		),
	];
	const built = buildDoc({
		appId: "native-cases",
		appName: "Case layout",
		caseTypes: [
			{
				name: "patient",
				properties: [
					{ name: "case_name", label: proseText("Name"), data_type: "text" },
					{ name: "phone", label: proseText("Phone"), data_type: "text" },
					...Array.from({ length: 5 }, (_, index) => ({
						name: `field_${index + 4}`,
						label: proseText(`Field ${index + 4}`),
						data_type: "text" as const,
					})),
				],
			},
		],
		modules: [
			{
				uuid: moduleUuid,
				name: longModuleName,
				caseType: "patient",
				caseListConfig: {
					columns,
					searchInputs: [],
					...(count < 0
						? { selection: { kind: "multiple" as const, maximum: 3 } }
						: {}),
				},
				forms: [
					{
						name: longFormName,
						type: "followup",
						fields: [{ kind: "text", id: "notes", label: "Notes" }],
					},
					{
						name: "Close case",
						type: "close",
						fields: [{ kind: "text", id: "notes", label: "Notes" }],
						/* -2: a condition on the worker's place, which a member
						 * assigned nowhere lacks, so Core fails the menu. */
						...(count === -2
							? {
									displayCondition: eq(
										term(sessionUser("commcare_location_id")),
										literal("clinic"),
									),
								}
							: {}),
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.localization = {
			sourceLanguage: "eng",
			defaultLanguage: "eng",
			languageOrder: ["eng", "spa"],
			wireCodes: { eng: "en", spa: "es" },
			translations: { spa: {} },
		};
		if (count < 0) {
			doc.appSettings.formMenuLayout = "grid";
			const followup = Object.values(doc.forms).find(
				(form) => form.type === "followup",
			);
			if (!followup)
				throw new Error(
					"The several-case fixture requires its follow-up command.",
				);
			followup.icon = builtinIconRef("record_vitals");
		}
	});
	return admittedControllerDoc(doc);
}
function LanguageButtons() {
	const { selectLanguage } = useBuilderLanguage();
	return (
		<div>
			<button type="button" onClick={() => selectLanguage("eng")}>
				English
			</button>
			<button type="button" onClick={() => selectLanguage("spa")}>
				Español
			</button>
		</div>
	);
}
const session = createBuilderSessionStore({
	appId: "native-cases",
	projectId: "native-project",
	role: "editor",
	canEdit: true,
});
session.getState().setPreviewing(true);
let setCount: (count: number) => void = () => {
	throw new Error("Case layout is not mounted");
};
function Surface() {
	const [count, updateCount] = useState(3);
	setCount = updateCount;
	return (
		<BuilderSessionContext value={session}>
			<BlueprintDocProvider
				key={count}
				appId="native-cases"
				initialDoc={fixture(count)}
			>
				<BuilderLocalizationProvider>
					<LanguageButtons />
					<BuilderFormEngineProvider>
						<CaseListScreen screen={{ type: "caseList", moduleUuid }} current />
					</BuilderFormEngineProvider>
				</BuilderLocalizationProvider>
			</BlueprintDocProvider>
		</BuilderSessionContext>
	);
}
const element = document.getElementById("root");
if (!element) throw new Error("Missing root");
element.style.maxWidth = "1200px";
element.style.padding = "0";
const root = createRoot(element);
pushBuilderHistory(`/build/native-cases/${moduleUuid}/results`);
root.render(<Surface />);
window.previewCasesAudit = {
	setCount,
	several() {
		configureSeveralCasePopulation();
		setCount(-1);
	},
	severalReadingThePlace() {
		configureSeveralCasePopulation();
		setCount(-2);
	},
	target: () => session.getState().previewCaseTarget,
	refresh() {
		session.getState().beginAccessRefresh();
		session.getState().resetProjectScope();
		session.getState().applyAccessSnapshot({
			projectId: "next-project",
			role: "editor",
			canEdit: true,
		});
	},
	dispose: () => root.unmount(),
};
// Call the current React setter after the first render commits.
window.previewCasesAudit.setCount = (count) => setCount(count);
declare global {
	interface Window {
		previewCasesAudit: {
			setCount(count: number): void;
			several(): void;
			severalReadingThePlace(): void;
			target(): import("@/lib/session/types").PreviewCaseTarget | undefined;
			refresh(): void;
			dispose(): void;
		};
	}
}
