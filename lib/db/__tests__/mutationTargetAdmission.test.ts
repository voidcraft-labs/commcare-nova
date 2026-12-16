/**
 * `mutationTargetsInvalid` — the target-admission guard the guarded commit runs
 * against the FRESH stored doc BEFORE the verdict. The reducers are total, so a
 * mutation whose target a peer deleted silently no-ops and the verdict passes —
 * invisible data loss. This function turns that into a surfaced conflict.
 *
 * These are PURE unit tests (no database): the function is a pure
 * `(doc, mutations) => boolean`. Coverage is per-KIND at the granularity P2
 * introduced — entity (module/form/field), catalog (`(caseType, property)`
 * name), and collection item (column / search-input / option uuid). The
 * exhaustive `switch` is closed by `assertNever` in the `default`, so an
 * unlisted kind is a COMPILE error; here we prove every listed kind resolves
 * against its live set — a present target → `false`, a missing one → `true`.
 */

import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	caseListConfig,
	editDoc,
	f,
} from "@/lib/__tests__/docHelpers";
import { mutationTargetsInvalid } from "@/lib/db/commitGuard";
import { columnContentSnapshot } from "@/lib/doc/caseListColumnMutations";
import { type Mutation, mutationSchema, type Uuid } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type CaseOperation,
	caseOperationSchema,
} from "@/lib/domain";
import { proseText } from "@/lib/domain/prose";

const OPERATION = testUuid("11111111-1111-4111-8111-111111111111");
const OTHER_OPERATION = testUuid("22222222-2222-4222-8222-222222222222");
const RED_OPTION = testUuid("33333333-3333-4333-8333-333333333333");
const GREEN_OPTION = testUuid("44444444-4444-4444-8444-444444444444");
const USER_PROPERTY = testUuid("55555555-5555-4555-8555-555555555555");
const USER_TYPE = testUuid("66666666-6666-4666-8666-666666666666");
const PERSONA = testUuid("77777777-7777-4777-8777-777777777777");

function value(value: string) {
	return {
		kind: "term" as const,
		term: { kind: "literal" as const, value },
	};
}

function strictOperation(operation: CaseOperation) {
	return caseOperationSchema.parse(operation);
}

/**
 * A doc with one case-list module (a column + a search input), a survey form
 * carrying a select field with two keyed options, and a `patient` case type.
 * Provides a live target of every entity + collection kind for the checks below.
 */
function fixture(): {
	doc: BlueprintDoc;
	moduleUuid: Uuid;
	formUuid: Uuid;
	fieldUuid: Uuid;
	selectUuid: Uuid;
	columnUuid: Uuid;
	searchInputUuid: Uuid;
	optionUuid: Uuid;
	operationUuid: Uuid;
} {
	const built = buildDoc({
		modules: [
			{
				name: "Patients",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Intake",
						type: "survey",
						fields: [
							f({ kind: "text", id: "note", label: proseText("Note") }),
							f({
								kind: "single_select",
								id: "color",
								label: proseText("Color"),
								optionsSource: {
									kind: "inline",
									options: [
										{
											uuid: RED_OPTION,
											value: "red",
											label: proseText("Red"),
										},
										{
											uuid: GREEN_OPTION,
											value: "green",
											label: proseText("Green"),
										},
									],
								},
							}),
						],
					},
				],
			},
		],
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "case_name", label: proseText("Name") }],
			},
		],
	});

	const moduleUuid = Object.values(built.modules)[0].uuid;
	const formUuid = Object.values(built.forms)[0].uuid;
	const noteField = Object.values(built.fields).find((fl) => fl.id === "note");
	const selectField = Object.values(built.fields).find(
		(fl) => fl.id === "color",
	);
	if (!noteField || !selectField) throw new Error("fixture fields missing");

	const columnUuid = built.modules[moduleUuid].caseListConfig?.columns[0]?.uuid;
	if (columnUuid === undefined) throw new Error("fixture column missing");

	const searchInputUuid = testUuid("search-input-1");
	const doc = editDoc(built, (doc) => {
		// Inject a search input; every authored identity is already present.
		const mod = doc.modules[moduleUuid] as {
			caseListConfig: {
				columns: { uuid: Uuid }[];
				searchInputs: {
					uuid: Uuid;
					name: string;
					label: string;
					type: string;
				}[];
			};
		};
		mod.caseListConfig.searchInputs = [
			{
				uuid: searchInputUuid,
				name: "name",
				label: "Name",
				type: "text",
				kind: "simple",
				property: "case_name",
			} as unknown as (typeof mod.caseListConfig.searchInputs)[number],
		];
		doc.forms[formUuid].caseOperations = [
			{
				uuid: OPERATION,
				id: "create_patient",
				action: "create",
				caseType: "patient",
				target: { kind: "new" },
				name: value("Patient"),
				writes: [{ property: "status", value: value("open") }],
				links: [
					{
						identifier: "parent",
						targetType: "household",
						target: null,
						relationship: "child",
					},
				],
			},
		];
	});

	return {
		doc,
		moduleUuid,
		formUuid,
		fieldUuid: noteField.uuid,
		selectUuid: selectField.uuid,
		columnUuid,
		searchInputUuid,
		optionUuid: RED_OPTION,
		operationUuid: OPERATION,
	};
}

