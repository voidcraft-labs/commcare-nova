import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	alignedFromSource,
	sourceFromBaseline,
} from "@/lib/deployment/hqChanges/baselineSource";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import {
	mutationCommitVerdict,
	mutationCommitVerdictWithPrevalidation,
} from "@/lib/doc/commitVerdicts";
import { diffDocsToMutations } from "@/lib/doc/diffDocsToMutations";
import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import { planFieldRemoval } from "@/lib/doc/fieldRemovalMutations";
import { incrementalValidationScope } from "@/lib/doc/incrementalValidationScope";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { appliedBatch } from "@/lib/doc/mutations";
import { mutationTargetsInvalid } from "@/lib/doc/mutationTargetAdmission";
import { sharedFormMutations } from "@/lib/doc/scaffolds";
import {
	choiceReaderNames,
	planFormDependentsOnRemove,
} from "@/lib/doc/sharedFormDependents";
import type { Mutation } from "@/lib/doc/types";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type CaseOperationLink,
	effectiveCaseSearchConfig,
	type FormCaseSelection,
	proseText,
	simpleSearchInputDef,
	snapshotTranslationUnits,
	standaloneSearchResultTypeScope,
	type Uuid,
} from "@/lib/domain";
import {
	formCaseSelections,
	formEntryRecord,
} from "@/lib/domain/advancedEntryDatums";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import { CaseRelationCatalog } from "@/lib/domain/caseRelations";
import { effectiveCaseTypes } from "@/lib/domain/effectiveCaseTypes";
import {
	and,
	count,
	eq,
	gt,
	literal,
	prop,
	sessionUserProperty,
	term,
} from "@/lib/domain/expression/builders";
import type { Expression } from "@/lib/domain/expression/types";
import { generatedWordingId } from "@/lib/domain/generatedWording";
import { buildEngineInput } from "@/lib/preview/engine/engineInput";
import {
	sharedVisitEntries,
	sharedVisitsBlueprint,
} from "../../../proof/targeted/documents/sharedVisitEntries";
import { compileCczParts } from "../compiler";
import { expandDoc } from "../expander";
import {
	entryDatumIds,
	formLinkProjectionContext,
	projectAfterSubmit,
	sessionDataRef,
} from "../formLinkProjection";
import { planPlacements } from "../placement";
import { namingFromHqPages } from "../reader/__tests__/hqPageNames";
import { exportedBody, inputFor } from "../reader/__tests__/novaExport";
import { readCases } from "../reader/caseManagement/__tests__/caseReading";
import { readHqApp } from "../reader/caseManagement/__tests__/heldReading";
import { catalogAsRead } from "../reader/caseManagement/catalog";
import { knownCaseTypesOf } from "../reader/caseManagement/knownCaseTypes";
import { fieldNamed } from "../reader/expressions/__tests__/expressionReadFixture";
import type { ReaderInput } from "../reader/types";
import type { AdvancedFormActions, HqAnyForm, HqApplication } from "../types";
import { fieldKindMatchesPropertyType } from "../validator/rules/fieldKindMatchesPropertyType";
import { sharedFormDependencies } from "../validator/rules/sharedForm";
import {
	derivedFormXmlns,
	derivedUniqueId,
	targetWireIdentity,
} from "../wireIdentity";
import {
	advancedFixture,
	HOUSEHOLDS,
	MEMBERS,
	read as readQuestion,
	U,
	VISIT_REVIEW,
	VISITS,
} from "./advancedPlacementFixture";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import { onlyXml, readXmlEvidence, xmlChildren } from "./xmlEvidence";
import { xpathEvidence } from "./xpathEvidence";

function choose(name: string, tag: string): FormCaseSelection {
	return {
		uuid: testUuid(tag),
		tag,
		name,
		caseType: "household",
		source: { kind: "choose", module: HOUSEHOLDS },
	};
}

function sharedEntries() {
	const { doc: original, formUuid: parent } = advancedFixture({
		formType: "followup",
		operations: () => [],
	});
	const morning = testUuid("morning-entry");
	const evening = testUuid("evening-entry");
	const destination = choose("Receiving household", "destination");
	const origin = choose("Referring household", "origin");
	const helper = choose("Household to call", "alternate");
	const doc = produce(original, (d) => {
		d.forms[parent].caseSelections = [origin, destination];
	});
	const create = (name: string, uuid: Uuid) => {
		const result = sharedFormMutations(doc, HOUSEHOLDS, parent, { name, uuid });
		if (!result)
			throw new Error("An ordinary advanced form can be shared in this menu.");
		return result.mutations;
	};
	const entries = appliedBatch(doc, [
		...create("Morning visit", morning),
		...create("Evening visit", evening),
		{
			kind: "updateForm",
			uuid: morning,
			patch: {},
			entryChange: {
				operation: "move-choice",
				uuid: destination.uuid,
				after: null,
			},
		},
		{
			kind: "updateForm",
			uuid: morning,
			patch: {},
			entryChange: {
				operation: "add-choice",
				value: helper,
				after: destination.uuid,
			},
		},
		{
			kind: "updateForm",
			uuid: evening,
			patch: {},
			entryChange: { operation: "remove-choice", uuid: origin.uuid },
		},
	]).doc;
	return {
		doc: entries,
		morning,
		evening,
		parent,
		destination,
		origin,
		helper,
	};
}

