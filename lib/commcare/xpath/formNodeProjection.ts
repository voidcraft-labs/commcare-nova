import type { BlueprintDoc } from "@/lib/domain/blueprint";
import type { FormChild } from "@/lib/domain/expression/context";
import {
	type FormNodeGraph,
	type FormNodeStep,
	formNodeGraph,
} from "@/lib/domain/expression/formNodes";
import type { FormStructure } from "@/lib/domain/expression/formStructure";
import type { FormNodeRef } from "@/lib/domain/expression/types";
import { effectiveQueryRepeatPlacement } from "@/lib/domain/queryRepeatPlacement";
import { documentValue, isDeeplySettled } from "@/lib/domain/settled";
import type { Uuid } from "@/lib/domain/uuid";
import { rethrowWorkStop } from "../workMeter";
import { FormPath } from "../xform/formPath";
import { formMetaNames } from "../xform/metaNames";
import {
	planQueryRepeatNames,
	type QueryRepeatNames,
} from "../xform/queryRepeatNames";
import { planRepeatCountNames } from "../xform/repeatCountNames";
import { caseEffectNodes } from "./caseEffectNodes";

/**
 * Which names a projection gives a query repeat's generated nodes.
 *
 * - `authoring` spells both placements alike, model iteration's names
 *   (`@ids`, `@count`, `@current_index`, `item/@id`, `item/@index`), so
 *   parsing, printing and Preview never depend on a placement.
 * - `wire` names the nodes the export writes: model iteration's attributes,
 *   or, for a repeat in the count placement, the elements Nova generates
 *   (`nova_query_ids_<id>` and its siblings in the wrapper,
 *   `nova_query_id_<id>` and `nova_query_index_<id>` in the row).
 */
export type FormNodeSurface = "authoring" | "wire";

export interface FormNodeProjectionOptions {
	readonly surface: FormNodeSurface;
	/** Candidate documents may have other structural validation findings. */
	readonly tolerateInvalidCaseLayout?: boolean;
}

export interface FormNodeProjection {
	readonly graph: FormNodeGraph;
	readonly discoveringCaseEffects?: true;
	caseEffectChildren?(parent: FormNodeRef): readonly FormNodeRef[];
	orderedChildren?(parent: FormNodeRef): readonly (readonly FormChild[])[];
	step(node: FormNodeRef): FormNodeStep | undefined;
	path(node: FormNodeRef): FormPath | undefined;
}

export interface FormBindCoordinate {
	readonly sourceNode: FormNodeRef;
	readonly sourceSuffix?: readonly string[];
}

/** The graph names the nodes an expression can read. A bind can also
 * stand below them, for example on a generated guard's case ID. Keep
 * every remaining step of the writer's path to that bind. */
export function formBindCoordinate(
	projection: FormNodeProjection,
	segments: readonly string[],
): FormBindCoordinate | undefined {
	let node: FormNodeRef = projection.graph.root;
	if (segments[0] !== projection.step(node)?.name) return undefined;
	for (let index = 1; index < segments.length; index++) {
		const segment = segments[index];
		const matches = (child: FormNodeRef) => {
			const step = projection.step(child);
			return (
				step !== undefined &&
				segment === (step.attribute ? `@${step.name}` : step.name)
			);
		};
		const child: FormNodeRef | undefined =
			projection.graph.children(node).find(matches) ??
			projection.caseEffectChildren?.(node).find(matches);
		if (child === undefined)
			return { sourceNode: node, sourceSuffix: segments.slice(index) };
		node = child;
	}
	return { sourceNode: node };
}

/** Each settled document's projections, by form structure and options. A
 * projection's case effects are the whole form emitted once, so a caller that
 * asks for a form's projection once per expression would otherwise emit the
 * form once per expression. A document settled all the way down (frozen, no
 * draft, nothing open beneath it) cannot change, so its projection is
 * remembered by its identity; a document with any part still open to a write
 * (a reader's candidate of an open document freezes only its root) gets a
 * fresh one. */
const settledProjections = new WeakMap<
	BlueprintDoc,
	WeakMap<FormStructure, Map<string, FormNodeProjection>>
>();

/** The only projection of the finite form graph to physical XForm names, on
 * the surface the caller names. The migration may supply an old physical
 * projection to parsing, but ordinary editing and emission always use this
 * canonical one. The graph's coordinates are the same on both surfaces; only
 * the names of a count-placement query repeat's generated nodes differ. */
