import {
	hqWorkerRow,
	hqWorkerValueReader,
} from "@/lib/commcare/lookup/hqFixtureText";
import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ApiError } from "@/lib/apiError";
import { fixtureFilterRefused } from "@/lib/commcare/lookup/choiceFixtureSelection";
import {
	type ChoiceProjectionFixtures,
	compileChoiceProjection,
} from "@/lib/commcare/lookup/choiceProjection";
import {
	ANSWER_COMBINATIONS_EXCEEDED,
	ChoiceAnswerLimitReached,
	type ChoiceFormEntry,
	type ChoiceMembership,
	type ChoicePopulation,
	choicePartition,
	choicePopulation,
	choiceTraversalColumns,
	comparisonPathPresent,
	compatibleChoicePrefixes,
	type FixtureTemplate,
	fixtureMembershipTest,
	ordinalMembership,
	possibleChoiceFixtures,
	prepareChoiceMembership,
	projectedAnswersWithinLimit,
	projectedChoiceAnswers,
	projectedChoiceEntries,
	projectionReadsAnswer,
} from "@/lib/commcare/lookup/choiceReachability";
import {
	lookupReadCandidates,
	lookupReadFilter,
	lookupReadPosition,
	type ResolvedLookupRead,
	resolveLookupRead,
} from "@/lib/commcare/lookup/read";
import {
	type FixtureAttribute,
	type FixtureReadAtom,
	LookupFixtureShape,
	workerFixtureAtoms,
} from "@/lib/commcare/lookup/row";
import { ANDROID_SPINNER_DUPLICATE_MESSAGE } from "@/lib/commcare/lookup/searchAddressChoices";
import {
	type FixtureAtomBytes,
	readFixtureSlotText,
} from "@/lib/commcare/lookup/streamFixture";
import { lookupTableManagedInDomain } from "@/lib/commcare/lookup/xmlText";
import {
	type ValidationErrorCode,
	validationError,
} from "@/lib/commcare/validator/errors";
import {
	collectLookupOptionsSourceCarriers,
	describeLookupOptionsSourceOwner,
} from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpression } from "@/lib/domain/expression/walk";
import type { LookupRead } from "@/lib/domain/lookupRead";
import { readColumnId, readMemberIds } from "@/lib/domain/lookupRead";
import { claimExportWorkspace } from "@/lib/export/artifacts/capacity";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { deviceLookupRowNode } from "@/lib/preview/engine/xpathInstances";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { orderedWorkerRows } from "./workerChoiceOrder";

/** A row and its pinned streaming atoms in one authenticated worker reading.
 * Ordinals are local to this reading. They are never HQ row identities. */
export interface WorkerChoiceRow {
	row: LookupFixtureRow;
	read?: FixtureAtomBytes;
}
type Role = "value" | "label" | "sort";
type Issue =
	| "index-unobserved"
	| "filter-unverified"
	| "answer-combinations"
	| "invalid-filter-path"
	| "unavailable"
	| "empty-source"
	| "blank"
	| "whitespace"
	| "ambiguous"
	| "android-spinner-duplicate"
	| "duplicate";
interface Finding {
	owner: string;
	role: Role;
	kind: Issue;
	count: number;
	firstPositions: number[];
}
type Selector = { read: LookupRead; resolved: ResolvedLookupRead };
async function* body(atom: FixtureReadAtom, row: WorkerChoiceRow) {
	const external =
		atom.slot === undefined
			? undefined
			: row.read?.({ slot: atom.slot, text: atom.text });
	if (external) {
		yield* external;
		return;
	}
	const text = atom.text;
	for (let start = 0; start < text.length; ) {
		let end = Math.min(text.length, start + 8192);
		const last = text.charCodeAt(end - 1);
		if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
		yield Buffer.from(text.slice(start, end), "utf8");
		start = end;
	}
}
/** Compare bytes from the same immutable reading even when their transfer
 * chunks divide a multibyte character at different positions. */
