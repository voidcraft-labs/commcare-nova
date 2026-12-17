import { answerOver, answerOverBy } from "../answers";
import { detachedCopyOf } from "../settled";
import type { Uuid } from "../uuid";
import { FORM_METADATA_ROLES } from "./formMetadata";
import type { FormStructure } from "./formStructure";
import { type FormNodeRef, formNodeKey } from "./types";

/** A supplied projection spells nodes; the graph itself stores only identity. */
export interface FormNodeStep {
	readonly name: string;
	readonly attribute?: true;
	readonly wildcard?: true;
}

export interface FormNodeGraph {
	readonly root: Extract<FormNodeRef, { kind: "form-root" }>;
	has(node: FormNodeRef): boolean;
	/** Fixed sibling occurrences, independent of authored repeat rows. */
	physicalMultiplicity?(node: FormNodeRef): number | undefined;
	/** A generated row that runs once for each selected case. */
	selectedCaseRow?(node: FormNodeRef): FormNodeRef | undefined;
	parent(node: FormNodeRef): FormNodeRef | undefined;
	children(node: FormNodeRef): readonly FormNodeRef[];
	/** Root-inclusive coordinates. Count results are declared coordinates even
	 * when a direct count has no incoming read and needs no physical carrier. */
	path(node: FormNodeRef): readonly FormNodeRef[] | undefined;
}

/** `node` as the graph stores it: the keys that name it (`formNodeKey`) and
 *  no other. A caller may pass a field or row read as a node, whose spelling
 *  and filters name nothing, and a path the graph keeps answers every later
 *  caller that names the same node. */
function identityOf(node: FormNodeRef): FormNodeRef {
	switch (node.kind) {
		case "field":
			return {
				kind: "field",
				uuid: node.uuid,
				...(node.role === undefined ? {} : { role: node.role }),
			};
		case "repeat-row":
			return {
				kind: "repeat-row",
				repeat: node.repeat,
				attribute: node.attribute,
			};
		default:
			// The caller's node where nothing can write it, and otherwise a
			// copy, so the path that holds it, kept frozen, freezes nothing the
			// caller holds.
			return detachedCopyOf(node);
	}
}

/** The finite instance shape an expression can name. A generated node's
 * owner and role are its identity; names and query-row spelling are
 * projections. Kept for a structure the table gave out
 * (`answers.ts::answerOver`). */
export const formNodeGraph = answerOver(
	"form node graph",
	(form: FormStructure): FormNodeGraph => ({
		root: formRoot(form),
		has: (node) => nodePath(form, formNodeKey(node), node) !== undefined,
		parent: (node) =>
			nodePath(form, formNodeKey(node), node) === undefined
				? undefined
				: parentOf(form, node),
		children: (node) => childrenOf(form, node),
		path: (node) => nodePath(form, formNodeKey(node), node),
	}),
	{ heldWhileDeriving: true },
);

/** The node `form` declares, from its root down to `node`, by the node's
 * identity (`formNodeKey`): the first node asked under a key answers for
 * every node that shares it. Nothing where `form` declares no such node. Kept
 * for a structure the table gave out and the key (`answers.ts::answerOverBy`). */
const nodePath = answerOverBy(
	"form node path",
	(key: string, _node: FormNodeRef) => key,
	(
		form: FormStructure,
		_key: string,
		node: FormNodeRef,
	): readonly FormNodeRef[] | undefined => {
		const result: FormNodeRef[] = [];
		const seen = new Set<string>();
		let current: FormNodeRef | undefined = identityOf(node);
		while (current !== undefined && declared(form, current)) {
			const currentKey = formNodeKey(current);
			if (seen.has(currentKey)) break;
			seen.add(currentKey);
			result.unshift(current);
			if (current.kind === "form-root") return result;
			current = parentOf(form, current);
		}
		return undefined;
	},
	{ heldWhileDeriving: true },
);

function formRoot(form: FormStructure) {
	return { kind: "form-root", form: form.formUuid } as const;
}

function fieldNode(uuid: Uuid): FormNodeRef {
	return { kind: "field", uuid };
}

function parentField(form: FormStructure, uuid: Uuid): FormNodeRef | undefined {
	const field = form.fields.get(uuid);
	return field === undefined
		? undefined
		: field.parent === form.formUuid
			? formRoot(form)
			: fieldNode(field.parent);
}

function declared(form: FormStructure, node: FormNodeRef): boolean {
	switch (node.kind) {
		case "form-root":
			return node.form === form.formUuid;
		case "form-child-path":
			return true;
		case "form-case-effect":
			return form.caseOperationRepeats?.has(node.operation) === true;
		case "form-meta":
			return (
				node.form === form.formUuid &&
				(node.role !== "location" || form.metadataHasLocation === true)
			);
		case "field": {
			const field = form.fields.get(node.uuid);
			return (
				field !== undefined &&
				(node.role === undefined ||
					(field.kind === "repeat" && field.repeatMode === "query_bound"))
			);
		}
		case "repeat-row": {
			const field = form.fields.get(node.repeat);
			return field?.kind === "repeat" && field.repeatMode === "query_bound";
		}
		case "repeat": {
			const field = form.fields.get(node.repeat);
			return (
				field?.kind === "repeat" &&
				field.repeatMode ===
					(node.role === "count-result" ? "count_bound" : "query_bound")
			);
		}
		case "connect-learn":
			return form.fields.get(node.activity)?.activityKind === "learning-module";
		case "connect-assessment":
			return form.fields.get(node.activity)?.activityKind === "assessment";
		case "connect-delivery":
			return form.fields.get(node.activity)?.activityKind === "delivery";
		case "connect-task":
			return form.fields.get(node.activity)?.activityKind === "assigned-task";
	}
}

