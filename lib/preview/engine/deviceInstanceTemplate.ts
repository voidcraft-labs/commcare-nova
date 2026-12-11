import { saveToCaseBlocks } from "@/lib/commcare/casePlacementPlan";
import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { PREVIEW_CAPTURE_NAME_ATTRIBUTE } from "@/lib/commcare/xform/captureUrlNode";
import {
	type DevicePrimaryNode,
	devicePrimaryInstance,
} from "@/lib/commcare/xform/devicePrimaryInstance";
import { generatedNodePaths } from "@/lib/commcare/xform/generatedNodes";
import type { FormNodeProjection } from "@/lib/commcare/xpath/formNodeProjection";
import {
	serializeWire,
	wireChildren,
} from "@/lib/commcare/xpath/wire/serialize";
import type { WireExpr } from "@/lib/commcare/xpath/wire/tree";
import {
	type BlueprintDoc,
	caseOperationRunsPerSelectedCase,
	type FieldKind,
	isCaptureFieldKind,
	type Uuid,
} from "@/lib/domain";
import { caseSlotFacts } from "@/lib/domain/basicCaseSlots";
import {
	type FormStructure,
	formStructure,
} from "@/lib/domain/expression/formStructure";
import {
	type Expression,
	isFormCaseEffectRead,
} from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { type CoreAnswerType, coreAnswerType } from "./answerCast";
import type { XPathTemplateNode } from "./dataInstance";

export function needsDevicePrimaryTree(
	doc: BlueprintDoc,
	form: FormStructure,
	caseEffectsOnly = false,
): boolean {
	function readsPhysicalChildren(expression: Expression): boolean {
		let found = false;
		walkExpressionTerms(expression, (term) => {
			if (
				term.kind === "form-node" &&
				(isFormCaseEffectRead(term.node) ||
					(!caseEffectsOnly && term.node.kind === "form-child-path"))
			)
				found = true;
		});
		return found;
	}
	return (
		expressionSlotValues(doc, { entity: "form", uuid: form.formUuid }).some(
			({ expression }) => readsPhysicalChildren(expression),
		) ||
		[...form.fields.keys()].some((uuid) =>
			expressionSlotValues(doc, { entity: "field", uuid }).some(
				({ expression }) => readsPhysicalChildren(expression),
			),
		)
	);
}

/** A visible authored transaction ID must be computed at entry and signed
 * so the browser and the case write use the same initialized case ID. */
export function needsAuthoredCaseReadyIds(
	doc: BlueprintDoc,
	formUuid: Uuid,
): boolean {
	const structure = formStructure(doc, formUuid);
	if (structure === undefined || !needsDevicePrimaryTree(doc, structure))
		return false;
	const { operations, registration, severalCases } = caseSlotFacts(
		doc,
		formUuid,
	);
	const creates = new Set(
		operations.flatMap((operation) => {
			if (
				operation.forEach !== undefined ||
				(severalCases && caseOperationRunsPerSelectedCase(operation))
			)
				return [];
			if (operation.action === "own")
				return registration ? [operation.uuid] : [];
			return operation.action === "create" &&
				operation.target.kind === "new" &&
				operation.target.idFrom === undefined
				? [operation.uuid]
				: [];
		}),
	);
	return (
		creates.size > 0 &&
		saveToCaseBlocks(doc, formUuid).some(
			({ subject }) =>
				subject.kind === "operation" && creates.has(subject.operationUuid),
		)
	);
}

interface DeviceBind {
	readonly type: "calculate" | "relevant";
	readonly source: string;
	readonly dependencies: readonly string[];
}

interface CaseReadyAction {
	readonly path: string;
	readonly source: string;
	readonly createdCase?: Uuid;
}

export interface DeviceSelectedCaseScope {
	readonly context: string;
	readonly row: string;
	readonly ids: string;
	readonly count: string;
	readonly id: string;
	readonly index: string;
	readonly currentIndex?: string;
	readonly instance: string;
}

