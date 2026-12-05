// lib/db/syncUsercaseRow.ts
//
// Keep one worker's `commcare-user` row in step with the document.
//
// HQ's trigger is "each time a user is saved" (`sync_usercase.py::sync_usercases`),
// and Nova's equivalents are the commit that edits a persona and the preview
// that resolves one. Both call this; it is idempotent, so calling it twice
// costs a read and writes nothing.
//
// The row is Nova-managed. No author creates or closes one, and nothing here
// invents a value — the contents come from `usercaseRecord`, the same
// derivation Preview answers `#user/<prop>` from, because the wire resolves
// that hashtag against `casedb` and a projection that drifted from the row
// would make Preview disagree with a device.

import "server-only";

import { v5 as uuidv5 } from "uuid";
import type {
	CaseRow,
	CaseStore,
	ReadOnlyWorkerProfile,
} from "@/lib/case-store";
import {
	assignedLocationUuids,
	isStandardCaseListProperty,
	type Persona,
	personasOf,
	personaUserData,
	type UserCollections,
	type UsercaseWorker,
	usercaseRecord,
} from "@/lib/domain";

/** The first Nova materialization keeps its identity across Project moves.
 * A subsequent HQ-style replacement has its own ID. */
function usercaseIdFor(appId: string, worker: UsercaseWorker): string {
	return uuidv5(
		JSON.stringify(["nova-usercase-v1", appId, worker.id]),
		uuidv5.URL,
	);
}

function deviceWorkerRecord(read: {
	case: CaseRow | undefined;
	hasHistory: boolean;
}): Record<string, string> | undefined {
	const row = read.case;
	if (row === undefined) return read.hasHistory ? {} : undefined;
	const values: Record<string, string> = {};
	for (const [key, value] of Object.entries(row.properties ?? {})) {
		if (value !== null && value !== undefined) values[key] = String(value);
	}
	values.case_name = row.case_name ?? "";
	values.external_id = row.external_id ?? "";
	values.location_id = row.location_id ?? "";
	return values;
}

/** Preview reads the case from the worker's device identity. An existing
 * case whose identity changed does not fall back to the old profile values. */
export async function storedUsercaseProperties(
	store: Pick<CaseStore, "readWorkerRecord">,
	appId: string,
): Promise<Record<string, string> | undefined> {
	const device = await store.readWorkerRecord?.(appId);
	return device === undefined ? undefined : deviceWorkerRecord(device);
}

/** The record split the way the case store stores it: reserved scalars to
 *  their own columns, everything else to the JSONB document. */
function splitRecord(record: Record<string, string>): {
	readonly caseName: string;
	readonly locationId?: string;
	readonly properties: Record<string, string>;
} {
	const properties: Record<string, string> = {};
	for (const [key, value] of Object.entries(record)) {
		if (isStandardCaseListProperty(key) || key === "location_id") continue;
		properties[key] = value;
	}
	// A worker detail named `location_id` is the record's own location, as
	// CommCare HQ's user-case sync leaves it: the sync writes it as a case
	// block key, which HQ keeps in the case's location column
	// (`update_strategy.py::SqlCaseUpdateStrategy._apply_update_action`).
	return {
		caseName: record.case_name ?? "",
		...(record.location_id === undefined
			? {}
			: { locationId: record.location_id }),
		properties,
	};
}

/** A viewing session uses the same first record as an editor's first restore. */
export async function readOnlyUsercase(
	store: Pick<CaseStore, "readWorkerRecord">,
	args: Pick<
		SyncUsercaseRowArgs,
		"appId" | "worker" | "authored" | "doc" | "projectSpace"
	>,
): Promise<{
	stored?: Readonly<Record<string, string>>;
	profile?: ReadOnlyWorkerProfile;
}> {
	const saved = await store.readWorkerRecord?.(args.appId);
	if (saved === undefined) return {};
	if (saved.hasHistory) return { stored: deviceWorkerRecord(saved) };
	const stored = usercaseRecord(
		args.worker,
		args.authored,
		args.doc,
		args.projectSpace,
	);
	return {
		stored,
		profile: {
			...splitRecord(stored),
			caseId: usercaseIdFor(args.appId, args.worker),
			workerId: args.worker.id,
		},
	};
}