describe("two entries opening the same questions", () => {
	it("keeps independently stored commands for shared questions on their own badge words", () => {
		const shared = sharedVisitsBlueprint("badge-controls");
		const [parent, morning, evening] = shared.formOrder[shared.moduleOrder[0]];
		const doc = produce(shared, (draft) => {
			draft.forms[parent].badge = { kind: "text", text: "Parent" };
			draft.forms[morning].badge = { kind: "text", text: "Morning" };
			draft.forms[evening].badge = { kind: "text", text: "Evening" };
		});
		const id = generatedWordingId(morning, "formBadgeText");
		const unit = snapshotTranslationUnits(doc).get(id);
		if (!unit) throw Error("Missing the shared entry’s badge wording.");
		const change = mutationCommitVerdict(
			doc,
			[
				{
					kind: "setTranslation",
					language: "eng",
					unitId: id,
					entry: {
						value: "Urgent",
						origin: "human",
						review: "reviewed",
						sourceFingerprint: unit.sourceFingerprint,
						translatedFrom: "eng",
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!change.ok) throw Error(JSON.stringify(change.findings));
		const hq = expandDoc(change.nextDoc);
		const [source, mine, sibling] = hq.modules[0].forms;
		expect(mine).toMatchObject({
			doc_type: "ShadowForm",
			shadow_parent_form_id: source.unique_id,
		});
		expect(sibling).toMatchObject({
			doc_type: "ShadowForm",
			shadow_parent_form_id: source.unique_id,
		});
		expect(mine.custom_icons).toMatchObject([{ text: { en: "Morning" } }]);
		expect(hq.translations?.en).toMatchObject({ "forms.m0f1.badge": "Urgent" });
		const parts = compileCczParts(hq, change.nextDoc.appName, change.nextDoc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
		});
		expect(
			[0, 1, 2].map((index) => parts.tables.en.get(`forms.m0f${index}.badge`)),
		).toEqual(["Parent", "Urgent", "Evening"]);
	});

	it("installs one resource for three distinct commands, each with its own physical session steps", () => {
		const fixture = sharedVisitEntries();
		const doc = hydratePersistedBlueprint(fixture.doc);
		const hq = expandDoc(doc);
		const pkg = compileCczParts(hq, doc.appName, doc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
		});
		expect(
			Object.keys(pkg.files).filter((path) => path.startsWith("modules-0/")),
		).toEqual(["modules-0/forms-0.xml"]);
		const suite = readXmlEvidence(pkg.files["suite.xml"]);
		const commands = xmlChildren(suite, "entry").filter((entry) =>
			xmlChildren(entry, "command")[0]?.attributes.id.startsWith("m0-f"),
		);
		expect(
			commands.map((entry) => onlyXml(xmlChildren(entry, "form")).text),
		).toEqual(Array(3).fill(hq.modules[0].forms[0].xmlns));
		expect(
			commands.map((entry) => [
				onlyXml(xmlChildren(entry, "command")).attributes.id,
				xmlChildren(onlyXml(xmlChildren(entry, "session")), "datum").map(
					(row) => row.attributes.id,
				),
			]),
		).toEqual([
			["m0-f0", ["case_id_referrer", "case_id_patient"]],
			["m0-f1", ["case_id_patient", "case_id_contact", "case_id_referrer"]],
			["m0-f2", ["case_id_patient"]],
		]);
	});

	it("keeps each entry's order, copies no content and uses the target's real parent id and namespace", () => {
		const { doc, parent, morning, evening, origin, destination, helper } =
			sharedEntries();
		expect(formCaseSelections(doc, morning).map((r) => r.uuid)).toEqual([
			destination.uuid,
			helper.uuid,
			origin.uuid,
		]);
		expect(formCaseSelections(doc, evening).map((r) => r.uuid)).toEqual([
			destination.uuid,
		]);
		const atOrigin = targetWireIdentity([
			{
				entityKind: "form",
				novaEntityUuid: parent,
				uniqueId: "origin-parent",
				xmlns: "urn:adopted-parent",
			},
			{
				entityKind: "form",
				novaEntityUuid: morning,
				uniqueId: "origin-morning",
				xmlns: null,
			},
			{
				entityKind: "form",
				novaEntityUuid: evening,
				uniqueId: "origin-evening",
				xmlns: null,
			},
		]);
		for (const identity of [atOrigin, targetWireIdentity([])]) {
			const source = expandDoc(doc, { identity });
			const forms = source.modules.flatMap<HqAnyForm>((m) => m.forms);
			const xmlns =
				identity === atOrigin ? "urn:adopted-parent" : derivedFormXmlns(parent);
			const parentId = identity.formUniqueId(parent);
			expect(forms.find((f) => f.unique_id === parentId)).toMatchObject({
				doc_type: "AdvancedForm",
				xmlns,
			});
			expect(source._attachments[`${parentId}.xml`]).toContain(xmlns);
			for (const uuid of [morning, evening]) {
				const id = identity.formUniqueId(uuid);
				const shell = forms.find((f) => f.unique_id === id);
				expect(shell).toMatchObject({
					doc_type: "ShadowForm",
					shadow_parent_form_id: parentId,
				});
				expect(shell).toHaveProperty("xmlns", null);
				expect(source._attachments).not.toHaveProperty(`${id}.xml`);
				expect(buildEngineInput(doc, uuid, null)).toMatchObject({
					entryUuid: uuid,
					formUuid: parent,
					form: doc.forms[parent],
				});
			}
		}
		expect(sharedFormMutations(doc, VISITS, parent)).toBeUndefined();
		expect(sharedFormMutations(doc, HOUSEHOLDS, morning)).toBeUndefined();
	});

	it("keeps the entry’s own choices and formulas when it starts opening another form", () => {
		const { doc, morning, helper } = sharedEntries();
		const other = Object.values(doc.forms).find(
			(form) => form.name === "Visit",
		);
		if (!other)
			throw new Error("Expected the other ordinary form in this menu.");
		const local = testUuid("local-code");
		const remote = testUuid("original-code");
		const suffix = testUuid("original-suffix");
		const text = (value: string) => term({ kind: "literal", value });
		const input = produce(doc, (draft) => {
			draft.forms[morning].computedDatums = [
				{ uuid: local, key: "visit_code", value: text("local value") },
			];
			draft.forms[other.uuid].computedDatums = [
				{ uuid: remote, key: "visit_code", value: text("another value") },
				{
					uuid: suffix,
					key: "suffix",
					value: term({
						kind: "session-datum",
						datum: { kind: "entry-value", datum: remote },
					}),
				},
			];
		});
		const change = () =>
			appliedBatch(input, [
				{
					kind: "updateForm",
					uuid: morning,
					patch: {},
					entryChange: {
						operation: "change-shared-form",
						parentFormUuid: other.uuid,
					},
				},
			]).doc;
		const edited = change();
		expect(change().forms[morning]).toEqual(edited.forms[morning]);
		const entry = edited.forms[morning];
		expect(entry.shadowOf?.form).toBe(other.uuid);
		expect(entry.shadowOf?.selections.at(-1)).toMatchObject({
			kind: "add",
			uuid: helper.uuid,
		});
		expect(entry.computedDatums).toMatchObject([
			{ uuid: local, key: "visit_code", value: text("local value") },
			{
				key: "suffix",
				value: term({
					kind: "session-datum",
					datum: { kind: "entry-value", datum: local },
				}),
			},
		]);
		expect(entry.computedDatums?.[1].uuid).not.toBe(suffix);
	});

	it("allows omission until the content requires the choice, then names the dependent entry", () => {
		const { doc, morning, evening, parent, origin } = sharedEntries();
		const needs = (d: BlueprintDoc, id: Uuid) =>
			sharedFormDependencies(
				d,
				d.forms[id],
				HOUSEHOLDS,
				formLinkProjectionContext(d),
			);
		expect(needs(doc, evening)).toEqual([]);
		const usesOrigin = produce(doc, (d) => {
			const field = d.fields[d.fieldOrder[parent][0]];
			if (field.kind !== "text")
				throw new Error("Expected the shared name question.");
			field.relevant = term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection: origin.uuid },
			});
		});
		expect(needs(usesOrigin, morning)).toEqual([]);
		expect(needs(usesOrigin, evening).join(" ")).toContain("Evening visit");
		const repaired = appliedBatch(usesOrigin, [
			{
				kind: "updateForm",
				uuid: evening,
				patch: {},
				entryChange: {
					operation: "restore-shared-choice",
					uuid: origin.uuid,
					after: null,
				},
			},
		]).doc;
		expect(needs(repaired, evening)).toEqual([]);
	});

	it("needs the choice a parent's starting value reads, as its own entry does", () => {
		const { doc, morning, evening, parent, origin } = sharedEntries();
		const needs = (d: BlueprintDoc, id: Uuid) =>
			sharedFormDependencies(
				d,
				d.forms[id],
				HOUSEHOLDS,
				formLinkProjectionContext(d),
			);
		const fills = produce(doc, (d) => {
			d.forms[parent].openingAssignments = [
				{
					uuid: testUuid("origin-name"),
					field: d.fieldOrder[parent][0],
					source: { kind: "selection", selection: origin.uuid },
					property: "case_name",
				},
			];
		});
		// Morning keeps the referring household; evening left it out.
		expect(needs(fills, morning)).toEqual([]);
		expect(needs(fills, evening).join(" ")).toContain("Evening visit");
	});

	it("restores each sibling’s original deployment id from a baseline with scrubbed source ids", () => {
		const { doc, parent, morning, evening } = sharedEntries();
		const identity = targetWireIdentity([
			{
				entityKind: "form",
				novaEntityUuid: parent,
				uniqueId: "held-parent",
				xmlns: "urn:held-form",
			},
			{
				entityKind: "form",
				novaEntityUuid: morning,
				uniqueId: "held-morning",
				xmlns: null,
			},
			{
				entityKind: "form",
				novaEntityUuid: evening,
				uniqueId: "held-evening",
				xmlns: null,
			},
		]);
		const base = normalizeHqAppSource(servedExport(doc, { identity }).body);
		if ("malformed" in base) throw new Error(base.malformed);
		const aligned = alignedFromSource(sourceFromBaseline(base.normalized), {
			doc,
			identity,
		});
		const rows = aligned
			.flatMap((menu) => (menu.kind === "aligned" ? menu.forms : []))
			.filter((row) => row.source.docType === "ShadowForm");
		expect(rows.map((row) => row.source.readUniqueId)).toEqual([
			"m0.f2",
			"m0.f3",
		]);
		expect(rows.map((row) => [row.uniqueId, row.xmlns])).toEqual([
			["held-morning", "urn:held-form"],
			["held-evening", "urn:held-form"],
		]);
	});

	function sharedAgeWrite(link?: CaseOperationLink) {
		const { doc, parent, morning, evening, destination } = sharedEntries();
		const age = doc.fieldOrder[parent].find(
			(uuid) => doc.fields[uuid].id === "age",
		);
		if (!age) throw new Error("Expected an integer question.");
		const configured = appliedBatch(doc, [
			{
				kind: "updateForm",
				uuid: parent,
				patch: {},
				caseOperationChange: {
					operation: "add",
					value: {
						uuid: testUuid("write-age"),
						id: "save",
						action: "own",
						...(link && { links: [link] }),
						writes: [
							{
								property: "age_at_visit",
								value: term({ kind: "field", uuid: age }),
							},
						],
					},
				},
			},
			{
				kind: "updateForm",
				uuid: morning,
				patch: {},
				entryChange: {
					operation: "edit-choice",
					uuid: destination.uuid,
					patch: {
						source: { kind: "choose", module: VISITS },
						caseType: "visit",
					},
				},
			},
		]).doc;
		return { configured, parent, morning, evening, age, destination };
	}

	it("saves the parent’s answer into the replacement record type and names each affected entry on removal", () => {
		const { configured, parent, morning, evening, age } = sharedAgeWrite();
		expect(formEntryRecord(configured, morning)).toMatchObject({
			caseType: "visit",
			contentCaseType: "household",
			requiresCase: true,
		});
		expect(formEntryRecord(configured, evening)).toMatchObject({
			caseType: "household",
			requiresCase: true,
		});
		const holding = effectiveCaseTypes(configured).filter((type) =>
			["visit", "household"].includes(type.name),
		);
		for (const type of holding)
			expect(
				type.properties.find((p) => p.name === "age_at_visit"),
			).toMatchObject({ data_type: "int" });
		const incompatible = produce(configured, (draft) => {
			draft.caseTypes
				?.find((type) => type.name === "visit")
				?.properties.push({
					name: "age_at_visit",
					label: proseText("Visit age"),
					data_type: "time",
				});
		});
		expect(
			fieldKindMatchesPropertyType(incompatible)
				.map((f) => f.message)
				.join(" "),
		).toContain("Morning visit");
		const formRemoval = planFormDependentsOnRemove(configured, {
			kind: "form",
			formUuid: parent,
		});
		const fieldRemoval = planFieldRemoval(configured, age);
		if (formRemoval.kind !== "blocked" || fieldRemoval.ok)
			throw new Error("The shared write needs its question.");
		for (const name of ["Morning visit", "Evening visit"]) {
			expect(formRemoval.userMessage).toContain(name);
			expect(fieldRemoval.message).toContain(name);
		}
	});

	function readSharedLink(
		input: ReaderInput,
		guarded: boolean,
		replacement = "visit",
	) {
		const [menu] = input.source.raw.modules as HqApplication["modules"];
		if (menu.doc_type !== "AdvancedModule")
			throw new Error("Expected the household menu.");
		const [, parent, morning] = menu.forms;
		if (parent.doc_type !== "AdvancedForm" || morning.doc_type !== "ShadowForm")
			throw new Error("Expected an advanced form and its shared entry.");
		expect(morning.shadow_parent_form_id).toBe(parent.unique_id);
		const destination = (actions: AdvancedFormActions) =>
			actions.load_update_cases
				.filter((row) => row.case_tag === "destination")
				.map((row) => row.case_type);
		expect(destination(parent.actions)).toEqual(["household"]);
		expect(destination(morning.extra_actions)).toEqual([replacement]);
		const xml = input.source.modules[0].forms[1].attachment;
		if (!xml) throw new Error("Expected the shared XForm.");
		const html = readXmlEvidence(xml);
		const head = onlyXml(xmlChildren(html, "head"));
		const model = onlyXml(
			head.children.filter(
				(node) =>
					node.name === "model" && node.uri === "http://www.w3.org/2002/xforms",
			),
		);
		const instance = onlyXml(
			xmlChildren(model, "instance").filter((node) => !node.attributes.src),
		);
		const data = onlyXml(instance.children);
		const group = onlyXml(xmlChildren(data, "nova_operations"));
		expect(group.children.map((node) => node.name)).toEqual(
			guarded ? ["save", "nova_guard_save_type"] : ["save"],
		);
		const saved = onlyXml(group.children[0].children);
		expect(saved).toMatchObject({
			name: "case",
			uri: "http://commcarehq.org/case/transaction/v2",
		});
		// A real answer update leaves no implicit case_type in the main block.
		const update = onlyXml(xmlChildren(saved, "update"));
		expect(onlyXml(update.children).name).toBe("age_at_visit");
		const index = onlyXml(xmlChildren(saved, "index"));
		expect(onlyXml(index.children)).toMatchObject({
			name: "companion",
			attributes: { case_type: "pet", relationship: "child" },
		});
		const binds = xmlChildren(model, "bind");
		const calculation = (path: string) => {
			const nodeset = `/data/nova_operations/${path}`;
			const bind = onlyXml(
				binds.filter((row) => row.attributes.nodeset === nodeset),
			);
			return xpathEvidence(bind.attributes.calculate);
		};
		expect(calculation("save/case/@case_id")).toEqual(
			xpathEvidence(
				"instance('commcaresession')/session/data/case_id_destination",
			),
		);
		expect(calculation("save/case/update/age_at_visit")).toEqual(
			xpathEvidence("/data/age"),
		);
		const pet =
			"instance('casedb')/casedb/case[@case_id='pet-1' and @case_type='pet']/@case_id";
		expect(calculation("save/case/index/companion")).toEqual(
			xpathEvidence(pet),
		);
		if (guarded) {
			const check = onlyXml(group.children[1].children);
			expect(check).toMatchObject({
				name: "case",
				uri: saved.uri,
				children: [{ name: "update", children: [{ name: "case_type" }] }],
			});
			const id = "current()/../../../save/case/@case_id";
			expect(calculation("nova_guard_save_type/case/@case_id")).toEqual(
				xpathEvidence(
					`if(count(${pet}) > 0 and string(${pet}) != ${id}, ${id}, '')`,
				),
			);
			expect(calculation("nova_guard_save_type/case/update/case_type")).toEqual(
				xpathEvidence("'household'"),
			);
		}
		const read = readHqApp(input);
		if (read.kind !== "read") throw new Error(JSON.stringify(read.findings));
		expect(read.defects).toEqual([]);
		return read.draft.doc;
	}

	function linkedVisitEntries() {
		const { doc, morning, helper, destination, parent } = sharedEntries();
		const [refer] = doc.formOrder[MEMBERS];
		const companion = {
			identifier: "companion",
			relationship: "child",
			targetType: "pet",
		} as const;
		const configured = produce(doc, (d) => {
			const visits = d.modules[VISITS].caseListConfig;
			if (!visits) throw new Error("Expected the visit list.");
			visits.additionalCaseTypes = ["clinic"];
			d.caseTypes?.push({ name: "clinic", properties: [] });
			d.forms[VISIT_REVIEW].formLinks = [
				{
					uuid: testUuid("to-morning"),
					target: { type: "form", moduleUuid: HOUSEHOLDS, formUuid: morning },
				},
			];
			d.forms[morning].shadowOf = {
				form: parent,
				selections: [
					{
						...helper,
						kind: "add",
						caseType: "visit",
						source: { kind: "expression", value: term(literal("visit-1")) },
					},
					{
						kind: "replace",
						selection: destination.uuid,
						caseType: "visit",
						source: { kind: "choose", module: VISITS },
					},
				],
			};
			d.forms[morning].formLinks = [
				{
					uuid: testUuid("to-refer"),
					target: { type: "form", moduleUuid: MEMBERS, formUuid: refer },
				},
			];
			// Give Refer a separate Advanced visit list that never offers clinics.
			delete d.modules[MEMBERS].parentCaseModuleUuid;
			d.modules[MEMBERS].caseType = "visit";
			d.modules[MEMBERS].autoSelectSingle = true;
			d.forms[refer].caseOperations = [
				{
					uuid: testUuid("save-companion"),
					id: "save",
					action: "own",
					writes: [{ property: "remark", value: term(literal("referred")) }],
					links: [
						{
							...companion,
							nativeIndex: "lookup",
							target: { kind: "expression", expr: term(literal("pet-1")) },
						},
					],
				},
			];
		});
		return { configured, morning, companion };
	}

	it("carries a shared entry’s selected visit past a calculated visit on the next form link", () => {
		const { configured, morning, companion } = linkedVisitEntries();
		const ctx = formLinkProjectionContext(configured);
		const frame = (uuid: Uuid) =>
			projectAfterSubmit(configured, ctx, uuid)?.links[0].children;
		expect(frame(VISIT_REVIEW)).toContainEqual({
			type: "datum",
			id: "case_id_destination",
			value: sessionDataRef("case_id"),
		});
		expect(frame(morning)).toContainEqual({
			type: "datum",
			id: "case_id_load_visit0",
			value: sessionDataRef("case_id_destination"),
		});
		expect(
			appCaseRelationCatalog(configured).edges("clinic", "companion"),
		).toEqual([companion]);
	});

	it.each(["load_visit0", "other"])(
		"matches repeated visits by the receiving form’s implicit tags when the first choice is %s",
		(tag) => {
			const { configured, morning, companion } = linkedVisitEntries();
			const doc = produce(configured, (d) => {
				delete d.forms[VISIT_REVIEW].formLinks;
				d.modules[MEMBERS].parentCaseModuleUuid = VISITS;
				const list = d.modules[VISITS].caseListConfig;
				if (!list) throw new Error("Expected the visit list.");
				list.searchInputs = [
					simpleSearchInputDef(
						testUuid("visit-name"),
						"case_name",
						"Name",
						"text",
						"case_name",
					),
				];
				// Only the second choice can return a clinic. If the first
				// choice keeps its ID at the destination, it is consumed there.
				const first = d.forms[morning].shadowOf?.selections[0];
				if (first?.kind !== "add") throw new Error("Expected an extra choice.");
				first.tag = tag;
				first.source = { kind: "choose", module: MEMBERS };
			});
			const link = projectAfterSubmit(
				doc,
				formLinkProjectionContext(doc),
				morning,
			)?.links[0];
			const consumed = tag === "load_visit0";
			expect(link?.children).toContainEqual({
				type: "datum",
				id: "case_id_load_visit0",
				value: sessionDataRef(`case_id_${tag}`),
			});
			expect(link?.children).toContainEqual({
				type: "datum",
				id: "case_id_load_visit1",
				value: sessionDataRef(
					consumed ? "case_id_destination" : "case_id_other",
				),
			});
			expect(appCaseRelationCatalog(doc).edges("clinic", "companion")).toEqual(
				consumed ? [companion] : [],
			);
		},
	);

	function expectVisitSearch(
		doc: BlueprintDoc,
		scope: "all" | "primary" | undefined,
	) {
		const pkg = compileCczParts(expandDoc(doc), doc.appName, doc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
		});
		const suite = readXmlEvidence(pkg.files["suite.xml"]);
		const one = (node: typeof suite, name: string) =>
			onlyXml(xmlChildren(node, name));
		const morning = onlyXml(
			xmlChildren(suite, "entry").filter(
				(row) => xmlChildren(row, "command")[0]?.attributes.id === "m0-f2",
			),
		);
		const choice = onlyXml(
			xmlChildren(one(morning, "session"), "datum").filter(
				(row) => row.attributes.id === "case_id_destination",
			),
		);
		// An advanced load uses the chosen list's details but only its own type.
		expect(xpathEvidence(choice.attributes.nodeset)).toEqual(
			xpathEvidence(
				"instance('casedb')/casedb/case[@case_type='visit'][@status='open']",
			),
		);
		const list = onlyXml(
			xmlChildren(suite, "detail").filter(
				(row) => row.attributes.id === choice.attributes["detail-select"],
			),
		);
		const requests = xmlChildren(suite, "remote-request");
		if (!scope) {
			expect(xmlChildren(list, "action")).toHaveLength(0);
			expect(requests).toHaveLength(0);
			return;
		}
		// Both searches request clinics. Only one lets a worker choose one.
		const request = onlyXml(requests);
		const push = one(one(one(list, "action"), "stack"), "push");
		expect(one(push, "command").attributes.value).toBe(
			`'${one(request, "command").attributes.id}'`,
		);
		const session = one(request, "session");
		const query = one(session, "query");
		expect(
			xmlChildren(query, "data")
				.filter((row) => row.attributes.key === "case_type")
				.map((row) => row.attributes.ref),
		).toEqual(["'visit'", "'clinic'"]);
		const types =
			scope === "all"
				? "@case_type='visit' or @case_type='clinic'"
				: "@case_type='visit'";
		expect(xpathEvidence(one(session, "datum").attributes.nodeset)).toEqual(
			xpathEvidence(
				`instance('results')/results/case[${types}][not(commcare_is_related_case=true())]`,
			),
		);
	}

	it.each([
		"guarded",
		"unguarded",
		"list only",
		"all types",
		"primary only",
	] as const)(
		"keeps the shared entry’s companion link on the final case type (%s)",
		async (mode) => {
			const guarded = mode === "guarded";
			const scope =
				mode === "all types"
					? "all"
					: mode === "primary only"
						? "primary"
						: undefined;
			const mixed = mode === "list only" || scope !== undefined;
			const companion = {
				identifier: "companion",
				relationship: "child",
				targetType: "pet",
			} as const;
			const link: CaseOperationLink = {
				...companion,
				target: { kind: "expression", expr: term(literal("pet-1")) },
				...(!guarded && { nativeIndex: "lookup" as const }),
			};
			const { configured: original } = sharedAgeWrite(link);
			const configured = produce(original, (draft) => {
				if (!mixed) return;
				const menu = draft.modules[VISITS];
				const list = menu.caseListConfig;
				if (!list || !draft.caseTypes)
					throw new Error("Expected a case list and catalog.");
				list.additionalCaseTypes = ["clinic"];
				draft.caseTypes.push({ name: "clinic", properties: [] });
				if (!scope) return;
				list.searchInputs = [
					simpleSearchInputDef(
						testUuid("visit-name-search"),
						"case_name",
						"Record name",
						"text",
						"case_name",
					),
				];
				menu.caseSearchConfig =
					scope === "all" ? {} : { resultRecordTypes: "primary-only" };
			});
			const verdict = mutationCommitVerdict(
				configured,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			if (mixed) expectVisitSearch(configured, scope);

			// The first reading has no Nova catalog. The second gets exactly
			// the information a later publish can carry across from the first.
			const project = scope
				? {
						advancedCaseSearchApplied: scope === "all",
						sourceSearchIndexingAvailable: true,
					}
				: {};
			const first = readSharedLink(
				await inputFor(servedExport(configured).body, project),
				guarded,
			);
			const again = readSharedLink(
				{ ...(await readBackInput(first, servedExport(first))), ...project },
				guarded,
			);
			for (const doc of [first, again]) {
				const entry = Object.values(doc.forms).find(
					(form) => form.name === "Morning visit",
				);
				if (!entry?.shadowOf) throw new Error("Expected the shared visit.");
				const record = formEntryRecord(doc, entry.uuid);
				expect(record.caseType).toBe("visit");
				const menu = record.menu;
				if (!menu) throw new Error("Expected the replacement case list.");
				expect(menu.caseListConfig?.additionalCaseTypes ?? []).toEqual(
					mixed ? ["clinic"] : [],
				);
				expect(effectiveCaseSearchConfig(menu) !== undefined).toBe(
					scope !== undefined,
				);
				expect(standaloneSearchResultTypeScope(menu)).toBe(scope);
				const own = doc.forms[entry.shadowOf.form].caseOperations?.find(
					(operation) => operation.action === "own",
				);
				expect(own?.links).toEqual([link]);
				const held = knownCaseTypesOf(doc);
				for (const type of ["household", "visit", "clinic"])
					expect(held.targetOf(type, "companion")).toBeUndefined();
			}
			// The successful guard writes household to the same ID. Without it,
			// the morning entry leaves a visit or a selectable Search result.
			for (const graph of [
				appCaseRelationCatalog(configured),
				new CaseRelationCatalog(catalogAsRead(configured)),
				new CaseRelationCatalog(first.caseTypes ?? []),
				new CaseRelationCatalog(catalogAsRead(first)),
				new CaseRelationCatalog(again.caseTypes ?? []),
				new CaseRelationCatalog(catalogAsRead(again)),
			]) {
				expect(graph.edges("household", "companion")).toEqual([companion]);
				expect(graph.edges("visit", "companion")).toEqual(
					guarded ? [] : [companion],
				);
				expect(graph.edges("clinic", "companion")).toEqual(
					scope === "all" ? [companion] : [],
				);
			}
		},
	);

	const companionIds = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [
				eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "visit" }),
			],
		},
		value: { kind: "case-index", caseType: "visit", identifier: "companion" },
	} satisfies Expression;

	function calculatedCompanion(
		mode: "isolated" | "worker" | "ambiguous" = "isolated",
	) {
		const link = (targetType: string): CaseOperationLink => ({
			identifier: "companion",
			relationship: "child",
			targetType,
			target: { kind: "expression", expr: term(literal(`${targetType}-1`)) },
			nativeIndex: "lookup",
		});
		const { configured, parent, morning, destination } = sharedAgeWrite(
			link("pet"),
		);
		const visit = testUuid("chosen-visit");
		const doc = produce(configured, (d) => {
			d.forms[morning].shadowOf = {
				form: parent,
				selections: [
					{
						kind: "add",
						uuid: visit,
						name: "Visit",
						tag: "visit",
						caseType: "visit",
						source: { kind: "choose", module: VISITS },
					},
					{
						kind: "replace",
						selection: destination.uuid,
						caseType: "household",
						source: {
							kind: "expression",
							value: term({
								kind: "session-datum",
								datum: { kind: "form-selection", selection: visit },
							}),
						},
					},
				],
			};
			const pets = d.fields[U("pets")];
			if (pets.kind !== "repeat") throw new Error("Expected a repeat.");
			d.fields[pets.uuid] = {
				...pets,
				repeat_mode: "query_bound",
				data_source: { ids_query: companionIds },
			};
			if (mode === "worker") {
				const note = d.fields[U("note")];
				if (note.kind !== "label") throw new Error("Expected a note.");
				note.label = {
					parts: [
						{ kind: "text", text: "Visit for " },
						{ kind: "field-ref", uuid: U("name") },
					],
				};
			}
			if (mode === "ambiguous")
				d.forms[VISIT_REVIEW].caseOperations = [
					{
						uuid: testUuid("other-companion"),
						id: "other_companion",
						action: "own",
						writes: [{ property: "remark", value: term(literal("reviewed")) }],
						links: [link("member")],
					},
				];
		});
		// Neither property has a writer or a list column. Each condition must
		// establish its own destination from the shared entry's calculated ID.
		const cases = "instance('casedb')/casedb/case";
		const ids = `${cases}[@case_type='visit']/index/companion`;
		// The only read of role is in the condition that needs the settled link.
		const worker =
			mode === "worker"
				? " and instance('commcaresession')/session/user/data/role = 'chw'"
				: "";
		return inputFor(
			exportedBody(doc, {
				xml: (xml) =>
					xml
						.replace(
							'nodeset="/data/name"',
							`nodeset="/data/name" relevant="count(${cases}[@case_id=${ids}]/village) > 0${worker}"`,
						)
						.replace(
							'nodeset="/data/pets/item/pet_name"',
							`nodeset="/data/pets/item/pet_name" relevant="count(${cases}[@case_id=current()/../@id]/district) > 0"`,
						),
			}),
		);
	}

	function hasPetProperty(key: Expression, property: string) {
		return gt(
			count({
				kind: "project",
				of: {
					kind: "cases",
					source: "casedb",
					where: [eq(prop("pet", "case_id"), key)],
				},
				value: prop("pet", property),
			}),
			literal(0),
		);
	}

	it("binds the companion’s properties directly and through a repeat when a calculated replacement supplies the visit ID", async () => {
		const doc = readSharedLink(await calculatedCompanion(), false, "household");
		const again = readSharedLink(
			await readBackInput(doc, servedExport(doc)),
			false,
			"household",
		);
		expect(again.caseTypes).toEqual(doc.caseTypes);
		for (const field of ["name", "pet_name"]) {
			const uuid = fieldNamed(doc, field);
			const initial = doc.fields[uuid];
			if (!("relevant" in initial))
				throw new Error(`Expected the ${field} condition.`);
			expect(again.fields[uuid]).toMatchObject({ relevant: initial.relevant });
		}
		const entry = Object.values(doc.forms).find(
			(form) => form.name === "Morning visit",
		);
		if (!entry?.shadowOf) throw new Error("Expected the shared visit.");
		const [visit, destination] = formCaseSelections(doc, entry.uuid);
		expect(visit).toMatchObject({
			tag: "visit",
			caseType: "visit",
			source: { kind: "choose" },
		});
		expect(destination).toMatchObject({
			tag: "destination",
			caseType: "household",
			source: {
				kind: "expression",
				value: term({
					kind: "session-datum",
					datum: { kind: "form-selection", selection: visit.uuid },
				}),
			},
		});
		const types = doc.caseTypes ?? [];
		const graph = new CaseRelationCatalog(types);
		const edge = {
			identifier: "companion",
			relationship: "child",
			targetType: "pet",
		};
		expect(graph.edges("household", "companion")).toEqual([edge]);
		expect(graph.edges("visit", "companion")).toEqual([edge]);
		expect(graph.edges("member", "companion")).toEqual([]);
		expect(graph.edges("pet", "companion")).toEqual([]);
		for (const property of ["village", "district"])
			expect(
				types
					.filter((type) => type.properties.some((p) => p.name === property))
					.map((type) => type.name),
			).toEqual(["pet"]);
		const pets = fieldNamed(doc, "pets");
		expect(doc.fields[pets]).toMatchObject({
			data_source: { ids_query: companionIds },
		});
		const row = term({
			kind: "repeat-row",
			repeat: pets,
			attribute: "id",
			spelling: "current",
		});
		for (const [field, property, key] of [
			["name", "village", companionIds],
			["pet_name", "district", row],
		] as const)
			expect(doc.fields[fieldNamed(doc, field)]).toMatchObject({
				relevant: hasPetProperty(key, property),
			});
	});

	it("keeps the label’s answer and binds the worker role when the companion’s village becomes readable", async () => {
		const doc = readSharedLink(
			await calculatedCompanion("worker"),
			false,
			"household",
		);
		const name = fieldNamed(doc, "name");
		const note = fieldNamed(doc, "note");
		const role = doc.userPropertyOrder?.[0];
		if (!role) throw new Error("Expected the worker’s role.");
		const again = readSharedLink(
			await readBackInput(doc, servedExport(doc)),
			false,
			"household",
		);
		for (const read of [doc, again]) {
			expect(read.userPropertyOrder).toEqual([role]);
			expect(read.userProperties).toEqual({
				[role]: { uuid: role, slug: "role", label: "role" },
			});
			expect(read.fields[name]).toMatchObject({
				relevant: and(
					hasPetProperty(companionIds, "village"),
					eq(sessionUserProperty(role), literal("chw")),
				),
			});
			expect(read.fields[note]).toMatchObject({
				kind: "label",
				label: {
					parts: [
						{ kind: "text", text: "Visit for " },
						{ kind: "field-ref", uuid: name },
					],
				},
			});
		}
	});

	it("reads a companion’s actual properties when visits can also link to members", async () => {
		const doc = readSharedLink(
			await calculatedCompanion("ambiguous"),
			false,
			"household",
		);
		const again = readSharedLink(
			await readBackInput(doc, servedExport(doc)),
			false,
			"household",
		);
		for (const [field, property, source] of [
			["name", "village", companionIds],
			[
				"pet_name",
				"district",
				{ kind: "term", term: { kind: "repeat-row", attribute: "id" } },
			],
		] as const) {
			const id = fieldNamed(doc, field);
			expect(doc.fields[id]).toMatchObject({
				relevant: {
					kind: "gt",
					left: {
						kind: "count",
						via: {
							kind: "project",
							of: { where: [{ right: source }] },
							value: { kind: "restored-property", name: property },
						},
					},
				},
			});
			expect(again.fields[id]).toEqual(doc.fields[id]);
		}
	});

	it.each(["literal", "answer"] as const)(
		"follows the earlier external ID write for a shared entry’s later link before publish (%s)",
		(source) => {
			const { configured, parent, morning } = sharedAgeWrite();
			const own = testUuid("save-code");
			const later = testUuid("link-pet");
			const companion = {
				identifier: "companion",
				relationship: "child",
				targetType: "pet",
			} as const;
			const value =
				source === "literal" ? term(literal("EXT-1")) : readQuestion("name");
			const doc = produce(configured, (draft) => {
				draft.forms[parent].caseOperations = [
					{
						uuid: own,
						id: "save_code",
						action: "own",
						writes: [{ property: "external_id", value }],
					},
					{
						uuid: later,
						id: "link_pet",
						action: "update",
						caseType: "household",
						target: { kind: "session" },
						writes: [{ property: "age_at_visit", value: readQuestion("age") }],
						links: [
							{
								...companion,
								target: { kind: "expression", expr: term(literal("pet-1")) },
								nativeIndex: "lookup",
							},
						],
					},
				];
			});
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			if (!verdict.ok) throw new Error(JSON.stringify(verdict.findings));
			expect(formEntryRecord(doc, morning).caseType).toBe("visit");
			const { placements } = planPlacements(doc, parent);
			expect(placements.get(own)).toMatchObject({
				held: false,
				placement:
					source === "literal"
						? { kind: "save-to-case" }
						: { kind: "advanced", tag: "destination" },
			});
			expect(placements.get(later)).toMatchObject({
				held: false,
				placement: { kind: "save-to-case" },
			});
			// Only the literal needs a text guard that writes household. The
			// later lookup has an ordinary update and no type guard of its own.
			for (const graph of [
				appCaseRelationCatalog(doc),
				new CaseRelationCatalog(catalogAsRead(doc)),
			]) {
				expect(graph.edges("household", "companion")).toEqual([companion]);
				expect(graph.edges("visit", "companion")).toEqual(
					source === "literal" ? [] : [companion],
				);
			}
		},
	);

	it("binds a calculated extra choice to the preceding replacement and ignores entry-owned case writes", async () => {
		const { doc, morning, destination, helper } = sharedEntries();
		const configured = appliedBatch(doc, [
			{
				kind: "updateForm",
				uuid: morning,
				patch: {},
				entryChange: {
					operation: "edit-choice",
					uuid: helper.uuid,
					patch: {
						source: {
							kind: "expression",
							value: term({
								kind: "session-datum",
								datum: {
									kind: "form-selection",
									selection: destination.uuid,
								},
							}),
						},
					},
				},
			},
		]).doc;
		const { whole } = await namingFromHqPages(readCases)(configured, {
			edit(app) {
				const extra = app.modules
					.flatMap((m) => m.forms)
					.find((f) => f.unique_id === derivedUniqueId(morning))
					?.extra_actions as {
					load_update_cases: Record<string, unknown>[];
					open_cases: unknown[];
				};
				const row = extra.load_update_cases.find(
					(row) => row.case_tag === "alternate",
				);
				if (!row) throw new Error("Expected the entry’s additional choice.");
				row.case_properties = { ignored: { question_path: "/data/age" } };
				row.preload = { "/data/age": "ignored" };
				extra.open_cases = [{ case_tag: "unused", case_type: "household" }];
			},
		});
		expect(
			whole?.kind,
			JSON.stringify(
				whole?.kind === "account"
					? [whole.findings, whole.defects]
					: whole?.kind,
			),
		).toBe("read");
		if (whole?.kind !== "read") return;
		const held = whole.draft.doc;
		const parent = Object.values(held.forms).find(
			(form) => form.name === "Under test",
		);
		const entry = Object.values(held.forms).find(
			(form) => form.name === "Morning visit",
		);
		if (!parent || !entry)
			throw new Error("Both entry and parent should be readable.");
		const selected = formCaseSelections(held, parent.uuid).find(
			(row) => row.tag === "destination",
		);
		if (!selected) throw new Error("Expected the parent’s destination choice.");
		expect(
			formCaseSelections(held, entry.uuid).find(
				(row) => row.tag === "alternate",
			)?.source,
		).toEqual({
			kind: "expression",
			value: term({
				kind: "session-datum",
				datum: { kind: "form-selection", selection: selected.uuid },
			}),
		});
		expect(entry.caseOperations).toBeUndefined();
	});

	it("keeps distinct entries of a single parent while refusing unrelated ordinary forms that share a namespace", async () => {
		const { doc } = sharedEntries();
		const { ctx, findings } = await namingFromHqPages(readCases)(doc, {
			edit(app) {
				app.modules[2].forms[0].xmlns = app.modules[1].forms[0].xmlns;
			},
		});
		expect(
			findings
				.filter(
					(row) =>
						row.code ===
						"forms-and-case-writes/two-non-shadow-forms-sharing-an-xmlns",
				)
				.map((row) => row.place),
		).toMatchObject([
			{ menu: 1, form: 0 },
			{ menu: 2, form: 0 },
		]);
		const forms = ctx.draft.modules[0].forms;
		const parent = forms.find((form) => form.form.name === "Under test");
		expect(parent).toBeDefined();
		const shadows = forms.filter((form) => form.docType === "ShadowForm");
		expect(shadows.map((form) => form.form.shadowOf?.form)).toEqual([
			parent?.uuid,
			parent?.uuid,
		]);
		expect(new Set(shadows.map((form) => form.uuid)).size).toBe(2);
	});

	it("accounts separately for a missing shared parent and an entry’s retiring stock setting", async () => {
		const { doc, morning, evening } = sharedEntries();
		const reading = await namingFromHqPages(readCases)(doc, {
			edit(app) {
				const forms = app.modules.flatMap((menu) => menu.forms);
				const stock = forms.find(
					(form) => form.unique_id === derivedUniqueId(morning),
				);
				const dangling = forms.find(
					(form) => form.unique_id === derivedUniqueId(evening),
				);
				if (!stock || !dangling) throw new Error("Expected both entry shells.");
				const extra = stock.extra_actions as {
					load_update_cases: { show_product_stock: boolean }[];
				};
				extra.load_update_cases[0].show_product_stock = true;
				dangling.shadow_parent_form_id = "missing-parent";
			},
		});
		const findings =
			reading.whole?.kind === "account" ? reading.whole.findings : [];
		expect(
			findings.filter((finding) =>
				finding.code.includes("shadow-parent-form-id-missing-or-dangling"),
			),
		).toMatchObject([{ place: { name: "Evening visit" } }]);
		expect(
			findings.filter((finding) =>
				finding.code.includes(
					"extra-actions-load-update-cases-show-product-stock",
				),
			),
		).toMatchObject([{ place: { name: "Morning visit" } }]);
	});

	it("reads both entries back to the same parent with different ordered supplies", async () => {
		const { doc } = sharedEntries();
		const read = (await namingFromHqPages(readCases)(doc)).whole;
		expect(
			read?.kind,
			JSON.stringify(
				read?.kind === "account" ? [read.findings, read.defects] : read?.kind,
			),
		).toBe("read");
		if (read?.kind !== "read") return;
		const held = read.draft.doc;
		const byName = (name: string) => {
			const form = Object.values(held.forms).find((f) => f.name === name);
			if (!form) throw new Error(`The read needs ${name}.`);
			return form;
		};
		const parent = byName("Under test");
		for (const [name, tags] of [
			["Morning visit", ["destination", "alternate", "origin"]],
			["Evening visit", ["destination"]],
		] as const) {
			const entry = byName(name);
			expect(entry.shadowOf?.form).toBe(parent.uuid);
			const menu = held.moduleOrder.find((uuid) =>
				held.formOrder[uuid]?.includes(entry.uuid),
			);
			if (!menu) throw new Error("The entry needs its menu.");
			expect(
				entryDatumIds(
					held,
					formLinkProjectionContext(held),
					menu,
					entry.uuid,
				).map((d) => d.id),
			).toEqual(tags.map((tag) => `case_id_${tag}`));
			expect(held.fieldOrder[entry.uuid] ?? []).toEqual([]);
		}
	});
});

