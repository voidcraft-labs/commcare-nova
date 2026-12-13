import type { BlueprintDoc } from "@/lib/domain";
import type { FormChild } from "@/lib/domain/expression/context";
import type { FormStructure } from "@/lib/domain/expression/formStructure";
import {
	type FormCaseEffectRef,
	type FormNodeRef,
	formNodeKey,
} from "@/lib/domain/expression/types";
import { inertLookupWireNaming } from "../lookup/naming";
import {
	type DevicePrimaryNode,
	devicePrimaryInstance,
} from "../xform/devicePrimaryInstance";
import type { FormPath } from "../xform/formPath";
import type { FormNodeProjection } from "./formNodeProjection";

type Facet = FormCaseEffectRef["facet"];
const TRANSACTION_ELEMENTS = new Set([
	"create",
	"update",
	"index",
	"close",
	"attachment",
]);

function elementFacet(parent: Facet, name: string): Facet | undefined {
	switch (parent.role) {
		case "transaction":
			return TRANSACTION_ELEMENTS.has(name)
				? {
						role: name as
							| "create"
							| "update"
							| "index"
							| "close"
							| "attachment",
					}
				: undefined;
		case "create":
			switch (name) {
				case "case_name":
					return { role: "case-name" };
				case "case_type":
					return { role: "case-type" };
				case "owner_id":
					return { role: "owner-id" };
				default:
					return undefined;
			}
		case "update":
			return { role: "property", name };
		case "index":
			return { role: "link", name };
		case "attachment":
			return { role: "file", name };
		default:
			return undefined;
	}
}

function attributeFacet(parent: Facet, name: string): Facet | undefined {
	if (parent.role === "transaction") {
		if (name === "case_id") return { role: "case-id" };
		if (name === "date_modified") return { role: "modified-at" };
		if (name === "user_id") return { role: "worker-id" };
	}
	if (parent.role === "link") {
		if (name === "case_type") return { role: "link-type", name: parent.name };
		if (name === "relationship")
			return { role: "link-relationship", name: parent.name };
	}
	return undefined;
}

interface CaseEffectCoordinate {
	readonly node: FormCaseEffectRef;
	readonly path: FormPath;
	readonly coordinates: readonly FormNodeRef[];
}

export interface CaseEffectNodes {
	lookup(node: FormCaseEffectRef): CaseEffectCoordinate | undefined;
	children(parent: FormPath): readonly FormCaseEffectRef[];
	orderedChildren(parent: FormPath): readonly (readonly FormChild[])[];
	multiplicity(path: FormPath): number | undefined;
	selectedCaseRow(node: FormCaseEffectRef): FormNodeRef | undefined;
}

/** Read the case facets from the produced device instance. A discovery
 * projection can emit the layout even when a form formula reads a case
 * facet inside that same layout. The discovery expressions are discarded. */
