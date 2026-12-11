import { lookupPhysicalDeclarations } from "@/lib/lookup/source";
import "server-only";
import { createHash } from "node:crypto";
import type { CommCareCredentials } from "@/lib/commcare/hq/http";
import { readHqPlaceInventory } from "@/lib/commcare/hq/locationInventory";
import { releaseLocationInventory } from "@/lib/commcare/hq/locations";
import {
	readHqMobileLookupPrincipals,
	readHqWebLookupPrincipals,
} from "@/lib/commcare/hq/lookupAudience";
import {
	cleanLookupFixtureField,
	lookupDeviceWitness,
	type WorkerLookupRow,
} from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import {
	type HqLookupTable,
	lookupDeclarationProperties,
} from "@/lib/commcare/hq/lookupTables";
import {
	hqFixtureElementText,
	hqWorkerValueReader,
} from "@/lib/commcare/lookup/hqFixtureText";
import {
	type FixtureAtom,
	type FixtureAttribute,
	workerFixtureAtoms,
} from "@/lib/commcare/lookup/row";
import { readFixtureSlotText } from "@/lib/commcare/lookup/streamFixture";
import {
	type ValidationError,
	validationError,
} from "@/lib/commcare/validator/errors";
import { collectLookupOptionsSourceCarriers } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import type { LookupTableId } from "@/lib/domain/lookupIds";
import { declaresWebApps } from "@/lib/domain/platforms";
import type { StreamingLookupTable } from "@/lib/lookup/archiveRows";
import type {
	LookupFixtureDataSnapshot,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import type { XPathInstance } from "@/lib/preview/xpath/runtimeValues";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	assignedChoiceAudience,
	plannedAssignedChoiceRows,
} from "./assignedChoiceAudience";
import type { readDestinationRowOwners } from "./destinationRowOwners";
import { observeGlobalChoiceFixture } from "./globalChoiceFixture";
import {
	deliveryDigest,
	type ObservedChoiceFixture,
	observeMobileChoiceFixtures,
} from "./observeWorkerChoices";
import {
	type StagedChoiceFixture,
	stageChoiceFixture,
} from "./stagedChoiceFixture";
import {
	verifyWorkerChoices,
	type WorkerChoiceRow,
	workerChoiceFindings,
} from "./workerChoiceProof";

interface VerificationInput {
	doc: BlueprintDoc;
	snapshot: LookupFixtureDataSnapshot;
	creds: CommCareCredentials;
	domain: string;
	targetAppId: string | undefined;
	owned: ReadonlyMap<
		LookupTableId,
		Awaited<ReturnType<typeof readDestinationRowOwners>>
	>;
	workbooks: ReadonlyMap<LookupTableId, StreamingLookupTable>;
	/** A pushed table is verified through the actual worker restore. */
	installed?: ReadonlyMap<LookupTableId, { id: string; tag: string }>;
	cancel?: AbortSignal;
}

export function assignedChoiceUnavailable(table: LookupTableDefinition) {
	return validationError(
		"LOOKUP_WORKER_SOURCE_UNAVAILABLE",
		"app",
		`Nova could not verify who receives “${table.name}” in CommCare HQ. You can check the connected account’s access to workers and their lookup data, then try again.`,
		{},
		{ tableId: table.id, tableName: table.name },
	);
}

function tableBinding(
	definition: LookupTableDefinition,
	binding: { id: string; tag: string },
	isGlobal = false,
): HqLookupTable {
	const { fields: fieldLayout, rowAttributes: rowAttributeLayout } =
		lookupPhysicalDeclarations(definition);
	return {
		id: binding.id,
		tag: binding.tag,
		isGlobal,
		fields:
			fieldLayout?.map(({ name }) => name) ??
			definition.columns.map(({ wireName }) => wireName),
		...(fieldLayout && { exactFieldDeclarations: fieldLayout }),
		fieldProperties: fieldLayout
			? lookupDeclarationProperties(fieldLayout)
			: Object.fromEntries(
					definition.columns.map(({ wireName, properties }) => [
						wireName,
						(properties ?? []).map((member) => member.wireName),
					]),
				),
		itemAttributes:
			rowAttributeLayout ??
			(definition.attributes ?? []).map(({ wireName }) => wireName),
	};
}

