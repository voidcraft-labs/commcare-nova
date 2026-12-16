/**
 * The export boundary a birth computes its baseline over is the one the
 * first publish to the adopted deployment prepares.
 *
 * Contract: over a reading of an app that reads a lookup table and holds two
 * media files, `expandDoc` under `adoptionExportBoundary`'s options is byte
 * for byte `expandDoc` under the options `prepareExportBoundary` gives a
 * direct upload to that deployment once the app is born: the same document,
 * the project space it came from, the tables under the names CommCare HQ
 * holds, and each file at the path `assignMediaPaths` keeps for it, as the
 * deployment's held media paths hand it to the publish's media manifest.
 *
 * Plausible failure: a baseline's ownership descriptor computed over a body
 * the first publish does not send (another path for a file, a table under
 * another name, a capture's link against another project space), so the
 * first publish meets a change in CommCare HQ that nobody made.
 */

import { describe, expect, it, vi } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { editDoc } from "@/lib/__tests__/docHelpers";
import { lookupAppFixture } from "@/lib/commcare/__tests__/lookupAppFixtures";
import { expandDoc } from "@/lib/commcare/expander";
import {
	jrFileRef,
	wirePathFor,
} from "@/lib/commcare/multimedia/assetWirePath";
import { bulkUploadAssets } from "@/lib/commcare/multimedia/hqJsonExportArchive";
import { readHqApp } from "@/lib/commcare/reader";
import { hydrated } from "@/lib/commcare/reader/__tests__/publishedDocuments";
import { mintingResolver } from "@/lib/commcare/reader/identity";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { loadAssetsByIds, type MediaAssetRecord } from "@/lib/db/mediaAssets";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { type BlueprintDoc, isContainer } from "@/lib/domain";
import type { MediaAssetId } from "@/lib/domain/multimedia";
import { prepareExportBoundaryWithReads } from "@/lib/export/boundaryValidation";
import type { LookupFixtureDataSnapshot } from "@/lib/lookup/types";
import { resolveMediaManifest } from "@/lib/media/manifest";
import { storedDocument } from "@/proof/corpus/documents";
import {
	type AdoptedMediaFile,
	adoptedIdentityRows,
	assignMediaPaths,
} from "../../adoption";
import { attachmentUrlTarget } from "../../attachmentTarget";
import { adoptionExportBoundary } from "../adoptionBoundary";
import {
	lookupContextOf,
	NOVA_DOMAIN,
	NOVA_ORIGIN,
	readBackInput,
	servedExport,
} from "./novaReading";

vi.mock("@/lib/db/mediaAssets", () => ({ loadAssetsByIds: vi.fn() }));

const PICTURES = [
	testMediaAssetId("boundary-a"),
	testMediaAssetId("boundary-b"),
];

/**
 * The corpus's `lookup-app` (`proof/corpus/producers.ts`), made as the corpus
 * makes it from its one fixture rather than by building the whole corpus to
 * take one document, with a picture on each of its first two questions.
 */
function tableAndPictures(): {
	readonly doc: BlueprintDoc;
	readonly lookup: LookupFixtureDataSnapshot;
} {
	const fixture = lookupAppFixture();
	const lookup: LookupFixtureDataSnapshot = {
		projectId: fixture.context.projectId,
		projectRevision: fixture.context.projectRevision,
		definitions: fixture.context.definitions,
		rowsByTable: new Map([[fixture.table.id, fixture.rows]]),
	};
	const document = {
		id: "lookup-app",
		source: { kind: "producer", family: "lookup", scenario: "lookup-app" },
		doc: storedDocument(fixture.doc),
		lookup,
	} as const;
	const doc = hydrated(document);
	const questions = Object.values(doc.fields).filter(
		(field) => field.kind !== "hidden" && !isContainer(field),
	);
	const pictured = editDoc(doc, (draft) => {
		for (const [index, assetId] of PICTURES.entries()) {
			const question = questions[index];
			if (question === undefined)
				throw new Error("The app holds two questions.");
			(draft.fields[question.uuid] as { label_media?: unknown }).label_media = {
				image: assetId,
			};
		}
	});
	return { doc: pictured, lookup };
}

