/**
 * Form writes to a worker case across Basic, Advanced, and Save to Case.
 * These readers must preserve exact case keys and keep them separate from
 * worker profile definitions. Managed and structural keys retain their
 * respective findings or dedicated case facets.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { sharedWorkerRepeat } from "@/lib/__tests__/sharedWorkerRepeat";
import {
	moveCaseOperationMutation,
	planCaseOperationUpdate,
} from "@/lib/doc/caseOperationMutations";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import {
	hydratePersistedBlueprint,
	toPersistableDoc,
} from "@/lib/doc/fieldParent";
import { withIdentityMoves } from "@/lib/doc/identityMoves";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc, CaseOperation, Uuid } from "@/lib/domain";
import { entryDatumSupplies } from "@/lib/domain/entryDatumSupplies";
import { eq, formField, idOf, literal, term } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import { usercaseCaseType } from "@/lib/domain/usercase";
import {
	advancedFixture,
	OP,
	read,
} from "../../../__tests__/advancedPlacementFixture";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { canonDocument } from "../../canon";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp } from "./heldReading";

const WORKER =
	"forms-and-case-writes/a-write-of-the-worker-s-record-to-a-key-no-worker-property-takes";
const BESIDE =
	"questions/a-savetocase-update-of-commcare-user-beside-another-update-of-the-worker-s-record";
/** The worker property each export writes, renamed in the source to each key. */
const WRITTEN = "zz_worker_note";
const PROPERTY = testUuid("worker-keys-property") as Uuid;
const FORM = testUuid("worker-keys-form");
const NOTE = testUuid("worker-keys-note");

/** `doc` declaring the worker property its write saves to. */
function declared(doc: BlueprintDoc): BlueprintDoc {
	return produce(doc, (draft) => {
		draft.userProperties = {
			[PROPERTY]: { uuid: PROPERTY, slug: WRITTEN, label: "Note" },
		};
		draft.userPropertyOrder = [PROPERTY];
	});
}

/** A follow-up of patients that writes the worker's record: in HQ's basic
 *  `usercase_update` without a condition, in a Save to Case block of
 *  `commcare-user` under a write condition. */
function basicApp(conditional: boolean): BlueprintDoc {
	const worker: CaseOperation = {
		uuid: testUuid("worker-keys-update"),
		id: "worker",
		action: "update",
		caseType: "commcare-user",
		target: { kind: "worker-record" },
		writes: [
			{
				property: WRITTEN,
				value: term(formField(NOTE)),
				...(conditional && {
					condition: eq(term(formField(NOTE)), literal("yes")),
				}),
			},
		],
	};
	return declared(
		buildDoc(
			{
				appId: "app-1",
				caseTypes: [{ name: "patient", properties: [] }],
				modules: [
					{
						name: "Patients",
						caseType: "patient",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
						forms: [
							{
								uuid: "worker-keys-form",
								name: "Visit",
								type: "followup",
								fields: [f({ kind: "text", id: "note", uuid: NOTE })],
							},
						],
					},
				],
			},
			(built) => {
				built.forms[FORM] = {
					...built.forms[FORM],
					caseOperations: [worker],
				} as never;
			},
		),
	);
}

/** An advanced follow-up of members that loads the worker's record by
 *  `usercase` and writes it. */
function advancedApp(): BlueprintDoc {
	return declared(
		advancedFixture({
			formType: "followup",
			menu: "members",
			operations: (): CaseOperation[] => [
				{
					uuid: OP("own"),
					id: "member",
					action: "own",
					writes: [{ property: "age", value: read("age") }],
				},
				{
					uuid: OP("worker"),
					id: "commcare_user",
					action: "update",
					caseType: "commcare-user",
					target: { kind: "worker-record" },
					writes: [{ property: WRITTEN, value: read("name") }],
				},
			],
		}).doc,
	);
}

/** The export of `doc` with the written key named `key` in the form's source
 *  and in the app JSON, as a save in CommCare HQ writes both. */