async function projectedDelivery(
	definition: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
	stage?: (row: WorkerLookupRow) => void,
) {
	const observer = lookupDeviceWitness();
	const shape = { ...definition, rowElementName: definition.tag };
	for await (const { row, read } of rows()) {
		const atoms = workerFixtureAtoms(shape, row);
		const workerReader = hqWorkerValueReader(read);
		function value(atom: FixtureAtom | FixtureAttribute) {
			const local =
				atom.slot?.kind === "cell" || atom.slot?.kind === "occurrence"
					? { ...atom, text: hqFixtureElementText(atom.text) }
					: atom;
			return readFixtureSlotText(local, workerReader);
		}
		async function named(members: Iterable<FixtureAttribute>) {
			const entries: [string, string][] = [];
			for (const member of members)
				entries.push([member.name, await value(member)]);
			return Object.fromEntries(entries);
		}
		const fields = [];
		for (const field of atoms.children)
			fields.push({
				name: cleanLookupFixtureField(field.name),
				text: await value(field),
				properties: await named(field.attributes),
			});
		const delivered = { attributes: await named(atoms.attributes), fields };
		observer.observe(delivered);
		stage?.(delivered);
	}
	return deliveryDigest(
		definition.columns
			.filter(({ index }) => index === "indexed")
			.map(({ wireName }) => cleanLookupFixtureField(wireName)),
		observer.finish(),
	);
}

function choiceDependencies(doc: BlueprintDoc) {
	return collectLookupOptionsSourceCarriers(doc).map((carrier) => {
		const dependencies = new Set<LookupTableId>();
		for (const expression of [
			...carrier.predicates,
			...Object.values(carrier.projections ?? {}),
		])
			walkExpressionNodes(expression, (node) => {
				if (node.kind === "table-lookup" || node.kind === "table-rows")
					dependencies.add(node.tableId);
			});
		return { sourceId: carrier.source.tableId, dependencies };
	});
}

function assignedTable(
	table: LookupTableDefinition,
	server: string,
	domain: string,
) {
	return (
		table.workerAccess === "assigned" ||
		(table.hq?.managedBy === "commcare-hq" &&
			table.hq.server === server &&
			table.hq.domain === domain &&
			table.hq.source?.distribution === "assigned")
	);
}

/** Choice questions affected by a private fixture, including through a filter
 * or a projected code, label or sort key on a global source. */
export function assignedChoiceSources(
	doc: BlueprintDoc,
	definitions: readonly LookupTableDefinition[],
	{ server, domain }: { server: string; domain: string },
) {
	const privateIds = new Set(
		definitions
			.filter((table) => assignedTable(table, server, domain))
			.map(({ id }) => id),
	);
	return new Set(
		choiceDependencies(doc).flatMap(({ sourceId, dependencies }) =>
			privateIds.has(sourceId) ||
			[...dependencies].some((id) => privateIds.has(id))
				? [sourceId]
				: [],
		),
	);
}

