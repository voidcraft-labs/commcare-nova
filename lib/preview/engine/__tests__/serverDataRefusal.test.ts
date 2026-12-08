// A server read that refuses data the device lacks returns that refusal for
// its screen to show, and reports nothing. A Search screen's reads cross the
// XPath worker and come back naming the surface they refused on; the server
// action still has to know that error as the worker's data, not a fault.

import { describe, expect, it } from "vitest";
import { PreviewDataRefusal, WORKER_INFORMATION_REFUSAL } from "../dataRefusal";
import { serverPreviewDataRefusalOf } from "../serverDataRefusal";
import { SurfacedDataRefusal } from "../surfacedDataRefusal";

describe("serverPreviewDataRefusalOf", () => {
	it("reads a refusal named with its surface as the refusal it carries", () => {
		const refusal = new PreviewDataRefusal(WORKER_INFORMATION_REFUSAL);
		for (const surface of ["search", "list", "menu", "form"] as const)
			expect(
				serverPreviewDataRefusalOf(new SurfacedDataRefusal(refusal, surface)),
			).toBe(refusal);
	});

	it("leaves every other error a fault", () => {
		expect(serverPreviewDataRefusalOf(new Error("boom"))).toBeUndefined();
	});
});
