import {
	type AppLanguageIdentity,
	parseLanguageTag,
} from "@/lib/domain/localization";
/**
 * What `read_hq_app` and `bring_in_hq_app` answer about one read of a
 * CommCare HQ app: a stop, an account or a review, with every sentence the
 * bring-in screens show, from the same copy exports, and dates as ISO text or
 * the UTC day.
 *
 * An account, or a review's lookup tables, longer than one answer is cut
 * into pages by the one pager (`../paging.ts`), each at most
 * `PAGE_LIMIT_CHARS` of JSON, below the tool's registered result ceiling. Nothing is kept between calls, so a page's
 * cursor carries the digest of the account or review it was cut from, and a
 * fresh read with another digest answers from its start rather than stitching
 * two versions of an app into one list.
 */

import { COMMCARE_SERVERS } from "@/lib/commcare/servers";
import { hqPlaceUrl } from "@/lib/deployment/hqPlaceUrl";
import type { AccountAnswer } from "@/lib/deployment/reading/answers";
import type {
	OwnerRuleChoice,
	ReadingAnswer,
	ReadingDeclarationChoice,
	ReadingKey,
	ReadingRefusal,
	ReadingReview,
	ReviewTable,
} from "@/lib/deployment/reading/types";
import { READING_ID_PATTERN } from "@/lib/deployment/reading/types";
import {
	PLATFORM_DECLARATION_LABELS,
	PLATFORM_DECLARATION_LINES,
	type Platform,
} from "@/lib/domain/platforms";
import {
	ANOTHER_SPACE_NEW_APP_LINE,
	platformOutBlock,
	READING_RESTARTED_MESSAGE,
	REVIEW_AFTER_DRIFT_LINE,
	REVIEW_CHANGE_LATER,
	REVIEW_RUNS_ON_WHY,
	REVIEW_WEB_APPS_ASKS_OFF,
	REVIEW_WEB_APPS_ASKS_ON,
	reviewAfterPublishLine,
	splitDatetimeLine,
} from "@/lib/publish/bringInCopy";
import { driftDate } from "@/lib/publish/driftReference";
import { firstPublishLines } from "@/lib/publish/firstPublishCopy";
import {
	ACCOUNT_CHECK_AGAIN_LINE,
	type CircumstanceContext,
	circumstanceBlock,
	FINDING_LABELS,
	FINDING_NEXT_STEPS,
	findingLine,
	placeLine,
} from "@/lib/publish/hqFindingCopy";
import {
	type CircumstanceFinding,
	cutFindingName,
	type Finding,
	type FindingStanding,
} from "@/lib/publish/hqFindings";
import {
	moreFindingsLine,
	READING_REFUSAL_COPY,
} from "@/lib/publish/hqReadingCopy";
import {
	KEPT_FOLLOWS_LINE,
	KEPT_LABELS,
	keptLead,
} from "@/lib/publish/keptValues";
import {
	choiceNotOffered,
	columnsBecomeText,
	HQ_TABLE_ANSWER,
	hqTableAnswerConsequence,
	hqTableAnswerGoneColumns,
	MEDIA_CHECKED_LATER,
	projectTableAnswer,
	projectTableAnswerConsequence,
	reviewChoiceBody,
	reviewChoiceTitle,
	reviewManagedPlaces,
	reviewManagedTables,
	reviewMediaAdded,
	reviewMediaLeftOut,
	reviewSameEqualTable,
} from "@/lib/publish/managedData";
import {
	OWNER_RULE_OTHERWISE,
	OWNER_RULE_WORKER_DETAIL,
	OWNER_RULE_WORKER_LABEL,
	ownerRuleBody,
	ownerRuleTitle,
	type ReviewOwnerRule,
} from "@/lib/publish/ownerRuleCopy";
import {
	addressSearchReviewLine,
	PLAN_FEATURES,
} from "@/lib/publish/planFeatures";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { BringInToolError } from "../errors";
import {
	arrayItemChars,
	cutPage,
	encodedJsonChars,
	fitPiece,
	indexedReview,
	lineParts,
	PIECE_MAX_CHARS,
	reviewedPageDigest,
	toolResultChars,
} from "../paging";
import {
	describeFirstPublish,
	type FirstPublishProjection,
} from "./deploymentProjection";
import {
	type SearchContractDetail,
	searchContractDetails,
} from "./projectSearchReview";

type Standing = FindingStanding;

/** A circumstance's three strings, as the stop screen shows them. */
export interface StopProjection {
	readonly code: string;
	readonly title: string;
	readonly body: string;
	readonly next: string;
}