async function sameBytes(
	left: AsyncIterable<Uint8Array>,
	right: AsyncIterable<Uint8Array>,
) {
	const a = left[Symbol.asyncIterator](),
		b = right[Symbol.asyncIterator]();
	let ca: Uint8Array = new Uint8Array(0),
		cb: Uint8Array = new Uint8Array(0);
	let doneA = false,
		doneB = false;
	try {
		for (;;) {
			while (!ca.length && !doneA) {
				const next = await a.next();
				doneA = !!next.done;
				if (!next.done) ca = next.value;
			}
			while (!cb.length && !doneB) {
				const next = await b.next();
				doneB = !!next.done;
				if (!next.done) cb = next.value;
			}
			if (!ca.length || !cb.length) return doneA && doneB;
			const n = Math.min(ca.length, cb.length);
			if (
				!Buffer.from(ca.buffer, ca.byteOffset, n).equals(
					Buffer.from(cb.buffer, cb.byteOffset, n),
				)
			)
				return false;
			ca = ca.subarray(n);
			cb = cb.subarray(n);
		}
	} finally {
		await Promise.all([a.return?.(), b.return?.()]);
	}
}

async function* selectedAtoms(
	row: WorkerChoiceRow,
	s: Selector,
): AsyncGenerator<FixtureReadAtom> {
	const wanted = lookupReadPosition(s.read),
		filter = lookupReadFilter(s.read);
	let position = 0;
	for (const item of lookupReadCandidates(row.row, s.read, s.resolved)) {
		if (
			item.predicate &&
			filter !== undefined &&
			!(await sameBytes(
				body(item.predicate, row),
				body({ slot: item.predicate.slot, text: filter }, { row: row.row }),
			))
		)
			continue;
		position++;
		if ((wanted === undefined || position === wanted) && item.output) {
			yield item.output;
		}
		if (position === wanted) break;
	}
}
async function selected(row: WorkerChoiceRow, selector: Selector) {
	let found: FixtureReadAtom | undefined;
	for await (const atom of selectedAtoms(row, selector)) {
		if (found) return "ambiguous";
		found = atom;
	}
	return found;
}

/** Hash the text Core compares without materializing a streamed cell.
 * For elements, retain the hash through the last non-trimmed byte. XML's
 * ASCII edge whitespace never occupies part of a UTF-8 multibyte sequence. */
async function comparedKey(
	atom: FixtureReadAtom,
	row: WorkerChoiceRow,
	read: LookupRead,
) {
	const hash = createHash("sha256");
	const trim =
		typeof read === "string" || ("columnId" in read && !read.propertyId);
	let leading = trim;
	let end = hash.copy();
	for await (const bytes of body(atom, row)) {
		let start = 0;
		while (leading && start < bytes.length && bytes[start] <= 32) start++;
		if (start === bytes.length) continue;
		leading = false;
		let stop = bytes.length;
		if (trim) while (stop > start && bytes[stop - 1] <= 32) stop--;
		hash.update(bytes.subarray(start, stop));
		if (stop > start) end = hash.copy();
		hash.update(bytes.subarray(stop));
	}
	return end.digest("hex");
}

function prepareWorkerMembership(
	population: ChoicePopulation,
	table: LookupTableDefinition,
) {
	if (population.kind === "ordinal")
		return async (_row: WorkerChoiceRow, position: number) =>
			ordinalMembership(population, position);
	if (population.kind !== "filtered")
		return async () => (population.kind === "none" ? undefined : ["all"]);
	const comparingText = population.conditions.some(
		(c) => c.kind === "prefix" || c.kind === "suffix" || c.kind === "substring",
	);
	const membershipFor = prepareChoiceMembership(
		population.conditions,
		comparingText
			? undefined
			: (text) => createHash("sha256").update(text).digest("hex"),
		population.gates,
	);
	const selectors = population.conditions.map((condition) => ({
		condition,
		read: condition.read,
		resolved: resolveLookupRead(table, condition.read),
	}));
	return async (
		row: WorkerChoiceRow,
		_position: number,
		template?: FixtureTemplate,
	): Promise<ChoiceMembership | undefined> => {
		const values: (string[] | undefined)[] = [];
		for (const { condition, read, resolved } of selectors) {
			if (!resolved || !comparisonPathPresent(condition, resolved, template)) {
				values.push(undefined);
				continue;
			}
			const keys: string[] = [];
			for await (const atom of selectedAtoms(row, {
				read,
				resolved,
			})) {
				keys.push(
					comparingText
						? await readFixtureSlotText(atom, row.read)
						: await comparedKey(atom, row, read),
				);
				if (condition.indexedFirst || keys.length === 2) break;
			}
			values.push(keys);
		}
		return membershipFor(values);
	};
}
/** Load only the data the predicates read. Code, label and order always use
 * their streaming readers. A positional query needs no cell bodies. */
