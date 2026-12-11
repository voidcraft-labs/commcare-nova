import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { declaresAndroid } from "@/lib/domain/platforms";
import { lookupSessionBuild } from "../../../lookupSessionBuild";
import { unloadedLookupLists } from "../../../suite/case-list/lookupSessionColumn";
import { type ValidationError, validationError } from "../../errors";

/**
 * An Android case list lookup whose value reads the worker's session on a
 * list no route into which loads it, in the build Nova ships: CommCare HQ's
 * build declares no session for a lookup value, and Android then stops
 * opening the list (`hq/lookupArgumentSession.ts`). Nova's emission writes a
 * hidden column that loads the session on every list it can
 * (`suite/case-list/lookupSessionColumn.ts`), so what is left is a list with
 * a tile layout, which holds no field it does not place. The same question
 * the reader asks of HQ's built suite, asked of the suite Nova's own build
 * gives for each installation profile, for an app that runs on Android: Web
 * Apps ignores the lookup (`lib/domain/platforms.ts`,
 * `case-list-android-lookup`), and a reading of an app Nova holds on Web
 * Apps alone holds the list.
 */
export function validateCaseListDeviceLookupSession(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
): ValidationError[] {
	if (!declaresAndroid(doc)) return [];
	const verdict = unloadedLookupLists(doc, true, lookupSessionBuild);
	// A document Nova cannot build has its own findings.
	if (verdict.kind !== "built" || !verdict.unloaded.has(moduleUuid)) return [];
	return [
		validationError(
			"CASE_LIST_DEVICE_LOOKUP_INVALID",
			"module",
			"Android can't open this list with a tile layout: a value the lookup sends reads the worker's details, and nothing else on the list loads them. You can send a value that doesn't read the worker, show the worker's details in a tile cell, or run this app on Web Apps only.",
			{ moduleUuid, moduleName: doc.modules[moduleUuid]?.name },
			{ reason: "session-unloaded" },
		),
	];
}
