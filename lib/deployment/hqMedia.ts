/**
 * Which CommCare HQ file Nova knows to stand at each path an app publishes
 * to one deployment, as `app_deployment_baselines.media_files` keeps it, and
 * the rule for a path a file can keep there. Pure and client-safe.
 */

import { z } from "zod";
import type { HqMediaMapItem, HqMediaType } from "@/lib/commcare/hq/appSource";
import { matchesHqMediaKind } from "@/lib/commcare/hq/mediaType";
import {
	type AssetManifest,
	isHoldableWirePath,
	wirePathKey,
} from "@/lib/commcare/multimedia/assetWirePath";
import type { IconRef, MediaKind } from "@/lib/domain";
import {
	NO_ENTRIES,
	ownRecordValue,
	recordFromEntries,
} from "@/lib/domain/records";

export { isHoldableWirePath, wirePathKey };

/** Wire path (CommCare HQ's path without `jr://file/`) to CommCare HQ's id of the file there. */
export type HqMediaRecord = Readonly<Record<string, string>>;

/** Keys pass `isHoldableWirePath`; values are CommCare HQ document ids (`^[\w-]+$`). */
export const hqMediaRecordSchema: z.ZodType<HqMediaRecord> = z
	.record(
		z.string().refine(isHoldableWirePath, {
			message:
				"A media path Nova keeps is one CommCare HQ's upload can address and a CCZ can hold beside its own files.",
		}),
		z.string().regex(/^[\w-]+$/),
	)
	.readonly();

const JR_FILE = "jr://file/";

/**
 * Each kept path's id in the source a bring-in read its files from: the
 * `multimedia_map` entry at that path names the file the bring-in fetched
 * and kept there. A kept path is always one of the map's own, so a path the
 * map holds no readable entry for is a defect of the caller's, and throws.
 */
export function hqMediaRecordFromSource(
	wirePaths: readonly string[],
	map: readonly HqMediaMapItem[],
): HqMediaRecord {
	const byPath = new Map(map.map((item) => [item.path, item]));
	const record = recordFromEntries<string>([]);
	for (const wirePath of wirePaths) {
		const id = byPath.get(`${JR_FILE}${wirePath}`)?.multimediaId ?? null;
		if (id === null) {
			throw new Error(
				"Nova kept a media path for an app it brought in, and CommCare HQ's media map names no file there. " +
					"A kept path is one the bring-in fetched a file by, so look at what built the media path rows the birth writes.",
			);
		}
		record[wirePath] = id;
	}
	return record;
}

/** One file this app publishes to a deployment. */
export interface PublishedMediaFile {
	/** The path the publish sends the file under: HQ's path without `jr://file/`. */
	readonly wirePath: string;
	/** An asset of the Project's library, or one of Nova's own icons. */
	readonly assetId: IconRef;
	/** The SHA-256 of the file's bytes, as `media_assets.content_hash` holds it. */
	readonly contentHash: string;
	readonly sizeBytes?: number;
	readonly kind: MediaKind;
}

/** Learn the path only where the same source supplied the outgoing file's
 * bytes. Other paths retain the usual observation and publish checks. */
export function hqMediaRecordFromObservedFiles(
	published: readonly Pick<PublishedMediaFile, "wirePath" | "contentHash">[],
	observed: readonly {
		readonly hqPath: string;
		readonly contentHash: string;
	}[],
	map: readonly HqMediaMapItem[],
): HqMediaRecord {
	const files = new Map(
		observed.map(({ hqPath, contentHash }) => [hqPath, contentHash]),
	);
	return hqMediaRecordFromSource(
		published.flatMap(({ wirePath, contentHash }) =>
			files.get(`${JR_FILE}${wirePath}`) === contentHash ? [wirePath] : [],
		),
		map,
	);
}

/**
 * The files a publish sends, from the assets its bulk upload carries
 * (`hqJsonExportArchive.ts::bulkUploadAssets`), each at the wire path the
 * resolved manifest gives it.
 */
export function publishedMediaFiles(
	assets: AssetManifest,
): readonly PublishedMediaFile[] {
	return [...assets.values()].map((asset) => ({
		wirePath: asset.wirePath,
		assetId: asset.assetId,
		contentHash: asset.contentHash,
		...(asset.byteSource && { sizeBytes: asset.byteSource.size }),
		kind: asset.kind,
	}));
}

