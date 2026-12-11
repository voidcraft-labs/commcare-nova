/**
 * Where a form goes after submit: the workflow word, the links HQ runs under
 * `form` (each a destination, in reverse of the order Nova authors them),
 * the otherwise (HQ's fallback word, or a last link whose condition negates
 * every other), and the held-case guard Nova's emitter conjoins to a link
 * that carries a case onto a single-case selection. A guard is a fact of the
 * link's structure, so it is taken off the stored condition before the
 * expression stage binds what is left.
 */

import type { Element } from "domhandler";
import { isTag } from "domhandler";
import {
	type BlueprintDoc,
	type CaseOperation,
	defaultPostSubmitOf,
	type Expression,
	type FormLink,
	type FormLinkDatum,
	type FormLinkTarget,
	type FormOtherwise,
	formLinkEntries,
	guardedLinkDatums,
	menuTargetOffered,
	type OtherwiseDestination,
	otherwiseDestinationsOffered,
	type PostSubmitDestination,
	postSubmitDestinationsOffered,
	postSubmitModuleFacts,
	resolveFormLinkTarget,
	type Uuid,
} from "@/lib/domain";
import { carriedCreates } from "@/lib/domain/advancedEntryDatums";
import { caseSlotFacts } from "@/lib/domain/basicCaseSlots";
import {
	type FormLinkDatumName,
	formLinkSelectionName,
} from "@/lib/domain/expression/types";
import { routeContainsForm } from "@/lib/domain/listedForms";
import { NO_ENTRIES, recordFromEntries } from "@/lib/domain/records";
import { emissionPlan } from "../../emissionPlan";
import {
	entryDatumIds,
	entryFrameDatums,
	type FormLinkProjectionContext,
	formLinkActionsBuildable,
	formLinkProjectionContext,
	formLinkTargetDatumIds,
	matchFrameToSource,
	owningModuleOf,
	projectAfterSubmit,
	sessionDataRef,
	targetFrameChildren,
} from "../../formLinkProjection";
import { formChoosesCase } from "../../hq/entryFacts";
import { entryPlanContext, runFormRules } from "../../validator/rules/form";
import { linksSharingFirstMenuCase } from "../../validator/rules/formsInMenuAbove";
import { rethrowWorkStop } from "../../workMeter";
import { attributeNamespace, VELLUM_NS } from "../../xmlNamespaces";
import type { FormSyntax } from "../../xpath/formSyntax";
import { w } from "../../xpath/wire/builders";
import { caseById } from "../../xpath/wire/rowScope";
import { serializeWire } from "../../xpath/wire/serialize";
import { withCandidate } from "../candidate";
import {
	type Claim,
	defineClaims,
	derived,
	drop,
	refuse,
	take,
} from "../claims";
import type { DraftApp, DraftForm, DraftModule, ReadContext } from "../context";
import { syntaxOf } from "../hqInterpolation";
import { WORKFLOW_LABELS } from "../hqPageLabels";
import { externalKey, type FormLinkTargetKey } from "../identity";
import { isJsonObject, type JsonCursor, objectMembers } from "../jsonCursor";
import { pendingPlaceholder } from "../pendingExpressions";
import { whereText } from "../place";
import { readProjectionInputs } from "../projectionInputs";
import { provisionalDocument } from "../provisional";
import { sameSyntax } from "../syntaxCompare";
import {
	draftFormByReadId,
	draftModuleById,
	rawForms,
	rawModuleById,
	rawModules,
	selectsSeveral,
	usesInlineSearch,
} from "./modules";

const F = "forms-and-case-writes";

type FormClass = DraftForm["docType"];
const FORM_CLASSES: readonly FormClass[] = [
	"Form",
	"AdvancedForm",
	"ShadowForm",
];

function perClass<U extends Claim["use"]>(
	make: (entry: string, key: string) => Claim<U>,
	entry: string,
	field: string,
): Readonly<Record<FormClass, Claim<U>>> {
	return recordFromEntries(
		FORM_CLASSES.map((cls) => [
			cls,
			make(`${F}/${entry}`, `schema:${cls}.${field}`),
		]),
	) as Record<FormClass, Claim<U>>;
}

/** The workflow words HQ's form settings page offers, each with its destination; `form` is links. */
const WORDS = {
	default: "app_home",
	root: "firstMenu",
	module: "module",
	parent_module: "parentMenu",
	previous_screen: "previous",
} as const satisfies Record<string, PostSubmitDestination>;
type Word = keyof typeof WORDS;

/** The fallback words, each with its built-in otherwise. */
const FALLBACK_WORDS = {
	root: "firstMenu",
	module: "module",
	parent_module: "parentMenu",
	previous_screen: "previous",
} as const satisfies Record<string, OtherwiseDestination>;

const AFTER_SUBMIT = {
	wordDefault: perClass(
		take,
		"post-form-workflow-default",
		"post_form_workflow",
	),
	wordRoot: perClass(take, "post-form-workflow-root", "post_form_workflow"),
	wordModule: perClass(take, "post-form-workflow-module", "post_form_workflow"),
	wordParentModule: perClass(
		take,
		"post-form-workflow-parent-module",
		"post_form_workflow",
	),
	wordPrevious: perClass(
		take,
		"post-form-workflow-previous-screen",
		"post_form_workflow",
	),
	wordForm: perClass(take, "post-form-workflow-form", "post_form_workflow"),
	wordRefusedByBuild: perClass(
		refuse,
		"post-form-workflow-hq-s-build-refuses-module-in-a-put-in-root",
		"post_form_workflow",
	),
	wordNotOffered: perClass(
		refuse,
		"any-other-post-form-workflow-outside-the-offered-set-previous",
		"post_form_workflow",
	),
	previousOnFirstMenu: perClass(
		take,
		"post-form-workflow-previous-screen-on-a-form-listed-on-the-first-menu",
		"post_form_workflow",
	),
	fallbackModuleOrPrevious: perClass(
		take,
		"post-form-workflow-fallback-module-or-previous-screen-offered-in",
		"post_form_workflow_fallback",
	),
	fallbackRootOrParent: perClass(
		take,
		"post-form-workflow-fallback-root-or-parent-module-offered-in",
		"post_form_workflow_fallback",
	),
	fallbackNotOffered: perClass(
		refuse,
		"post-form-workflow-fallback-module-parent-module-or-previous",
		"post_form_workflow_fallback",
	),
	fallbackUnconditional: perClass(
		drop,
		"post-form-workflow-fallback-offered-in-that-menu-set-where-no",
		"post_form_workflow_fallback",
	),
	fallbackOutside: perClass(
		drop,
		"post-form-workflow-fallback-outside-the-offered-set-anywhere",
		"post_form_workflow_fallback",
	),
	fallbackNone: perClass(
		drop,
		"post-form-workflow-fallback-null-default-or-any-value-other-than",
		"post_form_workflow_fallback",
	),
	linksUnread: perClass(
		drop,
		"form-links-present-while-post-form-workflow-form",
		"form_links",
	),
	links: perClass(
		take,
		"form-links-target-a-form-any-suite-form",
		"form_links",
	),
	targetForm: take(
		`${F}/form-links-target-a-form-any-suite-form`,
		"schema:FormLink.form_id",
	),
	targetThisForm: take(
		`${F}/form-links-target-the-current-form-or-a-link-cycle`,
		"schema:FormLink.form_id",
	),
	targetFormModule: take(
		`${F}/form-links-form-module-id`,
		"schema:FormLink.form_module_id",
	),
	targetModule: take(
		`${F}/form-links-target-a-top-level-or-child-matched-module-that-does`,
		"schema:FormLink.module_unique_id",
	),
	targetModuleNotOffered: refuse(
		`${F}/form-links-target-any-other-module`,
		"schema:FormLink.module_unique_id",
	),
	linkChecks: refuse(
		`${F}/form-links-failing-hq-s-link-checks-no-form-links-and-bad-form`,
		"schema:FormLink.form_id",
	),
	noLinks: perClass(
		refuse,
		"form-links-failing-hq-s-link-checks-no-form-links-and-bad-form",
		"form_links",
	),
	xpath: derived(`${F}/form-links-xpath`, "schema:FormLink.xpath"),
	datums: take(
		`${F}/form-links-datums-on-a-form-target-names-among-the-target-s`,
		"schema:FormLink.datums",
	),
	datumName: take(
		`${F}/form-links-datums-on-a-form-target-names-among-the-target-s`,
		"schema:FormDatum.name",
	),
	datumXpath: derived(
		`${F}/form-links-datums-on-a-form-target-names-among-the-target-s`,
		"schema:FormDatum.xpath",
	),
	datumsOther: refuse(
		`${F}/form-links-datums-with-other-names-or-on-a-module-target`,
		"schema:FormLink.datums",
	),
	datumsIncomplete: perClass(
		refuse,
		"form-links-datums-that-leave-the-target-s-case-id-empty",
		"form_links",
	),
	createNotHandedOn: refuse(
		`${F}/automatic-form-link-matching-a-created-case-hq-hands-on-to-nothing`,
		"schema:Form.form_links",
	),
	subcaseNeverCreated: refuse(
		`${F}/form-link-reading-a-several-case-form-s-subcase-no-case-is-created-under`,
		"schema:Form.form_links",
	),
	otherTypeOpened: refuse(
		`${F}/automatic-form-link-reading-the-form-s-own-case-of-another-type`,
		"schema:Form.form_links",
	),
} as const;

defineClaims(
	"menus.afterSubmit",
	recordFromEntries(
		Object.entries(AFTER_SUBMIT).flatMap(([name, one]) =>
			"use" in one
				? [[name, one as Claim]]
				: Object.entries(one as Record<string, Claim>).map(([cls, claim]) => [
						`${name}@${cls}`,
						claim,
					]),
		),
	) as Record<string, Claim>,
);

const WORD_CLAIMS: Readonly<
	Record<Word | "form", Readonly<Record<FormClass, Claim<"take">>>>
> = {
	default: AFTER_SUBMIT.wordDefault,
	root: AFTER_SUBMIT.wordRoot,
	module: AFTER_SUBMIT.wordModule,
	parent_module: AFTER_SUBMIT.wordParentModule,
	previous_screen: AFTER_SUBMIT.wordPrevious,
	form: AFTER_SUBMIT.wordForm,
};

type JsonObject = Readonly<Record<string, unknown>>;

function textOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function isWord(word: unknown): word is Word {
	return typeof word === "string" && Object.hasOwn(WORDS, word);
}

// ── The reading's state ─────────────────────────────────────────────────

