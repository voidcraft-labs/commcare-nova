import { z } from "zod";
import { uuidSchema } from "@/lib/domain/uuid";

export const ANDROID_COMPANION_VERSION = 1;
export const ANDROID_COMPANION_BODY_LIMIT = 2 * 1024 * 1024;
export const androidCompanionSecret = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);

const match = z.strictObject({
	guid: z.string(),
	confidence: z.number().int().min(-2_147_483_648).max(2_147_483_647),
	strength: z.enum([
		"one_star",
		"two_stars",
		"three_stars",
		"four_stars",
		"five_stars",
	]),
});

const namedValue = z.strictObject({
	name: z.string(),
	value: z.string().nullable(),
	capture: z
		.strictObject({
			name: z.string().min(1),
			mime: z.string(),
			base64: z.string().refine((value) => value.length % 4 === 0),
		})
		.optional(),
});

const registration = z.strictObject({
	guid: z.string().nullable(),
	templates: z.array(z.strictObject({ name: z.string(), base64: z.string() })),
});

const protocols = {
	protocol: z.literal(ANDROID_COMPANION_VERSION),
	action: z.string().min(1),
};

export const androidCompanionLaunch = z.discriminatedUnion("kind", [
	z.strictObject({
		...protocols,
		kind: z.literal("case-list"),
		extras: z.array(z.tuple([z.string(), z.string()])),
		responseKeys: z.array(z.string()),
	}),
	z.strictObject({
		...protocols,
		kind: z.literal("form"),
		extras: z.array(z.tuple([z.string(), z.union([z.string(), z.boolean()])])),
		responseKeys: z.array(z.string()),
		captureKeys: z.array(z.string()),
	}),
]);

const unavailable = z.enum(["cancelled", "not-installed", "unreadable"]);

export const androidCompanionResult = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("unavailable"), reason: unavailable }),
	z.strictObject({
		kind: z.literal("case-list"),
		primary: z.string().nullable().optional(),
		extras: z.array(z.tuple([z.string(), z.string().nullable()])).optional(),
		matches: z
			.array(z.strictObject({ key: z.string(), strength: z.string() }))
			.optional(),
	}),
	z.strictObject({
		kind: z.literal("form"),
		primary: z.string().nullable().optional(),
		extras: z.array(namedValue).optional(),
		bundle: z.array(namedValue).optional(),
		registration: registration.optional(),
		simprintsRegistration: registration.optional(),
		verification: match.optional(),
		identification: z.array(match).optional(),
	}),
]);

export const androidCompanionFrame = z.strictObject({
	appId: z.string().min(1),
	previewRun: uuidSchema,
	frame: z.string().min(1).max(1024),
});

export type AndroidCompanionLaunch = z.infer<typeof androidCompanionLaunch>;
export type AndroidCompanionResult = z.infer<typeof androidCompanionResult>;
export type AndroidCompanionFrame = z.infer<typeof androidCompanionFrame>;

/** A new persona, menu or chain of earlier case choices gets a new list frame. */
export function androidCompanionListFrame(
	moduleUuid: string,
	personaUuid: string | undefined,
	chosenCaseIds: Readonly<Record<string, string>> | undefined,
): string {
	const choices = Object.entries(chosenCaseIds ?? {}).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	return JSON.stringify(["list", moduleUuid, personaUuid ?? null, choices]);
}