async function readWith(doc: BlueprintDoc, key: string) {
	const body = exportedBody(doc, {
		xml: (xml) => xml.replaceAll(WRITTEN, key),
		modules: (modules) =>
			JSON.parse(JSON.stringify(modules).replaceAll(WRITTEN, key)) as Record<
				string,
				unknown
			>[],
	});
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				doc.appId,
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
	);
}

const OTHER = "zz_worker_other";
const OTHER_PROPERTY = testUuid("worker-keys-other") as Uuid;

/** `doc` whose write of the worker's record also saves its value to a second
 *  declared worker property, read with the two keys named `first` and
 *  `second` in the source. */
async function readWithTwo(doc: BlueprintDoc, first: string, second: string) {
	const both = produce(doc, (draft) => {
		draft.userProperties = {
			...draft.userProperties,
			[OTHER_PROPERTY]: { uuid: OTHER_PROPERTY, slug: OTHER, label: "Other" },
		} as never;
		draft.userPropertyOrder = [
			...(draft.userPropertyOrder ?? []),
			OTHER_PROPERTY,
		];
		for (const form of Object.values(draft.forms))
			for (const operation of form.caseOperations ?? [])
				if (
					operation.action !== "own" &&
					operation.target.kind === "worker-record"
				) {
					const [written] = operation.writes ?? [];
					if (written !== undefined)
						operation.writes?.push({ ...written, property: OTHER });
				}
	});
	const rename = (text: string) =>
		text.replaceAll(WRITTEN, first).replaceAll(OTHER, second);
	const body = exportedBody(both, {
		xml: rename,
		modules: (modules) =>
			JSON.parse(rename(JSON.stringify(modules))) as Record<string, unknown>[],
	});
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				both.appId,
				externalIdentityMap(both, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(both),
		}),
	);
}

const PATHS = [
	["usercase_update", () => basicApp(false)],
	["a Save to Case block of commcare-user", () => basicApp(true)],
	["the load auto-selected by usercase", advancedApp],
] as const;

const CASE_KEYS = [
	"first_name",
	"username",
	"hq_user_id",
	"team_note",
	"user_type",
	"commcare_role",
	"xml_note",
	"Status",
	`w${"x".repeat(127)}`,
	`w${"x".repeat(254)}`,
	"external_id",
];

