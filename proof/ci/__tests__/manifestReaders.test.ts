// What the surface manifest and the lane's manifest check must say alike.
//
// A REFUSED entry that splits a key by value class is held only where the lane
// can read that class of a use: the check asks the class's reader, by the
// entry's id, in proof/checks/manifest_value_classes.py (VALUE_CLASSES), and a
// REFUSED class with no reader leaves every use of its keys undecided
// (proof/checks/manifest_usage.py::standing), a difference no register entry
// may hold. Its one exception is an entry refused only because HQ's build
// refuses its state, whose uses the bar reports
// (manifest_usage.py::Entry.refused_by_hq_build). The lane's own test holds the
// same rule (test_manifest_value_classes.py::
// test_every_keyed_refused_class_has_a_reader_or_is_a_known_gap), but it runs
// only where the lane runs its packages, so an entry added without its reader
// passed a pull request and failed every document that uses its keys a night
// later. The plausible failure held here: a new REFUSED entry with a value
// class, and no reader registered for it nor its keys listed as one no export
// uses (KNOWN_GAPS).
//
// The two Python names are read through Python's own parser (`ast`), which
// the machine's Python has with nothing but its standard library, never by
// matching their source text.

import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
	holdsWorkerActionKey,
	holdsWorkerBlockRow,
} from "@/lib/commcare/reader/worldEntities";
import {
	SERVER_ORDER_RECORD_KEYS,
	serverOrderKeyNovaReserves,
} from "@/lib/commcare/suite/case-search/requestOrder";
import { loadManifest } from "@/lib/commcare/surface/__tests__/loadManifest";
import type { InventoryEntry } from "@/lib/commcare/surface/schema";
import { sourceWritePropertyProblem } from "@/lib/domain/questionId";
import {
	DEVICE_ONLY_CASE_PROPERTIES,
	FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES,
} from "@/lib/domain/standardCaseProperties";

const run = promisify(execFile);
const WORKTREE = resolve(import.meta.dirname, "..", "..", "..");
const CHECKS = join(WORKTREE, "proof", "checks");

// Prints the keys of a module-level dict literal, or the members of a module-level frozenset({...}) literal, as
// JSON: argv is the file and the name.
const READ_NAME = `
import ast, json, sys
path, name = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8") as handle:
    tree = ast.parse(handle.read())
for node in tree.body:
    if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in node.targets):
        value = node.value
        if isinstance(value, ast.Call) and value.args:
            value = value.args[0]
        members = value.keys if isinstance(value, ast.Dict) else value.elts
        if not all(isinstance(m, ast.Constant) and isinstance(m.value, str) for m in members):
            sys.exit(f"{name} in {path} holds a member that is no string literal")
        print(json.dumps([m.value for m in members]))
        break
else:
    sys.exit(f"{path} assigns no {name} at its top level")
`;

async function pythonNames(file: string, name: string): Promise<Set<string>> {
	const { stdout } = await run(
		"python3",
		["-I", "-c", READ_NAME, join(CHECKS, file), name],
		{ cwd: WORKTREE },
	);
	return new Set(JSON.parse(stdout) as string[]);
}

/** Whether the lane needs a reader of the entry's value class to decide a use of its keys. */
function needsReader(entry: InventoryEntry): boolean {
	if (entry.disposition !== "REFUSED" || entry.valueClass === undefined) {
		return false;
	}
	return !entry.reasons.every((reason) => reason.kind === "not-hq-buildable");
}

/** The entries the lane cannot decide a use of: needing a reader, with none and not a known gap. */
function undecidable(
	inventory: readonly InventoryEntry[],
	readers: ReadonlySet<string>,
	gaps: ReadonlySet<string>,
): string[] {
	return inventory
		.filter(
			(entry) =>
				needsReader(entry) && !readers.has(entry.id) && !gaps.has(entry.id),
		)
		.map((entry) => entry.id)
		.sort();
}

