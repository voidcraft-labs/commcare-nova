import { z } from "zod";
import type { BlueprintDoc } from "./blueprint";
import type { Form } from "./forms";

/** Android requests a fix when a form opens. Connect requires this on every form. */
export function capturesDeviceLocation(
	app: Pick<BlueprintDoc, "connectRoles" | "appSettings">,
	form?: Pick<Form, "captureLocation">,
): boolean {
	return formCapturesDeviceLocation(appCapturesDeviceLocation(app), form);
}

/** Whether the app asks every form for a fix: a Connect app, or one whose
 *  settings ask for it. */
export function appCapturesDeviceLocation(
	app: Pick<BlueprintDoc, "connectRoles" | "appSettings">,
): boolean {
	return (
		app.connectRoles.length > 0 || app.appSettings.captureLocation === true
	);
}

/** Whether `form` asks for a fix, where the app does or does not
 *  (`appCapturesDeviceLocation`). */
export function formCapturesDeviceLocation(
	appCaptures: boolean,
	form?: Pick<Form, "captureLocation">,
): boolean {
	return appCaptures || form?.captureLocation === true;
}

/** A simulated Android sensor fix. The worker's answers stay separate. */
export const deviceLocationSchema = z.strictObject({
	latitude: z.number().min(-90).max(90),
	longitude: z.number().min(-180).max(180),
	altitude: z.number(),
	accuracy: z.number().min(0),
});
export type DeviceLocation = z.infer<typeof deviceLocationSchema>;