/** One stored link, read. */
interface ReadLink {
	readonly cursor: JsonCursor;
	readonly uuid: Uuid;
	readonly target: FormLinkTarget;
	/** The stored `xpath`. */
	readonly xpath: string;
	/** The carried values, with their stored text. */
	readonly datums: readonly (StoredDatum & {
		/** The value's registration. */
		readonly index: number;
	})[];
	/** The condition's registration, where a condition is left after the guards. */
	readonly condition?: number;
	readonly role: "destination" | "otherwise";
}

interface ReadAfterSubmit {
	readonly module: DraftModule;
	readonly form: DraftForm;
	readonly word: Word | "form" | undefined;
	/** Links in stored order, the otherwise link last; undefined until `registerLinkExpressions` reads them. */
	links?: readonly ReadLink[];
	/** Whether every link read into a target the document holds. */
	whole?: boolean;
	otherwise?: FormOtherwise;
	/** Whether every registration of its links bound and was written into the document. */
	bound?: boolean;
	/** A fallback HQ's build reads under no workflow but `form`, claimed by its class once
	 *  `registerLinkExpressions` knows what the menu offers. */
	readonly fallbackUnread?: true;
}

const READINGS = new WeakMap<ReadContext, ReadAfterSubmit[]>();

function readingsOf(ctx: ReadContext): ReadAfterSubmit[] {
	let readings = READINGS.get(ctx);
	if (readings === undefined) {
		readings = [];
		READINGS.set(ctx, readings);
	}
	return readings;
}

// ── Pass 1 ──────────────────────────────────────────────────────────────

/** HQ's `is_multi_select`: an advanced menu never selects several cases,
 *  whatever its stored list holds, and a mirror menu selects as its source. */
function multiSelect(ctx: ReadContext, module: JsonObject): boolean {
	if (module.doc_type === "AdvancedModule") return false;
	if (module.doc_type === "ShadowModule") {
		const source = rawModuleById(ctx, module.source_module_id);
		return source !== undefined && multiSelect(ctx, source);
	}
	return selectsSeveral(module);
}

/**
 * Whether HQ's build refuses a form of `menu` the stored word
 * (`helpers/validators.py::FormBaseValidator.validate_for_module`): `module`
 * in a menu that shows its forms above, `parent_module` with no root or to a
 * root that shows its forms above (`form link to display only forms`,
 * `form link to missing root`), and `previous_screen` where exactly one of the
 * menu and its root selects several cases (`mismatch multi select form
 * links`) or on a form that asks for a case in a menu whose forms read the
 * search (`workflow previous inline search`). A root id that names no menu is
 * the menu's own finding, so it refuses no word here.
 */
function refusedByBuild(
	ctx: ReadContext,
	menu: JsonObject,
	form: JsonObject,
	word: Word,
): boolean {
	const rootId = menu.root_module_id;
	const hasRoot = typeof rootId === "string" && rootId !== "";
	const root = rawModuleById(ctx, rootId);
	switch (word) {
		case "module":
			return menu.put_in_root === true;
		case "parent_module":
			return !hasRoot || root?.put_in_root === true;
		case "previous_screen":
			return (
				(root !== undefined &&
					multiSelect(ctx, menu) !== multiSelect(ctx, root)) ||
				(formChoosesCase(form) && usesInlineSearch(menu))
			);
		default:
			return false;
	}
}

/**
 * Pass 1, from `readMenus`: each form's workflow word claimed by the row its
 * word names. The links and the otherwise are read once every entry's
 * structure is, by `registerLinkExpressions`.
 */
export function readAfterSubmit(ctx: ReadContext, app: DraftApp): void {
	const readings = readingsOf(ctx);
	const stored = rawModules(ctx);
	for (const module of app.modules)
		for (const form of module.forms) {
			const { json } = form;
			const cls = form.docType;
			const word = json.peek("post_form_workflow");
			const menu = stored[form.menu] ?? NO_ENTRIES;
			let read: Word | "form" | undefined;
			const links = json.peek("form_links");
			if (word === "form") {
				// HQ's build refuses `form` with no link to follow (`no form links`).
				if (!Array.isArray(links) || links.length === 0) {
					json.take(
						"post_form_workflow",
						WORD_CLAIMS.form[cls],
						(value) => value,
					).value;
					ctx.accounting.finding(AFTER_SUBMIT.noLinks[cls], form.place);
					if (json.used("post_form_workflow_fallback"))
						json.drop(
							"post_form_workflow_fallback",
							AFTER_SUBMIT.fallbackNone[cls],
						);
					readings.push({ module, form, word: undefined });
					continue;
				}
				read = "form";
			} else if (!isWord(word)) {
				const label = WORKFLOW_LABELS.get(textOf(word));
				json.refuse(
					"post_form_workflow",
					AFTER_SUBMIT.wordNotOffered[cls],
					label === undefined ? undefined : { name: label },
				);
			} else if (
				refusedByBuild(
					ctx,
					menu,
					rawForms(menu)[form.index] ?? NO_ENTRIES,
					word,
				)
			)
				json.refuse("post_form_workflow", AFTER_SUBMIT.wordRefusedByBuild[cls]);
			else read = word;
			if (read !== undefined)
				json.take(
					"post_form_workflow",
					WORD_CLAIMS[read][cls],
					(value) => value,
				).value;
			const fallbackUnread =
				read !== "form" && json.used("post_form_workflow_fallback");
			if (read !== "form" && json.used("form_links"))
				json.drop("form_links", AFTER_SUBMIT.linksUnread[cls]);
			readings.push({
				module,
				form,
				word: read,
				...(fallbackUnread && { fallbackUnread: true as const }),
			});
		}
}

// ── The held-case guards ────────────────────────────────────────────────

/** A conjunction's top-level conjuncts, in order: `a and b and c` read left to right. */
function conjuncts(node: FormSyntax): FormSyntax[] {
	if (node.kind === "binary" && node.op === "and")
		return [...conjuncts(node.left), ...conjuncts(node.right)];
	return [node];
}

/** `nodes` joined with `and`, left to right, as a printed conjunction parses. */
function conjunction(nodes: readonly FormSyntax[]): FormSyntax | undefined {
	return nodes.reduce<FormSyntax | undefined>(
		(left, right) =>
			left === undefined
				? right
				: { kind: "binary", op: "and", left, right, from: 0, to: 0 },
		undefined,
	);
}

const SENTINEL = "\u0000carried value";

/** `node` with every string literal `SENTINEL` replaced by `value`. */
function substitute(node: FormSyntax, value: FormSyntax): FormSyntax {
	const at = (child: FormSyntax) => substitute(child, value);
	switch (node.kind) {
		case "string":
			return node.value === SENTINEL ? value : node;
		case "group":
		case "negative":
		case "axis":
			return { ...node, value: at(node.value) };
		case "child":
			return {
				...node,
				...(node.left === undefined ? {} : { left: at(node.left) }),
				step: at(node.step),
			};
		case "filter":
			return { ...node, base: at(node.base), where: at(node.where) };
		case "binary":
			return { ...node, left: at(node.left), right: at(node.right) };
		case "call":
			return { ...node, args: node.args.map(at) };
		default:
			return node;
	}
}

/** The guard Nova's emitter conjoins for one carried value: the case it carries is on the
 *  device, of the selection's type (`formLinkProjection.ts::formLinkCarriedCaseGuards`). */
function expectedGuard(
	value: FormSyntax,
	caseType: string | undefined,
): FormSyntax | undefined {
	const guard = w.gt(
		w.call("count", [
			caseById(
				w.str(SENTINEL),
				"casedb",
				caseType === "" ? undefined : caseType,
			),
		]),
		w.num(0),
	);
	const printed = syntaxOf(
		serializeWire(guard, { target: "hq-json", interpolation: "none" }).text,
		undefined,
	);
	return printed.ok ? substitute(printed.syntax, value) : undefined;
}

/** The guards Nova writes for a link, in its carried values' order; undefined where a carried
 *  value's stored text does not parse. */
function expectedGuards(
	doc: BlueprintDoc,
	formUuid: Uuid,
	link: Pick<FormLink, "target" | "datums">,
	storedDatums: readonly string[],
): FormSyntax[] | undefined {
	const guarded = new Set(
		guardedLinkDatums(doc, formUuid, link).map((datum) => datum.name),
	);
	const guards: FormSyntax[] = [];
	for (const [index, datum] of (link.datums ?? []).entries()) {
		if (!guarded.has(datum.name)) continue;
		const text = storedDatums[index];
		const value = text === undefined ? undefined : syntaxOf(text, undefined);
		if (value === undefined || !value.ok) return undefined;
		const name = datum.name;
		const target = resolveFormLinkTarget(doc, formUuid, link.target);
		const caseType =
			name.kind === "selected-case"
				? doc.modules[name.module]?.caseType
				: target?.type === "form"
					? doc.forms[target.formUuid]?.caseSelections?.find(
							(row) => row.uuid === name.selection,
						)?.caseType
					: undefined;
		const guard = expectedGuard(value.syntax, caseType);
		if (guard === undefined) return undefined;
		guards.push(guard);
	}
	return guards;
}

/** Which trailing conjuncts of a stored link `xpath` are the emitter's held-case guards.
 *  `storedDatums` are the link's carried values as stored, index for index with its `datums`. */
export function linkGuards(
	doc: BlueprintDoc,
	formUuid: Uuid,
	link: Pick<FormLink, "target" | "datums">,
	xpath: string,
	storedDatums: readonly string[] = [],
): {
	readonly guards: "none" | "written" | "added";
	readonly expected: number;
} {
	const expected = guardedLinkDatums(doc, formUuid, link).length;
	if (expected === 0) return { guards: "none", expected };
	const guards = expectedGuards(doc, formUuid, link, storedDatums);
	const parsed = xpath.trim() === "" ? undefined : syntaxOf(xpath, undefined);
	if (guards === undefined || parsed === undefined || !parsed.ok)
		return { guards: "added", expected };
	const parts = conjuncts(parsed.syntax);
	if (parts.length < expected) return { guards: "added", expected };
	const tail = parts.slice(parts.length - expected);
	return tail.every((part, index) =>
		sameSyntax(part, guards[index] as FormSyntax),
	)
		? { guards: "written", expected }
		: { guards: "added", expected };
}

/** What is left of a stored `xpath` once its last `strip` conjuncts are taken off, as text. */
function strippedText(xpath: string, strip: number): string {
	if (strip === 0) return xpath;
	const parsed = syntaxOf(xpath, undefined);
	if (!parsed.ok) return xpath;
	const parts = conjuncts(parsed.syntax);
	const kept = parts.slice(0, parts.length - strip);
	if (kept.length === 0) return "";
	const first = kept[0] as FormSyntax;
	const last = kept[kept.length - 1] as FormSyntax;
	// The conjuncts kept stand together at the head of the text, in stored order.
	return parsed.text.slice(first.from, last.to);
}

