import type { RuntimeTarget } from "@/lib/commcare/runtimeTarget";
import { capturesDeviceLocation } from "@/lib/domain/locationCapture";
import { exposedEntryCaseCreations } from "./entryPointProjection";
import type { HqApplicationTree } from "./hqJson/xpath";
import { inlineSearchInstance } from "./suite/case-search/types";
/**
 * BlueprintDoc → HqApplication expansion.
 *
 * Single entry point from the domain shape to CommCare's HQ import JSON.
 * The HQ JSON is the production export pathway: the upload route at
 * `app/api/commcare/upload/route.ts` POSTs the result of this function to
 * CCHQ's `/api/import_app/`, which wraps it as a CouchDB Application
 * document; the runtime suite.xml regenerates from that document on every
 * sync. The `.ccz` packaging (`./compiler::compileCcz`) consumes the same
 * shape to produce a downloadable on-device app; that archive does not flow
 * through the HQ import API.
 *
 * Walks `doc.moduleOrder` → `doc.modules[mUuid]`, then
 * `doc.formOrder[mUuid]` → `doc.forms[fUuid]`. Each form becomes an
 * `HqForm` with the correctly-derived `FormActions`, `case_references_data`,
 * and `post_form_workflow`; the matching XForm XML goes into
 * `_attachments`. The walk preserves order exactly — module 0 in the
 * doc is module 0 in the output, and HQ's positional form links stay
 * consistent.
 *
 * Case-list HQ JSON projection (columns, sort, filter, search config) is
 * delegated to `./hqJson/caseList::projectCaseListForHq`. Both the suite-
 * XML emitter and the HQ JSON projection feed CCHQ the same authored
 * content via the same shared emitters — keeping the two surfaces in
 * lockstep keeps "Upload to CCHQ" honest against the running app.
 */

