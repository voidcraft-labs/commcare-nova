/**
 * Incremental maintenance is compared with a fresh build after admitted edits.
 * Both paths share extraction, so this proves maintenance consistency; explicit
 * independently named edges in referenceIndex.test.ts own extraction correctness.
 * Every run is reproducible: fixture and command identities depend only on the
 * supplied seed/steps. Changed-edge counters compare values, never Immer identity.
 */
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { buildReferenceIndex } from "@/lib/doc/referenceIndex";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseOperationWrite,
	canonicalProseTemplate,
	caseWriteKeyOf,
	type ProsePart,
	plainColumn,
	sameCaseWriteKey,
	type Uuid,
} from "@/lib/domain";
import {
	eq,
	formField,
	literal,
	neq,
	prop,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { assertAdmittedDoc } from "./admittedDoc";

const MODULE = testUuid("index-fuzz-module");
const FORM = testUuid("index-fuzz-form");
const A = testUuid("index-fuzz-a");
const B = testUuid("index-fuzz-b");
const WATCHER = testUuid("index-fuzz-watcher");
const SELECT = testUuid("index-fuzz-select");
const OPTION = testUuid("index-fuzz-option");
const EXTRA_OPTION = testUuid("index-fuzz-extra-option");
const TEMPORARY = testUuid("index-fuzz-temporary");
const OPERATION = testUuid("index-fuzz-operation");
const OWN = testUuid("index-fuzz-own");
const COLUMN = testUuid("index-fuzz-column");

/** A calculated value that reads one answer and one property of the form's
 * case, so its edges are its own and no reference part's. */
function readingValue(fieldUuid: Uuid, property: string): ProsePart {
	return {
		kind: "value",
		expression: neq(formField(fieldUuid), {
			kind: "form-case",
			caseType: "patient",
			property,
		}),
	};
}

function seedDoc(): BlueprintDoc {
	const built = buildDoc({
		caseTypes: [
			{
				name: "household",
				properties: [
					{ name: "village", label: proseText("village"), data_type: "text" },
				],
			},
			{
				name: "patient",
				parent_type: "household",
				properties: ["metric_a", "metric_b", "metric_out"].map((name) => ({
					name,
					label: proseText(name),
					data_type: "text",
				})),
			},
		],
		modules: [
			{
				uuid: MODULE,
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					columns: [plainColumn(COLUMN, "case_name", "Name")],
					searchInputs: [],
					filter: eq(prop("patient", "metric_a"), literal("yes")),
				},
				forms: [
					{
						uuid: FORM,
						name: "Visit",
						type: "followup",
						fields: [
							f({ uuid: A, kind: "text", id: "a" }),
							f({ uuid: B, kind: "text", id: "b" }),
							f({
								uuid: WATCHER,
								kind: "text",
								id: "watcher",
								relevant: neq(formField(A), literal("")),
							}),
							f({
								uuid: SELECT,
								kind: "single_select",
								id: "choice",
								optionsSource: {
									kind: "inline",
									options: [
										{ uuid: OPTION, value: "base", label: proseText("Base") },
										{
											uuid: testUuid("second-base-option"),
											value: "second",
											label: proseText("Second"),
										},
									],
								},
							}),
						],
					},
				],
			},
		],
	});
	const doc = editDoc(built, (doc) => {
		doc.forms[FORM].caseOperations = [
			{
				uuid: OWN,
				id: "patient",
				action: "own",
				writes: [{ property: "metric_a", value: term(formField(A)) }],
			},
			{
				uuid: OPERATION,
				id: "record_metric",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "metric_out", value: term(formField(A)) }],
			},
		];
	});
	assertAdmittedDoc(doc);
	const refIndex = buildReferenceIndex(doc);
	return editDoc(doc, (doc) => {
		doc.refIndex = refIndex;
	});
}

const kinds = [
	"relevant",
	"label",
	"writer",
	"filter",
	"option",
	"temporary",
	"operation",
] as const;
type Kind = (typeof kinds)[number];
type Op = { kind: Kind; pick: number };
const opArb = fc.record({
	kind: fc.constantFrom(...kinds),
	pick: fc.integer({ min: 0, max: 2 }),
});

