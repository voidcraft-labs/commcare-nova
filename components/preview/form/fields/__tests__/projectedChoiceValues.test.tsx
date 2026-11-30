// @vitest-environment happy-dom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import { NEW_APP_SETTINGS, type Platform } from "@/lib/domain";
import { BuilderSessionProvider } from "@/lib/session/provider";
import { SelectMultiField } from "../SelectMultiField";
import { SelectOneField } from "../SelectOneField";

afterEach(cleanup);
const choices = [
	{ key: "case-a", label: "Clinic", value: "A" },
	{ key: "case-b", label: "Outreach", value: "A" },
	{ key: "case-c", label: "Other", value: "row-1" },
];
function show(platform: Platform, multiple: boolean) {
	const doc = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: platform },
		modules: [
			{
				name: "Visits",
				forms: [
					{
						name: "Visit",
						type: "survey",
						fields: [
							{
								id: "service",
								kind: multiple ? "multi_select" : "single_select",
								label: "Service",
								optionsSource: {
									kind: "query",
									rows: { kind: "cases", source: "casedb", where: [] },
									rowLabel: {
										kind: "term",
										term: { kind: "prop", property: "case_name" },
									},
									rowValue: {
										kind: "term",
										term: { kind: "restored-property", name: "service_code" },
									},
								},
							},
						],
					},
				],
			},
		],
	});
	const written = vi.fn();
	function Visit({
		visit,
		excludeClinic,
	}: {
		visit: number;
		excludeClinic: boolean;
	}) {
		const [value, setValue] = useState("");
		const field = Object.values(doc.fields)[0];
		const props = {
			key: visit,
			state: {
				path: "/data/service",
				value,
				choices: excludeClinic ? choices.slice(1) : choices,
				visible: true,
				valid: true,
				required: false,
				touched: false,
			},
			onChange: async (next: string) => {
				written(next);
				setValue(next);
				return true;
			},
			onBlur: () => {},
		};
		if (field.kind === "multi_select")
			return (
				<SelectMultiField
					key={visit}
					field={field}
					state={props.state}
					onChange={props.onChange}
					onBlur={props.onBlur}
				/>
			);
		if (field.kind === "single_select")
			return (
				<SelectOneField
					key={visit}
					field={field}
					state={props.state}
					onChange={props.onChange}
					onBlur={props.onBlur}
				/>
			);
		throw new Error("Expected a choice question");
	}
	const surface = (visit: number, excludeClinic: boolean) => (
		<BuilderSessionProvider>
			<BlueprintDocProvider initialDoc={doc} appId="visits">
				<Visit visit={visit} excludeClinic={excludeClinic} />
			</BlueprintDocProvider>
		</BuilderSessionProvider>
	);
	const { rerender } = render(surface(0, false));
	const control = (name: string) =>
		screen.getByRole<HTMLInputElement>(multiple ? "checkbox" : "radio", {
			name,
		});
	return {
		written,
		control,
		setRows: (excludeClinic: boolean) => rerender(surface(0, excludeClinic)),
		reopen: () => rerender(surface(1, false)),
		pick: async (name: string) => {
			await act(async () => {
				fireEvent.click(control(name));
			});
		},
	};
}
it("submits individual Android checkboxes, including both rows with the same stored code", async () => {
	const widget = show("android", true);
	await widget.pick("Outreach");
	expect(widget.written).toHaveBeenLastCalledWith("A");
	expect(widget.control("Clinic").checked).toBe(false);
	expect(widget.control("Outreach").checked).toBe(true);
	await widget.pick("Clinic");
	expect(widget.written).toHaveBeenLastCalledWith("A A");
	await widget.pick("Outreach");
	expect(widget.written).toHaveBeenLastCalledWith("A");
	widget.reopen();
	expect(widget.control("Clinic").checked).toBe(true);
	expect(widget.control("Outreach").checked).toBe(true);
	widget.setRows(true);
	await widget.pick("Other");
	expect(widget.written).toHaveBeenLastCalledWith("A row-1");
});
it.each([true, false])(
	"refreshes a Web Apps choice from the first matching row (checkbox %s)",
	async (multiple) => {
		const widget = show("web-apps", multiple);
		await widget.pick("Outreach");
		expect(widget.written).toHaveBeenLastCalledWith("A");
		expect(widget.control("Clinic").checked).toBe(true);
		expect(widget.control("Outreach").checked).toBe(false);
		await widget.pick("Other");
		expect(widget.written).toHaveBeenLastCalledWith(
			multiple ? "A row-1" : "row-1",
		);
	},
);
