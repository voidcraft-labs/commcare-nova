/**
 * Row-dependent validity for lookup-backed select sources.
 *
 * The rows-free commit validator proves identity and typing; only the export
 * boundary sees rows, so this module owns the checks a definition snapshot
 * cannot prove. Check the rows offered together after assignment and filtering:
 *
 * - a missing or empty value cell, and any value containing XML whitespace
 *   (`U+0009`, `U+000A`, `U+000D`, `U+0020`) — a select value is an XML
 *   token, and a multi-select answer joins tokens with spaces;
 * - duplicate values after scalar lexicalization, by exact code-point
 *   equality of restored text (element edges trimmed, attributes intact); and
 * - a missing label or one whose lexicalized value trims to empty. The check
 *   never alters the emitted label; duplicate labels stay valid; and
 * - a table with no rows at all. CommCare checks an itemset's path before it
 *   reads it, and a path that reaches no row is refused outright
 *   (`ItemSetUtils.populateDynamicChoices`, and for a Search prompt
 *   `RemoteQuerySessionManager.populateItemSetChoices`), so the question or
 *   the Search screen does not open on a device. A filter that leaves no
 *   choice over rows that exist is fine: the path still reaches a row.
 *
 * Findings aggregate per select and check kind so a 5,000-row table cannot
 * flood the verdict; details carry the offending 1-based row positions
 * (capped) alongside exact row ids.
 */

