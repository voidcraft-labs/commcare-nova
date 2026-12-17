import { readFileSync } from "node:fs";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, type FormSpec, f } from "@/lib/__tests__/docHelpers";
import {
	readerSourceOfEmission,
	readingEmission,
} from "@/lib/deployment/reading/emission";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	type CaseOperation,
	type Expression,
	NEW_APP_SETTINGS,
	plainColumn,
} from "@/lib/domain";
import {
	caseCreateNameFields,
	caseScalarTextGuards,
} from "@/lib/domain/caseScalarTextGuard";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import { arith, formField, literal, term } from "@/lib/domain/expression";
import {
	clockKeepingJoin,
	INSTANT_TEXT_PATTERN,
} from "@/lib/domain/expression/datePattern";
import { hiddenWriterVerdicts } from "@/lib/domain/expression/inference";
import { proseText } from "@/lib/domain/prose";
import type { Finding } from "@/lib/publish/hqFindings";
import { caseListOf } from "../../../../../proof/targeted/build";
import { planFormCaseWire } from "../../../casePlacementPlan";
import { planPlacements } from "../../../placement";
import {
	formsUsingWorkerRecord,
	requiredPlanPrivileges,
} from "../../../planPrivileges";
import { namingFromHqPages } from "../../__tests__/hqPageNames";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { entriesAt } from "../../__tests__/readerInput";
import { READER_CANONICAL_CHOICES } from "../../assemble";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import {
	codesOf,
	readMenusOf as readMenusOfUnheld,
} from "../../menus/__tests__/menuReading";
import {
	type AppJson,
	type CaseReading,
	readCases as readCasesOf,
	readCasesOfBody,
	readFields,
} from "./caseReading";
import { readHqApp } from "./heldReading";

const F = "forms-and-case-writes";

/** The case management findings of a reading, its own `unrecognized` left out. */
function caseCodes(findings: readonly Finding[]): string[] {
	return findings
		.map((one) => one.code)
		.filter((code) => code.startsWith(`${F}/`) || code.startsWith("questions/"))
		.sort();
}

/** Each `unrecognized` finding of a reading, by its surface key and its place
 *  (`<surface key> at <place kind>`, then a question's path). */
function unrecognizedOf(findings: readonly Finding[]): string[] {
	return findings
		.filter((one) => one.code === "unrecognized")
		.map((one) => {
			const path = (one.place as { path?: string }).path;
			return `${(one.detail as { name?: string }).name} at ${one.place.kind}${path === undefined ? "" : ` ${path}`}`;
		});
}

/**
 * Every source a stage reading here reads is also read whole, and the whole
 * account is the stage's: the same case management findings, no reader
 * defect, and no `unrecognized` finding beyond `unrecognized` (each as
 * `unrecognizedOf` names it). The plausible failure: a source the stage holds
 * whose whole reading gives a lone `unrecognized` at the form's actions,
 * which the settle's comparison raises where the stage never compares.
 */
function holdWhole(reading: CaseReading, unrecognized: string[] = []): void {
	const whole = reading.whole;
	if (whole === undefined)
		throw new Error("Every source here is read whole: none is told tables.");
	expect(whole.defects).toEqual([]);
	const findings = whole.kind === "account" ? whole.findings : [];
	expect(unrecognizedOf(findings)).toEqual(unrecognized);
	expect(caseCodes(findings)).toEqual(caseCodes(reading.findings));
}

/** A stage reading whose whole reading gives the account `holdWhole` asks. */
const readCasesHolding = (unrecognized: string[]) =>
	namingFromHqPages(async (...args: Parameters<typeof readCasesOf>) => {
		const reading = await readCasesOf(...args);
		holdWhole(reading, unrecognized);
		return reading;
	});

const readCases = readCasesHolding([]);

/** A whole reading, held to give no reader defect and no `unrecognized`
 *  finding: each source here is one whose every use the reader accounts. */
async function readMenusOf(
	...args: Parameters<typeof readMenusOfUnheld>
): ReturnType<typeof readMenusOfUnheld> {
	const reading = await readMenusOfUnheld(...args);
	expect(reading.outcome.defects).toEqual([]);
	expect(unrecognizedOf(reading.findings)).toEqual([]);
	return reading;
}

function app(
	forms: FormSpec[],
	extra: { name: string; caseType: string; forms: FormSpec[] }[] = [],
): BlueprintDoc {
	return buildDoc({
		modules: [{ name: "Patients", caseType: "patient", forms }, ...extra],
	});
}

const visit = {
	name: "Visit",
	type: "followup",
	fields: [
		f({
			kind: "text",
			id: "notes",
			caseWrite: { caseType: "patient", property: "notes" },
		}),
		f({ kind: "text", id: "other" }),
	],
} satisfies FormSpec;

const registration: FormSpec = {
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
			id: "notes",
			caseWrite: { caseType: "patient", property: "notes" },
		}),
	],
};

/** A follow-up that also saves an answer to the worker's own record (`usercase_update`). */
const workerVisit: FormSpec = {
	name: "Visit",
	type: "followup",
	fields: [
		f({
			kind: "text",
			id: "notes",
			caseWrite: { caseType: "patient", property: "notes" },
		}),
		f({
			kind: "text",
			id: "mood",
			caseWrite: { caseType: "commcare-user", property: "mood" },
		}),
	],
};

/** Sets the mode of every row of the worker's record update, as HQ's Case Management page stores it. */
function setUsercaseMode(json: AppJson, mode: string): void {
	const usercase = actionsOf(json).usercase_update as Record<string, unknown>;
	const update = usercase.update as Record<string, Record<string, unknown>>;
	if (Object.keys(update).length === 0)
		throw new Error("The form saves to the worker's record.");
	for (const row of Object.values(update)) row.update_mode = mode;
}

function actionsOf(
	app: AppJson,
	module = 0,
	form = 0,
): Record<string, Record<string, unknown>> {
	return app.modules[module]?.forms[form]?.actions as Record<
		string,
		Record<string, unknown>
	>;
}

/** HQ's Case Management names a created case's question itself, with no trimmed sibling. */
function nameQuestionDirectly(app: AppJson): void {
	const open = actionsOf(app).open_case as Record<string, unknown>;
	open.name_update = { question_path: "/data/name", update_mode: "always" };
}

function codes(reading: { findings: readonly { code: string }[] }): string[] {
	return reading.findings
		.map((one) => one.code)
		.filter(
			(code) => code.startsWith(`${F}/`) || code.startsWith("questions/"),
		);
}

/** Every entry a reading claimed something under. */
function entries(reading: Awaited<ReturnType<typeof readCases>>): string[] {
	return [...reading.ctx.close().claims.records()].map((one) => one.entry);
}

function ownWrites(reading: Awaited<ReturnType<typeof readCases>>) {
	return (
		reading.forms[0]?.form.caseOperations?.find((one) => one.action === "own")
			?.writes ?? []
	);
}