export interface SyncUsercaseRowArgs {
	readonly appId: string;
	/**
	 * The worker this case belongs to. `store` MUST be bound with the same id
	 * as its `ownerId`: `CaseInsert` carries no `owner_id`, the store stamps it
	 * from the identity it holds, and a usercase owned by anyone else is
	 * outside its own worker's restore.
	 */
	readonly worker: UsercaseWorker;
	/** Authored worker-property values, keyed by property uuid. */
	readonly authored: Record<string, string>;
	readonly doc: UserCollections;
	readonly projectSpace: string | null;
	/**
	 * Create the row when it is missing and otherwise leave it alone.
	 *
	 * The trigger is what this protects. HQ syncs a usercase when a USER IS
	 * SAVED, and Nova's equivalent is the commit that edits a persona. Preview
	 * calls this on every resolve for a different reason — to guarantee the row
	 * EXISTS for a worker no commit ever described — and a full sync on that
	 * path would erase a value a form had just written: a declared property the
	 * persona has no value for is blank in the derived record, so the diff
	 * would overwrite the answer with `""` seconds after the worker gave it.
	 *
	 * Nothing is lost by holding back. The row is what a device reads, the
	 * commit path keeps it in step whenever the document says something new
	 * about that worker, and this returns the STORED properties either way.
	 */
	readonly ensureOnly?: boolean;
}

/**
 * Profile saves synchronize the exact case HQ identifies by external ID.
 * Opening Preview only ensures the first materialization. It never resets
 * a worker case or creates a replacement in response to a form update.
 */
export async function syncUsercaseRow(
	store: Pick<CaseStore, "readWorkerRecord" | "syncWorkerProfile">,
	args: SyncUsercaseRowArgs,
): Promise<{
	readonly created: boolean;
	readonly changed: number;
	readonly stored: Record<string, string> | undefined;
}> {
	const { appId, worker, authored, doc, projectSpace, ensureOnly } = args;
	if (!store.readWorkerRecord || !store.syncWorkerProfile)
		throw new Error("The case store must support worker profile records.");
	if (ensureOnly) {
		const device = await store.readWorkerRecord(appId);
		if (device.hasHistory)
			return { created: false, changed: 0, stored: deviceWorkerRecord(device) };
	}
	const { caseName, locationId, properties } = splitRecord(
		usercaseRecord(worker, authored, doc, projectSpace),
	);
	const result = await store.syncWorkerProfile({
		appId,
		initialCaseId: usercaseIdFor(appId, worker),
		caseName,
		locationId,
		properties,
		ensureOnly,
	});
	return {
		created: result.created,
		changed: result.changed,
		stored: deviceWorkerRecord(result),
	};
}

/**
 * The workers whose case a commit would change.
 *
 * Pure, and that is the point: the overwhelmingly common commit edits a field
 * and touches no worker at all, so it must cost ZERO queries. Syncing every
 * persona on every save would put one read per persona on the autosave path,
 * which fires constantly.
 *
 * A persona qualifies when its derived record differs from the one the prior
 * document implied, or when it is new. That catches every input at once — the
 * name, an authored value, its user type's defaults, and the worker-property
 * catalog itself — without enumerating which mutation kinds matter, a list
 * that would rot the first time a new one is added.
 */
export function workersNeedingUsercaseSync(args: {
	readonly prior: UserCollections;
	readonly next: UserCollections;
	readonly projectSpace: string | null;
}): ReadonlyArray<{
	readonly worker: UsercaseWorker;
	readonly authored: Record<string, string>;
}> {
	const { prior, next, projectSpace } = args;
	const priorPersonas = personasOf(prior);
	const changed: Array<{
		worker: UsercaseWorker;
		authored: Record<string, string>;
	}> = [];
	for (const persona of Object.values(personasOf(next))) {
		const worker = workerFromPersona(persona);
		const authored = personaUserData(persona, next);
		const desired = usercaseRecord(worker, authored, next, projectSpace);
		const before = priorPersonas[persona.uuid];
		const had =
			before === undefined
				? undefined
				: usercaseRecord(
						workerFromPersona(before),
						personaUserData(before, prior),
						prior,
						projectSpace,
					);
		if (had === undefined || !recordsEqual(had, desired)) {
			changed.push({ worker, authored });
		}
	}
	return changed;
}

/** The worker facts a persona supplies, matching what Preview resolves. */
export function workerFromPersona(persona: Persona): UsercaseWorker {
	return {
		id: persona.uuid,
		username: persona.name,
		personName: persona.name,
		email: "",
		locationIds: assignedLocationUuids(persona.locations),
	};
}

function recordsEqual(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

/**
 * The workers a commit removed, whose case must be CLOSED rather than deleted.
 *
 * Matches HQ's deactivation path
 * (`sync_usercase.py::_get_sync_usercase_helper` closes the usercase and
 * leaves the cases that worker owned alone), and it matches Nova's own shipped
 * policy of preserving rows. HQ's reopen-on-return branch has no counterpart
 * here because a persona uuid is never reissued. The row is resolved by its
 * app-scoped hq_user_id; its case id may predate the current allocator.
 */
export function workersWithRemovedUsercases(args: {
	readonly prior: UserCollections;
	readonly next: UserCollections;
}): readonly string[] {
	const remaining = personasOf(args.next);
	return Object.keys(personasOf(args.prior)).filter(
		(uuid) => !Object.hasOwn(remaining, uuid),
	);
}
