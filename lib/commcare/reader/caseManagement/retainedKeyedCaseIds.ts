import { textContent } from "domutils";
import type { BlueprintDoc } from "@/lib/domain";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import type { Uuid } from "@/lib/domain/uuid";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { saveToCaseBlocks } from "../../casePlacementPlan";
import type { HqAppSource } from "../../hq/appSource";
import { inventoryIndex } from "../../surface/inventory";
import { derivedFormXmlns } from "../../wireIdentity";
import { elementNamespace } from "../../xmlNamespaces";
import { parseXml } from "../../xmlParse";
import { Accounting } from "../accounting";
import { externalKey, mintEntityUuid } from "../identity";
import { readFormSyntax } from "../syntaxRead";
import {
	CASE_TRANSACTION_NS,
	readBinds,
	readDataTree,
	readSetvalues,
	refusalBesidePredicates,
} from "../xform/model";
import { parseXFormSource } from "../xform/parse";
import { finiteCaseTypeResults, keyedKey } from "./saveToCase";

function matchingSourceForms(
	source: HqAppSource,
	appId: string,
	formUuid: Uuid,
) {
	return source.modules
		.flatMap((module) => module.forms)
		.filter(
			({ xmlns }) =>
				xmlns !== null &&
				(xmlns === derivedFormXmlns(formUuid) ||
					mintEntityUuid(appId, externalKey.form(xmlns)) === formUuid),
		);
}

function readRetainedForm(
	source: HqAppSource,
	appId: string,
	formUuid: Uuid,
	name: string,
) {
	const matches = matchingSourceForms(source, appId, formUuid);
	if (matches.length === 0) return undefined;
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
		name,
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
	return {
		parsed,
		cursor,
		formPlace,
		tree: readDataTree(parsed, cursor, formPlace),
	};
}

function physicalPath(site: ReturnType<typeof saveToCaseBlocks>[number]) {
	return (
		site.authoredPath ??
		site.path.reduce((path, segment) => path.child(segment), site.scope)
	);
}

export function heldKeyedCasePath(
	doc: BlueprintDoc,
	scope: KeyedCaseScope,
): readonly string[] | undefined {
	const site = saveToCaseBlocks(doc, scope.formUuid).find(
		({ subject }) =>
			subject.kind === "operation" &&
			subject.operationUuid === scope.operationUuid,
	);
	return site?.held
		? physicalPath(site)
				.segments()
				.map(({ name }) => name)
		: undefined;
}

/** Both endpoints of a recovery comparison must show the entire form or each
 * historical block path absent. Refused or occupied paths are no evidence. */
export function retainedKeyedCaseChangeAbsent(
	source: HqAppSource,
	appId: string,
	formUuid: Uuid,
	paths: readonly (readonly string[])[],
): boolean {
	const read = readRetainedForm(source, appId, formUuid, formUuid);
	if (read === undefined) return true;
	const { tree } = read;
	return (
		paths.length > 0 &&
		paths.every(
			([root, ...steps]) =>
				root === tree.root.name &&
				steps.length > 0 &&
				!refusalBesidePredicates(`/${[root, ...steps].join("/")}`, tree) &&
				!tree.nodes.has(steps.join("/")),
		)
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
		const read = readRetainedForm(source, doc.appId, form.uuid, form.name);
		if (read === undefined) continue;
		const { parsed, cursor, formPlace, tree } = read;
		const { byNode, onAttributes } = readBinds(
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
			const path = physicalPath(site);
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
			const typePath = `${blockPath}/case/create/case_type`;
			const typeLeaf = tree.nodes.get(typePath);
			const calculation = typeLeaf && byNode.get(typeLeaf)?.logic.calculate;
			const condition =
				calculation === undefined ? undefined : readFormSyntax(calculation);
			const sourceTypes =
				typeLeaf === undefined ||
				tree.refused.has(typeLeaf) ||
				elementNamespace(typeLeaf.element, parsed.scope(typeLeaf.element)) !==
					CASE_TRANSACTION_NS ||
				setvalues.some(({ target }) => target?.join("/") === typePath)
					? undefined
					: calculation === undefined
						? [textContent(typeLeaf.element)]
						: condition?.ok
							? finiteCaseTypeResults(condition.node)
							: undefined;
			operations.delete(operation.uuid);
			// A comparison revision may include a local retype that never
			// went to this project space. The path alone proves no type.
			if (sourceTypes?.length !== 1 || sourceTypes[0] !== operation.caseType)
				continue;

			result.push({
				formUuid: form.uuid,
				operationUuid: operation.uuid,
				caseType: operation.caseType,
				prefix,
			});
		}
		if (operations.size > 0)
			throw new Error("A keyed change's retained HQ position is missing.");
	}
	return result;
}
