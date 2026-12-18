import { useState } from "react";
import { createRoot } from "react-dom/client";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	BuilderLocalizationProvider,
	useBuilderLanguage,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { SearchInputForm } from "@/components/preview/shared/SearchInputForm";
import { DatePicker } from "@/components/shadcn/date-picker";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import {
	availableLookupContext,
	DESTINATIONS_LOOKUP,
} from "@/lib/__tests__/lookupFixtures";
import { BlueprintDocContext } from "@/lib/doc/provider";
import { createBlueprintDocStore } from "@/lib/doc/store";
import {
	hiddenSearchInputDef,
	lookupRowIdSchema,
	plainColumn,
	proseText,
	type SearchInputDef,
	simpleSearchInputDef,
} from "@/lib/domain";
import { eq, input, literal, term } from "@/lib/domain/expression";
import { admittedControllerDoc } from "@/lib/preview/engine/__tests__/fixtures/controllerDoc";
import {
	previewAsMe,
	previewSessionValues,
} from "@/lib/preview/engine/identity";
import { previewLookupData } from "@/lib/preview/engine/lookupEvaluation";
import { serverPreviewDevice } from "@/lib/preview/engine/previewDevice";
import { useSearchInputRunState } from "@/lib/preview/hooks/useSearchInputRunState";
import {
	previewPlatformRules,
	searchScreenHeading,
} from "@/lib/preview/platform";

import { BuilderSessionProvider } from "@/lib/session/provider";

const languageJourney = new URLSearchParams(window.location.search).has(
	"language",
);
/* `?platform=android` plays Android's search screen (the barcode field
 * scans, no hints, the search action's label as the heading); `?platform=
 * web-apps` plays Web Apps'. Either names the screen's title, description
 * and a hint on the name field; without it the form plays an app that runs
 * on both, with no heading. */
const platformParam = new URLSearchParams(window.location.search).get(
	"platform",
);
const platform =
	platformParam === "android" || platformParam === "web-apps"
		? platformParam
		: undefined;
const platformRules =
	platform === undefined ? undefined : previewPlatformRules(platform);

const rangeSpelling = new URLSearchParams(window.location.search).get("range");
/* `?blank` lets the name field search for blank too. */
const searchesForBlank = new URLSearchParams(window.location.search).has(
	"blank",
);
/* `?hidden` pairs a hidden text prompt with a calculated hidden value.
 * Web Apps posts both without drawing either. Android lets the worker edit both. */
const hiddenField = new URLSearchParams(window.location.search).has("hidden");
/* `?unmessaged` requires the name with no message and checks the barcode with
 * no message of its own. */
const unmessaged = new URLSearchParams(window.location.search).has(
	"unmessaged",
);
const addressUuid = testUuid("search-address");
const addressBlank = new URLSearchParams(window.location.search).has(
	"address-blank",
);
const requiredAddressReceiver =
	new URLSearchParams(window.location.search).get("address-blank") === "text";
/* `?address-blank=hidden` adds two fields Web Apps does not draw, filled from
 * the address and searching for blank: an area typed as text and a sector
 * chosen from a list. */
const hiddenAddressReceivers =
	new URLSearchParams(window.location.search).get("address-blank") === "hidden";
const addressPicker =
	addressBlank || new URLSearchParams(window.location.search).has("address");
const repeatedHeadings = new URLSearchParams(window.location.search).has(
	"repeated-headings",
);
const firstHeading = testUuid("first-search-heading");
const searchInputGroups = repeatedHeadings
	? [
			{
				uuid: firstHeading,
				label: "Visit details",
				sharedHeadingKey: firstHeading,
			},
			{ uuid: testUuid("middle-search-heading"), label: "Patient details" },
			{
				uuid: testUuid("last-search-heading"),
				label: "Visit details",
				sharedHeadingKey: firstHeading,
			},
		]
	: undefined;