describe("a parent and its shared entries changing choices together", () => {
	/** `doc` with its forms keyed in the order `first` names first. */
	const keyed = (doc: BlueprintDoc, first: Uuid): BlueprintDoc =>
		produce(doc, (draft) => {
			draft.forms = Object.fromEntries([
				[first, doc.forms[first]],
				...Object.entries(doc.forms).filter(([uuid]) => uuid !== first),
			]) as BlueprintDocShape["forms"];
		});
	const replace = (
		doc: BlueprintDoc,
		parent: Uuid,
		entries: readonly Uuid[],
		leaving: Uuid,
		arriving: FormCaseSelection,
	) =>
		produce(doc, (d) => {
			const rows = d.forms[parent].caseSelections ?? [];
			d.forms[parent].caseSelections = [
				...rows.filter((row) => row.uuid !== leaving),
				arriving,
			];
			for (const entry of entries) {
				const shared = d.forms[entry].shadowOf;
				if (!shared) continue;
				shared.selections = [
					...shared.selections.filter(
						(row) => row.kind !== "replace" || row.selection !== leaving,
					),
					{
						kind: "replace",
						selection: arriving.uuid,
						caseType: arriving.caseType,
						source: arriving.source,
					},
				];
			}
		});

	it.each(["parent", "entry"] as const)(
		"replays a replaced choice with the %s keyed first",
		(first) => {
			const { doc, parent, morning, evening, origin } = sharedEntries();
			const arriving = choose("Visiting household", "visiting");
			const target = replace(
				doc,
				parent,
				[morning, evening],
				origin.uuid,
				arriving,
			);
			const from = keyed(doc, first === "parent" ? parent : morning);
			const to = keyed(target, first === "parent" ? parent : morning);
			const diff = diffDocsToMutations(from, to);
			expect(mutationTargetsInvalid(from, diff)).toBe(false);
			const replayed = appliedBatch(from, diff).doc;
			for (const form of [parent, morning, evening])
				expect(formCaseSelections(replayed, form)).toEqual(
					formCaseSelections(to, form),
				);
		},
	);
});

