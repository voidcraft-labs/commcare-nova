/**
 * After-submit shapes CommCare HQ's form settings page stores that Nova's
 * emitter does not: the otherwise written as a last link (and written back in
 * HQ's order), a fallback beside links that always run, a guard-shaped
 * conjunct of the author's, a link that carries a case with no guard, the
 * workflow word `default`, and the two link shapes HQ's build or a running
 * app refuses: `form` with no link, and a link that leaves its destination's
 * case empty; and each workflow word HQ's build refuses, told apart from a
 * word HQ's page does not offer.
 */
import { produce } from "immer";
import { describe, expect, it, vi } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc } from "@/lib/domain";
import * as routes from "@/lib/domain/retainedCaseChoices";
import { buildShape } from "../../../__tests__/formLinkDocArbitrary";
import { expandDoc } from "../../../expander";
import * as projections from "../../../formLinkProjection";
import { namingFromHqPages } from "../../__tests__/hqPageNames";
import {
	readContext,
	readerInput,
	retainedSourceBody,
	sourceFromBody,
} from "../../__tests__/readerInput";
import { STAGES } from "../../index";
import { bindExpressions } from "../../provisional";
import { defaultPostSubmitAbsent, linkGuards } from "../afterSubmit";
import {
	type AppJson,
	codesOf,
	formNamed,
	type JsonObject,
	readDoc,
	readMenusOf as readMenusOfDoc,
} from "./menuReading";

const readMenusOf = namingFromHqPages(readMenusOfDoc);

/** The stored links of the generator's source form. */
function links(app: AppJson): JsonObject[] {
	return app.modules[0]?.forms[0]?.form_links as JsonObject[];
}

function rewrites(reading: Awaited<ReturnType<typeof readMenusOf>>): string[] {
	return reading.outcome.kind === "read"
		? reading.outcome.draft.facts.sameStateRewrites.map((one) => one.register)
		: [];
}

/** The texts registered for the expression stage, read up to the binding. */
async function registeredTexts(
	doc: BlueprintDoc,
	edit: (app: AppJson) => void,
): Promise<string[]> {
	const emitted = expandDoc(doc);
	const app = JSON.parse(
		JSON.stringify({
			...retainedSourceBody("shell/app-source"),
			modules: emitted.modules,
			_attachments: emitted._attachments,
		}),
	) as AppJson;
	edit(app);
	const ctx = readContext({
		...readerInput(await sourceFromBody(app)),
		recordDialect: () => undefined,
	});
	for (const stage of STAGES) {
		if (stage === bindExpressions) break;
		stage(ctx);
	}
	return ctx.pending
		.list()
		.filter(
			(one) => "slot" in one.ref && one.ref.slot === "form_link_condition",
		)
		.map((one) => one.text);
}

describe("the otherwise written as a last link", () => {
	it("reads `[L1: c, L2: not(c)]` as destination L1 and otherwise L2", async () => {
		const doc = buildShape([{ flag: 0, toMenu: true }], { kind: "none" });
		const reading = await readMenusOf(doc, (app) => {
			const [first] = links(app);
			links(app).push({ ...first, xpath: `not(${first?.xpath as string})` });
		});
		expect(codesOf(reading)).toEqual([]);
		const check = formNamed(readDoc(reading), "Check");
		expect(check.formLinks).toHaveLength(1);
		expect(check.otherwise).toEqual(
			expect.objectContaining({
				kind: "link",
				target: { type: "module", moduleUuid: expect.any(String) },
			}),
		);
		// Written back in HQ's order: the destination, then the otherwise link.
		const stored = links(reading.app).map((one) => one.xpath);
		const written = expandDoc(readDoc(reading)).modules[0]?.forms[0]
			?.form_links as unknown as JsonObject[];
		expect(written.map((one) => one.xpath)).toEqual(stored);
	});

	it("reads a fallback beside links that always run as nothing", async () => {
		const doc = buildShape([{ toMenu: true }], { kind: "none" });
		const reading = await readMenusOf(doc, (app) => {
			(app.modules[0]?.forms[0] as JsonObject).post_form_workflow_fallback =
				"module";
		});
		expect(codesOf(reading)).toEqual([]);
		expect(formNamed(readDoc(reading), "Check").otherwise).toBeUndefined();
	});
});