function streamedFixtureNode(
	table: LookupTableDefinition,
	expressions: readonly Expression[],
) {
	const bodies = new Set<string>(),
		properties = new Set<string>();
	const columns = new Set<string>(),
		attributes = new Set<string>();
	for (const predicate of expressions)
		walkExpression(predicate, {
			visitTerm(term) {
				if (term.kind !== "table-column") return;
				const column = readColumnId(term.columnId);
				if (column) {
					columns.add(column);
					if (
						typeof term.columnId === "string" ||
						!("propertyId" in term.columnId && term.columnId.propertyId)
					)
						bodies.add(column);
					for (const member of readMemberIds(term.columnId))
						properties.add(member);
				} else if (
					typeof term.columnId !== "string" &&
					"attributeId" in term.columnId
				)
					attributes.add(term.columnId.attributeId);
			},
		});
	const indexed = table.columns
		.filter((c) => c.index === "indexed")
		.map((c) => c.wireName);
	const used = {
		rowElementName: table.tag,
		hq: table.hq,
		columns: table.columns
			.filter((c) => columns.has(c.id))
			.map((c) => ({
				...c,
				properties: c.properties?.filter((p) => properties.has(p.id)),
			})),
		attributes: table.attributes?.filter((a) => attributes.has(a.id)),
	};

	return async (
		row: WorkerChoiceRow,
		template: ReturnType<LookupFixtureShape["template"]> | undefined,
	) => {
		const text = (atom: FixtureReadAtom | FixtureAttribute) =>
			readFixtureSlotText(atom, row.read);

		async function details(items: Iterable<FixtureAttribute>) {
			const values: Record<string, string> = Object.create(null);
			for (const item of items) values[item.name] = await text(item);
			return values;
		}
		const atoms = workerFixtureAtoms(used, row.row),
			children = [];
		for (const child of atoms.children)
			children.push({
				name: child.name,
				value:
					child.slot.kind !== "attribute" && bodies.has(child.slot.columnId)
						? await text(child)
						: "",
				attributes: await details(child.attributes),
			});
		return deviceLookupRowNode(
			{
				name: atoms.name,
				children,
				attributes: await details(atoms.attributes),
			},
			template,
			table.columns.every((c) => c.index === undefined),
			indexed,
		);
	};
}
/** The caller compares only codes already checked for interior whitespace. At a
 * transfer boundary a valid element token can therefore discard padding from
 * each end of the chunk. Attributes keep every byte. */
function tokenPart(atom: FixtureReadAtom, bytes: Uint8Array) {
	let start = 0,
		end = bytes.length;
	if (atom.slot?.kind === "cell" || atom.slot?.kind === "occurrence") {
		while (start < end && bytes[start] <= 32) start++;
		while (end > start && bytes[end - 1] <= 32) end--;
	}
	return bytes.subarray(start, end);
}
async function* checkedTokenBytes(atom: FixtureReadAtom, row: WorkerChoiceRow) {
	for await (const part of body(atom, row)) yield tokenPart(atom, part);
}
async function lexical(
	atom: FixtureReadAtom,
	row: WorkerChoiceRow,
	secret: Buffer,
) {
	const hash = createHash("sha256"),
		key = createHmac("sha256", secret);
	const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
	let bytes = 0,
		allBlank = true,
		hasSpace = false,
		pendingPadding = false;
	const scan = (text: string) => {
		if (text.trim() !== "") allBlank = false;
	};
	for await (const part of body(atom, row)) {
		const token = tokenPart(atom, part);
		if (token.length) {
			if (bytes && (pendingPadding || token.byteOffset > part.byteOffset))
				hasSpace = true;
			if (token.some((b) => b === 9 || b === 10 || b === 13 || b === 32))
				hasSpace = true;
			pendingPadding =
				token.byteOffset + token.length < part.byteOffset + part.length;
			bytes += token.length;
			key.update(token);
		} else if (part.length && bytes) pendingPadding = true;
		hash.update(part);
		scan(decoder.decode(part, { stream: true }));
	}
	scan(decoder.decode());
	return {
		bytes,
		allBlank,
		hasSpace,
		digest: hash.digest("hex"),
		key: key.digest(),
	};
}

/** Validate each complete worker fixture and the rows its choice lists offer
 * together before install or publish. The disk-backed temporary index holds only per-operation keyed
 * digests and positions. Every potential duplicate is compared byte for byte
 * by reopening the representative row in the same authenticated reading. */
