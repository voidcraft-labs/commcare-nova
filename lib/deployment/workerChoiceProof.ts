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
	type ChoiceMembership,
	type ChoicePopulation,
	choiceFilterFallback,
	choiceFilterNeedsEntry,
	choicePartition,
	choicePopulation,
	choiceProjectionMode,
	choiceTraversalColumns,
	comparisonPathPresent,
	compatibleChoicePrefixes,
	FILTER_FAILED,
	FILTER_POSSIBLE,
	FILTER_SELECTED,
	type FixtureTemplate,
	fixtureMembershipTest,
	ordinalMembership,
	type ProjectedChoices,
	possibleChoiceFixtures,
	prepareChoiceMembership,
	prepareProjectedChoices,
	projectedChoiceAnswers,
	projectedPopulation,
	unknownChoiceContext,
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
	type LookupOptionsSourceCarrier,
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
import type { XPathNode } from "@/lib/preview/xpath/runtimeValues";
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
	role: Role | "filter";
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
		reopen?: string,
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
		return membershipFor(values, reopen);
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
	id = 0,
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
		id,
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
	// Projected answers, ordinary questions and alternative indexes can
	// complete in different passes. Preserve the snapshot's question order
	// before choosing the first repair to show for the table.
	const ownerOrder = new Map<string, number>(
		sources.map(
			({ owner }, index) =>
				[
					owner.kind === "field" ? owner.fieldUuid : owner.inputUuid,
					index,
				] as const,
		),
	);
	const inSourceOrder = (issues: Finding[]) =>
		issues.sort(
			(a, b) => (ownerOrder.get(a.owner) ?? 0) - (ownerOrder.get(b.owner) ?? 0),
		);
	const [first, ...others] = possibleChoiceFixtures(table, sources);
	const initial = await checkWorkerFixture(
		doc,
		first.table,
		rows,
		options,
		first.coveringField,
	);
	if (!others.length)
		return { ...initial, issues: inSourceOrder(initial.issues) };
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
	return {
		rows: initial.rows,
		digest: canonicalJsonDigest(digests),
		issues: inSourceOrder(issues),
	};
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
	private readonly findings = new Map<string, Finding>();
	private readonly firstOrder = new Map<string, number>();
	assignment = 0;
	private readonly positions = new Map<string, Map<number, Uint32Array>>();

	add(
		owner: string,
		role: Finding["role"],
		kind: Issue,
		position: number,
		conditional = false,
	) {
		const key = JSON.stringify([owner, role, kind]);
		// The snapshot reports membership failures before projection
		// failures, and definite rows before conditional ones in each.
		const order =
			this.assignment * 4 + (role === "filter" ? 0 : 2) + Number(conditional);
		if (order < (this.firstOrder.get(key) ?? Infinity))
			this.firstOrder.set(key, order);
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

	/** Report assignments in their form order even though the worker's
	 * rows arrive one at a time. */
	ordered() {
		return [...this.findings.entries()]
			.sort(
				([a], [b]) =>
					(this.firstOrder.get(a) ?? 0) - (this.firstOrder.get(b) ?? 0),
			)
			.map(([, finding]) => finding);
	}
}

type ChoicePassPlan = ChoicePopulation | "limit";

/** Stream all finite assignments of one question together. Static
 * questions share the large-fixture pass, as do projections whose
 * answers are unknown or exceed the work limit. */
function* choicePasses(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	sources: ReturnType<typeof collectLookupOptionsSourceCarriers>,
	rowCount: number,
	fixtures?: ChoiceProjectionFixtures,
): Generator<{
	sources: readonly LookupOptionsSourceCarrier[];
	entries?: ProjectedChoices;
	status?: ReadonlyMap<LookupOptionsSourceCarrier, ChoicePassPlan>;
}> {
	const ordinary = [];
	const status = new Map<LookupOptionsSourceCarrier, ChoicePassPlan>();
	for (const carrier of sources) {
		const answers = projectedChoiceAnswers(doc, carrier, rowCount);
		if (answers.kind === "listed") {
			const entries = prepareProjectedChoices(
				doc,
				carrier,
				table,
				answers,
				fixtures,
			);
			if (entries.count) {
				yield { sources: [carrier], entries };
				continue;
			}
			// No entry reaches this question. Still check the fixture is
			// present and bind its row count to the worker receipt.
			status.set(carrier, { kind: "none" });
		} else if (answers.kind === "limit") status.set(carrier, "limit");
		else if (answers.kind === "grouped")
			status.set(carrier, answers.population);
		ordinary.push(carrier);
	}
	if (ordinary.length || !sources.length) yield { sources: ordinary, status };
}

