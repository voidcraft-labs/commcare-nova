/**
 * Nova's build of a document under the options the hidden column that loads
 * a lookup's session is decided by (`suite/case-list/lookupSessionColumn.ts`),
 * for the callers outside the emitters: the commit gate, the reader and the
 * scan of saved apps. The emitters cannot import this module (it imports
 * them), so the expander provides the same build to the column's module as
 * it loads.
 */
import { compileSuiteNavigation } from "./compileParts";
import { expandDoc } from "./expander";
import { identityLookupWireNaming } from "./lookup/naming";
import type { LookupSessionBuild } from "./suite/case-list/lookupSessionColumn";

export const lookupSessionBuild: LookupSessionBuild = (doc, options) => {
	const build = { ...options, lookupNaming: identityLookupWireNaming() };
	const app = expandDoc(doc, build);
	return { app, navigation: compileSuiteNavigation(app, doc, build) };
};
