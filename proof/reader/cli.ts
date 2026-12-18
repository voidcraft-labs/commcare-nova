/**
 * The reader bundle's entry: `node reader.mjs <requests> <answers>`.
 *
 * It reads one JSON document from `<requests>`,
 * `{ "requests": [{ "id", "mode", "input", "expected"?, "canon"?, "holds"? }] }`,
 * reads each request's app through `readForLane`, and writes
 * `{ "answers": [{ "id", "kind", "differences"?, "findings"?, "claims",
 * "declaration"?, "offered"?, "firstPublish"?, "held"?, "asked" }] }` to
 * `<answers>`. Standard output is not the answer channel: Nova's logger and
 * the readers under it write there, so it is the bundle's log.
 *
 * Every answer, whatever the reading's kind, holds the reading's claims as
 * the input's `claims` option asks for them: the JSON of the count of claims
 * by entry id under `counts`, the claim log under `full`.
 *
 * - `read-back`: a read back of a corpus document (`identity: "match"`).
 *   With `expected`, the answer holds `readBackDifferences(expected, { doc,
 *   choices })`, the choices being the declarations the reading offers, so
 *   `expected` loses its own declaration and the comparison requires it among
 *   them. A file is the asset the document's media name at the path it was
 *   sent at, or, where the input carries what HQ served
 *   (`LaneReadInput.servedMedia`), the asset whose bytes HQ served there:
 *   where two of its assets are one file (sent at one path, or of the same
 *   bytes), `expected` names the one the reading names
 *   (`LaneReading.sameFile`), since one Project holds one asset a content
 *   and HQ one file a path.
 * - `first-read`: a base's first reading (`identity: "mint"`), whose answer
 *   holds the declaration it was read under and that declaration's
 *   first-publish ids. With `expected`, the two documents are compared whole
 *   (`choices: null`). With `holds`, each fragment's value is found at its
 *   pointer of the entity its external key names, or the document itself under
 *   the key `app` (a row may also give it as the list `["app"]`, the spelling
 *   of every other key): `named` says whether the
 *   reading holds an entity under the key at all, and `found` is what that
 *   entity holds at the pointer (`null` for nothing, and for a key that names
 *   no entity), so a fragment whose value is `null` is told apart from a key
 *   the reading does not hold.
 * - `claims`: the reading's claim log in full.
 *
 * `emitApplication` returns the production update JSON under the adopted HQ identities
 * and bulk ZIPs for files that need a new wire path on that target. A native witness
 * can keep the published document, identities and table definitions with `keepDocument`.
 * The table definitions retain the names and types used for the edit. The rows stay
 * in HQ. After a clean read back, the same commit gate used for a first publish can
 * edit that stored document. The draft just read from HQ only verifies the baseline.
 *
 * Each difference carries the value `expected` holds at its path and the
 * value the reading gave there (`expected`, `found`, `null` for none), which
 * the judge keeps as its evidence.
 *
 * `canon: true` puts `expected` in its canonical form first
 * (`lib/commcare/reader/canon.ts::canonDocument`). The entry draws nothing,
 * opens no socket and reads no file but its first argument. A request it
 * cannot answer (a request with no retained answer among them) ends the
 * process with status 1 and the reason on standard error, and no answers
 * file is written.
 */

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { expandDoc } from "@/lib/commcare/expander";
import { parseHqAppSource } from "@/lib/commcare/hq/appSource";
import { lookupWireNaming } from "@/lib/commcare/lookup/naming";
import {
	type AssetManifest,
	jrFileRef,
	wirePathFor,
} from "@/lib/commcare/multimedia/assetWirePath";
import { bulkUploadAssets } from "@/lib/commcare/multimedia/hqJsonExportArchive";
import { mediaMembers } from "@/lib/commcare/multimedia/streamMedia";
import { mediaUploadBatches } from "@/lib/commcare/multimedia/uploadBatches";
import { canonDocument } from "@/lib/commcare/reader/canon";
import { externalKeyText } from "@/lib/commcare/reader/identity";
import { externalIdentityMap } from "@/lib/commcare/reader/identityMap";
import { streamZip } from "@/lib/commcare/streamZip";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { keyedCaseIdPrefixesFor } from "@/lib/deployment/adoption";
import { attachmentUrlTarget } from "@/lib/deployment/attachmentTarget";
import { planFromDocuments } from "@/lib/deployment/hqChanges/plan";
import { hqImportApplication } from "@/lib/deployment/importApplication";
import {
	type ReadBackDifference,
	readBackDifferences,
} from "@/lib/deployment/reading/readBack";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	makeTranslationUnitId,
} from "@/lib/domain";
import { remapAssetRefs } from "@/lib/domain/mediaRefs";
import { asMediaAssetId, type MediaAssetId } from "@/lib/domain/multimedia";
import { withPublishedKeyOrigins } from "./expectedKeyOrigins";
import {
	type LaneDeclaration,
	type LaneReadInput,
	type LaneReading,
	readForLane,
} from "./laneReading";
import { LANE_TARGET } from "./retainedPeer";

