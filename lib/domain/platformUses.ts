// lib/domain/platformUses.ts
//
// The detectors over a document: every use of a platform feature
// (`platforms.ts::PLATFORM_FEATURES`), with the owner the use belongs to and
// the site it sits at. The platform rule refuses the structural uses a
// declared platform cannot run, the checker refuses the expression leaves,
// and `contentRunsOn` reduces the same uses to the platforms the content
// allows: what `buildDoc` derives for a fixture, what the declaration planner
// (`lib/doc/platformDeclaration.ts`) declares, and what publish names as a
// narrowing.
//
// Every detector reads a document the gate admitted. Uses come in document
// order: the app's own, then each module in `moduleOrder` (its own uses, its
// columns, its Search fields, then each form in `formOrder` with the form's
// uses and its fields depth first), then each entry point. Within one owner,
// uses follow `PLATFORM_FEATURE_IDS` order.

import {
	formCaseSelections,
	formSelectionShowsConfirm,
	menuEmittedAdvanced,
	menuEntriesAreAdvanced,
} from "./advancedEntryDatums";
import { afterSubmitCanGoHome } from "./afterSubmit";
import { documentAnswer } from "./answers";
import type { BlueprintDoc } from "./blueprint";
import { advancedCaseIndexNeedsAndroid } from "./caseOperationIdentifiers";
import { advancedCasePropertyNeedsAndroid } from "./casePropertyName";
import {
	type EntryPointTarget,
	entryPointInventory,
	listedFormLinkPause,
} from "./entryPoints";
import { orderedCompanionResultUse } from "./expression/companionResult";
import {
	type ExpressionContext,
	type LookupTypeIndex,
	slotContext,
} from "./expression/context";
import {
	readsCurrentSearchAnswers,
	serverOnlySearchSlot,
} from "./expression/profiles";
import {
	androidNeedsEarlierSearchAnswers,
	reachesSearchAnswer,
} from "./expression/searchAnswerReads";
import { walkSearchRuntimeValues } from "./expression/searchRuntimeValues";
import { scalarDataType, typeOf } from "./expression/typeChecker";
import {
	type CheckPath,
	type Expression,
	isSearchChoiceSlot,
	type SlotContextRef,
} from "./expression/types";
import { slotSite } from "./expression/vocabulary/sites";
import { walkExpression } from "./expression/walk";
import { proseReadSlotRef, proseSurfaceTemplates } from "./expressionSource";
import { choiceDisplayFeatures, fieldDisplayValues } from "./fieldDisplay";
import type { Field } from "./fields";
import {
	inlineOptionsOf,
	isDeviceCaseOptionsSource,
} from "./fields/selectOptionsSource";
import { CASE_LOADING_FORM_TYPES, formBehaviorRoles } from "./forms";
import { generatedWordingId } from "./generatedWording";
import { basicMenuSelectionPath, menuFormUuidsOf } from "./listedForms";
import {
	effectiveAppLocalization,
	languageEntries,
	makeTranslationUnitId,
	translationSourceFingerprint,
	translationSourceFingerprintsEqual,
} from "./localization";
import { caseListRegistrationReturnOf } from "./menuForms";
import { menuScreenOf } from "./menuScreens";
import {
	caseSelectionCardinality,
	columnOnList,
	columnSortLabelShows,
	effectiveCaseSearchConfig,
	isHiddenSearchInput,
	isVisibleSearchInput,
	type Module,
	moduleFormsReadSearch,
	moduleHasCaseListMenuItem,
	moduleSearchWorkflow,
	SEARCH_LABEL_KEY_PATTERN,
	type SearchInputDef,
	searchHeadingWordingKeys,
	searchOpensOnList,
	searchScreenTitleText,
	tileCellFor,
	tileCellIsGroupBody,
	tileCellOnlyOnAndroid,
	tileGroupingNeedsWebApps,
} from "./modules";
import { holdsLabelOnlyMedia } from "./multimedia";
import {
	declaredPlatforms,
	expressionLeafFeature,
	PLATFORM_FEATURE_IDS,
	PLATFORM_FEATURES,
	PLATFORMS,
	type Platform,
	type PlatformFeatureId,
	type PlatformTargetCondition,
	TARGET_CONDITIONED_FEATURES,
	unavailablePlatform,
} from "./platforms";
import { nameNeedsWebApps } from "./portableName";
import { firstMenuCaseRead } from "./postSubmit";
import { expressionSlotValues } from "./referenceSlots";
import {
	searchResultCalculationNeedsWebApps,
	searchResultNeedsWebApps,
} from "./searchResultDetail";
import {
	answerRequiresAndroid,
	submittedElementNameNeedsAndroid,
} from "./submittedAnswerName";
import type { Uuid } from "./uuid";

export type PlatformFeatureOwner =
	| { readonly kind: "app" }
	| { readonly kind: "module"; readonly moduleUuid: Uuid }
	| {
			readonly kind: "form";
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
	  }
	| {
			readonly kind: "field";
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
			readonly fieldUuid: Uuid;
	  }
	| {
			readonly kind: "option";
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
			readonly fieldUuid: Uuid;
			readonly optionUuid: Uuid;
	  }
	| {
			readonly kind: "column";
			readonly moduleUuid: Uuid;
			readonly columnUuid: Uuid;
	  }
	| {
			readonly kind: "search-input";
			readonly moduleUuid: Uuid;
			readonly inputUuid: Uuid;
	  }
	| { readonly kind: "entry-point"; readonly target: EntryPointTarget };

export type PlatformFeatureSite =
	/** A document path from the owner, as the table's detector names it. */
	| { readonly kind: "slot"; readonly slot: string }
	/** An expression node: its slot and the path to it inside the stored tree. */
	| {
			readonly kind: "expression";
			readonly ref: SlotContextRef;
			readonly path: CheckPath;
	  };

export interface PlatformFeatureUse {
	readonly feature: PlatformFeatureId;
	readonly owner: PlatformFeatureOwner;
	readonly site: PlatformFeatureSite;
}

const FEATURE_ORDER: ReadonlyMap<PlatformFeatureId, number> = new Map(
	PLATFORM_FEATURE_IDS.map((id, index) => [id, index]),
);

const EXPRESSION_FEATURES: ReadonlySet<PlatformFeatureId> = new Set(
	PLATFORM_FEATURE_IDS.filter(
		(id) => PLATFORM_FEATURES[id].channel === "expression",
	),
);

/** The functions a `call` node is a feature by, alone. */
const CALL_FEATURES: ReadonlyMap<string, PlatformFeatureId> = new Map([
	["random", "random-and-unique-id"],
	["uuid", "random-and-unique-id"],
	["sleep", "pause"],
	["json-property", "json-property"],
	["lower-case", "case-conversion"],
	["upper-case", "case-conversion"],
	["replace", "text-pattern"],
]);