/** One finding of an account, as a client reads it. */
export interface FindingProjection {
	readonly code: string;
	readonly standing: Standing;
	/** placeLine(place). */
	readonly place: string;
	/** The page of CommCare HQ that holds the place, for the user to open. */
	readonly hq_url: string | null;
	/** findingLine's sentence for a manifest finding; a circumstance's body. */
	readonly sentence: string;
	/** The name as CommCare HQ shows it, or null. */
	readonly named: string | null;
	/** A circumstance's own title and next step. */
	readonly title?: string;
	readonly next?: string;
}

/** One answer to a table's choice, as the review offers it. */
export interface TableAnswerProjection {
	readonly answer: "use-commcare-hq" | "use-project";
	readonly offered: boolean;
	readonly label: string;
	readonly lines: readonly string[];
	/** Why the answer is not offered; null where it is. */
	readonly reason: string | null;
}

/** Every physical file a declaration would remove, split losslessly when its name is long. */
export interface ReviewPublishDetail {
	readonly kind: "file-removal";
	readonly runs_only_on: ReadingReview["runsOn"][number]["runsOnlyOn"];
	readonly split_datetime: boolean;
	readonly item: number;
	readonly part: number;
	readonly parts: number;
	readonly text: string;
}
function* reviewPublishDetails(
	review: ReadingReview,
): Generator<ReviewPublishDetail> {
	for (const choice of review.runsOn) {
		for (const [item, line] of (choice.removesFiles ?? []).entries()) {
			const parts = lineParts(line, PIECE_MAX_CHARS - 256);
			for (const [i, text] of parts.entries()) {
				yield {
					kind: "file-removal",
					runs_only_on: choice.runsOnlyOn,
					split_datetime: choice.splitDatetime,
					item: item + 1,
					part: i + 1,
					parts: parts.length,
					text,
				};
			}
		}
	}
}

export interface ReviewProjection {
	readonly publish_details?: readonly ReviewPublishDetail[];
	readonly project_search_details?: readonly SearchContractDetail[];
	readonly review_digest: string | null;
	readonly app_name: string;
	readonly read_at: string;
	readonly creates: {
		readonly menus: number;
		readonly forms: number;
		readonly questions: number;
		readonly case_types: readonly string[];
		readonly languages: number;
		readonly media_files: number;
	};
	readonly runs_on: readonly {
		readonly runs_only_on: Platform | null;
		readonly split_datetime: boolean;
		readonly preselected: boolean;
		readonly label: string;
		readonly line: string;
		readonly split_line: string | null;
		/** Labels of the plan features Nova records as already in use under this choice. */
		readonly recorded_features: readonly string[];
		/** What address search in Web Apps needs of the project space under this choice, or null where no question searches. */
		readonly address_search: string | null;
		readonly confirm_before_first_upload?: readonly string[];
		/** What the first upload from Nova changes in CommCare HQ under this choice. */
		readonly first_publish: FirstPublishProjection;
	}[];
	/** Why Nova proposes the preselected choice, what the first upload will ask under it, and that it can change later. */
	readonly runs_on_notes: readonly string[];
	/** Each platform no choice runs on. */
	readonly cannot_run: readonly {
		readonly platform: Platform;
		readonly sentence: string;
		readonly features: readonly string[];
		readonly files: string | null;
	}[];
	readonly kept: {
		readonly lead: string;
		readonly labels: readonly string[];
		readonly note: string;
	};
	/** This page's lookup tables the app reads. */
	readonly tables: readonly {
		readonly tag: string;
		readonly standing: ReviewTable["standing"];
		/** The sentence for a table that asks nothing. */
		readonly sentence: string | null;
		readonly choice: null | {
			readonly title: string;
			readonly body: string;
			readonly answers: readonly TableAnswerProjection[];
		};
	}[];
	/** How many lookup tables the app reads, over every page. */
	readonly tables_total: number;
	readonly table_parts?: readonly TableReviewPart[];
	readonly case_types_total?: number;
	readonly case_type_parts?: readonly TextReviewPart[];
	readonly installations?: readonly {
		readonly profile_id: string;
		readonly name: string;
		readonly languages: readonly AppLanguageIdentity[];
		readonly practice_worker_id: string | null;
	}[];
	readonly installations_total?: number;
	/** Reassemble all parts of an exceptionally long installation, then parse its JSON. */
	readonly installation_parts?: readonly {
		item: number;
		part: number;
		parts: number;
		text: string;
	}[];
	/** The cursor of the page that holds the tables after this page's, or null on the last. */
	readonly next_page: string | null;
	readonly places: { readonly count: number; readonly sentence: string } | null;
	/** Each level whose owner rule needs the user's answer before the app can be created. */
	readonly owner_rules: readonly OwnerRuleProjection[];
	readonly media: {
		readonly sentence: string | null;
		readonly left_out: string | null;
	};
	readonly after: readonly string[];
}

