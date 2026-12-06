import { textContent } from "domutils";
import type { BlueprintDoc } from "@/lib/domain";
import { formStructure } from "@/lib/domain/expression/formStructure";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import type { Uuid } from "@/lib/domain/uuid";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { saveToCaseBlocks } from "../../casePlacementPlan";
import type { HqAppSource } from "../../hq/appSource";
import { inventoryIndex } from "../../surface/inventory";
import { derivedFormXmlns } from "../../wireIdentity";
import { formNodeProjection } from "../../xpath/formNodeProjection";
import { elementNamespace } from "../../xmlNamespaces";
import { parseXml } from "../../xmlParse";
import { Accounting } from "../accounting";
import { externalKey, mintEntityUuid } from "../identity";
import { sameXPathText } from "../syntaxCompare";
import { readFormSyntax } from "../syntaxRead";
import {
	CASE_TRANSACTION_NS,
	readBinds,
	readDataTree,
	readSetvalues,
	refusalBesidePredicates,
	resolveContextPath,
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

/** The keyed operations and their physical deployment paths, before reading wire facts. */
function retainedKeyCandidates(doc: BlueprintDoc, formUuid: Uuid) {
	const operations = new Map(
		(doc.forms[formUuid]?.caseOperations ?? []).flatMap((operation) =>
			operation.action === "create" &&
			operation.target.kind === "new" &&
			operation.target.idFrom !== undefined &&
			operation.placement?.kind === "save-to-case"
				? [[operation.uuid, operation] as const]
				: [],
		),
	);
	if (operations.size === 0) return [];
	const structure = formStructure(doc, formUuid);
	const projection =
		structure && formNodeProjection(doc, structure, { surface: "wire" });
	const candidates = saveToCaseBlocks(doc, formUuid).flatMap((site) => {
		if (site.subject.kind !== "operation") return [];
		const operation = operations.get(site.subject.operationUuid);
		if (operation === undefined) return [];
		operations.delete(operation.uuid);
		const idFrom =
			operation.target.kind === "new" ? operation.target.idFrom : undefined;
		const key =
			idFrom === undefined
				? undefined
				: projection?.path({ kind: "field", uuid: idFrom });
		return [
			{
				operation,
				site,
				key: key
					?.segments()
					.slice(1)
					.map(({ name }) => name),
			},
		];
	});
	if (operations.size > 0)
		throw new Error("A keyed change's retained HQ position is missing.");
	return candidates;
}

/** The exact prefixes bound to identified case creates in a retained HQ
 * publication. The last uploaded or adopted revision gets first claim on a
 * source path it already held. The later comparison can include a Nova-only
 * replacement at that same path. Both candidates must match the wire type. */
export function retainedKeyedCaseIds(
	doc: BlueprintDoc,
	source: HqAppSource,
	previouslyPublished?: BlueprintDoc,
): (KeyedCaseScope & { readonly prefix: string })[] {
	if (
		previouslyPublished !== undefined &&
		previouslyPublished.appId !== doc.appId
	)
		throw new Error("The retained HQ source belongs to a different app.");
	const forms = new Map([
		...Object.values(previouslyPublished?.forms ?? {}).map(
			(form) => [form.uuid, form] as const,
		),
		...Object.values(doc.forms).map((form) => [form.uuid, form] as const),
	]);
	const result: ReturnType<typeof retainedKeyedCaseIds> = [];
	for (const form of forms.values()) {
		if (
			!form.caseOperations?.length &&
			!previouslyPublished?.forms[form.uuid]?.caseOperations?.length
		)
			continue;
		const read = readRetainedForm(source, doc.appId, form.uuid, form.name);
		if (read === undefined) continue;
		const candidates = [
			...(previouslyPublished === undefined
				? []
				: retainedKeyCandidates(previouslyPublished, form.uuid)),
			...retainedKeyCandidates(doc, form.uuid),
		];
		if (candidates.length === 0) continue;
		const { parsed, cursor, formPlace, tree } = read;
		const { byNode, onAttributes } = readBinds(
			parsed,
			tree,
			cursor,
			formPlace,
			() => true,
		);
		const setvalues = readSetvalues(parsed, tree);
		const attributed = new Set<string>();
		for (const { site, operation, key } of candidates) {
			const path = physicalPath(site);
			const [root, ...steps] = path.segments();
			if (root.name !== tree.root.name) continue;
			const blockPath = steps.map(({ name }) => name).join("/");
			if (attributed.has(blockPath)) continue;
			const block = tree.nodes.get(blockPath);
			if (block?.role !== "SaveToCase") continue;
			const target = tree.nodes.get(`${blockPath}/case`);
			const create = tree.nodes.get(`${blockPath}/case/create`);
			const keyPath = `${blockPath}/case/@case_id`;
			const bindings = onAttributes.filter(
				(bind) => bind.node === target && bind.attribute === "case_id",
			);
			const calculation =
				bindings.length === 1
					? bindings[0].element.attribs.calculate
					: undefined;
			const writesToKey = setvalues.filter(
				({ target }) => target?.join("/") === keyPath,
			);
			if (
				tree.refused.has(block) ||
				target === undefined ||
				create === undefined ||
				elementNamespace(target.element, parsed.scope(target.element)) !==
					CASE_TRANSACTION_NS ||
				elementNamespace(create.element, parsed.scope(create.element)) !==
					CASE_TRANSACTION_NS
			)
				throw new Error(
					"A keyed change cannot be matched to its retained HQ binding.",
				);
			// The saved block can now generate a UUID at the old keyed path.
			// Confirm its only writer before treating it as unkeyed evidence.
			const generatedId =
				writesToKey.length === 0
					? calculation
					: writesToKey.length === 1 &&
							bindings.length <= 1 &&
							calculation === undefined &&
							writesToKey[0].refusal === undefined &&
							writesToKey[0].event === "xforms-ready"
						? writesToKey[0].value
						: undefined;
			if (
				generatedId !== undefined &&
				sameXPathText(generatedId, "uuid()", { ruleSet: "form" })
			)
				continue;
			const id = writesToKey.length === 0 ? keyedKey(calculation) : undefined;
			if (id === undefined)
				throw new Error(
					"A keyed change cannot be matched to its retained HQ binding.",
				);
			const typePath = `${blockPath}/case/create/case_type`;
			const typeLeaf = tree.nodes.get(typePath);
			const typeCalculation = typeLeaf && byNode.get(typeLeaf)?.logic.calculate;
			const condition =
				typeCalculation === undefined
					? undefined
					: readFormSyntax(typeCalculation);
			const sourceTypes =
				typeLeaf === undefined ||
				tree.refused.has(typeLeaf) ||
				elementNamespace(typeLeaf.element, parsed.scope(typeLeaf.element)) !==
					CASE_TRANSACTION_NS ||
				setvalues.some(({ target }) => target?.join("/") === typePath)
					? undefined
					: typeCalculation === undefined
						? [textContent(typeLeaf.element)]
						: condition?.ok
							? finiteCaseTypeResults(condition.node)
							: undefined;
			// A comparison revision may include a local retype that never
			// went to this project space. Match the type written by a fixed
			// declaration, or a saved calculation with a blank editor type.
			const typeMatches =
				operation.caseType === ""
					? operation.action === "create" &&
						operation.typeExpression !== undefined &&
						block.element.attribs["vellum:case_type"] === "" &&
						condition?.ok &&
						(sourceTypes === undefined || sourceTypes.length > 1)
					: sourceTypes?.length === 1 && sourceTypes[0] === operation.caseType;
			if (!typeMatches) continue;

			const expression = readFormSyntax(id.key);
			const sourceKey =
				expression.ok && expression.node
					? resolveContextPath(expression.node, keyPath.split("/"), root.name)
					: undefined;
			if (
				sourceKey === undefined ||
				key === undefined ||
				sourceKey.join("/") !== key.join("/")
			)
				continue;
			attributed.add(blockPath);
			result.push({
				formUuid: form.uuid,
				operationUuid: operation.uuid,
				caseType: operation.caseType,
				prefix: id.prefix,
			});
		}
	}
	return result;
}