// ── Links ───────────────────────────────────────────────────────────────

interface StoredLink {
	readonly cursor: JsonCursor;
	readonly value: JsonObject;
	readonly target: FormLinkTarget;
	readonly key: FormLinkTargetKey;
	readonly datums: readonly StoredDatum[];
}

/** One carried value of a stored link: its selection, its text and the node it is read from. */
interface StoredDatum {
	readonly name: FormLinkDatumName;
	readonly xpath: string;
	readonly cursor: JsonCursor;
	/** A value Nova's emission writes only as its held-case guard, read from the link's `xpath`
	 *  (`collapsedDatums`): the link stores `datums: []`. */
	readonly collapsed?: true;
}

/** One stored link's target and carried values, claimed; undefined where it reads to nothing the
 *  document holds (a finding stands at it or at its target). */
function readLinkTarget(
	ctx: ReadContext,
	snapshot: BlueprintDoc,
	datumIds: (
		moduleUuid: Uuid,
		formUuid: Uuid,
	) => ReturnType<typeof entryDatumIds>,
	reading: ReadAfterSubmit,
	cursor: JsonCursor,
	value: JsonObject,
): StoredLink | undefined {
	const formId = value.form_id;
	const moduleId = value.module_unique_id;
	const hasForm = typeof formId === "string" && formId !== "";
	const hasModule = typeof moduleId === "string" && moduleId !== "";
	if (hasForm === hasModule) {
		cursor.refuseWhole(AFTER_SUBMIT.linkChecks);
		return undefined;
	}
	let target: FormLinkTarget;
	let key: FormLinkTargetKey;
	if (hasForm) {
		const named = draftFormByReadId(ctx, formId);
		if (named === undefined) {
			const exists = rawModules(ctx).some(
				(menu) =>
					Array.isArray(menu.forms) &&
					menu.forms.some(
						(form) => isJsonObject(form) && form.unique_id === formId,
					),
			);
			if (!exists) cursor.refuseWhole(AFTER_SUBMIT.linkChecks);
			else cursor.take("form_id", AFTER_SUBMIT.targetForm, (one) => one).value;
			return undefined;
		}
		const folded = ctx.draft.foldedMenus.find(
			(one) => one.formUuid === named.form.uuid,
		);
		const menuId =
			folded === undefined ? named.module.uniqueId : folded.menu.uniqueId;
		const formModuleId = value.form_module_id;
		let route = named.module;
		if (
			typeof formModuleId === "string" &&
			formModuleId !== "" &&
			formModuleId !== menuId
		) {
			const candidate = draftModuleById(ctx.draft, formModuleId);
			if (
				!candidate?.module.formsFromMenu ||
				!routeContainsForm(snapshot, candidate.uuid, named.form.uuid)
			) {
				cursor.refuseWhole(AFTER_SUBMIT.linkChecks);
				return undefined;
			}
			route = candidate;
		}
		const self = named.form === reading.form && route === named.module;
		cursor.take(
			"form_id",
			self ? AFTER_SUBMIT.targetThisForm : AFTER_SUBMIT.targetForm,
			(one) => one,
		).value;
		cursor.take("form_module_id", AFTER_SUBMIT.targetFormModule, (one) => one)
			.value;
		target = self
			? { type: "this-form" }
			: {
					type: "form",
					moduleUuid: route.uuid,
					formUuid: named.form.uuid,
				};
		key = self
			? ["this-form"]
			: route === named.module
				? ["form", named.form.entryKey ?? named.form.xmlns]
				: [
						"form-in-menu",
						route.uniqueId,
						named.form.entryKey ?? named.form.xmlns,
					];
	} else {
		const named = draftModuleById(ctx.draft, moduleId);
		if (named === undefined) {
			if (rawModuleById(ctx, moduleId) === undefined)
				cursor.refuseWhole(AFTER_SUBMIT.linkChecks);
			else
				cursor.take("module_unique_id", AFTER_SUBMIT.targetModule, (one) => one)
					.value;
			return undefined;
		}
		if (!menuTargetOffered(snapshot, reading.module.uuid, named.uuid)) {
			// A refused link is refused whole: its condition and carried values are its own.
			cursor.refuseWhole(AFTER_SUBMIT.targetModuleNotOffered);
			return undefined;
		}
		cursor.take("module_unique_id", AFTER_SUBMIT.targetModule, (one) => one)
			.value;
		target = { type: "module", moduleUuid: named.uuid };
		key = ["module", named.uniqueId];
	}
	const stored = objectMembers(value.datums) ?? [];
	if (stored.length === 0) return { cursor, value, target, key, datums: [] };
	if (target.type === "module") {
		cursor.refuseWhole(AFTER_SUBMIT.datumsOther);
		return undefined;
	}
	const targetForm =
		target.type === "form" ? target.formUuid : reading.form.uuid;
	const targetModule =
		target.type === "form" ? target.moduleUuid : reading.module.uuid;
	const rows = datumIds(targetModule, targetForm);
	const names: FormLinkDatumName[] = [];
	for (const datum of stored) {
		const name = textOf(datum.name);
		const row = rows.find((one) => one.id === name || one.chainId === name);
		const ref = row && formLinkSelectionName(row.refs);
		if (ref === undefined) {
			cursor.refuseWhole(AFTER_SUBMIT.datumsOther);
			return undefined;
		}
		names.push(ref);
	}
	const cursors = cursor.list("datums", "FormDatum", AFTER_SUBMIT.datums);
	const datums = cursors.map((datumCursor, index) => {
		datumCursor.take("name", AFTER_SUBMIT.datumName, (one) => one).value;
		return {
			name: names[index] as FormLinkDatumName,
			xpath: textOf(stored[index]?.xpath),
			cursor: datumCursor,
		};
	});
	return { cursor, value, target, key, datums };
}

/**
 * The selections a link into a menu whose forms read the search carries by automatic matching,
 * each with the source datum that fills it, in the target's order; undefined where the target's
 * frame holds no query, where automatic matching leaves a selection empty, or where a selection
 * resolves to no menu's chosen case. Nova's emission writes manual carried values equal to these
 * as no carried values at all (`formLinkProjection.ts::projectManualSearchLink`).
 */
function automaticSearchSelections(
	planned: BlueprintDoc,
	projection: FormLinkProjectionContext,
	sourceModuleUuid: Uuid,
	formUuid: Uuid,
	target: FormLinkTarget,
):
	| readonly { readonly name: FormLinkDatumName; readonly sourceId: string }[]
	| undefined {
	const resolved = resolveFormLinkTarget(planned, formUuid, target);
	if (resolved === undefined || resolved.type !== "form") return undefined;
	const frame = targetFrameChildren(planned, projection, resolved);
	if (
		!frame.some(
			(child) => child.type === "datum" && child.datum.query !== undefined,
		)
	)
		return undefined;
	const automatic = matchFrameToSource(
		frame,
		entryFrameDatums(
			planned,
			projection,
			owningModuleOf(projection, formUuid) ?? sourceModuleUuid,
			formUuid,
		),
	);
	if (automatic.unmatched.length > 0 || automatic.matched.length === 0)
		return undefined;
	const rows = formLinkTargetDatumIds(planned, projection, resolved);
	const out: { name: FormLinkDatumName; sourceId: string }[] = [];
	for (const { id, sourceId } of automatic.matched) {
		const row = rows.find((one) => one.id === id || one.chainId === id);
		const name = row && formLinkSelectionName(row.refs);
		if (name === undefined) return undefined;
		out.push({ name, sourceId });
	}
	return out;
}

/** `link` carrying one value onto `name`, as the domain shape `guardedLinkDatums` reads. */
function carryingOnto(
	target: FormLinkTarget,
	names: readonly FormLinkDatumName[],
): Pick<FormLink, "target" | "datums"> {
	return {
		target,
		datums: names.map((name) => ({
			name,
			xpath: pendingPlaceholder("value"),
		})) as [FormLinkDatum, ...FormLinkDatum[]],
	};
}

/**
 * The carried values of a stored link that holds none, where Nova's emission writes them only as
 * their guards. A link into a menu whose forms read the search, whose carried values are the ones
 * automatic matching gives, is written with no carried values and with their held-case guards
 * (`formLinkProjection.ts::projectManualSearchLink`, `formLinkCarriedCaseGuards`). So where every
 * selection automatic matching fills (`automaticSearchSelections`) is guarded and the stored
 * `xpath` ends with exactly their guards in some order, the link carries those values in the
 * guards' order. Undefined where any of that fails: the link carries nothing, and a
 * guard-shaped conjunct is its condition's.
 */
function collapsedDatums(
	snapshot: BlueprintDoc,
	planned: BlueprintDoc,
	projection: FormLinkProjectionContext,
	reading: ReadAfterSubmit,
	link: StoredLink,
): readonly StoredDatum[] | undefined {
	if (link.datums.length > 0 || link.target.type === "module") return undefined;
	const { form, module } = reading;
	const selections = automaticSearchSelections(
		planned,
		projection,
		module.uuid,
		form.uuid,
		link.target,
	);
	if (selections === undefined) return undefined;
	const candidates = selections.map(({ name, sourceId }) => ({
		name,
		xpath: serializeWire(sessionDataRef(sourceId), {
			target: "hq-json",
			interpolation: "none",
		}).text,
	}));
	if (
		guardedLinkDatums(
			snapshot,
			form.uuid,
			carryingOnto(
				link.target,
				candidates.map((one) => one.name),
			),
		).length !== candidates.length
	)
		return undefined;
	const parsed = syntaxOf(textOf(link.value.xpath), undefined);
	if (!parsed.ok) return undefined;
	const parts = conjuncts(parsed.syntax);
	if (parts.length < candidates.length) return undefined;
	const left = [...candidates];
	const ordered: StoredDatum[] = [];
	for (const part of parts.slice(parts.length - candidates.length)) {
		const at = left.findIndex((one) => {
			const [guard] =
				expectedGuards(
					snapshot,
					form.uuid,
					carryingOnto(link.target, [one.name]),
					[one.xpath],
				) ?? [];
			return guard !== undefined && sameSyntax(part, guard);
		});
		const [one] = at < 0 ? [] : left.splice(at, 1);
		if (one === undefined) return undefined;
		ordered.push({ ...one, cursor: link.cursor, collapsed: true });
	}
	return ordered;
}

/** Whether the last stored link is the otherwise in its second shape: its `xpath` negates every
 *  other link's non-blank `xpath` in stored order, then holds exactly its own guards. */