describe("Basic follow-up answer writers", () => {
	const keys = ["name", "owner_id", "external_id", "location_id"];
	const options = [
		{ value: "alpha", label: "Alpha" },
		{ value: "beta", label: "Beta" },
	];

	async function readBeforeAndAfterPublish(body: AppJson) {
		const input = await inputFor(body, { saveOnlyEditedApplied: true });
		const first = readHqApp(input);
		expect(first.defects).toEqual([]);
		if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
		const { doc, identities } = first.draft;
		const emission = readingEmission({
			doc,
			source: input.source,
			draft: first.draft,
			reader: input,
			lookupDefinitions: [],
			files: [],
		});
		const again = readHqApp({
			...input,
			...readerSourceOfEmission(emission, input.source, input.modules),
			resolver: matchingResolver(input.appId, identities.entries),
			held: heldAppOf(doc),
		});
		expect(again.defects).toEqual([]);
		if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
		expect(again.draft.doc.formOrder).toEqual(doc.formOrder);
		expect(again.draft.doc.fieldOrder).toEqual(doc.fieldOrder);
		return [doc, again.draft.doc] as const;
	}

	it("compares a Whole Number directly for changed names and IDs without accepting calculated owners", async () => {
		const body = exportedBody(
			app([
				{
					name: "Update",
					type: "followup",
					fields: [f({ kind: "int", id: "code" })],
				},
			]),
		) as AppJson;
		const row = { question_path: "/data/code", update_mode: "edit" };
		actionsOf(body).update_case.update = Object.fromEntries(
			keys.map((key) => [key, { doc_type: "ConditionalCaseUpdate", ...row }]),
		);
		const read = readHqApp(
			await inputFor(body, { saveOnlyEditedApplied: true }),
		);
		if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
		const doc = read.draft.doc;
		const form = doc.formOrder[doc.moduleOrder[0]][0];
		const plan = planFormCaseWire(doc, form);
		if (plan.kind !== "basic") throw new Error("Expected a basic form");
		for (const key of keys)
			expect(plan.actions.update_case.update[key]).toMatchObject(row);
		// Display labels on the same columns must not change the type of
		// an existing identifier, which may still hold "007" or "A3".
		const columns = ["case_name", "external_id", "location_id"];
		const labelled = produce(doc, (draft) => {
			const type = draft.caseTypes?.find(({ name }) => name === "patient");
			if (!type) throw new Error("Expected a patient");
			for (const name of columns) {
				const label = proseText(`Previous ${name}`);
				const column = type.properties.find((item) => item.name === name);
				if (column) {
					delete column.data_type;
					column.label = label;
				} else type.properties.push({ name, label });
			}
		});
		const patient = effectiveCaseTypes(labelled).find(
			({ name }) => name === "patient",
		);
		for (const name of columns)
			expect(
				patient?.properties.find((item) => item.name === name),
			).toMatchObject({
				label: proseText(`Previous ${name}`),
				data_type: "text",
			});
		// A duplicate starts without a recorded placement. The same Basic
		// action must still be admitted before the first publish records it.
		const unplaced = produce(doc, (draft) => {
			const own = draft.forms[form].caseOperations?.find(
				(op) => op.action === "own",
			);
			if (!own) throw new Error("Expected the selected case");
			delete own.placement;
		});
		expect(
			mutationCommitVerdict(unplaced, [], LOOKUP_CONTEXT_UNAVAILABLE),
		).toMatchObject({ ok: true });
		const duplicate = planFormCaseWire(unplaced, form);
		if (duplicate.kind !== "basic")
			throw new Error("Expected a Basic duplicate");
		for (const key of keys)
			expect(duplicate.actions.update_case.update[key]).toMatchObject(row);
		// The unplaced action would need a block for a conditional write.
		// That block does not have Basic's direct numeric comparison.
		const conditional = produce(unplaced, (draft) => {
			const own = draft.forms[form].caseOperations?.find(
				(op) => op.action === "own",
			);
			const first = own?.writes?.[0];
			if (!first) throw new Error("Expected an identifier");
			first.condition = { kind: "match-none" };
		});
		const refused = mutationCommitVerdict(
			conditional,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(refused.ok).toBe(false);
		if (!refused.ok)
			expect(refused.findings.map((one) => one.code)).toEqual(
				expect.arrayContaining([
					"CASE_OPERATION_EXPRESSION_TYPE",
					"FIELD_KIND_PROPERTY_TYPE_MISMATCH",
				]),
			);
		const changed = produce(doc, (draft) => {
			const own = draft.forms[form].caseOperations?.find(
				(op) => op.action === "own",
			);
			if (!own?.owner) throw new Error("Expected an owner update");
			own.owner = arith("+", own.owner, term(literal(1)));
			delete own.ownerOnlyIfChanged;
		});
		const verdict = mutationCommitVerdict(
			changed,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok).toBe(false);
		if (!verdict.ok)
			expect(verdict.findings.map((one) => one.code)).toContain(
				"CASE_OPERATION_EXPRESSION_TYPE",
			);
	});

	// HQ compares the actual question for an edit. A generated text question
	// in place of a numeric answer would compare "007" and 7 as different.
	it.each([
		["int", false],
		["decimal", false],
		["date", false],
		["time", false],
		["geopoint", true],
		["single_select", true],
		["multi_select", true],
	] as const)(
		"keeps text and %s answers on the same case through both save modes and a second read",
		async (kind, guarded) => {
			const visits = [
				{ kind: "text", mode: "always", guarded: true },
				{ kind, mode: "always", guarded },
				{ kind, mode: "edit", guarded },
			] as const;
			const body = exportedBody(
				app(
					visits.map((visit, index) => ({
						name: `Visit ${index + 1}`,
						type: "followup",
						fields: keys.map((key) =>
							f({
								id: `code_${key}`,
								kind: visit.kind,
								...((visit.kind === "single_select" ||
									visit.kind === "multi_select") && { options }),
							}),
						),
					})),
				),
			) as AppJson;
			for (const [index, visit] of visits.entries()) {
				actionsOf(body, 0, index).update_case.update = Object.fromEntries(
					keys.map((key) => [
						key,
						{
							doc_type: "ConditionalCaseUpdate",
							question_path: `/data/code_${key}`,
							update_mode: visit.mode,
						},
					]),
				);
			}
			for (const read of await readBeforeAndAfterPublish(body)) {
				const patient = effectiveCaseTypes(read).find(
					(type) => type.name === "patient",
				);
				for (const key of keys) {
					const property = key === "name" ? "case_name" : key;
					expect(
						patient?.properties.find((one) => one.name === property)?.data_type,
					).toBe("text");
				}
				const forms = read.formOrder[read.moduleOrder[0]];
				expect(forms).toHaveLength(visits.length);
				for (const [index, visit] of visits.entries()) {
					const form = forms[index];
					const plan = planFormCaseWire(read, form);
					if (plan.kind !== "basic") throw new Error("Expected a basic form");
					const guards = caseScalarTextGuards(read, form);
					for (const [position, key] of keys.entries()) {
						const field = read.fields[read.fieldOrder[form][position]];
						expect(field).toMatchObject({
							kind: visit.kind,
							id: `code_${key}`,
						});
						const trim = visit.guarded && key !== "owner_id";
						expect(guards.get(field.uuid)).toBe(
							trim ? (key === "name" ? "reject" : "allow") : undefined,
						);
						expect(plan.actions.update_case.update[key]).toMatchObject({
							question_path: `/data/${trim ? "nova_trimmed_" : ""}code_${key}`,
							update_mode: visit.mode,
						});
					}
				}
			}
		},
	);

	// HQ's XForm._create_casexml sends both registration spellings to
	// XFormCaseBlock.add_case_updates. A publish keeps just one update.
	for (const action of ["open_case", "update_case"]) {
		it.each(["multi_select", "int"] as const)(
			`keeps a %s external ID from ${action} beside a Text follow-up`,
			async (kind) => {
				const body = exportedBody(
					app([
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
									kind,
									id: "code",
									...(kind === "multi_select" && { options }),
								}),
							],
						},
						{
							name: "Correct ID",
							type: "followup",
							fields: [f({ kind: "text", id: "correction" })],
						},
					]),
				) as AppJson;
				const update = (id: string) => ({
					external_id: {
						doc_type: "ConditionalCaseUpdate",
						question_path: `/data/${id}`,
						update_mode: "always",
					},
				});
				const create = actionsOf(body);
				if (action === "open_case") create.open_case.external_id = "/data/code";
				else create.update_case.update = update("code");
				actionsOf(body, 0, 1).update_case.update = update("correction");

				for (const doc of await readBeforeAndAfterPublish(body)) {
					const patient = effectiveCaseTypes(doc).find(
						(type) => type.name === "patient",
					);
					expect(
						patient?.properties.find((one) => one.name === "external_id"),
					).toMatchObject({ data_type: "text" });
					const forms = doc.formOrder[doc.moduleOrder[0]];
					expect(forms).toHaveLength(2);
					for (const [index, uuid] of forms.entries()) {
						const form = doc.forms[uuid];
						const id = index === 0 ? "code" : "correction";
						const field = doc.fields[doc.fieldOrder[uuid][index === 0 ? 1 : 0]];
						expect(form.type).toBe(index === 0 ? "registration" : "followup");
						expect(field).toMatchObject({
							id,
							kind: index === 0 ? kind : "text",
						});
						const own = form.caseOperations?.find((op) => op.action === "own");
						expect(own?.writes).toEqual([
							{ property: "external_id", value: term(formField(field.uuid)) },
						]);
						const trim = index === 1 || kind === "multi_select";
						expect(caseScalarTextGuards(doc, uuid).get(field.uuid)).toBe(
							trim ? "allow" : undefined,
						);
						const plan = planFormCaseWire(doc, uuid);
						if (plan.kind !== "basic") throw new Error("Expected a basic form");
						expect(plan.actions.open_case.external_id).toBeNull();
						expect(plan.actions.update_case.update.external_id).toMatchObject({
							question_path: `/data/${trim ? "nova_trimmed_" : ""}${id}`,
							update_mode: "always",
						});
					}
				}
			},
		);
	}

	it("still refuses a Date and time answer as the owner", async () => {
		const body = exportedBody(
			app([
				{
					name: "Visit",
					type: "followup",
					fields: [f({ kind: "datetime", id: "when" })],
				},
			]),
		) as AppJson;
		actionsOf(body).update_case.update = {
			owner_id: {
				doc_type: "ConditionalCaseUpdate",
				question_path: "/data/when",
				update_mode: "always",
			},
		};
		const result = readHqApp(await inputFor(body));
		expect(result.defects).toEqual([]);
		if (result.kind !== "account") throw new Error("Expected a refusal");
		expect(caseCodes(result.findings)).toEqual([
			`${F}/basic-case-owner-written-from-a-datetime-answer`,
		]);
	});

	it("refuses a direct Date and time location ID alone or beside a Text answer", async () => {
		for (const kinds of [["datetime"], ["datetime", "text"]] as const) {
			const body = exportedBody(
				app(
					kinds.map((kind) => ({
						name: kind === "datetime" ? "Visit" : "Correct location",
						type: "followup" as const,
						fields: [f({ kind, id: "location" })],
					})),
				),
			) as AppJson;
			for (const index of kinds.keys()) {
				actionsOf(body, 0, index).update_case.update = {
					location_id: {
						doc_type: "ConditionalCaseUpdate",
						question_path: "/data/location",
						update_mode: "always",
					},
				};
			}
			const result = readHqApp(await inputFor(body));
			expect(result.defects).toEqual([]);
			if (result.kind !== "account") throw new Error("Expected a refusal");
			expect(result.findings.map(({ code }) => code)).toEqual([
				`${F}/a-date-and-time-saved-straight-in-no-shape-nova-keeps`,
			]);
		}
	});

	// HQ's XFormCaseBlock.add_case_updates copies the named answer into an
	// untyped leaf. A lone number can type a custom property, while a case's
	// identifiers and name stay text even before another form saves text.
	for (const key of [
		"external_id",
		"location_id",
		"name",
		"owner_id",
		"visit_code",
	]) {
		for (const kinds of [["int"], ["text"], ["int", "text"]] as const) {
			it(`keeps ${kinds.join(" and ")} answers saved to ${key}`, async () => {
				const body = exportedBody(
					app(
						kinds.map((kind) => ({
							name: kind === "int" ? "Number visit" : "Text visit",
							type: "followup" as const,
							fields: [f({ kind, id: `code_${kind}` })],
						})),
					),
				) as AppJson;
				for (const [index, kind] of kinds.entries()) {
					actionsOf(body, 0, index).update_case.update = {
						[key]: {
							doc_type: "ConditionalCaseUpdate",
							question_path: `/data/code_${kind}`,
							update_mode: "always",
						},
					};
				}

				const result = readHqApp(await inputFor(body));
				if (result.kind !== "read")
					throw new Error(
						JSON.stringify({
							findings: result.findings,
							defects: result.defects,
						}),
					);
				expect(result.defects).toEqual([]);
				const doc = result.draft.doc;
				const property = key === "name" ? "case_name" : key;
				expect(
					effectiveCaseTypes(doc)
						.find((type) => type.name === "patient")
						?.properties.find((one) => one.name === property)?.data_type,
				).toBe(key === "visit_code" && kinds.length === 1 ? kinds[0] : "text");
				const forms = doc.formOrder[doc.moduleOrder[0]];
				expect(forms).toHaveLength(kinds.length);
				for (const [index, kind] of kinds.entries()) {
					const form = doc.forms[forms[index]];
					const field = doc.fields[doc.fieldOrder[form.uuid][0]];
					expect(field).toMatchObject({ id: `code_${kind}`, kind });
					if (key === "name" || key === "external_id")
						expect(caseScalarTextGuards(doc, form.uuid).has(field.uuid)).toBe(
							kind === "text",
						);
					if (kind === "int") {
						const plan = planFormCaseWire(doc, form.uuid);
						if (plan.kind !== "basic") throw new Error("Expected a basic form");
						expect(plan.actions.update_case.update[key]).toMatchObject({
							question_path: "/data/code_int",
							update_mode: "always",
						});
					}
					const value = term(formField(field.uuid));
					const own = form.caseOperations?.find((op) => op.action === "own");
					if (key === "name") expect(own?.name).toEqual(value);
					else if (key === "owner_id") expect(own?.owner).toEqual(value);
					else expect(own?.writes).toEqual([{ property, value }]);
				}
			});
		}
	}
});

