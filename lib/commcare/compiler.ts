import { requiredAndroidPackages } from "@/lib/commcare/androidAppDependencies";
import {
	defaultAppStringsHeldText,
	defaultTableText,
} from "@/lib/commcare/appStringKeys";
import { targetProfileProperties } from "@/lib/commcare/keptProfile";
import {
	profileServerProperties,
	profileUniqueId,
	type RuntimeTarget,
} from "@/lib/commcare/runtimeTarget";
import { caseListActionCondition } from "@/lib/commcare/suite/case-list/actionCondition";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import {
	menuFormUuidsOf,
	menuWithInheritedCaseSettings,
} from "@/lib/domain/listedForms";
import { effectiveAppLocalization } from "@/lib/domain/localization";
import {
	activeRetainedMediaPlacements,
	retainedMediaAvailability,
} from "@/lib/domain/mediaPlacement";
import { walkAssetRefs } from "@/lib/domain/mediaRefs";
import {
	isUnmappedNavigationRecording,
	type NavigationMedia,
	ordinaryAssetInInstallation,
} from "@/lib/domain/navigationMedia";
import { declaresWebApps } from "@/lib/domain/platforms";
import { buildEntryPointSuite } from "./entryPointSuite";
import {
	generatedWordingKeys,
	generatedWordingOverrides,
} from "./generatedWording";
import { projectMenuBadge } from "./menuBadge";
import { jrFileRef, requireAssetRef } from "./multimedia/assetWirePath";
import { hqFileReferences } from "./multimedia/hqFileReferences";
import { placedMediaRef, withPlacedMediaFiles } from "./multimedia/placedFiles";
import { basicActionsWriteWorker } from "./session";
import { inlineSearchInstance } from "./suite/case-search/types";
import type { TargetFacts } from "./targetFacts";
import type { TargetFill } from "./targetOverlay";
import { COMMCARE_VERSION_FLOOR } from "./versionFloor";
import type { WireIdentity } from "./wireIdentity";
import { findDataElement } from "./xform/domSplice";
import { assertAnswerDataReachesReceiver } from "./xform/submittedData";
import { assertXml } from "./xmlParse";
// lib/commcare/compiler.ts
//
// HqApplication + BlueprintDoc → .ccz Buffer.
//
// The compile pipeline takes the expanded HQ JSON (produced by
// `expandDoc`) and the source `BlueprintDoc`, and produces a .ccz ZIP
// archive ready for CommCare Mobile. The archive contains:
//
//   - profile.ccpr                : app profile (identity, versions, settings, suite descriptors, logo)
//   - suite.xml                   : menus, commands, case details, entries, locales
//   - media_suite.xml             : media resource descriptor (empty when no media)
//   - commcare/<hash>.<ext>       : one bundled file per referenced media asset
//   - {lang}/app_strings.txt      : per-language localized string tables
//   - modules-{m}/forms-{f}.xml   : one XForm per form, with case blocks injected
//
// The domain doc is walked in lockstep with `hqJson.modules` so per-form
// metadata that the HQ wire shape doesn't carry (form type) can be
// resolved without index arithmetic. The parallel order is guaranteed
// by construction from `expandDoc`.
//
// Every XForm is re-validated after case-block injection; structural
// problems (orphaned binds, dangling refs) surface as a thrown Error
// before packaging.
//
// `suite.xml` and `profile.ccpr` are CONSTRUCTED as `domhandler` element
// trees and serialized once via `serializeXml`. There is NO
// template-literal XML in this file: every attribute value flows through
// `setAttribute` (the `attribs` object literal); every text value flows
// through a `Text` node; the serializer is the single, exclusive
// escaping authority. The `<?xml version="1.0"?>` declaration is the
// only literal — `serializeXml` does not emit XML declarations, so
// the compiler prepends one before each rendered tree.

import { type Element, isTag } from "domhandler";
import {
	emptyFormActions,
	type FormActions,
	type HqAnyForm,
	type HqApplication,
} from "@/lib/commcare";
import { ENTRY_ASSERTION_MESSAGES } from "@/lib/commcare/advancedEntryValues";
import {
	type FormCaseWirePlan,
	planFormCaseWire,
} from "@/lib/commcare/casePlacementPlan";
import {
	appStringsMemberPath,
	formMemberPath,
	MEDIA_SUITE_MEMBER,
	PROFILE_MEMBER,
	SUITE_MEMBER,
} from "@/lib/commcare/cczMembers";
import { derivedProfileProperties } from "@/lib/commcare/derivedProfile";
import { el, text, xel } from "@/lib/commcare/elementBuilders";
import {
	moduleExpressionContexts,
	requireExpressionContext,
} from "@/lib/commcare/expressionContext";
import {
	caseListActionDatums,
	caseListActionReturnFrames,
	caseListActionTarget,
	caseListSessionDatums,
	caseListStepDatumId,
	entryDatumIdResolver,
	entryDatumIds,
	entrySessionDatums,
	type FormLinkProjectionContext,
	formCommandId,
	formLinkProjectionContext,
	inlineSearchFor,
	menuIdOf,
	moduleCaseTypeForActions,
	moduleDestinationFrameChildren,
	moduleIndexOf,
	parentMenuDestinationFrameChildren,
	parentSelectModuleUuid,
	previousFrameChildren,
	projectAfterSubmit,
	selectedCaseSessionDatum,
	sessionDataRef,
} from "@/lib/commcare/formLinkProjection";
import { isLocaleFileValue, localeFileText } from "@/lib/commcare/localeFile";
import {
	type CommCareLocalization,
	commCareLocalization,
} from "@/lib/commcare/localization";
import type {
	CompiledLookupFixtureSet,
	PreparedLookupWire,
} from "@/lib/commcare/lookup/fixtures";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import type { AssetManifest } from "@/lib/commcare/multimedia/assetWirePath";
import { buildMediaBundle } from "@/lib/commcare/multimedia/bundle";
import { buildLogoProfileProperty } from "@/lib/commcare/multimedia/logoEntry";
import { buildNavMenuNode } from "@/lib/commcare/multimedia/navMenuMedia";
import { serializeXml } from "@/lib/commcare/serializeXml";
import {
	buildEntryElement,
	deriveCaseListEntryDefinition,
	deriveEntryDefinition,
	type EntryDefinition,
	type SessionDatum,
	sessionDatumRequiresSelection,
} from "@/lib/commcare/session";
import { buildLongDetail } from "@/lib/commcare/suite/case-list/longDetail";
import {
	buildShortDetail,
	type RegisterActionContext,
} from "@/lib/commcare/suite/case-list/shortDetail";
import { buildInlineClaimPost } from "@/lib/commcare/suite/case-search/claim";
import { moduleUsesInlineSearch } from "@/lib/commcare/suite/case-search/inlineSearch";
import {
	NEVER_RELEVANT,
	noMatchesRelevancy,
} from "@/lib/commcare/suite/case-search/noMatches";
import { buildRemoteRequest } from "@/lib/commcare/suite/case-search/remoteRequest";
import {
	emitFormDisplayConditionForSuite,
	emitModuleDisplayCondition,
} from "@/lib/commcare/suite/displayConditions";
import {
	FORM_SUBMIT_LABEL,
	formSubmitLabelLocaleId,
} from "@/lib/commcare/suite/formStrings";
import { errorToString } from "@/lib/commcare/validator/errors";
import { validateMediaSuite } from "@/lib/commcare/validator/mediaSuiteOracle";
import {
	readSuiteForOracle,
	validateSuiteStrings,
	validateSuiteStructure,
} from "@/lib/commcare/validator/suiteOracle";
import { validateXForm } from "@/lib/commcare/validator/xformOracle";
import { addAdvancedCaseBlocks } from "@/lib/commcare/xform/advancedCaseBlocks";
import { addCaseBlocks } from "@/lib/commcare/xform/caseBlocks";
import { stripVellumAttributesFrom } from "@/lib/commcare/xform/deviceForm";
import { parseXForm, serializeXForm } from "@/lib/commcare/xform/domSplice";
import { setFormVersionOn } from "@/lib/commcare/xform/formVersion";
import { addMetaBlockTo } from "@/lib/commcare/xform/metaBlock";
import { zipMembers } from "@/lib/commcare/zipMembers";
import { orderedFormUuids } from "@/lib/doc/fieldWalk";
import {
	alwaysOfferedRegistrationOf,
	type BlueprintDoc,
	CASE_LOADING_FORM_TYPES,
	caseListActionHosts,
	effectiveCaseSearchConfig,
	effectivePostSubmit,
	makeTranslationUnitId,
	menuContributionLayout,
	moduleHasCaseListMenuItem,
	moduleParent,
	moduleShowsFormsInMenuAbove,
	projectedModulePreorder,
	type TranslationUnitId,
	type Uuid,
	type WireStringSource,
} from "@/lib/domain";
import { caseImageSelection } from "@/lib/domain/caseImageFiles";
import {
	caseListFormLabelUnit,
	caseListMenuItemLabelUnit,
	emissionPlan,
} from "./emissionPlan";
import { buildMediaSuiteXml } from "./multimedia/mediaSuiteXml";
import { detailBindings } from "./suite/case-list/detailBindings";
import {
	caseContextDetailIds,
	caseContextLineDetail,
} from "./suite/case-list/formContext";
import type { CaseImageLocale } from "./suite/case-list/types";
import { installationProfileKey } from "./wireIdentity";
import { needsSingleGroup } from "./workerGroupsWire";
import { w } from "./xpath/wire/builders";
import { type InstanceDecl, InstanceSink } from "./xpath/wire/instances";

/** Compile-time options. `assets` is the resolved media manifest; when
 *  present the archive bundles the referenced files + media_suite.xml +
 *  logo property + menu/command media. Absent = media-free archive
 *  (empty `media_suite.xml`, no logo property, no bundled media bytes,
 *  bare `<text>` nav nodes — the same archive shape with no media
 *  artifacts). */
export interface CompileOptions {
	/** Device builds may install an ordered subset of the app languages. */
	readonly installationProfileUuid?: Uuid;
	/** The deployment the archive is made for: no archive is compiled without one. */
	readonly runtimeTarget: RuntimeTarget;
	assets?: AssetManifest;
	/**
	 * Prepared lookup wire from the export boundary: identity naming plus
	 * the budget-checked fixture blocks built from the one validated
	 * snapshot. Present only when the doc references lookup tables on the
	 * local-CCZ path.
	 */
	lookup?: PreparedLookupWire;
	/**
	 * The blueprint's `mutation_seq` at compile time: the sequence. It is
	 * `cc-content-version`, `cc-app-version`, every form and locale
	 * resource's version and every form's data `version`, so a later
	 * download is newer in every resource the document changed. Absent reads
	 * 1, for a caller that holds no app row.
	 */
	compiledAtSeq?: number;
	/**
	 * How many HQ apps the target's deployment held before the one it holds
	 * now. The archive's version, which the profile, its two suite resources
	 * and `<suite>` carry, is the sequence plus this, so a file made after the
	 * target's HQ app was made afresh is newer to a phone at an unchanged
	 * sequence. Absent reads 0.
	 */
	earlierHqApps?: number;
	/**
	 * The target project space holds `USH_EMPTY_CASE_LIST_TEXT`, so every
	 * short detail carries the empty-list text, as HQ's build there does.
	 * Absent reads false.
	 */
	emptyCaseListText?: boolean;
	/**
	 * What the target project space holds of the values Nova leaves to
	 * CommCare HQ, read from its deployment's baseline: the archive writes
	 * them as HQ's build there does (the profile's kept settings, its server
	 * properties and worker activity credential, each language's runtime UI
	 * text, location capture, and on a deployment Nova brought in, CommCare
	 * HQ's language names). Absent or null reads Nova's own values.
	 */
	targetFacts?: TargetFacts | null;
	/**
	 * The target project space holds an app Nova brought in (its live app
	 * mapping is `adopted`): no one seeds a profile setting there, so a
	 * seeded setting the project space holds no value for, or one no read of
	 * it tells, stays absent, as HQ's build there leaves it. Absent reads
	 * false.
	 */
	adopted?: boolean;
	/**
	 * The identity the HQ JSON was expanded under (`ExpandOptions.identity`).
	 * The menu and form ids come in the HQ JSON; the archive reads the word
	 * the target keeps each case list column's property under from it, which
	 * names the column's app strings as HQ's build there names them. Absent
	 * reads the derivation.
	 */
	identity?: WireIdentity;
}

