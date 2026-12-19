/**
 * User-facing rendering of validator findings — the BUILDER voice.
 *
 * A `ValidationError` carries TWO things at once: a stable `code` (+ a
 * `location` and structured `details`) and a verbose, person-to-person
 * `message`. That `message` is written for the AGENT and the logs — it
 * names the underlying constraint in full, because that detail is what
 * lets the SA self-correct and what a developer reading a report needs.
 *
 * That detail is the WRONG shape at the builder surface. A person who
 * just hit a wall is already a little frustrated; the copy's job is to
 * make the stop feel like a nudge from a helpful colleague, not a fault
 * report from a machine. So this module is the other rendering of the
 * same finding:
 *
 *   - Warm and conversational — what you'd actually say out loud, not a
 *     spec sentence. Contractions, plain words, no stiffness.
 *   - Pointed at the RIGHT fix. The instruction names the one move that
 *     actually clears it. A name collision is the canonical trap: "give
 *     each module a different name" wrongly implies renaming BOTH — the
 *     real fix is "rename this one, or the other one." Every "duplicate"
 *     code here frames the fix as acting on ONE thing, a choice, never a
 *     blanket "make them all unique."
 *   - Free of wire/platform vocabulary (no XML, XForm, XPath, suite,
 *     nodes, "the navigation menu", JavaRosa, raw slot keys). The user
 *     never needs to know WHY CommCare can't do a thing — only what they
 *     can do about it.
 *   - Short. The situation, then the move. No "before you can use or
 *     export it" tails — the user knows why they were stopped.
 *
 * The split, by audience:
 *   - SA / MCP tools, server logs, `describeCommitFindings` → the
 *     verbose `ValidationError.message` (unchanged).
 *   - The builder commit gate, the Connect mode switch, and the
 *     export/upload failure surfaces → `userFacingError` here.
 *   - A picker or menu withholding a CHOICE → `offeredChoiceRefusal`,
 *     the same voice narrowed to the one line an item has room for.
 *
 * Same finding, two voices. Deepen an explanation in the validator's
 * `message`, never here.
 *
 * Exhaustiveness: every code classified shape / soundness / completeness
 * / environment (the classes a user can actually encounter — at a commit
 * or at the export boundary) MUST have an entry. `oracle` codes are
 * generator-bug tripwires `runValidation` never produces; if one somehow
 * reaches a user it's a Nova bug, and the generic fallback says so rather
 * than leaking wire detail. The table requires every non-oracle code at
 * compile time, derived from `VALIDITY_CLASS_BY_CODE`.
 */

import { MAX_FORM_ATTACHMENTS } from "@/lib/commcare/constants";
import { listIconActionSentence } from "@/lib/commcare/listIconAction";
import { changedByHqManagedRemedy } from "@/lib/commcare/lookup/hqCellText";
import { selectSourceManagedRemedy } from "@/lib/commcare/lookup/selectSourceRows";
import { unrepresentableManagedRemedy } from "@/lib/commcare/lookup/xmlText";
import type {
	ValidationError,
	ValidationErrorCode,
} from "@/lib/commcare/validator/errors";
import type { UserFacingValidationCode } from "@/lib/commcare/validator/gate";
import { chosenCaseReadSentence } from "@/lib/commcare/validator/recordFindings";
import {
	formBehaviorTextIssueFromDetails,
	formBehaviorTextSentence,
} from "@/lib/commcare/xform/behaviorTextCopy";
import { CONNECT_SOURCE_TEXT_WORDS } from "@/lib/commcare/xform/sourceTexts";
import {
	type EntryPointIdProblem,
	entryPointIdProblemSentence,
} from "@/lib/domain/entryPoints";
import {
	dayOnlyRefusalCopy,
	repeatCountTypeWords,
	type ScalarType,
	UNREADABLE_DATETIME_NEXT,
} from "@/lib/domain/expression/typeChecker";
import { missingConnectRoleMessage } from "@/lib/domain/fields/connectActivity";
import { formTypeLabels } from "@/lib/domain/forms";
import { questionChoiceReadSentence } from "@/lib/domain/lookupRead";
import {
	inPlatform,
	PLATFORMS,
	platformDeclarationPhrase,
	REFUSABLE_PLATFORM_FEATURE_IDS,
	type RefusablePlatformFeatureId,
} from "@/lib/domain/platforms";
import {
	type CaseOperationNameProblem,
	caseOperationNameSentence,
	type QuestionIdProblem,
	questionIdProblemSentence,
	sourceWritePropertySentence,
} from "@/lib/domain/questionId";
import {
	heldOnlyCaseWriteNameSentence,
	isWritableStandardCaseProperty,
	standardCasePropertyDisplayLabel,
	WRITABLE_STANDARD_CASE_PROPERTY_WORDS,
} from "@/lib/domain/standardCaseProperties";
import {
	valueKindPhrase,
	valueKindPluralPhrase,
	valueKindsPhrase,
} from "@/lib/domain/valueKindPhrases";
import { lookupPathNameSentence } from "@/lib/lookup/pathNames";

// ── Interpolation helpers ──────────────────────────────────────────
//
// Every helper has a fallback noun: a finding whose location/details
// don't carry a name still reads as a complete sentence ("this module")
// rather than a broken `"undefined"`. Accuracy where the name is present,
// graceful generality where it isn't.

/** Double-quote a value for inline display. */
const q = (value: string): string => `"${value}"`;

/** A non-blank string, or the fallback. */
function present(value: string | undefined, fallback: string): string {
	return value && value.trim().length > 0 ? value : fallback;
}

/** The module's display name, or "this module". */
const modName = (e: ValidationError): string =>
	present(e.location.moduleName, "this module");

/** The form's display name, or "this form". */
const formName = (e: ValidationError): string =>
	present(e.location.formName, "this form");

/** The case list registration form a module-located finding names in its
 * details, or "this form". */
const registrationFormName = (e: ValidationError): string =>
	det(e, "formName", "this form");

/** The field's semantic ID, or "a field". */
const fieldName = (e: ValidationError): string =>
	present(e.location.fieldId, "a field");

/** A `details` value, or the fallback. */
const det = (e: ValidationError, key: string, fallback: string): string =>
	present(e.details?.[key], fallback);

/** What a value of a type a distance comparison can't read holds, as a
 *  person names it. */
const distanceValueNoun = (type: string): string => {
	switch (type) {
		case "invalid-coordinates":
			return "text that cannot be read as coordinates";
		case "int":
			return "whole numbers";
		case "decimal":
			return "decimal numbers";
		case "date":
			return "dates";
		case "time":
			return "times";
		case "datetime":
			return "dates and times";
		case "single_select":
		case "multi_select":
			return "choices";
		case "boolean":
			return "true or false values";
		default:
			return "values";
	}
};

/** How a person reads a writable standard case value, "name" otherwise. */
const standardValueWords = (property: string): string =>
	isWritableStandardCaseProperty(property)
		? WRITABLE_STANDARD_CASE_PROPERTY_WORDS[property]
		: "name";

/** The two submitted places a Connect submission finding names, as a
 *  trailing clause, or nothing where the finding names none. */
const connectPlaces = (e: ValidationError): string => {
	const first = e.details?.first;
	const second = e.details?.second;
	return first && second ? ` (at ${q(first)} and ${q(second)})` : "";
};

/** The last sentence of a choice list's row finding: the remedy in Project
 * data, or, for a table CommCare HQ manages (`managedInDomain`), the managed
 * one, since Project data refuses every edit to it. */
const selectSourceRowRemedy = (
	e: ValidationError,
	ownRemedy: string,
	alternative: "another value column" | "another label column",
): string => {
	const domain = e.details?.managedInDomain;
	return domain
		? selectSourceManagedRemedy(domain, "change those rows", alternative)
		: `${ownRemedy} or choose ${alternative}.`;
};

/** A sentence's subject placed later in a sentence. */
const lowerFirst = (subject: string): string =>
	subject.charAt(0).toLowerCase() + subject.slice(1);

/**
 * Why a Search condition's list of values stands where CommCare's search
 * can't compare one, by the `placement` CSQL representability gives: opposite
 * a date and time, opposite a value that is no property of the app's own or
 * the case type, or (absent) beside a verb that is neither "is" nor "isn't".
 */
function valueListPlacementCopy(
	subject: string,
	details: Readonly<Record<string, string>> | undefined,
): string {
	const property = details?.property;
	const label =
		property === undefined
			? undefined
			: q(standardCasePropertyDisplayLabel(property));
	switch (details?.placement) {
		case "moment":
			return `${subject} compares ${label ?? "a date and time"} with a list of values. CommCare's search matches each listed value by its exact text, not by the moment it names. You can compare ${label ?? "it"} with each value in its own condition instead.`;
		case "anchor":
			return `${subject} compares ${label ?? "this value"} with a list of values. CommCare's search can compare a list of values only with case information your app saves, or with the case type. You can compare ${label ?? "it"} with each value in its own condition instead.`;
		default:
			return `${subject} compares a list of values in a way CommCare's search can't. A list of values can be compared only as equal or not equal to a case value.`;
	}
}

/** A media file one language shows on a question or choice that the app
 * can't keep: by the `mediaProblem` the validator names. */
function formMediaLanguageCopy(e: ValidationError): string {
	const where = `${q(fieldName(e))} in ${q(formName(e))}`;
	const role = MEDIA_ROLE_NAMES[det(e, "mediaRole", "")] ?? "file";
	switch (e.details?.mediaProblem) {
		case "default-outside-app":
			return `A file on ${where} follows a language the app no longer has. You can choose a shared file for it.`;
		case "language-outside-app":
			return `A file on ${where} is set for a language the app doesn't have. You can choose the file in one of the app's languages.`;
		case "override-needs-package":
			return `CommCare needs the translated file on an ordinary menu or form in the same language before it can show it on ${where}. You can keep that file available or choose a different translation.`;
		case "needs-shared":
			return `${where} has a translated ${role} but no shared ${role}. You can choose the shared ${role} first, or remove the translated one.`;
		default:
			return `A file on ${where} is set for its languages in a way the app can't keep. You can choose a shared file for it.`;
	}
}

/** A menu's file in one language that the app can't keep. */
function menuMediaLanguageCopy(e: ValidationError): string {
	const where = e.location.formName ? q(formName(e)) : q(modName(e));
	switch (e.details?.mediaProblem) {
		case "language-outside-app":
			return `A menu file on ${where} is set for a language the app doesn't have. You can choose the file in one of the app's languages.`;
		case "needs-shared":
			return e.details.mediaRole === "audioLabel"
				? `${where} has translated spoken audio but no shared spoken label. You can choose the shared audio first, or clear the translated audio.`
				: `${where} has a translated icon but no shared icon. You can choose the shared icon first, or clear the translated icon.`;
		case "override-needs-package":
			return `A translated file on ${where} needs an ordinary media field to include it in every installation that shows it. You can add the file to an included language or clear the translation.`;
		default:
			return `A menu file on ${where} is set for its languages in a way the app can't keep. You can choose a shared file for it.`;
	}
}

const MEDIA_ROLE_NAMES: Readonly<Record<string, string>> = {
	image: "image",
	audio: "audio file",
	video: "video",
	videoInline: "inline video",
};

/** The case operation's authored id, or "this case change". */
const opName = (e: ValidationError): string =>
	det(e, "operationId", "this case change");

/** The form's type as a sentence names it ("follow-up"). */
const formTypeWords = (e: ValidationError): string => {
	const type = e.details?.formType;
	return type !== undefined && type in formTypeLabels
		? formTypeLabels[type as keyof typeof formTypeLabels].toLowerCase()
		: "different";
};

/** What a worker-record update may not do, as its refusal says it. */
const WORKER_RECORD_FACET_WORDS: Readonly<Record<string, string>> = {
	rename: "rename it",
	owner: "change its owner",
	closeAfter: "close it",
	retype: "change its type",
	links: "link it to another case",
	condition: "run on a condition",
	forEach: "run for each row of a repeat",
};

function ownOperationSentence(e: ValidationError): string {
	switch (det(e, "reason", "")) {
		case "missing":
			return `${q(formName(e))} is a ${formTypeWords(e)} form, so it needs a change for its own case, and it has none. Setting the form's type again adds it.`;
		case "duplicate":
			return `${q(formName(e))} has two changes for its own case. You can move the saves of one into the other and remove it.`;
		case "position":
			return `The change for ${q(formName(e))}'s own case has to come first. You can move the other changes after it.`;
		default:
			return det(e, "formType", "") === "survey"
				? `${q(formName(e))} is a survey, so it has no case of its own to change. You can remove this change or choose another form type.`
				: `${q(modName(e))} has no case type, so ${q(formName(e))} has no case of its own to change. You can give the menu a case type or remove this change.`;
	}
}

function viaSentence(e: ValidationError): string {
	const property = det(e, "property", "This value");
	switch (det(e, "reason", "")) {
		case "new-case":
			return `${property} is saved to the case above a case this form creates, and that case has no link yet while the form is open. You can save it from a form that opens the existing case.`;
		case "step":
			return `CommCare HQ saves to a case above only through a parent or host link, and ${q(det(e, "identifier", "this link"))} is neither.`;
		case "unresolved":
			return `${property} is saved through a link that doesn't lead to a case type. You can choose the case above it again.`;
		case "placement":
			return [
				"This form's case is saved through Save to Case, which saves one case per block.",
				e.details?.placementSentence,
				`You can save ${property} with a case change that updates that case instead.`,
			]
				.filter((part) => part !== undefined && part.length > 0)
				.join(" ");
		default:
			return "Only this form's own case can save to the case above it. You can add a case change that updates that case instead.";
	}
}

function columnRelationSentence(e: ValidationError): string {
	const item = q(det(e, "fieldText", "case information"));
	const module = q(modName(e));
	switch (det(e, "reason", "")) {
		case "parent-type":
			return `An item in ${module} reads ${item} through a parent link that names a case type. The parent's case type comes from this case type, so you can leave it off.`;
		case "worker":
			return `An item in ${module} reads ${item} through a link called user, which CommCare reads as the worker's own information. You can choose another link.`;
		case "index-name":
			return `An item in ${module} reads ${item} through a link CommCare HQ can't keep in a case list, where a link name starts with a letter and holds only letters, numbers, underscores and hyphens. You can read it through a link named that way.`;
		case "property-name":
			return `CommCare HQ can't save ${item} as a property column in ${module}. You can show it as a calculated value or choose another property.`;
		case "sort-name":
			return `CommCare HQ can't sort ${module} directly by ${item}. You can sort by a calculation that reads this value or choose another property.`;
		case "search":
			return `An item in ${module} shows ${item} from a related case as a link, a time since or an option label, and this case list offers Search, where CommCare HQ would show it blank for the cases Search finds. You can show the related value's saved text instead.`;
		case "unresolved":
			return `An item in ${module} shows ${item} through a link from a case type this app doesn't have. You can choose the case above again.`;
		default:
			return `An item in ${module} can't show ${item} as its information is set up. You can choose its information again.`;
	}
}

function onlyIfChangedSentence(e: ValidationError): string {
	const property = det(e, "property", "this value");
	const facet =
		e.details?.property === "owner_id"
			? "owner"
			: e.details?.property === "case_name"
				? "name"
				: undefined;
	if (e.details?.reason === "facet")
		return `This change saves its ${facet ?? "value"} only when it changed, but it saves no ${facet ?? "value"}. You can choose one, or save it every time.`;
	if (e.details?.reason === "never-blank")
		return "This change's owner is never blank, so it is saved every time. You can turn off saving it only when it changed.";
	if (e.details?.reason === "registration-name")
		return "This form makes a new case, so its name has no earlier value to compare with. You can save the name every time.";
	if (e.details?.placementSentence === undefined)
		return `This change is saved through Save to Case, which can't save only changed answers. You can save ${property} every time instead.`;
	return [
		"This form's case is saved through Save to Case, which can't save only changed answers.",
		e.details.placementSentence,
		`You can save ${property} every time, or change the form so Case Management can hold it.`,
	]
		.filter((part) => part !== undefined && part.length > 0)
		.join(" ");
}

const QUESTION_ID_PROBLEMS: ReadonlySet<string> = new Set<QuestionIdProblem>([
	"leading-underscore",
	"not-letter-first",
	"characters",
	"xml-prefix",
	"reserved-name",
]);

/**
 * The question-id sentence a finding's `problem` and `suggestedId` details
 * name, which the verdicts say too; `undefined` when the finding carries
 * neither (a document from before the details).
 */
const questionIdSentence = (
	e: ValidationError,
	id: string,
	noun: "question" | "connect",
): string | undefined => {
	const problem = e.details?.problem;
	const suggestedId = e.details?.suggestedId;
	if (problem === undefined || suggestedId === undefined) return undefined;
	if (!QUESTION_ID_PROBLEMS.has(problem)) return undefined;
	return questionIdProblemSentence(
		id,
		problem as QuestionIdProblem,
		suggestedId,
		noun,
	);
};

/** The after-submit picker's label for each stored destination. */
function afterSubmitLabel(destination: string, parentName: string): string {
	switch (destination) {
		case "app_home":
			return "App home";
		case "firstMenu":
			return "First menu";
		case "module":
			return "This module";
		case "parentMenu":
			return `Parent module: ${parentName}`;
		default:
			return "Previous screen";
	}
}

/** How a withheld destination reads inside the reason's sentence. */
function afterSubmitPhrase(destination: string): string {
	switch (destination) {
		case "module":
			return "its module";
		case "parentMenu":
			return "the parent module";
		default:
			return "the previous screen";
	}
}

/**
 * `POST_SUBMIT_NOT_OFFERED` and `FORM_OTHERWISE_NOT_OFFERED`: the reason's
 * sentence, then the destinations the form is offered as the picker labels
 * them. With `details.slot: "otherwise"` the destination is where the form
 * goes when no destination runs, the offered list holds no App home (an
 * absent Otherwise is the app home), and the sentence ends with removing
 * the Otherwise. The validator's message says the same with the tool's
 * values.
 */
function postSubmitNotOfferedSentence(e: ValidationError): string {
	const otherwise = e.details?.slot === "otherwise";
	const when = otherwise ? "when no destination runs" : "after submit";
	const form = q(formName(e));
	const module = q(modName(e));
	const parentName = det(e, "parentName", "the parent module");
	const phrase = afterSubmitPhrase(det(e, "destination", "previous"));
	const offered = (
		e.details?.offered ?? (otherwise ? "firstMenu" : "app_home,firstMenu")
	)
		.split(",")
		.filter((value) => value.length > 0 && !(otherwise && value === "app_home"))
		.map((value) => q(afterSubmitLabel(value, parentName)))
		.join(", ");
	const reason = (() => {
		switch (e.details?.reason) {
			case "menu-selects-several":
				return `${form} goes to the previous screen ${when}, but ${module} selects several cases, and CommCare has no previous screen to return to there.`;
			case "parent-selects-several":
				return `${form} goes to ${phrase} ${when}, but ${module} sits under ${q(parentName)}, which selects several cases.`;
			case "menu-forms-read-search":
				return `${form} goes to the previous screen ${when}, but ${module} has its forms read the search, and CommCare can't go back to the previous screen there.`;
			case "menu-is-bare-case-list":
				return `${form} goes to its module ${when}, but ${module} is a case list with no forms, so there is no form list to land on.`;
			case "no-parent-menu":
				return `${form} goes to the parent module ${when}, but ${module} has no parent module.`;
			case "menu-off-the-menu":
				return `${form} goes to ${phrase} ${when}, but ${module} is off the menu: on Android that screen lists nothing, and Web Apps opens another screen instead.`;
			case "parent-off-the-menu":
				return `${form} goes to the parent module ${when}, but ${q(parentName)} is off the menu: on Android it lists none of its own forms, and Web Apps opens the app's first screen instead.`;
			case "menu-forms-in-menu-above":
				return `${form} goes to its module ${when}, but ${module} shows its forms in the menu above, so it has no screen of its own to land on.`;
			case "parent-forms-in-menu-above":
				return `${form} goes to the parent module ${when}, but ${q(parentName)} shows its forms in the menu above, so it has no screen of its own to land on.`;
			default:
				return `${form} goes somewhere ${when} that ${module} doesn't offer.`;
		}
	})();
	const choose = `${reason} Choose one of: ${offered}.`;
	return otherwise
		? `${choose} You can also remove the Otherwise, and the app home follows.`
		: choose;
}

/** The sentence of a target or an entry point whose frame would open
 *  through the first menu with the case every form listed there from a menu
 *  above opens. The offering sites show it beside the disabled choice. */
/** Why the form an `always` case list registration names is no registration
 *  form the host's list can offer, by the finding's reason. */
