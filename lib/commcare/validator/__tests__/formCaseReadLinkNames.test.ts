/**
 * A form's read of an ancestor case walks one index by its name
 * (`advancedModule.ts::ancestorWalk`), and the commit gate refuses a read
 * no one name walks for every case the app links.
 *
 * Contract: in a menu of members of households, a read of the household's
 * property walks the index every member the app links to a household
 * carries, whatever its relationship: the one name the app writes, the name
 * every creating operation writes where it writes several, an extension
 * link's own name (CommCare HQ's convention for a host is `host`,
 * `casexml/apps/case/const.py::DEFAULT_CASE_INDEX_IDENTIFIERS`). Where no one
 * name is on every member (one create links `home`, another `guardian`; a
 * create that links no household beside an update that links another name;
 * an update that clears or replaces the link every create writes), or where
 * the one name the child links use, the one a parent selection lists a member
 * under, is not on every member, every read of the household is
 * `FORM_CASE_READ_ACROSS_SEVERAL_LINKS` at its slot, in the checker's words
 * and the builder's. Where the child links use one name that is on every
 * member, the read walks it, so an advanced form reads the household its
 * chained load was chosen through (`case_index.reference_id`).
 *
 * The plausible failures: the read walking `index/parent` where the app links
 * the pair under several names none of which is `parent`, or under an
 * extension link named otherwise, which reads every household value blank on
 * a device; or the gate refusing a read every member's index serves.
 */