/**
 * The Register action of a host module, HQ's
 * `DetailContributor.get_case_list_form_action`: the target form's own
 * command (`m{M}-f{K}`, in the hidden module of a form offered after an empty
 * search), then every datum of the target entry in order
 * (`get_datums_for_action`), a function datum as its function and a
 * selection datum as the session value of the host's FIRST menu form's datum
 * of the same case type (`case-list-form-suite-parent-child-basic.xml`). HQ
 * matches against that one form and drops a selection datum it cannot match,
 * so a host without menu forms offers function datums alone. The label's
 * locale is the host's `case_list_form.m{H}`; the slot's media rides only on
 * the arm that holds it.
 */
function registerActionFor(
	doc: BlueprintDoc,
	linkContext: FormLinkProjectionContext,
	hostModuleUuid: Uuid,
	target: { readonly moduleUuid: Uuid; readonly formUuid: Uuid },
	localization: CommCareLocalization,
	assets: AssetManifest | undefined,
): RegisterActionContext {
	const slot = alwaysOfferedRegistrationOf(doc, hostModuleUuid);
	const media = emittedNavigationMedia(localization, slot, assets);
	const relevant =
		slot === undefined
			? noMatchesRelevancy(
					inlineSearchInstance(doc.modules[hostModuleUuid].searchResultsName),
				)
			: caseListActionCondition(
					linkContext.expressionDoc,
					hostModuleUuid,
					slot.showWhen,
					"suite",
					linkContext.lookupNaming,
				);
	return {
		commandId: formCommandId(linkContext, target.moduleUuid, target.formUuid),
		datums: caseListActionDatums(doc, linkContext, hostModuleUuid, target).map(
			({ target, value }) => ({
				id: target.id,
				value,
			}),
		),
		...(relevant !== undefined && { relevant }),
		labelLocaleId: `case_list_form.m${moduleIndexOf(linkContext, hostModuleUuid)}`,
		...media,
	};
}

function emittedNavigationMedia(
	localization: CommCareLocalization,
	carrier: NavigationMedia | undefined,
	assets: AssetManifest | undefined,
) {
	if (!carrier) return {};
	const media = localization.navigationMedia(
		localization.defaultLanguage,
		carrier,
	);
	const icon =
		media.iconAddress ??
		(assets &&
			media.icon &&
			placedMediaRef(media.icon, media.iconSourcePath, assets));
	const audio =
		media.audioAddress ??
		(assets &&
			media.audioLabel &&
			placedMediaRef(media.audioLabel, media.audioSourcePath, assets));
	return {
		icon: icon === undefined ? media.icon : { address: icon },
		audioLabel: audio === undefined ? media.audioLabel : { address: audio },
	};
}

/**
 * What `compileCczParts` takes: `CompileOptions` with the lookup wire split
 * in two. The walk prints every lookup read under `lookupNaming`, and the
 * suite embeds `lookupFixtures`' blocks, which the suite oracle resolves
 * each `jr://fixture` declaration against.
 */
export type CompilePartsOptions = Omit<CompileOptions, "lookup"> & {
	readonly streamMedia?: boolean;
	readonly lookupNaming?: LookupWireNaming;
	readonly lookupFixtures?: CompiledLookupFixtureSet;
};

/** Case images can name a file which HQ prunes from the worker's
 * installation. Keep the complete manifest available to emit those locale
 * strings, then package only the case-image files the installation has. */
function installedMediaOf(
	doc: BlueprintDoc,
	assets: AssetManifest,
	profileUuid: Uuid | undefined,
	hqJson: HqApplication,
): AssetManifest {
	const caseImages = new Set<string>();
	const otherUses = new Set<string>();
	const navigation = new Map<string, "icon" | "audioLabel">();
	for (const reference of walkAssetRefs(doc)) {
		if (reference.location.kind === "image_map_mapping") {
			caseImages.add(reference.assetId);
		} else {
			otherUses.add(reference.assetId);
			if (
				"translationOverride" in reference.location &&
				reference.location.translationOverride &&
				!reference.location.iconPackagedByLogo
			)
				navigation.set(
					reference.assetId,
					reference.slotKind === "audio" ? "audioLabel" : "icon",
				);
		}
	}
	for (const asset of otherUses) caseImages.delete(asset);
	const placements = [...activeRetainedMediaPlacements(doc).values()];
	const hasRetainedLogoPath = placements.some(
		({ site }) => site.kind === "logo",
	);
	const placedAssets = new Set<string>(
		placements.map((placement) => placement.asset),
	);
	const publishedPaths = placements.length
		? hqFileReferences(hqJson)
		: undefined;
	if (caseImages.size === 0 && navigation.size === 0 && placements.length === 0)
		return assets;
	const app = effectiveAppLocalization(doc.localization);
	const languages =
		profileUuid === undefined
			? undefined
			: installationLanguages(doc, profileUuid);
	const codes =
		languages && new Set(languages.map((language) => app.wireCodes[language]));
	const isRetainedFileInstalled = retainedMediaAvailability(
		doc,
		placements,
		codes,
	);
	return new Map(
		[...assets].filter(([id, asset]) => {
			if (
				placedAssets.has(asset.assetId) &&
				!asset.retainedSourcePath &&
				(id !== doc.logo || hasRetainedLogoPath) &&
				!publishedPaths?.has(asset.wirePath)
			)
				return false;
			const source = asset.retainedSourcePath ?? jrFileRef(asset.wirePath);
			const installed = isRetainedFileInstalled(asset.assetId, source);
			if (installed !== undefined) return installed;
			const role =
				navigation.get(id) ?? (caseImages.has(id) ? "icon" : undefined);
			return (
				role === undefined ||
				id === doc.logo ||
				ordinaryAssetInInstallation(doc, app, role, id, languages)
			);
		}),
	);
}

/** An archive's content before its app-string tables are serialized. */
export interface CczParts {
	readonly retainedAudioLocales: ReadonlySet<string>;
	readonly imageLocales: ReadonlyMap<string, CaseImageLocale>;
	readonly installedMedia: AssetManifest;
	/** Every text entry of the archive but each language's `app_strings.txt`, by its path. */
	readonly files: Readonly<Record<string, string>>;
	/** The media bundle's byte entries, as `packageCcz` takes them. */
	readonly mediaEntries: readonly {
		readonly path: string;
		readonly bytes: Buffer;
	}[];
	/**
	 * Each language directory's app-string table, as values, before any is
	 * serialized: `default` first, then each language's own directory, each
	 * table in the order the archive writes its lines.
	 */
	readonly tables: Readonly<Record<string, ReadonlyMap<string, string>>>;
	/** Each app string's source unit, as the walk filled it. */
	readonly wordingUnits: Readonly<Record<string, TranslationUnitId>>;
	readonly appStringUnits: Readonly<Record<string, WireStringSource>>;
}

/** HQ's instance post-processor walks the actual entry and the fields and
 * nodesets of its selected, confirming and persistent details. A condition
 * may consume only a dependency declared on this very entry. */
function assertDetailConditionData(
	entry: Element,
	reads: readonly InstanceDecl[],
): void {
	if (!reads.length) return;
	const declared = new Map(
		entry.children.flatMap((child) =>
			isTag(child) && child.name === "instance"
				? [[child.attribs.id, child.attribs.src] as const]
				: [],
		),
	);
	for (const read of reads) {
		if (declared.get(read.id) !== read.src)
			throw new Error(
				`The case screen's entry does not load '${read.id}' for its tab condition. Choose a condition using the selected case or data loaded on that route.`,
			);
	}
}

/**
 * Compile an HQ application JSON (already expanded from a domain doc)
 * into a .ccz archive `Buffer`.
 *
 * `doc` is the source `BlueprintDoc` — its `moduleOrder` / `formOrder`
 * walk mirrors `hqJson.modules` / `hqJson.modules[m].forms` exactly,
 * which lets us resolve the form-type metadata (absent from the HQ
 * wire shape) while producing the session entry for each form.
 *
 * `opts.assets` is the resolved media manifest. It MUST be built from
 * the SAME manifest passed to `expandDoc` (so the jr:// references the
 * XForms + shells carry resolve to bundled files); the route that loads
 * assets passes one manifest to both. Absent = media-free archive.
 *
 * `compileCczParts` is the same walk up to each language's app-string
 * table and before any is serialized, and
 * `lib/commcare/appStrings.ts::localAppStringTable` reads a document's app
 * strings from it. This function writes each `<dir>/app_strings.txt` from
 * those tables, every value spelled as HQ's build spells it
 * (`hqLocaleFileValue`), and packages the archive.
 */
export function compileCcz(
	hqJson: HqApplication,
	appName: string,
	authoredDoc: BlueprintDoc,
	opts: CompileOptions,
): Buffer {
	const { lookup, ...rest } = opts;
	const parts = compileCczParts(hqJson, appName, authoredDoc, {
		...rest,
		...(lookup !== undefined && {
			lookupNaming: lookup.naming,
			lookupFixtures: lookup.fixtures,
		}),
	});
	const files: Record<string, string> = { ...parts.files };
	for (const [dir, table] of Object.entries(parts.tables)) {
		files[appStringsMemberPath(dir)] = localeFileText(
			table,
			parts.retainedAudioLocales,
		);
	}
	return packageCcz(files, parts.mediaEntries);
}

/**
 * The walk `compileCcz` packages: every form, the suite, the profile and the
 * media suite, each through its oracle, and each language directory's
 * app-string table, with the suite checked against every table. A value is
 * returned as the text it is; serializing it is the caller's.
 */
export function compileCczParts(
	hqJson: HqApplication,
	appName: string,
	authoredDoc: BlueprintDoc,
	opts: CompilePartsOptions,
): CczParts {
	return compileArchive(hqJson, appName, authoredDoc, opts, "archive");
}

/** The command nodes of the same suite the archive path emits. No fixture
 * bytes, XForm injection, archive validation, or locale files are needed. */
export function compileSuiteNavigation(
	hqJson: HqApplication,
	doc: BlueprintDoc,
	opts: CompilePartsOptions,
): readonly Element[] {
	return compileArchive(hqJson, doc.appName, doc, opts, "navigation");
}