it("gives every refused value class the lane must read a reader there", async () => {
	const { inventory } = loadManifest();
	const [readers, gaps] = await Promise.all([
		pythonNames("manifest_value_classes.py", "VALUE_CLASSES"),
		pythonNames("test_manifest_value_classes.py", "KNOWN_GAPS"),
	]);
	expect(undecidable(inventory, readers, gaps)).toEqual([]);
	// A reader is consulted by its entry's id, so one whose entry was renamed or removed reads nothing.
	const ids = new Set(inventory.map((entry) => entry.id));
	expect([...readers].filter((id) => !ids.has(id)).sort()).toEqual([]);
	// A known gap names an entry that still needs a reader and has none; one given a reader leaves the list.
	const needing = new Set(
		inventory.filter(needsReader).map((entry) => entry.id),
	);
	expect(
		[...gaps].filter((id) => !needing.has(id) || readers.has(id)).sort(),
	).toEqual([]);
});

it("names an entry by its id when its refused class has no reader, and not one the bar reports", async () => {
	const { inventory } = loadManifest();
	const [readers, gaps] = await Promise.all([
		pythonNames("manifest_value_classes.py", "VALUE_CLASSES"),
		pythonNames("test_manifest_value_classes.py", "KNOWN_GAPS"),
	]);
	const read = inventory.find(
		(entry) => needsReader(entry) && readers.has(entry.id),
	);
	if (read === undefined || read.disposition !== "REFUSED") {
		throw new Error("The manifest holds no REFUSED entry with a reader.");
	}
	// The same entry with its reader gone is named; refused only because HQ's build refuses it, it is the bar's.
	const unread = new Set([...readers].filter((id) => id !== read.id));
	expect(undecidable(inventory, unread, gaps)).toEqual([read.id]);
	const barOnly: InventoryEntry = {
		...read,
		reasons: [
			{
				kind: "not-hq-buildable",
				named: "the build's refusal",
			},
		],
	};
	expect(
		undecidable(
			inventory.map((entry) => (entry === read ? barOnly : entry)),
			unread,
			gaps,
		),
	).toEqual([]);
});

// The lane reads a SaveToCase block's update row as Nova's reserved-key class by a list of its own
// (proof/checks/case_property_names.py::SAVE_TO_CASE_RESERVED_UPDATE_KEYS), since the lane imports nothing of
// Nova's. The plausible failure held here: a name the gate comes to reserve, or stops reserving, that the lane's
// list does not follow, so the lane holds a row under that class the reader holds under another, or the reverse.
it("reads a SaveToCase block's reserved update keys as the commit gate reserves them", async () => {
	const lane = await pythonNames(
		"case_property_names.py",
		"SAVE_TO_CASE_RESERVED_UPDATE_KEYS",
	);
	// The block's own rows (a retype, a rename, the owner) are read apart.
	const apart = new Set(["case_type", "case_name", "owner_id"]);
	expect([...lane].sort()).toEqual(
		[...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES]
			.filter((name) => !apart.has(name))
			.sort(),
	);
});

it("reads the same Search properties kept outside the server index", async () => {
	const deviceOnly = await pythonNames(
		"case_property_names.py",
		"SERVER_SEARCH_DEVICE_ONLY_KEYS",
	);
	expect([...deviceOnly].sort()).toEqual(
		[...DEVICE_ONLY_CASE_PROPERTIES].sort(),
	);
});

// The lane reads a server order's key as one naming a property Nova reserves by lists of its own
// (proof/checks/case_property_names.py::order_key_reserved), as the reader asks
// lib/commcare/suite/case-search/requestOrder.ts::serverOrderKeyNovaReserves. The plausible failure held here: a
// record key the reader comes to read, or a name the gate comes to reserve, that the lane's lists do not follow.
it("reads a server order's reserved keys as the reader refuses them", async () => {
	const [recordKeys, ownRows, saveToCase] = await Promise.all(
		[
			"SERVER_ORDER_RECORD_KEYS",
			"CASE_OPERATION_OWN_ROWS",
			"SAVE_TO_CASE_RESERVED_UPDATE_KEYS",
		].map((name) => pythonNames("case_property_names.py", name)),
	);
	expect([...recordKeys].sort()).toEqual([...SERVER_ORDER_RECORD_KEYS].sort());
	expect([...new Set([...ownRows, ...saveToCase])].sort()).toEqual(
		[...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES].sort(),
	);
	for (const key of [
		...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES,
		...SERVER_ORDER_RECORD_KEYS,
		"priority",
	])
		expect(serverOrderKeyNovaReserves(key), key).toBe(
			!recordKeys.has(key) && (ownRows.has(key) || saveToCase.has(key)),
		);
});

