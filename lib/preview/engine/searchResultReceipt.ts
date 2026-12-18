import "server-only";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { QueryExecutorProvider } from "kysely";
import { z } from "zod";
import { lockCurrentProjectGrant } from "@/lib/auth/dataGrant";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import type { CalculatedValue } from "@/lib/case-store/store";
import {
	AppAccessError,
	resolveAppScopeInTransaction,
} from "@/lib/db/appAccess";
import {
	getFormOpeningData,
	type OpeningDataKey,
	putFormOpeningData,
	putFormOpeningDataBatch,
} from "@/lib/db/formOpeningData";
import { withAppTx } from "@/lib/db/pg";
import { previewSearchCatalogIn } from "@/lib/deployment/previewSearchSettings";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import type { Uuid } from "@/lib/domain/uuid";
import {
	previewSearchTargetKey,
	resolvePreviewSearchFacts,
} from "@/lib/preview/searchSettings";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import type { AuthorizedPreviewContext } from "./previewAuthorization";
import type { SearchResultsSnapshot } from "./xpathInstances";

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const submissionKey = z.uuid();
const digestKey = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_SEARCH_DETAIL_FRAME_BYTES = 256 * 1024;

export class SearchDetailFrameTooLarge extends Error {
	constructor() {
		super(
			"This Search result contains too much text to keep for Details. You can narrow your search or enter a shorter answer.",
		);
	}
}

type Context = Extract<AuthorizedPreviewContext, { kind: "ready" }>;

interface SearchReceiptScope {
	readonly appId: string;
	readonly moduleUuid: string;
	readonly caseType: string;
	readonly submission: string;
}

/** A Search response a form reads, kept for the document it ran on: its
 * rows and answers come from that document's settings, so it is evidence
 * only for an opening or a submission of that same document. */
export interface SearchResponseScope extends SearchReceiptScope {
	/** `searchDocumentDigest` of the document the Search ran on. */
	readonly document: string;
}

/** The identity of a whole document, as a signed form opening names it
 * (`formOpeningAction.ts`, the client's `blueprintRevisionDigest`). */
export function searchDocumentDigest(doc: BlueprintDoc): string {
	return canonicalJsonDigest(toPersistableDoc(doc));
}

/** The visible prompt identities this Search actually offered and their
 * submitted values. Null is an offered but unanswered optional prompt. */
export interface SearchResultDetailAnswer {
	readonly inputUuid: Uuid;
	readonly answer: string | null;
}

/** Only a case actually offered for selection by this response can reopen
 * its Details. The primary roster includes matches the device filtered out. */
export interface SearchResultDetailCalculation {
	readonly caseId: string;
	readonly values: readonly {
		readonly columnUuid: Uuid;
		readonly value: CalculatedValue;
	}[];
}

export interface SearchResultDetailFrame {
	/** The response these Details read, kept for the document its Search ran
	 * on (`resultDocument`), which the Details read it under: an edit since
	 * leaves the frame reading the run it was kept beside. */
	readonly resultInstanceReceipt?: string;
	/** `searchDocumentDigest` of the document `resultInstanceReceipt` was
	 * kept for. */
	readonly resultDocument?: string;
	/** The query's submitted worker values, bound to this Details frame. */
	readonly inputValues?: Readonly<Record<string, string>>;
	readonly visibleCaseIds: readonly string[];
	readonly calculations?: readonly SearchResultDetailCalculation[];
	readonly answers: readonly SearchResultDetailAnswer[];
}

interface SearchResultDetailScope extends SearchReceiptScope {
	readonly previewRun: string;
}

type ReceiptAudience =
	| { readonly kind: "form"; readonly scope: SearchResponseScope }
	| { readonly kind: "detail"; readonly scope: SearchResultDetailScope };

