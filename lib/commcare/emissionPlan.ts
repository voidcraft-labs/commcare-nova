/**
 * The ONE derived module sequence both emitters walk.
 *
 * Nova's document keeps a case list registration form (the form a module's
 * `caseListRegistrationForm` names) inside the module whose Search it serves. The
 * CommCare wire cannot: a module's forms are its menu, and the form must be
 * reachable only through the Register action on Results. HQ's shape for
 * that is `case_list_form` on the host plus a hidden module that owns the
 * form (`module_filter: "false()"`, `<menu relevant="false()">`), so the
 * boundary lowers each registration form into a synthetic module. The plan
 * keeps each imported position and appends new synthetic modules in host
 * order. The synthetic module carries
 * the host's case type and nothing else: no case list, no Search, no menu
 * media, one form.
 *
 * `expandDoc` and `compileCcz` both call `emissionPlan(doc)` on the
 * authored document and walk `plan.doc`, so `m{N}` indexes, HQ unique ids,
 * and the compiler's lockstep over `hqJson.modules` agree by construction.
 * The synthetic module's uuid is a v5 derivation of the form's uuid, so the
 * plan is deterministic and the HQ-JSON oracle can name it.
 */

import { v5 as uuidv5 } from "uuid";
import {
	afterEmptySearchRegistrationFormOf,
	asUuid,
	type BlueprintDoc,
	type Form,
	type Module,
	makeTranslationUnitId,
	moduleFormsReadSearch,
	type TranslationUnitId,
	type Uuid,
	workerModuleOrder,
} from "@/lib/domain";
import {
	entryDatumSupplies,
	loadedSearchModules,
} from "@/lib/domain/entryDatumSupplies";
import { physicalMenuOrder } from "@/lib/domain/moduleHierarchy";
import { isDeeplySettled, isSettled } from "@/lib/domain/settled";
import {
	type InlineSearchInstance,
	inlineSearchInstance,
} from "./suite/case-search/types";
import { chargeWork, metering } from "./workMeter";

/** Namespace for synthetic module uuids; changing it re-ids every export. */
const SYNTHETIC_MODULE_NAMESPACE = "6f1a9d0e-4b8c-4f0a-9c2d-3e5b7a1c8d2f";

export interface SyntheticModule {
	/** The derived uuid the wire doc lists in `moduleOrder`. */
	readonly moduleUuid: Uuid;
	/** The authored module whose Results offers the form. */
	readonly hostModuleUuid: Uuid;
	/** The case list registration form the synthetic module owns. */
	readonly formUuid: Uuid;
	readonly caseType: string;
}

export interface EmissionPlan {
	/** The document the emitters walk, including one synthetic module
	 * for each folded case list registration form. */
	readonly doc: BlueprintDoc;
	/** Synthetic modules keyed by their derived uuid. */
	readonly synthetic: ReadonlyMap<Uuid, SyntheticModule>;
	/** The host module's case list registration form, keyed by host uuid. */
	readonly caseListRegistrationOf: ReadonlyMap<Uuid, SyntheticModule>;
}

export function syntheticModuleUuid(formUuid: Uuid): Uuid {
	return asUuid(uuidv5(formUuid, SYNTHETIC_MODULE_NAMESPACE));
}

function syntheticModule(
	host: Module,
	form: Form,
	moduleUuid: Uuid,
	caseType: string,
): Module {
	return {
		uuid: moduleUuid,
		id: `${host.id}_${form.id}`,
		name: form.name,
		caseType,
	};
}

/**
 * Whether a module can host its case list registration form on the wire: its
 * forms read the search and it has a case type. Elsewhere the slot is a
 * validator finding, and a total emitter still needs a shape for it, so the
 * form stays a menu form of its module.
 */
export function hostLowersCaseListRegistration(
	host: Module | undefined,
): host is Module & { caseType: string } {
	return (
		host !== undefined &&
		moduleFormsReadSearch(host) &&
		host.caseType !== undefined &&
		host.caseType !== ""
	);
}

/**
 * The plan of each settled document (`lib/domain/settled.ts`): a whole-document
 * pass asks for it once per form, and every projection keyed by the plan's
 * document (`planGeneratedNodes`, `planFormCaseWire`) answers from one plan
 * only while the plan's document is the same object.
 */
const plans = new WeakMap<BlueprintDoc, EmissionPlan>();

/** Whether no write can reach the parts of `doc` a plan is made from. */
function planInputsSettled(doc: BlueprintDoc): boolean {
	return (
		isSettled(doc) &&
		isDeeplySettled(doc.modules) &&
		isDeeplySettled(doc.moduleOrder) &&
		isSettled(doc.appSettings) &&
		isDeeplySettled(doc.appSettings.retainedMenuOrder) &&
		isDeeplySettled(doc.formOrder) &&
		isDeeplySettled(doc.forms)
	);
}

