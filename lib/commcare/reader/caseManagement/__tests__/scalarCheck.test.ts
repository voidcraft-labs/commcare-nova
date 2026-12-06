/**
 * Nova's scalar check on the question that names a case or gives its
 * external id, folded out of the question's constraint and held.
 *
 * Contract: the forms stage folds the check Nova's emitter conjoins onto such
 * a question's `constraint` (`xform/builder.ts::questionScalarCheck`) and
 * records which of the two it was; the case management stage keeps the fold
 * only where the emitter would write the same check back
 * (`caseScalarTextGuards` of the read document). A mismatched check is the
 * question's own validation. Dropping it would change the worker's answers.
 */
import type { Element } from "domhandler";
import { findOne } from "domutils";
import { describe, expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import type { BlueprintDoc } from "@/lib/domain";
import { expandDoc } from "../../../expander";
import { serializeXml } from "../../../serializeXml";
import { questionScalarCheck } from "../../../xform/builder";
import { parseXml } from "../../../xmlParse";
import { serializeWire } from "../../../xpath/wire/serialize";
import {
	type AppJson,
	type JsonObject,
	readMenusOf,
} from "../../menus/__tests__/menuReading";
import { foldScalarCheck } from "../../xform/logic";
import { readCases, readFields } from "./caseReading";

function registration(): BlueprintDoc {
	return buildDoc({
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
							f({
								kind: "text",
								id: "code",
								caseWrite: { caseType: "patient", property: "external_id" },
							}),
							f({ kind: "text", id: "other", validate: ". != 'x'" }),
						],
					},
				],
			},
		],
	});
}

/** The registration form's source in `app`, changed by `change` through the production parser and
 *  serializer. */
function editForm(app: AppJson, change: (binds: Element[]) => void): void {
	const form = app.modules[0]?.forms[0] as JsonObject;
	const attachments = app._attachments as Record<string, string>;
	const key = `${form.unique_id as string}.xml`;
	const source = attachments[key];
	if (source === undefined)
		throw new Error("The app holds the registration's source.");
	const document = parseXml(source);
	const binds: Element[] = [];
	const walk = (node: { children?: unknown[] }) => {
		for (const child of (node.children ?? []) as Element[]) {
			if (child.type === "tag" && child.name === "bind") binds.push(child);
			walk(child as { children?: unknown[] });
		}
	};
	walk(document as { children?: unknown[] });
	change(binds);
	attachments[key] = serializeXml(document);
}

function bindOf(binds: Element[], path: string): Element {
	const bind = binds.find((one) => one.attribs.nodeset === path);
	if (bind === undefined)
		throw new Error(`The source holds no bind for ${path}.`);
	return bind;
}

describe("Nova's scalar check on a question that names a case", () => {
	it("reads a registration Nova emitted with no unrecognized finding", async () => {
		const reading = await readMenusOf(registration());
		expect(
			reading.findings.filter((one) => one.code === "unrecognized"),
		).toEqual([]);
		expect(reading.outcome.kind).toBe("read");
		const fields = Object.values(reading.doc?.fields ?? {});
		expect(fields.find((one) => one.id === "name")).not.toHaveProperty(
			"validate",
		);
		expect(fields.find((one) => one.id === "other")).toHaveProperty("validate");
	});

	it("records which check each question carried, and folds the author's validation out beside it", async () => {
		const { forms } = await readCases(registration());
		const xform = forms[0]?.xform;
		if (xform == null) throw new Error("The registration is read.");
		const byId = new Map(readFields(xform).map((one) => [one.id, one]));
		expect(byId.get("name")?.scalarCheck).toBe("reject");
		expect(byId.get("code")?.scalarCheck).toBe("allow");
		expect(byId.get("other")?.scalarCheck).toBeUndefined();
		expect(
			byId.get("name")?.expressions.some((one) => one.slot === "validate"),
		).toBe(false);
		const print = (check: "reject" | "allow") =>
			serializeWire(questionScalarCheck(check), {
				target: "xform",
				constraint: true,
			}).text;
		expect(foldScalarCheck(`. != 'x' and ${print("allow")}`)).toEqual({
			check: "allow",
			authored: ". != 'x'",
		});
		expect(foldScalarCheck(print("reject"))).toEqual({
			check: "reject",
			authored: undefined,
		});
		expect(foldScalarCheck(". != 'x'")).toBeUndefined();
	});

	it("keeps validation when the name action moves to another question", async () => {
		const reading = await readMenusOf(registration(), (app) => {
			const form = app.modules[0]?.forms[0] as JsonObject;
			const open = (form.actions as JsonObject).open_case as JsonObject;
			open.name_update = {
				question_path: "/data/other",
				update_mode: "always",
			};
		});
		expect(reading.findings).toEqual([]);
		const name = Object.values(reading.doc?.fields ?? {}).find(
			(field) => field.id === "name",
		);
		expect(name).toMatchObject({
			validate: { kind: "and", clauses: [{ kind: "gt" }, { kind: "lte" }] },
		});
	});

	it("preserves a saved case-name rule without adding another check", async () => {
		const allow = serializeWire(questionScalarCheck("allow"), {
			target: "xform",
			constraint: true,
		}).text;
		const reading = await readMenusOf(registration(), (app) =>
			editForm(app, (binds) => {
				bindOf(binds, "/data/name").attribs.constraint = allow;
			}),
		);
		expect(reading.findings).toEqual([]);
		const name = Object.values(reading.doc?.fields ?? {}).find(
			(field) => field.id === "name",
		);
		expect(name).toMatchObject({ validate: { kind: "lte" } });
		if (!reading.doc) throw new Error("The registration did not read.");
		const application = expandDoc(reading.doc);
		const form = application.modules[0].forms[0];
		const source = application._attachments[`${form.unique_id}.xml`];
		const nameBind = findOne(
			(node) => node.name === "bind" && node.attribs.nodeset === "/data/name",
			parseXml(source).children,
		);
		expect(nameBind?.attribs.constraint).toBe(allow);
	});

	it("never records a check on a Hidden Value that names the case", async () => {
		const doc = buildDoc({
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
									kind: "hidden",
									id: "name",
									calculate: {
										kind: "term",
										term: { kind: "literal", value: "x" },
									},
									caseWrite: { caseType: "patient", property: "case_name" },
								}),
							],
						},
					],
				},
			],
		});
		const { forms } = await readCases(doc);
		const xform = forms[0]?.xform;
		if (xform == null) throw new Error("The registration is read.");
		expect(readFields(xform).map((one) => one.scalarCheck)).toEqual([
			undefined,
		]);
	});
});