/**
 * One owner rule a review asks about, as MCP lists it: the question, why the
 * places give the rule no one place, the one answer and the other way through.
 * Its answer goes in `owner_rule_choices` under `level`.
 */
export interface OwnerRuleProjection {
	readonly level: string;
	readonly title: string;
	readonly body: string;
	readonly answer: {
		readonly value: OwnerRuleChoice;
		readonly label: string;
		readonly detail: string;
	};
	readonly otherwise: string;
}

/** One owner rule of a review, as `OwnerRuleProjection` says it. */
export function ownerRuleProjection(
	rule: ReviewOwnerRule,
	domain: string,
): OwnerRuleProjection {
	return {
		level: rule.level,
		title: ownerRuleTitle(rule),
		body: ownerRuleBody(rule, domain),
		answer: {
			value: "worker",
			label: OWNER_RULE_WORKER_LABEL,
			detail: OWNER_RULE_WORKER_DETAIL,
		},
		otherwise: OWNER_RULE_OTHERWISE,
	};
}

export interface AccountProjection {
	/** The answer's counts, over every finding the read met. */
	readonly counts: {
		readonly not_yet: number;
		readonly never: number;
		readonly fix_in_hq: number;
	};
	/** The label and next step of each standing the account holds. */
	readonly labels: readonly {
		readonly standing: Standing;
		readonly label: string;
		readonly next: string;
	}[];
	readonly findings: readonly FindingProjection[];
	/** How many findings the account lists, over every page. */
	readonly total: number;
	/** The cursor of the next page, or null on the last. */
	readonly next_page: string | null;
	/** A later read may find more. On every page. */
	readonly check_again: string;
	/** Where the read met more findings than it lists. */
	readonly more: string | null;
	readonly media_checked: boolean;
	/** Where media_checked is false. */
	readonly note: string | null;
}

/** One read's answer as an MCP client reads it. */
export interface ReadingProjection {
	readonly project_id: string;
	readonly server: ReadingKey["server"];
	readonly domain: string;
	readonly hq_app_id: string;
	/** CommCare HQ's name for the app, where the read learned it. */
	readonly hq_app_name: string | null;
	readonly state: "review" | "account" | "stop";
	/**
	 * True where the call sent `page` and the fresh read is now a review or an
	 * account other than the one the page was cut from, answered from its
	 * start. False without `page`, and for a stop, which answers as itself
	 * (`pageFor`).
	 */
	readonly restarted: boolean;
	/** The restart's sentence where `restarted` is true, else null. */
	readonly message: string | null;
	/** With `review`: sent back to bring_in_hq_app, beside review.review_digest. */
	readonly reading_id?: string;
	readonly stop?: StopProjection;
	readonly account?: AccountProjection;
	readonly review?: ReviewProjection;
}

/**
 * An ISO instant as the UTC day, such as "10 November 2026": how every MCP
 * answer writes a date in a sentence, the drift and ended sentences of the
 * deployment tools included (`driftDate` with its default locale and zone).
 */
export function utcDay(iso: string): string {
	return driftDate(iso);
}

/** A name CommCare HQ holds, cut as a finding's name is, or null where it holds an empty one. */
function hqName(name: string | null): string | null {
	return name === null || name.trim() === "" ? null : cutFindingName(name);
}

/** What `circumstanceBlock` fills a block from over MCP: the server's label, the project space, the app, the UTC day. */
export function circumstanceContextFor(
	target: { readonly server: ReadingKey["server"]; readonly domain: string },
	app: string | null,
): CircumstanceContext {
	return {
		server: COMMCARE_SERVERS[target.server].label,
		space: target.domain,
		app: hqName(app),
		formatDate: utcDay,
	};
}

/** A circumstance's three strings with its code. */
export function stopProjection(
	finding: CircumstanceFinding,
	context: CircumstanceContext,
): StopProjection {
	const block = circumstanceBlock(finding, context);
	return {
		code: finding.code,
		title: block.title,
		body: block.body,
		next: block.next,
	};
}

/** CommCare HQ's name for the app, where this answer learned it. */
function appNameOf(answer: ReadingAnswer): string | null {
	switch (answer.kind) {
		case "stop":
			return null;
		case "account":
			return hqName(answer.appName);
		case "review":
			return hqName(answer.review.appName);
	}
}

// ---------------------------------------------------------------------------
// The account, a page at a time
// ---------------------------------------------------------------------------

const STANDINGS: readonly Standing[] = ["not-yet", "never", "fix-in-hq"];

/** `canonicalJsonDigest` of an account's whole listed content: its `findings` and its `more`. */
export function accountDigest(
	answer: Pick<AccountAnswer, "findings" | "more">,
): string {
	return canonicalJsonDigest({
		findings: answer.findings,
		more: answer.more,
	});
}

