import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { declaresAndroid } from "@/lib/domain/platforms";
import { lookupSessionBuild } from "../../../lookupSessionBuild";
import {
	lookupMayReadSession,
	type UnloadedLookupLists,
	unloadedLookupLists,
} from "../../../suite/case-list/lookupSessionColumn";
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
 *
 * The verdict is the whole document's, asked once per validator run
 * (`lookupSessionVerdict`) and only for a menu whose own lookup may send a
 * session read.
 */
export function validateCaseListDeviceLookupSession(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	documentVerdict: () => UnloadedLookupLists,
): ValidationError[] {
	if (!declaresAndroid(doc) || !lookupMayReadSession(doc.modules[moduleUuid]))
		return [];
	const verdict = documentVerdict();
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

/** The document's verdict for the gate, built on the first ask and kept for
 *  the rest of one validator run, where the document cannot change. */
export function lookupSessionVerdict(
	doc: BlueprintDoc,
): () => UnloadedLookupLists {
	let verdict: UnloadedLookupLists | undefined;
	return () => (verdict ??= unloadedLookupLists(doc, true, lookupSessionBuild));
}
