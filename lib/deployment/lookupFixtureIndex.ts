import type { ChoiceProjectionFixtures } from "@/lib/commcare/lookup/choiceProjection";
import {
	hqFixtureElementText,
	hqWorkerRow,
} from "@/lib/commcare/lookup/hqFixtureText";
import "server-only";

import type { Transaction } from "kysely";
import type { CommCareApiError } from "@/lib/commcare/hq/http";
import {
	cleanLookupFixtureField,
	lookupDeviceWitness,
	readGlobalLookupRestoreWitness,
} from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import { listHqLookupTables } from "@/lib/commcare/hq/lookupTables";
import {
	choiceComparisonText,
	predicatesReadFixtureOrder,
} from "@/lib/commcare/lookup/choiceReachability";
import { needsFixtureIndexWitness } from "@/lib/commcare/lookup/fixtureIndexName";
import { lookupReadNodes, resolveLookupRead } from "@/lib/commcare/lookup/read";
import {
	withFixtureIndex,
	workerFixtureAtoms,
} from "@/lib/commcare/lookup/row";
import type { AppDatabase } from "@/lib/db/pg";
import {
	getHqCredentials,
	hqConnectionDigest,
	lockedConnection,
} from "@/lib/db/settings";
import type { LookupReferenceTargetSet } from "@/lib/doc/lookupReferences";
import { collectLookupOptionsSourceCarriers } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { simplifyForEmission } from "@/lib/domain/expression/simplify";
import type { Expression } from "@/lib/domain/expression/types";
import {
	expressionChildPath,
	walkExpression,
} from "@/lib/domain/expression/walk";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import type { LookupRead } from "@/lib/domain/lookupRead";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { LookupError } from "@/lib/lookup/errors";
import {
	currentLookupSourceDefinition,
	requiresLookupProjection,
} from "@/lib/lookup/source";
import type {
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { javaTrim } from "@/lib/preview/xpath/javaString";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { observeGlobalChoiceFixture } from "./globalChoiceFixture";

export function hasUnobservedFixtureShape(table: LookupTableDefinition) {
	return (
		table.hq?.managedBy === "commcare-hq" &&
		!requiresLookupProjection(table.hq) &&
		table.columns.some((c) => c.index === "unobserved")
	);
}

/** A bare field compared with another row field or a calculated operand may
 * read a different context or require a string when storage serves the query.
 * Include non-choice reads, such as a form calculation looking up a case. */
export function fixtureIndexReads(doc: BlueprintDoc) {
	const order = new Set<LookupTableId>();
	const sorts = new Map<LookupTableId, LookupRead[]>();
	const choices = new Set<string>();
	const tables = new Set<LookupTableId>();
	function inspect(tableId: LookupTableId, predicates: readonly Expression[]) {
		for (const step of predicates) {
			if (
				(step.kind !== "eq" && step.kind !== "neq") ||
				step.left.kind !== "term" ||
				step.left.term.kind !== "table-column" ||
				typeof step.left.term.columnId !== "string"
			)
				break;
			const rhs = step.right;
			if (rhs.kind === "term") {
				const term = rhs.term;
				if (
					term.kind === "literal" &&
					typeof term.value === "string" &&
					!term.data_type
				)
					continue;
				if (term.kind === "field" && !term.filters && !term.role) {
					const field = doc.fields[term.uuid];
					if (field?.kind === "text" || field?.kind === "single_select")
						continue;
				}
			}
			tables.add(tableId);
			break;
		}
	}
	for (const carrier of collectLookupOptionsSourceCarriers(doc)) {
		const { source, owner } = carrier;
		const predicates = source.filter
			? [simplifyForEmission(source.filter)]
			: carrier.predicates;
		inspect(source.tableId, predicates);
		if (owner.kind === "field") choices.add(owner.fieldUuid);
		const sort =
			source.sortColumnId ??
			(owner.kind === "search-input" ? source.labelColumnId : undefined);
		if (
			!sort ||
			predicatesReadFixtureOrder(predicates) ||
			carrier.projections?.sort
		)
			order.add(source.tableId);
		else {
			const keys = sorts.get(source.tableId) ?? [];
			keys.push(sort);
			sorts.set(source.tableId, keys);
		}
	}
	for (const [entity, owners] of [
		["field", doc.fields],
		["form", doc.forms],
		["module", doc.modules],
	] as const)
		for (const { uuid } of Object.values(owners))
			for (const { expression, ref } of expressionSlotValues(doc, {
				entity,
				uuid,
			})) {
				const counts = new Set<string>();
				walkExpression(expression, {
					visitExpression(expr, path) {
						if (
							expr.kind === "count" &&
							expr.via.kind === "table-rows" &&
							!expr.where
						)
							counts.add(
								JSON.stringify(
									expressionChildPath(
										"count",
										{ kind: "operand", slot: "via" },
										path,
									),
								),
							);
						if (expr.kind === "table-lookup") {
							order.add(expr.tableId);
							inspect(expr.tableId, [simplifyForEmission(expr.where)]);
						}
						if (expr.kind === "table-rows") {
							if (
								!path.length &&
								ref.slot === "choice_rows" &&
								choices.has(uuid)
							)
								return;
							inspect(expr.tableId, expr.where);
							if (
								!counts.has(JSON.stringify(path)) ||
								predicatesReadFixtureOrder(expr.where)
							)
								order.add(expr.tableId);
						}
					},
				});
			}
	return { comparisons: tables, order, sorts };
}

/** A read of an attribute or a varying set of occurrences can distinguish
 * indexed storage from the plain fixture. Other columns need no remote read. */
export function readsUnobservedFixtureShape(
	table: LookupTableDefinition,
	refs: LookupReferenceTargetSet,
	reads: ReturnType<typeof fixtureIndexReads>,
	rows?: readonly LookupFixtureRow[],
) {
	if (!hasUnobservedFixtureShape(table)) return false;
	if (reads.comparisons.has(table.id) || needsFixtureIndexWitness(table))
		return true;
	// A stable sort can expose the fixture iterator only through a tie.
	// Compare the actual element texts used to build the HQ worker index.
	rows = rows?.map((row) => hqWorkerRow(table, row));
	const sortTies = reads.sorts.get(table.id)?.some((read) => {
		const resolved = resolveLookupRead(table, read);
		if (!rows || !resolved) return true;
		const seen = new Set<string>();
		for (const row of rows) {
			const nodes = lookupReadNodes(row, read, resolved);
			const first = nodes.next();
			if (!first.done && !nodes.next().done) return true;
			const text = choiceComparisonText(read, first.value?.text ?? "");
			if (seen.has(text)) return true;
			seen.add(text);
		}
		return false;
	});
	if (reads.order.has(table.id) || sortTies) {
		if (!rows) return true;
		// A full scan can use any unobserved index. When every candidate is
		// already ordered on this restore, proving its actual index adds
		// nothing to a worker's row positions.
		for (const column of table.columns) {
			if (!column.index) continue;
			const resolved = resolveLookupRead(table, column.id);
			if (!resolved) continue;
			let prior: Buffer | undefined;
			for (const row of rows) {
				const value =
					lookupReadNodes(row, column.id, resolved).next().value?.text ?? "";
				const key = Buffer.from(javaTrim(value));
				if (prior && Buffer.compare(prior, key) > 0) return true;
				prior = key;
			}
		}
	}
	const repeated = new Set(
		table.columns.filter((c) => c.repeated).map((c) => c.id),
	);
	return (
		refs.columnTargets.some(
			(r) => r.tableId === table.id && repeated.has(r.columnId),
		) ||
		!!refs.memberTargets?.some(
			(r) => r.tableId === table.id && r.columnId === undefined,
		)
	);
}

/** This finding belongs to an authenticated restore, whose declared field
 * Core validates while installing its index. A fresh grant cannot repair it. */
export function fixtureIndexFailure(
	failure: CommCareApiError,
	definition: LookupTableDefinition,
) {
	const index = failure.invalidFixtureIndex;
	if (index?.table === definition.tag)
		throw new LookupError(
			"managed_in_hq",
			`CommCare cannot install the index for “${index.field}” in “${definition.name}”. You can turn off indexing for this field in the lookup workbook in CommCare HQ, then refresh the table.`,
		);
}

async function globalFixtureSource(
	actorUserId: string,
	definition: LookupTableDefinition,
) {
	const origin = definition.hq;
	const unavailable = () =>
		new LookupError(
			"managed_in_hq",
			`The lookup indexes for “${definition.name}” need a current fixture from its project space. You can reconnect and refresh the table in Project data.`,
		);
	if (origin?.managedBy !== "commcare-hq") throw unavailable();
	const connection = await getHqCredentials(actorUserId, origin.domain);
	if (!connection.ok || connection.creds.server !== origin.server)
		throw unavailable();
	const list = await listHqLookupTables(connection.creds, origin.domain);
	if ("success" in list) throw unavailable();
	const matches = list.filter((t) => t.tag === definition.tag);
	const [table] = matches;
	if (
		matches.length !== 1 ||
		!table?.isGlobal ||
		table.id !== origin.remoteId ||
		table.fields.length !== definition.columns.length ||
		table.fields.some((name, i) => name !== definition.columns[i].wireName)
	)
		throw unavailable();
	const check = async (tx: Transaction<AppDatabase>) => {
		const current = await lockedConnection(tx, actorUserId);
		if (
			!current?.commcare_username ||
			current.commcare_server !== origin.server ||
			!current.approved_domains.some((d) => d.name === origin.domain) ||
			hqConnectionDigest(
				current.commcare_username,
				current.connection_epoch,
				current.commcare_server,
				origin.domain,
			) !== connection.connectionDigest
		)
			throw unavailable();
	};
	return { origin, connection, table, unavailable, check };
}

/** A global table's restore is identical for every worker. Keep Project row
 * identities, and use the credential's own restore only to attest the same
 * ordered contents and missing index schema. */
export async function readInlineFixtureIndex(
	actorUserId: string,
	definition: LookupTableDefinition,
	rows: readonly LookupFixtureRow[],
) {
	definition = currentLookupSourceDefinition(definition);
	const { origin, connection, table, unavailable, check } =
		await globalFixtureSource(actorUserId, definition);
	const observed = await readGlobalLookupRestoreWitness(
		connection.creds,
		origin.domain,
		table,
		{
			binding: canonicalJsonDigest([
				origin.server,
				origin.domain,
				table.id,
				definition.id,
				definition.definitionRevision,
			]),
		},
	);
	if ("success" in observed) {
		fixtureIndexFailure(observed, definition);
		throw unavailable();
	}
	if (observed.count !== rows.length) throw unavailable();
	const fixture = { ...definition, rowElementName: definition.tag };
	const witness = lookupDeviceWitness();
	const attributes = (items: Iterable<{ name: string; text: string }>) =>
		Object.fromEntries(Array.from(items, (item) => [item.name, item.text]));
	for (const row of rows) {
		const atoms = workerFixtureAtoms(fixture, row);
		witness.observe({
			attributes: attributes(atoms.attributes),
			fields: Array.from(atoms.children, (child) => ({
				name: cleanLookupFixtureField(child.name),
				text: hqFixtureElementText(child.text),
				properties: attributes(child.attributes),
			})),
		});
	}
	if (
		witness.finish().digest !== observed.digest ||
		(await verifyHqLookupDefinition(connection.creds, origin.domain, table))
	)
		throw unavailable();

	return {
		definition: withFixtureIndex(definition, new Set(observed.indexedFields)),
		check,
		connectionDigest: connection.connectionDigest,
	};
}

/** A source reference can have a complete global device fixture even when HQ
 * cannot list row IDs. Only the original HQ target can keep that reference. */
export async function readGlobalSourceChoices(
	actorUserId: string,
	definition: LookupTableDefinition,
	doc: BlueprintDoc,
	projectionFixtures: ChoiceProjectionFixtures,
) {
	definition = currentLookupSourceDefinition(definition);
	const { origin, connection, table, unavailable, check } =
		await globalFixtureSource(actorUserId, definition);
	const scratch = new DisposableStack();
	try {
		const fixture = await observeGlobalChoiceFixture(
			connection.creds,
			origin.domain,
			table,
			definition,
			canonicalJsonDigest([
				connection.connectionDigest,
				definition.id,
				definition.definitionRevision,
				table.id,
			]),
			scratch,
		);
		if ("success" in fixture) {
			fixtureIndexFailure(fixture, definition);
			throw unavailable();
		}
		await fixture.verify(doc, projectionFixtures);
		const findings = fixture.findings(doc);
		if (!findings) throw unavailable();
		return { definition: fixture.definition, findings, check };
	} finally {
		scratch.dispose();
	}
}
