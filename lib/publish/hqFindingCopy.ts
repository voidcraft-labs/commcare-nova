/**
 * The words of every finding a reading of an app in CommCare HQ reports: the
 * label and next step of each standing, a sentence for each subject and
 * standing, a stem and a clause for each subject and cause of a thing to
 * change in CommCare HQ, and a block for each circumstance.
 *
 * Client-safe: the builder's account of a reading and MCP both read it, so a
 * person and a client read one wording. `circumstanceBlock` is the one
 * function that fills a circumstance's placeholders, so no two surfaces can
 * fill them differently.
 */

import type {
	CircumstanceFinding,
	Finding,
	FindingStanding,
	FixCause,
	HqAppClaimDetail,
	HqPlace,
	ReadCircumstance,
	Subject,
} from "./hqFindings";
import { CIRCUMSTANCE_STANDINGS } from "./hqFindings";
import { namesInWords } from "./planFeatures";

// ---------------------------------------------------------------------------
// Standings
// ---------------------------------------------------------------------------

export const FINDING_LABELS: Readonly<Record<FindingStanding, string>> = {
	"not-yet": "Nova can't hold this yet",
	never: "Nova doesn't bring this in",
	"fix-in-hq": "Something to change in CommCare HQ",
};

export const FINDING_NEXT_STEPS: Readonly<Record<FindingStanding, string>> = {
	"not-yet":
		"There is nothing for you to change. You can check again whenever you like.",
	never:
		"The app can come in once it no longer uses this. If your team relies on it, the app is best kept in CommCare HQ.",
	"fix-in-hq":
		"Once this is changed in CommCare HQ, you can check again and Nova will read the app afresh.",
};

/** The line under every account's groups. */
export const ACCOUNT_CHECK_AGAIN_LINE =
	"When you check again, Nova may find more to name.";

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

export const SUBJECT_LABELS: Readonly<Record<Subject, string>> = {
	"advanced-forms": "Advanced forms",
	"after-submit": "After a form is sent",
	"android-app-dependencies": "Android app dependencies",
	"answer-groups": "Groups that hold answers",
	"app-document": "The app as stored",
	"app-logos": "App logos",
	"app-name": "The app's name",
	"app-settings": "App settings",
	"auto-select": "Choosing a case automatically",
	"blank-form": "Forms with no questions",
	"build-profiles": "Build profiles",
	"call-center-indicators": "Call center indicators",
	"carriage-returns": "Carriage returns in text",
	"case-attachments": "Files saved on a case",
	"case-detail-tabs": "Case detail tabs",
	"case-list-callout": "Case list lookups",
	"case-list-columns": "Case list and detail columns",
	"case-list-filter": "Case list filters",
	"case-list-optimizations": "Case list speed settings",
	"case-list-registration": "Registration from the case list",
	"case-list-setup": "Case list setup",
	"case-list-sorting": "Case list order",
	"case-preloads": "Loading case values into questions",
	"case-property-names": "Case property names",
	"case-sharing": "Case sharing",
	"case-tile-group-index": "Case tile grouping index",
	"case-tiles": "Case tiles",
	"case-types": "Case types",
	"child-cases": "Child cases",
	"commcare-version": "CommCare version",
	"connect-blocks": "CommCare Connect",
	"connect-work-area-requests": "Work-area requests",
	"custom-assertions": "Custom assertions",
	"custom-device-properties": "Custom device properties",
	"data-registry": "Data registries",
	"data-sources": "Data a form or list reads",
	"deep-links": "Deep links",
	"display-conditions": "Display conditions",
	"display-only-forms": "Forms shown in the menu above",
	expressions: "Expressions",
	"form-case-management": "Case management",
	"form-settings": "Form settings",
	"form-answer-addresses": "Submitted answer addresses",
	"form-source": "A form's source",
	"hand-written-content": "Hand-written XML",
	"hierarchical-locations": "The older organization list",
	"instance-text": "Text read as a data source",
	"language-codes": "Language codes",
	"lookup-selection": "Choosing from a lookup table first",
	"lookup-tables": "Lookup tables",
	"media-by-language": "Media by language",
	"media-files": "Media files",
	"menu-badges": "Menu badges",
	"menu-display": "Grid menus",
	"menu-settings": "Menu settings",
	"menu-structure": "How menus are nested",
	"mirror-menus": "Mirror menus",
	"missing-media-files": "Missing media files",
	"mobile-reports": "Mobile reports",
	"parent-selection": "Choosing a parent case first",
	"print-templates": "Print templates",
	"question-appearance": "How a question looks",
	"question-choices": "Choices",
	"question-ids": "Question IDs",
	"question-logic": "Question logic",
	"question-media": "Media on questions",
	"question-text": "Question text",
	"question-types": "Kinds of question",
	repeats: "Repeat groups",
	"save-to-case": "Save to Case questions",
	"search-default-filters": "Search filters",
	"search-expressions": "Search expressions",
	"search-fields": "Search fields",
	"search-setup": "Search setup",
	"shadow-forms": "Shadow forms",
	"supply-features": "CommCare Supply",
	"text-backslashes": "Backslashes before #",
	"text-characters": "Characters in text",
	"text-placeholders": "Placeholders in names and labels",
	"training-menus": "Training menus",
	"translation-overrides": "Changed wording in translations",
	"visit-scheduler": "Visit schedules",
	"worker-record": "The worker's own record",
	"writer-types": "Answers of different kinds",
};

// ---------------------------------------------------------------------------
// Sentences of manifest findings
// ---------------------------------------------------------------------------

/**
 * One sentence per subject for each of the two standings a cause does not
 * split. "Here" is the place the account prints above the sentence.
 */
export const FINDING_COPY: Readonly<
	Record<
		Subject,
		Partial<Record<Exclude<FindingStanding, "fix-in-hq">, string>>
	>
