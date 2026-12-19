import {
	type BlueprintDoc,
	type Column,
	type Module,
	moduleFormsReadSearch,
	moduleHasCaseListMenuItem,
	moduleSearchWorkflow,
	projectSearchOf,
	type Uuid,
} from "@/lib/domain";
import { documentAnswer } from "@/lib/domain/answers";
import { effectiveDataType } from "@/lib/domain/casePropertyTypes";
import { casePropertyIn } from "@/lib/domain/caseTypes";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	caseListSessionDatums,
	entrySessionDatums,
	formLinkProjectionContext,
} from "../../formLinkProjection";
import { emittedModuleKind } from "../../moduleKind";
import type { SessionDatum } from "../../session";
import { inlineSearchInstance } from "../case-search/types";
import {
	DEFAULT_INLINE_RESULT_INSTANCE,
	ownInlineResultProperty,
} from "./inlineResultProperty";

/** A bare property can stand in for the qualified read only for text.
 * Other types need the Results projection to retain the node's spelling. */
export function inlineResultPropertyReading(
	doc: BlueprintDoc,
	module: Module,
	column: Extract<Column, { kind: "calculated" }>,
): "text" | "projection" | undefined {
	const config = module.caseListConfig;
	const property = ownInlineResultProperty(column, module.caseType);
	if (
		config === undefined ||
		module.caseType === undefined ||
		property === undefined ||
		!moduleFormsReadSearch(module) ||
		moduleSearchWorkflow(module) !== "searchFirst" ||
		projectSearchOf(module) !== undefined ||
		module.caseListRegistrationForm !== undefined ||
		inlineSearchInstance(module.searchResultsName) !==
			DEFAULT_INLINE_RESULT_INSTANCE ||
		config.tile !== undefined ||
		config.selection !== undefined ||
		column.notOnList ||
		column.visibleInList === false ||
		column.visibleInDetail !== false ||
		column.texts !== undefined ||
		column.showAs !== undefined ||
		column.rowField !== undefined ||
		column.loadBehavior !== undefined ||
		column.searchResultDetail !== undefined ||
		column.searchResultCalculation !== undefined
	)
		return;

	const declaration = casePropertyIn(
		effectiveCaseTypes(doc),
		module.caseType,
		property,
	);
	if (declaration)
		return effectiveDataType(declaration) === "text" ? "text" : "projection";
}

/** A detail can belong to an entry in another menu. Use the actual projected
 * datums and their source identity, not merely the menu's Search setting or
 * an instance declaration (a column's own XPath can cause that declaration).
 */
export function inlineResultPropertyPlacementsSupported(
	doc: BlueprintDoc,
	module: Module,
): boolean {
	if (emittedModuleKind(doc, module.uuid) !== "basic") return false;
	const placement = inlineDetailSources(doc).get(module.uuid);
	return (
		placement !== undefined &&
		placement !== null &&
		placement === module.caseType
	);
}

/** Visit each physical entry once. A missing detail has no evidence,
 * null means at least one entry opened it without its own query, or
 * different entries supplied it with different case types. */
const inlineDetailSources = documentAnswer(
	"Case types supplied by all entries to each inline Search list",
	(doc) => {
		const ctx = formLinkProjectionContext(doc, { entryMetadataOnly: true });
		const owners = new Map<string, Uuid>();
		for (const [uuid, position] of ctx.modulePositions)
			owners.set(`m${position}_case_short`, uuid);
		const sources = new Map<Uuid, string | null>();
		function visit(datums: readonly SessionDatum[]) {
			for (const [at, datum] of datums.entries()) {
				const previous = datums[at - 1];
				for (const detail of [
					datum.detailSelect,
					datum.detailConfirm,
					datum.detailPersistent,
					datum.detailInline,
				]) {
					const owner = detail && owners.get(detail);
					if (!owner) continue;
					const seen = sources.get(owner);
					sources.set(
						owner,
						datum.caseType !== undefined &&
							(seen === undefined || seen === datum.caseType) &&
							ctx.selectionSourceModules.get(datum) === owner &&
							previous?.query?.storageInstance ===
								DEFAULT_INLINE_RESULT_INSTANCE &&
							ctx.queryNextDatums.get(previous) === datum
							? datum.caseType
							: null,
					);
				}
			}
		}
		for (const moduleUuid of ctx.moduleOrder) {
			const entry = doc.modules[moduleUuid];
			if (entry === undefined) continue;
			if (moduleHasCaseListMenuItem(entry))
				visit(caseListSessionDatums(doc, ctx, moduleUuid));
			for (const formUuid of ctx.formOrder[moduleUuid] ?? [])
				visit(entrySessionDatums(doc, ctx, moduleUuid, formUuid));
		}
		return sources;
	},
);
