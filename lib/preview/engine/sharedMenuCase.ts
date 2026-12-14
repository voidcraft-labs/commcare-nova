import { toRscSerializableDoc } from "@/lib/doc/ownRecords";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { menuEmittedAdvanced } from "@/lib/domain/advancedEntryDatums";
import { drawsPerCaseRowCheck } from "@/lib/domain/expression/vocabulary/caseRowDraws";
import { menuOffersRecordType } from "@/lib/domain/modules";
import { workerListDocument } from "../workerModule";
import { loadCasesAction } from "./caseDataBinding";
import { caseRowToFormPreload, viewerTimeZone } from "./caseDataBindingClient";
import type { DeviceJournal } from "./deviceJournal";
import { type PreviewDevice, withNavigationWidth } from "./previewDevice";

/** Web Apps rebuilds a common choice before it reaches a form command.
 * Check the local browse datum, even when the module also offers a Search.
 * Opening the form here would run its starting actions before it was chosen. */
export async function readSharedMenuCase(args: {
	readonly appId: string;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly implicit?: boolean;
	readonly caseId: string;
	readonly chosenCaseIds: Readonly<Record<string, string>>;
	readonly device: PreviewDevice;
	readonly personaUuid?: string;
	readonly journal?: DeviceJournal;
}) {
	const purpose =
		args.implicit && !menuEmittedAdvanced(args.doc, args.moduleUuid)
			? undefined
			: "form-selection";
	const listed = toRscSerializableDoc(
		workerListDocument(args.doc, args.moduleUuid, purpose, false),
	);
	const menu = listed.modules[args.moduleUuid];
	if (!menu?.caseType) throw new Error("This record list is unavailable.");
	const journal = args.journal;
	const result = await loadCasesAction({
		appId: args.appId,
		blueprint: listed,
		moduleUuid: args.moduleUuid,
		caseType: menu.caseType,
		caseIds: [args.caseId],
		chosenCaseIds: { ...args.chosenCaseIds },
		caseListConfig: menu.caseListConfig,
		excludedOwnerIdsExpression: menu.caseSearchConfig?.excludedOwnerIds,
		device: withNavigationWidth(args.device),
		viewerTimeZone: viewerTimeZone(),
		personaUuid: args.personaUuid,
		deviceJournal: journal && {
			run: journal.run,
			generation: journal.generation,
			last: journal.last,
		},
	}).catch(() => ({
		kind: "error" as const,
		message: "The record list didn't load. You can try again.",
	}));
	if (result.kind !== "rows" && result.kind !== "empty") return result;
	const row =
		result.kind === "rows" &&
		result.rows.find(
			(row) =>
				row.case_id === args.caseId &&
				menuOffersRecordType(menu, row.case_type),
		);
	if (!row) {
		const filter = menu.caseListConfig?.filter;
		return {
			kind: "missing",
			filterDraws: !!filter && drawsPerCaseRowCheck(filter),
		} as const;
	}
	return {
		kind: "selected",
		selection: {
			caseType: menu.caseType,
			cases: [
				{
					caseId: row.case_id,
					caseName: row.case_name || "Case",
					caseType: row.case_type,
					caseProperties: Object.fromEntries(caseRowToFormPreload(row)),
				},
			],
		},
	} as const;
}
