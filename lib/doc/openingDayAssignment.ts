import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { caseWriteKeyId } from "@/lib/doc/caseWriteKeys";
import type { BlueprintDoc, Mutation, Uuid } from "@/lib/doc/types";
import { documentAnswer, partAnswer } from "@/lib/domain/answers";
import {
	openingDayInputs,
	openingPropertyKey,
	visitOpeningInputs,
} from "@/lib/domain/caseWriteMark";
import { dependencyComponents } from "@/lib/domain/dependencyComponents";
import {
	openingDayPropertyWriters,
	openingPositions,
} from "@/lib/domain/expression/inference";
import { type Expression, isExpression } from "@/lib/domain/expression/types";
import { openingAssignmentPropertyType } from "@/lib/domain/formOpeningAssignments";
import { formSliceOf } from "@/lib/domain/formSlice";
import type {
	CaseOperation,
	CaseOperationWrite,
	CaseWriteKey,
	Form,
} from "@/lib/domain/forms";
import { visitOpeningProperties } from "@/lib/domain/openingDayProperties";
import { CASE_OPENED_DAY_PROPERTY } from "@/lib/domain/standardCaseProperties";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";

export function openingWriteId(operation: Uuid, key: CaseWriteKey) {
	return JSON.stringify([operation, caseWriteKeyId(key)]);
}

const indexedOpenings = partAnswer(
	"opening day assignments",
	(operations: readonly CaseOperation[]) => {
		const result = new Map<
			string,
			{ operation: CaseOperation; write: CaseOperationWrite }
		>();
		for (const operation of operations) {
			for (const write of operation.writes ?? []) {
				if (write.property === CASE_OPENED_DAY_PROPERTY)
					result.set(openingWriteId(operation.uuid, write), {
						operation,
						write,
					});
			}
		}
		return result;
	},
);

export function openingWritesOf(form: Form | undefined) {
	return form?.caseOperations?.length
		? indexedOpenings(form.caseOperations)
		: undefined;
}

const assignedLoads = partAnswer(
	"opening day loads",
	(loads: NonNullable<Form["openingAssignments"]>) => {
		const byField = new Map<
			Uuid,
			{ index: number; load: (typeof loads)[number] }[]
		>();
		for (const [index, load] of loads.entries()) {
			const values = byField.get(load.field) ?? [];
			values.push({ index, load });
			byField.set(load.field, values);
		}
		return byField;
	},
);

function formInputs(doc: BlueprintDoc, form: Uuid) {
	const assignments = doc.forms[form]?.openingAssignments;
	let order: ReturnType<typeof openingPositions> | undefined;
	return {
		writes: openingWritesOf(doc.forms[form]),
		loads: assignments?.length ? assignedLoads(assignments) : undefined,
		position(uuid: Uuid) {
			if (!order) {
				const slice = formSliceOf(doc, form);
				if (!slice) return;
				order = openingPositions(slice);
			}
			return order.get(uuid);
		},
	};
}

/** The reducer checks a run of mark-only commands against the same inputs.
 * A draft never enters the document's answer cache. Retain these three
 * indexes just for that run and discard them before any other command. */
export function openingAssignmentsIn(doc: BlueprintDoc) {
	const forms = new Map<Uuid, ReturnType<typeof formInputs>>();
	return (form: Uuid, operation: Uuid, key: CaseWriteKey) => {
		let inputs = forms.get(form);
		if (!inputs) {
			inputs = formInputs(doc, form);
			forms.set(form, inputs);
		}
		return openingAssignment(doc, form, operation, key, inputs);
	};
}

/** The value a write saves, including the Hidden Values that supply it.
 * A condition on the write does not change its assignment. */
export function openingAssignment(
	doc: BlueprintDoc,
	form: Uuid,
	operation: Uuid,
	key: CaseWriteKey,
	inputs = formInputs(doc, form),
) {
	const write = inputs.writes?.get(openingWriteId(operation, key))?.write;
	if (!write) return;
	const { binding, properties } = localAssignment(
		doc,
		form,
		write.value,
		inputs,
	);
	if (!properties.size) return binding;
	const digests = propertyDigests(doc);
	return {
		...binding,
		properties: [...properties].map((key) => [key, digests.get(key)]),
	};
}