/**
 * The features whose platform notes describe form logic, which Web Apps works
 * out again each time the worker answers a question: `random()`, `uuid()` and
 * `sleep()`. In a case list's filter and calculated sort both platforms
 * evaluate them once for each case as the list loads (`NodeEntityFactory`
 * on Android, Formplayer's entity loader in Web Apps), so those notes would
 * be false there; the notes beside the filter and the sort say what differs
 * (`CaseAvailabilityComposer.tsx`, `SortPriorityStack.tsx`).
 */
const FORM_LOGIC_FEATURES: ReadonlySet<PlatformFeatureId> = new Set([
	"random-and-unique-id",
	"pause",
]);

/** Whether a slot is a case list's filter or calculated sort, which a device
 *  evaluates once for each case as the list loads. */
function evaluatedPerListedCase(ref: SlotContextRef): boolean {
	const site = slotSite(ref.slot);
	return site === "detail-node-test" || site === "detail-order";
}

/** The session context fields a term is a feature by. */
const SESSION_CONTEXT_FEATURES: ReadonlyMap<string, PlatformFeatureId> =
	new Map([
		["deviceid", "device-id"],
		["appversion", "app-version"],
		["drift", "clock-drift"],
		["applanguage", "app-language"],
	]);

/** A property can be a bare operand or the leaf of a term expression.
 * Visit each through its term once, at the path shared with its wrapper. */
function walkPlatformNodes(
	expression: Expression,
	visit: (node: Expression, path: CheckPath) => void,
) {
	walkExpression(expression, {
		visitExpression(node, path) {
			if (node.kind !== "term") visit(node, path);
		},
		visitTerm(term, path) {
			visit({ kind: "term", term }, path);
		},
	});
}

/** HQ evaluates a Search row on the server. The device parses only the
 * values it supplies to that row. The declaration planner and reader must
 * count exactly the same paths, including bare operands. */
function walkDeviceNodes(
	expression: Expression,
	context: ExpressionContext,
	visit: (
		node: Expression,
		path: CheckPath,
		context: ExpressionContext,
	) => void,
) {
	if (!serverOnlySearchSlot(context.profile)) {
		walkPlatformNodes(expression, (node, path) => visit(node, path, context));
		return;
	}
	walkSearchRuntimeValues(
		expression,
		context,
		(runtime, valueContext, valuePath) => {
			const device: ExpressionContext = { ...valueContext, runsOnDevice: true };
			walkPlatformNodes(runtime, (node, path) =>
				visit(node, [...valuePath, ...path], device),
			);
		},
	);
}

/** A query across case types keeps its child step by the stored name.
 * Include those reads in the declaration and in HQ bring-in. The expression
 * checker enforces the same alphabet at the device read. */
function deviceLeafFeature(node: Expression): PlatformFeatureId | undefined {
	if (
		node.kind === "term" &&
		node.term.kind === "restored-property" &&
		!node.term.attribute &&
		nameNeedsWebApps(node.term.name)
	)
		return "web-case-property-read";
	return expressionLeafFeature(node);
}

export function readsWebOnlyCaseProperty(
	expression: Expression,
	context: ExpressionContext,
): boolean {
	let found = false;
	walkDeviceNodes(expression, context, (node) => {
		if (!found && deviceLeafFeature(node) === "web-case-property-read")
			found = true;
	});
	return found;
}

/** The features one expression node is on its own, without typing. */
function contextFreeFeatures(node: Expression): PlatformFeatureId[] {
	const found: PlatformFeatureId[] = [];
	const leaf = deviceLeafFeature(node);
	if (leaf !== undefined) found.push(leaf);
	switch (node.kind) {
		case "now":
			found.push("now");
			break;
		case "today":
			found.push("today");
			break;
		case "matches-pattern":
			found.push("text-pattern");
			break;
		case "term": {
			if (node.term.kind === "session-context") {
				const feature = SESSION_CONTEXT_FEATURES.get(node.term.field);
				if (feature !== undefined) found.push(feature);
			}
			break;
		}
		case "call": {
			const feature = CALL_FEATURES.get(node.fn);
			if (feature !== undefined) found.push(feature);
			break;
		}
		default:
			break;
	}
	return found;
}

/** The argument a `date-as-number` use would read as a number, if the node
 * is such a read: a `call` of `int` or `number`, or a `double` arm. */
function numberReadArgument(node: Expression): Expression | undefined {
	if (node.kind === "call" && (node.fn === "int" || node.fn === "number"))
		return node.args[0];
	if (node.kind === "double") return node.value;
	return undefined;
}

/** Whether a node may be a wanted feature, decided without its context, so
 * a slot builds a typing context only where one of its nodes may be. */
function mayBeWanted(
	node: Expression,
	wanted: (feature: PlatformFeatureId) => boolean,
): boolean {
	return (
		contextFreeFeatures(node).some(wanted) ||
		(wanted("date-as-number") && numberReadArgument(node) !== undefined)
	);
}

/** The features one expression node is, read in its slot's context. */
function nodeFeatures(
	node: Expression,
	ctx: ExpressionContext,
	wanted: (feature: PlatformFeatureId) => boolean,
): PlatformFeatureId[] {
	const found = contextFreeFeatures(node).filter(wanted);
	const argument = numberReadArgument(node);
	if (
		argument !== undefined &&
		wanted("date-as-number") &&
		readsADate(argument, ctx)
	)
		found.push("date-as-number");
	return found;
}

function readsADate(argument: Expression, ctx: ExpressionContext): boolean {
	const data = scalarDataType(typeOf(argument, ctx)?.data);
	return data === "date" || data === "datetime";
}

function slotUse(
	feature: PlatformFeatureId,
	owner: PlatformFeatureOwner,
	slot: string,
): PlatformFeatureUse {
	return { feature, owner, site: { kind: "slot", slot } };
}

/** Each owner's uses, sorted by feature (stable, so uses of one feature keep
 * the order their slots were walked in). */
function inFeatureOrder(uses: PlatformFeatureUse[]): PlatformFeatureUse[] {
	return uses
		.map((use, index) => ({ use, index }))
		.sort(
			(a, b) =>
				(FEATURE_ORDER.get(a.use.feature) ?? 0) -
					(FEATURE_ORDER.get(b.use.feature) ?? 0) || a.index - b.index,
		)
		.map(({ use }) => use);
}