const MISSING = testUuid("00000000-0000-4000-8000-000000000000");

describe("mutationTargetsInvalid — entity kinds", () => {
	it("returns false for edits to live module / form / field targets", () => {
		const { doc, moduleUuid, formUuid, fieldUuid } = fixture();
		const live: Mutation[] = [
			{
				kind: "renameModule",
				uuid: moduleUuid,
				newId: "patients2",
			},
			{ kind: "renameForm", uuid: formUuid, newId: "intake2" },
			{
				kind: "updateField",
				uuid: fieldUuid,
				targetKind: "text",
				patch: { label: proseText("Note!") },
			},
		];
		expect(mutationTargetsInvalid(doc, live)).toBe(false);
	});

	it("returns true when a module / form / field target was removed by a peer", () => {
		const { doc } = fixture();
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "renameModule", uuid: MISSING, newId: "x" },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [{ kind: "removeForm", uuid: MISSING }]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [{ kind: "removeField", uuid: MISSING }]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateModule",
					uuid: MISSING,
					patch: {},
					ensureCaseListConfig: true,
				},
			]),
		).toBe(true);
	});

	it("tracks intra-batch adds — an add-then-edit of the same entity is not missing", () => {
		const { doc, moduleUuid } = fixture();
		const newFormUuid = testUuid("new-form");
		const batch: Mutation[] = [
			{
				kind: "addForm",
				moduleUuid,
				form: {
					uuid: newFormUuid,
					id: "extra",
					name: "Extra",
					type: "survey",
				},
			},
			{ kind: "renameForm", uuid: newFormUuid, newId: "extra2" },
		];
		expect(mutationTargetsInvalid(doc, batch)).toBe(false);
	});
});

describe("mutationTargetsInvalid — user collection identities", () => {
	function withUsers(): BlueprintDoc {
		return editDoc(fixture().doc, (doc) => {
			doc.userProperties = {
				[USER_PROPERTY]: {
					uuid: USER_PROPERTY,
					slug: "region",
					label: "Region",
				},
			};
			doc.userTypes = {
				[USER_TYPE]: {
					uuid: USER_TYPE,
					name: "Supervisor",
					values: { [USER_PROPERTY]: "north" },
				},
			};
			doc.personas = {
				[PERSONA]: {
					uuid: PERSONA,
					name: "Priya",
					userTypeUuid: USER_TYPE,
					values: { [USER_PROPERTY]: "south" },
				},
			};
		});
	}

	it("rejects missing item targets and unresolved value/role references", () => {
		const doc = withUsers();
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "updateUserProperty", uuid: MISSING, patch: { label: "X" } },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateUserType",
					uuid: USER_TYPE,
					patch: {},
					valuePatch: {
						userPropertyUuid: MISSING,
						value: "north",
					},
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "addPersona",
					persona: {
						uuid: testUuid("missing-role-persona"),
						name: "Missing role",
						userTypeUuid: MISSING,
					},
				},
			]),
		).toBe(true);
	});

	it("requires explicit same-batch cleanup before referenced entities are removed", () => {
		const doc = withUsers();
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "removeUserProperty", uuid: USER_PROPERTY },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "removeUserType", uuid: USER_TYPE },
			]),
		).toBe(true);

		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateUserType",
					uuid: USER_TYPE,
					patch: {},
					valuePatch: {
						userPropertyUuid: USER_PROPERTY,
						value: null,
					},
				},
				{
					kind: "updatePersona",
					uuid: PERSONA,
					patch: {},
					valuePatch: {
						userPropertyUuid: USER_PROPERTY,
						value: null,
					},
				},
				{ kind: "removeUserProperty", uuid: USER_PROPERTY },
				{
					kind: "updatePersona",
					uuid: PERSONA,
					patch: { userTypeUuid: null },
				},
				{ kind: "removeUserType", uuid: USER_TYPE },
			]),
		).toBe(false);
	});
});