/** The cursor of the page that starts at `from` of the account or review `digest` names. */
function pageCursor(from: number, digest: string): string {
	return `${from}:${digest}`;
}
/** The birth approval commits every review field except its read timestamp.
 * Table choices also display the Project and HQ domain supplied by the caller.
 * Keep this presentation identity separate from the user's approval. */
export function birthPageSubject(
	reviewDigest: string,
	project: string,
	domain: string,
): string {
	return canonicalJsonDigest([
		"hq-birth-display-v1",
		reviewDigest,
		project,
		domain,
	]);
}

function reviewCursor(from: number, digest: string, readingId: string): string {
	return `${from}:${reviewedPageDigest("birth", digest, from)}:${readingId}`;
}
const LONGEST_CURSOR = reviewCursor(
	Number.MAX_SAFE_INTEGER,
	"0".repeat(64),
	"00000000-0000-7000-8000-000000000000",
);
const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** The cursor's two halves, or null for text the schema let through and no account could give. */
export function parseAccountPage(page: string): {
	readonly from: number;
	readonly digest: string;
	readonly readingId?: string;
} | null {
	const [index, digest, readingId, ...extra] = page.split(":");
	if (
		!index ||
		!digest ||
		extra.length ||
		(readingId !== undefined && !READING_ID_PATTERN.test(readingId))
	)
		return null;
	const from = Number(index);
	if (
		!Number.isSafeInteger(from) ||
		String(from) !== index ||
		from < 1 ||
		!HEX_DIGEST.test(digest)
	)
		return null;
	return { from, digest, ...(readingId && { readingId }) };
}

/**
 * What a page of a read's answer is cut from, and the digest its cursor
 * carries: an account's findings under `accountDigest`, or a review's lookup
 * tables under its review digest. Null for a stop, which no page is cut from.
 */
function* installationRowsOf(review: ReadingReview) {
	type Row = NonNullable<ReviewProjection["installations"]>[number];
	type Part = NonNullable<ReviewProjection["installation_parts"]>[number];
	for (const [item, entry] of (review.installations ?? []).entries()) {
		const row: Row = {
			profile_id: entry.key,
			name: entry.name,
			languages: entry.languages.map(parseLanguageTag),
			practice_worker_id: entry.worker ?? null,
		};
		const text = JSON.stringify(row);
		if (encodedJsonChars(row) < PIECE_MAX_CHARS) {
			yield { kind: "installation" as const, value: row };
			continue;
		}
		const pieces = lineParts(text, PIECE_MAX_CHARS - 256);
		for (const [n, text] of pieces.entries()) {
			const value: Part = { item, part: n + 1, parts: pieces.length, text };
			yield { kind: "installation-part" as const, value };
		}
	}
}

export interface TextReviewPart {
	item: number;
	part: number;
	parts: number;
	text: string;
}
export interface TableReviewPart extends TextReviewPart {
	tag?: string;
	standing: ReviewTable["standing"];
	answers: readonly {
		answer: TableAnswerProjection["answer"];
		offered: boolean;
	}[];
}
export function reviewTextParts(text: string, item: number): TextReviewPart[] {
	const pieces = lineParts(text, PIECE_MAX_CHARS - 1024);
	return pieces.map((text, i) => ({
		item,
		part: i + 1,
		parts: pieces.length,
		text,
	}));
}
export type TableReviewPiece =
	| { kind: "table"; table: ReviewProjection["tables"][number] }
	| { kind: "table-part"; fragment: TableReviewPart };
export function* tableReviewPieces(
	tables: readonly ReviewTable[],
	project: string,
	domain: string,
): Generator<TableReviewPiece> {
	for (const [item, table] of tables.entries()) {
		const row = tableProjection(table, project, domain);
		if (encodedJsonChars(row) < PIECE_MAX_CHARS) {
			yield { kind: "table", table: row };
			continue;
		}
		const answers =
			row.choice?.answers.map(({ answer, offered }) => ({ answer, offered })) ??
			[];
		for (const part of reviewTextParts(JSON.stringify(row), item))
			yield {
				kind: "table-part",
				fragment: {
					...part,
					...(encodedJsonChars(row.tag) < 512 && { tag: row.tag }),
					standing: row.standing,
					answers,
				},
			};
	}
}

/** Stop counting as soon as the catalog belongs on the pages. */
function pagesCaseCatalog(types: readonly string[]) {
	let size = 2;
	for (const [index, name] of types.entries()) {
		size += arrayItemChars(name, index);
		if (size > 4096) return true;
	}
	return false;
}

