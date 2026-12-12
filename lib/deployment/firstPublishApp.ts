import "server-only";

import { lookupSessionBuild } from "@/lib/commcare/lookupSessionBuild";
import { lookupSessionColumnModules } from "@/lib/commcare/suite/case-list/lookupSessionColumn";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import type {
	FirstPublishApp,
	FirstPublishView,
} from "@/lib/publish/firstPublishChangeIds";
import { FIRST_PUBLISH_SENTENCES } from "@/lib/publish/firstPublishCopy";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { type FirstPublishState, firstPublishOf } from "./resources";
import type { DeploymentWithResources } from "./types";

/** Keep the publisher out of client selectors. It decides which lists need
 * the column from the same document that will be sent to CommCare HQ. */
export function firstPublishApp(doc: BlueprintDoc): FirstPublishApp {
	let columns: ReadonlySet<Uuid> | undefined;
	return {
		appSettings: doc.appSettings,
		connectRoles: doc.connectRoles,
		lookupSessionColumns: () =>
			(columns ??= lookupSessionColumnModules(doc, lookupSessionBuild)),
	};
}

/** MCP echoes the notice it relayed for this live HQ app. Bind it to the
 * reviewed lists that still get the column and what their lookups send.
 * A change elsewhere in the app leaves the notice alone. */
export function firstPublishForUpload(
	deployment: DeploymentWithResources,
	state: FirstPublishState | undefined,
	doc: BlueprintDoc,
): { view: FirstPublishView | null; lookupSessionNotice?: string } {
	const app = firstPublishApp(doc);
	const view = firstPublishOf(deployment, state, app);
	const change = "lookup-session-column-added";
	if (!state?.stored.lookupSessionMenus || !view?.ids.includes(change))
		return { view };

	const { projectId, appId, server, domain } = deployment.deployment;
	const written = app.lookupSessionColumns();
	const lists = state.stored.lookupSessionMenus
		.filter((uuid) => written.has(uuid))
		.sort()
		.map((uuid) => {
			const lookup = doc.modules[uuid].caseListConfig?.deviceLookup;
			return {
				uuid,
				action: lookup?.action,
				automatic: lookup?.automatic,
				evaluateExtras: lookup?.evaluateExtras,
				evaluationControls: lookup?.evaluationControls,
				extras: lookup?.extras,
			};
		});
	return {
		view,
		lookupSessionNotice: canonicalJsonDigest({
			projectId,
			appId,
			server,
			domain,
			remoteAppId: state.remoteAppId,
			notice: FIRST_PUBLISH_SENTENCES[change],
			lists,
		}),
	};
}