// The lane reads a write of the worker's record to a key the case keeps as nothing Nova holds by a rule of its own
// (proof/checks/case_property_grammar.py: worker_action_key_refused for a key of an action's map, which HQ's build
// writes, and worker_block_row_refused for a row of a SaveToCase block), written from CommCare's sources apart from
// the reader's (lib/commcare/reader/worldEntities.ts: holdsWorkerActionKey, holdsWorkerBlockRow). Both are held to
// what CommCare keeps: HQ's build writes an action's `name` as the case's name and its `owner_id` as its owner
// (xform.py::XFormCaseBlock.add_case_updates), a block names them `case_name` and `owner_id`, HQ's server and Core
// keep a block's `status` and `last_modified` as values of the case (update_strategy.py::_apply_update_action,
// CaseXmlParser.updateCase) and Core its `date_opened` as the opening day, and no case write is bounded by the 255
// characters HQ's Data Dictionary catalogs: HQ keeps a name of up to 50,000 bytes and Core one of up to 65,535
// (proof/editors/test_remaining_save_to_case.py::test_case_property_round_trips_through_native_storage). The
// plausible failure held here: either rule comes to refuse a key CommCare keeps, or to hold one it does not, so the
// lane holds an export's write the reader refuses, or refuses one it reads.
const WORKER_KEYS_RULE = `
import json, sys
sys.path.insert(0, sys.argv[1])
from proof.checks.case_property_grammar import (
    hq_build_refuses_action_key, worker_action_key_refused, worker_block_row_refused,
)
print(json.dumps({
    key: [hq_build_refuses_action_key(key), worker_action_key_refused(key), worker_block_row_refused(key)]
    for key in json.loads(sys.argv[2])
}))
`;

/** Each key: whether HQ's build refuses it as an action's key, and whether
 *  the worker's record keeps nothing Nova holds of it written by an action
 *  and by a SaveToCase block's row. */
const WORKER_KEY_TRUTH: Record<string, readonly [boolean, boolean, boolean]> = {
	owner_id: [false, false, false],
	name: [false, false, true],
	case_name: [true, false, false],
	case_type: [true, false, true],
	date_opened: [true, false, false],
	"date-opened": [true, false, true],
	"external-id": [true, false, true],
	external_id: [false, false, false],
	status: [true, false, false],
	last_modified: [true, false, false],
	closed: [true, false, true],
	username: [false, false, false],
	hq_user_id: [false, false, false],
	location_id: [false, false, false],
	user_type: [false, false, false],
	team: [false, false, false],
	Région: [false, false, false],
	"1team": [true, false, true],
	[`w${"x".repeat(254)}`]: [false, false, false],
	[`w${"x".repeat(255)}`]: [false, false, false],
	[`w${"x".repeat(1023)}`]: [false, false, false],
};

it("reads the keys the worker's record keeps as CommCare keeps them, in the lane and the reader alike", async () => {
	const keys = Object.keys(WORKER_KEY_TRUTH);
	const { stdout } = await run(
		"python3",
		["-I", "-c", WORKER_KEYS_RULE, WORKTREE, JSON.stringify(keys)],
		{ cwd: WORKTREE },
	);
	expect(JSON.parse(stdout)).toEqual(WORKER_KEY_TRUTH);
	for (const key of keys) {
		const [buildRefuses, actionRefused, blockRefused] = WORKER_KEY_TRUTH[key];
		if (!buildRefuses)
			expect(!holdsWorkerActionKey(key), `${key} in an action`).toBe(
				actionRefused,
			);
		// A row HQ's form builder cannot edit the reader reads as a class of its
		// own, whatever case it writes (`saveToCase.ts::refusedRowKey`).
		if (sourceWritePropertyProblem(key) === undefined)
			expect(!holdsWorkerBlockRow(key), `${key} in a SaveToCase block`).toBe(
				blockRefused,
			);
	}
});