describe("CommCare HQ's spellings of a basic form's case actions", () => {
	it("reads `update_case.condition: if` as always, and records the respelling", async () => {
		const reading = await readCases(app([visit]), {
			edit: (json) => {
				actionsOf(json).update_case.condition = {
					type: "if",
					question: "/data/other",
					answer: "x",
					operator: "=",
					doc_type: "FormActionCondition",
				};
			},
		});
		expect(ownWrites(reading).map((one) => one.property)).toEqual(["notes"]);
		expect(codes(reading)).toEqual([]);
		expect(reading.ctx.facts.sameStateRewrites).toContainEqual(
			expect.objectContaining({ register: "case-settings-respelled" }),
		);
	});

	// HQ's Case Management page saves every condition that is not `if` with its
	// operator null (`forms/case_config_ui.js::cleanCondition`) and `case_preload`
	// as `always` whatever it loads, where a form HQ creates, and Nova, hold `=`
	// and `never`. No build reads either (`xform.py::XForm.action_relevance`,
	// `PreloadAction.is_active`), and the first publish writes Nova's spelling.
	it("records the conditions HQ's Case Management page saves as respelled, and none on Nova's own", async () => {
		const pageCondition = (type: string) => ({
			type,
			question: null,
			answer: null,
			operator: null,
			doc_type: "FormActionCondition",
		});
		const respelled = (reading: CaseReading) =>
			reading.ctx.facts.sameStateRewrites
				.filter(
					(one) =>
						one.path.endsWith("/operator") ||
						one.path.endsWith("/case_preload/condition"),
				)
				.map((one) => [one.path, one.register]);
		const saved = await readCases(app([registration]), {
			edit: (json) => {
				const actions = actionsOf(json);
				actions.open_case.condition = pageCondition("always");
				actions.update_case.condition = pageCondition("always");
				actions.close_case.condition = pageCondition("never");
				actions.case_preload = {
					doc_type: "PreloadAction",
					preload: {},
					condition: pageCondition("always"),
				};
			},
		});
		expect(codes(saved)).toEqual([]);
		const at = "/modules/0/forms/0/actions";
		expect(respelled(saved).sort()).toEqual(
			[
				[`${at}/case_preload/condition`, "case-settings-respelled"],
				[`${at}/close_case/condition/operator`, "case-settings-respelled"],
				[`${at}/open_case/condition/operator`, "case-settings-respelled"],
				[`${at}/update_case/condition/operator`, "case-settings-respelled"],
			].sort(),
		);
		const own = await readCases(app([registration]));
		expect(respelled(own)).toEqual([]);
	});

	// HQ's build copies a value an update names straight into a case block leaf
	// it binds with no type, so a Hidden Value bound `xsd:dateTime` saves its
	// day alone there (Core's `Recalculate.wrapData`), while Nova saves a date
	// and time through its `nova_datetime_` sibling, which keeps the moment.
	it("keeps the distinct day and instant saves of a calculated clock", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "case_name", label: proseText("Name") },
						{
							name: "seen_at",
							label: proseText("Seen"),
							data_type: "datetime",
						},
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "hidden",
									id: "seen",
									calculate: {
										kind: "date-coerce",
										value: {
											kind: "format-date",
											date: {
												kind: "term",
												term: {
													kind: "literal",
													value: "2025-04-05T23:24:47.321Z",
												},
											},
											pattern: INSTANT_TEXT_PATTERN,
										},
									},
									caseWrite: { caseType: "patient", property: "seen_at" },
								}),
							],
						},
					],
				},
			],
		});
		const throughSibling = await readCases(doc);
		expect(codes(throughSibling)).toEqual([]);
		const straight = await readCases(doc, {
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					Record<string, unknown>
				>;
				expect(update.seen_at?.question_path).toBe("/data/nova_datetime_seen");
				(update.seen_at as Record<string, unknown>).question_path =
					"/data/seen";
			},
		});
		expect(codes(straight)).toEqual([]);
		for (const [variant, fieldPath, type] of [
			[throughSibling, "/data/nova_datetime_seen", "datetime"],
			[straight, "/data/seen", "date"],
		] as const) {
			const whole = await variant.whole;
			if (whole?.kind !== "read")
				throw new Error(JSON.stringify(whole?.findings));
			const held = whole.draft.doc;
			expect(held.caseTypes?.[0]?.properties).toContainEqual(
				expect.objectContaining({ name: "seen_at", data_type: type }),
			);
			const plan = planFormCaseWire(held, Object.values(held.forms)[0].uuid);
			expect(plan.kind).toBe("basic");
			if (plan.kind === "basic")
				expect(plan.actions.update_case.update.seen_at?.question_path).toBe(
					fieldPath,
				);
		}
	});

	it("keeps an explicitly typed hidden stamp separate from the day Case Management writes", async () => {
		const doc = buildDoc({
			caseTypes: [
				{
					name: "patient",
					properties: [
						{ name: "seen_on", label: proseText("Seen on"), data_type: "date" },
					],
				},
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [
								f({
									kind: "hidden",
									id: "seen",
									answerType: "datetime",
									calculate: { kind: "now" },
									caseWrite: { caseType: "patient", property: "seen_on" },
								}),
							],
						},
					],
				},
			],
		});
		const reading = await readCases(doc);
		expect(codes(reading)).toEqual([]);
		expect(entries(reading)).toContain(
			`${F}/a-datetime-question-saved-straight-to-a-case`,
		);
		const whole = await reading.whole;
		if (whole?.kind !== "read")
			throw new Error("The typed hidden instant should read.");
		const held = whole.draft.doc;
		expect(
			Object.values(held.fields).find(({ id }) => id === "seen"),
		).toMatchObject({
			kind: "hidden",
			answerType: "datetime",
		});
		expect(held.caseTypes).toContainEqual(
			expect.objectContaining({
				name: "patient",
				properties: expect.arrayContaining([
					expect.objectContaining({ name: "seen_on", data_type: "date" }),
				]),
			}),
		);
		const form = Object.values(held.forms).find(({ name }) => name === "Visit");
		if (form === undefined) throw new Error("Missing visit form.");
		const plan = planFormCaseWire(held, form.uuid);
		if (plan.kind !== "basic")
			throw new Error("Expected basic Case Management.");
		expect(plan.actions.update_case.update.seen_on?.question_path).toBe(
			"/data/seen",
		);

		const stamp = Object.values(held.fields).find(({ id }) => id === "seen");
		if (stamp === undefined) throw new Error("Missing hidden clock.");
		const withOpening = produce(held, (draft) => {
			draft.forms[form.uuid].openingAssignments = [
				{
					uuid: testUuid("direct-hidden-day-opening"),
					field: stamp.uuid,
					source: { kind: "own" },
					property: "seen_on",
				},
			];
		});
		expect(hiddenWriterVerdicts(withOpening)[0]?.findings).toContainEqual(
			expect.objectContaining({ reason: "type", type: "datetime" }),
		);
	});

	it("reads `open_case.external_id` as the external id write", async () => {
		const reading = await readCases(app([registration]), {
			edit: (json) => {
				nameQuestionDirectly(json);
				(actionsOf(json).open_case as Record<string, unknown>).external_id =
					"/data/notes";
			},
		});
		expect(ownWrites(reading).map((one) => one.property)).toContain(
			"external_id",
		);
	});

	it("with the source project space's flag on, reads `edit` on a follow-up's property as onlyIfChanged", async () => {
		const reading = await readCases(app([visit]), {
			saveOnlyEditedApplied: true,
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					Record<string, unknown>
				>;
				(update.notes as Record<string, unknown>).update_mode = "edit";
			},
		});
		expect(ownWrites(reading)[0]).toMatchObject({
			property: "notes",
			onlyIfChanged: true,
		});
		expect(codes(reading)).toEqual([]);
	});

	it("with the flag on, reads `edit` on a registration's update as onlyIfChanged, and on a follow-up's name and owner keys as the facets' flags", async () => {
		const onUpdate = await readCases(app([registration]), {
			saveOnlyEditedApplied: true,
			edit: (json) => {
				nameQuestionDirectly(json);
				const update = actionsOf(json).update_case.update as Record<
					string,
					Record<string, unknown>
				>;
				(update.notes as Record<string, unknown>).update_mode = "edit";
			},
		});
		expect(codes(onUpdate)).toEqual([]);
		expect(
			ownWrites(onUpdate).find((one) => one.property === "notes"),
		).toMatchObject({ onlyIfChanged: true });
		const onName = await readCases(app([visit]), {
			saveOnlyEditedApplied: true,
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					unknown
				>;
				update.name = { question_path: "/data/other", update_mode: "edit" };
				update.owner_id = {
					question_path: "/data/notes",
					update_mode: "edit",
				};
			},
		});
		expect(codes(onName)).toEqual([]);
		expect(
			onName.forms[0]?.form.caseOperations?.find((one) => one.action === "own"),
		).toMatchObject({
			nameOnlyIfChanged: true,
			ownerOnlyIfChanged: true,
		});
		const records = [...onName.ctx.close().claims.records()].map(
			(one) => one.entry,
		);
		expect(records).toContain(
			`${F}/update-mode-edit-on-a-case-s-name-or-owner`,
		);
	});

	it("with the flag off, reads `edit` as saved every time everywhere and raises nothing", async () => {
		const followup = await readCases(app([visit]), {
			saveOnlyEditedApplied: false,
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					Record<string, unknown>
				>;
				(update.notes as Record<string, unknown>).update_mode = "edit";
			},
		});
		expect(ownWrites(followup)[0]?.onlyIfChanged).toBeUndefined();
		expect(followup.ctx.facts.sameStateRewrites).toContainEqual(
			expect.objectContaining({ register: "case-settings-respelled" }),
		);
		const onRegistration = await readCases(app([registration]), {
			saveOnlyEditedApplied: false,
			edit: (json) => {
				nameQuestionDirectly(json);
				const update = actionsOf(json).update_case.update as Record<
					string,
					Record<string, unknown>
				>;
				(update.notes as Record<string, unknown>).update_mode = "edit";
			},
		});
		expect(codes(onRegistration)).toEqual([]);
		expect(entries(onRegistration)).toContain(
			`${F}/update-mode-edit-in-a-project-space-that-saves-every-time`,
		);
	});

	it("reads back a created case's question with no required of its own, and claims HQ's", async () => {
		const reading = await readCases(app([registration]), {
			edit: nameQuestionDirectly,
		});
		const form = reading.forms[0];
		const name =
			form?.xform == null
				? undefined
				: readFields(form.xform).find((one) => one.id === "name");
		expect(name?.field.required).toBeUndefined();
		const records = [...reading.ctx.close().claims.records()].map(
			(one) => one.entry,
		);
		expect(records).toContain(
			"questions/bind-required-on-the-question-that-names-a-created-case",
		);
	});

	it("keeps a required on a Hidden Value that names a created case: HQ's build stamps none there", async () => {
		const hiddenName: FormSpec = {
			name: "Register",
			type: "registration",
			fields: [
				f({
					kind: "hidden",
					id: "name",
					calculate: { kind: "term", term: { kind: "literal", value: "x" } },
					caseWrite: { caseType: "patient", property: "case_name" },
				}),
			],
		};
		// The bind's `required` is left where it stands, for the rules of the
		// question's own logic: here, with nothing else reading it, unclaimed,
		// in the whole reading as in the stage's.
		const reading = await readCasesHolding([
			"xform:bind@required at question name",
		])(app([hiddenName]), {
			edit: nameQuestionDirectly,
			editSource: (xml) =>
				xml.replace(
					'nodeset="/data/name"',
					'nodeset="/data/name" required="true()"',
				),
		});
		const records = [...reading.ctx.close().claims.records()].map(
			(one) => one.entry,
		);
		expect(records).not.toContain(
			"questions/bind-required-on-the-question-that-names-a-created-case",
		);
		const form = reading.forms[0];
		const name =
			form?.xform == null
				? undefined
				: readFields(form.xform).find((one) => one.id === "name");
		expect(name?.kind).toBe("hidden");
		// The bind's `required` is left where it stands, for the rules of the
		// question's own logic: here, with nothing else reading it, unclaimed.
		expect(
			reading.findings.filter(
				(one) =>
					one.code === "unrecognized" &&
					(one.place as { path?: string }).path === "name" &&
					(one.detail as { name?: string }).name === "xform:bind@required",
			),
		).toHaveLength(1);
	});

	it("with the flag on, reads `edit` on the worker's record as onlyIfChanged", async () => {
		const worker = await readCases(app([workerVisit]), {
			saveOnlyEditedApplied: true,
			edit: (json) => setUsercaseMode(json, "edit"),
		});
		expect(codes(worker)).toEqual([]);
		const update = worker.forms[0]?.form.caseOperations?.find(
			(one) => one.action === "update" && one.target.kind === "worker-record",
		);
		expect(update?.writes?.every((one) => one.onlyIfChanged === true)).toBe(
			true,
		);
	});

	it("with the flag off, claims `edit` on the name key, the worker's record and a child case's property inert", async () => {
		const inert = `${F}/update-mode-edit-in-a-project-space-that-saves-every-time`;
		const readings = [
			await readCases(app([visit]), {
				saveOnlyEditedApplied: false,
				edit: (json) => {
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update.name = { question_path: "/data/other", update_mode: "edit" };
				},
			}),
			await readCases(app([workerVisit]), {
				saveOnlyEditedApplied: false,
				edit: (json) => setUsercaseMode(json, "edit"),
			}),
			await readCases(app([visit]), {
				saveOnlyEditedApplied: false,
				edit: (json) => {
					actionsOf(json).subcases = [
						{
							doc_type: "OpenSubCaseAction",
							case_type: "patient",
							name_update: { question_path: "/data/other" },
							case_properties: {
								x: { question_path: "/data/notes", update_mode: "edit" },
							},
							condition: { type: "always" },
							close_condition: { type: "never" },
							relationship: "child",
						},
					] as never;
				},
			}),
		];
		for (const reading of readings) {
			expect(codes(reading)).toEqual([]);
			const records = [...reading.ctx.close().claims.records()].map(
				(one) => one.entry,
			);
			expect(records).toContain(inert);
		}
	});

	it("reads `name_update.update_mode: edit` on `open_case` as nothing", async () => {
		const reading = await readCases(app([registration]), {
			saveOnlyEditedApplied: true,
			edit: (json) => {
				(actionsOf(json).open_case as Record<string, unknown>).name_update = {
					question_path: "/data/name",
					update_mode: "edit",
				};
			},
		});
		expect(codes(reading)).toEqual([]);
	});

	it("reads a key an action read past whole does not declare as a key of an action it visits", async () => {
		// The follow-up's open action is inactive, taken whole with the form's type; its update's
		// condition is taken whole with the update. HQ keeps a key either does not declare.
		const reading = await readCasesHolding([
			"FormActionCondition.planted_key at form",
		])(app([visit]), {
			edit: (json) => {
				const actions = actionsOf(json);
				actions.open_case.planted_key = "x";
				actions.open_case.name_update_multi = [];
				(actions.update_case.condition as Record<string, unknown>).planted_key =
					"x";
			},
		});
		const undeclared = reading.findings.filter(
			(one) => one.code === `${F}/any-other-undeclared-key`,
		);
		expect(undeclared.map((one) => one.detail?.name)).toEqual(["planted_key"]);
		expect(entries(reading)).toContain(`${F}/update-multi-name-update-multi`);
		// The whole reading's one `unrecognized` is the condition's key (`readCasesHolding`).
		expect(unrecognizedOf(reading.findings)).toContain(
			"FormActionCondition.planted_key at form",
		);
	});

	it("keeps the exact Unicode key in a Basic action", async () => {
		const reading = await readMenusOf(app([visit]), (json) => {
			const update = actionsOf(json as AppJson).update_case.update as Record<
				string,
				unknown
			>;
			update.aΩ = { question_path: "/data/other" };
		});
		expect(codesOf(reading)).toEqual([]);
		expect(
			Object.values(reading.doc?.forms ?? {}).flatMap((form) =>
				(form.caseOperations ?? []).flatMap(
					(operation) => operation.writes ?? [],
				),
			),
		).toContainEqual(expect.objectContaining({ property: "aΩ" }));
	});

	describe("a write through an index", () => {
		const household = {
			name: "Households",
			caseType: "household",
			forms: [
				{
					name: "Add member",
					type: "followup",
					fields: [f({ kind: "text", id: "member" })],
				} as FormSpec,
			],
		};
		/** The household's follow-up opens a patient as its child, so a patient's `parent` is a household. */
		function withChild(json: AppJson): void {
			actionsOf(json, 1).subcases = [
				{
					doc_type: "OpenSubCaseAction",
					case_type: "patient",
					name_update: { question_path: "/data/member" },
					case_properties: {},
					condition: { type: "always" },
					close_condition: { type: "never" },
					relationship: "child",
				},
			] as never;
		}

		it("reads `parent/p` as a write through the parent the app's child link fixes", async () => {
			const reading = await readCases(app([visit], [household]), {
				edit: (json) => {
					withChild(json);
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update["parent/size"] = { question_path: "/data/other" };
				},
			});
			expect(
				ownWrites(reading).find((one) => one.property === "size")?.via,
			).toEqual([{ identifier: "parent", throughCaseType: "household" }]);
		});

		it("keeps both the HQ writer and the retained destination on read-back", async () => {
			const doc = produce(app([visit], [household]), (draft) => {
				draft.caseTypes = [
					{ name: "patient", properties: [], parent_type: "district" },
					{ name: "district", properties: [] },
					{ name: "household", properties: [] },
				];
			});
			const reading = await readCases(doc, {
				edit: (json) => {
					withChild(json);
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update["parent/size"] = { question_path: "/data/other" };
				},
			});
			expect(ownWrites(reading)).toContainEqual(
				expect.objectContaining({
					property: "size",
					via: [{ identifier: "parent" }],
					fromLinkedRecord: true,
				}),
			);
			expect(reading.whole?.kind).toBe("read");
		});

		it("claims a key through the case above under that key's own row", async () => {
			const reading = await readCases(app([visit], [household]), {
				edit: (json) => {
					withChild(json);
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update["parent/size"] = { question_path: "/data/other" };
				},
			});
			expect(codes(reading)).toEqual([]);
			const closed = reading.ctx.close();
			const update = "/modules/0/forms/0/actions/update_case/update";
			// The row names the map's own key, so it stands at the map, beside the map's own claim;
			// the entry's question path is the update's.
			expect(entriesAt(closed, update)).toContain(
				`${F}/update-key-whose-index-segments-are-each-parent-or-host-parent-p`,
			);
			expect(entriesAt(closed, `${update}/parent~1size/question_path`)).toEqual(
				[`${F}/update-case-update-property-question`],
			);
			expect(entriesAt(closed, `${update}/notes/question_path`)).toEqual([
				`${F}/update-case-update-property-question`,
			]);
		});

		it("reads `host/p` as a write through the host a stored index of that name fixes", async () => {
			const reading = await readCases(app([visit], [household]), {
				edit: (json) => {
					withChild(json);
					const [subcase] = actionsOf(json, 1).subcases as unknown as Record<
						string,
						unknown
					>[];
					if (subcase !== undefined) subcase.reference_id = "host";
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update["host/size"] = { question_path: "/data/other" };
				},
			});
			expect(
				ownWrites(reading).find((one) => one.property === "size")?.via,
			).toEqual([{ identifier: "host", throughCaseType: "household" }]);
			// The household's registration declares the link used by the visit.
			const visitFindings = reading.findings.filter(
				(one) =>
					one.code.startsWith(`${F}/`) &&
					(one.place as { menu?: number }).menu === 0,
			);
			expect(visitFindings.map((one) => one.code)).toEqual([]);
		});

		it("holds a basic save through a declared user index and retains its editor privilege", async () => {
			const base = app([visit], [household]);
			const doc = produce(base, (draft) => {
				draft.caseTypes = [
					{
						name: "patient",
						properties: [],
						relations: [
							{
								identifier: "user",
								targetType: "household",
								relationship: "child",
							},
						],
					},
					{ name: "household", properties: [] },
				];
			});
			const addUserWrite = (json: AppJson) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					unknown
				>;
				update["user/size"] = { question_path: "/data/other" };
			};
			const reading = await readCases(doc, { edit: addUserWrite });
			expect(codes(reading)).toEqual([]);
			expect(
				ownWrites(reading).find((write) => write.property === "size")?.via,
			).toEqual([{ identifier: "user", throughCaseType: "household" }]);
			const alternativeTypes = produce(doc, (draft) => {
				draft.caseTypes?.[0].relations?.push({
					identifier: "user",
					targetType: "district",
					relationship: "child",
				});
				draft.caseTypes?.push({ name: "district", properties: [] });
			});
			const alternatives = await readCases(alternativeTypes, {
				edit: addUserWrite,
			});
			expect(codes(alternatives)).toEqual([]);
			expect(ownWrites(alternatives)).toContainEqual(
				expect.objectContaining({
					property: "size",
					via: [{ identifier: "user" }],
					fromLinkedRecord: true,
				}),
			);
			const outcome = await reading.whole;
			if (outcome?.kind !== "read")
				throw new Error("Expected a complete reading.");
			const held = outcome.draft.doc;
			const form = Object.values(held.forms).find(
				(candidate) => candidate.name === visit.name,
			);
			if (form === undefined) throw new Error("Expected the visiting form.");
			const plan = planFormCaseWire(held, form.uuid);
			if (plan.kind !== "basic")
				throw new Error("Expected basic Case Management.");
			expect(plan.actions.update_case.update["user/size"]).toMatchObject({
				question_path: "/data/other",
			});
			expect(formsUsingWorkerRecord(held)).toEqual([]);
			expect(
				requiredPlanPrivileges(
					held,
					{ lookupTables: false, places: false },
					null,
				),
			).toContainEqual(expect.objectContaining({ id: "user_case" }));

			for (const identifier of ["parent", "user"]) {
				const untyped = await readCases(base, {
					edit: (json) => {
						const update = actionsOf(json).update_case.update as Record<
							string,
							unknown
						>;
						update[`${identifier}/size`] = { question_path: "/data/other" };
					},
				});
				expect(codes(untyped)).toEqual([]);
				expect(ownWrites(untyped)).toContainEqual(
					expect.objectContaining({
						property: "size",
						via: [{ identifier }],
						fromLinkedRecord: true,
					}),
				);
				const whole = await untyped.whole;
				if (whole?.kind !== "read")
					throw new Error("Expected a complete reading.");
				const linkedForm = Object.values(whole.draft.doc.forms).find(
					(candidate) => candidate.name === visit.name,
				);
				if (!linkedForm) throw new Error("Expected the visiting form.");
				const wire = planFormCaseWire(whole.draft.doc, linkedForm.uuid);
				if (wire.kind !== "basic")
					throw new Error("Expected basic Case Management.");
				expect(
					wire.actions.update_case.update[`${identifier}/size`],
				).toMatchObject({ question_path: "/data/other" });
			}
		});

		// A case can link to the worker's own record by `user` (a Nova link to
		// the worker record, or HQ's open action indexing the usercase load).
		// The record is no authorable type, so the write follows the restored
		// link, and the submission applies the worker record's key rules.
		it("holds a save through a user link the app types as the worker's record", async () => {
			const doc = produce(app([visit]), (draft) => {
				draft.caseTypes = [
					{
						name: "patient",
						properties: [],
						relations: [
							{
								identifier: "user",
								targetType: "commcare-user",
								relationship: "child",
							},
						],
					},
				];
			});
			for (const key of ["user/size", "user/parent/size"]) {
				const reading = await readCases(doc, {
					edit: (json) => {
						const update = actionsOf(json).update_case.update as Record<
							string,
							unknown
						>;
						update[key] = { question_path: "/data/other" };
					},
				});
				expect(codes(reading), key).toEqual([]);
				expect(ownWrites(reading), key).toContainEqual(
					expect.objectContaining({
						property: "size",
						via: key
							.split("/")
							.slice(0, -1)
							.map((identifier) => ({ identifier })),
						fromLinkedRecord: true,
					}),
				);
				expect(
					entriesAt(
						reading.ctx.close(),
						"/modules/0/forms/0/actions/update_case/update",
					),
					key,
				).toContain(
					key === "user/size"
						? `${F}/answer-through-the-selected-records-user-link`
						: `${F}/answer-through-an-ordered-case-link-path`,
				);
				if (reading.whole?.kind !== "read")
					throw new Error(JSON.stringify(reading.whole));
				const kept = reading.whole.draft.doc;
				const wire = planFormCaseWire(
					kept,
					kept.formOrder[kept.moduleOrder[0]][0],
				);
				if (wire.kind !== "basic")
					throw new Error("Expected basic Case Management.");
				expect(wire.actions.update_case.update[key]).toMatchObject({
					question_path: "/data/other",
				});
			}
		});

		// HQ's build writes a key read from an `<upload>` into the reached case
		// block's `<attachment>` (`XFormCaseBlock.add_case_updates` over
		// `is_attachment`, which `make_parent_case_block` shares), so a key
		// through any link is the upload question's row, as one on the case.
		it.each(["host/photo", "parent/photo", "user/parent/photo"])(
			"reads an upload saved through `%s` as the upload question's write",
			async (key) => {
				const doc = app([
					{
						...visit,
						fields: [...visit.fields, f({ kind: "image", id: "photo" })],
					},
				]);
				const reading = await readCases(doc, {
					edit: (json) => {
						const update = actionsOf(json).update_case.update as Record<
							string,
							unknown
						>;
						update[key] = { question_path: "/data/photo" };
					},
				});
				expect(codes(reading)).toEqual([
					`${F}/update-from-an-upload-question-attachment-mode`,
				]);
			},
		);

		it("follows a typed parent and user path beside a separate worker write", async () => {
			const doc = produce(app([workerVisit], [household]), (draft) => {
				draft.caseTypes ??= [];
				draft.caseTypes.push({
					name: "patient",
					properties: [],
					relations: [
						{
							identifier: "parent",
							targetType: "household",
							relationship: "child",
						},
					],
				});
				draft.caseTypes?.push({
					name: "household",
					properties: [],
					relations: [
						{
							identifier: "user",
							targetType: "district",
							relationship: "child",
						},
					],
				});
				draft.caseTypes?.push({ name: "district", properties: [] });
			});
			const reading = await readCases(doc, {
				edit: (json) => {
					const updates = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					updates["parent/user/remarks"] = { question_path: "/data/notes" };
				},
			});
			expect(codes(reading)).toEqual([]);
			expect(ownWrites(reading)).toContainEqual(
				expect.objectContaining({
					property: "remarks",
					fromLinkedRecord: true,
					via: [{ identifier: "parent" }, { identifier: "user" }],
				}),
			);
			expect(reading.whole?.kind).toBe("read");
		});

		it.each(["parent", "host"])(
			"keeps the calendar day and edited mode through %s",
			async (identifier) => {
				const doc = app([
					{
						...visit,
						fields: [...visit.fields, f({ id: "seen", kind: "datetime" })],
					},
				]);
				const reading = await readCases(doc, {
					saveOnlyEditedApplied: true,
					edit: (json) => {
						const updates = actionsOf(json).update_case.update as Record<
							string,
							unknown
						>;
						updates[`${identifier}/visit_day`] = {
							question_path: "/data/seen",
							update_mode: "edit",
						};
					},
				});
				expect(codes(reading)).toEqual([]);
				expect(ownWrites(reading)).toContainEqual(
					expect.objectContaining({
						property: "visit_day",
						fromLinkedRecord: true,
						onlyIfChanged: true,
						via: [{ identifier }],
						value: expect.objectContaining({ kind: "date-coerce" }),
					}),
				);
				if (reading.whole?.kind !== "read")
					throw new Error(JSON.stringify(reading.whole));
				const kept = reading.whole.draft.doc;
				const formUuid = kept.formOrder[kept.moduleOrder[0]][0];
				const wire = planFormCaseWire(kept, formUuid);
				if (wire.kind !== "basic")
					throw new Error("Expected basic Case Management.");
				expect(
					wire.actions.update_case.update[`${identifier}/visit_day`],
				).toMatchObject({
					question_path: "/data/seen",
					update_mode: "edit",
				});
			},
		);

		it("reads a host write without imposing a destination type", async () => {
			const reading = await readCases(app([visit]), {
				edit: (json) => {
					const update = actionsOf(json).update_case.update as Record<
						string,
						unknown
					>;
					update["host/size"] = { question_path: "/data/other" };
				},
			});
			expect(codes(reading)).toEqual([]);
			expect(ownWrites(reading)).toContainEqual(
				expect.objectContaining({
					property: "size",
					via: [{ identifier: "host" }],
					fromLinkedRecord: true,
				}),
			);
		});

		it("reads the name and the owner of the case above as writes of its `case_name` and `owner_id` through the link", async () => {
			// HQ's build writes `parent/name` as the parent's `case_name` and
			// `parent/owner_id` as its owner (`XFormCaseBlock.add_case_updates`), and
			// `case-reserved-words.json` holds neither; Nova holds each as a write
			// through `via` (`CASE_FACETS_THROUGH_INDEX`).
			for (const [key, property] of [
				["name", "case_name"],
				["owner_id", "owner_id"],
			] as const) {
				const reading = await readCases(app([visit], [household]), {
					edit: (json) => {
						withChild(json);
						const update = actionsOf(json).update_case.update as Record<
							string,
							unknown
						>;
						update[`parent/${key}`] = { question_path: "/data/other" };
					},
				});
				expect(codes(reading), key).not.toContain(
					`${F}/update-key-name-or-owner-id-through-an-index-segment`,
				);
				expect(codes(reading), key).not.toContain(
					`${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`,
				);
				expect(
					ownWrites(reading)
						.filter((one) => one.via !== undefined)
						.map((one) => one.property),
					key,
				).toEqual([property]);
			}
		});
	});

	describe("a child case", () => {
		function child(extra: Record<string, unknown>) {
			return (json: AppJson) => {
				actionsOf(json).subcases = [
					{
						doc_type: "OpenSubCaseAction",
						case_type: "patient",
						name_update: { question_path: "/data/other" },
						case_properties: {},
						condition: { type: "always" },
						close_condition: { type: "never" },
						relationship: "child",
						...extra,
					},
				] as never;
			};
		}

		it("reads `reference_id: parent` as the link `parent`, and records the respelling", async () => {
			const reading = await readCases(app([visit]), {
				edit: child({ reference_id: "parent" }),
			});
			const create = reading.forms[0]?.form.caseOperations?.find(
				(one) => one.action === "create",
			);
			expect(create?.links?.[0]).toMatchObject({
				identifier: "parent",
				relationship: "child",
			});
			expect(create?.placement).toEqual({
				kind: "basic",
				slot: "subcase",
				index: 0,
			});
			expect(codes(reading)).toEqual([]);
		});

		it("reads a close beside the create, sharing its place", async () => {
			const reading = await readCases(app([visit]), {
				edit: child({ close_condition: { type: "always" } }),
			});
			const operations = reading.forms[0]?.form.caseOperations ?? [];
			const create = operations.find((one) => one.action === "create");
			const close = operations.find((one) => one.action === "close");
			expect(close?.target).toEqual({ kind: "op", opUuid: create?.uuid });
			expect(close?.placement).toBeUndefined();
		});

		it("reads a follow-up's child case in a menu that loads a data registry's case as inert, with its update and close", async () => {
			const reading = await readCases(app([visit]), {
				edit: (json) => {
					child({ close_condition: { type: "never" } })(json);
					actionsOf(json).close_case = {
						doc_type: "FormAction",
						condition: { type: "always", doc_type: "FormActionCondition" },
					};
					const module = json.modules[0] as Record<string, unknown>;
					module.search_config = {
						...(module.search_config as Record<string, unknown>),
						properties: [{ name: "q", label: { en: "Q" } }],
						data_registry: "registry",
						data_registry_workflow: "load_case",
					};
				},
			});
			const claimed = entries(reading);
			expect(claimed).toContain(
				`${F}/update-case-close-case-on-a-requires-case-form-that-does-not`,
			);
			expect(claimed).toContain(
				`${F}/subcases-on-such-a-form-in-an-app-that-does-not-share-cases-or`,
			);
			expect(
				reading.forms[0]?.form.caseOperations?.some(
					(one) => one.action === "create" || one.action === "close",
				) ?? false,
			).toBe(false);
		});

		it("refuses an extension and a property key holding `/`, and reads `edit` with the flag on as onlyIfChanged", async () => {
			const extension = await readCases(app([visit]), {
				edit: child({ relationship: "extension" }),
			});
			expect(codes(extension)).toContain(
				`${F}/subcases-relationship-extension`,
			);
			const slash = await readCases(app([visit]), {
				edit: child({
					case_properties: { "parent/x": { question_path: "/data/notes" } },
				}),
			});
			expect(codes(slash)).toContain(
				`${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`,
			);
			// HQ's reserved words hold the hyphenated `date-opened` and `external-id` too, which
			// Nova's name grammar takes apart from its own spelling: HQ's build refuses either.
			for (const key of ["date-opened", "external-id"]) {
				const reserved = await readCases(app([visit]), {
					edit: child({
						case_properties: { [key]: { question_path: "/data/notes" } },
					}),
				});
				expect(codes(reserved), key).toContain(
					`${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`,
				);
			}
			const edit = await readCases(app([visit]), {
				saveOnlyEditedApplied: true,
				edit: child({
					case_properties: {
						x: { question_path: "/data/notes", update_mode: "edit" },
					},
				}),
			});
			expect(codes(edit)).toEqual([]);
			expect(
				edit.forms[0]?.form.caseOperations?.find(
					(one) => one.action === "create",
				)?.writes,
			).toMatchObject([{ property: "x", onlyIfChanged: true }]);
			const owner = await readCases(app([visit]), {
				saveOnlyEditedApplied: true,
				edit: child({
					case_properties: {
						owner_id: { question_path: "/data/notes", update_mode: "edit" },
					},
				}),
			});
			expect(codes(owner)).toEqual([]);
			expect(
				owner.forms[0]?.form.caseOperations?.find(
					(one) => one.action === "create",
				),
			).toMatchObject({ ownerOnlyIfChanged: true });
		});
	});
});

