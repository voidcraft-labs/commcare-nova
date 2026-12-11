/** TypeScript interfaces for CommCare HQ import JSON structures. */

export interface LocalizedString {
	[lang: string]: string;
}

export interface FormActionCondition {
	type: "never" | "always" | "if";
	/** HQ wire field — XForm path of the field whose answer the condition
	 *  compares. Named `question` in HQ's JSON and preserved verbatim. */
	question: string | null;
	answer: string | null;
	operator: string | null;
	doc_type: "FormActionCondition";
}

export interface OpenCaseAction {
	doc_type: "OpenCaseAction";
	/** The question the case's name comes from; null while the form opens no case. */
	name_update: { question_path: string | null };
	external_id: string | null;
	condition: FormActionCondition;
}

export interface UpdateCaseAction {
	doc_type: "UpdateCaseAction";
	update: Record<string, { question_path: string; update_mode: string }>;
	condition: FormActionCondition;
}

export interface PreloadAction {
	doc_type: "PreloadAction";
	preload: Record<string, string>;
	condition: FormActionCondition;
}

export interface FormAction {
	doc_type: "FormAction";
	condition: FormActionCondition;
}

export interface OpenSubCaseAction {
	doc_type: "OpenSubCaseAction";
	case_type: string;
	name_update: { question_path: string; update_mode: string };
	reference_id: string;
	case_properties: Record<
		string,
		{ question_path: string; update_mode: string }
	>;
	repeat_context: string;
	relationship: string;
	close_condition: FormActionCondition;
	condition: FormActionCondition;
}

export interface FormActions {
	doc_type: "FormActions";
	open_case: OpenCaseAction;
	update_case: UpdateCaseAction;
	close_case: FormAction;
	case_preload: PreloadAction;
	subcases: OpenSubCaseAction[];
	usercase_preload: PreloadAction;
	usercase_update: UpdateCaseAction;
	load_from_form: PreloadAction;
}

// ── Advanced form actions ────────────────────────────────────────────
//
// HQ's `models/form_actions.py` at the pin: `AdvancedFormActions`,
// `LoadUpdateAction`, `AdvancedOpenCaseAction`, `CaseIndex`, `AutoSelectCase`
// and `ConditionalCaseUpdate`. Each interface lists every key Nova writes, at
// the value it writes; a slot Nova never varies is typed as that value.

/** HQ's `ConditionalCaseUpdate`: the question a property takes its value from. */
export interface ConditionalCaseUpdate {
	question_path: string;
	update_mode: "always" | "edit";
}

/**
 * HQ's `CaseIndex`. `relationship` is a `choices=` slot (`child`,
 * `extension`, `question`); a question supplies its connection kind at runtime.
 */
export interface CaseIndex {
	doc_type: "CaseIndex";
	/** The tag of the action whose case this one indexes; `""` where a load indexes nothing. */
	tag: string;
	/** The index's name; HQ's default `"parent"` where `tag` is `""`. */
	reference_id: string;
	relationship: "child" | "extension" | "question";
	relationship_question: string;
}

/** HQ's `AutoSelectCase`, in the one mode Nova writes: the worker's own record. */
export interface AutoSelectCase {
	doc_type: "AutoSelectCase";
	mode: "usercase" | "user" | "fixture" | "case" | "raw";
	value_source: string;
	value_key: string;
}

/** HQ's `LoadUpdateAction`: a case the form loads, and what it writes to it. */
export interface LoadUpdateAction {
	doc_type: "LoadUpdateAction";
	case_type: string;
	case_tag: string;
	/** The `unique_id` of the module whose case list chooses the case; `null` for the worker's own record. */
	details_module: string | null;
	case_properties: Record<string, ConditionalCaseUpdate>;
	/** Always empty: a preload is a question's default in Nova. */
	preload: Record<string, string>;
	close_condition: FormActionCondition;
	case_index: CaseIndex;
	auto_select: AutoSelectCase | null;
	load_case_from_fixture: null;
	show_product_stock: false;
	product_program: "";
}

/** HQ's `AdvancedOpenCaseAction`: a case the form creates. */
export interface AdvancedOpenCaseAction {
	doc_type: "AdvancedOpenCaseAction";
	case_type: string;
	case_tag: string;
	name_update: ConditionalCaseUpdate;
	case_properties: Record<string, ConditionalCaseUpdate>;
	/** The path of the repeat the create runs once per row of, or `""`. */
	repeat_context: string;
	case_indices: CaseIndex[];
	open_condition: FormActionCondition;
	close_condition: FormActionCondition;
}