describe("writing the worker's case", () => {
	for (const [path, app] of PATHS) {
		for (const key of CASE_KEYS)
			it(`keeps ${key.slice(0, 20)} (${key.length} characters) on the worker case in ${path}`, async () => {
				const outcome = await readWith(app(), key);
				expect(outcome.defects).toEqual([]);
				if (outcome.kind !== "read")
					throw new Error(JSON.stringify(outcome.findings));
				const read = outcome.draft.doc;
				const worker = Object.values(read.forms)
					.flatMap((form) => form.caseOperations ?? [])
					.find(
						(one) =>
							one.action !== "own" && one.target.kind === "worker-record",
					);
				expect(worker?.writes?.map((one) => one.property)).toEqual([key]);
				expect(
					Object.values(read.userProperties ?? {}).map((one) => one.slug),
				).not.toContain(key);
				if (key !== "external_id")
					expect(
						usercaseCaseType(read).properties.map(({ name }) => name),
					).toContain(key);
				const verdict = mutationCommitVerdict(
					read,
					[],
					LOOKUP_CONTEXT_UNAVAILABLE,
				);
				expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			});

		it(`reads \`location_id\` in ${path} as a worker detail the record keeps as its location`, async () => {
			// The location is a fixed text column whose write carries the text
			// guard Nova prints for it, so the source is one Nova printed writing
			// `location_id`, not a respelled key.
			const doc = hydratePersistedBlueprint(
				toPersistableDoc(
					JSON.parse(JSON.stringify(app()).replaceAll(WRITTEN, "location_id")),
				),
			);
			const outcome = await readWith(doc, "location_id");
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The write did not read.");
			const read = outcome.draft.doc;
			const worker = Object.values(read.forms)
				.flatMap((form) => form.caseOperations ?? [])
				.find(
					(one) => one.action !== "own" && one.target.kind === "worker-record",
				);
			expect(worker?.writes?.map((one) => one.property)).toEqual([
				"location_id",
			]);
			const verdict = mutationCommitVerdict(
				read,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		});
	}

	for (const [path, app] of PATHS)
		it(`keeps Region and region as separate case keys in ${path}`, async () => {
			const outcome = await readWithTwo(app(), "region", "Region");
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const names = usercaseCaseType(doc).properties.map(({ name }) => name);
			expect(names).toEqual(expect.arrayContaining(["region", "Region"]));
			const profileSlugs = Object.values(doc.userProperties ?? {}).map(
				({ slug }) => slug,
			);
			expect(profileSlugs).not.toContain("region");
			expect(profileSlugs).not.toContain("Region");
		});

	it.each([
		["owner_id", "owner"],
		["case_name", "rename"],
	] as const)(
		"reads a direct Save to Case %s as a worker-record facet",
		async (key, facet) => {
			const outcome = await readWith(basicApp(true), key);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(outcome.defects).toEqual([]);
			const change = Object.values(outcome.draft.doc.forms)
				.flatMap((form) => form.caseOperations ?? [])
				.find(
					(op) => op.action === "update" && op.target.kind === "worker-record",
				);
			expect(change).toMatchObject({
				action: "update",
				caseType: "commcare-user",
				[facet]: expect.any(Object),
			});
			expect(change?.writes ?? []).toEqual([]);
		},
	);

	it.each([
		["name", "rename"],
		["owner_id", "owner"],
	] as const)(
		"reads the Basic User Properties %s facet",
		async (key, facet) => {
			const outcome = await readWith(basicApp(false), key);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(outcome.defects).toEqual([]);
			const change = Object.values(outcome.draft.doc.forms)
				.flatMap((form) => form.caseOperations ?? [])
				.find(
					(op) => op.action === "update" && op.target.kind === "worker-record",
				);
			expect(change).toMatchObject({
				[facet]: expect.any(Object),
				placement: { kind: "basic", slot: "usercase" },
			});
			expect(change?.writes ?? []).toEqual([]);
		},
	);

	it("reads name and owner as Advanced worker case facets", async () => {
		for (const [name, facet] of [
			["name", "rename"],
			["owner_id", "owner"],
		] as const) {
			const outcome = await readWith(advancedApp(), name);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const operations = Object.values(outcome.draft.doc.forms).flatMap(
				(form) => form.caseOperations ?? [],
			);
			expect(operations).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						caseType: "commcare-user",
						[facet]: expect.any(Object),
					}),
				]),
			);
		}
	});

	it("reports a Save to Case block whose name row is reserved", async () => {
		const outcome = await readWith(basicApp(true), "name");
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).toEqual([WORKER]);
	});

	it("refuses a Save to Case block that retypes the worker's record", async () => {
		const outcome = await readWith(basicApp(true), "case_type");
		expect(outcome.defects).toEqual([]);
		expect(
			outcome.kind === "account" ? outcome.findings.map((one) => one.code) : [],
		).toEqual(["questions/a-savetocase-retype-of-the-worker-s-record"]);
	});
});