function alwaysNotRegistrationSentence(e: ValidationError): string {
	const host = q(modName(e));
	const form = q(registrationFormName(e));
	const caseType = q(det(e, "caseType", ""));
	switch (det(e, "reason", "")) {
		case "action-target":
			return `${form} needs one case change that creates a ${caseType} record outside a repeat. You can choose that change or another form on ${host}.`;
		case "selected-parent":
			return `${form} needs the parent record chosen before ${host}. You can choose the parent list that supplies it or choose another form.`;
		case "form-type":
			return `${host} offers ${form} on its case list, so ${form} needs to register a new ${caseType} case, and it is a ${det(e, "formType", "")} form. You can choose a registration form, or stop offering it there.`;
		case "case-type":
			return `${host} lists ${caseType} cases and offers ${form} on its case list, but ${form} registers a ${q(det(e, "formCaseType", ""))} case in ${q(det(e, "formModuleName", ""))}. You can choose a form that registers a ${caseType} case, or stop offering it there.`;
		case "own-case-save-to-case":
			return `${host} offers ${form} on its case list, so CommCare HQ needs Case Management to register its new ${caseType} case, and ${form} saves that case through Save to Case. You can change the form's case so Case Management can hold it, or stop offering it there.`;
		case "several-registrations":
			return `${host} offers ${form} on its case list, but ${form} registers more than one ${caseType} case, and CommCare HQ offers a form from a case list only where it registers one. You can move the other ${caseType} case into a repeat or to another form, or stop offering ${form} there.`;
		default:
			return `${host} needs a form that registers a ${caseType} case. You can choose a different form for this list.`;
	}
}

export function firstMenuSharedCaseSentence(aboveModuleName: string): string {
	return `The first menu could carry a record into a form that needs a different selection. Giving ${q(aboveModuleName)} its own screen lets people choose the record that form needs.`;
}

const ENTRY_POINT_ID_PROBLEMS: ReadonlySet<string> =
	new Set<EntryPointIdProblem>(["characters", "edge", "doubled-hyphen"]);

const CASE_OPERATION_NAME_PROBLEMS: ReadonlySet<string> =
	new Set<CaseOperationNameProblem>([
		"stops_form_builder",
		"reads_as_case_action",
	]);

/** The reserved-name sentence of an operation id or link finding. */
const caseOperationNameFindingSentence = (
	e: ValidationError,
	name: string | undefined,
): string | undefined => {
	const problem = e.details?.problem;
	const suggestedId = e.details?.suggestedId;
	if (
		name === undefined ||
		problem === undefined ||
		suggestedId === undefined ||
		!CASE_OPERATION_NAME_PROBLEMS.has(problem)
	)
		return undefined;
	return caseOperationNameSentence(
		name,
		problem as CaseOperationNameProblem,
		suggestedId,
	);
};

/**
 * The person-facing name of the module surface a wire-slot finding sits on,
 * one arm per `ModuleWireSlotSurface` so a finding on a search field's
 * required condition, check, or hidden value is never reported as the
 * module's Cases available rule.
 */
const moduleWireSlotSubject = (e: ValidationError): string => {
	const inputLabel = q(
		present(e.details?.inputLabel ?? e.details?.inputName, "this field"),
	);
	switch (e.details?.surface) {
		case "search-button":
			return `The Search button condition in ${q(modName(e))}`;
		case "advanced-input":
			return `The condition for search field ${inputLabel}`;
		case "search-input-default":
			return `The default for search field ${inputLabel}`;
		case "search-input-required":
			return `The required condition for search field ${inputLabel}`;
		case "search-input-validation":
			return `The check on search field ${inputLabel}`;
		case "search-input-hidden-value":
			return `The hidden search value ${inputLabel}`;
		case "calculated-column":
			return `The calculation for field ${q(det(e, "columnLabel", "this field"))}`;
		case "excluded-owner-ids":
			return `${q(modName(e))}'s assigned cases setting`;
		default:
			return `${q(modName(e))}'s Cases available rule`;
	}
};

/** The field id at the end of a `/data/...` path: what the builder calls it. */
const pathLeaf = (path: string): string =>
	path.slice(path.lastIndexOf("/") + 1);

/**
 * An after-submit link named by where it goes, from the `role`,
 * `destination` and `destinationKind` details the form-link rules stamp:
 * "its Otherwise" for the otherwise link, and "one of the after-submit
 * links" when a destination's target is gone.
 */
const formLinkPhrase = (e: ValidationError): string => {
	if (e.details?.role === "otherwise") return "its Otherwise";
	const destination = e.details?.destination;
	if (!destination) return "one of the after-submit links";
	switch (e.details?.destinationKind) {
		case "module":
			return `the link to the ${q(destination)} module`;
		case "this-form":
			return "the link that starts this form again";
		default:
			return `the link to ${q(destination)}`;
	}
};

/**
 * Why a choice's stored value was refused, from the `problem` detail the
 * two option-value rules stamp; the neutral phrase when it is absent.
 */
const optionValueProblemPhrase = (e: ValidationError): string => {
	/* JSON-quoted rather than `q()`: a blank value would otherwise render
	 * as an empty pair of quotes, and a tab or a quote mark inside the
	 * value has to stay visible for the sentence to make sense. */
	const shown = JSON.stringify(e.details?.optionValue ?? "");
	switch (e.details?.problem) {
		case "empty":
			return "has an empty stored value";
		case "whitespace":
			return `has the stored value ${shown}, which contains a space`;
		case "instance-read":
			return `has the stored value ${shown}, which CommCare HQ reads as a data source when it builds the form`;
		default:
			return `has the stored value ${shown}, which the app can't store`;
	}
};

type UserMessageBuilder = (err: ValidationError) => string;

/** The formula a form-logic finding sits in: on a question, in a form, or
 * in the rule of a case property when no form carries it. */
const formulaSubject = (e: ValidationError): string =>
	e.location.fieldId === undefined
		? e.location.formName === undefined
			? "A formula"
			: `A formula in ${q(formName(e))}`
		: `A formula on ${q(fieldName(e))} in ${q(formName(e))}`;

/** Who reads a form's value: the question, a link from the form, or a
 * CommCare Connect setting of the form. */
const carrierSubject = (e: ValidationError): string =>
	e.location.fieldUuid !== undefined || e.location.fieldId !== undefined
		? q(fieldName(e))
		: (e.location.field ?? "").startsWith("form_link_")
			? `A link from ${q(formName(e))}`
			: `A CommCare Connect setting of ${q(formName(e))}`;

/** A finding's day-only refusal sentences (`typeChecker.ts::dayOnlyRefusalCopy`),
 * from the comparison and system date its details name. */
const dayOnlyCopy = (e: ValidationError) =>
	dayOnlyRefusalCopy({
		comparison: e.details?.comparison === "equality" ? "equality" : "ordering",
		...(e.details?.systemDate === "date_opened" ||
		e.details?.systemDate === "last_modified"
			? { property: e.details.systemDate }
			: {}),
	});

/** Why a read of worker information the app never declares is refused, and
 *  what to do: a project space defines a field only where a person added it
 *  on CommCare HQ, and the setup list names only what the app declares. */
const UNDECLARED_WORKER_FIELD_CONSEQUENCE =
	"The setup list names only the worker information an app declares, for someone to add on CommCare HQ, and a phone stops where it reads a field its project space doesn't define. You can add it as worker information in App setup and read that instead.";

const UNDECLARED_WORKER_FIELD_SENTENCE = `reads worker information this app doesn't declare. ${UNDECLARED_WORKER_FIELD_CONSEQUENCE}`;

const undeclaredWorkerFieldSentence = (e: ValidationError): string => {
	const field = e.details?.workerField;
	return typeof field === "string" && field.length > 0
		? `reads the worker's ${q(field)}, which this app doesn't declare as worker information. ${UNDECLARED_WORKER_FIELD_CONSEQUENCE}`
		: UNDECLARED_WORKER_FIELD_SENTENCE;
};

/** Why a read of declared worker information by its name is refused: the
 *  read takes the information itself, so a rename keeps it. */
const WORKER_PROPERTY_BY_NAME_SENTENCE =
	"reads worker information this app declares by its name, so renaming that information would leave the read behind. You can choose the worker information itself.";

const workerPropertyByNameSentence = (e: ValidationError): string => {
	const field = e.details?.workerField;
	return typeof field === "string" && field.length > 0
		? `reads the worker's ${q(field)} by its name, so renaming that worker information would leave the read behind. You can choose ${q(field)} from the worker information itself.`
		: WORKER_PROPERTY_BY_NAME_SENTENCE;
};

/** The sentence after a record setting's subject for a checker finding of a
 * search's shape, keyed by the checker code. */
const RECORD_CHECK_SENTENCES: Readonly<Record<string, string>> = {
	"undeclared-worker-field": UNDECLARED_WORKER_FIELD_SENTENCE,
	"worker-property-read-by-name": WORKER_PROPERTY_BY_NAME_SENTENCE,
	"case-type-ordering":
		"orders case types. Case types can be compared only as equal or not equal. You can check whether the case type is one you choose.",
	"epoch-fraction-on-device":
		"turns a number with a fraction into a date and time, but on a device CommCare counts only whole days, so the time of day would be lost. You can use a whole number of days.",
	"runtime-selected-value-type":
		"looks for choices named by a value that isn't text or a choice. You can choose a text value or a choice question's answer.",
	"runtime-selected-value-on-device":
		"looks for choices named by a value that can hold several of them, which the device reads differently from the server. Choose a single-choice value here, or use it in a search field's condition.",
	"distance-not-numeric":
		"uses a distance that isn't a number. You can choose a number value.",
	"distance-unit-type":
		"uses a distance unit that isn't text naming a unit, like miles or meters. You can choose a text value or a single choice.",
};

// ── Platform refusals ──────────────────────────────────────────────

/** A platform refusal in the builder's words: the first sentence names the
 * owner and what the declared platform can't do, then the way forward. */
type PlatformBuilderCopy =
	| {
			/** The first sentence, naming the owner: `"visit_time" asks for a date and time, which Web Apps can't show.` */
			readonly lead: (subject: string) => string;
			/** After "You can": `ask for the date and the time separately`. */
			readonly alternative: string;
	  }
	/** The whole sentence, where the way forward is not the other platform (Connect). */
	| { readonly sentence: string };

const PLATFORM_BUILDER_COPY = {
	"android-app-question": {
		lead: (subject) =>
			`${subject} opens another app to answer the question. This needs Android.`,
		alternative: "let the worker enter the answer directly",
	},
	"advanced-case-property-name-requires-android": {
		lead: (subject) =>
			`${subject} saves a case property with a name Web Apps can't open.`,
		alternative: "use a property name with ASCII characters",
	},
	"advanced-index-name-requires-android": {
		lead: (subject) =>
			`${subject} writes a connection name with non-ASCII characters. Web Apps can't open this form.`,
		alternative: "use a connection name with ASCII characters",
	},
	"answer-name-requires-android": {
		lead: (subject) =>
			`${subject} has an answer ID that Web Apps reserves for its own instructions.`,
		alternative: "give the answer a different ID",
	},
	"answer-root-name-requires-android": {
		lead: (subject) =>
			`${subject} uses non-ASCII characters in its submitted answer root. Web Apps can't open the form.`,
		alternative: "use an answer root with ASCII characters",
	},
	"datetime-question": {
		lead: (subject) =>
			`${subject} asks for a date and time, which Web Apps can't show.`,
		alternative: "ask for the date and the time separately",
	},
	"worker-distance": {
		lead: (subject) =>
			`${subject} shows how far each case is from the worker. Web Apps can't read the worker's location.`,
		alternative: "show the saved location instead",
	},
	"sort-by-distance": {
		lead: (subject) =>
			`${subject} uses the worker's location to put nearby cases first. Web Apps can't read that location.`,
		alternative: "choose a different order",
	},
	"case-list-here": {
		lead: (subject) =>
			`${subject} uses the worker's location, which Web Apps doesn't know.`,
		alternative: "take it out of the value",
	},
	"list-first": {
		lead: (subject) =>
			`${subject} opens on its case list first, which CommCare HQ no longer offers in Web Apps.`,
		alternative: "open it on Search first",
	},
	"auto-select-confirm": {
		lead: (subject) =>
			`${subject} opens a record's details automatically when exactly one record matches. Web Apps stops before the form opens.`,
		alternative:
			"let workers choose the record or remove its confirmation screen",
	},
	"several-cases": {
		lead: (subject) =>
			`${subject} lets workers choose several cases, which Android can't do.`,
		alternative: "let them choose one case",
	},
	"search-field-single-date": {
		lead: (subject) =>
			`${subject} asks for one date, which Android doesn't show.`,
		alternative: "ask for a date range instead",
	},
	"search-choice-translation-label": {
		lead: (subject) =>
			`${subject} uses a translation key for its choices. Android needs choice labels that return text.`,
		alternative: "use a calculation that returns the label as text",
	},
	"search-unmatched-heading": {
		lead: (subject) =>
			`${subject} has a Search field assigned to a missing heading. Web Apps cannot display the screen.`,
		alternative: "put that field under an existing heading",
	},
	"search-original-validation-context": {
		lead: (subject) =>
			`${subject} uses the original context in a Search check. Web Apps stops when it runs that check.`,
		alternative: "check the field’s current answer",
	},
	"search-missing-heading-wording": {
		lead: (subject) =>
			`${subject} has a Search heading whose wording Formplayer cannot find. Web Apps cannot open the screen.`,
		alternative: "use a heading with its own wording",
	},
	"search-field-multiple-choice": {
		lead: (subject) =>
			`${subject} takes several choices, which Android doesn't show.`,
		alternative: "show the choices as checkboxes or let workers pick one",
	},
	"connect-app": {
		sentence:
			"Connect workers open this app only in the Connect app on Android. You can set the app to run only on Android in App settings, or turn off Connect.",
	},
	"case-list-icon-actions": {
		lead: (subject) =>
			`${subject} has an icon that submits a form. Android shows the image path as text and cannot run the action.`,
		alternative: "remove the action from the icon",
	},
	"case-list-lookup-count": {
		lead: (subject) =>
			`${subject} reads a companion lookup count, which is available only on Android.`,
		alternative: "take the read out",
	},
	"case-list-search-text": {
		lead: (subject) =>
			`${subject} reads the case list's search text, which Web Apps doesn't keep.`,
		alternative: "take it out",
	},
	"window-width": {
		lead: (subject) =>
			`${subject} reads the window width, which Android doesn't have.`,
		alternative: "take it out",
	},
	"search-result-detail-text": {
		lead: (subject) =>
			`${subject} needs Search to open first or uses a submitted answer. Android can open local cases first and doesn't keep answers with the results.`,
		alternative: "use a property on the selected case instead",
	},
	"earlier-search-answers": {
		lead: (subject) =>
			`${subject} uses an answer from an earlier Search. Android doesn't keep those answers.`,
		alternative: "use a field from the current Search instead",
	},
	"web-case-property-read": {
		lead: (subject) =>
			`${subject} reads a property name that some supported Android devices cannot read.`,
		alternative: "choose a property Android can read",
	},
	"web-case-preload": {
		lead: (subject) =>
			`${subject} gets a starting value from a property name that some supported Android devices cannot read.`,
		alternative: "choose a property Android can read",
	},
	"web-tile-connection-name": {
		lead: (subject) =>
			`${subject} groups tiles by a connection name Android cannot read.`,
		alternative: "choose a connection name Android can read",
	},
} as const satisfies Readonly<
	Record<RefusablePlatformFeatureId, PlatformBuilderCopy>
>;

const PLATFORM_REFUSAL_FALLBACK =
	"This isn't available where this app runs. You can change where it runs in App settings.";

/** The owner of a platform finding as the builder names it: a Search field,
 * a question, a form, or a module. */
const platformFindingSubject = (e: ValidationError): string | undefined =>
	e.details?.inputName !== undefined
		? `Search field ${q(e.details.inputName)}`
		: e.details?.columnHeader !== undefined
			? `Column ${q(e.details.columnHeader)}`
			: e.location.fieldId !== undefined
				? q(e.location.fieldId)
				: e.location.formName !== undefined
					? q(e.location.formName)
					: e.location.moduleName !== undefined
						? q(e.location.moduleName)
						: undefined;

/**
 * A platform refusal (`PLATFORM_FEATURE_UNAVAILABLE`, or the checker's
 * `platform-unavailable` on a record or form slot) in the builder's voice,
 * read from `details.feature` and `details.platform`. `subject` is the
 * caller's own name for a record or form-logic slot; a structural finding
 * names its owner. An unknown feature gives the generic line.
 */
export function platformBuilderSentence(
	e: ValidationError,
	subject?: string,
): string {
	const feature = REFUSABLE_PLATFORM_FEATURE_IDS.find(
		(id) => id === e.details?.feature,
	);
	const platform = PLATFORMS.find((id) => id === e.details?.platform);
	if (feature === undefined || platform === undefined)
		return PLATFORM_REFUSAL_FALLBACK;
	const copy: PlatformBuilderCopy = PLATFORM_BUILDER_COPY[feature];
	if ("sentence" in copy) return copy.sentence;
	const other = platform === "web-apps" ? "android" : "web-apps";
	const owner = subject ?? platformFindingSubject(e) ?? "This";
	return `${copy.lead(owner)} You can ${copy.alternative}, or set the app to run ${platformDeclarationPhrase([other])} in App settings.`;
}

/** A record slot's sentence for a comparison a device can't run between two
 * moments (`typeChecker.ts::checkInstantComparison`), for a read of places,
 * which no record slot declares, or for a list of values outside a slot
 * CommCare's server search alone reads, or undefined for any other finding. The
 * checker's code and reason reach a record finding as `checkCode` and
 * `checkReason`. */
const recordFindingCopy = (
	e: ValidationError,
	subject: string,
): string | undefined => {
	if (
		e.details?.checkCode === "arm-unavailable" &&
		e.details.checkReason === "platform-unavailable"
	)
		return platformBuilderSentence(e, subject);
	if (
		e.details?.checkCode === "arm-unavailable" &&
		e.details.checkReason === "places-unavailable"
	)
		return `${subject} reads places, which only a form's questions and its links can read. You can read them there instead.`;
	if (
		e.details?.checkCode === "arm-unavailable" &&
		e.details.checkReason === "value-list"
	)
		return `${subject} compares with a list of values, which only a search field's condition can do. You can use “is any of” here to match any of several fixed values.`;
	const sentence =
		e.details?.checkCode === undefined
			? undefined
			: RECORD_CHECK_SENTENCES[e.details.checkCode];
	if (sentence !== undefined) return `${subject} ${sentence}`;
	if (e.details?.checkCode !== "incompatible-values") return undefined;
	switch (e.details.checkReason ?? e.details.reason) {
		case "day-only-on-device": {
			const copy = dayOnlyCopy(e);
			return `${subject} ${copy.asks}. ${copy.kept}${copy.consequence} ${copy.next}`;
		}
		case "clock-lost":
			return `${subject} compares ${e.details?.clockSource === undefined ? "a value" : q(e.details.clockSource)}, which has kept only the day of a date and time, with a moment, so the two can't line up. You can compare the date and time from the question or value that first recorded it, or wrap both sides in date() to compare days.`;
		default:
			return undefined;
	}
};

/** The record setting a shared record finding sits in, named by the slot
 * code its rule gave it (`recordFindings.ts::sharedRecordFinding`). */
const recordSettingSubject = (e: ValidationError): string => {
	switch (e.details?.slotCode) {
		case "CASE_LIST_FILTER_TYPE_ERROR":
			return `The Cases available setting in ${q(modName(e))}`;
		case "CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR":
			return `A calculated value in ${q(modName(e))}`;
		case "CASE_LIST_SEARCH_INPUT_PREDICATE_TYPE_ERROR":
			return `The condition of search field ${q(det(e, "inputName", "in this module"))}`;
		case "FORM_DISPLAY_CONDITION_TYPE_ERROR":
			return `The display condition for ${q(formName(e))}`;
		case "MODULE_DISPLAY_CONDITION_TYPE_ERROR":
			return `The display condition for ${q(modName(e))}`;
		case undefined:
			return formulaSubject(e);
		default:
			return e.location.formName !== undefined
				? `A setting in ${q(formName(e))}`
				: e.location.moduleName !== undefined
					? `A setting in ${q(modName(e))}`
					: "This setting";
	}
};

/** Several kinds as one phrase, from a comma-joined list of types. */
const valuesPhrase = (types: string | undefined, first: string | undefined) =>
	valueKindsPhrase(types === undefined ? [first] : types.split(","));

// ── The code → builder table ───────────────────────────────────────

/** The field a misplaced section sits in, from `parentKind` / `parentId`. */
const sectionParentPhrase = (e: ValidationError): string => {
	const id = e.details?.parentId;
	if (id === undefined || id.trim().length === 0) return "another field";
	return `the ${det(e, "parentKind", "field")} ${q(id)}`;
};

/** "one field sits" / "3 fields sit", from `looseCount`. */
const looseFieldsPhrase = (e: ValidationError): string => {
	const count = det(e, "looseCount", "");
	if (count === "1") return "one field sits";
	return `${present(count, "some")} fields sit`;
};

/** The validator's sentence for a held model iteration the form no longer
 * fits (`validator/rules/field.ts::queryRepeatModelIterationMessage`), from
 * the labels its details carry. */