import { findOne } from "domutils";
import { current, produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	editDoc,
} from "@/lib/__tests__/docHelpers";
import { planPlacements } from "@/lib/commcare/placement";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { analyzeCaseOperationTargetOrder } from "@/lib/doc/caseOperationOrder";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { userFacingError } from "@/lib/doc/userFacingErrors";
import {
	advancedSearchInputDef,
	type BlueprintDoc,
	type BlueprintDocShape,
	blueprintDocSchema,
	type CaseOperation,
	calculatedColumn,
	type FormCaseSelection,
	implicitFormSelectionId,
	proseText,
	replacementFormSelection,
	type SharedFormSelection,
	type TargetedCaseOperation,
	type Uuid,
} from "@/lib/domain";
import { formCaseSelections } from "@/lib/domain/advancedEntryDatums";
import { ancestorWalk } from "@/lib/domain/advancedModule";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { caseOperationsWithLinkTypes } from "@/lib/domain/caseLinkOwners";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { possibleCaseOperationResultTypes } from "@/lib/domain/caseTypeFormula";
import {
	coalesce,
	concat,
	count,
	dateLiteral,
	double,
	eq,
	formField,
	gt,
	ifExpr,
	input,
	literal,
	neq,
	prop,
	subcasePath,
	switchCase,
	switchExpr,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression/builders";
import { slotContext } from "@/lib/domain/expression/context";
import { checkExpression } from "@/lib/domain/expression/typeChecker";
import type { Expression } from "@/lib/domain/expression/types";
import {
	advancedFixture,
	chosen,
	HOUSEHOLD_VISIT,
	HOUSEHOLDS,
	MEMBERS,
	OP,
	read,
	U,
	UNDER_TEST,
	VISITS,
} from "../../__tests__/advancedPlacementFixture";
import { projectEntryPoint } from "../../entryPointProjection";
import { expandDoc } from "../../expander";
import {
	formLinkProjectionContext,
	previousFrameChildren,
	projectAfterSubmit,
	selectedCaseDatumId,
	sessionDataRef,
} from "../../formLinkProjection";
import { exportedBody, inputFor } from "../../reader/__tests__/novaExport";
import { readHqApp } from "../../reader/caseManagement/__tests__/heldReading";
import { catalogAsRead } from "../../reader/caseManagement/catalog";
import { parseXml } from "../../xmlParse";
import { changesHeldAcrossUnlikeDeclarations } from "../rules/caseOperations";
import { runValidation } from "../runner";

const householdRemark: Expression = {
	kind: "term",
	term: { kind: "form-case", caseType: "household", property: "remark" },
};

interface Link {
	readonly identifier: string;
	readonly relationship?: "child" | "extension";
	readonly targetType?: string;
	/** A removal, or a case or worker lookup that can miss. */
	readonly removes?: true | "lookup" | "worker";
}

interface Options {
	readonly extension?: boolean;
	readonly update?: number;
	readonly retypeApplicant?: true | "saved-guard";
	/** Holds the members menu advanced, its load chained to the household's. */
	readonly advanced?: boolean;
}

/**
 * Households and their members. The household visit runs one operation per
 * entry of `linkings`, each linking the member it works on to the visited
 * household under that entry's names: a create, or, where `update`, an
 * update of the member chosen by id. The member's follow-up shows its note
 * only while the household has no remark. `extension` declares a member an
 * extension of its household and lists members flat.
 */
function members(
	linkings: readonly (readonly Link[])[],
	options: Options = {},
): BlueprintDoc {
	return advancedFixture({
		formType: "followup",
		menu: "members",
		heldKind: options.advanced === true,
		operations: () => [
			{
				uuid: OP("own"),
				id: "member",
				action: "own",
				writes: [{ property: "age", value: read("age") }],
			},
		],
		configure: (doc) => {
			if (options.retypeApplicant)
				doc.caseTypes = [
					...(doc.caseTypes ?? []),
					{ name: "applicant", properties: [] },
				];
			if (
				linkings.some((links) => links.some((l) => l.targetType === "clinic"))
			)
				doc.caseTypes = [
					...(doc.caseTypes ?? []),
					{ name: "clinic", properties: [] },
				];
			const remark = doc.fieldOrder[HOUSEHOLD_VISIT]?.[0] as Uuid;
			doc.forms[HOUSEHOLD_VISIT] = {
				...doc.forms[HOUSEHOLD_VISIT],
				caseOperations: [
					{
						uuid: OP("household"),
						id: "household",
						action: "own",
						writes: [{ property: "remark", value: term(formField(remark)) }],
					},
					...linkings.map((links, index) => {
						const shared = {
							uuid: OP(`member${index}`),
							id: `member${index}`,
							caseType: "member",
							...(links.some((link) => link.removes) && {
								placement: {
									kind: "save-to-case",
									path: ["nova_operations", `member${index}`],
								},
							}),
							...(links.length > 0 && {
								links: links.map((link) => ({
									identifier: link.identifier,
									targetType: link.targetType ?? "household",
									target: link.removes ? null : { kind: "session" },
									...(link.removes === "worker" && {
										target: { kind: "worker-record" },
										keepTargetId: true,
									}),
									...(link.removes === "lookup" && {
										target: {
											kind: "expression",
											expr: term(literal("absent-case")),
										},
										nativeIndex: "lookup",
									}),
									relationship: link.relationship ?? "child",
								})),
							}),
						};
						return index === options.update
							? {
									...shared,
									action: "update",
									...(options.retypeApplicant && {
										caseType: "applicant",
										retype: "member",
									}),
									...(options.retypeApplicant === "saved-guard" && {
										rename: term(formField(remark)),
										placement: {
											kind: "save-to-case",
											path: ["nova_operations", `member${index}`],
											fixedGuardTypes: { text: "applicant" },
										},
									}),
									target: {
										kind: "expression",
										expr: term(formField(remark)),
									},
								}
							: {
									...shared,
									action: "create",
									target: { kind: "new" },
									name: term(formField(remark)),
								};
					}),
				],
			} as never;
			const note = U("note");
			doc.fields[note] = {
				...doc.fields[note],
				relevant: { kind: "is-blank", left: householdRemark },
			} as never;
			if (options.extension === true) {
				doc.caseTypes = (doc.caseTypes ?? []).map((type) =>
					type.name === "member"
						? { ...type, relationship: "extension" }
						: type,
				);
				const { parentCaseModuleUuid: _flat, ...module } = doc.modules[
					MEMBERS
				] as BlueprintDocShape["modules"][Uuid] & {
					parentCaseModuleUuid?: Uuid;
				};
				doc.modules[MEMBERS] = module as never;
			}
		},
	}).doc;
}

/** The members follow-up as the HQ import file holds it. */
function memberForm(doc: BlueprintDoc) {
	const app = expandDoc(doc);
	const form = app.modules[1]?.forms[0] as unknown as {
		readonly unique_id: string;
		readonly case_references_data?: { readonly load?: unknown };
	};
	const source = (app._attachments as Record<string, string>)[
		`${form.unique_id}.xml`
	];
	if (source === undefined) throw new Error("The form has its source.");
	const xml = parseXml(source);
	const relevant = findOne(
		(element) =>
			element.name === "bind" && element.attribs.nodeset === "/data/note",
		xml.children,
	)?.attribs.relevant;
	return { load: form.case_references_data?.load, relevant, xml };
}

/** The note's condition over the member chosen as `datum`, walking `index`. */
const printed = (index: string, datum = "case_id") =>
	"string-length(string(instance('casedb')/casedb/case[@case_id = " +
	`instance('casedb')/casedb/case[@case_id = instance('commcaresession')/session/data/${datum}]` +
	`/index/${index}]/remark)) = 0`;

const codes = (doc: BlueprintDoc) =>
	runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map((finding) => finding.code);

/** Keep the same writers on branches where the household read is ambiguous. */
function withoutHouseholdRead(doc: BlueprintDoc): BlueprintDoc {
	const note = doc.fields[U("note")];
	if (note.kind !== "label" || !note.relevant)
		throw new Error("Missing the household read.");
	const { relevant: _read, ...plain } = note;
	return produce(doc, (draft) => {
		draft.fields[note.uuid] = plain;
	});
}

/** Inspect the declarations the reader saved. Deriving links again from the
 * returned operations would hide an omitted owner in the saved catalog. */
async function readLinkCatalogs(writer: BlueprintDoc) {
	const first = readHqApp(await inputFor(exportedBody(writer)));
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
	const adopted = first.draft.doc;
	const again = readHqApp(await readBackInput(adopted, servedExport(adopted)));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	return [first, again].map((reading) => {
		expect(reading.defects).toEqual([]);
		return new CaseRelationCatalog(reading.draft.doc.caseTypes ?? []);
	});
}

describe("the index a read of the household walks", () => {
	it("walks the one name every member carries", () => {
		const cases: readonly [
			string,
			readonly (readonly Link[])[],
			string,
			Options,
		][] = [
			["one name", [[{ identifier: "home" }]], "home", {}],
			[
				"two names on every create",
				[[{ identifier: "home" }, { identifier: "guardian" }]],
				"home",
				{},
			],
			[
				"parent on every create, beside another name",
				[
					[{ identifier: "home" }, { identifier: "parent" }],
					[{ identifier: "parent" }],
				],
				"parent",
				{},
			],
			[
				"a name every create writes, an update adding another",
				[[{ identifier: "home" }], [{ identifier: "guardian" }]],
				"home",
				{ update: 1 },
			],
			[
				"an extension's own name",
				[[{ identifier: "host", relationship: "extension" }]],
				"host",
				{ extension: true },
			],
			[
				// The one name the child links use is the one an advanced
				// menu chooses a member under its household by, so the read
				// walks it rather than the extension's, first in the link.
				"the advanced chain's name, beside an extension every create writes",
				[
					[
						{ identifier: "host", relationship: "extension" },
						{ identifier: "home" },
					],
				],
				"home",
				{ advanced: true },
			],
			[
				"the name left where an update removes the other",
				[
					[{ identifier: "home" }, { identifier: "guardian" }],
					[{ identifier: "home", removes: true }],
				],
				"guardian",
				{ update: 1 },
			],
			[
				"one name, beside a create that links no household",
				[[], [{ identifier: "home" }]],
				"home",
				{},
			],
		];
		for (const [label, linkings, index, options] of cases) {
			const doc = members(linkings, options);
			expect(ancestorWalk(doc, "member", "household"), label).toMatchObject({
				kind: "one",
				identifier: index,
			});
			const { relevant, load } = memberForm(doc);
			expect(relevant, label).toBe(
				printed(
					index,
					options.advanced === true ? "case_id_load_member1" : "case_id",
				),
			);
			if (options.advanced === true) {
				// HQ's build lists the member by `[index/<reference_id>=…]`, the
				// same index the read walks.
				const form = expandDoc(doc).modules[1]?.forms[0] as unknown as
					| {
							readonly actions?: { readonly load_update_cases?: unknown[] };
					  }
					| undefined;
				const [, own] = (form?.actions?.load_update_cases ?? []) as {
					readonly case_index?: { readonly reference_id?: string };
				}[];
				expect(own?.case_index?.reference_id, label).toBe(index);
			}
			expect(load).toEqual({
				"/data/note": [`#case/${index}/remark`],
			});
			expect(codes(doc), label).not.toContain(
				"FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
			);
		}
	});

	it("keeps an app whose members carry no other name exactly as it was", () => {
		const doc = members([[{ identifier: "parent" }]]);
		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("parent"));
	});

	it("keeps the saved parent choice after the last writer changes the member's type", () => {
		const doc = editDoc(
			members([[{ identifier: "home" }]], { advanced: true, update: 0 }),
			(doc) => {
				doc.caseTypes = [
					...(doc.caseTypes ?? []),
					{ name: "applicant", properties: [] },
				];
				const update = doc.forms[HOUSEHOLD_VISIT].caseOperations?.find(
					(op) => op.action === "update",
				);
				if (!update) throw new Error("Missing the member update.");
				update.retype = "applicant";
				doc.modules[MEMBERS].parentCaseLink = {
					parentUuid: HOUSEHOLDS,
					identifier: "home",
				};
			},
		);

		expect(codes(doc)).toEqual([]);
		expect(ancestorWalk(doc, "member", "household")).toEqual({
			kind: "one",
			identifier: "home",
			relationship: undefined,
		});
		expect(memberForm(doc).relevant).toBe(
			printed("home", "case_id_load_member1"),
		);
	});

	it("follows the form's parent choice over an unused menu default", () => {
		const linked = editDoc(
			members([[{ identifier: "home" }, { identifier: "guardian" }]], {
				advanced: true,
			}),
			(doc) => {
				doc.modules[MEMBERS].parentCaseLink = {
					parentUuid: HOUSEHOLDS,
					identifier: "guardian",
				};
			},
		);
		const rows = editDoc(
			[...formCaseSelections(linked, UNDER_TEST)],
			(rows) => {
				const member = rows[1].source;
				if (member.kind !== "choose" || !member.under)
					throw new Error("Missing the member's household choice.");
				expect(member.under.identifier).toBe("guardian");
				member.under.identifier = "home";
			},
		);
		const doc = editDoc(linked, (doc) => {
			doc.forms[UNDER_TEST].caseSelections = rows;
		});

		expect(codes(doc)).toEqual([]);
		const form = expandDoc(doc).modules[1].forms[0];
		if (form.doc_type !== "AdvancedForm")
			throw new Error("Expected the Advanced form.");
		expect(form.actions.load_update_cases[1].case_index).toMatchObject({
			reference_id: "home",
		});
		expect(memberForm(doc).relevant).toBe(
			printed("home", "case_id_load_member1"),
		);
	});

	function shareMemberForm(
		doc: BlueprintDocShape,
		selections: SharedFormSelection[],
	) {
		const entry = U("shared_visit");
		doc.forms[entry] = {
			uuid: entry,
			id: "shared_visit",
			name: "Shared visit",
			type: "followup",
			shadowOf: { form: UNDER_TEST, selections },
		};
		doc.formOrder[MEMBERS].push(entry);
		doc.fieldOrder[entry] = [];
	}

	it("shares the catalog within one parent choice scan and refreshes it on the next", () => {
		const advanced = members([[{ identifier: "home" }]], { advanced: true });
		const rows = [...formCaseSelections(advanced, UNDER_TEST)];
		const doc = editDoc(advanced, (doc) => {
			doc.forms[UNDER_TEST].caseSelections = rows;
			for (let i = 0; i < 24; i++) {
				const uuid = U(`shared_member_${i}`);
				doc.forms[uuid] = {
					uuid,
					id: `shared_${i}`,
					name: `Shared ${i}`,
					type: "followup",
					shadowOf: {
						form: UNDER_TEST,
						selections: structuredClone(rows.map(replacementFormSelection)),
					},
				};
				doc.formOrder[MEMBERS].push(uuid);
				doc.fieldOrder[uuid] = [];
			}
		});
		// Count whole inventories without replacing any fields. A fresh
		// acceptance root cannot retain a catalog across separate reads.
		let scans = 0;
		const counted = produce(doc, (draft) => {
			draft.fields = new Proxy(doc.fields, {
				ownKeys(target) {
					scans++;
					return Reflect.ownKeys(target);
				},
			});
		});
		expect(ancestorWalk(counted, "member", "household")).toMatchObject({
			kind: "one",
			identifier: "home",
		});
		expect(scans).toBeLessThan(12);
		const changed = editDoc(doc, (doc) => {
			const last =
				doc.forms[U("shared_member_23")].shadowOf?.selections[1].source;
			if (last?.kind !== "choose" || !last.under)
				throw new Error("Missing the last member choice.");
			last.under.identifier = "guardian";
		});
		expect(ancestorWalk(changed, "member", "household")).toMatchObject({
			kind: "several",
			why: { kind: "different-choices" },
		});
	});

	function expectParentChoiceConflict(doc: BlueprintDoc) {
		expect(codes(withoutHouseholdRead(doc))).toEqual([]);
		expect(ancestorWalk(doc, "member", "household")).toEqual({
			kind: "several",
			identifiers: ["home", "guardian"],
			why: { kind: "different-choices" },
		});
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
			{
				code: "FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
				location: { formUuid: UNDER_TEST, fieldUuid: U("note") },
				details: { selectionConflict: "true", identifiers: "home guardian" },
			},
		]);
	}

	it.each([
		["member", "guardian", "home and guardian"],
		["member", "guardian", "home alone"],
		["visit", "guardian", "home and guardian"],
		["visit", "guardian", "home alone"],
		["visit", "home", "home and guardian"],
	] as const)(
		"checks a shared %s entry's parent choice of %s when the app writes %s",
		(caseType, identifier, written) => {
			const links = [{ identifier: "home" }];
			if (written === "home and guardian")
				links.push({ identifier: "guardian" });
			const linked = editDoc(members([links], { advanced: true }), (doc) => {
				doc.modules[MEMBERS].parentCaseLink = {
					parentUuid: HOUSEHOLDS,
					identifier: "home",
				};
			});
			const rows = [...formCaseSelections(linked, UNDER_TEST)];
			const selections = structuredClone(rows.map(replacementFormSelection));
			const member = selections[1].source;
			if (member.kind !== "choose" || !member.under)
				throw new Error("Missing the member's household choice.");
			// A visit can supply the member's ID slot. Both entries still
			// open the original XForm, which reads through one index.
			selections[1].caseType = caseType;
			member.module = caseType === "visit" ? VISITS : MEMBERS;
			member.under.identifier = identifier;
			const doc = editDoc(linked, (doc) => {
				doc.forms[UNDER_TEST].caseSelections = rows;
				shareMemberForm(doc, selections);
			});

			if (identifier === "home") {
				expect(codes(doc)).toEqual([]);
				expect(memberForm(doc).relevant).toBe(
					printed("home", "case_id_load_member1"),
				);
				return;
			}
			expectParentChoiceConflict(doc);
		},
	);

	it.each(["parent", "guardian"])(
		"checks a parent choice of %s when the writer supplies the parent type",
		(identifier) => {
			const parentless = editDoc(
				members([[{ identifier: "parent" }]], { advanced: true }),
				(doc) => {
					const memberType = doc.caseTypes?.find(
						(type) => type.name === "member",
					);
					if (!memberType) throw new Error("Missing the member type.");
					delete memberType.parent_type;
				},
			);
			const rows = [...formCaseSelections(parentless, UNDER_TEST)];
			const doc = editDoc(parentless, (doc) => {
				doc.forms[UNDER_TEST].caseSelections = rows;
				shareMemberForm(doc, [
					replacementFormSelection(rows[0]),
					{
						...replacementFormSelection(rows[1]),
						caseType: "visit",
						source: {
							kind: "choose",
							module: VISITS,
							under: { selection: rows[0].uuid, identifier },
						},
					},
				]);
			});
			expect(codes(withoutHouseholdRead(doc))).toEqual([]);
			if (identifier === "guardian") {
				expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
				return;
			}
			expect(codes(doc)).toEqual([]);
			expect(memberForm(doc).relevant).toBe(
				printed("parent", "case_id_load_member1"),
			);
		},
	);

	it("keeps home when the shared parent choice is a visit replacing an independent household", () => {
		const advanced = members([[{ identifier: "home" }]], { advanced: true });
		const [household, chosenMember] = formCaseSelections(advanced, UNDER_TEST);
		if (chosenMember.source.kind !== "choose" || !chosenMember.source.under)
			throw new Error("Missing the member's household choice.");
		const member = editDoc(chosenMember, (member) => {
			if (member.source.kind === "choose") delete member.source.under;
		});
		const doc = editDoc(advanced, (doc) => {
			doc.forms[UNDER_TEST].caseSelections = [household, member];
			shareMemberForm(doc, [
				{
					...replacementFormSelection(household),
					caseType: "visit",
					source: { kind: "choose", module: VISITS },
				},
				{
					...replacementFormSelection(member),
					source: {
						kind: "choose",
						module: MEMBERS,
						under: { selection: household.uuid, identifier: "guardian" },
					},
				},
			]);
		});

		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(
			printed("home", "case_id_load_member1"),
		);
	});

	it("detects a conflicting parent choice when the household replaces an independent visit", () => {
		const advanced = members([[{ identifier: "home" }]], { advanced: true });
		const [household, member] = formCaseSelections(advanced, UNDER_TEST);
		const visit: FormCaseSelection = {
			uuid: U("separate_visit"),
			name: "Separate visit",
			tag: "separate_visit",
			caseType: "visit",
			source: { kind: "choose", module: VISITS },
		};
		const doc = editDoc(advanced, (doc) => {
			doc.forms[UNDER_TEST].caseSelections = [visit, household, member];
			// The shared entry skips the original household choice. Its first
			// choice supplies the household the visit is selected under.
			shareMemberForm(doc, [
				{
					...replacementFormSelection(visit),
					caseType: "household",
					source: { kind: "choose", module: HOUSEHOLDS },
				},
				{
					...replacementFormSelection(member),
					caseType: "visit",
					source: {
						kind: "choose",
						module: VISITS,
						under: { selection: visit.uuid, identifier: "guardian" },
					},
				},
			]);
		});

		expectParentChoiceConflict(doc);
	});

	it.each(["parent", "guardian"])(
		"checks a district parent choice through a replacement visit by %s",
		(identifier) => {
			const districts = editDoc(
				members([[{ identifier: "home" }]], { advanced: true }),
				(doc) => {
					doc.caseTypes = [
						...(doc.caseTypes ?? []).map((type) =>
							type.name === "household" || type.name === "visit"
								? { ...type, parent_type: "district" }
								: type,
						),
						{
							name: "district",
							properties: [{ name: "remark", label: proseText("Remark") }],
						},
						{ name: "patient", parent_type: "visit", properties: [] },
					];
					for (const id of ["district", "patient"]) {
						const uuid = U(id);
						doc.modules[uuid] = {
							uuid,
							id,
							name: id,
							caseType: id,
							caseListMenuItem: {},
							caseListConfig: caseListConfig([
								{ field: "case_name", header: "Name" },
							]),
						};
						doc.moduleOrder.push(uuid);
						doc.formOrder[uuid] = [];
					}
					const note = doc.fields[U("note")];
					if (note.kind !== "label")
						throw new Error("Missing the member note.");
					note.relevant = {
						kind: "is-blank",
						left: term({
							kind: "form-case",
							caseType: "district",
							property: "remark",
						}),
					};

					// Both lists narrow by district. The original reaches it through
					// the member's household, the shared entry through the patient's visit.
					doc.modules[HOUSEHOLDS].parentCaseModuleUuid = U("district");
				},
			);
			const rows = [...formCaseSelections(districts, UNDER_TEST)];
			const [district, household, member] = rows;
			const doc = editDoc(districts, (doc) => {
				doc.forms[UNDER_TEST].caseSelections = rows;
				shareMemberForm(doc, [
					replacementFormSelection(district),
					{
						...replacementFormSelection(household),
						caseType: "visit",
						source: {
							kind: "choose",
							module: VISITS,
							under: { selection: district.uuid, identifier },
						},
					},
					{
						...replacementFormSelection(member),
						caseType: "patient",
						source: {
							kind: "choose",
							module: U("patient"),
							under: { selection: household.uuid, identifier: "home" },
						},
					},
				]);
			});

			if (identifier === "parent") {
				expect(codes(doc)).toEqual([]);
				expect(memberForm(doc).load).toEqual({
					"/data/note": ["#case/home/parent/remark"],
				});
				return;
			}
			expect(codes(withoutHouseholdRead(doc))).toEqual([]);
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
				{
					code: "FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
					location: { formUuid: UNDER_TEST, fieldUuid: U("note") },
					details: {
						hashtag: "#district/remark",
						childCaseType: "household",
						parentCaseType: "district",
						selectionConflict: "true",
					},
				},
			]);
		},
	);
});