/** Every use in the document of the named features (all when omitted), in document order. */
export function platformFeatureUses(
	doc: BlueprintDoc,
	options: {
		readonly features?: ReadonlySet<PlatformFeatureId>;
		/** The structural gate checks slots, even for a feature that also
		 * occurs in expressions. The checker owns the expression leaves. */
		readonly structuralOnly?: boolean;
		readonly activeSearchValidationCaptions?: (
			module: Uuid,
		) => ReadonlySet<Uuid>;
		readonly lookupTables?: LookupTypeIndex;
	} = {},
): PlatformFeatureUse[] {
	const features = options.features;
	const wanted = (feature: PlatformFeatureId) =>
		features === undefined || features.has(feature);
	const walksExpressions =
		!options.structuralOnly && [...EXPRESSION_FEATURES].some(wanted);

	/** The expression uses one owner's stored slots hold, each with the owner
	 * its slot belongs to. */
	const expressionUses = (
		carrier: {
			readonly entity: "field" | "form" | "module";
			readonly uuid: Uuid;
		},
		ownerOf: (ref: SlotContextRef) => PlatformFeatureOwner,
	): PlatformFeatureUse[] => {
		if (!walksExpressions) return [];
		const uses: PlatformFeatureUse[] = [];
		// A single case read in wording is a reference part. Only calculated
		// parts reach expressionSlotValues, including in current translations.
		if (carrier.entity === "field" && wanted("web-case-property-read")) {
			const field = doc.fields[carrier.uuid];
			if (field) {
				for (const read of proseSurfaceTemplates(field, doc)) {
					for (const part of read.template.parts) {
						if (part.kind !== "case-ref" || !nameNeedsWebApps(part.property))
							continue;
						const ref = proseReadSlotRef(field, read);
						if (ref)
							uses.push({
								feature: "web-case-property-read",
								owner: ownerOf(ref),
								site: { kind: "expression", ref, path: [] },
							});
					}
				}
			}
		}
		for (const value of expressionSlotValues(doc, carrier)) {
			if (
				wanted("earlier-search-answers") &&
				value.ref.entity === "module" &&
				(isSearchChoiceSlot(value.ref.slot) ||
					readsCurrentSearchAnswers(value.ref.slot)) &&
				reachesSearchAnswer(
					value.expression,
					"earlier",
					slotSite(value.ref.slot) === "server-search",
				)
			) {
				const context = slotContext(doc, value.ref, options.lookupTables);
				if (
					context &&
					androidNeedsEarlierSearchAnswers(value.expression, context)
				)
					uses.push({
						feature: "earlier-search-answers",
						owner: ownerOf(value.ref),
						site: { kind: "expression", ref: value.ref, path: [] },
					});
			}
			if (
				wanted("case-list-lookup-count") ||
				wanted("case-list-lookup-optional-counts")
			) {
				const use = orderedCompanionResultUse(value.expression);
				if (use !== undefined) {
					const feature =
						use === "optional"
							? "case-list-lookup-optional-counts"
							: "case-list-lookup-count";
					if (wanted(feature))
						uses.push({
							feature,
							owner: ownerOf(value.ref),
							site: { kind: "expression", ref: value.ref, path: [] },
						});
				}
			}
			let candidate = false;
			walkPlatformNodes(value.expression, (node) => {
				if (!candidate && mayBeWanted(node, wanted)) candidate = true;
			});
			if (!candidate) continue;
			const owner = ownerOf(value.ref);
			const perListedCase = evaluatedPerListedCase(value.ref);
			const visit = (
				node: Expression,
				path: CheckPath,
				nodeCtx: ExpressionContext,
			) => {
				for (const feature of nodeFeatures(node, nodeCtx, wanted))
					if (!(perListedCase && FORM_LOGIC_FEATURES.has(feature)))
						uses.push({
							feature,
							owner,
							site: { kind: "expression", ref: value.ref, path },
						});
			};
			const context = slotContext(doc, value.ref, options.lookupTables);
			if (context === undefined) continue;
			walkDeviceNodes(value.expression, context, visit);
		}
		return uses;
	};

	const out: PlatformFeatureUse[] = [];
	const checksAutomaticLists =
		wanted("auto-select-confirm") &&
		Object.values(doc.modules).some((module) => module.autoSelectSingle);
	const app: PlatformFeatureOwner = { kind: "app" };
	const appUses: PlatformFeatureUse[] = [];
	if (doc.connectRoles.length > 0) {
		if (wanted("connect-app"))
			appUses.push(slotUse("connect-app", app, "connectRoles"));
		if (wanted("connect-location-capture"))
			appUses.push(slotUse("connect-location-capture", app, "connectRoles"));
	}
	if (wanted("menu-layout")) {
		if (doc.appSettings.firstMenuLayout === "grid")
			appUses.push(slotUse("menu-layout", app, "appSettings.firstMenuLayout"));
		if (doc.appSettings.formMenuLayout !== undefined)
			appUses.push(slotUse("menu-layout", app, "appSettings.formMenuLayout"));
	}
	if (
		doc.connectRoles.length === 0 &&
		doc.appSettings.captureLocation &&
		wanted("connect-location-capture")
	)
		appUses.push(
			slotUse("connect-location-capture", app, "appSettings.captureLocation"),
		);
	if (doc.logo !== undefined && wanted("app-logo"))
		appUses.push(slotUse("app-logo", app, "logo"));
	if (
		doc.appSettings.requiredAndroidApps?.length &&
		wanted("required-android-apps")
	)
		appUses.push(
			slotUse("required-android-apps", app, "appSettings.requiredAndroidApps"),
		);
	if (doc.appSettings.showSavedForms && wanted("saved-forms"))
		appUses.push(slotUse("saved-forms", app, "appSettings.showSavedForms"));
	if (doc.appSettings.showIncompleteForms && wanted("incomplete-forms"))
		appUses.push(
			slotUse("incomplete-forms", app, "appSettings.showIncompleteForms"),
		);
	out.push(...inFeatureOrder(appUses));

	const readFirstMenuCase = firstMenuCaseRead(doc);
	const firstMenuCaseOnRoute = (moduleUuid: Uuid) => {
		if (!wanted("first-menu-previous") || !readFirstMenuCase()) return false;
		const parent = doc.modules[moduleUuid]?.parentModuleUuid;
		return (
			menuScreenOf(doc, moduleUuid).kind === "first-menu" ||
			(parent !== undefined && menuScreenOf(doc, parent).kind === "first-menu")
		);
	};
	for (const moduleUuid of doc.moduleOrder) {
		const module = doc.modules[moduleUuid];
		if (module === undefined) continue;
		out.push(
			...moduleUses(
				doc,
				moduleUuid,
				module,
				wanted,
				expressionUses,
				searchTitleTranslated(doc, moduleUuid),
				options.activeSearchValidationCaptions,
			),
		);
		if (
			module.caseListRegistrationForm?.kind === "always" &&
			firstMenuCaseOnRoute(moduleUuid) &&
			caseListRegistrationReturnOf(doc, moduleUuid)?.kind === "new-case"
		) {
			out.push(
				slotUse(
					"first-menu-previous",
					{ kind: "module", moduleUuid },
					"caseListRegistrationForm",
				),
			);
		}
		for (const formUuid of doc.formOrder[moduleUuid] ?? []) {
			const form = doc.forms[formUuid];
			if (form === undefined) continue;
			const formOwner: PlatformFeatureOwner = {
				kind: "form",
				moduleUuid,
				formUuid,
			};
			const formUses: PlatformFeatureUse[] = [];
			if (wanted("form-submit-wording") && form.submitLabel !== undefined)
				formUses.push(slotUse("form-submit-wording", formOwner, "submitLabel"));
			if (
				wanted("form-submission-confirmation") &&
				form.submissionConfirmation !== undefined
			)
				formUses.push(
					slotUse(
						"form-submission-confirmation",
						formOwner,
						"submissionConfirmation",
					),
				);
			if (checksAutomaticLists && menuEmittedAdvanced(doc, moduleUuid)) {
				for (const [index, choice] of formCaseSelections(
					doc,
					formUuid,
				).entries()) {
					if (
						choice.source.kind === "choose" &&
						doc.modules[choice.source.module]?.autoSelectSingle &&
						formSelectionShowsConfirm(doc, formUuid, index)
					)
						formUses.push(
							slotUse(
								"auto-select-confirm",
								formOwner,
								`caseSelections[${choice.uuid}]`,
							),
						);
				}
			}
			if (wanted("answer-name-requires-android")) {
				const lockedPaths = [
					...(form.ownClosePlacement ? [form.ownClosePlacement.path] : []),
					...(form.caseOperations ?? []).flatMap((op) =>
						op.placement?.kind === "save-to-case" ? [op.placement.path] : [],
					),
				];
				if (
					lockedPaths.some((path) =>
						path.some((name) => answerRequiresAndroid(name)),
					)
				)
					formUses.push(
						slotUse(
							"answer-name-requires-android",
							formOwner,
							"caseOperations",
						),
					);
			}
			if (
				wanted("answer-root-name-requires-android") &&
				form.dataRootName !== undefined &&
				submittedElementNameNeedsAndroid(form.dataRootName)
			)
				formUses.push(
					slotUse(
						"answer-root-name-requires-android",
						formOwner,
						"dataRootName",
					),
				);
			if (wanted("advanced-index-name-requires-android")) {
				for (const operation of form.caseOperations ?? []) {
					for (const [index, link] of (operation.links ?? []).entries())
						if (advancedCaseIndexNeedsAndroid(link.identifier))
							formUses.push(
								slotUse(
									"advanced-index-name-requires-android",
									formOwner,
									`caseOperations[${operation.uuid}].links[${index}]`,
								),
							);
					for (const [index, write] of (operation.writes ?? []).entries())
						if (
							write.via?.some((step) =>
								advancedCaseIndexNeedsAndroid(step.identifier),
							)
						)
							formUses.push(
								slotUse(
									"advanced-index-name-requires-android",
									formOwner,
									`caseOperations[${operation.uuid}].writes[${index}]`,
								),
							);
				}
			}

			if (wanted("advanced-case-property-name-requires-android"))
				for (const operation of form.caseOperations ?? [])
					for (const [index, write] of (operation.writes ?? []).entries())
						if (advancedCasePropertyNeedsAndroid(write.property))
							formUses.push(
								slotUse(
									"advanced-case-property-name-requires-android",
									formOwner,
									`caseOperations[${operation.uuid}].writes[${index}]`,
								),
							);

			if (wanted("web-case-preload"))
				for (const row of form.openingAssignments ?? [])
					if (nameNeedsWebApps(row.property))
						formUses.push(
							slotUse(
								"web-case-preload",
								formOwner,
								`openingAssignments[${row.uuid}]`,
							),
						);

			if (wanted("after-submit-home") && afterSubmitCanGoHome(doc, formUuid))
				formUses.push(
					slotUse(
						"after-submit-home",
						formOwner,
						form.formLinks === undefined ? "postSubmit" : "otherwise",
					),
				);
			if (wanted("first-menu-previous") && readFirstMenuCase()) {
				const atHome = menuScreenOf(doc, moduleUuid).kind === "first-menu";
				const staticUsesCase = (destination: string | undefined) =>
					(destination === "previous" && atHome) ||
					(destination === "module" &&
						!atHome &&
						firstMenuCaseOnRoute(moduleUuid));
				const linkUsesCase = (
					link:
						| NonNullable<typeof form.formLinks>[number]
						| Extract<NonNullable<typeof form.otherwise>, { kind: "link" }>,
				) =>
					firstMenuCaseOnRoute(
						link.target.type === "this-form"
							? moduleUuid
							: link.target.moduleUuid,
					);
				if (!form.formLinks && staticUsesCase(form.postSubmit))
					formUses.push(
						slotUse("first-menu-previous", formOwner, "postSubmit"),
					);
				if (form.formLinks?.some(linkUsesCase))
					formUses.push(slotUse("first-menu-previous", formOwner, "formLinks"));
				if (
					form.otherwise &&
					(form.otherwise.kind === "link"
						? linkUsesCase(form.otherwise)
						: staticUsesCase(form.otherwise.destination))
				)
					formUses.push(slotUse("first-menu-previous", formOwner, "otherwise"));
			}
			// Two destinations are two frames; an otherwise beside an
			// every-time destination needs a destination that may not run.
			if (
				wanted("after-submit-several-destinations") &&
				(form.formLinks?.length ?? 0) >= 2
			)
				formUses.push(
					slotUse("after-submit-several-destinations", formOwner, "formLinks"),
				);
			if (form.badge !== undefined && wanted("menu-badge"))
				formUses.push(slotUse("menu-badge", formOwner, "badge"));
			if (form.captureLocation && wanted("connect-location-capture"))
				formUses.push(
					slotUse("connect-location-capture", formOwner, "captureLocation"),
				);
			if (wanted("web-apps-form-behavior"))
				for (const role of formBehaviorRoles)
					if (role !== "savedFormDescriptorText" && form[role])
						formUses.push(slotUse("web-apps-form-behavior", formOwner, role));
			if (form.savedFormDescriptorText && wanted("saved-form-descriptor"))
				formUses.push(
					slotUse(
						"saved-form-descriptor",
						formOwner,
						"savedFormDescriptorText",
					),
				);
			if (form.plainText === true && wanted("plain-text"))
				formUses.push(slotUse("plain-text", formOwner, "plainText"));
			formUses.push(
				...expressionUses({ entity: "form", uuid: formUuid }, () => formOwner),
			);
			out.push(...inFeatureOrder(formUses));
			const walkFields = (parentUuid: Uuid, inRepeat: boolean) => {
				for (const fieldUuid of doc.fieldOrder[parentUuid] ?? []) {
					const field = doc.fields[fieldUuid];
					if (field === undefined) continue;
					out.push(
						...fieldUses(
							{ kind: "field", moduleUuid, formUuid, fieldUuid },
							field,
							inRepeat,
							wanted,
							expressionUses,
						),
					);
					walkFields(fieldUuid, inRepeat || field.kind === "repeat");
				}
			};
			walkFields(formUuid, false);
		}
	}

	if (wanted("entry-points") || wanted("first-menu-previous")) {
		for (const item of entryPointInventory(doc)) {
			if (listedFormLinkPause(doc, item.target)) continue;
			const owner = { kind: "entry-point", target: item.target } as const;
			if (wanted("entry-points"))
				out.push(slotUse("entry-points", owner, "entryPoint"));
			if (firstMenuCaseOnRoute(item.target.moduleUuid))
				out.push(slotUse("first-menu-previous", owner, "entryPoint"));
		}
	}
	return out;
}