> = {
	"advanced-forms": {
		"not-yet": "This Advanced form is set up in a way Nova can't hold yet.",
	},
	"after-submit": {
		"not-yet":
			"Where this form goes after it is sent is something Nova can't hold yet.",
		never:
			"This uses a destination after the form is sent, which Nova doesn't bring in.",
	},
	"android-app-dependencies": {},
	"answer-groups": {},
	"app-document": {
		never:
			"A menu here has no ID in CommCare HQ, so Nova has nothing to keep it by.",
	},
	"app-logos": {},
	"app-name": {},
	"app-settings": {
		never: "This uses an app setting, which Nova doesn't bring in.",
	},
	"auto-select": {},
	"blank-form": {},
	"build-profiles": {},
	"call-center-indicators": {
		never: "This uses call center indicators, which Nova doesn't bring in.",
	},
	"carriage-returns": {},
	"case-attachments": {
		never:
			"This uses pictures or files saved on a case itself, which Nova doesn't bring in.",
	},
	"case-detail-tabs": {
		never:
			"A tab on the case detail screen here lists records, or shows under a condition, that doesn't lead to one kind of record, which Nova doesn't bring in.",
	},
	"case-list-callout": {
		"not-yet":
			"This uses a lookup from the case list into another Android app, which Nova can't hold yet.",
	},
	"case-list-columns": {
		never: "This uses a column format, which Nova doesn't bring in.",
	},
	"case-list-filter": {
		never:
			"Nova can’t tell which cases this filter will show on every route to the list. You can check which values the filter uses in CommCare HQ.",
	},
	"case-list-optimizations": {
		never: "This uses a case list speed setting, which Nova doesn't bring in.",
	},
	"case-list-registration": {
		never:
			"The form offered from a case list here returns with a search for the case it may not create, which Nova doesn't bring in.",
		"not-yet":
			"The form offered from a case list here returns through the first menu carrying a case another form reads as a different kind or number of cases, which Nova can't hold yet.",
	},
	"case-list-setup": {},
	"case-list-sorting": {
		never:
			"This orders the case list by a value whose kind Nova can't tell, which Nova doesn't bring in.",
	},
	"case-preloads": {},
	"case-property-names": {},
	"case-sharing": {},
	"case-tile-group-index": {},
	"case-tiles": {
		never:
			"A case tile here is missing a field one of its positions needs, or shows the case above a form in a way CommCare can't settle, which Nova doesn't bring in.",
		"not-yet": "This uses a case tile layout, which Nova can't hold yet.",
	},
	"case-types": {},
	"child-cases": {
		never:
			"This form opens a case of its menu's own type, and this project space leaves out the link between the two.",
	},
	"commcare-version": {},
	"connect-blocks": {},
	"connect-work-area-requests": {},
	"custom-assertions": {
		never: "This uses custom assertions, which Nova doesn't bring in.",
	},
	"custom-device-properties": {
		never: "This uses custom device properties, which Nova doesn't bring in.",
	},
	"data-registry": {
		never: "This uses a data registry, which Nova doesn't bring in.",
	},
	"data-sources": {
		"not-yet":
			"A results screen or a form here reads a search answer in a way Nova can't hold yet.",
	},
	"deep-links": {
		never:
			"A deep link here has an ID with a space at its start or end, or an argument that names no case its form creates, which Nova can't keep exactly.",
	},
	"display-conditions": {
		never:
			"This condition reads a value that the worker’s menu cannot use. In CommCare HQ, choose a condition that uses the information available on that menu, then bring the app in again.",
	},
	"display-only-forms": {
		"not-yet":
			"A case chosen on the first menu here would reach a form or case list that reads a different number of cases under the same name, which Nova can't hold yet.",
	},
	expressions: {
		never:
			"An expression here reads a place's or the worker's information under a name Nova can't hold, such as one that differs from another only in capital letters.",
	},
	"form-case-management": {
		"not-yet":
			"This form's case management is set up in a way Nova can't hold yet.",
	},
	"form-settings": {},
	"form-answer-addresses": {},
	"form-source": {},
	"hand-written-content": {
		never:
			"This uses hand-written XML or settings that no CommCare HQ page edits, which Nova doesn't bring in.",
	},
	"hierarchical-locations": {
		never:
			"This uses the older, nested list of places, which Nova doesn't bring in.",
	},
	"instance-text": {},
	"language-codes": {},
	"lookup-selection": {
		never:
			"This uses choosing from a lookup table before the case list, which Nova doesn't bring in.",
	},
	"lookup-tables": {
		"not-yet":
			"A lookup table here uses something Nova can't hold yet, or is larger than Nova takes.",
	},
	"media-by-language": {},
	"media-files": {},
	"menu-badges": {
		never:
			"This badge has no label or value Nova can show on the worker’s menu. In CommCare HQ, choose a badge label or a calculation that uses data available on that menu, then bring the app in again.",
	},
	"menu-display": {},
	"menu-settings": {},
	"menu-structure": {},
	"mirror-menus": {
		never:
			"This uses the older kind of mirror menu, which Nova doesn't bring in.",
	},
	"missing-media-files": {},
	"mobile-reports": {
		never: "This uses mobile reports, which Nova doesn't bring in.",
	},
	"parent-selection": {
		never:
			"This uses a first case that is no parent of the second, which Nova doesn't bring in.",
	},
	"print-templates": {
		never: "This uses a print template, which Nova doesn't bring in.",
	},
	"question-appearance": {
		never: "This uses a display style, which Nova doesn't bring in.",
	},
	"question-choices": {
		"not-yet":
			"A question's choices here are set up in a way Nova can't hold yet.",
	},
	"question-ids": {
		never:
			"Two questions here share one place in the form's data, so Nova can't tell them apart.",
	},
	"question-logic": {},
	"question-media": {},
	"question-text": {},
	"question-types": {},
	repeats: {},
	"save-to-case": {
		never:
			"Nova can’t match this Save to Case question to one case change. You can review its source and the case it updates in CommCare HQ.",
		"not-yet": "This uses a Save to Case question, which Nova can't hold yet.",
	},
	"search-default-filters": {
		never:
			"A search filter here sets how the search itself runs from a value worked out on the device.",
		"not-yet": "This uses a search filter, which Nova can't hold yet.",
	},
	"search-expressions": {
		never: "This uses a search expression, which Nova doesn't bring in.",
		"not-yet": "This uses a search expression, which Nova can't hold yet.",
	},
	"search-fields": {
		"not-yet": "A search field here is set up in a way Nova can't hold yet.",
	},
	"search-setup": {
		never: "This uses a search setting, which Nova doesn't bring in.",
		"not-yet": "This uses a search setting, which Nova can't hold yet.",
	},
	"shadow-forms": {},
	"supply-features": {
		never: "This uses CommCare Supply features, which Nova doesn't bring in.",
	},
	"text-backslashes": {},
	"text-characters": {},
	"text-placeholders": {},
	"training-menus": {
		never:
			"This uses a training menu or release notes form, which Nova doesn't bring in.",
	},
	"translation-overrides": {
		"not-yet":
			"This uses its own wording for a menu, form or list, kept in the app's translations, which Nova can't hold yet.",
	},
	"visit-scheduler": {
		never: "This uses a visit schedule, which Nova doesn't bring in.",
	},
	"worker-record": {
		never:
			"This uses a name for the worker's own record, or for one of its details, that Nova can't hold.",
		"not-yet":
			"This reads or writes the worker's own record in a way Nova can't hold yet.",
	},
	"writer-types": {
		"not-yet":
			"A case property here takes answers of kinds that don't match, which Nova can't hold yet.",
	},
};

/** What is set up, ending in its verb: "Case sharing is", "A question's choices are". */
export const FIX_IN_HQ_STEMS: Readonly<Partial<Record<Subject, string>>> = {
	"advanced-forms": "The cases this advanced form loads or opens are",
	"after-submit": "Where this form goes after it is sent is",
	"android-app-dependencies": "The Android apps this app depends on are",
	"app-logos": "An app logo is",
	"app-settings": "An app setting is",
	"menu-display": "The menu layout is",
	"auto-select": "Choosing a case automatically is",
	"case-detail-tabs": "A tab on the case detail screen is",
	"case-list-callout": "A lookup from the case list is",
	"case-list-columns": "A column is",
	"case-list-filter": "The case list filter is",
	"case-list-registration": "The form offered from the case list is",
	"case-list-setup": "The case list is",
	"case-list-sorting": "A sort rule is",
	"case-preloads": "A question that loads a case value is",
	"case-property-names": "A case property name is",
	"case-sharing": "Case sharing is",
	"case-tiles": "A case tile is",
	"child-cases": "A child case is",
	"connect-blocks": "A CommCare Connect block is",
	"data-sources": "Something this app reads from the device is",
	"deep-links": "A deep link is",
	"display-conditions": "A display condition is",
	"display-only-forms": "A menu whose forms show in the menu above is",
	"form-case-management": "This form's case management is",
	"form-settings": "A form setting is",
	"form-source": "Part of this form's source is",
	"lookup-tables": "A lookup table is",
	"menu-badges": "A menu badge is",
	"menu-settings": "A menu setting is",
	"menu-structure": "How this menu is nested is",
	"parent-selection": "Choosing a parent case first is",
	"question-appearance": "A question's display style is",
	"question-choices": "A question's choices are",
	"question-logic": "A question's logic is",
	"question-media": "Media on a question is",
	"question-text": "A question's text is",
	"question-types": "A question is",
	repeats: "A repeat group is",
	"save-to-case": "A Save to Case question is",
	"search-default-filters": "A search filter is",
	"search-expressions": "A search expression is",
	"search-fields": "A search field is",
	"search-setup": "The search is",
	"shadow-forms": "A shadow form is",
	"worker-record": "A use of the worker's own record is",
};