interface SelectedCaseReadyAction {
	readonly selection: DeviceSelectedCaseScope;
	readonly assign: "ids" | "count";
}

export type AuthoredReadyAction = CaseReadyAction | SelectedCaseReadyAction;

interface ManagedCaseReady extends CaseReadyAction {
	/** How many HQ case preloads precede this action in the model. */
	readonly afterPreloads: number;
}

export interface DeviceFormProgram {
	readonly template: readonly XPathTemplateNode[];
	readonly rules: ReadonlyMap<string, readonly DeviceBind[]>;
	readonly calculationTypes: ReadonlyMap<string, CoreAnswerType>;
	readonly storagePaths: ReadonlyMap<string, readonly string[]>;
	readonly relevanceDependencies: ReadonlyMap<string, readonly string[]>;
	readonly nativeDependencies: readonly (readonly [from: string, to: string])[];
	readonly managedCaseReady: readonly ManagedCaseReady[];
	readonly authoredCaseReady: ReadonlyMap<
		string,
		readonly AuthoredReadyAction[]
	>;
	readonly trailingCaseReady: readonly AuthoredReadyAction[];
	readonly readyCaseOperations: ReadonlySet<Uuid>;
	readonly repeatCaseIds: ReadonlyMap<string, Uuid>;
	readonly repeatsWithCaseIds: ReadonlySet<Uuid>;
	readonly selectedScopes: readonly DeviceSelectedCaseScope[];
	readonly repeatControlOrder: ReadonlyMap<string, number>;
	readonly selectedCaseIds: ReadonlyMap<
		string,
		{ readonly operation: Uuid; readonly scope: DeviceSelectedCaseScope }
	>;
}

/** Generated binds use physical paths. Resolve their primary-instance
 * reads to the answer store, which collapses query repeat wrappers. */
function generatedReads(
	expression: WireExpr,
	target: string,
	rootName: string,
	storagePath: (path: string) => string | undefined,
): readonly string[] {
	const reads = new Set<string>();
	function collect(
		wire: WireExpr,
		context: readonly string[] | undefined,
	): void {
		if (wire.k !== "path") {
			for (const child of wireChildren(wire)) collect(child, context);
			return;
		}
		const root = wire.root;
		let steps =
			root.k === "form"
				? [root.name ?? rootName]
				: root.k === "current"
					? target.split("/").slice(1)
					: root.k === "context" && context !== undefined
						? [...context]
						: undefined;
		if (root.k === "form")
			for (const predicate of root.predicates ?? []) collect(predicate, steps);
		for (const { axis, name, predicates } of wire.steps) {
			if (steps !== undefined) {
				if (axis === "parent") steps.pop();
				else if (axis === "child") steps.push(name ?? "");
				else if (axis === "attribute") steps.push(`@${name}`);
				else if (axis === "wildcard") steps = undefined;
			}
			for (const predicate of predicates) collect(predicate, steps);
		}
		if (steps !== undefined) {
			const storage = storagePath(`/${steps.join("/")}`);
			if (storage !== undefined) reads.add(storage);
		}
	}
	collect(expression, target.split("/").slice(1));
	return [...reads];
}