export function caseEffectNodes(
	doc: BlueprintDoc,
	form: FormStructure,
	base: FormNodeProjection,
): CaseEffectNodes {
	const byKey = new Map<string, CaseEffectCoordinate>();
	const byParent = new Map<string, Map<string, FormCaseEffectRef>>();
	const physicalOccurrences = new Map<string, number>();
	const selectedRows = new Set<string>();
	const known = new Map<string, FormNodeRef>();
	const parents = new Map<string, DevicePrimaryNode[]>();
	const held = new Map<string, FormChild["held"]>();
	function indexLayout(device: ReturnType<typeof devicePrimaryInstance>) {
		for (const [path, { type }] of device.binds) {
			if (type === "xsd:int" || type === "xsd:double") held.set(path, "number");
			if (type === "xsd:date" || type === "xsd:dateTime")
				held.set(path, "date");
			if (type === "xsd:boolean") held.set(path, "boolean");
		}
		function countPhysicalNodes(node: DevicePrimaryNode, path: string): void {
			physicalOccurrences.set(path, (physicalOccurrences.get(path) ?? 0) + 1);
			const attributes = Object.keys(node.attributes);
			if (node.children.length || attributes.length) {
				const rows = parents.get(path);
				if (rows) rows.push(node);
				else parents.set(path, [node]);
			}
			for (const name of attributes) {
				const attribute = `${path}/@${name}`;
				physicalOccurrences.set(
					attribute,
					(physicalOccurrences.get(attribute) ?? 0) + 1,
				);
			}
			for (const child of node.children)
				countPhysicalNodes(child, `${path}/${child.name}`);
		}
		countPhysicalNodes(device.root, `/${device.root.name}`);
		for (const scope of device.selectedCaseScopes)
			selectedRows.add(scope.row.toXPath());
		const visited = new Set<string>();
		function indexAuthored(node: FormNodeRef): void {
			const key = formNodeKey(node);
			if (visited.has(key)) return;
			visited.add(key);
			const path = base.path(node);
			if (path !== undefined) known.set(path.toXPath(), node);
			for (const child of base.graph.children(node)) indexAuthored(child);
		}
		indexAuthored(base.graph.root);

		function record(
			node: FormCaseEffectRef,
			path: FormPath,
			before: readonly FormNodeRef[],
		): readonly FormNodeRef[] {
			const parent = path.parent().toXPath();
			const child = path.toXPath();
			let siblings = byParent.get(parent);
			if (siblings === undefined) {
				siblings = new Map();
				byParent.set(parent, siblings);
			}
			// A shared physical prefix is one named XPath step, including
			// where HQ emits separate siblings for two ancestor chains. Keep
			// their individual children and let XPath select the matching rows.
			const canonical = siblings.get(child) ?? node;
			const coordinates = [...before, canonical];
			byKey.set(formNodeKey(node), { node, path, coordinates });
			siblings.set(child, canonical);
			return coordinates;
		}
		for (const { operation, casePath, via, part } of [
			...device.authoredCaseOperations,
			...device.managedCaseOperations,
		]) {
			const segments = casePath.segments();
			if (segments.length < 2 || segments[0].name !== device.root.name)
				continue;
			const identity = {
				kind: "form-case-effect",
				operation,
				...(via === undefined ? {} : { via }),
				...(part === undefined ? {} : { part }),
			} as const;
			const suffix = segments.slice(1);
			let transactions: readonly DevicePrimaryNode[] = [device.root];
			for (const { name } of suffix) {
				transactions = transactions.flatMap(({ children }) =>
					children.filter((child) => child.name === name),
				);
			}
			transactions = transactions.filter(
				({ caseTransaction }) => caseTransaction,
			);
			if (transactions.length === 0) continue;
			let path = base.path(base.graph.root);
			if (path === undefined) continue;
			let coordinates: readonly FormNodeRef[] = [base.graph.root];
			for (const [offset, { name }] of suffix.entries()) {
				path = path.child(name);
				const field = known.get(path.toXPath());
				if (field !== undefined) {
					coordinates = base.graph.path(field) ?? coordinates;
				} else {
					const up = suffix.length - offset - 1;
					const facet: Facet =
						up === 0 ? { role: "transaction" } : { role: "wrapper", up };
					const relatedPrefix = via === undefined ? -1 : via.length + 1 - up;
					const node: FormCaseEffectRef =
						via !== undefined && up > 0 && relatedPrefix >= 0
							? {
									kind: "form-case-effect",
									operation,
									facet: {
										role: "related-wrapper",
										prefix: via.slice(0, relatedPrefix),
									},
								}
							: { ...identity, facet };
					coordinates = record(node, path, coordinates);
				}
			}
			function addFacets(
				parent: DevicePrimaryNode,
				facet: Facet,
				parentPath: FormPath,
				parentCoordinates: readonly FormNodeRef[],
			): void {
				for (const [name] of Object.entries(parent.attributes)) {
					const child = attributeFacet(facet, name);
					if (child !== undefined)
						record(
							{ ...identity, facet: child },
							parentPath.attr(name),
							parentCoordinates,
						);
				}
				for (const node of parent.children) {
					const child = elementFacet(facet, node.name);
					if (child === undefined) continue;
					const path = parentPath.child(node.name);
					const childCoordinates = record(
						{ ...identity, facet: child },
						path,
						parentCoordinates,
					);
					addFacets(node, child, path, childCoordinates);
				}
			}
			for (const transaction of transactions)
				addFacets(transaction, { role: "transaction" }, path, coordinates);
		}
	}
	indexLayout(
		devicePrimaryInstance(
			doc,
			form.formUuid,
			inertLookupWireNaming(),
			{ previewAttachmentPrefix: "/preview-attachments/" },
			{ ...base, discoveringCaseEffects: true },
		),
	);
	return {
		orderedChildren(parent) {
			// The authored graph and the changes share one sibling order.
			// Preserve it even across a shared prefix and repeated names.
			const key = parent.toXPath();
			const identity = (name: string) => {
				const path = `${key}/${name}`;
				const node = known.get(path) ?? byParent.get(key)?.get(path);
				return node ? { node } : { held: held.get(path) };
			};
			return (parents.get(key) ?? []).map((row) => [
				...row.children.map(({ name, repeat }) => ({
					name,
					...identity(name),
					repeated: repeat,
				})),
				...Object.keys(row.attributes).map((name) => ({
					name,
					...identity(`@${name}`),
					attribute: true,
				})),
			]);
		},
		lookup: (node) => byKey.get(formNodeKey(node)),
		multiplicity: (path) => physicalOccurrences.get(path.toXPath()),
		selectedCaseRow: (node) =>
			byKey.get(formNodeKey(node))?.coordinates.find((coordinate) => {
				const physical = byKey.get(formNodeKey(coordinate))?.path.toXPath();
				return physical !== undefined && selectedRows.has(physical);
			}),
		children: (parent) => [...(byParent.get(parent.toXPath())?.values() ?? [])],
	};
}
