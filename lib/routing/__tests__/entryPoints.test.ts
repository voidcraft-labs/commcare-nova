import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	isValidLocation,
	parsePathToLocation,
	recoverLocation,
	serializePath,
} from "../location";
import type { Location } from "../types";

const entry = testUuid("entry");
const location: Location = {
	kind: "app-setup",
	section: "deep-links",
	entryPointUuid: entry,
};

describe("deep link authoring routes", () => {
	it.each(["module", "case-list", "form"])(
		"retains a %s entry identity through rename, then recovers its removed owner",
		(carrier) => {
			const built = buildDoc({
				modules: [
					{
						name: "Visits",
						caseType: "visit",
						forms: [
							{
								name: "Visit",
								type: "survey",
								fields: [f({ kind: "text", id: "name" })],
							},
						],
					},
				],
			});
			const moduleUuid = built.moduleOrder[0];
			const formUuid = built.formOrder[moduleUuid][0];
			/** The entry point on its carrier, as `id` names it. */
			const withPoint = (doc: typeof built, id: string) =>
				editDoc(doc, (doc) => {
					const point = { uuid: entry, id };
					if (carrier === "module") doc.modules[moduleUuid].entryPoint = point;
					else if (carrier === "case-list")
						doc.modules[moduleUuid].caseListEntryPoint = point;
					else doc.forms[formUuid].entryPoint = point;
				});
			let doc = withPoint(built, "start");
			expect(serializePath(location)).toEqual(["setup", "deep-links", entry]);
			expect(parsePathToLocation(["setup", "deep-links", entry], doc)).toEqual(
				location,
			);
			expect(isValidLocation(location, doc)).toBe(true);
			doc = withPoint(doc, "renamed");
			expect(recoverLocation(location, doc)).toBe(location);
			expect(serializePath(location)).toEqual(["setup", "deep-links", entry]);
			doc = editDoc(doc, (doc) => {
				if (carrier === "form") delete doc.forms[formUuid];
				else delete doc.modules[moduleUuid];
			});
			expect(isValidLocation(location, doc)).toBe(false);
			expect(recoverLocation(location, doc)).toEqual({
				kind: "app-setup",
				section: "deep-links",
			});
		},
	);
	it("ignores selected identities outside Deep links and degrades malformed selections", () => {
		const doc = buildDoc();
		expect(parsePathToLocation(["setup", "publishing", entry], doc)).toEqual({
			kind: "app-setup",
			section: "publishing",
		});
		expect(parsePathToLocation(["setup", "deep-links", "broken"], doc)).toEqual(
			{ kind: "app-setup", section: "deep-links" },
		);
		expect(parsePathToLocation(["setup", "missing"], doc)).toEqual({
			kind: "app-setup",
			section: "users",
		});
	});
});
