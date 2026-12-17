import { freeze } from "immer";
import { describe, expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { sharedWorkerRepeat } from "@/lib/__tests__/sharedWorkerRepeat";
import { CaptureSubmissionRejectedError } from "@/lib/case-store/errors";
import { identityLookupWireNaming } from "@/lib/commcare/lookup/naming";
import { devicePrimaryInstance } from "@/lib/commcare/xform/devicePrimaryInstance";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { type CaseOperation, NEW_APP_SETTINGS } from "@/lib/domain";
import {
	eq,
	formField,
	literal,
	matchAll,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { settledCopyOf } from "@/lib/domain/settled";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { sharedVisitEntries } from "../../../../proof/targeted/documents/sharedVisitEntries";
import { validateCaptureSubmissionProjection } from "../captureSubmissionValidation";
import {
	buildCaseOperationProgramFromDoc,
	buildSubmissionOperationProgram,
	submissionEnvelopeArgs,
} from "../caseDataBindingHelpers";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import { buildEngineInput } from "../engineInput";
import { FormEngine } from "../formEngine";
import type { ResolvedPreviewIdentity } from "../identity";
import {
	acceptanceDoc,
	conditionalCloseDoc,
	engineFor,
	ordinaryAuthorityDoc,
	ordinaryAuthorityMutation,
} from "./fixtures/submissionProgram";

const ACTOR = "worker-1";
const SESSION_CASE = "50000000-0000-0000-0000-000000000001";
const SECOND_SESSION_CASE = "50000000-0000-0000-0000-000000000002";
const ENTRY_KEY = "11111111-1111-4111-8111-111111111111";
const OP_ROOT = testUuid("60000000-0000-7000-8000-00000000a001");
const IDENTITY: ResolvedPreviewIdentity = {
	actorUserId: ACTOR,
	ownerId: ACTOR,
	session: {
		context: { userid: ACTOR, username: "ada" },
		user: { role: "supervisor" },
		userPropertySlugs: {},
	},
	usercase: { role: "supervisor" },
};

it("derives the exact fresh-case date overwrite only from the committed required question", () => {
	const source = testUuid("retype-projection-text");
	const date = testUuid("retype-projection-date");
	const update = testUuid("retype-projection-update");
	const built = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "kept", label: "Kept", data_type: "text" }],
			},
			{
				name: "visit",
				properties: [{ name: "kept", label: "Kept", data_type: "date" }],
			},
		],
		modules: [
			{
				name: "Survey",
				forms: [
					{
						name: "Capture date",
						type: "survey",
						fields: [
							f({ uuid: source, id: "written_text", kind: "text" }),
							f({
								uuid: date,
								id: "written_date",
								kind: "date",
								required: matchAll(),
							} as never),
						],
					},
				],
			},
		],
	});
	const formUuid = built.formOrder[built.moduleOrder[0]][0];
	const doc = editDoc(built, (doc) => {
		doc.forms[formUuid] = {
			...built.forms[formUuid],
			caseOperations: [
				{
					uuid: OP_ROOT,
					id: "created",
					action: "create",
					caseType: "patient",
					target: { kind: "new" },
					name: term(literal("Sample")),
					writes: [{ property: "kept", value: term(formField(source)) }],
				},
				{
					uuid: update,
					id: "retyped",
					action: "update",
					caseType: "patient",
					target: { kind: "op", opUuid: OP_ROOT },
					retype: "visit",
					writes: [{ property: "kept", value: term(formField(date)) }],
				},
			],
		};
	});
	const engine = engineFor(doc, formUuid);
	engine.setValue("/data/written_text", "blue");
	engine.setValue("/data/written_date", "2025-12-01");
	const build = (
		blueprint: typeof doc,
		form: FormEngine,
		device: ReturnType<typeof webAppsDevice>,
	) => {
		const mutation = form.computeSubmissionMutation({
			caseIds: [],
			entryKey: ENTRY_KEY,
		});
		return buildCaseOperationProgramFromDoc({
			blueprint,
			identity: IDENTITY,
			device,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
		}).program;
	};
	expect(
		build(doc, engine, webAppsDevice())?.operations.map(
			({ requiredDateRetypeProperty }) => requiredDateRetypeProperty,
		),
	).toEqual([undefined, "kept"]);
	const field = doc.fields[date];
	if (field?.kind !== "date") throw new Error("Expected the committed date.");
	const optional = editDoc(doc, (draft) => {
		draft.fields[date] = { ...field, required: undefined };
	});
	expect(
		build(optional, engine, webAppsDevice())?.operations.map(
			({ requiredDateRetypeProperty }) => requiredDateRetypeProperty,
		),
	).toEqual([undefined, undefined]);
	expect(
		build(optional, engine, webAppsDevice())?.operations.map(
			({ optionalDateRetypeProperty }) => optionalDateRetypeProperty,
		),
	).toEqual([undefined, "kept"]);

	const conditionalDate = editDoc(optional, (draft) => {
		draft.fields[date] = {
			...field,
			required: undefined,
			relevant: eq(formField(source), literal("Show date")),
		};
	});
	const conditionalEngine = engineFor(conditionalDate, formUuid);
	conditionalEngine.setValue("/data/written_text", "Show date");
	conditionalEngine.setValue("/data/written_date", "2025-12-01");
	const visible = build(conditionalDate, conditionalEngine, webAppsDevice());
	expect(visible?.operations[1]?.optionalDateRetypeProperty).toBe("kept");
	expect(visible?.scopes[0].iterations[0]?.formFields.get(date)).toBe(
		"2025-12-01",
	);
	conditionalEngine.setValue("/data/written_text", "Hide date");
	const hidden = build(conditionalDate, conditionalEngine, webAppsDevice());
	expect(hidden?.operations[1]?.optionalDateRetypeProperty).toBe("kept");
	expect(hidden?.scopes[0].iterations[0]?.formFields.get(date)).toBe("");
	expect(hidden?.scopes[0].iterations[0]?.absentFields?.has(date)).toBe(true);

	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(new Date(2026, 10, 27, 12));
		const nativeDay = "2026-11-27";
		const chosenDay = "2025-12-01";
		const datePath = "/data/written_date";
		const input = buildEngineInput(doc, formUuid, null);
		if (!input) throw new Error("Expected the committed survey entry.");
		const device = androidDevice();
		for (const selected of [undefined, chosenDay]) {
			const android = new FormEngine(
				input,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				{ device },
			);
			android.setValue("/data/written_text", "blue");
			android.enterScreen(datePath);
			expect(android.getState(datePath)).toMatchObject({
				value: "",
				androidPickerDay: nativeDay,
			});
			if (selected) android.setValue(datePath, selected);
			android.saveScreenAnswers();
			expect(android.validateScreen(datePath)).toBe(true);
			const program = build(doc, android, device);
			expect(program?.operations[1]?.requiredDateRetypeProperty).toBe("kept");
			const values = program?.scopes[0].iterations[0]?.formFields;
			expect(values?.get(source)).toBe("blue");
			expect(values?.get(date)).toBe(selected ?? nativeDay);
		}
	} finally {
		vi.useRealTimers();
	}
});