export function formNodeProjection(
	given: BlueprintDoc,
	form: FormStructure,
	options: FormNodeProjectionOptions,
): FormNodeProjection {
	const doc = documentValue(given);
	if (!isDeeplySettled(doc)) return projectFormNodes(doc, form, options);
	let byForm = settledProjections.get(doc);
	if (byForm === undefined) {
		byForm = new WeakMap();
		settledProjections.set(doc, byForm);
	}
	let byOptions = byForm.get(form);
	if (byOptions === undefined) {
		byOptions = new Map();
		byForm.set(form, byOptions);
	}
	const key = `${options.surface}:${options.tolerateInvalidCaseLayout === true}`;
	const known = byOptions.get(key);
	if (known !== undefined) return known;
	const projection = projectFormNodes(doc, form, options);
	byOptions.set(key, projection);
	return projection;
}

function projectFormNodes(
	doc: BlueprintDoc,
	form: FormStructure,
	{ surface, tolerateInvalidCaseLayout }: FormNodeProjectionOptions,
): FormNodeProjection {
	const authoredGraph = formNodeGraph(form);
	let caseEffects: ReturnType<typeof caseEffectNodes> | null | undefined;
	const effects = (needsChildOrder = false) => {
		// A wildcard can read generated children even without case changes.
		// Other callers on those forms never need to emit the layout.
		if (!needsChildOrder && !form.caseOperationRepeats?.size) return;
		if (caseEffects !== undefined) return caseEffects;
		try {
			caseEffects = caseEffectNodes(
				doc,
				form,
				surface === "wire"
					? base
					: formNodeProjection(doc, form, { surface: "wire" }),
			);
		} catch (error) {
			rethrowWorkStop(error);
			if (!tolerateInvalidCaseLayout) throw error;
			caseEffects = null;
		}
		return caseEffects;
	};
	let countNames: ReturnType<typeof planRepeatCountNames> | undefined;
	/** The count placement's names for this repeat on the wire surface, or
	 * undefined where model iteration's names stand. The authoring surface
	 * asks neither the placement nor the reservation. */
	const countPlacementNames = (repeat: Uuid): QueryRepeatNames | undefined => {
		if (surface === "authoring") return undefined;
		if (effectiveQueryRepeatPlacement(form, repeat) !== "count")
			return undefined;
		const names = planQueryRepeatNames(form).get(repeat);
		if (names === undefined)
			throw new Error(
				`Nova reserved no generated names for the query repeat ${repeat}, which the form's structure holds. The reservation walks every query repeat of the form.`,
			);
		return names;
	};

	function step(node: FormNodeRef): FormNodeStep | undefined {
		if (!authoredGraph.has(node) || node.kind === "form-case-effect")
			return undefined;
		switch (node.kind) {
			case "form-root":
				return { name: form.dataRootName ?? "data" };
			case "form-child-path": {
				const last = node.steps.at(-1);
				if (last === undefined || last.kind === "children")
					return { name: "*", wildcard: true };
				return {
					name: last.name,
					...(last.kind === "attribute" && { attribute: true }),
				};
			}
			case "form-meta":
				if (node.role === "container") return { name: "meta" };
				if (node.role === "children") return { name: "*", wildcard: true };
				return { name: formMetaNames[node.role] };
			case "field": {
				const field = form.fields.get(node.uuid);
				if (field === undefined) return undefined;
				return {
					name:
						field.kind === "repeat" &&
						field.repeatMode === "query_bound" &&
						node.role === undefined
							? "item"
							: field.id,
				};
			}
			case "repeat-row": {
				const names = countPlacementNames(node.repeat);
				if (names !== undefined)
					return { name: node.attribute === "id" ? names.id : names.index };
				return { name: node.attribute, attribute: true };
			}
			case "repeat": {
				if (node.role === "count-result") {
					countNames ??= planRepeatCountNames(form);
					const name = countNames.get(node.repeat);
					return name === undefined ? undefined : { name };
				}
				const names = countPlacementNames(node.repeat);
				if (names !== undefined)
					return {
						name:
							node.role === "query-ids"
								? names.ids
								: node.role === "query-count"
									? names.count
									: names.position,
					};
				return {
					name:
						node.role === "query-ids"
							? "ids"
							: node.role === "query-count"
								? "count"
								: "current_index",
					attribute: true,
				};
			}
			case "connect-learn":
				return node.role === "content"
					? { name: "module" }
					: node.role === "id"
						? { name: "id", attribute: true }
						: {
								name:
									node.role === "time-estimate" ? "time_estimate" : node.role,
							};
			case "connect-assessment":
				return node.role === "content"
					? { name: "assessment" }
					: node.role === "id"
						? { name: "id", attribute: true }
						: { name: "user_score" };
			case "connect-delivery":
				return node.role === "content"
					? { name: "deliver" }
					: node.role === "id"
						? { name: "id", attribute: true }
						: { name: node.role.replaceAll("-", "_") };
			case "connect-task":
				return node.role === "id"
					? { name: "id", attribute: true }
					: { name: node.role === "content" ? "task" : node.role };
		}
	}
	const base: FormNodeProjection = {
		graph: authoredGraph,
		step,
		path(node) {
			const coordinates = authoredGraph.path(node);
			if (coordinates === undefined) return undefined;
			let path = FormPath.root(form.dataRootName);
			for (const coordinate of coordinates.slice(1)) {
				const projected = step(coordinate);
				if (projected === undefined || projected.wildcard) return undefined;
				path = projected.attribute
					? path.attr(projected.name)
					: path.child(projected.name);
			}
			return path;
		},
	};
	const caseCoordinate = (node: FormNodeRef) =>
		node.kind === "form-case-effect" ? effects()?.lookup(node) : undefined;
	const readsEffect = (node: FormNodeRef) =>
		node.kind === "form-case-effect" ||
		(node.kind === "form-child-path" &&
			node.anchor.kind === "form-case-effect");
	const coordinates = (
		node: FormNodeRef,
	): readonly FormNodeRef[] | undefined => {
		if (node.kind === "form-case-effect")
			return caseCoordinate(node)?.coordinates;
		if (
			node.kind === "form-child-path" &&
			node.anchor.kind === "form-case-effect"
		) {
			const anchor = caseCoordinate(node.anchor)?.coordinates;
			return anchor === undefined
				? undefined
				: [
						...anchor,
						...node.steps.map(
							(_, index): FormNodeRef => ({
								...node,
								steps: [node.steps[0], ...node.steps.slice(1, index + 1)],
							}),
						),
					];
		}
		return authoredGraph.path(node);
	};
	const caseChildren = (node: FormNodeRef): readonly FormNodeRef[] => {
		const path =
			node.kind === "form-case-effect"
				? caseCoordinate(node)?.path
				: base.path(node);
		return path === undefined ? [] : (effects()?.children(path) ?? []);
	};
	return {
		graph: {
			...authoredGraph,
			physicalMultiplicity: (node) => {
				const coordinate = caseCoordinate(node);
				return coordinate === undefined
					? undefined
					: effects()?.multiplicity(coordinate.path);
			},
			selectedCaseRow: (node) => {
				const target = node.kind === "form-child-path" ? node.anchor : node;
				return target.kind === "form-case-effect"
					? effects()?.selectedCaseRow(target)
					: undefined;
			},
			has: (node) =>
				readsEffect(node)
					? coordinates(node) !== undefined
					: authoredGraph.has(node),
			parent: (node) =>
				readsEffect(node)
					? coordinates(node)?.at(-2)
					: authoredGraph.parent(node),
			children: (node) =>
				node.kind === "form-case-effect"
					? caseChildren(node)
					: authoredGraph.children(node),
			path: coordinates,
		},
		caseEffectChildren: caseChildren,
		orderedChildren(parent) {
			const path =
				parent.kind === "form-case-effect"
					? caseCoordinate(parent)?.path
					: base.path(parent);
			return path ? (effects(true)?.orderedChildren(path) ?? []) : [];
		},
		step(node) {
			if (node.kind !== "form-case-effect") return step(node);
			const tail = caseCoordinate(node)?.path.segments().at(-1);
			return tail === undefined
				? undefined
				: {
						name: tail.name,
						...(tail.kind === "attribute" && { attribute: true }),
					};
		},
		path: (node) =>
			node.kind === "form-case-effect"
				? caseCoordinate(node)?.path
				: base.path(node),
	};
}