type ExpressionUses = (
	carrier: {
		readonly entity: "field" | "form" | "module";
		readonly uuid: Uuid;
	},
	ownerOf: (ref: SlotContextRef) => PlatformFeatureOwner,
) => PlatformFeatureUse[];

/** Whether a language other than the source holds a search title text of its own. */
function searchTitleTranslated(doc: BlueprintDoc, moduleUuid: Uuid): boolean {
	const module = doc.modules[moduleUuid];
	const search =
		module === undefined ? undefined : effectiveCaseSearchConfig(module);
	if (search === undefined) return false;
	const unit = makeTranslationUnitId("module", moduleUuid, "search-title");
	// Only a current translation shows: one of an older source shows the source's title.
	const source = translationSourceFingerprint(
		"text",
		searchScreenTitleText(search) ?? "",
	);
	return Object.values(
		effectiveAppLocalization(doc.localization).translations,
	).some((entries) => {
		const entry = entries[unit];
		return (
			entry !== undefined &&
			typeof entry.value === "string" &&
			entry.value.trim() !== "" &&
			translationSourceFingerprintsEqual(entry.sourceFingerprint, source)
		);
	});
}

/** A Basic entry can use an Advanced menu's list as a Search source. */
const basicQuerySources = documentAnswer(
	"Search sources of Basic entries",
	(doc) => {
		const sources = new Set<Uuid>();
		for (const route of doc.moduleOrder) {
			const owner = doc.modules[route];
			if (!owner || menuEntriesAreAdvanced(doc, route)) continue;
			const showsCases =
				moduleHasCaseListMenuItem(owner) ||
				menuFormUuidsOf(doc, route).some((form) => {
					const entry = doc.forms[form];
					return entry !== undefined && CASE_LOADING_FORM_TYPES.has(entry.type);
				});
			if (showsCases)
				for (const { detail } of basicMenuSelectionPath(doc, route))
					sources.add(detail);
		}
		return sources;
	},
	{ heldWhileDeriving: true },
);