export async function verifyWorkerChoices(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	options: {
		workerBinding: string;
		hqDelivery?: boolean;
		projectionFixtures?: ChoiceProjectionFixtures;
		rowCount?: number;
		reopenRow: (oneBasedPosition: number) => Promise<WorkerChoiceRow>;
	},
) {
	if (options.hqDelivery || table.hq?.managedBy === "commcare-hq") {
		const sourceRows = rows,
			reopen = options.reopenRow;
		const worker = (item: WorkerChoiceRow): WorkerChoiceRow => ({
			row: hqWorkerRow(table, item.row),
			read: hqWorkerValueReader(item.read),
		});
		rows = async function* () {
			for await (const item of sourceRows()) yield worker(item);
		};
		options = { ...options, reopenRow: async (p) => worker(await reopen(p)) };
	}
	const sources = collectLookupOptionsSourceCarriers(doc).filter(
		(c) => c.source.tableId === table.id,
	);
	const [first, ...others] = possibleChoiceFixtures(table, sources);
	const initial = await checkWorkerFixture(
		doc,
		first.table,
		rows,
		options,
		first.coveringField,
	);
	if (!others.length) return initial;
	const differs = new Set<string>();
	const digests = [initial.digest];
	for (const other of others) {
		const alternative = await checkWorkerFixture(
			doc,
			other.table,
			rows,
			options,
			other.coveringField,
		);
		if (initial.rows !== alternative.rows)
			throw new Error("The worker’s lookup rows changed during verification.");
		const owners = new Set(
			[...initial.issues, ...alternative.issues].map((issue) => issue.owner),
		);
		for (const owner of owners) {
			if (differs.has(owner)) continue;
			if (
				canonicalJsonDigest(initial.issues.filter((i) => i.owner === owner)) !==
				canonicalJsonDigest(alternative.issues.filter((i) => i.owner === owner))
			)
				differs.add(owner);
		}
		digests.push(alternative.digest);
	}
	const issues = initial.issues.filter((i) => !differs.has(i.owner));
	for (const owner of differs)
		issues.push({
			owner,
			role: "value",
			kind: "index-unobserved",
			count: 1,
			firstPositions: [],
		});
	return { rows: initial.rows, digest: canonicalJsonDigest(digests), issues };
}

type WorkerFixtureProofOptions = {
	workerBinding: string;
	projectionFixtures?: ChoiceProjectionFixtures;
	rowCount?: number;
	reopenRow: (oneBasedPosition: number) => Promise<WorkerChoiceRow>;
};

// Leave room in the 32 MiB workspace for B-tree pages. A larger table is
// checked in overlapping passes. Every representative admitted in a pass
// is compared with all later values, including those past its window.
const REPRESENTATIVES_PER_PASS = 262_144;

class ChoiceOffences {
	readonly findings = new Map<string, Finding>();
	private readonly positions = new Map<string, Map<number, Uint32Array>>();

	add(owner: string, role: Role, kind: Issue, position: number) {
		const key = JSON.stringify([owner, role, kind]);
		let chunks = this.positions.get(key);
		if (!chunks) {
			chunks = new Map();
			this.positions.set(key, chunks);
		}
		const chunkNumber = Math.floor(position / 4096);
		let bits = chunks.get(chunkNumber);
		if (!bits) {
			bits = new Uint32Array(128);
			chunks.set(chunkNumber, bits);
		}
		const word = (position % 4096) >>> 5;
		const mask = 1 << (position % 32);
		if (bits[word] & mask) return;
		bits[word] |= mask;
		const finding = this.findings.get(key) ?? {
			owner,
			role,
			kind,
			count: 0,
			firstPositions: [],
		};
		finding.count++;
		if (position > 0) {
			finding.firstPositions.push(position);
			finding.firstPositions.sort((a, b) => a - b);
			if (finding.firstPositions.length > 5) finding.firstPositions.pop();
		}
		this.findings.set(key, finding);
	}
}

/** Each assignment has a distinct set of co-offered values. Stream an
 * entire assignment before advancing its form instance. Static questions
 * share the existing bounded pass over large worker fixtures, as does a
 * choice whose label, value or sort reads answers Nova does not list, or more
 * combinations of them than one check makes: that part is left unread. */
function* choicePasses(
	doc: BlueprintDoc,
	sources: ReturnType<typeof collectLookupOptionsSourceCarriers>,
	rowCount: number,
) {
	const ordinary = [];
	for (const carrier of sources) {
		const answers = projectedChoiceAnswers(doc, carrier);
		if (
			answers.kind === "listed" &&
			projectedAnswersWithinLimit(answers, rowCount)
		)
			for (const entry of projectedChoiceEntries(doc, carrier, answers))
				yield { sources: [carrier], entry };
		else ordinary.push(carrier);
	}
	if (ordinary.length || !sources.length)
		yield { sources: ordinary, entry: undefined };
}

