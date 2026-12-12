// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { choiceRow } from "@/lib/__tests__/caseChoiceFixture";
import type { FieldSpec } from "@/lib/__tests__/docHelpers";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { engineFixtureInput } from "@/lib/preview/engine/__tests__/fixtures/engineInput";
import { androidDevice } from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { EngineController } from "@/lib/preview/engine/engineController";
import type { CaseDatabaseSnapshot } from "@/lib/preview/engine/xpathInstances";
import { createInProcessXPathWorkerFactory } from "@/lib/preview/xpath/inProcessWorkerClient";
import { XPathRuntime } from "@/lib/preview/xpath/workerClient";
import { BuilderSessionProvider } from "@/lib/session/provider";
import { type FormPaging, useFormPaging } from "../useFormPaging";

const engineContext = vi.hoisted(() => ({
	controller: undefined as EngineController | undefined,
}));
vi.mock("@/lib/preview/hooks/useEngineController", () => ({
	useEngineController: () => engineContext.controller,
}));

const FORM = testUuid("paging-date-form");

async function withPaging(
	fields: FieldSpec[],
	mode: "screens" | "sections",
	walk: (fixture: {
		controller: EngineController;
		result: { readonly current: FormPaging };
		refuse: ReturnType<typeof vi.fn>;
		revealInvalid: ReturnType<typeof vi.fn>;
	}) => Promise<void>,
	cases?: CaseDatabaseSnapshot,
) {
	const docStore = createBlueprintDocStore();
	docStore.getState().load(
		engineFixtureInput(fields, {
			formUuid: FORM,
			formType: "survey",
		}).doc,
	);
	const controller = new EngineController(
		new XPathRuntime({
			workerFactory: createInProcessXPathWorkerFactory(),
		}),
	);
	engineContext.controller = controller;
	const revealInvalid = vi.fn();
	const refuse = vi.fn();
	let unmount: (() => void) | undefined;
	try {
		controller.setDocStore(docStore);
		controller.setPreviewDevice(androidDevice());
		expect(await controller.activateFormAsync(FORM, undefined, cases)).toBe(
			true,
		);
		const rendered = renderHook(
			() => useFormPaging({ formUuid: FORM, mode, revealInvalid, refuse }),
			{
				wrapper: ({ children }: PropsWithChildren) => (
					<BuilderSessionProvider>{children}</BuilderSessionProvider>
				),
			},
		);
		unmount = rendered.unmount;
		const { result } = rendered;
		await act(async () => {
			await controller.awaitSettled();
		});

		await walk({ controller, result, refuse, revealInvalid });
	} finally {
		unmount?.();
		controller.dispose();
		await controller.awaitSettled();
		engineContext.controller = undefined;
	}
}

it("resolves only the current Android invitation when two repeats precede the first question", async () => {
	const first = testUuid("opening-first");
	const second = testUuid("opening-second");
	const after = testUuid("following-question");
	const count = "count(instance('casedb')/casedb/case[@status = 'open'])";
	const invite = (id: string, uuid: string): FieldSpec => ({
		kind: "repeat",
		uuid,
		id,
		repeat_mode: "user_controlled",
		addFirstLabel: {
			parts: [
				{
					kind: "value",
					expression: count,
				},
			],
		},
		children: [{ kind: "text", id: "note" }],
	});
	await withPaging(
		[
			invite("first", first),
			invite("second", second),
			{
				kind: "text",
				id: "after",
				uuid: after,
				label: { parts: [{ kind: "value", expression: count }] },
			},
		],
		"screens",
		async ({ controller, result }) => {
			await waitFor(() =>
				expect(result.current.prompt?.point.repeatUuid).toBe(first),
			);
			expect(controller.store.getState()[first].resolvedAddFirstLabel).toBe(
				"0",
			);
			expect(
				controller.store.getState()[second].resolvedAddFirstLabel,
			).toBeUndefined();
			await act(async () => {
				await result.current.declineRepeatEntry();
			});
			await waitFor(() =>
				expect(result.current.prompt?.point.repeatUuid).toBe(second),
			);
			expect(controller.store.getState()[second].resolvedAddFirstLabel).toBe(
				"0",
			);
			expect(controller.store.getState()[after].resolvedLabel).toBeUndefined();
			await act(async () => {
				await result.current.declineRepeatEntry();
				await controller.awaitSettled();
			});
			expect(controller.store.getState()[after].resolvedLabel).toBe("0");
		},
		{ rows: [], indices: [] },
	);
});

