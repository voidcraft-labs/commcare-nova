/**
 * Every sentence a migration notice says: one renderer per reason, one lead
 * per cutover, the builder chip, and the home page's line about a member's
 * saved CommCare HQ key.
 *
 * A renderer returns the line twice over: as plain text (what `get_app`
 * returns) and as runs (what the dialog draws, linking each entity that
 * still exists). The text is always the runs' texts joined, so the two can
 * never say different things.
 *
 * Dates are rendered as day and month in the viewer's locale and time zone,
 * and never written into a stored entry. Client-safe.
 */

import type { CasePropertyDataType } from "@/lib/domain/casePropertyTypes";
import type { OtherwiseDestination } from "@/lib/domain/forms";
import { CASE_SEARCH_BUTTON_LABEL } from "@/lib/domain/modules";
import {
	isReservedName,
	RESERVED_CONNECT_BLOCK_IDS,
} from "@/lib/domain/questionId";
import {
	type ReservedInstanceTagWord,
	reservedInstanceTagCause,
} from "@/lib/lookup/constants";
import { REEXPORT_AS } from "@/lib/media/platformPlayback";
import {
	COMMTRACK_OFF,
	FORM_ENTRY_SYNC_OFF,
	isPlanFeatureId,
	PLAN_FEATURE_IDS,
	PLAN_FEATURES,
} from "@/lib/publish/planFeatures";
import {
	PROJECT_SPACE_CAPABILITIES,
	type ProjectSpaceCapabilityId,
} from "@/lib/publish/projectSpaceCompatibility";
import type {
	DeploymentNoticeEntry,
	DocumentNoticeEntry,
	KeyReaderNotice,
	MigrationNoticeCutover,
	MigrationNoticeEntry,
	MigrationNoticeReason,
	NoticeEntityRef,
} from "./migrationNotice";

export type NoticeLinePart =
	| { readonly kind: "text"; readonly text: string }
	| {
			readonly kind: "entity";
			readonly entity: NoticeEntityRef;
			/** The entity's name today where it exists, else its `nameAtMigration`. */
			readonly text: string;
			readonly exists: boolean;
	  };

export interface NoticeLine {
	/** The whole line as plain text: the parts' texts joined. */
	readonly text: string;
	/** The same line in runs: the dialog links each entity part that exists. */
	readonly parts: readonly NoticeLinePart[];
}

export interface NoticeRenderContext {
	/** The entity's current name in the app's document, or null where it is gone. */
	readonly nameOf: (entity: NoticeEntityRef) => string | null;
}

function noticeLine(parts: readonly NoticeLinePart[]): NoticeLine {
	return { text: parts.map((part) => part.text).join(""), parts };
}

function text(value: string): NoticeLinePart {
	return { kind: "text", text: value };
}

/** An entity run: its name today, or the name it had when the cutover ran. */
export function entityPart(
	entity: NoticeEntityRef,
	ctx: NoticeRenderContext,
): NoticeLinePart {
	const current = ctx.nameOf(entity);
	return {
		kind: "entity",
		entity,
		text: current ?? entity.nameAtMigration,
		exists: current !== null,
	};
}

/** The project space a deployment entry is about, named by its domain. */
function projectSpace(entry: DeploymentNoticeEntry): string {
	return entry.deployment.domain;
}