function compileArchive(
	hqJson: HqApplication,
	appName: string,
	doc: BlueprintDoc,
	opts: CompilePartsOptions,
	mode: "archive",
): CczParts;
function compileArchive(
	hqJson: HqApplication,
	appName: string,
	doc: BlueprintDoc,
	opts: CompilePartsOptions,
	mode: "navigation",
): readonly Element[];
function compileArchive(
	hqJson: HqApplication,
	appName: string,
	authoredDoc: BlueprintDoc,
	opts: CompilePartsOptions,
	mode: "archive" | "navigation",
): CczParts | readonly Element[] {
	// The same derived module sequence the expander walked
	// (`emissionPlan.ts`): authored modules with their menu forms, then the
	// hidden module of each no-matches registration form.
	const plan = emissionPlan(authoredDoc);
	const doc = plan.doc;
	const hqModules = hqJson.modules;
	const attachments = hqJson._attachments;
	const ordinaryForms = new Map(
		hqModules.flatMap((module) =>
			module.forms.flatMap((form) =>
				form.doc_type === "AdvancedForm"
					? [[form.unique_id, form] as const]
					: [],
			),
		),
	);
	const assets = opts.assets && withPlacedMediaFiles(authoredDoc, opts.assets);
	const lookupNaming = opts.lookupNaming;
	const localization = commCareLocalization(
		authoredDoc,
		opts.installationProfileUuid,
	);
	const sequence = opts.compiledAtSeq ?? 1;
	const archiveVersion = sequence + (opts.earlierHqApps ?? 0);
	const emptyCaseListText = opts.emptyCaseListText === true;
	const facts = opts.targetFacts ?? null;
	const columnFieldWord = opts.identity?.columnFieldWord;

	// Output file map — each entry becomes a zip entry at the end.
	const files: Record<string, string> = {};

	// Media bundle: media_suite.xml descriptor and the CCZ byte entries. With no
	// manifest the bundle is empty and `mediaSuiteXml` is the byte-identical
	// empty placeholder, so a media-free app's archive is unchanged.
	const installedMedia =
		assets === undefined
			? new Map()
			: installedMediaOf(doc, assets, opts.installationProfileUuid, hqJson);
	const mediaMembers = new Map(
		[...installedMedia.values()].map((asset) => [asset.wirePath, asset]),
	);
	const mediaBundle = opts.streamMedia
		? {
				cczEntries: [],
				mediaSuiteXml: buildMediaSuiteXml([...mediaMembers.values()]),
			}
		: buildMediaBundle(installedMedia, "compileCcz");

	// The set of `commcare/<hash><ext>` wire paths bundled into the archive
	// — derived from the SAME asset manifest the expander stamped jr://
	// references against. Both the XForm and suite oracle invocations below
	// receive this set so a generator drift between "what gets emitted as a
	// jr:// reference" and "what gets bundled" surfaces as an oracle finding
	// at compile time instead of as a broken-icon symptom on device.
	const bundledWirePaths = new Set(mediaMembers.keys());

	if (mode === "archive") {
		files[PROFILE_MEMBER] = generateProfile({
			doc: authoredDoc,
			appName,
			runtimeTarget: opts.runtimeTarget,
			facts,
			seeds: opts.adopted === true ? "target" : "nova",
			firstLanguage: localization.languages[0],
			...(opts.installationProfileUuid && {
				buildProfileId: installationProfileKey(
					opts.installationProfileUuid,
					opts.identity,
				),
			}),
			sequence,
			archiveVersion,
			logoProperty: buildLogoProfileProperty(
				doc.logo,
				assets,
				"compileCcz logo",
				localization.retainedMediaSourcePath({ kind: "logo" }),
			),
			derivedProperties: derivedProfileProperties(doc),
		});
		assertXml(files[PROFILE_MEMBER]);
		files[MEDIA_SUITE_MEMBER] = mediaBundle.mediaSuiteXml;
	}

	// `appStrings` is populated as we walk modules/forms; flushed once
	// per language at the end.
	const appStrings: Record<string, string> = {
		"homescreen.title": appName,
		"app.display.name": appName,
		"cchq.case": "Case",
	};
	const submitLabels = new Map<string, Readonly<Record<string, string>>>();
	for (const { id, name } of requiredAndroidPackages(
		doc.appSettings.requiredAndroidApps,
	))
		appStrings[`android.package.name.${id}`] = name;
	const appStringUnits: Record<string, WireStringSource> = {
		"homescreen.title": makeTranslationUnitId("app", "name"),
		"app.display.name": makeTranslationUnitId("app", "name"),
	};
	const columnWordings: Record<string, TranslationUnitId> = {};
	const imageMappingLocales = new Map<string, CaseImageLocale>();
	const menuMediaLocales = new Map<
		string,
		{ carrier: NavigationMedia; role: "icon" | "audioLabel" }
	>();
	function collectMenuFiles(
		base: string,
		carrier: NavigationMedia | undefined,
	) {
		if (
			!carrier ||
			(!carrier.mediaByLanguage &&
				!carrier.mediaByFormerCode &&
				!authoredDoc.appSettings.retainedMediaPlacements?.length)
		)
			return;
		if (
			carrier.icon ||
			Object.values(carrier.mediaByLanguage ?? {}).some(
				(slots) => slots.ordinaryIconAddress !== undefined,
			)
		)
			menuMediaLocales.set(`${base}.icon`, { carrier, role: "icon" });
		if (
			carrier.audioLabel ||
			Object.values(carrier.mediaByLanguage ?? {}).some(
				(slots) => slots.ordinaryAudioAddress !== undefined,
			)
		)
			menuMediaLocales.set(`${base}.audio`, { carrier, role: "audioLabel" });
	}

	function navigationNode(
		label: string,
		base: string,
		carrier: NavigationMedia | undefined,
		where: string,
		badge?: Parameters<typeof buildNavMenuNode>[6],
	) {
		const media = emittedNavigationMedia(localization, carrier, assets);
		collectMenuFiles(base, carrier);
		return buildNavMenuNode(
			label,
			base,
			media.icon,
			media.audioLabel,
			assets,
			where,
			badge,
		);
	}

	const mergeLocalizedStrings = (emission: {
		readonly strings: Record<string, string>;
		readonly translationUnits: Record<string, WireStringSource>;
		readonly wordingUnits?: Record<string, TranslationUnitId>;
	}): void => {
		Object.assign(appStrings, emission.strings);
		Object.assign(appStringUnits, emission.translationUnits);
		if (emission.wordingUnits)
			Object.assign(columnWordings, emission.wordingUnits);
	};
	// Top-level `<suite>` children accumulate as typed `Element[]`. The
	// orchestrator splices everything into one `<suite>` Element at the
	// end and serializes via `serializeXml` exactly once. The spread
	// order into `<suite>.children` below pins the canonical wire layout
	// (resources → locales → details → remote-requests → entries →
	// menus) — the serializer preserves child insertion order, so the
	// rendered bytes match CCHQ's reference suite shape.
	const suiteEntryDefinitions: Array<{
		definition: EntryDefinition;
		commandDisplay: Element;
	}> = [];
	const suiteMenus: Element[] = [];
	const suiteDetails: Element[] = [];
	const suiteResources: Element[] = [];
	// `<remote-request>` elements accumulate alongside the other
	// top-level suite-XML element families. CCHQ's wire layout has
	// no canonical position for `<remote-request>` relative to
	// `<detail>` / `<entry>` / `<menu>`, so the compiler splices
	// these elements after the case-detail block and before the
	// `<entry>` block — placing them adjacent to the detail blocks
	// they reference (`m{N}_search_short` / `m{N}_search_long`)
	// keeps the rendered suite.xml structurally local.
	const suiteRemoteRequests: Element[] = [];
	const detailInstances = new Map<string, readonly InstanceDecl[]>();
	const detailConditionReads = new Map<string, readonly InstanceDecl[]>();
	const rememberDetail = (emission: {
		element: Element;
		instances: readonly InstanceDecl[];
		conditionReads?: readonly InstanceDecl[];
	}): void => {
		const id = emission.element.attribs.id;
		if (id === undefined)
			throw new Error("A rendered case detail needs its wire id.");
		detailInstances.set(id, emission.instances);
		if (emission.conditionReads?.length)
			detailConditionReads.set(id, emission.conditionReads);
	};
	const detailIdsFor = (datums: readonly SessionDatum[]) =>
		datums.flatMap((datum) =>
			[
				datum.detailSelect,
				datum.detailConfirm,
				datum.detailPersistent,
				datum.detailInline,
			].filter((id): id is string => id !== undefined),
		);
	const instancesForDetails = (
		ids: readonly string[],
	): readonly InstanceDecl[] => {
		const sink = new InstanceSink();
		for (const id of ids) {
			const declarations = detailInstances.get(id);
			if (declarations === undefined)
				throw new Error(
					`A session datum names detail '${id}', but the suite contains no such detail.`,
				);
			sink.add(declarations);
		}
		return sink.declarations();
	};

	// Walk HQ modules and the document's membership-array module sequence in
	// lockstep. `expandDoc` uses the same sequence, so the domain twin of
	// `hqModules[mIdx]` is `sortedModuleUuids[mIdx]`; per-module forms align
	// the same way.
	const sortedModuleUuids = projectedModulePreorder(doc);

	// The after-submit link projection and each form's `previous` frame read
	// every form's expanded actions. The expander already built them, so the
	// context reads them back by uuid instead of deriving a second set — the
	// entry's datums and the frames that reference them come from one source.
	// An advanced form has no basic actions: its entry, links and case
	// blocks read its loads and open actions.
	const actionsByForm = new Map<Uuid, FormActions>();
	sortedModuleUuids.forEach((moduleUuid, mIdx) => {
		orderedFormUuids(doc, moduleUuid).forEach((formUuid, fIdx) => {
			const form: HqAnyForm | undefined = hqModules[mIdx]?.forms[fIdx];
			if (form !== undefined)
				actionsByForm.set(
					formUuid,
					form.doc_type === "Form" ? form.actions : emptyFormActions(),
				);
		});
	});
	const linkContext = formLinkProjectionContext(doc, {
		projectSearchId: opts.identity?.projectSearchId,
		expressionDoc: authoredDoc,
		runtimeTarget: opts.runtimeTarget,
		writesWorker: (formUuid) => {
			const actions = actionsByForm.get(formUuid);
			if (actions === undefined) {
				throw new Error(
					`Cannot project after-submit links: form ${formUuid} has no expanded actions`,
				);
			}
			return basicActionsWriteWorker(actions);
		},
		...(lookupNaming && { lookupNaming }),
	});

	for (let mIdx = 0; mIdx < hqModules.length; mIdx++) {
		const hqMod = hqModules[mIdx];
		const moduleUuid = sortedModuleUuids[mIdx];
		const mod = menuWithInheritedCaseSettings(doc, moduleUuid);
		if (!mod) throw new Error("The menu or its source is missing.");
		const sourceUuid = mod.formsFromMenu?.menuUuid ?? moduleUuid;
		const sourceIndex = moduleIndexOf(linkContext, sourceUuid);
		const formUuids = orderedFormUuids(doc, sourceUuid);
		const visible = mod.formsFromMenu
			? new Set(menuFormUuidsOf(doc, moduleUuid))
			: undefined;
		const expressions = moduleExpressionContexts(doc, moduleUuid, lookupNaming);
		const modName = mod.name;
		// The hidden module of a no-matches form, or the host that offers one.
		const synthetic = plan.synthetic.get(moduleUuid);
		// What the local suite builds from a case type follows the gate, not
		// the uploaded `case_type`, which a survey-only menu writes as its own
		// type. The hidden menu of a no-matches form reads the uploaded type,
		// its host's.
		const caseType =
			synthetic === undefined
				? moduleCaseTypeForActions(doc, moduleUuid)
				: (hqMod.case_type ?? "");
		const hqForms = hqModules[sourceIndex].forms;
		const caseSearchConfig = effectiveCaseSearchConfig(mod);
		// Owner exclusion belongs to case availability, not to the presence of
		// a remote Search action. Read the raw authored slot so an owner-only
		// module still narrows its ordinary `casedb` list even when
		// `effectiveCaseSearchConfig` intentionally disables remote Search.
		const excludedOwnerIds = mod.caseSearchConfig?.excludedOwnerIds;
		// A menu whose forms read the search runs its search inside each
		// entry: no `<remote-request>`, no Search action on the list (so no
		// display condition to emit), no `m{N}_search_*` details, and every
		// case-loading datum reads `results:inline`.
		const formsReadSearch = moduleUsesInlineSearch(mod);
		const searchButtonDisplayCondition = formsReadSearch
			? undefined
			: caseSearchConfig?.searchButtonDisplayCondition;
		const caseSource = formsReadSearch
			? inlineSearchInstance(mod.searchResultsName)
			: undefined;
		// A no-matches form's synthetic module is never relevant; the Register
		// action's push reaches its entry regardless
		// (`CommCareSession.performPushInner`).
		const moduleRelevant =
			synthetic !== undefined
				? NEVER_RELEVANT
				: emitModuleDisplayCondition(
						mod,
						expressions({ slot: "module_display_condition" }),
						lookupNaming,
					);

		appStrings[`modules.m${mIdx}`] = modName;
		// A hidden module is named for its one form; it has no unit of its own.
		appStringUnits[`modules.m${mIdx}`] =
			synthetic === undefined
				? makeTranslationUnitId("module", moduleUuid, "name")
				: makeTranslationUnitId("form", synthetic.formUuid, "name");

		// The persistent case tile. When the case list's tile layout asks to
		// stay on screen above the module's forms, every case-loading datum in
		// the module names the short detail as its persistent detail; Web Apps
		// then renders that tile in its sticky region above the form. The same
		// attribute rides the case list menu entry, matching CCHQ
		// (`commcare-hq/corehq/apps/app_manager/suite_xml/sections/entries.py::EntriesHelper.get_detail_persistent_attr`
		// is consulted for the form entry and the case-list command alike).
		const { persistentDetailId: persistentTileDetailId } = caseContextDetailIds(
			doc,
			moduleUuid,
			(id) => moduleIndexOf(linkContext, id),
		);

		// The grouped-tile companion datum rides every case-loading FORM
		// entry in a grouped module, and nothing else. CCHQ's gate is
		// `entries.py::EntriesHelper.get_case_datums_basic_module`, which
		// calls `get_extra_case_id_datums` only under `if form:` and only
		// with a non-null case-selection datum — so a registration form's
		// entry and the case list menu entry below never carry it.
		const tileGrouping = mod.caseListConfig?.tile?.grouping;

		// Case detail definitions — emitted only when the module has a case
		// type. Short + long details are always paired.
		//
		// Both surfaces emit through typed emitters at
		// `@/lib/commcare/suite/case-list/{shortDetail,longDetail}.ts`,
		// which walk `module.caseListConfig.columns` directly (the typed
		// `Column` discriminated union with per-column sort directives,
		// calculated arms, and visibility flags) and return both the
		// suite-XML fragment and the locale-id → header-string map the
		// runtime renders against. The HQ-JSON projection on
		// `hqMod.case_details` is no longer consulted here; the typed
		// emitters own the wire shape end-to-end.
		//
		// `doc` threads through to the short-detail emitter so the
		// per-column sort comparator type can resolve from the case
		// property's declared `data_type` (or the calculated column's
		// expression's resolved result type). The long-detail emitter
		// accepts `doc` for API symmetry but doesn't read it.
		//
		// When search is authored (explicit config, or legacy inputs), the same
		// `caseListConfig` projects onto a second pair of wire ids —
		// `m{N}_search_short` + `m{N}_search_long`. Nova's principle:
		// "from the user's perspective there is only one case list,
		// regardless of how they get there." The wire emitter
		// duplicates the rendered content under the search-target
		// wire ids; the canonical fixture
		// `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml`
		// pins the structural identity. Modules without an authored search
		// surface skip the search-target emission;
		// emission is purely additive.
		//
		// Both detail titles reference cchq.case. The compiler registers the
		// value in every locale table; Core has no built-in mapping for this id.
		// The Register action a host mounts on its case list
		// (`DetailContributor.add_register_action`): the offered form's
		// command, the target entry's computed datums, and `return_to`. A
		// form offered after an empty search opens from its hidden module and
		// is relevant only when the inline search found nothing; a form the
		// list always offers opens from its own menu.
		const registerTarget = caseListActionTarget(doc, linkContext, moduleUuid);
		const registerAction =
			registerTarget === undefined
				? undefined
				: registerActionFor(
						doc,
						linkContext,
						moduleUuid,
						registerTarget,
						localization,
						assets,
					);
		if (registerTarget !== undefined) {
			collectMenuFiles(
				`case_list_form.m${mIdx}`,
				alwaysOfferedRegistrationOf(doc, moduleUuid),
			);
			appStrings[`case_list_form.m${mIdx}`] =
				authoredDoc.modules[moduleUuid]?.caseListRegistrationForm?.label ??
				doc.forms[registerTarget.formUuid]?.name ??
				"";
			appStringUnits[`case_list_form.m${mIdx}`] = caseListFormLabelUnit(
				authoredDoc,
				moduleUuid,
				registerTarget.formUuid,
			);
		}

		// A hidden module has no case list: its one entry is reached by the
		// Register action, and HQ regenerates no detail for a module whose
		// forms never select a case.
		if (caseType && synthetic === undefined) {
			const searchShort =
				caseSearchConfig !== undefined && !formsReadSearch
					? buildShortDetail({
							module: mod,
							moduleIndex: mIdx,
							imageMappingLocales,
							doc,
							target: "search",
							emptyCaseListText,
							...(assets && { assets }),
							...(lookupNaming && { lookupNaming }),
							...(registerAction !== undefined && { registerAction }),
							...(columnFieldWord !== undefined && { columnFieldWord }),
						})
					: undefined;
			const searchLong =
				caseSearchConfig !== undefined && !formsReadSearch
					? buildLongDetail({
							module: mod,
							moduleIndex: mIdx,
							imageMappingLocales,
							doc,
							target: "search",
							...(assets && { assets }),
							...(lookupNaming && { lookupNaming }),
							...(columnFieldWord !== undefined && { columnFieldWord }),
						})
					: undefined;

			// `<remote-request>` orchestrator. Computes the
			// `WireShape` for this module via `searchWireShape`
			// and emits the full
			// `<remote-request>` element. The orchestrator returns
			// the `WireShape` so the surrounding short-detail
			// emission can render the `<action auto_launch>` element
			// with the matching expression — the action attribute
			// lives on `m{N}_case_short`, not on `<query>`, per
			// CCHQ's
			// `commcare-hq/corehq/apps/app_manager/suite_xml/sections/details.py::DetailContributor._get_action_kwargs`.
			//
			// Modules without an authored search surface skip this emission
			// entirely; their case-list short detail renders without
			// an `<action>` child. The two paths compose without
			// branch-doubling at the detail emitter — `searchAction`
			// is `undefined` when no case-search config is present.
			const remoteRequestEmission =
				caseSearchConfig && !formsReadSearch
					? buildRemoteRequest({
							projectSearchId:
								caseSearchConfig.projectSearch &&
								opts.identity?.projectSearchId?.(
									caseSearchConfig.projectSearch.searchUuid,
								),
							runtimeTarget: opts.runtimeTarget,
							module: { ...mod, caseSearchConfig },
							moduleIndex: mIdx,
							expressions,
							lookupNaming,
							datumId: caseListStepDatumId(doc, moduleUuid),
							detailInstances: [
								...(searchShort?.instances ?? []),
								...(searchLong?.instances ?? []),
							],
						})
					: undefined;
			if (remoteRequestEmission !== undefined) {
				if (mode === "archive")
					assertDetailConditionData(
						remoteRequestEmission.element,
						searchLong?.conditionReads ?? [],
					);
				suiteRemoteRequests.push(remoteRequestEmission.element);
				mergeLocalizedStrings(remoteRequestEmission);
			}
			// The inline `<query>` sits in each entry's session (placed by
			// the datum projection); its title, description, and prompt
			// labels still need their app strings.
			const inlineSearch = inlineSearchFor(doc, linkContext, moduleUuid);
			if (inlineSearch !== undefined) mergeLocalizedStrings(inlineSearch);

			const shortEmission = buildShortDetail({
				module: mod,
				moduleIndex: mIdx,
				imageMappingLocales,
				doc,
				...(caseSource !== undefined && { caseSource }),
				...(assets && { assets }),
				...(lookupNaming && { lookupNaming }),
				...(registerAction !== undefined && { registerAction }),
				...(columnFieldWord !== undefined && { columnFieldWord }),
				emptyCaseListText,
				...(remoteRequestEmission !== undefined && {
					searchAction: {
						autoLaunch: remoteRequestEmission.wire.autoLaunch,
						multiSelect: mod.caseListConfig?.selection?.kind === "multiple",
						...(searchButtonDisplayCondition !== undefined && {
							displayCondition: searchButtonDisplayCondition,
						}),
					},
				}),
			});
			rememberDetail(shortEmission);
			suiteDetails.push(shortEmission.element);
			mergeLocalizedStrings(shortEmission);

			const longEmission = buildLongDetail({
				module: mod,
				moduleIndex: mIdx,
				imageMappingLocales,
				doc,
				...(caseSource !== undefined && { caseSource }),
				...(assets && { assets }),
				...(lookupNaming && { lookupNaming }),
				...(columnFieldWord !== undefined && { columnFieldWord }),
			});
			rememberDetail(longEmission);
			suiteDetails.push(longEmission.element);
			const line = caseContextLineDetail(
				mod,
				mIdx,
				expressions,
				lookupNaming,
				detailBindings(doc, mod),
			);
			if (line) {
				rememberDetail(line);
				suiteDetails.push(line.element);
			}
			mergeLocalizedStrings(longEmission);

			// Search-target dual emission. Same `caseListConfig` walked
			// against the `"search"` target — produces `m{N}_search_short`
			// + `m{N}_search_long` blocks. Calc-column cross-case
			// references rewrite their instance root from `casedb` to
			// `results` per the canonical fixture
			// `commcare-hq/corehq/apps/app_manager/tests/data/suite/search_command_detail.xml`.
			// The search-target short detail does NOT carry an
			// `<action>` element — the search results screen IS the
			// action's destination. A menu whose forms read the search has no separate
			// results screen: its case details ARE the results.
			if (searchShort !== undefined && searchLong !== undefined) {
				rememberDetail(searchShort);
				rememberDetail(searchLong);
				suiteDetails.push(searchShort.element, searchLong.element);
				mergeLocalizedStrings(searchShort);
				mergeLocalizedStrings(searchLong);
			}
		}

		const menuCommands: Element[] = [];

		for (let fIdx = 0; fIdx < hqForms.length; fIdx++) {
			const hqForm = hqForms[fIdx];
			const formUuid = formUuids[fIdx];
			if (visible !== undefined && !visible.has(formUuid)) continue;
			// Form type + post-submit destination live only on the domain
			// doc. The HQ wire shape stores a coerced `post_form_workflow`
			// string whose mapping is lossy (e.g. "app_home" and an absent
			// field both round-trip through "default"), so the compiler
			// reads both fields straight from the doc to avoid losing
			// fidelity. The default is the one the expander reads,
			// `effectivePostSubmit`, from the form type and its module's shape.
			// A form with destinations has none: its after-submit is its
			// projected links and its otherwise (`projectAfterSubmit` below).
			const form = doc.forms[formUuid];
			const formType = form.type;
			const postSubmit = effectivePostSubmit(doc, formUuid) ?? "app_home";
			const ownCaseDatum = selectedCaseSessionDatum(
				doc,
				linkContext,
				moduleUuid,
				formUuid,
			);
			const ownCaseDatumId = ownCaseDatum?.id;
			const formRelevant = emitFormDisplayConditionForSuite(
				form,
				requireExpressionContext(
					authoredDoc,
					{ entity: "form", uuid: formUuid, slot: "form_display_condition" },
					lookupNaming,
				),
				lookupNaming,
				ownCaseDatumId,
				entryDatumIdResolver(
					entryDatumIds(doc, linkContext, moduleUuid, formUuid),
				),
			);

			const formName = form.name;
			const content =
				hqForm.doc_type === "ShadowForm"
					? ordinaryForms.get(hqForm.shadow_parent_form_id)
					: hqForm;
			if (!content)
				throw new Error(
					`Shared entry ${hqForm.unique_id} needs its ordinary form.`,
				);
			const xmlns = content.xmlns;
			const uniqueId = hqForm.unique_id;
			const cmdId = `m${mIdx}-f${fIdx}`;
			const filePath = formMemberPath(sourceIndex, fIdx);

			appStrings[`forms.m${sourceIndex}f${fIdx}`] = formName;
			appStringUnits[`forms.m${sourceIndex}f${fIdx}`] = makeTranslationUnitId(
				"form",
				formUuid,
				"name",
			);
			const submitId = formSubmitLabelLocaleId(sourceIndex, fIdx);
			appStrings[submitId] = FORM_SUBMIT_LABEL;
			if (hqForm.submit_label !== undefined)
				submitLabels.set(submitId, hqForm.submit_label);

			// Build-time injection. The emitter produces a clean XForm (no case
			// blocks, no meta — those are CCHQ render-time artifacts the HQ-upload
			// source omits and CCHQ regenerates). The local .ccz has no CCHQ render
			// step, so the compiler mirrors `xform.py::add_case_and_meta` here:
			// `addCaseBlocks` splices the <case>/<subcase> transaction blocks from
			// the form's derived actions, then `addMetaBlock` appends the OpenRosa
			// <meta> block. Case-then-meta order matches CCHQ's instance layout.
			// `addMetaBlock` is unconditional — every form carries meta, surveys
			// included. `addCaseBlocks` reads the actions and returns the XForm
			// untouched when there is nothing to emit, so the module's case type
			// is passed through rather than gating the call: a form whose only
			// write is to the worker's own record has no case type and still
			// needs its block, and gating here would emit the suite datum and
			// the assertion for a write the form never makes. A Connect app's
			// meta block captures the worker's location, as HQ's build does from
			// the `auto_gps_capture` `expandDoc` writes under the same condition,
			// and the form's data node carries the sequence as its version, as
			// HQ's build stamps its own form version (`FormBase.add_stuff_to_xform`).
			let xform =
				mode === "archive" && visible === undefined
					? attachments[`${uniqueId}.xml`]
					: undefined;
			// An advanced form's blocks are `_create_casexml_advanced`'s, in its
			// place (`XForm.add_case_and_meta_advanced`).
			if (xform && hqForm.doc_type !== "ShadowForm") {
				xform =
					hqForm.doc_type === "AdvancedForm"
						? addAdvancedCaseBlocks(
								xform,
								{ actions: hqForm.actions },
								{
									caseSharing: doc.appSettings.caseSharing,
									loadDatumIds: advancedLoadDatumIds(
										planFormCaseWire(doc, formUuid),
										entrySessionDatums(doc, linkContext, moduleUuid, formUuid),
									),
								},
							)
						: addCaseBlocks(
								xform,
								hqForm.actions,
								caseType || undefined,
								ownCaseDatumId === undefined
									? undefined
									: sessionDataRef(ownCaseDatumId),
								ownCaseDatum?.maxSelectValue === undefined,
								doc.appSettings.caseSharing,
							);
			}
			// The three steps after the case blocks change one parse of the form.
			if (xform) {
				const form = parseXForm(xform);
				addMetaBlockTo(form, {
					/* HQ builds from the independent app and form switches. */
					captureLocation:
						hqJson.auto_gps_capture === true ||
						hqForm.auto_gps_capture === true,
				});
				assertAnswerDataReachesReceiver(
					findDataElement(form, "compile"),
					declaresWebApps(authoredDoc),
				);
				stripVellumAttributesFrom(form);
				setFormVersionOn(form, sequence);
				xform = serializeXForm(form);
			}

			// Entry — `deriveEntryDefinition` builds the datum + post-submit
			// stack from the form's type, its post-submit destination, the
			// module's case type, its projected after-submit links, the
			// module's authored case-list filter, the search-button display
			// condition, and this form's navigation display condition.
			//
			// The links and the `previous` frame are projected here from the
			// document (`formLinkProjection.ts`), not read back from the HQ
			// shape: the HQ `form_links` name target forms by HQ id, while
			// the local suite needs the target's frame children.
			//
			// Dependency declarations come from the exact rendered datum, stack,
			// command, and referenced detail trees. The independent suite oracle
			// checks their final XML scopes after the entry has been assembled.
			const projectedLinks = projectAfterSubmit(
				doc,
				linkContext,
				formUuid,
				moduleUuid,
			);
			// The static frame the stack writes: the after-submit of a form
			// without destinations, else a built-in otherwise's fallback.
			const frameDestination =
				projectedLinks === undefined
					? postSubmit
					: projectedLinks.fallback.kind === "built-in"
						? projectedLinks.fallback.destination
						: undefined;
			const projectedSessionDatums = entrySessionDatums(
				doc,
				linkContext,
				moduleUuid,
				formUuid,
			);
			// HQ posts the last selected case after opening an inline Basic or
			// Advanced form. The Advanced entry selects from the restored list.
			const advancedEntry = content.doc_type === "AdvancedForm";
			const claimDatum = advancedEntry
				? projectedSessionDatums.findLast(
						(datum) =>
							datum.caseType !== undefined &&
							sessionDatumRequiresSelection(datum),
					)
				: CASE_LOADING_FORM_TYPES.has(formType)
					? ownCaseDatum
					: undefined;
			const post =
				formsReadSearch && claimDatum !== undefined
					? buildInlineClaimPost({
							runtimeTarget: opts.runtimeTarget,
							sessionVar: claimDatum.id,
							collection: claimDatum.maxSelectValue !== undefined,
							...(!advancedEntry &&
								parentSelectModuleUuid(doc, moduleUuid) !== undefined && {
									parentSelect: {
										otherSessionVars: projectedSessionDatums
											.filter(
												(datum) =>
													datum.query === undefined &&
													datum.id !== claimDatum.id &&
													!datum.id.startsWith("case_id_new_"),
											)
											.map((datum) => datum.id),
									},
								}),
						})
					: undefined;
			// The return frames of a registration a case list offers. A
			// no-matches form returns to its host's Results showing the case it
			// registered; an explicit `firstMenu` returns to the app's first menu
			// instead. A form case lists always offer carries each host's frames,
			// in module order, where its own after-submit writes no frame.
			const returnFrames = caseListActionHosts(authoredDoc, formUuid).flatMap(
				(hostUuid) =>
					caseListActionReturnFrames(
						doc,
						linkContext,
						hostUuid,
						projectedSessionDatums,
					),
			);
			const commandInstances = new InstanceSink();
			const menuCommand = xel(
				"command",
				{
					attributes: { id: cmdId },
					xpath: formRelevant === undefined ? {} : { relevant: formRelevant },
				},
				{ mode: { target: "suite" }, instances: commandInstances },
			);
			const badge = projectMenuBadge(
				authoredDoc,
				{ kind: "form", uuid: formUuid },
				form.badge,
				lookupNaming,
				ownCaseDatumId,
				entryDatumIdResolver(
					entryDatumIds(doc, linkContext, moduleUuid, formUuid),
				),
			);
			if (badge?.kind === "text") {
				appStrings[`forms.m${sourceIndex}f${fIdx}.badge`] = badge.text;
				appStringUnits[`forms.m${sourceIndex}f${fIdx}.badge`] = badge.unit;
			}
			const formNav = navigationNode(
				`forms.m${sourceIndex}f${fIdx}`,
				`forms.m${sourceIndex}f${fIdx}`,
				authoredDoc.forms[formUuid] ?? form,
				"compileCcz form command",
				badge && { value: badge, instances: commandInstances },
			);
			Object.assign(appStrings, formNav.strings);
			const entryDef = deriveEntryDefinition({
				groupAssertion:
					doc.appSettings.caseSharing && needsSingleGroup(content.actions)
						? content.doc_type === "AdvancedForm"
							? "advanced"
							: "basic"
						: undefined,
				formXmlns: xmlns,
				moduleIndex: mIdx,
				formIndex: fIdx,
				sourceMenuIndex: sourceIndex,
				formType,
				postSubmit,
				caseType: caseType || undefined,
				...(post !== undefined && { post }),
				...(returnFrames.length > 0 && { returnFrames }),
				...(projectedLinks !== undefined && { formLinks: projectedLinks }),
				/* The previous frame is read only when `previous` is the
				 * destination (plain, or as a built-in otherwise). */
				previousFrame:
					frameDestination === "previous"
						? previousFrameChildren(doc, linkContext, moduleUuid, formUuid)
						: [],
				moduleFrame: moduleDestinationFrameChildren(
					doc,
					linkContext,
					moduleUuid,
				),
				parentFrame:
					frameDestination === "parentMenu"
						? parentMenuDestinationFrameChildren(doc, linkContext, moduleUuid)
						: [],
				projectedSessionDatums,
				caseListFilter: mod.caseListConfig?.filter,
				additionalCaseTypes: mod.caseListConfig?.additionalCaseTypes,
				additionalInstances: commandInstances.declarations(),
				...(hqForm.doc_type === "Form" && {
					writesWorker: basicActionsWriteWorker(hqForm.actions),
				}),
				excludedOwnerIds,
				expressions,
				lookupNaming,
				persistentDetailId: persistentTileDetailId,
				tileGrouping,
			});

			// Re-validate after injection — catches orphaned binds or
			// malformed structure introduced by the splice. The oracle
			// is a generator-totality check, not a user gate: a failing
			// XForm here is a compiler bug (the case-block splice
			// produced malformed structure), never a fixable authoring
			// state. Authoring rejection lives in the doc-layer rules
			// (`validator/rules/`); registration-time resolution narrowing for
			// typed case refs lives in `caseHashtagOnCreateForm`
			// (`validator/rules/form.ts`). The binding-resolution oracle
			// (`validator/bindingResolutionOracle.ts`) stays a fuzz-time
			// totality proof — it asserts that every doc the authoring
			// validator accepts compiles to a CCZ whose XPath references
			// all resolve — and is not invoked here.
			if (xform) {
				const xformErrors = validateXForm(
					xform,
					formName,
					modName,
					bundledWirePaths,
				);
				if (xformErrors.length > 0) {
					throw new Error(
						`XForm validation failed for "${formName}" in "${modName}" after case block injection:\n` +
							xformErrors.map((e) => `  - ${errorToString(e)}`).join("\n"),
					);
				}
			}

			if (
				mode === "archive" &&
				visible === undefined &&
				hqForm.doc_type !== "ShadowForm"
			) {
				if (xform === undefined)
					throw new Error("The source form has no XForm attachment.");
				files[filePath] = xform;

				// XForm resource declaration in suite.xml. Constructed via
				// nested `el(...)` calls — the serializer escapes the file
				// path and version once at render time.
				suiteResources.push(
					el("xform", {}, [
						el("resource", { id: filePath, version: String(sequence) }, [
							el("location", { authority: "local" }, [text(`./${filePath}`)]),
						]),
					]),
				);
			}

			// Form menu-command media: the entry's `<command>` display gains
			// `<text form="image|audio">` media locales (icon / audio label)
			// when the form carries them. The nav node is a bare `<text>` when
			// it doesn't, so the no-media shape is unchanged. Its app_strings
			// (the jr:// path locales) merge into the table the suite oracle
			// resolves `<locale id>` against.
			// Each entry assertion's message. CommCare throws
			// `NoLocalizedTextException` on a locale id with no app_strings
			// entry, so a string travels with the assertion that references it
			// rather than being seeded unconditionally: a suite that never
			// asserts carries no orphaned message.
			//
			// It carries no translation unit: it is Nova's own system copy
			// rather than something an author wrote, so every language table
			// takes the source text verbatim.
			for (const assertion of entryDef.assertions ?? []) {
				appStrings[assertion.localeId] =
					ENTRY_ASSERTION_MESSAGES[assertion.localeId];
			}
			suiteEntryDefinitions.push({
				definition: entryDef,
				commandDisplay: formNav.node,
			});
			menuCommands.push(menuCommand);
		}

		// The case list menu entry (`Module.caseListMenuItem`). CCHQ emits
		// a case-list command + entry from its `if module.case_list.show:`
		// block (`entries.py::EntriesHelper.entry_for_module`) and lists the
		// command after the menu's form commands (`menus.py`), the shape
		// Nova's expander stamps as `case_list.show = true`. The local `.ccz`
		// emits the matching command + entry, in the same place, so a
		// directly-installed archive reaches the case list as the
		// HQ-regenerated suite does.
		//
		// Guarded on a present case type the same way the per-form case
		// path is: an entry with no case type has no case list to browse
		// (and the validator refuses that state upstream).
		if (moduleHasCaseListMenuItem(mod) && caseType) {
			// The case-list command's display node. A bare
			// `<text><locale id="case_lists.m{N}"/></text>` when the entry
			// carries no media, or a `<display>` wrapping the text +
			// `<text form="image|audio">` media locales when it does — the
			// same builder the form / module nav nodes use, here fed the
			// entry's `icon` / `audioLabel`, the media the expander stamps
			// as `case_list.media_*`.
			const caseListNav = navigationNode(
				`case_lists.m${mIdx}`,
				`case_lists.m${mIdx}`,
				authoredDoc.modules[moduleUuid]?.caseListMenuItem ??
					mod.caseListMenuItem,
				"compileCcz case-list command",
			);
			// The command's label is the entry's own label, else the module
			// name, matching the expander's `case_list.label`. Its media
			// locales (when present) merge in alongside.
			appStrings[`case_lists.m${mIdx}`] =
				mod.caseListMenuItem?.label ?? modName;
			appStringUnits[`case_lists.m${mIdx}`] = caseListMenuItemLabelUnit(mod);
			Object.assign(appStrings, caseListNav.strings);

			// The case list entry: no `<form>`, the datums a case-loading form
			// of the menu takes (HQ's `configure_entry_module_form` with no
			// form; an advanced menu's one `case_id_case_<type>` datum), and
			// the same instance accumulation the form entry uses (it is the
			// sole loader of `m{N}_case_short` / `m{N}_case_long` in a
			// formless module). Calc-column expressions + the case-list filter +
			// any search-button display condition are read from the module
			// exactly as the per-form path reads them.
			const browseDatums = caseListSessionDatums(doc, linkContext, moduleUuid);
			const caseListEntryDef = deriveCaseListEntryDefinition(
				mIdx,
				caseType,
				mod.caseListConfig?.filter,
				(mod.caseListConfig?.columns ?? []).some(
					(column) => column.visibleInDetail !== false,
				),
				excludedOwnerIds,
				expressions,
				lookupNaming,
				persistentTileDetailId,
				browseDatums,
			);
			suiteEntryDefinitions.push({
				definition: caseListEntryDef,
				commandDisplay: caseListNav.node,
			});
			menuCommands.push(el("command", { id: `m${mIdx}-case-list` }));
		}

		// The module's `<menu>`, as HQ's build writes it
		// (`suite_xml/sections/menus.py::_generate_menu`). A menu that shows
		// its forms in the menu above takes the id of the menu that lists them
		// (`menuIdOf`) and no `root`; a submenu that keeps its screen names its
		// parent's id as `root`, which is `root` under a parent that shows its
		// forms above. A submenu shown in a parent that keeps its screen shows
		// the parent's name (`suite_xml/utils.py::get_module_locale_id`) and
		// keeps its own media locales; its condition is its own and its
		// parent's, each in parentheses (`XPath.paren(force=True)`), or the
		// parent's alone where it has none.
		const parentUuid = moduleParent(doc, moduleUuid) ?? undefined;
		const above = moduleShowsFormsInMenuAbove(mod);
		const parentKeepsScreen =
			parentUuid !== undefined &&
			!moduleShowsFormsInMenuAbove(doc.modules[parentUuid]);
		const textLocaleModuleIndex =
			above && parentUuid !== undefined && parentKeepsScreen
				? sortedModuleUuids.indexOf(parentUuid)
				: mIdx;
		const moduleInstances = new InstanceSink();
		const badge =
			synthetic === undefined
				? projectMenuBadge(
						authoredDoc,
						{ kind: "module", uuid: moduleUuid },
						mod.badge,
						lookupNaming,
					)
				: undefined;
		if (badge?.kind === "text") {
			appStrings[`modules.m${mIdx}.badge`] = badge.text;
			appStringUnits[`modules.m${mIdx}.badge`] = badge.unit;
		}
		const moduleNav = navigationNode(
			`modules.m${textLocaleModuleIndex}`,
			`modules.m${mIdx}`,
			authoredDoc.modules[moduleUuid] ?? mod,
			"compileCcz module menu",
			badge && { value: badge, instances: moduleInstances },
		);
		Object.assign(appStrings, moduleNav.strings);

		const parentRelevant =
			above && parentUuid !== undefined
				? emitModuleDisplayCondition(
						doc.modules[parentUuid],
						moduleExpressionContexts(
							doc,
							parentUuid,
							lookupNaming,
						)({
							slot: "module_display_condition",
						}),
						lookupNaming,
					)
				: undefined;
		const menuRelevant =
			parentRelevant === undefined
				? moduleRelevant
				: moduleRelevant === undefined
					? parentRelevant
					: w.and(w.paren(moduleRelevant), w.paren(parentRelevant));
		const layout = menuContributionLayout(doc, moduleUuid);
		const moduleMenu = xel(
			"menu",
			{
				attributes: {
					...(!above && parentUuid !== undefined
						? { root: menuIdOf(doc, linkContext, parentUuid) }
						: {}),
					id: menuIdOf(doc, linkContext, moduleUuid),
					...(layout === undefined ? {} : { style: layout }),
				},
				xpath: menuRelevant === undefined ? {} : { relevant: menuRelevant },
			},
			{ mode: { target: "suite" }, instances: moduleInstances },
			[moduleNav.node],
		);
		// The menu's instances follow its commands, where HQ's build appends
		// them once the menu is made (`post_process/instances.py::
		// InstancesHelper._add_menu_instances`, from CommCare 2.54). Core reads
		// a menu's children after its text in any order (`MenuParser.parse`).
		moduleMenu.children.push(
			...menuCommands,
			...moduleInstances
				.declarations()
				.map((instance) =>
					el("instance", { id: instance.id, src: instance.src }),
				),
		);
		// A menu with no command is left out, as HQ's build leaves it out
		// (`suite_xml/sections/menus.py::MenuContributor.
		// get_module_contributions`, `if len(menu.commands)`). Only a menu
		// listing another menu's forms reaches here without one: every form it
		// lists is hidden, or its source has none.
		if (menuCommands.length > 0) suiteMenus.push(moduleMenu);
	}

	// HQ’s GridMenuHelper adds the styled root even when all modules keep their screens.
	if (
		doc.appSettings.firstMenuLayout === "grid" &&
		!suiteMenus.some((menu) => menu.attribs.id === "root")
	)
		suiteMenus.push(
			el("menu", { id: "root", style: "grid" }, [el("text", {})]),
		);

	// A projected session can select a detail belonging to a later module.
	// Resolve dependencies after all details have actually been printed, while
	// retaining the module/form order in which the entries were derived.
	const suiteEntries = suiteEntryDefinitions.map(
		({ definition, commandDisplay }) => {
			const instances = new InstanceSink(definition.instances);
			const ids = detailIdsFor(definition.session?.datums ?? []);
			instances.add(instancesForDetails(ids));
			const entry = buildEntryElement(
				{ ...definition, instances: instances.declarations() },
				commandDisplay,
			);
			if (mode === "archive")
				assertDetailConditionData(
					entry,
					ids.flatMap((id) => detailConditionReads.get(id) ?? []),
				);
			return entry;
		},
	);

	const entryPointSuite = buildEntryPointSuite(doc, linkContext);
	if (mode === "navigation")
		return [
			...suiteRemoteRequests,
			...entryPointSuite.remoteRequests,
			...suiteEntries,
			...suiteMenus,
		];

	// HQ convention has TWO resources for the runtime default: the special
	// `default` locale used during initialization and the language's ordinary
	// named locale used by the worker-facing language picker. Every configured
	// language therefore gets its own named directory, including the first
	// language, while `default/` duplicates that first language's effective
	// table, but for the project space's own text (below). CommCare Android
	// removes only the literal `default` locale from its picker; omitting the
	// named copy would make it impossible to switch back to the default
	// language after choosing another one.
	const langs = localization.languages;
	const langDirs: Array<[lang: string, dir: string]> = [
		[localization.defaultLanguage, "default"],
		...langs.map((lang) => [lang, lang] as [lang: string, dir: string]),
	];

	const localeResources: Element[] = langDirs.map(([, dir]) =>
		el("locale", { language: dir }, [
			el("resource", { id: `app_strings_${dir}`, version: String(sequence) }, [
				el("location", { authority: "local" }, [
					text(`./${appStringsMemberPath(dir)}`),
				]),
			]),
		]),
	);

	// `<remote-request>` elements live alongside `<entry>` elements
	// in CCHQ's wire layout — both are top-level entry points the
	// runtime dispatches through. The compiler positions
	// `<remote-request>` before `<entry>` blocks so the rendered
	// suite reads "details for these cases, then the
	// remote-request that fetches them, then the form entries that
	// edit them." The conditional remote-requests block collapses to
	// an empty spread when no module carries an authored search surface.
	// Suite-embedded lookup fixtures land after `<menu>` blocks, matching
	// HQ's section order (its `FixtureContributor` runs after the module
	// entry/menu loop). `SuiteParser` dispatches on the element name at any
	// position; the placement is a pinned canonical choice, not a parse
	// requirement. The elements are the exact blocks the boundary's budget
	// measured.
	const suiteFixtures = (opts.lookupFixtures?.fixtures ?? []).map(
		(fixture) => fixture.element,
	);
	const suiteRoot = el("suite", { version: String(archiveVersion) }, [
		...suiteResources,
		...localeResources,
		...suiteDetails,
		...suiteRemoteRequests,
		...entryPointSuite.remoteRequests,
		...suiteEntries,
		...suiteMenus,
		...suiteFixtures,
		...entryPointSuite.endpoints,
	]);
	// `serializeXml` does not emit XML declarations — the leading
	// `<?xml version="1.0"?>` literal is the only template string in the
	// suite-XML emission path. CCHQ's `Application.create_suite` adds
	// the same declaration on the regenerated suite, so the literal
	// stays byte-equivalent across both paths.
	const suiteXml = `<?xml version="1.0"?>\n${serializeXml(suiteRoot)}`;

	// Suite-XML oracle gate. The oracle mirrors CommCare's suite-parse +
	// session-runtime contract — both the fatal-at-parse checks (malformed
	// XML, missing required attributes) AND the parse-clean / runtime-fatal
	// cross-reference checks (a menu command naming no entry, a datum
	// detail-select naming no detail, an `instance('foo')` reference with no
	// declaration). The device's load gate never catches that second class —
	// `Suite::getDetail` / `getEntry` are bare hashtable lookups returning null
	// on a miss — so they detonate later at session runtime. Asserting them here
	// turns a runtime crash on-device into a clear build-time error. The oracle
	// is a generator-totality oracle, not a user gate: a failing suite is a bug
	// in this compiler, never a fixable authoring state, so a non-empty result
	// throws. `appStrings` is fully populated by the module loop above, so its
	// key set is the complete locale registry the oracle resolves `<locale id>`
	// references against. (The oracle's own namespace-aware XML 1.0 gate
	// subsumes the well-formedness parse-check this replaced.)
	// The suite oracle's media-resolution check resolves menu-borne locales +
	// image-map XPath literals against the bundled wire paths. Threading the
	// app_strings table (key→value) AND the manifest closes the loop the
	// fuzz already exercises: a divergence between the suite emitter's jr://
	// references and what the bundler wrote into the CCZ surfaces at compile
	// time rather than as a broken-icon on device.
	// The suite is read once; its structure is checked once, and each
	// app-string table below is held to it.
	const oracleSuite = readSuiteForOracle(suiteXml);
	const appLocalization = commCareLocalization(authoredDoc);
	const appLanguages = appLocalization.languages;
	const installedAddresses = new Set(
		[...installedMedia.values()].map((file) => jrFileRef(file.wirePath)),
	);
	const retainedUnavailableAudio = new Map<string, ReadonlySet<string>>();
	const retainedUnavailableImages = new Map<string, ReadonlySet<string>>();
	for (const [locale, { carrier, role }] of menuMediaLocales) {
		const addresses = new Set<string>();
		for (const slots of [
			...Object.values(carrier.mediaByLanguage ?? {}),
			...Object.values(carrier.mediaByFormerCode ?? {}),
		]) {
			const ordinary =
				role === "audioLabel"
					? slots.ordinaryAudioAddress
					: slots.ordinaryIconAddress;
			if (ordinary !== undefined) addresses.add(ordinary);
		}
		for (const slots of Object.values(carrier.mediaByLanguage ?? {})) {
			const address =
				role === "audioLabel"
					? slots.audioAddressOverride
					: slots.iconAddressOverride;
			if (address !== undefined && isUnmappedNavigationRecording(address))
				addresses.add(address);
			const asset =
				role === "audioLabel" ? slots.audioLabelOverride : slots.iconOverride;
			if (
				asset !== undefined &&
				assets?.has(asset) &&
				!installedMedia.has(asset)
			)
				addresses.add(requireAssetRef(asset, assets, "unavailable menu file"));
		}
		if (assets) {
			for (const code of [
				...appLanguages,
				...Object.keys(carrier.mediaByFormerCode ?? {}),
			]) {
				const ordinary = appLanguages.includes(code)
					? appLocalization.storedMenuMedia(code, carrier)
					: carrier.mediaByFormerCode?.[code];
				const override = appLanguages.includes(code)
					? appLocalization.menuMediaOverride(code, carrier)
					: undefined;
				for (const [layer, file] of [
					["ordinary", ordinary],
					["override", override],
				] as const) {
					const id = role === "icon" ? file?.icon : file?.audioLabel;
					const path = localization.navigationSourcePath(
						code,
						carrier,
						role === "icon" ? "icon" : "audio",
						layer,
					);
					const placed =
						id && id !== "blank" && placedMediaRef(id, path, assets);
					if (placed && !installedAddresses.has(placed)) addresses.add(placed);
				}
			}
		}
		if (addresses.size > 0)
			(role === "audioLabel"
				? retainedUnavailableAudio
				: retainedUnavailableImages
			).set(locale, addresses);
	}
	const caseImagePath = (
		image: CaseImageLocale,
		code: string,
		languages: readonly string[],
	) => {
		const selection = caseImageSelection(
			image.entry,
			image.view,
			code,
			languages,
		);
		if (!selection || selection.file === "blank") return undefined;
		const { file, language, view } = selection;
		if (typeof file !== "string") return file.address;
		if (!assets) return undefined;
		const source = localization.retainedMediaSourcePath({
			kind: "case-image",
			owner: image.columnUuid,
			row: image.rowUuid,
			language,
			view,
		});
		return (
			placedMediaRef(file, source, assets) ??
			requireAssetRef(file, assets, "case image translation")
		);
	};
	const retainedUnavailableCaseImages = new Map<string, ReadonlySet<string>>();
	for (const [key, image] of imageMappingLocales) {
		const unavailable = new Set<string>();
		for (const code of localization.languages) {
			for (const codes of [appLanguages, localization.languages]) {
				const path = caseImagePath(image, code, codes);
				if (path !== undefined && !installedAddresses.has(path))
					unavailable.add(path);
			}
		}
		if (unavailable.size) retainedUnavailableCaseImages.set(key, unavailable);
	}
	const suiteErrors = [
		...validateSuiteStructure(
			oracleSuite,
			(lookupNaming?.tables ?? []).flatMap((table) =>
				table.distribution === "assigned"
					? [`jr://fixture/${table.fixtureId}`]
					: [],
			),
		),
		...validateSuiteStrings(oracleSuite, new Set(Object.keys(appStrings)), {
			appStringValues: new Map(Object.entries(appStrings)),
			manifest: bundledWirePaths,
			retainedUnavailableAudio,
			retainedUnavailableImages,
			retainedUnavailableCaseImages,
		}),
	];
	if (suiteErrors.length > 0) {
		throw new Error(
			`Generated suite.xml failed the suite oracle:\n${suiteErrors
				.map((e) => `  - ${errorToString(e)}`)
				.join("\n")}`,
		);
	}

	// The `media_suite.xml` oracle. Catches a generator slip in the
	// `mediaSuiteXml` builder before the archive ships — duplicate resource
	// ids, missing authority, locations pointing at zip entries that aren't
	// bundled, etc. Same generator-totality posture as the suite oracle: a
	// failing media suite here is a compiler bug, never an authoring state.
	const mediaSuiteErrors = validateMediaSuite(
		mediaBundle.mediaSuiteXml,
		bundledWirePaths,
	);
	if (mediaSuiteErrors.length > 0) {
		throw new Error(
			`Generated media_suite.xml failed the media-suite oracle:\n${mediaSuiteErrors
				.map((e) => `  - ${errorToString(e)}`)
				.join("\n")}`,
		);
	}

	files[SUITE_MEMBER] = suiteXml;

	// Materialize every runtime table from the one canonical source registry.
	// A linked value resolves through the domain translation unit (including
	// stale/missing fallback); language-neutral media paths repeat unchanged.
	//
	// The project space's own text (`TargetFacts`) then joins each table: on a
	// deployment Nova brought in, a language name CommCare HQ holds in place of
	// Nova's label, and the text the project space holds under its own keys
	// (its runtime UI text among them), after Nova's own entries and over any
	// of them, as HQ's build
	// puts a stored translation over every string. Every value, Nova's own and
	// the project space's, stays the text it is here; `compileCcz` writes each
	// in HQ's own spelling (`hqLocaleFileValue`), so a worker reads one string
	// from either. `default`
	// takes the default language's names, and under each other key the text
	// HQ's build merges into its default table from every language
	// (`defaultAppStringsHeldText`); a language of the facts the app does not
	// have writes nothing, as HQ builds no table for it.
	const wording = generatedWordingKeys(authoredDoc, plan);
	for (const [key, id] of Object.entries(columnWordings)) wording.set(key, id);
	const overrides = generatedWordingOverrides(authoredDoc, wording);
	const generatedText = (
		language: string,
		key: string,
		forDefault = false,
	): string | undefined => {
		const own = ownEntry(ownEntry(overrides, language), key);
		if (own !== undefined) return own;
		// A form's own submit wording, under the override as HQ's build puts
		// the app's translations over `submit_label`. A language with none
		// shows the built default.
		const labels = submitLabels.get(key);
		if (labels !== undefined) return labels[language] ?? FORM_SUBMIT_LABEL;
		if (!Object.hasOwn(appStrings, key)) return undefined;
		const base = ownEntry(appStringUnits, key);
		return base === undefined
			? appStrings[key]
			: ((typeof base === "string"
					? (localization.calculatedSortText(language, base, forDefault) ??
						localization.searchGroupText(language, base, forDefault))
					: undefined) ?? localization.wireTextFor(language, base));
	};
	const defaultHeldText =
		facts === null
			? {}
			: defaultAppStringsHeldText(
					facts.uiText,
					localization.languages,
					generatedText,
				);
	const tables: Record<string, ReadonlyMap<string, string>> = {};
	const retainedAudioLocales = new Set<string>();
	for (const [language, dir] of langDirs) {
		const table = new Map<string, string>();
		for (const [localeId, source] of Object.entries(appStrings)) {
			const image = imageMappingLocales.get(localeId);
			if (image !== undefined && assets !== undefined) {
				const path =
					dir === "default"
						? localization.languages
								.map((code) =>
									caseImagePath(image, code, localization.languages),
								)
								.find((candidate) => candidate !== undefined)
						: caseImagePath(image, language, appLanguages);
				if (path !== undefined) {
					table.set(localeId, path);
				} else if (dir === "default") {
					table.set(localeId, "");
				}
				continue;
			}
			const menuFile = menuMediaLocales.get(localeId);
			if (menuFile && assets) {
				if (menuFile.role === "audioLabel") {
					let sourcePath: string | undefined;
					const audio = localization.menuAudioLocale(
						language,
						menuFile.carrier,
						dir === "default",
						(code, layer) => {
							sourcePath = localization.navigationSourcePath(
								code,
								menuFile.carrier,
								"audio",
								layer,
							);
						},
					);
					if (audio !== undefined) {
						if (typeof audio !== "string" && !isLocaleFileValue(audio.address))
							retainedAudioLocales.add(localeId);
						table.set(
							localeId,
							typeof audio === "string"
								? (placedMediaRef(audio, sourcePath, assets) ??
										requireAssetRef(audio, assets, "local menu translation"))
								: audio.address,
						);
					}
					continue;
				}
				const ordinary = localization.ordinaryMenuMedia(
					language,
					menuFile.carrier,
				);
				const override = localization.menuMediaOverride(
					language,
					menuFile.carrier,
				);
				const display =
					dir === "default"
						? localization.navigationMedia(language, menuFile.carrier)
						: {
								icon: override.icon ?? ordinary.icon,
								iconSourcePath:
									override.icon !== undefined
										? localization.navigationSourcePath(
												language,
												menuFile.carrier,
												"icon",
												"override",
											)
										: ordinary.iconSourcePath,
								iconAddress:
									override.iconAddress ??
									(override.icon === undefined
										? ordinary.iconAddress
										: undefined),
							};
				const { icon, iconAddress, iconSourcePath } = display;
				if (iconAddress !== undefined) table.set(localeId, iconAddress);
				else if (icon && icon !== "blank")
					table.set(
						localeId,
						placedMediaRef(icon, iconSourcePath, assets) ??
							requireAssetRef(icon, assets, "local menu translation"),
					);
				continue;
			}
			let value =
				generatedText(language, localeId, dir === "default") ?? source;
			if (dir === "default" && defaultTableText(value) === "") {
				for (const code of localization.languages) {
					const alternative = generatedText(code, localeId, true);
					if (
						alternative !== undefined &&
						defaultTableText(alternative) !== ""
					) {
						value = alternative;
						break;
					}
				}
			}
			// A named HQ locale omits a zero-length generated value. Core
			// falls back to its default locale for this key. Whitespace is
			// a present value and the locale writer preserves that distinction.
			if (dir === "default" || value !== "" || !wording.has(localeId))
				table.set(localeId, value);
		}
		const heldNames = ownEntry(facts?.languageNames, language);
		for (const code of localization.languages) {
			const held = ownEntry(heldNames, code);
			table.set(code, held ?? localization.languageName(code));
		}
		for (const [key, value] of Object.entries(
			dir === "default"
				? defaultHeldText
				: (ownEntry(facts?.uiText, language) ?? {}),
		))
			table.set(key, value);
		table.set("lang.current", language);
		const installed =
			dir === "default" ? table : new Map([...tables.default, ...table]);
		const localizedSuiteErrors = validateSuiteStrings(
			oracleSuite,
			new Set(installed.keys()),
			{
				appStringValues: installed,
				manifest: bundledWirePaths,
				retainedUnavailableAudio,
				retainedUnavailableImages,
				retainedUnavailableCaseImages,
			},
		);
		if (localizedSuiteErrors.length > 0) {
			throw new Error(
				`Generated suite.xml failed against the ${language} app-string table:\n${localizedSuiteErrors
					.map((error) => `  - ${errorToString(error)}`)
					.join("\n")}`,
			);
		}
		tables[dir] = table;
	}

	return {
		files,
		mediaEntries: mediaBundle.cczEntries,
		retainedAudioLocales,
		imageLocales: imageMappingLocales,
		installedMedia,
		tables,
		appStringUnits,
		wordingUnits: Object.fromEntries(wording),
	};
}