describe("automatic submission location", () => {
	it("records the entry fix separately from answers and refuses a fix outside the committed form or platform", async () => {
		const { doc, formUuid } = ordinaryAuthorityDoc();
		const mutation = ordinaryAuthorityMutation(doc, formUuid);
		const fix = { latitude: 12, longitude: -73, altitude: 7, accuracy: 4 };
		const requested = editDoc(doc, (draft) => {
			draft.forms[formUuid] = {
				...doc.forms[formUuid],
				captureLocation: true as const,
			};
		});
		const build = async (
			blueprint: typeof doc,
			device: ReturnType<typeof webAppsDevice>,
			locationFix?: typeof fix,
		) => {
			const submitted = {
				...mutation,
				...(locationFix !== undefined && { locationFix }),
			};
			const built = await buildSubmissionOperationProgram({
				appId: doc.appId,
				committedApp: { blueprint, mutation_seq: 2 },
				blueprintDigest: "b".repeat(64),
				identity: IDENTITY,
				device,
				lookupScope: {
					projectId: "local-project",
					actorId: ACTOR,
					role: "editor",
				},
				lookupTableSchemas: new Map(),
				mutation: submitted,
				projection: validateCaptureSubmissionProjection(submitted),
			});
			return submissionEnvelopeArgs(submitted, doc.appId, built);
		};
		expect(
			(await build(requested, androidDevice(), fix)).submissionLocation,
		).toEqual(fix);
		expect(
			(await build(requested, androidDevice())).submissionLocation,
		).toBeNull();
		expect(
			(await build(requested, webAppsDevice())).submissionLocation,
		).toBeNull();
		expect(await build(doc, androidDevice())).not.toHaveProperty(
			"submissionLocation",
		);
		await expect(build(requested, webAppsDevice(), fix)).rejects.toThrow(
			"device location",
		);
		await expect(build(doc, androidDevice(), fix)).rejects.toThrow(
			"device location",
		);
	});
});

