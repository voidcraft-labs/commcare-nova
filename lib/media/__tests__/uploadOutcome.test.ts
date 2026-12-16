// lib/media/__tests__/uploadOutcome.test.ts
//
// Unit coverage for the media-attach interpreter + reporter — the pieces that
// turn HQ's bare `unmatched_files` report into "which media, where, didn't
// attach", and emit the error log decision.
//
// `interpretMediaAttach` runs against a real `walkAssetRefs` over a normalized
// doc + a plain asset → wire-path map (what the route projects from the
// resolved manifest). `reportMediaAttach` is tested with the logger mocked so
// its log decision (and the empty-detail guard) is asserted directly.

import { describe, expect, it, vi } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc } from "@/lib/__tests__/docHelpers";
import { jrFileRef } from "@/lib/commcare/multimedia/assetWirePath";
import { withPlacedMediaFiles } from "@/lib/commcare/multimedia/placedFiles";
import type { BlueprintDoc } from "@/lib/domain";
import type { IconRef } from "@/lib/domain/builtinIcons";
import type { AssetRef } from "@/lib/domain/mediaRefs";
import { proseText } from "@/lib/domain/prose";
import { log } from "@/lib/logger";
import { assetWirePaths } from "../manifest";
import {
	interpretMediaAttach,
	type MediaAttachResult,
	mediaAttachWarnings,
	reportMediaAttach,
} from "../uploadOutcome";