export type HqMediaStanding =
	/** CommCare HQ maps no file at the path, or maps an entry with no id. */
	| "absent"
	/** The id there is the one the record holds: this app's file. */
	| "recorded"
	/** The record holds another id for the path. A candidate. */
	| "moved"
	/** Nova holds no record for the path. A candidate. */
	| "unrecorded"
	/** Settled by content: the file there is not this app's. */
	| "replaced";

export interface HqMediaPath extends PublishedMediaFile {
	/** CommCare HQ's entry at the path now, where it names a file Nova can ask for. */
	readonly hq: {
		readonly mediaType: HqMediaType;
		readonly multimediaId: string;
	} | null;
	readonly standing: HqMediaStanding;
}

/** The map's entries by wire path. A key outside `jr://file/` is no path an app publishes to. */
export function entriesByWirePath(
	map: readonly HqMediaMapItem[],
): ReadonlyMap<string, HqMediaMapItem> {
	const byPath = new Map<string, HqMediaMapItem>();
	for (const item of map) {
		if (item.path.startsWith(JR_FILE))
			byPath.set(item.path.slice(JR_FILE.length), item);
	}
	return byPath;
}

/**
 * The map paths in `now` that hold, readably, the file id `record` keeps for
 * them: a file Nova's own upload put there and recorded. HQ's bulk upload
 * adds such a path to the map after the publish read the app back, so a
 * comparison against that read settles it rather than reading HQ's change.
 */
export function recordedHqFilePaths(
	record: HqMediaRecord | null,
	now: readonly HqMediaMapItem[],
): ReadonlySet<string> {
	const settled = new Set<string>();
	if (record === null) return settled;
	for (const [wirePath, item] of entriesByWirePath(now)) {
		if (
			!item.unreadable &&
			item.multimediaId !== null &&
			record[wirePath] === item.multimediaId
		)
			settled.add(item.path);
	}
	return settled;
}

/**
 * How many paths of `record` hold another id in `now`: an entry that names
 * another file, or one Nova cannot read, which its own upload never writes.
 * A path whose entry is gone or names no file is none: a publish puts the
 * file back. Pure, and needs no document, so Refresh and the check when the
 * builder opens can count it from a source read alone.
 */
export function movedRecordedPaths(
	record: HqMediaRecord | null,
	now: readonly HqMediaMapItem[],
): number {
	if (record === null) return 0;
	const byPath = entriesByWirePath(now);
	let moved = 0;
	for (const [wirePath, id] of Object.entries(record)) {
		const item = byPath.get(wirePath);
		if (item === undefined) continue;
		if (
			item.unreadable ||
			(item.multimediaId !== null && item.multimediaId !== id)
		)
			moved += 1;
	}
	return moved;
}

/**
 * The published files whose entry the second of two maps holds differently
 * from the first: the reads a publish makes before and after it pushes the
 * Project's data. Each is judged as `hqMediaStandings` judges a path Nova
 * holds no record for: a file the second read names is `unrecorded`, to be
 * settled by its content, since Nova's own earlier upload can still be
 * mapping its file while the data goes; an entry Nova cannot read is
 * `replaced`; and a path whose file is gone, or whose entry names none, is
 * `absent`, which the upload puts back. A path that reads the same in both
 * is not listed: the person decided over it as the first read showed it.
 */
export function mediaMovedBetween(
	first: readonly HqMediaMapItem[],
	second: readonly HqMediaMapItem[],
	published: readonly PublishedMediaFile[],
	unreadableMoved?: (path: string) => boolean,
): readonly HqMediaPath[] {
	const before = entriesByWirePath(first);
	const after = entriesByWirePath(second);
	const moved = published.filter((file) => {
		const earlier = before.get(file.wirePath);
		const later = after.get(file.wirePath);
		if (earlier === undefined || later === undefined) return earlier !== later;
		return (
			(earlier.unreadable &&
				later.unreadable &&
				(unreadableMoved?.(later.path) ?? true)) ||
			earlier.unreadable !== later.unreadable ||
			earlier.mediaType !== later.mediaType ||
			earlier.multimediaId !== later.multimediaId
		);
	});
	return hqMediaStandings({ published: moved, record: null, now: second });
}

/**
 * The standing of every published file against one source read. Pure: no
 * fetch. An entry Nova cannot read at a published path is `replaced` at
 * once, since Nova's own upload never writes one.
 */
