import "server-only";
import {
	type CalloutInstanceScopes,
	compileCalloutInstanceScopes,
} from "@/lib/commcare/suite/case-list/calloutInstanceScope";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import type { Uuid } from "@/lib/domain/uuid";
import { getLookupDefinitions } from "@/lib/lookup/service";
import { previewPlatformRules } from "../platform";
import type { AuthorizedPreviewContext } from "./previewAuthorization";

// Keep the parsed declarations for repeated callouts, result pages and
// different workers of the same app revision. Each read still authorizes
// its worker and loads the Project's current definitions first.
const scopes = new Map<string, CalloutInstanceScopes>();
const MAX_SCOPE_ENTRIES = 8;

export async function androidCalloutInstanceScope(
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	command: CalloutCommand,
	list: Uuid,
	profile?: Uuid,
) {
	const saved = context.blueprint;
	if (
		!previewPlatformRules(context.device.platform).caseListDeviceLookup ||
		saved === undefined ||
		!Object.hasOwn(saved.modules, command.module) ||
		!saved.modules[list]?.caseListConfig?.deviceLookup
	) {
		throw new Error("Reopen the case list to load its lookup data.");
	}
	const doc = hydratePersistedBlueprint(saved);
	const { tableIds } = extractLookupReferenceTargets(doc);
	const catalog = await getLookupDefinitions(context.scope, tableIds);
	const key = JSON.stringify([
		context.scope.projectId,
		doc.appId,
		context.baseSeq,
		catalog.definitions.map(({ id, definitionRevision }) => [
			id,
			definitionRevision,
		]),
		profile,
	]);
	let compiled = context.baseSeq === undefined ? undefined : scopes.get(key);
	compiled ??= compileCalloutInstanceScopes(doc, catalog.definitions, profile);
	if (context.baseSeq !== undefined) {
		scopes.delete(key);
		scopes.set(key, compiled);
		const oldest = scopes.keys().next();
		if (scopes.size > MAX_SCOPE_ENTRIES && !oldest.done)
			scopes.delete(oldest.value);
	}
	return compiled(command);
}