/** Whether a worker can reach this list through an inline Search. An
 * Advanced menu can retain the setting while selecting restored cases. */
export function activeInlineSearch(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): boolean {
	const menu = doc.modules[moduleUuid];
	return (
		menu !== undefined &&
		moduleFormsReadSearch(menu) &&
		(!menuEntriesAreAdvanced(doc, moduleUuid) ||
			basicQuerySources(doc).has(moduleUuid))
	);
}

function moduleUses(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	module: Module,
	wanted: (feature: PlatformFeatureId) => boolean,
	expressionUses: ExpressionUses,
	/** Whether a language other than the source shows a search title of its own. */
	titleTranslated: boolean,
	activeSearchValidationCaptions?: (module: Uuid) => ReadonlySet<Uuid>,
): PlatformFeatureUse[] {
	const owner: PlatformFeatureOwner = { kind: "module", moduleUuid };
	const list = module.caseListConfig;
	const search = effectiveCaseSearchConfig(module);
	const workflow = moduleSearchWorkflow(module);
	// Physical basic entries can use the search. The saved setting also
	// survives on an advanced menu whose own forms choose from the restore.
	const formsReadSearch = moduleFormsReadSearch(module);
	const usesSearch = !formsReadSearch || activeInlineSearch(doc, moduleUuid);
	const own: PlatformFeatureUse[] = [];
	if (list?.deviceLookup !== undefined && wanted("case-list-android-lookup"))
		own.push(
			slotUse("case-list-android-lookup", owner, "caseListConfig.deviceLookup"),
		);
	if (formsReadSearch && wanted("forms-read-search") && usesSearch)
		own.push(
			slotUse("forms-read-search", owner, "caseSearchConfig.formsReadSearch"),
		);
	if (
		formsReadSearch &&
		usesSearch &&
		module.caseListRegistrationForm?.kind === "after-empty-search" &&
		wanted("register-after-empty-search")
	)
		own.push(
			slotUse("register-after-empty-search", owner, "caseListRegistrationForm"),
		);

	if (search?.searchOnClear === true && wanted("search-on-clear"))
		own.push(
			slotUse("search-on-clear", owner, "caseSearchConfig.searchOnClear"),
		);
	if (searchOpensOnList(workflow) && wanted("list-first"))
		own.push(slotUse("list-first", owner, "caseSearchConfig.workflow"));
	if (
		caseSelectionCardinality(module) === "multiple" &&
		wanted("several-cases")
	)
		own.push(slotUse("several-cases", owner, "caseListConfig.selection"));
	if (moduleHasCaseListMenuItem(module) && wanted("case-list-menu-item"))
		own.push(slotUse("case-list-menu-item", owner, "caseListMenuItem"));
	// The Register button of a list that always offers another menu's form
	// draws its icon and spoken label on Android alone.
	const registration = module.caseListRegistrationForm;
	if (
		registration?.kind === "always" &&
		(registration.icon !== undefined ||
			registration.audioLabel !== undefined) &&
		wanted("case-list-registration-media")
	)
		own.push(
			slotUse(
				"case-list-registration-media",
				owner,
				registration.icon !== undefined
					? "caseListRegistrationForm.icon"
					: "caseListRegistrationForm.audioLabel",
			),
		);
	if (list?.tile?.namedSlots && wanted("named-case-tile"))
		own.push(
			slotUse("named-case-tile", owner, "caseListConfig.tile.namedSlots"),
		);
	if (list?.detailTile && wanted("details-tile"))
		own.push(slotUse("details-tile", owner, "caseListConfig.detailTile"));
	if (list?.optimizations === true && wanted("case-list-faster-loading"))
		own.push(
			slotUse(
				"case-list-faster-loading",
				owner,
				"caseListConfig.optimizations",
			),
		);
	if (list?.emptyText !== undefined && wanted("case-list-empty-text"))
		own.push(
			slotUse("case-list-empty-text", owner, "caseListConfig.emptyText"),
		);
	if (
		list?.selectButtonText !== undefined &&
		wanted("case-list-continue-label")
	)
		own.push(
			slotUse(
				"case-list-continue-label",
				owner,
				"caseListConfig.selectButtonText",
			),
		);
	// A menu's badge: Android hides and shortens what Web Apps shows whole.
	if (module.badge !== undefined && wanted("menu-badge"))
		own.push(slotUse("menu-badge", owner, "badge"));
	if (list?.tile?.grouping !== undefined) {
		if (wanted("tile-grouping"))
			own.push(slotUse("tile-grouping", owner, "caseListConfig.tile.grouping"));
		if (
			wanted("web-tile-connection-name") &&
			tileGroupingNeedsWebApps(list.tile.grouping)
		)
			own.push(
				slotUse(
					"web-tile-connection-name",
					owner,
					"caseListConfig.tile.grouping.identifier",
				),
			);
	}
	// A search with no title holds no text for Android to leave out, so only
	// an authored title text is a use, in the source language or another.
	const authoredTitleText =
		search !== undefined &&
		(typeof search.searchScreenTitle === "string" || titleTranslated);
	if (
		search !== undefined &&
		(authoredTitleText || search.searchScreenSubtitle !== undefined) &&
		wanted("search-screen-text")
	)
		own.push(
			slotUse(
				"search-screen-text",
				owner,
				authoredTitleText
					? "caseSearchConfig.searchScreenTitle"
					: "caseSearchConfig.searchScreenSubtitle",
			),
		);
	if (workflow === "searchFirst" && !formsReadSearch && wanted("search-first"))
		own.push(slotUse("search-first", owner, "caseSearchConfig.workflow"));
	if (search !== undefined && !formsReadSearch && wanted("search"))
		own.push(slotUse("search", owner, "caseSearchConfig"));
	if (
		workflow === "skipToResults" &&
		!formsReadSearch &&
		wanted("skip-to-results")
	)
		own.push(slotUse("skip-to-results", owner, "caseSearchConfig.workflow"));

	const columnOwner = (columnUuid: Uuid): PlatformFeatureOwner => ({
		kind: "column",
		moduleUuid,
		columnUuid,
	});
	const inputOwner = (inputUuid: Uuid): PlatformFeatureOwner => ({
		kind: "search-input",
		moduleUuid,
		inputUuid,
	});
	const slotOwner = (ref: SlotContextRef): PlatformFeatureOwner => {
		if ("member" in ref && "columnUuid" in ref.member)
			return columnOwner(ref.member.columnUuid);
		if ("member" in ref && "searchInputUuid" in ref.member)
			return inputOwner(ref.member.searchInputUuid);
		return owner;
	};
	const expression = expressionUses(
		{ entity: "module", uuid: moduleUuid },
		slotOwner,
	);
	// Every owner here is the module, one of its columns or one of its search
	// inputs, so the member's uuid (or none) names it.
	const memberUuid = (target: PlatformFeatureOwner): Uuid | undefined =>
		target.kind === "column"
			? target.columnUuid
			: target.kind === "search-input"
				? target.inputUuid
				: undefined;
	const usesByMember = new Map<Uuid | undefined, PlatformFeatureUse[]>();
	for (const use of expression) {
		const key = memberUuid(use.owner);
		const bucket = usesByMember.get(key);
		if (bucket === undefined) usesByMember.set(key, [use]);
		else bucket.push(use);
	}
	const byOwner = (target: PlatformFeatureOwner) =>
		usesByMember.get(memberUuid(target)) ?? [];
	if (list?.searchInputGroups && wanted("search-field-groups"))
		own.push(
			slotUse("search-field-groups", owner, "caseListConfig.searchInputGroups"),
		);
	if (search !== undefined && list?.searchInputGroups) {
		if (
			wanted("search-unmatched-heading") &&
			list.searchInputs.some((input) => input.savedGroupKey !== undefined)
		)
			own.push(
				slotUse(
					"search-unmatched-heading",
					owner,
					"caseListConfig.searchInputGroups",
				),
			);
		if (
			wanted("search-missing-heading-wording") &&
			searchHeadingKeysWithoutWording(
				doc,
				moduleUuid,
				activeSearchValidationCaptions,
			).size > 0
		)
			own.push(
				slotUse(
					"search-missing-heading-wording",
					owner,
					"caseListConfig.searchInputGroups",
				),
			);
	}
	own.push(...byOwner(owner));
	const out = inFeatureOrder(own);

	for (const [index, column] of (list?.columns ?? []).entries()) {
		const target = columnOwner(column.uuid);
		const uses: PlatformFeatureUse[] = [...byOwner(target)];
		const slot = (path: string) => `caseListConfig.columns[${index}].${path}`;
		// Links, intervals and option labels print the property into a
		// device expression. A hidden column must stay valid on reveal.
		if (
			column.kind !== "calculated" &&
			wanted("web-case-property-read") &&
			nameNeedsWebApps(column.field)
		)
			uses.push(slotUse("web-case-property-read", target, slot("field")));
		if (
			column.kind === "calculated" &&
			wanted("search-result-detail-text") &&
			(column.searchResultDetail ||
				(column.searchResultCalculation
					? searchResultCalculationNeedsWebApps(
							module,
							column.searchResultCalculation,
						)
					: formsReadSearch &&
						usesSearch &&
						searchResultNeedsWebApps(column.expression)))
		)
			uses.push(
				slotUse(
					"search-result-detail-text",
					target,
					slot(
						column.searchResultCalculation
							? "searchResultCalculation"
							: column.searchResultDetail
								? "searchResultDetail"
								: "expression",
					),
				),
			);
		if (column.kind === "worker-distance" && wanted("worker-distance"))
			uses.push(slotUse("worker-distance", target, slot("kind")));
		if (column.sort?.comparator === "distance" && wanted("sort-by-distance")) {
			uses.push(slotUse("sort-by-distance", target, slot("sort.comparator")));
		}
		if (
			column.kind === "image-map" &&
			column.entryPointUuid &&
			wanted("case-list-icon-actions")
		)
			uses.push(
				slotUse("case-list-icon-actions", target, slot("entryPointUuid")),
			);
		const cell = tileCellFor(column, list?.tile);
		if (
			tileCellOnlyOnAndroid(column, cell, list?.tile?.namedSlots !== undefined)
		) {
			const feature = tileCellIsGroupBody(
				cell,
				list?.tile?.grouping?.headerRows,
			)
				? "raw-grouped-tile-body-field"
				: "raw-custom-tile-field";
			if (wanted(feature))
				uses.push(
					slotUse(
						feature,
						target,
						slot(cell?.androidOnly ? "tile.androidOnly" : "kind"),
					),
				);
		}
		if (
			cell !== undefined &&
			cell.verticalAlign !== "middle" &&
			wanted("tile-alignment")
		)
			uses.push(slotUse("tile-alignment", target, slot("tile.verticalAlign")));
		if (
			cell !== undefined &&
			(cell.showBorder === true || cell.showShading === true) &&
			wanted("tile-border-and-shading")
		)
			uses.push(
				slotUse(
					"tile-border-and-shading",
					target,
					slot(
						cell.showBorder === true ? "tile.showBorder" : "tile.showShading",
					),
				),
			);
		/* A column that is not on the list is no field, so Web Apps holds no
		 * hidden field for it to search or sort by. */
		if (
			column.visibleInList === false &&
			columnOnList(column) &&
			list?.tile === undefined &&
			wanted("column-hidden-from-results")
		)
			uses.push(
				slotUse("column-hidden-from-results", target, slot("visibleInList")),
			);
		if (columnSortLabelShows(column) && wanted("case-list-sort-label"))
			uses.push(slotUse("case-list-sort-label", target, slot("sort.label")));
		if (column.kind === "image-map" && wanted("case-image-descriptions")) {
			const described = column.mapping.findIndex(
				(row) => row.altText !== undefined && row.altText.trim() !== "",
			);
			if (described >= 0)
				uses.push(
					slotUse(
						"case-image-descriptions",
						target,
						slot(`mapping[${described}].altText`),
					),
				);
		}
		if (column.kind === "map-location" && wanted("case-map-location"))
			uses.push(slotUse("case-map-location", target, slot("kind")));
		/* A later location of an advanced menu's detail is where Android, which
		 * marks a case at its first location that holds one, reads past a
		 * blank earlier one. */
		if (
			column.kind === "map-location" &&
			wanted("case-map-fallback-locations") &&
			(list?.columns ?? [])
				.slice(0, index)
				.some((earlier) => earlier.kind === "map-location")
		)
			uses.push(slotUse("case-map-fallback-locations", target, slot("kind")));
		if (column.kind === "map-layer" && wanted("case-map-layers"))
			uses.push(slotUse("case-map-layers", target, slot("layer")));
		if (
			(column.kind === "formatted-text" ||
				(column.kind === "calculated" && column.showAs === "formatted-text")) &&
			wanted("formatted-case-text")
		)
			uses.push(
				slotUse(
					"formatted-case-text",
					target,
					slot(column.kind === "calculated" ? "showAs" : "kind"),
				),
			);
		if (column.kind === "link" && wanted("link-column"))
			uses.push(slotUse("link-column", target, slot("kind")));
		out.push(...inFeatureOrder(uses));
	}

	for (const [index, input] of (usesSearch
		? (list?.searchInputs ?? [])
		: []
	).entries()) {
		const target = inputOwner(input.uuid);
		const uses: PlatformFeatureUse[] = [
			...byOwner(target),
			...searchInputUses(
				input,
				target,
				`caseListConfig.searchInputs[${index}]`,
				wanted,
			),
		];
		out.push(...inFeatureOrder(uses));
	}
	return out;
}