describe("mutationTargetsInvalid — organization level topology", () => {
	const REGION = testUuid("organization-region");
	const FACILITY = testUuid("organization-facility");
	const level = (uuid: Uuid, name: string, parentLevelUuid?: Uuid) => ({
		uuid,
		code: name.toLowerCase(),
		name,
		...(parentLevelUuid === undefined ? {} : { parentLevelUuid }),
		caseFlow: { workers: "none" as const, ownsCases: false },
		addressBook: { reach: "own-branch" as const },
	});

	it("requires a same-batch parent to be admitted before its child", () => {
		const { doc } = fixture();
		const parent: Mutation = {
			kind: "addOrganizationLevel",
			level: level(REGION, "Region"),
		};
		const child: Mutation = {
			kind: "addOrganizationLevel",
			level: level(FACILITY, "Facility", REGION),
		};
		expect(mutationTargetsInvalid(doc, [child, parent])).toBe(true);
		expect(mutationTargetsInvalid(doc, [parent, child])).toBe(false);
	});

	it("rejects empty canonical organization update patches", () => {
		expect(
			mutationSchema.safeParse({
				kind: "updateOrganizationLevel",
				uuid: REGION,
				patch: {},
			}).success,
		).toBe(false);
		expect(
			mutationSchema.safeParse({
				kind: "updateLocationProperty",
				uuid: FACILITY,
				patch: {},
			}).success,
		).toBe(false);
	});
});

describe("mutationTargetsInvalid — granular catalog kinds", () => {
	it("returns false for catalog edits against a declared type", () => {
		const { doc } = fixture();
		const live: Mutation[] = [
			{
				kind: "addCaseProperty",
				caseType: "patient",
				property: { name: "age", label: proseText("Age") },
			},
			{
				kind: "removeCaseProperty",
				caseType: "patient",
				property: "age",
			},
			{
				kind: "setCaseProperty",
				caseType: "patient",
				property: { name: "age", label: proseText("Age") },
			},
			{ kind: "setCaseTypeMeta", caseType: "patient" },
		];
		expect(mutationTargetsInvalid(doc, live)).toBe(false);
	});

	it("returns true for a catalog edit or retire against an absent / concurrently-retired type", () => {
		const { doc } = fixture();
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "addCaseProperty",
					caseType: "household",
					property: { name: "x", label: proseText("X") },
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "retireCaseType", caseType: "household" },
			]),
		).toBe(true);
	});

	it("seeds an intra-batch declareCaseType before its property writes", () => {
		const { doc } = fixture();
		const batch: Mutation[] = [
			{ kind: "declareCaseType", caseType: "household" },
			{
				kind: "addCaseProperty",
				caseType: "household",
				property: { name: "size", label: proseText("Size") },
			},
		];
		expect(mutationTargetsInvalid(doc, batch)).toBe(false);
	});

	it("rejects duplicate catalog birth actions before reduction", () => {
		const { doc } = fixture();
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "declareCaseType", caseType: "patient" },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "addCaseProperty",
					caseType: "patient",
					property: { name: "case_name", label: proseText("Duplicate") },
				},
			]),
		).toBe(true);
	});
});