/** The value `record` holds under its own `key`, never one it inherits. */
function ownEntry<T>(
	record: Readonly<Record<string, T>> | null | undefined,
	key: string,
): T | undefined {
	return record != null && Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Generate the top-level profile.ccpr XML, in this order:
 *
 * - `<profile>`: `uniqueid` is Nova's own id for the app on the target's
 *   project space (`profileUniqueId`), so every archive of one app for one
 *   project space is one app on a phone; `version` is the archive's
 *   version; `requiredMajor`, `requiredMinor` and `requiredMinimal` state
 *   the version floor, the oldest CommCare the content needs, in HQ's own
 *   spelling.
 * - `CommCare App Name`, then `cc-content-version` and `cc-app-version`,
 *   both the sequence.
 * - The four server properties (`profileServerProperties`), each forced,
 *   so a worker signs in, syncs and sends forms to the project space the
 *   archive is made for: on its custom base URL and to its secure receiver
 *   where the project space holds them.
 * - `cur_locale`, the first language's wire code, unforced, as HQ writes
 *   it, so the app starts in its first language.
 * - The seventeen settings (`keptProfile.ts::targetProfileProperties`),
 *   each with HQ's own `force`: a seeded one at the project space's value
 *   where it holds one, at Nova's where it holds none and Nova created the
 *   HQ app there, and absent on an app Nova brought in; then the
 *   detail-view log setting where the project space holds it.
 * - The derived properties, each forced as HQ's custom-property template
 *   writes them, and the logo's web-apps banner where the app has a logo.
 * - `<features>`: `<checkoff active="true"/>`, as HQ's `profile.ccpr` has
 *   it, with which Android keeps a sent form as saved and offers the Saved
 *   button where `cc-show-saved` allows it; then `<users active="true"/>`;
 *   then, where the project space issues a worker activity credential, the
 *   `<credentials>` block HQ's `profile.xml` writes in that place (HQ's
 *   `<dependencies>` sits between the two, and Nova writes none).
 * - The suite and the media suite, each at the archive's version.
 *
 * Constructed via `domhandler` element tree + single `serializeXml`
 * pass. The `<?xml version="1.0"?>` declaration is prepended as a
 * literal (the serializer doesn't emit declarations). The `appName` flows
 * raw through the `name` attribute and the `CommCare App Name` property
 * value; the serializer XML-escapes both once at render time.
 */
function generateProfile(input: {
	readonly doc: BlueprintDoc;
	readonly appName: string;
	readonly runtimeTarget: RuntimeTarget;
	readonly facts: TargetFacts | null;
	readonly seeds: TargetFill;
	readonly firstLanguage: string | undefined;
	readonly buildProfileId?: string;
	readonly sequence: number;
	readonly archiveVersion: number;
	readonly logoProperty?: Element;
	readonly derivedProperties: Readonly<Record<string, string>>;
}): string {
	const { appName, runtimeTarget, facts } = input;
	const archiveVersion = String(input.archiveVersion);
	const profileEl = el(
		"profile",
		{
			xmlns: "http://cihi.commcarehq.org/jad",
			version: archiveVersion,
			uniqueid: profileUniqueId(input.doc.appId, runtimeTarget),
			...(input.buildProfileId && { buildProfileID: input.buildProfileId }),
			requiredMajor: String(COMMCARE_VERSION_FLOOR.major),
			requiredMinor: String(COMMCARE_VERSION_FLOOR.minor),
			requiredMinimal: "0",
			name: appName,
			update: "http://localhost/update",
		},
		[
			el("property", { key: "CommCare App Name", value: appName }),
			el("property", {
				key: "cc-content-version",
				value: String(input.sequence),
			}),
			el("property", { key: "cc-app-version", value: String(input.sequence) }),
			...profileServerProperties(runtimeTarget, facts).map(({ key, value }) =>
				el("property", { key, value, force: "true" }),
			),
			...(input.firstLanguage === undefined
				? []
				: [
						el("property", {
							key: "cur_locale",
							value: input.firstLanguage,
							force: "false",
						}),
					]),
			...targetProfileProperties(input.doc, facts, input.seeds).map(
				({ key, value, force }) =>
					el("property", { key, value, ...(force && { force: "true" }) }),
			),
			...Object.entries(input.derivedProperties).map(([key, value]) =>
				el("property", { key, value, force: "true" }),
			),
			...(input.logoProperty ? [input.logoProperty] : []),
			el("features", {}, [
				el("checkoff", { active: "true" }),
				el("users", { active: "true" }),
				...(input.doc.appSettings.requiredAndroidApps?.length
					? [
							el(
								"dependencies",
								{ active: "true" },
								requiredAndroidPackages(
									input.doc.appSettings.requiredAndroidApps,
								).map(({ id }) => el("android_package", { id })),
							),
						]
					: []),
				...(facts === null || facts.credentialLevel === null
					? []
					: [
							el("credentials", { active: "true" }, [
								el("credential", {
									level: facts.credentialLevel,
									type: "APP_ACTIVITY",
								}),
							]),
						]),
			]),
			el("suite", {}, [
				el(
					"resource",
					{
						id: "suite",
						version: archiveVersion,
						descriptor: "Suite Definition",
					},
					[el("location", { authority: "local" }, [text(`./${SUITE_MEMBER}`)])],
				),
			]),
			el("suite", {}, [
				el(
					"resource",
					{
						id: "media-suite",
						version: archiveVersion,
						descriptor: "Media Suite Definition",
					},
					[
						el("location", { authority: "local" }, [
							text(`./${MEDIA_SUITE_MEMBER}`),
						]),
					],
				),
			]),
		],
	);
	return `<?xml version="1.0"?>\n${serializeXml(profileEl)}`;
}

/**
 * Pack the collected files into a ZIP archive and return the in-memory
 * buffer. Text files (`files`) are UTF-8 encoded; media files
 * (`mediaEntries`) are added as their raw bytes, since routing binary media
 * through the UTF-8 text map would corrupt it. Every member is written once
 * (`zipMembers.ts::zipMembers`): a media file never takes a name the
 * compiler gives its own files (`cczMembers.ts::isGeneratedMemberPath`,
 * which the rule for a held path applies), so two members meeting in one
 * name is a compiler defect and throws, in the standing of the suite oracle.
 */
function packageCcz(
	files: Record<string, string>,
	mediaEntries: readonly { path: string; bytes: Buffer }[] = [],
): Buffer {
	return zipMembers(
		[
			...Object.entries(files).map(([path, content]) => ({
				path,
				bytes: Buffer.from(content, "utf-8"),
			})),
			...mediaEntries,
		],
		"compileCcz",
	);
}

/**
 * The session datum each load of an advanced form reads its case id from,
 * by tag, after HQ's child-module alignment: the id the form's entry gives
 * the load's datum (`EntriesHelper.get_datum_meta_assertions_advanced`,
 * which `_create_casexml_advanced` reads as `adjusted_datums`).
 */
function advancedLoadDatumIds(
	plan: FormCaseWirePlan,
	entryDatums: readonly SessionDatum[],
): ReadonlyMap<string, string> {
	const ids = new Map<string, string>();
	if (plan.kind !== "advanced") return ids;
	for (const load of plan.loads) {
		// The last datum of the tag, as HQ's dict over the entry's datums
		// keeps the last: a root menu's datums copied ahead of the form's own
		// may carry a tag of the root form's loads.
		const datum = entryDatums.findLast((d) => d.advancedLoadTag === load.tag);
		if (datum !== undefined) ids.set(load.tag, datum.id);
	}
	return ids;
}