export function emissionPlan(doc: BlueprintDoc): EmissionPlan {
	const known = plans.get(doc);
	if (known !== undefined) return known;
	// The work meter's `print` door (`workMeter.ts`): a plan reads every menu, form and field of
	// the document, one unit each, in a metered reading only.
	if (metering())
		chargeWork(
			"print",
			1 +
				doc.moduleOrder.length +
				Object.keys(doc.forms).length +
				Object.keys(doc.fields).length,
		);
	const plan = derivePlan(doc);
	if (!planInputsSettled(doc)) return plan;
	/* A remembered plan is shared by every caller, so nothing of it may
	 * change: the parts it made are frozen (the rest are `doc`'s, settled). */
	if (plan.doc !== doc) {
		for (const mod of Object.values(plan.doc.modules)) Object.freeze(mod);
		for (const order of Object.values(plan.doc.formOrder)) Object.freeze(order);
		Object.freeze(plan.doc.modules);
		Object.freeze(plan.doc.formOrder);
		Object.freeze(plan.doc.moduleOrder);
		if (plan.doc.appSettings !== doc.appSettings) {
			Object.freeze(plan.doc.appSettings.retainedMenuOrder);
			Object.freeze(plan.doc.appSettings);
		}
		Object.freeze(plan.doc);
	}
	plans.set(doc, plan);
	return plan;
}

function derivePlan(doc: BlueprintDoc): EmissionPlan {
	const synthetic = new Map<Uuid, SyntheticModule>();
	const caseListRegistrationOf = new Map<Uuid, SyntheticModule>();
	const modules: Record<string, Module> = { ...doc.modules };
	const formOrder: Record<string, Uuid[]> = {};
	const appended: Uuid[] = [];

	for (const hostUuid of workerModuleOrder(doc)) {
		const host = doc.modules[hostUuid];
		const registration = afterEmptySearchRegistrationFormOf(doc, hostUuid);
		const menuForms: Uuid[] = [];
		for (const formUuid of doc.formOrder[hostUuid] ?? []) {
			const form = doc.forms[formUuid];
			if (form === undefined) continue;
			if (formUuid === registration && hostLowersCaseListRegistration(host)) {
				const moduleUuid = syntheticModuleUuid(formUuid);
				const entry: SyntheticModule = {
					moduleUuid,
					hostModuleUuid: hostUuid,
					formUuid,
					caseType: host.caseType,
				};
				synthetic.set(moduleUuid, entry);
				caseListRegistrationOf.set(hostUuid, entry);
				modules[moduleUuid] = syntheticModule(
					host,
					form,
					moduleUuid,
					host.caseType,
				);
				formOrder[moduleUuid] = [formUuid];
				appended.push(moduleUuid);
				continue;
			}
			menuForms.push(formUuid);
		}
		formOrder[hostUuid] = menuForms;
	}
	if (appended.length === 0) {
		return { doc, synthetic, caseListRegistrationOf };
	}
	const foldedModules = new Map(
		[...synthetic.values()].map(({ formUuid, moduleUuid }) => [
			formUuid,
			moduleUuid,
		]),
	);
	return {
		doc: {
			...doc,
			modules,
			moduleOrder: [...doc.moduleOrder, ...appended],
			...(doc.appSettings.retainedMenuOrder && {
				appSettings: {
					...doc.appSettings,
					retainedMenuOrder: physicalMenuOrder(doc).flatMap((uuid) => {
						const emitted = Object.hasOwn(doc.modules, uuid)
							? uuid
							: foldedModules.get(uuid);
						return emitted === undefined ? [] : [emitted];
					}),
				},
			}),
			formOrder,
		},
		synthetic,
		caseListRegistrationOf,
	};
}

/**
 * The Register action's label unit: the label the host's
 * `caseListRegistrationForm` holds when it has one, else the form's name.
 */
export function caseListFormLabelUnit(
	doc: BlueprintDoc,
	hostModuleUuid: Uuid,
	formUuid: Uuid,
): TranslationUnitId {
	return doc.modules[hostModuleUuid]?.caseListRegistrationForm?.label !==
		undefined
		? makeTranslationUnitId(
				"module",
				hostModuleUuid,
				"case-list-registration-label",
			)
		: makeTranslationUnitId("form", formUuid, "name");
}

/**
 * The case list menu entry's label unit: the entry's own label when it has
 * one, else the module's name with its translations.
 */
export function caseListMenuItemLabelUnit(
	mod: Pick<Module, "uuid" | "caseListMenuItem">,
): TranslationUnitId {
	return mod.caseListMenuItem?.label !== undefined
		? makeTranslationUnitId("module", mod.uuid, "case-list-menu-item-label")
		: makeTranslationUnitId("module", mod.uuid, "name");
}

/**
 * The `#search/` vocabulary of a case list registration form: the host module's prompt
 * names, read from the inline search's search-input instance.
 */
export function searchAnswersOf(
	doc: BlueprintDoc,
	hostModuleUuid: Uuid,
	formUuid?: Uuid,
) {
	const suppliers =
		formUuid === undefined
			? [hostModuleUuid]
			: loadedSearchModules(
					entryDatumSupplies(doc, {
						kind: "form",
						module: hostModuleUuid,
						form: formUuid,
					}),
				);
	const instances = new Map<Uuid, InlineSearchInstance>();
	const names = new Map<Uuid, string>();
	const answers = new Map<Uuid, `search-input:${string}`>();
	for (const uuid of suppliers) {
		const mod = doc.modules[uuid];
		const instance = inlineSearchInstance(mod.searchResultsName);
		instances.set(uuid, instance);
		for (const input of mod.caseListConfig?.searchInputs ?? []) {
			names.set(input.uuid, input.name);
			answers.set(input.uuid, `search-input:${instance}`);
		}
	}
	const last = suppliers.at(-1);
	const resultsInstanceId = inlineSearchInstance(
		last === undefined ? undefined : doc.modules[last].searchResultsName,
	);
	return {
		instanceId: `search-input:${resultsInstanceId}` as const,
		names,
		answers,
		instances,
		resultsInstanceId,
	};
}
