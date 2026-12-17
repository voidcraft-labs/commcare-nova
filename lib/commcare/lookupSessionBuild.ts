/**
 * Nova's build of a document under the options the hidden column that loads
 * a lookup's session is decided by (`suite/case-list/lookupSessionColumn.ts`),
 * for the callers outside the emitters: the commit gate, the reader and the
 * scan of saved apps. It is the very function the expander provides to the
 * column's module as it loads, so a verdict kept for a document under it
 * answers every caller.
 */
import { novaLookupSessionBuild } from "./expander";
import type { LookupSessionBuild } from "./suite/case-list/lookupSessionColumn";

export const lookupSessionBuild: LookupSessionBuild = novaLookupSessionBuild;