import {
	collectLookupOptionsSourceCarriers,
	describeLookupOptionsSourceOwner,
	type LookupOptionsSourceCarrier,
} from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { readColumnId, readMemberIds } from "@/lib/domain/lookupRead";
import type {
	LookupFixtureDataSnapshot,
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { deviceLookupRowNode } from "@/lib/preview/engine/xpathInstances";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { type ValidationError, validationError } from "../validator/errors";
import { fixtureFilterRefused } from "./choiceFixtureSelection";
import { type ChoiceRole, compileChoiceProjection } from "./choiceProjection";
import {
	type ChoiceMembership,
	type ChoicePopulation,
	choiceFilterFallback,
	choiceMemberships,
	choicePartition,
	choicePopulation,
	choiceProjectionMode,
	choiceTraversalColumns,
	compatibleChoicePrefixes,
	FILTER_FAILED,
	FILTER_POSSIBLE,
	FILTER_SELECTED,
	fixtureMembershipTest,
	ordinalMembership,
	type ProjectedChoices,
	possibleChoiceFixtures,
	prepareProjectedChoices,
	projectedChoiceAnswers,
	projectedPopulation,
	unknownChoiceContext,
} from "./choiceReachability";
import { orderedFixtureRows } from "./fixtureIteration";
import { hqWorkerRow } from "./hqFixtureText";
import {
	deviceAtomText,
	lookupReadNodes,
	type ResolvedLookupRead,
	resolveLookupRead,
} from "./read";
import { LookupFixtureShape, workerFixtureRow } from "./row";
import { ANDROID_SPINNER_DUPLICATE_MESSAGE } from "./searchAddressChoices";
import { lookupTableManagedInDomain } from "./xmlText";

const XML_WHITESPACE = /[\t\n\r ]/;
const MAX_REPORTED_POSITIONS = 5;

interface RowOffence {
	readonly position: number;
	readonly rowId: string;
}

function offenceDetails(
	offences: readonly RowOffence[],
	count = offences.length,
): {
	offendingRowCount: string;
	offendingRowPositions: string;
	offendingRowIds: string;
} {
	const reported = offences.slice(0, MAX_REPORTED_POSITIONS);
	return {
		offendingRowCount: String(count),
		offendingRowPositions: reported.map((o) => String(o.position)).join(","),
		offendingRowIds: reported.map((o) => o.rowId).join(","),
	};
}

/**
 * The last sentence of a `LOOKUP_SELECT_SOURCE_*` finding over a table
 * CommCare HQ manages in `domain`. Project data refuses every edit to such a
 * table, so the sentence sends the person to change its rows where they are
 * kept (`change`: what to do there) or to have the choice list read
 * something else (`alternative`).
 */
export function selectSourceManagedRemedy(
	domain: string,
	change: "add rows to it" | "change those rows",
	alternative:
		| "another table for its choices"
		| "another value column"
		| "another label column",
): string {
	return `CommCare HQ manages this table in ${domain}. You can ${change} there, then refresh Nova's copy on the table's page, or choose ${alternative}.`;
}

/** The last sentence of a row finding: the remedy in Project data for a
 * table Nova manages, the managed one for a table CommCare HQ manages. */
function rowRemedy(
	managedInDomain: string | undefined,
	ownRemedy: string,
	alternative: "another value column" | "another label column",
): string {
	return managedInDomain === undefined
		? `${ownRemedy} or choose ${alternative}.`
		: selectSourceManagedRemedy(
				managedInDomain,
				"change those rows",
				alternative,
			);
}

function lookupFindingTarget(
	read: LookupOptionsSourceCarrier["source"]["valueColumnId"],
) {
	const columnId = readColumnId(read),
		members = readMemberIds(read);
	return {
		...(columnId && { columnId }),
		...(members.length && { memberId: members[0] }),
	};
}

export function lookupChoiceBaseFindings(args: {
	readonly source: LookupOptionsSourceCarrier["source"];
	readonly location: LookupOptionsSourceCarrier["location"];
	readonly owner: string;
	readonly table: LookupTableDefinition;
	readonly rows: readonly LookupFixtureRow[];
	/** Zero-based fixture positions that the question offers together. */
	readonly positions?: Iterable<number>;
	readonly memberships?: ReadonlyMap<number, ChoiceMembership>;
	/** In a check of uncertain rows, an already checked definite row is
	 * only a witness to a collision with an uncertain one. */
	readonly possibleRows?: ReadonlySet<number>;
	/** Search prompt views key their options by the saved answer. */
	readonly searchPrompt?: boolean;
	readonly androidSpinner?: boolean;
	readonly projections?: Partial<
		Record<ChoiceRole, (row: LookupFixtureRow) => string | undefined | null>
	>;
	/** Parts that read an earlier answer whose values Nova does not list.
	 * Their text is unknown without the answer, so nothing is said of it. */
	readonly unread?: ReadonlySet<ChoiceRole>;
	readonly valueColumn: ResolvedLookupRead;
	readonly labelColumn: ResolvedLookupRead;
}): ValidationError[] {
	const { source, location, owner, table, rows, valueColumn, labelColumn } =
		args;
	type ReadOffences = Map<
		ChoiceRole,
		{
			column: ResolvedLookupRead;
			rows: RowOffence[];
		}
	>;
	const invalidPaths: ReadOffences = new Map();
	const ambiguous: ReadOffences = new Map();
	const blankValues: RowOffence[] = [];
	const whitespaceValues: RowOffence[] = [];
	const blankLabels: RowOffence[] = [];
	const positionsByValue = new Map<string, RowOffence[]>();

	const checkRow = (index: number) => {
		const row = rows[index];
		if (!row)
			throw new Error(
				`The selected lookup row ${index + 1} is outside its fixture.`,
			);
		const offence = { position: index + 1, rowId: row.id };
		const witness = args.possibleRows && !args.possibleRows.has(index);
		const scalar = (
			read: LookupOptionsSourceCarrier["source"]["valueColumnId"],
			resolved: ResolvedLookupRead,
		) => {
			const nodes = lookupReadNodes(row, read, resolved);
			const first = nodes.next();
			if (first.done) return "";
			if (!nodes.next().done) return undefined;
			return deviceAtomText(first.value);
		};
		// A refusal in one expression does not erase evidence from the
		// other columns. Keep each problem with the read that failed.
		const project = (
			role: ChoiceRole,
			read: typeof source.valueColumnId,
			resolved: ResolvedLookupRead,
		) => {
			if (args.unread?.has(role)) return null;
			const selected = args.projections?.[role];
			const report = (issues: ReadOffences) => {
				if (witness) return;
				const group = issues.get(role);
				if (!group) issues.set(role, { column: resolved, rows: [offence] });
				else group.rows.push(offence);
			};
			try {
				const text = selected ? selected(row) : scalar(read, resolved);
				if (text !== undefined) return text;
				report(ambiguous);
			} catch (error) {
				if (!fixtureFilterRefused(error)) throw error;
				report(invalidPaths);
			}
			return null;
		};
		const value = project("value", source.valueColumnId, valueColumn);
		const label = witness
			? null
			: project("label", source.labelColumnId, labelColumn);
		const sort = source.sortColumnId;
		const sortResolved = sort && resolveLookupRead(table, sort);
		if (!witness && sort && sortResolved) project("sort", sort, sortResolved);
		if (value === null) {
			// Unknown without the answer.
		} else if (value === "") {
			if (!witness) blankValues.push(offence);
		} else if (XML_WHITESPACE.test(value)) {
			if (!witness) whitespaceValues.push(offence);
		} else if (!args.searchPrompt || args.androidSpinner) {
			const seen = positionsByValue.get(value);
			if (seen === undefined) positionsByValue.set(value, [offence]);
			else seen.push(offence);
		}

		if (label !== null && label.trim().length === 0) blankLabels.push(offence);
	};
	if (args.positions) {
		for (const index of args.positions) checkRow(index);
	} else for (let i = 0; i < rows.length; i++) checkRow(i);

	const duplicateOffences: RowOffence[] = [];
	const duplicateValues: string[] = [];
	for (const [value, offences] of positionsByValue) {
		if (offences.length < 2) continue;
		if (!args.memberships) {
			duplicateValues.push(value);
			for (const offence of offences) duplicateOffences.push(offence);
			continue;
		}
		const representatives = new Map<string, RowOffence>();
		const prefixGroups = new Map<
			string,
			{ prefixes: readonly string[]; offence: RowOffence }[]
		>();
		const conflicts = new Set<RowOffence>();
		const possible = args.possibleRows;
		const relevant = (a: RowOffence, b: RowOffence) =>
			!possible || possible.has(a.position - 1) || possible.has(b.position - 1);
		for (const offence of offences) {
			const membership = args.memberships.get(offence.position - 1);
			if (!membership) continue;
			for (const group of membership) {
				const key = choicePartition(group);
				if (typeof group !== "string") {
					const peers = prefixGroups.get(key) ?? [];
					let identical = false;
					for (const peer of peers) {
						if (!relevant(peer.offence, offence)) continue;
						if (!compatibleChoicePrefixes(peer.prefixes, group.prefixes))
							continue;
						conflicts.add(peer.offence);
						conflicts.add(offence);
						if (peer.prefixes.every((p, i) => p === group.prefixes[i]))
							identical = true;
					}
					if (!identical) peers.push({ prefixes: group.prefixes, offence });
					prefixGroups.set(key, peers);
					continue;
				}
				const prior = representatives.get(key);
				if (prior) {
					if (!relevant(prior, offence)) continue;
					conflicts.add(prior);
					conflicts.add(offence);
				} else representatives.set(key, offence);
			}
		}
		if (conflicts.size) {
			duplicateValues.push(value);
			for (const offence of offences)
				if (conflicts.has(offence)) duplicateOffences.push(offence);
		}
	}
	if (args.possibleRows)
		duplicateOffences.sort((a, b) => a.position - b.position);

	const managedInDomain = lookupTableManagedInDomain(table);
	const baseDetails = {
		tableId: table.id as string,
		tableTag: table.tag,
		tableName: table.name,
		...(managedInDomain !== undefined && { managedInDomain }),
	};

	const errors: ValidationError[] = [];
	const readProblem = (
		role: ChoiceRole,
		column: ResolvedLookupRead,
		offences: RowOffence[],
	) => ({
		...baseDetails,
		role,
		columnLabel: column.label,
		...(column.column && { columnId: column.column.id }),
		...(column.member && { memberId: column.member.id }),
		...offenceDetails(offences),
	});
	for (const [role, { column, rows }] of invalidPaths)
		errors.push(
			validationError(
				"LOOKUP_CHOICE_FILTER_INVALID_PATH",
				location.scope,
				`The device can’t read a choice for ${owner} from “${table.name}”. You can check the label, saved value and sort order against the earlier answers and source rows they use.`,
				location,
				readProblem(role, column, rows),
			),
		);
	for (const [role, { column, rows }] of ambiguous)
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_AMBIGUOUS",
				location.scope,
				`${owner} reads more than one value per row in “${table.name}”. You can choose a position or a detail that matches one value.`,
				location,
				readProblem(role, column, rows),
			),
		);
	if (blankValues.length > 0) {
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_VALUE_BLANK",
				location.scope,
				`${owner} builds its choices from lookup table "${table.name}", using "${valueColumn.label}" as the saved value, but ${blankValues.length} row(s) leave that column blank (row ${blankValues[0].position} first). ${rowRemedy(managedInDomain, "Fill in those rows", "another value column")}`,
				location,
				{
					...baseDetails,
					...lookupFindingTarget(source.valueColumnId),
					columnLabel: valueColumn.label,
					...offenceDetails(blankValues),
				},
			),
		);
	}
	if (whitespaceValues.length > 0) {
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_VALUE_WHITESPACE",
				location.scope,
				`${owner} builds its choices from lookup table "${table.name}", using "${valueColumn.label}" as the saved value, but ${whitespaceValues.length} row(s) contain spaces, tabs, or line breaks there (row ${whitespaceValues[0].position} first). A saved choice value cannot contain whitespace. ${rowRemedy(managedInDomain, "Tidy those rows", "another value column")}`,
				location,
				{
					...baseDetails,
					...lookupFindingTarget(source.valueColumnId),
					columnLabel: valueColumn.label,
					...offenceDetails(whitespaceValues),
				},
			),
		);
	}
	if (duplicateOffences.length > 0) {
		errors.push(
			validationError(
				args.androidSpinner
					? "LOOKUP_SEARCH_ANDROID_DUPLICATE"
					: "LOOKUP_SELECT_SOURCE_VALUE_DUPLICATE",
				location.scope,
				args.androidSpinner
					? ANDROID_SPINNER_DUPLICATE_MESSAGE
					: `${owner} builds its choices from lookup table "${table.name}", using "${valueColumn.label}" as the saved value, but ${duplicateValues.length} value(s) appear in more than one row (for example "${duplicateValues[0]}"). ${rowRemedy(managedInDomain, "Make the values unique", "another value column")}`,
				location,
				{
					...baseDetails,
					...lookupFindingTarget(source.valueColumnId),
					columnLabel: valueColumn.label,
					duplicateValueCount: String(duplicateValues.length),
					firstDuplicateValue: duplicateValues[0],
					...offenceDetails(duplicateOffences),
				},
			),
		);
	}
	if (blankLabels.length > 0) {
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_LABEL_BLANK",
				location.scope,
				`${owner} builds its choices from lookup table "${table.name}", using "${labelColumn.label}" as the label, but ${blankLabels.length} row(s) leave that column blank (row ${blankLabels[0].position} first). ${rowRemedy(managedInDomain, "Fill in those rows", "another label column")}`,
				location,
				{
					...baseDetails,
					...lookupFindingTarget(source.labelColumnId),
					columnLabel: labelColumn.label,
					...offenceDetails(blankLabels),
				},
			),
		);
	}
	return errors;
}