const birthReviewPieces = indexedReview(function* (
	review: ReadingReview,
	project: string,
	domain: string,
) {
	for (const value of reviewPublishDetails(review))
		yield { kind: "file" as const, value };
	if (pagesCaseCatalog(review.creates.caseTypes)) {
		for (const [item, name] of review.creates.caseTypes.entries()) {
			if (encodedJsonChars(name) < PIECE_MAX_CHARS)
				yield { kind: "case" as const, value: name };
			else
				for (const value of reviewTextParts(name, item))
					yield { kind: "case-part" as const, value };
		}
	}
	for (const row of tableReviewPieces(review.tables, project, domain)) {
		if (row.kind === "table")
			yield { kind: "table" as const, value: row.table };
		else yield { kind: "table-part" as const, value: row.fragment };
	}
	for (const value of searchContractDetails(review.projectSearches ?? []))
		yield { kind: "project-search" as const, value };
	yield* installationRowsOf(review);
});

/**
 * Where a fresh read's answer starts for a call that sent `cursor`: at the
 * cursor's index where the read is the account or review the cursor was cut
 * from; from the start and `restarted` where the app is now another account
 * or review; and null where the cursor names that very answer at an index
 * past its end, which no answer gave. A stop is never `restarted`: it says
 * nothing of the app the cursor was cut from (a refused key, CommCare HQ busy
 * or away), so it answers as itself and the cursor still pages once the read
 * gets through.
 */
export function pageFor(
	answer: ReadingAnswer,
	cursor: ReturnType<typeof parseAccountPage>,
	context: { project: string; domain: string },
): { readonly from: number; readonly restarted: boolean } | null {
	if (cursor === null) return { from: 0, restarted: false };
	if (answer.kind === "stop") return { from: 0, restarted: false };
	const birth = answer.kind === "review";
	const proof = birth
		? reviewedPageDigest(
				"birth",
				birthPageSubject(answer.reviewDigest, context.project, context.domain),
				cursor.from,
			)
		: accountDigest(answer);
	if (
		proof !== cursor.digest ||
		(birth
			? answer.readingId !== cursor.readingId
			: cursor.readingId !== undefined)
	)
		return { from: 0, restarted: true };
	const exists = birth
		? birthReviewPieces(
				answer.review,
				cutFindingName(context.project),
				context.domain,
			).has(cursor.from)
		: cursor.from < answer.findings.length;
	if (!exists) return null;
	return { from: cursor.from, restarted: false };
}

function findingProjection(
	finding: Finding,
	key: ReadingKey,
	context: CircumstanceContext,
): FindingProjection {
	const { sentence, named } = findingLine(finding);
	const base = {
		code: finding.code,
		standing: finding.standing as Standing,
		place: placeLine(finding.place),
		hq_url: hqPlaceUrl(key, finding.place),
		named,
	};
	if (finding.subject !== null) return { ...base, sentence };
	const block = circumstanceBlock(finding, context);
	return {
		...base,
		sentence: block.body,
		title: block.title,
		next: block.next,
	};
}

function accountProjection(
	answer: AccountAnswer,
	key: ReadingKey,
	context: CircumstanceContext,
	from: number,
	measure: (account: AccountProjection) => number,
): AccountProjection {
	const of: Readonly<Record<Standing, number>> = {
		"not-yet": answer.counts.notYet,
		never: answer.counts.never,
		"fix-in-hq": answer.counts.fixInHq,
	};
	const shell: AccountProjection = {
		counts: {
			not_yet: answer.counts.notYet,
			never: answer.counts.never,
			fix_in_hq: answer.counts.fixInHq,
		},
		labels: STANDINGS.filter((standing) => of[standing] > 0).map(
			(standing) => ({
				standing,
				label: FINDING_LABELS[standing],
				next: FINDING_NEXT_STEPS[standing],
			}),
		),
		findings: [],
		total: answer.findings.length,
		next_page: LONGEST_CURSOR,
		check_again: ACCOUNT_CHECK_AGAIN_LINE,
		more: answer.more > 0 ? moreFindingsLine(answer.more) : null,
		media_checked: answer.mediaChecked,
		note: answer.mediaChecked ? null : MEDIA_CHECKED_LATER,
	};
	/* The whole answer's JSON with no finding, then each finding's own JSON and
	 * the comma before it (`paging.ts::cutPage`). */
	const projected = new Map<number, FindingProjection>();
	const projectedAt = (index: number) => {
		let one = projected.get(index);
		if (one === undefined) {
			one = fitPiece(
				findingProjection(answer.findings[index] as Finding, key, context),
			);
			projected.set(index, one);
		}
		return one;
	};
	const findings: FindingProjection[] = [];
	const end = cutPage({
		count: answer.findings.length,
		from,
		shellChars: measure(shell),
		pieceChars: (index, taken) => arrayItemChars(projectedAt(index), taken),
		take: (index) => findings.push(projectedAt(index)),
	});
	return {
		...shell,
		findings,
		next_page:
			end < answer.findings.length
				? pageCursor(end, accountDigest(answer))
				: null,
	};
}

