import {
	type ExpressionNode,
	expressionChildren,
} from "@/lib/domain/expression/children";
import {
	type ExpressionContext,
	withFormContextNode,
} from "@/lib/domain/expression/context";
import { relativePath } from "@/lib/domain/expression/relativePath";
import {
	type Expression,
	type FormNodeRef,
	type FormReadTerm,
	formNodeKey,
	formReadNode,
	isRelationPath,
} from "@/lib/domain/expression/types";
import { type RewriteControl, rewriteWithheld } from "../../emissionRewrites";
import type { FormNodeProjection } from "../formNodeProjection";
import { w } from "./builders";
import type { WireExpr, WirePath, WireStep } from "./tree";

export interface FormRead {
	readonly node: FormNodeRef;
	readonly kind: "value" | "cardinality";
	readonly wildcardContext?: WildcardContext;
	readonly rootWildcard?: true;
}

type WildcardContext =
	| "source"
	| {
			readonly node: FormNodeRef;
			readonly directedBy?: WildcardContext;
	  };

function wildcardContextKey(context: WildcardContext): string {
	return context === "source"
		? context
		: `${formNodeKey(context.node)}${context.directedBy === undefined ? "" : `:${wildcardContextKey(context.directedBy)}`}`;
}

/** Exact reads of finite form nodes. Navigation through a parent is not a
 * read of that parent. Native trigger ordering uses both kinds; live-count
 * feedback can additionally distinguish a row's existence from its value. */
export function formReads(expression: Expression): readonly FormRead[] {
	const reads = new Map<string, FormRead>();
	const visit = (
		node: ExpressionNode,
		kind: FormRead["kind"],
		predicate?: WildcardContext,
	): void => {
		let directedBy: WildcardContext | undefined;
		if (
			node.kind === "field" ||
			node.kind === "form-node" ||
			node.kind === "repeat-row"
		) {
			const identity = formReadNode(node);
			directedBy =
				node.spelling === "current"
					? "source"
					: node.spelling === "relative"
						? (predicate ?? "source")
						: predicate;
			const context =
				identity.kind === "form-child-path" || node.rootWildcard
					? directedBy
					: undefined;
			const key = `${kind}:${formNodeKey(identity)}${node.rootWildcard ? ":/*" : ""}`;
			const read = {
				node: identity,
				kind,
				...(node.rootWildcard && { rootWildcard: true as const }),
			};
			if (context === undefined) reads.set(key, read);
			else
				reads.set(`${key}:${wildcardContextKey(context)}`, {
					...read,
					wildcardContext: context,
				});
		} else if (node.kind === "capture-link") {
			const identity: FormNodeRef = { kind: "field", uuid: node.field };
			reads.set(`value:${formNodeKey(identity)}`, {
				node: identity,
				kind: "value",
			});
		}
		for (const child of expressionChildren(node)) {
			if (child.kind === "relation") continue;
			let childKind: FormRead["kind"] = "value";
			if (
				node.kind === "count" &&
				!isRelationPath(node.via) &&
				child.role.kind === "operand" &&
				child.role.slot === "via"
			)
				childKind = "cardinality";
			else if (
				kind === "cardinality" &&
				(node.kind === "term" ||
					node.kind === "coalesce" ||
					(node.kind === "if" &&
						child.role.kind === "operand" &&
						child.role.slot !== "cond") ||
					(node.kind === "switch" &&
						((child.role.kind === "switch-case" &&
							child.role.slot === "then") ||
							(child.role.kind === "operand" &&
								child.role.slot === "fallback"))))
			)
				childKind = kind;
			visit(
				child.value,
				childKind,
				child.role.kind === "form-step-filter"
					? { node: child.role.step, directedBy }
					: predicate,
			);
		}
	};
	visit(expression, "value");
	return [...reads.values()];
}

/** Core's trigger index uses exact reference keys. A wildcard becomes a
 * dependency on a concrete node only when trigger collection contextualizes
 * it and the slot or predicate supplies a name at every wildcard depth. */
export function contextualWildcardRead(
	read: FormRead,
	projection: FormNodeProjection,
	source: FormNodeRef | undefined,
): FormNodeRef | undefined {
	if (read.rootWildcard && read.wildcardContext === undefined) return undefined;
	return contextualFormNode(
		read.node,
		read.wildcardContext,
		projection,
		source,
	);
}