function emptySourceFinding(
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
): ValidationError {
	const owner = describeLookupOptionsSourceOwner(carrier.owner);
	const opens =
		carrier.owner.kind === "field" ? "the question" : "its Search screen";
	const managedInDomain = lookupTableManagedInDomain(table);
	const remedy =
		managedInDomain === undefined
			? `Add rows to "${table.name}" in Project data, or choose another table for its choices.`
			: selectSourceManagedRemedy(
					managedInDomain,
					"add rows to it",
					"another table for its choices",
				);
	return validationError(
		"LOOKUP_SELECT_SOURCE_EMPTY",
		carrier.location.scope,
		`${owner} builds its choices from lookup table "${table.name}", which has no rows, so a device won't open ${opens}. ${remedy}`,
		carrier.location,
		{
			tableId: table.id as string,
			tableTag: table.tag,
			tableName: table.name,
			...(managedInDomain !== undefined && { managedInDomain }),
			ownerKind: carrier.owner.kind,
			...(carrier.owner.kind === "search-input" && {
				inputName: carrier.owner.inputName,
				inputLabel: carrier.owner.inputLabel,
			}),
		},
	);
}

/**
 * Validate every persisted lookup-backed select against the fixture
 * snapshot's complete rows. A source whose table is absent from the
 * snapshot is skipped here, and so are the rows of one whose columns are,
 * since the structural validator owns those findings
 * (`LOOKUP_TABLE_NOT_AVAILABLE`, `LOOKUP_COLUMN_NOT_AVAILABLE`) and emission
 * never runs while they stand. A table with no rows is reported whatever its
 * columns.
 */