describe("the case Android keeps on Previous", () => {
	const begin = testUuid("begin");
	const completion = testUuid("completion");
	const finish = testUuid("finish");
	const inspect = testUuid("inspect");
	const district = {
		identifier: "district",
		relationship: "child",
		targetType: "district",
	} as const;

	function visits(
		route: "shared tag" | "different tag" | "retyped" | "home",
		clinicNote: "text" | "date" = "text",
	) {
		const list = () => {
			const config = caseListConfig([{ field: "case_name", header: "Name" }]);
			config.columns[0].visibleInDetail = false;
			return config;
		};
		const target = {
			type: "form",
			moduleUuid: completion,
			formUuid: finish,
		} as const;
		const doc = buildDoc({
			caseTypes: [
				{ name: "visit", properties: [{ name: "note", label: "Note" }] },
				{
					name: "clinic",
					properties: [{ name: "note", label: "Note", data_type: clinicNote }],
				},
				{ name: "reviewed", properties: [{ name: "note", label: "Note" }] },
				{ name: "district", properties: [] },
			],
			modules: [
				{
					name: "Start",
					caseType: "visit",
					caseListConfig: { ...list(), additionalCaseTypes: ["clinic"] },
					forms: [
						{
							uuid: begin,
							name: "Begin",
							type: "followup",
							fields: [{ kind: "text", id: "opening" }],
							formLinks: [{ target }],
						},
					],
				},
				{
					uuid: completion,
					name: "Completion",
					caseType: "visit",
					caseListConfig: list(),
					forms: [
						{
							uuid: finish,
							name: "Finish",
							type: "followup",
							postSubmit: route === "home" ? "app_home" : "previous",
							fields: [{ uuid: U("outcome"), kind: "text", id: "outcome" }],
						},
						{
							uuid: inspect,
							name: "Inspect",
							type: "followup",
							postSubmit: "firstMenu",
							fields: [{ uuid: U("note"), kind: "text", id: "note" }],
						},
					],
				},
			],
		});
		return editDoc(doc, (doc) => {
			doc.appSettings.runsOnlyOn = "android";
			doc.modules[completion].autoSelectSingle = true;
			// Each form owns a different selection. Only the physical tag can
			// put the same case before both commands on the Completion menu.
			for (const uuid of [finish, inspect]) {
				const other = uuid === inspect && route === "different tag";
				doc.forms[uuid].caseSelections = [
					{
						uuid: testUuid(`${uuid}-visit`),
						name: "Visit",
						tag: other ? "other" : "visit",
						caseType: "visit",
						source: { kind: "choose", module: completion },
					},
				];
			}
			if (route === "retyped")
				doc.forms[finish].caseOperations?.push({
					uuid: OP("review"),
					id: "review",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					retype: "reviewed",
				});
			// The answer supplies the update. The lookup generates no type guard.
			doc.forms[inspect].caseOperations = [
				{
					uuid: OP("inspect"),
					id: "inspect",
					action: "own",
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "inspect"],
					},
					writes: [{ property: "note", value: read("note") }],
					links: [
						{
							...district,
							target: { kind: "expression", expr: term(literal("district-1")) },
							nativeIndex: "lookup",
						},
					],
				},
			];
		});
	}

	/** `doc` with `edit` applied to Inspect's own case. */
	function editInspectOwn(
		doc: BlueprintDoc,
		edit: (
			own: Extract<CaseOperation, { action: "own" }>,
			doc: BlueprintDocShape,
		) => void,
	): BlueprintDoc {
		return editDoc(doc, (doc) => {
			const own = doc.forms[inspect].caseOperations?.[0];
			if (own?.action !== "own") throw new Error("Inspect needs its own case.");
			edit(own, doc);
		});
	}

	function expectDateConflict(doc: BlueprintDoc, formUuid: Uuid, id: string) {
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toMatchObject([
			{
				code: "CASE_OPERATION_TARGET_TYPE_MISMATCH",
				location: { formUuid, field: OP(id) },
				details: { reason: "type-change" },
			},
		]);
	}

	it.each([
		["shared tag", "clinic"],
		["different tag", undefined],
		["home", undefined],
		["retyped", "reviewed"],
	] as const)(
		"checks Inspect's note and district after Finish (%s)",
		(route, extra) => {
			const doc = visits(route);
			expect(codes(doc)).toEqual([]);
			const ctx = formLinkProjectionContext(doc);
			const linked = projectAfterSubmit(doc, ctx, begin)?.links[0].children;
			expect(linked).toContainEqual({
				type: "datum",
				id: "case_id_visit",
				value: sessionDataRef("case_id"),
			});
			if (route !== "home")
				expect(previousFrameChildren(doc, ctx, completion, finish)).toEqual([
					{ type: "command", id: "m1" },
					route === "different tag"
						? { type: "command", id: "m1-f0" }
						: {
								type: "datum",
								id: "case_id_visit",
								value: sessionDataRef("case_id_visit"),
							},
				]);
			for (const catalog of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(catalogAsRead(doc)),
			]) {
				expect(catalog.edges("visit", "district")).toEqual([district]);
				for (const type of ["clinic", "reviewed"])
					expect(catalog.edges(type, "district")).toEqual(
						type === extra ? [district] : [],
					);
			}

			const changed = visits(route, "date");
			if (extra === "clinic") expectDateConflict(changed, inspect, "inspect");
			else expect(codes(changed)).toEqual([]);
		},
	);

	it("checks the clinic's Date property when Inspect saves only its Text answer", () => {
		const changed = editDoc(visits("shared tag", "date"), (doc) => {
			delete doc.forms[inspect].caseOperations?.[0].links;
		});
		expectDateConflict(changed, inspect, "inspect");
	});

	it.each(["planned", "held"])(
		"checks the carried clinic on a %s Advanced load",
		(mode) => {
			for (const type of ["date", "text"] as const) {
				const unplaced = editInspectOwn(visits("shared tag", type), (own) => {
					delete own.links;
					delete own.placement;
				});
				const own = unplaced.forms[inspect].caseOperations?.[0];
				if (own?.action !== "own")
					throw new Error("Inspect needs its own case.");
				const choice = planPlacements(unplaced, inspect).placements.get(
					own.uuid,
				)?.placement;
				expect(choice?.kind).toBe("advanced");
				const changed =
					mode === "held"
						? editInspectOwn(unplaced, (own) => {
								own.placement = choice;
							})
						: unplaced;
				if (type === "date") expectDateConflict(changed, inspect, "inspect");
				else expect(codes(changed)).toEqual([]);
			}
		},
	);

	it.each(["linked", "mixed", "missing parent", "file", "file on date"])(
		"checks the actual destination on a carried Advanced load (%s)",
		(mode) => {
			const file = mode.startsWith("file");
			const changed = editInspectOwn(
				visits(
					"shared tag",
					mode === "mixed" || mode === "file on date" ? "date" : "text",
				),
				(own, doc) => {
					delete own.links;
					delete own.placement;
					if (file) {
						addFixtureField(doc, inspect, {
							uuid: U("photo"),
							id: "photo",
							kind: "image",
							label: proseText("Photo"),
						});
						own.writes = [
							{
								property: "note",
								value: term({ kind: "capture-link", field: U("photo") }),
							},
						];
					} else {
						for (const type of doc.caseTypes ?? []) {
							if (
								type.name === "visit" ||
								(type.name === "clinic" && mode !== "missing parent")
							)
								type.parent_type = "district";
							if (type.name === "district")
								type.properties.push({
									name: "note",
									label: proseText("Note"),
								});
						}
						own.writes = [
							{
								property: "note",
								value: read("note"),
								via: [{ identifier: "parent" }],
							},
							...(mode === "mixed"
								? [{ property: "note", value: read("note") }]
								: []),
						];
					}
				},
			);
			const own = changed.forms[inspect].caseOperations?.[0];
			if (own?.action !== "own") throw new Error("Missing Inspect");
			expect(
				planPlacements(changed, inspect).placements.get(own.uuid)?.placement
					.kind,
			).toBe("advanced");
			if (mode === "linked" || mode === "file")
				expect(codes(changed)).toEqual([]);
			else expectDateConflict(changed, inspect, "inspect");
		},
	);

	it.each(["a parent survey", "a calculated load before Inspect's visit"])(
		"reopens Finish's picker when %s breaks the shared prefix",
		(reason) => {
			const shared = visits("shared tag", "date");
			const [start] = shared.moduleOrder;
			const nested = reason === "a parent survey";
			const doc = editDoc(shared, (doc) => {
				if (nested) {
					// Previous compares Completion's forms with Start's forms too.
					doc.modules[completion].parentModuleUuid = start;
					const survey = testUuid("survey");
					doc.forms[survey] = {
						uuid: survey,
						name: "Survey",
						id: "survey",
						type: "survey",
					};
					doc.formOrder[start].unshift(survey);
					addFixtureField(doc, survey, {
						uuid: U("memo"),
						id: "memo",
						kind: "text",
						label: proseText("Memo"),
					});
				} else {
					doc.forms[inspect].caseSelections?.unshift({
						uuid: testUuid("district-choice"),
						name: "District",
						tag: "district",
						caseType: "district",
						source: { kind: "expression", value: term(literal("district-1")) },
					});
				}
			});
			expect(codes(doc)).toEqual([]);
			const ctx = formLinkProjectionContext(doc);
			for (const form of [finish, inspect])
				expect(selectedCaseDatumId(doc, ctx, completion, form)).toBe(
					"case_id_visit",
				);
			expect(previousFrameChildren(doc, ctx, completion, finish)).toEqual([
				...(nested ? [{ type: "command", id: "m0" }] : []),
				{ type: "command", id: "m1" },
				{ type: "command", id: "m1-f0" },
			]);
			const graph = appCaseRelationCatalog(doc);
			expect(graph.edges("visit", "district")).toEqual([district]);
			expect(graph.edges("clinic", "district")).toEqual([]);
		},
	);

	function firstMenuVisits(route: "Previous" | "Back", note: "text" | "date") {
		return editDoc(visits("home", note), (doc) => {
			// Begin opens a clinic on Home. Inspect stays inside a separate
			// visit menu. Both request the same scalar on their Basic lists.
			const start = doc.modules[doc.moduleOrder[0]];
			start.caseType = "clinic";
			start.formsInMenuAbove = true;
			delete start.caseListConfig?.additionalCaseTypes;
			delete doc.modules[completion].autoSelectSingle;
			for (const uuid of [finish, inspect])
				delete doc.forms[uuid].caseSelections;
			if (route === "Previous") {
				delete doc.forms[begin].formLinks;
				doc.forms[begin].postSubmit = "previous";
			} else {
				// No form returns to Previous. Back out of the linked form
				// and the clinic selected before its command is still on Home.
				doc.forms[begin].formLinks = [
					{ uuid: testUuid("again"), target: { type: "this-form" } },
				];
			}
		});
	}

	it.each(["Previous", "Back"] as const)(
		"checks a clinic retained on Home by %s when Inspect opens in another menu",
		(route) => {
			const doc = firstMenuVisits(route, "text");
			expect(codes(doc)).toEqual([]);
			const ctx = formLinkProjectionContext(doc);
			const frame =
				route === "Previous"
					? previousFrameChildren(doc, ctx, doc.moduleOrder[0], begin)
					: projectAfterSubmit(doc, ctx, begin)?.links[0].children;
			expect(frame).toEqual([
				{ type: "datum", id: "case_id", value: sessionDataRef("case_id") },
				...(route === "Back" ? [{ type: "command", id: "m0-f0" }] : []),
			]);
			expect(selectedCaseDatumId(doc, ctx, completion, inspect)).toBe(
				"case_id",
			);
			for (const catalog of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(catalogAsRead(doc)),
			]) {
				expect(catalog.edges("visit", "district")).toEqual([district]);
				expect(catalog.edges("clinic", "district")).toEqual([district]);
			}
			expectDateConflict(firstMenuVisits(route, "date"), inspect, "inspect");
			const web = editDoc(firstMenuVisits(route, "date"), (doc) => {
				doc.appSettings.runsOnlyOn = "web-apps";
			});
			expect(codes(web)).toEqual([]);
			expect(appCaseRelationCatalog(web).edges("clinic", "district")).toEqual(
				[],
			);
		},
	);

	it.each(["first", "second"] as const)(
		"keeps a conversion on Back from a linked form before submitting it when Begin is %s on Home",
		(position) => {
			let doc = editDoc(firstMenuVisits("Back", "text"), (doc) => {
				if (position === "second") {
					// The ordinary picker belongs to the first command. A link
					// can put the converted ID before a different command.
					const plain = testUuid("plain-clinic");
					doc.forms[plain] = {
						uuid: plain,
						id: "plain_clinic",
						name: "Check clinic",
						type: "followup",
						postSubmit: "app_home",
						caseOperations: [
							{ uuid: OP("plain"), id: "clinic", action: "own" },
						],
					};
					doc.formOrder[doc.moduleOrder[0]].unshift(plain);
					addFixtureField(doc, plain, {
						uuid: U("memo"),
						id: "memo",
						kind: "text",
						label: proseText("Memo"),
					});
				}
				doc.forms[begin].caseOperations?.push({
					uuid: OP("convert"),
					id: "convert",
					action: "update",
					caseType: "clinic",
					target: { kind: "session" },
					retype: "reviewed",
				});
			});
			expect(codes(doc)).toEqual([]);
			const ctx = formLinkProjectionContext(doc);
			expect(projectAfterSubmit(doc, ctx, begin)?.links[0].children).toEqual([
				{ type: "datum", id: "case_id", value: sessionDataRef("case_id") },
				{ type: "command", id: position === "first" ? "m0-f0" : "m0-f1" },
			]);
			for (const catalog of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(catalogAsRead(doc)),
			]) {
				for (const type of ["visit", "clinic", "reviewed"])
					expect(catalog.edges(type, "district")).toEqual([district]);
			}
			doc = editDoc(doc, (doc) => {
				const note = doc.caseTypes
					?.find((type) => type.name === "reviewed")
					?.properties.find((property) => property.name === "note");
				if (!note) throw new Error("Expected the reviewed case's note.");
				note.data_type = "date";
			});
			expectDateConflict(doc, inspect, "inspect");

			// Opening the menu afresh cannot give Inspect the converted ID.
			doc = editDoc(doc, (doc) => {
				delete doc.forms[begin].formLinks;
				doc.forms[begin].postSubmit = "app_home";
			});
			expect(codes(doc)).toEqual([]);
			expect(appCaseRelationCatalog(doc).edges("reviewed", "district")).toEqual(
				[],
			);
		},
	);

	it("checks a saved type guard on a plain menu with Previous and no form links", () => {
		const doc = editDoc(visits("home"), (doc) => {
			delete doc.forms[begin].formLinks;
			delete doc.modules[doc.moduleOrder[0]].caseListConfig
				?.additionalCaseTypes;
			delete doc.modules[completion].autoSelectSingle;
			for (const uuid of [finish, inspect])
				delete doc.forms[uuid].caseSelections;
			doc.forms[finish].postSubmit = "previous";
			doc.forms[finish].caseOperations?.push({
				uuid: OP("review"),
				id: "review",
				action: "update",
				caseType: "visit",
				target: { kind: "session" },
				rename: term(literal("Reviewed")),
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "review"],
					fixedRetypeGuardType: "reviewed",
				},
			});
		});
		expect(codes(doc)).toEqual([]);
		expect(appCaseRelationCatalog(doc).edges("reviewed", "district")).toEqual([
			district,
		]);
	});

	it("checks Finish's first write when Previous can reopen Finish after its own type change", () => {
		for (const destination of ["app_home", "previous"] as const) {
			const doc = editDoc(visits("retyped"), (doc) => {
				const form = doc.forms[finish];
				form.postSubmit = destination;
				for (const type of doc.caseTypes ?? [])
					if (type.name === "visit" || type.name === "reviewed")
						type.properties.push({
							name: "outcome",
							label: proseText("Outcome"),
							data_type: type.name === "visit" ? "text" : "date",
						});
				// The first visit reaches this write before the conversion. Only
				// returning to Finish with that ID can save it on a reviewed case.
				form.caseOperations?.splice(1, 0, {
					uuid: OP("record"),
					id: "record",
					action: "update",
					caseType: "visit",
					target: { kind: "session" },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "record"],
					},
					writes: [{ property: "outcome", value: read("outcome") }],
				});
			});
			if (destination === "previous") expectDateConflict(doc, finish, "record");
			else expect(codes(doc)).toEqual([]);
		}
	});
});

