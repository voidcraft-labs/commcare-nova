import { z } from "zod";
import { uuidSchema } from "@/lib/domain/uuid";
import type {
	AndroidAppResultValue,
	AndroidAppReturn,
} from "./engine/androidAppReturn";
import {
	type AndroidCompanionFrame,
	type AndroidCompanionLaunch,
	type AndroidCompanionResult,
	androidCompanionResult,
	androidCompanionSecret,
} from "./engine/androidCompanionProtocol";

const openedSchema = z.strictObject({
	id: uuidSchema,
	claim: androidCompanionSecret,
});
const readSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("pending") }),
	z.strictObject({ kind: z.literal("expired") }),
	z.strictObject({ kind: z.literal("ready"), result: androidCompanionResult }),
]);

function requestOptions(value: unknown, signal?: AbortSignal): RequestInit {
	return {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		cache: "no-store",
		body: JSON.stringify(value),
		signal,
	};
}

async function command(value: unknown, signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(
		"/api/android-preview/session",
		requestOptions(value, signal),
	);
	const result: unknown = await response.json();
	if (response.ok) return result;
	if (
		typeof result === "object" &&
		result !== null &&
		"error" in result &&
		typeof result.error === "string"
	)
		throw new Error(result.error);
	throw new Error("The Android device request could not reach Preview.");
}

export function canOpenAndroidCompanion(userAgent: string): boolean {
	return /\bAndroid\b/.test(userAgent);
}

export function runsInAndroidPreviewHost(userAgent: string): boolean {
	return /\bNovaAndroidPreviewHost\/1\b/.test(userAgent);
}

export function androidPreviewCalloutBridge() {
	const host = window as Window & {
		NovaPreviewCallout?: { postMessage: (href: string) => void };
	};
	return host.NovaPreviewCallout;
}

/** The signed Android host can play the recording with the native player,
 * including HTTP recordings that a browser on Nova's HTTPS page may block. */
export function playAndroidPreviewNavigationRecording(
	address: string,
): boolean {
	const host = window as Window & {
		NovaPreviewRecording?: { postMessage: (address: string) => void };
	};
	if (!host.NovaPreviewRecording) return false;
	host.NovaPreviewRecording.postMessage(address);
	return true;
}

export async function openAndroidCompanion(
	frame: AndroidCompanionFrame,
	owner: z.infer<typeof uuidSchema>,
	request: AndroidCompanionLaunch,
	signal: AbortSignal,
) {
	const opened = openedSchema.parse(
		await command({ ...frame, operation: "open", owner, request }, signal),
	);
	const retire = async () => {
		await fetch(
			"/api/android-preview/session",
			requestOptions({ ...frame, id: opened.id, operation: "retire" }),
		);
	};
	return {
		id: opened.id,
		// The claim is a fragment. It stays out of HTTP logs and referrers.
		link: `/android-preview/open#${opened.claim}`,
		read: async (nextSignal: AbortSignal) =>
			readSchema.parse(
				await command(
					{ ...frame, id: opened.id, operation: "read" },
					nextSignal,
				),
			),
		retire,
	};
}

type FormResult = Extract<AndroidCompanionResult, { kind: "form" }>;

export function androidCompanionFormResult(
	result: FormResult,
): AndroidAppReturn {
	function asValues(values: NonNullable<FormResult["extras"]>) {
		return new Map(
			values.map(
				({ name, value, captures }): [string, AndroidAppResultValue] => [
					name,
					{ value, ...(captures && { staged: captures }) },
				],
			),
		);
	}

	return {
		...(Object.hasOwn(result, "primary") && { primary: result.primary }),
		...(result.extras && { extras: asValues(result.extras) }),
		...(result.bundle && { bundle: asValues(result.bundle) }),
		...(result.identity && { deviceIdentity: result.identity }),
	};
}