/** How it is set up, by cause. `below-floor` has no clause: its one sentence is whole. */
export const FIX_CAUSE_CLAUSES: Readonly<
	Record<Exclude<FixCause, "below-floor">, string>
> = {
	"hq-refuses": "set up in a way CommCare HQ can't save or build.",
	"breaks-when-run":
		"set up in a way that doesn't work when the app runs, though CommCare HQ builds it.",
	either:
		"set up in a way CommCare HQ can't save or build, or that doesn't work when the app runs.",
};

/** A whole sentence for one subject and cause, which is read in place of stem and clause. */
export const FIX_IN_HQ_SENTENCES: Readonly<
	Partial<Record<Subject, Partial<Record<FixCause, string>>>>
> = {
	"media-by-language": {
		"hq-refuses":
			"A media slot is blank in one language and has a file in another. CommCare HQ fills the blank when it saves the form. Choose the file you want for each language in CommCare HQ, save the form and try again.",
		"breaks-when-run":
			"A translation uses a media file whose type has no entry in the form’s default language. In CommCare HQ, add a file of that type in the default language or remove it from the translation, then try again.",
	},
	"answer-groups": {
		"hq-refuses":
			"An answer here is kept under a group CommCare HQ's form designer can't keep it under: at the top level of the form for a question inside a group, which the designer reports as invalid each time it opens the form, or under another group for a whole group, whose answers its next save loses. Keeping the answer with its question in the form designer's Data Parent setting fixes it.",
	},
	"case-tile-group-index": {
		"breaks-when-run":
			"The case tile’s parent case index name starts with a hyphen. CommCare can’t use it to open the grouped case list. In CommCare HQ’s Case List settings, you can choose an existing index that starts with a letter or underscore, then bring the app in again.",
	},
	"writer-types": {
		"breaks-when-run":
			"An answer here sends a date as the case owner. CommCare can’t find the assigned owner using that date. Choose how to assign the case in CommCare HQ, then bring the app in again.",
	},
	"case-list-callout": {
		"breaks-when-run":
			"The Android case list opens before the worker chooses a case, so the lookup cannot read a field from that case. In CommCare HQ’s Case List settings, use quoted text if the lookup should send a fixed value, then check the app again.",
	},
	"build-profiles": {
		"hq-refuses":
			"An installation needs a default language. On the app’s Releases page, open Application Profiles and choose each language once from the app’s languages.",
	},

	"app-document": {
		"hq-refuses":
			"Part of how this app is stored is something CommCare HQ can't save or build.",
	},
	"app-name": {
		"breaks-when-run":
			"The app's name holds \\n, a backslash before # or a carriage return. CommCare's lists of apps, on a phone and in Web Apps, show the name one way, while the app's own screens show a line break, # alone or only the text before the carriage return. Writing the name without them fixes it.",
	},
	"blank-form": {
		"hq-refuses":
			"A form here has no questions, which CommCare HQ won't build.",
	},
	"carriage-returns": {
		"breaks-when-run":
			"A text here holds a carriage return, where devices end the text's line. Devices don't show the text as written, and they read the part after the carriage return as a line of its own, which can set the wording of another text. Without the carriage return, devices show the whole text.",
	},
	"form-answer-addresses": {
		"hq-refuses":
			"The form designer uses this answer root to read the form itself. A different root, such as survey, and matching question paths let it open the form.",
		"breaks-when-run":
			"Workers cannot read answers under this root. A name such as survey, used at the start of each question path, makes the answers reachable.",
	},
	"case-types": {
		"hq-refuses":
			"A case type here holds a character CommCare HQ's menu settings can't save.",
	},
	"commcare-version": {
		"below-floor":
			"This app is built for a CommCare version below 2.57, the earliest Nova publishes to.",
	},
	"connect-work-area-requests": {
		"breaks-when-run":
			"CommCare HQ keeps the photo but sends Connect only its filename. Connect declines the whole submission, including any delivery in it. To record a visit, the delivery can use the work area ID. For an inaccessible area, the worker can send the request through the opportunity's work-area process.",
		"hq-refuses":
			"CommCare HQ's form designer replaces part of this work-area request when it saves the form. The worker can send inaccessible-area requests through the opportunity's work-area process. If the form records a visit, its delivery can use the work area ID.",
	},
	expressions: {
		"breaks-when-run":
			"An expression here is one CommCare can't run, though CommCare HQ builds it.",
		either:
			"An expression here is one CommCare can't run or CommCare HQ can't build.",
		"hq-refuses": "An expression here is one CommCare HQ can't build.",
	},
	"instance-text": {
		either:
			"A name or description here holds text that CommCare HQ reads as a data source. A space before its bracket keeps it as text.",
	},
	"language-codes": {
		"hq-refuses":
			"A language code here is one CommCare HQ's Languages page can't save.",
	},
	"media-files": {
		"breaks-when-run":
			"A media file here is in a format CommCare can't show or play.",
		"hq-refuses":
			"A media file here is kept at a path CommCare HQ can't build into the app.",
	},
	"mirror-menus": {
		"hq-refuses":
			"In this mirror menu’s settings on CommCare HQ, check the source menu, the forms and submenus it lists, and whether it shows a separate case list. Nova can bring the menu in once CommCare HQ can keep these choices.",
	},
	"missing-media-files": {
		"breaks-when-run":
			"The app points at a media file here that CommCare HQ doesn't have. Workers meet a missing file there, and Android may not start the app at all.",
	},
	"question-logic": {
		"breaks-when-run":
			"An attachment question here starts with a file. Web Apps clears that file as the form opens, and Android can't open the form. Leaving its starting value empty in the form designer fixes it.",
	},
	"question-ids": {
		"hq-refuses":
			"A question ID here is one CommCare HQ's form builder can't keep.",
		"breaks-when-run":
			"An answer here is named case, so workers' devices read it as a case change. Renaming it in the form designer, such as case_note, keeps it an answer.",
	},
	"text-backslashes": {
		"breaks-when-run":
			"A text here shows on devices with a backslash right before #, which Nova can't hold. Taking out the backslashes before # fixes it.",
	},
	"text-characters": {
		"hq-refuses":
			"A text here holds a character Nova can't write into an app, such as a control character. Taking it out in CommCare HQ fixes it.",
	},
	"text-placeholders": {
		"breaks-when-run":
			"A name or label here holds a ${ that CommCare reads as a placeholder on some screens, such as Android's menus and every screen title, while other screens show it as typed. Taking out the ${ and what follows it up to its closing brace, where it has one, fixes it.",
	},
	"translation-overrides": {
		either:
			"A key in the app's translations starts or ends with a space, or holds =, # or a line break. CommCare HQ writes it so devices read its wording as another text's or as none, and some such keys stop CommCare HQ's build. Removing the key, or writing it without those characters, in CommCare HQ fixes it.",
	},
};

/**
 * A whole sentence for one manifest entry, read in place of its subject's:
 * an entry whose refusal turns on one exact rule a person can act on (a name
 * HQ's own checks can't read) says that rule, where it applies and how to
 * get past it. `findingLine` adds the name itself ("In CommCare HQ: …").
 */