function contextualFormNode(
	node: FormNodeRef,
	context: WildcardContext | undefined,
	projection: FormNodeProjection,
	source: FormNodeRef | undefined,
): FormNodeRef | undefined {
	if (node.kind !== "form-child-path") return node;
	const origin =
		context === "source"
			? source
			: context === undefined
				? undefined
				: contextualFormNode(
						context.node,
						context.directedBy,
						projection,
						source,
					);
	if (origin === undefined) return undefined;
	const coordinates = projection.graph.path(origin);
	const anchorPath = projection.graph.path(node.anchor);
	if (coordinates === undefined || anchorPath === undefined) return undefined;
	let aligned = anchorPath.every((step, index) => {
		const coordinate = coordinates[index];
		return (
			coordinate !== undefined && formNodeKey(step) === formNodeKey(coordinate)
		);
	});
	let parent: FormNodeRef = node.anchor;
	for (const [index, step] of node.steps.entries()) {
		const alignedChild = aligned
			? coordinates[anchorPath.length + index]
			: undefined;
		let child: FormNodeRef | undefined;
		if (step.kind === "children") {
			if (alignedChild === undefined) return undefined;
			const name = projection.step(alignedChild);
			child = name?.attribute
				? projection.graph.children(parent).find((candidate) => {
						const sibling = projection.step(candidate);
						return sibling?.name === name.name && !sibling.attribute;
					})
				: alignedChild;
		} else {
			child = projection.graph.children(parent).find((candidate) => {
				const name = projection.step(candidate);
				return (
					name?.name === step.name &&
					Boolean(name.attribute) === (step.kind === "attribute")
				);
			});
		}
		if (child === undefined) return undefined;
		aligned =
			alignedChild !== undefined &&
			formNodeKey(child) === formNodeKey(alignedChild);
		parent = child;
	}
	return parent;
}

/** Whether an absolute read must print `current()/…`: it sits in a
 * secondary instance's row predicate and crosses a repeat the slot is in (or
 * the repeat whose own slot it is). Core evaluates such a predicate either in
 * the bind's context (a leading predicate on an indexed path, through
 * `tryBatchChildFetch`) or row by row, where an absolute path contextualized
 * against a row is cloned unbound (`TreeReference.contextualize`) and names
 * every entry of the repeat, which Core refuses or reads as the entry its
 * reference cache resolved first (`DataInstance.resolveReference`).
 * `current()` is the bind's node under both (`EvaluationContext.rescope`),
 * so the relative read
 * answers per entry wherever Core evaluates it. A read crossing no such
 * repeat names one node either way and keeps its bytes. A case operation's
 * own case row is its slot's, not a predicate's. */
export function crossesSourceRepeatInRowPredicate(
	coordinates: readonly FormNodeRef[],
	types: ExpressionContext,
	projection: FormNodeProjection,
): boolean {
	const rows =
		types.profile.scope === "submission" ? types.rows.slice(1) : types.rows;
	const row = rows.at(-1);
	if (row === undefined || row.root === "form") return false;
	if (types.sourceNode === undefined) return false;
	const source = projection.graph.path(types.sourceNode);
	if (source === undefined) return false;
	const enclosing = new Set(source.map(formNodeKey));
	return coordinates.some(
		(node) =>
			node.kind === "field" &&
			node.role === undefined &&
			types.form?.fields.get(node.uuid)?.kind === "repeat" &&
			enclosing.has(formNodeKey(node)),
	);
}

/** Whether a read a Save to Case block prints through its place binding
 * (`xform/caseOps.ts::bindFieldPaths`: an answer of the block's own repeat,
 * from `current()`) prints its absolute path instead, because `rewrites`
 * withholds the relocation. The binding is a relocation site only for a read
 * stored `absolute`, the spelling an author's absolute path is read as; it is
 * `row-predicate-current` where the read crosses the repeat in a row
 * predicate, a runtime target's included, which the block prints inside the
 * `casedb` row predicate that selects the case (`xform/caseOps.ts`, through
 * `rowScope.ts::caseById`), and `default-reads-current` elsewhere, where Core
 * resolves both spellings to the bind's own entry
 * (`TreeReference.contextualize`). A read stored with no spelling prints the
 * binding in every print and reaches neither, since its source is the
 * binding's own `current()` path. */
export function placeBindingWithheld(
	term: FormReadTerm,
	types: ExpressionContext,
	projection: FormNodeProjection,
	rewrites: RewriteControl | undefined,
): boolean {
	if (rewrites === undefined) return false;
	if (term.kind !== "field" || term.spelling !== "absolute") return false;
	const coordinates = projection.graph.path(formReadNode(term));
	if (coordinates === undefined) return false;
	const selector =
		types.slot.entity === "form" &&
		(types.slot.slot === "case_operation_target_expression" ||
			types.slot.slot === "case_operation_link_target_expression");
	return rewriteWithheld(
		rewrites,
		selector ||
			crossesSourceRepeatInRowPredicate(coordinates, types, projection)
			? "row-predicate-current"
			: "default-reads-current",
	);
}