const inputs: SearchInputDef[] = [
	...(addressPicker
		? [
				{
					kind: "address" as const,
					type: "address" as const,
					uuid: addressUuid,
					name: "address",
					label: "Find an address",
					excludeFromRequest: true as const,
					...(addressBlank && { allowBlank: true as const }),
				},
			]
		: []),
	simpleSearchInputDef(
		testUuid("search-barcode"),
		"barcode",
		"Barcode",
		"barcode",
		"barcode",
		unmessaged
			? {
					validation: {
						rule: eq(input(testUuid("search-barcode")), literal("123")),
					},
				}
			: undefined,
	),
	simpleSearchInputDef(
		testUuid("search-name"),
		"case_name",
		"Patient name",
		"text",
		"case_name",
		{
			...(platform !== undefined && { hint: "First or last name" }),
			...(addressPicker && {
				addressReceiver: {
					kind: "address" as const,
					source: addressUuid,
					parts: ["us_state" as const, "city" as const],
				},
			}),
			...((searchesForBlank || requiredAddressReceiver) && {
				allowBlank: true as const,
			}),
			...(requiredAddressReceiver && {
				required: { message: "Enter a patient name or include blank names." },
			}),
			...(unmessaged && { required: { noMessage: true as const } }),
		},
	),
	simpleSearchInputDef(
		testUuid("search-period"),
		"registered",
		"Registered",
		"date-range",
		"registered",
		rangeSpelling
			? {
					default: {
						kind: "term",
						term: { kind: "literal", value: rangeSpelling },
					},
				}
			: undefined,
	),
	...(addressBlank
		? [
				simpleSearchInputDef(
					testUuid("search-address-region"),
					"region",
					"District",
					"select",
					"region",
					{
						allowBlank: true,
						options: DESTINATIONS_LOOKUP.optionsSource,
						addressReceiver: {
							kind: "address",
							source: addressUuid,
							parts: ["city"],
						},
					},
				),
			]
		: []),
	...(hiddenAddressReceivers
		? [
				simpleSearchInputDef(
					testUuid("search-address-area"),
					"area",
					"Area",
					"text",
					"area",
					{
						allowBlank: true,
						hidden: true,
						addressReceiver: {
							kind: "address",
							source: addressUuid,
							parts: ["city"],
						},
					},
				),
				simpleSearchInputDef(
					testUuid("search-address-sector"),
					"sector",
					"Sector",
					"select",
					"sector",
					{
						allowBlank: true,
						hidden: true,
						options: DESTINATIONS_LOOKUP.optionsSource,
						addressReceiver: {
							kind: "address",
							source: addressUuid,
							parts: ["city"],
						},
					},
				),
			]
		: []),
	...(hiddenField
		? [
				hiddenSearchInputDef(
					testUuid("search-local-zone"),
					"zone",
					"Local zone",
					term(literal("east")),
				),
				simpleSearchInputDef(
					testUuid("search-region"),
					"region",
					"Region",
					"text",
					"region",
					{
						hidden: true,
						default: {
							kind: "term",
							term: { kind: "literal", value: "north" },
						},
					},
				),
			]
		: []),
].map((input, index) =>
	searchInputGroups === undefined
		? input
		: { ...input, group: searchInputGroups[index]?.uuid },
);
const caseType = {
	name: "patient",
	properties: [
		{
			name: "barcode",
			label: proseText("Barcode"),
			data_type: "text" as const,
		},
		{ name: "case_name", label: proseText("Name"), data_type: "text" as const },
		{
			name: "registered",
			label: proseText("Registered"),
			data_type: "date" as const,
		},
		{ name: "region", label: proseText("Region"), data_type: "text" as const },
		{ name: "area", label: proseText("Area"), data_type: "text" as const },
		{ name: "sector", label: proseText("Sector"), data_type: "text" as const },
	],
};
const moduleUuid = testUuid("native-search-module");
const built = buildDoc({
	appId: "native-search",
	caseTypes: [caseType],
	modules: [
		{
			uuid: moduleUuid,
			name: "Search",
			caseType: caseType.name,
			caseListConfig: {
				columns: [
					plainColumn(testUuid("native-search-name"), "case_name", "Name"),
				],
				searchInputs: inputs,
				...(searchInputGroups !== undefined && { searchInputGroups }),
			},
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
const doc = editDoc(built, (doc) => {
	doc.localization = {
		sourceLanguage: "eng",
		defaultLanguage: "eng",
		languageOrder: ["eng", "spa", "eng-GB"],
		wireCodes: { eng: "en", spa: "es", "eng-GB": "eng-gb" },
		translations: { spa: {}, "eng-GB": {} },
	};
});
const docStore = createBlueprintDocStore();
const { tableId, definition, valueColumnId, labelColumnId } =
	DESTINATIONS_LOOKUP;
docStore
	.getState()
	.load(
		admittedControllerDoc(
			doc,
			addressBlank ? availableLookupContext([definition]) : undefined,
		),
	);
const environment = {
	doc,
	moduleUuid,
	...(addressBlank && {
		lookup: previewLookupData({
			projectRevision: "1",
			definitions: [definition],
			rowsByTable: new Map([
				[
					tableId,
					[
						{
							id: lookupRowIdSchema.parse(
								"01912d68-783e-7000-8000-00000000d001",
							),
							values: { [valueColumnId]: "0", [labelColumnId]: "Plain" },
						},
						{
							id: lookupRowIdSchema.parse(
								"01912d68-783e-7000-8000-00000000d002",
							),
							values: { [valueColumnId]: "1", [labelColumnId]: "Example Town" },
						},
					],
				],
			]),
		}),
	}),
};
const SEARCH_DEVICE = serverPreviewDevice({
	platform: platform ?? "web-apps",
	appLanguage: "en",
});

function SearchHeading({
	rules,
}: {
	rules: Parameters<typeof searchScreenHeading>[0];
}) {
	const { title, subtitle } = searchScreenHeading(rules, {
		title: "Find a patient",
		subtitle: "Search by name or barcode",
	});
	return (
		<header>
			<h1>{title}</h1>
			{subtitle !== undefined && <p>{subtitle}</p>}
		</header>
	);
}

function Surface({ revision }: { revision: number }) {
	const { selectLanguage } = useBuilderLanguage();
	const [authoringDate, setAuthoringDate] = useState("2024-01-15");
	const session = previewSessionValues(
		previewAsMe({ id: "worker", name: "Worker", email: "worker@example.org" }),
		SEARCH_DEVICE,
	);
	const run = useSearchInputRunState({
		scopeKey: "native-search",
		rules: platformRules,
		searchInputs: inputs,
		environment,
		session,
	});
	return (
		<main style={{ padding: 12 }} data-render-revision={revision}>
			{languageJourney && (
				<>
					<button type="button" onClick={() => selectLanguage("eng")}>
						English
					</button>
					<button type="button" onClick={() => selectLanguage("spa")}>
						Español
					</button>
					<button type="button" onClick={() => selectLanguage("eng-GB")}>
						English UK
					</button>
					<DatePicker
						aria-label="Authoring date"
						value={authoringDate}
						onValueChange={setAuthoringDate}
					/>
				</>
			)}
			{platformRules !== undefined && <SearchHeading rules={platformRules} />}
			<SearchInputForm
				platformRules={platformRules}
				caseType={caseType}
				searchInputs={inputs}
				searchInputGroups={searchInputGroups}
				environment={environment}
				{...(addressBlank && { session })}
				value={run.draft}
				openingAnswers={run.openingAnswers}
				widgetAnswers={run.widgetAnswers}
				onChange={run.changeDraft}
				onSubmit={run.submit}
			/>
			<output aria-label="Submitted search">
				{JSON.stringify(Object.fromEntries(run.submitted))}
			</output>
		</main>
	);
}
const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing root");
const root = createRoot(rootElement);
let revision = 0;
function renderSurface() {
	return (
		<BlueprintDocContext value={docStore}>
			<BuilderSessionProvider>
				<BuilderLocalizationProvider>
					<Surface revision={revision} />
				</BuilderLocalizationProvider>
			</BuilderSessionProvider>
		</BlueprintDocContext>
	);
}
root.render(renderSurface());
window.previewSearchAudit = {
	rerender() {
		revision += 1;
		root.render(renderSurface());
	},
	dispose() {
		root.unmount();
	},
};
declare global {
	interface Window {
		previewSearchAudit: { rerender(): void; dispose(): void };
	}
}