export const FIX_IN_HQ_ENTRY_SENTENCES: Readonly<Record<string, string>> = {
	"menus-and-case-lists/distance-on-a-calculation-without-coordinates":
		"This list sorts by distance, but a calculation can give a value the device can’t read as a location. In CommCare HQ, you can change the calculation to give coordinates or a blank, or choose a different sort order.",
	"case-search/required-or-validation-test-outside-what-nova-types":
		"This question checks answers from a Search that hasn’t run on this route. You can change the check in CommCare HQ to use answers from the current Search.",
	"case-search/xpath-query-condition-nova-s-checker-refuses":
		"This filter uses answers from a Search that hasn’t run on this route. You can change the filter in CommCare HQ to use answers from the current Search.",
	// HQ's Case Search editor never lets a person type a group's name or key:
	// case_claim.js::search_properties.subscribe names each group
	// group_header_<its row> and gives every field the key of the group above
	// it whenever the list of rows changes, and ::_getProperties saves that,
	// leaving out a field with a blank name. So adding a field and removing it
	// again renames every group (proof/webapps/
	// test_search_group_language_fallback.py walks it for each shape whose
	// settings open; a group with no name stops the settings from opening).
	"case-search/search-group-layout-unreadable":
		"CommCare HQ can't build this Search group, or its Case Search editor can't keep it. Where this menu's Case Search settings open in CommCare HQ, you can add a search field and remove it again, and CommCare HQ names each group afresh. Save there, then bring the app in again.",
	"questions/a-savetocase-retype-of-the-worker-s-record":
		"A Save to Case question here gives the worker's own record a new case type. The next time the mobile worker is saved, CommCare HQ makes them a new, empty record, and what this form saved stays on the old one. In CommCare HQ, you can remove the case_type update from this Save to Case question.",
	"menus-and-case-lists/first-menu-registration-return-without-a-compatible-case":
		"After the form offered from this case list is sent, CommCare stops with an error, because the return reads the first menu's case and the form never has one. In CommCare HQ, you can give this menu and the registration form the first menu's case type, or move this menu out from under the first menu.",
	"forms-and-case-writes/typed-hidden-clock-cannot-convert-in-commcare":
		"CommCare stops this form because a Hidden Value tries to convert an input it can't read as a date. Check the input to date() in the Hidden Value's calculation in CommCare HQ.",
	"forms-and-case-writes/form-requires-none-with-child-cases-but-no-open":
		"Saving this form in CommCare HQ’s Case Management makes workers select an existing case. To open an independent case, move the create into a Save to Case question.",
	"forms-and-case-writes/subcases-reference-id-invalid-xml-name":
		"CommCare HQ can't build the child case connection with this name, which isn't one XML name. In CommCare HQ, you can give the connection a name such as parent_record.",

	"menus-and-case-lists/null-entry-in-case-columns":
		"One of this menu’s column entries is missing its definition. CommCare HQ can’t open the Case List editor or build the app with that entry. You can restore a revision with valid columns in CommCare HQ and try again.",
	"menus-and-case-lists/child-menu-reading-a-grouped-root-case-its-root-never-asks-for":
		"Workers can’t open this menu’s forms on Web Apps or Android. The menu it sits under groups the cases in its list and its first form opens a chosen case, so this menu needs that case’s group, but the menu above shows its forms before a case is chosen: a form it lists opens without that case, or a menu showing its forms there needs the group first. In CommCare HQ, you can have every form the menu above lists open its chosen case (move the others to another menu, and give each menu that shows its forms there, this one too if it does, its own screen), start the menu above with a form that opens without a chosen case, stop grouping that list, or move this menu out from under it.",
	"menus-and-case-lists/case-tile-group-uses-last-position":
		"CommCare cannot use last() to open the grouped case list. In CommCare HQ’s Case List settings, you can choose a named connection or select it by a specific position.",
	"menus-and-case-lists/case-tile-group-by-missing-connection-attribute":
		"CommCare cannot open the grouped list because case connections have no attribute with this name. In CommCare HQ’s Case List settings, you can group by the connection itself, its case type or its relationship.",
	"case-search/address-receiver-uses-a-reserved-component-name":
		"The address picker does not provide this part of an address. In CommCare HQ, you can choose an address part such as city or region for this field.",
	"forms-and-case-writes/root-open-index-unavailable-on-either-worker":
		"Web Apps cannot open this form because of the case link's name. Older supported Android versions cannot read the link. In CommCare HQ, you can choose a name that starts with an ASCII letter or underscore and uses only those characters and digits.",
	"forms-and-case-writes/repeat-open-index-unavailable-on-either-worker":
		"This repeat creates a case link with a name Web Apps cannot save and Android cannot read. In CommCare HQ, you can use ordinary letters, digits or underscores for the link name.",
	"forms-and-case-writes/index-identifier-outside-an-xml-element-name":
		"Web Apps can't open this form because of the case link's name, and older supported Android versions can't read the link. This happens even when the case is never opened, because CommCare HQ adds the link to the form either way. In CommCare HQ, you can choose a link name that starts with an ASCII letter or underscore and uses only those characters and digits.",
	"expressions-and-data/search-input-results-read-before-a-search-loads-it":
		"This reads the worker's Search answers in a place CommCare reads before it has loaded them. In Web Apps the case list or the chosen case stops. On Android the case list doesn't load, or the worker sees an error and the form can't be saved. In CommCare HQ, you can read the answers in the search results instead, such as in a calculated column, or remove the read.",
	"expressions-and-data/search-input-results-read-in-a-menu-s-display-condition-or-badge":
		"This menu's display condition or badge reads the worker's Search answers, which CommCare hasn't loaded when it lists the app's menus. Web Apps shows none of the app's menus, and Android shows the worker an error in place of them. In CommCare HQ, you can remove the read from the condition or badge, or read the answers in the search results instead.",
	"forms-and-case-writes/load-index-name-no-worker-runs-in-the-list-filter":
		"Web Apps and Android can't use the case list this form chooses its case from, because of the case link name it follows. CommCare reads the name as part of that list's filter, and with this name the app doesn't install or the list doesn't load: the name is blank, holds characters CommCare can't read there, or is a star (*), a path or an attribute (@). In CommCare HQ, you can choose a link name that starts with a letter or underscore and uses only letters, digits or underscores, such as parent.",
	"forms-and-case-writes/update-key-holding-a-non-ascii-core-name-character":
		"Neither Web Apps nor older supported Android versions can use this case property name here. Web Apps can't save a form that writes a property name with letters outside ASCII. Older supported Android versions can't read some of this name's letters, and Web Apps can't either when the form only loads or reads the property. In CommCare HQ, you can choose a name made of unaccented letters, digits, underscores or hyphens. If existing cases use this property, you can move their values before switching the form to the new name.",
	"forms-and-case-writes/basic-update-key-with-a-roman-numeral":
		"The form builder marks this Case Property name as an error because it contains a Roman numeral character. In CommCare HQ, you can choose a name with ordinary letters or digits. If existing cases use this property, move its values before switching the mapping.",
	"menus-and-case-lists/standalone-search-result-list-answer-without-web-apps":
		"Android keeps the Search results without the answers that produced them. Remove this calculated column in CommCare HQ, or use this feature in a Web Apps-only app.",
	"menus-and-case-lists/search-calculation-without-query":
		"Workers can reach this column without running the Search it needs. When the calculation reads the missing answers or results, the list or Details can fail to open. In CommCare HQ, you can use a property of the case instead or make sure the Search runs first wherever this column appears.",
	"menus-and-case-lists/translatable-text-on-owner-name":
		"CommCare HQ offers Translatable Text only for calculated properties. To keep showing the owner’s name, you can save a copy of any phrases you need and choose Plain for this field in CommCare HQ.",
	"menus-and-case-lists/detail-max-select-value-above-101-on-android-only-app":
		"Android cannot open the form from this several-case list. In CommCare HQ’s Case List settings, you can let workers choose one case at a time, or open the workflow in Web Apps if they need to choose several.",
	"menus-and-case-lists/case-tile-group-path-through-a-scalar-index":
		"A case tile’s group tries to read inside a case connection. Choose the connection itself in CommCare HQ’s Case List settings, save, then bring the app in again.",
	"expressions-and-data/bare-fingerprint-query-without-a-supplier":
		"This Hidden Value reads a lookup count the form never receives, so the form cannot open on Android. In CommCare HQ, you can remove the calculation or check for a result before reading the count.",
	"questions/a-savetocase-create-with-no-case-type-or-no-case-name":
		"A Save to Case question here creates a case with its Case Type or Case Name left empty, so CommCare stops every submission of the form, and once CommCare HQ's form builder saves the form, CommCare HQ won't build the app. You can fill in the Case Type and Case Name in CommCare HQ, or remove the question.",
	"questions/video-inline-as-the-only-content-of-a-help-text":
		"The inline video in this question’s help cannot play. Add help text and attach the file as a regular video, or move the inline video to the question label.",
	"expressions-and-data/non-ascii-lookup-name-in-a-condition-hq-checks":
		"A menu or form display condition here reads a lookup table or column whose name holds a letter outside unaccented a to z, and CommCare HQ checks those conditions with a reader that can't read it, so it won't build the app. Renaming the table or column in CommCare HQ to unaccented letters, digits, _, . and -, or changing the condition, fixes it.",
	"expressions-and-data/non-ascii-lookup-name-in-a-search-option-hq-checks":
		"The search button's display condition, or the owners a search leaves out, reads a lookup table or column whose name holds a letter outside unaccented a to z. CommCare HQ's Search options page can't save such an expression, so the search couldn't be changed there. Renaming the table or column in CommCare HQ to unaccented letters, digits, _, . and -, or changing the expression, fixes it.",
	"expressions-and-data/tag-has-own-property":
		"CommCare HQ's form builder doesn't open any form in this project space, because a lookup table here is tagged hasOwnProperty, so Nova can't bring in an app from it. Nova can bring the app in once no table in the project space carries that tag.",
	"expressions-and-data/tag-proto-read-by-a-form":
		"A form here reads a lookup table tagged __proto__. CommCare HQ's form builder drops that table from the form when it saves it, and CommCare HQ then won't build the form. Reading the table from a case list, a column or a display condition instead keeps it working.",
	"expressions-and-data/non-ascii-lookup-name-a-form-reads":
		"A form here reads a lookup table whose export tag holds a letter outside unaccented a to z. CommCare HQ's form builder loses that table from the form when it saves, and CommCare HQ then won't build the form. Renaming the tag in CommCare HQ to unaccented letters, digits, _, . and - fixes it.",
};