describe("each use of a basic action claimed under its own row", () => {
	it("refuses a key `FormActions` does not declare", async () => {
		const reading = await readCases(app([visit]), {
			edit: (json) => {
				(actionsOf(json) as Record<string, unknown>).hand_written = {
					x: 1,
				};
			},
		});
		expect(codes(reading)).toContain(`${F}/any-other-undeclared-key`);
	});

	it("claims the `name`, `owner_id`, `category` and `state` keys under their own rows", async () => {
		const reading = await readCases(app([visit]), {
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					unknown
				>;
				update.name = { question_path: "/data/other" };
				update.owner_id = { question_path: "/data/other" };
				update.category = { question_path: "/data/other" };
			},
		});
		const claimed = entries(reading);
		expect(claimed).toContain(`${F}/update-key-name`);
		expect(claimed).toContain(`${F}/update-key-owner-id`);
		expect(claimed).toContain(
			`${F}/update-keys-location-id-hq-user-id-category-state`,
		);
		expect(claimed).toContain(`${F}/update-case-update-property-question`);
	});

	it("claims a key in Nova's grammar that no row above names under its own class, at the update map", async () => {
		const reading = await readCases(app([visit]));
		const ascii = [...reading.ctx.close().claims.records()].filter(
			(one) =>
				one.entry ===
				`${F}/update-key-whose-characters-after-the-ascii-first-are-all-core-s`,
		);
		expect(
			ascii.map(({ where, key, standing }) => ({ where, key, standing })),
		).toEqual([
			{
				where: "/modules/0/forms/0/actions/update_case/update",
				key: "schema:UpdateCaseAction.update",
				standing: "held",
			},
		]);
		// `name` and `owner_id` stand under their own rows, never under the key's class.
		const named = await readCases(app([visit]), {
			edit: (json) => {
				const update = actionsOf(json).update_case.update as Record<
					string,
					unknown
				>;
				update.name = { question_path: "/data/other" };
			},
		});
		expect(
			[...named.ctx.close().claims.records()].filter(
				(one) =>
					one.entry ===
					`${F}/update-key-whose-characters-after-the-ascii-first-are-all-core-s`,
			),
		).toHaveLength(1);
	});

	it("counts a writer with no preload at `case_preload`'s default, and none on a form that writes nothing", async () => {
		const writer = `${F}/a-writer-question-with-no-case-preload-update-only`;
		// HQ's own default, which its Case Management page saves where no question loads the case.
		const writes = await readCases(app([visit]), {
			edit: (json) => {
				delete (actionsOf(json) as Record<string, unknown>).case_preload;
			},
		});
		expect(
			[...writes.ctx.close().claims.records()]
				.filter((one) => one.entry === writer)
				.map(({ where, key }) => ({ where, key })),
		).toEqual([
			{ where: "/modules/0/forms/0/actions/case_preload", key: null },
		]);
		const none = await readCases(
			app([
				{
					name: "Look",
					type: "followup",
					fields: [f({ kind: "text", id: "seen" })],
				},
			]),
		);
		expect(entries(none)).not.toContain(writer);
	});

	it("claims a write through a date-and-time question's sibling under that row", async () => {
		const reading = await readCases(
			app([
				{
					name: "Visit",
					type: "followup",
					fields: [
						f({
							kind: "datetime",
							id: "seen_at",
							caseWrite: { caseType: "patient", property: "seen_at" },
						}),
					],
				},
			]),
		);
		expect(codes(reading)).toEqual([]);
		expect(entries(reading)).toContain(
			`${F}/update-from-a-date-and-time-question-through-a-hidden-sibling`,
		);
	});

	it("holds an ordinary own case name written directly by a datetime answer", async () => {
		const retained = JSON.parse(
			readFileSync("proof/hq-apps/hq-case-management/app-source.json", "utf8"),
		) as { body: AppJson | string };
		const raw =
			typeof retained.body === "string"
				? (JSON.parse(retained.body) as AppJson)
				: retained.body;
		const actions = raw.modules[0].forms[3].actions as {
			update_case: { update: Record<string, unknown> };
		};
		actions.update_case.update.name = {
			doc_type: "ConditionalCaseUpdate",
			question_path: "/data/seen_at",
			update_mode: "always",
		};
		const reading = await readCasesOfBody(raw);
		if (reading.whole?.kind !== "read")
			throw new Error(JSON.stringify(reading.whole));
		const doc = reading.whole.draft.doc;
		const candidate = doc.formOrder[doc.moduleOrder[0]][3];
		expect(planPlacements(doc, candidate).inexpressible).toEqual([]);
		holdWhole(reading);

		expect(entries(reading)).toContain(
			`${F}/a-datetime-question-s-day-as-the-case-name`,
		);
	});

	it.each([
		["the registration's own case", "head_name"],
		["the registration's child case", "first_member"],
	] as const)(
		"holds the calendar day of a date and time naming %s",
		async (_named, question) => {
			const retained = JSON.parse(
				readFileSync(
					"proof/hq-apps/hq-case-management/app-source.json",
					"utf8",
				),
			) as { body: AppJson | string };
			const raw =
				typeof retained.body === "string"
					? (JSON.parse(retained.body) as AppJson)
					: retained.body;
			const registration = raw.modules[0].forms[0] as unknown as {
				unique_id: string;
			};
			const attachments = raw._attachments as Record<string, string>;
			const source = `${registration.unique_id}.xml`;
			const typed = `nodeset="/data/${question}" type="xsd:string"`;
			expect(attachments[source]).toContain(typed);
			attachments[source] = attachments[source].replace(
				typed,
				`nodeset="/data/${question}" type="xsd:dateTime"`,
			);
			const reading = await readCasesOfBody(raw);
			if (reading.whole?.kind !== "read")
				throw new Error(JSON.stringify(reading.whole));
			holdWhole(reading);
			expect(entries(reading)).toContain(
				`${F}/a-datetime-question-s-day-as-the-case-name`,
			);
			const doc = reading.whole.draft.doc;
			const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
			expect(planPlacements(doc, formUuid).inexpressible).toEqual([]);
			const fieldUuid = Object.values(doc.fields).find(
				(field) =>
					field.id === question && doc.fieldParent[field.uuid] === formUuid,
			)?.uuid;
			if (fieldUuid === undefined) throw new Error(`No ${question} question`);
			expect(doc.fields[fieldUuid]?.kind).toBe("datetime");
			const created = doc.forms[formUuid].caseOperations?.find((one) =>
				question === "head_name"
					? one.action === "own"
					: one.action === "create",
			);
			expect(created).toMatchObject({
				placement: { kind: "basic" },
				name: {
					kind: "format-date",
					pattern: "%Y-%m-%d",
					date: {
						kind: "date-coerce",
						value: { kind: "term", term: { kind: "field", uuid: fieldUuid } },
					},
				},
			});
			// The action names the question itself, whose untyped leaf keeps
			// its day, and HQ's build requires it, as Nova does.
			const plan = planFormCaseWire(doc, formUuid);
			if (plan.kind !== "basic") throw new Error("Expected a basic form");
			const actions = plan.actions;
			expect(
				question === "head_name"
					? actions.open_case.name_update.question_path
					: actions.subcases[0]?.name_update.question_path,
			).toBe(`/data/${question}`);
			expect(caseCreateNameFields(doc, formUuid).has(fieldUuid)).toBe(true);
			// Splitting the question for Web Apps names the case from the joined
			// value at the same path.
			const declaration = reading.whole.draft.declaration;
			if (declaration.kind !== "choices")
				throw new Error("Expected platform choices");
			const split = declaration.choices.find((choice) => choice.split);
			if (!split) throw new Error("Expected the date and time split");
			const verdict = mutationCommitVerdict(
				doc,
				split.mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const splitPlan = planFormCaseWire(verdict.nextDoc, formUuid);
			if (splitPlan.kind !== "basic") throw new Error("Expected a basic form");
			expect(
				question === "head_name"
					? splitPlan.actions.open_case.name_update.question_path
					: splitPlan.actions.subcases[0]?.name_update.question_path,
			).toBe(`/data/${question}`);
		},
	);

	it.each([false, true])(
		"holds a capture link saved to either record, linked = %s",
		async (linked) => {
			const VISIT = testUuid("hq-shapes-visit");
			const PICTURE = testUuid("hq-shapes-picture");
			const doc = buildDoc(
				{
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							forms: [
								{
									uuid: "hq-shapes-visit",
									name: "Visit",
									type: "followup",
									fields: [f({ kind: "image", id: "picture", uuid: PICTURE })],
								},
							],
						},
					],
				},
				(built) => {
					built.forms[VISIT] = {
						...built.forms[VISIT],
						caseOperations: [
							{
								uuid: testUuid("hq-shapes-own"),
								id: "patient",
								action: "own",
								writes: [
									{
										property: "picture_link",
										value: term({ kind: "capture-link", field: PICTURE }),
										...(linked && {
											via: [{ identifier: "parent" }],
											fromLinkedRecord: true,
										}),
									},
								],
							} as CaseOperation,
						],
					} as never;
				},
			);
			const reading = await readCases(doc, {
				expand: {
					attachmentTarget: {
						origin: "https://india.commcarehq.org",
						domain: "clinic",
					},
				},
			});
			expect(codes(reading)).toEqual([]);
			expect(entries(reading)).toContain(
				`${F}/capture-link-write-a-hidden-value-whose-calculate-builds-hq-s`,
			);
			if (reading.whole?.kind !== "read")
				throw new Error(JSON.stringify(reading.whole));
			const read = reading.whole.draft.doc;
			const form = read.forms[read.formOrder[read.moduleOrder[0]][0]];
			expect(form.caseOperations?.[0]?.writes?.[0]).toMatchObject({
				property: "picture_link",
				value: { kind: "term", term: { kind: "capture-link" } },
				...(linked && {
					via: [{ identifier: "parent" }],
					fromLinkedRecord: true,
				}),
			});
			holdWhole(reading);
		},
	);

	it("records the respelling of `update_case.condition: never` on a registration", async () => {
		const reading = await readCases(app([registration]), {
			edit: (json) => {
				nameQuestionDirectly(json);
				actionsOf(json).update_case = {
					doc_type: "UpdateCaseAction",
					update: {},
					condition: { type: "never", doc_type: "FormActionCondition" },
				};
			},
		});
		expect(codes(reading)).toEqual([]);
		expect(reading.ctx.facts.sameStateRewrites).toContainEqual(
			expect.objectContaining({
				entry: `${F}/update-case-condition-never-on-a-registration-form`,
				register: "case-settings-respelled",
			}),
		);
	});
});