export function deviceFormProgram(
	doc: BlueprintDoc,
	form: FormStructure,
	projection: FormNodeProjection,
	lookupNaming: LookupWireNaming,
	previewAttachmentPrefix: string,
): DeviceFormProgram {
	const attachmentTarget = { previewAttachmentPrefix };
	const {
		root,
		binds,
		bindWires,
		setvalueWires,
		setvalues,
		sourceSetvalueCount,
		authoredCaseOperations,
		managedCaseOperations,
		selectedCaseScopes,
		repeatControls,
	} = devicePrimaryInstance(doc, form.formUuid, lookupNaming, attachmentTarget);
	const generated = generatedNodePaths(doc, form.formUuid, attachmentTarget);
	const fields = new Map<string, FieldKind>();
	const fieldPaths = new Map<string, string>();
	const wrappers = new Set<string>();
	const rows = new Set<string>();
	const readyFields = new Map<string, string>();
	const parentAttribute = new Map<
		string,
		XPathTemplateNode["parentAttribute"]
	>();
	for (const [uuid, field] of form.fields) {
		const path = projection.path({ kind: "field", uuid })?.toXPath();
		if (path !== undefined) {
			fields.set(path, field.kind);
			fieldPaths.set(uuid, path);
			readyFields.set(path, path);
		}
		if (field.repeatMode !== "query_bound" || path === undefined) continue;
		rows.add(path);
		const wrapper = projection
			.path({ kind: "field", uuid, role: "query-wrapper" })
			?.toXPath();
		if (wrapper !== undefined) wrappers.add(wrapper);
		function queryValue(
			role: "query-ids" | "query-count" | "query-position",
			attribute: "ids" | "count" | "current_index",
		) {
			const node = { kind: "repeat", repeat: uuid, role } as const;
			const property = projection.path(node)?.toXPath();
			if (property === undefined) return;
			if (role === "query-ids" && wrapper !== undefined)
				readyFields.set(property, wrapper);
			if (!projection.step(node)?.attribute)
				parentAttribute.set(property, attribute);
		}
		queryValue("query-ids", "ids");
		queryValue("query-count", "count");
		queryValue("query-position", "current_index");
		for (const attribute of ["id", "index"] as const) {
			const node = { kind: "repeat-row", repeat: uuid, attribute } as const;
			if (projection.step(node)?.attribute) continue;
			const property = projection.path(node)?.toXPath();
			if (property !== undefined) parentAttribute.set(property, attribute);
		}
	}
	const physicalByStorage = new Map<string, string>();
	const storagePaths = new Map<string, string[]>();
	const rememberPath = (physical: string, storage: string) => {
		physicalByStorage.set(storage, physical);
		const paths = storagePaths.get(physical) ?? [];
		if (!paths.includes(storage)) paths.push(storage);
		storagePaths.set(physical, paths);
	};
	const companionPaths = new Set<string>();
	const casePaths = new Set<string>();
	const rootCasePaths = new Set<string>();
	function template(
		node: DevicePrimaryNode,
		parent: string,
		storageParent: string,
		inCase = false,
		inRepeat = false,
		occurrence?: number,
	): XPathTemplateNode {
		const path = `${parent}/${node.name}`;
		const pathName =
			occurrence === undefined || (occurrence === 0 && fields.has(path))
				? node.name
				: `${node.name}~${occurrence}`;
		const storage = rows.has(path)
			? storageParent
			: `${storageParent}/${pathName}`;
		rememberPath(path, storage);
		const caseNode = inCase || node.caseTransaction;
		if (caseNode) {
			casePaths.add(path);
			if (!inRepeat) rootCasePaths.add(path);
		}
		for (const name of Object.keys(node.attributes)) {
			const attributePath = `${path}/@${name}`;
			rememberPath(attributePath, `${storage}/@${name}`);
			if (caseNode) {
				casePaths.add(attributePath);
				if (!inRepeat) rootCasePaths.add(attributePath);
			}
		}
		const attribute = parentAttribute.get(path);
		const field = fields.get(path);
		const generatedNode = generated.get(path);
		let relevantSibling: string | undefined;
		if (
			generatedNode !== undefined &&
			(generatedNode.purpose === "url" ||
				generatedNode.purpose === "datetime" ||
				generatedNode.purpose === "trimmed")
		) {
			companionPaths.add(path);
			relevantSibling = fieldPaths.get(generatedNode.owner)?.split("/").at(-1);
		}
		return {
			name: node.name,
			answerType: coreAnswerType(binds.get(path)?.type ?? null, field),
			repeat: node.repeat,
			children: childTemplates(
				node.children,
				path,
				storage,
				caseNode,
				inRepeat || node.repeat,
			),
			...(pathName !== node.name && { pathName }),
			...(occurrence !== undefined && {
				fixedStorageOccurrence: true as const,
			}),
			attributes:
				field !== undefined && isCaptureFieldKind(field)
					? { ...node.attributes, [PREVIEW_CAPTURE_NAME_ATTRIBUTE]: "" }
					: node.attributes,
			initialText: node.initialText,
			...(rows.has(path) && { storageAtParent: true as const }),
			...(wrappers.has(path) && { queryWrapper: true as const }),
			...(attribute !== undefined && { parentAttribute: attribute }),
			...(relevantSibling !== undefined && { relevantSibling }),
		};
	}
	function childTemplates(
		nodes: readonly DevicePrimaryNode[],
		parent: string,
		storage: string,
		inCase = false,
		inRepeat = false,
	): readonly XPathTemplateNode[] {
		const counts = new Map<string, number>();
		const positions = new Map<string, number>();
		for (const { name } of nodes) counts.set(name, (counts.get(name) ?? 0) + 1);
		return nodes.map((node) => {
			const position = positions.get(node.name) ?? 0;
			positions.set(node.name, position + 1);
			return template(
				node,
				parent,
				storage,
				inCase,
				inRepeat,
				!node.repeat && (counts.get(node.name) ?? 0) > 1 ? position : undefined,
			);
		});
	}
	const rootPath = `/${root.name}`;
	rememberPath(rootPath, rootPath);
	const children = childTemplates(root.children, rootPath, rootPath);
	// A conditional update or close can put its relevance on a generated
	// group above the transaction. Include those groups and their ancestry
	// when a formula can see the built primary instance.
	const caseMemberPaths = new Set(casePaths);
	for (const path of casePaths) {
		let parent = path.slice(0, path.lastIndexOf("/"));
		while (parent !== rootPath && !caseMemberPaths.has(parent)) {
			caseMemberPaths.add(parent);
			parent = parent.slice(0, parent.lastIndexOf("/"));
		}
	}
	const selectedScopes: DeviceSelectedCaseScope[] = [];
	const selectedReadyPaths = new Map<string, SelectedCaseReadyAction>();
	const selectedPaths = new Set<string>();
	for (const plan of selectedCaseScopes) {
		const row = storagePaths.get(plan.row.toXPath())?.[0];
		const ids = storagePaths.get(plan.ids.toXPath())?.[0];
		const count = storagePaths.get(plan.count.toXPath())?.[0];
		const id = storagePaths.get(plan.id.toXPath())?.[0];
		const index = storagePaths.get(plan.index.toXPath())?.[0];
		if (
			row === undefined ||
			ids === undefined ||
			count === undefined ||
			id === undefined ||
			index === undefined
		)
			continue;
		const parent = plan.parent.toXPath();
		const repeats = [...form.fields].flatMap(([uuid, field]) => {
			if (field.kind !== "repeat") return [];
			const path = fieldPaths.get(uuid);
			return path !== undefined &&
				(parent === path || parent.startsWith(`${path}/`))
				? [path]
				: [];
		});
		const authoredRepeat = repeats.sort(
			(left, right) => right.length - left.length,
		)[0];
		const context =
			authoredRepeat === undefined
				? rootPath
				: (storagePaths.get(authoredRepeat)?.[0] ?? rootPath);
		const currentIndex =
			plan.currentIndex === undefined
				? undefined
				: storagePaths.get(plan.currentIndex.toXPath())?.[0];
		const scope = {
			context,
			row,
			ids,
			count,
			id,
			index,
			currentIndex,
			instance: plan.instance,
		};
		selectedScopes.push(scope);
		if (plan.currentIndex !== undefined) {
			selectedReadyPaths.set(plan.ids.toXPath(), {
				selection: scope,
				assign: "ids",
			});
			selectedReadyPaths.set(plan.count.toXPath(), {
				selection: scope,
				assign: "count",
			});
		}
		for (const path of [
			plan.row,
			plan.ids,
			plan.count,
			plan.id,
			plan.index,
			plan.currentIndex,
		])
			if (path !== undefined) selectedPaths.add(path.toXPath());
	}
	const rules = new Map<string, readonly DeviceBind[]>();
	const calculationTypes = new Map<string, CoreAnswerType>();
	const nativeDependencies: Array<readonly [string, string]> = [];
	const createRepeats = new Map(
		(doc.forms[form.formUuid]?.caseOperations ?? []).flatMap((operation) =>
			operation.action === "create" && operation.forEach !== undefined
				? [[operation.uuid, operation.forEach.repeat] as const]
				: [],
		),
	);
	const repeatCreates = new Map(
		[...authoredCaseOperations, ...managedCaseOperations].flatMap(
			({ operation, casePath, creates }) =>
				creates && createRepeats.has(operation)
					? [[casePath.attr("case_id").toXPath(), operation] as const]
					: [],
		),
	);
	const selectedCaseIds = new Map<
		string,
		{ operation: Uuid; scope: DeviceSelectedCaseScope }
	>();
	const selectedCreateSites = new Map(
		authoredCaseOperations
			.filter(({ creates }) => creates)
			.map(
				({ operation, casePath }) =>
					[casePath.attr("case_id").toXPath(), operation] as const,
			),
	);
	const repeatCaseIds = new Map<string, Uuid>();
	const repeatsWithCaseIds = new Set<Uuid>();
	const serialize = (expression: WireExpr) =>
		serializeWire(expression, { target: "preview", formRootName: root.name })
			.text;
	for (const path of new Set([...caseMemberPaths, ...companionPaths])) {
		if (fields.has(path) || wrappers.has(path) || selectedPaths.has(path))
			continue;
		const targets = storagePaths.get(path);
		const wires = bindWires.get(path);
		if (targets === undefined || wires === undefined) continue;
		const one: DeviceBind[] = [];
		for (const type of ["relevant", "calculate"] as const) {
			const expression = wires[type];
			if (expression === undefined) continue;
			if (type === "relevant" && companionPaths.has(path)) continue;
			if (
				type === "calculate" &&
				expression.k === "call" &&
				expression.fn === "uuid"
			) {
				const selectedOperation = selectedCreateSites.get(path);
				const scope = selectedScopes.find(({ row }) =>
					targets.some((storage) => storage.startsWith(`${row}/`)),
				);
				if (selectedOperation !== undefined && scope !== undefined) {
					for (const storage of targets)
						selectedCaseIds.set(storage, {
							operation: selectedOperation,
							scope,
						});
					const repeat = createRepeats.get(selectedOperation);
					if (repeat !== undefined) repeatsWithCaseIds.add(repeat);
				} else {
					const operation = repeatCreates.get(path);
					const repeat =
						operation === undefined ? undefined : createRepeats.get(operation);
					if (operation === undefined || repeat === undefined) continue;
					for (const storage of targets) repeatCaseIds.set(storage, operation);
					repeatsWithCaseIds.add(repeat);
				}
			}
			if (type === "calculate") {
				const answerType = coreAnswerType(binds.get(path)?.type ?? null);
				for (const storage of targets)
					calculationTypes.set(storage, answerType);
			}
			const dependencies = generatedReads(
				expression,
				path,
				root.name,
				(read) => (storagePaths.has(read) ? read : undefined),
			);
			for (const read of dependencies) nativeDependencies.push([read, path]);
			one.push({
				type,
				source: serialize(expression),
				dependencies: dependencies.flatMap(
					(read) => storagePaths.get(read) ?? [],
				),
			});
		}
		if (one.length > 0) for (const storage of targets) rules.set(storage, one);
	}
	// Relevance cascades down the emitted instance, even to case leaves
	// with no bind of their own.
	const relevanceDependencies = new Map<string, readonly string[]>();
	for (const physical of caseMemberPaths) {
		for (const storage of storagePaths.get(physical) ?? []) {
			const dependencies: string[] = [];
			let parent = storage;
			while (parent !== rootPath) {
				parent = parent.slice(0, parent.lastIndexOf("/"));
				const physicalParent = physicalByStorage.get(parent);
				if (
					physicalParent !== undefined &&
					binds.get(physicalParent)?.relevant !== undefined
				) {
					nativeDependencies.push([physicalParent, physical]);
					dependencies.push(parent);
				}
			}
			if (dependencies.length > 0)
				relevanceDependencies.set(storage, dependencies);
		}
	}

	const managedCaseReady: ManagedCaseReady[] = [];
	const managedCreateFromPath = new Map(
		managedCaseOperations.flatMap(({ operation, casePath, creates }) =>
			creates ? [[casePath.attr("case_id").toXPath(), operation] as const] : [],
		),
	);
	let afterPreloads = 0;
	for (const [index, action] of setvalues.entries()) {
		const path = action.ref;
		if (
			index < sourceSetvalueCount ||
			path === undefined ||
			action.event !== "xforms-ready"
		)
			continue;
		if (fields.has(path)) {
			afterPreloads += 1;
			continue;
		}
		if (!rootCasePaths.has(path)) continue;
		const wire = setvalueWires[index]?.value;
		if (
			wire?.k !== "path" ||
			wire.root.k !== "instance" ||
			wire.root.decl.id !== "commcaresession"
		)
			continue;
		const storage = storagePaths.get(path)?.[0];
		if (storage !== undefined) {
			const createdCase = managedCreateFromPath.get(path);
			managedCaseReady.push({
				path: storage,
				source: serialize(wire),
				afterPreloads,
				...(createdCase !== undefined && { createdCase }),
			});
		}
	}
	const authoredCaseReady = new Map<string, readonly AuthoredReadyAction[]>();
	const readyCaseOperations = new Set<Uuid>();
	const authoredIdsByPath = new Map(
		authoredCaseOperations.flatMap(({ operation, casePath, creates }) =>
			creates ? [[casePath.attr("case_id").toXPath(), operation] as const] : [],
		),
	);
	let pending: AuthoredReadyAction[] = [];
	for (let index = 0; index < sourceSetvalueCount; index += 1) {
		const action = setvalues[index];
		if (action.event !== "xforms-ready" || action.ref === undefined) continue;
		const field = readyFields.get(action.ref);
		const storageField =
			field === undefined ? undefined : storagePaths.get(field)?.[0];
		if (storageField !== undefined && pending.length > 0) {
			authoredCaseReady.set(storageField, [
				...(authoredCaseReady.get(storageField) ?? []),
				...pending,
			]);
			pending = [];
		}
		const selection = selectedReadyPaths.get(action.ref);
		if (selection !== undefined) {
			pending.push(selection);
			continue;
		}
		if (!rootCasePaths.has(action.ref)) continue;
		const value = setvalueWires[index]?.value;
		const path = storagePaths.get(action.ref)?.[0];
		if (value === undefined || path === undefined) continue;
		const createdCase = authoredIdsByPath.get(action.ref);
		if (createdCase !== undefined) readyCaseOperations.add(createdCase);
		pending.push({
			path,
			source: serialize(value),
			...(createdCase !== undefined && { createdCase }),
		});
	}
	return {
		template: children,
		rules,
		calculationTypes,
		storagePaths,
		relevanceDependencies,
		nativeDependencies,
		repeatCaseIds,
		selectedScopes,
		repeatControlOrder: new Map(
			repeatControls.flatMap((control, index) =>
				(storagePaths.get(control) ?? []).map((path) => [path, index] as const),
			),
		),
		selectedCaseIds,
		repeatsWithCaseIds,
		managedCaseReady,
		authoredCaseReady,
		trailingCaseReady: pending,
		readyCaseOperations,
	};
}