function queryRepeatModelIterationSentence(e: ValidationError): string {
	const repeat = q(det(e, "repeatLabel", fieldName(e)));
	const published = e.details?.published !== "false";
	const opening = `${repeat} takes its rows once, when the form opens${published ? ", as your published app does" : ""}`;
	const follow = published
		? "You can let its rows follow its query as the form is filled in, which moves where CommCare HQ keeps each row's record id"
		: "You can choose As answers change";
	switch (e.details?.reason) {
		case "nested": {
			const outer = q(det(e, "outerLabel", "the repeat around it"));
			return `${opening}, and inside ${outer} that would give its rows the wrong records. ${follow}, or keep it outside ${outer}.`;
		}
		case "query-reads-answers":
			return `${opening}, before the answer its query matches a record ID against is given, so it would find no records. ${follow}, or give that answer a starting value.`;
		case "row-condition":
			return `${opening}, and a row made while its condition hides an earlier one would take that row's record. ${follow}, or show every row.`;
		default: {
			const group = q(det(e, "groupLabel", "the group around it"));
			return `${opening}, while a starting value hides ${group} around it, so its rows would stay empty. ${follow}, or show ${group} when the form opens.`;
		}
	}
}

/** A menu listing another menu's forms, said from the names its finding
 *  carries (`validator/rules/menuFormSources.ts`). */
function menuFormSourceLine(e: ValidationError): string {
	const route = e.location.moduleName ? q(e.location.moduleName) : "this menu";
	const subject = route === "this menu" ? "This menu" : route;
	const owner = e.details?.owner ? q(e.details.owner) : "the menu it lists";
	const child = e.details?.child ? q(e.details.child) : "its submenu";
	const form = e.details?.form ? q(e.details.form) : "a form";
	switch (e.details?.reason) {
		case "parent-lists-forms":
			return `${subject} sits in a menu that lists another menu's forms. Move it to a menu that owns its forms.`;
		case "source-owns-no-forms":
			return `Choose a menu that owns its forms for ${route} to list.`;
		case "owns-forms":
			return `${subject} has forms of its own. Move them to another menu before it lists another menu's forms.`;
		case "case-settings":
			return `${subject} takes its case type and how many cases a worker picks from ${owner}. Change them in ${owner}.`;
		case "parent":
			return `${subject} needs the same parent as ${owner}, or the menu that lists that parent's forms.`;
		case "submenu-missing":
			return `${child === "its submenu" ? "A submenu" : child} appears in ${route} because ${owner} has it. Hide its forms in ${route}, or remove ${child} from ${owner}.`;
		case "exclusions":
			return `Choose forms to hide in ${route} from the forms ${owner} lists now.`;
		case "form-links":
			return `Each deep link in ${route} needs its own form from ${owner}.`;
		case "survey-form-links":
			return `CommCare HQ can't save ${route} while it holds deep links to single forms and ${owner} tracks no cases. You can give each form its deep link in ${owner} instead.`;
		case "stranded-submenu":
			return `Show a form in ${route} so workers can reach ${child} inside it.`;
		case "case-list-item":
			return `${subject} opens its case list when a worker picks a form, so it has no separate case list item. Remove that item.`;
		case "hidden-link-target":
			return `Show ${e.details?.target ? q(e.details.target) : "the linked form"} in ${route} so workers can follow the link after ${form}.`;
		case "empty-link-target":
			return `Show a form in ${route} so the link after ${form} has a menu to open.`;
		default:
			return `${subject} lists another menu's forms in a way that menu no longer matches. Check its source menu, its submenus and the forms it shows.`;
	}
}

/** Each cause `laterOwnerIneligibility` names, finishing "Changing the owner
 * after creation works only". */
const LATER_OWNER_CAUSE: Readonly<Record<string, string>> = {
	create: "on a new case this change creates. You can remove the owner change.",
	survey:
		"in a survey form. You can remove the owner change, or make this form a survey.",
	"only-change":
		"when making this case is the form's only case change. You can remove the owner change, or the form's other case changes.",
	repeat:
		"on a case the form makes once, outside a repeat. You can remove the owner change, or make the case outside the repeat.",
	"case-id":
		"on a case whose ID CommCare makes. You can remove the owner change, or the question or calculation that gives the case ID.",
	condition:
		"on a case the form always makes. You can remove the owner change, or the condition on making the case.",
	close:
		"on a case the form leaves open. You can remove the owner change, or the close.",
	"case-type":
		"on a case with one fixed case type. You can remove the owner change, or the chosen case type.",
	"owner-setting":
		"beside an initial owner the change always saves. You can remove the owner change, or the initial owner's condition and its only-when-changed setting.",
	link: "on a case with no links. You can remove the owner change, or the case's links.",
};

const USER_MESSAGE_BY_CODE: Record<
	UserFacingValidationCode,
	UserMessageBuilder