type Mode = "read-back" | "first-read" | "claims";

interface Hold {
	/** A field translation addressed by the same external field key as its source. */
	readonly translation?: { readonly language: string; readonly slot: string };
	readonly key: string;
	readonly pointer: string;
	readonly value: unknown;
}

interface Request {
	readonly id: string;
	readonly mode: Mode;
	readonly input: LaneReadInput;
	/** A stored document (`document.json`'s `doc`). */
	readonly expected?: unknown;
	readonly canon?: boolean;
	/** Review edits over the adopted app supplied as expected. "commit"
	 * publishes the document the builder's commit gate actually admitted. */
	readonly reviewChanges?: boolean | "commit";
	readonly emitApplication?: {
		readonly appId: string;
		readonly domain: string;
		readonly mutations?: unknown;
		readonly keepDocument?: boolean;
	};
	readonly holds?: readonly Hold[];
}

interface Answer {
	readonly id: string;
	readonly kind: LaneReading["kind"];
	readonly differences?: readonly ValuedDifference[];
	readonly findings?: readonly unknown[];
	readonly claims: string;
	readonly declaration?: LaneDeclaration;
	readonly offered?: readonly LaneDeclaration[];
	readonly review?: ReturnType<typeof reviewChanges>;
	readonly application?: ReturnType<typeof expandDoc>;
	readonly document?: {
		readonly doc: ReturnType<typeof toPersistableDoc>;
		readonly identity: Extract<LaneReading, { kind: "read" }>["identity"];
		readonly lookup?: Extract<LaneReading, { kind: "read" }>["matchedLookup"];
	};
	readonly mediaUploadZips?: readonly string[];
	/** Where the owner-rule answers a first reading states are not one for each question it asks:
	 *  those answers, and the level of each question. */
	readonly ownerRuleChoices?: Readonly<Record<string, string>>;
	readonly ownerRuleLevels?: readonly string[];
	readonly firstPublish?: readonly string[];
	readonly firstPublishPlaces?: Extract<
		LaneReading,
		{ kind: "read" }
	>["firstPublishPlaces"];
	readonly held?: readonly {
		readonly key: string;
		readonly pointer: string;
		/** Whether the reading holds an entity under `key`. */
		readonly named: boolean;
		/** What that entity holds at `pointer`: `null` for nothing, and where `named` is false. */
		readonly found: unknown;
	}[];
	readonly asked: readonly string[];
}

const USAGE =
	"The reader bundle takes two paths: node reader.mjs <requests> <answers>. The first holds { requests: [...] } as proof/reader/cli.ts describes; the answers are written to the second.";

const MODE_OF_IDENTITY: Readonly<
	Record<Mode, LaneReadInput["identity"] | null>
> = { "read-back": "match", "first-read": "mint", claims: null };

function hydrated(
	stored: unknown,
	sameFile: ReadonlyMap<string, string> = new Map(),
): BlueprintDoc {
	return hydratePersistedBlueprint(
		remapAssetRefs(
			blueprintDocSchema.parse(stored),
			sameFile as ReadonlyMap<MediaAssetId, MediaAssetId>,
		),
	);
}

/**
 * The value at `path` of a document's persisted shape, for a difference's
 * evidence: `null` where the document holds none there.
 */
function valueAt(persisted: unknown, path: readonly string[]): unknown {
	let current = persisted;
	for (const step of path) {
		if (typeof current !== "object" || current === null) return null;
		if (!Object.hasOwn(current, step)) return null;
		current = (current as Record<string, unknown>)[step];
	}
	return current ?? null;
}

