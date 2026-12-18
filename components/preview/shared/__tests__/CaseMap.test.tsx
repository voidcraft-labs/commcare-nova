// @vitest-environment happy-dom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { orderedColumns } from "@/lib/domain";
import { projectProseTemplate } from "@/lib/domain/prose";
import { mapTileFixture } from "@/lib/preview/__tests__/caseMapTileFixture";
import { CaseMap } from "../CaseMap";

vi.mock(
	"@/components/builder/localization/BuilderLocalizationProvider",
	() => ({
		useBuilderLanguage: () => ({ language: "en" }),
	}),
);

// Expose the Maps marker click without contacting Google. CaseMap chooses
// the marker's row and owns the separate action that opens the case.
vi.mock("../../form/fields/geopoint/googleMaps", () => {
	class TestMap {
		constructor(readonly host: HTMLElement) {}
	}
	class Marker {
		readonly pin = document.createElement("button");
		constructor({ map, title }: { map: TestMap; title: string }) {
			this.pin.textContent = title;
			map.host.append(this.pin);
		}
		addListener(event: string, listener: () => void) {
			this.pin.addEventListener(event, listener);
			return { remove: () => this.pin.removeEventListener(event, listener) };
		}
	}
	return {
		googleMapsConfigured: () => true,
		googleMapsMapId: () => "test",
		loadMaps: async () => ({ Map: TestMap }),
		loadMarker: async () => ({ AdvancedMarkerElement: Marker }),
	};
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("opens a map case only from settled results", async () => {
	vi.stubGlobal("google", {
		maps: {
			LatLngBounds: class {
				extend() {}
				isEmpty() {
					return true;
				}
			},
		},
	});
	const { doc, row, config } = mapTileFixture("web-apps", "ordinary");
	const columns = orderedColumns(config, "list");
	const open = vi.fn();
	const view = (rows: (typeof row)[], busy: boolean) => (
		<CaseMap
			busy={busy}
			listOrderedColumns={columns}
			orderPlan={undefined}
			platform="web-apps"
			confirmed
			rows={rows}
			context={{
				calculatedTemporalTypes: new Map(),
				caseProperties: [],
				projectProse: (template) => projectProseTemplate(template, doc).text,
				today: new Date("2026-05-06T12:00:00Z"),
			}}
			onOpenCase={open}
		/>
	);
	const page = [row];
	const { rerender } = render(view(page, false));
	fireEvent.click(screen.getByRole("button", { name: "Show map" }));
	fireEvent.click(await screen.findByRole("button", { name: "Hilltop" }));

	rerender(view(page, true));
	const stale = screen.getByRole<HTMLButtonElement>("button", {
		name: "View details for Hilltop",
	});
	expect(stale.disabled).toBe(true);
	await act(async () => stale.click());
	expect(open).not.toHaveBeenCalled();

	const fresh = { ...row, case_name: "Hilltop East" };
	rerender(view([fresh], false));
	await screen.findByRole("button", { name: "Hilltop East" });
	const active = screen.getByRole<HTMLButtonElement>("button", {
		name: "View details for Hilltop East",
	});
	expect(active.disabled).toBe(false);
	fireEvent.click(active);
	expect(open).toHaveBeenCalledWith(fresh, active);

	rerender(
		view([{ ...row, case_id: "clinic-2", case_name: "Riverside" }], false),
	);
	await screen.findByRole("button", { name: "Riverside" });
	expect(screen.queryByRole("button", { name: /View details/ })).toBeNull();
});