function lower(doc: BlueprintDoc, { kind, pick }: Op): Mutation[] {
	const fieldUuid = pick === 0 ? A : B;
	const property = pick === 0 ? "metric_a" : "metric_b";
	const otherField = pick === 0 ? B : A;
	const otherProperty = pick === 0 ? "metric_b" : "metric_a";
	switch (kind) {
		case "relevant":
			return [
				{
					kind: "updateField",
					uuid: WATCHER,
					targetKind: "text",
					patch: {
						relevant:
							pick === 2 ? null : neq(formField(fieldUuid), literal("")),
					},
				},
			];
		case "label":
			return [
				{
					kind: "updateField",
					uuid: WATCHER,
					targetKind: "text",
					patch: {
						label:
							pick === 2
								? proseText("No references")
								: canonicalProseTemplate([
										{ kind: "field-ref", uuid: fieldUuid },
										{ kind: "text", text: " reads " },
										{ kind: "case-ref", caseType: "patient", property },
										{ kind: "text", text: " beside " },
										readingValue(otherField, otherProperty),
									]),
					},
				},
			];
		case "writer": {
			// The own case saves `a` to `metric_a`, to the household's
			// `village` through `via`, or nowhere.
			const desired: CaseOperationWrite | undefined =
				pick === 0
					? { property: "metric_a", value: term(formField(A)) }
					: pick === 1
						? {
								property: "village",
								value: term(formField(A)),
								via: [{ identifier: "parent" }],
							}
						: undefined;
			const own = doc.forms[FORM].caseOperations?.find(
				(operation) => operation.uuid === OWN,
			);
			const current = own?.writes ?? [];
			const patch = (
				caseOperationPatch: Extract<
					Mutation,
					{ kind: "updateForm" }
				>["caseOperationPatch"],
			): Mutation => ({
				kind: "updateForm",
				uuid: FORM,
				patch: {},
				caseOperationPatch,
			});
			return [
				...current
					.filter(
						(write) =>
							desired === undefined ||
							!sameCaseWriteKey(caseWriteKeyOf(write), caseWriteKeyOf(desired)),
					)
					.map((write) =>
						patch({
							operation: "remove-write",
							uuid: OWN,
							key: caseWriteKeyOf(write),
						}),
					),
				...(desired === undefined ||
				current.some((write) =>
					sameCaseWriteKey(caseWriteKeyOf(write), caseWriteKeyOf(desired)),
				)
					? []
					: [patch({ operation: "add-write", uuid: OWN, value: desired })]),
			];
		}
		case "filter":
			return [
				{
					kind: "setCaseListMeta",
					uuid: MODULE,
					patch: {
						filter:
							pick === 2 ? null : eq(prop("patient", property), literal("yes")),
					},
				},
			];
		case "option": {
			const field = doc.fields[SELECT];
			if (
				field.kind !== "single_select" ||
				field.optionsSource.kind !== "inline"
			)
				throw new Error("inline select missing");
			const exists = field.optionsSource.options.some(
				(option) => option.uuid === EXTRA_OPTION,
			);
			if (pick === 2)
				return exists
					? [{ kind: "removeOption", fieldUuid: SELECT, uuid: EXTRA_OPTION }]
					: [];
			const label = canonicalProseTemplate([
				{ kind: "case-ref", caseType: "patient", property },
				{ kind: "text", text: " or " },
				readingValue(otherField, otherProperty),
			]);
			return [
				...(!exists
					? [
							{
								kind: "addOption" as const,
								fieldUuid: SELECT,
								option: {
									uuid: EXTRA_OPTION,
									value: "extra",
									label: proseText("Before edit"),
								},
								after: OPTION,
							},
						]
					: []),
				{
					kind: "updateOption",
					fieldUuid: SELECT,
					uuid: EXTRA_OPTION,
					option: { uuid: EXTRA_OPTION, value: "extra", label },
				},
			];
		}
		case "temporary":
			return doc.fields[TEMPORARY] === undefined
				? [
						{
							kind: "addField",
							parentUuid: FORM,
							field: {
								uuid: TEMPORARY,
								kind: "text",
								id: "temporary",
								label: canonicalProseTemplate([
									{ kind: "case-ref", caseType: "patient", property },
								]),
								relevant: neq(formField(fieldUuid), literal("")),
							},
						},
					]
				: [{ kind: "removeField", uuid: TEMPORARY }];
		case "operation":
			return [
				{
					kind: "updateForm",
					uuid: FORM,
					patch: {},
					caseOperationPatch: {
						operation: "update-write",
						uuid: OPERATION,
						key: { property: "metric_out" },
						patch: {
							value:
								pick === 2
									? term(literal("constant"))
									: term(formField(fieldUuid)),
						},
					},
				},
			];
	}
}

describe("reference-index maintenance across admitted mutation sequences", () => {
	// Every generated batch is committed and its index rebuilt from nothing:
	// seconds on a shared CI runner.
	it("equals a fresh build after every generated batch and changes edges in every generated family", async () => {
		const changed = new Map<Kind, number>(kinds.map((kind) => [kind, 0]));
		const initial = seedDoc();
		await fc.assert(
			fc.property(fc.array(opArb, { minLength: 1, maxLength: 18 }), (ops) => {
				let doc = initial;
				for (const op of ops) {
					const mutations = lower(doc, op);
					const verdict = mutationCommitVerdict(
						doc,
						mutations,
						LOOKUP_CONTEXT_UNAVAILABLE,
					);
					expect(
						verdict.ok,
						JSON.stringify({
							op,
							findings: verdict.ok ? [] : verdict.findings,
						}),
					).toBe(true);
					const next = produce(doc, (draft) => {
						applyMutations(draft, mutations);
					});
					expect(next.refIndex).toEqual(buildReferenceIndex(next));
					if (!isDeepStrictEqual(next.refIndex, doc.refIndex))
						changed.set(op.kind, (changed.get(op.kind) ?? 0) + 1);
					doc = next;
				}
			}),
			{ numRuns: 80, seed: 20260611 },
		);
		for (const kind of kinds)
			expect(
				changed.get(kind),
				`no actual edge transition for ${kind}`,
			).toBeGreaterThan(0);
	}, 30_000);
});