import type { HqApplication } from "@/lib/commcare";
import {
	advancedFormShell,
	advancedModuleShell,
	applicationShell,
	DERIVED_WIRE_IDENTITY,
	emptyAdvancedFormActions,
	formShell,
	moduleShell,
	type WireIdentity,
} from "@/lib/commcare";
import { addOnsNeededBy } from "@/lib/commcare/addOns";
import { requiredAndroidPackages } from "@/lib/commcare/androidAppDependencies";
import { appProfileProperties } from "@/lib/commcare/appProfileSettings";
import { derivedProfileProperties } from "@/lib/commcare/derivedProfile";
import {
	moduleExpressionContexts,
	requireExpressionContext,
} from "@/lib/commcare/expressionContext";
import {
	type CommCareLocalization,
	commCareLocalization,
	repeatForLanguages,
} from "@/lib/commcare/localization";
import {
	identityLookupWireNaming,
	type LookupWireNaming,
} from "@/lib/commcare/lookup/naming";
import {
	type AssetManifest,
	requireAssetRef,
} from "@/lib/commcare/multimedia/assetWirePath";
import { localizedNavMediaDicts } from "@/lib/commcare/multimedia/navMenuMedia";
import { toHqWorkflow } from "@/lib/commcare/session";
import { caseListActionCondition } from "@/lib/commcare/suite/case-list/actionCondition";
import { EMPTY_CASE_LIST_TEXT } from "@/lib/commcare/suite/case-list/detailTexts";
import {
	NEVER_RELEVANT,
	noMatchesRelevancy,
} from "@/lib/commcare/suite/case-search/noMatches";
import {
	emitFormDisplayConditionForHq,
	emitModuleDisplayCondition,
} from "@/lib/commcare/suite/displayConditions";
import type { AttachmentUrlTarget } from "@/lib/commcare/xform/captureUrlNode";
import { orderedFormUuids } from "@/lib/doc/fieldWalk";
import {
	alwaysOfferedRegistrationOf,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	declaresWebApps,
	effectiveCaseSearchConfig,
	effectivePostSubmit,
	makeTranslationUnitId,
	moduleHasCaseListMenuItem,
	moduleParent,
	moduleShowsFormsInMenuAbove,
	orderedColumns,
	type Uuid,
	workerModuleOrder,
} from "@/lib/domain";
import {
	activeRetainedMediaPlacements,
	mediaSiteKey,
} from "@/lib/domain/mediaPlacement";
import {
	dormantRegistrationMedia,
	projectSearchOf,
} from "@/lib/domain/modules";
import type { NavigationMedia } from "@/lib/domain/navigationMedia";
import { recordFromEntries } from "@/lib/domain/records";
import { settledCopyOf } from "@/lib/domain/settled";
import { advancedActionsWithEntry } from "./advancedEntryValues";
import { caseImageOverridesForHq } from "./caseImageOverrides";
import { type FormCaseWirePlan, planFormCaseWire } from "./casePlacementPlan";
import { compileSuiteNavigation } from "./compileParts";
import {
	caseListFormLabelUnit,
	caseListMenuItemLabelUnit,
	type EmissionPlan,
	emissionPlan,
	searchAnswersOf,
} from "./emissionPlan";
import { buildCaseReferencesLoad } from "./formActions";
import {
	entryDatumIdResolver,
	entryDatumIds,
	entrySessionDatums,
	type FormLinkProjectionContext,
	formLinkProjectionContext,
	moduleCaseTypeForActions,
	type ProjectedFormLink,
	projectAfterSubmit,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "./formLinkProjection";
import {
	appNameWordingKeys,
	generatedWordingKeys,
	generatedWordingOverrides,
	hasOutputOverrides,
} from "./generatedWording";
import { emptyListDetailPair, projectCaseListForHq } from "./hqJson/caseList";
import {
	type HqAdvancedFormTree,
	type HqFormLinkTree,
	type HqFormTree,
	type HqShadowFormTree,
	hqXPath,
	serializeHqApplication,
} from "./hqJson/xpath";
import { wireBuildProfiles } from "./installationProfiles";
import { hqMenuBadges, projectMenuBadge } from "./menuBadge";
import { emittedModuleKind } from "./moduleKind";
import { placedMediaRef, withPlacedMediaFiles } from "./multimedia/placedFiles";
import {
	type LookupSessionBuild,
	lookupSessionColumnModules,
	provideLookupSessionBuild,
	withLookupSessionColumn,
	withLookupSessionColumns,
} from "./suite/case-list/lookupSessionColumn";
import { requiredProjectSearchId } from "./suite/case-search/projectSearch";
import { buildXFormSource } from "./xform/builder";
import { serializeWire } from "./xpath/wire/serialize";

/**
 * One projected link in HQ's `FormLink` shape. `xpath` carries the `if` the
 * local suite emits (the empty string is HQ's "unconditional"); a form
 * target names the form AND its module because HQ's
 * `workflow.py::_get_link_frame` resolves `form_module_id` first; a module
 * target names the module alone. The target is resolved, so `this-form`
 * names the source form's own id and its menu's. A dangling target is an
 * invariant violation and aborts projection — silently dropping authored
 * navigation would turn a bad Blueprint into a different app.
 */
export function toHqFormLink(
	link: ProjectedFormLink,
	moduleUniqueIdOf: ReadonlyMap<Uuid, string>,
	formUniqueIdOf: ReadonlyMap<Uuid, string>,
): HqFormLinkTree {
	const target = link.target;
	const moduleId = moduleUniqueIdOf.get(target.moduleUuid);
	if (moduleId === undefined) {
		throw new Error(
			`Cannot emit form link: target module ${target.moduleUuid} is missing`,
		);
	}
	const datums = link.datums.map((datum) => ({
		name: datum.name,
		xpath: hqXPath(datum.xpath),
	}));
	const xpath = link.xpath === undefined ? "" : hqXPath(link.xpath);
	if (target.type === "form") {
		const formId = formUniqueIdOf.get(target.formUuid);
		if (formId === undefined) {
			throw new Error(
				`Cannot emit form link: target form ${target.formUuid} is missing from module ${target.moduleUuid}`,
			);
		}
		return { xpath, form_id: formId, form_module_id: moduleId, datums };
	}
	return { xpath, module_unique_id: moduleId, datums };
}

/**
 * Expand a `BlueprintDoc` into an `HqApplication`.
 *
 * Every menu's and form's HQ `unique_id` and every form's `xmlns` come from
 * `opts.identity` (`./wireIdentity.ts`): derived from the entity's UUID, or
 * a target's recorded override. They are stable across exports and are what
 * HQ stores, since an update writes the ids it is sent. Case types, case
 * details, case list columns, and `parent_select` wiring are derived from
 * module metadata + `doc.caseTypes`. Connect content and app mode must
 * agree at admission; the projection never hides dormant Connect
 * configuration.
 *
 * `opts.assets` is the resolved media manifest. When present, the
 * emitted XForms gain media itext values and the module/form/case-list
 * shells gain `media_image` / `media_audio` dicts: everything CCHQ needs
 * to regenerate a media-bearing suite once the media upload maps the
 * files. When absent, media emission is off (validation loop, asset-free
 * preview): the output is structurally identical to the with-manifest
 * shape but carries empty `media_image` / `media_audio`. No mode writes a
 * `multimedia_map`, which HQ's media upload writes, or a `logo_refs`: a
 * logo reaches an app built on CommCare HQ when a person adds it there.
 */
export interface ExpandOptions {
	/** Suite inspection uses the same HQ entry shells without XForm bodies. */
	readonly entryMetadataOnly?: true;
	/** The lists that hold the hidden column Nova writes where a list's
	 *  lookup sends a session read nothing else loads
	 *  (`suite/case-list/lookupSessionColumn.ts`), where the caller has
	 *  decided them: none for the build that decides where it goes. Decided
	 *  from the document when absent. */
	readonly lookupSessionLists?: ReadonlySet<Uuid>;
	/** Compare the partly read form while the reader accounts for its receiver actions and platform choices. */
	readonly readingComparison?: true;
	/** Device builds may install an ordered subset of the app languages. */
	readonly installationProfileUuid?: Uuid;
	readonly runtimeTarget?: RuntimeTarget;
	/**
	 * The ids every menu and form takes. Absent means the derivation; a
	 * publish to a target that holds other ids passes
	 * `targetWireIdentity(overrides)`.
	 */
	readonly identity?: WireIdentity;
	assets?: AssetManifest;
	/**
	 * Lookup wire naming from the validated definitions snapshot. Every export
	 * mode resolves the same identities; HQ modes also deliver the workbook.
	 */
	lookupNaming?: LookupWireNaming;
	/**
	 * The CommCare HQ origin and project space a capture's case-bound URL
	 * resolves against, when the caller has resolved one.
	 *
	 * `null` and absent both mean no target is known, so a URL-mode capture
	 * emits its question and nothing else — no address node, no bind, and no
	 * case update. The caller reports that at export time rather than writing
	 * an address that resolves nowhere.
	 *
	 * `null` is admitted, not just `undefined`, because every caller reads
	 * this off `PreparedExportBoundary`, where "no honest target" IS `null`.
	 * Requiring each of them to spread the value away conditionally is how a
	 * caller silently forgets to forward it at all, and a forgotten target
	 * drops a case write from a valid app with nothing to show for it.
	 */
	attachmentTarget?: AttachmentUrlTarget | null;
	/**
	 * The id prefix a create keyed by an answer writes, by operation, where a
	 * source already holds one that is not the document's derivation: the
	 * reader of an HQ app prints its comparison under the source's. Absent,
	 * each keyed create writes the prefix its app, form, operation and case
	 * type derive.
	 */
	readonly keyedCaseIdPrefixes?: ReadonlyMap<Uuid, string>;
}

/** Build a form with its entry datums and its case context. Both the complete
 * app and inspections of its XForm source use this projection. */
function formSourceProjection(
	authoredDoc: BlueprintDoc,
	plan: EmissionPlan,
	linkContext: FormLinkProjectionContext,
	opts: ExpandOptions,
) {
	const { doc } = plan;
	const identity = opts.identity ?? DERIVED_WIRE_IDENTITY;
	const assets = opts.assets && withPlacedMediaFiles(authoredDoc, opts.assets);
	return (moduleUuid: Uuid, formUuid: Uuid) => {
		const mod = doc.modules[moduleUuid];
		const form = doc.forms[formUuid];
		const synthetic = plan.synthetic.get(moduleUuid);
		const xmlns = identity.formXmlns(form);

		const ownCaseDatum = selectedCaseSessionDatum(
			doc,
			linkContext,
			moduleUuid,
			formUuid,
		);
		const ownCaseDatumId = ownCaseDatum?.id;
		// An entry that selects several cases has no one case for HQ's
		// basic actions; the source works on each through the
		// selected-entities instance.
		const multipleCaseDatum =
			ownCaseDatum?.maxSelectValue !== undefined ? ownCaseDatum : undefined;

		const source =
			form.shadowOf || opts.entryMetadataOnly
				? undefined
				: buildXFormSource(doc, formUuid, {
						readingComparison: opts.readingComparison,
						installationProfileUuid: opts.installationProfileUuid,
						xmlns,
						expressionDoc: authoredDoc,
						datumId: entryDatumIdResolver(
							entryDatumIds(doc, linkContext, moduleUuid, formUuid),
						),
						// Raw `mod.caseType` (not the case-activity-gated `caseType`) so the
						// reachable-case-type depth map matches the deep validator's accept
						// map, which builds from `mod.caseType` directly.
						...(mod.caseType && { moduleCaseType: mod.caseType }),
						// A form can read any query that its entry actually loaded. The
						// generated empty-results command takes its answers from its host.
						searchAnswers:
							synthetic === undefined
								? searchAnswersOf(authoredDoc, moduleUuid, formUuid)
								: searchAnswersOf(authoredDoc, synthetic.hostModuleUuid),
						...(ownCaseDatumId !== undefined &&
							multipleCaseDatum === undefined && {
								selectedCaseIdRef: sessionDataRef(ownCaseDatumId),
							}),
						...(multipleCaseDatum !== undefined && {
							selectedCasesInstanceId: multipleCaseDatum.id,
						}),
						...(assets && { assets }),
						...(opts.lookupNaming && { lookupNaming: opts.lookupNaming }),
						...(opts.attachmentTarget && {
							attachmentTarget: opts.attachmentTarget,
						}),
						...(opts.keyedCaseIdPrefixes && {
							keyedCaseIdPrefixes: opts.keyedCaseIdPrefixes,
						}),
					});

		return { source, xmlns, ownCaseDatumId };
	};
}

/** The forms as they will be submitted. A check of these bytes needs the
 * entry datum names, independently of the destination's menu service IDs. */
export function expandedFormSources(
	given: BlueprintDoc,
	opts: ExpandOptions = {},
) {
	const authoredDoc = settledCopyOf(given);
	const plan = emissionPlan(authoredDoc);
	const linkContext = formLinkProjectionContext(plan.doc, {
		entryMetadataOnly: true,
		expressionDoc: authoredDoc,
		attachmentTarget: opts.attachmentTarget ?? null,
		...(opts.lookupNaming && { lookupNaming: opts.lookupNaming }),
	});
	const project = formSourceProjection(authoredDoc, plan, linkContext, opts);
	const sources = new Map<Uuid, string>();
	for (const moduleUuid of workerModuleOrder(plan.doc)) {
		for (const formUuid of orderedFormUuids(plan.doc, moduleUuid)) {
			const source = project(moduleUuid, formUuid).source;
			if (source !== undefined) sources.set(formUuid, source.xml);
		}
	}
	return sources;
}

export function expandDoc(
	authoredDoc: BlueprintDoc,
	opts: ExpandOptions = {},
): HqApplication {
	const steps = expandDocSteps(authoredDoc, opts);
	for (;;) {
		const step = steps.next();
		if (step.done) return step.value;
	}
}

/** How many forms `expandDocSteps` emits between two stops. */
const FORMS_PER_EXPANSION_STEP = 100;

/**
 * `expandDoc` a part at a time: it stops once the projection's context is
 * built, after every `FORMS_PER_EXPANSION_STEP` forms it emits, at the end of
 * a menu, and before the application is serialized, until it is resumed, so a caller on a
 * request can let the event loop turn while an app at the bring-in byte cap
 * is emitted. The application is `expandDoc`'s, which drives this.
 */
export function* expandDocSteps(
	given: BlueprintDoc,
	opts: ExpandOptions = {},
): Generator<void, HqApplication, void> {
	// One emission reads one settled document. A `BlueprintDoc` is its own
	// settled copy; a document open all the same is copied here once, so
	// every form of the emission shares one plan of generated nodes, which
	// only a settled document has (`xform/generatedNodes.ts`), and the
	// app-wide answers its menus and forms ask for are derived once.
	const authoredDoc = settledCopyOf(given);
	// The wire's module sequence: authored modules with their menu forms,
	// then one hidden module per no-matches registration form
	// (`emissionPlan.ts`). Translation units are read off the authored
	// document, whose ownership they describe.
	const plan = emissionPlan(authoredDoc);
	const doc = plan.doc;
	const attachments: Record<string, string> = {};
	const assets = opts.assets && withPlacedMediaFiles(authoredDoc, opts.assets);
	let placements: ReturnType<typeof activeRetainedMediaPlacements> | undefined;
	const localization = commCareLocalization(
		authoredDoc,
		opts.installationProfileUuid,
	);
	const identity = opts.identity ?? DERIVED_WIRE_IDENTITY;

	// `moduleOrder` and each `formOrder` array are the canonical display
	// sequences. Every index this expander assigns (`mIdx`, menu/command order,
	// form-link target `m{i}-f{j}`) addresses those arrays; the compiler walks
	// the same sequences in lockstep.
	const sortedModuleUuids = workerModuleOrder(doc);
	const sortedFormOrder: Record<string, Uuid[]> = {};
	for (const moduleUuid of sortedModuleUuids) {
		sortedFormOrder[moduleUuid] = orderedFormUuids(doc, moduleUuid);
	}

	// Each module's HQ `unique_id`, read from the identity up front.
	// `parent_select` and `root_module_id` on a child module reference
	// another module's id, so the table exists before the `.map()` runs.
	// The hidden module of a no-matches registration form is in this
	// sequence under its synthetic UUID, so its id follows its form's UUID.
	const moduleUniqueIds = sortedModuleUuids.map((moduleUuid) =>
		identity.moduleUniqueId(moduleUuid),
	);
	const moduleUniqueIdOf = new Map<Uuid, string>(
		sortedModuleUuids.map((moduleUuid, index) => [
			moduleUuid,
			moduleUniqueIds[index],
		]),
	);
	// Every form's HQ `unique_id` is read before the module map for the same
	// reason: a form link and a case list form name their target form by id,
	// and the target may sit in a later module. The ids come from the
	// identity, so they are stable across exports and are what HQ stores: an
	// update writes them as sent. HQ re-mints form ids only when it creates
	// an app from a body that holds forms, which a publish's create never
	// does; a manual import of the HQ import file is such a create, and HQ
	// rewrites `form_links[*].form_id` with the ids it mints there.
	const formUniqueIdOf = new Map<Uuid, string>();
	for (const moduleUuid of sortedModuleUuids) {
		for (const formUuid of sortedFormOrder[moduleUuid] ?? []) {
			formUniqueIdOf.set(formUuid, identity.formUniqueId(formUuid));
		}
	}

	// The after-submit link projection reads every form's actions, so the
	// context builds them once (cached) and the shells below consume the
	// same objects — the projection and the emitted `actions` cannot drift.
	const linkContext = formLinkProjectionContext(doc, {
		projectSearchId: opts.identity?.projectSearchId,
		expressionDoc: authoredDoc,
		runtimeTarget: opts.runtimeTarget,
		attachmentTarget: opts.attachmentTarget ?? null,
		...(opts.lookupNaming && { lookupNaming: opts.lookupNaming }),
	});

	const projectForm = formSourceProjection(
		authoredDoc,
		plan,
		linkContext,
		opts,
	);
	// The case lists' document: each list that holds the hidden column
	// loading the session its lookup sends holds it here
	// (`suite/case-list/lookupSessionColumn.ts`).
	const lookupSessionLists =
		opts.lookupSessionLists ?? lookupSessionColumnModules(authoredDoc);
	const listDoc = withLookupSessionColumns(doc, lookupSessionLists);
	yield;

	const moduleShellOf = (moduleUuid: Uuid, mIdx: number) => {
		const mod = doc.modules[moduleUuid];
		const expressions = moduleExpressionContexts(
			doc,
			moduleUuid,
			opts.lookupNaming,
		);
		const formUuids = sortedFormOrder[moduleUuid] ?? [];
		const synthetic = plan.synthetic.get(moduleUuid);
		const noMatches = plan.caseListRegistrationOf.get(moduleUuid);

		// A module "has cases" when it owns a case type AND either lists its
		// case list as a menu entry or carries at least one non-survey form. Surveys are the only form type that never
		// touches case state. `moduleCaseTypeForActions` is that rule's one
		// home; the link projection gates the same way.
		const caseType = moduleCaseTypeForActions(doc, moduleUuid);
		const hasCases = caseType !== "";
		// Every form of a menu emitted advanced is an `AdvancedForm`
		// (`moduleKind.ts::emittedModuleKind`).
		const advanced =
			mod.formsFromMenu === undefined &&
			emittedModuleKind(doc, moduleUuid) === "advanced";

		const forms = formUuids.map((formUuid) => {
			const form = doc.forms[formUuid];
			const formUniqueId = formUniqueIdOf.get(formUuid);
			if (formUniqueId === undefined) {
				throw new Error(`Cannot emit form ${formUuid}: no unique id allocated`);
			}
			const { source, xmlns, ownCaseDatumId } = projectForm(
				moduleUuid,
				formUuid,
			);
			// The form's case changes on the wire, the same plan the link
			// projection reads (`casePlacementPlan.ts::planFormCaseWire`).
			// The export's identity names a load's list menu the way the
			// modules array does.
			const caseWire = planFormCaseWire(doc, formUuid, {
				attachmentTarget: opts.attachmentTarget ?? null,
				identity,
			});
			if (source) attachments[`${formUniqueId}.xml`] = source.xml;

			// After-submit navigation. With destinations, HQ reads `form_links`
			// only under `post_form_workflow = "form"`, and a built-in
			// otherwise is the FALLBACK workflow, whose frame HQ builds over
			// every non-blank link `xpath` (`_get_fallback_frame`); an
			// otherwise link is one more `form_links` entry, and with none the
			// fallback is `null`. Without destinations, the effective
			// `postSubmit` is the workflow itself.
			const projectedLinks = projectAfterSubmit(doc, linkContext, formUuid);
			const postFormWorkflow =
				projectedLinks === undefined
					? toHqWorkflow(effectivePostSubmit(doc, formUuid) ?? "app_home")
					: "form";
			const hqFormLinks =
				projectedLinks === undefined
					? []
					: projectedLinks.links.map((link) =>
							toHqFormLink(link, moduleUniqueIdOf, formUniqueIdOf),
						);

			const formName = localization.textMap(
				makeTranslationUnitId("form", formUuid, "name"),
			);
			// Raw `mod.caseType` for the same reason as `buildXFormSource`'s
			// `moduleCaseType` above: the depth map must match the deep
			// validator's accept map.
			const caseRefsLoad = buildCaseReferencesLoad(doc, formUuid, mod.caseType);
			const postFormWorkflowFallback =
				projectedLinks?.fallback.kind === "built-in"
					? toHqWorkflow(projectedLinks.fallback.destination)
					: null;
			const formShellObj: HqFormTree | HqAdvancedFormTree = advanced
				? advancedFormShell(
						formUniqueId,
						formName,
						xmlns,
						advancedActions(caseWire, form.type, formUuid),
						caseRefsLoad,
						source?.caseSaveReferences ?? {},
						postFormWorkflow,
						postFormWorkflowFallback,
						hqFormLinks,
					)
				: formShell(
						formUniqueId,
						formName,
						xmlns,
						CASE_LOADING_FORM_TYPES.has(form.type) ? "case" : "none",
						basicActions(caseWire, formUuid),
						caseRefsLoad,
						source?.caseSaveReferences ?? {},
						postFormWorkflow,
						postFormWorkflowFallback,
						hqFormLinks,
					);
			if (formShellObj.doc_type === "AdvancedForm") {
				const datums = entrySessionDatums(
					doc,
					linkContext,
					moduleUuid,
					formUuid,
				);
				formShellObj.actions = advancedActionsWithEntry(
					formShellObj.actions,
					datums,
				);
				formShellObj.arbitrary_datums = (form.computedDatums ?? []).map(
					(row) => {
						const datum = datums.find((d) => d.entryValueUuid === row.uuid);
						if (!datum?.function)
							throw new Error(
								"A calculated entry value needs its session function.",
							);
						return {
							doc_type: "ArbitraryDatum",
							datum_id: row.key,
							datum_function: serializeWire(datum.function, { target: "suite" })
								.text,
						};
					},
				);
			}
			if (form.submitLabel !== undefined)
				formShellObj.submit_label = localization.formSubmitLabels(formUuid);
			if (form.submissionConfirmation !== undefined)
				formShellObj.submit_notification_label =
					localization.formSubmissionConfirmations(formUuid);
			// Whether the form's entry asks for a case first: a basic form's
			// `requires`, and for an advanced form whether its plan holds a
			// load that is not the worker's (`AdvancedForm.requires`).
			const requiresCase =
				formShellObj.doc_type === "Form"
					? formShellObj.requires === "case"
					: caseWire.kind === "advanced" &&
						caseWire.loads.some((load) => !load.worker);
			formShellObj.auto_gps_capture = form.captureLocation === true;
			formShellObj.session_endpoint_id = form.entryPoint?.id ?? "";
			if (form.entryCaseCreations !== undefined) {
				const exposed = exposedEntryCaseCreations(
					doc,
					{ kind: "form", moduleUuid, formUuid },
					linkContext,
				);
				const argumentsByOperation = new Map(
					exposed.map((row) => [row.operationUuid, row.argumentId]),
				);
				// HQ saves list order and repeats. Its endpoint generator tests membership as it
				// walks the physical frame, so a repeated source value contributes one argument.
				formShellObj.function_datum_endpoints = form.entryCaseCreations.map(
					(uuid) => {
						const id = argumentsByOperation.get(uuid);
						if (!id)
							throw new Error(
								"A deep link case creation has no argument on its form.",
							);
						return id;
					},
				);
			}
			formShellObj.respect_relevancy =
				form.entryPoint?.ignoreDisplayConditions !== true;
			const formFilter = emitFormDisplayConditionForHq(
				form,
				requireExpressionContext(
					authoredDoc,
					{ entity: "form", uuid: formUuid, slot: "form_display_condition" },
					opts.lookupNaming,
				),
				opts.lookupNaming,
				ownCaseDatumId,
				entryDatumIdResolver(
					entryDatumIds(doc, linkContext, moduleUuid, formUuid),
				),
			);
			formShellObj.custom_icons = hqMenuBadges(
				projectMenuBadge(
					authoredDoc,
					{ kind: "form", uuid: formUuid },
					form.badge,
					opts.lookupNaming,
					ownCaseDatumId,
					entryDatumIdResolver(
						entryDatumIds(doc, linkContext, moduleUuid, formUuid),
					),
				),
				localization,
			);
			formShellObj.form_filter =
				formFilter === undefined
					? null
					: hqXPath(formFilter, requiresCase ? "case" : "no-case");

			// Stamp the form's menu-command media (icon + audio label) onto
			// the shell. CCHQ reads these `media_image` / `media_audio` dicts
			// to regenerate the suite command's `<display>` on import.
			const formMedia = localizedNavMediaDicts(
				form,
				assets,
				"expandDoc form media",
				localization,
			);
			Object.assign(formShellObj, formMedia);
			if (form.shadowOf) {
				if (formShellObj.doc_type !== "AdvancedForm")
					throw new Error("A shared form entry needs an advanced menu.");
				const { xmlns: _xmlns, actions, ...presentation } = formShellObj;
				return {
					...presentation,
					doc_type: "ShadowForm",
					xmlns: null,
					form_type: "shadow_form",
					shadow_parent_form_id: identity.formUniqueId(form.shadowOf.form),
					extra_actions: actions,
				} satisfies HqShadowFormTree;
			}
			return formShellObj;
		});

		// Case-list HQ JSON projection: columns (with per-kind format
		// dispatch + per-surface visibility), sort directives, the
		// always-on filter, and the `search_config` document
		// (search-screen chrome + per-input prompts + AND-composed
		// `_xpath_query`). The shared projection in `./hqJson/caseList`
		// shares authoring projection with the local suite. Native HQ/Core
		// proofs verify the resulting wire contracts independently.
		//
		// `hasCases` controls only WHETHER the projected case detail
		// lands — survey-only modules and modules with no case type
		// fall back to the empty-detail pair; their `search_config`
		// stays at the shell defaults regardless of authored content.
		const search = projectSearchOf(mod);
		const projection = projectCaseListForHq(
			lookupSessionLists.has(moduleUuid) ? withLookupSessionColumn(mod) : mod,
			listDoc,
			assets,
			opts.lookupNaming,
			undefined,
			undefined,
			identity.columnFieldWord,
			identity.moduleUniqueId,
			search &&
				requiredProjectSearchId(identity.projectSearchId?.(search.searchUuid)),
		);
		// A menu with no case list of its own (a survey menu, the hidden menu
		// of a no-matches form) still holds the one `name` column every new
		// menu gets in HQ on both screens, so its Case List page has a column
		// to save from and HQ builds what it built of a menu made there. That
		// column keeps the word its first plain column over the case's name is
		// kept under, the column a reading of the pair returns.
		const caseDetails = hasCases
			? projection.caseDetails
			: emptyListDetailPair(
					localization.languages,
					mod.caseListConfig === undefined
						? undefined
						: orderedColumns(mod.caseListConfig, "list").find(
								(column) =>
									column.kind === "plain" && column.field === "case_name",
							)?.uuid,
					identity.columnFieldWord,
				);
		// Every menu's empty-list text, in every app language: HQ's model
		// default holds `en` alone, and its module settings save writes the
		// page's language as an empty text, which reads blank in an app with
		// no English. Written on both pairs a menu can take, because the save
		// writes into a survey menu's short detail too.
		// A case list's own text (`projectCaseListForHq`) keeps its place.
		caseDetails.short.no_items_text ??= repeatForLanguages(
			localization.languages,
			EMPTY_CASE_LIST_TEXT,
		);

		// A menu uploads its own case type, a survey-only menu's included: HQ
		// builds nothing from it, and with it HQ's page offers the menu's
		// case list settings. `caseType` above, the gate, decides everything
		// built from the type. The hidden menu of a no-matches form holds its
		// host's type.
		const moduleName = localization.textMap(
			synthetic === undefined
				? makeTranslationUnitId("module", moduleUuid, "name")
				: makeTranslationUnitId("form", synthetic.formUuid, "name"),
		);
		const shell = advanced
			? advancedModuleShell(
					moduleUniqueIds[mIdx],
					moduleName,
					mod.caseType ?? "",
					forms.filter(
						(form): form is HqAdvancedFormTree | HqShadowFormTree =>
							form.doc_type !== "Form",
					),
					caseDetails,
					localization.defaultLanguage,
					localization.languages,
					declaresWebApps(doc),
				)
			: moduleShell(
					moduleUniqueIds[mIdx],
					moduleName,
					mod.caseType ?? "",
					forms.filter((form): form is HqFormTree => form.doc_type === "Form"),
					caseDetails,
					localization.languages,
					declaresWebApps(doc),
				);
		if (shell.doc_type === "Module" && mod.menuLayout === "grid")
			shell.display_style = "grid";
		// Faster loading, which HQ's build reads only with a case list
		// (`details.py::DetailContributor`, `detail_screen.py`).
		if (hasCases && mod.caseListConfig?.optimizations === true)
			shell.show_case_list_optimization_options = true;
		shell.session_endpoint_id = mod.entryPoint?.id ?? "";
		shell.case_list_session_endpoint_id = mod.caseListEntryPoint?.id ?? "";
		const rootModuleUuid = moduleParent(doc, moduleUuid);
		if (rootModuleUuid !== undefined && rootModuleUuid !== null) {
			const rootModuleId = moduleUniqueIdOf.get(rootModuleUuid);
			if (rootModuleId === undefined) {
				throw new Error(
					`Cannot emit child module ${moduleUuid}: root module ${rootModuleUuid} is missing`,
				);
			}
			shell.root_module_id = rootModuleId;
		}
		if (mod.autoSelectSingle && shell.doc_type === "AdvancedModule")
			shell.auto_select_case = true;
		// A hidden module is never on a menu (`menus.py::_generate_menu`
		// lowers the filter to `<menu relevant>`); the Register action reaches
		// it through a stack push, which ignores relevance.
		const moduleFilter =
			synthetic !== undefined
				? NEVER_RELEVANT
				: emitModuleDisplayCondition(
						mod,
						expressions({ slot: "module_display_condition" }),
						opts.lookupNaming,
					);
		if (synthetic === undefined)
			shell.custom_icons = hqMenuBadges(
				projectMenuBadge(
					authoredDoc,
					{ kind: "module", uuid: moduleUuid },
					mod.badge,
					opts.lookupNaming,
				),
				localization,
			);
		shell.module_filter =
			moduleFilter === undefined ? null : hqXPath(moduleFilter, "no-case");
		// A menu that shows its forms in the menu above is HQ's `put_in_root`.
		// Its own filter, name and media are written as they are: HQ's build
		// derives the menu id, the parent's name and the conjoined condition
		// from the flag (`suite_xml/sections/menus.py::_generate_menu`).
		if (moduleShowsFormsInMenuAbove(mod)) shell.put_in_root = true;

		if (noMatches !== undefined) {
			const registration = mod.caseListRegistrationForm;
			const hasRegistrationFiles =
				registration?.icon ||
				registration?.audioLabel ||
				registration?.mediaByLanguage ||
				registration?.mediaByFormerCode ||
				registration?.sharedMediaInAllLanguages;
			const formId = formUniqueIdOf.get(noMatches.formUuid);
			if (formId === undefined) {
				throw new Error(
					`Cannot emit case_list_form for module ${moduleUuid}: form ${noMatches.formUuid} has no unique id`,
				);
			}
			shell.case_list_form = {
				doc_type: "CaseListForm",
				form_id: formId,
				label: localization.textMap(
					caseListFormLabelUnit(
						authoredDoc,
						noMatches.hostModuleUuid,
						noMatches.formUuid,
					),
				),
				post_form_workflow:
					mod.caseListRegistrationForm?.afterSubmit === "new-case"
						? "default"
						: "case_list",
				...(hasRegistrationFiles &&
					localizedNavMediaDicts(
						registration,
						assets,
						"expandDoc empty search registration media",
						localization,
					)),
				relevancy_expression: hqXPath(
					noMatchesRelevancy(
						inlineSearchInstance(
							authoredDoc.modules[noMatches.hostModuleUuid].searchResultsName,
						),
					),
				),
			};
		}
		// A registration the case list always offers names the form where it
		// stands, in another menu: no hidden module, no relevancy (HQ writes
		// `relevancy_expression` only under `FOLLOWUP_FORMS_AS_CASE_LIST_FORM`).
		// HQ's two return values are `case_list` ("Go back to case list") and
		// `default` ("Proceed with registered case").
		const alwaysOffered = alwaysOfferedRegistrationOf(doc, moduleUuid);
		const alwaysOfferedFormId =
			alwaysOffered === undefined
				? undefined
				: formUniqueIdOf.get(alwaysOffered.formUuid);
		if (alwaysOffered !== undefined && alwaysOfferedFormId !== undefined) {
			const condition = caseListActionCondition(
				authoredDoc,
				moduleUuid,
				alwaysOffered.showWhen,
				"hq-json",
				opts.lookupNaming,
			);
			const media = localizedNavMediaDicts(
				alwaysOffered,
				assets,
				"expandDoc case list registration media",
				localization,
			);
			shell.case_list_form = {
				doc_type: "CaseListForm",
				form_id: alwaysOfferedFormId,
				...(condition !== undefined && {
					relevancy_expression: hqXPath(condition),
				}),
				label: localization.textMap(
					caseListFormLabelUnit(
						authoredDoc,
						moduleUuid,
						alwaysOffered.formUuid,
					),
				),
				// A selected parent's follow-up returns to the list: HQ's menu
				// settings page offers only "Go back to case list" for a form that
				// registers nothing (`module_view.js::caseListFormModel`).
				post_form_workflow:
					alwaysOffered.afterSubmit === "case-list" ||
					alwaysOffered.target?.kind === "chosen-parent"
						? "case_list"
						: "default",
				...media,
			};
		}

		const dormant = dormantRegistrationMedia(mod, authoredDoc.forms);
		const dormantFormId = dormant && formUniqueIdOf.get(dormant.formUuid);
		if (dormant && dormantFormId) {
			placements ??= activeRetainedMediaPlacements(authoredDoc);
			const heldFiles = placements;
			const mediaMap = (
				role: "icon" | "audio",
				property: "icon" | "audioLabel",
			) =>
				assets === undefined
					? {}
					: recordFromEntries(
							Object.entries(dormant.filesByCode).flatMap(
								([language, files]) => {
									const asset = files[property];
									if (!asset) return [];
									const path = heldFiles.get(
										mediaSiteKey({
											kind: "register-package",
											owner: moduleUuid,
											role,
											language,
											layer: "ordinary",
										}),
									)?.sourcePath;
									return [
										[
											language,
											placedMediaRef(asset, path, assets) ??
												requireAssetRef(asset, assets, "HQ installation media"),
										] as const,
									];
								},
							),
						);
			shell.case_list_form = {
				doc_type: "CaseListForm",
				form_id: dormantFormId,
				label: {},
				post_form_workflow:
					dormant.postSubmit === "case-list" ? "case_list" : "default",
				media_image: mediaMap("icon", "icon"),
				media_audio: mediaMap("audio", "audioLabel"),
			};
		}

		// Stamp the module's home-tile media (icon + audio label) and the
		// case-list link's media onto the shell + its `case_list` block.
		// CCHQ reads these dicts to regenerate the suite `<menu>` /
		// case-list-command `<display>` on import.
		const moduleMedia = localizedNavMediaDicts(
			mod,
			assets,
			"expandDoc module media",
			localization,
		);
		Object.assign(shell, moduleMedia);
		// `case_list.media_image` / `media_audio` are stamped below, with
		// the case list menu entry: the only shape where CCHQ emits a
		// case-list menu command for the icon to land on.

		// Overlay the projected `search_config` onto the shell. The
		// shell carries CCHQ defaults; the projection brings authored
		// chrome + inputs + AND-composed `_xpath_query`. Modules
		// without a case type collapse to the shell defaults
		// (`hasCases === false` blocks the case-detail projection, but
		// CCHQ's `CaseSearch` schema accepts the shell's defaults on
		// any module).
		if (hasCases) {
			shell.search_config = projection.searchConfig;
		} else if (projection.searchConfig.additional_case_types?.length) {
			shell.search_config.additional_case_types =
				projection.searchConfig.additional_case_types;
		}
		const savedInline = mod.heldInactiveSearchInline;
		if (savedInline && (!hasCases || !effectiveCaseSearchConfig(mod))) {
			shell.search_config.inline_search = true;
			shell.search_config.auto_launch = savedInline.opensSearchFirst;
			shell.search_config.default_search = savedInline.showsDefaultResults;
		}
		if (mod.searchResultsName !== undefined)
			shell.search_config.instance_name = mod.searchResultsName;

		// The case list menu entry (`Module.caseListMenuItem`) is HQ's
		// `case_list.show`: its own command after the menu's form commands
		// (`suite_xml/sections/menus.py`, `entries.py::EntriesHelper.entry_for_module`).
		// A menu with no forms holds it, since HQ refuses a menu with
		// neither forms nor a shown case list. Its label is the entry's own
		// label when authored, else the module's name.
		if (moduleHasCaseListMenuItem(mod)) {
			shell.case_list.show = true;
			shell.case_list.label = localization.textMap(
				caseListMenuItemLabelUnit({ ...mod, uuid: moduleUuid }),
			);
			// Case-list-link menu media — same dict shape as the module
			// home-tile media above. CCHQ renders it on the case-list
			// command that `case_list.show = true` produces, and the local
			// `.ccz` compiler reads the same shell, so both artifacts agree.
			// Empty dicts on the media-OFF path (`assets` undefined), so
			// byte-free output is unchanged.
			const caseListMedia = localizedNavMediaDicts(
				mod.caseListMenuItem,
				assets,
				"expandDoc case-list media",
				localization,
			);
			Object.assign(shell.case_list, caseListMedia);
		}

		// An advanced menu holds no `parent_select`: its forms load the
		// parent's case through their own loads (`advancedSelections.ts`).
		if (shell.doc_type === "Module" && mod.parentCaseModuleUuid !== undefined) {
			const parentId = moduleUniqueIdOf.get(mod.parentCaseModuleUuid);
			if (parentId === undefined)
				throw new Error(`Missing parent selector for module ${moduleUuid}.`);
			shell.parent_select = {
				active: true,
				relationship: "parent",
				module_id: parentId,
			};
		}

		const shared = mod.formsFromMenu;
		if (shared !== undefined) {
			if (shell.doc_type !== "Module")
				throw new Error(
					"A menu listing another menu's forms needs its own list settings.",
				);
			const sourceId = moduleUniqueIdOf.get(shared.menuUuid);
			if (!sourceId)
				throw new Error("The menu that provides these forms is missing.");
			const formId = (uuid: Uuid) => {
				const id = formUniqueIdOf.get(uuid);
				if (!id)
					throw new Error("A listed form is missing its deployment identity.");
				return id;
			};
			const {
				display_style: _style,
				case_type: _sourceType,
				...common
			} = shell;
			const mirror: HqApplicationTree["modules"][number] = {
				...common,
				doc_type: "ShadowModule",
				module_type: "shadow",
				forms: [],
				shadow_module_version: 2,
				source_module_id: sourceId,
				excluded_form_ids: (shared.excludedFormUuids ?? []).map(formId),
				form_session_endpoints: (doc.formOrder[shared.menuUuid] ?? []).flatMap(
					(uuid) => {
						const endpoint = shared.entryPoints?.find(
							(row) => row.formUuid === uuid,
						)?.entryPoint;
						return endpoint
							? [
									{
										doc_type: "ShadowFormEndpoint" as const,
										form_id: formId(uuid),
										session_endpoint_id: endpoint.id,
									},
								]
							: [];
					},
				),
			};
			return mirror;
		}
		return shell;
	};
	const modules: ReturnType<typeof moduleShellOf>[] = [];
	let formsSinceStop = 0;
	for (const [mIdx, moduleUuid] of sortedModuleUuids.entries()) {
		modules.push(moduleShellOf(moduleUuid, mIdx));
		formsSinceStop += sortedFormOrder[moduleUuid]?.length ?? 0;
		if (formsSinceStop >= FORMS_PER_EXPANSION_STEP) {
			formsSinceStop = 0;
			yield;
		}
	}
	yield;

	const derivedProfile = derivedProfileProperties(doc);
	const serialized = serializeHqApplication(
		applicationShell(doc.appName, modules, attachments, {
			cloudcareEnabled: declaresWebApps(doc),
			caseSharing: authoredDoc.appSettings.caseSharing,
			...appLevelValues(authoredDoc, localization, {
				options: { ...opts, assets },
				plan,
			}),
			profileProperties: appProfileProperties(authoredDoc),
			androidPackages: requiredAndroidPackages(
				authoredDoc.appSettings.requiredAndroidApps,
			).map(({ id }) => id),
			...(Object.keys(derivedProfile).length > 0 && {
				profileCustomProperties: derivedProfile,
			}),
		}),
	);
	const addOns = addOnsNeededBy(serialized);
	const {
		modules: printedModules,
		_attachments: printedAttachments,
		...app
	} = serialized;
	const profiles = wireBuildProfiles(authoredDoc, identity);
	return {
		...app,
		...(profiles && { build_profiles: profiles }),
		...(addOns.length === 0
			? {}
			: { add_ons: Object.fromEntries(addOns.map((slug) => [slug, true])) }),
		modules: printedModules,
		_attachments: printedAttachments,
	};
}

/** A basic form's actions, from its plan. */
function basicActions(caseWire: FormCaseWirePlan, formUuid: Uuid) {
	if (caseWire.kind === "basic") return caseWire.actions;
	throw new Error(
		`Nova planned form ${formUuid} as an advanced form, and its menu is emitted as a basic menu. A form's plan and its menu's kind are read from one answer (moduleKind.ts::emittedModuleKind), so they must agree.`,
	);
}

/**
 * An advanced form's actions, from its plan. A survey changes no case, so
 * in an advanced menu it is an `AdvancedForm` with no load and no open
 * action.
 */
function advancedActions(
	caseWire: FormCaseWirePlan,
	formType: BlueprintDoc["forms"][Uuid]["type"],
	formUuid: Uuid,
) {
	if (caseWire.kind === "advanced") return caseWire.actions;
	if (formType === "survey") return emptyAdvancedFormActions();
	throw new Error(
		`Nova planned form ${formUuid} as a basic form, and its menu is emitted as an advanced menu. A form's plan and its menu's kind are read from one answer (moduleKind.ts::emittedModuleKind), so they must agree.`,
	);
}

/** The stored locale override follows the carrier's current emitted position. */
function navigationMediaOverrides(
	plan: EmissionPlan,
	localization: CommCareLocalization,
	assets: AssetManifest | undefined,
): ReadonlyMap<string, Record<string, string>> {
	const byLanguage = new Map<string, Record<string, string>>();
	const add = (prefix: string, carrier: NavigationMedia | undefined) => {
		if (!carrier?.mediaByLanguage) return;
		for (const language of localization.languages) {
			const { icon, iconAddress, audioLabel, audioAddress } =
				localization.menuMediaOverride(language, carrier);
			if (
				iconAddress === undefined &&
				audioAddress === undefined &&
				(!assets || (icon === undefined && audioLabel === undefined))
			)
				continue;
			const values = byLanguage.get(language) ?? {};
			if (iconAddress !== undefined) values[`${prefix}.icon`] = iconAddress;
			else if (icon !== undefined && assets)
				values[`${prefix}.icon`] =
					placedMediaRef(
						icon,
						localization.navigationSourcePath(
							language,
							carrier,
							"icon",
							"override",
						),
						assets,
					) ?? requireAssetRef(icon, assets, "navigation icon translation");
			if (audioAddress !== undefined) values[`${prefix}.audio`] = audioAddress;
			else if (audioLabel !== undefined && assets)
				values[`${prefix}.audio`] =
					placedMediaRef(
						audioLabel,
						localization.navigationSourcePath(
							language,
							carrier,
							"audio",
							"override",
						),
						assets,
					) ??
					requireAssetRef(audioLabel, assets, "navigation audio translation");
			byLanguage.set(language, values);
		}
	};
	const doc = plan.doc;
	for (const [index, uuid] of workerModuleOrder(doc).entries()) {
		const menu = doc.modules[uuid];
		add(`modules.m${index}`, menu);
		add(`case_lists.m${index}`, menu.caseListMenuItem);
		add(`case_list_form.m${index}`, menu.caseListRegistrationForm);
		for (const [at, form] of orderedFormUuids(doc, uuid).entries())
			add(`forms.m${index}f${at}`, doc.forms[form]);
	}
	return byLanguage;
}

/**
 * The app-level values `expandDoc` and `expandAppShell` both write: the
 * languages, each language's strings, and GPS capture for a Connect app.
 * One helper feeds both, so the shell and the update a first publish sends
 * never disagree on them.
 *
 * A language's strings are its language names, and `app.display.name` and
 * `homescreen.title` only where that language localizes the app's name:
 * HQ's build writes both at the app's name for a language that stores
 * neither, so writing them there changes no built string and leaves none
 * stale after a rename. Every other key of HQ's `translations` is the
 * target's (`appStringKeys.ts`), and the update carries it from HQ's read.
 */
function appLevelValues(
	doc: BlueprintDoc,
	localization: CommCareLocalization,
	projection?: { options: ExpandOptions; plan: EmissionPlan },
): {
	readonly firstMenuGrid: boolean;
	readonly formMenuStyle: "none" | "all" | "some";
	readonly autoGpsCapture: boolean;
	readonly langs: string[];
	readonly translations: Record<string, Record<string, string>>;
} {
	// The app name's two strings are written whatever the projection; every other generated key
	// only where a projection derives it.
	const overrides = hasOutputOverrides(doc)
		? generatedWordingOverrides(
				doc,
				projection
					? generatedWordingKeys(doc, projection.plan, projection.options)
					: appNameWordingKeys(doc),
			)
		: {};
	const mediaOverrides =
		projection === undefined
			? undefined
			: navigationMediaOverrides(
					projection.plan,
					localization,
					projection.options.assets,
				);
	const caseImageOverrides =
		projection === undefined
			? undefined
			: caseImageOverridesForHq(
					projection.plan,
					localization,
					projection.options,
				);
	const appNameByLanguage = localization.textMap(
		makeTranslationUnitId("app", "name"),
	);
	return {
		// A Connect app captures location on every form. Over an app brought
		// in from CommCare HQ that left it off, the first-publish register
		// declares the change (`connect-app-captures-location`).
		autoGpsCapture: capturesDeviceLocation(doc),
		firstMenuGrid: doc.appSettings.firstMenuLayout === "grid",
		formMenuStyle:
			doc.appSettings.formMenuLayout === "grid"
				? "all"
				: doc.appSettings.formMenuLayout === "individual"
					? "some"
					: "none",
		langs: [...localization.languages],
		translations: Object.fromEntries(
			localization.languages.map((language) => {
				const appName = appNameByLanguage[language];
				return [
					language,
					{
						...(appName !== undefined &&
							appName !== doc.appName && {
								"homescreen.title": appName,
								"app.display.name": appName,
							}),
						...Object.fromEntries(
							localization.languages.map((code) => [
								code,
								localization.languageName(code),
							]),
						),
						...overrides[language],
						...mediaOverrides?.get(language),
						...caseImageOverrides?.get(language),
					},
				];
			}),
		),
	};
}

/**
 * The keys of the empty app a first publish creates, in the order the body
 * writes them. The list is its own, and does not follow what
 * `applicationShell` writes: the shell is the one body that meets no source
 * read and no overlay, and the create baseline's ownership and the capture
 * peer's assumed source are both stated over these exact keys, so a key
 * reaches the shell only where this list names it.
 */
export const APP_SHELL_KEYS = [
	"doc_type",
	"application_version",
	"name",
	"langs",
	"translations",
	"auto_gps_capture",
	"case_sharing",
	"modules",
	"_attachments",
	"build_profiles",
] as const satisfies readonly (keyof HqApplication)[];

export type AppShellKey = (typeof APP_SHELL_KEYS)[number];

/** The body of the empty app a first publish creates. */
export type HqAppShell = Pick<HqApplication, AppShellKey>;

/**
 * The empty app a first publish creates before the ordinary in-place update
 * fills it: no menus, no attachments, no `add_ons`, no `profile` and no
 * `location_fixture_restore`, which the update writes over the shell's
 * source read, and no `build_spec`, `logo_refs` or `multimedia_map`, which
 * Nova never sends. The shell carries the app-wide location choice. With no form there is
 * no form id for HQ to re-mint, and HQ refuses to build an app with no menus
 * (`helpers/validators.py::ApplicationValidator._check_modules`), so no
 * build can hold an id the update did not write.
 */
export function expandAppShell(
	doc: BlueprintDoc,
	identity?: WireIdentity,
): HqAppShell {
	const app = serializeHqApplication(
		applicationShell(
			doc.appName,
			[],
			{},
			{
				cloudcareEnabled: declaresWebApps(doc),
				caseSharing: doc.appSettings.caseSharing,
				...appLevelValues(doc, commCareLocalization(doc)),
			},
		),
	);
	const shell: Partial<Record<AppShellKey, unknown>> = {};
	for (const key of APP_SHELL_KEYS) {
		if (Object.hasOwn(app, key)) shell[key] = app[key];
	}
	const profiles = wireBuildProfiles(doc, identity);
	if (profiles) shell.build_profiles = profiles;
	return shell as HqAppShell;
}

/**
 * Nova's build of a document, which the hidden column that loads a lookup's
 * session is decided by (`suite/case-list/lookupSessionColumn.ts`). The
 * column's module cannot import the emitters (they import it), so it is
 * provided to that module as this one loads, and `lookupSessionBuild.ts`
 * hands the same function to callers outside the emitters: one function, so
 * the verdict kept for a document under the provided build answers them all.
 */
export const novaLookupSessionBuild: LookupSessionBuild = (given, options) => {
	// One build reads one settled document, as every emission does.
	const doc = settledCopyOf(given);
	const build = { ...options, lookupNaming: identityLookupWireNaming() };
	const app = expandDoc(doc, build);
	return { app, navigation: compileSuiteNavigation(app, doc, build) };
};
provideLookupSessionBuild(novaLookupSessionBuild);