function lastIsOtherwise(
	snapshot: BlueprintDoc,
	formUuid: Uuid,
	links: readonly StoredLink[],
): boolean {
	if (links.length < 2) return false;
	const last = links[links.length - 1] as StoredLink;
	const others = links
		.slice(0, -1)
		.map((one) => textOf(one.value.xpath))
		.filter((text) => text.trim() !== "");
	if (others.length === 0) return false;
	const parsed = syntaxOf(textOf(last.value.xpath), undefined);
	if (!parsed.ok) return false;
	const parts = conjuncts(parsed.syntax);
	const link = asLink(last);
	const guards = linkGuards(
		snapshot,
		formUuid,
		link,
		textOf(last.value.xpath),
		last.datums.map((one) => one.xpath),
	);
	const own = guards.guards === "written" ? guards.expected : 0;
	if (parts.length !== others.length + own) return false;
	return others.every((text, index) => {
		const other = syntaxOf(text, undefined);
		return (
			other.ok &&
			sameSyntax(parts[index] as FormSyntax, {
				kind: "call",
				name: "not",
				args: [other.syntax],
				from: 0,
				to: 0,
			})
		);
	});
}

/** A stored link as the domain shape `guardedLinkDatums` reads. */
function asLink(link: StoredLink): Pick<FormLink, "target" | "datums"> {
	return link.datums.length === 0
		? { target: link.target }
		: {
				target: link.target,
				datums: link.datums.map((one) => ({
					name: one.name,
					xpath: pendingPlaceholder("value"),
				})) as [FormLinkDatum, ...FormLinkDatum[]],
			};
}

/**
 * Each `form` workflow's links read into destinations and
 * an otherwise, each link's held-case guards taken off its stored condition,
 * and what is left registered for the expression stage with each carried
 * value. Every structure a link reads is in the drafts by now, and nothing
 * is bound.
 */
export function registerLinkExpressions(ctx: ReadContext, app: DraftApp): void {
	const forms = new Set(app.modules.flatMap((module) => module.forms));
	const unread = readingsOf(ctx).filter(
		(one) => one.fallbackUnread === true && forms.has(one.form),
	);
	const readings = readingsOf(ctx).filter(
		(one) => one.word === "form" && forms.has(one.form),
	);
	if (readings.length === 0 && unread.length === 0) return;
	const snapshot = provisionalDocument(ctx);
	for (const { form } of unread) dropUnreadFallback(snapshot, form);
	if (readings.length === 0) return;
	const inputs = readProjectionInputs(ctx);
	const plan = emissionPlan(snapshot);
	const projection = formLinkProjectionContext(plan.doc, {
		expressionDoc: snapshot,
		attachmentTarget: inputs.attachmentTarget,
		lookupNaming: inputs.lookupNaming,
	});
	const datumIds = (moduleUuid: Uuid, formUuid: Uuid) =>
		formLinkTargetDatumIds(plan.doc, projection, {
			type: "form",
			moduleUuid: owningModuleOf(projection, formUuid) ?? moduleUuid,
			formUuid,
		});
	for (const reading of readings) {
		const { form } = reading;
		const cls = form.docType;
		const values = Array.isArray(form.json.peek("form_links"))
			? (form.json.peek("form_links") as unknown[])
			: [];
		const cursors = form.json.list(
			"form_links",
			"FormLink",
			AFTER_SUBMIT.links[cls],
		);
		const stored: StoredLink[] = [];
		let whole = true;
		cursors.forEach((cursor, index) => {
			const value = (objectMembers(values) ?? [])[index] ?? NO_ENTRIES;
			let read: StoredLink | undefined;
			try {
				read = readLinkTarget(ctx, snapshot, datumIds, reading, cursor, value);
			} catch (error) {
				rethrowWorkStop(error);
				ctx.accounting.circumstance("unrecognized", form.place, {
					name: "schema:FormLink.datums",
				});
				read = undefined;
			}
			if (read === undefined) whole = false;
			else {
				let collapsed: readonly StoredDatum[] | undefined;
				try {
					collapsed = collapsedDatums(
						snapshot,
						plan.doc,
						projection,
						reading,
						read,
					);
				} catch (error) {
					rethrowWorkStop(error);
					// A frame the projection cannot walk is proposed nothing; the
					// one expansion of the settle reports what it cannot print.
					collapsed = undefined;
				}
				stored.push(
					collapsed === undefined ? read : { ...read, datums: collapsed },
				);
			}
		});
		reading.whole = whole;
		if (whole) {
			readOtherwiseAndLinks(ctx, snapshot, reading, stored);
			continue;
		}
		// A link that reads to nothing has its finding; the rest are read past.
		for (const link of stored) {
			link.cursor.derived("xpath", AFTER_SUBMIT.xpath);
			for (const datum of link.datums)
				if (datum.collapsed !== true)
					datum.cursor.derived("xpath", AFTER_SUBMIT.datumXpath);
		}
		if (form.json.used("post_form_workflow_fallback"))
			form.json.drop(
				"post_form_workflow_fallback",
				AFTER_SUBMIT.fallbackNone[cls],
			);
	}
}

/**
 * A fallback HQ's build never reads (`workflow.py::_get_fallback_frame` reads it only under the
 * `form` workflow beside a conditional link), dropped under its class: a word the menu offers,
 * a word it does not, or no word at all.
 */
function dropUnreadFallback(snapshot: BlueprintDoc, form: DraftForm): void {
	const cls = form.docType;
	const fallback = form.json.peek("post_form_workflow_fallback");
	if (
		typeof fallback !== "string" ||
		!Object.hasOwn(FALLBACK_WORDS, fallback)
	) {
		form.json.drop(
			"post_form_workflow_fallback",
			AFTER_SUBMIT.fallbackNone[cls],
		);
		return;
	}
	const destination = FALLBACK_WORDS[fallback as keyof typeof FALLBACK_WORDS];
	form.json.drop(
		"post_form_workflow_fallback",
		snapshot.forms[form.uuid] !== undefined &&
			otherwiseDestinationsOffered(snapshot, form.uuid).includes(destination)
			? AFTER_SUBMIT.fallbackUnconditional[cls]
			: AFTER_SUBMIT.fallbackOutside[cls],
	);
}

/** The otherwise, then the destinations, each registered. */
function readOtherwiseAndLinks(
	ctx: ReadContext,
	snapshot: BlueprintDoc,
	reading: ReadAfterSubmit,
	stored: readonly StoredLink[],
): void {
	const { form } = reading;
	const cls = form.docType;
	const json = form.json;
	const fallback = json.peek("post_form_workflow_fallback");
	const conditional = stored.some(
		(one) => textOf(one.value.xpath).trim() !== "",
	);
	let otherwise: FormOtherwise | undefined;
	let destinations = stored;
	let otherwiseLink: StoredLink | undefined;
	if (typeof fallback === "string" && Object.hasOwn(FALLBACK_WORDS, fallback)) {
		const destination = FALLBACK_WORDS[fallback as keyof typeof FALLBACK_WORDS];
		const offered = otherwiseDestinationsOffered(snapshot, form.uuid).includes(
			destination,
		);
		if (conditional && offered) {
			json.take(
				"post_form_workflow_fallback",
				destination === "module" || destination === "previous"
					? AFTER_SUBMIT.fallbackModuleOrPrevious[cls]
					: AFTER_SUBMIT.fallbackRootOrParent[cls],
				(value) => value,
			).value;
			otherwise = { kind: "destination", destination };
		} else if (conditional) {
			json.refuse(
				"post_form_workflow_fallback",
				AFTER_SUBMIT.fallbackNotOffered[cls],
			);
			reading.whole = false;
		} else
			json.drop(
				"post_form_workflow_fallback",
				offered
					? AFTER_SUBMIT.fallbackUnconditional[cls]
					: AFTER_SUBMIT.fallbackOutside[cls],
			);
	} else {
		if (json.used("post_form_workflow_fallback"))
			json.drop("post_form_workflow_fallback", AFTER_SUBMIT.fallbackNone[cls]);
		if (lastIsOtherwise(snapshot, form.uuid, stored)) {
			otherwiseLink = stored[stored.length - 1];
			destinations = stored.slice(0, -1);
		}
	}
	// Each link's id counts the links of its target in Nova's order, then the otherwise link.
	const counts = new Map<string, number>();
	const mint = (link: StoredLink): Uuid | undefined => {
		const target = JSON.stringify(link.key);
		const n = counts.get(target) ?? 0;
		counts.set(target, n + 1);
		return ctx.accounting.identity(
			ctx.identities.claim(
				externalKey.formLink(form.entryKey ?? form.xmlns, link.key, n),
				whereText(form.place),
			),
			form.place,
			"schema:FormLink.xpath",
		);
	};
	const ordered = [...destinations].reverse();
	const reads: ReadLink[] = [];
	for (const link of ordered) {
		const uuid = mint(link);
		if (uuid === undefined) {
			reading.whole = false;
			return;
		}
		reads.push(registerLink(ctx, snapshot, form, link, uuid, "destination"));
	}
	if (otherwiseLink !== undefined) {
		const uuid = mint(otherwiseLink);
		if (uuid === undefined) {
			reading.whole = false;
			return;
		}
		reads.push(
			registerLink(ctx, snapshot, form, otherwiseLink, uuid, "otherwise"),
		);
		const last = reads[reads.length - 1] as ReadLink;
		otherwise = {
			kind: "link",
			uuid,
			target: last.target,
			...(last.datums.length === 0
				? {}
				: {
						datums: last.datums.map((one) => ({
							name: one.name,
							xpath: pendingPlaceholder("value"),
						})) as [FormLinkDatum, ...FormLinkDatum[]],
					}),
		};
	}
	reading.links = reads;
	reading.otherwise = otherwise;
	const formLinks = reads
		.filter((one) => one.role === "destination")
		.map(
			(one): FormLink => ({
				uuid: one.uuid,
				target: one.target,
				...(one.datums.length === 0
					? {}
					: {
							datums: one.datums.map((datum) => ({
								name: datum.name,
								xpath: pendingPlaceholder("value"),
							})) as [FormLinkDatum, ...FormLinkDatum[]],
						}),
			}),
		);
	ctx.writeDraft(() => {
		Object.assign(form.form, {
			...(formLinks.length === 0 ? {} : { formLinks }),
			...(otherwise === undefined ? {} : { otherwise }),
		});
	});
	// Nova's link would carry the case, and every stage that plans the form
	// would plan it so: each such link is refused before any does. The rest
	// are read on, so their own findings stand beside it.
	const unhanded = unhandedLinks(provisionalDocument(ctx), form);
	if (unhanded.size === 0) return;
	placeUnhanded(ctx, form, unhanded);
	reading.links = reads.filter((one) => !unhanded.has(one.uuid));
	if (otherwise?.kind === "link" && unhanded.has(otherwise.uuid))
		reading.otherwise = undefined;
	ctx.writeDraft(() => {
		const draft = form.form as { formLinks?: FormLink[]; otherwise?: unknown };
		const kept = (draft.formLinks ?? []).filter(
			(one) => !unhanded.has(one.uuid),
		);
		if (kept.length === 0) delete draft.formLinks;
		else draft.formLinks = kept;
		if (otherwise?.kind === "link" && unhanded.has(otherwise.uuid))
			delete draft.otherwise;
	});
}

