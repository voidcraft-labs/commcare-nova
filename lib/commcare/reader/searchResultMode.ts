/**
 * The Search result mode a reading gives an app with an effective Search,
 * from CommCare HQ's profile key `cc-index-case-search-results`.
 *
 * The key reads as the mode a device plays: `yes` indexes Search results
 * (the document holds no mode), `yes` in a project space that does not apply
 * it is `indexing-unavailable`, and any other value or none is `unindexed`.
 *
 * One absence says nothing about the app: the key's absence where Nova's own
 * publish left it unwritten. HQ's build writes the app's custom profile
 * properties only under `CUSTOM_PROPERTIES`
 * (`corehq/apps/app_manager/models/applications.py::Application.create_profile`),
 * so Nova's publish to a project space without it writes no key whatever the
 * document asks (`lib/deployment/importApplication.ts::derivedProfileTargetState`,
 * `lib/commcare/targetOverlay.ts::projectProfileForTarget`). Where
 * the reader is told that (`ReaderInput.knownUnwrittenSearchIndexing`) and
 * the key is still absent, the reading keeps the mode of the document Nova
 * published. A key HQ holds, or one Nova wrote that is gone now, reads as
 * above.
 */

import type { BlueprintDoc } from "@/lib/domain";
import {
	hasEffectiveSearch,
	NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS,
} from "../derivedProfile";
import type { HqAppSource } from "../hq/appSource";
import { withCandidate } from "./candidate";
import type { ReadContext } from "./context";
import type { ReaderUnwrittenSearchIndexing } from "./types";

const INDEXING_KEY = NOVA_OWNED_DERIVED_PROFILE_PROPERTY_KEYS[0];

function indexingKeyOf(
	profile: Pick<HqAppSource["profile"], "custom_properties"> | undefined,
): unknown {
	const custom = profile?.custom_properties;
	return typeof custom === "object" &&
		custom !== null &&
		Object.hasOwn(custom, INDEXING_KEY)
		? (custom as Record<string, unknown>)[INDEXING_KEY]
		: undefined;
}

/**
 * What a re-read is told of the indexing key Nova's last publish to this app
 * left: the mode `published` (the document that publish sent) holds, where
 * that publish did not write the key (`ownedCustomProperties`, the deployment
 * ledger's `AppOwnership.profileCustomProperties` for it, does not name it)
 * and `held`, the source HQ held after it, holds no key either. Undefined
 * otherwise: Nova wrote the key, so its absence now is a change made in HQ,
 * or HQ held one Nova did not write.
 */
export function knownUnwrittenSearchIndexingOf(
	published: BlueprintDoc,
	ownedCustomProperties: readonly string[],
	held: Pick<HqAppSource, "profile">,
): ReaderUnwrittenSearchIndexing | undefined {
	if (ownedCustomProperties.includes(INDEXING_KEY)) return undefined;
	if (indexingKeyOf(held.profile) !== undefined) return undefined;
	return { searchResultMode: published.appSettings.searchResultMode };
}

/** The reader's stage: the reading's Search result mode from the profile key. */
export function readSearchResultMode(ctx: ReadContext): void {
	const doc = ctx.doc;
	if (doc === undefined || !hasEffectiveSearch(doc)) return;
	const key = indexingKeyOf(ctx.input.source.profile);
	const unwritten = ctx.input.knownUnwrittenSearchIndexing;
	const mode =
		key === undefined && unwritten !== undefined
			? unwritten.searchResultMode
			: key !== "yes"
				? "unindexed"
				: ctx.input.sourceSearchIndexingAvailable === false
					? "indexing-unavailable"
					: undefined;
	if (mode === undefined) return;
	ctx.doc = withCandidate(doc, (candidate) => {
		candidate.appSettings.searchResultMode = mode;
	});
}