/** Drop the partial pass before checking an owner over a superset. */
class OwnerFilterFallback extends Error {
	constructor(
		readonly owner: string,
		readonly population: ChoicePopulation,
	) {
		super("A choice filter could not establish the worker's reachable rows.");
		this.name = "OwnerFilterFallback";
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
	// Count rows before bounding answer-dependent passes through a
	// projection or a device-sensitive filter.
	if (
		rowCount === undefined &&
		(carriers.length > 1 ||
			table.columns.some((c) => c.index === "indexed") ||
			carriers.some((c) => c.projections || choiceFilterNeedsEntry(doc, c)))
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
	const release = claimExportWorkspace("workerChoices");
	try {
		for (
			let start = 0;
			start < Math.max(1, carriers.length);
			start += groupSize
		) {
			const group = carriers.slice(start, start + groupSize);
			for (const { sources, entries, status } of choicePasses(
				doc,
				table,
				group,
				rowCount ?? 0,
				options.projectionFixtures,
			)) {
				const fallbacks = new Map<string, ChoicePopulation>();
				for (;;) {
					const pending = new ChoiceOffences();
					let from: number | undefined = 0;
					let digest: string | undefined;
					try {
						do {
							const pass = await checkWorkerChoicePass(
								doc,
								table,
								rows,
								{ ...options, rowCount },
								possibleCoveringField,
								sources,
								from,
								pending,
								fallbacks,
								entries,
								status,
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
					} catch (error) {
						if (
							!(error instanceof OwnerFilterFallback) ||
							fallbacks.has(error.owner)
						)
							throw error;
						fallbacks.set(error.owner, error.population);
						continue;
					}
					digests.push(digest);
					issues.push(...pending.ordered());
					break;
				}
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

/** Capture each answer's predicate sequence before checking collisions.
 * If some rows require the device, the definite rows must also be compared
 * with them in the same equality groups. Keep no streamed cell bodies. */
async function scanChoiceAssignments(
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	options: WorkerFixtureProofOptions,
	entries: ProjectedChoices,
	db: DatabaseSync,
	fields: ReadonlySet<string | undefined>,
	template: FixtureTemplate | undefined,
) {
	const { scan, count } = entries;
	if (!scan) return;
	const size = options.rowCount;
	if (size === undefined) throw new Error("Missing the choice row count.");
	const node = streamedFixtureNode(table, carrier.predicates);
	const byOrder = new Map<
		string | undefined,
		ReturnType<NonNullable<ProjectedChoices["scan"]>>
	>();
	for (const field of fields) {
		const sequence = scan(size);
		byOrder.set(field, sequence);
		let seen = 0;
		for await (const { position, row } of orderedWorkerRows(
			db,
			table,
			field,
			rows,
			options.reopenRow,
		)) {
			seen++;
			const candidate = await node(row, template);
			for (let i = 0; i < count; i++) {
				entries.set(i);
				sequence.test(candidate, position - 1, i);
			}
		}
		if (seen !== size)
			throw new Error("The worker’s lookup rows changed during verification.");
		sequence.finish();
	}
	let fallback: ReturnType<typeof prepareWorkerMembership> | undefined;
	return {
		byOrder,
		fallback() {
			fallback ??= prepareWorkerMembership(entries.fallback(), table);
			return fallback;
		},
	};
}

async function checkWorkerChoicePass(
	doc: BlueprintDoc,
	table: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	options: WorkerFixtureProofOptions,
	possibleCoveringField: string | undefined,
	sources: readonly LookupOptionsSourceCarrier[],
	start: number,
	offences: ChoiceOffences,
	fallbacks: ReadonlyMap<string, ChoicePopulation>,
	entries?: ProjectedChoices,
	status?: ReadonlyMap<LookupOptionsSourceCarrier, ChoicePassPlan>,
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
	const entry = entries?.entry;
	const unverified = new Set<string>();
	const widenedResults = new Set<string>();
	const combinations = new Set<string>();
	let possibleOnly: "limit" | "unverified" | undefined;
	let possibleRow = false;
	function rowIssue(
		owner: string,
		role: Finding["role"],
		kind: Issue,
		position: number,
		conditional = false,
	) {
		if (
			conditional ||
			possibleOnly ||
			unverified.has(owner) ||
			(role !== "filter" && widenedResults.has(owner))
		)
			kind =
				possibleOnly === "limit" || combinations.has(owner)
					? "answer-combinations"
					: "filter-unverified";
		offences.add(owner, role, kind, position, conditional || possibleRow);
	}
	const declaredCount = options.rowCount;
	const selectors = sources.flatMap((carrier) => {
		const { owner, source } = carrier;
		const id = owner.kind === "field" ? owner.fieldUuid : owner.inputUuid;
		const planned = status?.get(carrier);
		const population =
			fallbacks.get(id) ??
			(planned && planned !== "limit"
				? planned
				: entries
					? projectedPopulation(carrier, table, entries.status)
					: choicePopulation(doc, carrier, table));
		const membership = prepareWorkerMembership(population, table);
		const retryFilter = (error: unknown): never => {
			const fallback = choiceFilterFallback(
				error,
				doc,
				carrier,
				table,
				population,
			);
			if (fallback) throw new OwnerFilterFallback(id, fallback);
			throw error;
		};
		const workerMembership = async (
			row: WorkerChoiceRow,
			position: number,
			template?: FixtureTemplate,
			reopen?: string,
		) => {
			try {
				return await membership(row, position, template, reopen);
			} catch (error) {
				return retryFilter(error);
			}
		};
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
			const staticFilter =
				(!entries ||
					(population.kind === "fixture-filter" &&
						population.uncheckedPattern)) &&
				fixtureMembershipTest(
					doc,
					carrier,
					table,
					population,
					undefined,
					options.projectionFixtures,
				);
			const filterNode =
				staticFilter &&
				streamedFixtureNode(
					table,
					population.kind === "fixture-filter"
						? population.predicates
						: carrier.predicates,
				);
			const fixtureFilter =
				staticFilter && filterNode
					? async (
							row: WorkerChoiceRow,
							template: ReturnType<LookupFixtureShape["template"]> | undefined,
						) => {
							try {
								return staticFilter(await filterNode(row, template));
							} catch (error) {
								return retryFilter(error);
							}
						}
					: undefined;
			if (
				(population.kind === "during-entry" && !fixtureFilter) ||
				(!entries && population.possibleOnly)
			)
				unverified.add(id);
			if (population.answerCombinations) combinations.add(id);
			if (population.kind === "fixture-filter" && population.widenedResult)
				widenedResults.add(id);
			const reads = [
				["value", source.valueColumnId],
				["label", source.labelColumnId],
				["sort", source.sortColumnId],
			] as const;
			return reads.flatMap(([role, read]) => {
				if (!read) return [];
				const resolved = resolveLookupRead(table, read);
				if (!resolved) {
					offences.add(id, role, "unavailable", 0);
					return [];
				}
				const expression = carrier.projections?.[role];
				const mode =
					expression &&
					choiceProjectionMode(expression, entry, planned === "limit");

				const projection =
					expression &&
					mode === "evaluate" &&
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
				return [
					{
						owner: id,
						mode,
						searchPrompt: owner.kind === "search-input",
						androidSpinner:
							carrier.androidSpinner && orderField === androidOrder,
						orderField,
						projectionNode,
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
			entries?.scan ||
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
		const scan =
			entries &&
			(await scanChoiceAssignments(
				sources[0],
				table,
				rows,
				options,
				entries,
				db,
				orderFields,
				template,
			));
		type RowSelector = (typeof selectors)[number];
		let nextSlot = 0;
		// Cache only this row and its current collision representative.
		// A projection can alternate between occurrences on every
		// assignment. Each slot belongs to this immutable row reading.
		const readRow = (row: WorkerChoiceRow) => {
			const nodes = entries && new Map<RowSelector, XPathNode>();
			const direct =
				entries && new Map<RowSelector, Awaited<ReturnType<typeof selected>>>();
			const checked =
				entries && new Map<string, Awaited<ReturnType<typeof lexical>>>();
			return {
				async choose(
					selector: RowSelector,
				): Promise<FixtureReadAtom | "ambiguous" | undefined> {
					const { projection, projectionNode } = selector;
					if (projection && projectionNode) {
						let node = nodes?.get(selector);
						if (!node) {
							node = await projectionNode(row, template);
							nodes?.set(selector, node);
						}
						return projection(row.row, node);
					}
					if (!direct) return selected(row, selector);
					if (!direct.has(selector))
						direct.set(selector, await selected(row, selector));
					return direct.get(selector);
				},
				async inspect(atom: FixtureReadAtom) {
					if (!checked || !atom.slot) return lexical(atom, row, secret);
					const slot = JSON.stringify(atom.slot);
					const prior = checked.get(slot);
					if (prior) return prior;
					const value = await lexical(atom, row, secret, ++nextSlot);
					checked.set(slot, value);
					return value;
				},
			};
		};
		for (const field of orderFields) {
			const orderedSelectors = selectors.filter((s) => s.orderField === field);
			const sequence = scan?.byOrder.get(field);
			// One finite owner and one saved value per row and assignment.
			// These identities let us reuse an exact byte comparison even
			// when the next assignment collides with a different prior row.
			const count = entries?.count ?? 1;
			const savedSlots =
				entries && new Uint32Array(count * (declaredCount ?? 0));
			// If the first possible collision arrives late, its witness
			// includes every definite row already proven byte-identical
			// in this group. Link their positions, without reopening them.
			let priorMatches: Uint32Array | undefined;
			let ordinal = 0;
			for await (const { position, row } of orderedWorkerRows(
				db,
				table,
				field,
				rows,
				options.reopenRow,
			)) {
				ordinal++;
				const current = readRow(row);
				const confirmed = savedSlots && new Set<string>();
				let reopened:
					| {
							position: number;
							row: WorkerChoiceRow;
							values: ReturnType<typeof readRow>;
					  }
					| undefined;
				let fallbackMembership:
					| Promise<ChoiceMembership | undefined>
					| undefined;
				// A static prefix has one ordinal per row, even if several
				// assignments project different labels or saved values.
				// The one prefix may also reject. Await its same result for
				// every assignment, qualifying the refusal by that answer.
				let prefix: Promise<ChoiceMembership | undefined> | undefined;
				for (let assignment = 0; assignment < count; assignment++) {
					const result = sequence?.result(position - 1, assignment);
					const uncertainFilter = (result ?? 0) & FILTER_POSSIBLE;
					const grouped =
						sequence?.hasPossibleRows(assignment) && !entries?.singleton;
					offences.assignment = assignment;
					possibleOnly = entries?.set(assignment).possibleOnly;
					possibleRow = !!uncertainFilter;
					if (uncertainFilter) possibleOnly ??= "unverified";
					const populations = new Map<
						ChoicePopulation,
						ChoiceMembership | undefined
					>();
					for (const selector of orderedSelectors) {
						const { owner, role } = selector;
						if (!populations.has(selector.population)) {
							let membership: ChoiceMembership | undefined;
							if (
								selector.population.kind === "during-entry" &&
								selector.population.mayFail
							)
								rowIssue(owner, "filter", "filter-unverified", position);
							try {
								if (result === undefined) {
									if (
										selector.population.kind === "fixture-filter" &&
										selector.population.uncheckedPattern &&
										selector.fixtureFilter
									) {
										// A finite pass has just one owner. Ordinary
										// owners share a pass but no assignments.
										if (entries) {
											prefix ??= selector.fixtureFilter(row, template);
											membership = await prefix;
										} else {
											membership = await selector.fixtureFilter(row, template);
										}
										if (membership)
											rowIssue(
												owner,
												"filter",
												"filter-unverified",
												position,
												true,
											);
									} else {
										membership = selector.fixtureFilter
											? await selector.fixtureFilter(row, template)
											: await selector.workerMembership(row, ordinal, template);
									}
								} else {
									if (result & FILTER_FAILED) {
										rowIssue(owner, "filter", "invalid-filter-path", position);
										receipt.update("invalid-filter-path");
									}
									if (result & FILTER_SELECTED) {
										if (grouped && scan) {
											fallbackMembership ??= scan.fallback()(
												row,
												position,
												template,
											);
											membership = await fallbackMembership;
										} else {
											membership = entries?.singleton
												? [String(position)]
												: ["all"];
										}
									}
								}
							} catch (error) {
								if (!fixtureFilterRefused(error)) throw error;
								rowIssue(owner, "filter", "invalid-filter-path", position);
								receipt.update("invalid-filter-path");
							}
							populations.set(selector.population, membership);
							receipt.update(
								entries
									? JSON.stringify([
											position,
											owner,
											assignment,
											possibleOnly,
											membership ?? null,
										])
									: canonicalJsonDigest([position, owner, membership ?? null]),
							);
						}
						const membership = populations.get(selector.population);
						if (!membership || selector.mode === "unread") continue;
						const unresolved = () => {
							rowIssue(owner, role, "filter-unverified", position);
							receipt.update("unverified-projection");
						};
						if (selector.mode === "limit") {
							offences.add(
								owner,
								role,
								"answer-combinations",
								position,
								possibleRow,
							);
							receipt.update("projection-limit");
							continue;
						}
						if (selector.mode === "uncertain") {
							unresolved();
							continue;
						}
						let atom: FixtureReadAtom | "ambiguous" | undefined;
						try {
							atom = await current.choose(selector);
						} catch (error) {
							if (selector.projection && unknownChoiceContext(error)) {
								unresolved();
								continue;
							}
							if (!selector.projection || !fixtureFilterRefused(error))
								throw error;
							rowIssue(owner, role, "invalid-filter-path", position);
							continue;
						}
						if (atom === "ambiguous") {
							rowIssue(owner, role, "ambiguous", position);
							receipt.update("A");
							continue;
						}
						if (!atom) {
							if (role !== "sort") rowIssue(owner, role, "blank", position);
							receipt.update("M");
							continue;
						}
						const value = await current.inspect(atom);
						receipt.update(`V${value.digest}`);
						if (role === "label" && value.allBlank) {
							rowIssue(owner, role, "blank", position);
							continue;
						}
						if (role !== "value") continue;
						if (!value.bytes) {
							rowIssue(owner, role, "blank", position);
							continue;
						}
						if (value.hasSpace) {
							rowIssue(owner, role, "whitespace", position);
							continue;
						}
						if (selector.searchPrompt && !selector.androidSpinner) continue;
						if (savedSlots)
							savedSlots[(position - 1) * count + assignment] = value.id;
						for (const group of membership) {
							const slot = keyPosition++;
							if (slot < start) continue;
							const key = createHmac("sha256", secret)
								.update(JSON.stringify([owner, field ?? null, assignment]))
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
								const priorPossible = !!(
									(sequence?.result(prior - 1, assignment) ?? 0) &
									FILTER_POSSIBLE
								);
								// Later rows can collide with both groups, so retain
								// one representative of each certainty.
								const represents = priorPossible === !!uncertainFilter;
								let identical = typeof group === "string";
								const priorId = savedSlots?.[(prior - 1) * count + assignment];
								const pair =
									priorId && value.id ? `${priorId}:${value.id}` : undefined;
								const compared = pair && confirmed?.has(pair);
								if (!compared || typeof group !== "string") {
									if (!entries || !reopened || reopened.position !== prior) {
										const earlier = await options.reopenRow(prior);
										reopened = {
											position: prior,
											row: earlier,
											values: readRow(earlier),
										};
									}
									const earlier = reopened.row;
									const representative = await reopened.values.choose(selector);
									if (!representative || representative === "ambiguous")
										throw new Error(
											"The worker’s lookup rows changed during verification.",
										);
									if (
										!compared &&
										!(await sameBytes(
											checkedTokenBytes(atom, row),
											checkedTokenBytes(representative, earlier),
										))
									)
										continue;
									if (pair) confirmed?.add(pair);
									if (typeof group !== "string") {
										const [previous] =
											(await (grouped && scan
												? scan.fallback()
												: selector.workerMembership)(
												earlier,
												prior,
												template,
												group.partition,
											)) ?? [];
										if (!previous || typeof previous === "string")
											throw new Error(
												"The worker’s lookup choices changed during verification.",
											);
										if (
											!compatibleChoicePrefixes(
												previous.prefixes,
												group.prefixes,
											)
										)
											continue;
										identical = previous.prefixes.every(
											(p, i) => p === group.prefixes[i],
										);
									}
								}
								if (represents && identical) represented = true;
								const duplicate = selector.androidSpinner
									? "android-spinner-duplicate"
									: "duplicate";
								if (grouped && !priorPossible && savedSlots) {
									const head = (prior - 1) * count + assignment;
									if (uncertainFilter && priorMatches) {
										let at = priorMatches[head];
										while (at) {
											rowIssue(owner, role, duplicate, at, true);
											at = priorMatches[(at - 1) * count + assignment];
										}
										priorMatches[head] = 0;
									} else if (!uncertainFilter && identical) {
										priorMatches ??= new Uint32Array(savedSlots.length);
										priorMatches[(position - 1) * count + assignment] =
											priorMatches[head];
										priorMatches[head] = position;
									}
								}
								for (const at of [prior, position])
									rowIssue(
										owner,
										role,
										duplicate,
										at,
										priorPossible || !!uncertainFilter,
									);
							}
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
					offences.add(selector.owner, "value", "empty-source", 0);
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
			issue.role === "filter"
				? undefined
				: issue.role === "sort"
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
			...((issue.role === "filter" ||
				issue.kind === "invalid-filter-path" ||
				issue.kind === "ambiguous") && { role: issue.role }),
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
				"Nova couldn’t verify which rows the worker can see together or whether each choice has a label and saved value.",
			],
			"answer-combinations": [
				"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
				"The choices depend on more combinations of earlier answers than Nova checks. Nova couldn’t verify which rows the worker can see together.",
			],
			"invalid-filter-path": [
				"LOOKUP_CHOICE_FILTER_INVALID_PATH",
				"The worker’s device can’t read a choice using the current filter, label, saved value or sort order.",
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