/** Names joined as a sentence lists them: "a, b and c". */
function joinedNames(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** A project space's name with its possessive: "field-ops'", "acme's". */
function possessive(space: string): string {
	return space.endsWith("s") ? `${space}'` : `${space}'s`;
}

/** What CommCare reads a tag holding each reserved word as. */
const RESERVED_WORD_DATA: Readonly<Record<ReservedInstanceTagWord, string>> = {
	casedb: "case data",
	ledgerdb: "ledger data",
};

/** What a table in CommCare HQ holds that Nova can't keep, by `detail.holds` id. */
const UNSUPPORTED_TABLE_CONTENT: Readonly<Record<string, string>> = {
	"field-properties": "field properties",
	"row-attributes": "row attributes",
	"owned-rows": "rows limited to certain users",
};

/** The CommCare version Nova's apps need, as a person reads it. */
const COMMCARE_VERSION_FLOOR_TEXT = "2.57";

/** The ids a `detail` list stores, separated by commas. */
function detailIds(value: string | undefined): string[] {
	return value === undefined ? [] : value.split(",").filter(Boolean);
}

function isCapabilityId(value: string): value is ProjectSpaceCapabilityId {
	return Object.hasOwn(PROJECT_SPACE_CAPABILITIES, value);
}

/** Entities joined as a sentence lists them: "Register, Visit and Follow-up". */
function entityList(
	entities: readonly NoticeEntityRef[],
	ctx: NoticeRenderContext,
): NoticeLinePart[] {
	return entities.flatMap((entity, index) => [
		...(index === 0
			? []
			: [text(index === entities.length - 1 ? " and " : ", ")]),
		entityPart(entity, ctx),
	]);
}

/** "on" or "off", as a stored `detail` value names a list's setting. */
function onOff(value: string | undefined): "on" | "off" | undefined {
	return value === "on" || value === "off" ? value : undefined;
}

/** "Intake: " where the entry names its form, else nothing. */
function formLead(form: string | undefined): NoticeLinePart[] {
	return form === undefined ? [] : [text(`${form}: `)];
}

/** "Intake, " where the entry names its form, else nothing. */
function formBeside(form: string | undefined): NoticeLinePart[] {
	return form === undefined ? [] : [text(`${form}, `)];
}

/** "Households, " where the entry names its menu, else nothing. */
function menuBeside(menu: string | undefined): NoticeLinePart[] {
	return menu === undefined ? [] : [text(`${menu}, `)];
}

/**
 * A line that opens with its menu: "Households: <rest>" where the entry
 * names its menu, else the rest alone, opening with a capital.
 */
function menuLead(
	menu: string | undefined,
	rest: string,
	restCapitalized: string,
): NoticeLinePart[] {
	return [text(menu === undefined ? restCapitalized : `${menu}: ${rest}`)];
}

/** The noun a renamed field takes, from `detail.kind`. */
function containerNoun(
	kind: string | undefined,
): "group" | "repeat" | "section" | undefined {
	return kind === "group" || kind === "repeat" || kind === "section"
		? kind
		: undefined;
}

/**
 * What a renamed Connect block means to CommCare Connect, by the block's
 * kind (`detail.block`), after the sentence that names the rename.
 */
const CONNECT_BLOCK_RENAME_CONSEQUENCE: Readonly<
	Record<
		string,
		{
			readonly noun: string;
			readonly says: (to: string, from: string) => string;
		}
	>
> = {
	deliver_unit: {
		noun: "deliver unit",
		says: (to) =>
			` CommCare Connect reads it as a new deliver unit and turns away each delivery until an opportunity manager adds ${to} to a payment unit. It helps to ask them to do that before your next publish: CommCare HQ doesn't send a turned-away delivery again, so deliveries made in between stay unpaid.`,
	},
	learn_module: {
		noun: "learn module",
		says: () =>
			" CommCare Connect reads it as a second module and keeps the old one, so a learner who had not finished the course before this stays short of finished. A learner who had finished stays finished.",
	},
	task: {
		noun: "task",
		says: (_to, from) =>
			` CommCare Connect reads it as a new task type. A task assigned under ${from} is never completed by this form, and CommCare Connect rejects that worker's deliveries while it stays assigned.`,
	},
	assessment: {
		noun: "assessment",
		says: () =>
			" CommCare Connect keeps no record under an assessment's ID, so scoring is unchanged.",
	},
};

/** What a form's new id means for what HQ already holds that names it. */
const FORM_ID_REPOINT =
	"If an SMS keyword or a scheduled message opens one of these forms, you can point it at the form again in CommCare HQ once you release a build made after that publish.";

/** "the previous screen" or "its module": where a moved destination went. */
function formerDestination(from: string | undefined): string {
	return from === "module" ? "its module" : "the previous screen";
}

/**
 * Where workers go when no destination of a form applies, by the built-in
 * place a form's Otherwise names (`detail.toDestination`, `detail.from`).
 */
export const OTHERWISE_DESTINATION_WORDS = {
	firstMenu: "the first menu",
	module: "this form's menu",
	parentMenu: "the menu above this form's menu",
	previous: "the screen before the form",
} as const satisfies Readonly<Record<OtherwiseDestination, string>>;

/** The words for a built-in Otherwise place, or undefined where Nova doesn't know it. */
function otherwiseDestinationWords(
	destination: string | undefined,
): string | undefined {
	return destination !== undefined &&
		Object.hasOwn(OTHERWISE_DESTINATION_WORDS, destination)
		? OTHERWISE_DESTINATION_WORDS[destination as OtherwiseDestination]
		: undefined;
}

/** "this module" or "this form", for the item a notice entry names. */
function itemNoun(entity: NoticeEntityRef): string {
	return entity.type === "form" ? "this form" : "this module";
}

/** The message a removed media slot belonged to, by `detail.slot`. */
const REMOVED_MEDIA_SLOT: Readonly<Record<string, string>> = {
	hint: "hint",
	"validation-message": "validation message",
	"group-title": "group title",
	"repeat-title": "repeat title",
};

/** "image", "audio" or "video", as `detail.media` names a removed file's kind. */
function removedMediaKind(media: string | undefined): string {
	return media === "image" || media === "audio" || media === "video"
		? media
		: "media";
}

/** A stored count above zero, or undefined where it is absent or not one. */
function countOf(value: string | undefined): number | undefined {
	const count = Number(value);
	return value !== undefined && Number.isInteger(count) && count > 0
		? count
		: undefined;
}

/** "patient, age: " for a case property's line, by `detail.caseType` and `detail.property`. */
function casePropertyLead(detail: Readonly<Record<string, string>>): string {
	return detail.caseType !== undefined && detail.property !== undefined
		? `${detail.caseType}, ${detail.property}: `
		: "A case property: ";
}

/** A data type as a person reads one value of it, and several. */
const DATA_TYPE_WORDS: Readonly<
	Record<CasePropertyDataType, { readonly one: string; readonly many: string }>
> = {
	text: { one: "text", many: "text" },
	int: { one: "a whole number", many: "whole numbers" },
	decimal: { one: "a number", many: "numbers" },
	date: { one: "a date", many: "dates" },
	time: { one: "a time of day", many: "times of day" },
	datetime: { one: "a date and time", many: "dates and times" },
	single_select: { one: "a choice", many: "choices" },
	multi_select: { one: "a list of choices", many: "lists of choices" },
	geopoint: { one: "a location", many: "locations" },
};

/** The words for `detail.dataType`, or undefined where it names no type. */
function dataTypeWords(
	dataType: string | undefined,
): { readonly one: string; readonly many: string } | undefined {
	return dataType !== undefined && Object.hasOwn(DATA_TYPE_WORDS, dataType)
		? DATA_TYPE_WORDS[dataType as CasePropertyDataType]
		: undefined;
}

/** A case property's retired slots, by the ids `detail.rules` stores, in step order. */
const RETIRED_PROPERTY_RULES = {
	required: "its required rule",
	validation: "its validation rule",
	"validation-message": "its validation message",
} as const;
const RETIRED_PROPERTY_RULE_ORDER = Object.keys(
	RETIRED_PROPERTY_RULES,
) as readonly (keyof typeof RETIRED_PROPERTY_RULES)[];

/** What a several-expression line says, by `detail.count`: one, several or uncounted. */
function expressionCount(
	value: string | undefined,
	one: string,
	several: (count: string) => string,
): string {
	const count = countOf(value);
	return count === 1
		? one
		: several(count === undefined ? "Expressions" : `${count} expressions`);
}

/**
 * What a person calls each platform feature one platform can't run, as the
 * platforms cutover's notice names the uses that decided where an app runs:
 * keyed by every feature id whose reading is `unavailable` on a platform. An
 * id this record does not hold is left out of the line.
 */
export const PLATFORM_CAUSE_WORDS: Readonly<Record<string, string>> = {
	"datetime-question": "date-and-time questions",
	"android-app-question": "questions answered in another app on Android",
	"case-list-here": "case-list columns that read the worker's location",
	"case-list-icon-actions": "case list icons that submit forms",
	"search-result-detail-text":
		"Details fields that show submitted Search answers",
	"case-list-lookup-count": "reads of the companion lookup count",
	"case-list-search-text": "reads of the case list's search text",
	"earlier-search-answers": "Searches that use answers from an earlier Search",
	"list-first": "menus that open on their case list first",
	"several-cases": "menus that choose several cases",
	"search-field-single-date": "date search fields",
	"search-field-multiple-choice": "multiple-choice search fields",
	"window-width": "reads of the window's width",
	"answer-root-name-requires-android":
		"forms with non-ASCII characters in their submitted answer root",
	"worker-distance": "distances from the worker",
	"sort-by-distance": "case lists ordered by distance",
	"connect-app": "CommCare Connect",
	"auto-select-confirm":
		"lists that choose their one record by themselves before a confirmation screen",
	"advanced-index-name-requires-android":
		"forms that write connection names with non-ASCII characters",
	"answer-name-requires-android":
		"answers whose IDs Web Apps reads as instructions",
	"advanced-case-property-name-requires-android":
		"forms that save case property names with non-ASCII characters",
	"web-case-property-read": "case property names only Web Apps can read",
	"web-case-preload": "starting values only Web Apps can read",
	"web-tile-connection-name":
		"tile groups named by a connection name Android can't read",
	"search-choice-translation-label":
		"Search choices labeled by translation keys",
	"search-unmatched-heading":
		"Search fields under a heading the screen doesn't have",
	"search-missing-heading-wording": "Search headings with no wording",
	"search-original-validation-context":
		"Search checks that call the original context",
};

/** Cause ids a stored notice row may carry that no current feature reads
 *  `unavailable` with: step 4's cutover wrote `search-first` for the inline
 *  shape, which step 5 renamed `forms-read-search`; Android now opens such a
 *  menu's forms for a case the phone holds, and Web Apps now shows a tile
 *  group's Search Only and address fields. Read after
 *  `PLATFORM_CAUSE_WORDS`, so a stored row renders as it did. */
export const HISTORICAL_PLATFORM_CAUSE_WORDS: Readonly<Record<string, string>> =
	{
		"search-first": "menus that use Search first",
		"forms-read-search": "menus whose forms read the search",
		"raw-grouped-tile-body-field":
			"Android-only fields below tile group headings",
	};

/** "its date-and-time questions and date search fields", or "part of it". */
function causePhrase(causes: string | undefined): string {
	const words = detailIds(causes).flatMap((id) =>
		Object.hasOwn(PLATFORM_CAUSE_WORDS, id)
			? [PLATFORM_CAUSE_WORDS[id] as string]
			: Object.hasOwn(HISTORICAL_PLATFORM_CAUSE_WORDS, id)
				? [HISTORICAL_PLATFORM_CAUSE_WORDS[id] as string]
				: [],
	);
	return words.length === 0 ? "part of it" : `its ${joinedNames(words)}`;
}

/** Where an unplayable reference sat, by `detail.carrier`, as its line says it. */
function removedCarrier(detail: Readonly<Record<string, string>>): string {
	switch (detail.carrier) {
		case "label":
			return "on its label";
		case "help":
			return "on its help";
		case "option":
			return detail.option === undefined
				? "on one of its choices"
				: `on its choice ${detail.option}`;
		case "menu-icon":
			return "as its menu icon";
		case "menu-audio":
			return "as its menu audio label";
		case "case-list-icon":
			return "as its case list's menu icon";
		case "case-list-audio":
			return "as its case list's menu audio label";
		case "logo":
			return "as its logo";
		case "image-map-row":
			return detail.row === undefined
				? "for one of its values"
				: `for ${detail.row}`;
		default:
			return "in it";
	}
}

/** Why an unplayable reference was removed, by `detail.cause`. */
const REMOVED_MEDIA_CAUSE: Readonly<Record<string, string>> = {
	"web-apps": "because Web Apps can't play it",
	android: "because Android can't play it",
	neither: "because neither Web Apps nor Android can play it",
	missing: "because its content is missing from Nova's storage",
	"too-large": "because it's larger than Nova accepts for its kind",
};

/** What brings a removed file back, by its cause and kind. */
function removedMediaAfter(detail: Readonly<Record<string, string>>): string {
	const sorting =
		detail.carrier === "image-map-row"
			? " Sorting by that column now puts those cases with the ones that match no image."
			: "";
	switch (detail.cause) {
		case "web-apps":
		case "android":
		case "neither": {
			const media = detail.media;
			const advice =
				media === "image" || media === "audio" || media === "video"
					? REEXPORT_AS[media]
					: "a format both platforms play";
			const closed = advice.includes(",") ? `${advice},` : advice;
			return `${sorting} The file is still in your media library. Exporting it again as ${closed} and attaching it again brings it back.`;
		}
		case "missing":
			return `${sorting} You can upload it again and attach it.`;
		case "too-large":
			return `${sorting} You can upload a smaller copy and attach it.`;
		default:
			return sorting;
	}
}

export const MIGRATION_NOTICE_COPY = {
	/* The entity is the field, by its ID; `detail.form` names its form,
	 * `detail.slot` the message the media sat on (`hint`, `validation-message`,
	 * `group-title` or `repeat-title`) and `detail.media` its kind. */
	"media-slot-removed": (entry: DocumentNoticeEntry, ctx) => {
		const named = entry.detail?.slot ?? "";
		const slot = Object.hasOwn(REMOVED_MEDIA_SLOT, named)
			? REMOVED_MEDIA_SLOT[named]
			: "message";
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: the ${removedMediaKind(entry.detail?.media)} on its ${slot} was removed. No CommCare app shows media there, so workers see no change. The file is still in your media library.`,
			),
		]);
	},
	/* The entity is the hidden field, by its ID; `detail.form` names its form
	 * and `detail.property` the case property it writes. */
	"hidden-value-saves-blank": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...formLead(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				` has no value, so each submission saves ${entry.detail?.property ?? "its case property"} blank. This is unchanged; Nova now says so where you set it.`,
			),
		]),
	/* The entity is the module whose search button changed text;
	 * `detail.from` is the text it read before in the default language. */
	"search-button-text-changed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: the search button now reads “${CASE_SEARCH_BUTTON_LABEL}”.${
					from === undefined ? "" : ` It read “${from}” before.`
				} CommCare HQ always shows its own text there.`,
			),
		]);
	},
	/* The entity is the field, by its ID; `detail.form` names its form,
	 * `detail.kind` its kind (`question`, `group`, `repeat` or `section`) and
	 * `detail.from` the ID it had. */
	"question-renamed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from;
		const field = entityPart(entry.entity, ctx);
		const container = containerNoun(entry.detail?.kind);
		const renamed =
			from === undefined
				? [
						text(`the ${container ?? "question"} `),
						field,
						text(" has a new ID"),
					]
				: [text(`the ${container ?? "question"} ${from} is now `), field];
		const readsOld = from === undefined ? "the old ID" : from;
		return noticeLine([
			...formLead(entry.detail?.form),
			...renamed,
			text(
				container === undefined
					? `, because CommCare HQ's form builder can't keep the old ID. Submissions use the new name from your next publish. In CommCare HQ, a form export column or report that reads ${readsOld} stops filling and a new ${field.text} column starts.`
					: `, because CommCare HQ's form builder can't keep the old ID. Every question inside it moves with it, so submissions use the new paths from your next publish. In CommCare HQ, a form export column or report that reads a question under ${readsOld} stops filling and a new column starts.`,
			),
		]);
	},
	/* The entity is the form; `detail.from` and `detail.to` the change's
	 * IDs. */
	"case-operation-renamed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from;
		const to = entry.detail?.to;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				from === undefined || to === undefined
					? ": a case change has a new name. Its place in each submission moves with the name from your next publish."
					: `: the case change ${from} is now ${to}. Its place in each submission moves with the name from your next publish.`,
			),
		]);
	},
	/* The entity is the form; `detail.block` the block's kind
	 * (`deliver_unit`, `learn_module`, `task` or `assessment`), and
	 * `detail.from` and `detail.to` its IDs. A block renamed from one of the
	 * names CommCare Connect keeps for itself first says Connect could not
	 * receive the form. */
	"connect-block-renamed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from;
		const to = entry.detail?.to;
		const block = CONNECT_BLOCK_RENAME_CONSEQUENCE[entry.detail?.block ?? ""];
		const refused =
			from !== undefined && isReservedName(from, RESERVED_CONNECT_BLOCK_IDS)
				? `CommCare Connect could not receive this form while its block was called ${from}. Forms sent before this change are not in CommCare Connect, and CommCare HQ's retries of them keep failing, because each still carries the old name. `
				: "";
		const noun = block?.noun ?? "Connect block";
		const lead = refused === "" ? "the" : "The";
		const renamed =
			from === undefined || to === undefined
				? `${lead} ${noun} has a new ID.`
				: `${lead} ${noun} ${from} is now ${to}.`;
		const says =
			block === undefined || from === undefined || to === undefined
				? ""
				: block.says(to, from);
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(`: ${refused}${renamed}${says}`),
		]);
	},
	/* The entity is the form that held both blocks; `detail.task` the task's
	 * ID and `detail.newForm` the name of the form it moved to. */
	"connect-task-moved-to-own-form": (entry: DocumentNoticeEntry, ctx) => {
		const task = entry.detail?.task;
		const newForm = entry.detail?.newForm;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: its task ${task === undefined ? "" : `${task} `}is now in a form of its own${newForm === undefined ? "" : `, ${newForm},`} in the same menu. CommCare Connect turned away the visit in a form that also completed a task the worker was assigned. The task keeps its ID, so tasks already assigned are completed by the new form from your next publish.`,
			),
		]);
	},
	/* The entity is the deep link, by its ID; `detail.from` the ID it had. */
	"entry-point-renamed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from;
		return noticeLine([
			text(
				from === undefined
					? "A deep link is now "
					: `The deep link ${from} is now `,
			),
			entityPart(entry.entity, ctx),
			text(
				". Links shared with the old ID stop working after your next publish.",
			),
		]);
	},
	/* The entity is the form, with `detail.question` the select, or the app
	 * for a case property's own list, with `detail.caseType` and
	 * `detail.property`. `detail.value` is the value both choices stored,
	 * `detail.to` the second's new one, and `detail.keptLabel` and
	 * `detail.label` the labels of the choice that kept it and the one that
	 * moved. */
	"option-value-split": (entry: DocumentNoticeEntry, ctx) => {
		const detail = entry.detail ?? {};
		const first = detail.keptLabel ?? "the first choice";
		const second = detail.label ?? "the second choice";
		const catalog = entry.entity.type === "app";
		const where: NoticeLinePart[] = catalog
			? [
					text(
						detail.caseType !== undefined && detail.property !== undefined
							? `${detail.caseType}, ${detail.property}: `
							: "A case property's choices: ",
					),
				]
			: [
					entityPart(entry.entity, ctx),
					text(detail.question === undefined ? ": " : `, ${detail.question}: `),
				];
		const stored = detail.value ?? "the same value";
		const now =
			detail.to === undefined
				? `${second} now stores a value of its own.`
				: `${second} now stores ${detail.to}.`;
		return noticeLine([
			...where,
			text(
				`the choices ${first} and ${second} both stored ${stored}. ${now} ${catalog ? "Values" : "Answers"} saved before this show as ${first}.`,
			),
		]);
	},
	/* The entity is the form. */
	"empty-form-label-added": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				" had no questions, and CommCare HQ won't build a form like that. It now has one label to replace with your first question.",
			),
		]),
	/* The entity is the question; `detail.form` its form and `detail.datum`
	 * the session value it read. */
	"session-read-removed": (entry: DocumentNoticeEntry, ctx) => {
		const datum = entry.detail?.datum;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: it read ${datum ?? "a value"} from the session, which no menu of this app supplies, so the form could not open. It now reads nothing there, and the form opens. You can set what it should read.`,
			),
		]);
	},
	/* The entity is the form; `detail.question` names the select and
	 * `detail.value` the option's value, now also its label. */
	"option-label-filled": (entry: DocumentNoticeEntry, ctx) => {
		const question = entry.detail?.question;
		const value = entry.detail?.value;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: the choice ${value === undefined ? "" : `with the value ${value} `}in ${question ?? "a question"} had no label, so it now shows its value. Give it the wording you want workers to read.`,
			),
		]);
	},
	/* The entity is the Search question; `detail.menu` names its module, and
	 * `detail.from` and `detail.to` are its names before and after. */
	"search-input-renamed": (entry: DocumentNoticeEntry) => {
		const from = entry.detail?.from;
		const to = entry.detail?.to;
		return noticeLine([
			...menuLead(
				entry.detail?.menu,
				from === undefined || to === undefined
					? "a search input has a new name."
					: `the search input ${from} is now ${to}.`,
				from === undefined || to === undefined
					? "A search input has a new name."
					: `The search input ${from} is now ${to}.`,
			),
			text(" CommCare reads the earlier name as part of the search itself."),
		]);
	},
	/* The entity is the removed Search question, named by its own name;
	 * `detail.menu` names its module and `detail.expressions` counts the
	 * expressions that read it. */
	"search-input-removed": (entry: DocumentNoticeEntry, ctx) => {
		const count = Number(entry.detail?.expressions ?? "0");
		const reads =
			Number.isInteger(count) && count > 0
				? count === 1
					? " 1 expression that read it now treats it as empty."
					: ` ${count} expressions that read it now treat it as empty.`
				: "";
		return noticeLine([
			...menuLead(entry.detail?.menu, "the search input ", "The search input "),
			entityPart(entry.entity, ctx),
			text(
				` was removed. CommCare reads that name as part of the search request, so it never searched a property.${reads}`,
			),
		]);
	},
	/* The entity is the comparison's carrier: a field (with `detail.form`), a
	 * form, a menu, or the app for a case property's rule (with
	 * `detail.caseType` and `detail.property`). `detail.comparison` is the
	 * comparison as it read. */
	"time-comparison-never-true": (entry: DocumentNoticeEntry, ctx) => {
		const property = entry.detail?.property;
		const comparison = entry.detail?.comparison;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`${property === undefined ? "" : `, the rule of ${property}`}: ${
					comparison === undefined ? "a comparison" : `“${comparison}”`
				} compares a time of day with before or after, which is never true on a device. It now reads as never true everywhere, Preview included.`,
			),
		]);
	},
	/* The entity is the menu whose search held the term; `detail.term` is the
	 * term as it read. */
	"search-term-matches-nothing": (entry: DocumentNoticeEntry, ctx) => {
		const term = entry.detail?.term;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: ${
					term === undefined ? "a search term" : `“${term}”`
				} is a check CommCare's search can't run. It now matches nothing, where the search failed before.`,
			),
		]);
	},
	/* The entity is the module or the form now off the menu. */
	"hidden-from-menu-set": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: ${itemNoun(entry.entity)} is now marked as not on the menu, because its display condition could never be true. Its settings show what can still open it.`,
			),
		]),
	/* The entity is the form; `detail.from` is `previous` or `module`,
	 * `detail.to` is `module` or `firstMenu`, `detail.cause` is
	 * `multi-select-menu`, `multi-select-parent` or `off-the-menu`, and
	 * `detail.menu` names the form's module. */
	"after-submit-destination-moved": (entry: DocumentNoticeEntry, ctx) => {
		const before = formerDestination(entry.detail?.from);
		const menu = entry.detail?.menu ?? "its module";
		const toFirstMenu =
			": after submitting, workers now go to the app's first menu (First menu in its settings).";
		const rest = (() => {
			switch (entry.detail?.cause) {
				case "multi-select-menu":
					return ": after submitting, workers now go back to this module's case list. It was set to the previous screen, which CommCare HQ doesn't offer in a module that selects several cases.";
				case "multi-select-parent":
					return `${toFirstMenu} It was set to ${before}, which CommCare HQ doesn't offer in a module under one that selects several cases.`;
				case "off-the-menu":
					return `${toFirstMenu} It was set to ${before}, and ${menu} is now off the menu, so there is no screen of it to go back to.`;
				default:
					return entry.detail?.to === "module"
						? ": after submitting, workers now go back to this module's case list."
						: toFirstMenu;
			}
		})();
		return noticeLine([entityPart(entry.entity, ctx), text(rest)]);
	},
	/* The entity is the ID mapping column; `detail.menu` names its menu and
	 * `detail.value` the saved value whose entry went. */
	"id-mapping-entry-removed": (entry: DocumentNoticeEntry, ctx) => {
		const value = entry.detail?.value;
		return noticeLine([
			...menuBeside(entry.detail?.menu),
			entityPart(entry.entity, ctx),
			text(
				`: the mapping for ${value ?? "a saved value"} is gone. CommCare HQ's ID mapping can't hold that value, so cases with it now show nothing in this column.`,
			),
		]);
	},
	/* The entity is the date column; `detail.menu` names its menu. */
	"date-pattern-apostrophe-replaced": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...menuBeside(entry.detail?.menu),
			entityPart(entry.entity, ctx),
			text(
				": the date format's straight apostrophe is now a curved one (’). CommCare HQ's date column can't hold a straight one, and an app holding one could not be installed from CommCare HQ.",
			),
		]),
	/* The entity is the column hidden from Results whose rule went;
	 * `detail.menu` names its menu and `detail.shape` is `calculated` or
	 * `case_id`. */
	"tile-order-rule-removed": (entry: DocumentNoticeEntry, ctx) => {
		const shape = entry.detail?.shape;
		const why =
			shape === "calculated"
				? " A tile list can't order by a calculation that isn't on the tile."
				: shape === "case_id"
					? " A tile list can't order by Record ID unless the column is on the tile."
					: " A tile list can't order by that column while it isn't on the tile.";
		return noticeLine([
			...menuLead(entry.detail?.menu, "the list", "The list"),
			text(" no longer orders by "),
			entityPart(entry.entity, ctx),
			text(`.${why}`),
		]);
	},
	/* The entity is the column whose rule was removed; `detail.menu` names
	 * its menu and `detail.kept` the column whose rule stayed. */
	"order-rule-removed-same-property": (entry: DocumentNoticeEntry, ctx) => {
		const kept = entry.detail?.kept;
		return noticeLine([
			...menuLead(entry.detail?.menu, "removed", "Removed"),
			text(" the order rule on "),
			entityPart(entry.entity, ctx),
			text(
				`. It ordered by the same value as the rule on ${kept ?? "another column"}, and a list keeps one for each value. Apps installed from CommCare HQ followed the removed rule, so their order may change.`,
			),
		]);
	},
	/* The entity is the column the rule moved from; `detail.menu` names its
	 * menu and `detail.to` the first column with that value, which holds the
	 * rule now. */
	"order-rule-moved-to-first-column": (entry: DocumentNoticeEntry, ctx) => {
		const to = entry.detail?.to;
		return noticeLine([
			...menuLead(entry.detail?.menu, "the", "The"),
			text(" order rule on "),
			entityPart(entry.entity, ctx),
			text(
				` moved to ${to ?? "the first column with that value"}. CommCare gives an order rule to the first column with that value. Downloaded apps and Preview now order as apps installed from CommCare HQ do.`,
			),
		]);
	},
	/* The entity is the menu whose tile list holds a filled cell. */
	"tile-cell-defaults-set": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				": each tile cell now states its size and alignment. On Android, tile text is slightly smaller and an image sits at the start of its cell, not its centre. In Web Apps, tile text is larger: it no longer follows the list's size. In a right-to-left language, text that followed the reading direction now aligns left.",
			),
		]),
	/* `detail.saved` and `detail.incomplete`: the app's two settings after the
	 * cutover, each "on" or "off". */
	"android-form-lists-setting-stored": (entry: DocumentNoticeEntry) => {
		const saved = onOff(entry.detail?.saved);
		const incomplete = onOff(entry.detail?.incomplete);
		const values =
			saved === undefined || incomplete === undefined
				? ""
				: `: saved forms ${saved}, incomplete forms ${incomplete}`;
		return noticeLine([
			text(
				`This app now states whether workers see saved forms and incomplete forms on their home screen${values}. Android reads both settings, and Web Apps reads the incomplete forms one. Nova kept each list on wherever a project space of this app shows it today. They are yours to change in App settings.`,
			),
		]);
	},
	/* The entity is the app; `detail.caseType` and `detail.property` name the
	 * property, and `detail.rules` the comma-joined subset of `required`,
	 * `validation` and `validation-message` it held. */
	"case-property-rules-removed": (entry: DocumentNoticeEntry) => {
		const detail = entry.detail ?? {};
		const held = new Set(detailIds(detail.rules));
		const rules = RETIRED_PROPERTY_RULE_ORDER.filter((rule) => held.has(rule));
		const named =
			rules.length === 0
				? "its rules"
				: joinedNames(rules.map((rule) => RETIRED_PROPERTY_RULES[rule]));
		const saves = detail.property ?? "it";
		const after =
			rules.length === 1 && rules[0] === "validation-message"
				? `No form showed it, and each question that saves ${saves} keeps its own rules and messages. You can add a message to those questions.`
				: `No form checked ${rules.length === 1 ? "it" : "them"}, and each question that saves ${saves} keeps its own rules. You can add rules to those questions.`;
		return noticeLine([
			text(`${casePropertyLead(detail)}Nova removed ${named}. ${after}`),
		]);
	},
	/* The entity is the app; `detail.count` counts the expressions. */
	"expressions-follow-choices": (entry: DocumentNoticeEntry) =>
		noticeLine([
			text(
				expressionCount(
					entry.detail?.count,
					"1 expression in this app now names a choice rather than its value as text. Changing that choice's value updates it, and Nova keeps the choice while the expression uses it.",
					(several) =>
						`${several} in this app now name a choice rather than its value as text. Changing that choice's value updates them, and Nova keeps the choice while an expression uses it.`,
				),
			),
		]),
	/* The entity is the app; `detail.count` counts the expressions. */
	"expressions-respelled": (entry: DocumentNoticeEntry) =>
		noticeLine([
			text(
				expressionCount(
					entry.detail?.count,
					"1 expression in this app now reads in one standard spelling, with fewer brackets and single quotes. What it does is unchanged.",
					(several) =>
						`${several} in this app now read in one standard spelling, with fewer brackets and single quotes. What each one does is unchanged.`,
				),
			),
		]),
	/* The entity is the app; `detail.caseType` and `detail.property` name the
	 * declared property, `detail.dataType` its type and `detail.form` the
	 * name of one form that reads it. */
	"case-property-declared": (entry: DocumentNoticeEntry) => {
		const detail = entry.detail ?? {};
		const type = dataTypeWords(detail.dataType);
		return noticeLine([
			text(
				`${casePropertyLead(detail)}added to the case type${type === undefined ? "" : ` as ${type.one}`}, because ${detail.form ?? "a form"} reads it. Nothing saves it yet. You can choose a question to save it, or give it a type that fits better.`,
			),
		]);
	},
	/* The entity is the field (with `detail.form` its form) or the form whose
	 * expression reads the repeat; `detail.question` names the question it
	 * read and `detail.repeat` the repeat. */
	"repeat-read-takes-first-row": (entry: DocumentNoticeEntry, ctx) => {
		const detail = entry.detail ?? {};
		return noticeLine([
			...formBeside(detail.form),
			entityPart(entry.entity, ctx),
			text(
				`: it read ${detail.question ?? "an answer"} from every row of ${detail.repeat ?? "a repeat"} where one value was needed, so the form stopped once there were two rows. It now reads the first row. You can choose another row, or count or join the rows instead.`,
			),
		]);
	},
	/* The entity is the app; `detail.runsOn` is `android` or `web-apps`,
	 * `detail.causes` the comma-joined feature ids of the uses the other
	 * platform can't run, and `detail.split` the count of split questions,
	 * absent where none. */
	"platforms-declared": (entry: DocumentNoticeEntry) => {
		const detail = entry.detail ?? {};
		const causes = causePhrase(detail.causes);
		if (detail.runsOn === "android") {
			if (detailIds(detail.causes).includes("connect-app")) {
				return noticeLine([
					text(
						"Connect workers open this app only in the Connect app on Android, so it now runs on Android only.",
					),
				]);
			}
			return noticeLine([
				text(
					`This app now runs on Android only, because Web Apps can't run ${causes}. If workers use it in Web Apps too, you can change those and then set it to run in Web Apps as well, in App settings.`,
				),
			]);
		}
		if (detail.runsOn === "web-apps") {
			const split =
				countOf(detail.split) === undefined
					? ""
					: " Web Apps can't show a date-and-time question, so each one in this app now asks for the date and the time separately.";
			return noticeLine([
				text(
					`This app now runs in Web Apps only, because Android can't run ${causes}.${split} Nova no longer offers a CCZ of it to install on phones. If workers use it on Android too, you can change those and then set it to run on Android as well, in App settings.`,
				),
			]);
		}
		return noticeLine([
			text(
				"Nova now records where this app runs. You can see where, and change it, in App settings.",
			),
		]);
	},
	/* The entity is the original question, which keeps its uuid;
	 * `detail.form` names its form, `detail.date` and `detail.time` the ids
	 * of the two questions that now ask for it. */
	"datetime-question-split": (entry: DocumentNoticeEntry, ctx) => {
		const detail = entry.detail ?? {};
		const where =
			detail.date !== undefined && detail.time !== undefined
				? `, in ${detail.date} and ${detail.time}`
				: "";
		return noticeLine([
			...formBeside(detail.form),
			entityPart(entry.entity, ctx),
			text(
				`: it now asks for the date and the time separately${where}, because this app runs in Web Apps, which can't show a date-and-time question. A hidden value with the same name joins the two answers, so your rules and saved cases read the same date and time. Workers now see two questions with its label, each required wherever it was. You can give each one its own label, such as "Visit date" and "Visit time".`,
			),
		]);
	},
	/* The entity owns the carrier (the field, the form, the module, the
	 * case-list column or the app); `detail.form` names a field's form,
	 * `detail.module` a form's or a column's menu, `detail.carrier` where the
	 * file sat (with `detail.option` or `detail.row` where it names one),
	 * `detail.media` its kind, `detail.file` its name where it fits, and
	 * `detail.cause` why it was removed. */
	"media-not-played-removed": (entry: DocumentNoticeEntry, ctx) => {
		const detail = entry.detail ?? {};
		const owner = detail.form ?? detail.module;
		const file = detail.file === undefined ? "" : ` ${detail.file}`;
		const cause =
			detail.cause !== undefined &&
			Object.hasOwn(REMOVED_MEDIA_CAUSE, detail.cause)
				? REMOVED_MEDIA_CAUSE[detail.cause]
				: "because this app can't play it where it runs";
		return noticeLine([
			...formBeside(owner),
			entityPart(entry.entity, ctx),
			text(
				`: the ${removedMediaKind(detail.media)}${file} ${removedCarrier(detail)} was removed, ${cause}.${removedMediaAfter(detail)}`,
			),
		]);
	},
	/* The entity is the capture question; `detail.form` names its form and
	 * `detail.property` the case property its link is saved in. */
	"capture-saves-link": (entry: DocumentNoticeEntry, ctx) => {
		const property = entry.detail?.property;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				property === undefined
					? ": it now saves a link to the file on the case, where it saved the file itself. Files already saved on cases stay there."
					: `: it now saves a link to the file in ${property}, where it saved the file itself on the case. Files already saved on cases stay there.`,
			),
		]);
	},
	/* The entity is the capture question; `detail.form` names its form and
	 * `detail.property` the case property a case operation saved its answer
	 * to, the file's name, where it now saves the link. */
	"capture-saves-link-not-name": (entry: DocumentNoticeEntry, ctx) => {
		const property = entry.detail?.property;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				property === undefined
					? ": it now saves a link to the file on the case, where it saved the file's name. Cases saved before keep the name."
					: `: it now saves a link to the file in ${property}, where it saved the file's name. Cases saved before keep the name.`,
			),
		]);
	},
	/* The entity is the follow-up form that is now a close form. */
	"form-became-close-form": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				" is now a close form, because one of its case changes already closed its case. Its close condition says when, and workers see no difference.",
			),
		]),
	/* The entity is the form; `detail.links` counts the destinations whose
	 * condition Nova wrote out in full. */
	"form-links-conditions-written": (entry: DocumentNoticeEntry, ctx) => {
		const links = countOf(entry.detail?.links);
		const which =
			links === undefined ? "" : links === 1 ? "one of " : `${links} of `;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: Nova wrote out the full condition of ${which}its after-submit destinations, so the same one runs as before.`,
			),
		]);
	},
	/* The entity is the form; `detail.to` names the destination its
	 * Otherwise now opens, or `detail.toDestination` is the built-in place it
	 * now goes (an `OtherwiseDestination`); `detail.from` is the built-in
	 * place it replaced, which CommCare HQ doesn't offer there. A
	 * `toDestination` Nova doesn't know reads as where the form's Otherwise
	 * says, and a `from` it doesn't know as the place it was set to. */
	"form-link-otherwise-set": (entry: DocumentNoticeEntry, ctx) => {
		const detail = entry.detail ?? {};
		const to = detail.to ?? otherwiseDestinationWords(detail.toDestination);
		const goes =
			to === undefined
				? "workers now go where its Otherwise says"
				: `workers now go to ${to}, set as the form's Otherwise`;
		const after =
			detail.from === undefined
				? ". That is where they went before."
				: `, because CommCare HQ doesn't offer ${
						otherwiseDestinationWords(detail.from) ?? "the place it was set to"
					} there.`;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(`: when no destination applies, ${goes}${after}`),
		]);
	},
	/* The entity is the form whose After submit setting never ran. */
	"after-submit-destination-dropped": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				": its After submit setting never ran, because one of its destinations always did, so Nova removed it.",
			),
		]),
	/* The entity is the form holding the link; `detail.from` names the
	 * destination it opened and `detail.to` the menu holding it that it now
	 * opens. `detail.cause` is `carried-not-a-case` where the value the link
	 * carried isn't a case its destination can open; any other cause reads as
	 * the line without it. */
	"form-link-target-moved": (entry: DocumentNoticeEntry, ctx) => {
		const { from, to, cause } = entry.detail ?? {};
		const named = from !== undefined && to !== undefined;
		const rest =
			cause === "carried-not-a-case"
				? named
					? `: its destination ${from} now opens ${to}, the menu that holds it, because the value it carried isn't a case ${from} can open. Workers choose the case there.`
					: ": one of its destinations now opens the menu that holds it, because the value it carried isn't a case that destination can open. Workers choose the case there."
				: named
					? `: its destination ${from} now opens ${to}, which holds it, because CommCare HQ can't link to ${from} from here. Workers open ${from} from ${to}.`
					: ": one of its destinations now opens the menu that holds it, because CommCare HQ can't link there from here.";
		return noticeLine([entityPart(entry.entity, ctx), text(rest)]);
	},
	/* The entity is the form holding the link; `detail.to` names the
	 * destination that is gone. */
	"form-link-removed": (entry: DocumentNoticeEntry, ctx) => {
		const to = entry.detail?.to;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				to === undefined
					? ": one of its destinations is gone, because CommCare HQ can't link there from here and the menu that holds it is hidden. Workers can still open it from its own menu."
					: `: its destination ${to} is gone, because CommCare HQ can't link to ${to} from here and the menu that holds it is hidden. Workers can still open ${to} from its own menu.`,
			),
		]);
	},
	/* The entity is the form holding the link; `detail.to` names the menu it
	 * opens. */
	"form-link-datums-dropped": (entry: DocumentNoticeEntry, ctx) => {
		const to = entry.detail?.to;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: ${to === undefined ? "one of its destinations" : `its destination ${to}`} no longer carries cases, because a menu reads none.`,
			),
		]);
	},
	/* The entity is the module now made advanced; `detail.caseType` names the
	 * case type its forms create for the next form. */
	"module-made-advanced": (entry: DocumentNoticeEntry, ctx) => {
		const caseType = entry.detail?.caseType;
		const module = entityPart(entry.entity, ctx);
		return noticeLine([
			module,
			text(
				`${module.text.endsWith("s") ? "'" : "'s"} forms now create each new ${caseType === undefined ? "" : `${caseType} `}case so the next form can open it. CommCare HQ shows this menu as an advanced menu from the next publish.`,
			),
		]);
	},
	/* The entity is the form holding the link; `detail.to` names the menu
	 * workers now go to (absent for the app home) and `detail.caseType` the
	 * new case's type. */
	"form-link-goes-to-menu": (entry: DocumentNoticeEntry, ctx) => {
		const { to, caseType } = entry.detail ?? {};
		const newCase = `the new ${caseType === undefined ? "" : `${caseType} `}case`;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				to === undefined
					? `: after it, workers now go to the app home and open ${newCase} from its menu, because CommCare HQ can't take that case straight to the next form in this menu.`
					: `: after it, workers now go to ${to} and choose ${newCase} there, because CommCare HQ can't take that case straight to the next form in this menu.`,
			),
		]);
	},
	/* The entity is the question; `detail.form` names its form and
	 * `detail.property` the case property its starting value now reads. */
	"starting-value-reads-case": (entry: DocumentNoticeEntry, ctx) => {
		const property = entry.detail?.property;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: its starting value now reads ${property === undefined ? "its case property" : `the case's ${property}`}, which you can change. That is what workers already saw, because the case's value replaced it when the form opened.`,
			),
		]);
	},
	/* The entity is the question whose value is set when the form opens;
	 * `detail.form` names its form and `detail.reads` the question it reads. */
	"load-time-value-reads-case": (entry: DocumentNoticeEntry, ctx) => {
		const reads = entry.detail?.reads;
		const question = reads ?? "that question";
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: when the form opens, it now reads ${reads ?? "a question"} after ${question} takes the case's value. Before, it read the starting value ${question} had before the case's value replaced it.`,
			),
		]);
	},
	/* The entity is the module; `detail.opensOn` is `search` or `results`,
	 * what it now opens on in Web Apps. Any other value reads as `search`. */
	"menu-opens-on-search": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`${
					entry.detail?.opensOn === "results"
						? " now opens on the cases its search finds in Web Apps, and workers can search again from there."
						: " now opens on its Search screen in Web Apps, and workers see the case list after they search."
				} CommCare HQ no longer offers the case list first for a menu that searches in Web Apps. On Android it still opens on the case list.`,
			),
		]),
	/* The entity is the query repeat; `detail.form` names its form. */
	"repeat-rows-follow-query": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				": its rows now follow its query as the form is filled in, where they were the records found when the form opened.",
			),
		]),
	/* The entity is the count repeat; `detail.form` names its form. */
	"repeat-count-whole-number": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				": its count is now written as int(...), so it always counts a whole number of rows. Workers see the same rows wherever the count was already whole.",
			),
		]),
	/* The entity is the count repeat; `detail.form` names its form and
	 * `detail.hidden` the hidden value it now reads its count from. */
	"repeat-count-node-removed": (entry: DocumentNoticeEntry, ctx) => {
		const hidden = entry.detail?.hidden;
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: it now reads its count straight from ${hidden ?? "the value that holds it"}, so its submissions no longer carry a copy of that count. CommCare HQ's form exports stop filling that column from your next publish.`,
			),
		]);
	},
	/* The entity is the group; `detail.form` names its form. */
	"group-shows-one-per-screen": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				": on Android its questions now show one per screen, so workers can add rows to the repeat inside it. Web Apps shows them as before.",
			),
		]),
	/* The entity is the lookup table; `detail.from` and `detail.to` its old
	 * and new export tag. The word is the one the old tag holds. */
	"lookup-tag-renamed": (entry: DocumentNoticeEntry, ctx) => {
		const from = entry.detail?.from ?? "";
		const to = entry.detail?.to ?? "";
		const cause = reservedInstanceTagCause(from);
		const word = cause?.kind === "contains" ? cause.word : "casedb";
		return noticeLine([
			text("The lookup table "),
			entityPart(entry.entity, ctx),
			text(
				` now has the export tag ${to} in place of ${from}. CommCare treats a tag holding "${word}" as its own ${RESERVED_WORD_DATA[word]}, so this app couldn't read the table. Where this app is published, the next publish adds the table under the new tag and leaves the old one in CommCare HQ, since Nova can't rename or remove a table there.`,
			),
		]);
	},
	/* The entity is the question; `detail.form` its form's name and
	 * `detail.kind` its kind, `barcode` or `secret`. */
	"validation-now-enforced": (entry: DocumentNoticeEntry, ctx) => {
		const form = entry.detail?.form;
		const kind = entry.detail?.kind;
		const noun =
			kind === "barcode" || kind === "secret"
				? `this ${kind} question`
				: "this question";
		return noticeLine([
			...(form === undefined ? [] : [text(`${form}, `)]),
			entityPart(entry.entity, ctx),
			text(
				`: its validation now runs on ${noun}. Workers see its message when an answer doesn't pass.`,
			),
		]);
	},
	/* The entity is a follow-up form that writes nothing to its case. */
	"follow-up-now-touches-case": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				": submitting it now updates its case's last-modified date, even when nothing changes. Case update rules and data forwarding in CommCare HQ see that.",
			),
		]),
	/* The entity is the follow-up form a link opens; `detail.source` names the
	 * form that holds the link. */
	"linked-follow-up-now-writes-case": (entry: DocumentNoticeEntry, ctx) => {
		const source = entry.detail?.source;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`, when ${source ?? "another form"} opens it: submitting it now updates the case that link names. If the link's case value is empty, Android can't save the form, and if it names no case, CommCare HQ creates one. The value is yours to change in ${source === undefined ? "that form's" : `${source}'s`} link.`,
			),
		]);
	},
	/* The entity is the close form whose condition HQ's tab cannot state. */
	"close-moves-to-save-to-case": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				": its close is now written as a case change in the form. CommCare HQ shows no close on its Case Management tab, and the next publish asks about one more plan feature.",
			),
		]),
	/* The entity is the lookup-backed Search question; `detail.menu` names
	 * its module. */
	"lookup-choices-order-changes": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...menuBeside(entry.detail?.menu),
			entityPart(entry.entity, ctx),
			text(
				": its choices are now listed by label, not in the table's row order.",
			),
		]),
	/* The entity is the survey-only module; `detail.caseType` is its case
	 * type. */
	"survey-menu-takes-case-type": (entry: DocumentNoticeEntry, ctx) => {
		const caseType = entry.detail?.caseType;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				caseType === undefined
					? ": CommCare HQ shows this module's case type from the next publish."
					: `: CommCare HQ shows this module's case type, ${caseType}, from the next publish.`,
			),
		]);
	},
	/* The entity is the menu; `detail.cause` is the first of `id-mapping`,
	 * `image-map`, `interval`, `option-label` and `unsorted` that holds for
	 * the field the list's first rule lands on, `detail.column` names that
	 * field for the first four, and `detail.kind` is its column kind. */
	"case-list-order-changes": (entry: DocumentNoticeEntry, ctx) => {
		const menu = entityPart(entry.entity, ctx);
		const column = entry.detail?.column ?? "its first column";
		switch (entry.detail?.cause) {
			case "id-mapping":
				return noticeLine([
					menu,
					text(
						`: the list now orders ${column} by the order of its mapping table. Apps installed from CommCare HQ ordered it by label, and downloaded apps and Preview by the stored value. Where fuzzy search is on, a near miss of a label no longer finds its case in apps installed from CommCare HQ.`,
					),
				]);
			case "image-map":
				return noticeLine([
					menu,
					text(
						`: downloaded apps and Preview now order ${column} by the order of its image table, as apps installed from CommCare HQ already do.`,
					),
				]);
			case "interval":
				return noticeLine([
					menu,
					text(
						`: downloaded apps and Preview now order ${column} by the text it shows, not by its date, as apps installed from CommCare HQ already do.`,
					),
				]);
			case "option-label":
				return noticeLine([
					menu,
					text(
						`: downloaded apps and Preview now order ${column} by its labels, not by the stored values, as apps installed from CommCare HQ already do.`,
					),
				]);
			default:
				return noticeLine([
					menu,
					text(
						`: with no order rule, Preview now lists cases by the first column, as devices do.${
							entry.detail?.kind === "date"
								? " Downloaded apps now order that column by date, not by the text it shows."
								: ""
						}`,
					),
				]);
		}
	},
	/* The entity is the menu whose list has no tile layout and holds a
	 * column hidden from Results. */
	"case-list-search-matches-hidden-fields": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			entityPart(entry.entity, ctx),
			text(
				": the list's search now also matches the fields hidden from Results.",
			),
		]),
	/* The entity is the module whose search reads `today`. */
	"search-today-is-workers-day": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			text("From the next publish, the search in "),
			entityPart(entry.entity, ctx),
			text(
				" reads “today” as the worker's own date, the date its case list already uses. Near midnight, a worker in a different time zone from the project space may find different cases than before.",
			),
		]),
	/* The entity is the module whose search tests a date and time for
	 * equality. */
	"search-date-time-equality-matches": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			text("From the next publish, the search in "),
			entityPart(entry.entity, ctx),
			text(
				" finds cases whose date and time matches the one it names. Until now CommCare's search found none of them, though Preview did.",
			),
		]),
	/* The entity is the column hidden from Results that carries an order
	 * rule; `detail.menu` names its menu. */
	"hidden-order-column-not-in-sort-menu": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...menuLead(
				entry.detail?.menu,
				"Android's Sort menu",
				"Android's Sort menu",
			),
			text(" no longer offers "),
			entityPart(entry.entity, ctx),
			text(
				" in a downloaded app, because the column is hidden. The list's own order still follows it.",
			),
		]),
	/* The entity is the column over `case_id`; `detail.menu` names its menu
	 * and `detail.kind` is `plain`, `phone` or `image-map`. */
	"record-id-column-now-shows": (entry: DocumentNoticeEntry, ctx) =>
		noticeLine([
			...menuBeside(entry.detail?.menu),
			entityPart(entry.entity, ctx),
			text(
				`: this column was blank in apps installed from CommCare HQ. After the next publish it shows ${
					entry.detail?.kind === "image-map"
						? "the image mapped to each case's ID"
						: "each case's ID"
				}.`,
			),
		]),
	"local-archive-changes": () =>
		noticeLine([
			text(
				"A CommCare file downloaded from Nova now needs CommCare 2.57 or later.",
			),
		]),
	/* The entity is the form; `detail.question` names the question its case
	 * name comes from. */
	"case-name-now-checked": (entry: DocumentNoticeEntry, ctx) => {
		const question = entry.detail?.question;
		return noticeLine([
			entityPart(entry.entity, ctx),
			text(
				`: workers now see a message when the case name from ${question ?? "its question"} is blank or longer than 255 characters. CommCare can't save a case with a name like that.`,
			),
		]);
	},
	/* The entity is the field (with `detail.form` its form), the form or the
	 * module whose expression compares two dates and times; `detail.target`
	 * is `xform` where the comparison sits in the form's own XForm, or
	 * `suite` where it sits in the app's menus. Only a comparison in the
	 * XForm shows in CommCare HQ's form builder; with no `detail.target`, a
	 * field's comparison is taken to be one. */
	"date-time-comparison-compares-moments": (
		entry: DocumentNoticeEntry,
		ctx,
	) => {
		const target = entry.detail?.target;
		const inFormBuilder =
			target === "xform" ||
			(target === undefined && entry.entity.type === "field");
		return noticeLine([
			...formBeside(entry.detail?.form),
			entityPart(entry.entity, ctx),
			text(
				`: from the next publish or download, phones and Web Apps compare these dates and times by the moment, as Preview already does. Until now they didn't compare the time of day, so the answer could differ from Preview.${
					inFormBuilder
						? " CommCare HQ's form builder shows this comparison as a longer expression, and it keeps its meaning if you leave that expression as it is."
						: ""
				}`,
			),
		]);
	},
	/* The entity is the app; `detail.caseType` and `detail.property` name the
	 * property, `detail.dataType` the type it now has and `detail.parked` how
	 * many saved values don't fit it. */
	"case-property-type-now-known": (entry: DocumentNoticeEntry) => {
		const detail = entry.detail ?? {};
		const type = dataTypeWords(detail.dataType);
		const parked = countOf(detail.parked);
		const waiting =
			parked === undefined
				? ""
				: parked === 1
					? ` 1 saved value that ${type === undefined ? "doesn't fit it" : `isn't ${type.one}`} is waiting in Data to review.`
					: ` ${parked} saved values that ${type === undefined ? "don't fit it" : `aren't ${type.many}`} are waiting in Data to review.`;
		return noticeLine([
			text(
				`${casePropertyLead(detail)}Nova now keeps it as ${type === undefined ? "the type" : `${type.one}, the type`} the calculation that saves it gives.${waiting}`,
			),
		]);
	},
	"unsaved-assistant-work-discarded": () =>
		noticeLine([
			text(
				"Changes the assistant was still working on here were not saved before this update. The saved app is unchanged. Ask again to pick the work back up.",
			),
		]),
	"ccz-needs-project-space": () =>
		noticeLine([
			text(
				"A CCZ of this app can be downloaded once the app is published to a project space. A CCZ downloaded earlier named no CommCare HQ server, so a phone that holds one cannot sign in or send forms with it.",
			),
		]),
	"hq-app-deleted": (entry) =>
		noticeLine([
			text(
				`The app Nova made on ${projectSpace(entry)} was deleted in CommCare HQ, so the next publish there makes a new app in its place. If it was deleted by mistake, you can restore it in CommCare HQ and then choose Check status for ${projectSpace(entry)}, and the next publish updates it again.`,
			),
		]),
	"hq-app-not-nova-made": (entry) =>
		noticeLine([
			text(
				`The app on ${projectSpace(entry)} is a linked app in CommCare HQ, so Nova can't publish to it there. You can publish to another project space.`,
			),
		]),
	"ids-change-once-unreadable": (entry) =>
		noticeLine([
			text(
				`Nova couldn't read the app on ${projectSpace(entry)} during this update, so the next publish there asks before it writes over that copy. Once you confirm, every menu and form of the app there gets a new ID in CommCare HQ, once. Forms submitted before then stay under each form's earlier ID in CommCare HQ. If an SMS keyword or a scheduled message opens one of its forms, you can point it at the form again in CommCare HQ once you release a build made after that publish.`,
			),
		]),
	"menu-id-changes-once": (entry: DeploymentNoticeEntry, ctx) => {
		const entities = entry.entities ?? [];
		const formAmong = entities.some((entity) => entity.type === "form");
		return noticeLine([
			text(
				`At the next publish to ${projectSpace(entry)}, CommCare HQ gets new IDs for `,
			),
			...entityList(entities, ctx),
			text(
				`, once, because Nova couldn't match them to what that project space holds.${
					formAmong
						? ` Forms submitted before then stay under each form's earlier ID in CommCare HQ. ${FORM_ID_REPOINT}`
						: ""
				}`,
			),
		]);
	},
	"form-ids-change-once": (entry: DeploymentNoticeEntry, ctx) =>
		noticeLine([
			text(
				`At the next publish to ${projectSpace(entry)}, the CommCare HQ IDs of `,
			),
			...entityList(entry.entities ?? [], ctx),
			text(
				` change once, because Nova couldn't read the ones that project space holds. Their submissions stay together. ${FORM_ID_REPOINT}`,
			),
		]),
	"data-paths-move-once": (entry) =>
		noticeLine([
			text(
				`The next publish to ${projectSpace(entry)} moves the form data that Nova adds to each form to new names, once. Form exports in CommCare HQ show those columns under the new names from then on.`,
			),
		]),
	/* No `detail`: the deployment's baseline is one Nova couldn't read. */
	"placements-kept-unread": (entry) =>
		noticeLine([
			text(
				`Nova couldn't read the app ${projectSpace(entry)} last received, so it kept where every form of this app saves its case changes there. Publishing again keeps them in the same places.`,
			),
		]),
	/* `detail.forms` counts the forms with a move and `detail.causes` holds
	 * the comma-joined cause ids. Only `module-made-advanced` adds a
	 * sentence; every other cause is told by the count alone. */
	"form-data-paths-move": (entry: DeploymentNoticeEntry) => {
		const forms = countOf(entry.detail?.forms);
		const where =
			forms === undefined
				? "some forms of this app save some of their answers or case changes"
				: forms === 1
					? "one form of this app saves some of its answers or case changes"
					: `${forms} forms of this app save some of their answers or case changes`;
		const advanced = detailIds(entry.detail?.causes).includes(
			"module-made-advanced",
		)
			? " CommCare HQ shows a menu of this app as an advanced menu from then on."
			: "";
		return noticeLine([
			text(
				`The next publish to ${projectSpace(entry)} moves where ${where}, because Nova changed how it writes them. CommCare HQ's form exports show those columns under their new names from then on.${advanced}`,
			),
		]);
	},
	/* `detail.properties` counts the case properties that held a file. */
	"case-attachments-stop": (entry) =>
		noticeLine([
			text(
				`From the next publish to ${projectSpace(entry)}, this app saves a link to each captured file where it saved the file on the case. Files already on cases stay, and CommCare HQ's case exports gain a column for each link.`,
			),
		]),
	"expressions-sent-at-next-publish": (entry) =>
		noticeLine([
			text(
				`The next publish to ${projectSpace(entry)} sends these expression changes once, so CommCare HQ keeps a new version of each form and menu they touch. Data already collected stays as it is.`,
			),
		]),
	"deep-links-need-republish": (entry) =>
		noticeLine([
			text(
				`Links to ${projectSpace(entry)} that you already shared keep working. New ones are ready after the next publish there.`,
			),
		]),
	"next-publish-overwrites-hq-edits": (entry) =>
		noticeLine([
			text(
				`The next publish to ${projectSpace(entry)} replaces any change made to this app in CommCare HQ before this update, without asking. For a change made there after this update, Nova asks first.`,
			),
		]),
	"next-publish-asks-before-overwriting": (
		entry: DeploymentNoticeEntry,
		ctx,
	) => {
		const entities = entry.entities ?? [];
		/* No entities: the app's own baseline is the one Nova couldn't read. */
		if (entities.length === 0) {
			return noticeLine([
				text(
					`Nova couldn't read this app on ${projectSpace(entry)}, so the next publish there asks before it writes over what CommCare HQ holds.`,
				),
			]);
		}
		return noticeLine([
			text("Nova couldn't read "),
			...entityList(entities, ctx),
			text(
				` on ${projectSpace(entry)}, so the next publish there asks before it writes over them.`,
			),
		]);
	},
	/* `detail.to` is `on` or `off`: what the next publish asks to turn the
	 * app's Web App setting to there. */
	"next-publish-asks-web-apps": (entry: DeploymentNoticeEntry) => {
		const space = projectSpace(entry);
		const to = onOff(entry.detail?.to);
		if (to === "off") {
			return noticeLine([
				text(
					`This app runs on Android only, and its Web App setting on ${space} is on. The next publish there asks you before turning it off, and from the next version Web Apps serves after that, nobody there can open the app in Web Apps.`,
				),
			]);
		}
		if (to === "on") {
			return noticeLine([
				text(
					`This app runs in Web Apps, and its Web App setting on ${space} is off. The next publish there asks you before turning it on, so workers there can open it in Web Apps from the next version Web Apps serves.`,
				),
			]);
		}
		return noticeLine([
			text(
				`The next publish to ${space} asks you about this app's Web App setting there.`,
			),
		]);
	},
	/* `detail.planFeatures` holds the plan feature ids, `detail.settings`
	 * `flat-location-fixture`, `connect-forwarder`, `form-entry-sync-off` and
	 * `commtrack-off` where each is asked,
	 * and `detail.capabilities` the capability ids the probe newly checks,
	 * `same-type-child-links` among them, each comma-joined and absent where
	 * empty. `commtrack-off` and `same-type-child-links` each add the sentence
	 * that says why. Each is named in today's
	 * words, in the order every surface lists them; an id Nova no longer
	 * knows is left out. */
	"next-publish-asks-more": (entry: DeploymentNoticeEntry) => {
		const space = projectSpace(entry);
		const planFeatures = new Set(
			detailIds(entry.detail?.planFeatures).filter(isPlanFeatureId),
		);
		const settings = detailIds(entry.detail?.settings);
		const fixture = settings.includes("flat-location-fixture");
		const forwarder = settings.includes("connect-forwarder");
		const formEntrySync = settings.includes("form-entry-sync-off");
		const commtrack = settings.includes("commtrack-off");
		const capabilities = detailIds(entry.detail?.capabilities).filter(
			isCapabilityId,
		);
		const labels = [
			...PLAN_FEATURE_IDS.filter((id) => planFeatures.has(id)).map(
				(id) => PLAN_FEATURES[id].label,
			),
			...(fixture ? ["the flat location list"] : []),
			...(forwarder ? ["a Connect forwarder"] : []),
			...(formEntrySync ? [FORM_ENTRY_SYNC_OFF.label] : []),
			...(commtrack ? [COMMTRACK_OFF.label] : []),
			...capabilities.map((id) => PROJECT_SPACE_CAPABILITIES[id].label),
		];
		const sentences = [
			labels.length === 0
				? `The next publish to ${space} asks you to confirm what the project space has.`
				: `The next publish to ${space} asks you to confirm what the project space has: ${joinedNames(labels)}.`,
			...(fixture
				? [
						`Phones and Web Apps both take the location list by ${possessive(space)} own setting from then on, so Nova asks whether it still sends it. Until that publish, phones get the list whatever that setting says, so places working on phones today don't show that it's on. It's on unless someone turned it off in the project space's Location Fixture settings.`,
					]
				: []),
			...(forwarder
				? [
						`This app's forms reach CommCare Connect only through CommCare HQ's data forwarding, so Nova asks whether ${space} has Data Forwarding and a Connect forwarder.`,
					]
				: []),
			...(formEntrySync
				? [
						`Android phones can't open this app's forms that work on a case chosen in a menu with Search while ${possessive(space)} Sync Cases On Form Entry is on, so Nova asks whether it's off.`,
					]
				: []),
			...(commtrack
				? [
						`CommCare HQ adds steps to this app where ${space} has CommCare Supply on, so Nova asks whether it's off.`,
					]
				: []),
			...(capabilities.includes("same-type-child-links")
				? [
						`${space} has to keep the link from a new case to the case of the same type it was made from, so Nova checks that before the next publish there.`,
					]
				: []),
		];
		return noticeLine([text(sentences.join(" "))]);
	},
	/* `detail.version` is the CommCare version the cutover's read of the app
	 * there gave, as CommCare HQ spells it. */
	"commcare-version-below-floor": (entry: DeploymentNoticeEntry) => {
		const space = projectSpace(entry);
		const version = entry.detail?.version;
		const setTo =
			version === undefined
				? `The app on ${space} is set to an older CommCare version`
				: `The app on ${space} is set to CommCare ${version}`;
		return noticeLine([
			text(
				`${setTo}, and Nova's apps now need ${COMMCARE_VERSION_FLOOR_TEXT} or later. The next publish there waits until you raise its CommCare version in that app's settings in CommCare HQ. Phones on an older CommCare can no longer install or update the app after that. Saving that page also sets the app's other settings there, so the publish after it first shows you what changed.`,
			),
		]);
	},
	"logo-upload-in-hq": (entry) =>
		noticeLine([
			text(
				`From the next publish to ${projectSpace(entry)}, Nova doesn't send this app's logo with it. Apps built on CommCare HQ show the logo once it is added in that app's settings there; until then they carry none, and Web Apps shows its own icon. After that publish, Nova offers the logo to download.`,
			),
		]),
	/* `detail.setting` is `saved` or `incomplete`, and `detail.readers` the
	 * readers that gain the list there: `android`, or `android-and-webapps`.
	 * Every entry is a list workers gain; none turns one off. */
	"setting-changes-at-next-publish": (entry: DeploymentNoticeEntry) => {
		const space = projectSpace(entry);
		const turnOff = "You can turn them off in App settings.";
		if (entry.detail?.setting === "saved") {
			return noticeLine([
				text(
					`Workers on ${space} will see saved forms on Android after the next publish there. They don't today, and another project space of this app shows them. ${turnOff}`,
				),
			]);
		}
		if (entry.detail?.readers === "android") {
			return noticeLine([
				text(
					`Workers on ${space} will see incomplete forms on Android after the next publish there, as they already do in Web Apps. ${turnOff}`,
				),
			]);
		}
		return noticeLine([
			text(
				`Workers on ${space} will see incomplete forms on Android and in Web Apps after the next publish there. They don't today, and another project space of this app shows them. ${turnOff}`,
			),
		]);
	},
	"settings-unknown-unreadable": (entry) =>
		noticeLine([
			text(
				`Nova couldn't read ${projectSpace(entry)}, so it could not tell whether workers see saved and incomplete forms there. The next publish there sets them to this app's settings. They are yours to change in App settings.`,
			),
		]),
	"worker-settings-reset-at-next-publish": (entry) =>
		noticeLine([
			text(
				`After the next publish to ${projectSpace(entry)}, each app update resets three of a worker's own settings: fuzzy search, automatic updates and text to speech.`,
			),
		]),
	/* `entities` names the table; `detail.holds` the comma-joined subset of
	 * `field-properties`, `row-attributes` and `owned-rows` the run read,
	 * each named in today's words; a kind Nova no longer knows is left out. */
	"lookup-table-content-unsupported": (entry: DeploymentNoticeEntry, ctx) => {
		const holds = detailIds(entry.detail?.holds).flatMap((held) =>
			Object.hasOwn(UNSUPPORTED_TABLE_CONTENT, held)
				? [UNSUPPORTED_TABLE_CONTENT[held] as string]
				: [],
		);
		return noticeLine([
			text("The table "),
			...entityList(entry.entities ?? [], ctx),
			text(
				` on ${projectSpace(entry)} holds ${joinedNames(holds)}, which Nova can't keep. The next publish there stops before it sends anything. Giving the table a new export tag in Project data lets Nova publish its own table and leave that one as it is.`,
			),
		]);
	},
} satisfies {
	readonly [R in MigrationNoticeReason]: (
		entry: Extract<MigrationNoticeEntry, { reason: R }>,
		ctx: NoticeRenderContext,
	) => NoticeLine;
};