function parentOf(
	form: FormStructure,
	node: FormNodeRef,
): FormNodeRef | undefined {
	switch (node.kind) {
		case "form-root":
			return undefined;
		case "form-child-path": {
			const [first, ...rest] = node.steps;
			return rest.length === 0
				? node.anchor
				: { ...node, steps: [first, ...rest.slice(0, -1)] };
		}
		case "form-case-effect": {
			const { facet } = node;
			switch (facet.role) {
				case "transaction":
				case "wrapper":
				case "related-wrapper": {
					const repeat = form.caseOperationRepeats?.get(node.operation);
					return repeat === undefined ? formRoot(form) : fieldNode(repeat);
				}
				case "case-id":
				case "modified-at":
				case "worker-id":
				case "create":
				case "update":
				case "index":
				case "close":
				case "attachment":
					return { ...node, facet: { role: "transaction" } };
				case "case-name":
				case "case-type":
				case "owner-id":
					return { ...node, facet: { role: "create" } };
				case "property":
					return { ...node, facet: { role: "update" } };
				case "link":
					return { ...node, facet: { role: "index" } };
				case "link-type":
				case "link-relationship":
					return { ...node, facet: { role: "link", name: facet.name } };
				case "file":
					return { ...node, facet: { role: "attachment" } };
			}
			return undefined;
		}
		case "form-meta":
			return node.role === "container"
				? formRoot(form)
				: { ...node, role: "container" };
		case "field": {
			const field = form.fields.get(node.uuid);
			if (
				node.role === undefined &&
				field?.kind === "repeat" &&
				field.repeatMode === "query_bound"
			)
				return { kind: "field", uuid: node.uuid, role: "query-wrapper" };
			return parentField(form, node.uuid);
		}
		case "repeat-row":
			return fieldNode(node.repeat);
		case "repeat":
			return node.role === "count-result"
				? parentField(form, node.repeat)
				: { kind: "field", uuid: node.repeat, role: "query-wrapper" };
		case "connect-learn":
		case "connect-assessment":
		case "connect-delivery":
		case "connect-task":
			return node.role === "content"
				? fieldNode(node.activity)
				: { ...node, role: "content" };
	}
}

function authoredChildren(
	form: FormStructure,
	parentUuid: Uuid,
): FormNodeRef[] {
	const children: FormNodeRef[] = [];
	for (const uuid of form.fieldOrder.get(parentUuid) ?? []) {
		const field = form.fields.get(uuid);
		if (field === undefined || field.parent !== parentUuid) continue;
		children.push(
			field.kind === "repeat" && field.repeatMode === "query_bound"
				? { kind: "field", uuid, role: "query-wrapper" }
				: fieldNode(uuid),
		);
		if (field.kind === "repeat" && field.repeatMode === "count_bound")
			children.push({ kind: "repeat", repeat: uuid, role: "count-result" });
	}
	return children;
}

function childrenOf(
	form: FormStructure,
	node: FormNodeRef,
): readonly FormNodeRef[] {
	if (nodePath(form, formNodeKey(node), node) === undefined) return [];
	switch (node.kind) {
		case "form-root":
			return [
				...authoredChildren(form, form.formUuid),
				{ kind: "form-meta", form: form.formUuid, role: "container" },
			];
		case "form-meta":
			return node.role === "container"
				? FORM_METADATA_ROLES.filter(
						(role) => role !== "location" || form.metadataHasLocation === true,
					).map((role) => ({ ...node, role }))
				: [];
		case "field": {
			const field = form.fields.get(node.uuid);
			if (field?.activityKind !== undefined) {
				const nodeKinds = {
					"learning-module": "connect-learn",
					assessment: "connect-assessment",
					delivery: "connect-delivery",
					"assigned-task": "connect-task",
				} as const;
				return [
					{
						kind: nodeKinds[field.activityKind],
						activity: node.uuid,
						role: "content",
					},
				];
			}
			if (node.role === "query-wrapper")
				return [
					fieldNode(node.uuid),
					{ kind: "repeat", repeat: node.uuid, role: "query-ids" },
					{ kind: "repeat", repeat: node.uuid, role: "query-count" },
					{ kind: "repeat", repeat: node.uuid, role: "query-position" },
				];
			if (field?.kind === "repeat" && field.repeatMode === "query_bound")
				return [
					...authoredChildren(form, node.uuid),
					{ kind: "repeat-row", repeat: node.uuid, attribute: "id" },
					{ kind: "repeat-row", repeat: node.uuid, attribute: "index" },
				];
			return field !== undefined &&
				["group", "section", "repeat"].includes(field.kind)
				? authoredChildren(form, node.uuid)
				: [];
		}
		case "connect-learn":
			return node.role === "content"
				? (["id", "name", "description", "time-estimate"] as const).map(
						(role) => ({ ...node, role }),
					)
				: [];
		case "connect-assessment":
			return node.role === "content"
				? (["id", "score"] as const).map((role) => ({ ...node, role }))
				: [];
		case "connect-delivery":
			return node.role === "content"
				? (
						["id", "name", "entity-id", "entity-name", "work-area-id"] as const
					).map((role) => ({ ...node, role }))
				: [];
		case "connect-task":
			return node.role === "content"
				? (["id", "name", "description"] as const).map((role) => ({
						...node,
						role,
					}))
				: [];
		case "repeat":
		case "repeat-row":
		case "form-case-effect":
		case "form-child-path":
			return [];
	}
}
