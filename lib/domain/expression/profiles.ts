import type { CasePropertyDataType } from "../casePropertyTypes";
import type { Uuid } from "../uuid";
import type { SearchInputDecl } from "./context";
import {
	type ExpressionSlotName,
	siteFacts,
	slotSite,
} from "./vocabulary/sites";

export type RuleSet = "record" | "form";
export type ExpressionTarget = "XF" | "SU" | "HQ" | "CS" | "PG" | "PV";
export type Expectation =
	| { readonly kind: "condition" }
	| {
			readonly kind: "value";
			readonly type?: CasePropertyDataType;
			readonly many?: true;
	  }
	| {
			readonly kind: "assignment";
			readonly destinations: readonly CasePropertyDataType[];
			/** A marked case leaf submits its scalar as text and has no
			 * catalog type to assign to. Storage representation rules apply. */
			readonly submittedText?: true;
			/** A case's name, owner or ID. A calculation must supply text
			 * or a choice. A Basic update can name a question itself. */
			readonly identifierText?: true;
			/** A Basic update can take the submitted text of a question directly. */
			readonly basicAnswer?: true;
			/** A write in a block whose own type change may leave its case
			 * under a type that declares the property a number beside one
			 * that holds it as text (`caseTypeFormula.ts::
			 * textHeldBesideNumber`): a text value keeps its text on each. */
			readonly textBesideNumber?: true;
	  }
	/** A repeat's count: a whole number, `int` or a read of a single select
	 * whose inline choices are whole numbers (`typeChecker.ts::repeatCountErrors`). */
	| { readonly kind: "repeat-count" };
export interface SlotProfile {
	readonly ruleSet: RuleSet;
	readonly targets: ReadonlySet<ExpressionTarget>;
	readonly expectation: Expectation;
	readonly scope:
		| "form"
		| "session"
		| "global"
		| "case"
		| "table"
		| "submission";
	readonly caseData: boolean;
	readonly formAnswers: boolean;
	readonly searchInputs: readonly SearchInputDecl[];
	readonly operationIds: ReadonlySet<Uuid>;
	/** The type of the case selected for this iteration of a several-case change. */
	readonly selectedCaseRowType?: string;
	/** The owner values (`acting-user`, `unowned`, a fixed place, an owner's
	 * place at a level): a case change's owner. */
	readonly ownerValues: boolean;
	/** The submitting worker (`acting-user`) as a value: a case change's
	 * owner, and the worker it records. */
	readonly actingUser: boolean;
	/** The `case-list-search-text` arm: a form's questions and Connect
	 * settings, which Core evaluates with the entry's session data. */
	readonly caseListSearchText: boolean;
	/** The ordered companion lookup counts (`case-list-lookup-counts`): a
	 * form's own logic and the session expressions its entry runs on the same
	 * frame, its opening values and its links (Core
	 * `SessionInstanceBuilder.addUserQueryData` writes one node per frame step
	 * holding a callout result, whatever the expression reading the session). */
	readonly caseListLookupCounts: boolean;
	/** HQ binds the detail locale variable only when it builds a calculated column. */
	readonly detailLanguage: boolean;
	/** `window_width`: only a slot CommCare evaluates while a menu or a list
	 * loads, the one request HQ's Web Apps client sends the width with
	 * (`formplayer/menus/api.js`); a form request carries none, and a fresh
	 * form's bare read of the absent node throws (`SessionContextRuntimeTest`). */
	readonly windowWidth: boolean;
	/** A `capture-link` may stand as the slot's whole value: the value a case
	 * change saves (`writes[].value`), the one place a captured file reaches a
	 * case, as the link to it. */
	readonly captureLinkWholeValue: boolean;
}

export function slotProfile(
	ruleSet: RuleSet,
	scope: SlotProfile["scope"],
	targets: readonly ExpressionTarget[],
	expectation: Expectation,
	facts: Partial<
		Pick<
			SlotProfile,
			| "caseData"
			| "formAnswers"
			| "searchInputs"
			| "operationIds"
			| "selectedCaseRowType"
			| "ownerValues"
			| "actingUser"
			| "caseListSearchText"
			| "caseListLookupCounts"
			| "detailLanguage"
			| "windowWidth"
			| "captureLinkWholeValue"
		>
	> = {},
): SlotProfile {
	return {
		ruleSet,
		scope,
		targets: new Set(targets),
		expectation,
		caseData: scope === "case" || scope === "submission" || ruleSet === "form",
		formAnswers: scope === "form" || scope === "submission",
		searchInputs: [],
		operationIds: new Set(),
		ownerValues: false,
		actingUser: false,
		caseListSearchText: false,
		caseListLookupCounts: false,
		detailLanguage: false,
		windowWidth: false,
		captureLinkWholeValue: false,
		...facts,
	};
}

/** Both constraints evaluate over the Search screen and the worker's restore. */
export function isSearchPromptConstraint(slot: ExpressionSlotName): boolean {
	return slotSite(slot) === "search-prompt-check";
}

/** The query manager adds the current answer instance and its legacy alias
 * for assertions and for parameters sent to HQ. A starting value runs before
 * that instance is populated. */
export function readsCurrentSearchAnswers(slot: ExpressionSlotName): boolean {
	return isSearchPromptConstraint(slot) || slotSite(slot) === "server-search";
}

/** Expressions the device evaluates on a Search prompt against its current
 * restore. */
export function isSearchPromptDeviceExpression(
	slot: ExpressionSlotName,
): boolean {
	return siteFacts(slot).devicePrompt;
}

/** A slot only CommCare's server search and Postgres read, which no device
 * evaluates: today an advanced search input's condition. */
export function serverOnlySearchSlot(profile: SlotProfile): boolean {
	return (
		profile.targets.has("CS") &&
		!profile.targets.has("SU") &&
		!profile.targets.has("XF")
	);
}