describe("a saved case ID beside another connection", () => {
	const answer = U("home_id");
	const optional = term(formField(answer));
	const selected = chosen(HOUSEHOLDS);
	const fixed = term(literal("household-42"));
	const condition = eq(optional, literal("use-selection"));

	function updateHome(
		expr: Expression,
		options: {
			guarded?: boolean;
			choice?: "required" | "optional";
			condition?: Expression;
		} = {},
	) {
		const doc = members(
			[
				[{ identifier: "home" }],
				[{ identifier: "home" }, { identifier: "guardian" }],
			],
			{ update: 1 },
		);
		return editDoc(doc, (doc) => {
			// This answer can be omitted independently of the name used on
			// creation and the ID of the member being updated.
			addFixtureField(doc, HOUSEHOLD_VISIT, {
				uuid: answer,
				id: "home_id",
				label: proseText("Household"),
				...(options.choice
					? {
							kind: "single_select" as const,
							...(options.choice === "required" && {
								required: { kind: "match-all" as const },
							}),
							optionsSource: {
								kind: "cases" as const,
								caseType: "household",
								labelProperty: "case_name",
							},
						}
					: { kind: "text" as const }),
			});
			const update = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[2];
			const home = update?.links?.[0];
			if (update?.action !== "update" || !home)
				throw new Error("Missing the member's household update.");
			if (options.condition) update.condition = options.condition;
			update.placement = {
				kind: "save-to-case",
				path: options.condition
					? ["nova_operations", `nova_condition_${update.id}`, update.id]
					: ["nova_operations", update.id],
			};
			home.target = { kind: "expression", expr };
			if (!options.guarded) home.keepTargetId = true;
		});
	}

	type HouseholdLink = NonNullable<CaseOperation["links"]>[number];
	interface HouseholdLookups {
		readonly doc: BlueprintDocShape;
		readonly update: TargetedCaseOperation;
		readonly home: HouseholdLink;
		readonly guardian: HouseholdLink;
	}

	/** The update linking both names by `expr`, with `edit` applied to it. */
	function householdLookups(
		expr: Expression,
		edit?: (lookups: HouseholdLookups) => void,
	): BlueprintDoc {
		return editDoc(updateHome(expr, { guarded: true }), (doc) => {
			const update = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[2];
			const [home, guardian] = update?.links ?? [];
			if (update?.action !== "update" || !home || !guardian)
				throw new Error("Missing the member's two household links.");
			guardian.target = { kind: "expression", expr: structuredClone(expr) };
			home.nativeIndex = "lookup";
			update.links = [guardian, home];
			edit?.({ doc, update, home, guardian });
		});
	}

	it.each(["guardian", "home"])(
		"keeps home when one check covers both household lookups (%s first)",
		async (first) => {
			const doc = householdLookups(optional, ({ update, home, guardian }) => {
				if (first === "home") update.links = [home, guardian];
			});
			expect(codes(doc)).toEqual([]);
			expect(memberForm(doc).relevant).toBe(printed("home"));

			// On first import either name can receive the identical check.
			// Every create wrote only home, so the read still needs that name.
			const reading = readHqApp(await inputFor(exportedBody(doc)));
			if (reading.kind !== "read")
				throw new Error(JSON.stringify(reading.findings));
			expect(reading.defects).toEqual([]);
			const adopted = reading.draft.doc;
			expect(ancestorWalk(adopted, "member", "household")).toMatchObject({
				kind: "one",
				identifier: "home",
			});
		},
	);

	it("keeps home when only the later check uses its household ID", () => {
		const id = concat(term(literal("id-")), optional);
		const doc = householdLookups(id, ({ update, guardian }) => {
			update.links?.unshift({
				...guardian,
				identifier: "contact",
				target: { kind: "expression", expr: fixed },
			});
		});
		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("home"));
	});

	it("uses the checked household when parent is a clinic ID labelled as a household", () => {
		const linked = members([
			[
				{ identifier: "parent", removes: "lookup" },
				{ identifier: "home" },
				{ identifier: "site", targetType: "clinic" },
			],
		]);
		const doc = editDoc(linked, (draft) => {
			delete draft.modules[MEMBERS].parentCaseModuleUuid;
			const links = draft.forms[HOUSEHOLD_VISIT].caseOperations?.[1].links;
			if (!links) throw new Error("Missing the member's links.");
			const [parent, home, site] = links;
			parent.nativeIndex = { lookupType: "clinic" };
			for (const link of [parent, site])
				link.target = { kind: "expression", expr: term(literal("clinic-1")) };
			home.target = { kind: "expression", expr: term(literal("house-1")) };
		});
		expect(codes(doc)).toEqual([]);
		// Site protects the lookup from a miss but requires a clinic.
		// The note must read the real household through home.
		expect(memberForm(doc).relevant).toBe(printed("home"));
		expect(ancestorWalk(doc, "member", "clinic")).toMatchObject({
			kind: "one",
			identifier: "site",
		});
		expect(ancestorWalk(doc, "member", "household")).toMatchObject({
			kind: "one",
			identifier: "home",
		});
	});

	it.each([
		{ initial: "home", selection: undefined, expected: undefined },
		{
			initial: "home and guardian",
			selection: undefined,
			expected: "guardian",
		},
		{ initial: "home and guardian", selection: "home", expected: undefined },
		{
			initial: "home and guardian",
			selection: "guardian",
			expected: "guardian",
		},
	])(
		"counts a guarded clinic lookup replacing home on a member created with $initial and selected by $selection",
		({ initial, selection, expected }) => {
			const home = { identifier: "home" };
			const guardian = { identifier: "guardian" };
			const linked = members(
				[
					initial === "home" ? [home] : [home, guardian],
					[guardian, { ...home, targetType: "clinic", removes: "lookup" }],
				],
				{ update: 1, advanced: selection !== undefined },
			);
			const doc = editDoc(linked, (doc) => {
				if (selection)
					doc.modules[MEMBERS].parentCaseLink = {
						parentUuid: HOUSEHOLDS,
						identifier: selection,
					};
				const links = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[2].links;
				if (!links) throw new Error("Missing the member's clinic update.");
				// Office requires a match for the very ID home looks up. A saved
				// update always replaces home with a clinic, leaving only guardian
				// pointing at a household.
				const clinicId = () => term(literal("clinic-1"));
				links[1].target = { kind: "expression", expr: clinicId() };
				links.push({
					identifier: "office",
					targetType: "clinic",
					target: { kind: "expression", expr: clinicId() },
					relationship: "child",
				});
			});
			if (!expected) {
				expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
				if (selection)
					expect(ancestorWalk(doc, "member", "household")).toMatchObject({
						kind: "several",
						why: { kind: "child-name", identifier: selection },
					});
			} else {
				expect(codes(doc)).toEqual([]);
				expect(memberForm(doc).relevant).toBe(
					printed(expected, selection ? "case_id_load_member1" : "case_id"),
				);
			}
			expect(ancestorWalk(doc, "member", "clinic")).toMatchObject({
				kind: "one",
				identifier: "office",
			});
		},
	);

	it.each([
		["a conditional ID", ifExpr(condition, fixed, optional)],
		[
			"a choice with a calculated fallback",
			switchExpr(optional, [switchCase(literal("default"), fixed)], {
				kind: "call",
				fn: "substr",
				args: [optional, term(literal(1))],
			}),
		],
	] as const)("keeps home when both lookups use %s", (_, id) => {
		const doc = householdLookups(id);
		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("home"));
	});

	it.each([
		["the clock", gt(today(), dateLiteral("2030-01-01"))],
		[
			"a fresh draw",
			eq({ kind: "call", fn: "uuid", args: [term(literal(1))] }, literal("A")),
		],
		[
			"a wildcard",
			eq(
				{ ...formField(answer), spelling: "absolute", rootWildcard: true },
				literal("default"),
			),
		],
	] as const)("cannot rely on both lookups testing %s", (_, test) => {
		const doc = householdLookups(ifExpr(test, fixed, selected));
		expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
	});

	it.each(["other ID", "other type", "no check", "fresh draw"])(
		"still counts a possible miss on home with %s",
		(change) => {
			const doc = householdLookups(
				change === "fresh draw"
					? concat(term(literal("id-")), {
							kind: "call",
							fn: "uuid",
							args: [term(literal(1))],
						})
					: optional,
				({ guardian, home }) => {
					if (change === "other ID")
						guardian.target = { kind: "expression", expr: fixed };
					if (change === "other type") home.targetType = "pet";
					if (change === "no check") guardian.nativeIndex = "lookup";
				},
			);
			expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
		},
	);

	it("compares the opening types even when both links say household", () => {
		const doc = householdLookups(fixed, ({ doc, update }) => {
			update.target = { kind: "expression", expr: term(literal("member-42")) };
			// The guard checks for a pet at opening. The independent household
			// lookup misses on that same ID, clearing home on a successful update.
			doc.forms[HOUSEHOLD_VISIT].caseOperations?.splice(2, 0, {
				uuid: OP("convert"),
				id: "convert",
				action: "update",
				caseType: "pet",
				target: { kind: "expression", expr: fixed },
				retype: "household",
			});
		});
		expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
		// When home also looks for a pet, both links select the same ID
		// and the earlier update makes it a household before the write.
		const aligned = editDoc(doc, (draft) => {
			const update = draft.forms[HOUSEHOLD_VISIT].caseOperations?.[3];
			const home = update?.links?.find((link) => link.identifier === "home");
			if (!home) throw new Error("Missing the member's home link.");
			home.nativeIndex = { lookupType: "pet" };
		});
		expect(codes(aligned)).toEqual([]);
		expect(memberForm(aligned).relevant).toBe(printed("home"));
	});

	it.each([
		["an optional answer", optional],
		["an optional branch", ifExpr(condition, selected, optional)],
		["an answer that can be spaces", coalesce(optional, selected)],
		[
			"a fallback after spaces",
			coalesce(ifExpr(condition, fixed, term(literal(" "))), selected),
		],
		[
			"a branch Core trims to blank",
			ifExpr(condition, term(literal(" ")), fixed),
		],
	] as const)("cannot rely on home supplied by %s", (_, expression) => {
		const doc = updateHome(expression);
		expect(ancestorWalk(doc, "member", "household")).toEqual({
			kind: "several",
			identifiers: ["home", "guardian"],
			why: { kind: "no-name" },
		});
		expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
	});

	it("keeps home when the update requires the saved answer to equal a nonblank ID", () => {
		// A blank answer skips the whole update. The member still has
		// the home link from creation, without a guardian link.
		const doc = updateHome(optional, { condition: eq(optional, fixed) });
		blueprintDocSchema.parse(toPersistableDoc(doc));
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("home"));
	});

	function expectAmbiguousRead(doc: BlueprintDoc) {
		blueprintDocSchema.parse(toPersistableDoc(doc));
		expect(codes(withoutHouseholdRead(doc))).toEqual([]);
		expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
	}

	it("keeps the declared links of an update that never runs without relying on it to set either ID", () => {
		const skipped = () =>
			updateHome(optional, { condition: { kind: "match-none" } });
		const doc = skipped();
		blueprintDocSchema.parse(toPersistableDoc(doc));
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("home"));
		expect(appCaseRelationCatalog(doc).edges("member", "guardian")).toEqual([
			{
				identifier: "guardian",
				targetType: "household",
				relationship: "child",
			},
		]);

		// Without the initial link, neither name has an active writer.
		const alone = editDoc(skipped(), (doc) => {
			const create = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[1];
			if (create?.action !== "create") throw new Error("Missing the member.");
			delete create.links;
		});
		expectAmbiguousRead(alone);
	});

	const wildcard = term({
		...formField(answer),
		spelling: "absolute",
		rootWildcard: true,
	});
	it.each([
		["the update always runs", optional, { kind: "match-all" }],
		["the update excludes just one ID", optional, neq(optional, fixed)],
		["the tested ID trims to blank", optional, eq(optional, literal(" "))],
		["the condition reads a wildcard", optional, eq(wildcard, fixed)],
		["the link reads a wildcard", wildcard, eq(optional, fixed)],
	] as const)("cannot rely on home when %s", (_, value, when) => {
		expectAmbiguousRead(updateHome(value, { condition: when }));
	});

	it.each(["another", "a repeated"])(
		"cannot rely on home when the update tests %s answer",
		(source) => {
			const repeated = source === "a repeated";
			const other = U("other_id");
			const tested = term(formField(other));
			const parent = repeated ? U("entries") : HOUSEHOLD_VISIT;
			const updated = updateHome(repeated ? tested : optional, {
				condition: eq(tested, fixed),
			});
			const doc = editDoc(updated, (doc) => {
				if (repeated) {
					addFixtureField(doc, HOUSEHOLD_VISIT, {
						uuid: parent,
						id: "entries",
						kind: "repeat",
						repeat_mode: "user_controlled",
						label: proseText("Entries"),
					});
					const update = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[2];
					if (
						update?.action !== "update" ||
						update.placement?.kind !== "save-to-case"
					)
						throw new Error("Missing the saved household update.");
					update.forEach = { repeat: parent };
					update.placement.repeat = parent;
				}
				addFixtureField(doc, parent, {
					uuid: other,
					id: "other_id",
					kind: "text",
					label: proseText("Another household"),
				});
			});
			expectAmbiguousRead(doc);
		},
	);

	it("cannot rely on a required case choice read through a wildcard root", () => {
		const doc = updateHome(wildcard, { choice: "required" });
		const writer = withoutHouseholdRead(doc);
		expect(codes(writer)).toEqual([]);
		const app = expandDoc(writer);
		const form = app.modules[0]?.forms[0] as unknown as { unique_id: string };
		const source = (app._attachments as Record<string, string>)[
			`${form.unique_id}.xml`
		];
		if (source === undefined) throw new Error("Missing the visit form.");
		const bind = findOne(
			(element) =>
				element.name === "bind" &&
				element.attribs.nodeset ===
					"/data/nova_operations/member1/case/index/home",
			parseXml(source).children,
		);
		expect(bind?.attribs.calculate).toBe("/*/home_id");
		expect(codes(doc)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
	});

	it.each(["plain", "numbers", "android-numbers", "app"] as const)(
		"checks whether required Android text is trimmed by its widget (%s)",
		(widget) => {
			const doc = editDoc(updateHome(optional), (doc) => {
				doc.appSettings.runsOnlyOn = "android";
				const field = doc.fields[answer];
				if (field.kind !== "text")
					throw new Error("Missing the text question.");
				field.required = { kind: "match-all" };
				if (widget === "app")
					field.androidApp = {
						kind: "open-app",
						action: "org.example.GET_ID",
						send: [],
						receive: [],
					};
				else if (widget !== "plain") field.keypad = widget;
			});
			expect(codes(doc)).toEqual(
				widget === "plain" ? [] : ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"],
			);
		},
	);

	function homeFromRestoredCase() {
		return editDoc(updateHome(term(prop("household", "case_id"))), (doc) => {
			doc.appSettings.runsOnlyOn = "android";
			const [own, create, update] =
				doc.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
			if (!own || !create?.links || !update?.links)
				throw new Error("Missing the household visit changes.");
			// Neither change needs the linked household to be present. The
			// member and guardian can both be other cases the worker holds.
			delete own.writes;
			create.links[0].target = { kind: "expression", expr: fixed };
			update.links[1].target = { kind: "expression", expr: fixed };
		});
	}

	it.each(["web-apps", "android"] as const)(
		"reads a deep-linked case ID from the restored cases on %s",
		(platform) => {
			const doc = editDoc(homeFromRestoredCase(), (doc) => {
				doc.appSettings.runsOnlyOn = platform;
				const form = doc.forms[HOUSEHOLD_VISIT];
				form.entryPoint = { uuid: U("visit_link"), id: "visit_link" };
			});
			expect(codes(doc)).toEqual(
				platform === "web-apps" ? [] : ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"],
			);
		},
	);

	it.each([false, true])(
		"checks a deep link on a second entry of the same form (%s)",
		(linked) => {
			const advanced = editDoc(homeFromRestoredCase(), (doc) => {
				doc.modules[HOUSEHOLDS].heldKind = "advanced";
			});
			const entry = U("another_visit");
			const selections = formCaseSelections(advanced, HOUSEHOLD_VISIT).map(
				replacementFormSelection,
			);
			const doc = editDoc(advanced, (doc) => {
				doc.forms[entry] = {
					uuid: entry,
					name: "Another visit",
					id: "another_visit",
					type: "followup",
					shadowOf: { form: HOUSEHOLD_VISIT, selections },
				};
				if (linked)
					doc.forms[entry].entryPoint = { uuid: U("visit_link"), id: "visit" };
				doc.formOrder[HOUSEHOLDS].push(entry);
				doc.fieldOrder[entry] = [];
			});
			expect(codes(doc)).toEqual(
				linked ? ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"] : [],
			);
		},
	);

	it.each([
		[false, false, []],
		[true, false, ["visit"]],
		[true, true, ["visit", "household"]],
	] as const)(
		"checks the menu link's household selection (parent %s, shared tag %s)",
		(parent, sameTag, selections) => {
			const other = U("other_visit");
			const doc = editDoc(homeFromRestoredCase(), (doc) => {
				// A shared first choice alone does not bind the household.
				doc.modules[HOUSEHOLDS] = {
					...doc.modules[HOUSEHOLDS],
					heldKind: "advanced",
					...(parent && { parentCaseModuleUuid: VISITS }),
					entryPoint: { uuid: U("households_link"), id: "households" },
				};
				doc.forms[other] = {
					uuid: other,
					name: "Other visit",
					id: "other_visit",
					type: "followup",
					caseOperations: [
						{ uuid: OP("other_household"), id: "household", action: "own" },
					],
				};
				doc.formOrder[HOUSEHOLDS].push(other);
				addFixtureField(doc, other, {
					uuid: U("memo"),
					id: "memo",
					kind: "text",
					label: proseText("Memo"),
				});
				for (const form of [HOUSEHOLD_VISIT, other])
					doc.forms[form].heldSelectionTags = {
						[implicitFormSelectionId(form, HOUSEHOLDS)]:
							form === other && !sameTag ? "other_household" : "household",
					};
			});
			const link = projectEntryPoint(doc, {
				kind: "module",
				moduleUuid: HOUSEHOLDS,
			});
			expect(link.requiredSelections.map((row) => row.caseType)).toEqual(
				selections,
			);
			expect(codes(doc)).toEqual(
				sameTag ? ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"] : [],
			);
		},
	);

	it.each([
		["nested", MEMBERS],
		["containing", HOUSEHOLDS],
	] as const)(
		"assigns the link only to the selected household when the update names the %s menu",
		(_, menu) => {
			const link = {
				identifier: "companion",
				targetType: "pet",
				relationship: "child",
			} as const;
			const fixture = advancedFixture({
				formType: "followup",
				menu: "members",
				heldKind: false,
				nested: true,
				operations: () => [
					{ uuid: OP("own"), id: "household", action: "own" },
					{
						uuid: OP("connect"),
						id: "connect",
						action: "update",
						// This saved label never assigns a type. The block writes
						// an answer and saves the link ID without a type guard.
						caseType: "visit",
						target: { kind: "expression", expr: chosen(menu) },
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "connect"],
							keepTargetId: true,
						},
						writes: [{ property: "remark", value: read("name") }],
						links: [
							{
								...link,
								target: { kind: "expression", expr: term(literal("pet-42")) },
								keepTargetId: true,
							},
						],
					},
				],
			});
			// Both menus use the same household. There is no second choice.
			const doc = editDoc(fixture.doc, (doc) => {
				delete doc.modules[MEMBERS].parentCaseModuleUuid;
				doc.modules[MEMBERS].caseType = "household";
			});
			blueprintDocSchema.parse(toPersistableDoc(doc));
			expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
			const target = findOne(
				(element) =>
					element.name === "bind" &&
					element.attribs.nodeset ===
						"/data/nova_operations/connect/case/@case_id",
				memberForm(doc).xml.children,
			);
			expect(target?.attribs.calculate).toBe(
				"instance('commcaresession')/session/data/case_id",
			);
			for (const catalog of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(catalogAsRead(doc)),
			]) {
				for (const { name } of doc.caseTypes ?? [])
					expect(catalog.edges(name, link.identifier)).toEqual(
						name === "household" ? [link] : [],
					);
			}
		},
	);

	it.each(["household", "visit"] as const)(
		"checks which case a nested menu link takes from its containing menu (%s)",
		(caseType) => {
			const doc = editDoc(homeFromRestoredCase(), (doc) => {
				doc.modules[VISITS].caseType = caseType;
				doc.modules[HOUSEHOLDS].parentModuleUuid = VISITS;
				doc.moduleOrder = [VISITS, HOUSEHOLDS, MEMBERS];
				doc.modules[HOUSEHOLDS].entryPoint = {
					uuid: U("households_link"),
					id: "households",
				};
				// The survey keeps the nested menu from requiring any case itself.
				const survey = U("survey");
				doc.forms[survey] = {
					uuid: survey,
					name: "Survey",
					id: "survey",
					type: "survey",
				};
				doc.formOrder[HOUSEHOLDS].push(survey);
				addFixtureField(doc, survey, {
					uuid: U("memo"),
					id: "memo",
					kind: "text",
					label: proseText("Memo"),
				});
			});
			const { requiredSelections } = projectEntryPoint(doc, {
				kind: "module",
				moduleUuid: HOUSEHOLDS,
			});
			expect(requiredSelections).toMatchObject([
				{ moduleUuid: VISITS, caseType },
			]);
			const visitId = selectedCaseDatumId(
				doc,
				formLinkProjectionContext(doc),
				HOUSEHOLDS,
				HOUSEHOLD_VISIT,
			);
			expect(visitId).toBeDefined();
			expect(requiredSelections[0].argumentId === visitId).toBe(
				caseType === "household",
			);
			expect(codes(doc)).toEqual(
				caseType === "household" ? ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"] : [],
			);
		},
	);

	it.each([false, true])(
		"counts a listed form link only while its menu link is active (%s)",
		(active) => {
			const route = U("clinic");
			const doc = editDoc(homeFromRestoredCase(), (doc) => {
				doc.modules[route] = {
					uuid: route,
					id: "clinic",
					name: "Clinic",
					caseListConfig: caseListConfig([
						{ field: "case_name", header: "Household" },
					]),
					...(active && {
						entryPoint: { uuid: U("clinic_link"), id: "clinic" },
					}),
					formsFromMenu: {
						menuUuid: HOUSEHOLDS,
						entryPoints: [
							{
								formUuid: HOUSEHOLD_VISIT,
								entryPoint: { uuid: U("clinic_visit"), id: "clinic_visit" },
							},
						],
					},
				};
				doc.moduleOrder.push(route);
				doc.formOrder[route] = [];
			});
			expect(codes(doc)).toEqual(
				active ? ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"] : [],
			);
		},
	);

	it("can still read through guardian when every member carries it", () => {
		const doc = editDoc(updateHome(optional), (doc) => {
			const create = doc.forms[HOUSEHOLD_VISIT].caseOperations?.[1];
			if (!create?.links) throw new Error("Missing the member's first link.");
			create.links.push({ ...create.links[0], identifier: "guardian" });
		});
		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("guardian"));
	});

	it.each([
		["a guarded answer", optional, { guarded: true }],
		["a required case choice", optional, { choice: "required" }],
		[
			"an optional case choice with a fallback",
			coalesce(optional, selected),
			{ choice: "optional" },
		],
		[
			"an empty branch with a fallback",
			coalesce(ifExpr(condition, fixed, term(literal(""))), selected),
			{},
		],
		[
			"an answer only when it equals a nonblank ID",
			ifExpr(eq(optional, fixed), term(formField(answer)), fixed),
			{},
		],
		["the visited case ID", term(prop("household", "case_id")), {}],
		["a selection or a fixed ID", ifExpr(condition, selected, fixed), {}],
		[
			"a selection or a new UUID",
			ifExpr(condition, selected, { kind: "call", fn: "uuid", args: [] }),
			{},
		],
		["an ID with a fixed prefix", concat(term(literal("id-")), optional), {}],
	] as const)("keeps home supplied by %s", (_, expression, options) => {
		const doc = updateHome(expression, options);
		expect(codes(doc)).toEqual([]);
		expect(memberForm(doc).relevant).toBe(printed("home"));
	});
});

