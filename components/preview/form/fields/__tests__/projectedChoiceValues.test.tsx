// @vitest-environment happy-dom
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { BuilderLocalizationProvider } from "@/components/builder/localization/BuilderLocalizationProvider";
import { buildDoc } from "@/lib/__tests__/docHelpers";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import { NEW_APP_SETTINGS, type Platform } from "@/lib/domain";
import { runtimeMessage } from "@/lib/preview/runtimeMessages";
import { useSetPreviewing } from "@/lib/session/hooks";
import { BuilderSessionProvider } from "@/lib/session/provider";
import { SelectMultiField } from "../SelectMultiField";
import { SelectOneField } from "../SelectOneField";

afterEach(cleanup);
const choices = [
	{ key: "case-a", label: "Clinic", value: "A" },
	{ key: "case-b", label: "Outreach", value: "A" },
	{ key: "case-c", label: "Other", value: "row-1" },
];
function show(
	platform: Platform,
	multiple: boolean,
	rows = choices,
	dropdown = false,
) {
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
								...(dropdown && { choiceLayout: { kind: "dropdown" } }),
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
		refused,
	}: {
		visit: number;
		excludeClinic: boolean;
		refused?: string;
	}) {
		const [value, setValue] = useState("");
		const setPreviewing = useSetPreviewing();
		useEffect(() => setPreviewing(true), [setPreviewing]);
		const field = Object.values(doc.fields)[0];
		const isRefused = refused !== undefined;
		const props = {
			key: visit,
			state: {
				path: "/data/service",
				value: refused ?? value,
				choices: excludeClinic ? rows.slice(1) : rows,
				visible: true,
				valid: !isRefused,
				required: false,
				touched: isRefused,
				...(isRefused && {
					webChoiceRefused: true as const,
					errorMessage: runtimeMessage("eng", "selectionUnavailable"),
				}),
			},
			onChange: async (
				...args: [next: string, positions?: readonly number[]]
			) => {
				written(...args);
				setValue(args[0]);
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
	const surface = (visit: number, excludeClinic: boolean, refused?: string) => (
		<BuilderSessionProvider>
			<BlueprintDocProvider initialDoc={doc} appId="visits">
				<BuilderLocalizationProvider>
					<Visit
						visit={visit}
						excludeClinic={excludeClinic}
						refused={refused}
					/>
				</BuilderLocalizationProvider>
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
		setRefused: (value?: string) => rerender(surface(0, false, value)),
		setRows: (excludeClinic: boolean) => rerender(surface(0, excludeClinic)),
		reopen: () => rerender(surface(1, false)),
		pick: async (name: string) => {
			await act(async () => {
				fireEvent.click(control(name));
			});
		},
	};
}

it.each([
	{ multiple: false, dropdown: false, refused: "A" },
	{ multiple: true, dropdown: false, refused: "" },
	{ multiple: true, dropdown: true, refused: "" },
])(
	"sends an explicit clear for a refused Web Apps choice (multiple $multiple, dropdown $dropdown)",
	async ({ multiple, dropdown, refused }) => {
		const widget = show(
			"web-apps",
			multiple,
			multiple ? [] : [choices[0]],
			dropdown,
		);
		const clear = () =>
			screen.queryByRole("button", { name: "Clear selection" });
		expect(clear()).toBeNull();
		widget.setRefused(refused);
		if (!multiple) expect(widget.control("Clinic").checked).toBe(true);
		expect(widget.written).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
		});
		expect(widget.written.mock.calls).toEqual([[""]]);
		// Only the engine's new verdict can remove the recovery action.
		expect(clear()).not.toBeNull();
		widget.setRefused(undefined);
		expect(clear()).toBeNull();
	},
);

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

it.each([
	{ platform: "web-apps", multiple: false, value: "first" },
	{ platform: "web-apps", multiple: true, value: "first" },
	{ platform: "android", multiple: false, value: "second" },
	{ platform: "android", multiple: true, value: "second" },
] as const)(
	"saves the platform's code for the second matching label ($platform, multiple $multiple)",
	async ({ platform, multiple, value }) => {
		const widget = show(platform, multiple, [
			{ key: "clinic-a", label: "Riverside", value: "first" },
			{ key: "clinic-b", label: "Riverside", value: "second" },
			{ key: "clinic-c", label: "Riverside Annex", value: "third" },
		]);
		await act(async () => {
			fireEvent.click(
				screen.getAllByRole(multiple ? "checkbox" : "radio", {
					name: "Riverside",
				})[1],
			);
		});
		if (platform === "web-apps")
			expect(widget.written).toHaveBeenLastCalledWith(value, [0]);
		else expect(widget.written).toHaveBeenLastCalledWith(value);
		if (platform === "web-apps" && multiple) {
			const both = screen.getAllByRole<HTMLInputElement>("checkbox", {
				name: "Riverside",
			});
			expect(both.map(({ checked }) => checked)).toEqual([true, true]);
			await act(async () => {
				fireEvent.click(both[1]);
			});
			expect(widget.written).toHaveBeenLastCalledWith("");
			await widget.pick("Riverside Annex");
			await act(async () => {
				fireEvent.click(both[1]);
			});
			expect(widget.written).toHaveBeenLastCalledWith("third first", [2, 0]);
			await widget.pick("Riverside Annex");
		}
		widget.setRows(true);
		await widget.pick("Riverside Annex");
		if (platform === "web-apps")
			expect(widget.written).toHaveBeenLastCalledWith("third", [1]);
		else
			expect(widget.written).toHaveBeenLastCalledWith(
				multiple ? "second third" : "third",
			);
	},
);

it("keeps distinct rows with the same label in a Web Apps single-choice dropdown", async () => {
	const widget = show(
		"web-apps",
		false,
		[
			{ key: "clinic-a", label: "Riverside", value: "first" },
			{ key: "clinic-b", label: "Riverside", value: "second" },
		],
		true,
	);
	await act(async () => {
		fireEvent.change(screen.getByRole("combobox"), {
			target: { value: "second" },
		});
	});
	expect(widget.written).toHaveBeenLastCalledWith("second", [1]);
});

it("sends both selected rows in a Web Apps multiple-choice dropdown with matching labels", async () => {
	const widget = show(
		"web-apps",
		true,
		[
			{ key: "clinic-a", label: "Riverside", value: "first" },
			{ key: "clinic-b", label: "Riverside", value: "second" },
		],
		true,
	);
	const dropdown = screen.getByRole<HTMLSelectElement>("listbox");
	await act(async () => {
		for (const option of dropdown.options) option.selected = true;
		fireEvent.change(dropdown);
	});
	expect(widget.written).toHaveBeenLastCalledWith("first first", [0, 0]);
});
it.each([true, false])(
	"refreshes a Web Apps choice from the first matching row (checkbox %s)",
	async (multiple) => {
		const widget = show("web-apps", multiple);
		await widget.pick("Outreach");
		expect(widget.written).toHaveBeenLastCalledWith("A", [1]);
		expect(widget.control("Clinic").checked).toBe(true);
		expect(widget.control("Outreach").checked).toBe(false);
		await widget.pick("Other");
		expect(widget.written).toHaveBeenLastCalledWith(
			multiple ? "A row-1" : "row-1",
			multiple ? [0, 2] : [2],
		);
	},
);