vi.mock("@/lib/logger", () => ({
	log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const LOGO_ID = testMediaAssetId("logo");
const IMAGE_ID = testMediaAssetId("image");

function doc(): BlueprintDoc {
	const blueprint = buildDoc({
		modules: [
			{
				name: "Registration",
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: [
							{
								kind: "text",
								id: "photo",
								label: proseText("Photo"),
								label_media: { image: IMAGE_ID },
							},
						],
					},
				],
			},
		],
	});
	return editDoc(blueprint, (doc) => {
		doc.logo = LOGO_ID;
	});
}

const WIRE_PATHS = new Map<IconRef, ReadonlySet<string>>([
	[LOGO_ID, new Set(["commcare/logo.png"])],
	[IMAGE_ID, new Set(["commcare/img.png", "commcare/img-fr.png"])],
]);

const wirePaths = (ref: AssetRef) => WIRE_PATHS.get(ref.assetId) ?? [];

const LOGO = { path: "commcare/logo.png", reason: "Did not match any Image." };
const IMG = { path: "commcare/img.png", reason: "Did not match any Image." };

describe("interpretMediaAttach", () => {
	it("names the carrier for a genuine (form-media) unmatched file", () => {
		const out = interpretMediaAttach({
			unmatched: [IMG],
			hqErrors: [],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(out.failures).toHaveLength(1);
		expect(out.failures[0].where).toBe(
			`the image on field "photo"'s label (form "Intake")`,
		);
		expect(out.failures[0].path).toBe("commcare/img.png");
	});

	it("names only the carrier of a failed physical entry when another path shares its bytes", () => {
		const unplaced = doc();
		const module = unplaced.modules[unplaced.moduleOrder[0]];
		const field = Object.values(unplaced.fields)[0];
		const retainedMediaPlacements: NonNullable<
			BlueprintDoc["appSettings"]["retainedMediaPlacements"]
		> = [
			{
				asset: IMAGE_ID,
				sourcePath: jrFileRef("commcare/menu.png"),
				site: {
					kind: "module",
					owner: module.uuid,
					role: "icon",
					layer: "ordinary",
					language: "en",
				},
			},
			{
				asset: IMAGE_ID,
				sourcePath: jrFileRef("commcare/question.png"),
				site: {
					kind: "question",
					owner: field.uuid,
					role: "image",
					slot: "label",
					language: "en",
				},
			},
		];
		const app = editDoc(unplaced, (doc) => {
			doc.modules[module.uuid].icon = IMAGE_ID;
			doc.appSettings.retainedMediaPlacements = retainedMediaPlacements;
		});
		const manifest = withPlacedMediaFiles(
			app,
			new Map([
				[
					IMAGE_ID,
					{
						assetId: IMAGE_ID,
						wirePath: "commcare/one.png",
						contentHash: "a".repeat(64),
						extension: ".png",
						mimeType: "image/png",
						kind: "image",
					},
				],
			]),
		);
		const [failed] = interpretMediaAttach({
			unmatched: [
				{
					path: "commcare/question.png",
					reason: "The destination did not verify the file.",
				},
			],
			hqErrors: [],
			assetWirePath: assetWirePaths(manifest, app),
			doc: app,
		}).failures;
		expect(failed.where).toBe(
			'the image on field "photo"\'s label (form "Intake")',
		);
	});

	it("reports an unmatched file only the logo uses as a failure naming the logo", () => {
		const out = interpretMediaAttach({
			unmatched: [LOGO],
			hqErrors: [],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(out.failures).toEqual([
			{ where: "the app logo", path: LOGO.path, reason: LOGO.reason },
		]);
	});

	it("treats HQ processing errors as carrier-less genuine failures", () => {
		const out = interpretMediaAttach({
			unmatched: [],
			hqErrors: ["Error while processing zip"],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(out.failures).toEqual([
			{ where: "a media file", path: "", reason: "Error while processing zip" },
		]);
	});

	it("falls back to a generic phrase for an unmappable wire path", () => {
		const out = interpretMediaAttach({
			unmatched: [{ path: "commcare/ghost.png", reason: "?" }],
			hqErrors: [],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(out.failures).toHaveLength(1);
		expect(out.failures[0].where).toBe("an unrecognized media file");
	});

	it("treats an image reused as logo and form media as a failure, naming every carrier", () => {
		// One asset is the logo and two label images. A bulk-upload failure
		// must still report the form media even though it also serves the logo.
		const sharedId = testMediaAssetId("shared");
		const built = buildDoc({
			modules: [
				{
					name: "Registration",
					forms: [
						{
							name: "Intake",
							type: "survey",
							fields: ["front", "back"].map((id) => ({
								kind: "text",
								id,
								label_media: { image: sharedId },
							})),
						},
					],
				},
			],
		});
		const shared = editDoc(built, (doc) => {
			doc.logo = sharedId;
		});

		const out = interpretMediaAttach({
			unmatched: [{ path: "commcare/s.png", reason: "?" }],
			hqErrors: [],
			assetWirePath: (ref) =>
				ref.assetId === sharedId ? ["commcare/s.png"] : [],
			doc: shared,
		});
		expect(out.failures).toHaveLength(1);
		expect(out.failures[0].where).toContain('"front"');
		expect(out.failures[0].where).toContain('"back"');
		expect(out.failures[0].where).toContain("logo");
	});

	it("is clean when nothing is unmatched", () => {
		const out = interpretMediaAttach({
			unmatched: [],
			hqErrors: [],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(out).toEqual({ failures: [] });
	});
});

describe("mediaAttachWarnings", () => {
	it("produces no lines for a clean outcome", () => {
		expect(mediaAttachWarnings({ failures: [] })).toEqual([]);
	});

	it("names the affected part of the app when HQ accepted the upload but its current file could not be verified", () => {
		const outcome = interpretMediaAttach({
			unmatched: [{ ...IMG, unverified: true }],
			hqErrors: [],
			assetWirePath: wirePaths,
			doc: doc(),
		});
		expect(mediaAttachWarnings(outcome)).toEqual([
			expect.stringMatching(
				/^Nova couldn't verify the image on field "photo".*publish again/,
			),
		]);
	});
	it("writes a 'couldn't attach' line per failure, naming the carrier", () => {
		const lines = mediaAttachWarnings({
			failures: [
				{ where: 'the image on field "photo"', path: "x", reason: "r" },
			],
		});
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^Couldn't attach the image on field "photo"/);
	});
});

describe("reportMediaAttach", () => {
	function result(over: Partial<MediaAttachResult> = {}): MediaAttachResult {
		return {
			matched: 0,
			unmatched: 0,
			unmatchedFiles: [],
			errors: [],
			...over,
		};
	}

	function run(result: MediaAttachResult): string[] {
		return reportMediaAttach({
			result,
			assetWirePath: wirePaths,
			doc: doc(),
			logPrefix: "[test]",
			logContext: { appId: "hq-1" },
		});
	}

	it("returns nothing and logs nothing for a clean result", () => {
		expect(run(result({ matched: 2 }))).toEqual([]);
		expect(log.warn).not.toHaveBeenCalled();
		expect(log.error).not.toHaveBeenCalled();
	});

	it("errors (Sentry) and names the carrier for a genuine failure", () => {
		const lines = run(result({ unmatched: 1, unmatchedFiles: [IMG] }));
		expect(lines[0]).toMatch(/couldn't attach/i);
		expect(lines[0]).toContain("photo");
		expect(log.error).toHaveBeenCalledExactlyOnceWith(
			expect.any(String),
			undefined,
			{
				appId: "hq-1",
				matched: 0,
				unmatched: 1,
				failures: [
					{
						where: expect.stringContaining("photo"),
						path: IMG.path,
						reason: IMG.reason,
					},
				],
			},
		);
		expect(lines.join(" ")).not.toContain(IMG.path);
		expect(lines.join(" ")).not.toContain(IMG.reason);
		expect(log.warn).not.toHaveBeenCalled();
	});

	it("does not go silent when a positive count carries no per-file detail", () => {
		// HQ couples unmatched_count to len(unmatched_files), so this shouldn't
		// happen — but a truncated/proxied response must still surface SOMETHING.
		const lines = run(result({ unmatched: 2, unmatchedFiles: [], errors: [] }));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/may not have attached/i);
		expect(log.error).toHaveBeenCalledTimes(1);
	});
});