describe("a read no one name walks for every member", () => {
	const doc = members([[{ identifier: "home" }], [{ identifier: "guardian" }]]);

	it("is several names, with no walk the gate admits", () => {
		expect(ancestorWalk(doc, "member", "household")).toEqual({
			kind: "several",
			identifiers: ["home", "guardian"],
			why: { kind: "no-name" },
		});
	});

	it("is several names where a create links no household and an update links a member under another name", () => {
		// Members registered alone and later assigned carry only `guardian`,
		// so `home`, the one name the linking create writes, is not on them.
		const assigned = members(
			[[], [{ identifier: "home" }], [{ identifier: "guardian" }]],
			{ update: 2 },
		);
		expect(ancestorWalk(assigned, "member", "household")).toEqual({
			kind: "several",
			identifiers: ["home", "guardian"],
			why: { kind: "no-name" },
		});
		expect(codes(assigned)).toContain("FORM_CASE_READ_ACROSS_SEVERAL_LINKS");
	});

	it.each(["the same form", "another form"] as const)(
		"counts a member converted from a photo with no home link in %s",
		(where) => {
			const changed = editDoc(
				members([[{ identifier: "home" }], [], [{ identifier: "guardian" }]], {
					update: 2,
				}),
				(changed) => {
					changed.caseTypes = [
						...(changed.caseTypes ?? []),
						{ name: "photo", properties: [] },
					];
					const operations =
						changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
					const [, first, second, guardian] = operations;
					if (
						first?.action !== "create" ||
						!first.links ||
						second?.action !== "create" ||
						guardian?.action !== "update"
					)
						throw new Error("Expected two creates and a guardian update.");
					// Existing members can acquire either connection. Neither update
					// guarantees a home for the member born without one.
					operations.push({
						...guardian,
						uuid: OP("connect_home"),
						id: "connect_home",
						target: {
							kind: "expression" as const,
							expr: term(literal("existing-member")),
						},
						links: current(first.links),
					});
					for (const create of [first, second]) {
						create.caseType = "photo";
						create.placement = {
							kind: "save-to-case",
							path: ["nova_operations", create.id],
						};
						const id = `convert_${create.id}`;
						const convert: typeof guardian = {
							uuid: OP(id),
							id,
							action: "update",
							caseType: "photo",
							target: { kind: "op", opUuid: create.uuid },
							retype: "member",
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", id],
							},
						};
						if (create === first || where === "the same form") {
							operations.push(convert);
							continue;
						}
						operations.splice(operations.indexOf(create), 1);
						const other = U("other_visit");
						changed.formOrder[HOUSEHOLDS].push(other);
						changed.forms[other] = {
							uuid: other,
							name: "Other visit",
							id: "other_visit",
							type: "followup",
							caseOperations: [
								{ uuid: OP("other_household"), id: "household", action: "own" },
								create,
								convert,
							],
						};
						addFixtureField(changed, other, {
							uuid: U("other_name"),
							id: "other_name",
							kind: "text",
							label: proseText("Name"),
						});
						create.name = read("other_name");
					}
				},
			);
			// The first photo keeps its home link; give the second the same one.
			const firstLinks = changed.forms[HOUSEHOLD_VISIT].caseOperations?.find(
				(op) => op.uuid === OP("member0"),
			)?.links;
			const other =
				where === "the same form" ? HOUSEHOLD_VISIT : U("other_visit");
			const both = editDoc(changed, (both) => {
				const linked = both.forms[other].caseOperations?.find(
					(op) => op.uuid === OP("member1"),
				);
				if (!linked) throw new Error("Expected the second photo.");
				linked.links = structuredClone(firstLinks);
			});

			const createdTypes = (app: BlueprintDoc) =>
				app.formOrder[HOUSEHOLDS].flatMap((form) =>
					[...caseOperationsWithLinkTypes(app, form, "household")]
						.filter(({ creating }) => creating)
						.map(({ operation, types }) => [operation.id, ...types]),
				);
			expect(ancestorWalk(changed, "member", "household")).toMatchObject({
				kind: "several",
				why: { kind: "no-name" },
			});
			expect(createdTypes(changed)).toEqual([
				["member0", "member"],
				["member1", "member"],
			]);
			expect(codes(withoutHouseholdRead(changed))).toEqual([]);
			expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);

			expect(createdTypes(both)).toEqual([
				["member0", "member"],
				["member1", "member"],
			]);
			expect(ancestorWalk(both, "member", "household")).toMatchObject({
				kind: "one",
				identifier: "home",
			});
			expect(codes(both)).toEqual([]);
			expect(memberForm(both).relevant).toBe(printed("home"));
		},
	);

	it.each([
		[true, "household"],
		[true, ""],
		[true, "clinic"],
		["lookup", "household"],
		["lookup", "clinic"],
		["worker", "commcare-user"],
	] as const)(
		"has several names when an update can remove the common name (%s, '%s')",
		(removes, targetType) => {
			const removed = members(
				[
					[{ identifier: "home" }],
					[
						{ identifier: "home", removes, targetType },
						{ identifier: "guardian" },
					],
				],
				{ update: 1 },
			);
			expect(ancestorWalk(removed, "member", "household")).toMatchObject({
				kind: "several",
				why: { kind: "no-name" },
			});
			expect(codes(removed)).toContain("FORM_CASE_READ_ACROSS_SEVERAL_LINKS");
		},
	);

	it("counts a lookup miss on the member a type change leaves behind", () => {
		const changed = members(
			[
				[{ identifier: "home" }],
				[{ identifier: "home", removes: "lookup" }, { identifier: "guardian" }],
			],
			{ update: 1, retypeApplicant: true },
		);
		expect(ancestorWalk(changed, "member", "household")).toMatchObject({
			kind: "several",
			why: { kind: "no-name" },
		});
		expect(ancestorWalk(changed, "applicant", "household")).toMatchObject({
			kind: "one",
			identifier: "parent",
		});
		expect(codes(changed)).toContain("FORM_CASE_READ_ACROSS_SEVERAL_LINKS");
	});

	it.each([
		"conditional",
		"always",
		"alias",
		"untyped alias",
		"possible alias",
	] as const)(
		"checks a home lookup on the selected case after a type change (%s)",
		async (change) => {
			const untyped = change === "untyped alias";
			const possible = change === "possible alias";
			const alias = change === "alias" || untyped || possible;
			const severalTypes = change !== "always";
			// The order proof keeps the lookup's snapshot type. A successful
			// retype of the selected member's ID leaves only a visit. A
			// literal ID could name this member or someone else.
			const mayStayMember = change === "conditional" || possible;
			// A miss clears home by name regardless of its relationship. A hit
			// writes an extension so the catalogs can distinguish this writer
			// from the child link every member receives at creation.
			const home = {
				identifier: "home",
				targetType: "household",
				relationship: "extension",
			} as const;
			const changed = editDoc(
				members([[{ identifier: "home" }], [{ identifier: "guardian" }]], {
					update: 1,
				}),
				(changed) => {
					const operations = changed.forms[UNDER_TEST].caseOperations ?? [];
					const [own] = operations;
					if (own?.action !== "own")
						throw new Error("Missing the member load.");
					delete own.writes;
					operations.push(
						{
							uuid: OP("convert"),
							id: "convert",
							action: "update",
							caseType: untyped ? "" : "member",
							target: alias
								? {
										kind: "expression",
										expr: term(
											possible
												? literal("member-1")
												: prop("member", "case_id"),
										),
									}
								: { kind: "session" },
							retype: "visit",
							...(change === "conditional" && {
								retypeCondition: neq(formField(U("name")), literal("stay")),
							}),
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "convert"],
								...(untyped && {
									keepTargetId: true,
									editorCaseType: "commcare-user",
									noRetypeKeyGuard: true,
								}),
							},
						},
						{
							uuid: OP("connect"),
							id: "connect",
							action: "update",
							caseType: alias ? "member" : "visit",
							target: { kind: "session" },
							links: [
								{
									...home,
									target: {
										kind: "expression",
										expr: term(literal("absent-case")),
									},
									nativeIndex: "lookup",
								},
							],
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "connect"],
							},
						},
					);
				},
			);
			const operations = changed.forms[UNDER_TEST].caseOperations ?? [];
			const order = analyzeCaseOperationTargetOrder(
				changed,
				UNDER_TEST,
				operations,
			);
			expect(order.directTargetTypes.get(OP("connect"))).toEqual(
				severalTypes ? new Set(["member", "visit"]) : undefined,
			);
			if (alias)
				expect(order.typeChangesMet.get(OP("connect"))?.changes).toEqual([
					OP("convert"),
				]);

			const writer = withoutHouseholdRead(changed);
			expect(codes(writer)).toEqual([]);
			const { xml } = memberForm(writer);
			const bind = (path: string) =>
				findOne(
					(element) =>
						element.name === "bind" &&
						element.attribs.nodeset ===
							`/data/nova_operations/connect/case/${path}`,
					xml.children,
				)?.attribs;
			expect(bind("index/home")?.calculate).toBeDefined();
			expect(bind("update/case_type")?.calculate).toBe(
				severalTypes ? undefined : "'visit'",
			);
			for (const catalog of [
				appCaseRelationCatalog(writer),
				new CaseRelationCatalog(catalogAsRead(writer)),
				...(alias ? await readLinkCatalogs(writer) : []),
			]) {
				expect(catalog.edges("member", "home")).toEqual([
					{ ...home, relationship: "child" },
					...(mayStayMember ? [home] : []),
				]);
				expect(catalog.edges("visit", "home")).toEqual([home]);
			}
			if (mayStayMember) {
				expect(ancestorWalk(changed, "member", "household")).toEqual({
					kind: "several",
					identifiers: ["home", "guardian"],
					why: { kind: "no-name" },
				});
				expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
			} else {
				expect(codes(changed)).toEqual([]);
				expect(memberForm(changed).relevant).toBe(printed("home"));
			}
		},
	);

	it.each(["create", "guard", "conditional update", "fixed update"] as const)(
		"checks a later link change on the types left by a %s",
		(source) => {
			// One member keeps home. The next case can be a visit or a
			// member. The update uses its ID on either branch and leaves it
			// with just guardian, by adding guardian or by removing home.
			const home = { identifier: "home" };
			const guardian = { identifier: "guardian" };
			const changed = editDoc(
				members(
					[
						[home],
						source === "guard" ? [home, guardian] : [],
						source === "guard" ? [{ ...home, removes: true }] : [guardian],
					],
					{ update: 2 },
				),
				(changed) => {
					const operations =
						changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
					const [, , create, update] = operations;
					if (create?.action !== "create" || update?.action !== "update")
						throw new Error("Missing the new case and its later update.");
					const answer = formField(changed.fieldOrder[HOUSEHOLD_VISIT][0]);
					const type = ifExpr(
						eq(answer, literal("join")),
						term(literal("member")),
						term(literal("visit")),
					);
					create.placement = {
						kind: "save-to-case",
						path: ["nova_operations", create.id],
					};
					if (source === "create") {
						create.caseType = "";
						create.typeExpression = type;
					} else if (source === "guard") {
						create.caseType = "visit";
						create.guardTypeExpressions = [{ guard: "text", value: type }];
					} else {
						operations.splice(3, 0, {
							uuid: OP("convert"),
							id: "convert",
							action: "update",
							caseType: "member",
							target: { kind: "op", opUuid: create.uuid },
							retype: "visit",
							...(source === "conditional update" && {
								condition: neq(answer, literal("join")),
							}),
						});
					}
					update.caseType = "visit";
					update.target = { kind: "op", opUuid: create.uuid };
					update.placement = {
						kind: "save-to-case",
						path: ["nova_operations", update.id],
					};
				},
			);
			const catalog = appCaseRelationCatalog(changed);
			if (source === "fixed update") {
				expect(codes(changed)).toEqual([]);
				expect(catalog.edges("member", "guardian")).toEqual([]);
				expect(memberForm(changed).relevant).toBe(printed("home"));
				return;
			}
			expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
			expect(ancestorWalk(changed, "member", "household")).toMatchObject({
				kind: "several",
				identifiers: ["home", "guardian"],
				why: { kind: "no-name" },
			});
			expect(catalog.edges("member", "guardian")).toEqual([
				{
					identifier: "guardian",
					targetType: "household",
					relationship: "child",
				},
			]);
		},
	);

	it.each(["after", "inside"] as const)(
		"checks a later link change %s the group that turns a member into a visit",
		(position) => {
			const changed = editDoc(
				members([[{ identifier: "home" }], [], [{ identifier: "guardian" }]], {
					update: 2,
				}),
				(changed) => {
					const operations =
						changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
					const [, , create, update] = operations;
					if (create?.action !== "create" || update?.action !== "update")
						throw new Error("Missing the new case and its later update.");
					create.placement = {
						kind: "save-to-case",
						path: ["nova_operations", create.id],
					};
					const target = { kind: "op", opUuid: create.uuid } as const;
					operations.splice(3, 0, {
						uuid: OP("convert"),
						id: "convert",
						action: "update",
						caseType: "member",
						target,
						retype: "visit",
					});
					update.target = target;
					update.caseType = "visit";
					const group = U("visits_only");
					addFixtureField(changed, HOUSEHOLD_VISIT, {
						kind: "group",
						uuid: group,
						id: "visits_only",
						relevant: neq(
							formField(changed.fieldOrder[HOUSEHOLD_VISIT][0]),
							literal("join"),
						),
					});
					addFixtureField(changed, group, {
						kind: "case_change",
						uuid: U("convert"),
						id: "convert",
						operationUuid: OP("convert"),
					});
					const parent = position === "inside" ? group : HOUSEHOLD_VISIT;
					addFixtureField(changed, parent, {
						kind: "case_change",
						uuid: U(update.id),
						id: update.id,
						operationUuid: update.uuid,
					});
				},
			);
			// Only an update outside the group can put guardian on a member.
			const edges = appCaseRelationCatalog(changed).edges("member", "guardian");
			if (position === "inside") {
				expect(codes(changed)).toEqual([]);
				expect(edges).toEqual([]);
				expect(memberForm(changed).relevant).toBe(printed("home"));
			} else {
				expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
				expect(edges).toHaveLength(1);
			}
		},
	);

	it.each([false, true])(
		"checks a later link change across groups that share a condition (repeated %s)",
		(repeated) => {
			const changed = editDoc(
				members([[{ identifier: "home" }], [], [{ identifier: "guardian" }]], {
					update: 2,
				}),
				(changed) => {
					const operations =
						changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
					const [, , create, update] = operations;
					if (create?.action !== "create" || update?.action !== "update")
						throw new Error("Missing the new case and its later update.");
					const parent = repeated ? U("entries") : HOUSEHOLD_VISIT;
					if (repeated)
						addFixtureField(changed, HOUSEHOLD_VISIT, {
							uuid: parent,
							id: "entries",
							kind: "repeat",
							repeat_mode: "user_controlled",
							label: proseText("Entries"),
						});
					const answer = formField(changed.fieldOrder[HOUSEHOLD_VISIT][0]);
					for (const id of ["visits", "connections"])
						addFixtureField(changed, parent, {
							uuid: U(id),
							id,
							kind: "group",
							relevant: neq(answer, literal("join")),
						});
					// The case first exists inside visits. Whenever connections runs,
					// it uses the ID from that same row, already converted to a visit.
					const target = { kind: "op", opUuid: create.uuid } as const;
					operations.splice(3, 0, {
						uuid: OP("convert"),
						id: "convert",
						action: "update",
						caseType: "member",
						target,
						retype: "visit",
					});
					update.target = target;
					update.caseType = "visit";
					for (const operation of operations.slice(2)) {
						if (repeated && operation.action !== "own")
							operation.forEach = { repeat: parent };
						const group = operation === update ? U("connections") : U("visits");
						addFixtureField(changed, group, {
							kind: "case_change",
							uuid: U(operation.id),
							id: operation.id,
							operationUuid: operation.uuid,
						});
					}
				},
			);
			expect(codes(changed)).toEqual([]);
			expect(memberForm(changed).relevant).toBe(printed("home"));
			const catalog = appCaseRelationCatalog(changed);
			expect(catalog.edges("member", "guardian")).toEqual([]);
			expect(catalog.edges("visit", "guardian")).toHaveLength(1);
		},
	);

	it.each([
		"saved index only",
		"implicit type update",
		"property write",
		"undeclared on the skipped type",
		"number on the skipped type",
		"date on the skipped type",
		"session retype",
		"disabled session retype",
		"earlier empty update",
	] as const)(
		"checks a later link change when only the conversion needs a conditional pet (%s)",
		async (change) => {
			const writesRemark =
				change === "property write" ||
				change === "undeclared on the skipped type" ||
				change === "number on the skipped type" ||
				change === "date on the skipped type";
			const changed = editDoc(
				members([[{ identifier: "home" }], [], [{ identifier: "guardian" }]], {
					update: 2,
				}),
				(changed) => {
					const operations =
						changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
					const [own, , create, update] = operations;
					const guardian = update?.links?.[0];
					if (
						own?.action !== "own" ||
						create?.action !== "create" ||
						update?.action !== "update" ||
						!guardian
					)
						throw new Error("Missing the new member and its later connection.");
					create.placement = {
						kind: "save-to-case",
						path: ["nova_operations", create.id],
					};
					const answer = formField(changed.fieldOrder[HOUSEHOLD_VISIT][0]);
					const target = { kind: "op", opUuid: create.uuid } as const;
					const session =
						change === "session retype" || change === "disabled session retype";
					if (session) {
						delete own.writes;
						guardian.keepTargetId = true;
					}
					operations.splice(
						3,
						0,
						session
							? {
									uuid: OP("pet"),
									id: "pet",
									action: "update",
									caseType: "household",
									target: { kind: "session" },
									retype: "pet",
									condition: neq(answer, literal("join")),
									placement: {
										kind: "save-to-case",
										path: ["nova_operations", "if_pet", "pet"],
									},
								}
							: {
									uuid: OP("pet"),
									id: "pet",
									action: "create",
									caseType: "pet",
									target: { kind: "new" },
									name: term(answer),
									condition: neq(answer, literal("join")),
									placement: {
										kind: "save-to-case",
										path: ["nova_operations", "pet"],
									},
								},
						{
							uuid: OP("convert"),
							id: "convert",
							action: "update",
							caseType: "member",
							target,
							retype: "visit",
							links: [
								{
									identifier: "patient",
									relationship: "child",
									targetType: "pet",
									target: session
										? { kind: "session" }
										: { kind: "op", opUuid: OP("pet") },
								},
							],
						},
					);
					if (change === "disabled session retype") {
						operations.splice(4, 0, {
							uuid: OP("never"),
							id: "never",
							action: "update",
							caseType: "pet",
							target: { kind: "session" },
							retype: "household",
							retypeCondition: { kind: "match-none" },
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "never"],
								noRetypeKeyGuard: true,
							},
						});
					}
					if (change === "earlier empty update") {
						operations.splice(5, 0, {
							uuid: OP("touch"),
							id: "touch",
							action: "update",
							caseType: "visit",
							target,
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "touch"],
							},
						});
					}
					update.target = target;
					update.caseType = "visit";
					update.placement = {
						kind: "save-to-case",
						path: ["nova_operations", update.id],
						...((session ||
							change === "saved index only" ||
							change === "earlier empty update") && {
							noImplicitUpdate: true,
						}),
					};
					if (writesRemark && change !== "undeclared on the skipped type") {
						const member = changed.caseTypes?.find(
							(type) => type.name === "member",
						);
						if (!member) throw new Error("Missing the member case type.");
						member.properties.push({
							name: "remark",
							label: proseText("Remark"),
							...(change === "date on the skipped type" && {
								data_type: "date" as const,
							}),
							...(change === "number on the skipped type" && {
								data_type: "int" as const,
							}),
						});
					}
					if (writesRemark)
						update.writes = [{ property: "remark", value: term(answer) }];
				},
			);
			const operations = changed.forms[HOUSEHOLD_VISIT].caseOperations ?? [];
			const update = operations.find(({ uuid }) => uuid === OP("member2"));
			if (update === undefined)
				throw new Error("Missing the later connection.");
			// Without a pet, the conversion is skipped but the later link runs.
			const order = analyzeCaseOperationTargetOrder(
				changed,
				HOUSEHOLD_VISIT,
				operations,
			);
			expect(order.guards.get(OP("convert"))).toEqual(new Set([OP("pet")]));
			expect(order.guards.get(update.uuid)).toEqual(new Set());

			// Omit only the follow-up's read to export the same writer even
			// where the read is unsafe. An otherwise empty update assigns the
			// declared type. A saved index alone or a real write leaves it as is.
			const writer = withoutHouseholdRead(changed);
			// A number beside text passes validation, but the reader still
			// names the later change. An undeclared remark takes the write's type.
			if (writesRemark) {
				const unlike = changesHeldAcrossUnlikeDeclarations(
					writer,
					HOUSEHOLD_VISIT,
					HOUSEHOLDS,
				);
				expect([...unlike]).toEqual(
					change === "number on the skipped type" ? [update.uuid] : [],
				);
			}
			if (change === "date on the skipped type") {
				// The household answer is text. Without the pet it would be
				// written to the member's date property instead of the visit.
				expect(codes(writer)).toEqual(["CASE_OPERATION_TARGET_TYPE_MISMATCH"]);
				return;
			}
			expect(codes(writer)).toEqual([]);
			const app = expandDoc(writer);
			const form = app.modules[0]?.forms[0] as unknown as { unique_id: string };
			const source = (app._attachments as Record<string, string>)[
				`${form.unique_id}.xml`
			];
			if (source === undefined) throw new Error("Missing the visit form.");
			const xml = parseXml(source);
			const bind = (path: string, id = update.id) =>
				findOne(
					(element) =>
						element.name === "bind" &&
						element.attribs.nodeset ===
							`/data/nova_operations/${id}/case/${path}`,
					xml.children,
				)?.attribs;
			expect(bind("index/guardian")?.calculate).toBeDefined();
			const implicit =
				change === "implicit type update" || change === "earlier empty update";
			if (change === "earlier empty update")
				expect(bind("update/case_type", "touch")?.calculate).toBe("'visit'");
			expect(bind("update/case_type")?.calculate).toBe(
				change === "implicit type update" ? "'visit'" : undefined,
			);
			if (writesRemark) expect(bind("update/remark")?.calculate).toBeDefined();

			expect(codes(changed)).toEqual(
				implicit ? [] : ["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"],
			);
			const catalog = appCaseRelationCatalog(changed);
			expect(catalog.edges("member", "guardian")).toHaveLength(
				implicit ? 0 : 1,
			);
			expect(catalog.edges("visit", "guardian")).toHaveLength(1);
			if (!writesRemark) return;
			const read = readHqApp(await readBackInput(writer, servedExport(writer)));
			expect(read.defects).toEqual([]);
			if (change === "number on the skipped type") {
				expect(
					read.kind === "read" ? [] : read.findings.map(({ code }) => code),
				).toEqual([
					"questions/a-change-of-a-case-that-may-hold-several-types-writing-a-property-they-declare-unlike",
				]);
			} else if (read.kind !== "read")
				throw new Error(JSON.stringify(read.findings));
		},
	);

	function registrationWithLink(
		condition: "type" | "whole change" | "none",
		identifier: "parent" | "guardian",
	) {
		const registration = U("register");
		const target = { kind: "op", opUuid: OP("register") } as const;
		const answer = formField(U("new_name"));
		const changed = editDoc(members([[{ identifier: "home" }]]), (changed) => {
			changed.forms[registration] = {
				uuid: registration,
				name: "Register",
				id: "register",
				type: "registration",
				caseOperations: [
					{
						uuid: target.opUuid,
						id: "register",
						action: "own",
						name: term(answer),
						placement: {
							kind: "save-to-case",
							path: ["nova_operations", "register"],
						},
					},
					{
						uuid: OP("convert"),
						id: "convert",
						action: "update",
						caseType: "member",
						target,
						retype: "visit",
						...(condition === "type" && {
							retypeCondition: neq(answer, literal("join")),
						}),
						...(condition === "whole change" && {
							condition: neq(answer, literal("join")),
						}),
						placement: {
							kind: "save-to-case",
							path:
								condition === "whole change"
									? ["nova_operations", "nova_condition_convert", "convert"]
									: ["nova_operations", "convert"],
						},
					},
					{
						uuid: OP("connect"),
						id: "connect",
						action: "update",
						caseType: "visit",
						target,
						links: [
							{
								identifier,
								targetType: "household",
								relationship: "child",
								target: {
									kind: "expression",
									expr: term(literal("household-42")),
								},
								keepTargetId: true,
							},
						],
						placement: {
							kind: "save-to-case",
							path:
								condition === "whole change"
									? ["nova_operations", "nova_condition_connect", "connect"]
									: ["nova_operations", "connect"],
						},
					},
				],
			};
			changed.formOrder[MEMBERS].push(registration);
			addFixtureField(changed, registration, {
				uuid: U("new_name"),
				id: "new_name",
				kind: "text",
				label: proseText("Name"),
			});
		});
		return { changed, registration };
	}

	it.each(["type", "whole change", "none"] as const)(
		"checks a later link change to the registration's own ID (condition on %s)",
		async (condition) => {
			const { changed, registration } = registrationWithLink(
				condition,
				"guardian",
			);

			// Use the emitter's condition wrappers. An ordinary form group
			// has its own relevance and does not grant an inherited guard.
			// The follow-on block inherits the condition on the whole change.
			// A condition on the type alone leaves the later block unguarded.
			const order = analyzeCaseOperationTargetOrder(
				changed,
				registration,
				changed.forms[registration].caseOperations ?? [],
			);
			expect(order.guards.get(OP("connect"))).toEqual(
				new Set(condition === "whole change" ? [OP("convert")] : []),
			);
			const catalog = appCaseRelationCatalog(changed);
			if (condition === "type") {
				expect(order.directTargetTypes.get(OP("connect"))).toEqual(
					new Set(["member", "visit"]),
				);
				expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
				expect(catalog.edges("member", "guardian")).toHaveLength(1);
			} else {
				expect(codes(changed)).toEqual([]);
				expect(catalog.edges("member", "guardian")).toEqual([]);
			}
			expect(catalog.edges("visit", "guardian")).toHaveLength(1);

			const writer = withoutHouseholdRead(changed);
			expect(codes(writer)).toEqual([]);
			const guardian = {
				identifier: "guardian",
				targetType: "household",
				relationship: "child",
			};
			for (const declared of [
				new CaseRelationCatalog(catalogAsRead(writer)),
				...(await readLinkCatalogs(writer)),
			]) {
				expect(declared.edges("member", "guardian")).toEqual(
					condition === "type" ? [guardian] : [],
				);
				expect(declared.edges("visit", "guardian")).toEqual([guardian]);
			}
		},
	);

	it.each([true, false])(
		"checks the registration link in sibling groups (same condition %s)",
		(same) => {
			const linked = registrationWithLink("whole change", "guardian");
			const { registration } = linked;
			const changed = editDoc(linked.changed, (changed) => {
				const [, convert, connect] =
					changed.forms[registration].caseOperations ?? [];
				if (convert?.action !== "update" || connect?.action !== "update")
					throw new Error("Missing the conversion or the connection.");
				delete convert.condition;
				// Registration creates the member before either group. With
				// different tests, "join" skips conversion but still adds guardian.
				for (const [id, operation] of [
					["visits", convert],
					["connections", connect],
				] as const) {
					const excluded = operation === connect && !same ? "skip" : "join";
					addFixtureField(changed, registration, {
						uuid: U(id),
						id,
						kind: "group",
						relevant: neq(formField(U("new_name")), literal(excluded)),
					});
					addFixtureField(changed, U(id), {
						kind: "case_change",
						uuid: U(operation.id),
						id: operation.id,
						operationUuid: operation.uuid,
					});
					operation.placement = {
						kind: "save-to-case",
						path: [id, operation.id],
						...(operation === connect && { noImplicitUpdate: true }),
					};
				}
			});
			const catalog = appCaseRelationCatalog(changed);
			expect(catalog.edges("visit", "guardian")).toHaveLength(1);
			if (same) {
				expect(codes(changed)).toEqual([]);
				expect(catalog.edges("member", "guardian")).toEqual([]);
				expect(memberForm(changed).relevant).toBe(printed("home"));
			} else {
				expect(codes(changed)).toEqual(["FORM_CASE_READ_ACROSS_SEVERAL_LINKS"]);
				expect(catalog.edges("member", "guardian")).toHaveLength(1);
			}
		},
	);

	it.each(["none", "column", "Search"] as const)(
		"keeps the member parent only for a separate household count (%s)",
		async (source) => {
			const { changed } = registrationWithLink("whole change", "parent");
			const writer = editDoc(withoutHouseholdRead(changed), (writer) => {
				// Neither a parent selection nor the registration supplies a
				// member parent. The registration connects only converted visits.
				delete writer.modules[MEMBERS].parentCaseModuleUuid;
				const households = writer.modules[HOUSEHOLDS];
				const list = households.caseListConfig;
				if (!list) throw new Error("Missing the household list.");
				const total = count(subcasePath("parent", "member"));
				const id = U("member_count");
				if (source === "column") {
					list.columns.push(calculatedColumn(id, "Members", total));
					list.listColumnOrder.push(id);
					list.detailColumnOrder.push(id);
				} else if (source === "Search") {
					// Only the Search row, never a device list filter, reads the count.
					households.caseSearchConfig = {};
					list.searchInputs.push(
						advancedSearchInputDef(
							id,
							"member_count",
							"More members than",
							"text",
							whenInput(input(id), gt(total, double(term(input(id))))),
						),
					);
				}
			});
			expect(codes(writer)).toEqual([]);
			const parent = {
				identifier: "parent",
				targetType: "household",
				relationship: "child",
			};
			for (const declared of await readLinkCatalogs(writer)) {
				expect(declared.edges("visit", "parent")).toEqual([parent]);
				expect(declared.edges("member", "parent")).toEqual(
					source === "none" ? [] : [parent],
				);
			}
		},
	);

	it("follows the link on the type a saved text guard restores", () => {
		const changed = members([[{ identifier: "home" }]], {
			update: 0,
			retypeApplicant: "saved-guard",
		});
		expect(ancestorWalk(changed, "applicant", "household")).toEqual({
			kind: "one",
			identifier: "home",
			relationship: "child",
		});
		expect(ancestorWalk(changed, "member", "household")).toMatchObject({
			kind: "one",
			identifier: "parent",
		});
	});

	it.each([
		"guard",
		"last guard",
		"retype",
		"conditional retype",
		"create",
	] as const)(
		"follows a named outcome beside an answer in a %s calculation",
		(calculation) => {
			const changed = editDoc(
				members(
					[[{ identifier: "home" }]],
					calculation === "create" ? {} : { update: 0, retypeApplicant: true },
				),
				(changed) => {
					const change = changed.forms[HOUSEHOLD_VISIT].caseOperations?.[1];
					if (change?.action !== "update" && change?.action !== "create")
						throw new Error("Missing the change that assigns home.");
					const answer = term(
						formField(changed.fieldOrder[HOUSEHOLD_VISIT][0]),
					);
					const formula = ifExpr(
						eq(answer, literal("promote")),
						term(literal("member")),
						answer,
					);
					change.placement = {
						kind: "save-to-case",
						path: ["nova_operations", change.id],
						...(calculation === "last guard" && {
							fixedGuardTypes: { retype: "visit" },
						}),
						...(calculation === "conditional retype" && {
							skippedRetypeGuardType: "visit",
						}),
					};
					if (change.action === "create") {
						change.caseType = "";
						change.typeExpression = formula;
					} else if (calculation === "guard" || calculation === "last guard") {
						change.rename = answer;
						change.guardTypeExpressions = [{ guard: "text", value: formula }];
					} else {
						delete change.retype;
						change.retypeExpression = formula;
						if (calculation === "conditional retype")
							change.retypeCondition = neq(answer, literal("skip"));
					}
				},
			);
			const change = changed.forms[HOUSEHOLD_VISIT].caseOperations?.[1];
			if (change?.action !== "update" && change?.action !== "create")
				throw new Error("Missing the change that assigns home.");
			// Type checks still cannot infer a closed set from an answer.
			expect(
				possibleCaseOperationResultTypes(change, change.caseType),
			).toBeUndefined();
			expect(ancestorWalk(changed, "member", "household")).toMatchObject({
				kind: "one",
				identifier: "home",
			});
			if (change.action === "update")
				expect(ancestorWalk(changed, "applicant", "household")).toMatchObject({
					kind: "one",
					identifier: "home",
				});
			// A saved skipped branch can leave a visit. A guard overwritten
			// by the last calculation cannot supply that link on its own.
			if (calculation === "last guard" || calculation === "conditional retype")
				expect(ancestorWalk(changed, "visit", "household")).toMatchObject({
					kind: "one",
					identifier: calculation === "conditional retype" ? "home" : "parent",
				});
			expect(memberForm(changed).relevant).toBe(printed("home"));
		},
	);

	it("is refused at the read, in the checker's words and the builder's", () => {
		const ctx = slotContext(
			doc,
			{ entity: "field", uuid: U("note"), slot: "relevant" },
			new Map(),
		);
		if (ctx === undefined) throw new Error("The note's condition has a slot.");
		expect(
			checkExpression(householdRemark, ctx).errors.map((error) => [
				error.code,
				error.reason,
			]),
		).toContainEqual(["relation-ambiguous", "ancestor-link-names"]);
		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(finding) => finding.code === "FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.location.formUuid).toBe(UNDER_TEST);
		expect(finding?.location.fieldUuid).toBe(U("note"));
		expect(finding?.details).toMatchObject({
			hashtag: "#household/remark",
			childCaseType: "member",
			parentCaseType: "household",
			identifiers: "home guardian",
		});
		expect(finding?.message).toBe(
			`"note"'s display condition reads the household case's "remark", but this app links a member case to its household case under several names (home and guardian), and no one name is on every member case it links. A form reads through one name, so this read could be blank or return a value from a different case. You can link every member case to its household case under one name, or remove this read.`,
		);
		expect(finding === undefined ? "" : userFacingError(finding)).toBe(
			`A formula on "note" in "Under test" reads "#household/remark", but this app links a member case to its household case under several names (home and guardian), and no one name is on every member case it links. A form reads through one name, so this read could be blank or return a value from a different case. You can link every member case to its household case under one name, or remove this read.`,
		);
	});

	it("refuses nothing while no form reads across the hop", () => {
		const note = U("note");
		const unread = editDoc(
			members([[{ identifier: "home" }], [{ identifier: "guardian" }]]),
			(doc) => {
				const { relevant: _read, ...field } = doc.fields[note] as never as {
					relevant?: unknown;
				};
				doc.fields[note] = field as never;
			},
		);
		expect(codes(unread)).not.toContain("FORM_CASE_READ_ACROSS_SEVERAL_LINKS");
	});
});

