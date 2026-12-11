import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { restoredCaseValue } from "@/lib/case-store/restoredCaseValue";
import {
	canonicalJsonDigest,
	canonicalJsonText,
	canonicalTextDigest,
} from "@/lib/utils/canonicalJson";
import {
	type FormOpeningAudience,
	type FormOpeningProjection,
	restoreOpeningCases,
	signedOpeningSchema,
} from "../formOpeningSnapshot";
import { serverPreviewDevice } from "../previewDevice";
import {
	openingCarryScope,
	signFormOpening,
	verifyFormOpening,
} from "../signedFormOpening";

const audience: FormOpeningAudience = {
	app: "visit",
	project: "district-a",
	actor: "member",
	session: "signed-in-session",
	worker: "worker-a",
	persona: null,
	device: serverPreviewDevice({ platform: "web-apps", appLanguage: "en" }),
	run: testUuid("run"),
	module: testUuid("menu"),
	form: testUuid("form"),
	entry: testUuid("form-entry"),
	revision: 1,
	blueprintDigest: "1".repeat(64),
};
const projection: FormOpeningProjection = {
	cases: { rows: [], indices: [] },
	lookup: { projectRevision: "1", definitions: [], rowsByTable: {} },
	choices: [{ selection: testUuid("choice"), caseId: "record-a" }],
	primaryCaseIds: ["record-a"],
	sessionData: {},
	datums: { selected: "record-a" },
	resolvedEntries: {},
	caseCreateIds: { [testUuid("operation")]: "initial-case-id" },
	complete: true,
};
const secret = "synthetic entry signing secret";

describe("the authorized running form's immutable opening", () => {
	it("distinguishes a tagged old clock from an explicit UTC clock after signing", async () => {
		const clock = "10:00:00.000Z";
		const row = {
			case_id: "record-a",
			app_id: audience.app,
			case_type: "visit",
			case_name: "Clock",
			owner_id: audience.worker,
			status: "open",
			opened_on: null,
			modified_on: null,
			closed_on: null,
			external_id: null,
			parent_case_id: null,
			properties: { next_dose: clock, literal: clock },
		};
		for (const tagged of [false, true]) {
			const opening: FormOpeningProjection = {
				...projection,
				cases: {
					rows: [
						{
							...row,
							...(tagged && { legacy_time_tags: { next_dose: clock } }),
						},
					],
					indices: [],
					propertyTypes: { visit: { next_dose: "time", literal: "text" } },
					legacyTimeTagsKnown: true,
				},
			};
			const signed = await signFormOpening(secret, audience, opening);
			const verified = await verifyFormOpening(secret, audience, signed);
			const [restored] = restoreOpeningCases(verified.cases).rows;
			expect(restored.properties.next_dose).toBe(clock);
			expect(restoredCaseValue(restored, "next_dose", clock)).toBe(
				tagged ? "10:00:00.000" : clock,
			);
			expect(restoredCaseValue(restored, "literal", clock)).toBe(clock);
		}
	});

	it("asks a form signed before the current opening shape to be reopened", async () => {
		const { cases, lookup, ...entry } = projection;
		const content = canonicalJsonText({
			entry: { kind: "inline", data: entry },
			data: { kind: "inline", data: { cases, lookup } },
		});
		const previous = {
			version: 1,
			content,
			signature: createHmac("sha256", secret)
				.update("nova:worker-form-opening:v1\u0000")
				.update(canonicalJsonText(audience))
				.update("\u0000")
				.update(canonicalTextDigest(content))
				.digest("hex"),
		};
		await expect(
			verifyFormOpening(secret, audience, signedOpeningSchema.parse(previous)),
		).rejects.toThrow(/Reopen the form/);
		const current = await signFormOpening(secret, audience, projection);
		expect(current.version).toBe(2);
		await expect(verifyFormOpening(secret, audience, current)).resolves.toEqual(
			projection,
		);
		await expect(
			verifyFormOpening(secret, audience, { ...previous, version: 2 }),
		).rejects.toThrow(/Reopen the form/);
	});

	it("keeps existing Web Apps and Android receipt scopes", () => {
		const { app, project, actor, session, worker, persona, run } = audience;
		const androidDeviceId = testUuid("receipt install");
		for (const [platform, persistedInstallId] of [
			["web-apps", null],
			["android", androidDeviceId],
		] as const) {
			const device = serverPreviewDevice({
				platform,
				appLanguage: "en",
				androidDeviceId,
			});
			expect(openingCarryScope({ ...audience, device })).toBe(
				canonicalJsonDigest({
					app,
					project,
					actor,
					session,
					worker,
					persona,
					run,
					platform,
					androidDeviceId: persistedInstallId,
				}),
			);
		}
	});

	it("does not carry a receipt between restores with different worker records", () => {
		const withRecord = {
			...audience.device,
			searchConfiguration: { revision: "enabled" },
		};
		const withoutRecord = {
			...audience.device,
			searchConfiguration: {
				revision: "disabled",
				withoutWorkerProfileRecords: true as const,
			},
		};
		expect(openingCarryScope({ ...audience, device: withRecord })).toBe(
			openingCarryScope(audience),
		);
		expect(openingCarryScope({ ...audience, device: withoutRecord })).not.toBe(
			openingCarryScope(audience),
		);
	});

	it("rehydrates its exact opening and rejects cross-session, cross-entry, cross-project and changed payloads", async () => {
		const signed = await signFormOpening(secret, audience, projection);
		await expect(verifyFormOpening(secret, audience, signed)).resolves.toEqual(
			projection,
		);
		await expect(
			verifyFormOpening(secret, audience, {
				...signed,
				content: signed.content.replaceAll("record-a", "record-b"),
			}),
		).rejects.toThrow(/Reopen/);
		await expect(
			verifyFormOpening(secret, audience, {
				...signed,
				content: signed.content.replaceAll("initial-case-id", "later-answer"),
			}),
		).rejects.toThrow(/Reopen/);
		for (const changes of [
			{ app: "other" },
			{ project: "other" },
			{ session: "other" },
			{ worker: "other" },
			{ actor: "other" },
			{ persona: "other" },
			{
				device: {
					...audience.device,
					androidDeviceId: testUuid("different device"),
				},
			},
			{ module: testUuid("other menu") },
			{ form: testUuid("other form") },
			{ entry: testUuid("other entry") },
			{ run: testUuid("next preview run") },
			{ revision: 2 },
			{ blueprintDigest: "0".repeat(64) },
		])
			await expect(
				verifyFormOpening(secret, { ...audience, ...changes }, signed),
			).rejects.toThrow(/Reopen/);
	});
});