/** A pass reached the limit of answer combinations for one owner's filter. */
class OwnerAnswerLimitReached extends Error {
	constructor(readonly owner: string) {
		super("A choice filter reached its limit of earlier-answer combinations.");
		this.name = "OwnerAnswerLimitReached";
	}
}

async function checkWorkerFixture(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	options: WorkerFixtureProofOptions,
	possibleCoveringField?: string,
) {
	if (!options.workerBinding)
		throw new Error("Choose a verified worker before checking their choices.");
	const carriers = collectLookupOptionsSourceCarriers(doc).filter(
		(c) => c.source.tableId === table.id,
	);
	let rowCount = options.rowCount;
	// The row count also bounds the combinations of earlier answers a row
	// projection enumerates.
	if (
		rowCount === undefined &&
		(carriers.length > 1 ||
			table.columns.some((c) => c.index === "indexed") ||
			carriers.some((c) => c.projections))
	) {
		rowCount = 0;
		for await (const _row of rows()) rowCount++;
	}
	const groupSize = Math.max(
		1,
		Math.floor(REPRESENTATIVES_PER_PASS / Math.max(1, rowCount ?? 1)),
	);
	const digests: string[] = [];
	const issues: Finding[] = [];
	// Owners whose filter reached the limit of answer combinations: their
	// rows are checked again as a superset.
	const exceeded = new Set<string>();
	const release = claimExportWorkspace("workerChoices");
	try {
		for (
			let start = 0;
			start < Math.max(1, carriers.length);
			start += groupSize
		) {
			const group = carriers.slice(start, start + groupSize);
			for (;;) {
				const offences = new ChoiceOffences();
				const passDigests: string[] = [];
				try {
					for (const { sources, entry } of choicePasses(
						doc,
						group,
						rowCount ?? 0,
					)) {
						let from: number | undefined = 0;
						let digest: string | undefined;
						do {
							const pass = await checkWorkerChoicePass(
								doc,
								table,
								rows,
								{ ...options, rowCount },
								possibleCoveringField,
								sources,
								from,
								offences,
								exceeded,
								entry,
							);
							if (
								(digest !== undefined && digest !== pass.digest) ||
								(rowCount !== undefined && rowCount !== pass.rows)
							)
								throw new Error(
									"The worker’s lookup rows changed during verification.",
								);
							digest = pass.digest;
							rowCount = pass.rows;
							from = pass.nextStart;
						} while (from !== undefined);
						passDigests.push(digest);
					}
				} catch (error) {
					if (
						!(error instanceof OwnerAnswerLimitReached) ||
						exceeded.has(error.owner)
					)
						throw error;
					exceeded.add(error.owner);
					continue;
				}
				digests.push(...passDigests);
				issues.push(...offences.findings.values());
				break;
			}
		}
		return {
			rows: rowCount ?? 0,
			digest: canonicalJsonDigest(digests),
			issues,
		};
	} finally {
		release();
	}
}