type AnyRenderer = (
	entry: MigrationNoticeEntry,
	ctx: NoticeRenderContext,
) => NoticeLine;

/** Render one entry through its reason's renderer. */
export function renderNoticeEntry(
	entry: MigrationNoticeEntry,
	ctx: NoticeRenderContext,
): NoticeLine {
	/* The table above is keyed so each renderer receives exactly its own
	 * reason's entry; the lookup by `entry.reason` keeps that pairing, which
	 * TypeScript cannot follow through an indexed access. */
	const render = MIGRATION_NOTICE_COPY[entry.reason] as AnyRenderer;
	return render(entry, ctx);
}

// ── Dates ────────────────────────────────────────────────────────────────

/** The viewer's locale and time zone. Both default to the runtime's. */
export interface NoticeDateOptions {
	readonly locale?: string;
	readonly timeZone?: string;
}

function dayMonthFormat(options: NoticeDateOptions): Intl.DateTimeFormat {
	return new Intl.DateTimeFormat(options.locale, {
		day: "numeric",
		month: "long",
		timeZone: options.timeZone,
	});
}

/** A day and month, such as "6 October", in the viewer's locale and zone. */
export function formatNoticeDay(
	at: string | Date,
	options: NoticeDateOptions = {},
): string {
	return dayMonthFormat(options).format(new Date(at));
}