describe("a basic form's actions accepted by re-emission, leaving out what the build never reads", () => {
	/** The `unrecognized` findings a whole reading raises at a form's case actions. */
	function actionDifferences(reading: Awaited<ReturnType<typeof readMenusOf>>) {
		return codesOf(reading).filter(
			(code) =>
				code.startsWith("unrecognized:schema:FormActions.") ||
				code === "unrecognized:schema:Form.actions",
		);
	}

	it("holds a survey whose close is active in a menu with a case type: HQ builds no case block", async () => {
		const survey: FormSpec = {
			name: "Survey",
			type: "survey",
			fields: [f({ kind: "text", id: "q" })],
		};
		const reading = await readMenusOf(app([visit, survey]), (json) => {
			const actions = json.modules[0]?.forms[1]?.actions as Record<
				string,
				unknown
			>;
			actions.close_case = {
				doc_type: "FormAction",
				condition: { type: "always", doc_type: "FormActionCondition" },
			};
		});
		expect(actionDifferences(reading)).toEqual([]);
		expect(
			reading.outcome.claims.counts[
				`${F}/form-requires-none-with-close-case-active-and-no-open-in-a-module-with-a`
			],
		).toBeGreaterThan(0);
	});

	it("reads a follow-up whose close is active in a menu that selects several cases as a follow-up: HQ's build closes nothing there", async () => {
		const several = buildDoc({
			appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					caseListConfig: caseListOf(
						[plainColumn(testUuid("several-close-name"), "case_name", "Name")],
						{ selection: { kind: "multiple", maximum: 10 } },
					),
					forms: [
						{
							name: "Visit",
							type: "followup",
							fields: [f({ kind: "text", id: "done" })],
						},
					],
				},
			],
		});
		for (const condition of [
			{ type: "always", doc_type: "FormActionCondition" },
			{
				type: "if",
				question: "/data/done",
				answer: "yes",
				operator: "=",
				doc_type: "FormActionCondition",
			},
		]) {
			const reading = await readMenusOf(several, (json) => {
				const actions = json.modules[0]?.forms[0]?.actions as Record<
					string,
					unknown
				>;
				actions.close_case = { doc_type: "FormAction", condition };
			});
			expect(codesOf(reading)).toEqual([]);
			const form = Object.values(reading.doc?.forms ?? {})[0];
			expect(form?.type).toBe("followup");
			expect(form?.closeCondition).toBeUndefined();
			expect(form?.ownClosePlacement).toBeUndefined();
			expect(
				reading.outcome.claims.counts[
					`${F}/update-case-close-case-on-a-requires-case-form-that-does-not`
				],
			).toBeGreaterThan(0);
		}
	});

	it("holds an open action active on a form that requires a case: HQ's build never reads it", async () => {
		const reading = await readMenusOf(app([visit]), (json) => {
			const actions = json.modules[0]?.forms[0]?.actions as Record<
				string,
				unknown
			>;
			actions.open_case = {
				doc_type: "OpenCaseAction",
				name_update: { question_path: "/data/other" },
				external_id: null,
				condition: { type: "always", doc_type: "FormActionCondition" },
			};
		});
		expect(actionDifferences(reading)).toEqual([]);
		expect(
			reading.outcome.claims.counts[
				`${F}/open-case-active-on-a-requires-case-form`
			],
		).toBeGreaterThan(0);
	});

	it("claims a write through the date-and-time join under its row, once the join is bound", async () => {
		const DATE = testUuid("join-date");
		const TIME = testUuid("join-time");
		const read = (uuid: string): Expression => term(formField(uuid as never));
		const joined: FormSpec = {
			name: "Visit",
			type: "followup",
			fields: [
				f({ kind: "date", id: "seen_on", uuid: DATE }),
				f({ kind: "time", id: "seen_time", uuid: TIME }),
				f({
					kind: "hidden",
					id: "seen_at",
					calculate: clockKeepingJoin(read(DATE), read(TIME)),
					caseWrite: { caseType: "patient", property: "seen_at" },
				}),
			],
		};
		const reading = await readMenusOf(app([joined]));
		expect(actionDifferences(reading)).toEqual([]);
		expect(
			reading.outcome.claims.counts[
				`${F}/update-through-the-date-and-time-join-of-a-date-and-a-time`
			],
		).toBeGreaterThan(0);
		// A Hidden Value that calculates anything else writes under the question path's own row.
		const other = await readMenusOf(
			app([
				{
					name: "Visit",
					type: "followup",
					fields: [
						f({ kind: "date", id: "seen_on", uuid: DATE }),
						f({
							kind: "hidden",
							id: "seen_at",
							calculate: {
								kind: "date-coerce",
								value: {
									kind: "format-date",
									pattern: "%Y-%m-%dT%H:%M:%S.%3%Z",
									date: read(DATE),
								},
							},
							caseWrite: { caseType: "patient", property: "seen_at" },
						}),
					],
				},
			]),
		);
		expect(
			other.outcome.claims.counts[
				`${F}/update-through-the-date-and-time-join-of-a-date-and-a-time`
			],
		).toBeUndefined();
	});
});

