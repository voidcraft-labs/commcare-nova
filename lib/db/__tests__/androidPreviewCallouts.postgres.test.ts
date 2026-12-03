import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { uuidSchema } from "@/lib/domain/uuid";
import {
	ANDROID_COMPANION_VERSION,
	type AndroidCompanionLaunch,
	type AndroidCompanionResult,
} from "@/lib/preview/engine/androidCompanionProtocol";
import {
	type AndroidCalloutAudience,
	claimAndroidPreviewCallout,
	completeAndroidPreviewCallout,
	createAndroidPreviewCallout,
	readAndroidPreviewCallout,
	reclaimExpiredAndroidPreviewCallouts,
	retireAndroidPreviewCallout,
} from "../androidPreviewCallouts";
import { setupAppStateTestDb } from "./appStateTestDb";

const h = setupAppStateTestDb("android_callout_", { authSchema: "migrated" });
const audience: AndroidCalloutAudience = {
	appId: "case-list-app",
	projectId: "case-list-project",
	actorId: "case-list-member",
	sessionId: "preview-session",
	previewRun: uuidSchema.parse(randomUUID()),
	frame: "follow-up/child-list",
};
const owner = uuidSchema.parse(randomUUID());
const request: AndroidCompanionLaunch = {
	kind: "case-list",
	protocol: ANDROID_COMPANION_VERSION,
	action: "org.nova.proof.LOOKUP",
	extras: [["purpose", "Check in"]],
	responseKeys: ["first", "fallback"],
};

beforeEach(async () => {
	await h.seedProjectMember(audience.actorId, audience.projectId, "editor");
	await h.seedApp({
		id: audience.appId,
		owner: audience.actorId,
		project_id: audience.projectId,
	});
	await sql`INSERT INTO public.auth_session (id, token, "userId", "expiresAt", "createdAt", "updatedAt")
		VALUES (${audience.sessionId}, 'token', ${audience.actorId},
			clock_timestamp() + interval '1 hour', clock_timestamp(), clock_timestamp())`.execute(
		h.db(),
	);
});

it("binds one native response to the signed-in app, run and frame", async () => {
	const { id, claim } = await createAndroidPreviewCallout(
		audience,
		request,
		owner,
	);
	expect(await readAndroidPreviewCallout(audience, id)).toEqual({
		kind: "pending",
	});
	const races = await Promise.all([
		claimAndroidPreviewCallout(claim),
		claimAndroidPreviewCallout(claim),
	]);
	const claimed = races.filter((result) => result !== undefined);
	expect(claimed).toHaveLength(1);
	expect(claimed[0]?.request).toEqual(request);
	const device = claimed[0];
	if (!device) throw new Error("The fixture device did not get a launch.");
	const reply = device.reply;
	expect(
		await completeAndroidPreviewCallout(claim, {
			kind: "case-list",
			primary: "wrong",
		}),
	).toBe(false);
	expect(
		await completeAndroidPreviewCallout(reply, {
			kind: "form",
			primary: "wrong",
		}),
	).toBe(false);
	const result: AndroidCompanionResult = {
		kind: "case-list",
		primary: null,
		extras: [["fallback", "two"]],
	};
	expect(await completeAndroidPreviewCallout(reply, result)).toBe(true);
	expect(
		await completeAndroidPreviewCallout(reply, {
			kind: "case-list",
			primary: "late",
		}),
	).toBe(false);
	for (const wrong of [
		{ ...audience, projectId: "another-project" },
		{ ...audience, sessionId: "another-session" },
		{ ...audience, previewRun: uuidSchema.parse(randomUUID()) },
		{ ...audience, frame: "follow-up/parent-list" },
	])
		expect(await readAndroidPreviewCallout(wrong, id)).toEqual({
			kind: "expired",
		});
	expect(await readAndroidPreviewCallout(audience, id)).toEqual({
		kind: "ready",
		result,
	});
	expect(await readAndroidPreviewCallout(audience, id)).toEqual({
		kind: "ready",
		result,
	});
	await retireAndroidPreviewCallout(audience, id);
	expect(await readAndroidPreviewCallout(audience, id)).toEqual({
		kind: "expired",
	});
});

it("drops expired launches and refuses a reply after sign-out", async () => {
	const first = await createAndroidPreviewCallout(audience, request, owner);
	const second = await createAndroidPreviewCallout(audience, request, owner);
	const device = await claimAndroidPreviewCallout(second.claim);
	if (!device) throw new Error("The fixture device did not get a launch.");
	await sql`UPDATE public.android_preview_callouts SET expires_at = clock_timestamp() WHERE id = ${first.id}::uuid`.execute(
		h.db(),
	);
	expect(await claimAndroidPreviewCallout(first.claim)).toBeUndefined();
	expect(await reclaimExpiredAndroidPreviewCallouts()).toBe(1);
	await sql`DELETE FROM public.auth_session WHERE id = ${audience.sessionId}`.execute(
		h.db(),
	);
	expect(
		await completeAndroidPreviewCallout(device.reply, {
			kind: "unavailable",
			reason: "cancelled",
		}),
	).toBe(false);
	expect(await readAndroidPreviewCallout(audience, second.id)).toEqual({
		kind: "expired",
	});
});