describe("held-case guards", () => {
	it("never registers a guard Nova writes, and keeps an author's conjunct of the guard's shape", async () => {
		const doc = buildShape([{ flag: 0, carry: "c0", toMenu: false }], {
			kind: "none",
		});
		const authored =
			"count(instance('casedb')/casedb/case[@case_id = 'c9' and @case_type = 'frog']) > 0";
		const plain = await registeredTexts(doc, () => {});
		expect(plain).toHaveLength(1);
		expect(plain[0]).not.toContain("count(");
		const withAuthored = await registeredTexts(doc, (app) => {
			const [first] = links(app);
			if (first !== undefined) {
				const text = first.xpath as string;
				// The author's conjunct stands ahead of Nova's guard, which stays last.
				const cut = text.lastIndexOf(" and count(");
				first.xpath = `${text.slice(0, cut)} and ${authored}${text.slice(cut)}`;
			}
		});
		expect(withAuthored).toHaveLength(1);
		expect(withAuthored[0]).toContain("'c9'");
		expect(withAuthored[0]).not.toContain("'c0'");
	});

	it("reads a link that carries a case with no guard as its condition alone, and records the guard added", async () => {
		const doc = buildShape([{ carry: "c0", toMenu: false }], { kind: "none" });
		const reading = await readMenusOf(doc, (app) => {
			const [first] = links(app);
			if (first !== undefined) first.xpath = "";
		});
		expect(codesOf(reading)).toEqual([]);
		const [link] = formNamed(readDoc(reading), "Check").formLinks ?? [];
		expect(link?.condition).toBeUndefined();
		expect(link?.datums).toHaveLength(1);
		expect(rewrites(reading)).toContain("link-held-case-guards-added");
		// The stored link is marked as one whose guard the first publish adds, and the publish
		// writes the guard Nova's own link holds.
		const read = readDoc(reading);
		const check = formNamed(read, "Check");
		if (link === undefined) throw new Error("The link reads back.");
		expect(linkGuards(read, check.uuid, link, "").guards).toBe("added");
		const republished = links(expandDoc(read) as unknown as AppJson)[0];
		if (republished === undefined) throw new Error("The link is published.");
		const carried = (republished.datums as JsonObject[]).map(
			(datum) => datum.xpath as string,
		);
		expect(
			linkGuards(read, check.uuid, link, republished.xpath as string, carried)
				.guards,
		).toBe("written");
	});
});

describe("the workflow word `default`", () => {
	const app = () =>
		buildDoc({
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "notes",
									caseWrite: { caseType: "patient", property: "notes" },
								}),
							],
						},
					],
				},
			],
		});

	it("stores app_home on a follow-up and nothing on a registration", async () => {
		const reading = await readMenusOf(app(), (json) => {
			for (const form of json.modules[0]?.forms ?? [])
				form.post_form_workflow = "default";
		});
		expect(codesOf(reading)).toEqual([]);
		const doc = readDoc(reading);
		expect(formNamed(doc, "Visit").postSubmit).toBe("app_home");
		expect(formNamed(doc, "Register").postSubmit).toBeUndefined();
	});

	it("is absent where it is the form's own default (default-post-submit-is-absent)", () => {
		const doc = app();
		const visit = formNamed(doc, "Visit");
		const stored = produce(doc, (draft) => {
			draft.forms = {
				...doc.forms,
				[visit.uuid]: { ...visit, postSubmit: "previous" as const },
			};
		});
		const canonical = defaultPostSubmitAbsent(stored);
		expect(formNamed(canonical, "Visit").postSubmit).toBeUndefined();
		expect(defaultPostSubmitAbsent(canonical)).toBe(canonical);
	});
});

