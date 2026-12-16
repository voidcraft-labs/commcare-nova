import { useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { testUuid } from "@/__tests__/helpers/uuid";
import { EditGuardProvider } from "@/components/builder/contexts/EditGuardContext";
import { ScrollRegistryProvider } from "@/components/builder/contexts/ScrollRegistryContext";
import { BuilderLocalizationProvider } from "@/components/builder/localization/BuilderLocalizationProvider";
import { __resetAttachmentCoordinatorForTests } from "@/components/preview/form/fields/attachment/attachmentClient";
import { FormScreen } from "@/components/preview/screens/FormScreen";
import { HomeScreen } from "@/components/preview/screens/HomeScreen";
import { ToastContainer } from "@/components/ui/ToastContainer";
import { buildDoc, editDoc, type FieldSpec } from "@/lib/__tests__/docHelpers";
import { planDatetimeSplit } from "@/lib/doc/datetimeSplit";
import { BlueprintDocContext } from "@/lib/doc/provider";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { NEW_APP_SETTINGS } from "@/lib/domain";
import { literal, term } from "@/lib/domain/expression/builders";
import type { Platform } from "@/lib/domain/platforms";
import {
	admittedControllerDoc,
	applyControllerEdit,
} from "@/lib/preview/engine/__tests__/fixtures/controllerDoc";
import type { EngineController } from "@/lib/preview/engine/engineController";
import {
	BuilderFormEngineProvider,
	useBuilderFormEngine,
} from "@/lib/preview/engine/provider";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import { usePreviewDevice } from "@/lib/session/hooks";
import { BuilderSessionContext } from "@/lib/session/provider";
import { createBuilderSessionStore } from "@/lib/session/store";
import {
	PREVIEW_PLATFORM_SCENARIOS,
	type PreviewPlatformFixture,
	type PreviewPlatformScenarioId,
} from "./previewPlatformScenarios";
import { MARKDOWN_LABEL_TEXT, PLATFORM_IDS } from "./previewPlatformsFixture";

/**
 * The component peer of `e2e/tests/browser/preview-platforms.spec.ts`:
 * `?scenario=<id>` mounts the scenario's fixture document running as the
 * scenario's platform, through the production form screen (or the module
 * list, for `home`), with the device that platform plays installed as the
 * running shell installs it. Search scenarios run in the search peer
 * (`preview-search-client.tsx`) instead.
 *
 * Every fixture but `screens` holds its questions in one section, so Android
 * shows them together on one section page; `screens` has no sections, so
 * Android pages it a screen at a time: a question, a group shown on one
 * screen, one in each repeat entry, an unlabeled group's questions one by
 * one, and a labeled group without `fieldList` holding a repeat the worker
 * adds to.
 */

const scenarioId = new URLSearchParams(location.search).get(
	"scenario",
) as PreviewPlatformScenarioId | null;
if (scenarioId === null || !(scenarioId in PREVIEW_PLATFORM_SCENARIOS))
	throw new Error(`No scenario named ${String(scenarioId)}.`);
const scenario = PREVIEW_PLATFORM_SCENARIOS[scenarioId];
const platform: Platform = scenario.platform;

const IDS = PLATFORM_IDS;

function inSection(label: string, children: FieldSpec[]): FieldSpec {
	return {
		kind: "section",
		id: "questions",
		uuid: testUuid("platforms-section"),
		label,
		children,
	};
}

function fieldsOf(fixture: PreviewPlatformFixture): FieldSpec[] {
	switch (fixture) {
		case "duplicate-choice-labels":
			return [
				inSection("Visit", [
					{
						uuid: IDS.choice,
						kind: "single_select",
						id: "clinic",
						label: "Clinic",
						options: [
							{ value: "east-clinic-a", label: "Riverside" },
							{ value: "east-clinic-b", label: "Riverside" },
							{ value: "shared-mobile", label: "Mobile clinic" },
						],
					},
				]),
			];
		case "datetime-picker":
			return [
				{
					kind: "datetime",
					id: "arrival_stamp",
					uuid: IDS.datetime,
					label: "Arrival stamp",
				},
				{ kind: "text", id: "review", label: "Review visit" },
			];
		case "face-photo":
			return [
				inSection("Visit", [
					{
						uuid: IDS.image,
						kind: "image",
						id: "portrait",
						label: "Portrait",
						captureSource: "face-camera",
					},
				]),
			];
		case "question-display": {
			const options = [
				{ value: "north", label: "North valley" },
				{ value: "upper", label: "Upper valley" },
				{ value: "south", label: "South ridge" },
			];
			const single = (
				id: string,
				label: string,
				choiceLayout: unknown,
			): FieldSpec => ({
				id,
				label,
				kind: "single_select",
				options,
				choiceLayout,
			});
			return [
				inSection("Visit", [
					{ kind: "secret", id: "pin", label: "Visit code", keypad: "numbers" },
					{
						kind: "secret",
						id: "address",
						uuid: IDS.address,
						label: "Private meeting place",
						addressLookup: true,
						sendTopics: ["meeting-location"],
					},
					{
						kind: "text",
						id: "city",
						label: "Meeting city",
						receiveFrom: { channel: "meeting-location", field: "city" },
					},
					{
						kind: "hidden",
						id: "recorded_city",
						uuid: IDS.addressCityCopy,
						calculate: "/data/questions/city",
					},
					{
						kind: "text",
						id: "place",
						label: "Visit place",
						hint: "Building name",
						hintPlacement: "placeholder",
						inputWidth: "medium",
					},
					{ kind: "text", id: "code", label: "Stop code", inputWidth: "short" },
					single("route", "Route", { kind: "search", matchWords: "multiword" }),
					single("market", "Market", { kind: "search", matchWords: "fuzzy" }),
					single("stage", "Stage", { kind: "buttons" }),
					single("rating", "Rating", {
						kind: "grid",
						columns: 2,
						advanceOnChoice: true,
					}),
					single("show_only", "Headings", { kind: "headings" }),
					{
						kind: "multi_select",
						id: "supplies",
						label: "Supplies",
						choiceLayout: { kind: "row-without-label" },
						options,
					},
					{
						kind: "date",
						id: "change_day",
						uuid: IDS.changeDay,
						label: "Change day",
						calendar: "gregorian-with-clear",
					},

					{
						kind: "date",
						id: "arrival",
						label: "Arrival day",
						calendar: "ethiopian",
						itemsPerRow: "2",
					},
					{
						kind: "date",
						id: "return_day",
						uuid: IDS.returnDay,
						label: "Return day",
						calendar: "nepali",
					},
					{
						kind: "date",
						id: "departure",
						label: "Departure day",
						hint: "Ask the driver",
						hintPlacement: "hidden-on-web",
					},
					{
						kind: "time",
						id: "clock",
						label: "Arrival time",
						clock: "twelve-hour",
					},
					{
						kind: "image",
						id: "signature_photo",
						label: "Witness image",
						webSignature: true,
						itemsPerRow: "2",
					},
					{
						kind: "image",
						id: "photo",
						label: "Door photo",
						captureSource: "camera",
					},
					{
						kind: "audio",
						id: "voice",
						label: "Visit recording",
						pauseRecording: true,
					},
					{
						kind: "video",
						id: "clip",
						label: "Arrival clip",
						captureSource: "camera",
					},
					{
						kind: "label",
						id: "ready",
						label: "[Ready](https://example.org)",
						banner: "good",
					},
					{ kind: "label", id: "check", label: "Check", banner: "caution" },
					{
						kind: "label",
						id: "absent",
						label: "Device note",
						banner: "hidden",
					},
					{
						kind: "group",
						id: "details",
						label: "Visit details",
						collapse: "closed",
						border: true,
						children: [
							{
								kind: "text",
								id: "address_line",
								label: "House number",
								textAlignment: "right",
								itemsPerRow: "2",
							},
						],
					},
					{
						kind: "group",
						id: "tally",
						label: "Tally",
						compact: true,
						children: [
							{
								kind: "int",
								id: "people",
								label: "People at the visit",
								hint: "Count adults and children",
							},
						],
					},
				]),
				{
					kind: "section",
					id: "review",
					label: "Review",
					children: [
						{ kind: "label", id: "review_visit", label: "Review this visit" },
					],
				},
			];
		}
		case "android-app":
			return [
				{
					kind: "repeat",
					uuid: testUuid("platforms-visits"),
					id: "visits",
					label: "Visit",
					repeat_mode: "count_bound",
					repeat_count: "2",
					children: [
						{
							kind: "group",
							id: "details",
							label: "Details",
							fieldList: true,
							children: [
								{
									kind: "text",
									uuid: IDS.meter,
									id: "meter",
									label: "Meter",
									default_value: "'prior'",
									androidApp: {
										kind: "open-app",
										action: "org.example.MEASURE",
										send: [
											{ name: "unit", value: term(literal("gallons")) },
											{ name: "unit", value: term(literal("litres")) },
										],
										receive: [
											{ name: "quantity", question: IDS.reading },
											{ name: "quantity", question: IDS.name },
											{ name: "photo", question: IDS.image },
										],
									},
								},
								{
									kind: "int",
									uuid: IDS.verify,
									id: "verify",
									label: "Check meter",
									default_value: "7",
									androidApp: { kind: "use-question", question: IDS.meter },
								},
								{
									kind: "int",
									uuid: IDS.reading,
									id: "count",
									label: "Quantity",
									default_value: "5",
								},
								{
									kind: "text",
									uuid: IDS.name,
									id: "reading_text",
									label: "Reading as text",
									default_value: "'five'",
								},
								{
									kind: "image",
									uuid: IDS.image,
									id: "photo",
									label: "Meter photo",
								},
							],
						},
					],
				},
			];
		case "android-app-required":
			return [
				{
					kind: "text",
					uuid: IDS.meter,
					id: "meter",
					label: "Meter",
					required: "true()",
					androidApp: {
						kind: "open-app",
						action: "org.example.MEASURE",
						send: [],
						receive: [],
					},
				},
			];
		case "questions":
			return [
				inSection("Questions", [
					{ uuid: IDS.place, kind: "geopoint", id: "place", label: "Place" },
					{ uuid: IDS.code, kind: "barcode", id: "code", label: "Code" },
					{
						uuid: IDS.phone,
						kind: "text",
						id: "phone",
						label: "Phone",
						keypad: "numbers",
					},
					/* What the form holds for the phone answer: a refused answer
					 * leaves the earlier one here. */
					{
						uuid: IDS.phoneHeld,
						kind: "hidden",
						id: "phone_held",
						calculate: "#form/questions/phone",
					},
					{
						uuid: IDS.name,
						kind: "text",
						id: "name",
						label: "Name",
						hint: "Use **bold** words",
						help: "Ask for the **full** name",
						validate: ". != 'bad'",
						validate_msg: "Not **bad**",
					},
					{
						uuid: IDS.note,
						kind: "text",
						id: "note",
						label: "Note",
						help_media: { image: IDS.helpImage },
					},
					{
						/* Written with formatting off; Web Apps formats every
						 * help text anyway. */
						uuid: IDS.plainHelp,
						kind: "text",
						id: "plain_help",
						label: "Plain help",
						help: "Ask for the **full** name",
						plainHelp: true,
					},
					{
						uuid: IDS.choice,
						kind: "single_select",
						id: "choice",
						label: "Choice",
						options: [
							{ value: "yes", label: "**Bold** yes" },
							{ value: "no", label: "No" },
							/* Written with formatting off; Web Apps formats every
							 * choice anyway. */
							{ value: "maybe", label: "*Plain* maybe", plainLabel: true },
						],
					},
					{
						kind: "group",
						id: "details",
						label: "Details",
						children: [{ kind: "text", id: "inside", label: "Inside" }],
					},
					/* The image in the label is drawn only where the label renders
					 * images, which Android does not; Web Apps never sees it. */
					...(platform === "android"
						? [
								{
									kind: "label" as const,
									id: "markdown",
									label: MARKDOWN_LABEL_TEXT,
								},
							]
						: []),
				]),
			];
		case "sections":
			return [
				{
					kind: "section",
					id: "about",
					label: "About you",
					children: [
						{
							uuid: IDS.name,
							kind: "text",
							id: "name",
							label: "Name",
							required: "true()",
						},
					],
				},
				{
					kind: "section",
					id: "visit",
					label: "Your visit",
					children: [
						{ uuid: IDS.note, kind: "text", id: "note", label: "Note" },
					],
				},
			];
		case "screens":
			return [
				{
					uuid: IDS.name,
					kind: "text",
					id: "name",
					label: "Name",
					required: "true()",
				},
				{
					kind: "repeat",
					id: "visits",
					label: "Visits",
					repeat_mode: "user_controlled",
					children: [
						{
							kind: "group",
							id: "details",
							label: "Details",
							fieldList: true,
							children: [{ kind: "text", id: "note", label: "Note" }],
						},
					],
				},
				/* Everything after the repeat hides for the name Quick, so the
				 * repeat prompt then has nothing after it. The group is
				 * unlabeled (below), so it is transparent to Android's screens. */
				{
					kind: "group",
					id: "rest",
					relevant: "/data/name != 'Quick'",
					children: [
						{
							kind: "group",
							id: "household",
							label: "Household",
							fieldList: true,
							children: [
								{ kind: "text", id: "adults", label: "Adults" },
								{ kind: "text", id: "children", label: "Children" },
							],
						},
						{
							kind: "group",
							id: "extras",
							children: [
								{ kind: "text", id: "first_extra", label: "First extra" },
								{ kind: "text", id: "second_extra", label: "Second extra" },
							],
						},
						/* Labeled without `fieldList`: a repeat the worker adds
						 * to cannot sit in a group shown on one screen. */
						{
							kind: "group",
							id: "stock",
							label: "Stock",
							children: [
								{
									kind: "repeat",
									id: "items",
									label: "Items",
									repeat_mode: "user_controlled",
									children: [{ kind: "text", id: "item", label: "Item" }],
								},
							],
						},
						{ kind: "text", id: "wrap_up", label: "Wrap up" },
					],
				},
			];
		case "media":
			return [
				inSection("Media", [
					{
						uuid: IDS.image,
						kind: "image",
						id: "photo",
						label: "Photo",
						...(scenarioId?.startsWith("image-size-") && { maxDimension: 15 }),
					},
					{ kind: "audio", id: "voice", label: "Voice" },
					{ kind: "video", id: "clip", label: "Clip" },
					{
						uuid: IDS.choice,
						kind: "single_select",
						id: "choice",
						label: "Choice",
						options: [
							{
								value: "yes",
								label: "Yes",
								media: { image: IDS.choiceImage },
							},
							{ value: "no", label: "No" },
						],
					},
				]),
			];
		case "label-texts":
			return [
				inSection("Visit", [
					{
						kind: "text",
						id: "full_name",
						label: "Name",
						plainLabel: true,
						extended_text: "Full name of the person",
						qr_code: "household-12",
						spoken_text: "Say the full name",
					},
				]),
			];
		case "home":
			return [{ kind: "text", id: "note", label: "Note" }];
		case "menu-icons":
			throw new Error("Navigation icons run in the menu icon peer.");
		case "search":
			throw new Error(
				"Search scenarios run in the search peer, preview-search-client.tsx.",
			);
	}
}

const fixture = buildDoc({
	appId: "native-platforms",
	appName: "Platforms",
	...(scenario.fixture.startsWith("android-app") && {
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "android" as const },
	}),
	modules: [
		{
			uuid: IDS.module,
			name: "Visits",
			forms: [
				{
					uuid: IDS.form,
					name: "Visit",
					type: "survey",
					fields: fieldsOf(scenario.fixture),
				},
			],
		},
	],
});
const built = editDoc(fixture, (built) => {
	if (scenario.fixture === "home") built.logo = IDS.logo;
	if (
		scenarioId === "menu-grid-android" ||
		scenarioId === "menu-grid-web-apps"
	) {
		built.appSettings.firstMenuLayout = "grid";
		built.modules[IDS.module].audioLabel = IDS.menuSound;
	}
	/* A group's label is optional and the fixture builder gives every group
	 * one; the screens fixture's `rest` and `extras` are unlabeled. */
	if (scenario.fixture === "screens")
		for (const field of Object.values(built.fields))
			if (
				field.kind === "group" &&
				(field.id === "rest" || field.id === "extras")
			)
				delete field.label;
});
const doc = admittedControllerDoc(built);
const docStore = createBlueprintDocStore();
docStore.getState().load(doc);
if (scenarioId === "datetime-picker-web-apps") {
	const split = planDatetimeSplit(docStore.getState().doc, IDS.datetime);
	if (!split.ok) throw new Error(split.message);
	applyControllerEdit(docStore, [
		...split.mutations,
		{ kind: "setAppSettings", settings: { runsOnlyOn: "web-apps" } },
	]);
}
docStore.getState().startTracking();
const session = createBuilderSessionStore({
	appId: doc.appId,
	projectId: "project-a",
	role: "editor",
	canEdit: true,
});
session.getState().setPreviewPlatform(platform);
/* The module list is the screen the home scenario reads, past Android's
 * device home. */