function searchInputUses(
	input: SearchInputDef,
	owner: PlatformFeatureOwner,
	path: string,
	wanted: (feature: PlatformFeatureId) => boolean,
): PlatformFeatureUse[] {
	const uses: PlatformFeatureUse[] = [];
	if (isHiddenSearchInput(input)) {
		if (wanted("hidden-search-field"))
			uses.push(slotUse("hidden-search-field", owner, `${path}.kind`));
		return uses;
	}
	if (input.kind === "address" && wanted("search-address-picker"))
		uses.push(slotUse("search-address-picker", owner, `${path}.kind`));
	if (!isVisibleSearchInput(input)) return uses;
	if (input.hidden === true && wanted("hidden-search-field"))
		uses.push(slotUse("hidden-search-field", owner, `${path}.hidden`));
	const type = "type" in input ? input.type : undefined;
	if (
		(type === "select" || type === "checkboxes") &&
		"options" in input &&
		input.options.kind === "query" &&
		input.options.labelAsTranslationId &&
		wanted("search-choice-translation-label")
	)
		uses.push(
			slotUse("search-choice-translation-label", owner, `${path}.options`),
		);
	if (type === "date" && wanted("search-field-single-date"))
		uses.push(slotUse("search-field-single-date", owner, `${path}.type`));
	if (type === "multi-select" && wanted("search-field-multiple-choice"))
		uses.push(slotUse("search-field-multiple-choice", owner, `${path}.type`));
	if (input.hint !== undefined && wanted("search-screen-text"))
		uses.push(slotUse("search-screen-text", owner, `${path}.hint`));
	if (
		(input.required !== undefined || input.validation !== undefined) &&
		wanted("search-field-checks")
	)
		uses.push(
			slotUse(
				"search-field-checks",
				owner,
				input.required !== undefined
					? `${path}.required`
					: `${path}.validation`,
			),
		);
	if (
		type === "date-range" &&
		"default" in input &&
		input.default !== undefined &&
		wanted("search-starting-dates")
	)
		uses.push(slotUse("search-starting-dates", owner, `${path}.default`));
	if (type === "barcode" && wanted("barcode-search-field"))
		uses.push(slotUse("barcode-search-field", owner, `${path}.type`));
	if (input.allowBlank === true && wanted("search-for-blank"))
		uses.push(slotUse("search-for-blank", owner, `${path}.allowBlank`));
	return uses;
}

