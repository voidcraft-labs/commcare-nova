/**
 * Where the app Nova holds runs, for what the first menu's chosen case does
 * on each platform (`firstMenuCaseOnAndroid.ts`). HQ's app does not say: its
 * Web Apps setting is on for an app on Web Apps alone and for one on both
 * platforms alike. So a reading judges the first menu's routes as an app for
 * both platforms, and as one on Web Apps alone only where it is told Nova
 * holds the app that way (`ReaderInput.held.runsOnlyOn`).
 */
import type { BlueprintDoc } from "@/lib/domain";
import { runningOnWebApps } from "../../validator/rules/firstMenuCaseOnAndroid";
import type { ReadContext } from "../context";

/** Whether Nova holds the app as one that runs on Web Apps alone. */
export function heldOnWebAppsAlone(ctx: ReadContext): boolean {
	return ctx.input.held?.runsOnlyOn === "web-apps";
}

/** `doc` as the menus' settle judges the first menu's chosen case: on Web
 *  Apps alone where Nova holds the app that way, else as it stands. */
export function firstMenuCaseView(
	ctx: ReadContext,
	doc: BlueprintDoc,
): BlueprintDoc {
	return heldOnWebAppsAlone(ctx) ? runningOnWebApps(doc) : doc;
}