function calendarDay(at: Date, options: NoticeDateOptions) {
	const parts = new Intl.DateTimeFormat("en-US", {
		year: "numeric",
		month: "numeric",
		day: "numeric",
		timeZone: options.timeZone,
	}).formatToParts(at);
	const value = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((part) => part.type === type)?.value ?? "";
	return { year: value("year"), month: value("month"), day: value("day") };
}

/**
 * "on 6 October" when both instants fall on one day in the viewer's zone,
 * else "between 6 and 7 October", or "between 31 October and 1 November"
 * across a month.
 */
export function noticeDaySpan(
	first: string | Date,
	last: string | Date,
	options: NoticeDateOptions = {},
): string {
	const from = new Date(first);
	const to = new Date(last);
	const a = calendarDay(from, options);
	const b = calendarDay(to, options);
	if (a.year === b.year && a.month === b.month && a.day === b.day) {
		return `on ${formatNoticeDay(from, options)}`;
	}
	const format = dayMonthFormat(options);
	if (a.year === b.year && a.month === b.month) {
		/* One month: the later date's own spelling with its day replaced by
		 * both days, so the locale keeps its order ("6 and 7 October",
		 * "October 6 and 7"). */
		const fromDay = format
			.formatToParts(from)
			.find((part) => part.type === "day")?.value;
		const joined = format
			.formatToParts(to)
			.map((part) =>
				part.type === "day" && fromDay !== undefined
					? `${fromDay} and ${part.value}`
					: part.value,
			)
			.join("");
		return `between ${joined}`;
	}
	return `between ${format.format(from)} and ${format.format(to)}`;
}

