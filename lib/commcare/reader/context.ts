/**
 * The one context a reading's stages share: the input, the accounting and the
 * root cursor, the drafts the structure stages fill, the expressions they
 * register, the facts later readers take, and, from the expression stage on,
 * the bound document. A stage changes a draft only inside `writeDraft`, which
 * counts a revision, so a document built from the drafts can be memoized on
 * that revision.
 */

import type {
	AppLocalization,
	BlueprintDoc,
	Form,
	LocationProperty,
	Module,
	OrganizationLevel,
	UserProperty,
	Uuid,
} from "@/lib/domain";
import type { HqPlace } from "@/lib/publish/hqFindings";
import type { InventoryIndex } from "../surface/inventory";
import { Accounting, type Admitted } from "./accounting";
import type { HeldExpansions } from "./heldExpansions";
import { claimsUnder, type IdentityClaims } from "./identity";
import type { JsonCursor } from "./jsonCursor";
import {
	type AnsweredPendingRegistry,
	pendingRegistry,
} from "./pendingExpressions";
import { appPlace } from "./place";
import { type TranslationSink, translationSink } from "./translations";
import type { ReadDraft, ReaderInput, ReaderOptions, ReadFacts } from "./types";
import type { ReadXForm } from "./xform";

/** `ReadFacts` while the stages fill it: every list appendable, every scalar assignable. */
export type MutableReadFacts = {
	-readonly [K in keyof ReadFacts]: NonNullable<
		ReadFacts[K]
	> extends readonly (infer E)[]
		? E[] | Extract<ReadFacts[K], undefined>
		: ReadFacts[K];
};

export interface DraftApp {
	appName: Admitted<string> | undefined;
	/** Set by the application stage; its translations are filled by the text stage. */
	localization: AppLocalization | undefined;
	appSettings: Partial<BlueprintDoc["appSettings"]>;
	/** The Web Apps logo's asset, set by the application stage where its path resolved to one. */
	logo: string | undefined;
	/** HQ's order. */
	readonly modules: DraftModule[];
	/** The project space's levels (`levelsFromHq`). */
	levels: readonly OrganizationLevel[];
	/** The app's Connect kind, set once every form is read (`xform/connect.ts::readConnectType`). */
	connectRoles: BlueprintDoc["connectRoles"];
	/** What the app reads of the worker and of places (`worldEntitiesFromReads`). */
	userProperties: readonly UserProperty[];
	locationProperties: readonly LocationProperty[];
	/** The case catalog the case management stages write; null while no stage has written one. */
	caseTypes: BlueprintDoc["caseTypes"];
	/** Each hidden registration menu the menus stage folded into its host, in HQ's order. Its
	 *  draft stays in `modules` so every key of it is read; it is no menu of the document, its
	 *  one form is the host's last, and its HQ id is listed under `syntheticModuleUuid(formUuid)`. */
	readonly foldedMenus: FoldedMenu[];
	/** Services observed in this source only. Several menus can use one service. */
	readonly projectSearches: Map<number, Uuid>;
}

/** A hidden registration menu read as its host's registration after an empty search. */
export interface FoldedMenu {
	/** The hidden menu's own draft. */
	readonly menu: DraftModule;
	readonly hostUuid: Uuid;
	/** The registration form, now the last of the host's forms. */
	readonly formUuid: Uuid;
}

export interface DraftModule {
	readonly index: number;
	readonly uniqueId: string;
	readonly uuid: Uuid;
	readonly docType: "Module" | "AdvancedModule" | "ShadowModule";
	readonly json: JsonCursor;
	readonly place: HqPlace;
	/** The slots stages set. `assembleDocument` parses the whole with `moduleSchema`. */
	readonly module: Partial<Module>;
	readonly forms: DraftForm[];
}

export interface DraftForm {
	readonly menu: number;
	readonly index: number;
	readonly xmlns: string;
	readonly uuid: Uuid;
	readonly docType: "Form" | "AdvancedForm" | "ShadowForm";
	/** Distinct entry key when questions come from a parent. */
	readonly entryKey?: import("./identity").FormIdentityKey;
	readonly json: JsonCursor;
	readonly place: HqPlace;
	readonly form: Partial<Form>;
	/** Set by the forms stage; null where the source held no readable XForm (a finding was made). */
	xform: ReadXForm | null;
	/** Each create block's `@case_id` path, absolute from the data root, to the UUID of the
	 *  operation read from it. Empty until the case management stage sets it. */
	operationIdPaths: ReadonlyMap<string, Uuid>;
	/** Raw case-name action paths that first publish changes to already-saved trimmed siblings. */
	retargetedCaseNames?: readonly string[];
}

/** Draft forms keep their source position even when a hidden menu is folded. */
export function draftFormAtSource(
	ctx: ReadContext,
	menu: number,
	form: number,
): DraftForm | undefined {
	const sourceMenu = ctx.draft.modules.find((item) => item.index === menu);
	const host = ctx.draft.foldedMenus.find(
		(fold) => fold.menu === sourceMenu,
	)?.hostUuid;
	const currentMenu =
		host === undefined
			? sourceMenu
			: ctx.draft.modules.find((item) => item.uuid === host);
	return currentMenu?.forms.find(
		(item) => item.menu === menu && item.index === form,
	);
}