> &
	Partial<
		Record<Exclude<ValidationErrorCode, UserFacingValidationCode>, never>
	> = {
	// ── App-level ────────────────────────────────────────────────────
	// Reached in the builder only by trying to remove the app's last module, so
	// "add one" reads backwards — you'd add another BEFORE removing this one.
	NO_MODULES: () =>
		"An app needs at least one module, so you can't remove your last one. Add another first if you want to replace it.",
	EMPTY_APP_NAME: () => "Your app needs a name. Add one to get started.",
	APP_TEXT_UNREPRESENTABLE: (e) =>
		`${det(e, "label", "Some app text")} contains a character Nova can't preserve. You can remove ${det(e, "character", "that character")} or retype the affected text.`,
	XPATH_CARRIER_CONTEXT_UNAVAILABLE: () =>
		"An after-submit formula reads the form after it has closed. Save the value to a case property or read session data instead.",
	XPATH_FUNCTION_CONTEXT_UNAVAILABLE: (e) => {
		const question = q(det(e, "choiceFieldId", "that question"));
		switch (e.details?.reason) {
			case "platform-unavailable":
				return platformBuilderSentence(e, formulaSubject(e));
			case "window-width":
				return `${formulaSubject(e)} reads the window width, which CommCare sends only while a menu or a list loads, so a form can't rely on it. You can use it in a display condition or a case list instead.`;
			case "case-list-lookup-count-slot":
				return "You can read the companion lookup count in a form question, and the ordered lookup counts in a form, its opening values and links, or a case list lookup.";
			case "case-list-lookup-count-source":
				return "This form needs to open directly from one case list with a companion lookup before it can read the lookup count.";
			case "case-list-search-text-slot":
				return `${formulaSubject(e)} reads what the worker typed into a case list's search box, which only a form's questions and Connect settings can read. You can read it in one of the form's questions instead.`;
			case "detail-language":
				return "You can use the Details language value in a calculated case column. A column that uses translated pieces reads those pieces separately.";
			case "case-text":
				return `${formulaSubject(e)} uses translated text from a different calculated field. Choose one of this field’s own pieces of text.`;
			case "here":
				return e.details?.hereSurface === "record"
					? `${formulaSubject(e)} uses here(), which is where the worker is. Only a case list's calculated column can read that. You can show it in a calculated column instead.`
					: `${formulaSubject(e)} uses here(), which is where the worker is. A case list knows that and a form doesn't. You can add a location question and use its answer instead.`;
			case "choice-name-dynamic":
				return `${formulaSubject(e)} asks for the label of a choice of ${question}, whose choices come from a Project data table or from cases. You can read the label from where the choices come from instead.`;
			case "choice-name":
				return `${formulaSubject(e)} asks for the label of a choice of ${question}, which a form can't read here. You can use the answer itself instead.`;
			case "itext-reference":
				return e.details?.wordingKind === "choice"
					? `${formulaSubject(e)} reads the label of a choice of ${q(det(e, "wordingFieldId", "that question"))}, and a label of its choices shows an answer. CommCare would show a placeholder there instead of the answer. You can read the answer itself instead.`
					: `${formulaSubject(e)} reads the wording of ${q(det(e, "wordingFieldId", "that question"))}, which shows an answer. CommCare would show a placeholder there instead of the answer. You can read the answer itself instead.`;
			default:
				return "A function in a formula needs information that isn't available here. Use it where that information is available, or rewrite the formula.";
		}
	},
	PLATFORM_FEATURE_UNAVAILABLE: (e) => platformBuilderSentence(e),
	CONNECT_MODE_MISMATCH: (e) => {
		const role = e.details?.role;
		return role === "learn" || role === "deliver"
			? missingConnectRoleMessage(fieldName(e), role)
			: `${q(fieldName(e))} uses a Connect role this app doesn't have. You can turn on that role in App settings or remove the activity.`;
	},
	CONNECT_DUPLICATE_DELIVERY: (e) =>
		`One submission of ${q(formName(e))} can deliver ${q(fieldName(e))} twice to the same person or place${connectPlaces(e)}. You can ask for a different person or place ID in each row, as Delivery with a person or place ID does, or send each visit in a separate form.`,
	CONNECT_REPEATED_ASSESSMENT: (e) =>
		`One submission of ${q(formName(e))} can send two assessments${connectPlaces(e)}. You can use separate forms or show one assessment at a time.`,
	CONNECT_REPEATED_LEARNING_MODULE: (e) =>
		`One submission of ${q(formName(e))} can complete ${q(fieldName(e))} twice${connectPlaces(e)}. You can move the activity outside the repeated rows or use separate forms.`,
	BLUEPRINT_ENTITY_UUID_DUPLICATE: () =>
		"Two parts of this app share the same internal identity. Retry the change so Nova can keep them distinct.",
	BLUEPRINT_TOPOLOGY_INVALID: () =>
		"Part of this app is no longer attached where it belongs. Reload the app and try the change again.",
	MUTATION_IDENTITY_COLLISION: () =>
		"That change tried to reuse one part of the app as another. Retry the change so Nova can keep them distinct.",
	MUTATION_SEQUENCE_ANCHOR_INVALID: () =>
		"That change was placed next to something that has moved or disappeared. Reload the app and try again.",
	MUTATION_TARGET_INVALID: () =>
		"That change refers to something that has moved, changed type, or disappeared. Reload the app and try again.",
	// The gate uses the same repair for Undo and the rename dialog.
	MUTATION_CASE_PROPERTY_RENAME_INVALID: (e) =>
		e.details?.reason
			? e.message
			: "These case properties can’t be renamed together. You can review their names in Case data.",
	MUTATION_CASE_OPERATION_INCOMPLETE: () =>
		"That edit would leave a case change without something its action needs, so nothing was saved. Open the case change, check its action and target, and make the edit again.",
	MUTATION_FIELD_PATCH_OVERWRITES_EDIT: () =>
		"This edit would undo an earlier change to the question. You can save that change first, then edit the question again.",
	MUTATION_FIELD_PATCH_INVALID: () =>
		"That edit gives a question a value its kind can't hold, so nothing was saved. Open the question, check the value you changed, and make the edit again.",
	MUTATION_WIRE_CANONICALITY_INVALID: () =>
		"That change was not represented exactly enough to save safely. Retry it so Nova can preserve every value as authored.",
	CASE_PROPERTY_OPTION_VALUE_INVALID: (e) =>
		`A choice on the ${q(det(e, "caseType", "case type"))} property ${q(det(e, "property", "property"))} ${optionValueProblemPhrase(e)}. A choice's value is the answer the app saves, so it needs a nonempty value with no spaces that CommCare HQ can keep as text. ${q(det(e, "suggestedValue", "a_value_like_this"))} would work, with the wording kept in the label.`,
	CASE_PROPERTY_OPTION_VALUE_DUPLICATE: (e) =>
		`Two choices of the ${q(det(e, "caseType", "case type"))} property ${q(det(e, "property", "property"))} both store ${q(det(e, "optionValue", ""))}, so a saved value can't say which was chosen. ${q(det(e, "suggestedValue", "a_new_value"))} is free for the second.`,
	TRANSLATION_UNIT_UNKNOWN: () =>
		"A translation is attached to content that no longer exists. Open Languages and remove that orphaned translation.",
	TRANSLATION_VALUE_KIND_MISMATCH: () =>
		"A translation no longer matches the kind of content it belongs to. Open Languages and enter that translation again.",
	TRANSLATION_REQUIRED_CONTENT_BLANK: () =>
		"One translated name or heading is blank. Open Languages and add the text workers should see.",
	TRANSLATION_PROTECTED_CONTENT_CHANGED: () =>
		"A translation changed one of the linked values inside its text. Open Languages, restore each protected value, and translate only the surrounding words.",
	APP_STRING_VALUE_UNREPRESENTABLE: () =>
		"One app string holds text a device would show differently. Open Languages and remove a typed \\n or \\#, a ${ in the name of a menu, form, button or Search field, carriage returns, or spaces at the beginning or end.",

	// ── Worker information, roles, personas ──────────────────────────
	// The rule's own message already carries the specific reason (an illegal
	// character, a reserved word, a length cap), so these repeat the shape
	// rather than the detail and let the validator's sentence say the rest.
	USER_PROPERTY_SLUG_INVALID: (e) => {
		const slug = det(e, "slug", "");
		return slug
			? `CommCare won't accept ${q(slug)} as the name a piece of worker information is saved under. Pick a different one. Letters, numbers, and underscores work.`
			: "CommCare won't accept the name one piece of worker information is saved under. Pick a different one.";
	},
	USER_PROPERTY_SLUG_DUPLICATE: (e) => {
		const slug = det(e, "slug", "");
		return slug
			? `Two pieces of worker information both save under ${q(slug)}. CommCare treats names as the same whatever their capitalization, so give one of them a different name.`
			: "Two pieces of worker information save under the same name. Give one of them a different name.";
	},
	USER_PROPERTY_CHOICES_DUPLICATE: (e) => {
		const slug = det(e, "slug", "");
		return slug
			? `Worker information saved as ${q(slug)} lists the same accepted option more than once. Remove the repeated option so every accepted value appears once.`
			: "One piece of worker information lists the same accepted option more than once. Remove the repeated option so every accepted value appears once.";
	},
	USER_TYPE_NAME_DUPLICATE: (e) => {
		const name = det(e, "name", "");
		return name
			? `Two roles are both called ${q(name)}. Give each one a name of its own, so you can tell them apart when assigning one to a persona.`
			: "Two roles share a name. Give each one a name of its own.";
	},
	PERSONA_NAME_DUPLICATE: (e) => {
		const name = det(e, "name", "");
		return name
			? `Two personas are both called ${q(name)}. Give each one a name of its own, so you can tell which you're previewing as.`
			: "Two personas share a name. Give each one a name of its own.";
	},
	PERSONA_USER_TYPE_UNKNOWN: () =>
		"A persona is assigned to a role that no longer exists. Pick a role for them, or leave their role empty.",
	USER_DATA_UNKNOWN_PROPERTY: () =>
		"A role or persona carries a value for a piece of worker information that no longer exists. Remove the value, or add that information back.",
	USER_DATA_INVALID_CHOICE: () =>
		"A role or persona has a value that isn't one of the accepted options. Pick one from the list, or add it to the list first.",
	USER_PROPERTY_REFERENCE_UNKNOWN: () =>
		"A condition or calculation uses worker information that no longer exists. Choose current worker information or add it back first.",
	ORGANIZATION_LEVEL_CODE_DUPLICATE: () =>
		"Two organization levels use the same code. Give each level its own stable code.",
	ORGANIZATION_LEVEL_NAME_DUPLICATE: () =>
		"Two organization levels have the same name. Give each level a name of its own.",
	ORGANIZATION_LEVEL_PARENT_UNKNOWN: () =>
		"An organization level sits under a level that no longer exists. Choose a current parent or make it a top level.",
	ORGANIZATION_LEVEL_CYCLE: () =>
		"The organization levels loop back on themselves. Change a parent so every path reaches a top level.",
	ORGANIZATION_LEVEL_REFERENCE_UNKNOWN: () =>
		"An organization setting names a level that no longer exists. Choose a current level.",
	ORGANIZATION_LEVEL_CAP_NOT_BELOW: () =>
		"A depth limit points sideways or upward. Choose the same level or one below it.",
	ORGANIZATION_LEVEL_SCOPE_GAP: () =>
		"A limited address-book branch must include the worker's own level and every level down to its deepest choice.",
	ORGANIZATION_LEVEL_SCOPE_NOT_ANCESTOR: () =>
		"A shared address-book branch must start from a level above the workers. Choose one of its ancestors.",
	ORGANIZATION_REVERSE_OWNER_DESTINATION_LIMIT: () =>
		"One new source place would need too many automatic destination places beneath it. Reuse destination levels or use fixed place owners to keep that branch within the limit.",
	LOCATION_PROPERTY_SLUG_INVALID: () =>
		"CommCare won't accept the saved name for this place information. Use a letter or underscore first, then letters, numbers, underscores, or hyphens.",
	LOCATION_PROPERTY_SLUG_DUPLICATE: () =>
		"Two pieces of place information save under the same name. Give one of them a different name.",
	LOCATION_PROPERTY_LEVEL_UNKNOWN: () =>
		"Place information applies to a level that no longer exists. Choose current levels or let it apply everywhere.",
	LOCATION_PROPERTY_REQUIRED_CAPACITY: () =>
		"A place would require more information than Nova can store. Make some place information optional or narrow which levels it applies to.",
	PERSONA_LOCATION_PRIMARY_REPEATED: () =>
		"A persona has the same place more than once. Keep one main place and list each additional place once.",
	LOCATION_OWNER_EXPORT_NOT_ACTIVE: (e) =>
		`${q(formName(e))} assigns new cases to one particular place, and the exported rule names that place by Nova's own id, which CommCare HQ doesn't recognize, so the rule would match nobody. Assign to a place beneath the current case owner instead, or remove this owner rule.`,
	MENU_FORM_SOURCE_INVALID: menuFormSourceLine,
	CASE_LIST_ICON_ACTION_INVALID: (e) => {
		const reason = e.details?.reason;
		return listIconActionSentence(
			reason === "not-on-results" || reason === "grouped-body"
				? reason
				: "no-destination",
			e.details?.columnLabel,
			e.details?.caseType,
			e.details?.anotherForm === "yes",
		);
	},
	FORM_BEHAVIOR_TEXT_INVALID: (e) => {
		const issue = formBehaviorTextIssueFromDetails(e.details);
		return issue
			? formBehaviorTextSentence(issue)
			: `A form setting in ${q(formName(e))} names a question text that no longer works for it. Choose another text or remove the setting.`;
	},
	ANDROID_APP_ANSWER_INVALID: (error) =>
		det(error, "problem", "Review the Android app and its result questions."),
	ENTRY_POINT_INVALID: (e) => {
		switch (e.details?.reason) {
			case "duplicate-id":
				return "Two deep links use the same ID. Give one of them a different ID.";
			case "id-format": {
				const problem = e.details?.problem;
				const suggestedId = e.details?.suggestedId;
				return problem !== undefined &&
					suggestedId !== undefined &&
					ENTRY_POINT_ID_PROBLEMS.has(problem)
					? entryPointIdProblemSentence(
							problem as EntryPointIdProblem,
							suggestedId,
						)
					: "This deep link ID needs lowercase letters, numbers, underscores, or hyphens.";
			}
			case "display-conditions":
				return "Only a link to a form can skip display conditions. Keep display conditions enabled for this destination.";
			case "first-menu-shared-case":
				return firstMenuSharedCaseSentence(det(e, "aboveModuleName", ""));
			default:
				return "This change would leave a deep link without a usable destination. In Deep links, choose a compatible destination or remove that link first.";
		}
	},
	AUTOMATION_INVALID: () =>
		"This automation no longer fits the app. Open it and replace any case, form, place, or worker information that has changed.",

	// ── Module-level ─────────────────────────────────────────────────
	CASE_PARENT_SELECTION_INVALID: (e) =>
		`${q(modName(e))} needs a compatible parent list. Choose a menu that uses a different record type, or turn off parent selection.`,
	CASE_PARENT_SELECTION_CONFLICT: (e) =>
		`${q(modName(e))} would reuse a different parent selected in its containing menu. Choose that containing module as the parent selector, or move this module out of the submenu.`,
	CASE_RELATION_INVALID: (e) => {
		const link = det(e, "identifier", "related case");
		return e.details?.reason === "duplicate"
			? `The ${q(link)} link appears twice with the same case type and relationship. You can keep one copy.`
			: `The ${q(link)} link needs a case type in this app. You can choose a related case type or remove the link.`;
	},
	NO_CASE_TYPE: (e) =>
		`${q(modName(e))} has forms that work with cases, but you haven't picked a case type for it yet. Choose the kind of case it manages, like "patient" or "household".`,
	CASE_LIST_MENU_ITEM_NO_CASE_TYPE: (e) =>
		`${q(modName(e))} shows a case list entry, but you haven't picked which case type to list. You can pick one, or turn the entry off.`,
	// Fires for a formless module — a plain survey menu (no case type) as well as
	// a case module. In the builder it's reached by removing a survey module's
	// last form or clearing a viewer's case type, so it must not assume a case
	// type and must read sensibly for a delete (not just "add a form").
	NO_FORMS_OR_CASE_LIST: (e) =>
		`${q(modName(e))} needs at least one form. Add a form, or, if you're removing its last one, delete the whole module instead.`,
	NESTED_MENU_NEW_CASE_TAKES_ROOT_CASE: (e) => {
		const caseType = q(det(e, "caseType", ""));
		const root = q(det(e, "rootModuleName", ""));
		return `${q(formName(e))} creates a new ${caseType} case, and ${q(modName(e))} sits under ${root}, whose first form opens a chosen ${caseType} case. CommCare HQ would give the new case that chosen case's place, so the form couldn't open. Move ${q(formName(e))} to a menu outside ${root}, or start ${root} with a form that doesn't open a chosen ${caseType} case.`;
	},
	NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN: (e) => {
		const root = q(det(e, "rootModuleName", "the menu above"));
		const caseType = q(det(e, "caseType", ""));
		const several = det(e, "several", "") === "true";
		const because = det(e, "because", "");
		const clear = det(e, "clear", "");
		const shownAbove = det(e, "shownAbove", "") === "true";
		const where = shownAbove ? `one of its forms in ${root}` : q(modName(e));
		const remedies = new Intl.ListFormat("en", { type: "disjunction" }).format([
			...(clear === "" ? [] : [clear]),
			`start ${root} with a form that opens without a chosen case`,
			`stop grouping the cases in ${root}`,
			`move ${q(modName(e))} out from under ${root}`,
		]);
		return `${shownAbove ? `The forms of ${q(modName(e))}` : q(modName(e))} can't open under ${root}. The case list in ${root} groups its cases and its first form opens ${several ? `chosen ${caseType} cases` : `a chosen ${caseType} case`}, so ${q(modName(e))} needs ${several ? "those cases'" : "that case's"} group, but ${because === "" ? `no menu on the way there asks for ${several ? "them" : "it"} first` : `${root} shows its forms before any case is chosen, because ${because}`}. Workers would see an error as they choose ${where}. You can ${remedies}.`;
	},
	INVALID_CASE_TYPE_FORMAT: (e) =>
		`${q(modName(e))}'s case type ${q(det(e, "caseType", ""))} holds a character a case type can't. Letters, numbers, underscores and hyphens all work.`,
	CASE_TYPE_TOO_LONG: (e) =>
		`${q(modName(e))}'s case type name is too long. Try a shorter one.`,
	MISSING_CASE_LIST_COLUMNS: (e) =>
		`${q(modName(e))} needs at least one result field so people can tell cases apart. Add a name or another identifying field; if you're replacing the last one, add its replacement first.`,
	MODULE_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: (e) =>
		`${q(modName(e))} is shown before a case is chosen, so its display condition can't use case information. Use current-user information or a fixed value.`,
	MENU_BADGE_EXPRESSION: (e) =>
		recordFindingCopy(
			e,
			`The badge for ${q(e.scope === "form" ? formName(e) : modName(e))}`,
		) ??
		`The badge for ${q(e.scope === "form" ? formName(e) : modName(e))} can't show this value on the worker's menu. Open it and choose a value the menu can read.`,
	MODULE_DISPLAY_CONDITION_TYPE_ERROR: (e) =>
		recordFindingCopy(e, `The display condition for ${q(modName(e))}`) ??
		`The display condition for ${q(modName(e))} compares values that don't go together. Open it and adjust the comparison.`,
	FORM_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: (e) => {
		const lead = `The display condition for ${q(formName(e))} uses case information that isn't available there.`;
		const blockingMenu = q(det(e, "blockingModuleName", ""));
		switch (e.details?.reason) {
			case "first-menu":
				return `${lead} Its forms show on the app's first menu, where a worker chooses a form before any case.`;
			case "opens-without-a-case":
				return `${lead} Its forms show with ${blockingMenu}'s on one screen, and ${q(det(e, "blockingFormName", ""))} there opens without a case, so a worker chooses a form before any case.`;
			case "chooses-another-case":
				return `${lead} Its forms show with ${blockingMenu}'s on one screen, and those forms choose a different case first, so a worker chooses a form before any case.`;
			case "form-chooses-apart":
				return `${lead} ${q(det(e, "blockingFormName", ""))} on that screen chooses its case apart from the forms beside it, so a worker chooses a form before any case.`;
			case "case-list-entry-apart":
				return `${lead} ${blockingMenu}'s case list entry on that screen chooses its case apart from the forms beside it, so a worker chooses a form before any case.`;
			default:
				return `${lead} Use information from the selected case only when this module chooses a case first, or use current-user information.`;
		}
	},
	FORM_DISPLAY_CONDITION_TYPE_ERROR: (e) =>
		recordFindingCopy(e, `The display condition for ${q(formName(e))}`) ??
		`The display condition for ${q(formName(e))} compares values that don't go together. Open it and adjust the comparison.`,
	DISPLAY_CONDITION_SEARCH_INPUT_UNAVAILABLE: () =>
		"A display condition reads a search answer before anyone has searched. Remove that reference and use current-user information or a fixed value.",
	DISPLAY_CONDITION_NOT_ON_DEVICE: (e) => {
		const subject = e.scope === "module" ? q(modName(e)) : q(formName(e));
		if (e.details?.reason === "datetime-base") {
			return `The display condition for ${subject} starts a calculation from a date and time, but the time would be lost here. Use a whole date or choose another calculation.`;
		}
		if (e.details?.reason === "calendar-interval") {
			return `The display condition for ${subject} uses a month or year calculation that isn't available here. Use seconds, minutes, hours, days, or weeks.`;
		}
		return `The display condition for ${subject} uses an option that can't run in the app. Open it and choose a simpler comparison or calculation.`;
	},
	DISPLAY_CONDITION_USE_HIDDEN_FROM_MENU: (e) => {
		const subject = e.scope === "module" ? modName(e) : formName(e);
		return `${q(det(e, "name", subject))} has a display condition that starts with "never". To keep it off the menu, turn off "Show on the menu" and keep the rest of the condition.`;
	},
	FORMS_IN_MENU_ABOVE_NOT_A_DESTINATION: (e) => {
		switch (e.details?.arm) {
			case "link": {
				const target = q(det(e, "targetModuleName", "this module"));
				return `${target} shows its forms in the menu above, so it has no screen of its own for the link from ${q(formName(e))} to open. You can point the link at one of its forms, or give ${target} its own screen again.`;
			}
			case "case-list-entry-point":
				return `${q(modName(e))} shows its forms in the menu above, so its case list entry point would open ${det(e, "above", "the menu above")} and never the list. You can remove that entry point, or give ${q(modName(e))} its own screen again.`;
			default:
				return `${q(modName(e))} shows its forms in the menu above, so it has no screen of its own for its entry point to open. You can give one of its forms an entry point, or give ${q(modName(e))} its own screen again.`;
		}
	},
	FORMS_IN_MENU_ABOVE_WITH_SEARCH: (e) =>
		`${q(modName(e))} shows its forms in the menu above and has its forms read the search, and CommCare HQ can't build a menu that does both. You can turn off Forms read the search, or give ${q(modName(e))} its own screen again.`,
	HIDDEN_MENU_NOT_A_DESTINATION: (e) => {
		const arm = e.details?.arm;
		const module =
			arm === "link" ? det(e, "targetModuleName", "this module") : modName(e);
		const what =
			arm === "link"
				? `the link from ${q(formName(e))}`
				: arm === "case-list-entry-point"
					? "its case list entry point"
					: "its entry point";
		return `${q(module)} is off the menu, so ${what} would open a menu with nothing in it on Android and the app's first screen in Web Apps. Point it at a form inside the module, or show the module on the menu again.`;
	},

	// ── Case-list config ─────────────────────────────────────────────
	CASE_LIST_COLUMN_UNKNOWN_FIELD: (e) =>
		`One item in ${q(modName(e))} shows ${q(det(e, "field", "case information"))}, but that information isn't saved on this case type. Choose information that exists.`,
	CASE_LIST_COLUMN_RELATION_INVALID: (e) => columnRelationSentence(e),
	CASE_LIST_COLUMN_KIND_PROPERTY_TYPE_MISMATCH: (e) =>
		`An item in ${q(modName(e))} shows ${q(det(e, "field", "case information"))}, but its display style can't format ${det(e, "resolvedType", "this kind of")} information. Choose matching information or change the display style. Plain text always works.`,
	CASE_LIST_CALCULATED_COLUMN_TYPE_ERROR: (e) =>
		recordFindingCopy(e, `A calculated value in ${q(modName(e))}`) ??
		`A calculated value in ${q(modName(e))} has a calculation that doesn't quite add up. Open it and fix the calculation.`,
	CASE_DETAIL_TAB_MOVE_NEEDS_GROUP: (e) => {
		const label = e.details?.hiddenLink
			? q(e.details.hiddenLink)
			: "this field";
		if (e.details?.choice === "tile") return e.message;
		if (e.details?.choice === "field")
			return e.details.hiddenLink === undefined
				? "Hiding this field would change which case it reads. You can place another field above it on the same tab in Edit tabs."
				: `This would change which case supplies ${label}. You can add it back in Details first.`;
		if (e.details?.choice === "saved")
			return `Moving ${label} would remove saved choice labels from Details. You can add it back in Details first.`;
		if (e.details?.choice === "choice")
			return e.details.hiddenLink === undefined
				? "Hiding this choice would change which case supplies its labels. You can place another field above it on the same tab in Edit tabs."
				: `This would change the choice labels for ${label}. You can add it back in Details first.`;
		return e.details?.hiddenLink === undefined
			? "This move would change which tab shows a field. Open Edit tabs to choose where it belongs."
			: `This change would make a hidden link${e.details.hiddenLink ? ` ${q(e.details.hiddenLink)}` : ""} start from a different case. You can add it back in Details first.`;
	},
	CASE_DETAIL_TAB_ROWS_INVALID: (e) =>
		(det(e, "reason", "") === "child-type-not-added"
			? `The ${q(String(e.details?.tabTitle ?? "this tab"))} tab reads ${q(String(e.details?.caseType ?? ""))} child cases, which no form adds to this menu's cases, so CommCare HQ would drop that type when the app is saved there. You can add a form that adds one, or choose another child type in Edit tabs.`
			: undefined) ??
		recordFindingCopy(
			e,
			`The records on ${q(String(e.details?.tabTitle ?? "this tab"))}`,
		) ??
		`The records on ${q(String(e.details?.tabTitle ?? "a Details tab"))} in ${q(modName(e))} can't be shown here. You can choose them again in Details.`,
	CASE_DETAIL_TABS_INVALID: (e) =>
		det(e, "reason", "") === "order-fields"
			? `The ${q(String(e.details?.tabTitle ?? "this tab"))} tab orders its rows by a field it can't use. You can open Edit tabs and choose its ordering fields again.`
			: `The Details tabs of ${q(modName(e))} no longer match the fields shown in Details. You can open Edit tabs and save the tabs again.`,
	CASE_LIST_DEVICE_LOOKUP_INVALID: (e) => {
		switch (e.details?.reason) {
			case "layout":
				return "Case lookup with an Android app needs a case list with rows or a custom tile. You can set up the lookup on one of those lists or turn it off here.";
			case "confidence-rows":
				return "Match confidence can only show in a case list with rows. You can change the layout or turn off Show match confidence.";
			case "configuration":
				return "The Android lookup needs an action, a lookup name, and a name for each value sent and each response. You can check these in Edit lookup.";
			case "confidence-property":
				return "The Android lookup can match by a text property when the list shows one record type. You can choose an available text property or match by Record ID.";
			case "extra-formula":
				return "The Android lookup sends its values before a worker chooses a case. You can edit the calculation to use information available then.";
			case "confidence-formula":
				return "The Android lookup needs a calculation that can supply a key for each case. You can open Edit lookup to check which values it uses.";
			case "session-unloaded":
				return "Android can't open this list with a tile layout, because a value the lookup sends reads the worker's details and nothing else on the list loads them. You can send a value that doesn't read the worker, show the worker's details in a tile cell, or run this app on Web Apps only.";
			default:
				return "The Android lookup settings need attention. You can open Edit lookup to review them.";
		}
	},
	CASE_LIST_LOAD_BEHAVIOR_INVALID: (e) => {
		const subject =
			e.details?.columnLabel !== undefined
				? q(e.details.columnLabel)
				: "A column";
		return det(e, "reason", "") === "column"
			? `${subject} chooses how a phone loads it, which only a calculated value or a link can. You can clear its loading choice.`
			: `${subject} chooses how a phone loads it, and the case list's faster loading is off. You can turn on faster loading for the case list, or clear the column's loading choice.`;
	},
	CASE_DETAIL_TAB_CONDITION_INVALID: (e) =>
		recordFindingCopy(
			e,
			`The display condition for ${q(String(e.details?.tabTitle ?? "this tab"))}`,
		) ??
		`The display condition for ${q(String(e.details?.tabTitle ?? "this tab"))} can't be used here. You can edit it in Details.`,
	CASE_LIST_FILTER_TYPE_ERROR: (e) =>
		det(e, "checkReason", "") === "host-text-filter"
			? `The Cases available setting in ${q(modName(e))} compares a host record's property. You can use one host text comparison on a top-level device list, or change the condition to read the listed record.`
			: (recordFindingCopy(
					e,
					`The Cases available setting in ${q(modName(e))}`,
				) ??
				`The Cases available setting in ${q(modName(e))} compares values that don't go together. Open the condition and adjust the comparison.`),
	CASE_LIST_MAPPING_CONDITION: (e) =>
		recordFindingCopy(e, `A display rule in ${q(modName(e))}`) ??
		`Open the display rule in ${q(modName(e))} and choose a condition that applies to this case.`,
	CASE_LIST_CALCULATED_SORT_TYPE_ERROR: (e) => {
		if (e.details?.shape === "default-blanks")
			return `I couldn't save this change to Default order in ${q(modName(e))}. You can choose the direction again, then check where blank values go.`;
		return (
			recordFindingCopy(
				e,
				`A calculation in the default order for ${q(modName(e))}`,
			) ??
			`The default order for ${q(modName(e))} needs a calculation that gives one value for each case.`
		);
	},
	CASE_LIST_DISTANCE_NEEDS_LOCATION: (e) =>
		det(e, "shape", "") === "translated-labels"
			? `${q(det(e, "columnLabel", "An item"))} in ${q(modName(e))}'s Default order compares by distance, but it shows translated labels rather than a location. You can choose another comparison, or order by an item that holds a location.`
			: `${q(det(e, "columnLabel", "An item"))} in ${q(modName(e))}'s Default order compares by distance, but it holds ${distanceValueNoun(det(e, "valueType", ""))} rather than a location. You can choose another comparison, or order by an item that holds a location.`,
	CASE_LIST_DUPLICATE_SORT_PRIORITY: (e) =>
		`Two items in ${q(modName(e))}'s Default order use the same position. Move one of them or remove it from the order.`,
	CASE_LIST_SORT_PROPERTY_AMBIGUOUS: (e) =>
		det(e, "shape", "") === "first-column-differs"
			? `In ${q(modName(e))}, CommCare gives this order rule to the first column with the same value, which is ${q(det(e, "firstLabel", "another column"))}, and that column orders differently. You can put the order rule on that column, or move this column ahead of it.`
			: `${q(modName(e))} already orders by the same value on ${q(det(e, "otherLabel", "another column"))}. CommCare keeps one order rule for each value, so the list needs only that one.`,
	CASE_TILE_HIDDEN_CALCULATED_SORT: (e) => {
		if (det(e, "shape", "") === "case_id") {
			const recordId = standardCasePropertyDisplayLabel("case_id");
			return `${q(modName(e))}'s tile list can't order by ${recordId} unless ${recordId} is on the tile. You can show it in Results and place it on the tile.`;
		}
		return `${q(modName(e))}'s tile list can't order by a calculation that isn't on the tile. You can place that column on the tile, or order by a case property.`;
	},
	CASE_LIST_SORT_LABEL_NOT_SHOWN: (e) =>
		det(e, "reason", "") === "blank"
			? `A name in Sort by in ${q(modName(e))} holds only spaces, so CommCare HQ lists that column under no name. You can type a name, or remove it.`
			: det(e, "reason", "") === "lands-on-shown"
				? `A column hidden from Results in ${q(modName(e))} has a name in Sort by, but its sort rule lands on ${q(det(e, "landingColumnLabel", "an earlier column"))}, which shows on Results, so workers never see that name. You can remove the name, or hide that column on Results.`
				: `${q(det(e, "columnLabel", "A column"))} in ${q(modName(e))} shows on Results, so workers already find it under its header in Sort by. You can remove its name in Sort by, or hide the column on Results.`,
	CASE_MAP_SOURCE_INVALID: (e) => {
		const item = q(det(e, "columnLabel", "A map item"));
		const where = q(modName(e));
		switch (det(e, "reason", "")) {
			case "several-locations":
				return `${item} is a second map location on one screen of ${where}, which can use one. You can keep one location or move the other to a separate screen.`;
			case "layer-off-results":
				return `${item} in ${where} is a map layer outside Results. You can keep the layer on Results and show its saved value as a separate item in Details.`;
			case "layer-without-location":
				return `${item} in ${where} is a map layer, and Results has no map location for it. You can add a location or remove the layer.`;
			case "several-layers":
				return `${item} in ${where} is a second map layer of its kind, and a map can use one of each. You can choose which layer to keep.`;
			case "color-without-boundary":
				return `${item} in ${where} colors a boundary the map doesn't have. You can add a boundary or remove its color.`;
			case "colors-without-points":
				return `${item} in ${where} colors points the map doesn't have. You can add points or remove their colors.`;
			default:
				return `The map in ${where} needs its locations and layers set up together. Open the map items in Results and check each one.`;
		}
	},
	CASE_LIST_COLUMN_NOT_ON_LIST_INVALID: (e) =>
		det(e, "reason", "") === "sorted"
			? "This isn't on the list, so the list can't sort by it. You can turn on List search matches this to sort by it."
			: `One item in ${q(modName(e))} is set to show on Results and to stay off the list, and it can't be both. You can hide it from Results and try again.`,
	CASE_LIST_ID_MAPPING_KEY_CHARACTERS: (e) =>
		`${q(modName(e))} has a value label for ${q(det(e, "value", "a saved value"))}, and a saved value there can't hold &, <, >, " or '. You can change the value or remove its label.`,
	CASE_LIST_DATE_PATTERN_APOSTROPHE: (e) =>
		`A date style in ${q(modName(e))} holds a straight apostrophe ('), and CommCare HQ's date column has no way to store one. You can use a curved one (’).`,
	// Each refusal states its own reason, in Nova's words, beside the finding.
	CASE_DETAIL_TILE_LAYOUT_INVALID: (e) =>
		e.details?.reason ??
		`A field on the Details tile of ${q(modName(e))} doesn't fit its layout. You can move or resize it in Details.`,
	CASE_FORM_CONTEXT_INVALID: (e) =>
		e.details?.reason ??
		`The case shown above the forms of ${q(modName(e))} can't be shown that way. You can choose what to show again in its case list settings.`,
	CASE_LIST_TILE_CELL_OUT_OF_GRID: (e) =>
		e.details?.rows
			? `An item on ${q(modName(e))}'s tile runs off the edge of the layout. The tile has ${e.details.rows} rows, one for each field it shows and at least six. You can move it back inside, or make it narrower or shorter.`
			: `An item on ${q(modName(e))}'s tile runs off the edge of the layout. You can move it back inside, or make it narrower or shorter.`,
	CASE_LIST_TILE_CELLS_OVERLAP: (e) =>
		`Two items on ${q(modName(e))}'s tile sit on top of each other. Move or resize one of them so they don't share the same space.`,
	CASE_LIST_NAMED_TILE_SLOT_INVALID: (e) =>
		`A position on ${q(modName(e))}'s tile needs its own field shown in Results. Choose one for it, or turn the named tile off.`,
	CASE_LIST_TILE_COLUMN_NOT_PLACED: (e) =>
		`An item shown in ${q(modName(e))} has no place on the tile yet. Put it on the layout, or hide it from the case list.`,
	MULTI_SELECT_SEARCH_ON_CLEAR: (e) =>
		`${q(modName(e))} can choose matching cases automatically once Search on clear is off.`,
	MULTI_SELECT_NO_BATCH_CONSUMER: (e) =>
		`${q(modName(e))} is set to Several cases, but it has no follow-up or close form that can use the complete selection and no compatible child workflow can receive it. Add one of those forms, carry the same case selection into a child that has one, or switch Selection to One case.`,
	CASE_LIST_IMAGE_MAP_DUPLICATE_VALUE: (e) =>
		`An image display in ${q(modName(e))} uses ${q(det(e, "value", "the same value"))} twice, so only the first image appears. Change or remove one of the rules.`,
	CASE_LIST_MULTI_SELECT_INPUT_NEEDS_DIRECT_MATCH: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} lets people choose several values. ${det(e, "reason", "Choose a matching rule that reads every selected value.")}`,
	CASE_LIST_HIDDEN_SEARCH_FIELD_REFUSED: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} is hidden in Web Apps. ${det(e, "reason", "A field Web Apps hides can't carry anything a worker there would need to see.")}`,
	CASE_LIST_SEARCH_CHECK_MESSAGE_REFUSED: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} needs a different message. ${det(e, "reason", "Give its check a message.")}`,
	CASE_LIST_SEARCH_TITLE_BLANK_BESIDE_FIRST: (e) =>
		`The search screen has no title in ${det(e, "languages", "some languages")}, which would show the first language's title there instead. ${det(e, "reason", "Give the title text there, or leave it blank in the first language too.")}`,
	CASE_LIST_SEARCH_ADDRESS_FIELD: (e) => {
		switch (e.details?.reason) {
			case "saved-default":
				return "This address field keeps a value saved in CommCare HQ. You can keep it on a Search screen workers fill in, with no connected fields.";
			case "receiver-type":
				return "An address can fill a text or choice field. You can link one of those fields or clear the link.";
			case "source-link":
				return "This link needs an address field from the same Search screen. You can choose one there or clear the link.";
			default:
				return "The address settings need attention. You can open the Search screen to review them.";
		}
	},
	CASE_LIST_SEARCH_FOR_BLANK_NEEDS_OWN_PROPERTY: (e) => {
		const field = q(det(e, "inputName", "in this module"));
		const reason = det(
			e,
			"reason",
			"Searching for blank needs a field that searches its own property directly.",
		);
		const picker = e.details?.blankPicker;
		if (picker !== undefined)
			return `The search field ${field} can't search for blank. In Web Apps, the blank checkbox of the address field ${q(picker)} ticks this hidden field once its choices refresh. ${reason} You can turn off searching for blank on this field, or turn off the address field's blank checkbox.`;
		if (e.details?.ownerFilter === "true")
			return `The search field ${field} can't search for blank. ${reason} You can turn off searching for blank on this field.`;
		return `The search field ${field} can't search for blank. ${reason} Turn off searching for blank, or change how the field searches.`;
	},
	CASE_LIST_SEARCH_INPUT_PREDICATE_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The condition of search field ${q(det(e, "inputName", "in this module"))}`,
		) ??
		`The search field ${q(det(e, "inputName", "in this module"))} has a condition that compares values that don't go together. Open it and adjust the comparison.`,
	CASE_LIST_SEARCH_INPUT_UNKNOWN_PROPERTY: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} looks for ${q(det(e, "property", "case information"))}, but that information isn't saved on this case type. Choose information that exists.`,
	CASE_LIST_SEARCH_INPUT_DEVICE_ONLY_PROPERTY: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} looks for the case's location ID, which CommCare's server search doesn't hold. A property of your own can hold the same value for searching.`,
	CASE_LIST_SEARCH_INPUT_MODE_PROPERTY_TYPE_MISMATCH: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} uses a matching option that doesn't fit the information it searches. Choose another matching option or different information.`,
	CASE_LIST_SEARCH_INPUT_TYPE_PROPERTY_TYPE_MISMATCH: (e) =>
		det(e, "projectSpaceCanMatch", "") === "true"
			? `The search field ${q(det(e, "inputName", "in this module"))} doesn't match the information it searches. For example, a date picker can't search text. Use project space matching so the project space matches the answer its own way, or change the field type or the information it searches.`
			: `The search field ${q(det(e, "inputName", "in this module"))} doesn't match the information it searches. For example, a date picker can't search text. Change the field type or choose different information.`,
	CASE_LIST_SEARCH_INPUT_DEFAULT_TYPE_ERROR: (e) =>
		det(e, "reason", "") === "date-range-default-unsupported"
			? `The search field ${q(det(e, "inputName", "in this module"))} has an old one-date starting value, but a date range needs both dates. Remove the starting value.`
			: `The starting value for search field ${q(det(e, "inputName", "in this module"))} doesn't match its field type. Change the starting value or clear it.`,
	CASE_LIST_SEARCH_INPUT_DEFAULT_CASE_DATA_UNAVAILABLE: (e) =>
		`The starting value for search field ${q(det(e, "inputName", "in this module"))} tries to read a case before one has been selected, so it always comes back empty. Use a fixed value, today's date, or current-user information, or clear it.`,
	CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The required condition for search field ${q(det(e, "inputName", "in this module"))}`,
		) ??
		`The required condition for search field ${q(det(e, "inputName", "in this module"))} compares values that don't go together. Open it and adjust the comparison.`,
	CASE_LIST_SEARCH_INPUT_REQUIRED_CONDITION_CASE_DATA_UNAVAILABLE: (e) =>
		`The required condition for search field ${q(det(e, "inputName", "in this module"))} tries to read a case before one has been selected, so it can never hold. Compare other search answers, fixed values, or current-user information instead.`,
	CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The check on search field ${q(det(e, "inputName", "in this module"))}`,
		) ??
		`The check on search field ${q(det(e, "inputName", "in this module"))} compares values that don't go together. Open it and adjust the comparison.`,
	CASE_LIST_SEARCH_INPUT_VALIDATION_RULE_CASE_DATA_UNAVAILABLE: (e) =>
		`The check on search field ${q(det(e, "inputName", "in this module"))} tries to read a case before one has been selected, so it can never pass. Compare other search answers, fixed values, or current-user information instead.`,
	CASE_LIST_SEARCH_INPUT_HIDDEN_VALUE_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The hidden search value ${q(det(e, "inputName", "in this module"))}`,
		) ??
		`The hidden search value ${q(det(e, "inputName", "in this module"))} is built from values that don't go together. Open it and adjust the calculation.`,
	CASE_LIST_SEARCH_INPUT_HIDDEN_VALUE_CASE_DATA_UNAVAILABLE: (e) =>
		`The hidden search value ${q(det(e, "inputName", "in this module"))} tries to read a case before one has been selected, so it always comes back empty. Use the current time, today's date, a fixed value, or current-user information.`,
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE: (e) =>
		`The row rule for search field ${q(det(e, "inputName", "in this module"))} reads something the Search screen can't see yet. Use columns from the data table, fixed values, or current-user information.`,
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The row rule for search field ${q(det(e, "inputName", "in this module"))}`,
		) ??
		`The row rule for search field ${q(det(e, "inputName", "in this module"))} compares values that don't go together. Open it and adjust the comparison.`,
	CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_NOT_ON_DEVICE: (e) =>
		`The row rule for search field ${q(det(e, "inputName", "in this module"))} uses a date calculation the device can't run. Use a whole date with seconds, minutes, hours, days, or weeks.`,
	CASE_LIST_DUPLICATE_SEARCH_INPUT_NAME: (e) =>
		`Two search fields in ${q(modName(e))} use the same name for conditions, ${q(det(e, "inputName", ""))}. Rename one under More settings.`,
	PROJECT_SEARCH_REQUEST: (e) => {
		const name = q(det(e, "name", "this search field"));
		switch (det(e, "reason", "")) {
			case "missing-search":
				return "Choose a search that belongs to this app.";
			case "empty-request":
				return "Add a search field or a named value for the project space to use.";
			case "reserved-default":
				return `${name} controls the search request. Choose a parameter name supplied by the project space.`;
			case "unbound-field":
				return `Choose how the project space uses ${name} before connecting this search.`;
			case "shared-name":
				return `The field ${name} shares its name with a starting parameter. Give the field its own name.`;
			case "reserved-field":
				return `${name} controls the search request. Give the search field a different name.`;
			case "single-answer":
				return `${name} takes one answer. Choose a single-answer field.`;
			case "one-source":
				return `The project space accepts one value for ${name}. Choose one place to supply it.`;
			case "missing-source":
				return "Choose the search supplied by the project space before adding its parameters.";
			default:
				return "Review the Search settings and choose the fields or values the project space should use.";
		}
	},
	CASE_LIST_SEARCH_INPUT_NAME_IS_DEFAULT_FILTER: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} in ${q(modName(e))} has the name CommCare gives its own search filters, so it would never search a case. Rename it under More settings.`,
	CASE_LIST_SEARCH_INPUT_NAME_RESERVED: (e) =>
		`The search field ${q(det(e, "inputName", "in this module"))} in ${q(modName(e))} has a name CommCare reads as a search setting, so it would never search a case. Rename it under More settings.`,
	CASE_LIST_BARE_SEARCH_INPUT_REF: (e) => {
		const input = q(det(e, "inputName", "the search box"));
		return det(e, "mode", "") === "forbids-input-ref"
			? `A setting in ${q(modName(e))} reads ${input} before anyone searches, so it always comes back empty. Remove that reference.`
			: `The Cases available setting in ${q(modName(e))} checks ${input} before anyone's typed in it, so it also matches empty values. Have the condition apply only after ${input} has an answer.`;
	},
	CASE_LIST_SIMPLE_INPUT_VIA_INCOMPATIBLE_MODE: (e) => {
		const input = q(det(e, "inputName", "in this module"));
		switch (det(e, "reason", "")) {
			case "range-needs-date-range-widget":
				return `The search field ${input} uses “Between dates” with a one-date field. Change its field type to Date range.`;
			case "date-range-needs-range-mode":
				return `The search field ${input} collects a date range but uses a one-value match. Change it to “Between dates” or choose a one-date field.`;
			default:
				return `The search field ${input} uses a matching option that doesn't work with this setup. Choose “Exact value,” or use a custom condition.`;
		}
	},
	CASE_LIST_MATCH_MODE_NOT_ON_DEVICE: (e) => {
		const subject = moduleWireSlotSubject(e);
		const repair =
			e.details?.surface === "filter"
				? "Use “Begins with” here instead, or move the matching rule into a custom search condition."
				: "Use “Begins with,” or choose another matching option.";
		return `${subject} uses a matching option that isn't available here. ${repair}`;
	},
	CASE_LIST_DATE_ADD_NOT_ON_DEVICE: (e) => {
		const subject = moduleWireSlotSubject(e);
		switch (e.details?.reason) {
			case "datetime-base":
				return `${subject} uses a date and time in a calculation that only supports whole dates here, so the time would be lost. Use a date without a time or rewrite the calculation.`;
			default:
				return `${subject} adds ${det(e, "interval", "a calendar interval")}, but month and year calculations aren't available here. Use seconds, minutes, hours, days, or weeks. To use months or years, put the comparison directly in a search condition.`;
		}
	},
	CASE_LIST_EXPRESSION_NOT_ON_DEVICE: (e) => {
		const subject = moduleWireSlotSubject(e);
		switch (e.details?.reason) {
			case "multi-valued-relation-read":
				return `${subject} can read several ${q(det(e, "property", "values"))} values from related cases, but it needs one value. Use “Count related cases” or move the check into a related-case condition.`;
			case "mixed-property-scopes":
				return `${subject} compares information from different cases inside one condition. Finish one condition for each case, then combine those conditions with All, Any, or Not.`;
			case "unrebasable-relation-scope":
				return `${subject} puts a related-case condition or count inside another related-case calculation. Move that condition outside the calculation so each relationship has a clear case to check.`;
			case "nested-multi-case-count":
				return `${subject} counts child cases from inside another child-case condition. Move the count to its own condition, then combine the finished conditions.`;
			case "invalid-geopoint-center":
				return `${subject} uses ${q(det(e, "value", "this value"))} as a location, but it needs a valid latitude and longitude, such as ${q("42.3601, -71.0589")}.`;
			default:
				return `${subject} turns saved list text into several values, but this setting can only use one. Replace it with a single-value calculation.`;
		}
	},
	CASE_LIST_MATCH_MODE_TOKENIZES_WHITESPACE: (e) =>
		`A search in ${q(modName(e))} checks each word in a value separately, so a value with spaces may match more cases than you expect. Use one word or “Begins with.”`,
	CASE_LIST_STRICT_NULL_NOT_PORTABLE: (e) => {
		const subject = moduleWireSlotSubject(e);
		return `${subject} checks whether information was never recorded, but the app can only tell whether it's blank here. Use “is blank” instead.`;
	},
	CASE_LIST_ANCESTOR_EXISTS_NESTS_CROSS_DIRECTION_WALK: (e) =>
		`A condition in ${q(modName(e))} checks a child case inside a parent case, which search can't run. Put the checks side by side or split them into separate search fields.`,
	CASE_LIST_CLOSED_ON_NOT_ON_DEVICE: (e) =>
		`${recordSettingSubject(e)} reads Date closed. Date closed is known only to CommCare's server search, so it can't be read here. Case status shows whether a case is closed.`,
	CASE_LIST_CSQL_NOT_REPRESENTABLE: (e) => {
		const inputLabel = e.details?.inputLabel || e.details?.inputName;
		const subject = inputLabel
			? `The condition for search field ${q(inputLabel)}`
			: `${q(modName(e))}'s Cases available rule`;
		switch (e.details?.reason) {
			case "comparison-needs-case-property":
				return `${subject} needs one piece of case information to search. Choose it first, then compare it with a fixed value or a search answer.`;
			case "case-property-on-value-side":
				return `${subject} compares two case properties. Choose one property and compare it with a fixed value or a search answer.`;
			case "multiple-property-scopes":
				return `${subject} compares properties from different cases. Choose one property and compare it with a value, or make separate related-case conditions.`;
			case "case-query-in-runtime-value":
				return `${subject} puts a case condition inside a calculation. Move that condition into the surrounding rule.`;
			case "related-count-on-value-side":
				return `${subject} uses a related-case count as the comparison value. Put the child-case count first, then compare it with a fixed number or a search answer.`;
			case "unsupported-related-count":
				return `${subject} can only count child cases here. Choose a child relationship, or rewrite the condition without a related-case count.`;
			case "self-relation-not-queryable":
				return `${subject} uses “this case” as a relationship. Choose a parent or child relationship, or remove the related-case condition.`;
			case "csql-string-not-quotable":
				return `${subject} includes both single and double quotation marks in the same fixed value. Use only one kind of quotation mark in that value.`;
			case "calendar-date-add-needs-whole-number":
				return `${subject} shifts a date by months or years without a whole number. Use a fixed whole number or convert one search answer to Number.`;
			case "subcase-count-needs-nonnegative-whole-number":
				return `${subject} compares a child-case count with an unsupported value. Use a whole number that is zero or greater.`;
			case "epoch-days-not-whole":
				return `${subject} turns a number with a fraction into a date. CommCare's search counts days in whole numbers. Use a whole number of days.`;
			case "raw-argument-not-evaluated":
				return `${subject} gives the search a value to work out. CommCare's search uses this value as written and won't calculate it. Choose a fixed value or one the device can work out.`;
			case "value-list-placement":
				return valueListPlacementCopy(subject, e.details);
			case "system-datetime-value": {
				const label = standardCasePropertyDisplayLabel(
					det(e, "property", "date_opened"),
				);
				return e.details?.shape === "is-blank"
					? `CommCare's search can't ask whether ${q(label)} is blank. Every case has one. Remove that check from ${lowerFirst(subject)}.`
					: `${q(label)} is compared with a date and time. Give it a date and time in ${lowerFirst(subject)}, or remove that check.`;
			}
			default:
				return `${subject} uses a condition that isn't available here. Choose one piece of case information to search, then compare it with a fixed value or a search answer.`;
		}
	},
	FIELD_KIND_PROPERTY_TYPE_MISMATCH: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} saves to ${q(det(e, "property", "a case property"))}, which is set up to hold a kind of value this field doesn't give. You can change the field's type, or save it somewhere else.`,
	FIELD_KIND_WRITERS_DISAGREE: (e) => {
		const reader = e.details?.castBy;
		return reader === undefined
			? `${q(fieldName(e))} in ${q(formName(e))} saves to ${q(det(e, "property", "a case property"))} a kind of value that can't sit beside what the other fields that save there give. You can change this one to match them, or save it somewhere else.`
			: `${q(fieldName(e))} in ${q(formName(e))} saves to ${q(det(e, "property", "a case property"))} a kind of value that can't sit beside what the other fields that save there give, because ${q(reader)} opens on its value and would stop on the others. You can change this one to match them, change how ${q(reader)} starts, or save it somewhere else.`;
	},
	HIDDEN_VALUE_WRITER_TYPE_MISMATCH: (e) => {
		const field = q(fieldName(e));
		const property = q(det(e, "property", "a case property"));
		const value = valuesPhrase(e.details?.valueTypes, e.details?.valueType);
		const source =
			e.location.field === "default_value"
				? "its starting value"
				: "its calculation";
		switch (e.details?.reason) {
			case "clock-lost":
				return `${field} saves to ${property}, which holds dates and times, but its value keeps only the day because ${q(det(e, "clockSource", "an earlier hidden value"))} doesn't keep the time. You can save it from a question or now() instead.`;
			case "hidden-disagreement": {
				const reader = e.details?.castBy;
				const opensOn =
					reader === undefined
						? ""
						: ` ${q(reader)} opens on its value and would stop on the others.`;
				return e.details?.disagreement === "own"
					? `${field} saves ${value} to ${property} from different results, so the property has no one kind of value.${opensOn} You can have every result of ${source} give the same kind.`
					: `${field} saves ${value} to ${property}, but other hidden values save a different kind of value there.${opensOn} You can have them all give the same kind, or save this one somewhere else.`;
			}
			default: {
				const wanted = e.details?.propertyType;
				const consequence =
					e.details?.consequence === "stops-form"
						? " A form that fills a question from it would stop when it opens."
						: e.details?.consequence === "holds-choices"
							? " Each case keeps it as a list of choices, which can't hold that."
							: e.details?.consequence === "wrong-kind"
								? " Forms and case lists that read it would get the wrong kind of value."
								: "";
				return `${field} saves ${value} to ${property}, which holds ${valueKindPluralPhrase(wanted)}.${consequence} You can change ${source} to give ${wanted === undefined ? "the same kind" : valueKindPhrase(wanted)}, or save it somewhere else.`;
			}
		}
	},
	SELECT_PRELOAD_WRITE_NOT_AN_OPTION: (e) => {
		const writer =
			e.location.fieldId !== undefined
				? q(fieldName(e))
				: e.details?.operationId !== undefined
					? `The case operation ${q(e.details.operationId)}`
					: "A value";
		const value = q(det(e, "value", "this value"));
		return `${writer} saves ${value} to ${q(det(e, "property", "a case property"))}, which ${q(det(e, "readerField", "a choice question"))} in ${q(det(e, "readerForm", "another form"))} starts on, but ${value} isn't one of its choices. You can save one of its choices instead, or save it somewhere else.`;
	},

	// ── Case-search config ───────────────────────────────────────────
	CASE_SEARCH_FILTER_INVALID: (e) => {
		const menu = q(modName(e));
		const position = e.details?.index;
		const filter =
			position === undefined || Number.isNaN(Number(position))
				? `A search filter on ${menu}`
				: `Search filter ${Number(position) + 1} on ${menu}`;
		switch (e.details?.reason) {
			case "key-taken":
				return `${filter} sends ${q(det(e, "key", "its information"))}, which a search field there already sends. You can choose different information for the filter, or rename the field.`;
			case "target":
				return `${filter} names record information CommCare can't send under that name. You can choose the information again.`;
			case "value":
				return (
					recordFindingCopy(
						e,
						`The value of ${filter.charAt(0).toLowerCase()}${filter.slice(1)}`,
					) ??
					`${filter} has a value the search screen can't work out before a record is chosen. You can use a worker, search answer, table or fixed value instead.`
				);
			case "project-space-matching":
				return `${q(det(e, "field", "A search field"))} on ${menu} uses the project space's matching, which works only on the field's own information with no matching rule of its own. You can remove its rule, or turn off project space matching for it.`;
			default:
				return `${filter} can't be sent as it stands. You can check its information and value.`;
		}
	},
	CASE_SEARCH_CONFIG_REQUIRES_CASE_TYPE: (e) =>
		`${q(modName(e))} has a search set up but no case type, so there's nothing for it to look through. Pick the kind of case it should find, like "patient" or "household".`,
	CASE_SEARCH_EXCLUDED_OWNER_IDS_CASE_DATA_UNAVAILABLE: (e) =>
		`The assigned cases setting on ${q(modName(e))} tries to read a case before one has been selected. Replace it with Show in Results or Hide from Results.`,
	CASE_SEARCH_EXCLUDED_OWNER_IDS_TYPE_ERROR: (e) =>
		recordFindingCopy(e, `The assigned cases setting on ${q(modName(e))}`) ??
		`The assigned cases setting on ${q(modName(e))} isn't coming out as text. Check the formula, or clear it.`,
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The condition that controls whether ${q(modName(e))}'s Search button appears`,
		) ??
		`The condition that controls whether ${q(modName(e))}'s Search button appears has an error. Fix it or clear the condition to always show the button.`,
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_CASE_DATA_UNAVAILABLE: (e) =>
		`The condition that controls whether ${q(modName(e))}'s Search button appears tries to read a case before one has been selected. You can base it on fixed values or on information the case list already reads, or clear the condition to always show the button.`,
	CASE_SEARCH_BUTTON_DISPLAY_CONDITION_NOT_ON_THE_LIST: (e) =>
		`The condition that controls whether ${q(modName(e))}'s Search button appears reads information its case list doesn't load, so the list wouldn't open once the app is on CommCare HQ. You can base the condition on what the list itself reads, such as its filter, have each form that shows the list return to it after submit, or clear the condition to always show the button.`,
	FORMS_READ_SEARCH_UNIQUE_INSTANCE: (e) =>
		`${q(modName(e))} shares its search results with a menu whose forms read the search, and CommCare can't tell the two apart. You can give either search its own results name in the menu settings.`,
	FORMS_READ_SEARCH_WITH_LIST_FIRST: (e) =>
		`${q(modName(e))} opens on its case list first, so its forms can't read the search. You can open it on Search first or on its results, or turn off Forms read the search.`,
	CASE_LIST_REGISTRATION_REQUIRES_FORMS_READ_SEARCH: (e) =>
		`${q(modName(e))} offers ${q(registrationFormName(e))} when a search finds nothing, but its forms don't read the search. You can turn on Forms read the search, or stop offering the form there.`,
	CASE_LIST_ACTION_CONDITION_INVALID: (e) =>
		recordFindingCopy(
			e,
			`The condition for offering ${q(registrationFormName(e))} on ${q(modName(e))}'s case list`,
		) ??
		`The condition for offering ${q(registrationFormName(e))} on ${q(modName(e))}'s case list can't run there. You can change or clear the button condition.`,
	DORMANT_REGISTRATION_MEDIA_INVALID: (e) =>
		det(e, "reason", "") === "advanced-load"
			? `${q(modName(e))} keeps a saved Register setting that supplies files or a return destination, and its forms no longer load cases the way this advanced menu needs. You can restore their Case Management settings.`
			: `${q(modName(e))} keeps a saved Register setting that supplies files or a return destination, and ${q(registrationFormName(e))} no longer creates the case CommCare HQ needs for it. You can restore the form's Case Management settings.`,
	CASE_LIST_REGISTRATION_NOT_REGISTRATION: (e) =>
		det(e, "kind", "") === "always"
			? alwaysNotRegistrationSentence(e)
			: det(e, "reason", "") === "own-case-save-to-case"
				? `${q(registrationFormName(e))} is offered when a search finds nothing, so CommCare needs Case Management to register its new case, but the form saves that case through Save to Case. You can change the form's case so Case Management can hold it, or stop offering it there.`
				: det(e, "reason", "") === "several-registrations"
					? `${q(modName(e))} offers ${q(registrationFormName(e))} when a search finds nothing, but ${q(registrationFormName(e))} registers more than one ${q(det(e, "caseType", ""))} case, and CommCare HQ offers a form from a case list only where it registers one. You can move the other ${q(det(e, "caseType", ""))} case into a repeat or to another form, or stop offering ${q(registrationFormName(e))} there.`
					: `${q(registrationFormName(e))} is offered when a search finds nothing, so it needs to register a new case. You can make it a registration form, or stop offering it there.`,
	CASE_LIST_REGISTRATION_HAS_NAVIGATION: (e) =>
		`${q(registrationFormName(e))} is offered when a search finds nothing. It returns to Results or First menu, and can't have after-submit links, a display condition, or be taken off the menu. You can clear those settings, or stop offering it there.`,
	CASE_LIST_REGISTRATION_REQUIRES_CREATED_RESULT: (e) =>
		`${q(registrationFormName(e))} can save without creating the case ${q(modName(e))} needs to reopen its search results. You can have the form always create that case or choose First menu after submit.`,
	CASE_LIST_REGISTRATION_MULTIPLE_RETURN: (e) =>
		det(e, "kind", "") === "always"
			? `${q(registrationFormName(e))} registers one case, but ${q(modName(e))} selects several cases, and CommCare can't carry that one new case into a selection of several. You can set After registering to Back to this list, or let ${q(modName(e))} select one case.`
			: `${q(registrationFormName(e))} registers one case, but ${q(modName(e))} selects several. You can choose First menu after submit, or let the menu select one case.`,
	CASE_LIST_REGISTRATION_FORM_NOT_IN_MODULE: (e) =>
		`${q(modName(e))} offers a form from another menu when a search finds nothing. You can choose one of its own forms instead.`,
	CASE_LIST_REGISTRATION_FORM_NOT_FOUND: (e) =>
		`${q(modName(e))} offers a registration form on its case list, but that form is no longer in the app. You can choose another registration form, or stop offering one.`,
	CASE_LIST_REGISTRATION_HOST_NOT_CASE_FIRST: (e) =>
		det(e, "reason", "") === "no-case-type"
			? `${q(modName(e))} offers ${q(registrationFormName(e))} on its case list, but ${q(modName(e))} has no case type, so it has no case list to offer it from. You can set its case type, or stop offering ${q(registrationFormName(e))} there.`
			: `${q(modName(e))} offers ${q(registrationFormName(e))} on its case list, but ${q(det(e, "blockingFormName", "a form"))} in ${q(modName(e))} opens without a case, and CommCare HQ offers registration from a case list only where every form of the menu opens a case. You can move ${q(det(e, "blockingFormName", "that form"))} to another menu, or stop offering ${q(registrationFormName(e))} on the list.`,
	CASE_LIST_REGISTRATION_HOST_SHOWS_FORMS_ABOVE: (e) =>
		det(e, "reason", "") === "host"
			? `${q(modName(e))} shows its forms in the menu above, and CommCare hides Register on its row list, so ${q(registrationFormName(e))} would never be offered. You can show cases as tiles, give ${q(modName(e))} its own screen again, or stop offering ${q(registrationFormName(e))} there.`
			: `${q(modName(e))} is under ${q(det(e, "aboveModuleName", "its parent"))}, which shows its forms on the app's first menu, where every form listed that way opens one chosen case. CommCare HQ would put that case ahead of ${q(modName(e))} when a worker returns from ${q(registrationFormName(e))}. You can give ${q(det(e, "aboveModuleName", "its parent"))} its own screen again, or stop offering ${q(registrationFormName(e))} there.`,
	CASE_LIST_REGISTRATION_ADVANCED_MENU: (e) =>
		`${q(modName(e))} offers ${q(registrationFormName(e))} on its case list, but ${q(det(e, "offendingFormName", "one of its forms"))} chooses its records differently from the menu's other forms. CommCare HQ keeps ${q(modName(e))} as an advanced menu, and offers a form from such a menu's case list only where every form of the menu chooses the same records the same way. You can move ${q(det(e, "offendingFormName", "that form"))} to another menu, or stop offering ${q(registrationFormName(e))} there.`,
	CASE_SEARCH_RELATED_CALCULATION_UNREPRESENTABLE: (e) =>
		det(e, "reason", "") === "reached"
			? `In ${q(modName(e))}, ${det(e, "columnHeader", "") === "" ? "the order calculation" : q(det(e, "columnHeader", ""))} reads whichever case its link reaches, of any type, and Search can't supply that case. You can read the parent through a link this app declares, build the calculation from the current case, or delete it.`
			: `In ${q(modName(e))}, ${q(det(e, "columnHeader", "Calculated value"))} uses related-case information that Search can't show consistently. Show one parent property by itself, build the calculation from the current case, or delete this calculated item.`,

	// ── Form-level ───────────────────────────────────────────────────
	EMPTY_FORM: (e) =>
		e.details?.problem === "no_question"
			? `${q(formName(e))} has sections or groups and no question in them yet. Add a question, a label or a hidden value.`
			: `${q(formName(e))} doesn't have any fields yet. Add at least one.`,
	FORM_SECTION_NOT_TOP_LEVEL: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} is a section sitting inside ${sectionParentPhrase(e)}. A section is a page of the form, so it belongs at the top level. Move it out.`,
	FORM_SECTIONS_INCOMPLETE: (e) =>
		`${q(formName(e))} is split into sections, but ${looseFieldsPhrase(e)} outside every section. Once a form has sections, every question belongs inside one. Add ${det(e, "looseCount", "") === "1" ? "it" : "them"} to a section, or remove the sections to go back to a single page.`,
	FORM_SECTION_USER_REPEAT: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} lets people add entries, but it sits inside section ${q(det(e, "sectionTitle", det(e, "sectionId", "")))}, and a section shows on one screen where entries can't be added. Move the repeat out of the sections, or give it a fixed count.`,
	QUESTION_DISPLAY_COMBINATION_INVALID: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))}: ${det(e, "displayProblem", "these display settings can't be shown together. You can change one of them.")}`,
	FIELD_LIST_USER_REPEAT: (e) => {
		const group = q(det(e, "groupTitle", det(e, "groupId", "")));
		return `${q(formName(e))} has repeat ${q(fieldName(e))} inside ${group}, which shows its questions on one screen, and that repeat lets the worker add entries. The CommCare app can't add entries on a shared screen. You can let ${group} show one question per screen, or give the repeat a fixed count.`;
	},
	CASE_OWN_OPERATION: (e) => ownOperationSentence(e),
	CASE_WRITE_DUPLICATE_PROPERTY: (e) =>
		det(e, "reason", "") === "own-case"
			? `${q(opName(e))} saves ${det(e, "property", "a property")} to the case ${q(formName(e))} creates, before the form creates it. You can save it in the form's own change instead.`
			: `${q(opName(e))} saves ${det(e, "property", "a property")} twice. You can keep one of them.`,
	CASE_WRITE_VIA_INVALID: (e) => viaSentence(e),
	CASE_WRITE_ONLY_IF_CHANGED_INVALID: (e) => onlyIfChangedSentence(e),
	CASE_CREATE_NAME_MISSING: (e) =>
		`${q(formName(e))} creates a case, so its case needs a name. You can choose the question that names it.`,
	CAPTURE_CASE_WRITE_STANDARD_PROPERTY: (e) =>
		`${q(opName(e))} in ${q(formName(e))} saves the link to a captured file as the case's ${standardValueWords(det(e, "property", ""))}, which CommCare keeps as the case's own value rather than a link. You can save the link to a property of its own instead.`,
	FORM_TOO_MANY_ATTACHMENTS: (e) =>
		`${q(formName(e))} asks for ${det(e, "captureCount", "too many")} attachments, and CommCare accepts at most ${MAX_FORM_ATTACHMENTS} per submitted form, a worker who answered them all couldn't submit. Split this into more than one form, or remove some attachment questions.`,
	OPEN_CONDITION_WRONG_TYPE: (e) =>
		`Only a registration form creates its case on a condition, and ${q(formName(e))} is a ${formTypeWords(e)} form. You can remove the condition or make it a registration form.`,
	CLOSE_CONDITION_WRONG_TYPE: (e) =>
		`Only registration and close forms close their own case, and ${q(formName(e))} is a ${formTypeWords(e)} form. You can remove the close condition or make it a close form.`,
	CLOSE_FORM_NO_CASE_TYPE: (e) =>
		`${q(formName(e))} is a close form, but its module has no case type. Give the module a case type, or change the form's type.`,
	INVALID_POST_SUBMIT: (e) =>
		`${q(formName(e))}'s After Submit setting isn't one of the options. Pick one.`,
	POST_SUBMIT_NOT_OFFERED: (e) => postSubmitNotOfferedSentence(e),
	POST_SUBMIT_BESIDE_FORM_LINKS: (e) =>
		`${q(formName(e))} has destinations and a separate After submit setting, which only a form without destinations uses. You can remove the setting and choose an Otherwise instead.`,
	FORM_LINK_EMPTY: (e) =>
		`${q(formName(e))} has after-submit links turned on but none added. Add a link, or turn the setting off.`,
	FORM_LINK_TARGET_NOT_OFFERED: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} opens ${q(det(e, "menuName", "that submenu"))}, a submenu CommCare HQ can't link to from here. You can point it at ${q(det(e, "parentName", "the menu that holds it"))}, which holds it, or at a form inside it.`,
	FORM_LINK_TARGET_SHARES_FIRST_MENU_CASE: (e) => {
		const above = q(det(e, "aboveModuleName", ""));
		const target = q(det(e, "targetName", ""));
		if (e.details?.destination === "module") {
			const when =
				e.details?.slot === "otherwise"
					? "when no destination runs"
					: "after submit";
			return `${q(formName(e))} goes to its module ${when}, and ${target} opens through the app's first menu, where every form listed from a menu that shows its forms above opens one chosen case. CommCare HQ puts that case ahead of ${target}, and on Android CommCare keeps it on the first menu when a worker steps back, for the next form to open on. You can give ${above} its own screen again, or send ${q(formName(e))} somewhere else ${when}.`;
		}
		return `The link from ${q(formName(e))} to ${target} opens through the app's first menu, where every form listed from a menu that shows its forms above opens one chosen case. CommCare HQ puts that case ahead of ${target} in the link, and on Android CommCare keeps it on the first menu when a worker steps back, for the next form to open on. You can give ${above} its own screen again, or remove the link.`;
	},
	FORM_LINK_MENU_DATUMS: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} carries values to ${q(det(e, "menuName", "that module"))}, and a module's form list asks for none. You can remove the carried values, or send the link to a form inside it.`,
	FORM_OTHERWISE_NOT_OFFERED: (e) => postSubmitNotOfferedSentence(e),
	FORM_OTHERWISE_UNREACHABLE: (e) =>
		e.details?.arm === "no-destinations"
			? `${q(formName(e))}'s Otherwise can never run, because the form has no destinations. You can add a destination, or remove the Otherwise.`
			: `${q(formName(e))}'s Otherwise can never run, because every destination runs each time. You can give a destination a condition, or remove the Otherwise.`,
	FORM_LINK_TARGET_NOT_FOUND: (e) =>
		`An after-submit link in ${q(formName(e))} points to a form or module that's gone. Point it somewhere else, or remove it.`,
	FORM_LINK_TARGET_CASE_LIST_REGISTRATION_FORM: (e) =>
		`An after-submit link in ${q(formName(e))} points to a form that only opens when a search finds nothing. You can point it at the menu instead, or remove it.`,
	FORM_LINK_SELF_REFERENCE: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} points back at this form by name. You can choose Start this form again, which keeps working if the form moves.`,
	FORM_LINK_DATUMS_INCOMPLETE: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} can't hand over the case that form needs. Choose a destination this form can pass its case to, or set the value to carry by hand.`,
	FORM_LINK_SEARCH_CASE_UNREPRESENTABLE: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} assigns a different case to a destination whose forms read the search. You can remove the manual assignment so Nova can match the case automatically, or choose a destination whose forms read their own case.`,
	// The rule writes each problem as a whole sentence in Nova's voice.
	FORM_ENTRY_SETUP: (e) =>
		det(
			e,
			"sentence",
			`${q(formName(e))} can't open with the records and values it asks for yet. You can review what it opens with.`,
		),
	// The rule writes the whole finding, the first blocker's sentence
	// included (`validator/rules/module.ts::listEntryNeedsAdvancedMenu`).
	MENU_LIST_ENTRY_NEEDS_ADVANCED: (e) =>
		det(
			e,
			"sentence",
			"This menu’s list needs an advanced menu in CommCare HQ, and another setting keeps it ordinary. You can review the menu’s record selection settings.",
		),
	FORM_LINK_DATUM_UNUSED: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} carries a case its destination no longer asks for. Remove that value, or choose a destination that needs it.`,
	FORM_LINK_DATUM_TARGET_COLLISION: (e) =>
		`In ${q(formName(e))}, ${formLinkPhrase(e)} carries more than one value for the same selected case. You can keep one carried value for that case.`,
	// The reason and remedy clauses are the rule's own
	// (`validator/rules/advancedModule.ts::newCaseDatumCauseWords`).
	FORM_LINK_NEEDS_NEW_CASE_DATUM: (e) => {
		const menuName = e.details?.menuName;
		const instead =
			menuName === undefined
				? "You can send it to the home screen"
				: `You can send it to the ${q(menuName)} menu, where workers choose the case`;
		return `After ${q(formName(e))}, the link to ${q(det(e, "targetName", "its destination"))} can't open the new ${det(e, "caseType", "")} case, because ${det(e, "reason", "CommCare HQ can't hand that case on")}. ${instead}, or ${det(e, "remedy", "send it somewhere else")}.`;
	},
	FORM_LINK_SELECTION_CARDINALITY: (e) =>
		`${q(formName(e))} can't carry its complete case selection straight into that form. Send people to the destination's form list so they can choose again, or give both forms the same case selection and limit.`,
	FORM_LINK_SELECTION_CASE_TYPE_CHANGED: (e) =>
		`A Case change in ${q(formName(e))} can change the selected cases to another type before the next form opens. Send people to the destination's form list so they can choose matching cases, or keep every selected case as ${q(det(e, "expectedCaseType", "the destination's case type"))}.`,
	CONNECT_ID_TOO_LONG: (e) =>
		`Connect stores up to ${det(e, "limit", "50")} characters for this activity ID. You can shorten ${q(fieldName(e))}.`,
	CONNECT_FORWARDED_ANCESTOR_ID: (e) =>
		`Connect can't receive the activities inside ${q(fieldName(e))}. You can give this part of the form a different ID.`,
	CONNECT_ID_INVALID_FORMAT: (e) => {
		const id = det(e, "connectId", "");
		const sentence = questionIdSentence(e, id, "connect");
		return sentence === undefined
			? `The Connect ID ${q(id)} in ${q(formName(e))} won't work. Letters, numbers, underscores and hyphens all work, with a letter first.`
			: `The Connect ID ${q(id)} in ${q(formName(e))} needs a change. ${sentence}`;
	},
	CONNECT_DELIVER_FORM_HOLDS_TASK: (e) =>
		`Connect checks a delivery before it completes an assigned task, so ${q(formName(e))} can't send both${connectPlaces(e)}. You can complete the task in an earlier form or show one activity at a time.`,
	FORM_TEXT_READ_AS_INSTANCE: (e) => {
		const match = det(e, "match", "some text");
		const site = e.details?.site;
		const words =
			site !== undefined && Object.hasOwn(CONNECT_SOURCE_TEXT_WORDS, site)
				? CONNECT_SOURCE_TEXT_WORDS[
						site as keyof typeof CONNECT_SOURCE_TEXT_WORDS
					]
				: undefined;
		const subject =
			site === "form-name"
				? `The name of ${q(formName(e))}`
				: words !== undefined
					? `The ${words} in ${q(formName(e))}`
					: `A name or description in ${q(formName(e))}`;
		return `${subject} holds ${match}, which CommCare HQ reads as a data source and not as text. A space before the bracket keeps it as text.`;
	},
	SESSION_DATUM_NOT_SUPPLIED: (e) => {
		const carrier = det(e, "carrier", "");
		if (
			carrier === "case-list" ||
			carrier === "search" ||
			carrier === "form-display-condition"
		)
			return chosenCaseReadSentence({
				carrier,
				reason: det(e, "reason", "not-before"),
				moduleName: modName(e),
				formName: formName(e),
				menuName: det(e, "datumModuleName", "that menu"),
				otherModuleName: det(e, "otherModuleName", "another module"),
			});
		const subject =
			e.location.fieldUuid !== undefined
				? q(fieldName(e))
				: det(e, "carrier", "") === "form-link"
					? `A link from ${q(formName(e))}`
					: `A Connect setting of ${q(formName(e))}`;
		const form = q(formName(e));
		const alternative =
			det(e, "carrier", "") === "form-link"
				? "a case property or the worker's own record"
				: "a question or a case property";
		if (det(e, "reason", "") === "case-list-search-text") {
			const caseLists = Number(det(e, "caseLists", "0"));
			return caseLists > 1
				? `${subject} reads what the worker typed into a case list's search box, but ${form} opens after ${caseLists} case lists, so CommCare can't tell which search it means. You can read it in a form that opens after one case list.`
				: `${subject} reads what the worker typed into a case list's search box, but ${form} doesn't open after a case list. You can read a question or a case property instead.`;
		}
		if (det(e, "reason", "") === "own-case-save-to-case")
			return `${subject} reads the case ${form} creates, which the form saves through Save to Case, so CommCare keeps no session value with that case's id. You can let Case Management hold the form's case, or read ${alternative} instead.`;
		if (det(e, "reason", "") === "target-not-requested")
			return `${subject} carries a selected record the destination no longer asks for. You can remove that carried value or choose another destination.`;
		const menu = q(det(e, "datumModuleName", "that menu"));
		/* A link runs after the form, where its #case/ read of a batch form's
		 * cases is refused too; the worker's own record is still readable
		 * there, and a batch form saves to it once. */
		if (det(e, "reason", "") === "selected-cases-carrier")
			return det(e, "carrier", "") === "form-link"
				? `${subject} reads the cases chosen in ${menu}, which only the form's questions can read while it runs. You can save how many there are to a worker detail in the form and read it with #user/ instead.`
				: `${subject} reads the cases chosen in ${menu}, which only the form's questions can read. You can read them in a hidden value and use that instead.`;
		switch (det(e, "datumKind", "")) {
			case "selected-cases":
				return `${subject} reads the cases chosen in ${menu}, but ${form} no longer works on cases chosen there, so CommCare can't open the form. You can choose the cases before this form again, or read a question instead.`;
			case "selected-case":
				return `${subject} reads the case chosen in ${q(det(e, "datumModuleName", "that menu"))}, but ${form} no longer opens with that choice, so CommCare can't open the form. You can choose the case before this form, or read ${alternative} instead.`;
			case "new-case":
				return `${subject} reads the id of the case ${form} registers, but CommCare no longer keeps that id in a session value: the form registers no case, or saves it through Save to Case. You can read ${alternative} instead.`;
			case "new-child-case":
				return `${subject} reads the id of a new ${det(e, "datumCaseType", "child")} case, but this form no longer creates one through Case Management outside a repeat, so CommCare keeps no session value with its id. You can read ${alternative} instead.`;
			case "worker-record":
				return `${subject} reads the id of the worker's own record, but ${form} no longer saves to it. You can read #user/ values instead.`;
			case "tile-group-parents":
				return `${subject} reads the grouped cases' connections, but the case list no longer groups its tiles. You can group the tiles again, or read a case property instead.`;
			default:
				return `${subject} reads a session value this form no longer opens with. You can read ${alternative} instead.`;
		}
	},
	SEARCH_RESULTS_NOT_SUPPLIED: (e) => {
		const form = q(formName(e));
		switch (det(e, "reason", "")) {
			case "no-matches-form":
				return `${carrierSubject(e)} reads what the search found, but ${form} opens only when the search finds nothing. You can read the worker's search answers with #search/ instead.`;
			case "link-source":
				return `A link from ${form} reads what a search found, but ${form} doesn't open after a search. You can read a case property instead.`;
			default: {
				const module = q(modName(e));
				return `${carrierSubject(e)} reads what ${module}'s search found, but ${module}'s forms no longer read its search, so ${form} has no search results. You can turn Forms read the search back on, or read the case the worker chose instead.`;
			}
		}
	},
	SEARCH_RESULTS_READ_INVALID: (e) =>
		det(e, "reason", "") === "other-type"
			? `${formulaSubject(e)} looks for ${det(e, "otherCaseType", "another kind of")} cases in what the search found, but this search only finds ${det(e, "caseType", "one kind of")} cases, so no result is one. You can remove that case type from the formula.`
			: `${formulaSubject(e)} reads what the search found by its order. CommCare's search returns its cases in no fixed order, so the first or last result can change from one search to the next. You can count the results, or read a value of the case the worker chose.`,
	LOCATIONS_READ_NEEDS_ORGANIZATION: (e) =>
		`${carrierSubject(e)} reads places, but this app has no organization yet. You can add your organization's levels in App setup first.`,
	FORM_CASE_READ_ACROSS_SEVERAL_LINKS: (e) => {
		const child = det(e, "childCaseType", "a");
		const parent = det(e, "parentCaseType", "its parent");
		const names = det(e, "identifiers", "")
			.split(" ")
			.filter((name) => name !== "");
		const listed =
			names.length < 2
				? ""
				: `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
		const named = listed === "" ? "several names" : `several names (${listed})`;
		if (e.details?.selectionConflict === "true")
			return `${formulaSubject(e)} reads ${q(det(e, "hashtag", "a case value"))}. Forms choose a ${child} case under a ${parent} case through different links (${listed}). This formula follows one link and could read a different case. You can use the same link for those choices or remove this read.`;
		const childName = e.details?.childIdentifier;
		if (typeof childName === "string" && childName !== "")
			return `${formulaSubject(e)} reads ${q(det(e, "hashtag", "a case value"))}, but this app links a ${child} case to its ${parent} case as ${childName}, the one name a ${child} case is listed under its ${parent} case by, and not every ${child} case it links carries ${childName}${listed === "" ? "" : ` (it links them under ${listed})`}. A form reads through one name, so this read would be blank for the ${child} cases without ${childName}, or read a ${parent} case other than the one they are listed under. You can link every ${child} case to its ${parent} case as ${childName}, or remove this read.`;
		return `${formulaSubject(e)} reads ${q(det(e, "hashtag", "a case value"))}, but this app links a ${child} case to its ${parent} case under ${named}, and no one name is on every ${child} case it links. A form reads through one name, so this read could be blank or return a value from a different case. You can link every ${child} case to its ${parent} case under one name, or remove this read.`;
	},
	CASE_PROPERTY_NAME_FORM_BUILDER_CANNOT_KEEP: (e) => {
		const property = det(e, "property", "that property");
		const operationId = e.details?.operationId;
		const writer =
			e.location.fieldId !== undefined
				? q(fieldName(e))
				: typeof operationId === "string" && operationId.length > 0
					? `The case change ${q(operationId)}`
					: "A case change";
		return `${writer} in ${q(formName(e))} saves the case property ${q(property)}. ${sourceWritePropertySentence(
			property,
			e.details?.problem === "closes_case"
				? "closes_case"
				: e.details?.problem === "invalid_property_name"
					? "invalid_property_name"
					: "stops_form_builder",
		)}`;
	},
	FIELD_SUBMISSION_PLACEMENT: (e) =>
		`The submitted answer of ${q(fieldName(e))} is placed where ${q(formName(e))} can't keep it. ${det(e, "reason", "Choose a group in this form that sits in the same repeat entry as its question.")}`,
	DUPLICATE_FIELD_ID: (e) =>
		`${q(formName(e))} has two fields with the same ID at the same level. Rename one of them.`,
	CASE_OPERATION_DUPLICATE_UUID: () =>
		"Two case operations have the same identity. Remove one and add it again.",
	CASE_OPERATION_INVALID_ID: (e) =>
		caseOperationNameFindingSentence(e, e.details?.operationId) ??
		"A case operation has an ID that won't work. Start with a letter or underscore and use only letters, numbers, or underscores.",
	CASE_OPERATION_DUPLICATE_ID: () =>
		"Two case operations use the same ID. Rename one of them.",
	CASE_OPERATION_INVALID_FACETS: () =>
		"A case operation includes a setting that doesn't fit what it does. Review its action and settings.",
	CASE_OPERATION_UNKNOWN_CASE_TYPE: () =>
		"A case operation uses a case type that isn't in this app. Choose an available case type.",
	CASE_OPERATION_INVALID_CASE_TYPE: () =>
		"A case operation uses a case type name that CommCare can't store. Choose a shorter name made from letters, numbers, underscores, or hyphens.",
	CASE_OPERATION_RESERVED_CASE_TYPE: () =>
		"That case type is managed by the platform and can't be changed here. Choose one of your app's case types.",
	CASE_OPERATION_UNKNOWN_PROPERTY: () =>
		"A case operation writes case information that isn't set up on that case type. Add it or choose another property.",
	CASE_OPERATION_RESERVED_PROPERTY: (e) => {
		const property = det(e, "property", "");
		if (property !== "" && det(e, "reason", "") === "held-only")
			return heldOnlyCaseWriteNameSentence(property);
		if (property !== "" && det(e, "reason", "") === "facet")
			return `"${property}" is set by this case change itself, not saved as a property. You can set it on the change instead.`;
		return "A case change saves a property under a name CommCare keeps for the case's own information. You can choose another name for that property.";
	},
	CASE_OPERATION_EXPRESSION_TYPE: (e) => {
		if (e.details?.reason === "opening-day-column") return e.message;
		if (e.details?.reason === "datetime-base") {
			return "A date calculation in this case operation starts from a date and time, but the time would be lost here. Use a whole date or choose another calculation.";
		}
		if (e.details?.reason === "clock-lost") {
			return "A value in this case operation keeps only the day of a date and time, so saving it here would record midnight instead of the moment. You can save it from a question or now() instead.";
		}
		if (e.details?.reason === "calendar-interval") {
			return "A date calculation in this case operation uses months or years, which aren't available here. Use seconds, minutes, hours, days, or weeks.";
		}
		return (
			recordFindingCopy(e, "This case operation") ??
			"A value or condition in this case operation doesn't fit where it's used. Review the highlighted operation."
		);
	},
	CASE_OPERATION_TARGET_INVALID: (e) => {
		switch (det(e, "reason", "")) {
			case "worker-record-type":
				return "The worker's record is a commcare-user case, so only an update of commcare-user can save to it.";
			case "worker-record-facet":
				return `The worker's record can only be updated, so ${q(opName(e))} can't ${WORKER_RECORD_FACET_WORDS[det(e, "facet", "")] ?? "do that"}.`;
			case "before-managed-create":
				return `${q(opName(e))} reaches the form's new case before CommCare creates it, so the worker can't send the form. You can save this change in the form's registration settings, or choose a case the form already has.`;
			default:
				return "A case operation can't resolve the case it should work on. Choose a valid target.";
		}
	},
	CASE_OPERATION_TARGET_TYPE_MISMATCH: (e) =>
		det(e, "subject", "") === "own-case"
			? `Another case change in ${q(formName(e))} changes the type of this form's own case, which this form's own change then saves as its menu's case type. You can change the type in a form of its own.`
			: "A case operation points to the wrong kind of case. Choose a target with the same case type.",
	CASE_OPERATION_CLOSES_OWN_CASE: (e) =>
		`${q(opName(e))} closes the case ${q(formName(e))} creates, before the form creates it. You can set when the form closes its case in the form's settings instead.`,
	CASE_OPERATION_REFERENCE_ORDER: () =>
		"A case operation refers to a case that isn't created yet. Move the create operation before this one.",
	CASE_OPERATION_EXECUTION_ORDER: () =>
		"These case operations use an order the running form can't preserve. Keep each repeating section’s case changes together in form order.",
	CASE_OPERATION_OWNER_CONDITION_INVALID: (e) => {
		switch (det(e, "reason", "")) {
			case "missing-owner":
				return "Choose the new owner before setting when to change it.";
			case "keep-owner-text":
				return "This owner change after creation keeps the exact text of the question the case name reads. That works while the question is a Text question outside any group and the change saves at least one property. You can choose another question for the owner change or for the case name.";
			case "save-to-case":
				return "This owner change after creation came from CommCare HQ's Save to Case, so it works only while this change stays a Save to Case change. You can remove the owner change.";
			case "standalone-fresh-create": {
				const cause = det(e, "cause", "");
				return `Changing the owner after creation works only ${Object.hasOwn(LATER_OWNER_CAUSE, cause) ? LATER_OWNER_CAUSE[cause] : "on one new case a survey form makes as its only case change. You can remove the owner change."}`;
			}
			default:
				return "Review the owner and when this case change saves it.";
		}
	},
	CASE_OPERATION_CLOSE_ACTION_REQUIRED: () =>
		"A close change can save these properties and close the case.",
	CASE_OPERATION_TYPE_CALCULATION_MISMATCH: () =>
		"This change needs a calculation that always gives its chosen case type.",
	CASE_OPERATION_TYPE_CHOICE_INVALID: () =>
		"This form can choose between case types when it creates a new case with the same saved properties and no connected case changes.",
	CASE_OPERATION_CLOSE_CONDITION_INVALID: () =>
		"This change needs to close the case before you can set a close condition.",
	CASE_CHANGE_POSITION_INVALID: (e) => {
		switch (det(e, "reason", "")) {
			case "missing-operation":
				return "You can choose a case change from this form.";
			case "duplicate-position":
				return "This case change can appear in one position.";
			case "repeat-scope":
				return "You can place this case change in the section it repeats over.";
			case "direct-change":
				return "This position can hold a direct update or close.";
			case "selected-cases":
				return "You can set the change that runs for each selected case in the form's case settings.";
			default:
				return "Review where this case change appears in the form.";
		}
	},
	CASE_OPERATION_REPEAT_INVALID: () =>
		"A case operation points to a repeating section that isn't available. Choose a repeat in this form.",
	CASE_OPERATION_REPEAT_CORRELATION: () =>
		"These case operations don't run over the same repeating section. Use the same repeat so each row stays paired.",
	CASE_OPERATION_AMBIGUOUS_REFERENCE: () =>
		"This case operation refers to several created cases as though there were one. Run it over the same repeat.",
	CASE_OPERATION_SESSION_UNAVAILABLE: () =>
		"This form doesn't open with one selected case, so a case operation can't use the current case. Choose another target.",
	MULTI_SELECT_SHARED_CASE_EXPRESSION: (e) =>
		`A setting in ${q(formName(e))} reads one selected case, but this form handles several cases together. Remove that case reference, or use it inside a Case change whose “Which case” is “The case this form opened.”`,
	MULTI_SELECT_APP_OPERATION_CASE_READ: (e) =>
		`A Case change in ${q(formName(e))} runs once for the form but reads one selected case. Set its “Which case” to “The case this form opened,” or remove that case reference.`,
	MULTI_SELECT_SESSION_OPERATION_LINK: (e) =>
		`A connection in the Case change ${q(det(e, "operationId", "in this form"))} points to “The case this form opened,” but this change runs once for the form, and that means several cases here. Set its “Which case” to “The case this form opened,” or connect it to a case made earlier in the form or a case found by a calculation.`,
	MULTI_SELECT_OPERATION_ORDER: (e) =>
		`In ${q(formName(e))}, a Case change that runs once comes after a change that runs for each selected case. Move every once-per-form change above the selected-case changes.`,
	CASE_OPERATION_LINK_INVALID: (e) =>
		e.details?.reason === "shared-lookup"
			? e.message
			: (caseOperationNameFindingSentence(e, e.details?.linkIdentifier) ??
				"A case link in this operation isn't valid. Review its name and target."),
	CASE_OPERATION_RETYPE_UNSAFE: () =>
		"Changing this case's type would leave required information missing. Add those values or choose another case type.",
	// The validator's own sentences, from the words its details carry
	// (`validator/rules/casePlacement.ts`).
	HELD_PLACEMENT_INEXPRESSIBLE: (e) =>
		`CommCare HQ keeps ${det(e, "subjectWords", "a case change")} where your last publish put it, and this change can't keep it there.${e.details?.sentence ? ` ${e.details.sentence}` : ""} Make the change again to see where it moves and confirm it.`,
	CASE_PLACEMENT_KIND: (e) =>
		`CommCare HQ keeps ${det(e, "subjectWords", "a case change")} in ${det(e, "placementWords", "a place")}, which a form in ${det(e, "menuWords", "this menu")} can't use. Make the change again to see where it moves and confirm it.`,
	CASE_PLACEMENT_SHARED: (e) =>
		`Two case changes in “${formName(e)}” are kept in the same place in CommCare HQ: ${det(e, "first", "one case change")} and ${det(e, "second", "another")}. Removing one of them and adding it again gives it a place of its own.`,
	HELD_BLOCK_PATH_TAKEN: (e) =>
		`The name “${det(e, "name", "")}” is where your published app keeps ${det(e, "subjectWords", "a case change")} in CommCare HQ. You can name it “${det(e, "suggestion", "")}”.`,
	CASE_HASHTAG_ON_CREATE_FORM: (e) =>
		`${q(formName(e))} creates a new case but reads from one that doesn't exist yet (${det(e, "hashtag", "a case reference")}). Point it at a form question instead.`,
	// ── Field-level ──────────────────────────────────────────────────
	SELECT_DEFAULT_VALUES_UNBOUNDED: (e) =>
		`Nova can't confirm that the starting value for ${q(fieldName(e))} always gives an available answer. You can map each result to an available answer, or remove the starting value and ask the worker to choose.`,
	CAPTURE_DEFAULT_NOT_BLANK: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} starts with a file. Web Apps clears a starting file as the form opens, and Android can't open the form. You can leave its starting value empty.`,
	SELECT_DEFAULT_NOT_AN_OPTION: (e) =>
		`The starting value for ${q(fieldName(e))} is not one of its choices. Choose an available answer or clear the starting value.`,
	SELECT_NO_OPTIONS: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} is a multiple-choice field with no choices yet. Add at least one.`,
	SELECT_OPTION_VALUE_INVALID: (e) =>
		`A choice on ${q(fieldName(e))} in ${q(formName(e))} ${optionValueProblemPhrase(e)}. A choice's value is the answer the app saves, so it needs a nonempty value with no spaces that CommCare HQ can keep as text. ${q(det(e, "suggestedValue", "a_value_like_this"))} would work, with the wording kept in the label.`,
	SELECT_OPTION_VALUE_DUPLICATE: (e) =>
		`Two choices of ${q(fieldName(e))} in ${q(formName(e))} both store ${q(det(e, "optionValue", ""))}, so a saved answer can't say which was chosen. ${q(det(e, "suggestedValue", "a_new_value"))} is free for the second.`,
	FORM_MEDIA_LANGUAGE: (e) => formMediaLanguageCopy(e),
	MENU_MEDIA_LANGUAGE: (e) => menuMediaLanguageCopy(e),
	SELECT_OPTION_LABEL_EMPTY: (e) =>
		`${e.details?.optionPosition ? `Choice ${e.details.optionPosition}` : "A choice"} on ${q(fieldName(e))} in ${q(formName(e))} has no label in any language and no image, audio or video, so workers would see an empty choice. Give it a label, or attach media to it.`,
	HIDDEN_ANSWER_CALCULATION: (e) =>
		e.details?.problem === "empty-choice"
			? `The calculation for ${q(fieldName(e))} in ${q(formName(e))} starts with an empty choice. You can start the list with its first choice.`
			: `The calculation for ${q(fieldName(e))} in ${q(formName(e))} returns a date, which a yes or no answer can't hold. You can compare the date to get a yes or no answer, or choose a date answer type.`,
	HIDDEN_BOOLEAN_STARTING_ANSWER: (e) =>
		`CommCare sets the yes or no answer in ${q(fieldName(e))} through Calculation. You can move its starting value there or choose another answer type.`,
	REQUIRED_ON_HIDDEN: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} is hidden, so it can't be required, no one can fill it in. Turn off required, or make the field visible.`,
	CALCULATE_ON_VISIBLE_INPUT: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} has a calculated value, but only hidden fields can. On a visible field, whatever someone types gets ignored. Move it to a hidden field, or drop the calculation.`,
	VALIDATION_ON_NON_INPUT_KIND: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} can't have a validation rule, only fields people answer can. Remove it, or change the field's type.`,
	REPEAT_COUNT_TYPE: (e) => {
		/* The finding's sentences (`formLogicFindings.ts::repeatCountFinding`),
		 * from the details it carries. */
		const repeat = q(fieldName(e));
		const select = q(det(e, "select", "a single-answer question"));
		switch (e.details?.reason) {
			case "count-choice-not-whole":
				return `${repeat} counts its rows from ${select}, and the choice ${q(det(e, "value", ""))} isn't a whole number, so CommCare would stop the form when a worker picks it. You can give that choice a whole-number value, or wrap the count in int(...).`;
			case "count-choices-unknown":
				return `${repeat} counts its rows from ${select}, whose choices come from ${e.details?.source === "lookup" ? "a data table" : "the worker's cases"}, so Nova can't tell that each one is a whole number. You can wrap the count in int(...) to keep its whole part.`;
			default:
				return `The count for ${repeat} can be ${repeatCountTypeWords(e.details?.countType as ScalarType | undefined)}, and a repeat needs a whole number of rows. CommCare stops the form at a count that isn't whole. You can wrap the count in int(...) to keep its whole part.`;
		}
	},
	EMPTY_REPEAT_COUNT: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} repeats a set number of times, but you haven't said how many. Set the count.`,
	EMPTY_IDS_QUERY: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} repeats over a list of records, but none is chosen yet. Pick the records it should repeat over.`,
	QUERY_REPEAT_TIMING_MOVE: (e) =>
		`The timing for ${q(fieldName(e))} in ${q(formName(e))} changes where your published app keeps each row's record ID. You can review that change to use the new timing.`,
	QUERY_REPEAT_MODEL_ITERATION_SHAPE: (e) =>
		queryRepeatModelIterationSentence(e),
	SUBMITTED_ANSWER_NAMESPACE: (e) =>
		`The receiving namespace of ${q(fieldName(e))} can't be used. ${det(e, "problem", "")}${e.details?.problem ? " " : ""}You can enter the receiving service’s namespace, or clear it to use the namespace of ${q(formName(e))}.`,
	SUBMITTED_CASE_CHANGE_WRAPPER: (e) =>
		`A group around a saved case change in ${q(formName(e))} has the ID case, so workers would read that group as a second case change. You can move the change to a group with another ID.`,
	INVALID_FIELD_ID: (e) => {
		const sentence = questionIdSentence(e, fieldName(e), "question");
		return sentence === undefined
			? `${q(fieldName(e))} in ${q(formName(e))} has an ID that won't work. Letters, numbers, underscores and hyphens all work, with a letter first.`
			: `${q(fieldName(e))} in ${q(formName(e))} needs another ID. ${sentence}`;
	},
	LOOKUP_SELECT_FILTER_TERM_NOT_ALLOWED: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} filters lookup choices with information that isn't available while choices are being built. Use lookup columns, fixed values, current-user/session values, or an eligible earlier answer.`,
	LOOKUP_SELECT_FILTER_FIELD_NOT_EARLIER: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} filters its choices using an answer that comes later in the form. Move the source question earlier or remove that dependency.`,
	LOOKUP_SELECT_FILTER_FIELD_REPEAT_SCOPE: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} filters its choices using a repeated answer from a different repetition context. Use a root answer or an earlier answer from the current or an enclosing repeat.`,
	QUERY_CHOICE_BINDING_INVALID: (e) =>
		e.details?.guidance ??
		"You can choose the row source and the values it supplies for each choice.",
	CASE_SELECT_SOURCE_INVALID: (e) => {
		if (e.details?.part === "single-select")
			return `${q(fieldName(e))} can offer all available cases when it lets workers choose one answer. You can change it to single select or choose a different source.`;
		if (e.details?.part === "sort")
			return `${q(fieldName(e))} uses a property that isn't available to order its choices. You can choose another property in the choice source settings.`;
		return `${q(fieldName(e))} needs a record type and label property that are available in this app. You can choose them in the choice source settings.`;
	},
	CASE_SELECT_FILTER_INVALID: (e) =>
		recordFindingCopy(e, `The choice filter of ${q(fieldName(e))}`) ??
		`${q(fieldName(e))} uses information that isn't available in its choice filter. You can use candidate records, the selected record, worker information, and earlier answers in the same form and repeat.`,
	CASE_SELECT_FILTER_NOT_ON_DEVICE: (e) =>
		`${q(fieldName(e))} uses a choice filter that can't run on a device. You can choose another comparison or calculation.`,
	LOOKUP_SELECT_FILTER_TYPE_ERROR: (e) =>
		recordFindingCopy(
			e,
			`The lookup-choice filter of ${q(fieldName(e))} in ${q(formName(e))}`,
		) ??
		`${q(fieldName(e))} in ${q(formName(e))} has a lookup-choice filter whose values don't fit the comparison. Adjust the referenced columns, values, or operator.`,
	LOOKUP_SELECT_FILTER_NOT_ON_DEVICE: (e) =>
		e.details?.reason === "datetime-base"
			? `${q(fieldName(e))} in ${q(formName(e))} filters its choices with a date and time calculation, but the time would be lost here. Use a whole date or choose another calculation.`
			: `${q(fieldName(e))} in ${q(formName(e))} filters its choices with a month or year calculation that isn't available here. Use seconds, minutes, hours, days, or weeks.`,

	// ── XPath / formula deep validation ──────────────────────────────
	INVALID_REF: (e) => {
		if (e.details?.identity === "choice")
			return `A formula on ${q(fieldName(e))} in ${q(formName(e))} uses a choice that ${q(det(e, "choiceFieldName", "that question"))} no longer has. You can choose one of its current choices.`;
		if (e.details?.identity === "wording")
			return `${formulaSubject(e)} reads wording that its form no longer has. You can read a question's current wording, or remove that read.`;
		if (e.details?.identity === "validation-message")
			return `${formulaSubject(e)} reads the validation message of ${q(det(e, "questionId", "a question"))}, which its form holds only while that question has a validation condition. You can give it a validation condition, or read other wording.`;
		if (e.details?.identity === "place")
			return `${formulaSubject(e)} reads a place level or a piece of place information that no longer exists. You can choose a current one, or remove that read.`;
		if (e.details?.identity === "worker-field")
			return `${formulaSubject(e)} ${undeclaredWorkerFieldSentence(e)}`;
		if (e.details?.identity === "worker-property-by-name")
			return `${formulaSubject(e)} ${workerPropertyByNameSentence(e)}`;
		if (e.details?.ref !== "/data")
			return `A formula on ${q(fieldName(e))} in ${q(formName(e))} points to a field that isn't here. Check for a typo, or a field that was renamed or removed.`;
		/* A Connect setting's formula belongs to the form, not a field. */
		return e.location.fieldId === undefined
			? `A CommCare Connect setting of ${q(formName(e))} reads the whole form, not a question. You can point it at a question, a group or a repeat instead.`
			: `A formula on ${q(fieldName(e))} in ${q(formName(e))} reads the whole form, not a question. You can point it at a question, a group or a repeat instead.`;
	},
	INVALID_CASE_REF: (e) =>
		`${q(fieldName(e))} in ${q(formName(e))} reads a case value this form can't get to. Check the spelling, or make sure a field actually saves it.`,
	INVALID_SEARCH_REF: (e) => {
		switch (e.details?.reason) {
			case "another-list":
				return `${q(fieldName(e))} in ${q(formName(e))} reads a search answer its other case list cannot supply. You can ask for the value in the form or stop offering the form from that list.`;
			case "not-forms-read-search":
				return `${q(fieldName(e))} in ${q(formName(e))} reads a search answer this form can't get to. Only a form in a menu whose forms read the search can read that menu's Search fields. You can turn Forms read the search back on, or read a question or a case property instead.`;
			case "form-link":
				return `A link from ${q(formName(e))} reads a search answer after the form has closed, where CommCare no longer holds it. You can save the answer to a question in the form and read that instead.`;
			default:
				return `${q(fieldName(e))} in ${q(formName(e))} reads a search answer this form can't get to. Only a form that opens after its menu's search can read that menu's Search fields.`;
		}
	},
	PROSE_EDITOR_ROUND_TRIP_LOSS: (e) =>
		`The text on ${q(fieldName(e))} in ${q(formName(e))} contains something the editor can't safely preserve. Re-enter its text and references.`,
	CYCLE: (e) => {
		/* A loop closed by a group's or repeat's display condition has no
		 * reference to remove on one of its edges, so that shape is named by
		 * its containment (the runner stamps the container and descendant);
		 * every other loop is one of references. `loop` is the runner's
		 * step-by-step reading of the cycle, with the form root trimmed. */
		const container = e.details?.container;
		const loop = det(e, "loop", "").replaceAll("/data/", "");
		if (container !== undefined) {
			const kind = det(e, "containerKind", "group");
			const inside = q(pathLeaf(det(e, "descendant", "a field")));
			return `In ${q(formName(e))}, whether the ${kind} ${q(pathLeaf(container))} shows depends, through a chain of references, on ${inside}, which sits inside it, so the ${kind} would control a value it depends on and nothing can settle. ${loop} Move ${inside} out of the ${kind}, or change one of those references so nothing inside the ${kind} feeds its display condition.`;
		}
		return `Some field formulas or lookup choices in ${q(formName(e))} depend on each other in a loop, so their values can't settle. ${loop} Remove one of the references to break it.`;
	},
	TYPE_ERROR: (e) =>
		e.details?.reason === "datetime-literal-precision"
			? `${formulaSubject(e)} has a time finer than a millisecond, and CommCare compares times to the millisecond. You can choose a time to the millisecond, second or minute.`
			: `A formula on ${q(fieldName(e))} in ${q(formName(e))} uses text where it needs a number, so the result might come out wrong. Check the values it's working with.`,
	XPATH_INCOMPATIBLE_VALUES: (e) => {
		switch (e.details?.reason) {
			case "date-datetime":
				return `${formulaSubject(e)} compares a date with a date and time. You can wrap the date and time in date() to compare days.`;
			case "datetime-ordering":
				return `${formulaSubject(e)} orders a date and time against something that isn't one. You can compare it with another date and time, or wrap it in date() to compare days.`;
			case "day-only-on-device": {
				const copy = dayOnlyCopy(e);
				return `${formulaSubject(e)} ${copy.asks}. ${copy.kept}${copy.consequence} ${copy.next}`;
			}
			case "clock-lost":
				return `${formulaSubject(e)} compares ${e.details?.clockSource === undefined ? "a value" : q(e.details.clockSource)}, which has kept only the day of a date and time, with a moment. You can compare the date and time from the question or value that first recorded it, or wrap both sides in date() to compare days.`;
			case "unreadable-datetime":
				return `${formulaSubject(e)} uses a value Nova can't read as a date and time. ${UNREADABLE_DATETIME_NEXT}`;
			case "datetime-equality":
				return `${formulaSubject(e)} compares a date and time with something that isn't one, so the two never match. You can compare it with another date and time, or check whether it's blank.`;
			default:
				return `${formulaSubject(e)} compares two kinds of information that don't line up. You can compare it with a value of the same kind instead.`;
		}
	},
	XPATH_MANY_VALUES: (e) =>
		e.details?.reason === "selected-cases"
			? `${formulaSubject(e)} reads every case chosen in ${q(det(e, "menuName", "its menu"))} where it needs one value. You can count or join them.`
			: e.details?.reason === "lookup-counts"
				? `${formulaSubject(e)} reads every lookup count where it needs one value. You can count the results or choose a position.`
				: e.details?.prose === "true"
					? `The text of ${q(fieldName(e))} in ${q(formName(e))} shows an answer from every entry of ${e.details?.repeatId === undefined ? "a repeat" : `the repeat ${q(e.details.repeatId)}`}, where it can show only one. You can move the question into the repeat, or show a hidden value that counts or joins the entries.`
					: `${formulaSubject(e)} reads an answer from every entry of ${e.details?.repeatId === undefined ? "a repeat" : `the repeat ${q(e.details.repeatId)}`} where it needs one value. You can count or join the entries, or read just one of them.`,
	XPATH_TIME_ORDERING: (e) => {
		const where =
			e.location.formName === undefined
				? `The ${det(e, "slot", "condition")} rule of ${q(det(e, "property", "a case property"))}`
				: e.location.fieldId === undefined
					? `A formula in ${q(formName(e))}`
					: `A formula on ${q(fieldName(e))} in ${q(formName(e))}`;
		return `${where} compares a time of day with before or after. CommCare compares these as numbers and a time is not one, so it would never be true. Compare a date instead, or check a time with equals.`;
	},

	// ── Lookup references ────────────────────────────────────────────
	LOOKUP_CONTEXT_UNAVAILABLE: () =>
		"Lookup data hasn't finished reconnecting yet. Wait a moment, then try that change again.",
	LOOKUP_TABLE_NOT_AVAILABLE: () =>
		"This setting uses a lookup table that isn't available in this Project. Choose an available table, or clear the setting.",
	LOOKUP_TAG_RESERVED_BY_RUNTIME: (e) =>
		e.details?.reservedWord !== undefined
			? `The export tag for ${q(det(e, "tableName", "this data table"))} contains ${e.details.reservedWord}, which CommCare reads as its own data. You can rename the export tag in Project data, then try again.`
			: `The export tag for ${q(det(e, "tableName", "this data table"))} is reserved by CommCare. You can rename the export tag in Project data, then try again.`,
	LOOKUP_PATH_NAME_UNAVAILABLE: (e) =>
		lookupPathNameSentence({
			name: e.details?.name,
			part: e.details?.part,
			issue: e.details?.issue,
			readableInWebApps: e.details?.readableInWebApps === "yes",
		}),
	LOOKUP_COLUMN_NOT_AVAILABLE: () =>
		"This setting uses a lookup column that isn't available anymore. Choose another column, or clear the setting.",
	LOOKUP_COLUMN_TYPE_MISMATCH: (e) =>
		`This setting needs ${det(e, "acceptedColumnTypes", "a different kind of")} data, but the selected lookup column contains ${det(e, "actualColumnType", "incompatible")} data. Choose a compatible column.`,
	LOOKUP_CELL_TEXT_CHANGED_BY_HQ: (e) => {
		const domain = e.details?.managedInDomain;
		return `The ${q(det(e, "columnLabel", "affected"))} column in ${q(det(e, "tableName", "this data table"))} has leading or trailing whitespace that CommCare HQ would remove. ${domain ? changedByHqManagedRemedy(domain) : "You can remove that whitespace in Project data."}`;
	},
	LOOKUP_CELL_TEXT_UNREPRESENTABLE: (e) => {
		if (e.details?.problem === "runtime-value-length") return e.message;
		const domain = e.details?.managedInDomain;
		return `The ${q(det(e, "columnLabel", "affected"))} column in ${q(det(e, "tableName", "the data table"))} contains characters Nova can't preserve. ${domain ? unrepresentableManagedRemedy(domain) : "You can remove them or retype the affected values in Project data."}`;
	},
	LOOKUP_QUESTION_READ_UNEDITABLE: (e) =>
		e.details?.problem === "bracket-filter"
			? questionChoiceReadSentence("bracket-filter")
			: e.details?.problem === "value-detail"
				? questionChoiceReadSentence("value-detail")
				: "This question reads its choices in a way the form editor can't keep. You can choose a column value or a row detail for its choices.",
	LOOKUP_SELECT_SOURCE_AMBIGUOUS: (e) =>
		`A choice in ${q(det(e, "tableName", "this data table"))} reads several values in one row. You can choose a position or a detail that matches a single value.`,
	LOOKUP_SELECT_SOURCE_VALUE_BLANK: (e) =>
		`A lookup-powered choice list uses ${det(e, "columnLabel", "a column")} for its saved values, but ${det(e, "offendingRowCount", "some")} row(s) in ${det(e, "tableName", "the lookup table")} leave it blank. ${selectSourceRowRemedy(e, "Fill in those rows", "another value column")}`,
	LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE: (e) =>
		`A lookup-powered choice list uses ${det(e, "columnLabel", "a column")} for its saved values, but ${det(e, "offendingRowCount", "some")} row(s) in ${det(e, "tableName", "the lookup table")} contain spaces or line breaks there. Saved values can't contain whitespace. ${selectSourceRowRemedy(e, "Tidy those rows", "another value column")}`,
	LOOKUP_SEARCH_ANDROID_DUPLICATE: () =>
		"Android can’t reopen this Search field when two choices share the selected value. You can change one value or filter the choices so only one appears at a time.",
	LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE: (e) =>
		`A lookup-powered choice list uses ${det(e, "columnLabel", "a column")} for its saved values, but ${det(e, "tableName", "the lookup table")} offers the same value in several rows a worker can see together. ${selectSourceRowRemedy(e, "Make the values unique", "another value column")}`,
	LOOKUP_SELECT_SOURCE_LABEL_BLANK: (e) =>
		`A lookup-powered choice list uses ${det(e, "columnLabel", "a column")} for its labels, but ${det(e, "offendingRowCount", "some")} row(s) in ${det(e, "tableName", "the lookup table")} leave it blank. ${selectSourceRowRemedy(e, "Fill in those rows", "another label column")}`,
	LOOKUP_SELECT_SOURCE_EMPTY: (e) => {
		const table = q(det(e, "tableName", "its data table"));
		const domain = e.details?.managedInDomain;
		const next = domain
			? selectSourceManagedRemedy(
					domain,
					"add rows to it",
					"another table for its choices",
				)
			: `You can add rows to ${table} in Project data, or choose another table for its choices.`;
		if (e.details?.ownerKind === "search-input") {
			const input = q(
				present(e.details.inputLabel ?? e.details.inputName, "this field"),
			);
			return `Search field ${input} gets its choices from ${table}, which has no rows, so a phone won't open its Search screen. ${next}`;
		}
		const form = e.location.formName ? ` in ${q(e.location.formName)}` : "";
		return `The question ${q(fieldName(e))}${form} gets its choices from ${table}, which has no rows, so a phone won't open it. ${next}`;
	},
	LOOKUP_CHOICE_FILTER_INVALID_PATH: (e) =>
		`The worker’s device can’t read a choice from “${det(e, "tableName", "this table")}”. You can check the filter, label, saved value and sort order against the earlier answers and source rows they use.`,
	LOOKUP_CHOICE_INDEX_UNOBSERVED: (e) =>
		`The choices from “${det(e, "tableName", "this table")}” depend on how CommCare HQ indexes it. You can reconnect to its project space to read the worker’s current data.`,
	LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED: (e) => {
		const table = det(e, "tableName", "this table");
		return det(e, "reason", "") === "answer-combinations"
			? `The choices from “${table}” depend on more combinations of earlier answers than Nova checks. Nova couldn’t verify which rows a worker can see together. You can review the question’s display conditions, filter and source rows.`
			: `Nova couldn’t verify which rows in “${table}” a worker can see together or whether each choice has a label and saved value. You can review the filter and the values each row supplies.`;
	},
	LOOKUP_WORKER_SOURCE_UNAVAILABLE: (e) =>
		det(e, "separable", "") === "yes"
			? `“${det(e, "tableName", "This table")}” needs a verified data source for this destination. You can prepare its table in the project space, or create a separate table on its page in Project data.`
			: `“${det(e, "tableName", "This table")}” needs a verified data source for this destination. You can prepare its table in the project space or refresh worker data in Project data.`,
	LOOKUP_FIXTURE_EXPORT_TOO_LARGE: () =>
		"This app references more lookup data than it can bundle at once. Shrink or split the largest lookup tables and try again.",
	LOOKUP_HQ_PUSH_TOO_LARGE: (e) => {
		const delivery = det(e, "delivery", "");
		const table = det(e, "tableName", "This table");
		if (delivery === "json-definition")
			return `The definition of “${table}” is too large for Nova to verify in CommCare HQ. You can prepare the table in the destination project space.`;
		if (delivery === "json")
			return `Nova can prepare up to 10,000 rows and 16 MiB of data per publish for tables that need individual row writes. You can prepare “${table}” in the destination project space.`;
		return "This app references more lookup data than CommCare HQ accepts in one upload. Shrink or split the largest lookup tables and try again.";
	},
	HQ_NESTED_SELECTION_UNREPRESENTABLE: (e) => {
		const named = (key: string, fallback: string) => {
			const name = det(e, key, "");
			return name ? q(name) : fallback;
		};
		const parent = named("sourceModuleName", "the parent menu");
		const child = named("targetModuleName", "this menu");
		const keeps =
			"Preview keeps this selection, and so does a CCZ for a project space the app is already published to.";
		if (det(e, "reason", "") === "smaller-child-maximum") {
			const sourceMaximum = det(e, "sourceMaximum", "the parent's limit");
			return `CommCare HQ can't yet keep the limit of ${det(e, "targetMaximum", "fewer")} selected cases in ${child} under ${parent}, which selects up to ${sourceMaximum}. You can raise the limit in ${child} to ${sourceMaximum} or more. ${keeps}`;
		}
		return `CommCare HQ can't yet find the cases for ${child} from several cases selected in ${parent}. You can set ${parent} to select one case. ${keeps}`;
	},
	LOOKUP_TAG_RESERVED_BY_HQ: (e) =>
		`CommCare HQ keeps the name ${det(e, "tag", "types")} for its own list of the tables in a workbook, so a table can't travel in one under it. A direct publish to CommCare HQ from Nova carries a table with no index and no row assignments under that tag. Otherwise you can rename the table's export tag in Project data, then try again.`,

	// ── Media (export boundary) ──────────────────────────────────────
	MEDIA_ASSET_NOT_FOUND: () =>
		"An attached media file is missing, it may have been deleted. Open the slot and pick another file, or clear it.",
	MEDIA_ASSET_NOT_READY: () =>
		"An attached media file hasn't finished uploading yet. Give it a moment, or clear the slot.",
	MEDIA_KIND_MISMATCH: (e) => {
		const kind = det(e, "expectedKind", "");
		return kind
			? `An attached file is the wrong type, this slot takes ${kind}. Swap it out, or clear the slot.`
			: "An attached file is the wrong type for its slot. Swap it out, or clear the slot.";
	},
	MEDIA_FORMAT_NOT_PLAYED: (e) => {
		if (det(e, "mediaFormat", "") === "unplayable") {
			return "An attached file can't play in any CommCare app. You can swap it out, or clear the slot.";
		}
		const [missing] = det(e, "missingPlatforms", "").split(",");
		return missing === "web-apps" || missing === "android"
			? `An attached file can't play ${inPlatform(missing)}, where this app runs. You can swap it for a file that plays there, or clear the slot.`
			: "An attached file can't play where this app runs. You can swap it for a file that plays there, or clear the slot.";
	},
	MEDIA_EXPORT_TOO_LARGE: () =>
		"This app has more media than it can export at once. Remove or shrink some attachments and try again.",
};

