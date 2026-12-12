import "server-only";

import { lookupSessionBuild } from "@/lib/commcare/lookupSessionBuild";
import { lookupSessionColumnModules } from "@/lib/commcare/suite/case-list/lookupSessionColumn";
import type { BlueprintDoc } from "@/lib/domain";
import type { FirstPublishApp } from "@/lib/publish/firstPublishChangeIds";

/** Keep the publisher out of client selectors. It decides which lists need
 * the column from the same document that will be sent to CommCare HQ. */
export function firstPublishApp(doc: BlueprintDoc): FirstPublishApp {
	return {
		appSettings: doc.appSettings,
		connectRoles: doc.connectRoles,
		lookupSessionColumns: () =>
			lookupSessionColumnModules(doc, lookupSessionBuild),
	};
}