/** HQ's `AdvancedFormActions`. */
export interface AdvancedFormActions {
	doc_type: "AdvancedFormActions";
	load_update_cases: LoadUpdateAction[];
	open_cases: AdvancedOpenCaseAction[];
}

/**
 * One entry of a `DetailColumn.enum` lookup table. CCHQ's
 * `MappingItem` carries `(key, {lang: label})`; the per-language
 * label dict reuses `LocalizedString`. `key` is the raw property
 * value the runtime matches against; the per-language string
 * surfaces in place of the key when the row matches.
 */
export interface MappingItem<Key = string> {
	alt_text?: LocalizedString;
	key: Key;
	value: LocalizedString;
}

/**
 * One detail-column wire shape — CCHQ's `DetailColumn`. The `format`
 * discriminator dispatches the runtime render: `plain` is bare text (a
 * calculated column is `plain` over its expression, with
 * `useXpathExpression`), `date` formats via `date_format`, `phone` renders a tap link,
 * `enum` projects through `enum`, `time-ago` shows a relative
 * interval scaled by `time_ago_interval`, `late-flag` flags rows
 * past `late_flag` days, `invisible` is search-only (column tracked
 * for sort / index but hidden in the case list).
 */
export type DetailColumnFormat =
	| "plain"
	| "date"
	| "phone"
	| "enum"
	// Ordered conditions over the column, each showing its translated text
	// (`detail_screen.py::ConditionalEnum`).
	| "conditional-enum"
	| "enum-image"
	// An `enum-image` a worker's tap on a case list runs: it submits the form
	// whose entry point `endpoint_action_id` names
	// (`detail_screen.py::ClickableIcon`).
	| "clickable-icon"
	| "time-ago"
	| "late-flag"
	| "translatable-enum"
	// Renders the cell through CommCare's markdown renderer, which is the
	// only way a case-list cell becomes a link. Registered upstream at
	// `detail_screen.py::Markdown` (`@register_format_type('markdown')`) and
	// unconstrained on the wire — `models/case_list.py::DetailColumn.format`
	// is a bare `StringProperty()` with no `choices`, so it imports cleanly.
	| "distance"
	| "markdown"
	| "address"
	| "geo-boundary"
	| "geo-boundary-color"
	| "geo-points"
	| "geo-points-colors"
	| "invisible";

interface DetailColumnBase<XPath> {
	doc_type: "DetailColumn";
	header: LocalizedString;
	/** The case property name for property-rooted formats; the inline
	 *  XPath expression when `useXpathExpression` is true (CCHQ's
	 *  `useXpathExpression` branch reads `column.field` directly as the
	 *  display xpath per `detail_screen.py::FormattedDetailColumn.xpath`). */
	model: string;
	calc_xpath: XPath | "";
	filter_xpath: XPath | "";
	advanced: string;
	/** Threshold-in-days for `late-flag`. CCHQ's authoring UI rounds the
	 *  user-authored unit count × unit-divisor to an integer before
	 *  persisting (CCHQ's schema is `IntegerProperty(default=30)`). */
	late_flag: number;
	/** Unit divisor in days for `time-ago` — days→1, weeks→7,
	 *  months→30.4375, years→365.25 (per CCHQ's
	 *  `static/app_manager/js/details/utils.js::module.TIME_AGO`). */
	time_ago_interval: number;
	/** `true` for calculated columns — CCHQ's
	 *  `detail_screen.py::FormattedDetailColumn.xpath` switches to
	 *  reading `column.field` as the inline XPath when this is set. */
	hasNodeset: boolean;
	hasAutocomplete: boolean;
	isTab: boolean;
	graph_configuration: null;
	relevant: XPath | "";
	case_tile_field: string | null;
	/** How a phone loads the value (`DetailColumn.optimization`), written
	 *  only on a column that holds a load behavior. */
	optimization?: "cache" | "lazy_load" | "cache_and_lazy_load";
	/**
	 * Custom-tile placement, zero-based. CCHQ's own names are
	 * `grid_x` / `grid_y` for the origin and the unprefixed
	 * `width` / `height` for the span
	 * (`commcare-hq/corehq/apps/app_manager/models/case_list.py::DetailColumn`),
	 * and its emitter maps them onto the wire's `grid-x` / `grid-y` /
	 * `grid-width` / `grid-height` attributes. All four are `null` on a
	 * column with no tile placement; Nova emits them as a complete set or
	 * not at all, because a partial set is what makes CCHQ produce a
	 * `<grid>` the device cannot parse.
	 */
	grid_x: number | null;
	grid_y: number | null;
	width: number | null;
	height: number | null;
	/** `<style horz-align>` / `<style vert-align>` / `<style font-size>`. */
	horizontal_align: string | null;
	vertical_align: string | null;
	font_size: string | null;
	/** `<style show-border>` / `<style show-shading>`. */
	show_border: boolean | null;
	show_shading: boolean | null;
	nodeset: XPath | "";
	/** CCHQ `date_format` pattern, e.g. `%d/%m/%y` or `%Y-%m-%d`. The
	 *  runtime formatter consumes this for `format === "date"`. */
	date_format: string;
}