/** The line shown when a finding has no builder — an `oracle` code, which
 *  `runValidation` never emits, or a code retired off a historical event
 *  log. Either way it's a Nova-side problem, not something the user
 *  authored, so the copy says so instead of leaking wire detail. */
const GENERIC_INTERNAL =
	"Something went wrong preparing your app. This is on our end. Try again, and let us know if it keeps happening.";

/**
 * Render a validator finding as the concise builder-surface line. The SA
 * and logs keep `err.message`; this is the user's voice.
 */
export function userFacingError(err: ValidationError): string {
	/* Only the table's own entries render: a code outside it (one retired off
	 * a historical event log) reads the generic line, never a member every
	 * object inherits. */
	const build = Object.hasOwn(USER_MESSAGE_BY_CODE, err.code)
		? USER_MESSAGE_BY_CODE[err.code]
		: undefined;
	return build === undefined ? GENERIC_INTERNAL : build(err);
}

/** Render a list of findings to their user lines, in order. */
export function userFacingErrors(errors: readonly ValidationError[]): string[] {
	return errors.map(userFacingError);
}

/**
 * The line a picker or menu shows beside a choice it will not offer.
 *
 * Not `describeCommitFindings`: that is the commit-REJECTION report,
 * past tense about an attempt, framed with "nothing was changed", and
 * multi-line. A withheld choice was never attempted — the question is
 * asked while the item is still being drawn — so that frame describes
 * something that did not happen, in a span that collapses its newlines
 * into the middle of a sentence. And not the whole list either: an item
 * has room for one line, and the author fixes one thing at a time.
 *
 * The first finding in the builder's own voice, which is also what
 * `useBlueprintMutations` says when a dispatch really is refused — so a
 * disabled choice and the refusal it spares the author agree.
 */
export function offeredChoiceRefusal(
	findings: readonly ValidationError[],
): string {
	const first = findings[0];
	return first === undefined
		? "This choice isn't available here."
		: userFacingError(first);
}