/** The value at JSON pointer `pointer` of `value`, or undefined where it holds none. */
function atPointer(value: unknown, pointer: string): unknown {
	if (pointer === "") return value;
	let current = value;
	for (const raw of pointer.split("/").slice(1)) {
		const step = raw.replaceAll("~1", "/").replaceAll("~0", "~");
		if (typeof current !== "object" || current === null) return undefined;
		if (!Object.hasOwn(current, step)) return undefined;
		current = (current as Record<string, unknown>)[step];
	}
	return current;
}

/** A difference of a read back, with the value each document holds at its path. */
interface ValuedDifference extends ReadBackDifference {
	/** What the expected document holds there, `null` for nothing. */
	readonly expected: unknown;
	/** What the reading gave there, `null` for nothing. */
	readonly found: unknown;
}

/** Each difference with the values the two documents hold at its path: the evidence a judge keeps. */
function withValues(
	expected: BlueprintDoc,
	found: BlueprintDoc,
	differences: readonly ReadBackDifference[],
	offered: readonly LaneDeclaration[] | null,
): readonly ValuedDifference[] {
	if (differences.length === 0) return [];
	const expectedShape = toPersistableDoc(expected);
	const foundShape = toPersistableDoc(found);
	return differences.map((difference) => ({
		...difference,
		expected: valueAt(expectedShape, difference.path),
		found:
			offered !== null &&
			difference.path.length === 2 &&
			difference.path[0] === "appSettings" &&
			difference.path[1] === "runsOnlyOn"
				? offered
				: valueAt(foundShape, difference.path),
	}));
}

/** The record of the entity `uuid` names, from whichever of the document's maps holds it. */
function entityOf(doc: BlueprintDoc, uuid: string): unknown {
	for (const value of [
		...Object.values(doc),
		doc.appSettings.installationProfiles,
	]) {
		if (
			typeof value === "object" &&
			value !== null &&
			!Array.isArray(value) &&
			Object.hasOwn(value, uuid)
		)
			return (value as Record<string, unknown>)[uuid];
	}
	return undefined;
}

function heldOf(
	reading: Extract<LaneReading, { kind: "read" }>,
	holds: readonly Hold[],
): Answer["held"] {
	const uuidOfKey = new Map(
		externalIdentityMap(
			reading.doc,
			targetWireIdentity(
				reading.identity,
				reading.columnWords,
				reading.projectSearches,
				reading.installationProfiles,
			),
			namingFor(reading),
		).map((entry) => [
			externalKeyText({ kind: entry.kind, parts: entry.parts }),
			entry.uuid,
		]),
	);
	return holds.map(({ key, pointer, translation }) => {
		const uuid = uuidOfKey.get(key);
		const entity =
			key === "app" || key === JSON.stringify(["app"])
				? reading.doc
				: uuid === undefined
					? undefined
					: translation === undefined
						? entityOf(reading.doc, uuid)
						: reading.doc.localization?.translations[translation.language]?.[
								makeTranslationUnitId("field", uuid, translation.slot)
							];
		return {
			key,
			pointer,
			named: entity !== undefined,
			found: entity === undefined ? null : (atPointer(entity, pointer) ?? null),
		};
	});
}

function lookupContextFor(reading: Extract<LaneReading, { kind: "read" }>) {
	return reading.lookup
		? {
				kind: "available" as const,
				projectId: reading.lookup.projectId,
				projectRevision: reading.lookup.projectRevision,
				definitions: reading.lookup.definitions,
			}
		: (reading.matchedLookup ?? LOOKUP_CONTEXT_UNAVAILABLE);
}

function namingFor(reading: Extract<LaneReading, { kind: "read" }>) {
	const lookup = reading.lookup ?? reading.matchedLookup;
	return lookup && lookupWireNaming(lookup.definitions);
}

/** Apply the production HQ change planner to an adoption with no unpublished edits, then emit
 * the resulting app under its adopted IDs so HQ can read back the actual wire. */
function reviewChanges(
	previous: BlueprintDoc | undefined,
	reading: Extract<LaneReading, { kind: "read" }>,
	commit: boolean,
) {
	if (previous === undefined)
		throw new Error("A change review needs the previous adopted document.");
	const plan = planFromDocuments({
		ref: previous,
		now: previous,
		base: previous,
		theirs: reading.doc,
		renamesSince: [],
	});
	if (plan.kind !== "changes") return plan;
	const verdict = commit
		? mutationCommitVerdict(previous, plan.batch, lookupContextFor(reading))
		: undefined;
	if (verdict?.ok === false)
		throw new Error(
			`The reviewed changes failed admission: ${JSON.stringify(verdict.findings)}`,
		);
	const target = verdict?.nextDoc ?? plan.target;
	return {
		kind: plan.kind,
		target: toPersistableDoc(target),
		application: expandDoc(target, {
			identity: targetWireIdentity(reading.identity),
			lookupNaming: namingFor(reading),
		}),
	};
}

