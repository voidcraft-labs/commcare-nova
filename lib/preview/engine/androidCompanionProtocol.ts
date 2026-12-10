import { z } from "zod";
import type { CalloutCommand } from "@/lib/domain/calloutCommand";
import { walkExpressionNodes } from "@/lib/domain/expression/walk";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import { uuidSchema } from "@/lib/domain/uuid";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";

export const ANDROID_COMPANION_VERSION = 1;
export const ANDROID_COMPANION_BODY_LIMIT = 2 * 1024 * 1024;
export const androidCompanionSecret = z.string().regex(/^[a-zA-Z0-9_-]{43}$/);

const deviceIdentityAnswer = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("verification"), stars: z.string() }),
	z.strictObject({
		kind: z.literal("registration"),
		outcome: z.enum(["success", "partial", "failed"]),
	}),
	z.strictObject({
		kind: z.literal("scanned"),
		count: z.number().int().nonnegative(),
	}),
]);

const deviceIdentity = z.strictObject({
	success: z.boolean(),
	writes: z.array(
		z.union([
			deviceIdentityAnswer,
			z.strictObject({
				kind: z.literal("named"),
				name: z.string(),
				value: z.string(),
			}),
		]),
	),
});

export type DeviceIdentityReturn = z.infer<typeof deviceIdentity>;

export const androidCompanionCaptureTarget = z.strictObject({
	name: z.string().min(1),
	fieldUuid: uuidSchema,
	instancePath: z.string().min(1).max(1024),
});

export const androidCompanionCaptureScope = z.strictObject({
	entryKey: z.uuid(),
	targets: z.array(androidCompanionCaptureTarget),
});

const stagedAttachment = z.strictObject({
	attachmentId: z.uuid(),
	attachmentName: z.string(),
	originalFilename: z.string(),
	sizeBytes: z.number().int().positive(),
});

const stagedCapture = androidCompanionCaptureTarget.extend({
	attachment: stagedAttachment,
});

export type AndroidCompanionStagedCapture = z.infer<typeof stagedCapture>;

const namedValue = z.strictObject({
	name: z.string(),
	value: z.string().nullable(),
	captures: z.array(stagedCapture).optional(),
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
		captureScope: androidCompanionCaptureScope.optional(),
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
		identity: deviceIdentity.optional(),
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

async function sha256(text: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function lookupReadsEarlierCompanionResults(
	lookup: CaseListDeviceLookup,
) {
	const formulas = lookup.extras.flatMap((extra) =>
		"formula" in extra ? [extra.formula] : [],
	);
	if (lookup.resultFormula) formulas.push(lookup.resultFormula);
	return formulas.some((formula) => {
		let reads = false;
		walkExpressionNodes(formula, (node) => {
			if (node.kind === "case-list-lookup-counts") reads = true;
		});
		return reads;
	});
}

/** Whether a companion's arguments read the Search's results
 * (`instance('results')`): the list that offers it keeps the response its
 * Search returned, which the arguments read as Android reads the response
 * its step got (`CaseListScreen`'s `companionResults`). */
export function lookupArgumentsReadSearchResults(
	lookup: CaseListDeviceLookup,
): boolean {
	return lookup.extras.some((extra) => {
		if (!("formula" in extra)) return false;
		let reads = false;
		walkExpressionNodes(extra.formula, (node) => {
			if (node.kind === "cases" && node.source === "search-results")
				reads = true;
		});
		return reads;
	});
}

export function androidCompanionListFrameTexts(
	moduleUuid: string,
	personaUuid: string | undefined,
	chosenCaseIds: Readonly<Record<string, string>> | undefined,
	lookup: CaseListDeviceLookup,
	command?: CalloutCommand,
	selectedCases?: Readonly<Record<string, readonly string[]>>,
	caseListLookupCounts?: readonly number[],
): readonly [string, string] {
	return [
		canonicalJsonText(lookup),
		canonicalJsonText([
			moduleUuid,
			personaUuid ?? null,
			chosenCaseIds ?? {},
			...(command === undefined ? [] : [command]),
			...(selectedCases && Object.keys(selectedCases).length > 0
				? [selectedCases]
				: []),
			...(caseListLookupCounts?.length &&
			lookupReadsEarlierCompanionResults(lookup)
				? [{ caseListLookupCounts }]
				: []),
		]),
	];
}

export async function androidCompanionListFrame(
	definitionText: string,
	choicesText: string,
): Promise<string> {
	const [definition, choices] = await Promise.all([
		sha256(definitionText),
		sha256(choicesText),
	]);
	return `list:${definition}:${choices}`;
}