describe("operation-level execution of a Save to Case worker update", () => {
	const KIDS = testUuid("worker-keys-kids");
	const KID = testUuid("worker-keys-kid");
	function workerApp(update: Partial<CaseOperation>): BlueprintDoc {
		return declared(
			buildDoc(
				{
					appId: "app-1",
					caseTypes: [{ name: "patient", properties: [] }],
					modules: [
						{
							name: "Patients",
							caseType: "patient",
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
							forms: [
								{
									uuid: "worker-keys-form",
									name: "Visit",
									type: "followup",
									fields: [
										f({ kind: "text", id: "note", uuid: NOTE }),
										f({
											kind: "repeat",
											id: "kids",
											uuid: KIDS,
											children: [f({ kind: "text", id: "kid", uuid: KID })],
										}),
									],
								},
							],
						},
					],
				},
				(built) => {
					built.forms[FORM] = {
						...built.forms[FORM],
						caseOperations: [
							{
								uuid: testUuid("worker-keys-update"),
								id: "worker",
								action: "update",
								caseType: "commcare-user",
								target: { kind: "worker-record" },
								writes: [{ property: WRITTEN, value: term(formField(NOTE)) }],
								...update,
							} as CaseOperation,
						],
					} as never;
				},
			),
		);
	}

	it("keeps the root operation condition in its Save to Case block", async () => {
		const condition = eq(term(formField(NOTE)), literal("yes"));
		const doc = workerApp({ condition });
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const body = exportedBody(doc);
		expect(JSON.stringify(body)).toContain("nova_condition_worker");
		const outcome = await readWith(doc, WRITTEN);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const update = outcome.draft.doc.forms[FORM]?.caseOperations?.find(
			(operation) =>
				operation.action === "update" &&
				operation.target.kind === "worker-record",
		);
		expect(update?.condition).toEqual(condition);
	});

	it("stages the normal identity review when a published worker action gains a condition", () => {
		const doc = workerApp({ placement: { kind: "basic", slot: "usercase" } });
		const worker = doc.forms[FORM].caseOperations?.find(
			(operation) => operation.action === "update",
		);
		if (worker?.action !== "update")
			throw new Error("Expected the held worker update.");
		const edit = planCaseOperationUpdate(doc, FORM, {
			...worker,
			condition: eq(term(formField(NOTE)), literal("yes")),
		});
		if (!edit.ok) throw new Error(edit.reason);
		const planned = withIdentityMoves(doc, edit.mutations);
		expect(planned.moves).toHaveLength(1);
		const verdict = mutationCommitVerdict(
			doc,
			planned.batch,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});

	it("keeps a single update in the ordinary repeat and supplies no worker entry datum", async () => {
		const doc = workerApp({
			forEach: { repeat: KIDS },
			writes: [{ property: WRITTEN, value: term(formField(NOTE)) }],
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const body = exportedBody(doc);
		const [module] = body.modules as {
			forms: { actions?: { usercase_update?: { update?: object } } }[];
		}[];
		const [wireForm] = module.forms;
		expect(wireForm.actions?.usercase_update?.update).toEqual({});
		expect(JSON.stringify(body)).toContain("/data/kids/nova_operations/worker");
		expect(
			entryDatumSupplies(doc, {
				kind: "form",
				module: doc.moduleOrder[0],
				form: FORM,
			}).refs.map(({ ref }) => ref.kind),
		).not.toContain("worker-record");
		const outcome = await readWith(doc, WRITTEN);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.draft.doc.forms[FORM]?.caseOperations).toContainEqual(
			expect.objectContaining({
				target: { kind: "worker-record" },
				forEach: { repeat: KIDS },
				writes: [{ property: WRITTEN, value: term(formField(NOTE)) }],
			}),
		);
	});

	it("keeps a repeated worker write whose input comes from a conditional create in the same row", async () => {
		const createUuid = testUuid("repeated-worker-source-create");
		const condition = eq(term(formField(KID)), literal("keep"));
		const mixed = (dependent: boolean, guarded: boolean) =>
			produce(
				workerApp({
					forEach: { repeat: KIDS },
					writes: [
						{
							property: WRITTEN,
							value: dependent ? idOf(createUuid) : term(formField(KID)),
						},
					],
				}),
				(draft) => {
					draft.forms[FORM].caseOperations?.splice(-1, 0, {
						uuid: createUuid,
						id: "new_patient",
						action: "create",
						caseType: "patient",
						target: { kind: "new" },
						forEach: { repeat: KIDS },
						name: term(formField(KID)),
						...(guarded && { condition }),
					});
				},
			);
		for (const doc of [mixed(false, true), mixed(true, false)]) {
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		}
		const doc = mixed(true, true);
		const held = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		if (!held.ok) throw Error(JSON.stringify(held.findings));
		const read = await readWith(doc, WRITTEN);
		if (read.kind !== "read") throw Error(JSON.stringify(read.findings));
		expect(read.draft.doc.forms[FORM].caseOperations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ uuid: createUuid, condition }),
				expect.objectContaining({
					id: "worker",
					target: { kind: "worker-record" },
					forEach: { repeat: KIDS },
					writes: [{ property: WRITTEN, value: idOf(createUuid) }],
				}),
			]),
		);
	});

	it("keeps a repeated worker write beside an alias from an automatic worker load", () => {
		const selection = testUuid("repeated-worker-alias-selection");
		const aliasUuid = testUuid("repeated-worker-alias-change");
		const aliasPosition = testUuid("repeated-worker-alias-position");
		const mixed = (repeated: boolean) =>
			produce(
				workerApp(repeated ? { forEach: { repeat: KIDS } } : {}),
				(draft) => {
					draft.forms[FORM].caseSelections = [
						{
							uuid: testUuid("repeated-worker-primary-selection"),
							name: "Patient",
							tag: "patient",
							caseType: "patient",
							source: { kind: "choose", module: draft.moduleOrder[0] },
						},
						{
							uuid: selection,
							name: "Worker",
							tag: "worker",
							caseType: "commcare-user",
							source: { kind: "worker-record" },
						},
					];
					draft.fields[aliasPosition] = {
						kind: "case_change",
						uuid: aliasPosition,
						id: "worker_alias",
						operationUuid: aliasUuid,
					};
					draft.fieldOrder[FORM].push(aliasPosition);
					draft.forms[FORM].caseOperations?.push({
						uuid: aliasUuid,
						id: "worker_alias",
						action: "update",
						caseType: "commcare-user",
						placement: { kind: "save-to-case", path: ["worker_alias"] },
						target: {
							kind: "expression",
							expr: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection },
							}),
						},
						writes: [{ property: WRITTEN, value: term(literal("alias")) }],
					});
				},
			);
		const repeated = mutationCommitVerdict(
			mixed(true),
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(repeated.ok ? [] : repeated.findings).toEqual([]);
		const rootOnly = mutationCommitVerdict(
			mixed(false),
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(rootOnly.ok ? [] : rootOnly.findings).toEqual([]);
	});

	it("keeps a repeated worker write beside the update of the worker an entry that shares the form loads", () => {
		const { doc } = sharedWorkerRepeat(true);
		for (const shared of [sharedWorkerRepeat(false).doc, doc]) {
			const verdict = mutationCommitVerdict(
				shared,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		}
	});

	it("reads the repeated worker block back under the held entry beside the shared entry's worker update", async () => {
		const { doc, form, worker } = sharedWorkerRepeat(true, "app-1");
		const outcome = readHqApp(
			await inputFor(exportedBody(doc), {
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
			}),
			{ claims: "full" },
		);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.defects).toEqual([]);
		expect(outcome.draft.doc.forms[form]?.caseOperations).toContainEqual(
			expect.objectContaining({
				uuid: worker,
				target: { kind: "worker-record" },
				forEach: expect.anything(),
			}),
		);
		expect([...outcome.claims.records()]).toContainEqual(
			expect.objectContaining({ entry: BESIDE, standing: "held" }),
		);
		const readsOnly = sharedWorkerRepeat(false, "app-1").doc;
		const alone = readHqApp(
			await inputFor(exportedBody(readsOnly), {
				resolver: matchingResolver(
					readsOnly.appId,
					externalIdentityMap(readsOnly, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(readsOnly),
			}),
			{ claims: "full" },
		);
		if (alone.kind !== "read") throw new Error(JSON.stringify(alone.findings));
		expect([...alone.claims.records()].map((one) => one.entry)).not.toContain(
			BESIDE,
		);
	});

	it("still refuses the shared entry's change of the worker's name, owner or links", () => {
		const { doc, shared, own } = sharedWorkerRepeat(true);
		const renamed = produce(doc, (draft) => {
			const parent = draft.forms[draft.forms[shared].shadowOf?.form as Uuid];
			const operation = parent.caseOperations?.find((op) => op.uuid === own);
			if (operation?.action !== "own")
				throw new Error("Expected the own change");
			operation.name = term(literal("Renamed"));
		});
		const verdict = mutationCommitVerdict(
			renamed,
			[],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([
			expect.objectContaining({
				code: "CASE_OPERATION_TARGET_INVALID",
				location: expect.objectContaining({ formUuid: shared, field: own }),
				details: expect.objectContaining({
					reason: "worker-record-facet",
					facet: "name",
				}),
			}),
		]);
	});

	it("keeps the condition on an ordinary repeated worker change", async () => {
		const condition = eq(term(formField(NOTE)), literal("yes"));
		const doc = workerApp({
			forEach: { repeat: KIDS },
			condition,
			writes: [{ property: WRITTEN, value: term(formField(KID)) }],
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const outcome = await readWith(doc, WRITTEN);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		expect(outcome.draft.doc.forms[FORM]?.caseOperations).toContainEqual(
			expect.objectContaining({
				target: { kind: "worker-record" },
				forEach: { repeat: KIDS },
				condition,
			}),
		);
	});
});

/** Keep the separate authored and managed updates and their calculations.
 * The native witnesses check module processing order and the resulting value. */
describe("a Save to Case update of the worker's record beside another update of it", () => {
	function isWorkerUpdate(operation: CaseOperation) {
		return (
			operation.action === "update" && operation.target.kind === "worker-record"
		);
	}
	function conditionalUpdate(name: string, value: Expression): CaseOperation {
		return {
			uuid: testUuid(`worker-keys-${name}`),
			id: name,
			action: "update",
			caseType: "commcare-user",
			target: { kind: "worker-record" },
			writes: [
				{
					property: WRITTEN,
					value,
					condition: eq(value, literal("yes")),
				},
			],
		};
	}
	function withSecond(
		doc: BlueprintDoc,
		form: Uuid,
		second: CaseOperation,
	): BlueprintDoc {
		return produce(doc, (draft) => {
			draft.forms[form]?.caseOperations?.push(second as never);
		});
	}
	it("keeps separate root updates of disjoint worker properties", async () => {
		const property = "visit_seen";
		const propertyUuid = testUuid("worker-keys-second-property");
		const doc = produce(
			withSecond(basicApp(false), FORM, {
				uuid: testUuid("worker-keys-disjoint"),
				id: "disjoint",
				action: "update",
				caseType: "commcare-user",
				target: { kind: "worker-record" },
				writes: [{ property, value: term(literal("seen")) }],
			}),
			(draft) => {
				draft.userProperties ??= {};
				draft.userProperties[propertyUuid] = {
					uuid: propertyUuid,
					slug: property,
					label: "Seen",
				};
				draft.userPropertyOrder ??= [];
				draft.userPropertyOrder.push(propertyUuid);
			},
		);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const outcome = await readWith(doc, WRITTEN);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const workerWrites = outcome.draft.doc.forms[FORM]?.caseOperations
			?.filter(
				(operation) =>
					operation.action !== "own" &&
					operation.target.kind === "worker-record",
			)
			.flatMap(
				(operation) => operation.writes?.map((write) => write.property) ?? [],
			);
		expect(workerWrites).toHaveLength(2);
		expect(workerWrites).toEqual(expect.arrayContaining([WRITTEN, property]));
	});

	it("keeps a fixed root update before the optional Basic answer to the same worker property", async () => {
		const early: CaseOperation = {
			uuid: testUuid("worker-fixed-early"),
			id: "early",
			action: "update",
			caseType: "commcare-user",
			target: { kind: "worker-record" },
			placement: { kind: "save-to-case", path: ["nova_operations", "early"] },
			writes: [{ property: WRITTEN, value: term(literal("yes")) }],
		};
		const doc = produce(basicApp(false), (draft) => {
			const operations = draft.forms[FORM].caseOperations ?? [];
			const managed = operations.find((op) => op.action === "update");
			if (!managed) throw new Error("The form updates the worker record.");
			managed.placement = { kind: "basic", slot: "usercase" };
			operations.splice(operations.indexOf(managed), 0, early);
		});
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const outcome = await readWith(doc, WRITTEN);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const worker = outcome.draft.doc.forms[FORM]?.caseOperations?.filter(
			(operation) =>
				operation.action === "update" &&
				operation.target.kind === "worker-record",
		);
		expect(worker?.map(({ placement }) => placement?.kind)).toEqual([
			"save-to-case",
			"basic",
		]);
		expect(worker?.[0].writes?.[0].value).toEqual(term(literal("yes")));
		const canonical = canonDocument(doc);
		const expectedOrder = worker?.map(({ placement }) => placement?.kind);
		expect(
			canonical.forms[FORM].caseOperations
				?.filter(
					(operation) =>
						operation.action === "update" &&
						operation.target.kind === "worker-record",
				)
				.map(({ placement }) => placement?.kind),
		).toEqual(expectedOrder);
		const managed = doc.forms[FORM].caseOperations?.find(
			({ placement }) =>
				placement?.kind === "basic" && placement.slot === "usercase",
		);
		if (!managed) throw new Error("Expected the Basic worker update.");
		const reversed = moveCaseOperationMutation(doc, FORM, managed.uuid, 1);
		if (!reversed.ok) throw new Error("Expected a proposed reordering.");
		const reversedApp = mutationCommitVerdict(
			doc,
			reversed.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(reversedApp.ok).toBe(true);
		if (!reversedApp.ok)
			throw Error("Expected the native placement to determine execution.");
		const reopened = await readWith(reversedApp.nextDoc, WRITTEN);
		expect(reopened.kind).toBe("read");
		if (reopened.kind === "read")
			expect(
				reopened.draft.doc.forms[FORM].caseOperations
					?.filter(isWorkerUpdate)
					.map(({ placement }) => placement?.kind),
			).toEqual(expectedOrder);
	});

	const cases: readonly (readonly [string, () => BlueprintDoc])[] = [
		[
			"usercase_update beside a block",
			() =>
				withSecond(
					basicApp(false),
					FORM as Uuid,
					conditionalUpdate("worker_b", term(formField(NOTE))),
				),
		],
		[
			"two blocks",
			() =>
				withSecond(
					basicApp(true),
					FORM as Uuid,
					conditionalUpdate("worker_b", term(formField(NOTE))),
				),
		],
		[
			"the load auto-selected by usercase beside a block",
			() => {
				const doc = advancedApp();
				const form = Object.keys(doc.forms).find((uuid) =>
					(doc.forms[uuid as Uuid]?.caseOperations ?? []).some(
						(one) =>
							one.action !== "own" && one.target.kind === "worker-record",
					),
				) as Uuid;
				return withSecond(
					doc,
					form,
					conditionalUpdate("worker_b", read("name")),
				);
			},
		],
	];
	// Beside an Advanced action of the form itself on the worker's record, no
	// walk shows the two updates yet: the gate keeps both, and the reading
	// names the block not yet held.
	it("names a block beside the form's own Advanced load of the worker's record not yet held", async () => {
		const [, app] = cases[cases.length - 1] as (typeof cases)[number];
		const doc = app();
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const outcome = await readWith(doc, WRITTEN);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind === "read")
			throw Error("The reading held a pair no walk shows.");
		expect(outcome.findings.map(({ code }) => code)).toEqual([
			"questions/a-savetocase-update-of-commcare-user-beside-an-advanced-action-of-the-form-on-the-worker-s-record",
		]);
	});
	for (const [name, app] of cases.slice(0, -1))
		it(`keeps both updates of the same property for ${name}`, async () => {
			const doc = app();
			const formUuid = Object.values(doc.forms).find((form) =>
				form.caseOperations?.some(({ id }) => id === "worker_b"),
			)?.uuid;
			if (!formUuid) throw Error("Expected the form with both updates.");
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const outcome = await readWith(doc, WRITTEN);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw Error(JSON.stringify(outcome.findings));
			const updates =
				outcome.draft.doc.forms[formUuid].caseOperations?.filter(
					isWorkerUpdate,
				);
			expect(updates).toHaveLength(2);
			expect(
				updates?.flatMap(({ writes }) =>
					writes?.map(({ property }) => property),
				),
			).toEqual([WRITTEN, WRITTEN]);
			expect(
				updates?.find(({ id }) => id === "worker_b")?.writes?.[0]?.condition,
			).toBeDefined();
		});

	it("keeps distinct worker-record selection identities and the writes on each", async () => {
		const doc = advancedApp();
		const body = exportedBody(doc, {
			modules: (modules) =>
				modules.map((module) => ({
					...module,
					forms: (module.forms as Record<string, unknown>[]).map((form) => {
						const actions = form.actions as Record<string, unknown> | undefined;
						const loads = actions?.load_update_cases;
						const worker = Array.isArray(loads)
							? (loads as Record<string, unknown>[]).find(
									(load) => load.auto_select,
								)
							: undefined;
						return worker === undefined
							? form
							: {
									...form,
									actions: {
										...actions,
										load_update_cases: [
											...(loads as Record<string, unknown>[]),
											{ ...worker, case_tag: `${worker.case_tag}_2` },
										],
									},
								};
					}),
				})),
		});
		const outcome = await readHqApp(
			await inputFor(body, {
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
			}),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error("The app must retain both worker record choices.");
		const selections = Object.values(outcome.draft.doc.forms)
			.flatMap((form) => form.caseSelections ?? [])
			.filter((row) => row.source.kind === "worker-record");
		expect(selections).toHaveLength(2);
		expect(new Set(selections.map((row) => row.uuid)).size).toBe(2);
		const targets = Object.values(outcome.draft.doc.forms)
			.flatMap((form) => form.caseOperations ?? [])
			.flatMap((op) =>
				op.action === "update" &&
				op.target.kind === "expression" &&
				op.target.expr.kind === "term" &&
				op.target.expr.term.kind === "session-datum" &&
				op.target.expr.term.datum.kind === "form-selection"
					? [op.target.expr.term.datum.selection]
					: [],
			);
		expect(targets).toEqual(
			expect.arrayContaining(selections.map((row) => row.uuid)),
		);
	});
});

/**
 * A date-and-time question named straight by the worker's record's key: HQ's
 * build binds the leaf untyped, so a device keeps the day there. The reader
 * has to preserve that write alongside the date-and-time answer itself.
 */
describe("a date and time saved straight to the worker's record", () => {
	it("reads the calendar day write in the load auto-selected by usercase", async () => {
		const doc = advancedApp();
		let retyped = 0;
		const body = exportedBody(doc, {
			xml: (xml) => {
				const bind = /<bind [^>]*nodeset="\/data\/name"[^>]*\/>/.exec(xml)?.[0];
				if (bind === undefined) return xml;
				retyped += 1;
				return xml.replace(
					bind,
					bind.replace(/type="[^"]*"/, 'type="xsd:dateTime"'),
				);
			},
		});
		expect(retyped).toBe(1);
		const outcome = await readHqApp(
			await inputFor(body, {
				resolver: matchingResolver(
					doc.appId,
					externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
				),
				held: heldAppOf(doc),
			}),
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read") throw new Error(JSON.stringify(outcome));
		const imported = outcome.draft.doc;
		const name = Object.values(imported.fields).find(
			(field) => field.id === "name",
		);
		if (name?.kind !== "datetime")
			throw new Error("The clock answer did not read.");
		const writes = Object.values(imported.forms)
			.flatMap((form) => form.caseOperations ?? [])
			.filter(
				(op) => op.action === "update" && op.target.kind === "worker-record",
			)
			.flatMap((op) => op.writes ?? []);
		expect(writes).toEqual([
			expect.objectContaining({
				property: WRITTEN,
				value: { kind: "date-coerce", value: term(formField(name.uuid)) },
			}),
		]);
		const declaration = outcome.draft.declaration;
		const android =
			declaration.kind === "choices"
				? declaration.choices.find((choice) => choice.runsOnlyOn === "android")
				: undefined;
		if (android === undefined)
			throw new Error("The reading did not offer Android.");
		const verdict = mutationCommitVerdict(
			imported,
			android.mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});
});