// ── The dialog, the chip and the Publishing card ─────────────────────────

/**
 * The dialog's lead, one per cutover, each naming the day the notice was
 * written. A cutover that writes notices adds its lead here.
 */
export const MIGRATION_NOTICE_LEADS = {
	"hq-round-trip-emission": (day: string) =>
		`Nova changed how it writes apps for CommCare HQ on ${day}. Here is what that means for this app.`,
	"hq-round-trip-expressions": (day: string) =>
		`Nova changed how it stores and checks expressions on ${day}. Here is what that means for this app.`,
	"hq-round-trip-platforms": (day: string) =>
		`On ${day}, Nova started recording where each app runs: in Web Apps, on Android, or both. Here is what that means for this app.`,
	"hq-round-trip-case-writes": (day: string) =>
		`On ${day}, Nova changed how it stores what forms save to cases, where workers go after a form, and how some questions are counted and shown. Here is what that means for this app.`,
} satisfies Readonly<Record<MigrationNoticeCutover, (day: string) => string>>;

export function noticeLead(
	cutover: MigrationNoticeCutover,
	createdAt: string,
	options: NoticeDateOptions = {},
): string {
	return MIGRATION_NOTICE_LEADS[cutover](formatNoticeDay(createdAt, options));
}

export const NOTICE_DIALOG_TITLE = "What changed in this app";
export const NOTICE_DIALOG_BUTTON = "Got it";
export const PUBLISHING_CARD_NOTICE_LEAD =
	"The next publish here does a few things once.";

