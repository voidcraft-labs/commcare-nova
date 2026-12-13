import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { moduleFormsReadSearch, searchInputExpressions } from "@/lib/domain";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import {
	isCaseListRegistrationForm,
	readFormSearchAnswers,
} from "../caseListRegistration";
import { caseListStepSession } from "./entrySessionData";
import { previewSessionValues, type ResolvedPreviewIdentity } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { PreviewDevice } from "./previewDevice";
import { type CaseDatabaseSnapshot, formSearchReads } from "./xpathInstances";

export function formNeedsStartingSearchAnswers(
	doc: BlueprintDoc,
	form: Uuid,
	module: Uuid,
): boolean {
	const menu = menuWithInheritedCaseSettings(doc, module);
	return !!(
		menu &&
		!isCaseListRegistrationForm(doc, form) &&
		moduleFormsReadSearch(menu) &&
		formSearchReads(doc, form, module).get(module)?.readsAnswers
	);
}

/** A direct opening has the query manager’s starting and hidden answers.
 * Read those values over the same restored objects as the running form.
 * `startingFor` names a menu whose Search the form runs again from its
 * starting values past a registration's return: its answers are read
 * whatever the form reads of them. */
export function prepareOpeningSearchAnswers(args: {
	readonly doc: BlueprintDoc;
	readonly form: Uuid;
	readonly module: Uuid;
	readonly startingFor?: Uuid;
	readonly device: PreviewDevice;
	readonly viewerTimeZone?: string;
	readonly identity: ResolvedPreviewIdentity;
	readonly lookup: PreviewLookupData;
	readonly cases: CaseDatabaseSnapshot;
	readonly parentChoices?: Readonly<Record<string, readonly string[]>>;
}) {
	const { doc, form, device, identity, lookup, cases } = args;
	const module = args.startingFor ?? args.module;
	const menu = menuWithInheritedCaseSettings(doc, module);
	if (
		!menu ||
		(args.startingFor === undefined
			? !formNeedsStartingSearchAnswers(doc, form, module)
			: !moduleFormsReadSearch(menu))
	)
		return undefined;
	const session = previewSessionValues(identity, device);
	const rows = new Map(cases.rows.map((row) => [row.case_id, row.case_name]));
	const menuSelections = Object.fromEntries(
		Object.entries(args.parentChoices ?? {}).flatMap(([id, ids]) => {
			const caseType = menuWithInheritedCaseSettings(doc, id as Uuid)?.caseType;
			return caseType
				? [
						[
							id,
							{
								caseType,
								cases: ids.map((caseId) => ({
									caseId,
									caseName: rows.get(caseId) ?? "",
								})),
							},
						],
					]
				: [];
		}),
	);
	const read = readFormSearchAnswers({
		searchInputs: menu.caseListConfig?.searchInputs ?? [],
		admission: { kind: "not-applicable" },
		formsReadSearch: true,
		searchState: undefined,
		openedByLink: true,
		world: {
			session,
			environment: {
				doc,
				moduleUuid: module,
				lookup,
				caseDatabase: cases,
				sessionData: caseListStepSession(doc, module, {
					session,
					caseDatabase: cases,
					menuSelections,
				}).data,
			},
		},
	});
	if (read.kind === "refused") throw read.refusal;
	return read;
}

/** Replay of an already accepted submission only needs its held answers. */
export function openingSearchAnswers(
	args: Parameters<typeof prepareOpeningSearchAnswers>[0],
) {
	return prepareOpeningSearchAnswers(args)?.value;
}

/** Whether a rerun's kept answers are the starting answers the opening works
 * out for its menu. A field whose starting or hidden value reads the clock,
 * chance or the device's place is worked out again on every request, as
 * Formplayer works it out for the query it runs, so its answer is the
 * rerun's own. */
export function holdsStartingSearchAnswers(
	doc: BlueprintDoc,
	menu: Uuid,
	kept: readonly (readonly [string, string])[],
	starting: Iterable<readonly [string, unknown]>,
): boolean {
	const perRequest = new Set<string>();
	for (const input of menuWithInheritedCaseSettings(doc, menu)?.caseListConfig
		?.searchInputs ?? []) {
		let varies = false;
		for (const expression of searchInputExpressions(input))
			walkExpressionNodes(expression, (node) => {
				if (
					node.kind === "here" ||
					(node.kind === "call" && FUNCTION_REGISTRY.get(node.fn)?.volatile)
				)
					varies = true;
			});
		if (varies) perRequest.add(input.name);
	}
	const varies = (key: string) =>
		perRequest.has(key) || perRequest.has(key.split(":")[0]);
	const held = new Map(kept.filter(([key]) => !varies(key)));
	const expected = [...starting].filter(([key]) => !varies(key));
	return (
		held.size === expected.length &&
		expected.every(([key, value]) => held.get(key) === value)
	);
}
