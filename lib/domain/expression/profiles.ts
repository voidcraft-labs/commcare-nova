import type { CasePropertyDataType } from "../casePropertyTypes";
import type { Uuid } from "../uuid";
import type { SearchInputDecl } from "./context";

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
			/** A case's name, owner or id rather than a property: it takes text
			 * and a choice alone, never the text of a number or a date
			 * (`ruleSets.ts::isWriteAssignable`'s allowance into text). */
			readonly identifierText?: true;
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
	readonly ownerValues: boolean;
	readonly patternMatching: boolean;
	/** `here()` has a handler only where a case list or detail installs one
	 * (Formplayer `MenuSessionRunnerService.java::addHereFuncHandler`, Android
	 * `EntitySelectActivity.getHereFunctionHandler`); no form context does. */
	readonly here: boolean;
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
			| "patternMatching"
			| "here"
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
		patternMatching: false,
		here: false,
		caseListSearchText: false,
		caseListLookupCounts: false,
		detailLanguage: false,
		windowWidth: false,
		captureLinkWholeValue: false,
		...facts,
	};
}

/** Both constraints evaluate over the Search screen and the worker's restore. */
export function isSearchPromptConstraint(slot: string): boolean {
	return (
		slot === "search_input_required_when" ||
		slot === "search_input_validation_rule"
	);
}

/** Expressions the device evaluates on a Search prompt against its current restore. */
export function isSearchPromptDeviceExpression(slot: string): boolean {
	return (
		isSearchPromptConstraint(slot) ||
		slot === "search_input_default" ||
		slot === "search_input_hidden_value"
	);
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