function fieldUses(
	owner: Extract<PlatformFeatureOwner, { kind: "field" }>,
	field: Field,
	/** Whether a repeat holds the field, at any depth. */
	inRepeat: boolean,
	wanted: (feature: PlatformFeatureId) => boolean,
	expressionUses: ExpressionUses,
): PlatformFeatureUse[] {
	const uses: PlatformFeatureUse[] = [];
	if (
		wanted("answer-name-requires-android") &&
		answerRequiresAndroid(
			field.id,
			field.kind === "hidden" ? field.answerNamespace : undefined,
		)
	)
		uses.push(slotUse("answer-name-requires-android", owner, "id"));
	for (const id of PLATFORM_FEATURE_IDS) {
		if (PLATFORM_FEATURES[id].fieldKind === field.kind && wanted(id))
			uses.push(slotUse(id, owner, "kind"));
	}
	if (
		wanted("question-pages") &&
		(field.kind === "section" ||
			(field.kind === "group" && field.fieldList === true))
	)
		uses.push(slotUse("question-pages", owner, "kind"));
	if (
		field.kind === "image" &&
		field.maxDimension !== undefined &&
		wanted("image-size")
	)
		uses.push(slotUse("image-size", owner, "maxDimension"));
	// Every display setting whose value a platform reads differently, found
	// through the one registry, so a new setting needs no detector here.
	if ("androidApp" in field && field.androidApp !== undefined) {
		const feature =
			field.androidApp.kind === "use-question"
				? "android-app-answer"
				: "android-app-question";
		if (wanted(feature)) uses.push(slotUse(feature, owner, "androidApp"));
	}
	const settings = fieldDisplayValues(field);
	for (const { key, row } of settings) {
		if (row.feature !== undefined && wanted(row.feature))
			uses.push(slotUse(row.feature, owner, key));
	}
	for (const id of choiceDisplayFeatures(field)) {
		if (wanted(id)) uses.push(slotUse(id, owner, "choiceLayout"));
	}
	// Core's ItemSetParsingUtils parses the label, sort and nodeset paths
	// even when the author chose a property without writing an expression.
	if (
		wanted("web-case-property-read") &&
		"optionsSource" in field &&
		isDeviceCaseOptionsSource(field.optionsSource)
	) {
		const source = field.optionsSource;
		const read = (slot: string, property: string | undefined) => {
			if (property !== undefined && nameNeedsWebApps(property))
				uses.push(
					slotUse("web-case-property-read", owner, `optionsSource.${slot}`),
				);
		};
		read("labelProperty", source.labelProperty);
		read("sortProperty", source.sortProperty);
		if (source.kind === "available-cases" && source.propertyMatch) {
			read("propertyMatch.property", source.propertyMatch.property);
			read(
				"propertyMatch.alternateProperty",
				source.propertyMatch.alternateProperty,
			);
		}
	}
	if (
		settings.length > 1 &&
		!uses.some((use) => use.feature === "combined-question-display") &&
		wanted("combined-question-display")
	)
		uses.push(slotUse("combined-question-display", owner, settings[0].key));
	if (
		field.kind === "barcode" &&
		(field.addressLookup || field.receiveFrom) &&
		!field.keypad &&
		wanted("barcode-text-options")
	)
		uses.push(
			slotUse(
				"barcode-text-options",
				owner,
				field.addressLookup ? "addressLookup" : "receiveFrom",
			),
		);
	if (
		"plainLabel" in field &&
		field.plainLabel === true &&
		wanted("plain-text")
	)
		uses.push(slotUse("plain-text", owner, "plainLabel"));
	if (
		field.kind === "label" &&
		field.askForConfirmation &&
		wanted("confirm-message")
	)
		uses.push(slotUse("confirm-message", owner, "askForConfirmation"));
	if ("plainHelp" in field && field.plainHelp === true && wanted("plain-text"))
		uses.push(slotUse("plain-text", owner, "plainHelp"));
	if (
		"help_media" in field &&
		field.help_media !== undefined &&
		wanted("help-media")
	)
		uses.push(slotUse("help-media", owner, "help_media"));
	if (
		"label_media" in field &&
		holdsLabelOnlyMedia(field.label_media) &&
		wanted("label-inline-video")
	)
		uses.push(slotUse("label-inline-video", owner, "label_media"));
	if (
		"qr_code" in field &&
		field.qr_code !== undefined &&
		wanted("label-qr-code")
	)
		uses.push(slotUse("label-qr-code", owner, "qr_code"));
	if (
		"spoken_text" in field &&
		field.spoken_text !== undefined &&
		wanted("label-spoken-text")
	)
		uses.push(slotUse("label-spoken-text", owner, "spoken_text"));
	if (
		inRepeat &&
		field.kind === "hidden" &&
		field.default_value !== undefined &&
		field.calculate !== undefined &&
		wanted("row-starting-value")
	)
		uses.push(slotUse("row-starting-value", owner, "default_value"));
	uses.push(
		...expressionUses({ entity: "field", uuid: owner.fieldUuid }, () => owner),
	);
	const sorted = inFeatureOrder(uses);
	// Each inline choice is an owner of its own, after the field, with its
	// uses in feature order: `plain-text`, then `choice-media`.
	if ("optionsSource" in field) {
		for (const option of inlineOptionsOf(field.optionsSource) ?? []) {
			const optionOwner: PlatformFeatureOwner = {
				...owner,
				kind: "option",
				optionUuid: option.uuid,
			};
			if (option.plainLabel === true && wanted("plain-text"))
				sorted.push(slotUse("plain-text", optionOwner, "plainLabel"));
			const media = option.media;
			if (
				media !== undefined &&
				(media.image !== undefined ||
					media.audio !== undefined ||
					media.video !== undefined) &&
				wanted("choice-media")
			)
				sorted.push(slotUse("choice-media", optionOwner, "media"));
		}
	}
	return sorted;
}