describe("one cause, one finding, at a basic form's case actions", () => {
	/** Every finding a whole reading raises at the first form's case actions. */
	function atActions(reading: Awaited<ReturnType<typeof readMenusOf>>) {
		return codesOf(reading).filter(
			(code) =>
				code.startsWith(`${F}/`) ||
				code.startsWith("unrecognized:schema:FormActions.") ||
				code.startsWith("unrecognized:schema:ConditionalCaseUpdate.") ||
				code === "unrecognized:schema:Form.actions",
		);
	}

	it.each([
		["n名字", `${F}/basic-update-key-with-an-unaddressable-uncased-letter`],
		["aⅣ", `${F}/basic-update-key-with-a-roman-numeral`],
		// Formplayer's lexer reads a Georgian letter, Android API 23's does not, and
		// Web Apps saves no non-ASCII case element: no worker writes it.
		["aა", `${F}/update-key-holding-a-non-ascii-core-name-character`],
		[
			"note½",
			`${F}/update-key-holding-a-character-validate-property-accepts-that-is`,
		],
	])(
		"attributes a basic update of %s to its own name class once",
		async (key, entry) => {
			const reading = await readMenusOf(app([visit]), (json) => {
				const update = actionsOf(json as AppJson).update_case.update as Record<
					string,
					unknown
				>;
				update[key] = { question_path: "/data/other" };
			});
			expect(atActions(reading)).toEqual([entry]);
		},
	);

	it.each([
		["estado_é", "always", "basic-update-key-with-an-accented-latin-name"],
		["estado_é", "edit", "basic-update-key-with-an-accented-latin-name"],
		["aЖ", "edit", "basic-update-key-with-a-cyrillic-letter"],
		["größe", "always", "basic-update-key-with-an-accented-latin-name"],
	])(
		"keeps the Android Basic mapping of %s in %s mode",
		async (key, update_mode, entry) => {
			const android = produce(app([visit]), (doc) => {
				doc.appSettings.runsOnlyOn = "android";
			});
			const reading = await readMenusOf(android, (json) => {
				const update = actionsOf(json as AppJson).update_case.update as Record<
					string,
					unknown
				>;
				update[key] = { question_path: "/data/other", update_mode };
			});
			expect(atActions(reading)).toEqual([]);
			expect(reading.outcome.kind).toBe("read");
			if (reading.outcome.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			expect(reading.outcome.claims.counts[`${F}/${entry}`]).toBeGreaterThan(0);
			expect(
				Object.values(
					reading.outcome.draft.doc.forms,
				)[0].caseOperations?.flatMap((operation) => operation.writes ?? []),
			).toContainEqual(expect.objectContaining({ property: key }));
		},
	);

	it("refuses a key with one trailing newline once, which HQ's grammar takes and its build cannot write", async () => {
		// `validate_property`'s `re.match` with a closing `$` takes the newline, and HQ's build
		// then makes the key the update's element (`xform.py::make_case_elem`), which lxml
		// refuses as no tag name.
		const reading = await readMenusOf(app([visit]), (json) => {
			const update = actionsOf(json as AppJson).update_case.update as Record<
				string,
				unknown
			>;
			update["notes\n"] = { question_path: "/data/other" };
		});
		expect(atActions(reading)).toEqual([
			`${F}/update-key-holding-a-character-validate-property-accepts-that-is`,
		]);
	});

	it.each(["always", "edit"] as const)(
		"keeps an Android-readable secondary Basic property mapping in %s mode",
		async (update_mode) => {
			const android = produce(app([visit]), (doc) => {
				doc.appSettings.runsOnlyOn = "android";
			});
			const read = await readMenusOf(android, (json) => {
				const action = actionsOf(json as AppJson).update_case;
				const updates = action.update as Record<string, unknown>;
				updates.az = { question_path: "/data/other", update_mode: "always" };
				updates.aЖ = { question_path: "/data/other", update_mode };
			});
			if (read.outcome.kind !== "read")
				throw Error(JSON.stringify(read.findings));
			const form = Object.values(read.outcome.draft.doc.forms)[0];
			const own = form.caseOperations?.find(({ action }) => action === "own");
			expect(own?.placement).toMatchObject({ kind: "basic", slot: "own" });
			expect(own?.writes?.map(({ property }) => property)).toEqual([
				"notes",
				"az",
				"aЖ",
			]);
		},
	);

	it.each([
		"relative path",
		"inactive open case",
		"phone input",
		"competing absolute trigger",
		"competing relative trigger",
		"competing trigger with a bind alias",
		"competing trigger with a Vellum path",
	] as const)(
		"checks the source mapping the same way for ASCII and Cyrillic with a %s",
		async (control) => {
			const source =
				control === "phone input"
					? {
							...visit,
							fields: [
								visit.fields[0],
								f({ kind: "text", id: "other", keypad: "numbers" }),
							],
						}
					: visit;
			const android = produce(app([source]), (doc) => {
				doc.appSettings.runsOnlyOn = "android";
			});
			const read = (key: string) =>
				readMenusOfUnheld(android, (json) => {
					const actions = actionsOf(json as AppJson);
					const updates = actions.update_case.update as Record<string, unknown>;
					const mapping = {
						question_path: "/data/other",
						update_mode: "always",
					};
					if (control === "inactive open case") {
						Object.assign(actions.open_case, { name_update: mapping });
					}
					if (control.startsWith("competing")) {
						const attachments = json._attachments as Record<string, string>;
						for (const [name, xml] of Object.entries(attachments)) {
							attachments[name] = xml.replace(
								"</h:body>",
								control === "competing relative trigger"
									? '<trigger ref="other"/></h:body>'
									: control === "competing trigger with a bind alias"
										? '<trigger bind="notes" ref="/data/other"/></h:body>'
										: control === "competing trigger with a Vellum path"
											? '<trigger ref="/data/notes" vellum:ref="/data/other"/></h:body>'
											: '<trigger ref="/data/other"/></h:body>',
							);
						}
					}
					updates[key] = {
						question_path:
							control === "relative path" ? "other" : "/data/other",
						update_mode: "edit",
					};
				});
			const ascii = await read("aZ");
			const reading = await read("aЖ");
			expect(reading.outcome.defects).toEqual([]);
			if (!control.startsWith("competing"))
				expect(unrecognizedOf(reading.findings)).toEqual([]);
			expect(atActions(reading)).toEqual(atActions(ascii));
			expect(reading.outcome.kind).toBe(ascii.outcome.kind);
			if (reading.outcome.kind === "read")
				expect(
					Object.values(
						reading.outcome.draft.doc.forms,
					)[0].caseOperations?.flatMap((operation) => operation.writes ?? []),
				).toContainEqual(expect.objectContaining({ property: "aЖ" }));
		},
	);

	it("refuses a child case's key outside Nova's grammar under the row HQ's build gives it, once", async () => {
		// A child's keys pass the same grammar (`check_case_properties`' subcase names, a
		// `re.match` with a closing `$`), and HQ's build writes each as the child block's
		// element (`xform.py::make_case_elem`).
		for (const [key, entry] of [
			[
				"notes\n",
				`${F}/update-key-holding-a-character-validate-property-accepts-that-is`,
			],
			[
				"n½",
				`${F}/update-key-holding-a-character-validate-property-accepts-that-is`,
			],
			["n名字", `${F}/update-key-holding-a-non-ascii-core-name-character`],
		] as const) {
			const reading = await readMenusOf(app([visit]), (json) => {
				actionsOf(json as AppJson).subcases = [
					{
						doc_type: "OpenSubCaseAction",
						case_type: "patient",
						name_update: { question_path: "/data/other" },
						case_properties: { [key]: { question_path: "/data/notes" } },
						condition: { type: "always" },
						close_condition: { type: "never" },
					},
				] as never;
			});
			expect(atActions(reading), key).toEqual([entry]);
			expect(reading.outcome.defects, key).toEqual([]);
		}
	});

	it("refuses a key whose index step is outside HQ's grammar as a key HQ's build refuses, once", async () => {
		// `check_case_properties` holds the whole key to the grammar, index steps included:
		// no other index path, which Nova might come to read.
		const reading = await readMenusOf(app([visit]), (json) => {
			const update = actionsOf(json as AppJson).update_case.update as Record<
				string,
				unknown
			>;
			update["pa+rent/size"] = { question_path: "/data/other" };
		});
		expect(atActions(reading)).toEqual([
			`${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`,
		]);
	});

	it("accepts the whole form with a host write and no destination type hint", async () => {
		const reading = await readMenusOf(app([visit]), (json) => {
			const update = actionsOf(json as AppJson).update_case.update as Record<
				string,
				unknown
			>;
			update["host/size"] = { question_path: "/data/other" };
		});
		expect(atActions(reading)).toEqual([]);
		expect(reading.outcome.kind).toBe("read");
	});

	it("refuses a child case's extension and its key holding `/` each once", async () => {
		const reading = await readMenusOf(app([visit]), (json) => {
			actionsOf(json as AppJson).subcases = [
				{
					doc_type: "OpenSubCaseAction",
					case_type: "patient",
					name_update: { question_path: "/data/other" },
					case_properties: { "parent/x": { question_path: "/data/notes" } },
					condition: { type: "always" },
					close_condition: { type: "never" },
					relationship: "extension",
				},
			] as never;
		});
		expect([...atActions(reading)].sort()).toEqual(
			[
				`${F}/subcases-relationship-extension`,
				`${F}/update-key-failing-hq-s-grammar-or-in-case-reserved-words-json`,
			].sort(),
		);
	});

	it("refuses a conditional registration whose question the form no longer has", async () => {
		const reading = await readMenusOf(app([registration]), (json) => {
			(
				actionsOf(json as AppJson).open_case as Record<string, unknown>
			).condition = {
				type: "if",
				question: "/data/gone",
				answer: "yes",
				operator: "=",
				doc_type: "FormActionCondition",
			};
		});
		expect(atActions(reading)).toEqual([
			`${F}/update-path-naming-no-question-in-the-form-in-an-active-action`,
		]);
	});

	it("keeps an inactive child action and its name, writes and index settings", async () => {
		const KID = testUuid("never-kid");
		const CODE = testUuid("never-code");
		const NOTE = testUuid("never-note");
		const VISIT = testUuid("never-visit");
		const doc = buildDoc(
			{
				caseTypes: [
					{ name: "patient", properties: [] },
					{
						name: "visit",
						parent_type: "patient",
						properties: [{ name: "note", label: "Note" }],
					},
				],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						forms: [
							{
								uuid: "never-visit",
								name: "Visit",
								type: "followup",
								fields: [
									f({ kind: "text", id: "kid", uuid: KID }),
									f({ kind: "text", id: "code", uuid: CODE }),
									f({ kind: "text", id: "note", uuid: NOTE }),
								],
							},
						],
					},
					{ name: "Visits", caseType: "visit", forms: [] },
				],
			},
			(draft) => {
				draft.forms[VISIT] = {
					...draft.forms[VISIT],
					caseOperations: [
						{ uuid: testUuid("never-own"), id: "patient", action: "own" },
						{
							uuid: testUuid("never-create"),
							id: "visit",
							action: "create",
							caseType: "visit",
							target: { kind: "new" },
							name: term(formField(KID)),
							writes: [
								{ property: "external_id", value: term(formField(CODE)) },
								{ property: "note", value: term(formField(NOTE)) },
							],
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									target: { kind: "session" },
									relationship: "child",
								},
							],
						},
					] as CaseOperation[],
				} as never;
			},
		);
		// Nova's own export of the child reads back with no finding.
		expect(codesOf(await readMenusOf(doc))).toEqual([]);
		const subcase = (json: AppJson) => {
			const [only] = actionsOf(json).subcases as unknown as Record<
				string,
				unknown
			>[];
			if (only === undefined) throw new Error("The form opens one child.");
			const properties = only.case_properties as Record<string, unknown>;
			if (!("external_id" in properties))
				throw new Error("The export writes the child's external id.");
			only.condition = { type: "never", doc_type: "FormActionCondition" };
			return only;
		};
		const edits: Record<string, (json: AppJson) => void> = {
			never: (json) => {
				subcase(json);
			},
			"never, an extension of a host": (json) => {
				const only = subcase(json);
				only.relationship = "extension";
				only.reference_id = "host";
			},
			"never, its name read from the question itself": (json) => {
				const only = subcase(json);
				only.name_update = {
					question_path: "/data/kid",
					update_mode: "always",
				};
			},
		};
		for (const [label, edit] of Object.entries(edits)) {
			const reading = await readMenusOf(doc, (json) => edit(json as AppJson));
			if (label === "never, an extension of a host") {
				// The Case Management editor saves this action as a child
				// (native inactive-action export proof in test_remaining_save_to_case).
				expect(codesOf(reading)).toEqual([
					"forms-and-case-writes/subcases-relationship-extension",
				]);
				continue;
			}
			expect(reading.findings, label).toEqual([]);
			if (reading.outcome.kind !== "read") throw new Error(label);
			const held = Object.values(reading.outcome.draft.doc.forms).find(
				(form) => form.name === "Visit",
			);
			const create = held?.caseOperations?.find(
				(operation) => operation.action === "create",
			);
			expect(create, label).toMatchObject({
				condition: { kind: "match-none" },
				placement: { kind: "basic", slot: "subcase", index: 0 },
				links: [
					{
						identifier: "parent",
						relationship: "child",
						targetType: "patient",
					},
				],
			});
		}
	});

	it("refuses a child case's close on a question the form no longer has", async () => {
		const reading = await readMenusOf(app([visit]), (json) => {
			actionsOf(json as AppJson).subcases = [
				{
					doc_type: "OpenSubCaseAction",
					case_type: "patient",
					name_update: { question_path: "/data/other" },
					case_properties: {},
					condition: { type: "always" },
					close_condition: {
						type: "if",
						question: "/data/gone",
						answer: null,
						operator: "boolean_true",
					},
					relationship: "child",
				},
			] as never;
		});
		expect(atActions(reading)).toEqual([
			`${F}/update-path-naming-no-question-in-the-form-in-an-active-action`,
		]);
	});
});