it("loads the first visible Android question when a repeat before it becomes relevant after opening", async () => {
	const question = testUuid("choose-clinic");
	const relevant = "#form/show = 'yes'";
	await withPaging(
		[
			{
				kind: "repeat",
				id: "visits",
				repeat_mode: "user_controlled",
				relevant,
				children: [{ kind: "text", id: "note" }],
			},
			{
				kind: "single_select",
				id: "clinic",
				uuid: question,
				relevant,
				optionsSource: { kind: "available-cases" },
			},
			{ kind: "text", id: "show" },
		],
		"screens",
		async ({ controller, result }) => {
			expect(result.current.current?.path).toBe("/data/show");
			expect(result.current.prompt).toBeNull();
			expect(controller.store.getState()[question].choices).toBeUndefined();

			await act(async () => {
				await controller.setValueAtAsync("/data/show", "yes");
			});
			await act(async () => {
				await controller.awaitSettled();
			});

			expect(result.current.current?.path).toBe("/data/clinic");
			expect(controller.repeatPromptPoints()[0]).toMatchObject({
				repeatPath: "/data/visits",
				afterScreen: -1,
				visible: true,
			});
			expect(result.current.prompt).toBeNull();
			expect(controller.store.getState()[question].choices).toEqual([
				{ key: "east", value: "east", label: "East clinic" },
			]);
		},
		{ rows: [choiceRow("east", "clinic", "East clinic")], indices: [] },
	);
});

it.each([
	{ dependency: "shown", calculated: "a!" },
	{ dependency: "hidden", calculated: "D" },
	{ dependency: "invalid", calculated: "D" },
] as const)(
	"commits the starting answer only when its dependency is $dependency on the Android screen",
	async ({ dependency, calculated }) => {
		await withPaging(
			[
				{
					kind: "repeat",
					id: "rows",
					repeat_mode: "user_controlled",
					children: [
						{
							kind: dependency === "hidden" ? "hidden" : "text",
							id: "note",
							default_value: "'a'",
							...(dependency === "invalid" && { validate: ". != 'a'" }),
						},
						{
							kind: "hidden",
							id: "value",
							default_value: "'D'",
							calculate: "concat(../note, '!')",
						},
						{ kind: "text", id: "seen", default_value: "../value" },
					],
				},
				{ kind: "text", id: "after" },
			],
			"screens",
			async ({ controller, result, refuse }) => {
				expect(result.current.prompt?.point.repeatPath).toBe("/data/rows");
				await act(async () => {
					await result.current.addRepeatEntry();
					await controller.awaitSettled();
				});
				const prefix = "/data/rows[0]";
				expect(result.current.current?.path).toBe(
					`${prefix}/${dependency === "hidden" ? "seen" : "note"}`,
				);
				expect(controller.store.getState()[`${prefix}/value`]?.value).toBe("D");
				expect(controller.store.getState()[`${prefix}/seen`]?.value).toBe("D");

				await act(async () => {
					await result.current.goNext();
					await controller.awaitSettled();
				});

				if (dependency === "invalid") {
					expect(refuse).toHaveBeenCalledOnce();
					expect(result.current.current?.path).toBe(`${prefix}/note`);
				}
				expect(controller.store.getState()[`${prefix}/value`]?.value).toBe(
					calculated,
				);
				expect(controller.store.getState()[`${prefix}/seen`]?.value).toBe("D");
			},
		);
	},
);