/** The uses of features unavailable on any of `platforms`. */
export function unavailableUses(
	doc: BlueprintDoc,
	platforms: readonly Platform[],
): PlatformFeatureUse[] {
	const features = new Set(
		PLATFORM_FEATURE_IDS.filter(
			(id) => unavailablePlatform(id, platforms) !== undefined,
		),
	);
	return features.size === 0 ? [] : platformFeatureUses(doc, { features });
}

/** The platforms on which no use of the content reads `unavailable`; empty
 * when it runs on neither. */
export function contentRunsOn(doc: BlueprintDoc): readonly Platform[] {
	const blocked = new Set(
		unavailableUses(doc, PLATFORMS).flatMap((use) => {
			const platform = unavailablePlatform(use.feature, PLATFORMS);
			return platform === undefined ? [] : [platform];
		}),
	);
	return PLATFORMS.filter((platform) => !blocked.has(platform));
}

/** The uses of one feature whose reading on a platform the app declares
 *  depends on the project space it is published to. */
export interface TargetConditionUses {
	readonly feature: PlatformFeatureId;
	readonly condition: PlatformTargetCondition;
	/** In document order; never empty. */
	readonly uses: readonly PlatformFeatureUse[];
}

/**
 * Every target condition the app's content meets, in table order, each with
 * its uses: a feature whose condition names a platform the app declares and
 * that some content uses. An app that does not declare the platform needs
 * nothing of the project space for it (Android alone reads an address
 * question as ordinary text).
 */
export function targetConditionUses(
	doc: BlueprintDoc,
): readonly TargetConditionUses[] {
	const platforms = declaredPlatforms(doc);
	const features = TARGET_CONDITIONED_FEATURES.filter((feature) => {
		const condition = PLATFORM_FEATURES[feature].targetCondition;
		return condition !== undefined && platforms.includes(condition.platform);
	});
	if (features.length === 0) return [];
	const uses = platformFeatureUses(doc, { features: new Set(features) });
	return features.flatMap((feature) => {
		const condition = PLATFORM_FEATURES[feature].targetCondition;
		const own = uses.filter((use) => use.feature === feature);
		return condition === undefined || own.length === 0
			? []
			: [{ feature, condition, uses: own }];
	});
}

/**
 * The saved heading keys of a menu's Search that name no wording in any language: each key
 * CommCare HQ's build asks Formplayer to look up for a heading (`remote_requests.py::
 * build_query_prompt_groups` reads `search_property.m<n>.<group_key>`) that no field, heading or
 * app string supplies, and each saved key the locale grammar cannot name. Web Apps cannot open
 * such a Search; Android shows its fields in order.
 */
export function searchHeadingKeysWithoutWording(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	activeSearchValidationCaptions?: (module: Uuid) => ReadonlySet<Uuid>,
): ReadonlySet<string> {
	const list = doc.modules[moduleUuid]?.caseListConfig;
	const groups = list?.searchInputGroups;
	if (list === undefined || groups === undefined) return new Set();
	const localization = effectiveAppLocalization(doc.localization);
	const checks = groups.some(({ savedGroupKey }) =>
		savedGroupKey?.endsWith(".validation.0.text"),
	)
		? activeSearchValidationCaptions?.(moduleUuid)
		: undefined;
	const missing = new Set<string>();
	for (const key of searchHeadingWordingKeys(list, {
		activeValidationCaptions: checks,
		includeImplicitBlanks: true,
	}).keys()) {
		const id = generatedWordingId(moduleUuid, "searchGroupLookupWording", key);
		if (
			!localization.languageOrder.some((language) => {
				const value = languageEntries(localization, language)?.[id]?.value;
				return typeof value === "string" && value !== "";
			})
		)
			missing.add(key);
	}
	for (const { savedGroupKey } of groups)
		if (
			savedGroupKey !== undefined &&
			!SEARCH_LABEL_KEY_PATTERN.test(savedGroupKey)
		)
			missing.add(savedGroupKey);
	return missing;
}
