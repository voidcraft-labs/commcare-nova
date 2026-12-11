import type { BlueprintDoc, Uuid } from "@/lib/domain";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { workerModuleOrder } from "@/lib/domain/moduleHierarchy";
import { compileSuiteNavigation } from "../compileParts";
import { el } from "../elementBuilders";
import { emissionPlan } from "../emissionPlan";
import { expandDoc } from "../expander";
import {
	formCommandId,
	formLinkProjectionContext,
} from "../formLinkProjection";
import type { LookupWireNaming } from "../lookup/naming";
import { serializeXml } from "../serializeXml";
import { readSuiteDetailSources, suiteSearchScope } from "./suiteDetailSources";

/** Read the declarations the compiled Search entry actually carries.
 * Choice projections are not among the expressions HQ scans for them. */
export function searchChoiceDeclarations(
	doc: BlueprintDoc,
	lookupNaming: LookupWireNaming,
	moduleUuid: Uuid,
	needed: ReadonlySet<string>,
	installationProfileUuid?: Uuid,
	formCommand?: Extract<CalloutCommand, { kind: "form" }>,
): ReadonlyMap<string, string | null> | undefined {
	if (!needed.size) return undefined;
	const plan = emissionPlan(doc);
	const scope = suiteSearchScope(
		workerModuleOrder(plan.doc).indexOf(moduleUuid),
	);
	const reads = new Map([[scope, needed]]);
	const options = {
		runtimeTarget: {
			server: "production",
			appId: doc.appId,
			domain: "nova-search-validation",
		} as const,
		lookupNaming,
		installationProfileUuid,
		entryMetadataOnly: true as const,
	};
	const app = expandDoc(doc, options);
	const suite = compileSuiteNavigation(app, doc, options);
	const registration =
		formCommand && plan.caseListRegistrationOf.get(formCommand.module);
	const commandId =
		formCommand === undefined
			? undefined
			: formCommandId(
					formLinkProjectionContext(plan.doc, {
						entryMetadataOnly: true,
						expressionDoc: doc,
					}),
					registration?.formUuid === formCommand.form
						? registration.moduleUuid
						: formCommand.module,
					formCommand.form,
				);
	return (
		readSuiteDetailSources(
			serializeXml(el("suite", {}, [...suite])),
			reads,
			undefined,
			true,
			commandId,
		)?.get(scope) ?? undefined
	);
}