async function publishApplication(
	reading: Extract<LaneReading, { kind: "read" }>,
	editBase: BlueprintDoc,
	input: LaneReadInput,
	target: NonNullable<Request["emitApplication"]>,
) {
	const sourceApplication = JSON.parse(input.application.body ?? "null");
	const sourceAppId =
		sourceApplication?.built_from_app_id ?? sourceApplication?.id;
	const files = reading.media?.files ?? [];
	if (files.length && sourceAppId !== target.appId)
		throw new Error(
			"A native media witness must update the app that served its source.",
		);
	const assetPaths = new Map(
		reading.media?.paths.map(({ assetId, wirePath }) => [assetId, wirePath]),
	);
	const hqFiles = new Map(
		input.projectData?.media.map((file) => [file.path, file]),
	);
	const assets: AssetManifest = new Map(
		files.map((file) => {
			const wirePath =
				assetPaths.get(file.assetId) ??
				wirePathFor(file.contentHash, file.extension);
			const assetId = asMediaAssetId(file.assetId);
			const retained = file.paths
				.map((path) => hqFiles.get(path))
				.find((entry) => entry?.status === 200 && entry.base64 !== undefined);
			if (retained?.base64 === undefined)
				throw new Error(`No retained HQ bytes for ${file.paths.join(", ")}.`);
			const bytes = Buffer.from(retained.base64, "base64");
			if (createHash("sha256").update(bytes).digest("hex") !== file.contentHash)
				throw new Error(`Retained HQ bytes changed at ${retained.path}.`);
			return [
				assetId,
				{
					assetId,
					wirePath,
					kind: file.kind,
					mimeType: file.mimeType,
					extension: file.extension,
					contentHash: file.contentHash,
					bytes,
				},
			];
		}),
	);
	const edited =
		target.mutations === undefined
			? undefined
			: mutationCommitVerdict(
					editBase,
					target.mutations,
					lookupContextFor(reading),
				);
	if (edited?.ok === false)
		throw new Error(
			`The proof's builder edit was refused: ${JSON.stringify(edited.findings)}`,
		);
	const doc = edited?.nextDoc ?? editBase;
	const raw = JSON.parse(input.source.body ?? "null");
	const parsed = parseHqAppSource(raw, { admit: "any" });
	if (parsed.kind !== "source")
		throw new Error(
			"A publish needs the source of the HQ application it updates.",
		);
	const publishTarget = { ...LANE_TARGET, domain: target.domain };
	const application = hqImportApplication({
		prepared: {
			doc,
			assets,
			attachmentTarget: attachmentUrlTarget(publishTarget),
			lookupNaming: namingFor(reading),
		},
		target: publishTarget,
		compatibility: { advisories: [] },
		update: { appId: target.appId, source: parsed.source },
		identity: targetWireIdentity(
			reading.identity,
			reading.columnWords,
			reading.projectSearches,
			reading.installationProfiles,
		),
		languageNames: "target",
		seeds: "target",
		keyedCaseIdPrefixes: keyedCaseIdPrefixesFor(doc, reading.keyedCaseIds),
	}).application;
	const heldPaths = new Map(
		files.flatMap((file) =>
			file.paths.map((path) => [path, file.contentHash] as const),
		),
	);
	const needsUpload: AssetManifest = new Map(
		[...bulkUploadAssets(doc, assets, application)].filter(
			([, asset]) =>
				heldPaths.get(jrFileRef(asset.wirePath)) !== asset.contentHash,
		),
	);
	const mediaUploadZips: string[] = [];
	for (const batch of mediaUploadBatches(needsUpload)) {
		const parts: Uint8Array[] = [];
		for await (const part of streamZip(mediaMembers(batch))) parts.push(part);
		mediaUploadZips.push(Buffer.concat(parts).toString("base64"));
	}
	const lookup = lookupContextFor(reading);
	return {
		application,
		...(target.keepDocument && {
			document: {
				doc: toPersistableDoc(doc),
				identity: reading.identity,
				...(lookup.kind === "available" &&
					lookup.definitions.length > 0 && { lookup }),
			},
		}),
		...(mediaUploadZips.length > 0 && { mediaUploadZips }),
	};
}