function localAssignment(
	doc: BlueprintDoc,
	form: Uuid,
	value: Expression,
	inputs: ReturnType<typeof formInputs>,
) {
	const properties = new Set<string>();
	const add = (type: string, property: string) => {
		properties.add(openingPropertyKey(doc, type, property));
	};
	const { sources, fields, counts, connect } = openingDayInputs(
		doc,
		value,
		undefined,
		(expression) => visitOpeningProperties(doc, expression, add),
	);
	// Moving a starting answer across another input can change the
	// captured value. Unrelated questions do not affect that order.
	const values = [...fields].flatMap((uuid) => {
		const field = doc.fields[uuid];
		if (
			!field ||
			!("default_value" in field) ||
			field.default_value === undefined
		)
			return [];
		const at = inputs.position(uuid)?.at;
		return at === undefined ? [] : [{ uuid, value: field.default_value, at }];
	});
	const starts = values.length
		? values
				.sort((a, b) => a.at - b.at)
				.map(({ uuid, value }) => ({ uuid, value }))
		: undefined;
	const byField = inputs.loads;
	const loads = byField
		? [...fields]
				.flatMap((uuid) => byField.get(uuid) ?? [])
				.sort((a, b) => a.index - b.index)
				.map(({ load }) => load)
		: undefined;
	for (const load of loads ?? []) {
		const type = openingAssignmentPropertyType(doc, form, load);
		if (type !== undefined) add(type, load.property);
	}
	const questions = [...fields].flatMap((uuid) => {
		const field = doc.fields[uuid];
		return field && field.kind !== "hidden" ? [{ uuid, kind: field.kind }] : [];
	});
	// An inserted repeat row sees the settled values of its parent.
	// Entering or leaving that row can change a capture without changing
	// the relative order of its questions.
	const events = [...fields, ...counts.keys()].map((uuid) => ({
		uuid,
		scope: inputs.position(uuid)?.scope,
	}));
	return {
		properties,
		binding: {
			value,
			events,
			sources,
			questions,
			counts: [...counts],
			...(connect.size > 0 && { connect: [...connect] }),
			starts,
			loads: loads?.length ? loads : undefined,
		},
	};
}

function digestOf(value: unknown) {
	return bytesToHex(sha256(new TextEncoder().encode(canonicalJsonText(value))));
}

// Calculation chains share their sets of starting answers. Use a persistent
// treap ordered by position, with a stable priority per answer. Inserting
// another trigger rebuilds only the search path. The shape and digest
// depend on relative order, never on gaps or the order of discovery.
interface Trigger {
	readonly key: string;
	readonly at: number;
	readonly priority: string;
	readonly digest: string;
	readonly left?: Trigger;
	readonly right?: Trigger;
}

function withChildren(
	node: Trigger,
	left: Trigger | undefined,
	right: Trigger | undefined,
): Trigger {
	if (node.left === left && node.right === right) return node;
	return {
		...node,
		left,
		right,
		digest: digestOf([left?.digest, node.key, right?.digest]),
	};
}

// Split around a position, leaving out the starting answer at that position.
function split(
	root: Trigger | undefined,
	at: number,
): [Trigger | undefined, Trigger | undefined] {
	if (!root) return [undefined, undefined];
	if (root.at === at) return [root.left, root.right];
	if (root.at < at) {
		const [left, right] = split(root.right, at);
		return [withChildren(root, root.left, left), right];
	}
	const [left, right] = split(root.left, at);
	return [left, withChildren(root, right, root.right)];
}

function union(
	a: Trigger | undefined,
	b: Trigger | undefined,
): Trigger | undefined {
	if (!a || a === b) return b;
	if (!b) return a;
	if (a.priority < b.priority) return union(b, a);
	const [left, right] = split(b, a.at);
	return withChildren(a, union(a.left, left), union(a.right, right));
}