session.getState().setPreviewing(true, { atHome: false });

let controller: EngineController | undefined;
function Capture() {
	const current = useBuilderFormEngine();
	/* The running shell installs the device it plays; this peer mounts the
	 * form screen alone, so it installs it the same way. */
	const device = usePreviewDevice();
	useLayoutEffect(() => {
		current.setPreviewDevice(device);
	}, [current, device]);
	useEffect(() => {
		controller = current;
		return () => {
			controller = undefined;
		};
	}, [current]);
	return null;
}

const element = document.getElementById("root");
if (!element) throw new Error("Missing root");
element.style.height = "calc(100vh - 32px)";
const root = createRoot(element);
pushBuilderHistory(
	scenario.fixture === "home"
		? `/build/${doc.appId}`
		: `/build/${doc.appId}/${IDS.module}/${IDS.form}`,
);
root.render(
	<BuilderSessionContext value={session}>
		<BlueprintDocContext value={docStore}>
			<BuilderLocalizationProvider>
				<BuilderFormEngineProvider>
					<Capture />
					<ScrollRegistryProvider>
						<EditGuardProvider>
							{scenario.fixture === "home" ? (
								<HomeScreen />
							) : (
								<FormScreen
									screen={{
										type: "form",
										moduleUuid: IDS.module,
										formUuid: IDS.form,
									}}
								/>
							)}
						</EditGuardProvider>
					</ScrollRegistryProvider>
				</BuilderFormEngineProvider>
			</BuilderLocalizationProvider>
		</BlueprintDocContext>
	</BuilderSessionContext>,
);
const toasts = document.createElement("div");
document.body.append(toasts);
const toastRoot = createRoot(toasts);
toastRoot.render(<ToastContainer />);

window.previewPlatforms = {
	answer: (uuid) => controller?.store.getState()[uuid]?.value,
	async setAnswer(uuid, value) {
		return (await controller?.onValueChangeAsync(uuid, value)) === true;
	},
	setPlatform(next) {
		session.getState().setPreviewPlatform(next);
	},
	async settled() {
		await controller?.awaitSettled();
	},
	async dispose() {
		const owned = controller;
		root.unmount();
		toastRoot.unmount();
		await owned?.awaitSettled();
		await __resetAttachmentCoordinatorForTests();
	},
};
declare global {
	interface Window {
		previewPlatforms: {
			answer(uuid: string): string | undefined;
			setAnswer(uuid: string, value: string): Promise<boolean>;
			/** Plays `next` as the builder's platform switch does. */
			setPlatform(next: Platform): void;
			settled(): Promise<void>;
			dispose(): Promise<void>;
		};
	}
}
