import "server-only";
import { compileCalloutInstanceScope } from "@/lib/commcare/suite/case-list/calloutInstanceScope";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { extractLookupReferenceTargets } from "@/lib/doc/lookupReferences";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import type { Uuid } from "@/lib/domain/uuid";
import { getLookupDefinitions } from "@/lib/lookup/service";
import type { AuthorizedPreviewContext } from "./previewAuthorization";

export async function androidCalloutInstanceScope(
	context: Extract<AuthorizedPreviewContext, { kind: "ready" }>,
	command: CalloutCommand,
	list: Uuid,
	profile?: Uuid,
) {
	const saved = context.blueprint;
	if (
		context.device.platform !== "android" ||
		saved === undefined ||
		!Object.hasOwn(saved.modules, command.module) ||
		!saved.modules[list]?.caseListConfig?.deviceLookup
	) {
		throw new Error("Reopen the case list to load its lookup data.");
	}
	const doc = hydratePersistedBlueprint(saved);
	const { tableIds } = extractLookupReferenceTargets(doc);
	const catalog = await getLookupDefinitions(context.scope, tableIds);
	return compileCalloutInstanceScope(
		doc,
		command,
		catalog.definitions,
		profile,
	);
}