/** A whole audience assessment keeps no worker data after verification. */
export async function verifyAssignedChoices(input: VerificationInput) {
	const { creds, domain, doc, snapshot, targetAppId, cancel } = input;
	const choiceIds = assignedChoiceSources(doc, snapshot.definitions, {
		server: creds.server,
		domain,
	});
	const dependencies = new Set(
		choiceDependencies(doc).flatMap(({ sourceId, dependencies }) =>
			choiceIds.has(sourceId) ? [...dependencies] : [],
		),
	);
	const needed = (id: LookupTableId) =>
		choiceIds.has(id) || dependencies.has(id);
	const source = snapshot.definitions.flatMap((definition) => {
		if (!needed(definition.id)) return [];
		const installed = input.installed?.get(definition.id);
		const origin = definition.hq;
		const bound =
			origin?.managedBy === "commcare-hq" &&
			origin.source?.distribution === "assigned" &&
			origin.server === creds.server &&
			origin.domain === domain
				? { id: origin.remoteId, tag: definition.tag }
				: installed;
		return bound
			? [{ table: tableBinding(definition, bound), definition }]
			: [];
	});
	const owned = snapshot.definitions.filter(
		(table) =>
			needed(table.id) &&
			input.owned.has(table.id) &&
			!input.installed?.has(table.id),
	);
	const assigned = [...source.map(({ definition }) => definition), ...owned];
	const selected = snapshot.definitions.filter(({ id }) => choiceIds.has(id));
	const assignedIds = new Set(assigned.map(({ id }) => id));
	/* A table workers receive by assignment that the caller bound to no
	 * delivery (neither CommCare HQ's table here, nor an installed one, nor a
	 * Nova table with its owners) is read by none of the checks below. Every
	 * choice list it supplies, or that a filter or projection reads it into,
	 * is unverified, and says so, rather than passing with no finding. */
	const unbound = new Set(
		snapshot.definitions
			.filter(
				(table) =>
					needed(table.id) &&
					assignedTable(table, creds.server, domain) &&
					!assignedIds.has(table.id),
			)
			.map(({ id }) => id),
	);
	const unverifiable = new Set(
		choiceDependencies(doc).flatMap(({ sourceId, dependencies }) =>
			choiceIds.has(sourceId) &&
			(unbound.has(sourceId) || [...dependencies].some((id) => unbound.has(id)))
				? [sourceId]
				: [],
		),
	);
	const findings = new Map<LookupTableId, readonly ValidationError[]>();
	const delivery = new Map<LookupTableId, string>();
	const nativeLimits = new Map<LookupTableId, readonly ValidationError[]>();
	if (!selected.length) return { findings, delivery, nativeLimits };
	const delivered = new Map(
		assigned.map(({ id }) => [id, createHash("sha256")]),
	);
	const unavailable = () => ({
		delivery,
		nativeLimits,
		findings: new Map(
			selected.map(
				(table) => [table.id, [assignedChoiceUnavailable(table)]] as const,
			),
		),
	});
	if (!assigned.length) return unavailable();
	const needsPlaces = [...input.owned.values()].some(({ idsByRow }) =>
		[...idsByRow.values()].some(({ locations }) => locations.length > 0),
	);
	const readMobile = () =>
		readHqMobileLookupPrincipals(creds, domain, cancel, needsPlaces);
	const readWeb = () =>
		declaresWebApps(doc)
			? readHqWebLookupPrincipals(creds, domain, targetAppId, cancel)
			: Promise.resolve([]);
	const mobile = await readMobile();
	if ("success" in mobile || "kind" in mobile) return unavailable();
	const web = await readWeb();
	if ("success" in web || "kind" in web) return unavailable();
	const groups = [
		...new Map(
			[...input.owned.values()].flatMap(({ remoteGroups }) =>
				remoteGroups.map((group) => [group.id, group] as const),
			),
		).values(),
	];

	const directory = needsPlaces
		? await readHqPlaceInventory(creds, domain, cancel)
		: undefined;
	if (directory && directory.kind !== "read") return unavailable();
	using cleanup = new DisposableStack();
	if (directory)
		cleanup.defer(() => {
			releaseLocationInventory(directory.levels);
			releaseLocationInventory(directory.places);
		});
	const audience = assignedChoiceAudience(mobile, groups, directory?.places);
	if (!audience) return unavailable();
	for (const { table } of source)
		if (await verifyHqLookupDefinition(creds, domain, table, cancel))
			return unavailable();

	for (const table of selected)
		findings.set(
			table.id,
			unverifiable.has(table.id) ? [assignedChoiceUnavailable(table)] : [],
		);
	const record = (
		id: LookupTableId,
		workerScope: string,
		issues: readonly ValidationError[],
	) => {
		const previous = findings.get(id);
		// HQ serves an empty private fixture for a worker outside every
		// assignment. Core opens a filter with no matches on a populated
		// fixture, but may refuse the question when the fixture itself is empty.
		const nativeEmpty = (issue: ValidationError) =>
			assignedIds.has(id) && issue.code === "LOOKUP_SELECT_SOURCE_EMPTY";
		const noRows = issues.filter(nativeEmpty);
		if (noRows.length && !nativeLimits.has(id))
			nativeLimits.set(
				id,
				noRows.map((issue) => ({
					...issue,
					message: `${issue.message} For example, ${workerScope} can’t answer this question in CommCare with the current assignments.`,
				})),
			);
		const problems = issues.filter((issue) => !nativeEmpty(issue));
		if (!previous || !problems.length || previous.length) return;
		findings.set(
			id,
			problems.map((issue) => ({
				...issue,
				message: `${issue.message} Worker: ${workerScope}.`,
			})),
		);
	};
	const localGlobal = {
		...snapshot,
		rowsByTable: new Map(
			[...snapshot.rowsByTable].filter(
				([id]) =>
					!snapshot.definitions.some(
						(table) =>
							table.id === id && assignedTable(table, creds.server, domain),
					),
			),
		),
	};
	const staticGlobal = new Map<LookupTableId, StagedChoiceFixture>();
	const globalInstances = new Map<
		LookupTableId,
		(id: string) => XPathInstance
	>();
	for (const table of snapshot.definitions) {
		if (
			!needed(table.id) ||
			assignedTable(table, creds.server, domain) ||
			localGlobal.rowsByTable.has(table.id)
		)
			continue;
		const workbook = input.workbooks.get(table.id);
		const origin = table.hq;
		let fixture: StagedChoiceFixture;
		if (workbook) {
			const staged = stageChoiceFixture(table, cleanup, cancel);
			const digest = await projectedDelivery(
				table,
				workbook.reader.rows,
				staged.stageRow,
			);
			fixture = staged.finish(
				new Set(
					table.columns
						.filter(({ index }) => index === "indexed")
						.map(({ wireName }) => wireName),
				),
				digest,
			);
		} else if (
			origin?.managedBy === "commcare-hq" &&
			origin.server === creds.server &&
			origin.domain === domain
		) {
			const observed = await observeGlobalChoiceFixture(
				creds,
				domain,
				tableBinding(table, { id: origin.remoteId, tag: table.tag }, true),
				table,
				canonicalJsonDigest([domain, table.id, table.definitionRevision]),
				cleanup,
				cancel,
			);
			if ("success" in observed) return unavailable();
			fixture = observed;
		} else {
			return unavailable();
		}
		staticGlobal.set(table.id, fixture);
		if (dependencies.has(table.id))
			globalInstances.set(table.id, await fixture.projectionInstance());
	}
	const definitionsWithWorkerIndex = (
		fixtures: ReadonlyMap<LookupTableId, StagedChoiceFixture>,
	) =>
		localGlobal.definitions.map(
			(table) =>
				(fixtures.get(table.id) ?? staticGlobal.get(table.id))?.definition ??
				table,
		);
	async function assessGlobalChoices(
		worker: string,
		projectionFixtures: Parameters<
			typeof verifyWorkerChoices
		>[3]["projectionFixtures"],
	) {
		for (const table of selected) {
			if (assignedTable(table, creds.server, domain)) continue;
			const fixture = staticGlobal.get(table.id);
			const inline = localGlobal.rowsByTable.get(table.id);
			const checked =
				fixture &&
				(await verifyWorkerChoices(doc, fixture.definition, fixture.rows, {
					projectionFixtures,
					workerBinding: canonicalJsonDigest([fixture.digest, worker]),
					rowCount: fixture.rowCount,
					reopenRow: fixture.reopenRow,
				}));
			const issues = fixture
				? checked
					? workerChoiceFindings(doc, fixture.definition, checked)
					: []
				: inline
					? workerChoiceFindings(
							doc,
							table,
							await verifyWorkerChoices(
								doc,
								table,
								async function* () {
									for (const row of inline) yield { row };
								},
								{
									hqDelivery: true,
									projectionFixtures,
									workerBinding: canonicalJsonDigest([
										domain,
										worker,
										table.id,
									]),
									rowCount: inline.length,
									async reopenRow(position) {
										return { row: inline[position - 1] };
									},
								},
							),
						)
					: [assignedChoiceUnavailable(table)];
			record(table.id, worker, issues);
		}
	}
	for (const member of audience) {
		cancel?.throwIfAborted();
		using scratch = new DisposableStack();
		const fixtures = source.length
			? await observeMobileChoiceFixtures(
					creds,
					domain,
					member.worker,
					source,
					scratch,
					cancel,
				)
			: new Map<LookupTableId, ObservedChoiceFixture>();
		if ("success" in fixtures) return unavailable();
		for (const [id, fixture] of fixtures)
			delivered
				.get(id)
				?.update(canonicalJsonDigest([member.worker.userId, fixture.delivery]));
		const planned = new Map<
			LookupTableId,
			Awaited<ReturnType<typeof plannedAssignedChoiceRows>>
		>();
		const workerInstances = new Map(globalInstances);
		for (const [id, fixture] of fixtures)
			if (dependencies.has(id))
				workerInstances.set(id, await fixture.projectionInstance());
		for (const definition of owned) {
			const table = input.workbooks.get(definition.id);
			const owners = input.owned.get(definition.id);
			if (!table || !owners) return unavailable();
			const projection = await plannedAssignedChoiceRows(
				table,
				owners.idsByRow,
				member,
			);
			planned.set(definition.id, projection);
			const staged = dependencies.has(definition.id)
				? stageChoiceFixture(definition, scratch, cancel)
				: undefined;
			const expected = await projectedDelivery(
				definition,
				projection.rows,
				staged?.stageRow,
			);
			delivered
				.get(definition.id)
				?.update(canonicalJsonDigest([member.worker.userId, expected]));
			if (staged) {
				const fields = new Set(
					definition.columns
						.filter(({ index }) => index === "indexed")
						.map(({ wireName }) => wireName),
				);
				workerInstances.set(
					definition.id,
					await staged.finish(fields, expected).projectionInstance(),
				);
			}
		}
		const workerFixtures = {
			...localGlobal,
			definitions: definitionsWithWorkerIndex(fixtures),
			stagedInstances: workerInstances,
		};
		await assessGlobalChoices(member.worker.username, workerFixtures);
		for (const [id, fixture] of fixtures) {
			if (!choiceIds.has(id)) continue;
			await fixture.verify(doc, workerFixtures);
			record(id, member.worker.username, fixture.findings(doc) ?? []);
		}
		for (const definition of owned) {
			if (!choiceIds.has(definition.id)) continue;
			const projection = planned.get(definition.id);
			const owners = input.owned.get(definition.id);
			if (!projection || !owners) return unavailable();
			const checked = await verifyWorkerChoices(
				doc,
				definition,
				projection.rows,
				{
					hqDelivery: true,
					workerBinding: canonicalJsonDigest([
						domain,
						member.worker.userId,
						owners.digest,
					]),
					rowCount: projection.rowCount,
					reopenRow: projection.reopenRow,
					projectionFixtures: workerFixtures,
				},
			);
			record(
				definition.id,
				member.worker.username,
				workerChoiceFindings(doc, definition, checked),
			);
		}
	}
	if (web.length) {
		const rowsByTable = new Map(localGlobal.rowsByTable);
		for (const { id } of assigned) rowsByTable.set(id, []);
		const webFixtures = {
			...localGlobal,
			rowsByTable,
			definitions: definitionsWithWorkerIndex(new Map()),
			stagedInstances: globalInstances,
		};
		const representative = web[0];
		await assessGlobalChoices(representative.username, webFixtures);
		for (const table of selected) {
			if (!assignedTable(table, creds.server, domain)) continue;
			const checked = await verifyWorkerChoices(
				doc,
				table,
				async function* () {},
				{
					workerBinding: canonicalJsonDigest([
						domain,
						"web",
						representative.userId,
					]),
					rowCount: 0,
					async reopenRow() {
						throw new Error("A web principal receives no assigned rows.");
					},
					projectionFixtures: webFixtures,
				},
			);
			record(
				table.id,
				representative.username,
				workerChoiceFindings(doc, table, checked),
			);
		}
	}
	for (const { table } of source)
		if (await verifyHqLookupDefinition(creds, domain, table, cancel))
			return unavailable();
	const after = [await readMobile(), await readWeb()];
	if (canonicalJsonDigest([mobile, web]) !== canonicalJsonDigest(after))
		return unavailable();
	for (const [id, witness] of delivered)
		delivery.set(id, canonicalJsonDigest([witness.digest("hex"), web]));
	return { findings, delivery, nativeLimits };
}