/** The builder chip, counting notices. */
export function noticeChipLabel(count: number): string {
	return count === 1 ? "1 update to review" : `${count} updates to review`;
}

/** The heading over one project space's lines in the dialog. */
export function projectSpaceGroupHeading(domain: string): string {
	return `At the next publish to ${domain}`;
}

/** What `dismiss_app_notice` answers once it has dismissed. */
export const MCP_NOTICE_DISMISSED =
	"Dismissed for you. Other members still see it.";

// ── The home page's line ────────────────────────────────────────────────

/**
 * The home page's one line for a member whose own saved key a cutover sent
 * to CommCare HQ. It names the project spaces and never an app. The span is
 * the least first use and the greatest last use of the rows shown.
 */
export function keyReaderNoticeLine(
	rows: readonly KeyReaderNotice[],
	options: NoticeDateOptions = {},
): string {
	const first = rows[0];
	if (first === undefined) {
		throw new Error(
			"The saved-key line needs at least one project space to name.",
		);
	}
	const spaces = new Set(rows.map((row) => `${row.server}\u0000${row.domain}`));
	const firstUsedAt = rows
		.map((row) => row.firstUsedAt)
		.reduce((least, at) => (Date.parse(at) < Date.parse(least) ? at : least));
	const lastUsedAt = rows
		.map((row) => row.lastUsedAt)
		.reduce((greatest, at) =>
			Date.parse(at) > Date.parse(greatest) ? at : greatest,
		);
	const when = noticeDaySpan(firstUsedAt, lastUsedAt, options);
	const more = spaces.size - 1;
	if (more === 0) {
		return `Nova read ${first.domain} on CommCare HQ with your saved key ${when}, to keep its apps' IDs steady through an update.`;
	}
	const others =
		more === 1 ? "1 more project space" : `${more} more project spaces`;
	return `Nova read ${first.domain} and ${others} on CommCare HQ with your saved key ${when}, to keep their apps' IDs steady through an update.`;
}