export function lookupSelectSourceRowFindings(
	doc: BlueprintDoc,
	snapshot: LookupFixtureDataSnapshot,
	verifiedSources?: ReadonlyMap<string, readonly ValidationError[]>,
	hqDelivery = false,
): ValidationError[] {
	const tablesById = new Map(
		snapshot.definitions.map((table) => [table.id, table]),
	);
	const errors: ValidationError[] = [];
	const delivered = new Map<string, readonly LookupFixtureRow[]>();
	const verifiedTables = new Set<string>();
	for (const table of snapshot.definitions) {
		const observed = verifiedSources?.get(table.id);
		if (
			observed &&
			!snapshot.rowsByTable.has(table.id) &&
			table.hq?.managedBy === "commcare-hq" &&
			table.hq.source?.distribution === "global" &&
			table.hq.source.inventory === "unavailable"
		) {
			errors.push(...observed);
			verifiedTables.add(table.id);
		}
	}
	for (const carrier of collectLookupOptionsSourceCarriers(doc)) {
		const table = tablesById.get(carrier.source.tableId);
		if (table === undefined) continue;
		let rows = snapshot.rowsByTable.get(carrier.source.tableId);
		if (rows && (hqDelivery || table.hq?.managedBy === "commcare-hq")) {
			const normalized =
				delivered.get(table.id) ?? rows.map((row) => hqWorkerRow(table, row));
			delivered.set(table.id, normalized);
			rows = normalized;
		}
		if (rows === undefined) {
			if (verifiedTables.has(table.id)) continue;
			errors.push(
				validationError(
					"LOOKUP_WORKER_SOURCE_UNAVAILABLE",
					"app",
					`“${table.name}” needs verified rows for its workers before these choices can be used.`,
					{},
					{
						tableId: table.id,
						tableName: table.name,
						...lookupFindingTarget(carrier.source.valueColumnId),
					},
				),
			);
			continue;
		}
		// An empty table refuses on a device whatever its columns are, so it is
		// reported even when a column is stale too.
		if (rows.length === 0) {
			errors.push(emptySourceFinding(carrier, table));
			continue;
		}
		const [first, ...others] = possibleChoiceFixtures(table, [carrier]);
		const findings = choiceFindingsForTable(
			doc,
			carrier,
			first.table,
			rows,
			first.coveringField,
			snapshot,
		);
		if (
			others.some(
				(other) =>
					JSON.stringify(findings) !==
					JSON.stringify(
						choiceFindingsForTable(
							doc,
							carrier,
							other.table,
							rows,
							other.coveringField,
							snapshot,
						),
					),
			)
		) {
			errors.push(
				validationError(
					"LOOKUP_CHOICE_INDEX_UNOBSERVED",
					carrier.location.scope,
					`The choices from “${table.name}” depend on how CommCare HQ indexes the table. You can reconnect to its project space to read a current worker fixture.`,
					carrier.location,
					{ tableId: table.id, tableName: table.name },
				),
			);
			continue;
		}
		errors.push(...findings);
	}
	return errors;
}

