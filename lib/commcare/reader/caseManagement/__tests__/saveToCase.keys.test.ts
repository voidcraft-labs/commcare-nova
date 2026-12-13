/**
 * HQ's Form Designer saves ordinary case properties alongside header fields.
 * Keep a saved leaf at its own path, and report an unsupported block structure
 * at the precise XML node that caused the finding.
 */
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import {
	committed,
	readingOf,
} from "@/lib/deployment/hqChanges/__tests__/hqChangeReadings";
import { planFromDocuments } from "@/lib/deployment/hqChanges/plan";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { readBackDifferences } from "@/lib/deployment/reading/readBack";
import { planCaseOperationUpdate } from "@/lib/doc/caseOperationMutations";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
} from "@/lib/doc/commitVerdicts";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { planKindConversion } from "@/lib/doc/kindConversionCascade";
import {
	LOOKUP_CONTEXT_UNAVAILABLE,
	type LookupValidationContext,
} from "@/lib/doc/lookupReferences";
import { admitMutationBatch } from "@/lib/doc/mutationAdmission";
import { registerMutationPrevalidation } from "@/lib/doc/mutationPrevalidation";
import { createBlueprintDocStore } from "@/lib/doc/store";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseOperation,
	fieldCaseWriteViews,
	lookupColumnIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain";
import { caseWriteMarkFlips } from "@/lib/domain/caseWriteMark";
import {
	coalesce,
	type Expression,
	eq,
	formField,
	literal,
	matchAll,
	tableColumn,
	tableLookup,
	term,
	today,
} from "@/lib/domain/expression";
import { FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES } from "@/lib/domain/standardCaseProperties";
import { USERCASE_CASE_TYPE } from "@/lib/domain/workerRecordTarget";
import { parseLookupRevision } from "@/lib/lookup/schema";
import { runHistoryStep } from "@/lib/routing/historyStep";
import { lookupTypeIndex } from "../../../validator/lookupTypeContext";
import { DERIVED_WIRE_IDENTITY } from "../../../wireIdentity";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import type { ClaimRecord } from "../../accounting";
import { heldAppOf } from "../../held";
import { matchingResolver } from "../../identity";
import { externalIdentityMap } from "../../identityMap";
import { readHqApp as readWithLookup } from "../../index";
import { gateRefusal, readHqApp } from "./heldReading";

const FORM = testUuid("block-keys-form");
const NOTE = testUuid("block-keys-note");
const NAME = testUuid("block-keys-name");
/** The kinds of question, besides text, a Save to Case block in CommCare HQ's
 *  form builder can save to the recorded opening day. */
type WrittenKind = "int" | "decimal" | "date" | "datetime" | "time";
/** The property the emitted block writes, renamed in the source to each key. */
const WRITTEN = "sizzz";

const RESERVED =
	"questions/savetocase-update-key-nova-reserves-for-a-case-s-own-facts";
const ATTACHMENT = "questions/attachment-inside-a-savetocase-block";
const HAND_WRITTEN =
	"questions/hand-written-case-block-without-vellum-role-incl-a-root-data";

/** The app whose case change writes `written` from the question "note" of
 *  `kind`. A question of another kind than text leaves the case's name to a
 *  text question of its own. */
function app(
	written = WRITTEN,
	kind: "text" | WrittenKind = "text",
): BlueprintDoc {
	const create: CaseOperation = {
		uuid: testUuid("block-keys-photo"),
		id: "photo",
		action: "create",
		caseType: "photo",
		target: { kind: "new" },
		name: term(formField(kind === "text" ? NOTE : NAME)),
		writes: [{ property: written, value: term(formField(NOTE)) }],
	};
	return buildDoc(
		{
			appId: "app-1",
			caseTypes: [
				{ name: "patient", properties: [] },
				{ name: "photo", properties: [{ name: WRITTEN, label: "Size" }] },
			],
			modules: [
				{
					name: "Patients",
					caseType: "patient",
					forms: [
						{
							uuid: "block-keys-form",
							name: "Visit",
							type: "followup",
							fields: [
								...(kind === "text"
									? []
									: [f({ kind: "text", id: "case_name", uuid: NAME })]),
								f({ kind, id: "note", uuid: NOTE }),
							],
						},
					],
				},
			],
		},
		(built) => {
			built.forms[FORM] = {
				...built.forms[FORM],
				caseOperations: [create],
			} as never;
		},
	);
}

/** The export with the block's written property named `key` in the form's
 *  source and in the save map HQ stores beside it, as a save in HQ's form
 *  builder writes both, and the form's source then given to `edit`. */
async function readWith(
	key: string,
	written = WRITTEN,
	edit: (xml: string) => string = (xml) => xml,
	kind: "text" | WrittenKind = "text",
) {
	const doc = app(written, kind);
	const body = exportedBody(doc, {
		xml: (xml) => edit(xml.replaceAll(WRITTEN, key)),
		modules: (modules) =>
			JSON.parse(JSON.stringify(modules).replaceAll(WRITTEN, key)) as Record<
				string,
				unknown
			>[],
	});
	return readHqApp(
		await inputFor(body, {
			resolver: matchingResolver(
				"app-1",
				externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
			),
			held: heldAppOf(doc),
		}),
		{ claims: "full" },
	);
}