/** A property column names a property; an expression column holds its tree
 * until the HQ serialization boundary prints it. */
export type DetailColumn<
	XPath = string,
	Format extends DetailColumnFormat = DetailColumnFormat,
> = DetailColumnBase<XPath> &
	(
		| { useXpathExpression: false; field: string }
		| { useXpathExpression: true; field: XPath }
	) &
	(Format extends "clickable-icon"
		? {
				format: Format;
				enum: MappingItem<XPath | string>[];
				endpoint_action_id: string;
			}
		: Format extends "enum-image" | "conditional-enum"
			? { format: Format; enum: MappingItem<XPath | string>[] }
			: { format: Format; enum: MappingItem[] });

/**
 * One sort row of a case-list short detail, CCHQ's `SortElement`
 * (`models/case_list.py::SortElement`). Nova writes the Case List page's own
 * spelling (`static/app_manager/js/details/bootstrap5/sort_rows.js`), so the
 * page's save changes none: `field` a property name or
 * `_cc_calculated_<position>`; `type` the page's word (`plain`, `date`,
 * `int`, `double`); `direction` the long-form `ascending` / `descending`;
 * `blanks` `first` ascending and `last` descending; `display` the first
 * language's wire code with empty text when no label is supplied. A calculation-only
 * rule stores its expression under `sort_calculation` and needs the project
 * flag `SORT_CALCULATION_IN_CASE_LIST` for the Case List editor to retain it.
 * The oracle (`validator/hqJsonOracle.ts`) refuses the former spellings.
 */
export interface SortElement<XPath = string> {
	field: string;
	type: string;
	direction: string;
	blanks: string;
	display: LocalizedString | Record<string, never>;
	sort_calculation: XPath | "";
}

export interface DetailTab<XPath = string> {
	doc_type: "DetailTab";
	isTab: true;
	header: Record<string, string>;
	starting_index: number;
	has_nodeset: boolean;
	relevant?: XPath;
	nodeset?: XPath;
	nodeset_case_type?: string;
	nodeset_filter?: XPath;
}