it("authorizes the shared worker selection without executing its empty advanced load", () => {
	const { doc, form, shared, worker } = sharedWorkerRepeat(false);
	const build = (formUuid: typeof shared) => {
		const input = buildEngineInput(doc, formUuid, null);
		if (!input) throw new Error("Expected the committed follow-up entry");
		const mutation = new FormEngine(input).computeSubmissionMutation({
			caseIds: [SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		return buildCaseOperationProgramFromDoc({
			blueprint: doc,
			identity: IDENTITY,
			device: webAppsDevice(),
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
		});
	};
	const selected = build(shared);
	expect(selected.ordinaryAction).toMatchObject({
		kind: "followup",
		caseType: "commcare-user",
		caseIds: [SESSION_CASE],
	});
	expect(
		selected.program?.operations.map(({ operation }) => operation.uuid),
	).toEqual([worker]);
	expect(selected.program?.scopes[1]?.iterations).toEqual([]);
	expect(
		build(form).program?.operations.map(({ operation }) => operation.action),
	).toEqual(["own", "update"]);
});

describe("automatic submission location on a shared entry", () => {
	// A shared entry holds no location request of its own: whether a submission
	// carries the device's fix follows the form it opens.
	it("takes the fix where the form the entry opens asks for location, and refuses it where that form does not", async () => {
		const shared = hydratePersistedBlueprint(sharedVisitEntries().doc);
		const entry = Object.values(shared.forms).find(
			(form) => form.name === "Follow a referral",
		);
		if (!entry?.shadowOf) throw new Error("Expected the referral entry.");
		const parent = entry.shadowOf.form;
		const asking = editDoc(shared, (draft) => {
			draft.forms[parent] = {
				...shared.forms[parent],
				captureLocation: true as const,
			};
		});
		const fix = { latitude: 12, longitude: -73, altitude: 7, accuracy: 4 };
		const build = async (
			blueprint: typeof shared,
			locationFix?: typeof fix,
		) => {
			const input = buildEngineInput(blueprint, entry.uuid, null);
			if (!input) throw new Error("Expected the shared visit form.");
			const engine = new FormEngine(input);
			engine.setValue("/data/visit_note", "Reached at home");
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SECOND_SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			const submitted = {
				...mutation,
				...(locationFix !== undefined && { locationFix }),
			};
			const built = await buildSubmissionOperationProgram({
				appId: blueprint.appId,
				committedApp: { blueprint, mutation_seq: 2 },
				blueprintDigest: "b".repeat(64),
				identity: IDENTITY,
				device: androidDevice(),
				lookupScope: {
					projectId: "local-project",
					actorId: ACTOR,
					role: "editor",
				},
				lookupTableSchemas: new Map(),
				mutation: submitted,
				projection: validateCaptureSubmissionProjection(submitted),
			});
			return submissionEnvelopeArgs(submitted, blueprint.appId, built);
		};
		expect((await build(asking, fix)).submissionLocation).toEqual(fix);
		expect((await build(asking)).submissionLocation).toBeNull();
		expect(await build(shared)).not.toHaveProperty("submissionLocation");
		await expect(build(shared, fix)).rejects.toThrow("device location");
	});
});

describe("committed program input rejection", () => {
	it("builds every case change from the committed form, whatever case structure the client sends", () => {
		// The client names answers. A client that also names destinations, a
		// worker-record write or a close answer changes nothing the program
		// does: the own case, the child creates and the close all come from
		// the committed form.
		const { doc, formUuid } = ordinaryAuthorityDoc();
		const mutation = ordinaryAuthorityMutation(doc, formUuid);
		const build = (submitted: SubmissionMutation, committed = doc) =>
			buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: committed,
				mutation: submitted,
				projection: validateCaptureSubmissionProjection(submitted),
				identity: IDENTITY,
			});
		const built = build(mutation);
		const forged = {
			...mutation,
			primary: {
				caseType: "visit",
				caseName: "Forged",
				properties: { nickname: "The Countess" },
			},
			children: [{ caseType: "lab_result", properties: {} }],
			ordinaryChildBuckets: [{ caseType: "lab_result" }],
			usercase: { role: "admin" },
			closeConditionAnswers: { fieldUuid: formUuid, values: ["done"] },
		} as SubmissionMutation;
		// The program's form node graph is a reader over the committed form,
		// so each build holds its own: everything else is data and must be
		// equal, and the two graphs answer alike for every node of the form.
		const { program: forgedProgram, ...forgedRest } = build(forged);
		const { program: builtProgram, ...builtRest } = built;
		expect(forgedRest).toEqual(builtRest);
		const { formNodeGraph: forgedGraph, ...forgedData } = forgedProgram ?? {};
		const { formNodeGraph: builtGraph, ...builtData } = builtProgram ?? {};
		expect(forgedData).toEqual(builtData);
		expect(forgedGraph === undefined).toBe(builtGraph === undefined);
		for (const field of Object.values(doc.fields)) {
			const node = { kind: "field", uuid: field.uuid } as const;
			expect(forgedGraph?.path(node)).toEqual(builtGraph?.path(node));
			expect(forgedGraph?.selectedCaseRow?.(node)).toEqual(
				builtGraph?.selectedCaseRow?.(node),
			);
		}
		expect(built.ordinaryAction).toEqual({ kind: "registration" });
		expect(
			built.program?.operations.map(({ operation }) => [
				operation.action,
				operation.action === "own" ? undefined : operation.caseType,
				operation.forEach !== undefined,
			]),
		).toEqual([
			["own", undefined, false],
			["create", "visit", false],
			["create", "medication_order", true],
		]);

		const close = conditionalCloseDoc();
		const closeEngine = engineFor(close.doc, close.formUuid);
		closeEngine.setValue("/data/close_when", "done");
		const closeMutation = closeEngine.computeSubmissionMutation({
			caseIds: [SESSION_CASE, SECOND_SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const closeProgram = build(closeMutation, close.doc).program;
		expect(closeProgram?.ownCase).toEqual({
			caseType: "patient",
			formType: "close",
			closeCondition: close.doc.forms[close.formUuid]?.closeCondition,
		});
		expect(closeProgram?.scopes[0]?.iterations[0]?.formFields).toEqual(
			new Map([[close.conditionFieldUuid, "done"]]),
		);
	});

	it("rejects supplied case IDs when the committed form no longer has the deep link or case operation", () => {
		const { doc, formUuid } = acceptanceDoc(() => []);
		const engine = engineFor(doc, formUuid);
		const mutation = {
			...engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			}),
			entrySupplies: {
				entryPointUuid: OP_ROOT,
				creations: [{ operationUuid: formUuid, caseId: "planned-visit" }],
			},
		};
		expect(() =>
			buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation,
				projection: validateCaptureSubmissionProjection(mutation),
				identity: IDENTITY,
			}),
		).toThrow("The deep link no longer opens this form");
	});

	it("rejects a forged batch-close discriminator against a committed followup form before effects", () => {
		const { doc, formUuid } = acceptanceDoc(() => []);
		const engine = engineFor(doc, formUuid);
		const authored = engine.computeSubmissionMutation({
			caseIds: [SESSION_CASE, SECOND_SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		expect(authored.kind).toBe("followup");
		const forged = { ...authored, kind: "close" } as SubmissionMutation;
		const projection = validateCaptureSubmissionProjection(forged);

		expect(() =>
			buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation: forged,
				projection,
				identity: IDENTITY,
			}),
		).toThrow(CaptureSubmissionRejectedError);
	});

	it("an operation reading an answer the client did not send rejects the final protocol", async () => {
		const { doc, formUuid } = acceptanceDoc((ids) => [
			{
				uuid: OP_ROOT,
				id: "op_root",
				action: "update",
				caseType: "patient",
				target: { kind: "session" },
				writes: [{ property: "op_status", value: term(formField(ids.note)) }],
			} as CaseOperation,
		]);
		const engine = engineFor(doc, formUuid);
		engine.setValue("/data/note", "collected");
		const mutation = engine.computeSubmissionMutation({
			caseIds: [SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const missingAnswers = { ...mutation, operationAnswers: undefined };
		const projection = validateCaptureSubmissionProjection(missingAnswers);
		// A stale client must neither run blank bindings nor silently skip the
		// committed operation program.
		expect(() =>
			buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation: missingAnswers,
				projection,
				identity: IDENTITY,
			}),
		).toThrow(CaptureSubmissionRejectedError);
	});

	it("requires the committed owner predicate's answer inside its concrete row", () => {
		const { doc, formUuid, uuids } = acceptanceDoc((fields) => [
			{
				uuid: OP_ROOT,
				id: "repeat_create",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: term(literal("Patient from repeat")),
				owner: term(literal("worker-2")),
				ownerCondition: eq(formField(fields.visitNote), literal("assign")),
				forEach: { repeat: fields.visits },
			},
		]);
		const engine = engineFor(doc, formUuid);
		engine.addRepeat("/data/visits");
		engine.setValue("/data/visits[0]/visit_note", "assign");
		const mutation = engine.computeSubmissionMutation({
			caseIds: [SESSION_CASE],
			entryKey: ENTRY_KEY,
		});
		const answers = mutation.operationAnswers;
		if (!answers) throw new Error("Expected the operation's row answers.");
		const build = (submitted: SubmissionMutation) =>
			buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: doc,
				mutation: submitted,
				projection: validateCaptureSubmissionProjection(submitted),
				identity: IDENTITY,
			}).program;
		expect(
			build(mutation)
				?.scopes.find(({ repeat }) => repeat === uuids.visits)
				?.iterations[0]?.formFields.get(uuids.visitNote),
		).toBe("assign");
		expect(() =>
			build({
				...mutation,
				operationAnswers: {
					...answers,
					repeats: answers.repeats.map((scope) => ({
						...scope,
						iterations: scope.iterations.map((row) =>
							row.filter(({ fieldUuid }) => fieldUuid !== uuids.visitNote),
						),
					})),
				},
			}),
		).toThrow("missing an answer its committed case operations read");
	});
});

