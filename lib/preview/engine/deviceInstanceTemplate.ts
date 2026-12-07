import type { LookupWireNaming } from "@/lib/commcare/lookup/naming";
import { PREVIEW_CAPTURE_NAME_ATTRIBUTE } from "@/lib/commcare/xform/captureUrlNode";
import {
	type DevicePrimaryNode,
	devicePrimaryInstance,
} from "@/lib/commcare/xform/devicePrimaryInstance";
import type { FormNodeProjection } from "@/lib/commcare/xpath/formNodeProjection";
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

export function deviceInstanceTemplate(
	doc: BlueprintDoc,
	form: FormStructure,
	projection: FormNodeProjection,
	lookupNaming: LookupWireNaming,
	previewAttachmentPrefix: string,
): readonly XPathTemplateNode[] {
	const { root, binds } = devicePrimaryInstance(
		doc,
		form.formUuid,
		lookupNaming,
		{ previewAttachmentPrefix },
	);
	const fields = new Map<string, FieldKind>();
	const wrappers = new Set<string>();
	const rows = new Set<string>();
	const parentAttribute = new Map<
		string,
		XPathTemplateNode["parentAttribute"]
	>();
	for (const [uuid, field] of form.fields) {
		const path = projection.path({ kind: "field", uuid })?.toXPath();
		if (path !== undefined) fields.set(path, field.kind);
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
	function template(
		node: DevicePrimaryNode,
		parent: string,
	): XPathTemplateNode {
		const path = `${parent}/${node.name}`;
		const attribute = parentAttribute.get(path);
		const field = fields.get(path);
		return {
			name: node.name,
			answerType: coreAnswerType(binds.get(path)?.type ?? null, field),
			repeat: node.repeat,
			children: node.children.map((child) => template(child, path)),
			attributes:
				field !== undefined && isCaptureFieldKind(field)
					? { ...node.attributes, [PREVIEW_CAPTURE_NAME_ATTRIBUTE]: "" }
					: node.attributes,
			initialText: node.initialText,
			...(rows.has(path) && { storageAtParent: true as const }),
			...(wrappers.has(path) && { queryWrapper: true as const }),
			...(attribute !== undefined && { parentAttribute: attribute }),
		};
	}
	return root.children.map((child) => template(child, `/${root.name}`));
}