const NOT_YET_ENTRY_SENTENCES: Readonly<Record<string, string>> = {
	"forms-and-case-writes/automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing":
		"After this form is sent, it goes on to a form that opens a case of the kind this form creates in Save to Case. CommCare HQ's link doesn't hand the new case on, so Web Apps asks the worker to choose a case and Android opens that form on the case this form opened with. Nova can't hold this yet. In CommCare HQ, you can link to the destination's menu instead, so workers choose the case there.",
	"forms-and-case-writes/form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under":
		"This form's case list chooses several cases, and after it is sent, its link reads the ID CommCare HQ gives a case this form makes. CommCare HQ creates no case under that ID in a form like this, so Web Apps asks the worker to choose a case where the link opens the next form. Nova can't hold this yet. In CommCare HQ, you can link to the next form's menu instead, so workers choose the case there.",
	"forms-and-case-writes/automatic-form-link-reading-the-form-s-own-case-of-another-type":
		"After this form is sent, it goes on to a form that opens a different kind of case, with no case named on the link. CommCare HQ's link hands on the case this form opened with in its place, so Web Apps asks the worker to choose a case and Android opens that form on the case this form opened with. Nova can't hold this yet. In CommCare HQ, you can link to the destination's menu instead, so workers choose the case there.",
	"expressions-and-data/session-data-fingerprintquery":
		"This reads how many results an Android companion lookup returned in a place or a spelling Nova can't hold yet: a case list, a later selection, a display condition, an opening value in a form that keeps one named fingerprintquery, or a path written other than session/data/fingerprintquery with a position or filter only at its end. Written that way in a form or its links, the read comes in to Nova.",
	"application-and-settings/translations-generated-key-anything-else":
		"In one language, the app's translations name an image or recording here that Nova can't hold yet, such as a case list image whose address holds a NUL character.",
	"application-and-settings/translations-generated-navigation-file-not-packaged":
		"In one language, the app's translations name an icon or recording here that Nova can't hold yet. For example, its address holds a NUL character or starts as a web address that doesn't parse, or the item's own file is one Nova leaves out of the app.",
	"forms-and-case-writes/update-key-whose-index-segments-include-user-each-parent-host-or":
		"This change follows a case link named user that starts at, or reaches, a record CommCare keeps for case claims or case ownership. Nova can’t save through that link yet. In CommCare HQ, you can save the change from a form that opens the linked case itself. If the change belongs on the worker’s own case, use the worker record action.",
	"forms-and-case-writes/index-path-through-a-case-type-the-app-does-not-fix":
		"This change needs a link that identifies one destination case. In CommCare HQ, you can declare one destination case type for each link in the case-opening form. If the path can still reach more than one case of that type, select the destination case directly.",
	"forms-and-case-writes/loadupdateaction-case-properties-key-with-on-a-load-with-no-case":
		"This change saves through a link that starts at the worker’s own record, uses a link name Nova can’t write yet, or reaches a record CommCare keeps for case claims or case ownership. In CommCare HQ, you can save the change from the selected case that holds the link, or select the destination record directly.",
	"forms-and-case-writes/load-index-name-a-worker-runs-that-nova-does-not-hold":
		"This form chooses its case through a case link name Nova can't hold yet. If you'd like to bring the app in now, you can choose a link name in CommCare HQ made of letters, digits or underscores that Web Apps and Android both read, such as parent.",
	"menus-and-case-lists/lookup-extra-with-a-fixed-integer-sum":
		"This case list sends a saved calculation to its Android companion. Depending on how Android is set up, the companion receives the calculation as written or its result. Nova can't hold both behaviors yet.",
};

/** The sentence a `fix-in-hq` finding of this subject and cause reads. */
export function fixInHqSentence(subject: Subject, cause: FixCause): string {
	const whole = FIX_IN_HQ_SENTENCES[subject]?.[cause];
	if (whole !== undefined) return whole;
	const stem = FIX_IN_HQ_STEMS[subject];
	if (stem !== undefined && cause !== "below-floor")
		return `${stem} ${FIX_CAUSE_CLAUSES[cause]}`;
	throw new Error(
		`A finding of the subject "${subject}" with the cause "${cause}" has no sentence to read. Every pair a manifest entry gives needs a stem in FIX_IN_HQ_STEMS (with a clause for the cause) or a whole sentence in FIX_IN_HQ_SENTENCES, in lib/publish/hqFindingCopy.ts.`,
	);
}

// ---------------------------------------------------------------------------
// Places and lines
// ---------------------------------------------------------------------------