/** A starting answer can capture only its own inputs. Follow calculations
 * back to their triggers within the form. Do not cross into a case property
 * writer or another default's inputs. Those have their own digests. */
function precedingTriggers(
	starts: ReadonlyMap<string, { at: number; inputs: string[] }>,
	calculations: Map<string, string[]>,
	record: (key: string, entry: string, value: unknown) => void,
) {
	if (!starts.size) return;
	for (const key of starts.keys())
		if (!calculations.has(key)) calculations.set(key, []);
	const parts = dependencyComponents(calculations);
	const triggers = new Map<string, Trigger | undefined>();
	for (const [key, part] of parts) {
		if (triggers.has(key)) continue;
		let root: Trigger | undefined;
		for (const member of part) {
			const start = starts.get(member);
			if (start) {
				const digest = digestOf([undefined, member, undefined]);
				root = union(root, {
					key: member,
					at: start.at,
					priority: digest,
					digest,
				});
			}
			for (const input of calculations.get(member) ?? [])
				if (parts.get(input) !== part) root = union(root, triggers.get(input));
		}
		for (const member of part) triggers.set(member, root);
	}
	for (const [key, { at, inputs }] of starts) {
		// A read can see a field's own default or a calculation triggered
		// by another default, whichever ran last.
		let root: Trigger | undefined;
		for (const input of inputs) root = union(root, triggers.get(input));
		const [before] = split(root, at);
		if (before) record(key, "preceding", before.digest);
	}
}

/** A case property can receive the answers of several forms. Share the
 * digests of both the properties and the individual fields supplying them.
 * In particular, N writes along one chain of Hidden Values each name their
 * own answer, not a copy of every earlier calculation in the chain. */
const propertyDigests = documentAnswer(
	"opening day case sources",
	(doc: BlueprintDoc) => {
		const forms = new Map<Uuid, ReturnType<typeof formInputs>>();
		const writers = new Map<string, Map<string, string[]>>();
		const reads = new Map<string, string[]>();
		const answers = new Map<
			string,
			{ uuid: Uuid; form: Uuid; generated?: Expression }
		>();
		const starts = new Map<string, { at: number; inputs: string[] }>();
		const calculations = new Map<string, string[]>();
		const record = (key: string, entry: string, value: unknown) => {
			const byEntry = writers.get(key) ?? new Map<string, string[]>();
			const sources = byEntry.get(entry) ?? [];
			sources.push(digestOf(value));
			byEntry.set(entry, sources);
			writers.set(key, byEntry);
		};
		const inspect = (form: Uuid, links: string[], value: Expression) => {
			const direct = visitOpeningInputs(
				doc.fields,
				value,
				undefined,
				(uuid, generated) => {
					const name = generated
						? JSON.stringify(["generated", generated.key])
						: uuid;
					links.push(name);
					if (!answers.has(name))
						answers.set(name, { form, uuid, generated: generated?.value });
				},
			);
			if (direct.readsProperty)
				visitOpeningProperties(doc, value, (type, property) =>
					links.push(openingPropertyKey(doc, type, property)),
				);
		};
		for (const writer of openingDayPropertyWriters(doc)) {
			const { form, entry, caseType, property, value } = writer;
			const key = openingPropertyKey(doc, caseType, property);
			const links: string[] = [];
			inspect(form, links, value);
			record(key, entry, { writer, links });
			const dependencies = reads.get(key) ?? [];
			for (const input of links) dependencies.push(input);
			reads.set(key, dependencies);
		}
		// Map iteration sees the newly discovered inputs, including calculations
		// and repeat counts. A cycle adds no answer twice.
		for (const [key, { form, uuid, generated }] of answers) {
			let inputs = forms.get(form);
			if (!inputs) {
				inputs = formInputs(doc, form);
				forms.set(form, inputs);
			}
			const links: string[] = [];
			reads.set(key, links);
			const position = inputs.position(uuid);
			const scope = position?.scope;
			if (generated) {
				inspect(form, links, generated);
				calculations.set(key, links);
				record(key, form, { scope, generated, links });
				continue;
			}
			const field = doc.fields[uuid];
			if (!field) continue;
			const start = "default_value" in field ? field.default_value : undefined;
			const hidden =
				field.kind === "hidden"
					? { calculate: field.calculate, answerType: field.answerType }
					: undefined;
			if (isExpression(start)) {
				inspect(form, links, start);
				if (position) starts.set(key, { at: position.at, inputs: [...links] });
			}
			if (isExpression(hidden?.calculate)) {
				const calculated: string[] = [];
				inspect(form, calculated, hidden.calculate);
				calculations.set(key, calculated);
				for (const source of calculated) links.push(source);
			}
			const loads = inputs.loads?.get(uuid);
			for (const { load } of loads ?? []) {
				const type = openingAssignmentPropertyType(doc, form, load);
				if (type !== undefined)
					links.push(openingPropertyKey(doc, type, load.property));
			}
			record(key, form, {
				scope,
				kind: field.kind,
				hidden,
				start,
				loads: loads?.map((item) => item.load),
				links,
			});
		}
		precedingTriggers(starts, calculations, record);
		// Sort entries by identity because hydration can reorder form keys.
		// The order of the writes inside an entry stays significant.
		const parts = dependencyComponents(reads);
		const digests = new Map<string, string>();
		for (const [key, part] of parts) {
			if (!writers.has(key) || digests.has(key)) continue;
			const group = [...part].sort().map((member) => {
				const sources = writers.get(member);
				const external = (reads.get(member) ?? []).filter(
					(name) => parts.get(name) !== part,
				);
				return {
					member,
					sources: sources
						? [...sources.keys()].sort().map((entry) => sources.get(entry))
						: [],
					inputs: [...new Set(external)]
						.sort()
						.map((name) => [name, digests.get(name)]),
				};
			});
			const digest = digestOf(group);
			for (const member of part) digests.set(member, digest);
		}
		return digests;
	},
);

