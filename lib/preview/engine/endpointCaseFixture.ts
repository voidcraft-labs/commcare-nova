import "server-only";

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, brotliDecompress } from "node:zlib";
import type { PreviewSelectionAudience } from "@/lib/case-store/postgres/previewCaseSelections";
import {
	getFormOpeningData,
	putFormOpeningData,
} from "@/lib/db/formOpeningData";
import {
	canonicalJsonDigest,
	canonicalJsonText,
} from "@/lib/utils/canonicalJson";
import type { SealedPreviewSelection } from "./formOpeningSnapshot";
import type { CompletedFormSearch } from "./xpathInstances";

const compress = promisify(brotliCompress);
const decompress = promisify(brotliDecompress);

type FixtureKey = Pick<SealedPreviewSelection, "id" | "revision">;

function storageKey(
	audience: PreviewSelectionAudience,
	selection: FixtureKey,
	contentDigest: string,
) {
	return {
		app: audience.app,
		project: audience.project,
		session: audience.session,
		audienceDigest: canonicalJsonDigest({
			kind: "endpoint-case-fixture",
			audience,
			id: selection.id,
			revision: selection.revision,
		}),
		contentDigest,
	};
}

/** The fixture download belongs to this endpoint navigation and its exact case arguments. */
export async function retainEndpointCaseFixture(
	audience: PreviewSelectionAudience,
	selection: FixtureKey,
	frames: readonly CompletedFormSearch[],
): Promise<string> {
	const bytes = await compress(canonicalJsonText(frames));
	const digest = createHash("sha256").update(bytes).digest("hex");
	await putFormOpeningData(storageKey(audience, selection, digest), bytes);
	return digest;
}

export async function readRetainedEndpointCaseFixture(
	audience: PreviewSelectionAudience,
	selection: SealedPreviewSelection,
): Promise<readonly CompletedFormSearch[] | undefined> {
	if (!selection.fixtureDigest) return;
	const bytes = await getFormOpeningData(
		storageKey(audience, selection, selection.fixtureDigest),
	);
	if (
		!bytes ||
		createHash("sha256").update(bytes).digest("hex") !== selection.fixtureDigest
	)
		return;
	return JSON.parse(
		(await decompress(bytes)).toString("utf8"),
	) as readonly CompletedFormSearch[];
}