// A several-case form prints its root selected-cases group after all of its
// content, so a device applies a repeat's per-case blocks first and the root
// group's last (`DataModelPullParser.java::parseBlock`, document order). Two
// changes that save one property of each selected case leave the root's
// answer. Catches Preview running the root group before the repeat's rows.
it("runs a several-case form's root selected-case changes after its repeat rows, as the form prints them", () => {
	const records = testUuid("several-records");
	const atRoot = testUuid("several-at-root");
	const inRow = testUuid("several-in-row");
	const base = buildDoc({
		appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" },
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "flag", label: proseText("Flag") }],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: {
					...caseListConfig([{ field: "case_name", header: "Name" }]),
					selection: { kind: "multiple", maximum: 10 },
				},
				forms: [
					{
						name: "Review",
						type: "followup",
						fields: [
							f({
								kind: "repeat",
								uuid: records,
								id: "records",
								label: proseText("Records"),
								children: [
									f({ kind: "text", id: "row_note", label: proseText("Note") }),
								],
							}),
						],
					},
				],
			},
		],
	});
	const formUuid = base.formOrder[base.moduleOrder[0]][0];
	const own = base.forms[formUuid].caseOperations?.find(
		(operation) => operation.action === "own",
	);
	if (!own) throw new Error("The follow-up needs its own case change.");
	const doc = editDoc(base, (draft) => {
		draft.forms[formUuid] = {
			...base.forms[formUuid],
			caseOperations: [
				own,
				{
					uuid: atRoot,
					id: "at_root",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					writes: [{ property: "flag", value: term(literal("root")) }],
				},
				{
					uuid: inRow,
					id: "in_row",
					action: "update",
					caseType: "patient",
					target: { kind: "session" },
					forEach: { repeat: records },
					writes: [{ property: "flag", value: term(literal("row")) }],
				},
			] satisfies CaseOperation[],
		};
	});
	// The installed form: the repeat, then the root's selected-cases group.
	expect(
		devicePrimaryInstance(doc, formUuid, identityLookupWireNaming())
			.root.children.map(({ name }) => name)
			.filter((name) => name === "records" || name === "nova_selected_cases"),
	).toEqual(["records", "nova_selected_cases"]);
	const engine = engineFor(doc, formUuid);
	engine.addRepeat("/data/records");
	engine.addRepeat("/data/records");
	const mutation = engine.computeSubmissionMutation({
		caseIds: [SESSION_CASE, SECOND_SESSION_CASE],
		entryKey: ENTRY_KEY,
	});
	const program = buildCaseOperationProgramFromDoc({
		device: webAppsDevice(),
		blueprint: doc,
		mutation,
		projection: validateCaptureSubmissionProjection(mutation),
		identity: IDENTITY,
	}).program;
	expect(program?.effectOrder).toEqual([
		{ repeat: records, iteration: 0, operationUuids: [inRow] },
		{ repeat: records, iteration: 1, operationUuids: [inRow] },
		{ iteration: 0, operationUuids: [own.uuid, atRoot] },
	]);
});