/** What the accounting's close gives. */
export type ClosedAccounting = ReturnType<Accounting["close"]>;

/** A Search heading the reading holds, with the row CommCare HQ saved it as: what the assembly
 *  stage claims a key without wording at, once the document's wording is known. */
export interface SearchHeadingRead {
	readonly moduleUuid: Uuid;
	/** The heading's saved key, which Formplayer looks its wording up by. */
	readonly key: string;
	readonly row: JsonCursor;
	readonly place: HqPlace;
}

/** A Search field's held check, with the row CommCare HQ saved it as: what the assembly stage
 *  claims a Name check that lets both quote marks through at. */
export interface SearchCheckRead {
	readonly moduleUuid: Uuid;
	readonly inputUuid: Uuid;
	readonly check: JsonCursor;
	readonly place: HqPlace;
}

/** A held Search choice list whose label is a translation key, with the itemset CommCare HQ
 *  saved: what the assembly stage claims the label's class at, beside the label's expression. */
export interface SearchTranslationLabelRead {
	readonly itemset: JsonCursor;
	readonly place: HqPlace;
}

export interface ReadContext {
	readonly input: ReaderInput;
	readonly accounting: Accounting;
	/** Class `Application`, artifact `app.json`. */
	readonly app: JsonCursor;
	readonly draft: DraftApp;
	readonly translations: TranslationSink;
	/** Every expression registered for the expression stage, with the node each was read from. */
	readonly pending: AnsweredPendingRegistry;
	/** What this reading has claimed under `input.resolver`, which a reading never changes, so
	 *  every reading of one input claims alike. */
	readonly identities: IdentityClaims;
	/** The bound provisional document; undefined before the expression stage. Frozen; replaced,
	 *  never mutated. */
	doc: BlueprintDoc | undefined;
	/** Facts stages append for `ReadFacts`, the hand-offs among them. */
	readonly facts: MutableReadFacts;
	/** Every Search heading the search stage held, in reading order. */
	readonly searchHeadings: SearchHeadingRead[];
	/** Every Search field check the search stage registered, in reading order. */
	readonly searchChecks: SearchCheckRead[];
	/** Every held Search choice label that is a translation key, in reading order. */
	readonly searchTranslationLabels: SearchTranslationLabelRead[];
	/** Whether any slot reads the `locations` instance; set by the expression stage. */
	readsLocations: boolean;
	/** The draft the assembly stage gives where no finding stands. */
	assembled: ReadDraft | undefined;
	/** How many times a draft has been written: what a document built from the drafts is
	 *  memoized on. */
	readonly draftRevision: number;
	/** The one way a stage changes a draft: runs `write`, then counts a draft revision. */
	writeDraft(write: () => void): void;
	/** `ReaderOptions.heldExpansions`. */
	readonly heldExpansions: HeldExpansions | undefined;
	/** Closes the accounting once; every later call answers the same close. */
	close(): ClosedAccounting;
}

/** The bound document of a stage that runs after the expression stage. */
export function boundDoc(ctx: ReadContext): BlueprintDoc {
	if (ctx.doc === undefined)
		throw new Error(
			"The reader asked for the bound document before the expression stage made it. A stage that settles what the expressions bound runs only once `ctx.doc` is set.",
		);
	return ctx.doc;
}

function emptyFacts(input: ReaderInput): MutableReadFacts {
	return {
		webAppsOnInHq: input.source.cloudcareEnabled,
		mediaReferences: [],
		unheldMedia: [],
		pendingMedia: [],
		unreadTables: [],
		unusedTranslationKeys: [],
		forms: [],
		sameStateRewrites: [],
		detailColumnOwners: [],
		calculatedSortOwners: [],
		formLinkOwners: [],
		entryFactsRefused: [],
		childCasesUnread: [],
		rewrites: [],
		expressionRounds: 0,
	};
}

export function readProjectSearchBindings(ctx: ReadContext) {
	return Array.from(ctx.draft.projectSearches, ([endpointId, searchUuid]) => ({
		endpointId,
		searchUuid,
	}));
}

/** The context a reading starts with: no draft written, the root cursor open. */
export function createReadContext(
	input: ReaderInput,
	options: ReaderOptions,
	index: InventoryIndex,
): ReadContext {
	const accounting = new Accounting(index, { log: options.claims ?? "counts" });
	const app = accounting.json(input.source.raw, appPlace());
	let revision = 0;
	let closed: ClosedAccounting | undefined;
	return {
		input,
		accounting,
		app,
		draft: {
			appName: undefined,
			localization: undefined,
			appSettings: {},
			logo: undefined,
			modules: [],
			levels: [],
			connectRoles: [],
			userProperties: [],
			locationProperties: [],
			caseTypes: null,
			foldedMenus: [],
			projectSearches: new Map(),
		},
		translations: translationSink(),
		pending: pendingRegistry(),
		identities: claimsUnder(input.resolver),
		doc: undefined,
		facts: emptyFacts(input),
		searchHeadings: [],
		searchChecks: [],
		searchTranslationLabels: [],
		readsLocations: false,
		assembled: undefined,
		get draftRevision() {
			return revision;
		},
		writeDraft(write) {
			write();
			revision += 1;
		},
		heldExpansions: options.heldExpansions,
		close() {
			closed ??= accounting.close();
			return closed;
		},
	};
}