describe("a read where the name members are chosen by is not on every member", () => {
	// Every create extends the household as `host`; an update links a member
	// as `home`, the one child link, the name an advanced menu lists a member
	// under its household by (`entries.py::get_parent_filter_by_ref_id`). A
	// read through `home` is blank for a member never updated, and one
	// through `host` reads a household other than the one it was chosen
	// under.
	const doc = members(
		[
			[{ identifier: "host", relationship: "extension" }],
			[{ identifier: "home" }],
		],
		{ update: 1, advanced: true },
	);

	it("is several names, the chain's missing from some members", () => {
		expect(ancestorWalk(doc, "member", "household")).toEqual({
			kind: "several",
			identifiers: ["host", "home"],
			why: { kind: "child-name", identifier: "home" },
		});
	});

	it("is refused at the read, naming the link members are listed by", () => {
		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(finding) => finding.code === "FORM_CASE_READ_ACROSS_SEVERAL_LINKS",
		);
		expect(findings).toHaveLength(1);
		const [finding] = findings;
		expect(finding?.details).toMatchObject({
			identifiers: "host home",
			childIdentifier: "home",
		});
		expect(finding?.message).toBe(
			`"note"'s display condition reads the household case's "remark", but this app links a member case to its household case as home, the one name a member case is listed under its household case by, and not every member case it links carries home (it links them under host and home). A form reads through one name, so this read would be blank for the member cases without home, or read a household case other than the one they are listed under. You can link every member case to its household case as home, or remove this read.`,
		);
		expect(finding === undefined ? "" : userFacingError(finding)).toBe(
			`A formula on "note" in "Under test" reads "#household/remark", but this app links a member case to its household case as home, the one name a member case is listed under its household case by, and not every member case it links carries home (it links them under host and home). A form reads through one name, so this read would be blank for the member cases without home, or read a household case other than the one they are listed under. You can link every member case to its household case as home, or remove this read.`,
		);
	});
});
