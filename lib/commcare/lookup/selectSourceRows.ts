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
	type ChoiceFormEntry,
	type ChoiceMembership,
	choiceMemberships,
	choicePartition,
	choicePopulation,
	choiceTraversalColumns,
	compatibleChoicePrefixes,
	fixtureMembershipTest,
	ordinalMembership,
	possibleChoiceFixtures,
	projectedChoiceEntries,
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
import {
	ADDRESS_CHOICE_POSITION_MESSAGE,
	type AddressChoiceRow,
	ANDROID_SPINNER_DUPLICATE_MESSAGE,
	addressPositionOffences,
} from "./searchAddressChoices";
import { lookupTableManagedInDomain } from "./xmlText";

const XML_WHITESPACE = /[\t\n\r ]/;
const MAX_REPORTED_POSITIONS = 5;

interface RowOffence {
	readonly position: number;
	readonly rowId: string;
}

function offenceDetails(offences: readonly RowOffence[]): {
	offendingRowCount: string;
	offendingRowPositions: string;
	offendingRowIds: string;
} {
	const reported = offences.slice(0, MAX_REPORTED_POSITIONS);
	return {
		offendingRowCount: String(offences.length),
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
	/** Search prompt views key their options by the saved answer. */
	readonly searchPrompt?: boolean;
	readonly androidSpinner?: boolean;
	readonly singleAddressReceiver?: boolean;
	readonly unknownAddressSubsets?: boolean;
	readonly addressOrdinals?: ReadonlyMap<number, number>;
	readonly projections?: Partial<
		Record<ChoiceRole, (row: LookupFixtureRow) => string | undefined>
	>;
	readonly valueColumn: ResolvedLookupRead;
	readonly labelColumn: ResolvedLookupRead;
}): ValidationError[] {
	const { source, location, owner, table, rows, valueColumn, labelColumn } =
		args;
	const invalidPaths: RowOffence[] = [];
	const ambiguous: RowOffence[] = [];
	const blankValues: RowOffence[] = [];
	const whitespaceValues: RowOffence[] = [];
	const blankLabels: RowOffence[] = [];
	const uncertainPositionRows: RowOffence[] = [];
	const addressGroups = new Map<string, AddressChoiceRow[]>();
	const positionsByValue = new Map<string, RowOffence[]>();

	const checkRow = (index: number) => {
		const row = rows[index];
		if (!row)
			throw new Error(
				`The selected lookup row ${index + 1} is outside its fixture.`,
			);
		const offence = { position: index + 1, rowId: row.id };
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
		const project = (
			role: ChoiceRole,
			read: typeof source.valueColumnId,
			resolved: ResolvedLookupRead,
		) => {
			const selected = args.projections?.[role];
			return selected ? selected(row) : scalar(read, resolved);
		};
		let value: string | undefined,
			label: string | undefined,
			sortText: string | undefined;
		try {
			value = project("value", source.valueColumnId, valueColumn);
			label = project("label", source.labelColumnId, labelColumn);
			const sort = source.sortColumnId;
			const sortResolved = sort && resolveLookupRead(table, sort);
			sortText =
				sort && sortResolved ? project("sort", sort, sortResolved) : label;
			if (
				value === undefined ||
				label === undefined ||
				sortText === undefined
			) {
				ambiguous.push(offence);
				return;
			}
		} catch (error) {
			if (!fixtureFilterRefused(error)) throw error;
			invalidPaths.push(offence);
			return;
		}
		if (value === "") {
			blankValues.push(offence);
		} else if (XML_WHITESPACE.test(value)) {
			whitespaceValues.push(offence);
		} else if (!args.searchPrompt || args.androidSpinner) {
			const seen = positionsByValue.get(value);
			if (seen === undefined) positionsByValue.set(value, [offence]);
			else seen.push(offence);
		}

		if (label.trim().length === 0) blankLabels.push(offence);
		if (args.singleAddressReceiver) {
			if (args.unknownAddressSubsets && value !== "0" && value !== "__proto__")
				uncertainPositionRows.push(offence);
			for (const membership of args.memberships?.get(index) ?? ["all"]) {
				const key = choicePartition(membership);
				const group = addressGroups.get(key) ?? [];
				group.push({
					value,
					label,
					sort: sortText,
					position: index + 1,
					ordinal: args.addressOrdinals?.get(index) ?? index,
				});
				addressGroups.set(key, group);
			}
		}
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
		for (const offence of offences) {
			const membership = args.memberships.get(offence.position - 1);
			if (!membership) continue;
			for (const group of membership) {
				const key = choicePartition(group);
				if (typeof group !== "string") {
					const peers = prefixGroups.get(key) ?? [];
					let identical = false;
					for (const peer of peers) {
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

	const managedInDomain = lookupTableManagedInDomain(table);
	const baseDetails = {
		tableId: table.id as string,
		tableTag: table.tag,
		tableName: table.name,
		...(managedInDomain !== undefined && { managedInDomain }),
	};

	const errors: ValidationError[] = [];
	if (uncertainPositionRows.length)
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
				location.scope,
				"Nova could not verify which option positions a worker can reach in the address-linked Search field.",
				location,
				{ ...baseDetails, ...offenceDetails(uncertainPositionRows) },
			),
		);
	const wrongPositions = new Set(
		[...addressGroups.values()].flatMap(addressPositionOffences),
	);
	if (wrongPositions.size) {
		const offences = [...wrongPositions]
			.sort((a, b) => a - b)
			.map((position) => ({ position, rowId: rows[position - 1].id }));
		errors.push(
			validationError(
				"LOOKUP_SEARCH_ADDRESS_POSITION",
				location.scope,
				ADDRESS_CHOICE_POSITION_MESSAGE,
				location,
				{
					...baseDetails,
					...lookupFindingTarget(source.valueColumnId),
					...offenceDetails(offences),
				},
			),
		);
	}
	if (invalidPaths.length)
		errors.push(
			validationError(
				"LOOKUP_CHOICE_FILTER_INVALID_PATH",
				location.scope,
				`${owner} reads a path that is unavailable in “${table.name}” on the device. You can review the choices and their source rows.`,
				location,
				{ ...baseDetails, ...offenceDetails(invalidPaths) },
			),
		);
	if (ambiguous.length)
		errors.push(
			validationError(
				"LOOKUP_SELECT_SOURCE_AMBIGUOUS",
				location.scope,
				`${owner} reads more than one value per row in “${table.name}”. You can choose a position or a detail that matches one value.`,
				location,
				{ ...baseDetails, ...offenceDetails(ambiguous) },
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
	possibleCoveringField?: string,
): ValidationError[] {
	const findings = new Map<string, ValidationError>();
	for (const entry of projectedChoiceEntries(doc, carrier)) {
		// The two workers can traverse an indexed table in different orders.
		const readers =
			carrier.androidSpinner && !doc.appSettings.runsOnlyOn
				? (["android", "web-apps"] as const)
				: [undefined];
		for (const reader of readers)
			for (const finding of choiceFindingsForEntry(
				doc,
				carrier,
				table,
				rows,
				possibleCoveringField,
				entry,
				reader,
			))
				findings.set(JSON.stringify(finding), finding);
	}
	return [...findings.values()];
}

function choiceFindingsForEntry(
	doc: BlueprintDoc,
	carrier: LookupOptionsSourceCarrier,
	table: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
	possibleCoveringField?: string,
	entry?: ChoiceFormEntry,
	reader?: "android" | "web-apps",
): ValidationError[] {
	const valueColumn = resolveLookupRead(table, carrier.source.valueColumnId);
	const labelColumn = resolveLookupRead(table, carrier.source.labelColumnId);
	if (valueColumn === undefined || labelColumn === undefined) return [];
	const population = entry
		? { kind: "fixture-filter" as const, predicates: carrier.predicates }
		: choicePopulation(doc, carrier, table);
	const indexed = table.columns
		.filter((c) => c.index === "indexed")
		.map((c) => c.wireName);
	const testRow = fixtureMembershipTest(doc, carrier, table, population, entry);
	const fixture = { ...table, rowElementName: table.tag };
	const needsShape =
		testRow || carrier.projections || population.kind === "filtered";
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
	if (population.kind === "none") positions = [];
	else if (population.kind === "ordinal" || testRow) {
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
			const test =
				strategy === 0
					? testRow
					: fixtureMembershipTest(doc, carrier, table, population, entry);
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
	if (refused.length) {
		return [
			validationError(
				"LOOKUP_CHOICE_FILTER_INVALID_PATH",
				carrier.location.scope,
				`The filter on “${table.name}” cannot run on the delivered rows. You can check that each path supplies a single value and each indexed comparison uses text.`,
				carrier.location,
				{
					tableId: table.id,
					tableName: table.name,
					...offenceDetails(refused),
				},
			),
		];
	}
	const projections: Partial<
		Record<ChoiceRole, (row: LookupFixtureRow) => string | undefined>
	> = {};
	if (carrier.projections) {
		for (const role of ["label", "value", "sort"] as const) {
			const expression = carrier.projections[role];
			if (!expression) continue;
			const projected = compileChoiceProjection(
				doc,
				carrier,
				table,
				role,
				expression,
				entry,
			);
			projections[role] = (row) => {
				const atom = projected(
					row,
					deviceLookupRowNode(
						workerFixtureRow(fixture, row),
						template,
						table.columns.every((c) => c.index === undefined),
						indexed,
					),
				);
				return atom === "ambiguous"
					? undefined
					: atom
						? deviceAtomText(atom)
						: "";
			};
		}
	}
	const webOrder =
		carrier.singleAddressReceiver &&
		choiceTraversalColumns(
			doc,
			carrier,
			table,
			rows.length,
			possibleCoveringField,
			["web-apps"],
		)[0];
	const orderColumn =
		webOrder && table.columns.find((column) => column.wireName === webOrder);
	const orderRead = orderColumn && resolveLookupRead(table, orderColumn.id);
	const addressOrdinals =
		orderColumn && orderRead
			? new Map(
					orderedFixtureRows(
						rows.map((_, i) => i),
						(i) =>
							javaTrim(
								lookupReadNodes(rows[i], orderColumn.id, orderRead).next().value
									?.text ?? "",
							),
					).map((index, rank) => [index, rank]),
				)
			: undefined;
	const unverified =
		(population.kind === "during-entry" && !testRow) ||
		("possibleOnly" in population && population.possibleOnly);
	const findings = lookupChoiceBaseFindings({
		source: carrier.source,
		location: carrier.location,
		searchPrompt: carrier.owner.kind === "search-input",
		singleAddressReceiver:
			reader !== "android" && carrier.singleAddressReceiver,
		androidSpinner: reader !== "web-apps" && carrier.androidSpinner,
		unknownAddressSubsets: population.kind === "during-entry" && !testRow,
		addressOrdinals,
		projections,
		owner: describeLookupOptionsSourceOwner(carrier.owner),
		table,
		rows,
		positions,
		memberships,
		valueColumn,
		labelColumn,
	});
	if (unverified && findings.length) {
		return [
			validationError(
				"LOOKUP_SELECT_SOURCE_FILTER_UNVERIFIED",
				carrier.location.scope,
				`“${table.name}” contains rows that need the question’s filter to supply usable choices. Nova could not verify which rows the worker can reach together.`,
				carrier.location,
				{ ...findings[0].details, tableId: table.id },
			),
		];
	}
	return findings;
}