/** Each keyed place in the block or its guard (their data nodes and what they hold) that
 *  `outcome`'s claim log records `entry` at, as its key and the local name of its last step,
 *  once each. */
function placesOf(
	outcome: { readonly claims: { records(): Iterable<ClaimRecord> } },
	entry: string,
): string[] {
	const places = new Set<string>();
	for (const one of outcome.claims.records()) {
		if (one.entry !== entry || one.key === null) continue;
		const steps = one.where
			.split("/")
			.map((step) => step.slice(step.lastIndexOf("}") + 1));
		if (
			!steps.some(
				(step) => step === "photo[1]" || step.startsWith("nova_guard_photo"),
			)
		)
			continue;
		places.add(`${one.key} ${steps[steps.length - 1]}`);
	}
	return [...places].sort();
}

it.each([
	"date_opened",
	"name",
	"actions",
	"case_id",
	"case_type_id",
	"closed",
	"closed_by",
	"closed_on",
	"commtrack",
	"computed_",
	"computed_modified_on_",
	"create",
	"date",
	"date_modified",
	"doc_type",
	"domain",
	"index",
	"indices",
	"initial_processing_complete",
	"last_modified",
	"modified_by",
	"modified_on",
	"opened_by",
	"opened_on",
	"owner-id",
	"parent",
	"referrals",
	"server_modified_on",
	"server_opened_on",
	"status",
	"type",
	"user_id",
	"userid",
	"version",
	"xform_id",
	"xform_ids",
])("carries a Save to Case write to %s", async (property) => {
	const result = await readWith(property);
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	expect(
		result.draft.doc.forms[FORM].caseOperations?.flatMap(
			(operation) => operation.writes ?? [],
		),
	).toContainEqual(expect.objectContaining({ property }));
	const verdict = mutationCommitVerdict(
		result.draft.doc,
		[],
		LOOKUP_CONTEXT_UNAVAILABLE,
	);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
});

// CommCare HQ's form builder saves a question of any kind to the recorded
// opening day. HQ's server parses what the worker gives as an ISO 8601 date
// and refuses the submission when it can't, and Core keeps only a calendar day
// (`proof/editors/test_save_to_case_type_expression.py::
// test_saved_opened_on_update_keeps_native_worker_and_server_date_rules`), so
// Nova holds the write as written, and the gate admits the reading.
it.each<WrittenKind>(["int", "decimal", "date", "datetime", "time"])(
	"carries a Save to Case write of a %s question to date_opened",
	async (kind) => {
		const result = await readWith("date_opened", WRITTEN, (xml) => xml, kind);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			fieldCaseWriteViews(result.draft.doc, NOTE).map((view) => view.property),
		).toEqual(["date_opened"]);
	},
);