/** Lower one form read from the shared identity graph. The source slot remains
 * current()'s origin while predicates replace only the lexical context node.
 *
 * At its two relocation sites (a `default_value` slot, and a read
 * `crossesSourceRepeatInRowPredicate` holds for) a read that stores no
 * spelling or `absolute` prints `current()/…`, which `rewrites` reports there
 * as `row-predicate-current` where the read crosses the repeat and as
 * `default-reads-current` elsewhere; withheld, it prints its absolute path, as
 * it did before the relocation existed. A read stored `current` prints
 * `current()/…` whether the rewrite is withheld or not, and reaches no
 * rewrite, since nothing relocates it; a `relative` read is never relocated. */
export function formReadToWire(
	term: FormReadTerm,
	types: ExpressionContext,
	projection: FormNodeProjection,
	emit: (expression: Expression, context: ExpressionContext) => WireExpr,
	rewrites?: RewriteControl,
	sourceSuffix: readonly string[] = [],
): WirePath {
	const target = formReadNode(term);
	const readsCaseEffect =
		target.kind === "form-case-effect" ||
		(target.kind === "form-child-path" &&
			target.anchor.kind === "form-case-effect");
	if (readsCaseEffect && projection.discoveringCaseEffects)
		return w.context([w.self()]);
	const coordinates = projection.graph.path(target);
	if (coordinates === undefined)
		throw new Error(
			`The form read '${formNodeKey(target)}' has no declared instance coordinate. Check the owning form supplied to wire emission.`,
		);
	const filters = new Map(
		(term.filters ?? []).map((filter) => [formNodeKey(filter.step), filter]),
	);
	for (const [key] of filters) {
		if (!coordinates.some((node) => formNodeKey(node) === key))
			throw new Error(
				`The filtered form step '${key}' is not on the read's identity path. The expression must pass the form-path checker before emission.`,
			);
	}
	const step = (node: FormNodeRef): WireStep => {
		const name = projection.step(node);
		if (name === undefined)
			throw new Error(
				`The form node '${formNodeKey(node)}' has no emitted name. Check the form-node projection at this compile boundary.`,
			);
		const filter = filters.get(formNodeKey(node));
		const predicates =
			filter?.where.map((where) =>
				emit(where, {
					...withFormContextNode(types, node),
					inFormStepTest: true,
				}),
			) ?? [];
		if (name.wildcard) return w.wildcard(predicates);
		return name.attribute
			? w.attr(name.name, predicates)
			: w.step(name.name, predicates);
	};
	const defaultValue =
		types.slot.entity === "field" && types.slot.slot === "default_value";
	const crosses = crossesSourceRepeatInRowPredicate(
		coordinates,
		types,
		projection,
	);
	const relocated =
		(defaultValue || crosses) &&
		!types.inFormStepTest &&
		!term.rootWildcard &&
		!filters.has(formNodeKey(projection.graph.root)) &&
		(term.spelling === undefined || term.spelling === "absolute")
			? rewriteWithheld(
					rewrites,
					crosses ? "row-predicate-current" : "default-reads-current",
				)
				? "absolute"
				: "current"
			: undefined;
	const spelling = relocated ?? term.spelling;
	// An authored `/data/...` read and its `#form/...` twin are one read to
	// Vellum: both take the hashtag root, so the shadow exists, and is
	// withheld, exactly where it is for `#form/`. Outside Vellum mode the root
	// prints `/data` either way, so runtime bytes never depend on this.
	if (spelling === undefined || spelling === "absolute")
		return w.form(
			coordinates.slice(1).map(step),
			term.rootWildcard
				? "wildcard"
				: target.kind === "form-meta" ||
						target.kind === "form-child-path" ||
						readsCaseEffect
					? "absolute"
					: "hashtag",
			types.form?.dataRootName,
			step(projection.graph.root).predicates,
		);
	const origin = spelling === "current" ? types.sourceNode : types.contextNode;
	const from = origin === undefined ? undefined : projection.graph.path(origin);
	if (from === undefined)
		throw new Error(
			`The ${spelling} form read has no source coordinate. Supply the actual slot context before emitting a relative form path.`,
		);
	const firstFiltered = coordinates.findIndex((node) =>
		filters.has(formNodeKey(node)),
	);
	const path = relativePath(
		from,
		coordinates,
		(left, right) => formNodeKey(left) === formNodeKey(right),
		firstFiltered < 0 ? undefined : firstFiltered,
	);
	// A generated suffix cannot be shared with a readable target. Climb
	// it only when starting at the bind. Inside a form step's predicate,
	// a relative read starts at the candidate and current() at the bind.
	const extra =
		spelling === "current" || !types.inFormStepTest ? sourceSuffix.length : 0;
	const steps = [
		...Array.from({ length: path.up + extra }, () => w.parent()),
		...path.down.map(step),
	];
	if (steps.length === 0) steps.push(w.self());
	return spelling === "current" ? w.current(steps) : w.context(steps);
}