async function checkWorkerChoicePass(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	options: WorkerFixtureProofOptions,
	possibleCoveringField: string | undefined,
	sources: ReturnType<typeof collectLookupOptionsSourceCarriers>,
	start: number,
	offences: ChoiceOffences,
	exceeded: ReadonlySet<string>,
	entry?: ChoiceFormEntry,
) {
	const receipt = createHash("sha256").update(
		canonicalJsonDigest([
			options.workerBinding,
			table,
			sources.map(
				({ owner, source, predicates, projections, androidSpinner }) => [
					owner,
					androidSpinner ?? false,
					source,
					predicates,
					projections ?? null,
				],
			),
		]),
	);
	const unverified = new Set<string>();
	const combinations = new Set<string>();
	function issue(owner: string, role: Role, kind: Issue, position: number) {
		if (
			unverified.has(owner) &&
			kind !== "empty-source" &&
			kind !== "unavailable" &&
			kind !== "invalid-filter-path"
		)
			kind = combinations.has(owner)
				? "answer-combinations"
				: "filter-unverified";
		offences.add(owner, role, kind, position);
	}
	const declaredCount = options.rowCount;
	const selectors = sources.flatMap((carrier) => {
		const { owner, source } = carrier;
		const id = owner.kind === "field" ? owner.fieldUuid : owner.inputUuid;
		const population: ChoicePopulation = entry
			? { kind: "fixture-filter", predicates: carrier.predicates }
			: exceeded.has(id)
				? ANSWER_COMBINATIONS_EXCEEDED
				: choicePopulation(doc, carrier, table);
		const workerMembership = prepareWorkerMembership(population, table);
		const orderDependent =
			population.kind === "ordinal"
				? !!population.positions
				: population.kind === "fixture-filter" ||
					population.kind === "closed-answers" ||
					population.kind === "during-entry";
		const orders = orderDependent
			? choiceTraversalColumns(
					doc,
					carrier,
					table,
					declaredCount ?? 0,
					possibleCoveringField,
				)
			: [undefined];
		const androidOrder =
			carrier.androidSpinner && orderDependent
				? choiceTraversalColumns(
						doc,
						carrier,
						table,
						declaredCount ?? 0,
						possibleCoveringField,
						["android"],
					)[0]
				: undefined;
		return orders.flatMap((orderField) => {
			const staticFilter = fixtureMembershipTest(
				doc,
				carrier,
				table,
				population,
				entry,
				options.projectionFixtures,
			);
			const filterNode =
				staticFilter && streamedFixtureNode(table, carrier.predicates);
			const fixtureFilter =
				staticFilter && filterNode
					? async (
							row: WorkerChoiceRow,
							template: ReturnType<LookupFixtureShape["template"]> | undefined,
						) => {
							try {
								return staticFilter(await filterNode(row, template));
							} catch (error) {
								if (error instanceof ChoiceAnswerLimitReached)
									throw new OwnerAnswerLimitReached(id);
								throw error;
							}
						}
					: undefined;
			if (
				(population.kind === "during-entry" && !fixtureFilter) ||
				("possibleOnly" in population && population.possibleOnly)
			)
				unverified.add(id);
			if (population.kind === "during-entry" && population.answerCombinations)
				combinations.add(id);
			const reads = [
				["value", source.valueColumnId],
				["label", source.labelColumnId],
				["sort", source.sortColumnId],
			] as const;
			return reads.flatMap(([role, read]) => {
				if (!read) return [];
				const resolved = resolveLookupRead(table, read);
				if (!resolved) {
					issue(id, role, "unavailable", 0);
					return [];
				}
				const expression = carrier.projections?.[role];
				// Without an answer, a part that reads one is left unread: only
				// the rows' filter runs for it.
				const unread =
					!entry &&
					expression !== undefined &&
					projectionReadsAnswer(expression);
				const projection =
					expression &&
					!unread &&
					compileChoiceProjection(
						doc,
						carrier,
						table,
						role,
						expression,
						entry,
						options.projectionFixtures,
					);
				const projectionNode =
					expression && streamedFixtureNode(table, [expression]);
				const choose = unread
					? undefined
					: projection && projectionNode
						? async (
								row: WorkerChoiceRow,
								template:
									| ReturnType<LookupFixtureShape["template"]>
									| undefined,
							) => projection(row.row, await projectionNode(row, template))
						: (row: WorkerChoiceRow) => selected(row, { read, resolved });
				return [
					{
						owner: id,
						searchPrompt: owner.kind === "search-input",
						androidSpinner:
							carrier.androidSpinner && orderField === androidOrder,
						orderField,
						choose,
						projection,
						role,
						read,
						resolved,
						population,
						fixtureFilter,
						workerMembership,
					},
				];
			});
		});
	});
	let position = 0;
	let keyPosition = 0;
	let added = 0;
	let nextStart: number | undefined;
	const db = new DatabaseSync("");
	try {
		const secret = randomBytes(32);
		db.exec(
			"PRAGMA page_size=4096; PRAGMA max_page_count=8192; PRAGMA temp.page_size=4096; PRAGMA temp.max_page_count=8192; PRAGMA journal_mode=OFF; PRAGMA cache_size=-1024; CREATE TABLE seen(key BLOB, position INTEGER, PRIMARY KEY(key,position)) WITHOUT ROWID; BEGIN",
		);
		const next = db.prepare(
			"SELECT position FROM seen WHERE key=? AND position>? ORDER BY position LIMIT 1",
		);
		const add = db.prepare("INSERT INTO seen VALUES(?,?)");
		let template: ReturnType<LookupFixtureShape["template"]> | undefined;
		if (
			selectors.some(
				(selector) =>
					selector.fixtureFilter ||
					selector.projection ||
					selector.population.kind === "filtered",
			)
		) {
			const fixture = { ...table, rowElementName: table.tag };
			const shape = new LookupFixtureShape(
				table.columns.some((c) => c.index === "indexed"),
			);
			for await (const row of rows()) shape.observe(fixture, row.row);
			template = shape.template();
		}
		const orderFields = new Set(selectors.map((s) => s.orderField));
		if (!orderFields.size) orderFields.add(undefined);
		for (const field of orderFields) {
			const orderedSelectors = selectors.filter((s) => s.orderField === field);
			let ordinal = 0;
			for await (const { position, row } of orderedWorkerRows(
				db,
				table,
				field,
				rows,
				options.reopenRow,
			)) {
				ordinal++;
				const populations = new Map<
					ChoicePopulation,
					ChoiceMembership | undefined
				>();
				for (const selector of orderedSelectors) {
					const { owner, role } = selector;
					if (!populations.has(selector.population)) {
						let membership: ChoiceMembership | undefined;
						try {
							membership = selector.fixtureFilter
								? await selector.fixtureFilter(row, template)
								: await selector.workerMembership(row, ordinal, template);
						} catch (error) {
							if (!fixtureFilterRefused(error)) throw error;
							issue(owner, role, "invalid-filter-path", position);
							receipt.update("invalid-filter-path");
						}
						populations.set(selector.population, membership);
						receipt.update(
							canonicalJsonDigest([position, owner, membership ?? null]),
						);
					}
					const membership = populations.get(selector.population);
					const choose = selector.choose;
					if (!membership || !choose) continue;
					let atom: FixtureReadAtom | "ambiguous" | undefined;
					try {
						atom = await choose(row, template);
					} catch (error) {
						if (!selector.projection || !fixtureFilterRefused(error))
							throw error;
						issue(owner, role, "invalid-filter-path", position);
						continue;
					}
					if (atom === "ambiguous") {
						issue(owner, role, "ambiguous", position);
						receipt.update("A");
						continue;
					}
					if (!atom) {
						if (role !== "sort") issue(owner, role, "blank", position);
						receipt.update("M");
						continue;
					}
					const value = await lexical(atom, row, secret);
					receipt.update(`V${value.digest}`);
					if (role === "label" && value.allBlank) {
						issue(owner, role, "blank", position);
						continue;
					}
					if (role !== "value") continue;
					if (!value.bytes) {
						issue(owner, role, "blank", position);
						continue;
					}
					if (value.hasSpace) {
						issue(owner, role, "whitespace", position);
						continue;
					}
					if (selector.searchPrompt && !selector.androidSpinner) continue;
					for (const group of membership) {
						const slot = keyPosition++;
						if (slot < start) continue;
						const key = createHmac("sha256", secret)
							.update(JSON.stringify([owner, field ?? null]))
							.update(choicePartition(group))
							.update(value.key)
							.digest();
						let represented = false;
						let prior = 0;
						for (;;) {
							const hit = next.get(key, prior);
							if (!hit) {
								if (!represented) {
									if (added < REPRESENTATIVES_PER_PASS) {
										add.run(key, position);
										added++;
									} else nextStart ??= slot;
								}
								break;
							}
							prior = Number(hit.position);
							const earlier = await options.reopenRow(prior);
							const representative = await choose(earlier, template);
							if (!representative || representative === "ambiguous")
								throw new Error(
									"The worker’s lookup rows changed during verification.",
								);
							if (
								!(await sameBytes(
									checkedTokenBytes(atom, row),
									checkedTokenBytes(representative, earlier),
								))
							)
								continue;
							if (typeof group !== "string") {
								const earlierGroups = await selector.workerMembership(
									earlier,
									prior,
									template,
								);
								const previous = earlierGroups?.find(
									(g) => choicePartition(g) === group.partition,
								);
								if (!previous || typeof previous === "string")
									throw new Error(
										"The worker’s lookup choices changed during verification.",
									);
								if (
									!compatibleChoicePrefixes(previous.prefixes, group.prefixes)
								)
									continue;
								if (previous.prefixes.every((p, i) => p === group.prefixes[i]))
									represented = true;
							} else represented = true;
							for (const at of [prior, position])
								issue(
									owner,
									role,
									selector.androidSpinner
										? "android-spinner-duplicate"
										: "duplicate",
									at,
								);
						}
					}
				}
			}
			if (declaredCount !== undefined && ordinal !== declaredCount)
				throw new Error(
					"The worker’s lookup rows changed during verification.",
				);
			position = ordinal;
		}
		if (!position)
			for (const selector of selectors)
				if (selector.role === "value")
					issue(selector.owner, "value", "empty-source", 0);
		return {
			rows: position,
			digest: receipt.update(String(position)).digest("hex"),
			nextStart,
		};
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"errcode" in error &&
			error.errcode === 13
		)
			throw new ApiError(
				"The choice check ran out of temporary space for this worker’s data. You can reduce the rows assigned to this worker or the number of choice lists that use this table.",
				413,
			);
		throw error;
	} finally {
		db.close();
	}
}