/** A place, as one line: "Registration, in the menu Households". */
export function placeLine(place: HqPlace): string {
	switch (place.kind) {
		case "app":
			return "The app";
		case "app-settings":
			return "App settings";
		case "languages":
			return "Languages";
		case "menu":
			return `The menu ${place.name}`;
		case "case-list":
			return `The case list of ${place.name}`;
		case "case-detail":
			return `The case details of ${place.name}`;
		case "search":
			return `The search of ${place.name}`;
		case "form":
			return `${place.name}, in the menu ${place.menuName}`;
		case "question":
			return `The question ${place.path}, in ${place.formName}`;
		case "lookup-table":
			return `The lookup table ${place.tag}`;
		case "media":
			return `The file ${place.path}`;
		case "organization":
			return "The organization";
	}
}

/**
 * One finding as the account shows it. A manifest finding reads its pair's
 * sentence; a circumstance an account holds reads its block's title, and
 * `circumstanceBlock` gives its body and next step. A stop is shown where the
 * person stands and is never in an account.
 */
export function findingLine(finding: Finding): {
	readonly sentence: string;
	/**
	 * `detail.name`, shown after the sentence as "In CommCare HQ: <name>", for a manifest finding
	 * and for a circumstance whose row holds `name: "line"`; null otherwise.
	 */
	readonly named: string | null;
} {
	if (finding.subject === null) {
		if (finding.standing === "stop")
			throw new Error(
				`The circumstance "${finding.code}" ends a reading, so no account holds it. A stop is worded by circumstanceBlock where the person stands.`,
			);
		const row: { readonly standing: string; readonly name?: string } =
			CIRCUMSTANCE_STANDINGS[finding.code];
		return {
			sentence: CIRCUMSTANCE_COPY[finding.code].title,
			named: row.name === "line" ? (finding.detail.name ?? null) : null,
		};
	}
	return {
		sentence:
			finding.code === "questions/android-app-callout-that-cannot-be-recreated"
				? "The Android app connection here needs a change in CommCare HQ. You can recreate it on the question that opens the app, choose where its results go, save the form and try again."
				: manifestSentence(
						finding.subject,
						finding.standing,
						finding.cause,
						finding.code,
						finding.detail.reason,
					),
		named: finding.detail.name ?? null,
	};
}

function manifestSentence(
	subject: Subject,
	standing: FindingStanding,
	cause: FixCause | undefined,
	code: string,
	reason: string | undefined,
): string {
	if (standing === "fix-in-hq") {
		if (Object.hasOwn(FIX_IN_HQ_ENTRY_SENTENCES, code))
			return FIX_IN_HQ_ENTRY_SENTENCES[code];
		if (cause === undefined)
			throw new Error(
				`The finding for "${code}" is something to change in CommCare HQ but carries no cause, so there is no sentence to choose. A manifest finding takes its cause from fixCauseOf(entry).`,
			);
		return fixInHqSentence(subject, cause);
	}
	if (
		code === "menus-and-case-lists/detail-filter-value-outside-predicate" ||
		code ===
			"menus-and-case-lists/usexpathexpression-field-xpath-outside-valueexpression"
	) {
		if (reason === "arm-unavailable:count-search-row-children")
			return "This counts fields that can differ between a Search result and a saved case. You can count specific case properties instead.";
		if (reason === "call:position")
			return "The list can stop loading when this property is missing. To use the case’s position in the list, you can use position() with nothing inside the parentheses.";
		if (reason === "call:sleep")
			return "This calculation makes workers wait on each row. You can remove the wait in CommCare HQ and keep the value it returns.";
		if (subject === "case-list-columns")
			return "Nova can’t keep this column’s calculation and sort order together. You can check the calculation and its order in CommCare HQ.";
	}
	if (code === "expressions-and-data/a-form-expression-outside-what-nova-types")
		return "Nova can’t tell which record or value this expression reads. You can give the expression a specific source in CommCare HQ.";
	if (code === "questions/close-the-worker-record-in-save-to-case")
		return "This form can close a worker’s own record. Nova brings in updates to worker records. You can review the close in CommCare HQ.";
	const sentence =
		(standing === "not-yet" ? NOT_YET_ENTRY_SENTENCES[code] : undefined) ??
		FINDING_COPY[subject][standing];
	if (sentence === undefined)
		throw new Error(
			`A finding of the subject "${subject}" with the standing "${standing}" has no sentence to read (it came from "${code}"). Every pair a manifest entry gives needs its sentence in FINDING_COPY, in lib/publish/hqFindingCopy.ts.`,
		);
	return sentence;
}

// ---------------------------------------------------------------------------
// Circumstances
// ---------------------------------------------------------------------------

export interface CircumstanceCopy {
	readonly title: string;
	readonly body: string;
	/** What the person can do next, as an invitation. */
	readonly next: string;
}

/**
 * One block per circumstance, as templates. `{server}` is the server's label,
 * `{space}` the project space, `{app}` the HQ app's name ("this app" where
 * none is known), and `{name}` the finding's `detail.name`.
 * `circumstanceBlock` fills them.
 */
export const CIRCUMSTANCE_COPY: Readonly<
	Record<ReadCircumstance, CircumstanceCopy>
