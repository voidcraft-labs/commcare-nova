/**
 * One file CommCare HQ holds under two paths, read as the one asset it is.
 *
 * Contract: where the media index answers one asset for two paths (HQ keeps
 * one media document per file content, so the same picture uploaded as two
 * menus' icons is two `multimedia_map` entries over one file), every slot
 * that names either path holds that asset, and the projection the reader compares with
 * prints the asset at the first of its paths in code-unit order, so the
 * reading is clean (`xform/__tests__/media.test.ts` holds a language map whose
 * languages name the two paths). The first publish keeps that path (`media-paths-joined`).
 * The plausible failure: the projection printing the asset at the first path
 * the reading met, so the second menu's icon or the second form's label
 * reads `unrecognized`, and a correct app is refused.
 */

import { describe, expect, it } from "vitest";
import { testMediaAssetId } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { adoptionExportBoundary } from "@/lib/deployment/reading/adoptionBoundary";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { proseText } from "@/lib/domain";
import { builtinIconRef } from "@/lib/domain/builtinIcons";
import { mediaManifest } from "../../__tests__/mediaWireFixtures";
import { expandDoc } from "../../expander";
import { type AssetManifest, jrFileRef } from "../../multimedia/assetWirePath";
import { hqFileReferences } from "../../multimedia/hqFileReferences";
import { DERIVED_WIRE_IDENTITY } from "../../wireIdentity";
import { matchingResolver } from "../identity";
import { externalIdentityMap } from "../identityMap";
import { readHqApp } from "../index";
import type { ReaderMediaResolution, ReadOutcome } from "../types";
import { exportedBody, inputFor } from "./novaExport";

const JR_FILE = "jr://file/";
const ICON = testMediaAssetId("wire-icon");
const LABEL = testMediaAssetId("wire-label");

/** Two menus of one form each, both menus showing one icon and both forms' questions one
 *  picture. */
function twoMenus() {
	const doc = buildDoc({
		appId: "app-1",
		modules: ["Patients", "Visits"].map((name) => ({
			name,
			forms: [
				{
					name: `${name} intake`,
					type: "survey" as const,
					fields: [
						f({
							kind: "text",
							id: "notes",
							label: proseText("Notes"),
							label_media: { image: LABEL },
						}),
					],
				},
			],
		})),
	});
	return editDoc(doc, (doc) => {
		for (const uuid of doc.moduleOrder) {
			const module = doc.modules[uuid];
			if (module !== undefined) module.icon = ICON;
		}
	});
}

/** The path the export writes for an asset. */
function exported(assets: AssetManifest, assetId: string): string {
	const asset = assets.get(assetId as never);
	if (asset === undefined) throw new Error("The manifest holds every asset.");
	return `${JR_FILE}${asset.wirePath}`;
}

async function read(
	edit: (
		body: Record<string, unknown>,
		paths: { icon: string; label: string },
	) => Record<string, string>,
): Promise<ReadOutcome> {
	const doc = twoMenus();
	const assets = mediaManifest();
	const body = exportedBody(doc, { expand: { assets } });
	const paths = {
		icon: exported(assets, ICON),
		label: exported(assets, LABEL),
	};
	/* Every path the edit added names the file of the path it stands beside. */
	const aliases = edit(body, paths);
	const assetOf = new Map<string, string>([
		[paths.icon, ICON],
		[paths.label, LABEL],
		...Object.entries(aliases).map(
			([alias, path]) =>
				[alias, path === paths.icon ? ICON : LABEL] as [string, string],
		),
	]);
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			recordDialect: recordDialectRoundTrip,
			media: {
				resolve: (path): ReaderMediaResolution => {
					const assetId = assetOf.get(path);
					return assetId === undefined
						? { kind: "no-entry" }
						: { kind: "asset", assetId, mediaKind: "image" };
				},
			},
		}),
	);
}

function clean(outcome: ReadOutcome) {
	expect(outcome.defects).toEqual([]);
	if (outcome.kind !== "read")
		throw new Error(
			`The export read to an account: ${outcome.findings.map((one) => `${one.code} at ${one.place.kind} (${one.detail.name ?? ""})`).join(", ")}`,
		);
	return outcome.draft;
}

function modules(body: Record<string, unknown>): Record<string, unknown>[] {
	return body.modules as Record<string, unknown>[];
}

