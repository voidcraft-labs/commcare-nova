import { expect, it } from "vitest";
import {
	EARLIER_MANUAL_LOOKUP_MANIFEST,
	readManualLookupManifest,
} from "../manualLookupManifest";

const file = {
	version: 2,
	appId: "visits-app",
	documentRevision: 4,
	dataRevision: "12",
	digest: "a".repeat(64),
};

it("reads the install file this Nova writes", () => {
	expect(readManualLookupManifest(file)).toEqual({
		kind: "read",
		manifest: file,
	});
});

it("tells an install file an earlier Nova wrote to download the app file again, and installs nothing from it", () => {
	expect(readManualLookupManifest({ ...file, version: 1 })).toEqual({
		kind: "earlier",
	});
	expect(EARLIER_MANUAL_LOOKUP_MANIFEST).toContain(
		"download the app file again in Publish",
	);
});

it("reads any other file as no install file", () => {
	for (const value of [
		null,
		"lookup-install.json",
		{ ...file, version: 3 },
		{ ...file, digest: "not a digest" },
		{ ...file, extra: true },
	])
		expect(readManualLookupManifest(value)).toEqual({ kind: "unreadable" });
});