export interface DetailBase<XPath = string> {
	/**
	 * CommCare's case-list cardinality. These fields are written only on the
	 * short detail: the long detail is a confirmation surface, not a selector.
	 * Omission keeps CommCare's single-select defaults.
	 */
	multi_select?: boolean;
	auto_select?: true;
	max_select_value?: number;
	sort_elements: SortElement<XPath>[];
	/**
	 * The empty list's text, per app language. Nova writes "List is empty."
	 * under every wire code on every menu's short detail, the text HQ's
	 * build already gives each language; HQ's model default holds `en`
	 * alone, which its module settings save fills with an empty text for the
	 * page's language.
	 */
	no_items_text?: LocalizedString;
	/**
	 * The Continue label, per app language, written only where the case
	 * list holds its own; HQ's model default is `{en: "Continue"}`.
	 */
	select_text?: LocalizedString;
	tabs: DetailTab<XPath>[];
	/** Always-on filter applied to the case list nodeset, before user
	 *  search. The bare on-device XPath wire string lands here per
	 *  CCHQ's `Detail.filter = StringProperty(exclude_if_none=True)`.
	 *  Mirrors `module.case_list_filter` (CCHQ surfaces both — the
	 *  authoritative storage is on the short detail). */
	filter: XPath | null;
	lookup_enabled: boolean;
	lookup_autolaunch: boolean;
	lookup_display_results: boolean;
	lookup_name: string | null;
	lookup_image: string | null;
	lookup_action: string | null;
	lookup_field_template: XPath | null;
	lookup_field_header: Record<string, string | null>;
	lookup_extras: { key: string; value: XPath | string }[];
	lookup_responses: { key: string }[];
	persist_case_context: true | null;
	persistent_case_context_xml: XPath;
	/**
	 * Keeps the short detail on screen once a case is chosen from the list,
	 * the persistent case tile: Formplayer and Android draw it above every
	 * screen whose session holds that case (the menu it opens, later lists,
	 * Web Apps' search, the forms). CCHQ turns it into `detail-persistent` on
	 * each of the module's case-loading datums
	 * (`suite_xml/sections/entries.py::EntriesHelper.get_detail_persistent_attr`).
	 */
	persist_tile_on_forms: boolean | null;
	persistent_case_tile_from_module: string | null;
	pull_down_tile: true | null;
	/**
	 * Which tile vocabulary CCHQ regenerates this detail with. Nova emits
	 * only `"custom"` — the arm where every column carries its own grid
	 * placement — never CCHQ's two named templates (`person_simple`,
	 * `icon_text_grid`), whose slots are filled by name and whose
	 * emission carries a hardcoded profile-image cell and a literal
	 * `m0-f0` registration action. `null` is a detail with no tile.
	 *
	 * CCHQ's own field is a bare `StringProperty` with no `choices`
	 * constraint (`models/case_list.py::Detail`); the vocabulary is
	 * enforced at build time by lookup failure in
	 * `suite_xml/features/case_tiles.py::case_tile_template_config`. The
	 * `"custom"` literal is deliberately NOT a member of CCHQ's
	 * `CaseTileTemplates` enum — it is a module-level sibling constant,
	 * which is exactly why it bypasses the per-template slot-mapping
	 * validators.
	 */
	case_tile_template: "custom" | "icon_text_grid" | null;
	/**
	 * Grouping for a tile-laid-out short detail: which case index keys
	 * the groups, and how many of the tile's top rows are the group
	 * header. Present ONLY when Nova authors grouping —
	 * `models/modules.py::Module.has_grouped_tiles` gates the `<group>`
	 * emission on a truthy `index_identifier`, and CCHQ's `Detail.wrap`
	 * default-constructs the `SchemaProperty` when the key is absent, so
	 * omission is the correct spelling for "not grouped". An in-place
	 * republish cannot strand a stale value either: the import's overlay
	 * merge replaces `modules` wholesale
	 * (`models/applications.py::_merge_source_into_app`, pinned by
	 * `tests/test_app_update_from_source.py::test_merge_replaces_content_from_source`).
	 *
	 * `index_identifier` is interpolated raw into
	 * `string(./index/{index_identifier})` by
	 * `suite_xml/features/case_tiles.py::CaseTileHelper.build_case_tile_detail`,
	 * and `header_rows` becomes the `header-rows` attribute. CCHQ
	 * validates neither — its authoring surface is a free-text box — so
	 * the domain schema is the only thing standing between an author and
	 * an unparseable group function.
	 */
	case_tile_group?: {
		doc_type: "CaseTileGroupConfig";
		index_identifier: string;
		header_rows: number;
	};
	custom_xml: null;
}

export interface Detail<XPath = string> extends DetailBase<XPath> {
	doc_type: "Detail";
	display: "short" | "long";
	columns: DetailColumn<XPath>[];
}

export interface DetailPair<XPath = string> {
	doc_type: "DetailPair";
	short: Detail<XPath>;
	long: Detail<XPath>;
}

/**
 * One user-facing search input — CCHQ's `CaseSearchProperty`. The
 * runtime renders one prompt per entry on the search screen, keyed
 * by `name`. The two type discriminators are split between two
 * slots: `input_` is the widget kind (`select1` / `date` /
 * `daterange`), `appearance` rides `barcode_scan` (CCHQ overlays a
 * scanner UI on top of an otherwise-text input). Plain text inputs
 * leave both slots absent and CCHQ renders the default text widget.
 *
 * Verified against `commcare-hq/corehq/apps/app_manager/models.py::CaseSearchProperty`.
 * The optional slots use CCHQ's `exclude_if_none=True` semantics —
 * we omit the key when no override is authored. The boolean slots
 * default to `false` in CCHQ; we emit them only when authoring intent
 * differs from the default.
 *
 * Note on per-property matcher strategy. CCHQ's `CaseSearchProperty`
 * carries NO per-input flag for fuzzy / starts-with / phonetic
 * matching — those strategies are domain-level decisions on
 * `CaseSearchConfig.fuzzy_properties` (a many-to-many table per
 * domain) or are expressed as explicit XPath function calls
 * (`fuzzy-match` / `phonetic-match` / `starts-with` / `fuzzy-date`)
 * inside the `_xpath_query` slot. Nova therefore drops every
 * non-`exact` simple-arm input into the AND-composed `_xpath_query`
 * predicate via `simpleArmDerivation.ts`; the bare `<prompt>` slot
 * carries only the user-typed value, never a matcher hint.
 *
 * Note on name vs property. CCHQ collapses Nova's separate prompt
 * key (`SearchInputDef.name`) and targeted case property
 * (`SearchInputDef.property`) into ONE slot — `name` on the wire
 * (`build_query_prompts` sets `'key': prop.name`, and the runtime's
 * `_apply_filter` treats the prompt key as the case property name).
 * When Nova's authoring carries `name !== property`, the wire
 * emitter routes the input through `_xpath_query` AND sets
 * `exclude` so CCHQ's runtime skips the auto-match against the
 * prompt key (which would query a property by the wrong name) and
 * defers to the explicit predicate in the `_xpath_query` slot.
 */