// The reading marks the write (`CaseOperationWrite.reservedName`) exactly
// where a case change of Nova's own couldn't save it, a question whose kind
// gives no day, so the gate's verdict reads the document alone, and a write
// Nova's emission prints reads back as it was: marked where it was marked,
// unmarked where it was not.
it.each<[WrittenKind, boolean]>([
	["int", true],
	["decimal", true],
	["time", true],
	["date", false],
])(
	"marks a Save to Case write of a %s question to date_opened only where Nova's own change can't save it (%s)",
	async (kind, marked) => {
		const result = await readWith("date_opened", WRITTEN, (xml) => xml, kind);
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const doc = result.draft.doc;
		const written = (from: BlueprintDoc) =>
			(from.forms[FORM]?.caseOperations ?? []).flatMap((operation) =>
				(operation.writes ?? []).filter(
					(write) => write.property === "date_opened",
				),
			);
		expect(written(doc).map((write) => write.reservedName === true)).toEqual([
			marked,
		]);
		const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		const back = readHqApp(await readBackInput(doc, servedExport(doc)));
		expect(back.defects).toEqual([]);
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(written(back.draft.doc)).toEqual(written(doc));
		expect(
			readBackDifferences(doc, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	},
);

it("keeps the empty relationship action Vellum saves beside a property named index", async () => {
	const result = await readWith("index", WRITTEN, (xml) =>
		xml.replace("</update>", "</update><index/>"),
	);
	expect(result.defects).toEqual([]);
	if (result.kind !== "read") throw new Error(JSON.stringify(result.findings));
	const create = result.draft.doc.forms[FORM].caseOperations?.find(
		(operation) => operation.placement?.kind === "save-to-case",
	);
	expect(create).toMatchObject({
		placement: { kind: "save-to-case", emptyIndex: true },
		writes: [{ property: "index" }],
	});
});

describe("claims for Save to Case blocks", () => {
	// Every name the gate reserves for an operation's write but the block's own
	// facets: the native proof (`proof/editors/test_save_to_case_type_expression.py::
	// test_saved_case_keys_can_hold_properties_beside_case_metadata`) saves each
	// one in a block, and Core and CommCare HQ both apply it.
	const reservedRows = [...FORBIDDEN_CASE_OPERATION_WRITE_PROPERTIES].filter(
		(key) => !["case_type", "case_name", "owner_id"].includes(key),
	);
	it.each(reservedRows)(
		"holds the saved %s leaf under the reserved-key entry, at the leaf alone, and prints it again",
		async (key) => {
			const outcome = await readWith(key);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(placesOf(outcome, RESERVED)).toEqual([
				`xform:model/instance//* ${key}[1]`,
			]);
			expect(
				[...outcome.claims.records()]
					.filter((one) => one.entry === RESERVED)
					.map((one) => one.standing),
			).toEqual(["held"]);
			const again = exportedBody(outcome.draft.doc);
			const forms = Object.values(again._attachments as Record<string, string>);
			expect(forms.some((xml) => xml.includes(`<${key}/>`))).toBe(true);
			expect(
				forms.some((xml) => xml.includes(`/photo/case/update/${key}"`)),
			).toBe(true);
		},
	);

	// A reserved leaf is held only on the write the reading marks, which no
	// editor can add (`CaseOperationWrite.reservedName`): the gate admits the
	// reading, its publish writes the leaf again, and the app read back from
	// that publish holds the same marked write.
	it.each([...reservedRows, "name"])(
		"marks the saved %s leaf as held, admits it, and reads it back marked",
		async (key) => {
			const outcome = await readWith(key);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const doc = outcome.draft.doc;
			const written = (from: BlueprintDoc) =>
				(from.forms[FORM]?.caseOperations ?? []).flatMap((operation) =>
					(operation.writes ?? []).filter((write) => write.property === key),
				);
			expect(written(doc)).toEqual([
				expect.objectContaining({ property: key, reservedName: true }),
			]);
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
			const back = readHqApp(await readBackInput(doc, servedExport(doc)));
			expect(back.defects).toEqual([]);
			if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
			expect(written(back.draft.doc)).toEqual(written(doc));
			expect(
				readBackDifferences(doc, { doc: back.draft.doc, choices: null }),
			).toEqual([]);
		},
	);

	it.each(["date_opened", "name", WRITTEN])(
		"claims no saved %s leaf under the reserved-key entry",
		async (key) => {
			const outcome = await readWith(key);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(placesOf(outcome, RESERVED)).toEqual([]);
		},
	);

	it.each(["status", "last_modified"])(
		"claims the bind and the saved %s leaf",
		async (key) => {
			const outcome = await readWith(key);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			const claims = [...outcome.claims.records()];
			expect(
				claims.some(
					(claim) =>
						claim.key === "xform:model/instance//*" &&
						claim.where.endsWith(`}${key}[1]`),
				),
			).toBe(true);
			expect(
				claims.some(
					(claim) =>
						claim.key === "xform:model/bind" && claim.where.includes("/bind["),
				),
			).toBe(true);
		},
	);

	// Which case a block saves to is the case it reaches, whatever type label
	// it was saved with (neither runtime reads the label), so a saved
	// reserved leaf of a block labelled as the worker's record that updates
	// the form's own case is held under the reserved-key entry, as the same
	// block with its own label is.
	it.each(["patient", USERCASE_CASE_TYPE])(
		"claims a saved status leaf of a block labelled %s that updates the form's own case under the reserved-key entry",
		async (label) => {
			const base = app();
			const create = base.forms[FORM]?.caseOperations?.[0];
			if (create === undefined) throw new Error("The app holds no create.");
			const doc = produce(base, (draft) => {
				const form = draft.forms[FORM];
				if (form === undefined) return;
				form.caseOperations = [
					{ ...create, writes: [] } as CaseOperation,
					{
						uuid: testUuid("block-keys-touch"),
						id: "touch",
						action: "update",
						caseType: "patient",
						target: { kind: "session" },
						writes: [{ property: WRITTEN, value: term(formField(NOTE)) }],
					} as CaseOperation,
				];
			});
			const from =
				'<touch vellum:role="SaveToCase" vellum:case_type="patient">';
			const body = exportedBody(doc, {
				xml: (xml) => {
					if (!xml.includes(from)) return xml;
					return xml
						.replace(
							from,
							`<touch vellum:role="SaveToCase" vellum:case_type="${label}">`,
						)
						.replaceAll(WRITTEN, "status");
				},
				// HQ's save map beside the source holds the block's label as well.
				modules: (modules) => {
					const edited = JSON.parse(
						JSON.stringify(modules).replaceAll(WRITTEN, "status"),
					) as Array<{
						forms: Array<{
							case_references_data: {
								save: Record<string, { case_type?: string }>;
							};
						}>;
					}>;
					const rows = Object.entries(
						edited[0]?.forms[0]?.case_references_data.save ?? {},
					).filter(([path]) => path.endsWith("/touch"));
					expect(rows).toHaveLength(1);
					for (const [, row] of rows) row.case_type = label;
					return edited as unknown as Record<string, unknown>[];
				},
			});
			expect(
				Object.values(body._attachments as Record<string, string>).some((xml) =>
					xml.includes(`vellum:case_type="${label}">`),
				),
			).toBe(true);
			const outcome = readHqApp(
				await inputFor(body, {
					resolver: matchingResolver(
						"app-1",
						externalIdentityMap(doc, DERIVED_WIRE_IDENTITY),
					),
					held: heldAppOf(doc),
				}),
				{ claims: "full" },
			);
			expect(outcome.defects).toEqual([]);
			if (outcome.kind !== "read")
				throw new Error(JSON.stringify(outcome.findings));
			expect(
				[...outcome.claims.records()].filter(
					(one) =>
						one.entry === RESERVED &&
						one.key === "xform:model/instance//*" &&
						one.where.endsWith("}status[1]"),
				),
			).toHaveLength(1);
		},
	);

	it("records an attachment's refusal at the attachment, and not at the block or its guard", async () => {
		const outcome = await readWith(WRITTEN, WRITTEN, (xml) => {
			const at = xml.indexOf("</create>");
			if (at < 0 || xml.indexOf("</create>", at + 1) >= 0)
				throw new Error("The export holds a create other than once.");
			return `${xml.slice(0, at)}</create><attachment><pic/></attachment>${xml.slice(at + "</create>".length)}`;
		});
		expect(placesOf(outcome, ATTACHMENT)).toEqual([
			"xform:model/instance//* attachment[1]",
		]);
	});

	it("records a case block with no Save to Case role at its case, and not at the node around it or its guard", async () => {
		const outcome = await readWith(WRITTEN, WRITTEN, (xml) => {
			const from = '<photo vellum:role="SaveToCase"';
			const at = xml.indexOf(from);
			if (at < 0 || xml.indexOf(from, at + 1) >= 0)
				throw new Error("The export holds the block's role other than once.");
			return `${xml.slice(0, at)}<photo${xml.slice(at + from.length)}`;
		});
		expect(placesOf(outcome, HAND_WRITTEN)).toEqual([
			"xform:model/instance//* case[1]",
		]);
		expect(
			[...outcome.claims.records()].some(
				(one) =>
					one.key === "xform:model/instance//*@xmlns" &&
					one.where.endsWith("}case[1]/namespace()"),
			),
		).toBe(false);
	});

	it("records Core's generated body group and the accepted case transaction namespaces at their source", async () => {
		const outcome = await readWith("location_id", "location_id");
		if (outcome.kind !== "read") throw new Error("The block did not read.");
		const claims = [...outcome.claims.records()];
		expect(
			claims.filter((one) => one.key === "jr-control:group"),
		).toContainEqual(
			expect.objectContaining({
				where: "/h:html/h:body[1]/group[1]",
				entry:
					"questions/savetocase-property-rows-calculation-condition-lifting-into",
				standing: "held",
			}),
		);
		const namespaces = claims.filter(
			(one) =>
				one.key === "xform:model/instance//*@xmlns" &&
				one.where.endsWith("}case[1]/namespace()"),
		);
		expect(namespaces).toHaveLength(2);
		expect(namespaces.map((one) => one.entry).sort()).toEqual([
			"questions/savetocase-create-case-type-literal-case-name-owner-id-uuid-case",
			"questions/savetocase-update-case-id-xpath",
		]);
	});

	for (const key of [WRITTEN, "size", "location_id", "hq_user_id"])
		it(`reads \`${key}\` as the write it is, into a document the gate admits`, async () => {
			// A fixed text column's write carries the text guard Nova prints for
			// it (`generatedNodes.ts::writesFixedTextColumn`), so the source is
			// one Nova printed writing that key, not a respelled one.
			const fixed = key === "location_id" || key === "hq_user_id";
			const outcome = await readWith(key, fixed ? key : WRITTEN);
			expect(outcome.defects).toEqual([]);
			expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
			if (outcome.kind !== "read") throw new Error("The block did not read.");
			const read = outcome.draft.doc;
			const operation = read.forms[FORM]?.caseOperations?.find(
				(one) => one.action === "create",
			);
			expect(
				operation?.action === "create"
					? operation.writes?.map((one) => one.property)
					: undefined,
			).toEqual([key]);
			const verdict = mutationCommitVerdict(
				read,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		});

	it("reads Nova's own `external_id` write in a block as the write it is, into a document the gate admits", async () => {
		// Nova writes `external_id` in its own spelling (its trim), so the export
		// is read as it is, with no rename.
		const outcome = await readWith(WRITTEN, "external_id");
		expect(outcome.defects).toEqual([]);
		expect(outcome.kind === "account" ? outcome.findings : []).toEqual([]);
		if (outcome.kind !== "read") throw new Error("The block did not read.");
		const read = outcome.draft.doc;
		const operation = read.forms[FORM]?.caseOperations?.find(
			(one) => one.action === "create",
		);
		expect(
			operation?.action === "create"
				? operation.writes?.map((one) => one.property)
				: undefined,
		).toEqual(["external_id"]);
		const verdict = mutationCommitVerdict(read, [], LOOKUP_CONTEXT_UNAVAILABLE);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	});
});

// A held write keeps the reading's mark only while it needs it: the edit that
// lets it be admitted unmarked drops the mark in its own batch
// (`mutations/index.ts::dropUnneededCaseWriteMarks`, the rule the reader
// settles by), so the document never holds a mark the reading of its own
// publish would not, and undo puts it back with the edit.
describe("a held opening day after an edit", () => {
	const openingDays = (from: BlueprintDoc) =>
		(from.forms[FORM]?.caseOperations ?? []).flatMap((operation) =>
			(operation.writes ?? []).filter(
				(write) => write.property === "date_opened",
			),
		);
	/** The marked reading of a time question saved to date_opened. */
	async function heldTime(): Promise<BlueprintDoc> {
		const result = await readWith("date_opened", WRITTEN, (xml) => xml, "time");
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		expect(
			openingDays(result.draft.doc).map((write) => write.reservedName),
		).toEqual([true]);
		return result.draft.doc;
	}
	/** The batch that gives the held write `value`, as an editor sends it. */
	function valueEdit(doc: BlueprintDoc, value: Expression) {
		const operation = doc.forms[FORM]?.caseOperations?.find((one) =>
			(one.writes ?? []).some((write) => write.property === "date_opened"),
		);
		if (operation === undefined) throw new Error("Missing the held change.");
		const plan = planCaseOperationUpdate(doc, FORM, {
			...operation,
			writes: (operation.writes ?? []).map((write) =>
				write.property === "date_opened" ? { ...write, value } : write,
			),
		} as CaseOperation);
		if (!plan.ok) throw new Error(plan.reason);
		return plan.mutations;
	}
	/** The batch that turns the held question into a date question. */
	function toDate(doc: BlueprintDoc): readonly Mutation[] {
		const field = doc.fields[NOTE];
		if (field === undefined) throw new Error("Missing the held question.");
		const plan = planKindConversion({ doc, field, toKind: "date" });
		if (!plan.ok) throw new Error(`Blocked by ${plan.blocker.id}.`);
		return plan.mutations;
	}
	/** `doc`'s opening days are what the reading of its publish holds. */
	async function readsBackAsItIs(doc: BlueprintDoc) {
		const back = readHqApp(await readBackInput(doc, servedExport(doc)));
		expect(back.defects).toEqual([]);
		if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
		expect(openingDays(back.draft.doc)).toEqual(openingDays(doc));
		expect(
			readBackDifferences(doc, { doc: back.draft.doc, choices: null }),
		).toEqual([]);
	}

	it.each<[string, (doc: BlueprintDoc) => readonly Mutation[]]>([
		["its question becomes a date question", toDate],
		["its value becomes today's date", (doc) => valueEdit(doc, today())],
	])(
		"drops the mark when %s, and the document is the reading of its publish",
		async (_label, edit) => {
			const doc = await heldTime();
			const edited = committed(doc, edit(doc));
			expect(openingDays(edited)).toHaveLength(1);
			expect(openingDays(edited)[0]).not.toHaveProperty("reservedName");
			await readsBackAsItIs(edited);
		},
	);

	it("keeps the mark when its value becomes another question that gives no day", async () => {
		const doc = await heldTime();
		const edited = committed(doc, valueEdit(doc, term(formField(NAME))));
		expect(openingDays(edited)).toEqual([
			expect.objectContaining({
				value: term(formField(NAME)),
				reservedName: true,
			}),
		]);
		await readsBackAsItIs(edited);
	});

	it("puts the mark back when the edit that dropped it is undone", async () => {
		const doc = await heldTime();
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		store.getState().startTracking();
		store.getState().applyMany(admitMutationBatch([...toDate(doc)]));
		expect(openingDays(store.getState())[0]).not.toHaveProperty("reservedName");
		const inverse = store.getState().undoBatch();
		if (inverse === undefined) throw new Error("Expected an undo step.");
		const verdict = mutationCommitVerdict(
			{
				...toPersistableDoc(store.getState()),
				fieldParent: store.getState().fieldParent,
			} as BlueprintDoc,
			inverse,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		store.getState().undo();
		expect(toPersistableDoc(store.getState()).forms).toEqual(
			toPersistableDoc(doc).forms,
		);
		expect(toPersistableDoc(store.getState()).fields).toEqual(
			toPersistableDoc(doc).fields,
		);
	});

	const TABLE = lookupTableIdSchema.parse(
		"00000000-0000-7000-8000-0000000000b1",
	);
	const TEXT_COLUMN = lookupColumnIdSchema.parse(
		"10000000-0000-7000-8000-0000000000b1",
	);
	const DAY_COLUMN = lookupColumnIdSchema.parse(
		"10000000-0000-7000-8000-0000000000b2",
	);
	/** A Project whose table "visits" holds a text and a date column. */
	const TABLES = {
		kind: "available",
		projectId: "project",
		projectRevision: parseLookupRevision("1"),
		definitions: [
			{
				id: TABLE,
				name: "Visits",
				tag: "visits",
				definitionRevision: parseLookupRevision("1"),
				columns: [
					{
						id: TEXT_COLUMN,
						wireName: "note",
						label: "Note",
						dataType: "text",
					},
					{
						id: DAY_COLUMN,
						wireName: "day",
						label: "Day",
						dataType: "date",
					},
				],
			},
		],
	} satisfies LookupValidationContext;
	// The Builder gates a history step against the current table definitions.
	// Calling store.undo() directly would skip that decision.
	function historyStep(
		store: ReturnType<typeof createBlueprintDocStore>,
		action: "undo" | "redo",
	) {
		expect(
			runHistoryStep(store.getState(), action, {
				canEdit: true,
				lookupCommitState: { kind: "ready", lookupContext: TABLES },
			}),
		).toMatchObject({ kind: "applied" });
	}
	const readOf = (column: typeof TEXT_COLUMN) =>
		tableLookup(
			TABLE,
			column,
			eq(tableColumn(TABLE, TEXT_COLUMN), formField(NAME)),
		);

	it.each([
		["date", DAY_COLUMN, false],
		["text", TEXT_COLUMN, true],
	] as const)(
		"commits a %s column as its publish reads back, including undo and redo",
		async (_kind, column, held) => {
			const doc = await heldTime();
			const batch = admitMutationBatch(
				structuredClone(valueEdit(doc, readOf(column))),
			);
			const verdict = mutationCommitVerdict(doc, batch, TABLES);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			const [write] = openingDays(verdict.nextDoc);
			expect(write?.value).toEqual(readOf(column));
			expect(write?.reservedName).toBe(held ? true : undefined);
			expect(verdict.results).toHaveLength(verdict.mutations.length);
			registerMutationPrevalidation(doc, TABLES, batch);
			const builder = mutationCommitVerdictWithPrevalidation(
				doc,
				batch,
				TABLES,
			);
			if (!builder.ok) throw new Error(JSON.stringify(builder.findings));
			expect(builder.mutations).toEqual(verdict.mutations);
			expect(openingDays(builder.nextDoc)).toEqual([write]);

			const lookup = { ...TABLES, rowsByTable: new Map([[TABLE, []]]) };
			const served = servedExport(builder.nextDoc, { lookup });
			const back = readWithLookup(
				await readBackInput(builder.nextDoc, served, { lookup }),
			);
			expect(back.defects).toEqual([]);
			if (back.kind !== "read") throw new Error(JSON.stringify(back.findings));
			expect(gateRefusal(back, TABLES)).toEqual([]);
			expect(openingDays(back.draft.doc)).toEqual([write]);
			expect(
				readBackDifferences(builder.nextDoc, {
					doc: back.draft.doc,
					choices: null,
				}),
			).toEqual([]);

			const store = createBlueprintDocStore();
			store.getState().load(doc);
			store.getState().startTracking();
			store.getState().commitDoc(builder.nextDoc, builder.mutations);
			historyStep(store, "undo");
			expect(openingDays(store.getState())).toEqual(openingDays(doc));
			historyStep(store, "redo");
			expect(openingDays(store.getState())).toEqual([write]);
		},
	);

	it("judges the completed edit and never grants a new exception", async () => {
		const doc = await heldTime();
		const day = valueEdit(doc, readOf(DAY_COLUMN));
		const text = valueEdit(doc, readOf(TEXT_COLUMN));
		const together = mutationCommitVerdict(
			doc,
			structuredClone([...day, ...text]),
			TABLES,
		);
		if (!together.ok) throw new Error(JSON.stringify(together.findings));
		expect(openingDays(together.nextDoc)[0]?.reservedName).toBe(true);
		const first = mutationCommitVerdict(doc, structuredClone(day), TABLES);
		if (!first.ok) throw new Error(JSON.stringify(first.findings));
		const next = mutationCommitVerdict(
			first.nextDoc,
			structuredClone(text),
			TABLES,
		);
		expect(next.ok).toBe(false);
		const missing = mutationCommitVerdict(doc, structuredClone(day), {
			...TABLES,
			definitions: [],
		});
		expect(missing.ok).toBe(false);
		expect(openingDays(missing.nextDoc)[0]?.reservedName).toBe(true);
	});

	async function historicalDay() {
		const doc = await heldTime();
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		// Replay the old, untyped commands as the permanent log does.
		store
			.getState()
			.applyMany(structuredClone(valueEdit(doc, readOf(DAY_COLUMN))));
		expect(openingDays(store.getState())[0]?.reservedName).toBe(true);
		return store;
	}

	it("leaves an older redundant mark alone on an unrelated edit", async () => {
		const prior = (await historicalDay()).getState();
		const rename = [{ kind: "setAppName", name: "Renamed visits" }];
		const verdict = mutationCommitVerdict(prior, rename, TABLES);
		if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
		expect(verdict.mutations).toEqual(rename);
		expect(openingDays(verdict.nextDoc)).toEqual(openingDays(prior));
	});

	it("restores the historical date column and its mark on gated undo", async () => {
		const store = await historicalDay();
		const prior = store.getState();
		const canSaveText = (doc: BlueprintDoc) =>
			mutationCommitVerdict(
				doc,
				structuredClone(valueEdit(doc, readOf(TEXT_COLUMN))),
				TABLES,
			).ok;
		expect(canSaveText(prior)).toBe(true);
		const edit = mutationCommitVerdict(
			prior,
			valueEdit(prior, today()),
			TABLES,
		);
		if (!edit.ok) throw new Error(JSON.stringify(edit.findings));
		prior.startTracking();
		prior.commitDoc(edit.nextDoc, edit.mutations);
		expect(canSaveText(store.getState())).toBe(false);
		historyStep(store, "undo");
		expect(openingDays(store.getState())).toEqual(openingDays(prior));
		expect(canSaveText(store.getState())).toBe(true);
		historyStep(store, "redo");
		expect(canSaveText(store.getState())).toBe(false);
	});

	const hidden = testUuid("block-keys-lookup-hidden");
	const hiddenRead = (column: typeof TEXT_COLUMN) =>
		tableLookup(TABLE, column, matchAll());
	function saveHiddenColumn(
		doc: BlueprintDoc,
		column: typeof TEXT_COLUMN,
		copy = false,
	) {
		const source = testUuid("block-keys-lookup-source");
		const add = (
			uuid: typeof hidden,
			id: string,
			calculate: Expression,
		): Mutation => ({
			kind: "addField",
			parentUuid: FORM,
			field: { uuid, kind: "hidden", id, calculate },
		});
		return mutationCommitVerdict(
			doc,
			structuredClone([
				...(copy ? [add(source, "source", hiddenRead(column))] : []),
				add(
					hidden,
					"visit_day",
					copy ? term(formField(source)) : hiddenRead(column),
				),
				...valueEdit(doc, term(formField(hidden))),
			]),
			TABLES,
		);
	}

	it("requires a date column when an unmarked opening day saves a Hidden Value", async () => {
		const held = await heldTime();
		const doc = committed(held, valueEdit(held, today()));
		expect(openingDays(doc)[0]).not.toHaveProperty("reservedName");
		for (const copy of [false, true]) {
			const day = saveHiddenColumn(doc, DAY_COLUMN, copy);
			if (!day.ok) throw new Error(JSON.stringify(day.findings));
			expect(openingDays(day.nextDoc)[0]).not.toHaveProperty("reservedName");
			const text = saveHiddenColumn(doc, TEXT_COLUMN, copy);
			expect(text.ok ? [] : text.findings.map(({ code }) => code)).toContain(
				"HIDDEN_VALUE_WRITER_TYPE_MISMATCH",
			);
		}
	});

	it("waits for the column behind a copied Hidden Value and uses each snapshot independently", async () => {
		const text = saveHiddenColumn(await heldTime(), TEXT_COLUMN, true);
		if (!text.ok) throw new Error(JSON.stringify(text.findings));
		const doc = text.nextDoc;
		expect(openingDays(doc)[0]?.reservedName).toBe(true);
		const [table] = TABLES.definitions;
		const missing = lookupTypeIndex({
			...TABLES,
			definitions: [{ ...table, columns: table.columns.slice(1) }],
		});
		const date = lookupTypeIndex({
			...TABLES,
			definitions: [
				{
					...table,
					columns: table.columns.map((column) => ({
						...column,
						dataType: "date" as const,
					})),
				},
			],
		});
		const flips = (tables?: ReturnType<typeof lookupTypeIndex>) =>
			caseWriteMarkFlips(doc, FORM, () => false, tables).map(
				(flip) => flip.held,
			);
		expect(flips()).toEqual([]);
		expect(flips(missing)).toEqual([]);
		expect(flips(date)).toEqual([false]);
		expect(flips(lookupTypeIndex(TABLES))).toEqual([]);
	});

	it("restores a Hidden Value's text column and mark on gated undo of a question edit", async () => {
		const text = saveHiddenColumn(await heldTime(), TEXT_COLUMN);
		if (!text.ok) throw new Error(JSON.stringify(text.findings));
		const doc = text.nextDoc;
		expect(openingDays(doc)[0]).toMatchObject({
			value: term(formField(hidden)),
			reservedName: true,
		});
		const changeColumn = (from: BlueprintDoc, column: typeof TEXT_COLUMN) =>
			mutationCommitVerdict(
				from,
				[
					{
						kind: "updateField",
						uuid: hidden,
						targetKind: "hidden",
						patch: { calculate: hiddenRead(column) },
					},
				],
				TABLES,
			);
		const day = changeColumn(doc, DAY_COLUMN);
		if (!day.ok) throw new Error(JSON.stringify(day.findings));
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		store.getState().startTracking();
		store.getState().commitDoc(day.nextDoc, day.mutations);
		expect(openingDays(store.getState())[0]).not.toHaveProperty("reservedName");
		expect(changeColumn(store.getState(), TEXT_COLUMN).ok).toBe(false);
		historyStep(store, "undo");
		expect(store.getState().fields[hidden]).toEqual(doc.fields[hidden]);
		expect(openingDays(store.getState())).toEqual(openingDays(doc));
		historyStep(store, "redo");
		expect(store.getState().fields[hidden]).toEqual(day.nextDoc.fields[hidden]);
		expect(openingDays(store.getState())).toEqual(openingDays(day.nextDoc));
	});

	// The reader holds the reading's tables, so it judges the column's type
	// exactly, as the gate does.
	it("judges a value that reads a table by the column's type where the tables are given", async () => {
		const doc = await heldTime();
		const withValue = (marked: boolean, value: Expression) =>
			produce(doc, (draft) => {
				for (const operation of draft.forms[FORM]?.caseOperations ?? [])
					for (const write of operation.writes ?? [])
						if (write.property === "date_opened") {
							write.value = value;
							if (marked) write.reservedName = true;
							else delete write.reservedName;
						}
			});
		const types = lookupTypeIndex(TABLES);
		const flips = (from: BlueprintDoc, given?: typeof types) =>
			caseWriteMarkFlips(from, FORM, () => true, given).map(
				(flip) => flip.held,
			);
		expect(flips(withValue(false, readOf(TEXT_COLUMN)), types)).toEqual([true]);
		expect(flips(withValue(true, readOf(DAY_COLUMN)), types)).toEqual([false]);
		expect(flips(withValue(true, readOf(TEXT_COLUMN)), types)).toEqual([]);
		expect(flips(withValue(false, readOf(DAY_COLUMN)), types)).toEqual([]);
		// Without the tables neither way is told.
		expect(flips(withValue(false, readOf(TEXT_COLUMN)))).toEqual([]);
		expect(flips(withValue(true, readOf(DAY_COLUMN)))).toEqual([]);
	});

	// A question patch that writes no form can still settle one: a Hidden
	// Value read inside the held value comes to give a day.
	it("puts the mark back when a Hidden Value's new value dropped it and is undone", async () => {
		const HIDDEN = testUuid("block-keys-hidden");
		const held = await heldTime();
		const withHidden = committed(held, [
			{
				kind: "addField",
				parentUuid: FORM,
				field: {
					uuid: HIDDEN,
					kind: "hidden",
					id: "visit_day",
					calculate: term(literal("later")),
				},
			} as Mutation,
		]);
		const value = coalesce(term(formField(HIDDEN)), term(formField(HIDDEN)));
		const doc = committed(withHidden, valueEdit(withHidden, value));
		expect(openingDays(doc)).toEqual([
			expect.objectContaining({ value, reservedName: true }),
		]);
		const store = createBlueprintDocStore();
		store.getState().load(doc);
		store.getState().startTracking();
		store.getState().applyMany(
			admitMutationBatch([
				{
					kind: "updateField",
					uuid: HIDDEN,
					targetKind: "hidden",
					patch: { calculate: today() },
				},
			]),
		);
		expect(openingDays(store.getState())[0]).not.toHaveProperty("reservedName");
		const inverse = store.getState().undoBatch();
		if (inverse === undefined) throw new Error("Expected an undo step.");
		const verdict = mutationCommitVerdict(
			{
				...toPersistableDoc(store.getState()),
				fieldParent: store.getState().fieldParent,
			} as BlueprintDoc,
			inverse,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		store.getState().undo();
		expect(toPersistableDoc(store.getState()).forms).toEqual(
			toPersistableDoc(doc).forms,
		);
		expect(toPersistableDoc(store.getState()).fields).toEqual(
			toPersistableDoc(doc).fields,
		);
	});

	it("shows nothing for it when changes are brought in from CommCare HQ", async () => {
		const edited = committed(await heldTime(), toDate(await heldTime()));
		const published = await readingOf(edited, edited);
		expect(
			planFromDocuments({
				ref: edited,
				now: edited,
				base: published,
				theirs: await readingOf(edited, edited),
				renamesSince: [],
			}).kind,
		).toBe("nothing");
		const renamed = produce(edited, (draft) => {
			draft.appName = "Renamed in CommCare HQ";
		});
		const theirs = await readingOf(renamed, edited);
		const plan = planFromDocuments({
			ref: edited,
			now: edited,
			base: published,
			theirs,
			renamesSince: [],
		});
		if (plan.kind !== "changes") throw new Error(`The plan is ${plan.kind}.`);
		expect(plan.target.appName).toBe("Renamed in CommCare HQ");
		expect(openingDays(plan.target)).toEqual(openingDays(edited));
		expect(openingDays(theirs)).toEqual(openingDays(edited));
	});
});
