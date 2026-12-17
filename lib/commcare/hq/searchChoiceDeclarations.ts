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
	return searchChoiceDeclarationsForMenus(
		doc,
		lookupNaming,
		new Map([[moduleUuid, needed]]),
		installationProfileUuid,
		formCommand,
	).get(moduleUuid);
}

/** Each profile prints one suite. Keep every Search's reads in its own
 * scope, including when two entries ask for the same instance. */
export function searchChoiceDeclarationsForMenus(
	doc: BlueprintDoc,
	lookupNaming: LookupWireNaming,
	requests: ReadonlyMap<Uuid, ReadonlySet<string>>,
	installationProfileUuid?: Uuid,
	formCommand?: Extract<CalloutCommand, { kind: "form" }>,
): ReadonlyMap<Uuid, ReadonlyMap<string, string | null>> {
	const plan = emissionPlan(doc);
	const scopes = new Map<Uuid, string>();
	for (const [index, uuid] of workerModuleOrder(plan.doc).entries())
		if (!scopes.has(uuid)) scopes.set(uuid, suiteSearchScope(index));
	const reads = new Map<string, ReadonlySet<string>>();
	for (const [uuid, needed] of requests) {
		const scope = scopes.get(uuid);
		if (scope !== undefined) reads.set(scope, needed);
	}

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
	const sources = readSuiteDetailSources(
		serializeXml(el("suite", {}, [...suite])),
		reads,
		undefined,
		true,
		commandId,
	);
	const result = new Map<Uuid, ReadonlyMap<string, string | null>>();
	for (const uuid of requests.keys()) {
		const scope = scopes.get(uuid);
		const found = scope === undefined ? undefined : sources?.get(scope);
		if (found) result.set(uuid, found);
	}
	return result;
}