export interface CaseSearchAssertion<XPath = string> {
	test: XPath;
	text: LocalizedString;
}

/**
 * CCHQ's `Itemset` (`models/case_search.py`): the choice list behind a
 * `select1` / `select` prompt. `nodeset` names the lookup fixture rows
 * (`instance('item-list:<tag>')/<tag>_list/<tag>[…]`); `label` /
 * `value` are row-relative column names. `instance_id` repeats the
 * fixture id CCHQ's instance post-process resolves from the nodeset.
 * `sort` names the column whose text orders the choices; HQ's Case List
 * save refuses an itemset without it (`views/modules.py::_get_itemset`).
 */
export interface CaseSearchItemset<XPath = string> {
	instance_id: string;
	nodeset: XPath;
	label: XPath;
	value: XPath;
	sort: XPath;
}

export interface CaseSearchProperty<XPath = string> {
	receiver_expression?: string;
	name: string;
	label: LocalizedString;
	hint?: LocalizedString;
	/** CCHQ field name is `input_` (with trailing underscore) — CCHQ
	 *  collides on `input` with Python's builtin, so the wire field is
	 *  the underscore form. Values are `select1` / `select` / `date` /
	 *  `daterange`. */
	input_?: string;
	appearance?: string;
	default_value?: XPath;
	hidden?: boolean;
	allow_blank_value?: boolean;
	exclude?: boolean;
	/** `<required test>`: the prompt must be answered when the test holds. */
	required?: CaseSearchAssertion<XPath>;
	/** Core keeps only the last `<validation>`, so Nova emits at most one. */
	validations?: CaseSearchAssertion<XPath>[];
	itemset?: CaseSearchItemset<XPath>;
	is_group?: boolean;
	group_key?: string;
}

/**
 * One server-side filter — CCHQ's `DefaultCaseSearchProperty`. The
 * `property` slot keys the filter (CCHQ's special key `_xpath_query`
 * routes the value through the XPath query parser; any other key
 * matches the named case property literally); `defaultValue` is the
 * filter value (an XPath string when `property === "_xpath_query"`).
 *
 * Verified against `commcare-hq/.../models.py::DefaultCaseSearchProperty`.
 */
export interface DefaultCaseSearchProperty<XPath = string> {
	property: string;
	defaultValue: XPath;
}

/**
 * CCHQ's `CaseSearch` document schema — `module.search_config`. Wraps
 * the user-facing search inputs (`properties`), the server-side
 * filters (`default_properties`), and the search-screen chrome
 * (`search_button_label`, `title_label`, `description`,
 * `search_button_display_condition`, `blacklisted_owner_ids_expression`).
 *
 * Verified against `commcare-hq/.../models.py::CaseSearch`. The
 * `additional_relevant` slot is intentionally NOT modelled —
 * CCHQ deprecated the authoring affordance (`CASE_SEARCH_DEPRECATED`)
 * and Nova's authoring layer doesn't surface it.
 *
 * `auto_launch`, `default_search`, and `inline_search` are
 * persistent author-state in CCHQ. The CCHQ runtime regenerates
 * the suite XML from this document on every sync, reading these
 * flags from the persisted doc (see
 * `commcare-hq/.../app_manager/suite_xml/sections/details.py::_get_auto_launch_expression`,
 * `commcare-hq/.../app_manager/suite_xml/post_process/remote_requests.py`,
 * and `commcare-hq/.../app_manager/util.py::module_uses_inline_search`).
 * Nova projects `searchWireShape`'s output onto
 * these slots at HQ JSON emission so the CCHQ-regenerated suite
 * carries the same shape Nova's local suite emitter renders.
 *
 * Android-runtime handling: the `auto_launch` XPath lands on every
 * regenerated `<action>` element regardless of platform, but
 * `commcare-android`'s `EntitySelectActivity` never calls
 * `commcare-core`'s `Action::isAutoLaunchAction` — only formplayer
 * (the web runtime) does, at `formplayer/.../MenuSession.java::next`.
 * Android's case list therefore stays list-first regardless of the
 * persisted flag. The web runtime honors the flag, which is the
 * shape Nova's `searchWireShape` decision tree produces. Persisting one shape gives both runtimes the right UX.
 * `include_all_related_cases` is derived wire state: Nova sets it only
 * when effective Search emits information that reads a supporting parent.
 * It is never an author-facing option.
 */
