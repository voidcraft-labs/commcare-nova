/**
 * What makes each string CommCare HQ's build generates, and where Nova holds an
 * override of it.
 *
 * HQ registers one key pattern per generated string (`id_strings.py::REGEXES`,
 * the surface's `app-string-id:` items) and yields the strings themselves in
 * `app_strings.py::_create_custom_app_strings` and its helpers. A builder can
 * override any of them on HQ's Bulk App Translations and UI translations pages,
 * and HQ's build writes the override last
 * (`app_strings.py::SelectKnownAppStrings.app_strings_parts`). A runtime reads
 * an app string only where the suite names its locale (Core's
 * `suite/model/Text.java::evaluate`) or, for a form's Submit button, where
 * Formplayer spells the key from the active command
 * (`MenuSessionRunnerService.java::generateFormEntrySession`).
 *
 * Each row names one pattern's producer and the place Nova holds an override
 * of what it yields:
 *
 * - `wording`: Nova's build writes the key, and one of the generated wording
 *   roles (`lib/domain/generatedWording.ts::generatedWordingRoles`) owns it
 *   (`generatedWording.ts::generatedWordingKeys` and the case list emitters
 *   register it). An override is that output's wording.
 * - `file`: the key holds a file path a media map or an image map writes; the
 *   override is judged by the file a worker is shown there
 *   (`reader/assemble.ts::mediaKeyReading`, `reader/menus/navMedia.ts`).
 * - `unread`: HQ's build may write the key, and no suite names it and no
 *   runtime spells it, so an override changes nothing a worker or a page sees.
 * - `feature`: only a feature the manifest refuses yields or reads the key,
 *   so in every app Nova reads no screen reads it.
 * - `target`: the key is the project space's own (`appStringKeys.ts::translationKeyOwner`).
 *
 * `spells` lists the keys the producer can yield, as patterns, where HQ's
 * pattern is wider than its producer (a pattern is matched at the key's
 * start, and `*` is any text); absent, the pattern is its own spelling. A key
 * is the producer's where a pattern of its `spells` spells the key whole
 * (`appStringKeys.ts::generatedAppStringPatternSpells`).
 */

import type { GeneratedWordingRole } from "@/lib/domain/generatedWording";
import { generatedAppStringPatternSpells } from "./appStringKeys";

export type GeneratedStringProducer =
	| {
			readonly kind: "wording";
			readonly producer: string;
			readonly roles: readonly GeneratedWordingRole[];
			readonly spells?: readonly string[];
	  }
	| {
			readonly kind: "file";
			readonly producer: string;
			readonly roles?: readonly GeneratedWordingRole[];
			readonly spells?: readonly string[];
	  }
	| {
			readonly kind: "unread";
			readonly producer: string;
			readonly why: string;
			readonly spells?: readonly string[];
	  }
	| {
			readonly kind: "feature";
			readonly producer: string;
			/** The manifest entries that refuse the feature. */
			readonly entries: readonly string[];
			readonly spells?: readonly string[];
	  }
	| { readonly kind: "target"; readonly why: string };

const COLUMN_ROLES = [
	"caseRows",
	"caseDetails",
	"searchRows",
	"searchDetails",
] as const satisfies readonly GeneratedWordingRole[];

const MOBILE_UCR = [
	"menus-and-case-lists/reportmodule-mobile-ucr-and-all-of-report-configs",
];
const GRAPH = ["menus-and-case-lists/22-graph"];

/** Every generated pattern of HQ's, by its surface spelling (`#` digits, `*` any text). */
export const GENERATED_STRING_PRODUCERS: Readonly<
	Record<string, GeneratedStringProducer>
