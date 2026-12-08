import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { moduleFormsReadSearch } from "@/lib/domain";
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
 * Read those values over the same restored objects as the running form. */
export function openingSearchAnswers(args: {
	readonly doc: BlueprintDoc;
	readonly form: Uuid;
	readonly module: Uuid;
	readonly device: PreviewDevice;
	readonly viewerTimeZone?: string;
	readonly identity: ResolvedPreviewIdentity;
	readonly lookup: PreviewLookupData;
	readonly cases: CaseDatabaseSnapshot;
	readonly parentChoices?: Readonly<Record<string, readonly string[]>>;
}) {
	const { doc, form, module, device, identity, lookup, cases } = args;
	const menu = menuWithInheritedCaseSettings(doc, module);
	if (!menu || !formNeedsStartingSearchAnswers(doc, form, module))
		return undefined;
	const session = previewSessionValues(identity, device);
	const rows = new Map(cases.rows.map((row) => [row.case_id, row.case_name]));
	const menuSelections = Object.fromEntries(
		Object.entries(args.parentChoices ?? {}).flatMap(([id, ids]) => {
			const caseType = doc.modules[id]?.caseType;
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
	return read.value;
}