/**
 * Each unhanded link's finding, once per entry, at the form. The empty-target
 * refusal is recorded at the form's links too, where the lane's check of its
 * class judges them (`proof/checks/manifest_value_classes.py::
 * target_case_id_left_empty`); the three not-yet entries read the link's
 * target beside the link, which no class of a not-yet entry may, so the lane
 * judges them by their witness rows and no record stands there for them.
 */
function placeUnhanded(
	ctx: ReadContext,
	form: DraftForm,
	unhanded: ReadonlyMap<Uuid, Unhanded>,
): void {
	const kinds = new Set(unhanded.values());
	if (kinds.has("absent"))
		ctx.accounting.findingAt(
			AFTER_SUBMIT.datumsIncomplete[form.docType],
			form.place,
			linksPointer(form),
		);
	if (kinds.has("names-another"))
		ctx.accounting.finding(AFTER_SUBMIT.createNotHandedOn, form.place);
	if (kinds.has("never-created"))
		ctx.accounting.finding(AFTER_SUBMIT.subcaseNeverCreated, form.place);
	if (kinds.has("another-type"))
		ctx.accounting.finding(AFTER_SUBMIT.otherTypeOpened, form.place);
}

/** Where a form's links stand in the app's JSON, where a refusal of them is recorded. */
function linksPointer(form: DraftForm): string {
	return `${form.json.pointer}/form_links`;
}

/** Each read link's own cursor, by the link's uuid: a later stage that
 *  refuses a link records its refusal on the link's keys. */
const LINK_CURSORS = new WeakMap<ReadContext, Map<Uuid, JsonCursor>>();

/** The cursor of the stored link the reading gave `uuid`, if it read one. */
export function linkCursorOf(
	ctx: ReadContext,
	uuid: Uuid,
): JsonCursor | undefined {
	return LINK_CURSORS.get(ctx)?.get(uuid);
}

/** One link's guards taken off, its condition and carried values registered. */
function registerLink(
	ctx: ReadContext,
	snapshot: BlueprintDoc,
	form: DraftForm,
	link: StoredLink,
	uuid: Uuid,
	role: "destination" | "otherwise",
): ReadLink {
	ctx.facts.formLinkOwners.push({ pointer: link.cursor.pointer, uuid });
	let cursors = LINK_CURSORS.get(ctx);
	if (cursors === undefined) {
		cursors = new Map();
		LINK_CURSORS.set(ctx, cursors);
	}
	cursors.set(uuid, link.cursor);
	const xpath = textOf(link.value.xpath);
	const guards = linkGuards(
		snapshot,
		form.uuid,
		asLink(link),
		xpath,
		link.datums.map((one) => one.xpath),
	);
	let condition: number | undefined;
	const left =
		role === "otherwise"
			? ""
			: strippedText(xpath, guards.guards === "written" ? guards.expected : 0);
	if (left.trim() === "") link.cursor.derived("xpath", AFTER_SUBMIT.xpath);
	else
		condition = ctx.pending.register(
			{
				ref: {
					entity: "form",
					uuid: form.uuid,
					slot: "form_link_condition",
					member: { linkUuid: uuid },
				},
				text: left,
				mode: { target: "hq-json", interpolation: "none" },
				place: form.place,
				key: "schema:FormLink.xpath",
			},
			{ json: link.cursor, key: "xpath" },
		);
	if (guards.guards === "added")
		ctx.facts.sameStateRewrites.push({
			entry: AFTER_SUBMIT.xpath.entry,
			path: `${link.cursor.pointer}/xpath`,
			register: "link-held-case-guards-added",
		});
	const datums = link.datums.map((datum) => ({
		...datum,
		index: ctx.pending.register(
			{
				ref: {
					entity: "form",
					uuid: form.uuid,
					slot: "form_link_datum_xpath",
					member: { linkUuid: uuid, datum: datum.name },
				},
				text: datum.xpath,
				mode: { target: "hq-json", interpolation: "none" },
				place: form.place,
				key: "schema:FormDatum.xpath",
			},
			{ json: datum.cursor, key: "xpath" },
		),
	}));
	return {
		cursor: link.cursor,
		uuid,
		target: link.target,
		xpath,
		datums,
		...(condition === undefined ? {} : { condition }),
		role,
	};
}

// ── Pass 2 ──────────────────────────────────────────────────────────────

/** Each bound condition and carried value written into the document's links. */
function writeBound(ctx: ReadContext, reading: ReadAfterSubmit): boolean {
	const doc = ctx.doc;
	const links = reading.links;
	if (doc === undefined || links === undefined) return false;
	let bound = true;
	const value = (index: number): Expression | undefined => {
		const expression = ctx.pending.outcome(index).expression;
		if (expression === undefined) bound = false;
		return expression;
	};
	const conditions = new Map<Uuid, Expression>();
	const datums = new Map<Uuid, Expression[]>();
	for (const link of links) {
		if (link.condition !== undefined) {
			const condition = value(link.condition);
			if (condition !== undefined) conditions.set(link.uuid, condition);
		}
		datums.set(
			link.uuid,
			link.datums.map(
				(datum) => value(datum.index) ?? pendingPlaceholder("value"),
			),
		);
	}
	if (!bound) return false;
	ctx.doc = withCandidate(doc, (draft) => {
		const form = draft.forms[reading.form.uuid];
		if (form === undefined) return;
		for (const link of form.formLinks ?? []) {
			const condition = conditions.get(link.uuid);
			if (condition !== undefined)
				link.condition = condition as typeof link.condition;
			const values = datums.get(link.uuid) ?? [];
			for (const [index, datum] of (link.datums ?? []).entries())
				datum.xpath = (values[index] ?? datum.xpath) as typeof datum.xpath;
		}
		const otherwise = form.otherwise;
		if (otherwise?.kind === "link") {
			const values = datums.get(otherwise.uuid) ?? [];
			for (const [index, datum] of (otherwise.datums ?? []).entries())
				datum.xpath = (values[index] ?? datum.xpath) as typeof datum.xpath;
		}
	});
	return true;
}

/** The document's link a read link became: a destination, or the otherwise link. */
function documentLink(
	doc: BlueprintDoc,
	formUuid: Uuid,
	link: ReadLink,
): Pick<FormLink, "target" | "datums"> | undefined {
	const form = doc.forms[formUuid];
	return (
		form?.formLinks?.find((one) => one.uuid === link.uuid) ??
		(form?.otherwise?.kind === "link" && form.otherwise.uuid === link.uuid
			? form.otherwise
			: undefined)
	);
}

/** The guards of a read link, decided again over the document with its stored `xpath`:
 *  its target and carried selections are the ones `registerLinkExpressions` wrote, so this agrees
 *  with the mark it read over the provisional document. */
function guardsOf(
	doc: BlueprintDoc,
	formUuid: Uuid,
	link: ReadLink,
): ReturnType<typeof linkGuards> | undefined {
	const domain = documentLink(doc, formUuid, link);
	return domain === undefined
		? undefined
		: linkGuards(
				doc,
				formUuid,
				domain,
				link.xpath,
				link.datums.map((one) => one.xpath),
			);
}

/** The stored `xpath` of a link as Nova's emission writes it, the guards it adds included, as
 *  a list of conjuncts; undefined where a text does not parse. */
function adjustedConjuncts(
	doc: BlueprintDoc,
	formUuid: Uuid,
	link: ReadLink,
): FormSyntax[] | undefined {
	const parsed =
		link.xpath.trim() === "" ? undefined : syntaxOf(link.xpath, undefined);
	if (parsed !== undefined && !parsed.ok) return undefined;
	const parts = parsed === undefined ? [] : conjuncts(parsed.syntax);
	const domain = documentLink(doc, formUuid, link);
	if (domain === undefined) return undefined;
	const marked = guardsOf(doc, formUuid, link);
	if (marked?.guards !== "added") return parts;
	const guards = expectedGuards(
		doc,
		formUuid,
		domain,
		link.datums.map((one) => one.xpath),
	);
	return guards === undefined ? undefined : [...parts, ...guards];
}

/** Two conjunct lists the same, conjunct for conjunct. */
function sameConjuncts(
	a: readonly FormSyntax[],
	b: readonly FormSyntax[],
): boolean {
	return (
		a.length === b.length &&
		a.every((one, index) => sameSyntax(one, b[index] as FormSyntax))
	);
}

/** Pass 2, from `settleMenus`, before its one expansion: the workflow word judged and written
 *  where it is not the form's default, or the links' bound conditions and carried values
 *  written into the document. */
export function settleAfterSubmit(ctx: ReadContext, form: DraftForm): void {
	const reading = readingsOf(ctx).find((one) => one.form === form);
	const doc = ctx.doc;
	if (
		reading === undefined ||
		doc === undefined ||
		doc.forms[form.uuid] === undefined
	)
		return;
	if (reading.word === undefined) return;
	if (reading.word !== "form") {
		settleWord(ctx, reading, reading.word);
		return;
	}
	if (reading.whole !== true || reading.links === undefined) return;
	reading.bound = writeBound(ctx, reading);
	if (reading.bound && leavesTargetCaseEmpty(ctx, form)) {
		ctx.accounting.findingAt(
			AFTER_SUBMIT.datumsIncomplete[form.docType],
			form.place,
			linksPointer(form),
		);
		reading.bound = false;
		// No later reader takes a link Nova refused.
		const current = ctx.doc as BlueprintDoc;
		ctx.doc = withCandidate(current, (draft) => {
			const target = draft.forms[form.uuid];
			if (target === undefined) return;
			delete target.formLinks;
			delete target.otherwise;
		});
	}
}

/**
 * How HQ's link hands on a case Nova's link would carry: `names-another`
 * and `absent` for a create HQ's ordinary form gives no session value,
 * `never-created` for a several-case form's subcase. `another-type` is the
 * same frame as `names-another` where the link carries no create at all.
 */
type Unhanded = "names-another" | "absent" | "never-created" | "another-type";