function choiceFindingsForTable(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	possibleCoveringField: string | undefined,
	fixtures: LookupFixtureDataSnapshot,
): ValidationError[] {
	const findings = new Map<string, ValidationError>();
	const answers = projectedChoiceAnswers(doc, carrier, rows.length);
	// At the finite limit the filter and independent columns still run.
	const entries =
		answers.kind === "listed"
			? prepareProjectedChoices(doc, carrier, table, answers, fixtures)
			: undefined;
	const compiled = new Map<
		ChoiceRole,
		ReturnType<typeof compileChoiceProjection>
	>();
	for (let index = 0; index < (entries?.count ?? 1); index++) {
		const entry = entries?.set(index);
		const population = entry
			? projectedPopulation(carrier, table, entry)
			: answers.kind === "grouped"
				? answers.population
				: choicePopulation(doc, carrier, table);
		// The two workers can traverse an indexed table in different orders.
		const readers =
			carrier.androidSpinner && !doc.appSettings.runsOnlyOn
				? (["android", "web-apps"] as const)
				: [undefined];
		for (const reader of readers) {
			const check = (selection: ChoicePopulation) =>
				choiceFindingsForEntry(
					doc,
					carrier,
					table,
					rows,
					possibleCoveringField,
					fixtures,
					entries,
					compiled,
					answers.kind === "limit",
					reader,
					selection,
				);
			let found: ValidationError[];
			try {
				found = check(population);
			} catch (error) {
				const fallback = choiceFilterFallback(
					error,
					doc,
					carrier,
					table,
					population,
				);
				if (!fallback) throw error;
				found = check(fallback);
			}
			for (const finding of found)
				findings.set(JSON.stringify(finding), finding);
		}
	}
	return [...findings.values()];
}