/** One digest on the browser and the authoritative save. An edit in
 * another tab can land between the local Undo and its autosave. */
export function openingAssignmentDigest(
	assignment: NonNullable<ReturnType<typeof openingAssignment>>,
): string {
	return digestOf(assignment);
}

/** An inverse can restore an existing mark by changing only the source
 * calculation and the mark itself. Wait for all the source edits before
 * checking that the write still saves the assignment the author edited.
 * A whole write added back by Undo carries its own original expression. */
export function guardOpeningMarkChanges(
	target: BlueprintDoc,
	delta: Mutation[],
): Mutation[] {
	const marks: Mutation[] = [];
	const assignments = openingAssignmentsIn(target);
	const rest = delta.filter((mutation) => {
		if (mutation.kind !== "updateForm") return true;
		const change = mutation.caseOperationPatch;
		if (
			change?.operation !== "update-write" ||
			change.key.property !== CASE_OPENED_DAY_PROPERTY ||
			change.patch.value !== undefined ||
			change.patch.reservedName === undefined
		)
			return true;
		const assignment = assignments(mutation.uuid, change.uuid, change.key);
		if (!assignment) throw new Error("The restored opening day is missing.");
		marks.push({
			kind: "updateForm",
			uuid: mutation.uuid,
			patch: {},
			caseOperationPatch: {
				operation: "update-write",
				uuid: change.uuid,
				key: change.key,
				openingAssignmentDigest: openingAssignmentDigest(assignment),
				patch: { reservedName: change.patch.reservedName },
			},
		});
		delete change.patch.reservedName;
		if (Object.keys(change.patch).length) return true;
		delete mutation.caseOperationPatch;
		return Object.keys(mutation.patch).length > 0;
	});
	return marks.length ? [...rest, ...marks] : delta;
}

/** A case property can supply an opening day in a different form.
 * Admission and Undo must recheck the same changes of input. */
export function openingSourcesChanged(
	before: BlueprintDoc,
	after: BlueprintDoc,
) {
	return (
		before.forms !== after.forms ||
		before.fields !== after.fields ||
		before.fieldOrder !== after.fieldOrder ||
		before.caseTypes !== after.caseTypes ||
		before.modules !== after.modules ||
		before.formOrder !== after.formOrder
	);
}