/**
 * The links of an ordinary form that, in Nova, would carry a case the form
 * creates, or that read a subcase's session value, where HQ's link hands on
 * no created case, each with how HQ's frame reads in its place; empty where
 * no link does.
 *
 * Nova's link carries a case the form creates into a destination that
 * chooses one of its type, by automatic matching or by a carried value or
 * condition that reads its session value (`advancedEntryDatums.ts::
 * carriedCreates`). Which creates HQ's ordinary form gives a session value is
 * a fact of the form as HQ holds it, never of Nova's plan for it, which can
 * move a carried Save to Case create into a subcase: its active `open_case`
 * and its Case Management subcases outside a repeat (`hqNewCaseTypes`).
 *
 * - A carried create of a type HQ gives no session value (a Save to Case
 *   create, a registration's own case HQ holds in Save to Case) matches
 *   nothing, and HQ writes the destination's case as the session's value of
 *   its own name (`workflow.py::_get_datums_matched_to_source`,
 *   `WorkflowDatumMeta.to_stack_datum`): `names-another` where the form's
 *   session holds that value (Web Apps then stops at the destination's case
 *   list and Android opens the destination on it), `absent` where it does not
 *   (both stop once the form is sent): `proof/formplayer/
 *   test_form_link_unhanded_create.py`, `proof/android/
 *   test_form_link_unhanded_create.py`.
 * - In a form whose list chooses several cases, HQ's link reads the session
 *   value HQ gives a Case Management subcase, by automatic matching even where
 *   the reading holds no operation for it, while HQ's build writes no case
 *   under it (`xform.py::XForm._create_casexml`): `never-created` (Web Apps
 *   stops at the destination's case list; Android runs no such form). A
 *   carried value or condition that reads that value is placed as its
 *   expression is read (`expressions/findings.ts`, `severalCaseSubcaseDatums`).
 * - An automatic link that carries no create, in a form whose list chooses
 *   one case, whose destination's case matches nothing the form opens or
 *   creates, where the form's session holds a value of the destination's
 *   own name of another case type (`readsAnotherType`): HQ's frame reads that
 *   value as it does for `names-another`, so Web Apps stops at the
 *   destination's case list and Android opens the destination on that case
 *   (`another-type`, `proof/formplayer/test_form_link_unhanded_create.py`,
 *   `proof/android/test_form_link_unhanded_create.py`). Where the session
 *   holds no such value, the link is the empty-target entry's, which
 *   `settleAfterSubmit` places.
 */
function unhandedLinks(
	doc: BlueprintDoc,
	form: DraftForm,
): ReadonlyMap<Uuid, Unhanded> {
	const found = new Map<Uuid, Unhanded>();
	if (form.docType !== "Form") return found;
	const source = doc.forms[form.uuid];
	if (source === undefined) return found;
	const entries = formLinkEntries(source);
	if (entries.length === 0) return found;
	const moduleUuid = doc.moduleOrder.find((uuid) =>
		(doc.formOrder[uuid] ?? []).includes(form.uuid),
	);
	if (moduleUuid === undefined) return found;
	try {
		const several = caseSlotFacts(doc, form.uuid).severalCases;
		const moduleCaseType = doc.modules[moduleUuid]?.caseType;
		const valued = hqNewCaseTypes(form, moduleCaseType);
		// The own case's type is its menu's.
		const typeOf = (operation: CaseOperation) =>
			(operation.action === "own" ? moduleCaseType : operation.caseType) ?? "";
		const operations = new Map(
			(source.caseOperations ?? []).map((one) => [one.uuid, one]),
		);
		for (const entry of entries) {
			// The creates this one link carries.
			const alone = withCandidate(doc, (draft) => {
				const own = draft.forms[form.uuid];
				if (own === undefined) return;
				if (entry.role === "destination") {
					own.formLinks = [entry.link as FormLink];
					delete own.otherwise;
				} else delete own.formLinks;
			});
			const carried = [...carriedCreates(alone, form.uuid).keys()].flatMap(
				(uuid) => {
					const operation = operations.get(uuid);
					return operation === undefined ? [] : [operation];
				},
			);
			if (carried.length === 0) {
				// A several-case form holds no case operation for a subcase HQ's
				// build writes nothing of, yet HQ's automatic matching still fills
				// the destination's case of its type from its session value.
				if (
					several &&
					entry.link.datums === undefined &&
					fillsFromSubcase(alone, form.uuid, entry.link.uuid, valued)
				)
					found.set(entry.link.uuid, "never-created");
				else if (
					!several &&
					entry.link.datums === undefined &&
					readsAnotherType(
						alone,
						form.uuid,
						moduleUuid,
						entry.link.uuid,
						hqCreatedTypes(form, moduleCaseType),
					)
				)
					found.set(entry.link.uuid, "another-type");
				continue;
			}
			// HQ's link fills a destination's case of type T from the form's
			// own session values of T, as many as HQ's build gives.
			const wanted = new Map<string, number>();
			for (const one of carried)
				wanted.set(typeOf(one), (wanted.get(typeOf(one)) ?? 0) + 1);
			const short = new Set(
				[...wanted].flatMap(([type, count]) =>
					count > (valued.get(type) ?? 0) ? [type] : [],
				),
			);
			if (short.size > 0)
				found.set(
					entry.link.uuid,
					hqFrameReads(
						alone,
						form.uuid,
						moduleUuid,
						entry.link.uuid,
						carried.filter((one) => short.has(typeOf(one))),
					),
				);
			else if (several) found.set(entry.link.uuid, "never-created");
		}
	} catch (error) {
		rethrowWorkStop(error);
		// A form the projection cannot read is the expansion's to report.
		return new Map();
	}
	return found;
}

/**
 * Whether a destination's case Nova's projection of one automatic link
 * leaves unmatched is of a type HQ's entry gives a subcase session value
 * of, which HQ's matching then reads (`workflow.py::_find_best_match`).
 */
function fillsFromSubcase(
	alone: BlueprintDoc,
	formUuid: Uuid,
	linkUuid: Uuid,
	valued: ReadonlyMap<string, number>,
): boolean {
	const basic = formLinkProjectionContext(alone, { moduleKinds: "basic" });
	const link = projectAfterSubmit(alone, basic, formUuid)?.links.find(
		(one) => one.uuid === linkUuid,
	);
	return (
		link?.unmatched.some(
			(datum) =>
				datum.caseType !== undefined && (valued.get(datum.caseType) ?? 0) > 0,
		) === true
	);
}

/**
 * Whether one automatic link's destination chooses a case Nova's projection
 * leaves unmatched, every such case of a type the form creates nowhere, in
 * Nova's reading or as HQ holds the form (`hqCreated`, undefined where the
 * form's XForm is not read), and the form's own session holds a value under
 * each one's name, which HQ's frame then reads
 * (`workflow.py::_get_datums_matched_to_source` yields the unmatched datum,
 * `WorkflowDatumMeta.to_stack_datum` writes the session's value of its own
 * id). That value is of another case type, as a value of the destination's
 * type would have matched (`_find_best_match`). A link
 * whose frame opens with the first menu's shared case is that rule's
 * (`linksSharingFirstMenuCase`), as the commit gate decides it.
 */
function readsAnotherType(
	alone: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	linkUuid: Uuid,
	hqCreated: ReadonlySet<string> | undefined,
): boolean {
	if (hqCreated === undefined) return false;
	if (
		linksSharingFirstMenuCase(alone, formUuid).some(
			(one) => one.entry.link.uuid === linkUuid,
		)
	)
		return false;
	const source = alone.forms[formUuid];
	const moduleCaseType = alone.modules[moduleUuid]?.caseType;
	const created = new Set(
		(source?.caseOperations ?? []).flatMap((one) =>
			one.action === "create"
				? [one.caseType]
				: one.action === "own" && source?.type === "registration"
					? [moduleCaseType]
					: [],
		),
	);
	const basic = formLinkProjectionContext(alone, { moduleKinds: "basic" });
	const link = projectAfterSubmit(alone, basic, formUuid)?.links.find(
		(one) => one.uuid === linkUuid,
	);
	if (link === undefined || link.unmatched.length === 0) return false;
	const held = new Set(
		entryFrameDatums(alone, basic, moduleUuid, formUuid).map((one) => one.id),
	);
	return link.unmatched.every(
		(datum) =>
			held.has(datum.id) &&
			(datum.caseType === undefined ||
				(!created.has(datum.caseType) && !hqCreated.has(datum.caseType))),
	);
}

/**
 * Every case type an ordinary form creates as HQ holds it, wherever it
 * creates it: its `open_case` where it is active on a form that requires no
 * case, each Case Management subcase, in a repeat or not, and each Save to
 * Case block that holds a `create`, by its `vellum:case_type`. Undefined
 * where the form's XForm is not read.
 */
function hqCreatedTypes(
	form: DraftForm,
	moduleCaseType: string | undefined,
): ReadonlySet<string> | undefined {
	const xform = form.xform;
	if (xform === null || xform === undefined) return undefined;
	const types = new Set<string>();
	const add = (type: unknown) => {
		if (typeof type === "string" && type !== "") types.add(type);
	};
	const actions = form.json.peek("actions");
	if (isJsonObject(actions)) {
		const open = actions.open_case;
		if (
			(form.json.peek("requires") ?? "none") === "none" &&
			isJsonObject(open) &&
			isJsonObject(open.condition) &&
			(open.condition.type === "if" || open.condition.type === "always")
		)
			add(moduleCaseType);
		for (const subcase of objectMembers(actions.subcases) ?? [])
			add(subcase.case_type);
	}
	const local = (name: string) => name.slice(name.indexOf(":") + 1);
	const tags = (element: Element) => element.children.filter(isTag);
	for (const block of xform.saveToCaseBlocks) {
		const creates = tags(block.element).some(
			(child) =>
				local(child.name) === "case" &&
				tags(child).some((part) => local(part.name) === "create"),
		);
		if (!creates) continue;
		const scope = xform.parsed.scope(block.element);
		for (const [name, value] of Object.entries(block.element.attribs))
			if (
				local(name) === "case_type" &&
				attributeNamespace(name, scope) === VELLUM_NS
			)
				add(value);
	}
	return types;
}

/**
 * How many session values of each case type HQ's build gives an ordinary
 * form's new cases, read from the form as HQ holds it
 * (`entries.py::EntriesHelper.get_new_case_id_datums_meta`): its `open_case`
 * where it is active on a form that requires no case
 * (`forms.py::Form.active_actions`), and each Case Management subcase outside
 * a repeat. A Save to Case create is no action, and has none.
 */
function hqNewCaseTypes(
	form: DraftForm,
	moduleCaseType: string | undefined,
): ReadonlyMap<string, number> {
	const counts = new Map<string, number>();
	const add = (type: unknown) => {
		if (typeof type === "string" && type !== "")
			counts.set(type, (counts.get(type) ?? 0) + 1);
	};
	const actions = form.json.peek("actions");
	if (!isJsonObject(actions)) return counts;
	const requires = form.json.peek("requires") ?? "none";
	const open = actions.open_case;
	if (
		requires === "none" &&
		isJsonObject(open) &&
		isJsonObject(open.condition) &&
		(open.condition.type === "if" || open.condition.type === "always")
	)
		add(moduleCaseType);
	for (const subcase of objectMembers(actions.subcases) ?? [])
		if (!subcase.repeat_context) add(subcase.case_type);
	return counts;
}