describe("a save to the case above, read back from Nova's own emission", () => {
	const VISIT = testUuid("via-visit");
	const SIZE = testUuid("via-size");

	/** Members chosen under their household, whose visit saves the household's size. */
	function membersOfHouseholds(step: {
		identifier: "parent";
		throughCaseType?: string;
	}): BlueprintDoc {
		const built = buildDoc(
			{
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "size", label: "Size", data_type: "int" }],
					},
					{ name: "member", parent_type: "household", properties: [] },
				],
				modules: [
					{
						uuid: "via-households",
						name: "Households",
						caseType: "household",
						forms: [
							{
								name: "Register",
								type: "registration",
								fields: [
									f({
										kind: "text",
										id: "name",
										caseWrite: { caseType: "household", property: "case_name" },
									}),
								],
							},
						],
					},
					{
						name: "Members",
						caseType: "member",
						parentCaseModuleUuid: "via-households",
						forms: [
							{
								uuid: "via-visit",
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "int", id: "size", uuid: SIZE })],
							},
						],
					},
				],
			},
			(doc) => {
				doc.forms[VISIT] = {
					...doc.forms[VISIT],
					caseOperations: [
						{
							uuid: testUuid("via-own"),
							id: "member",
							action: "own",
							writes: [
								{
									property: "size",
									value: term(formField(SIZE)),
									via: [step],
								},
							],
						} as CaseOperation,
					],
				} as never;
			},
		);
		return built;
	}

	function viaOf(doc: BlueprintDoc | undefined): unknown {
		const visitForm = Object.values(doc?.forms ?? {}).find(
			(form) => form.name === "Visit",
		);
		return visitForm?.caseOperations?.find((one) => one.action === "own")
			?.writes?.[0]?.via;
	}

	it("reads the step typed with the household it reaches, and raises nothing", async () => {
		for (const step of [
			{ identifier: "parent" as const },
			{ identifier: "parent" as const, throughCaseType: "household" },
		]) {
			const doc = membersOfHouseholds(step);
			const reading = await readMenusOf(doc);
			expect(codesOf(reading)).toEqual([]);
			expect(viaOf(reading.doc)).toEqual([
				{ identifier: "parent", throughCaseType: "household" },
			]);
			// The canonical row returns the same member of the pair from the authored document.
			const canon = READER_CANONICAL_CHOICES.find(
				(one) => one.id === "write-via-steps-are-typed",
			);
			expect(viaOf(canon?.apply(doc))).toEqual(viaOf(reading.doc));
		}
	});
});