> = {
	"homescreen.title": {
		kind: "wording",
		producer:
			"app_strings.py::_create_custom_app_strings (id_strings.homescreen_title, the app's name)",
		roles: ["homescreenTitle"],
	},
	"app.display.name": {
		kind: "wording",
		producer:
			"app_strings.py::_create_custom_app_strings (id_strings.app_display_name, the app's name)",
		roles: ["appDisplayName"],
	},
	"lang.current": {
		kind: "wording",
		producer:
			"app_strings.py::_create_custom_app_strings (id_strings.current_language), read only as a calculated column's $lang (detail_screen.py::FormattedDetailColumn.variables)",
		roles: ["detailLanguage"],
	},
	"cchq.case": {
		kind: "wording",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, the title of every case and search detail (id_strings.detail_title_locale)",
		roles: ["caseTitle"],
	},
	"cchq.referral": {
		kind: "unread",
		producer: "id_strings.REGEX_DEFAULT_VALUES",
		why: "Only a detail whose type starts with `referral` is titled with it (id_strings.detail_title_locale), and no module's details are of such a type (ModuleDetailsMixin.get_details names `ref_short` and `ref_long`, which suite_xml/sections/details.py::DetailContributor never builds).",
	},
	"m#.*.title": {
		kind: "unread",
		producer: "id_strings.detail_title_locale",
		why: "The id function returns `cchq.case` or `cchq.referral`, never a key of this pattern.",
		spells: [],
	},
	"m#.*.tab.#.title": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.detail_tab_title_locale)",
		roles: ["caseDetailTabTitle", "searchDetailTabTitle"],
	},
	"m#.*.*_*_#.header": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.detail_column_header_locale: each column, and each sort-only order with display values)",
		roles: [...COLUMN_ROLES, "caseSortName", "searchSortName"],
	},
	"m#.*.*_*_*.enum.*": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.detail_column_enum_variable: each mapped value; an image map's value is a file path)",
		roles: COLUMN_ROLES,
	},
	"m#.*.*_*_*.alt_text.*": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.detail_column_alt_text_variable, an image map's or clickable icon's description)",
		roles: COLUMN_ROLES,
	},
	"m#.*.*_*_*.graph.a.#": {
		kind: "feature",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.graph_annotation, a `graph` column)",
		entries: GRAPH,
	},
	"m#.*.*_*_*.graph.key.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.graph_configuration, a `graph` column)",
		entries: GRAPH,
	},
	"m#.*.*_*_*.graph.series_#.key.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.graph_series_configuration, a `graph` column)",
		entries: GRAPH,
	},
	"m#.*.graph.a.#": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.mobile_ucr_annotation)",
		entries: MOBILE_UCR,
	},
	"m#.*.graph.key.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.mobile_ucr_configuration)",
		entries: MOBILE_UCR,
	},
	"m#.*.graph.series_#.key.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.mobile_ucr_series_configuration)",
		entries: MOBILE_UCR,
	},
	"m#_no_items_text": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.no_items_text_detail)",
		roles: ["emptyList"],
	},
	"m#_select_text": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.select_text_detail)",
		roles: ["selectCase"],
	},
	"modules.m#": {
		kind: "wording",
		producer:
			"app_strings.py::_create_custom_app_strings (id_strings.module_locale)",
		roles: ["menuTitle", "registrationMenuTitle"],
	},
	"modules.m#.*": {
		kind: "wording",
		producer:
			"app_strings.py::_create_icon_audio_app_strings (id_strings.module_custom_icon_locale; CustomIcon.form is always `badge`)",
		roles: ["menuBadgeText"],
		spells: ["modules.m#.badge"],
	},
	"modules.m#.icon": {
		kind: "file",
		producer:
			"app_strings.py::_create_icon_audio_app_strings (id_strings.module_icon_locale)",
	},
	"modules.m#.audio": {
		kind: "file",
		producer:
			"app_strings.py::_create_icon_audio_app_strings (id_strings.module_audio_locale)",
	},
	"forms.m#f#": {
		kind: "wording",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_locale)",
		roles: ["formTitle"],
	},
	"forms.m#f#.*": {
		kind: "wording",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_custom_icon_locale; CustomIcon.form is always `badge`)",
		roles: ["formBadgeText"],
		spells: ["forms.m#f#.badge"],
	},
	"forms.m#f#.icon": {
		kind: "file",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_icon_locale)",
	},
	"forms.m#f#.audio": {
		kind: "file",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_audio_locale)",
	},
	"forms.m#f#.submit_label": {
		kind: "wording",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_submit_label_locale), which Formplayer spells from the active command (MenuSessionRunnerService.java::generateFormEntrySession)",
		roles: ["submitButton"],
	},
	"forms.m#f#.submit_notification_label": {
		kind: "unread",
		producer:
			"app_strings.py::_create_forms_app_strings (id_strings.form_submit_notification_label_locale)",
		why: "No suite names it and no runtime spells it; HQ's submission reads the form's own `submit_notification_label` from the build (form_processor/submission_post.py::_get_form_submit_notification_text_info), never the app strings.",
	},
	"case_lists.m#": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_list_app_strings (id_strings.case_list_locale)",
		roles: ["caseListEntry"],
	},
	"case_lists.m#.icon": {
		kind: "file",
		producer:
			"app_strings.py::_create_case_list_app_strings (id_strings.case_list_icon_locale)",
	},
	"case_lists.m#.audio": {
		kind: "file",
		producer:
			"app_strings.py::_create_case_list_app_strings (id_strings.case_list_audio_locale)",
	},
	"case_lists.m#.callout.header": {
		kind: "wording",
		producer:
			"app_strings.py::_create_module_details_app_strings (id_strings.callout_header_locale)",
		roles: ["lookupResultHeading"],
	},
	"case_list_form.m#": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_list_form_app_strings (id_strings.case_list_form_locale)",
		roles: ["registerButton"],
	},
	"case_list_form.m#.icon": {
		kind: "file",
		producer:
			"app_strings.py::_create_case_list_form_app_strings (id_strings.case_list_form_icon_locale)",
	},
	"case_list_form.m#.audio": {
		kind: "file",
		producer:
			"app_strings.py::_create_case_list_form_app_strings (id_strings.case_list_form_audio_locale)",
	},
	"case_search.m#": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.case_search_locale)",
		roles: ["searchButton"],
	},
	"case_search.m#.inputs": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.case_search_title_translation)",
		roles: ["searchTitle"],
	},
	"case_search.m#.description": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.case_search_description_locale)",
		roles: ["searchDescription"],
	},
	"case_search.m#.again": {
		kind: "unread",
		producer: "id_strings.case_search_again_locale",
		why: "No helper of `_create_custom_app_strings` yields it and no suite section names it.",
	},
	"case_search_again.m#.again.icon": {
		kind: "unread",
		producer: "id_strings.case_search_again_icon_locale",
		why: "No helper of `_create_custom_app_strings` yields it and no suite section names it; the id function spells `case_search.m#.again.icon`, which this pattern does not.",
	},
	"case_search.m#.again.audio": {
		kind: "unread",
		producer: "id_strings.case_search_again_audio_locale",
		why: "No helper of `_create_custom_app_strings` yields it and no suite section names it.",
	},
	"search_command.m#": {
		kind: "unread",
		producer: "id_strings.search_command",
		why: "It is the search's command id (suite_xml/post_process/remote_requests.py::RemoteRequestFactory.build_command), never a locale; no helper yields it as a string.",
	},
	"search_property.m#.*": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.search_property_locale: each field's label, and each heading's by its key)",
		roles: [
			"promptLabel",
			"promptHint",
			"promptRequired",
			"promptValidation",
			"searchGroupHeading",
			"searchGroupLookupWording",
		],
	},
	"search_property.m#.*.hint": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.search_property_hint_locale)",
		roles: ["promptHint", "searchGroupLookupWording"],
	},
	"search_property.m#.*.required.text": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.search_property_required_text)",
		roles: ["promptRequired", "searchGroupLookupWording"],
	},
	"search_property.m#.*.validation.#.text": {
		kind: "wording",
		producer:
			"app_strings.py::_create_case_search_app_strings (id_strings.search_property_validation_text)",
		roles: ["promptValidation", "searchGroupLookupWording"],
	},
	"referral_lists.m#": {
		kind: "unread",
		producer:
			"app_strings.py::_create_referral_list_app_strings (id_strings.referral_list_locale)",
		why: "No suite section names it: the referral list builds no command (`menus-and-case-lists/module-referral-list`).",
	},
	"custom_assertion.*.#": {
		kind: "feature",
		producer:
			"app_strings.py::_create_custom_app_strings, _create_forms_app_strings (id_strings.custom_assertion_locale)",
		entries: [
			"application-and-settings/non-empty-custom-assertions-app",
			"menus-and-case-lists/custom-assertions-module-non-empty",
			"forms-and-case-writes/custom-assertions-form-non-empty",
		],
	},
	"reports.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.report_command)",
		entries: MOBILE_UCR,
	},
	"cchq.reports.*.name": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.report_name)",
		entries: MOBILE_UCR,
	},
	"cchq.reports.*.description": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.report_description)",
		entries: MOBILE_UCR,
	},
	"cchq.reports.*.headers.*": {
		kind: "feature",
		producer:
			"app_strings.py::_create_report_configs_app_strings (id_strings.report_column_header)",
		entries: MOBILE_UCR,
	},
	"cchq.report_menu": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by suite_xml/features/mobile_ucr.py",
		entries: MOBILE_UCR,
	},
	"cchq.report_name_header": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by suite_xml/features/mobile_ucr.py",
		entries: MOBILE_UCR,
	},
	"cchq.report_description_header": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by suite_xml/features/mobile_ucr.py",
		entries: MOBILE_UCR,
	},
	"cchq.report_data_table": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by suite_xml/features/mobile_ucr.py",
		entries: MOBILE_UCR,
	},
	"cchq.report_last_sync": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by suite_xml/features/mobile_ucr.py",
		entries: MOBILE_UCR,
	},
	"cchq.reports_last_updated_on": {
		kind: "feature",
		producer:
			"id_strings.REGEX_DEFAULT_VALUES, read only by a report's detail (suite_xml/sections/details.py::DetailContributor)",
		entries: MOBILE_UCR,
	},
	"training.root.title": {
		kind: "target",
		why: "Also a runtime catalog key: the project space owns its wording (appStringKeys.ts::translationKeyOwner).",
	},
	"android.package.name.*": {
		kind: "target",
		why: "Also a runtime catalog key: the project space owns its wording (appStringKeys.ts::translationKeyOwner).",
	},
};

/** The producers whose spellings spell `key` whole, with their patterns. */
export function generatedStringProducersOf(
	key: string,
): readonly {
	readonly pattern: string;
	readonly row: GeneratedStringProducer;
}[] {
	return Object.entries(GENERATED_STRING_PRODUCERS).flatMap(([pattern, row]) =>
		(row.kind === "target" ? [pattern] : (row.spells ?? [pattern])).some(
			(spelling) => generatedAppStringPatternSpells(spelling, key),
		)
			? [{ pattern, row }]
			: [],
	);
}

/**
 * Whether an override of `key` can change what a worker or a page sees: some producer that
 * spells it is one whose string Nova's build writes or HQ's build shows (`wording`, `file`).
 * A key only `unread`, `feature` or `target` producers spell, or none, changes nothing Nova
 * holds the wording of.
 */
export function generatedKeyCanShow(key: string): boolean {
	return generatedStringProducersOf(key).some(
		({ row }) => row.kind === "wording" || row.kind === "file",
	);
}