describe("adoptionExportBoundary", () => {
	it.each([
		["two names for one picture", ["b", "b", "c"], ["commcare/b.png"]],
		[
			"different pictures",
			["a", "b", "c"],
			["commcare/b.png", "commcare/c.png"],
		],
		[
			"one picture shared with the logo",
			["a", "b", "a"],
			["commcare/a.png", "commcare/c.png"],
		],
	] as const)(
		"projects the first physical upload when the incoming app has %s",
		(_, hashes, expected) => {
			const source = tableAndPictures();
			const logo = testMediaAssetId("logo-file");
			const doc = editDoc(source.doc, (draft) => {
				draft.logo = logo;
			});
			const files = [...PICTURES, logo].map((assetId, i) => ({
				assetId,
				hqPath: `jr://file/commcare/${["b", "c", "a"][i]}.png`,
				extension: ".png",
				contentHash: hashes[i].repeat(64),
			}));
			const target = { origin: NOVA_ORIGIN, domain: NOVA_DOMAIN };
			const boundary = adoptionExportBoundary(
				doc,
				source.lookup.definitions,
				files,
				target,
			);
			const uploaded = bulkUploadAssets(doc, boundary.assets);
			expect(uploaded.has(logo)).toBe(false);
			expect(
				[
					...new Set([...uploaded.values()].map((asset) => asset.wirePath)),
				].sort(),
			).toEqual(expected);
		},
	);

	it("keeps the case-folded path winner and content path across Project asset remapping", () => {
		const { doc, lookup } = tableAndPictures();
		const questions = Object.values(doc.fields).filter(
			(field) => field.kind !== "hidden" && !isContainer(field),
		);
		const lower = "jr://file/commcare/image/name.png";
		const upper = "jr://file/commcare/image/Name.png";
		const canonical = jrFileRef(wirePathFor("a".repeat(64), ".png"));
		const project = [
			testMediaAssetId("boundary-b"),
			testMediaAssetId("boundary-a"),
		];
		function projection(ids: readonly MediaAssetId[]) {
			const files = ids.map((assetId, index) => ({
				assetId,
				extension: ".png",
				contentHash: (index === 0 ? "a" : "b").repeat(64),
				hqPath: index === 0 ? upper : lower,
			}));
			const placed = editDoc(doc, (draft) => {
				draft.appSettings.retainedMediaPlacements = files.map(
					({ hqPath, assetId }, index) => {
						const field = draft.fields[questions[index].uuid];
						if (!field || !("label_media" in field))
							throw new Error("A picture needs a question.");
						field.label_media = { image: assetId };
						return {
							asset: assetId,
							sourcePath: hqPath,
							site: {
								kind: "question",
								owner: field.uuid,
								role: "image",
								slot: "label",
								language: "en",
							},
						};
					},
				);
				draft.logo = ids[0];
				draft.appSettings.retainedMediaPlacements.push({
					site: { kind: "logo" },
					asset: ids[0],
					sourcePath: canonical,
				});
			});
			const { assets } = adoptionExportBoundary(
				placed,
				lookup.definitions,
				files,
				{ origin: NOVA_ORIGIN, domain: NOVA_DOMAIN },
			);
			return new Map(
				[...assets.values()].flatMap((asset) =>
					asset.retainedSourcePath
						? [[asset.retainedSourcePath, jrFileRef(asset.wirePath)] as const]
						: [],
				),
			);
		}
		const incoming = projection(PICTURES);
		expect(projection(project)).toEqual(incoming);
		expect(incoming.get(upper)).toBe(upper);
		expect(incoming.get(lower)).toMatch(
			/^jr:\/\/file\/commcare\/b{64}-[-a-f0-9]+\.png$/,
		);
		expect(incoming.get(canonical)).toBe(canonical);
	});

	it("prints the body the first publish to the adopted deployment prints", async () => {
		const { doc, lookup } = tableAndPictures();
		const served = servedExport(doc, { lookup });
		const input = {
			...(await readBackInput(doc, served, { lookup })),
			resolver: mintingResolver(doc.appId),
		};
		const reading = readHqApp(input);
		if (reading.kind !== "read")
			throw new Error(
				`The app read to an account: ${reading.findings.map((one) => one.code).join(", ")}`,
			);
		const { draft } = reading;
		const declaration = draft.declaration;
		if (declaration.kind !== "choices") throw new Error("No declaration runs.");
		const choice = declaration.choices[declaration.proposed];
		if (choice === undefined) throw new Error("No proposed declaration.");
		const born = mutationCommitVerdict(
			draft.doc,
			choice.mutations,
			lookupContextOf(lookup),
		);
		if (!born.ok) throw new Error("The birth's document is refused.");
		const birth = born.nextDoc;

		// The two files, as the reading resolved their paths.
		const files: AdoptedMediaFile[] = draft.facts.mediaReferences.map(
			(reference) => {
				const asset = served.manifest.get(reference.assetId as MediaAssetId);
				if (asset === undefined) throw new Error("A reference names no file.");
				return {
					hqPath: reference.path,
					assetId: reference.assetId as MediaAssetId,
					contentHash: asset.contentHash,
					extension: asset.extension,
				};
			},
		);
		expect(new Set(files.map((file) => file.assetId)).size).toBe(2);
		const target = { origin: NOVA_ORIGIN, domain: NOVA_DOMAIN };
		const adopted = adoptionExportBoundary(
			birth,
			lookup.definitions,
			files,
			target,
		);

		// What a publish to the deployment prepares once the app is born: its
		// held paths are the rows the birth records, and the media manifest is
		// the production one over the Project's rows of the two files.
		const rows: MediaAssetRecord[] = files.map((file) => ({
			id: file.assetId,
			project_id: lookup.projectId,
			owner: "user-1",
			contentHash: file.contentHash,
			mimeType: "image/png",
			extension: file.extension,
			sizeBytes: 100,
			mediaFormat: "png",
			kind: "image",
			gcsObjectKey: `projects/${lookup.projectId}/${file.assetId}`,
			originalFilename: "picture.png",
			status: "ready",
			created_at: new Date(0),
		})) as MediaAssetRecord[];
		vi.mocked(loadAssetsByIds).mockResolvedValue(rows);
		const heldMediaPaths = new Map(
			assignMediaPaths(files).rows.map((row) => [row.assetId, row.wirePath]),
		);
		const prepared = await prepareExportBoundaryWithReads(
			{
				mode: "hq-upload",
				access: {
					projectId: lookup.projectId,
					role: "owner",
					actorUserId: "user-1",
				},
				doc: birth,
				compiledAtSeq: 1,
				attachmentTarget: attachmentUrlTarget({
					server: "india",
					domain: NOVA_DOMAIN,
				}),
				heldMediaPaths,
			},
			{
				lookupFixtureData: async () => lookup,
				mediaRows: async () => rows,
				mediaManifest: (manifestDoc, projectId, heldPaths) =>
					resolveMediaManifest(manifestDoc, projectId, {
						withBytes: false,
						...(heldPaths !== undefined && { heldPaths }),
					}),
			},
		);
		if (!prepared.ok)
			throw new Error(
				`The publish is refused: ${prepared.violations.map((one) => one.code).join(", ")}`,
			);

		const aligned = adoptedIdentityRows(draft.identities, input.modules);
		if (!aligned.ok) throw new Error(`No real id at ${aligned.at}.`);
		const identity = targetWireIdentity(aligned.rows);
		const first = JSON.stringify(
			expandDoc(birth, {
				identity,
				assets: prepared.prepared.assets,
				attachmentTarget: prepared.prepared.attachmentTarget,
				...(prepared.prepared.lookupNaming !== undefined && {
					lookupNaming: prepared.prepared.lookupNaming,
				}),
			}),
		);
		expect(adopted.doc).toBe(birth);
		expect(adopted.lookupNaming).toBeDefined();
		expect(JSON.stringify(expandDoc(birth, { identity, ...adopted }))).toBe(
			first,
		);
		// The body names each file at the path the deployment keeps for it.
		for (const path of heldMediaPaths.values())
			expect(first).toContain(`jr://file/${path}`);
		expect(PICTURES.every((id) => heldMediaPaths.has(id))).toBe(true);
	});
});