/** An account's findings, counts and paging, as `account` holds them, with no word of its files. */
export type ListedAccountProjection = Omit<
	AccountProjection,
	"media_checked" | "note"
>;

/**
 * The page of an account that starts at `from`, cut as `read_hq_app` cuts
 * one, for an account that says nothing of whether its files were checked:
 * a review of the changes made in CommCare HQ answers one of those. `measure`
 * is the JSON length of the whole answer that holds the page.
 */
export function listedAccountProjection(
	account: Pick<AccountAnswer, "findings" | "more" | "counts">,
	key: ReadingKey,
	context: CircumstanceContext,
	from: number,
	measure: (account: ListedAccountProjection) => number,
): ListedAccountProjection {
	const listed = (page: AccountProjection): ListedAccountProjection => ({
		counts: page.counts,
		labels: page.labels,
		findings: page.findings,
		total: page.total,
		next_page: page.next_page,
		check_again: page.check_again,
		more: page.more,
	});
	/* The files' two keys are cut from every page, the one measured included,
	 * so what they would hold never reaches a client or the page's size. */
	return listed(
		accountProjection(
			{ kind: "account", appName: null, mediaChecked: true, ...account },
			key,
			context,
			from,
			(page) => measure(listed(page)),
		),
	);
}

// ---------------------------------------------------------------------------
// The review
// ---------------------------------------------------------------------------

/** Labels of the plan features Nova records as already in use under a choice. */
function recordedFeatureLabels(
	choice: ReadingDeclarationChoice,
): readonly string[] {
	return choice.recordedFeatures.flatMap((key) =>
		key.kind === "plan-feature" ? [PLAN_FEATURES[key.subject].label] : [],
	);
}

/** That the first upload asks before changing Web Apps under `choice`, or null where it asks nothing. */
function firstUploadAsks(
	review: ReadingReview,
	choice: ReadingDeclarationChoice,
): string | null {
	const runsInWebApps = choice.runsOnlyOn !== "android";
	if (!runsInWebApps && review.webAppsOnInHq) return REVIEW_WEB_APPS_ASKS_OFF;
	if (runsInWebApps && !review.webAppsOnInHq) return REVIEW_WEB_APPS_ASKS_ON;
	return null;
}

/** One table of a review, as `review.tables` holds it: its standing, its sentence, or its choice. */
export function tableProjection(
	table: ReviewTable,
	project: string,
	domain: string,
): ReviewProjection["tables"][number] {
	const { choice } = table;
	const base = { tag: table.tag, standing: table.standing };
	switch (table.standing) {
		case "new":
		case "same-managed":
			return {
				...base,
				sentence: reviewManagedTables([table.tag], domain),
				choice: null,
			};
		case "same-equal":
			return {
				...base,
				sentence: reviewSameEqualTable(table.tag, project, domain),
				choice: null,
			};
		case "choice": {
			if (choice === null)
				throw new Error(
					`The lookup table ${table.tag} stands as a choice in the review and carries none. A table whose standing is "choice" always carries what differs and each answer's offer. Look at lib/deployment/reading/projectData::projectDataReview.`,
				);
			const fromHq = choice.options["use-commcare-hq"];
			const own = choice.options["use-project"];
			const hqLines = [
				hqTableAnswerConsequence(project, table.tag, choice.apps),
				...(fromHq.offered
					? [
							columnsBecomeText(fromHq.retypedColumns),
							hqTableAnswerGoneColumns(choice.apps, fromHq.goneColumns),
						]
					: []),
			].filter((line): line is string => line !== null);
			return {
				...base,
				sentence: null,
				choice: {
					title: reviewChoiceTitle(table.tag, project, choice),
					body: reviewChoiceBody(table.tag, project, domain, choice),
					answers: [
						{
							answer: "use-commcare-hq",
							offered: fromHq.offered,
							label: HQ_TABLE_ANSWER,
							lines: hqLines,
							reason: fromHq.offered ? null : choiceNotOffered(fromHq, project),
						},
						{
							answer: "use-project",
							offered: own.offered,
							label: projectTableAnswer(project),
							lines: [projectTableAnswerConsequence(project, domain)],
							reason: own.offered ? null : choiceNotOffered(own, project),
						},
					],
				},
			};
		}
	}
}

/**
 * A review with its lookup tables from `from`, as many as keep the whole
 * answer (`measure`) under `PAGE_LIMIT_CHARS`, and always one, so following
 * the cursors reaches the end: the tables are paged as an account's findings
 * are (`accountProjection`).
 */
