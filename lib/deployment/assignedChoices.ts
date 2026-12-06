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
} from "@/lib/commcare/hq/lookupRestore";
import { verifyHqLookupDefinition } from "@/lib/commcare/hq/lookupSource";
import type { HqLookupTable } from "@/lib/commcare/hq/lookupTables";
import {
	hqFixtureElementText,
	hqWorkerRow,
} from "@/lib/commcare/lookup/hqFixtureText";
import { workerFixtureAtoms } from "@/lib/commcare/lookup/row";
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
	LookupFixtureRow,
	LookupTableDefinition,
} from "@/lib/lookup/types";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import {
	assignedChoiceAudience,
	plannedAssignedChoiceRows,
} from "./assignedChoiceAudience";
import type { readDestinationRowOwners } from "./destinationRowOwners";
import {
	deliveryDigest,
	type ObservedChoiceFixture,
	observeMobileChoiceFixtures,
} from "./observeWorkerChoices";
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
): HqLookupTable {
	return {
		id: binding.id,
		tag: binding.tag,
		isGlobal: false,
		fields: definition.columns.map(({ wireName }) => wireName),
		fieldProperties: Object.fromEntries(
			definition.columns.map(({ wireName, properties }) => [
				wireName,
				(properties ?? []).map((member) => member.wireName),
			]),
		),
		itemAttributes: (definition.attributes ?? []).map(
			({ wireName }) => wireName,
		),
	};
}

async function projectedDelivery(
	definition: LookupTableDefinition,
	rows: () => AsyncIterable<WorkerChoiceRow>,
) {
	const observer = lookupDeviceWitness();
	const shape = { ...definition, rowElementName: definition.tag };
	for await (const { row, read } of rows()) {
		const atoms = workerFixtureAtoms(shape, row);
		async function value(
			atom: Parameters<NonNullable<WorkerChoiceRow["read"]>>[0],
		) {
			const source = read?.(atom);
			if (!source) return atom.text;
			const decoder = new TextDecoder("utf-8", {
				fatal: true,
				ignoreBOM: true,
			});
			const text: string[] = [];
			for await (const bytes of source)
				text.push(decoder.decode(bytes, { stream: true }));
			text.push(decoder.decode());
			return text.join("");
		}
		async function named(
			members: Iterable<Parameters<typeof value>[0] & { name: string }>,
		) {
			const entries: [string, string][] = [];
			for (const member of members)
				entries.push([member.name, await value(member)]);
			return Object.fromEntries(entries);
		}
		const fields = [];
		for (const field of atoms.children)
			fields.push({
				name: cleanLookupFixtureField(field.name),
				text: hqFixtureElementText(await value(field)),
				properties: await named(field.attributes),
			});
		observer.observe({ attributes: await named(atoms.attributes), fields });
	}
	return deliveryDigest(
		definition.columns
			.filter(({ index }) => index === "indexed")
			.map(({ wireName }) => cleanLookupFixtureField(wireName)),
		observer.finish(),
	);
}

/** A whole audience assessment keeps no worker data after verification. */
export async function verifyAssignedChoices(input: VerificationInput) {
	const { creds, domain, doc, snapshot, targetAppId, cancel } = input;
	const carriers = collectLookupOptionsSourceCarriers(doc);
	const choiceIds = new Set(carriers.map(({ source }) => source.tableId));
	const dependencies = new Set<LookupTableId>();
	for (const { predicates, projections } of carriers) {
		for (const expression of [
			...predicates,
			...Object.values(projections ?? {}),
		])
			walkExpressionNodes(expression, (node) => {
				if (node.kind === "table-lookup" || node.kind === "table-rows")
					dependencies.add(node.tableId);
			});
	}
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
	const selected = assigned.filter(({ id }) => choiceIds.has(id));
	const findings = new Map<LookupTableId, readonly ValidationError[]>();
	const delivery = new Map<LookupTableId, string>();
	if (!assigned.length) return { findings, delivery };
	const delivered = new Map(
		assigned.map(({ id }) => [id, createHash("sha256")]),
	);
	const unavailable = () => ({
		delivery,
		findings: new Map(
			selected.map(
				(table) => [table.id, [assignedChoiceUnavailable(table)]] as const,
			),
		),
	});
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

	for (const table of selected) findings.set(table.id, []);
	const record = (
		id: LookupTableId,
		workerScope: string,
		issues: readonly ValidationError[],
	) => {
		const previous = findings.get(id);
		// A worker who is outside every assignment receives a real empty fixture.
		// Preserve that native result while checking every delivered choice.
		const problems = issues.filter(
			({ code }) => code !== "LOOKUP_SELECT_SOURCE_EMPTY",
		);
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
							table.id === id &&
							(table.workerAccess === "assigned" ||
								table.hq?.source?.distribution === "assigned"),
					),
			),
		),
	};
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
			const expected = await projectedDelivery(definition, projection.rows);
			delivered
				.get(definition.id)
				?.update(canonicalJsonDigest([member.worker.userId, expected]));
		}
		const definitions = localGlobal.definitions.map(
			(table) => fixtures.get(table.id)?.definition ?? table,
		);
		const rowsByTable = new Map(localGlobal.rowsByTable);
		for (const definition of definitions) {
			if (!dependencies.has(definition.id)) continue;
			const observed = fixtures.get(definition.id);
			const projected = observed ? undefined : planned.get(definition.id);
			const rows = observed?.rows ?? projected?.rows;
			if (!rows) continue;
			const delivered: LookupFixtureRow[] = [];
			for await (const { row } of rows())
				delivered.push(projected ? hqWorkerRow(definition, row) : row);
			rowsByTable.set(definition.id, delivered);
		}
		const workerFixtures = { ...localGlobal, definitions, rowsByTable };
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
		const webFixtures = { ...localGlobal, rowsByTable };
		const representative = web[0];
		for (const table of selected) {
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
	return { findings, delivery };
}
