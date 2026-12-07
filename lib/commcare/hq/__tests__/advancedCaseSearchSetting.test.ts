import { describe, expect, it } from "vitest";
import {
	sourceSettingsWouldDropAdditionalCaseTypes,
	sourceUsesAdvancedCaseSearchSetting,
} from "../advancedCaseSearchSetting";

const household = { doc_type: "Module", case_type: "household" };
const retained = {
	case_type: "",
	search_config: { additional_case_types: ["household", "retired"] },
};

describe("the HQ additional case types setting", () => {
	it("keeps a survey's hidden settings without inferring an app-wide flag", () => {
		const source = {
			modules: [{ ...retained, doc_type: "Module" }, household],
		};
		expect(sourceSettingsWouldDropAdditionalCaseTypes(source)).toBe(false);
		expect(sourceUsesAdvancedCaseSearchSetting(source)).toBe(false);
	});

	it("checks an Advanced menu with the same saved type and settings", () => {
		const source = {
			modules: [{ ...retained, doc_type: "AdvancedModule" }, household],
		};
		expect(sourceSettingsWouldDropAdditionalCaseTypes(source)).toBe(true);
		expect(sourceUsesAdvancedCaseSearchSetting(source)).toBe(true);
	});

	it("still checks genuine Search consumers beside the hidden survey settings", () => {
		const source = {
			modules: [
				{ ...retained, doc_type: "Module" },
				household,
				{
					doc_type: "Module",
					case_type: "patient",
					search_config: {
						additional_case_types: ["household"],
						properties: [{ name: "case_name" }],
					},
				},
			],
		};
		expect(sourceSettingsWouldDropAdditionalCaseTypes(source)).toBe(false);
		expect(sourceUsesAdvancedCaseSearchSetting(source)).toBe(true);
	});
});