function reviewProjection(
	review: ReadingReview,
	reviewDigest: string,
	pageSubject: string,
	readingId: string,
	project: string,
	domain: string,
	from: number,
	measure: (review: ReviewProjection) => number,
): ReviewProjection {
	const preselected = review.runsOn.find((choice) => choice.preselected);
	if (preselected === undefined)
		throw new Error(
			"A review answered with no preselected way to run. A review offers at least one, exactly one of them preselected. Look at lib/deployment/reading/gather.ts::gatherReading.",
		);
	const asks = firstUploadAsks(review, preselected);
	const pieces = birthReviewPieces(review, project, domain);
	const pagedCases = pagesCaseCatalog(review.creates.caseTypes);
	const hasFiles = review.runsOn.some((choice) =>
		Boolean(choice.removesFiles?.length),
	);
	const shell: ReviewProjection = {
		...(hasFiles && { publish_details: [] }),
		...(review.projectSearches?.length && { project_search_details: [] }),
		review_digest: reviewDigest,
		app_name: cutFindingName(review.appName),
		read_at: review.readAt,
		creates: {
			menus: review.creates.menus,
			forms: review.creates.forms,
			questions: review.creates.questions,
			case_types: pagedCases ? [] : review.creates.caseTypes,
			languages: review.creates.languages.length,
			media_files: review.creates.mediaFiles,
		},
		runs_on: review.runsOn.map((choice) => ({
			runs_only_on: choice.runsOnlyOn,
			split_datetime: choice.splitDatetime,
			preselected: choice.preselected,
			label: PLATFORM_DECLARATION_LABELS[choice.runsOnlyOn ?? "both"],
			line: PLATFORM_DECLARATION_LINES[choice.runsOnlyOn ?? "both"],
			split_line: choice.splitDatetime
				? splitDatetimeLine(review.datetimeQuestions)
				: null,
			recorded_features: recordedFeatureLabels(choice),
			address_search: choice.addressSearch?.length
				? addressSearchReviewLine(domain)
				: null,
			...(choice.installationPlanChecks?.length && {
				confirm_before_first_upload: choice.installationPlanChecks.map(
					(id) => PLAN_FEATURES[id].label,
				),
			}),
			first_publish: describeFirstPublish(
				firstPublishLines(choice.firstPublish, "review"),
			),
		})),
		runs_on_notes: [
			REVIEW_RUNS_ON_WHY[review.runsOnWhy],
			...(asks === null ? [] : [asks]),
			REVIEW_CHANGE_LATER,
		],
		cannot_run: review.platformsOut.map((entry) => {
			const block = platformOutBlock(entry);
			/* A platform only files keep the app off is said by the files' sentence alone. */
			const sentence = block.lead ?? block.files;
			if (sentence === null)
				throw new Error(
					`The review keeps the app off ${entry.platform} for no feature and no file. A platform is kept out for at least one of the two. Look at lib/deployment/reading/gather.ts::gatherReading.`,
				);
			return {
				platform: entry.platform,
				sentence,
				features: block.features,
				files: block.lead === null ? null : block.files,
			};
		}),
		kept: {
			lead: keptLead(utcDay(review.readAt), review.kept.length > 0),
			labels: review.kept.map((id) => KEPT_LABELS[id]),
			note: KEPT_FOLLOWS_LINE,
		},
		tables: [],
		tables_total: review.tables.length,
		...(pagedCases && {
			case_types_total: review.creates.caseTypes.length,
			case_type_parts: [],
		}),
		...(review.installations?.length && {
			installations: [],
			installation_parts: [],
			installations_total: review.installations.length,
		}),
		next_page: LONGEST_CURSOR,
		places:
			review.places === null
				? null
				: {
						count: review.places.count,
						sentence: reviewManagedPlaces(review.places.count, domain),
					},
		owner_rules: review.ownerRules.map((rule) =>
			ownerRuleProjection(rule, domain),
		),
		media: {
			sentence:
				review.creates.mediaFiles > 0
					? reviewMediaAdded(review.creates.mediaFiles, project)
					: null,
			left_out:
				review.mediaLeftOut > 0
					? reviewMediaLeftOut(review.mediaLeftOut)
					: null,
		},
		after: [
			reviewAfterPublishLine(domain),
			REVIEW_AFTER_DRIFT_LINE,
			ANOTHER_SPACE_NEW_APP_LINE,
		],
	};

	const tables: ReviewProjection["tables"][number][] = [];
	const shown: ReviewPublishDetail[] = [];
	const searchDetails: SearchContractDetail[] = [];
	const tableParts: TableReviewPart[] = [];
	const caseTypes: string[] = [];
	const caseParts: TextReviewPart[] = [];
	const installations: NonNullable<
		ReviewProjection["installations"]
	>[number][] = [];
	const installationParts: NonNullable<
		ReviewProjection["installation_parts"]
	>[number][] = [];
	const end = cutPage({
		count: pieces.has,
		from,
		shellChars: measure({ ...shell, table_parts: [] }),
		pieceChars: (index) => arrayItemChars(pieces.get(index).value, 1),
		take: (index) => {
			const piece = pieces.get(index);
			switch (piece.kind) {
				case "file":
					shown.push(piece.value);
					break;
				case "case":
					caseTypes.push(piece.value);
					break;
				case "case-part":
					caseParts.push(piece.value);
					break;
				case "table":
					tables.push(piece.value);
					break;
				case "project-search":
					searchDetails.push(piece.value);
					break;
				case "table-part":
					tableParts.push(piece.value);
					break;
				case "installation":
					installations.push(piece.value);
					break;
				case "installation-part":
					installationParts.push(piece.value);
					break;
			}
		},
	});

	return {
		...shell,
		tables,
		...(tableParts.length && { table_parts: tableParts }),
		...(pagedCases && {
			creates: { ...shell.creates, case_types: caseTypes },
			case_type_parts: caseParts,
		}),
		...(hasFiles && { publish_details: shown }),
		...(searchDetails.length > 0 && { project_search_details: searchDetails }),
		...(review.installations?.length && {
			installations,
			installation_parts: installationParts,
		}),
		review_digest: pieces.has(end) ? null : reviewDigest,
		next_page: pieces.has(end)
			? reviewCursor(end, pageSubject, readingId)
			: null,
	};
}

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