> = {
	"not-connected": {
		title: "Nova isn't connected to CommCare HQ on {server} yet",
		body: "Nova has no CommCare HQ account of yours on {server} to read with.",
		next: "You can connect one in Settings, then come back here.",
	},
	"key-not-accepted": {
		title: "CommCare HQ didn't accept your API key",
		body: "Nova tried to read {space} with your saved key and CommCare HQ turned it down. The key may have been removed or replaced.",
		next: "You can save a new key in Settings, then check again.",
	},
	"key-cannot-reach-space": {
		title: "Your saved key doesn't reach this project space",
		body: "The CommCare HQ key Nova has for you on {server} doesn't list {space}. It may be limited to another project space, or you may have joined {space} after it was saved.",
		next: "You can refresh your project spaces or save a new key in Settings, then check again.",
	},
	"plan-lacks-api-access": {
		title: "This project space's plan has no API access",
		body: "Nova reads an app through CommCare HQ's API, and {space}'s plan doesn't include it.",
		next: "Once the plan includes API access, you can check again. Someone who manages the project space's subscription can say when.",
	},
	"api-cut-off": {
		title: "CommCare HQ has paused API access",
		body: "CommCare HQ has paused API access for your account or for {space} after too many requests. Your key and the plan are fine.",
		next: "Dimagi support (support@dimagi.com) can turn it back on. Then you can check again.",
	},
	"not-a-member": {
		title: "Your account isn't part of this project space",
		body: "CommCare HQ says your account is no member of {space}, so Nova can't read its apps.",
		next: "You can ask an admin of {space} to add you, or choose another project space.",
	},
	"cannot-read-worker-data": {
		title: "CommCare HQ refused access to worker data",
		body: "Nova needs to read the lookup data that CommCare sends to a worker in {space}. CommCare HQ refused that request.",
		next: "An admin of {space} can check Mobile App Access for your account. Then you can try again.",
	},
	"cannot-edit-apps": {
		title: "Your account can't edit apps here",
		body: "Reading an app and the lookup tables it uses needs the Edit Apps permission on {space}, and your account doesn't have it.",
		next: "You can ask an admin of {space} for Edit Apps, then check again.",
	},
	"cannot-access-apis": {
		title: "Your account can't use the API here",
		body: "Reading an app's forms and its list of lookup tables needs the Access APIs permission on {space}, and your account doesn't have it.",
		next: "You can ask an admin of {space} for Access APIs, then check again.",
	},
	"cannot-read-organization": {
		title: "Nova couldn't read this project space's organization",
		body: "{app} reads places, and reading them from {space} needs Locations on its plan and the Edit Locations permission on your account. CommCare HQ doesn't say which of the two is missing.",
		next: "An admin of {space} can check both. Then you can check again.",
	},
	"app-gone": {
		title: "CommCare HQ no longer has this app",
		body: "Nova asked {space} for {app}, and CommCare HQ holds no app by that ID. It may have been deleted.",
		next: "You can go back and choose from the apps {space} has now.",
	},
	"app-deleted": {
		title: "This app was deleted in CommCare HQ",
		body: "{app} is in {space}'s deleted apps, so there is nothing current for Nova to read.",
		next: "If it was deleted by mistake, you can restore it in CommCare HQ and check again.",
	},
	"linked-app": {
		title: "Nova can't bring in a linked app",
		body: "{app} is a linked app. CommCare HQ rewrites it from another app each time that one is pulled, so nothing Nova published to it would stay.",
		next: "You can bring in the app it is linked from instead.",
	},
	"remote-app": {
		title: "This app isn't kept in CommCare HQ",
		body: "{app} is hosted outside CommCare HQ, which only links to it, so there's nothing here for Nova to bring in.",
		next: "You can go back and choose another app from {space}.",
	},
	"rate-limited": {
		title: "CommCare HQ is busy",
		body: "CommCare HQ asked Nova to slow down, and it was still busy after Nova waited.",
		next: "You can check again in a few minutes. Nothing was changed.",
	},
	"hq-unavailable": {
		title: "CommCare HQ didn't answer",
		body: "Nova couldn't finish reading from CommCare HQ. It didn't answer in time, or it sent something Nova couldn't read.",
		next: "You can check again. If it keeps happening, CommCare HQ's status page may say why.",
	},
	"hq-gateway-refused": {
		title: "A security gateway turned Nova away",
		body: "A security gateway in front of CommCare HQ turned Nova's request away before CommCare HQ saw it, so it says nothing about your key or your permissions.",
		next: "You can check again in a few minutes. If it keeps happening, Dimagi support (support@dimagi.com) can help.",
	},
	"browser-only": {
		title: "CommCare HQ sent a page meant for a browser",
		body: "Nova asked {space} for an app and CommCare HQ answered with a page meant for a person, as it does when a project space asks you to sign in another way or isn't active.",
		next: "Opening {space} in CommCare HQ shows what it's asking for. Once that's settled, you can check again.",
	},
	"changed-while-reading": {
		title: "The app changed while Nova was reading it",
		body: "Someone saved {app} in CommCare HQ while Nova read it, twice in a row, so Nova stopped short of mixing two versions.",
		next: "You can check again once the edits there have settled.",
	},
	"already-in-nova": {
		title: "This app is already in Nova",
		body: "{app} is managed by a Nova app already, and one CommCare HQ app is managed by one Nova app so two can't publish over each other.",
		next: "You can check again in a moment to see where it is.",
	},
	"nova-busy": {
		title: "Nova is busy bringing in other apps",
		body: "Nova is reading other apps from CommCare HQ right now and ran out of room to read {app} as well, so it stopped. Nothing was changed, in Nova or in CommCare HQ.",
		next: "You can check again in a minute or two.",
	},
	"too-large": {
		title: "This app is larger than Nova brings in",
		body: "{app} is larger than the apps Nova brings in. That limit is Nova's, not the app's.",
		next: "There is nothing for you to change in the app. If you'd like Nova to bring in an app this size, you can tell the team through Give feedback in Nova's account menu.",
	},
	"too-intricate": {
		title: "This app takes more checking than Nova gives one app",
		body: "{app} needs more work to read than Nova spends on a single app of its size. That limit is Nova's, not the app's.",
		next: "There is nothing for you to change in the app. If you'd like Nova to bring in an app like this, you can tell the team through Give feedback in Nova's account menu.",
	},
	"menu-unreadable-in-hq": {
		title: "CommCare HQ can't summarize this menu",
		body: "CommCare HQ returned an error where its own summary of this menu's forms should be, so Nova has nothing sure to check its reading against.",
		next: "Opening each of the menu's forms in CommCare HQ's form builder usually shows which one is broken. Once it saves cleanly, you can check again.",
	},
	"installation-profile-key-unusable": {
		title: "An installation profile needs a new ID",
		body: "A worker following this installation link in CommCare HQ would miss the intended profile. Its ID cannot select a separate set of installation files.",
		next: "On the app’s Releases page in CommCare HQ, open Application Profiles. Recreate the affected profile with the same languages and practice worker, remove the old entry, then check again.",
	},
	"app-unreadable-in-hq": {
		title: "CommCare HQ can't summarize this app",
		body: "CommCare HQ returned an error where its own summary of this app's forms should be, so Nova has nothing sure to check its reading against.",
		next: "Opening the app's forms in CommCare HQ's form builder usually shows which one is broken. If they all open, Dimagi support (support@dimagi.com) can help. Then you can check again.",
	},
	"form-data-source-conflict": {
		title: "A form uses one name for two data sources",
		body: "CommCare HQ uses {name} to fill in submission details or case data. This form gives that name to a different source, so workers can receive different values.",
		next: "You can give the other source its own name in CommCare HQ and update the questions that read it, then check again.",
	},
	"unbuildable-data-source-name": {
		title: "CommCare HQ cannot build this data source",
		body: "CommCare HQ reads {name} as one of its built-in sources and cannot build an app with this reference.",
		next: "You can give the source and its references a distinct name in CommCare HQ, then check again.",
	},
	"shadow-disagrees": {
		title: "A question's logic says two things",
		body: "This question's logic and the copy the form builder keeps of it don't match, so Nova can't tell which one the author meant.",
		next: "Opening the form in CommCare HQ's form builder and saving it makes them match. Then you can check again.",
	},
	"media-file-unreadable": {
		title: "CommCare HQ doesn't have this file",
		body: "The app points at {name}, and CommCare HQ has no file there, so the app can't show or play it either.",
		next: "You can upload the file again in CommCare HQ, or remove it from the app there, then check again.",
	},
	"media-file-too-large": {
		title: "This file is larger than Nova reads",
		body: "The app points at {name}, and Nova reads no file that large. That limit is Nova's, not the app's.",
		next: "You can save a smaller copy of it in CommCare HQ, then check again.",
	},
	"media-picture-too-many-pixels": {
		title: "This picture is larger than CommCare HQ stores",
		body: "The app points at {name}. CommCare HQ takes no new picture that large, so Nova couldn't publish it.",
		next: "You can save a smaller copy of it in CommCare HQ, then check again.",
	},
	"media-not-played-where-app-runs": {
		title: "A media file doesn't play where this app runs",
		body: "The app points at {name}, and no platform that can run the rest of this app plays that file's format.",
		next: "You can replace it in CommCare HQ with a PNG or JPEG picture, an MP3 sound or an H.264 MP4 video, then check again.",
	},
	"table-index-unusable": {
		title: "CommCare cannot load this table’s index",
		body: "CommCare HQ indexed the field {name}. CommCare cannot install a lookup index with this name on the worker’s device.",
		next: "You can turn off indexing for this field in the lookup workbook in CommCare HQ, then check again.",
	},
	"table-rows-unreadable": {
		title: "CommCare HQ couldn't send this table's rows",
		body: "CommCare HQ listed the lookup table {name} and then couldn't send its rows. A row that holds a field with no value is one cause Nova knows of.",
		next: "You can open the table in CommCare HQ and fill in or remove that row, then check again.",
	},
	"table-value-too-long": {
		title: "CommCare cannot load a lookup value this long",
		body: "A value in {name} exceeds CommCare’s storage limit on a worker’s device.",
		next: "You can shorten it in CommCare HQ, then check again.",
	},
	"case-property-name-too-long": {
		title: "CommCare HQ cannot receive this case property name",
		body: "A case change writes a property whose name exceeds CommCare HQ’s 50,000-byte XML name limit.",
		next: "You can shorten the property name in CommCare HQ, then check again.",
	},
	"table-cell-unrepresentable": {
		title: "A lookup table holds a character CommCare can't carry",
		body: "The lookup table {name} in {space} holds a character CommCare can't carry in a value.",
		next: "You can take that character out in CommCare HQ, then check again.",
	},
	"android-search-choice-duplicate": {
		title: "Android cannot display the selected answer",
		body: "The Search field {name} in {space} offers two rows with the same saved value. When a worker picks that value, Android tries to select both rows and stops.",
		next: "You can change the saved values or filter the choices so the rows are offered separately.",
	},
	"table-choice-filter-unverified": {
		title: "Nova couldn’t verify the choices",
		body: "A question reads {name} in {space}. Nova couldn’t verify which rows a worker can see together or whether each choice has a label and a saved value.",
		next: "You can review the question’s display conditions, filter and choice columns in CommCare HQ.",
	},
	"table-choices-unusable": {
		title: "A lookup table's rows can't be a question's choices",
		body: "A question takes its choices from the lookup table {name} in {space}. The table may be empty, or the device may be unable to read a row. Each choice needs one label and one saved value. Saved values can’t contain spaces, tabs or line breaks. Each must be unique among the choices shown together.",
		next: "You can review the filter, choice columns, sort order and source rows in CommCare HQ, then check again.",
	},
	"no-platform-runs-everything": {
		title: "No one platform runs this whole app",
		body: "This uses {name}. Part of this app runs only in Web Apps and part only on Android, so workers on either would meet something that doesn't work.",
		next: "You can change one of these in CommCare HQ so one platform runs everything, then check again.",
	},
	"place-hierarchy-inconsistent": {
		title: "The place lists disagree",
		body: "Nova checked twice. A place, parent or level in {space} still disagrees with the rest of the organization.",
		next: "You can check the affected places and levels in CommCare HQ, then try again.",
	},
	"place-field-unusable": {
		title: "Some place information needs a change",
		body: "{name} in {space} contains a name or value that the app cannot carry.",
		next: "You can change that field in CommCare HQ, then check again.",
	},
	"place-value-order-unknown": {
		title: "A place field's worker text is unclear",
		body: "CommCare HQ sends {name} in {space} with its entries sorted. A worker sees them in their original order.",
		next: "You can store the intended worker text in that field in CommCare HQ, then check again.",
	},
	unrecognized: {
		title: "Nova met something it doesn't know",
		body: "Nova found something in this app it has no reading for yet. That gap is Nova's, and it has been reported to the team with what it was.",
		next: "There is nothing for you to change. You can check again after a Nova update.",
	},
	"read-back-differs": {
		title: "Nova couldn't confirm what it read",
		body: "Nova read {app}, and one of Nova's own checks on what it read didn't pass. That's Nova's mistake, not the app's, and it has been reported to the team.",
		next: "You can check again after a Nova update.",
	},
};

