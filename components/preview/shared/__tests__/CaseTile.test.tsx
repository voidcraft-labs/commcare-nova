// @vitest-environment happy-dom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import { orderedColumns, type Platform } from "@/lib/domain";
import { projectProseTemplate } from "@/lib/domain/prose";
import { mapTileFixture } from "@/lib/preview/__tests__/caseMapTileFixture";
import { projectTileGrid } from "@/lib/preview/caseTileLayout";
import { tileResultsColumns } from "@/lib/preview/caseTileRendering";
import { previewWorkerCaseListOrderPlan } from "@/lib/preview/engine/caseListOrder";
import { BuilderSessionProvider } from "@/lib/session/provider";
import { CaseTile } from "../CaseTile";

afterEach(cleanup);

function mountTile(
	platform: Platform,
	layout: "named" | "custom",
	surface: "results" | "persistent",
) {
	const { doc, row, config } = mapTileFixture(platform, layout);
	const mod = doc.modules[doc.moduleOrder[0]];
	const columns = tileResultsColumns(
		orderedColumns(config, "list"),
		config.tile,
		previewWorkerCaseListOrderPlan(mod, doc, config),
	);
	return render(
		<BuilderSessionProvider>
			<BlueprintDocProvider initialDoc={doc} appId={row.app_id}>
				<CaseTile
					projection={projectTileGrid(columns.map(({ column }) => column))}
					columns={columns}
					surface={surface}
					row={row}
					caseProperties={[]}
					displayContext={{
						calculatedTemporalTypes: new Map(),
						caseProperties: [],
						projectProse: (template) =>
							projectProseTemplate(template, doc).text,
						today: new Date("2026-05-06T12:00:00Z"),
					}}
				/>
			</BlueprintDocProvider>
		</BuilderSessionProvider>,
	).container;
}

it.each(["web-apps", "android"] as const)(
	"shows a named location and its heading in Results and above forms on %s",
	(platform) => {
		for (const surface of ["results", "persistent"] as const) {
			const tile = mountTile(platform, "named", surface);
			expect(tile.textContent).toContain("Location\u20051.25 2.75");
			expect(tile.textContent).toContain("Due\u2005*");
		}
	},
);

it("keeps a custom tile location hidden on Web Apps and visible on Android", () => {
	const web = mountTile("web-apps", "custom", "results");
	expect(web.textContent).not.toContain("1.25 2.75");
	const android = mountTile("android", "custom", "results");
	expect(android.textContent).toContain("1.25 2.75");
	expect(android.textContent).not.toContain("Location\u2005");
});