describe("one file under two paths", () => {
	it("keeps a Nova built-in menu icon while bringing in a later HQ menu label", async () => {
		const builtIn = builtinIconRef("household");
		const original = editDoc(twoMenus(), (doc) => {
			doc.modules[doc.moduleOrder[0]].icon = builtIn;
		});
		const first = original.modules[original.moduleOrder[0]];
		const assets = new Map(mediaManifest());
		const icon = assets.get(ICON);
		if (!icon) throw new Error("The fixture has no module image.");
		assets.set(builtIn, {
			...icon,
			assetId: builtIn,
			wirePath: "commcare/builtin.png",
		});
		const body = exportedBody(original, { expand: { assets } });
		modules(body)[0].name = { en: "HQ name" };
		const resolved = new Map(
			[...assets.entries()].map(([assetId, media]) => [
				`${JR_FILE}${media.wirePath}`,
				{ kind: "asset", assetId, mediaKind: media.kind } as const,
			]),
		);
		const result = clean(
			await readHqApp(
				await inputFor(body, {
					resolver: matchingResolver(
						original.appId,
						externalIdentityMap(original, DERIVED_WIRE_IDENTITY),
					),
					recordDialect: recordDialectRoundTrip,
					media: {
						resolve: (path) => resolved.get(path) ?? { kind: "no-entry" },
					},
				}),
			),
		);
		expect(result.doc.modules[first.uuid]).toMatchObject({
			name: "HQ name",
			icon: builtIn,
		});
		expect(result.doc.appSettings.retainedMediaPlacements).toBeUndefined();
	});

	it.each(["ordinary", "translated"] as const)(
		"brings in a form's published built-in icon when HQ reuses it as an %s menu image",
		async (placement) => {
			const menus = twoMenus();
			const [first] = menus.moduleOrder;
			const formUuid = menus.formOrder[first][0];
			const builtIn = builtinIconRef("register");
			const original = editDoc(menus, (doc) => {
				doc.forms[formUuid].icon = builtIn;
			});
			const assets = new Map(mediaManifest());
			const icon = assets.get(ICON);
			if (!icon) throw new Error("The fixture has no module image.");
			assets.set(ICON, { ...icon, wirePath: "commcare/menu-image.png" });
			assets.set(builtIn, {
				...icon,
				assetId: builtIn,
				wirePath: "commcare/builtin.png",
			});
			const path = exported(assets, builtIn);
			const body = exportedBody(original, { expand: { assets } });
			if (placement === "ordinary") modules(body)[0].media_image = { en: path };
			else body.translations = { en: { "modules.m0.icon": path } };
			const resolved = new Map(
				[...assets.entries()].map(([assetId, media]) => [
					`${JR_FILE}${media.wirePath}`,
					{ kind: "asset", assetId, mediaKind: media.kind } as const,
				]),
			);
			const result = clean(
				await readHqApp(
					await inputFor(body, {
						resolver: matchingResolver(
							original.appId,
							externalIdentityMap(original, DERIVED_WIRE_IDENTITY),
						),
						recordDialect: recordDialectRoundTrip,
						media: {
							resolve: (address) =>
								resolved.get(address) ?? { kind: "no-entry" },
						},
					}),
				),
			);
			const mutations = diffDocsToMutations(original, result.doc);
			const adopted = mutationCommitVerdict(
				original,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!adopted.ok) throw new Error(JSON.stringify(adopted.findings));
			const menu = adopted.nextDoc.modules[first];
			const emitted = expandDoc(adopted.nextDoc, { assets });
			if (placement === "ordinary") {
				expect(menu.icon).toBe(builtIn);
				expect(emitted.modules[0].media_image.en).toBe(path);
			} else {
				expect(menu).toMatchObject({
					icon: ICON,
					mediaByLanguage: { eng: { iconOverride: builtIn } },
				});
				expect(emitted.translations?.en["modules.m0.icon"]).toBe(path);
			}
		},
	);

	it("reads the second menu's icon at another path as the same asset, at a path that sorts before or after", async () => {
		for (const alias of [
			"jr://file/commcare/image/module1_en.png",
			"jr://file/aaa/module1_en.png",
		]) {
			const draft = clean(
				await read((body, paths) => {
					const second = modules(body)[1];
					if (second !== undefined) second.media_image = { en: alias };
					return { [alias]: paths.icon };
				}),
			);
			expect(
				draft.doc.moduleOrder.map((uuid) => draft.doc.modules[uuid]?.icon),
			).toEqual([ICON, ICON]);
			expect(
				draft.facts.mediaReferences
					.filter((reference) => reference.assetId === ICON)
					.map((reference) => reference.path)
					.sort(),
			).toEqual([alias, exported(mediaManifest(), ICON)].sort());
		}
	});

	it("keeps exact paths when another language carries a generated menu image", async () => {
		const alias = "jr://file/commcare/image/french.png";
		const draft = clean(
			await read((body, { icon }) => {
				const first = modules(body)[0];
				const [form] = first.forms as Record<string, unknown>[];
				form.media_image = { fr: alias };
				body.langs = ["en", "fr"];
				body.build_profiles = {
					english: { name: "English", langs: ["en"], doc_type: "BuildProfile" },
					both: {
						name: "English and French",
						langs: ["en", "fr"],
						doc_type: "BuildProfile",
					},
				};
				body.translations = { en: { "modules.m0.icon": alias } };
				return { [alias]: icon };
			}),
		);
		const paths = draft.doc.appSettings.retainedMediaPlacements?.map(
			({ sourcePath }) => sourcePath,
		);
		expect(new Set(paths)).toEqual(
			new Set([alias, exported(mediaManifest(), ICON)]),
		);
		const manifest = mediaManifest();
		const files = draft.facts.mediaReferences.flatMap(({ assetId, path }) => {
			const asset = manifest.get(assetId as never);
			return asset
				? [
						{
							hqPath: path,
							assetId: assetId as typeof ICON,
							contentHash: asset.contentHash,
							extension: asset.extension,
						},
					]
				: [];
		});
		const adopted = adoptionExportBoundary(draft.doc, [], files, {
			origin: "https://commcarehq.example",
			domain: "proof",
		});
		const published = expandDoc(adopted.doc, adopted);
		expect([...hqFileReferences(published)]).toEqual(
			expect.arrayContaining(
				[alias, exported(manifest, ICON)].map((path) =>
					path.slice(JR_FILE.length),
				),
			),
		);
	});

	it("keeps a published navigation image when a form reuses it as a question image", async () => {
		const builtIn = builtinIconRef("register");
		const original = editDoc(twoMenus(), (doc) => {
			const [first] = doc.moduleOrder;
			doc.forms[doc.formOrder[first][0]].icon = builtIn;
		});
		const assets = new Map(mediaManifest());
		const picture = assets.get(ICON);
		if (!picture) throw new Error("The fixture has no image.");
		assets.set(builtIn, {
			...picture,
			assetId: builtIn,
			wirePath: "commcare/image/published-icon.png",
		});
		const path = exported(assets, builtIn);
		const body = exportedBody(original, { expand: { assets } });
		const attachments = body._attachments as Record<string, string>;
		for (const [name, source] of Object.entries(attachments))
			attachments[name] = source.replaceAll(exported(assets, LABEL), path);
		const resolved = new Map(
			[...assets].map(([assetId, media]) => [
				jrFileRef(media.wirePath),
				{ kind: "asset", assetId, mediaKind: media.kind } as const,
			]),
		);
		const outcome = await readHqApp(
			await inputFor(body, {
				resolver: matchingResolver(
					original.appId,
					externalIdentityMap(original, DERIVED_WIRE_IDENTITY),
				),
				recordDialect: recordDialectRoundTrip,
				media: {
					resolve: (address) => resolved.get(address) ?? { kind: "no-entry" },
				},
			}),
		);
		const read = clean(outcome);
		const commit = mutationCommitVerdict(
			original,
			diffDocsToMutations(original, read.doc),
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!commit.ok) throw new Error(JSON.stringify(commit.findings));
		const published = expandDoc(commit.nextDoc, { assets });
		expect(Object.values(published._attachments)).toHaveLength(2);
		for (const source of Object.values(published._attachments))
			expect(source).toContain(`<value form="image">${path}</value>`);
	});

	it("reads the second form's label picture at another path as the same asset", async () => {
		const alias = "jr://file/commcare/image/data/notes.png";
		const draft = clean(
			await read((body, paths) => {
				const attachments = body._attachments as Record<string, string>;
				const [, second] = Object.keys(attachments).sort();
				if (second === undefined) throw new Error("The app has two forms.");
				attachments[second] = (attachments[second] as string).replaceAll(
					paths.label,
					alias,
				);
				return { [alias]: paths.label };
			}),
		);
		const labels = Object.values(draft.doc.fields).map(
			(field) => (field as { label_media?: unknown }).label_media,
		);
		expect(labels).toEqual([{ image: LABEL }, { image: LABEL }]);
	});
});
