import { textContent } from "domutils";
import type { BlueprintDoc } from "@/lib/domain";
import { formStructure } from "@/lib/domain/expression/formStructure";
import { fixedCaseTypeOf } from "@/lib/domain/forms";
import type { KeyedCaseScope } from "@/lib/domain/placements";
import type { Uuid } from "@/lib/domain/uuid";
import type { HqPlace } from "@/lib/publish/hqFindings";
import { saveToCaseBlocks } from "../../casePlacementPlan";
import type { HqAppSource } from "../../hq/appSource";
import { inventoryIndex } from "../../surface/inventory";
import { derivedFormXmlns } from "../../wireIdentity";
import { elementNamespace } from "../../xmlNamespaces";
import { parseXml } from "../../xmlParse";
import { formNodeProjection } from "../../xpath/formNodeProjection";
import { Accounting } from "../accounting";
import { externalKey, mintEntityUuid } from "../identity";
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
import {
	bindReadsCalculatedCaseType,
	createTypeLabel,
	isGeneratedCaseGuardName,
	keyedKey,
	readFixedCaseType,
} from "./saveToCase";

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
			if (
				tree.refused.has(block) ||
				target === undefined ||
				create === undefined ||
				elementNamespace(target.element, parsed.scope(target.element)) !==
					CASE_TRANSACTION_NS ||
				elementNamespace(create.element, parsed.scope(create.element)) !==
					CASE_TRANSACTION_NS ||
				setvalues.some(({ target }) => target?.join("/") === keyPath)
			)
				continue;
			const id =
				bindings.length === 1
					? keyedKey(bindings[0].element.attribs.calculate)
					: undefined;
			// The saved block can now use an ordinary ID, or have become an
			// update or close. An unverified binding supplies no key evidence.
			if (id === undefined || operation.action !== "create") continue;
			const typePath = `${blockPath}/case/create/case_type`;
			const typeLeaf = tree.nodes.get(typePath);
			if (
				typeLeaf === undefined ||
				tree.refused.has(typeLeaf) ||
				elementNamespace(typeLeaf.element, parsed.scope(typeLeaf.element)) !==
					CASE_TRANSACTION_NS ||
				setvalues.some(({ target }) => target?.join("/") === typePath)
			)
				continue;
			const calculate = byNode.get(typeLeaf)?.logic.calculate;
			const syntax =
				calculate === undefined ? undefined : readFormSyntax(calculate);
			if (syntax !== undefined && (!syntax.ok || syntax.node === undefined))
				continue;
			const declared = createTypeLabel(
				block.element.attribs["vellum:case_type"],
				calculate,
			);
			const text = syntax?.node;
			let literal = text;
			while (literal?.kind === "group") literal = literal.value;
			const literalType =
				literal?.kind === "string" ? literal.value : undefined;
			const fixedCandidate =
				declared === "" ? readFixedCaseType(calculate) : undefined;
			const calculatedGuard =
				fixedCandidate !== undefined &&
				[...byNode].some(([leaf, read]) => {
					const route = leaf.path;
					if (
						route.at(-1) !== "case_type" ||
						route.at(-2) !== "update" ||
						route.at(-3) !== "case" ||
						tree.refused.has(leaf)
					)
						return false;
					const guardPath = route.slice(0, -3);
					const guard = tree.nodes.get(guardPath.join("/"));
					return (
						guard?.role === "SaveToCase" &&
						!tree.refused.has(guard) &&
						isGeneratedCaseGuardName(guard.name, block.name) &&
						guard.element.attribs["vellum:case_type"] === "" &&
						bindReadsCalculatedCaseType(
							read.logic.calculate,
							route,
							typePath.split("/"),
							root.name,
						)
					);
				});
			const fixed = calculatedGuard ? undefined : fixedCandidate;
			// A grouped literal or a formula can still use the blank
			// declaration. Compare the saved declaration rather than the
			// number or spelling of the formula's possible results.
			const writtenType =
				calculate === undefined ? textContent(typeLeaf.element) : literalType;
			const savedFixedType =
				fixed !== undefined
					? fixedCaseTypeOf(fixed)
					: declared && writtenType === declared
						? declared
						: undefined;
			const typeMatches =
				operation.typeExpression !== undefined
					? declared === "" &&
						text !== undefined &&
						text.kind !== "string" &&
						fixed === undefined
					: savedFixedType === operation.caseType;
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
