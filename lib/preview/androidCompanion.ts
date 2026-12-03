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
				({ name, value, capture }): [string, AndroidAppResultValue] => [
					name,
					{
						value,
						...(capture && {
							file: new File(
								[
									Uint8Array.from(atob(capture.base64), (byte) =>
										byte.charCodeAt(0),
									),
								],
								capture.name,
								{ type: capture.mime },
							),
						}),
					},
				],
			),
		);
	}
	function asRegistration(
		registration: NonNullable<FormResult["registration"]>,
	) {
		return {
			guid: registration.guid,
			templates: new Map(
				registration.templates.map(({ name, base64 }) => [
					name,
					Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0)),
				]),
			),
		};
	}
	return {
		...(Object.hasOwn(result, "primary") && { primary: result.primary }),
		...(result.extras && { extras: asValues(result.extras) }),
		...(result.bundle && { bundle: asValues(result.bundle) }),
		...(result.registration && {
			registration: asRegistration(result.registration),
		}),
		...(result.simprintsRegistration && {
			simprintsRegistration: asRegistration(result.simprintsRegistration),
		}),
		...(result.verification && { verification: result.verification }),
		...(result.identification && { identification: result.identification }),
	};
}