it("binds nested operation order to the committed repeat and the enclosing answers", () => {
	const outer = testUuid("outer-repeat");
	const inner = testUuid("inner-repeat");
	const answer = testUuid("outer-answer");
	const doc = buildDoc({
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "seen", label: proseText("Seen") }],
			},
		],
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Visit",
						type: "followup",
						fields: [
							f({
								kind: "repeat",
								uuid: outer,
								id: "visits",
								label: proseText("Visits"),
								children: [
									f({
										kind: "text",
										uuid: answer,
										id: "outer_value",
										label: proseText("Outer"),
									}),
									f({
										kind: "repeat",
										uuid: inner,
										id: "checks",
										label: proseText("Checks"),
										children: [
											f({
												kind: "text",
												id: "inner_value",
												label: proseText("Inner"),
											}),
										],
									}),
								],
							}),
						],
					},
				],
			},
		],
	});
	const formUuid = doc.formOrder[doc.moduleOrder[0]][0];
	const engine = engineFor(doc, formUuid);
	engine.addRepeat("/data/visits");
	engine.addRepeat("/data/visits");
	engine.addRepeat("/data/visits");
	engine.setValue("/data/visits[0]/outer_value", "one");
	engine.setValue("/data/visits[1]/outer_value", "two");
	engine.setValue("/data/visits[2]/outer_value", "three");
	engine.addRepeat("/data/visits[0]/checks");
	engine.addRepeat("/data/visits[0]/checks");
	engine.addRepeat("/data/visits[2]/checks");
	const submitted = engine.computeSubmissionMutation({
		caseIds: [SESSION_CASE],
		entryKey: ENTRY_KEY,
	});
	const answers = submitted.operationAnswers;
	if (!answers)
		throw new Error("Expected the form's case operations to collect answers.");
	const build = (mutation: SubmissionMutation) =>
		buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: doc,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity: IDENTITY,
		}).program;
	const managed = doc.forms[formUuid].caseOperations?.find(
		(operation) => operation.action === "own",
	);
	if (!managed) throw new Error("The follow-up needs its managed case change.");
	expect(build(submitted)?.effectOrder).toEqual([
		{ iteration: 0, operationUuids: [managed.uuid] },
	]);
	for (const parentIterations of [undefined, [0, 1, 2], [0, 0, 3]]) {
		expect(() =>
			build({
				...submitted,
				operationAnswers: {
					...answers,
					repeats: answers.repeats.map((scope) =>
						scope.repeat === inner ? { ...scope, parentIterations } : scope,
					),
				},
			}),
		).toThrow("could not match its nested repeat rows");
	}

	const writable = structuredClone(doc);
	const group = testUuid("conditional-case-group");
	const field = testUuid("writable-change");
	const beforeInner = testUuid("writable-before-inner");
	const insideInner = testUuid("generated-inner");
	const afterInner = testUuid("generated-outer");
	const update = (
		uuid: typeof OP_ROOT,
		id: string,
		repeat: typeof OP_ROOT,
	): CaseOperation => ({
		uuid,
		id,
		action: "update",
		caseType: "patient",
		target: { kind: "expression", expr: term(literal(SESSION_CASE)) },
		forEach: { repeat },
		writes: [{ property: "seen", value: term(literal(id)) }],
	});
	const form = writable.forms[formUuid];
	form.caseOperations = [
		...(form.caseOperations ?? []),
		update(insideInner, "nested", inner),
		update(afterInner, "last", outer),
		update(beforeInner, "writable", outer),
	];
	addFixtureField(writable, outer, {
		uuid: group,
		id: "optional",
		kind: "group",
		label: proseText("Optional"),
		relevant: eq(formField(answer), literal("one")),
	});
	addFixtureField(writable, group, {
		uuid: field,
		id: "case_change",
		kind: "case_change",
		operationUuid: beforeInner,
	});
	writable.fieldOrder[outer] = [answer, group, inner];
	const placed = settledCopyOf(freeze(writable, true));
	const authored = engineFor(placed, formUuid);
	authored.addRepeat("/data/visits");
	authored.addRepeat("/data/visits");
	authored.setValue("/data/visits[0]/outer_value", "one");
	authored.setValue("/data/visits[1]/outer_value", "two");
	authored.addRepeat("/data/visits[0]/checks");
	authored.addRepeat("/data/visits[1]/checks");
	const positioned = authored.computeSubmissionMutation({
		caseIds: [SESSION_CASE],
		entryKey: ENTRY_KEY,
	});
	const buildPositioned = (mutation: SubmissionMutation) =>
		buildCaseOperationProgramFromDoc({
			device: webAppsDevice(),
			blueprint: placed,
			mutation,
			projection: validateCaptureSubmissionProjection(mutation),
			identity: IDENTITY,
		}).program;
	const root = form.caseOperations.find(
		(operation) => operation.action === "own",
	);
	expect(root).toBeDefined();
	expect(buildPositioned(positioned)?.effectOrder).toEqual([
		{ repeat: outer, iteration: 0, operationUuids: [beforeInner] },
		{ repeat: inner, iteration: 0, operationUuids: [insideInner] },
		{ repeat: outer, iteration: 0, operationUuids: [afterInner] },
		{
			repeat: outer,
			iteration: 1,
			operationUuids: [beforeInner],
			absent: true,
		},
		{ repeat: inner, iteration: 1, operationUuids: [insideInner] },
		{ repeat: outer, iteration: 1, operationUuids: [afterInner] },
		{ iteration: 0, operationUuids: [root?.uuid] },
	]);
	const positionedAnswers = positioned.operationAnswers;
	if (!positionedAnswers)
		throw new Error("Expected positioned operation answers.");
	expect(() =>
		buildPositioned({
			...positioned,
			operationAnswers: {
				...positionedAnswers,
				repeats: positionedAnswers.repeats.map((scope) => ({
					...scope,
					iterations: scope.iterations.map((entries) =>
						entries.filter((entry) => entry.fieldUuid !== field),
					),
				})),
			},
		}),
	).toThrow("missing the position of a case change");
});