async function withCurrentAudience<T>(
	audience: ReceiptAudience,
	context: Context,
	read: (
		key: Omit<OpeningDataKey, "contentDigest">,
		tx: QueryExecutorProvider,
	) => T | Promise<T>,
): Promise<T | undefined> {
	const { kind, scope } = audience;
	const { appId, moduleUuid, caseType, submission } = scope;
	if (
		audience.kind === "detail" &&
		!submissionKey.safeParse(audience.scope.previewRun).success
	)
		return;
	const { device, identity, sessionId } = context;
	const { projectId } = context.scope;
	if (!sessionId || !submissionKey.safeParse(submission).success) return;
	return withAppTx(
		async (tx) => {
			const access = await resolveAppScopeInTransaction(
				tx,
				appId,
				identity.actorUserId,
				"view",
			);
			if (access.projectId !== projectId) throw new AppAccessError("not_found");
			if (
				kind === "detail" &&
				(await lockCurrentProjectGrant(
					tx,
					identity.actorUserId,
					{ kind: "session", sessionId },
					[],
				)) === null
			)
				return;
			const selection = device.searchConfiguration;
			const catalog = await previewSearchCatalogIn(tx, { appId, projectId });
			const facts = resolvePreviewSearchFacts(catalog, selection?.target);
			const targetKey =
				selection?.target && previewSearchTargetKey(selection.target);
			if (
				(selection && selection.revision !== facts.revision) ||
				(targetKey &&
					!catalog.profiles.some(
						({ target }) => previewSearchTargetKey(target) === targetKey,
					))
			)
				throw new CaseSearchUnavailableError({
					kind: "search-settings-changed",
				});
			return read(
				{
					audienceDigest: canonicalJsonDigest([
						kind === "detail"
							? "nova.preview.search.detail.v1"
							: "nova.preview.search.response.v2",
						appId,
						projectId,
						identity.actorUserId,
						identity.ownerId,
						identity.personaUuid ?? null,
						sessionId,
						device.platform,
						device.androidDeviceId,
						// Detail carries raw submitted text through a language lens. The
						// form snapshot remains bound to the device's opening language.
						kind === "form" ? device.appLanguage : null,
						facts.revision,
						moduleUuid,
						caseType,
						submission,
						audience.kind === "detail"
							? audience.scope.previewRun
							: audience.scope.document,
					]),
					app: appId,
					project: projectId,
					session: sessionId,
				},
				tx,
			);
		},
		{ isolationLevel: "repeatable read" },
	);
}