function choiceFindingsForEntry(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	possibleCoveringField: string | undefined,
	fixtures: LookupFixtureDataSnapshot,
	entries: ProjectedChoices | undefined,
	compiled: Map<ChoiceRole, ReturnType<typeof compileChoiceProjection>>,
	exhausted: boolean,
	reader: "android" | "web-apps" | undefined,
	population: ChoicePopulation,
): ValidationError[] {
	const entry = entries?.entry;
	const valueColumn = resolveLookupRead(table, carrier.source.valueColumnId);
	const labelColumn = resolveLookupRead(table, carrier.source.labelColumnId);
	if (valueColumn === undefined || labelColumn === undefined) return [];
	const indexed = table.columns
		.filter((c) => c.index === "indexed")
		.map((c) => c.wireName);
	const testRow = fixtureMembershipTest(
		doc,
		carrier,
		table,
		population,
		entries,
		fixtures,
	);
	const fixture = { ...table, rowElementName: table.tag };
	const needsShape =
		testRow ||
		entries?.scan ||
		carrier.projections ||
		population.kind === "filtered";
	const shape = new LookupFixtureShape(indexed.length !== 0);
	if (needsShape) for (const row of rows) shape.observe(fixture, row);
	const template = needsShape ? shape.template() : undefined;
	const refused: RowOffence[] = [];
	let memberships =
		population.kind === "filtered"
			? choiceMemberships(population, table, rows, template, (i) =>
					refused.push({ position: i + 1, rowId: rows[i].id }),
				)
			: undefined;
	let positions: Iterable<number> | undefined = memberships?.keys();
	const possibleRows = new Set<number>();
	const possibleMemberships = new Map<number, ChoiceMembership>();
	const possibleFailures = new Set<number>();
	if (population.kind === "none") positions = [];
	else if (population.kind === "ordinal" || testRow || entries?.scan) {
		const selected = new Map<number, string[]>();
		const failed = new Set<number>();
		const plain = table.columns.every((c) => c.index === undefined);
		const original = rows.map((_, i) => i);
		for (const [strategy, field] of choiceTraversalColumns(
			doc,
			carrier,
			table,
			rows.length,
			possibleCoveringField,
			reader ? [reader] : carrier.androidSpinner ? ["android"] : undefined,
		).entries()) {
			const column = field && table.columns.find((c) => c.wireName === field);
			const resolved = column && resolveLookupRead(table, column.id);
			const ordered =
				column && resolved
					? orderedFixtureRows(original, (i) =>
							javaTrim(
								lookupReadNodes(rows[i], column.id, resolved).next().value
									?.text ?? "",
							),
						)
					: original;
			if (entries?.scan) {
				const sequence = entries.scan(rows.length, 1);
				for (const i of ordered)
					sequence.test(
						deviceLookupRowNode(
							workerFixtureRow(fixture, rows[i]),
							template,
							plain,
							indexed,
						),
						i,
					);
				const mixed = sequence.hasPossibleRows();
				const fallback =
					mixed && !entries.singleton ? entries.fallback() : undefined;
				const groups =
					fallback?.kind === "filtered"
						? choiceMemberships(
								fallback,
								table,
								rows,
								template,
								(i) => possibleFailures.add(i),
								(i) => !!(sequence.result(i) & FILTER_SELECTED),
							)
						: undefined;
				for (const i of original) {
					const outcome = sequence.result(i);
					const possible = outcome & FILTER_POSSIBLE;
					if (outcome & FILTER_FAILED)
						(possible ? possibleFailures : failed).add(i);
					if (!(outcome & FILTER_SELECTED)) continue;
					const key = entries.singleton ? String(i) : "all";
					if (!possible) {
						const keys = selected.get(i) ?? [];
						keys.push(`${strategy}:${key}`);
						selected.set(i, keys);
					}
					if (!mixed) continue;
					const reached = groups ? groups.get(i) : [key];
					if (!reached) continue;
					if (possible) possibleRows.add(i);
					const keys = [...(possibleMemberships.get(i) ?? [])];
					for (const group of reached) {
						const partition = `${strategy}:${choicePartition(group)}`;
						keys.push(
							typeof group === "string" ? partition : { ...group, partition },
						);
					}
					possibleMemberships.set(i, keys);
				}
				continue;
			}
			const test =
				strategy === 0
					? testRow
					: fixtureMembershipTest(
							doc,
							carrier,
							table,
							population,
							entries,
							fixtures,
						);
			for (const [ordinal, i] of ordered.entries()) {
				try {
					const reached =
						population.kind === "ordinal"
							? ordinalMembership(population, ordinal + 1)
							: test?.(
									deviceLookupRowNode(
										workerFixtureRow(fixture, rows[i]),
										template,
										plain,
										indexed,
									),
								);
					if (reached) {
						if (
							population.kind === "fixture-filter" &&
							population.uncheckedPattern
						)
							possibleFailures.add(i);
						const keys = selected.get(i) ?? [];
						for (const key of reached) keys.push(`${strategy}:${key}`);
						selected.set(i, keys);
					}
				} catch (error) {
					if (!fixtureFilterRefused(error)) throw error;
					failed.add(i);
				}
			}
		}
		for (const i of original)
			if (failed.has(i)) refused.push({ position: i + 1, rowId: rows[i].id });
		memberships = selected;
		positions = original.filter((i) => selected.has(i));
	}
	const managedInDomain = lookupTableManagedInDomain(table);
	const qualify = (details?: ValidationError["details"], limit = false) => {
		const combinations = limit || population.answerCombinations;
		return validationError(
			"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
			carrier.location.scope,
			combinations
				? `The choices from “${table.name}” depend on more combinations of earlier answers than Nova checks. Nova couldn’t verify which rows the worker can see together. You can review the question’s display conditions, filter and source rows.`
				: `Nova couldn’t verify which rows in “${table.name}” the worker can see together or whether each choice has a label and saved value. You can review the filter and the values each row supplies.`,
			carrier.location,
			{
				...details,
				tableId: table.id,
				tableName: table.name,
				tableTag: table.tag,
				...(managedInDomain && { managedInDomain }),
				...(combinations && { reason: "answer-combinations" }),
			},
		);
	};
	const filterIssues: ValidationError[] = [];
	if (refused.length) {
		if (population.possibleOnly)
			filterIssues.push(
				qualify({ role: "filter", ...offenceDetails(refused) }),
			);
		else
			filterIssues.push(
				validationError(
					"LOOKUP_CHOICE_FILTER_INVALID_PATH",
					carrier.location.scope,
					`The filter on “${table.name}” can’t run on the rows the worker receives. You can check the values each calculation uses, whether each reference supplies a single value and whether each indexed comparison uses text.`,
					carrier.location,
					{
						tableId: table.id,
						tableName: table.name,
						role: "filter",
						...offenceDetails(refused),
					},
				),
			);
	}
	if (possibleFailures.size)
		filterIssues.push(
			qualify({
				role: "filter",
				...offenceDetails(
					[...possibleFailures].map((i) => ({
						position: i + 1,
						rowId: rows[i].id,
					})),
				),
			}),
		);
	if (refused.length && !entries?.scan) return filterIssues;
	const projections: Partial<
		Record<ChoiceRole, (row: LookupFixtureRow) => string | undefined | null>
	> = {};
	// Even a nonempty source may project no value. A missing sort is
	// allowed, but its predicate must still execute successfully.
	const uncertain = new Map<ChoiceRole, boolean>();
	const unresolved = (role: ChoiceRole, limit = false) => {
		uncertain.set(role, limit);
		return null;
	};
	const unread = new Set<ChoiceRole>();
	if (carrier.projections) {
		for (const role of ["label", "value", "sort"] as const) {
			const expression = carrier.projections[role];
			if (!expression) continue;
			const mode = choiceProjectionMode(expression, entry, exhausted);
			if (mode === "uncertain" || mode === "limit") {
				projections[role] = () => unresolved(role, mode === "limit");
				continue;
			}
			if (mode === "unread") {
				unread.add(role);
				continue;
			}
			const projected =
				compiled.get(role) ??
				compileChoiceProjection(
					doc,
					carrier,
					table,
					role,
					expression,
					entry,
					fixtures,
				);
			compiled.set(role, projected);
			projections[role] = (row) => {
				let atom: ReturnType<typeof projected>;
				try {
					atom = projected(
						row,
						deviceLookupRowNode(
							workerFixtureRow(fixture, row),
							template,
							table.columns.every((c) => c.index === undefined),
							indexed,
						),
					);
				} catch (error) {
					if (!unknownChoiceContext(error)) throw error;
					return unresolved(role);
				}
				return atom === "ambiguous"
					? undefined
					: atom
						? deviceAtomText(atom)
						: "";
			};
		}
	}
	const unverified =
		(population.kind === "during-entry" && !testRow) ||
		population.possibleOnly ||
		(population.kind === "fixture-filter" && population.widenedResult);
	const source = {
		source: carrier.source,
		location: carrier.location,
		searchPrompt: carrier.owner.kind === "search-input",
		androidSpinner: reader !== "web-apps" && carrier.androidSpinner,
		projections,
		unread,
		owner: describeLookupOptionsSourceOwner(carrier.owner),
		table,
		rows,
		positions,
		memberships,
		valueColumn,
		labelColumn,
	};
	const findings = lookupChoiceBaseFindings(source);
	const result = [
		...filterIssues,
		...(unverified && findings.length
			? [qualify(findings[0].details)]
			: findings),
	];
	if (possibleRows.size) {
		const witnesses = [...possibleMemberships.keys()].filter(
			(i) => !possibleRows.has(i),
		);
		const possible = lookupChoiceBaseFindings({
			...source,
			positions: [...possibleRows, ...witnesses],
			memberships: possibleMemberships,
			possibleRows,
		});
		for (const finding of possible) result.push(qualify(finding.details));
	}
	if (population.kind === "during-entry" && population.mayFail && rows.length)
		result.unshift(
			qualify({
				role: "filter",
				...offenceDetails(
					rows
						.slice(0, MAX_REPORTED_POSITIONS)
						.map((row, i) => ({ rowId: row.id, position: i + 1 })),
					rows.length,
				),
			}),
		);
	for (const [role, limit] of uncertain) {
		const read =
			role === "label"
				? carrier.source.labelColumnId
				: role === "sort"
					? carrier.source.sortColumnId
					: carrier.source.valueColumnId;
		const column = read && resolveLookupRead(table, read);
		if (read && column)
			result.push(
				qualify(
					{
						...lookupFindingTarget(read),
						columnLabel: column.label,
					},
					limit,
				),
			);
	}
	return result;
}
