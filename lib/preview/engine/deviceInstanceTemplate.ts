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
	type FieldKind,
	isCaptureFieldKind,
} from "@/lib/domain";
import type { FormStructure } from "@/lib/domain/expression/formStructure";
import type { Expression } from "@/lib/domain/expression/types";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { coreAnswerType } from "./answerCast";
import type { XPathTemplateNode } from "./dataInstance";

export function needsDevicePrimaryTree(
	doc: BlueprintDoc,
	form: FormStructure,
): boolean {
	function readsPhysicalChildren(expression: Expression): boolean {
		let found = false;
		walkExpressionTerms(expression, (term) => {
			if (term.kind === "form-node" && term.node.kind === "form-child-path")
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

interface DeviceCalculation {
	readonly source: string;
	readonly dependencies: readonly string[];
}

export interface DeviceFormProgram {
	readonly template: readonly XPathTemplateNode[];
	readonly calculations: ReadonlyMap<string, DeviceCalculation>;
}

/** Companion binds read physical form nodes. Translate their dependencies
 * into the answer store's paths, which collapse query repeat wrappers. */
function companionReads(
	expression: WireExpr,
	rootName: string,
	storagePath: (path: string) => string | undefined,
): readonly string[] {
	const reads = new Set<string>();
	function collect(wire: WireExpr): void {
		if (wire.k === "path" && wire.root.k === "form") {
			let path = `/${wire.root.name ?? rootName}`;
			for (const step of wire.steps) {
				if (step.axis === "attribute") break;
				if (step.axis !== "child" || step.name === undefined)
					throw new Error("Expected a named question or companion read.");
				path += `/${step.name}`;
			}
			const storage = storagePath(path);
			if (storage !== undefined) reads.add(storage);
		}
		for (const child of wireChildren(wire)) collect(child);
	}
	collect(expression);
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
	const { root, binds, bindWires } = devicePrimaryInstance(
		doc,
		form.formUuid,
		lookupNaming,
		attachmentTarget,
	);
	const generated = generatedNodePaths(doc, form.formUuid, attachmentTarget);
	const fields = new Map<string, FieldKind>();
	const fieldPaths = new Map<string, string>();
	const wrappers = new Set<string>();
	const rows = new Set<string>();
	const parentAttribute = new Map<
		string,
		XPathTemplateNode["parentAttribute"]
	>();
	for (const [uuid, field] of form.fields) {
		const path = projection.path({ kind: "field", uuid })?.toXPath();
		if (path !== undefined) {
			fields.set(path, field.kind);
			fieldPaths.set(uuid, path);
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
			if (projection.step(node)?.attribute) return;
			const property = projection.path(node)?.toXPath();
			if (property !== undefined) parentAttribute.set(property, attribute);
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
	const pathByPhysical = new Map<string, string>();
	const companions = new Map<string, WireExpr>();
	function template(
		node: DevicePrimaryNode,
		parent: string,
		storageParent: string,
	): XPathTemplateNode {
		const path = `${parent}/${node.name}`;
		const storage = rows.has(path)
			? storageParent
			: `${storageParent}/${node.name}`;
		pathByPhysical.set(path, storage);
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
			const source = bindWires.get(path)?.calculate;
			if (source !== undefined) companions.set(storage, source);
			relevantSibling = fieldPaths.get(generatedNode.owner)?.split("/").at(-1);
		}
		return {
			name: node.name,
			answerType: coreAnswerType(binds.get(path)?.type ?? null, field),
			repeat: node.repeat,
			children: node.children.map((child) => template(child, path, storage)),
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
	const rootPath = `/${root.name}`;
	pathByPhysical.set(rootPath, rootPath);
	const children = root.children.map((child) =>
		template(child, rootPath, rootPath),
	);
	const calculations = new Map<string, DeviceCalculation>();
	for (const [path, expression] of companions) {
		calculations.set(path, {
			source: serializeWire(expression, {
				target: "preview",
				formRootName: root.name,
			}).text,
			dependencies: companionReads(expression, root.name, (read) =>
				pathByPhysical.get(read),
			),
		});
	}
	return { template: children, calculations };
}