export function hqMediaStandings(input: {
	readonly published: readonly PublishedMediaFile[];
	readonly record: HqMediaRecord | null;
	/** `HqAppSource.multimediaMap` of the read being judged. */
	readonly now: readonly HqMediaMapItem[];
}): readonly HqMediaPath[] {
	const byPath = entriesByWirePath(input.now);
	return input.published.map((file): HqMediaPath => {
		const item = byPath.get(file.wirePath);
		if (item === undefined) return { ...file, hq: null, standing: "absent" };
		if (item.unreadable) return { ...file, hq: null, standing: "replaced" };
		if (item.multimediaId === null || item.mediaType === null)
			return { ...file, hq: null, standing: "absent" };
		if (!matchesHqMediaKind(item.mediaType, file.kind))
			return { ...file, hq: null, standing: "replaced" };
		const hq = { mediaType: item.mediaType, multimediaId: item.multimediaId };
		const recorded = input.record?.[file.wirePath];
		return {
			...file,
			hq,
			standing:
				recorded === undefined
					? "unrecorded"
					: recorded === item.multimediaId
						? "recorded"
						: "moved",
		};
	});
}

/**
 * For each published path: the id CommCare HQ reported, else one learned by
 * content, else the previous record's. A path with none of the three has no
 * entry, and a path the app no longer publishes leaves the record.
 *
 * `settled` is the standings of the read this write follows, once settled.
 * A path whose entry there names a file CommCare HQ no longer serves keeps no
 * previous id: another id stands at the path, and no file of this app's is
 * behind it, so the old id would read as a moved file on every Refresh while
 * a review, which asks for the file, finds nothing changed.
 */
export function nextHqMediaRecord(input: {
	readonly published: readonly PublishedMediaFile[];
	readonly previous: HqMediaRecord | null;
	readonly learned: HqMediaRecord;
	readonly reported: HqMediaRecord;
	readonly settled?: readonly HqMediaPath[];
}): HqMediaRecord {
	const gone = new Set(
		(input.settled ?? [])
			.filter((path) => path.standing === "absent" && path.hq !== null)
			.map((path) => path.wirePath),
	);
	const record = recordFromEntries<string>([]);
	for (const { wirePath } of input.published) {
		const id =
			ownRecordValue(input.reported, wirePath) ??
			ownRecordValue(input.learned, wirePath) ??
			(gone.has(wirePath)
				? undefined
				: ownRecordValue(input.previous ?? undefined, wirePath));
		if (id !== undefined) record[wirePath] = id;
	}
	return record;
}

/** The path evidence the remote request saw and the evidence it can now
 * establish. A removed key is a deliberate change just like a new file id. */
export interface HqMediaObservation {
	readonly read: HqMediaRecord | null;
	readonly next: HqMediaRecord;
	/** Files whose prior standing the review used to decide what to take.
	 * An upload reports its results without committing any review decision. */
	readonly judgedPaths?: readonly string[];
}

/** Apply only this observation's changes. A new or corrected fact learned
 * since the read survives. Conflicting paths keep their current fact, allowing
 * the caller to retry a review or report a partial publish observation. */
export function mergeHqMediaObservation(
	current: HqMediaRecord | null,
	observation: HqMediaObservation,
) {
	const read = observation.read ?? NO_ENTRIES;
	const next = observation.next;
	const merged = recordFromEntries(Object.entries(current ?? NO_ENTRIES));
	const judged = new Set(observation.judgedPaths);
	let conflict = false;
	for (const path of new Set([
		...Object.keys(read),
		...Object.keys(next),
		...judged,
	])) {
		const previous = ownRecordValue(read, path);
		const observed = ownRecordValue(next, path);
		const stored = ownRecordValue(merged, path);
		// A new id can change a replacement into an already-owned file,
		// even when it is the id the proposed take would store.
		if (judged.has(path) && previous !== stored) {
			conflict = true;
			continue;
		}
		if (previous === observed || stored === observed) continue;
		if (stored !== previous) {
			conflict = true;
		} else if (observed === undefined) {
			delete merged[path];
		} else {
			merged[path] = observed;
		}
	}
	return { files: merged, conflict };
}

/**
 * Whether a write of `next` would change what `previous` holds, reading no
 * record as an empty one: a review that settled its paths writes the record
 * only where it learned or forgot something.
 */
export function hqMediaRecordMoves(
	previous: HqMediaRecord | null,
	next: HqMediaRecord,
): boolean {
	const before = previous ?? NO_ENTRIES;
	const paths = Object.keys(next);
	return (
		paths.length !== Object.keys(before).length ||
		paths.some((path) => ownRecordValue(before, path) !== next[path])
	);
}