describe("a key HQ's server stores apart from a case's properties, wherever a basic form writes it", () => {
	// HQ's build writes every action's keys from a question that is not an upload as
	// elements of its case block's `<update>` (`xform.py::XFormCaseBlock.add_case_updates`,
	// for the own case, a case above it, the worker's record and a child case), and HQ's
	// server stores `location_id` as the case's location and copies `hq_user_id` to its
	// external id wherever a block holds them (`update_strategy.py::_apply_update_action`).
	// Nova writes both as HQ's server stores them, so a reading holds each as a write of its
	// key, but `hq_user_id` on the worker's record, which HQ's user-case sync keeps in step.

	/** Every finding a whole reading raises at a form's case actions. */
	function atActions(reading: Awaited<ReturnType<typeof readMenusOf>>) {
		return codesOf(reading).filter(
			(code) =>
				code.startsWith(`${F}/`) ||
				code.startsWith("unrecognized:schema:FormActions.") ||
				code.startsWith("unrecognized:schema:OpenSubCaseAction.") ||
				code.startsWith("unrecognized:schema:ConditionalCaseUpdate.") ||
				code === "unrecognized:schema:Form.actions",
		);
	}

	/** The stored map of Nova's own export holding `from`, its key renamed `to`. */
	function renameKey(
		map: Record<string, unknown> | undefined,
		from: string,
		to: string,
	): void {
		if (map === undefined || !(from in map))
			throw new Error(`The export writes the key ${from}.`);
		map[to] = map[from];
		delete map[from];
	}

	const SIZE = testUuid("diverted-size");
	const KID_NAME = testUuid("diverted-kid-name");

	/** An image question every site's form holds and writes nothing from. */
	const photo = () => f({ kind: "image", id: "photo" });
	const withPhoto = (form: FormSpec): FormSpec => ({
		...form,
		fields: [...(form.fields ?? []), photo()],
	});

	/** Members chosen under their household, whose visit saves the household's size. */
	function aboveDoc(): BlueprintDoc {
		const VISIT = testUuid("diverted-visit");
		return buildDoc(
			{
				caseTypes: [
					{
						name: "household",
						properties: [{ name: "size", label: "Size", data_type: "int" }],
					},
					{ name: "member", parent_type: "household", properties: [] },
				],
				modules: [
					{
						uuid: "diverted-households",
						name: "Households",
						caseType: "household",
						forms: [
							{
								name: "Register",
								type: "registration",
								fields: [
									f({
										kind: "text",
										id: "name",
										caseWrite: { caseType: "household", property: "case_name" },
									}),
								],
							},
						],
					},
					{
						name: "Members",
						caseType: "member",
						parentCaseModuleUuid: "diverted-households",
						forms: [
							{
								uuid: "diverted-visit",
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "int", id: "size", uuid: SIZE }), photo()],
							},
						],
					},
				],
			},
			(doc) => {
				doc.forms[VISIT] = {
					...doc.forms[VISIT],
					caseOperations: [
						{
							uuid: testUuid("diverted-own"),
							id: "member",
							action: "own",
							writes: [
								{
									property: "size",
									value: term(formField(SIZE)),
									via: [{ identifier: "parent", throughCaseType: "household" }],
								},
							],
						} as CaseOperation,
					],
				} as never;
			},
		);
	}

	/** A follow-up that opens a child case writing `size`. */
	function childDoc(): BlueprintDoc {
		const VISIT = testUuid("diverted-child-visit");
		return buildDoc(
			{
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						forms: [
							{
								uuid: "diverted-child-visit",
								name: "Visit",
								type: "followup",
								fields: [
									f({ kind: "text", id: "kid", uuid: KID_NAME }),
									f({ kind: "int", id: "size", uuid: SIZE }),
									photo(),
								],
							},
						],
					},
				],
			},
			(doc) => {
				doc.forms[VISIT] = {
					...doc.forms[VISIT],
					caseOperations: [
						{
							uuid: testUuid("diverted-child-own"),
							id: "patient",
							action: "own",
						},
						{
							uuid: testUuid("diverted-create"),
							id: "patient_1",
							action: "create",
							caseType: "patient",
							target: { kind: "new" },
							name: term(formField(KID_NAME)),
							writes: [{ property: "size", value: term(formField(SIZE)) }],
							links: [
								{
									identifier: "parent",
									targetType: "patient",
									target: { kind: "session" },
									relationship: "child",
								},
							],
						},
					] as CaseOperation[],
				} as never;
			},
		);
	}

	const SITES: readonly {
		readonly where: string;
		readonly doc: () => BlueprintDoc;
		/** The key Nova's export writes, and the key the edit names in its place. */
		readonly from: string;
		readonly to: (key: string) => string;
		readonly map: (json: AppJson) => Record<string, unknown> | undefined;
	}[] = [
		{
			where: "the form's own case",
			doc: () => app([withPhoto(visit)]),
			from: "notes",
			to: (key) => key,
			map: (json) =>
				actionsOf(json).update_case?.update as Record<string, unknown>,
		},
		{
			where: "the case above it",
			doc: aboveDoc,
			from: "parent/size",
			to: (key) => `parent/${key}`,
			map: (json) =>
				actionsOf(json, 1).update_case?.update as Record<string, unknown>,
		},
		{
			where: "the worker's record",
			doc: () => app([withPhoto(workerVisit)]),
			from: "mood",
			to: (key) => key,
			map: (json) =>
				actionsOf(json).usercase_update?.update as Record<string, unknown>,
		},
		{
			where: "a child case",
			doc: childDoc,
			from: "size",
			to: (key) => key,
			map: (json) => {
				const [subcase] = actionsOf(json).subcases as unknown as Record<
					string,
					unknown
				>[];
				return subcase?.case_properties as Record<string, unknown>;
			},
		},
	];

	/** Every property a case operation of the reading's document writes. */
	function writtenProperties(doc: BlueprintDoc | undefined): string[] {
		return Object.values(doc?.forms ?? {}).flatMap((form) =>
			(form.caseOperations ?? []).flatMap((operation) =>
				(operation.writes ?? []).map((write) => write.property),
			),
		);
	}

	for (const site of SITES)
		it(`reads \`location_id\` and \`hq_user_id\` written to ${site.where} as writes of those keys`, async () => {
			for (const key of ["location_id", "hq_user_id"]) {
				const stored = site.to(key);
				const reading = await readMenusOf(site.doc(), (json) =>
					renameKey(site.map(json as AppJson), site.from, stored),
				);
				expect(reading.outcome.defects, key).toEqual([]);
				expect(atActions(reading), key).toEqual([]);
				expect(writtenProperties(reading.doc), key).toContain(key);
			}
		});

	// HQ's build writes a key whose question is an `<upload>` into the block's
	// `<attachment>`, not its `<update>` (`XFormCaseBlock.add_case_updates` over
	// `is_attachment`), so HQ's server neither stores it as the case's location nor
	// copies it to the external id: such a write is the upload question's row alone.
	const UPLOAD = `${F}/update-from-an-upload-question-attachment-mode`;
	for (const site of SITES)
		it(`reads \`location_id\` and \`hq_user_id\` from an upload question written to ${site.where} as the upload question's write, as any key from one reads`, async () => {
			/** The stored map with the export's key renamed `to` and read from the image question. */
			const fromPhoto = (to: string) => (json: unknown) => {
				const map = site.map(json as AppJson);
				if (to !== site.from) renameKey(map, site.from, to);
				(map?.[to] as Record<string, unknown>).question_path = "/data/photo";
			};
			// The pair: the export's own key read from the image question.
			const plain = await readMenusOf(site.doc(), fromPhoto(site.from));
			expect(atActions(plain)).toEqual([UPLOAD]);
			expect(plain.outcome.defects).toEqual([]);
			for (const key of ["location_id", "hq_user_id"]) {
				const stored = site.to(key);
				const reading = await readMenusOf(site.doc(), fromPhoto(stored));
				expect(atActions(reading), key).toEqual([UPLOAD]);
				expect(reading.outcome.defects, key).toEqual([]);
				expect(
					reading.findings.find((one) => one.code === UPLOAD)?.detail?.name,
					key,
				).toBe(key);
				expect(reading.doc, key).toBeUndefined();
			}
		});
});