export interface CaseSearchConfig<XPath = string> {
	instance_name?: string;
	doc_type: "CaseSearch";
	case_search_endpoint_id?: number;
	search_button_label: LocalizedString | Record<string, never>;
	properties: CaseSearchProperty<XPath>[];
	auto_launch: boolean;
	default_search: boolean;
	search_on_clear?: true;
	inline_search: boolean;
	include_all_related_cases: boolean;
	additional_case_types?: string[];
	custom_related_case_property?: string;
	search_button_display_condition?: XPath;
	default_properties: DefaultCaseSearchProperty<XPath>[];
	blacklisted_owner_ids_expression?: XPath;
	custom_sort_properties?: {
		doc_type: "CaseSearchCustomSortProperty";
		property_name: string;
		sort_type: "exact" | "date" | "numeric";
		direction: "ascending" | "descending";
	}[];
	title_label: LocalizedString | Record<string, never>;
	description: LocalizedString | Record<string, never>;
}

/**
 * One Save to Case block's entry in `case_references_data.save`: HQ's
 * `models/form_actions.py::CaseSaveReference`, which allows no other key and
 * which HQ serves with its `doc_type`. `properties` is what the block writes,
 * as HQ's form builder lists it (`xform/caseSaveReferences.ts`).
 */
export interface HqCaseSaveReference {
	doc_type: "CaseSaveReference";
	case_type: string;
	properties: string[];
	create: boolean;
	close: boolean;
}

export interface CaseReferencesData {
	load: Record<string, string[]>;
	/** Keyed by each Save to Case block's absolute data path. */
	save: Record<string, HqCaseSaveReference>;
	doc_type: "CaseReferences";
}

/**
 * One explicit session value on an HQ `form_links[*]` entry. The shape is
 * HQ's `FormLinkDatum` (`app_manager/models/forms.py`): `name` is the
 * target datum id the value satisfies, `xpath` the session-scope
 * expression Core evaluates at push.
 */
export interface HqFormLinkDatum<XPath = string> {
	name: string;
	xpath: XPath;
}

/**
 * HQ `form_links[*]` entry shape — `FormLink` in
 * `app_manager/models/forms.py`, field for field.
 *
 * `xpath` is the link's guard; HQ reads the empty string as an
 * unconditional link, and Nova's projection writes the exclusive guard the
 * local suite emits so the two paths derive the same `<create if>`. A form
 * target carries `form_id` + `form_module_id`, each the target's
 * `WireIdentity` id (`./wireIdentity.ts`), the same ids the export gives the
 * form and its module; a module target carries `module_unique_id`. `datums`
 * is empty when the target's session is matched from the source entry
 * (HQ's `_get_datums_matched_to_source`) and lists explicit values otherwise
 * (`_get_datums_matched_to_manual_values`). HQ reads
 * `form_links` only while `post_form_workflow === "form"`.
 */
export type HqFormLink<XPath = string> =
	| {
			xpath: XPath | "";
			form_id: string;
			form_module_id: string;
			datums: HqFormLinkDatum<XPath>[];
	  }
	| {
			xpath: XPath | "";
			module_unique_id: string;
			datums: HqFormLinkDatum<XPath>[];
	  };

/** The keys a basic and an advanced form share (HQ's `FormBase` and its mixins). */
interface HqFormBase<XPath, LinkXPath> {
	submit_label?: LocalizedString;
	submit_notification_label?: LocalizedString;
	session_endpoint_id?: string;
	auto_gps_capture?: boolean;
	respect_relevancy?: boolean;
	function_datum_endpoints?: string[];
	unique_id: string;
	name: LocalizedString;
	xmlns: string;
	version: null;
	case_references_data: CaseReferencesData;
	form_filter: XPath | null;
	post_form_workflow: string;
	/**
	 * The workflow HQ falls back to when every `form_links[*].xpath` is
	 * false (`post_process/workflow.py::_get_fallback_frame`). `null` emits
	 * no fallback frame; HQ's `WORKFLOW_FALLBACK_OPTIONS` is `None`, so the
	 * slot carries no choice validation and `null` is its stored default.
	 */
	post_form_workflow_fallback: string | null;
	media_image: Record<string, string>;
	media_audio: Record<string, string>;
	custom_icons: unknown[];
	custom_assertions: unknown[];
	custom_instances: unknown[];
	form_links: HqFormLink<LinkXPath>[];
	comment: string;
}

/** A form of a basic menu: HQ's `Form`. */
export interface HqForm<XPath = string, LinkXPath = XPath>
	extends HqFormBase<XPath, LinkXPath> {
	doc_type: "Form";
	form_type: "module_form";
	requires: string;
	actions: FormActions;
}

