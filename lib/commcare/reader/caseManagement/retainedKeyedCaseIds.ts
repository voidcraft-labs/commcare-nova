import type { BlueprintDoc } from "@/lib/domain";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { saveToCaseBlocks } from "../../casePlacementPlan";
import type { HqAppSource } from "../../hq/appSource";
import { inventoryIndex } from "../../surface/inventory";
import { derivedFormXmlns } from "../../wireIdentity";
import { elementNamespace } from "../../xmlNamespaces";
import { parseXml } from "../../xmlParse";
import { Accounting } from "../accounting";
import { externalKey, mintEntityUuid } from "../identity";
import {
	CASE_TRANSACTION_NS,
	readBinds,
	readDataTree,
	readSetvalues,
} from "../xform/model";
import { parseXFormSource } from "../xform/parse";
import { keyedKey } from "./saveToCase";

export function sourceFormNamespaces(source: HqAppSource): ReadonlySet<string> {
	return new Set(
		source.modules.flatMap((module) =>
			module.forms.flatMap(({ xmlns }) => (xmlns === null ? [] : [xmlns])),
		),
	);
}

export function sourceNamespaceMatchesForm(
	appId: string,
	formUuid: string,
	xmlns: string,
): boolean {
	return (
		xmlns === derivedFormXmlns(formUuid) ||
		mintEntityUuid(appId, externalKey.form(xmlns)) === formUuid
	);
}

/** The exact prefixes bound to already identified case creates in a retained HQ
 * publication. Only the form namespace and the saved operation's physical
 * path are used for identity; positional form IDs belong to the source alone.
 * A comparison revision may also contain Nova edits never sent to this target. */
export function retainedKeyedCaseIds(
	doc: BlueprintDoc,
	source: HqAppSource,
): (KeyedCaseScope & { readonly prefix: string })[] {
	const sourceForms = source.modules.flatMap((module) => module.forms);
	const result: ReturnType<typeof retainedKeyedCaseIds> = [];
	for (const form of Object.values(doc.forms)) {
		const operations = new Map(
			(form.caseOperations ?? []).flatMap((operation) =>
				operation.action === "create" &&
				operation.target.kind === "new" &&
				operation.target.idFrom !== undefined &&
				operation.placement?.kind === "save-to-case"
					? [[operation.uuid, operation] as const]
					: [],
			),
		);
		if (!operations.size) continue;
		const matches = sourceForms.filter(
			({ xmlns }) =>
				xmlns !== null &&
				sourceNamespaceMatchesForm(doc.appId, form.uuid, xmlns),
		);
		if (matches.length === 0) continue;
		if (matches.length !== 1)
			throw new Error(
				"A keyed form cannot be matched to its own retained HQ source.",
			);
		const [{ xmlns, attachment }] = matches;
		if (xmlns === null || attachment === null)
			throw new Error("The retained keyed form is missing its source.");
		const document = parseXml(attachment);
		const accounting = new Accounting(inventoryIndex(), { log: "counts" });
		const formPlace: HqPlace = {
			kind: "form",
			menu: 0,
			form: 0,
			menuName: "",
			name: form.name,
		};
		const cursor = accounting.xml(document, 0, 0, formPlace);
		const parsed = parseXFormSource({
			document,
			cursor,
			accounting,
			formPlace,
			xmlns,
			intentIds: new Set(),
		});
		if ("refused" in parsed)
			throw new Error("The retained keyed form's source cannot be read.");
		const tree = readDataTree(parsed, cursor, formPlace);
		const { onAttributes } = readBinds(
			parsed,
			tree,
			cursor,
			formPlace,
			() => true,
		);
		const setvalues = readSetvalues(parsed, tree);
		for (const site of saveToCaseBlocks(doc, form.uuid)) {
			if (site.subject.kind !== "operation") continue;
			const operation = operations.get(site.subject.operationUuid);
			if (!operation) continue;
			const path =
				site.authoredPath ??
				site.path.reduce((path, segment) => path.child(segment), site.scope);
			const [root, ...steps] = path.segments();
			if (root.name !== tree.root.name)
				throw new Error("The retained keyed form has a different data root.");
			const blockPath = steps.map(({ name }) => name).join("/");
			const block = tree.nodes.get(blockPath);
			if (block === undefined) {
				operations.delete(operation.uuid);
				continue;
			}
			const target = tree.nodes.get(`${blockPath}/case`);
			const create = tree.nodes.get(`${blockPath}/case/create`);
			const keyPath = `${blockPath}/case/@case_id`;
			const bindings = onAttributes.filter(
				(bind) => bind.node === target && bind.attribute === "case_id",
			);
			const prefix =
				bindings.length === 1
					? keyedKey(bindings[0].element.attribs.calculate)?.prefix
					: undefined;
			if (
				block.role !== "SaveToCase" ||
				tree.refused.has(block) ||
				target === undefined ||
				create === undefined ||
				elementNamespace(target.element, parsed.scope(target.element)) !==
					CASE_TRANSACTION_NS ||
				elementNamespace(create.element, parsed.scope(create.element)) !==
					CASE_TRANSACTION_NS ||
				setvalues.some(({ target }) => target?.join("/") === keyPath) ||
				prefix === undefined
			)
				throw new Error(
					"A keyed change cannot be matched to its retained HQ binding.",
				);
			result.push({
				formUuid: form.uuid,
				operationUuid: operation.uuid,
				caseType: operation.caseType,
				prefix,
			});
			operations.delete(operation.uuid);
		}
		if (operations.size > 0)
			throw new Error("A keyed change's retained HQ position is missing.");
	}
	return result;
}