function bytesDigest(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Recent Search responses use the same server-owned storage and expiry as
 * large form openings. Only the scoped content digest leaves the server. */
export async function keepSearchResult(
	scope: SearchResponseScope,
	context: Context,
	instance: SearchResultsSnapshot,
): Promise<string> {
	return keepSearchResponse({ kind: "form", scope }, context, instance);
}

type EncodedCalculation = SearchResultDetailCalculation["values"][number] & {
	readonly date?: true;
};
type DetailReceiptPart = { readonly caseId: string; readonly digest: string };
/** A worker can change languages in Details. Only the server supplies the
 * language under which it kept the original response for this frame. */
type KeptDetailFrame = SearchResultDetailFrame & {
	readonly resultLanguage?: string;
};
type EncodedDetailFrame = Omit<KeptDetailFrame, "calculations"> & {
	readonly resultParts?: readonly DetailReceiptPart[];
};
const detailResponse = z.object({
	resultInstanceReceipt: digestKey,
	resultDocument: digestKey,
	resultLanguage: z.string().min(1).max(32),
});
/** Every key `keepSearchResultDetail` writes. A frame kept in any other
 * shape is no evidence for these Details, so the worker runs Search again. */
const ENCODED_DETAIL_FRAME_KEYS: ReadonlySet<string> = new Set([
	"visibleCaseIds",
	"answers",
	"inputValues",
	"resultInstanceReceipt",
	"resultDocument",
	"resultLanguage",
	"resultParts",
] satisfies (keyof EncodedDetailFrame)[]);

/** Keep the offered roster and submitted answers once. Each case has its own
 * calculation part, so opening Details reads at most that case's values. */
export async function keepSearchResultDetail(
	scope: SearchResultDetailScope,
	context: Context,
	frame: SearchResultDetailFrame,
): Promise<string> {
	const audience = { kind: "detail", scope } as const;
	const key = await withCurrentAudience(
		audience,
		context,
		(current) => current,
	);
	if (key === undefined) throw new Error("Search response scope is missing.");
	const parts = new Map<string, Buffer>();
	const resultParts: DetailReceiptPart[] = [];
	const visible = new Set(frame.visibleCaseIds);
	for (const { caseId, values } of frame.calculations ?? []) {
		if (!visible.has(caseId)) continue;
		const bytes = await compress(
			JSON.stringify(
				values.map(({ columnUuid, value }) => ({
					columnUuid,
					value,
					...(value instanceof Date && { date: true }),
				})),
			),
		);
		const digest = bytesDigest(bytes);
		resultParts.push({ caseId, digest });
		parts.set(digest, bytes);
	}
	const root = await compress(
		encodeSearchResultDetail({
			visibleCaseIds: frame.visibleCaseIds,
			answers: frame.answers,
			...(frame.inputValues && { inputValues: frame.inputValues }),
			...(frame.resultInstanceReceipt && {
				resultInstanceReceipt: frame.resultInstanceReceipt,
				resultLanguage: context.device.appLanguage,
			}),
			...(frame.resultDocument !== undefined && {
				resultDocument: frame.resultDocument,
			}),
			...(resultParts.length > 0 && { resultParts }),
		}),
	);
	const digest = bytesDigest(root);
	parts.set(digest, root);
	await putFormOpeningDataBatch(key, parts);
	return digest;
}

/** Bound the common metadata, including JSON escaping. Calculation parts
 * are written separately and do not consume this frame's metadata budget. */
function encodeSearchResultDetail(frame: EncodedDetailFrame): string {
	const json = JSON.stringify(frame);
	if (Buffer.byteLength(json, "utf8") > MAX_SEARCH_DETAIL_FRAME_BYTES)
		throw new SearchDetailFrameTooLarge();
	return json;
}

async function keepSearchResponse(
	audience: ReceiptAudience,
	context: Context,
	value: SearchResultsSnapshot | string,
): Promise<string> {
	const key = await withCurrentAudience(
		audience,
		context,
		(current) => current,
	);
	if (key === undefined) throw new Error("Search response scope is missing.");
	const bytes = await compress(
		typeof value === "string" ? value : JSON.stringify(value),
	);
	const contentDigest = bytesDigest(bytes);
	await putFormOpeningData({ ...key, contentDigest }, bytes);
	return contentDigest;
}

export async function readKeptSearchResult(
	scope: SearchResponseScope,
	context: Context,
	receipt: string | undefined,
): Promise<SearchResultsSnapshot | undefined> {
	return (await readKeptSearchResponse(
		{ kind: "form", scope },
		context,
		receipt,
	)) as SearchResultsSnapshot | undefined;
}

/** Open only the prompt and primary result named by the originating response.
 * A direct case lookup, an old rows-only receipt and an unoffered prompt hold
 * no such read. */
export async function readKeptSearchResultDetail(
	scope: SearchResultDetailScope,
	context: Context,
	receipt: string | undefined,
	caseId: string,
	inputUuid: Uuid,
): Promise<{ readonly answer: string | null } | undefined> {
	const answers = await readKeptSearchResultDetails(
		scope,
		context,
		receipt,
		caseId,
	);
	const offered = answers?.find((row) => row.inputUuid === inputUuid);
	return offered === undefined ? undefined : { answer: offered.answer };
}

/** One authenticated read for all the prompts a selected Detail uses. */
export async function readKeptSearchResultDetails(
	scope: SearchResultDetailScope,
	context: Context,
	receipt: string | undefined,
	caseId: string,
): Promise<readonly SearchResultDetailAnswer[] | undefined> {
	return (
		await readKeptSearchResultDetailFrame(scope, context, receipt, caseId)
	)?.answers;
}

export async function readKeptSearchResultDetailFrame(
	scope: SearchResultDetailScope,
	context: Context,
	receipt: string | undefined,
	caseId: string,
): Promise<KeptDetailFrame | undefined> {
	const key = digestKey.safeParse(receipt);
	if (!key.success) return;
	return withCurrentAudience(
		{ kind: "detail", scope },
		context,
		async (audience, tx) => {
			const frame = await decodeKeptValue<EncodedDetailFrame>(
				{ ...audience, contentDigest: key.data },
				tx,
				MAX_SEARCH_DETAIL_FRAME_BYTES,
			);
			if (
				!Array.isArray(frame?.visibleCaseIds) ||
				Object.keys(frame).some(
					(name) => !ENCODED_DETAIL_FRAME_KEYS.has(name),
				) ||
				!frame.visibleCaseIds.includes(caseId)
			)
				return;
			// A partial or older response reference cannot identify its audience.
			if (
				(frame.resultInstanceReceipt !== undefined ||
					frame.resultDocument !== undefined ||
					frame.resultLanguage !== undefined) &&
				!detailResponse.safeParse(frame).success
			)
				return;
			const part = frame.resultParts?.find((row) => row.caseId === caseId);
			const values = part
				? await decodeKeptValue<readonly EncodedCalculation[]>(
						{ ...audience, contentDigest: part.digest },
						tx,
					)
				: undefined;
			if (part && values === undefined) return;
			return {
				visibleCaseIds: frame.visibleCaseIds,
				answers: frame.answers,
				...(frame.inputValues && { inputValues: frame.inputValues }),
				...(frame.resultInstanceReceipt && {
					resultInstanceReceipt: frame.resultInstanceReceipt,
					resultDocument: frame.resultDocument,
					resultLanguage: frame.resultLanguage,
				}),
				...(values && {
					calculations: [
						{
							caseId,
							values: values.map(({ columnUuid, value, date }) => ({
								columnUuid,
								value:
									date && typeof value === "string" ? new Date(value) : value,
							})),
						},
					],
				}),
			};
		},
	);
}

/** Only producer-owned, content-verified bytes are decoded. */
async function decodeKeptValue<T>(
	key: OpeningDataKey,
	tx: QueryExecutorProvider,
	maxOutputLength?: number,
): Promise<T | undefined> {
	const bytes = await getFormOpeningData(key, tx);
	if (bytes === undefined || bytesDigest(bytes) !== key.contentDigest) return;
	const json = await decompress(bytes, { maxOutputLength });
	return JSON.parse(json.toString("utf8")) as T;
}

async function readKeptSearchResponse(
	audience: ReceiptAudience,
	context: Context,
	receipt: string | undefined,
): Promise<unknown> {
	const parsed = digestKey.safeParse(receipt);
	if (!parsed.success) return;
	return withCurrentAudience(audience, context, (key, tx) =>
		decodeKeptValue({ ...key, contentDigest: parsed.data }, tx),
	);
}