describe("mutationTargetsInvalid — granular collection kinds (item uuid)", () => {
	it("returns false for column / search-input / option edits on live items", () => {
		const {
			doc,
			moduleUuid,
			columnUuid,
			searchInputUuid,
			selectUuid,
			optionUuid,
		} = fixture();
		const column = doc.modules[moduleUuid].caseListConfig?.columns.find(
			(candidate) => candidate.uuid === columnUuid,
		);
		if (!column) throw new Error("fixture column missing");
		// Non-destructive edits to every live item (no remove-then-move on the
		// same uuid, which would legitimately trip the guard mid-batch).
		const live: Mutation[] = [
			{
				kind: "moveColumn",
				moduleUuid,
				uuid: columnUuid,
				surface: "list",
				after: null,
			},
			{
				kind: "moveColumn",
				moduleUuid,
				uuid: columnUuid,
				surface: "list",
				after: null,
			},
			{
				kind: "moveColumn",
				moduleUuid,
				uuid: columnUuid,
				surface: "detail",
				after: null,
			},
			{
				kind: "updateColumn",
				moduleUuid,
				uuid: columnUuid,
				column: columnContentSnapshot(column),
				visibilityPatch: { surface: "detail", visible: false },
			},
			{
				kind: "removeSearchInput",
				moduleUuid,
				uuid: searchInputUuid,
			},
			{ kind: "setCaseListMeta", uuid: moduleUuid, patch: {} },
			{
				after: null,
				kind: "moveOption",
				fieldUuid: selectUuid,
				uuid: optionUuid,
			},
		];
		expect(mutationTargetsInvalid(doc, live)).toBe(false);
	});

	it("returns true when a column / search-input / option item was concurrently removed", () => {
		const { doc, moduleUuid, selectUuid } = fixture();
		expect(
			mutationTargetsInvalid(doc, [
				{ kind: "removeColumn", moduleUuid, uuid: MISSING },
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateColumn",
					moduleUuid,
					uuid: MISSING,
					column: {
						kind: "plain",
						field: "x",
						header: "X",
					},
					visibilityPatch: { surface: "list", visible: false },
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "moveColumn",
					moduleUuid,
					uuid: MISSING,
					surface: "list",
					after: null,
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "moveColumn",
					moduleUuid,
					uuid: MISSING,
					surface: "detail",
					after: null,
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					searchInput: {
						kind: "simple",
						name: "name",
						label: "Name",
						type: "text",
						property: "case_name",
					},
					kind: "updateSearchInput",
					moduleUuid,
					uuid: MISSING,
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					after: null,
					kind: "moveOption",
					fieldUuid: selectUuid,
					uuid: MISSING,
				},
			]),
		).toBe(true);
	});

	it("tracks an intra-batch column add before its visibility patch", () => {
		const { doc, moduleUuid } = fixture();
		const owner = testUuid(moduleUuid);
		const uuid = testUuid("column-new");
		const column = {
			uuid,
			kind: "plain" as const,
			field: "case_name",
			header: "Second name",
		};
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "addColumn",
					moduleUuid: owner,
					column,
					afterInList: null,
					afterInDetail: null,
				},
				{
					kind: "updateColumn",
					moduleUuid: owner,
					uuid,
					column: columnContentSnapshot(column),
					visibilityPatch: { surface: "detail", visible: false },
				},
			]),
		).toBe(false);
	});

	it("returns true when a column/option target's parent module/field was removed", () => {
		const { doc } = fixture();
		expect(
			mutationTargetsInvalid(doc, [
				{
					afterInList: null,
					afterInDetail: null,
					kind: "addColumn",
					moduleUuid: MISSING,
					column: {
						uuid: testUuid("c-new"),
						kind: "plain",
						field: "x",
						header: "X",
					},
				},
			]),
		).toBe(true);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "addOption",
					fieldUuid: MISSING,
					option: {
						value: "v",
						label: proseText("V"),
						uuid: testUuid("o-new"),
					},
				},
			]),
		).toBe(true);
	});

	it("rejects a setCaseListMeta whose config a peer concurrently cleared", () => {
		const { doc, moduleUuid } = fixture();
		// The fixture's module has a config, so a setCaseListMeta on it is fine.
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { filter: { kind: "match-all" } },
				},
			]),
		).toBe(false);

		// Simulate a peer having cleared the whole case-list config: the same
		// setCaseListMeta now targets a removed config → a conflict, not a silent
		// resurrection.
		const cleared = {
			...doc,
			modules: {
				...doc.modules,
				[moduleUuid]: {
					...doc.modules[moduleUuid],
					caseListConfig: undefined,
				},
			},
		} as BlueprintDoc;
		expect(
			mutationTargetsInvalid(cleared, [
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { filter: { kind: "match-all" } },
				},
			]),
		).toBe(true);
	});

	it("does not reject a setCaseListMeta that follows a same-batch config birth", () => {
		const { doc, moduleUuid } = fixture();
		const cleared = {
			...doc,
			modules: {
				...doc.modules,
				[moduleUuid]: {
					...doc.modules[moduleUuid],
					caseListConfig: undefined,
				},
			},
		} as BlueprintDoc;
		// The semantic config ensure followed by setCaseListMeta: the guard tracks
		// the intra-batch birth without requiring a stale whole-config snapshot.
		expect(
			mutationTargetsInvalid(cleared, [
				{
					kind: "updateModule",
					uuid: moduleUuid,
					patch: {},
					ensureCaseListConfig: true,
				},
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { filter: { kind: "match-all" } },
				},
			]),
		).toBe(false);
		// An addColumn also births a config, so a follow-up setCaseListMeta resolves.
		expect(
			mutationTargetsInvalid(cleared, [
				{
					afterInList: null,
					afterInDetail: null,
					kind: "addColumn",
					moduleUuid,
					column: {
						uuid: testUuid("col-birth"),
						kind: "plain",
						field: "case_name",
						header: "N",
					},
				},
				{
					kind: "setCaseListMeta",
					uuid: moduleUuid,
					patch: { filter: { kind: "match-all" } },
				},
			]),
		).toBe(false);
	});

	it("seeds an intra-batch addColumn/addOption before a follow-up edit of the same item", () => {
		const { doc, moduleUuid, selectUuid } = fixture();
		const newColUuid = testUuid("col-new");
		const newOptUuid = testUuid("opt-new");
		const batch: Mutation[] = [
			{
				afterInList: null,
				afterInDetail: null,
				kind: "addColumn",
				moduleUuid,
				column: {
					uuid: newColUuid,
					kind: "plain",
					field: "case_name",
					header: "N",
				},
			},
			{
				surface: "list",
				after: null,
				kind: "moveColumn",
				moduleUuid,
				uuid: newColUuid,
			},
			{
				kind: "addOption",
				fieldUuid: selectUuid,
				option: {
					value: "blue",
					label: proseText("Blue"),
					uuid: newOptUuid,
				},
			},
			{
				kind: "removeOption",
				fieldUuid: selectUuid,
				uuid: newOptUuid,
			},
		];
		expect(mutationTargetsInvalid(doc, batch)).toBe(false);
	});
});