/**
 * Whether HQ's frame for one link reads values the form's session holds:
 * the link projected over the form with the creates HQ gives no session
 * value taken out, as HQ's matching never meets them, every menu read as the
 * ordinary one HQ holds.
 */
function hqFrameReads(
	alone: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	linkUuid: Uuid,
	unvalued: readonly CaseOperation[],
): "names-another" | "absent" {
	const out = new Set(unvalued.map((one) => one.uuid));
	const hq = withCandidate(alone, (draft) => {
		const own = draft.forms[formUuid];
		if (own?.caseOperations !== undefined)
			own.caseOperations = own.caseOperations.filter(
				(one) => !out.has(one.uuid),
			);
	});
	const basic = formLinkProjectionContext(hq, { moduleKinds: "basic" });
	const held = new Set(
		entryFrameDatums(hq, basic, moduleUuid, formUuid).map((one) => one.id),
	);
	const link = projectAfterSubmit(hq, basic, formUuid)?.links.find(
		(one) => one.uuid === linkUuid,
	);
	return link?.unmatched.some((datum) => !held.has(datum.id)) === true
		? "absent"
		: "names-another";
}

/** Whether the gate's `FORM_LINK_DATUMS_INCOMPLETE` holds of the form's links over the
 *  document: a destination whose case the link's carried values, or automatic matching, leave
 *  empty. */
function leavesTargetCaseEmpty(ctx: ReadContext, form: DraftForm): boolean {
	const doc = ctx.doc;
	if (doc === undefined) return false;
	const moduleUuid = doc.moduleOrder.find((uuid) =>
		(doc.formOrder[uuid] ?? []).includes(form.uuid),
	);
	if (moduleUuid === undefined) return false;
	try {
		return runFormRules(doc, form.uuid, moduleUuid, entryPlanContext(doc)).some(
			(error) => error.code === "FORM_LINK_DATUMS_INCOMPLETE",
		);
	} catch (error) {
		rethrowWorkStop(error);
		// A form the rules cannot project is the expansion's to report.
		return false;
	}
}

/** Pass 2, over `settleMenus`' one expansion: the form's `post_form_workflow`,
 *  `post_form_workflow_fallback` and `form_links` as Nova's emission writes them, against the
 *  stored ones, after the guards Nova adds. `emitted` is the expansion's form. */
export function acceptAfterSubmit(
	ctx: ReadContext,
	form: DraftForm,
	emitted: Readonly<Record<string, unknown>> | undefined,
): void {
	const reading = readingsOf(ctx).find((one) => one.form === form);
	const doc = ctx.doc;
	if (
		reading?.word === undefined ||
		doc === undefined ||
		doc.forms[form.uuid] === undefined ||
		ctx.accounting.hasFindingAt(form.place)
	)
		return;
	if (reading.word !== "form") {
		// The word Nova writes for the destination read is the stored word.
		if (emitted?.post_form_workflow !== reading.word)
			ctx.accounting.circumstance("unrecognized", form.place, {
				name: `schema:${form.docType}.post_form_workflow`,
			});
		return;
	}
	if (reading.bound !== true) return;
	const own = doc.forms[form.uuid];
	const entries = [
		...(own?.formLinks ?? []),
		...(own?.otherwise?.kind === "link" ? [own.otherwise] : []),
	];
	if (!formLinkActionsBuildable(doc, form.uuid, entries)) {
		ctx.accounting.circumstance("unrecognized", form.place, {
			name: `schema:${form.docType}.form_links`,
		});
		return;
	}
	if (emitted === undefined) {
		ctx.accounting.circumstance("unrecognized", form.place, {
			name: `schema:${form.docType}.form_links`,
		});
		return;
	}
	compareLinks(ctx, doc, reading, emitted);
}

/** A word other than `form`: offered there, and stored only where it is not the default. */
function settleWord(
	ctx: ReadContext,
	reading: ReadAfterSubmit,
	word: Word,
): void {
	const doc = ctx.doc as BlueprintDoc;
	const { form } = reading;
	const destination = WORDS[word];
	const facts = postSubmitModuleFacts(doc, reading.module.uuid);
	// Each refusal is a class of the stored word, so it stands at the word too.
	const wordAt = `${form.json.pointer}/post_form_workflow`;
	if (!postSubmitDestinationsOffered(doc, form.uuid).includes(destination)) {
		ctx.accounting.findingAt(
			AFTER_SUBMIT.wordNotOffered[form.docType],
			form.place,
			wordAt,
			{
				name: WORKFLOW_LABELS.get(word) ?? word,
			},
		);
		return;
	}
	if (word === "previous_screen" && facts?.formsOnFirstMenu === true) {
		const claim = AFTER_SUBMIT.previousOnFirstMenu[form.docType];
		ctx.accounting.claimEntryClass(
			{ json: form.json, key: "post_form_workflow" },
			claim.entry,
			`schema:${form.docType}.post_form_workflow`,
			form.place,
		);
	}
	if (destination === defaultPostSubmitOf(doc, form.uuid)) return;
	ctx.doc = withCandidate(doc, (draft) => {
		const target = draft.forms[form.uuid];
		if (target !== undefined) target.postSubmit = destination;
	});
}

/**
 * Each form's return as its stored workflow word names it, by the form's uuid, for a form read
 * under a word other than `form`: what a check that runs before `settleAfterSubmit` writes the
 * returns into the document reads of where a form goes.
 */
export function storedReturns(
	ctx: ReadContext,
): ReadonlyMap<Uuid, PostSubmitDestination> {
	const returns = new Map<Uuid, PostSubmitDestination>();
	for (const { form, word } of readingsOf(ctx))
		if (word !== undefined && word !== "form")
			returns.set(form.uuid, WORDS[word]);
	return returns;
}

/** The stored links against the expansion's, in stored order. */
function compareLinks(
	ctx: ReadContext,
	doc: BlueprintDoc,
	reading: ReadAfterSubmit,
	emitted: Readonly<Record<string, unknown>>,
): void {
	const { form } = reading;
	const links = reading.links as readonly ReadLink[];
	const differs = (name: string) =>
		ctx.accounting.circumstance("unrecognized", form.place, { name });
	if (emitted.post_form_workflow !== "form") {
		differs(`schema:${form.docType}.post_form_workflow`);
		return;
	}
	const storedFallback = form.json.peek("post_form_workflow_fallback");
	const ourFallback = emitted.post_form_workflow_fallback ?? null;
	if (
		reading.otherwise?.kind === "destination"
			? storedFallback !== ourFallback
			: ourFallback !== null
	) {
		differs(`schema:${form.docType}.post_form_workflow_fallback`);
		return;
	}
	const ours = Array.isArray(emitted.form_links)
		? emitted.form_links.filter(isJsonObject)
		: [];
	// Stored order is Nova's emitted order: destinations reversed, then the otherwise link.
	const destinations = links
		.filter((one) => one.role === "destination")
		.reverse();
	const otherwise = links.find((one) => one.role === "otherwise");
	const order = [
		...destinations,
		...(otherwise === undefined ? [] : [otherwise]),
	];
	if (ours.length !== order.length) {
		differs(`schema:${form.docType}.form_links`);
		return;
	}
	const adjusted = new Map<ReadLink, FormSyntax[]>();
	for (const link of order) {
		const parts = adjustedConjuncts(doc, form.uuid, link);
		if (parts === undefined) {
			differs("schema:FormLink.xpath");
			return;
		}
		adjusted.set(link, parts);
	}
	for (const [index, link] of order.entries()) {
		const our = ours[index] as JsonObject;
		const stored = link.cursor;
		for (const key of [
			"form_id",
			"form_module_id",
			"module_unique_id",
		] as const) {
			const a = stored.peek(key);
			const b = our[key];
			const blank = (value: unknown) =>
				value === null || value === undefined || value === "";
			if (!(a === b || (blank(a) && blank(b)))) {
				differs(`schema:FormLink.${key}`);
				return;
			}
		}
		let expected = adjusted.get(link) as FormSyntax[];
		if (link.role === "otherwise") {
			// The otherwise link negates every destination's adjusted condition, then its own guards.
			const count = guardsOf(doc, form.uuid, link)?.expected ?? 0;
			const ownGuards =
				count === 0 ? [] : expected.slice(expected.length - count);
			const negations = destinations
				.map((one) => conjunction(adjusted.get(one) as FormSyntax[]))
				.filter((one): one is FormSyntax => one !== undefined)
				.map(
					(one): FormSyntax => ({
						kind: "call",
						name: "not",
						args: [one],
						from: 0,
						to: 0,
					}),
				);
			expected = [...negations, ...ownGuards];
		}
		const ourText = typeof our.xpath === "string" ? our.xpath : "";
		const ourParsed =
			ourText.trim() === "" ? undefined : syntaxOf(ourText, undefined);
		if (ourParsed !== undefined && !ourParsed.ok) {
			differs("schema:FormLink.xpath");
			return;
		}
		if (
			!sameConjuncts(
				expected,
				ourParsed === undefined ? [] : conjuncts(ourParsed.syntax),
			)
		) {
			differs("schema:FormLink.xpath");
			return;
		}
		const ourDatums = Array.isArray(our.datums)
			? our.datums.filter(isJsonObject)
			: [];
		// Carried values read from their guards are written as none.
		const written = link.datums.filter((one) => one.collapsed !== true);
		if (ourDatums.length !== written.length) {
			differs("schema:FormLink.datums");
			return;
		}
		for (const [at, datum] of written.entries()) {
			const theirs = ourDatums[at] as JsonObject;
			const storedName = textOf(
				(Array.isArray(stored.peek("datums"))
					? (stored.peek("datums") as unknown[])
					: []
				).filter(isJsonObject)[at]?.name,
			);
			if (theirs.name !== storedName) {
				differs("schema:FormDatum.name");
				return;
			}
			const a = syntaxOf(datum.xpath, undefined);
			const b = syntaxOf(textOf(theirs.xpath), undefined);
			if (!a.ok || !b.ok || !sameSyntax(a.syntax, b.syntax)) {
				differs("schema:FormDatum.xpath");
				return;
			}
		}
	}
}

/** A document's emission plan and the link projection over it, made once a document and shared
 *  by every form a print of it reads. */
interface LinkPrinting {
	readonly plan: ReturnType<typeof emissionPlan>;
	readonly projection: FormLinkProjectionContext;
}