/** `no-platform-runs-everything`'s next step at a date and time question whose split is refused. */
const SPLIT_REFUSED_NEXT =
	"You can change how the date and time question {question} reads its own answer in CommCare HQ, then check again.";

/** What a surface knows when it draws a circumstance. */
export interface CircumstanceContext {
	/** The server's label. */
	readonly server: string;
	/** The project space. */
	readonly space: string;
	/** The HQ app's name, or null where none is known. */
	readonly app: string | null;
	/** How this surface writes a date: the viewer's locale date on screen, the UTC day over MCP. */
	readonly formatDate: (iso: string) => string;
}

/** A circumstance as every surface shows it, with every placeholder filled. */
export function circumstanceBlock(
	finding: CircumstanceFinding,
	context: CircumstanceContext,
): { readonly title: string; readonly body: string; readonly next: string } {
	const copy = CIRCUMSTANCE_COPY[finding.code];
	const fill = (template: string): string =>
		fillPlaceholders(template, finding, context);
	return {
		title: fill(copy.title),
		body: fill(copy.body),
		next: circumstanceNext(finding, context, fill),
	};
}

/**
 * A circumstance's next step. A template is filled before any value the
 * finding carries is put in, so an app's or a person's name that holds a
 * placeholder's spelling reads as written.
 */
function circumstanceNext(
	finding: CircumstanceFinding,
	context: CircumstanceContext,
	fill: (template: string) => string,
): string {
	if (finding.code === "already-in-nova" && finding.detail.claim !== undefined)
		return alreadyInNovaNext(finding.detail.claim, context.formatDate);
	if (
		finding.code === "no-platform-runs-everything" &&
		finding.detail.reason === "split-refused"
	) {
		if (finding.place.kind !== "question")
			throw new Error(
				`The finding "no-platform-runs-everything" says a date and time question's split is refused, but its place is ${placeLine(finding.place).toLowerCase()}, not a question, so its next step can't name the question. The reader raises it with the question's place.`,
			);
		const segments = finding.place.path.split("/").filter((s) => s !== "");
		const question = segments[segments.length - 1] ?? finding.place.path;
		return fill(SPLIT_REFUSED_NEXT).replace("{question}", () => question);
	}
	return fill(CIRCUMSTANCE_COPY[finding.code].next);
}

/**
 * A template with `{server}`, `{space}`, `{name}` and `{app}` filled. `{app}`
 * with no app known reads "this app", and "This app" where it opens a
 * sentence.
 */
function fillPlaceholders(
	template: string,
	finding: CircumstanceFinding,
	context: CircumstanceContext,
): string {
	return template.replace(
		/\{(server|space|name|app)\}/g,
		(_match, key: string, offset: number) => {
			switch (key) {
				case "server":
					return context.server;
				case "space":
					return context.space;
				case "name":
					return finding.detail.name ?? "";
				default: {
					if (context.app !== null) return context.app;
					return opensSentence(template, offset) ? "This app" : "this app";
				}
			}
		},
	);
}

function opensSentence(text: string, offset: number): boolean {
	const before = text.slice(0, offset).trimEnd();
	return before === "" || /[.!?]$/.test(before);
}

/** `already-in-nova`'s next step, which depends on who holds the app. */
export function alreadyInNovaNext(
	claim: HqAppClaimDetail | undefined,
	formatDate: (iso: string) => string,
): string {
	if (claim === undefined) return CIRCUMSTANCE_COPY["already-in-nova"].next;
	if (claim.kind === "open")
		return `It's ${claim.appName}, in a Project you're part of. You can open it from your apps.`;
	const { names, role } = claim.contact;
	if (names.length === 0)
		throw new Error(
			`An app held elsewhere in Nova since ${claim.at} names no one to ask. Who holds an HQ app is read with at least one contact: the person who brought it in, or the holding Project's owners.`,
		);
	const date = formatDate(claim.at);
	if (role === "person") {
		const name = names[0];
		return `${name} has had it in Nova since ${date}. You can ask ${name} to invite you, or to stop publishing to it from Nova so you can bring it in yourself.`;
	}
	return `It has been in Nova since ${date}. ${namesInWords(names)} can invite you, or stop publishing to it from Nova so you can bring it in yourself.`;
}
