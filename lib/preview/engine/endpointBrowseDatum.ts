import { buildCaseTypeMap } from "@/lib/case-store";
import { workerLookupSchemas } from "@/lib/case-store/sql/compileLookup";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import type {
	EntryPointSelectionRequirement,
	entryPointRequirements,
} from "@/lib/doc/entryPointProjection";
import {
	type BlueprintDoc,
	type EntrySelectionIdentity,
	effectiveCaseTypes,
	entrySelectionKey,
} from "@/lib/domain";
import { CASEDB_READING } from "@/lib/domain/expression/temporalType";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import { parentCaseConstraint } from "../caseSelectionNavigation";
import type { EntryPointPreviewLaunch } from "../entryPointLaunchTypes";
import { previewMenuCaseContext } from "../menuProjection";
import { previewPlatformRules } from "../platform";
import { workerListExcludedOwners } from "../workerModule";
import { runningCaseSelectionQuery } from "./caseDataBindingHelpers";
import { caseListStepSession } from "./entrySessionData";
import { previewSessionValues } from "./identity";
import { previewLookupData } from "./lookupEvaluation";
import type { AuthorizedPreviewContext } from "./previewAuthorization";
import { previewCaseStoreBindings } from "./runtimeBindings";
import {
	evaluatePreviewSearchExpression,
	parseExcludedOwnerIds,
} from "./searchExpressionEvaluation";
import type { readPreviewLookup } from "./workerLookupScope";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

export function entrySelectionsBefore(
	selections: EntryPointPreviewLaunch["menuSelections"],
	requirements: readonly EntrySelectionIdentity[],
	requirement: EntrySelectionIdentity,
): EntryPointPreviewLaunch["menuSelections"] {
	const key = entrySelectionKey(requirement);
	const position = requirements.findIndex(
		(item) => entrySelectionKey(item) === key,
	);
	const earlier = requirements.slice(0, Math.max(0, position));
	const earlierKeys = new Set(earlier.map(entrySelectionKey));
	const result = Object.fromEntries(
		Object.entries(selections).filter(([key, choice]) =>
			earlierKeys.has(choice.firstMenuSupplier ?? key),
		),
	);
	for (const row of earlier) {
		const choice = selections[entrySelectionKey(row)];
		if (choice) result[row.moduleUuid] ??= choice;
	}
	return result;
}

/** The plain selection datum reads the worker's restore, even where
 * the menu offers a separate Search action. */
export async function firstUnavailableBrowseDatum(args: {
	readonly context: Extract<AuthorizedPreviewContext, { kind: "ready" }>;
	readonly appId: string;
	readonly doc: BlueprintDoc;
	readonly requirements: Extract<
		ReturnType<typeof entryPointRequirements>,
		{ available: true }
	>;
	readonly launch: EntryPointPreviewLaunch;
	readonly database: CaseDatabaseSnapshot;
	readonly lookupBundle:
		| Awaited<ReturnType<typeof readPreviewLookup>>
		| undefined;
	readonly timeZone: string;
	readonly consider?: (requirement: EntryPointSelectionRequirement) => boolean;
}) {
	const {
		context,
		appId,
		doc,
		requirements,
		launch,
		database,
		lookupBundle,
		timeZone,
	} = args;
	const caseScope = { ...doc, caseTypes: [...effectiveCaseTypes(doc)] };
	const schemas = buildCaseTypeMap(doc);
	const session = previewSessionValues(context.identity, context.device);
	const lookup = lookupBundle && previewLookupData(lookupBundle);
	const rules = previewPlatformRules(context.device.platform);
	for (const requirement of requirements.requiredSelections) {
		if (args.consider && !args.consider(requirement)) continue;
		const { moduleUuid, cardinality, caseType, selectionUuid } = requirement;
		const choice =
			launch.menuSelections[entrySelectionKey(requirement)]?.cases[0];
		if (cardinality !== "one" || selectionUuid || !choice) continue;
		const supplier = menuWithInheritedCaseSettings(doc, moduleUuid);
		if (!supplier) continue;
		const before = entrySelectionsBefore(
			launch.menuSelections,
			requirements.requiredSelections,
			requirement,
		);
		const parent = parentCaseConstraint(
			doc,
			moduleUuid,
			previewMenuCaseContext(caseScope, moduleUuid, before).parentCase,
		);
		const step = caseListStepSession(doc, moduleUuid, {
			menuSelections: before,
			caseDatabase: database,
			session,
		});
		const exclude = workerListExcludedOwners(supplier, undefined, false);
		const excludedOwnerIds =
			exclude === undefined
				? undefined
				: parseExcludedOwnerIds(
						evaluatePreviewSearchExpression(
							exclude,
							moduleExpressionContexts(
								doc,
								moduleUuid,
								lookup?.naming,
							)({ slot: "excluded_owner_ids" }),
							session,
							new Map(),
							[],
							lookup,
							step.data,
						),
					);
		const rows = await context.store.query(
			runningCaseSelectionQuery({
				appId,
				caseType,
				reading: CASEDB_READING,
				tileGrouping: rules.tileGrouping,
				caseListConfig: supplier.caseListConfig,
				caseTypeSchemas: schemas,
				caseIds: [choice.caseId],
				parentCase: parent,
				bindings: {
					...previewCaseStoreBindings(session, rules, [], new Map(), timeZone),
					chosenCaseIds: step.chosenCaseIds,
				},
				excludedOwnerIds,
				lookupTableSchemas:
					lookupBundle &&
					workerLookupSchemas(context.scope.projectId, lookupBundle),
				restoreScope: context.restoreScope,
			}),
		);
		if (!rows.some(({ status }) => status !== "closed"))
			return { requirement, caseId: choice.caseId, before };
	}
	return undefined;
}