function linkPrinting(doc: BlueprintDoc): LinkPrinting {
	const plan = emissionPlan(doc);
	return {
		plan,
		projection: formLinkProjectionContext(plan.doc, { expressionDoc: doc }),
	};
}

/** A form's links as Nova's emission projects them: each link's target, `xpath` and carried
 *  values, printed as `expander.ts::toHqFormLink` prints them, and the fallback (`whole`), with
 *  each link's printed `xpath` by its identity. */
function printedLinks(
	printing: LinkPrinting,
	formUuid: Uuid,
): {
	readonly whole: string;
	readonly xpathOf: ReadonlyMap<Uuid, string>;
} {
	const projected = projectAfterSubmit(
		printing.plan.doc,
		printing.projection,
		formUuid,
	);
	const print = (wire: Parameters<typeof serializeWire>[0] | undefined) =>
		wire === undefined
			? ""
			: serializeWire(wire, { target: "hq-json", interpolation: "none" }).text;
	const links = (projected?.links ?? []).map((link) => ({
		uuid: link.uuid,
		target: link.target,
		xpath: print(link.xpath),
		datums: link.datums.map((datum) => [datum.name, print(datum.xpath)]),
	}));
	return {
		whole: JSON.stringify({
			links: links.map(({ target, xpath, datums }) => ({
				target,
				xpath,
				datums,
			})),
			fallback:
				projected?.fallback.kind === "built-in"
					? [projected.fallback.destination, print(projected.fallback.xpath)]
					: null,
		}),
		xpathOf: new Map(links.map((link) => [link.uuid, link.xpath])),
	};
}

/** One link that may carry by hand the values automatic matching gives it, in place of its
 *  condition's last clauses: what it would carry, in the target's order, and the clauses
 *  before them. */
interface CarryProposal {
	readonly formUuid: Uuid;
	readonly linkUuid: Uuid;
	readonly carried: readonly FormLinkDatum[];
	readonly rest: readonly Expression[];
}

/** The proposal of the link `link` of `formUuid`, against the document `printing` was made of;
 *  undefined where the link carries nothing automatic matching fills. */
function carryProposal(
	doc: BlueprintDoc,
	printing: LinkPrinting,
	formUuid: Uuid,
	link: FormLink,
): CarryProposal | undefined {
	const condition = link.condition;
	if (condition === undefined) return undefined;
	const moduleUuid = doc.moduleOrder.find((uuid) =>
		(doc.formOrder[uuid] ?? []).includes(formUuid),
	);
	if (moduleUuid === undefined) return undefined;
	const { plan, projection } = printing;
	const selections = automaticSearchSelections(
		plan.doc,
		projection,
		moduleUuid,
		formUuid,
		link.target,
	);
	if (selections === undefined) return undefined;
	const clauses = condition.kind === "and" ? condition.clauses : [condition];
	if (clauses.length < selections.length) return undefined;
	const sourceRows = entryDatumIds(
		plan.doc,
		projection,
		owningModuleOf(projection, formUuid) ?? moduleUuid,
		formUuid,
	);
	const carried: FormLinkDatum[] = [];
	for (const { name, sourceId } of selections) {
		const supplier = sourceRows.find((row) => row.id === sourceId)?.refs[0];
		if (supplier === undefined) return undefined;
		carried.push({
			name,
			xpath: {
				kind: "term",
				term: { kind: "session-datum", datum: supplier },
			},
		});
	}
	return {
		formUuid,
		linkUuid: link.uuid,
		carried,
		rest: clauses.slice(0, clauses.length - selections.length),
	};
}

/** `doc` with each proposal's link carrying its values, in the order `orderOf` gives, in place
 *  of its condition's last clauses. */
function withCarried(
	doc: BlueprintDoc,
	proposals: readonly CarryProposal[],
	orderOf: (proposal: CarryProposal) => readonly FormLinkDatum[],
): BlueprintDoc {
	return withCandidate(doc, (draft) => {
		for (const proposal of proposals) {
			const one = draft.forms[proposal.formUuid]?.formLinks?.find(
				(link) => link.uuid === proposal.linkUuid,
			);
			if (one === undefined) continue;
			const rest = proposal.rest;
			if (rest.length === 0) delete one.condition;
			else
				one.condition = (
					rest.length === 1
						? rest[0]
						: { kind: "and", clauses: rest as [Expression, ...Expression[]] }
				) as typeof one.condition;
			one.datums = [...orderOf(proposal)] as typeof one.datums;
		}
	});
}

/** The carried values of `proposal` in the order its condition names their guards: each of the
 *  condition's last clauses as printed (`before`) matched to the one guard of the print carrying
 *  them in the target's order (`carrying`) that is the same tree, each guard used once; undefined
 *  where a clause matches none. */
function guardOrder(
	proposal: CarryProposal,
	before: string | undefined,
	carrying: string | undefined,
): readonly FormLinkDatum[] | undefined {
	if (before === undefined || carrying === undefined) return undefined;
	const n = proposal.carried.length;
	const a = syntaxOf(before, undefined);
	const b = syntaxOf(carrying, undefined);
	if (!a.ok || !b.ok) return undefined;
	const clauses = conjuncts(a.syntax);
	const guards = conjuncts(b.syntax);
	if (clauses.length < n || guards.length < n) return undefined;
	const left = guards.slice(guards.length - n).map((guard, at) => ({
		guard,
		datum: proposal.carried[at] as FormLinkDatum,
	}));
	const ordered: FormLinkDatum[] = [];
	for (const clause of clauses.slice(clauses.length - n)) {
		const at = left.findIndex(({ guard }) => sameSyntax(clause, guard));
		const [one] = at < 0 ? [] : left.splice(at, 1);
		if (one === undefined) return undefined;
		ordered.push(one.datum);
	}
	return ordered;
}

/** `run`'s answer, or undefined where Nova's emission cannot project the document it reads:
 *  such a document prints no links to compare. */
function projecting<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		rethrowWorkStop(error);
		return undefined;
	}
}

/**
 * The reader's canonical choice `search-link-guards-are-carried-values`: a link into a menu
 * whose forms read the search that carries no value, and whose condition ends with the held-case
 * guards of the values automatic matching would carry, prints the same `form_links` as the link
 * that carries those values by hand, which Nova writes as no carried values and their guards
 * (`collapsedDatums`). The reader returns the link that carries them. A condition's last clauses
 * are taken for the guards only where Nova's emission of the two links is one.
 *
 * The row derives and never searches. Every link's proposal is made against the document as
 * given; the document carrying every proposal's values in the target's order is printed once,
 * and each link's order is read off that print, each trailing clause of its condition matched
 * to the one guard that is the same tree (as `collapsedDatums` reads a stored link); the
 * document carrying every link's values in that order is then printed once, and each form whose
 * links print as they did keeps its links' rewrite. A form's links read one another's targets
 * only, so where a form does not, the others are printed once more without it, and the row
 * applies only where they all still print as they did. At most four prints of the document,
 * whatever the number of links or of the values each carries.
 */
export function searchLinkGuardsAreCarriedValues(
	doc: BlueprintDoc,
): BlueprintDoc {
	const given = projecting(() => linkPrinting(doc));
	if (given === undefined) return doc;
	const proposals: CarryProposal[] = [];
	for (const formUuid of Object.keys(doc.forms) as Uuid[])
		for (const link of doc.forms[formUuid]?.formLinks ?? []) {
			if (link.datums !== undefined || link.condition === undefined) continue;
			const proposal = projecting(() =>
				carryProposal(doc, given, formUuid, link),
			);
			if (proposal !== undefined) proposals.push(proposal);
		}
	if (proposals.length === 0) return doc;
	const forms = [...new Set(proposals.map((one) => one.formUuid))];
	const before = new Map(
		forms.flatMap((formUuid) => {
			const printed = projecting(() => printedLinks(given, formUuid));
			return printed === undefined ? [] : [[formUuid, printed] as const];
		}),
	);
	const printedFor = (candidate: BlueprintDoc, only: readonly Uuid[]) => {
		const printing = projecting(() => linkPrinting(candidate));
		return new Map(
			only.flatMap((formUuid) => {
				const printed =
					printing === undefined
						? undefined
						: projecting(() => printedLinks(printing, formUuid));
				return printed === undefined ? [] : [[formUuid, printed] as const];
			}),
		);
	};
	const proposed = proposals.filter((one) => before.has(one.formUuid));
	const inTargetOrder = withCarried(doc, proposed, (one) => one.carried);
	const carrying = printedFor(inTargetOrder, forms);
	const ordered = proposed.flatMap((proposal) => {
		const order = guardOrder(
			proposal,
			before.get(proposal.formUuid)?.xpathOf.get(proposal.linkUuid),
			carrying.get(proposal.formUuid)?.xpathOf.get(proposal.linkUuid),
		);
		return order === undefined ? [] : [{ proposal, order }];
	});
	const settle = (
		kept: readonly {
			proposal: CarryProposal;
			order: readonly FormLinkDatum[];
		}[],
	): { readonly doc: BlueprintDoc; readonly same: readonly Uuid[] } => {
		const orderOf = new Map(kept.map((one) => [one.proposal, one.order]));
		const candidate = withCarried(
			doc,
			kept.map((one) => one.proposal),
			(proposal) => orderOf.get(proposal) ?? proposal.carried,
		);
		const touched = [...new Set(kept.map((one) => one.proposal.formUuid))];
		const after = printedFor(candidate, touched);
		return {
			doc: candidate,
			same: touched.filter(
				(formUuid) =>
					after.get(formUuid)?.whole === before.get(formUuid)?.whole,
			),
		};
	};
	if (ordered.length === 0) return doc;
	const first = settle(ordered);
	const touched = new Set(ordered.map((one) => one.proposal.formUuid));
	if (first.same.length === touched.size) return first.doc;
	const same = new Set(first.same);
	const kept = ordered.filter((one) => same.has(one.proposal.formUuid));
	if (kept.length === 0) return doc;
	const second = settle(kept);
	return second.same.length === same.size ? second.doc : doc;
}

/**
 * The reader's canonical choice `default-post-submit-is-absent`: a form with
 * no destinations whose stored after-submit is its own default stores none.
 * Both print one workflow word; the reader returns this one.
 */
export function defaultPostSubmitAbsent(doc: BlueprintDoc): BlueprintDoc {
	const forms = { ...doc.forms };
	let changed = false;
	for (const [uuid, form] of Object.entries(doc.forms)) {
		if (form.formLinks !== undefined || form.postSubmit === undefined) continue;
		if (form.postSubmit !== defaultPostSubmitOf(doc, uuid as Uuid)) continue;
		const { postSubmit: _, ...rest } = form;
		forms[uuid] = rest;
		changed = true;
	}
	return changed ? { ...doc, forms } : doc;
}