async function answer(request: Request): Promise<Answer> {
	const identity = MODE_OF_IDENTITY[request.mode];
	if (identity === undefined)
		throw new Error(
			`The request ${request.id} asks for the mode ${String(request.mode)}; the reader bundle answers read-back, first-read and claims.`,
		);
	if (identity !== null && request.input.identity !== identity)
		throw new Error(
			`The request ${request.id} asks for a ${request.mode} with identity ${request.input.identity}; a ${request.mode} is made with identity ${identity}.`,
		);
	const input: LaneReadInput =
		request.mode === "claims"
			? { ...request.input, claims: "full" }
			: request.input;
	const reading = await readForLane(input);
	const base = {
		id: request.id,
		kind: reading.kind,
		asked: reading.asked,
		claims: reading.claims,
	};
	if (reading.kind === "account")
		return { ...base, findings: reading.findings };
	if (reading.kind === "declaration-not-offered")
		return { ...base, declaration: reading.stated, offered: reading.offered };
	if (reading.kind === "owner-rules-not-answered")
		return {
			...base,
			ownerRuleChoices: reading.stated,
			ownerRuleLevels: reading.askedLevels,
		};
	if (request.mode === "claims") return base;
	// Where two assets of the document are one file, the expected document names the one the read
	// back names it by.
	const expectedDoc =
		request.expected === undefined
			? undefined
			: hydrated(
					request.expected,
					request.mode === "read-back" ? reading.sameFile : undefined,
				);
	const canonical =
		expectedDoc !== undefined && request.canon === true
			? canonDocument(
					expectedDoc,
					undefined,
					request.mode === "read-back"
						? expectedDoc.localization?.sourceLanguage
						: undefined,
				)
			: expectedDoc;
	const expected =
		canonical !== undefined && request.mode === "read-back"
			? withPublishedKeyOrigins(canonical)
			: canonical;
	const differences =
		expected === undefined
			? undefined
			: withValues(
					expected,
					reading.doc,
					readBackDifferences(expected, {
						doc: reading.doc,
						choices:
							request.mode === "read-back"
								? reading.offered.map((choice) => ({
										runsOnlyOn: choice.runsOnlyOn ?? undefined,
									}))
								: null,
					}),
					request.mode === "read-back" ? reading.offered : null,
				);
	let editBase = reading.doc;
	if (
		request.mode === "read-back" &&
		(request.emitApplication || request.reviewChanges === "commit")
	) {
		if (
			expectedDoc === undefined ||
			expectedDoc.appId !== input.appId ||
			!isDeepStrictEqual(request.expected, valueAt(input.document, ["doc"])) ||
			!isDeepStrictEqual(
				reading.identity,
				valueAt(input.document, ["identity"]),
			)
		)
			throw new Error(
				"A later edit needs the adopted document and its original menu and form identities.",
			);
		editBase = expectedDoc;
	}
	return {
		...base,
		...(differences !== undefined && { differences }),
		...((request.mode === "first-read" || differences?.length === 0) &&
			request.emitApplication && {
				...(await publishApplication(
					reading,
					editBase,
					input,
					request.emitApplication,
				)),
				...(request.mode === "first-read" && {
					firstPublishPlaces: reading.firstPublishPlaces,
				}),
			}),
		...(request.reviewChanges && {
			review: reviewChanges(
				expectedDoc,
				reading,
				request.reviewChanges === "commit",
			),
		}),
		...(request.mode === "first-read" && {
			declaration: reading.declaration,
			firstPublish: reading.firstPublish,
		}),
		...(request.holds !== undefined && {
			held: heldOf(reading, request.holds),
		}),
	};
}

async function main(argv: readonly string[]): Promise<void> {
	const [requestsPath, answersPath, ...rest] = argv;
	if (
		requestsPath === undefined ||
		answersPath === undefined ||
		rest.length > 0
	)
		throw new Error(USAGE);
	const { requests } = JSON.parse(readFileSync(requestsPath, "utf8")) as {
		readonly requests: readonly Request[];
	};
	if (!Array.isArray(requests)) throw new Error(USAGE);
	const answers: Answer[] = [];
	for (const request of requests) answers.push(await answer(request));
	writeFileSync(answersPath, `${JSON.stringify({ answers }, null, "\t")}\n`);
}

try {
	await main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(
		`${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exitCode = 1;
}