export function workerChoiceFindings(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	checked: Awaited<ReturnType<typeof verifyWorkerChoices>>,
) {
	const carriers = collectLookupOptionsSourceCarriers(doc);
	const owners = new Map<string, (typeof carriers)[number]>(
		carriers.map(
			(c) =>
				[
					c.owner.kind === "field" ? c.owner.fieldUuid : c.owner.inputUuid,
					c,
				] as const,
		),
	);
	const managedInDomain = lookupTableManagedInDomain(table);
	return checked.issues.map((issue) => {
		const carrier = owners.get(issue.owner);
		if (!carrier) throw new Error("Missing owner of a verified choice list.");
		const owner = describeLookupOptionsSourceOwner(carrier.owner);
		const source = carrier.source;
		const read =
			issue.role === "sort"
				? source.sortColumnId
				: issue.role === "label"
					? source.labelColumnId
					: source.valueColumnId;
		const column = read && resolveLookupRead(table, read);
		const details = {
			tableId: table.id,
			tableName: table.name,
			tableTag: table.tag,
			...(managedInDomain && { managedInDomain }),
			...(column && { columnLabel: column.label }),
			...(column?.column && { columnId: column.column.id }),
			...(column?.member && { memberId: column.member.id }),
			offendingRowCount: String(issue.count),
			offendingRowPositions: issue.firstPositions.join(","),
			...(issue.kind === "answer-combinations" && { reason: issue.kind }),
		};
		const findings: Record<Issue, [ValidationErrorCode, string]> = {
			"index-unobserved": [
				"LOOKUP_CHOICE_INDEX_UNOBSERVED",
				"The choices depend on the table's indexes. You can reconnect to its project space to check the current worker fixture.",
			],
			"filter-unverified": [
				"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
				"Nova could not verify which rows a worker can reach together.",
			],
			"answer-combinations": [
				"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
				"Its filter reads more combinations of earlier answers than Nova checks, so Nova could not verify which rows a worker can reach together.",
			],
			"invalid-filter-path": [
				"LOOKUP_CHOICE_FILTER_INVALID_PATH",
				"The choice filter reads a path the worker's device cannot evaluate.",
			],
			unavailable: [
				"LOOKUP_WORKER_SOURCE_UNAVAILABLE",
				"The choice list refers to a column or detail that is unavailable.",
			],
			"empty-source": [
				"LOOKUP_SELECT_SOURCE_EMPTY",
				"The worker receives no rows for this choice list.",
			],
			ambiguous: [
				"LOOKUP_SELECT_SOURCE_AMBIGUOUS",
				"A selected detail supplies several values in the same row.",
			],
			"android-spinner-duplicate": [
				"LOOKUP_SEARCH_ANDROID_DUPLICATE",
				ANDROID_SPINNER_DUPLICATE_MESSAGE,
			],
			duplicate: [
				"LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
				"Several choices a worker can see together share a saved value.",
			],
			whitespace: [
				"LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE",
				"A saved choice value contains spaces, tabs or line breaks.",
			],
			blank:
				issue.role === "label"
					? [
							"LOOKUP_SELECT_SOURCE_LABEL_BLANK",
							"A choice has no visible label.",
						]
					: [
							"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
							"A choice has no saved value.",
						],
		};
		const [code, problem] = findings[issue.kind];
		const positions = issue.firstPositions.length
			? ` Affected rows include ${issue.firstPositions.join(", ")}.`
			: "";
		const remedy =
			issue.kind === "index-unobserved"
				? ""
				: managedInDomain
					? ` You can review the choices and source rows in ${managedInDomain} on CommCare HQ.`
					: " You can review the choices and source rows in Project data.";
		return validationError(
			code,
			carrier.location.scope,
			`${owner} uses “${table.name}”. ${problem}${positions}${remedy}`,
			carrier.location,
			details,
		);
	});
}
