import { caseTypesWithRelations } from "./appCaseRelations";
import type { BlueprintDoc } from "./blueprint";
import { columnPropertyCaseType } from "./columnRelation";
import { detailTabRowScope, detailWalkTabs } from "./expression/detailRowScope";
import type { Column, Module } from "./modules";

/** Resolve the property before collecting its option labels. A shared
 * column can start its walk on a menu case in Results and on a child
 * record in Details. The two screens can therefore have different labels. */
export function columnOptionOwners(doc: BlueprintDoc) {
	let relations: ReturnType<typeof caseTypesWithRelations> | undefined;
	return (mod: Module, column: Extract<Column, { kind: "plain" }>) => {
		if (column.via) relations ??= caseTypesWithRelations(doc);
		const owner = (origin: string | undefined) =>
			columnPropertyCaseType(column, origin, relations ?? doc.caseTypes ?? []);
		// Hiding Details changes which expressions run. Its saved wording
		// still belongs to the row that showing the field will restore.
		const config = mod.caseListConfig;
		const row =
			config?.detailTabs &&
			detailTabRowScope(doc, mod, detailWalkTabs(config).get(column.uuid));
		const results = owner(mod.caseType);
		const details =
			row?.kind === "case" && row.caseType ? owner(row.caseType) : results;
		return { results, details };
	};
}