it.each(["screens", "sections"] as const)(
	"resolves Android %s navigation after the date answer reveals a required question",
	async (mode) => {
		const sectioned = mode === "sections";
		const datePath = sectioned ? "/data/first/arrival" : "/data/arrival";
		const dateUuid = testUuid(
			sectioned ? "form.first.arrival" : "form.arrival",
		);
		const requiredPath = sectioned ? "/data/second/notes" : "/data/notes";
		const questions: FieldSpec[] = [
			{ kind: "date", id: "arrival", label: "Arrival" },
			{
				kind: "text",
				id: "notes",
				label: "Visit notes",
				relevant: `${datePath} != ''`,
				required: "true()",
			},
			{ kind: "text", id: "end_note", label: "End note" },
		];
		const fields = sectioned
			? ["first", "second", "third"].map((id, index) => ({
					kind: "section" as const,
					id,
					label: id,
					children: [questions[index]],
				}))
			: questions;
		await withPaging(
			fields,
			mode,
			async ({ controller, result, refuse, revealInvalid }) => {
				const expectedPage = sectioned ? "/data/second" : "/data/notes";
				const initialPages = result.current.pages;
				expect(initialPages).toHaveLength(2);
				expect(initialPages).not.toContainEqual(
					expect.objectContaining({ path: expectedPage }),
				);
				expect(controller.store.getState()[dateUuid]?.value).toBe("");

				await act(async () => {
					if (sectioned) await result.current.goTo(initialPages[1].uuid);
					else await result.current.goNext();
					await controller.awaitSettled();
				});

				const date = controller.store.getState()[dateUuid];
				expect(date?.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
				expect(result.current.current?.path).toBe(expectedPage);

				if (!sectioned) {
					expect(refuse).not.toHaveBeenCalled();
					await act(async () => {
						await result.current.goNext();
						await controller.awaitSettled();
					});
				}
				expect(refuse).toHaveBeenCalledOnce();
				expect(revealInvalid).toHaveBeenCalledWith(
					expect.objectContaining({ instancePath: requiredPath }),
				);
				expect(result.current.current?.path).toBe(expectedPage);
			},
		);
	},
);

it("checks a required section revealed by rows initialized during a forward jump", async () => {
	const sections: FieldSpec[] = [
		{
			kind: "section",
			id: "first",
			label: "First",
			children: [{ kind: "text", id: "name" }],
		},
		{
			kind: "section",
			id: "second",
			label: "Second",
			children: [
				{
					kind: "repeat",
					id: "rows",
					repeat_mode: "count_bound",
					repeat_count: "1",
					children: [{ kind: "text", id: "value", default_value: "'exists'" }],
				},
			],
		},
		{
			kind: "section",
			id: "third",
			label: "Third",
			children: [
				{
					kind: "text",
					id: "required_note",
					relevant: "count(/data/second/rows/value) > 0",
					required: "true()",
				},
			],
		},
		{
			kind: "section",
			id: "fourth",
			label: "Fourth",
			children: [{ kind: "text", id: "end_note" }],
		},
	];

	await withPaging(
		sections,
		"sections",
		async ({ controller, result, refuse, revealInvalid }) => {
			expect(result.current.pages.map((page) => page.path)).toEqual([
				"/data/first",
				"/data/second",
				"/data/fourth",
			]);
			expect(result.current.pages[1]?.needsEntry).toBe(true);
			const fourth = result.current.pages[2].uuid;

			await act(async () => {
				await result.current.goTo(fourth);
				await controller.awaitSettled();
			});

			expect(result.current.current?.path).toBe("/data/third");
			expect(refuse).toHaveBeenCalledOnce();
			expect(revealInvalid).toHaveBeenCalledWith(
				expect.objectContaining({ instancePath: "/data/third/required_note" }),
			);

			await act(async () => {
				await controller.setValueAtAsync(
					"/data/third/required_note",
					"Completed",
				);
				await result.current.goTo(fourth);
				await controller.awaitSettled();
			});
			expect(result.current.current?.path).toBe("/data/fourth");
			expect(refuse).toHaveBeenCalledOnce();
		},
	);
});

it.each([
	{ route: "jump to the page with deferred rows", targetIndex: 1, next: false },
	{ route: "jump past a page with deferred rows", targetIndex: 2, next: false },
	{ route: "Next to the page with deferred rows", targetIndex: 1, next: true },
])("rechecks visited sections on $route", async ({ targetIndex, next }) => {
	const sections: FieldSpec[] = [
		{
			kind: "section",
			id: "first",
			label: "First",
			children: [
				{ kind: "text", id: "always" },
				{
					kind: "text",
					id: "note",
					required: "count(/data/second/rows/value) > 0",
				},
			],
		},
		{
			kind: "section",
			id: "second",
			label: "Second",
			children: [
				{
					kind: "repeat",
					id: "rows",
					repeat_mode: "count_bound",
					repeat_count: "1",
					children: [{ kind: "text", id: "value", default_value: "'exists'" }],
				},
			],
		},
		{
			kind: "section",
			id: "third",
			label: "Third",
			children: [{ kind: "text", id: "end_note" }],
		},
	];
	await withPaging(
		sections,
		"sections",
		async ({ controller, result, refuse, revealInvalid }) => {
			const target = result.current.pages[targetIndex];
			const noteUuid = testUuid("form.first.note");
			expect(controller.store.getState()[noteUuid]?.required).toBe(false);
			await act(async () => {
				if (next) await result.current.goNext();
				else await result.current.goTo(target.uuid);
				await controller.awaitSettled();
			});
			expect(result.current.current?.path).toBe("/data/first");
			expect(controller.store.getState()[noteUuid]).toMatchObject({
				required: true,
				valid: false,
			});
			expect(refuse).toHaveBeenCalledOnce();
			expect(revealInvalid).toHaveBeenCalledWith(
				expect.objectContaining({ instancePath: "/data/first/note" }),
			);

			await act(async () => {
				await controller.setValueAtAsync("/data/first/note", "Completed");
				if (next) await result.current.goNext();
				else await result.current.goTo(target.uuid);
				await controller.awaitSettled();
			});
			expect(result.current.current?.path).toBe(target.path);

			await act(async () => {
				await result.current.goBack();
				await controller.awaitSettled();
			});
			expect(result.current.current?.path).toBe(
				targetIndex === 1 ? "/data/first" : "/data/second",
			);
			await act(async () => {
				await result.current.goNext();
				await controller.awaitSettled();
			});
			expect(result.current.current?.path).toBe(target.path);
			expect(refuse).toHaveBeenCalledOnce();
		},
	);
});