/**
 * A form of an advanced menu: HQ's `AdvancedForm`. It has no `requires`,
 * which `AdvancedForm` computes from its loads, and no `schedule`, which Nova
 * never turns on.
 */
export interface HqAdvancedForm<XPath = string, LinkXPath = XPath>
	extends HqFormBase<XPath, LinkXPath> {
	doc_type: "AdvancedForm";
	form_type: "advanced_form";
	actions: AdvancedFormActions;
	arbitrary_datums: {
		doc_type: "ArbitraryDatum";
		datum_id: string;
		datum_function: string;
	}[];
}

/** A second entry of one advanced form. HQ computes its namespace and
 * actions from its parent. Only extra_actions belongs in the upload. */
export interface HqShadowForm<XPath = string, LinkXPath = XPath>
	extends Omit<
		HqAdvancedForm<XPath, LinkXPath>,
		"actions" | "doc_type" | "form_type" | "xmlns"
	> {
	doc_type: "ShadowForm";
	form_type: "shadow_form";
	shadow_parent_form_id: string;
	extra_actions: AdvancedFormActions;
	xmlns: null;
}

/** The keys a basic and an advanced module share (HQ's `ModuleBase` and its mixins). */
interface HqModuleBase<XPath> {
	session_endpoint_id?: string;
	/** Faster loading is on (`show_case_list_optimization_options`, a field of
	 *  `Module`, `AdvancedModule` and `ShadowModule`); written only where on. */
	show_case_list_optimization_options?: true;
	case_list_session_endpoint_id?: string;
	unique_id: string;
	name: LocalizedString;
	case_type: string;
	put_in_root: boolean;
	root_module_id: string | null;
	case_details: DetailPair<XPath>;
	case_list: {
		doc_type: "CaseList";
		show: boolean;
		label: Record<string, string> | Record<string, never>;
		media_image: Record<string, string>;
		media_audio: Record<string, string>;
		custom_icons: unknown[];
	};
	/**
	 * HQ `CaseListForm` (`models/modules.py`). The registration a case list
	 * offers (`Module.caseListRegistrationForm`, either arm); every other
	 * module keeps the blank block.
	 */
	case_list_form: {
		doc_type: "CaseListForm";
		form_id: string | null;
		label: Record<string, string> | Record<string, never>;
		post_form_workflow?: "default" | "case_list";
		relevancy_expression?: XPath;
		media_image?: Record<string, string>;
		media_audio?: Record<string, string>;
	};
	search_config: CaseSearchConfig<XPath>;
	media_image: Record<string, string>;
	media_audio: Record<string, string>;
	custom_icons: unknown[];
	is_training_module: boolean;
	module_filter: XPath | null;
	auto_select_case: boolean;
	comment: string;
}

/** A basic menu: HQ's `Module`. */
export interface HqModule<XPath = string, LinkXPath = XPath>
	extends HqModuleBase<XPath> {
	doc_type: "Module";
	module_type: "basic";
	forms: HqForm<XPath, LinkXPath>[];
	display_style: string;
	parent_select: {
		active: boolean;
		relationship: string;
		module_id: string | null;
	};
}

/**
 * An advanced menu: HQ's `AdvancedModule`. It holds no `parent_select` and no
 * `display_style`, which HQ's `AdvancedModule` does not read, and none of its
 * scheduling or case list optimization keys, which Nova never turns on.
 * `product_details` is HQ's default for a new advanced menu
 * (`models/modules.py::AdvancedModule.new_module`), which only CommTrack reads.
 */
export interface HqAdvancedModule<XPath = string, LinkXPath = XPath>
	extends HqModuleBase<XPath> {
	doc_type: "AdvancedModule";
	module_type: "advanced";
	forms: (HqAdvancedForm<XPath, LinkXPath> | HqShadowForm<XPath, LinkXPath>)[];
	product_details: DetailPair<XPath>;
}

/** A menu with its own navigation and details that lists a source menu's forms. */
export interface HqSharedFormsModule<XPath = string>
	extends Omit<HqModuleBase<XPath>, "case_type"> {
	case_type?: never;
	doc_type: "ShadowModule";
	module_type: "shadow";
	shadow_module_version: 2;
	source_module_id: string;
	excluded_form_ids: string[];
	form_session_endpoints: {
		doc_type: "ShadowFormEndpoint";
		form_id: string;
		session_endpoint_id: string;
	}[];
	forms: [];
	parent_select: HqModule<XPath>["parent_select"];
}