describe("mutationTargetsInvalid — case-operation logical identities", () => {
	function operationIn(doc: BlueprintDoc, formUuid: string): CaseOperation {
		const operation = doc.forms[formUuid]?.caseOperations?.[0];
		if (operation === undefined) throw new Error("fixture operation missing");
		return operation;
	}

	function granular(
		formUuid: string,
		caseOperationPatch: NonNullable<
			Extract<Mutation, { kind: "updateForm" }>["caseOperationPatch"]
		>,
	): Mutation {
		return {
			kind: "updateForm",
			uuid: testUuid(formUuid),
			patch: {},
			caseOperationPatch,
		};
	}

	it("rejects a scalar/move/write/link edit after a peer removed its target", () => {
		const { doc, formUuid } = fixture();
		const withoutOperation = editDoc(doc, (doc) => {
			delete doc.forms[formUuid].caseOperations;
		});
		const operationEdits: Mutation[] = [
			granular(formUuid, {
				operation: "update",
				uuid: OPERATION,
				targetAction: "create",
				patch: { id: "renamed" },
			}),
			granular(formUuid, {
				operation: "move",
				uuid: OPERATION,
				after: null,
			}),
		];
		for (const mutation of operationEdits) {
			expect(mutationTargetsInvalid(withoutOperation, [mutation])).toBe(true);
		}

		const withoutWrite = editDoc(doc, (doc) => {
			delete doc.forms[formUuid].caseOperations?.[0]?.writes;
		});
		expect(
			mutationTargetsInvalid(withoutWrite, [
				granular(formUuid, {
					operation: "update-write",
					uuid: OPERATION,
					key: { property: "status" },
					patch: { value: value("closed") },
				}),
			]),
		).toBe(true);

		const withoutLink = editDoc(doc, (doc) => {
			delete doc.forms[formUuid].caseOperations?.[0]?.links;
		});
		expect(
			mutationTargetsInvalid(withoutLink, [
				granular(formUuid, {
					operation: "update-link",
					uuid: OPERATION,
					identifier: "parent",
					patch: { relationship: "extension" },
				}),
			]),
		).toBe(true);
	});

	it("rejects operation/write/link adds whose logical key a peer already added", () => {
		const { doc, formUuid } = fixture();
		const operation = operationIn(doc, formUuid);
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateForm",
					uuid: testUuid(formUuid),
					patch: {},
					caseOperationChange: {
						operation: "add",
						value: strictOperation({ ...operation, uuid: OPERATION }),
					},
				},
			]),
		).toBe(true);

		const peerWrite = { property: "note", value: value("peer") };
		const withPeerWrite = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations?.[0]?.writes?.push(peerWrite);
		});
		expect(
			mutationTargetsInvalid(withPeerWrite, [
				granular(formUuid, {
					operation: "add-write",
					uuid: OPERATION,
					value: peerWrite,
				}),
			]),
		).toBe(true);

		const peerLink = {
			identifier: "household",
			targetType: "household",
			target: null,
			relationship: "child" as const,
		};
		const withPeerLink = editDoc(doc, (doc) => {
			doc.forms[formUuid].caseOperations?.[0]?.links?.push(peerLink);
		});
		expect(
			mutationTargetsInvalid(withPeerLink, [
				granular(formUuid, {
					operation: "add-link",
					uuid: OPERATION,
					value: peerLink,
				}),
			]),
		).toBe(true);
	});

	// The three rejections above are PEER collisions: the key was already on the
	// stored operation. A collision inside the author's OWN batch is a different
	// fact — an operation born here has never been seen by anyone else, so its
	// keys cannot conflict with a peer. The batch is a command log, not a
	// minimal diff, so creating an operation that carries a link and then
	// configuring that link records both commands; the reducers no-op on the
	// second, and the batch replays to exactly the right document.
	it("accepts a same-key write/link add against an operation born in this batch", () => {
		const { doc, formUuid } = fixture();
		const born: CaseOperation = {
			...operationIn(doc, formUuid),
			uuid: testUuid("55555555-5555-4555-8555-555555555555"),
			id: "born_here",
			writes: [{ property: "note", value: value("hello") }],
			links: [
				{
					identifier: "parent",
					targetType: "household",
					target: null,
					relationship: "child" as const,
				},
			],
		};
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateForm",
					uuid: testUuid(formUuid),
					patch: {},
					caseOperationChange: {
						operation: "add",
						value: strictOperation(born),
					},
				},
				granular(formUuid, {
					operation: "add-write",
					uuid: born.uuid,
					value: { property: "note", value: value("hello") },
					after: null,
				}),
				granular(formUuid, {
					operation: "add-link",
					uuid: born.uuid,
					value: born.links?.[0] as NonNullable<CaseOperation["links"]>[number],
					after: null,
				}),
			]),
		).toBe(false);
	});

	it("requires a move anchor to exist earlier in the same batch", () => {
		const { doc, formUuid } = fixture();
		const first = operationIn(doc, formUuid);
		const peer: CaseOperation = {
			...first,
			uuid: testUuid("same-batch-peer-operation"),
			id: "same_batch_birth",
		};
		const move = (after: ReturnType<typeof testUuid> | null): Mutation => ({
			kind: "updateForm",
			uuid: testUuid(formUuid),
			patch: {},
			caseOperationPatch: { operation: "move", uuid: OPERATION, after },
		});

		// A later declaration cannot retroactively make an earlier placement
		// deterministic.
		expect(
			mutationTargetsInvalid(doc, [
				move(peer.uuid),
				{
					kind: "updateForm",
					uuid: testUuid(formUuid),
					patch: {},
					caseOperationChange: {
						operation: "add",
						value: strictOperation(peer),
					},
				},
			]),
		).toBe(true);

		// Declaring the anchor first makes the same placement valid.
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateForm",
					uuid: testUuid(formUuid),
					patch: {},
					caseOperationChange: {
						operation: "add",
						value: strictOperation(peer),
					},
				},
				move(peer.uuid),
			]),
		).toBe(false);

		// Repeating a valid move of an existing operation remains resolvable.
		expect(mutationTargetsInvalid(doc, [move(null), move(null)])).toBe(false);
	});

	it("advances births, removals, and granular member replacements across one batch", () => {
		const { doc, formUuid } = fixture();
		const operation = operationIn(doc, formUuid);
		const born: CaseOperation = {
			...operation,
			uuid: OTHER_OPERATION,
			id: "born",
			writes: [{ property: "note", value: value("born") }],
			links: undefined,
		};
		expect(
			mutationTargetsInvalid(doc, [
				{
					kind: "updateForm",
					uuid: testUuid(formUuid),
					patch: {},
					caseOperationChange: {
						operation: "add",
						value: strictOperation(born),
					},
				},
				granular(formUuid, {
					operation: "update",
					uuid: OTHER_OPERATION,
					targetAction: "create",
					patch: { id: "born_renamed" },
				}),
			]),
		).toBe(false);

		expect(
			mutationTargetsInvalid(doc, [
				granular(formUuid, {
					operation: "remove-write",
					uuid: OPERATION,
					key: { property: "status" },
				}),
				granular(formUuid, {
					operation: "add-write",
					uuid: OPERATION,
					value: { property: "note", value: value("replacement") },
				}),
				granular(formUuid, {
					operation: "update-write",
					uuid: OPERATION,
					key: { property: "note" },
					patch: { value: value("next") },
				}),
			]),
		).toBe(false);
		expect(
			mutationTargetsInvalid(doc, [
				granular(formUuid, {
					operation: "remove-write",
					uuid: OPERATION,
					key: { property: "status" },
				}),
				granular(formUuid, {
					operation: "add-write",
					uuid: OPERATION,
					value: { property: "note", value: value("replacement") },
				}),
				granular(formUuid, {
					operation: "update-write",
					uuid: OPERATION,
					key: { property: "status" },
					patch: { value: value("lost") },
				}),
			]),
		).toBe(true);

		expect(
			mutationTargetsInvalid(doc, [
				granular(formUuid, {
					operation: "remove-write",
					uuid: OPERATION,
					key: { property: "status" },
				}),
				granular(formUuid, {
					operation: "update-write",
					uuid: OPERATION,
					key: { property: "status" },
					patch: { value: value("too-late") },
				}),
			]),
		).toBe(true);
	});
});

describe("mutationTargetsInvalid — app-level scalars", () => {
	it("app-level scalar kinds are always safe (no entity target)", () => {
		const { doc } = fixture();
		const scalars: Mutation[] = [
			{ kind: "setAppName", name: "New" },
			{ kind: "setConnectRoles", roles: [] },
			{ kind: "setAppLogo", logo: null },
		];
		expect(mutationTargetsInvalid(doc, scalars)).toBe(false);
	});
});
