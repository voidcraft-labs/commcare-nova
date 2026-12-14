/**
 * What Nova holds about an app it re-reads that no export of the app carries,
 * all of it taken from the one document Nova holds (`ReaderInput.held`). A
 * re-read is told every part of it or none: a caller names the held document,
 * never a chosen subset of its facts, so no re-read can read the app as Nova
 * holds it in one respect and as a stranger's in another.
 */
import {
	type BlueprintDoc,
	linkRequiresTypeGuard,
	operationWithSharedLookups,
	type Uuid,
} from "@/lib/domain";
import { knownFormEntryChoicesOf } from "@/lib/domain/formEntryCases";
import { knownCaseTypesOf } from "./caseManagement/knownCaseTypes";
import { knownPositionedCaseOperationIdsOf } from "./caseManagement/operationOrder";
import {
	knownAddressDefaultsOf,
	knownExplicitSearchRowsOf,
	knownParentPathSearchNamesOf,
} from "./identityMap";
import { knownLanguageCodesOf } from "./languages";
import type { ReaderHeldApp } from "./types";

export function heldAppOf(doc: BlueprintDoc): ReaderHeldApp {
	const guardedIndexLinks = new Map<Uuid, ReadonlySet<string>>();
	for (const form of Object.values(doc.forms))
		for (const operation of form.caseOperations ?? []) {
			const guarded = operationWithSharedLookups(
				doc,
				form.uuid,
				operation,
			).links?.filter(linkRequiresTypeGuard);
			if (guarded?.length)
				guardedIndexLinks.set(
					operation.uuid,
					new Set(guarded.map((link) => link.identifier)),
				);
		}
	return {
		caseTypes: knownCaseTypesOf(doc),
		guardedIndexLinks,
		positionedCaseOperationIds: knownPositionedCaseOperationIdsOf(doc),
		formEntryChoices: knownFormEntryChoicesOf(doc),
		explicitSearchRows: knownExplicitSearchRowsOf(doc),
		addressDefaults: knownAddressDefaultsOf(doc),
		parentPathSearchNames: knownParentPathSearchNamesOf(doc),
		projectSearchNames: doc.appSettings.projectSearches,
		languageCodes: knownLanguageCodesOf(doc),
		runsOnlyOn: doc.appSettings.runsOnlyOn,
	};
}