describe("an own-case answer that takes no part in the submission", () => {
	it("saves nothing to the case while its question is not relevant, as the wire's update does", () => {
		const { doc, formUuid, uuids } = acceptanceDoc(() => []);
		const shown = eq(formField(uuids.note), literal("show"));
		const gated = editDoc(doc, (draft) => {
			const external = draft.fields[uuids.externalCode];
			if (external?.kind !== "text")
				throw new Error("Expected the external code question.");
			external.relevant = shown;
		});
		const ownWrites = (note: string) => {
			const engine = engineFor(gated, formUuid);
			engine.setValue("/data/note", note);
			engine.setValue("/data/external_code", "EX-1");
			const mutation = engine.computeSubmissionMutation({
				caseIds: [SESSION_CASE],
				entryKey: ENTRY_KEY,
			});
			const program = buildCaseOperationProgramFromDoc({
				device: webAppsDevice(),
				blueprint: gated,
				mutation,
				projection: validateCaptureSubmissionProjection(mutation),
				identity: IDENTITY,
			}).program;
			const own = program?.operations.find(
				({ operation }) => operation.action === "own",
			);
			return own?.operation.writes?.map((write) => write.property);
		};
		expect(ownWrites("show")).toEqual(["external_id"]);
		expect(ownWrites("hide")).toEqual([]);
	});
});