/** Every kind of menu Nova writes. */
export type HqAnyModule<XPath = string, LinkXPath = XPath> =
	| HqModule<XPath, LinkXPath>
	| HqAdvancedModule<XPath, LinkXPath>
	| HqSharedFormsModule<XPath>;

/** Either kind of form Nova writes. */
export type HqAnyForm<XPath = string, LinkXPath = XPath> =
	| HqForm<XPath, LinkXPath>
	| HqAdvancedForm<XPath, LinkXPath>
	| HqShadowForm<XPath, LinkXPath>;

/**
 * CommCare HQ's complete profile bag on an existing app source.
 *
 * Nova writes `properties` (the seventeen settings of
 * `appProfileSettings.ts`) and, where it derives one, `custom_properties`.
 * The update path carries every foreign or future member of the target's
 * bag through unchanged while overlaying Nova's own keys
 * (`targetOverlay.ts::projectProfileForTarget`).
 */
export interface HqApplicationProfile {
	[key: string]: unknown;
	/**
	 * HQ's settings, `{ key: value }`; its build adds each setting's `force`.
	 * A target app may hold any JSON value under a key, which the overlay
	 * carries as it is.
	 */
	properties?: Record<string, unknown>;
	features?: Record<string, unknown>;
	/**
	 * HQ persists this inside an unschematized DictProperty. Nova-authored
	 * values are strings, but a target app may already contain any JSON value;
	 * the update overlay must preserve those foreign values byte-for-value
	 * rather than narrowing the bag to what Nova itself emits.
	 */
	custom_properties?: Record<string, unknown>;
}

/**
 * The HQ app document Nova emits, listing ONLY fields Nova authors.
 *
 * Target-owned settings and state (`secure_submissions`, `build_spec` and
 * the rest of the build/release metadata, `logo_refs`, and the rest of HQ's
 * App Settings fields) are deliberately absent. Three keys hold Nova's values
 * beside the target's own: `translations`, `add_ons` and `profile`. An
 * update replaces each whole, so the publish projects each onto the
 * target's current value (`targetOverlay.ts`) and leaves a key out where the
 * result equals what HQ holds.
 */
export interface HqApplication<XPath = string, LinkXPath = XPath> {
	build_profiles?: Record<
		string,
		import("./installationProfiles").WireBuildProfile
	>;
	doc_type: "Application";
	case_sharing?: boolean;
	application_version: string;
	name: string;
	langs: string[];
	/**
	 * Per-language app_strings overrides: Nova's language names, and its app
	 * name only where a language localizes it. On an update the target's own
	 * keys are carried beside them, and the key is absent where that equals
	 * what HQ holds.
	 */
	translations?: Record<string, Record<string, string>>;
	/**
	 * `true` for a Connect app, and absent otherwise, so an update keeps the
	 * Auto Capture Location a person turned on in HQ.
	 */
	use_grid_menus?: boolean;
	grid_form_menus?: "none" | "all" | "some";
	auto_gps_capture?: boolean;
	/**
	 * The seventeen settings, and the derived custom properties where Nova
	 * derives any. On an update it holds the target's complete profile with
	 * Nova's keys overlaid, or is absent where that equals HQ's.
	 */
	profile?: HqApplicationProfile;
	/**
	 * `project_default` on every app, so a worker's restore takes the flat
	 * location list by the project space's own setting, on a device and in
	 * Web Apps alike: `locations/fixtures.py::should_sync_flat_fixture`
	 * falls to `LocationFixtureConfiguration.for_domain(...).sync_flat_fixture`,
	 * which is on unless someone turned it off. Formplayer restores at an
	 * address that names no app, so HQ asks the project space for Web Apps
	 * whatever the app holds; `project_default` makes a device ask the same.
	 * Publish asks the person to confirm the setting for an app that reads
	 * places (`locations/readsLocationsFixture.ts`). An update does not
	 * exclude the key, so each publish writes it.
	 */
	location_fixture_restore: "project_default";
	/**
	 * Where the app runs, on the wire: `true` exactly when the app declares
	 * Web Apps (`declaresWebApps`). Every update writes it, since HQ's update
	 * keeps a key the body leaves out; a create takes the plan's own answer
	 * whatever the body says (`_create_app_from_doc`), which a first publish
	 * then reads.
	 */
	cloudcare_enabled: boolean;
	/**
	 * The add-ons the app needs (`addOns.ts::addOnsNeededBy`), each `true`,
	 * and absent where it needs none. Nova never writes `false`; an update
	 * carries the target's other slugs beside them.
	 */
	add_ons?: Record<string, boolean>;
	modules: HqAnyModule<XPath, LinkXPath>[];
	_attachments: Record<string, string>;
}