/** One read's answer as an MCP client reads it. */
export function describeReading(
	answer: ReadingAnswer,
	key: ReadingKey,
	options: {
		/** The first finding or table of the page: 0 unless the call sent a `page` that still stands. */
		readonly from: number;
		/** True where the call sent a `page` and the app is no longer what that page was cut from. */
		readonly restarted: boolean;
		/** The name of the Project the app is added to, which the review's sentences name. */
		readonly project: string;
		/**
		 * The whole answer this reading goes out in, where it is part of a larger
		 * one (`bring_in_hq_app`'s `changed` and `check_failed`): a page is cut
		 * against that answer's text, never against the reading's alone.
		 */
		readonly envelope?: (projected: ReadingProjection) => unknown;
	},
): ReadingProjection {
	const wrap = options.envelope ?? ((projected) => projected);
	const appName = appNameOf(answer);
	const context = circumstanceContextFor(key, appName);
	const project = cutFindingName(options.project);
	const head = {
		project_id: key.projectId,
		server: key.server,
		domain: key.domain,
		hq_app_id: key.remoteAppId,
		hq_app_name: appName,
		state: answer.kind,
		restarted: options.restarted,
		message: options.restarted ? READING_RESTARTED_MESSAGE : null,
	};
	switch (answer.kind) {
		case "stop":
			return { ...head, stop: stopProjection(answer.finding, context) };
		case "account":
			return {
				...head,
				account: accountProjection(
					answer,
					key,
					context,
					options.from,
					(account) => toolResultChars(wrap({ ...head, account })),
				),
			};
		case "review":
			return {
				...head,
				reading_id: answer.readingId,
				review: reviewProjection(
					answer.review,
					answer.reviewDigest,
					birthPageSubject(answer.reviewDigest, options.project, key.domain),
					answer.readingId,
					project,
					key.domain,
					options.from,
					(review) =>
						toolResultChars(
							wrap({ ...head, reading_id: answer.readingId, review }),
						),
				),
			};
	}
}

/** How each refusal reaches a client: its error tag, and whether it names the Project. */
const READING_REFUSAL_ERRORS = {
	no_project_access: { errorType: "permission_denied", namesProject: true },
	invalid_input: { errorType: "invalid_input", namesProject: false },
	name_missing: { errorType: "invalid_input", namesProject: false },
	choice_not_offered: { errorType: "invalid_input", namesProject: false },
	choice_missing: { errorType: "invalid_input", namesProject: false },
	table_opening_day: { errorType: "bring_in_refused", namesProject: false },
	project_changed: { errorType: "bring_in_refused", namesProject: false },
	app_unavailable: { errorType: "bring_in_refused", namesProject: false },
	session_ended: { errorType: "permission_denied", namesProject: false },
	publish_in_flight: { errorType: "bring_in_refused", namesProject: false },
} as const satisfies Record<
	ReadingRefusal,
	{
		readonly errorType: BringInToolError["errorType"];
		readonly namesProject: boolean;
	}
>;

/** The tool error for one refusal of a read or a create, worded as the screen words it. */
export function mapReadingRefusal(
	refusal: ReadingRefusal,
	projectId: string,
): BringInToolError {
	const { errorType, namesProject } = READING_REFUSAL_ERRORS[refusal];
	return new BringInToolError(errorType, READING_REFUSAL_COPY[refusal], {
		refusal,
		...(namesProject && { projectId }),
	});
}