describe("the scoped gate over a parent's shared entries", () => {
	it("judges an entry when its parent starts reading a choice the entry left out", () => {
		const { doc, parent, evening, origin } = sharedEntries();
		const name = Object.values(doc.fields).find(
			(field) => field.id === "name" && doc.fieldParent[field.uuid] === parent,
		);
		if (name === undefined)
			throw new Error("The parent's question is missing.");
		const mutations: Mutation[] = [
			{
				kind: "updateField",
				uuid: name.uuid,
				targetKind: "text",
				patch: {
					default_value: term({
						kind: "session-datum",
						datum: { kind: "form-selection", selection: origin.uuid },
					}),
				},
			} as Mutation,
		];
		const absolute = mutationCommitVerdict(
			doc,
			mutations,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		expect(
			mutationCommitVerdictWithPrevalidation(
				doc,
				mutations,
				LOOKUP_CONTEXT_UNAVAILABLE,
			),
		).toEqual(absolute);
		if (absolute.ok)
			throw new Error("The entry no longer supplies the choice.");
		expect(
			absolute.findings.some((one) => one.location.formUuid === evening),
		).toBe(true);
		const next = appliedBatch(doc, mutations).doc;
		expect(
			incrementalValidationScope(doc, mutations, next)?.formUuids?.has(evening),
		).toBe(true);
	});
});

describe("removing a menu whose forms shared entries open", () => {
	it("names the menu's forms each entry opens", () => {
		const shared = hydratePersistedBlueprint(sharedVisitEntries().doc);
		const [people, messages] = shared.moduleOrder;
		const [visit, referral] = shared.formOrder[people];
		if (!people || !messages || !visit || !referral)
			throw new Error("The shared visits document holds two menus.");
		// The removal reads only where each entry stands, so the entry is
		// placed in the other menu directly.
		const doc = produce(shared, (d) => {
			d.formOrder[people] = d.formOrder[people].filter(
				(uuid) => uuid !== referral,
			);
			d.formOrder[messages] = [...d.formOrder[messages], referral];
		});
		const removal = planFormDependentsOnRemove(doc, {
			kind: "module",
			moduleUuid: people,
		});
		if (removal.kind !== "blocked")
			throw new Error("An entry in another menu opens a form in this one.");
		expect(removal.userMessage).toContain("open forms in this menu");
		expect(removal.userMessage).not.toContain("open this form");
		expect(removal.userMessage).toContain(`(opens “${doc.forms[visit].name}”)`);
	});
});

describe("what reads a shared entry's choice", () => {
	it("leaves out the entry's own replacement of its parent's choice", () => {
		const { doc, evening, destination } = sharedEntries();
		expect(choiceReaderNames(doc, evening, destination.uuid)).not.toContain(
			doc.forms[evening].name,
		);
	});

	it("lists the entry where another of its choices follows the replaced one", () => {
		const { doc, morning, destination, helper } = sharedEntries();
		const followed = appliedBatch(doc, [
			{
				kind: "updateForm",
				uuid: morning,
				patch: {},
				entryChange: {
					operation: "edit-choice",
					uuid: helper.uuid,
					patch: {
						source: {
							kind: "index",
							selection: destination.uuid,
							identifier: "parent",
						},
					},
				},
			},
		]).doc;
		expect(choiceReaderNames(followed, morning, destination.uuid)).toContain(
			followed.forms[morning].name,
		);
	});
});

it.each(["my-parent", "my.parent"])(
	"a shared entry follows its own earlier choice through %s",
	(identifier) => {
		const { doc, parent, morning, helper } = sharedEntries();
		const valid = produce(doc, (draft) => {
			draft.forms[parent].caseOperations = [
				{ uuid: testUuid("own-household"), id: "household", action: "own" },
			];
		});
		const row: FormCaseSelection = {
			uuid: testUuid("related-household"),
			tag: "related_household",
			name: "The related household",
			caseType: "household",
			source: { kind: "index", selection: helper.uuid, identifier },
		};
		const result = mutationCommitVerdict(
			valid,
			[
				{
					kind: "updateForm",
					uuid: morning,
					patch: {},
					entryChange: {
						operation: "add-choice",
						value: row,
						after: helper.uuid,
					},
				},
			],
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.findings));
		const expanded = expandDoc(result.nextDoc);
		const menu = expanded.modules[0];
		if (menu.doc_type !== "AdvancedModule")
			throw new Error("Expected an advanced menu");
		const alias = menu.forms.find(
			(form) => form.unique_id === derivedUniqueId(morning),
		);
		if (alias?.doc_type !== "ShadowForm")
			throw new Error("Expected a shared entry");
		expect(alias.extra_actions.load_update_cases).toContainEqual(
			expect.objectContaining({
				case_tag: row.tag,
				auto_select: expect.objectContaining({
					mode: "case",
					value_source: helper.tag,
					value_key: identifier,
				}),
			}),
		);

		const pkg = compileCczParts(
			expanded,
			result.nextDoc.appName,
			result.nextDoc,
			{
				runtimeTarget: TEST_RUNTIME_TARGET,
			},
		);
		const suite = readXmlEvidence(pkg.files["suite.xml"]);
		const choices = xmlChildren(suite, "entry").flatMap((entry) =>
			xmlChildren(entry, "session").flatMap((session) =>
				xmlChildren(session, "datum"),
			),
		);
		const lookup = onlyXml(
			choices.filter((datum) => datum.attributes.id === `case_id_${row.tag}`),
		);
		expect(lookup.attributes.function).toContain(
			`/session/data/case_id_${helper.tag}`,
		);
		expect(lookup.attributes.function.endsWith(`/index/${identifier}`)).toBe(
			true,
		);
	},
);
