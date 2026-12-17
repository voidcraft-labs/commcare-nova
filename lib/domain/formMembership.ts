// lib/domain/formMembership.ts
//
// Which menus list a form, read once per settled `formOrder`.
//
// The validator, the emitter, the reader and acceptance ask which module
// holds a form once per form, field or carrier, so a lookup that scanned
// `formOrder` each time would make a whole-document pass quadratic in forms.
// The answer is a projection of `formOrder` alone, so it is a part answer of
// `formOrder` (`answers.ts`): derived once for a settled record and shared by
// every document that holds it. A draft, or a record still open to a write in
// place, keeps no answer, and reducers ask these lookups of an Immer draft
// once per mutation of a long batch: there each lookup scans the record for
// the one form it is asked about, stopping at its first match, instead of
// building every form's listings for one read. Which path a record takes is
// the table's own test (`settled.ts::isDeeplySettled`), so the two never
// disagree about a record.
//
// Each lookup keeps its own first-match rule exactly: the first module in
// `formOrder`'s entry order, in sorted key order, or in `moduleOrder`.

import { partAnswer } from "./answers";
import { isDeeplySettled } from "./settled";

type FormOrder = Readonly<Record<string, readonly string[]>>;

/** Each form's listing menus, in `formOrder`'s entry order, each menu once. */
const listingsOf = partAnswer("form listings", (formOrder: FormOrder) => {
	const listings = new Map<string, string[]>();
	for (const [moduleUuid, forms] of Object.entries(formOrder))
		for (const form of forms) {
			const modules = listings.get(form);
			if (modules === undefined) listings.set(form, [moduleUuid]);
			else if (modules[modules.length - 1] !== moduleUuid)
				modules.push(moduleUuid);
		}
	return listings;
});

const NONE: readonly string[] = [];

/**
 * Every module whose `formOrder` lists `formUuid`, in `formOrder`'s entry
 * order, each once.
 */
export function modulesListingForm(
	formOrder: FormOrder,
	formUuid: string,
): readonly string[] {
	if (isDeeplySettled(formOrder))
		return listingsOf(formOrder).get(formUuid) ?? NONE;
	const modules: string[] = [];
	for (const [moduleUuid, forms] of Object.entries(formOrder))
		if (forms.includes(formUuid)) modules.push(moduleUuid);
	return modules;
}

/** The first module in `formOrder`'s entry order that lists `formUuid`. */
export function firstModuleListingForm(
	formOrder: FormOrder,
	formUuid: string,
): string | undefined {
	if (isDeeplySettled(formOrder))
		return listingsOf(formOrder).get(formUuid)?.[0];
	for (const [moduleUuid, forms] of Object.entries(formOrder))
		if (forms.includes(formUuid)) return moduleUuid;
	return undefined;
}

/**
 * `firstModuleListingForm` for every form of one `formOrder`, for a caller
 * asking about many of its forms in one pass. A `formOrder` that may still
 * change is read once into the answer here, so a pass over every form costs
 * one walk of it, not one per form.
 */
export function firstModulesListingForms(
	formOrder: FormOrder,
): (formUuid: string) => string | undefined {
	if (isDeeplySettled(formOrder)) {
		const listings = listingsOf(formOrder);
		return (form) => listings.get(form)?.[0];
	}
	const first = new Map<string, string>();
	for (const [moduleUuid, forms] of Object.entries(formOrder))
		for (const form of forms) if (!first.has(form)) first.set(form, moduleUuid);
	return (form) => first.get(form);
}

/**
 * The first module, in sorted key order (`Array.prototype.sort`'s default),
 * whose `formOrder` lists `formUuid`.
 */
export function firstSortedModuleListingForm(
	formOrder: FormOrder,
	formUuid: string,
): string | undefined {
	if (!isDeeplySettled(formOrder)) {
		for (const moduleUuid of Object.keys(formOrder).sort())
			if (formOrder[moduleUuid]?.includes(formUuid)) return moduleUuid;
		return undefined;
	}
	let first: string | undefined;
	for (const moduleUuid of listingsOf(formOrder).get(formUuid) ?? NONE)
		if (first === undefined || moduleUuid < first) first = moduleUuid;
	return first;
}

/**
 * Each module's first position in a `moduleOrder`, and whether it names a key
 * of `Object.prototype`, which a read of an ordinary record by that name
 * finds through the prototype.
 */
const positionsOf = partAnswer(
	"module positions",
	(moduleOrder: readonly string[]) => {
		const at = new Map<string, number>();
		let namesInherited = false;
		moduleOrder.forEach((moduleUuid, position) => {
			if (!at.has(moduleUuid)) at.set(moduleUuid, position);
			if (moduleUuid in Object.prototype) namesInherited = true;
		});
		return { at, namesInherited };
	},
);

/**
 * The first module in `moduleOrder` whose `formOrder` lists `formUuid`; a
 * module `moduleOrder` does not name is never the answer.
 */
export function firstOrderedModuleListingForm(
	doc: {
		readonly formOrder: FormOrder;
		readonly moduleOrder: readonly string[];
	},
	formUuid: string,
): string | undefined {
	const listings = isDeeplySettled(doc.formOrder)
		? listingsOf(doc.formOrder)
		: undefined;
	const positions =
		listings === undefined || !isDeeplySettled(doc.moduleOrder)
			? undefined
			: positionsOf(doc.moduleOrder);
	/* `doc.formOrder[name]` on an ordinary record reads `Object.prototype`
	 * for a name the record does not hold, so such a name takes the scan. */
	const inherited =
		positions?.namesInherited === true &&
		Object.getPrototypeOf(doc.formOrder) !== null;
	if (listings === undefined || positions === undefined || inherited) {
		for (const moduleUuid of doc.moduleOrder)
			if (doc.formOrder[moduleUuid]?.includes(formUuid)) return moduleUuid;
		return undefined;
	}
	let first: string | undefined;
	let firstAt = Number.POSITIVE_INFINITY;
	for (const moduleUuid of listings.get(formUuid) ?? NONE) {
		const at = positions.at.get(moduleUuid);
		if (at !== undefined && at < firstAt) {
			first = moduleUuid;
			firstAt = at;
		}
	}
	return first;
}