describe("links HQ's build or a running app refuses", () => {
	const app = () =>
		buildDoc({
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Register",
							type: "registration",
							fields: [
								f({
									kind: "text",
									id: "name",
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
				{
					name: "Households",
					caseType: "household",
					forms: [
						{
							name: "Check household",
							type: "followup",
							fields: [
								f({
									kind: "text",
									id: "notes",
									caseWrite: { caseType: "household", property: "notes" },
								}),
							],
						},
					],
				},
			],
		});

	it("refuses `form` with no link to follow", async () => {
		const reading = await readMenusOf(app(), (json) => {
			(json.modules[0]?.forms[0] as JsonObject).post_form_workflow = "form";
		});
		expect(codesOf(reading)).toContain(
			"forms-and-case-writes/form-links-failing-hq-s-link-checks-no-form-links-and-bad-form",
		);
		expect(codesOf(reading)).not.toContain(
			"unrecognized:schema:Form.post_form_workflow",
		);
	});

	it("refuses a link whose destination's case nothing the form holds supplies", async () => {
		const reading = await readMenusOf(app(), (json) => {
			const households = json.modules[1];
			const target = households?.forms[0] as JsonObject;
			const source = json.modules[0]?.forms[0] as JsonObject;
			source.post_form_workflow = "form";
			source.form_links = [
				{
					doc_type: "FormLink",
					xpath: "",
					form_id: target.unique_id,
					form_module_id: households?.unique_id,
					datums: [],
				},
			];
		});
		expect(codesOf(reading)).toContain(
			"forms-and-case-writes/form-links-datums-that-leave-the-target-s-case-id-empty",
		);
		expect(
			codesOf(reading).filter((code) => code.startsWith("unrecognized")),
		).toEqual([]);
	});

	it("reads a workflow word Nova writes as stored", async () => {
		const reading = await readMenusOf(app(), (json) => {
			(json.modules[1]?.forms[0] as JsonObject).post_form_workflow = "root";
		});
		expect(codesOf(reading)).toEqual([]);
		expect(formNamed(readDoc(reading), "Check household").postSubmit).toBe(
			"firstMenu",
		);
	});

	describe("a workflow word HQ's build refuses, never one HQ's page does not offer", () => {
		const BUILD =
			"forms-and-case-writes/post-form-workflow-hq-s-build-refuses-module-in-a-put-in-root";
		const NOT_OFFERED =
			"forms-and-case-writes/any-other-post-form-workflow-outside-the-offered-set-previous";
		/** `edit`, then the household form's word set to `word`, read. */
		async function wordReading(word: string, edit: (json: AppJson) => void) {
			return readMenusOf(app(), (json) => {
				edit(json);
				(json.modules[1]?.forms[0] as JsonObject).post_form_workflow = word;
			});
		}
		/** The household menu a child of the patient menu. */
		const nest = (json: AppJson) => {
			(json.modules[1] as JsonObject).root_module_id =
				json.modules[0]?.unique_id;
		};
		const expectBuildRefusal = (codes: readonly string[]) => {
			expect(codes).toContain(BUILD);
			expect(codes).not.toContain(NOT_OFFERED);
		};

		it("refuses `parent_module` on a menu with no root (form link to missing root)", async () => {
			expectBuildRefusal(codesOf(await wordReading("parent_module", () => {})));
		});

		it("refuses `parent_module` to a root that shows its forms above", async () => {
			const reading = await wordReading("parent_module", (json) => {
				nest(json);
				(json.modules[0] as JsonObject).put_in_root = true;
			});
			expectBuildRefusal(codesOf(reading));
		});

		it("refuses `previous_screen` where only the menu selects several cases", async () => {
			const reading = await wordReading("previous_screen", (json) => {
				nest(json);
				const details = json.modules[1]?.case_details as JsonObject;
				(details.short as JsonObject).multi_select = true;
			});
			expectBuildRefusal(codesOf(reading));
		});

		it("refuses `previous_screen` on a form that asks for a case in a menu whose forms read the search", async () => {
			const reading = await wordReading("previous_screen", (json) => {
				const config = json.modules[1]?.search_config as JsonObject;
				config.inline_search = true;
				config.auto_launch = true;
				config.default_properties = [
					{
						doc_type: "DefaultCaseSearchProperty",
						property: "_xpath_query",
						defaultValue: "true()",
					},
				];
			});
			expectBuildRefusal(codesOf(reading));
		});

		it("builds `previous_screen` where the menu and its root select alike", async () => {
			const reading = await wordReading("previous_screen", nest);
			expect(codesOf(reading)).not.toContain(BUILD);
		});
	});
});

it("reads every automatic link without rebuilding the app’s routes or basic link projection for each one", async () => {
	const frames = vi.spyOn(routes, "caseFrames");
	const projection = vi.spyOn(projections, "formLinkProjectionContext");
	try {
		async function count(size: number) {
			const doc = buildShape(
				Array.from({ length: size }, () => ({ toMenu: false })),
				{ kind: "none" },
			);
			const read = readDoc(
				await readMenusOfDoc(doc, () => {
					frames.mockClear();
					projection.mockClear();
				}),
			);
			expect(formNamed(read, "Check").formLinks).toHaveLength(size);
			const basic = new Set(
				projection.mock.results.flatMap((result, index) =>
					result.type === "return" &&
					projection.mock.calls[index]?.[1]?.moduleKinds === "basic"
						? [result.value]
						: [],
				),
			);
			return { routes: frames.mock.calls.length, projections: basic.size };
		}
		const one = await count(1);
		expect(one.routes).toBeGreaterThan(0);
		expect(one.projections).toBeGreaterThan(0);
		expect(await count(12)).toEqual(one);
	} finally {
		projection.mockRestore();
		frames.mockRestore();
	}
});
