import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	addFixtureField,
	buildDoc,
	caseListConfig,
	declareWorkerProperties,
	editDoc,
	type FormSpec,
	f,
	workerPropertyUuid,
} from "@/lib/__tests__/docHelpers";
import {
	readBackInput,
	servedExport,
} from "@/lib/deployment/reading/__tests__/novaReading";
import { mutationCommitVerdict } from "@/lib/doc/commitVerdicts";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { proseText } from "@/lib/domain";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import {
	type CaseRelation,
	CaseRelationCatalog,
} from "@/lib/domain/caseRelations";
import { caseOperationTargetsProvablyDistinct } from "@/lib/domain/caseTargetOrder";
import {
	and,
	count,
	type Expression,
	eq,
	formField,
	gt,
	literal,
	prop,
	sessionUserProperty,
	term,
} from "@/lib/domain/expression";
import { exportedBody, inputFor } from "../../__tests__/novaExport";
import { fieldNamed } from "../../expressions/__tests__/expressionReadFixture";
import { readHqApp } from "./heldReading";

const guardian = {
	identifier: "guardian",
	targetType: "household",
	relationship: "child",
} as const;

type Visit =
	| { type: "survey"; repeated: boolean; create: "group" }
	| {
			type: "survey";
			repeated: true;
			create: "row";
			connect: "same" | "first" | "outer";
	  }
	| {
			type: "registration";
			connect: "always" | "same" | "independent" | "random";
			generatedConversion?: true;
	  };

/** The survey creates inside the conversion group or at the start
 * of each row. The registration creates before both groups. */
function visitForm(
	visit: Visit,
	wildcardConversion = false,
	followup?: FormSpec,
) {
	const { type } = visit;
	const repeated = type === "survey" && visit.repeated;
	const when = "connect" in visit ? visit.connect : "same";
	const form = testUuid("visit-form");
	const entries = testUuid("entries");
	const answer = testUuid("answer");
	const other = testUuid("other");
	const member = testUuid("member");
	const convert = testUuid("convert");
	const connect = testUuid("connect");
	const target = { kind: "op", opUuid: member } as const;
	const name = term(formField(answer));
	const relevant = (field = answer) => {
		const matches = eq(formField(field), literal("visit"));
		return when === "random"
			? and(matches, gt({ kind: "call", fn: "random", args: [] }, literal(0.5)))
			: matches;
	};
	const scope = repeated ? { forEach: { repeat: entries } } : {};
	const creation = f({
		kind: "case_change",
		id: "member",
		operationUuid: member,
	});
	const groups = [
		...(type === "survey" && visit.create === "row" ? [creation] : []),
		f({
			kind: "group",
			id: "visits",
			relevant: wildcardConversion
				? eq(
						{ ...formField(answer), spelling: "absolute", rootWildcard: true },
						literal("visit"),
					)
				: relevant(),
			children: [
				...(type === "survey" && visit.create === "group" ? [creation] : []),
				f({ kind: "case_change", id: "convert", operationUuid: convert }),
			],
		}),
		f({
			kind: "group",
			id: "connections",
			...(when !== "always" && {
				relevant:
					when === "first"
						? eq(
								{
									...formField(answer),
									spelling: "relative",
									filters: [
										{ step: formField(entries), where: [term(literal(1))] },
									],
								},
								literal("visit"),
							)
						: relevant(when === "independent" ? other : answer),
			}),
			children: [
				f({ kind: "case_change", id: "connect", operationUuid: connect }),
			],
		}),
	];
	const question = f({ kind: "text", id: "answer", uuid: answer });
	const fields = [
		...(when === "outer" ? [] : [question]),
		...(when === "independent"
			? [f({ kind: "text", id: "other", uuid: other })]
			: []),
		...(type === "registration" && visit.generatedConversion
			? groups.filter((group) => group.id !== "visits")
			: groups),
	];
	const rows = f({
		kind: "repeat",
		id: "entries",
		uuid: entries,
		repeat_mode: "user_controlled",
		children: fields,
	});
	const outer = f({
		kind: "repeat",
		id: "households",
		repeat_mode: "user_controlled",
		children: [question, rows],
	});
	return buildDoc(
		{
			caseTypes: [
				{ name: "member", properties: [] },
				{ name: "visit", properties: [] },
				{ name: "household", properties: [] },
			],
			modules: [
				{
					name: "Members",
					...(type === "registration" && {
						caseType: "member",
						caseListConfig: caseListConfig([
							{ field: "case_name", header: "Name" },
						]),
					}),
					forms: [
						{
							uuid: form,
							name: "Visit",
							type,
							fields: repeated ? [when === "outer" ? outer : rows] : fields,
						},
						...(followup ? [followup] : []),
					],
				},
			],
		},
		(doc) => {
			doc.forms[form].caseOperations = [
				type === "registration"
					? {
							uuid: member,
							id: "member",
							action: "own",
							name,
							placement: {
								kind: "save-to-case",
								path: ["nova_operations", "member"],
							},
						}
					: {
							uuid: member,
							id: "member",
							action: "create",
							caseType: "member",
							name,
							target: { kind: "new" },
							...scope,
						},
				{
					uuid: convert,
					id: "convert",
					action: "update",
					caseType: "member",
					target,
					retype: "visit",
					...scope,
				},
				{
					uuid: connect,
					id: "connect",
					action: "update",
					caseType: "visit",
					target,
					...scope,
					placement: {
						kind: "save-to-case",
						path: ["connections", "connect"],
						...(repeated && { repeat: entries }),
						noImplicitUpdate: true,
					},
					links: [
						{
							...guardian,
							target: { kind: "expression", expr: term(literal("house-1")) },
							keepTargetId: true,
						},
					],
				},
			];
		},
	);
}

async function checkOwners(
	visit: Visit,
	memberLinks: readonly (typeof guardian)[],
	wildcardConversion = false,
) {
	const doc = visitForm(visit, wildcardConversion);
	const verdict = mutationCommitVerdict(doc, [], LOOKUP_CONTEXT_UNAVAILABLE);
	expect(verdict.ok ? [] : verdict.findings).toEqual([]);
	const first = readHqApp(await inputFor(exportedBody(doc)));
	if (first.kind !== "read") throw new Error(JSON.stringify(first.findings));
	const adopted = first.draft.doc;
	const again = readHqApp(await readBackInput(adopted, servedExport(adopted)));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	for (const reading of [first, again]) {
		expect(reading.defects).toEqual([]);
		const saved = Object.values(reading.draft.doc.forms)[0];
		expect(saved.type).toBe(visit.type);
		const [created, , linked] = saved.caseOperations ?? [];
		expect(linked).toMatchObject({
			target: { kind: "op", opUuid: created.uuid },
			placement: { noImplicitUpdate: true },
			links: [guardian],
		});
		const graph = new CaseRelationCatalog(reading.draft.doc.caseTypes ?? []);
		expect(graph.edges("visit")).toEqual([guardian]);
		expect(graph.edges("member")).toEqual(memberLinks);
	}
}

it.each([false, true])(
	"keeps a later link only on the type assigned in the creation group (repeated %s)",
	async (repeated) => {
		await checkOwners({ type: "survey", repeated, create: "group" }, []);
	},
);

it("keeps a fresh case's link on visit when both groups require the same row's answer", async () => {
	await checkOwners(
		{ type: "survey", repeated: true, create: "row", connect: "same" },
		[],
	);
});

it("uses the same household answer in both groups of a nested entry", () => {
	const doc = visitForm({
		type: "survey",
		repeated: true,
		create: "row",
		connect: "outer",
	});
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("member")).toEqual([]);
	expect(graph.edges("visit")).toEqual([guardian]);
});

it("keeps both owners when a later row can connect using the first row's answer", () => {
	const doc = visitForm({
		type: "survey",
		repeated: true,
		create: "row",
		connect: "first",
	});
	const graph = appCaseRelationCatalog(doc);
	expect(graph.edges("member")).toEqual([guardian]);
	expect(graph.edges("visit")).toEqual([guardian]);
});

it("keeps both owners when the registration ID exists before the optional conversion", async () => {
	await checkOwners({ type: "registration", connect: "always" }, [guardian]);
});

it("keeps the registration link on visit when both groups require the same answer", async () => {
	await checkOwners({ type: "registration", connect: "same" }, []);
});

const clinic = { ...guardian, targetType: "clinic" };

/** Only the follow-up writes a guardian on an unconverted member when
 * the groups have the same condition. The query names no target type. */
async function readGuardianVillage(connect: "same" | "always") {
	const form = testUuid("clinic-followup");
	const guardianId: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [
				eq(prop("member", "case_id"), {
					kind: "form-case",
					caseType: "member",
					property: "case_id",
				}),
			],
		},
		value: { kind: "case-index", caseType: "member", identifier: "guardian" },
	};
	const villages = count({
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [eq(prop("clinic", "case_id"), guardianId)],
		},
		value: prop("clinic", "village"),
	});
	const visited = visitForm({ type: "registration", connect }, false, {
		uuid: form,
		name: "Assign clinic",
		type: "followup",
		fields: [
			f({ kind: "text", id: "note", relevant: gt(villages, literal(0)) }),
		],
	});
	const doc = editDoc(visited, (doc) => {
		doc.caseTypes?.push({
			name: "clinic",
			properties: [{ name: "village", label: proseText("Village") }],
		});
		doc.forms[form].caseOperations = [
			{
				uuid: testUuid("assign-clinic"),
				id: "member",
				action: "own",
				placement: {
					kind: "save-to-case",
					path: ["nova_operations", "member"],
					noImplicitUpdate: true,
				},
				links: [
					{
						...clinic,
						target: { kind: "expression", expr: term(literal("clinic-1")) },
						keepTargetId: true,
					},
				],
			},
		];
	});
	return readHqApp(await inputFor(exportedBody(doc)));
}

it("reads the clinic village when only visits can link to households", async () => {
	const reading = await readGuardianVillage("same");
	if (reading.kind !== "read")
		throw new Error(JSON.stringify(reading.findings));
	expect(reading.defects).toEqual([]);
	const doc = reading.draft.doc;
	const again = readHqApp(await readBackInput(doc, servedExport(doc)));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	expect(again.defects).toEqual([]);
	expect(again.draft.doc.caseTypes).toEqual(doc.caseTypes);
	const graph = new CaseRelationCatalog(doc.caseTypes ?? []);
	expect(graph.edges("member")).toEqual([clinic]);
	expect(graph.edges("visit")).toEqual([guardian]);
	const note = Object.values(doc.fields).find((field) => field.id === "note");
	if (!note || !("relevant" in note))
		throw new Error("Expected the clinic note.");
	expect(again.draft.doc.fields[note.uuid]).toMatchObject({
		relevant: note.relevant,
	});
	expect(note).toMatchObject({
		relevant: {
			kind: "gt",
			left: { kind: "count", via: { value: prop("clinic", "village") } },
		},
	});
});

it("reads the linked case's actual village when a guardian can be a clinic or a household", async () => {
	const reading = await readGuardianVillage("always");
	if (reading.kind !== "read")
		throw new Error(JSON.stringify(reading.findings));
	expect(reading.defects).toEqual([]);
	const doc = reading.draft.doc;
	const graph = new CaseRelationCatalog(doc.caseTypes ?? []);
	expect(graph.edges("member")).toEqual(
		expect.arrayContaining([guardian, clinic]),
	);
	const note = Object.values(doc.fields).find((field) => field.id === "note");
	if (!note || !("relevant" in note))
		throw new Error("Expected the linked case note.");
	expect(note.relevant).toMatchObject({
		kind: "gt",
		left: {
			kind: "count",
			via: {
				kind: "project",
				of: {
					where: [
						{
							right: {
								value: {
									kind: "case-index",
									caseType: "member",
									identifier: "guardian",
								},
							},
						},
					],
				},
				value: { kind: "restored-property", name: "village" },
			},
		},
	});
	const again = readHqApp(await readBackInput(doc, servedExport(doc)));
	if (again.kind !== "read") throw new Error(JSON.stringify(again.findings));
	expect(again.defects).toEqual([]);
	expect(again.draft.doc.fields[note.uuid]).toMatchObject({
		relevant: note.relevant,
	});
});

function hasProperty(
	caseType: string,
	{ identifier, targetType }: CaseRelation,
	property: string,
) {
	const ids: Expression = {
		kind: "project",
		of: {
			kind: "cases",
			source: "casedb",
			where: [eq({ kind: "case-row-type" }, { kind: "case-type", caseType })],
		},
		value: { kind: "case-index", caseType, identifier },
	};
	return gt(
		count({
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				where: [eq(prop(targetType, "case_id"), ids)],
			},
			value: prop(targetType, property),
		}),
		literal(0),
	);
}

type ConversionSite =
	| "group condition"
	| "retype condition"
	| "operation condition"
	| "create condition";

function memberConversion(
	conversion: Expression,
	followup?: FormSpec,
	site: ConversionSite = "group condition",
) {
	const positioned = site === "group condition" || site === "retype condition";
	const doc = visitForm(
		{
			type: "registration",
			connect: "always",
			...(!positioned && { generatedConversion: true }),
		},
		false,
		followup,
	);
	return editDoc(doc, (doc) => {
		if (positioned) {
			const visits = doc.fields[fieldNamed(doc, "visits")];
			if (visits.kind !== "group")
				throw new Error("Expected the visits group.");
			if (site === "group condition") visits.relevant = conversion;
			else delete visits.relevant;
		}
		if (site !== "group condition") {
			const form = testUuid("visit-form");
			const visit = doc.forms[form];
			const [member, convert, connect] = visit.caseOperations ?? [];
			if (
				member?.action !== "own" ||
				!member.name ||
				convert?.action !== "update"
			)
				throw new Error("Expected a registration and conversion.");
			// The case change can read this Hidden Value as a condition only
			// after its calculation binds and supplies a yes or no.
			const flag = testUuid("convert-member");
			addFixtureField(doc, form, {
				kind: "hidden",
				uuid: flag,
				id: "convert_member",
				calculate: conversion,
			});
			const condition = term(formField(flag));
			if (site === "create condition") {
				// In a survey the create can change its own type. The later link
				// still names that same case whether or not the change ran.
				visit.type = "survey";
				visit.caseOperations = [
					{
						uuid: member.uuid,
						id: member.id,
						action: "create",
						caseType: "member",
						target: { kind: "new" },
						name: member.name,
						placement: member.placement,
						retype: "visit",
						retypeCondition: condition,
					},
					connect,
				];
			} else if (site === "retype condition")
				convert.retypeCondition = condition;
			else convert.condition = condition;
		}
		doc.caseTypes
			?.find((type) => type.name === "household")
			?.properties.push({ name: "village", label: proseText("Village") });
	});
}

it("keeps both guardian owners when the worker condition also reads the guardian’s village", async () => {
	// This group is the only place the app reads the worker’s role. The
	// member can keep its guardian when the worker skips the conversion.
	const village = hasProperty("member", guardian, "village");
	const converted = memberConversion(
		and(
			village,
			eq(sessionUserProperty(workerPropertyUuid("role")), literal("chw")),
		),
	);
	const doc = editDoc(converted, (doc) => {
		declareWorkerProperties(doc, ["role"]);
	});
	const reading = readHqApp(await inputFor(exportedBody(doc)));
	if (reading.kind !== "read")
		throw new Error(JSON.stringify(reading.findings));
	expect(reading.defects).toEqual([]);
	const adopted = reading.draft.doc;
	const role = adopted.userPropertyOrder?.[0];
	if (!role) throw new Error("Expected the worker’s role.");
	expect(adopted.userPropertyOrder).toEqual([role]);
	expect(adopted.userProperties).toEqual({
		[role]: { uuid: role, slug: "role", label: "role" },
	});
	expect(adopted.fields[fieldNamed(adopted, "visits")]).toMatchObject({
		kind: "group",
		relevant: and(village, eq(sessionUserProperty(role), literal("chw"))),
	});
	const graph = new CaseRelationCatalog(adopted.caseTypes ?? []);
	expect(graph.edges("member")).toEqual([guardian]);
	expect(graph.edges("visit")).toEqual([guardian]);
});

it.each([
	{ site: "group condition", reads: "another link" },
	{ site: "group condition", reads: "both links" },
	{ site: "retype condition", reads: "both links" },
	{ site: "operation condition", reads: "both links" },
	{ site: "create condition", reads: "both links" },
] as const)(
	"keeps a member’s guardian when the conversion $site depends on $reads",
	async ({ site, reads }) => {
		const companion = {
			...guardian,
			identifier: "companion",
			targetType: "pet",
		};
		const district = hasProperty("visit", companion, "district");
		const village = hasProperty("member", guardian, "village");
		const both = reads === "both links";
		const conversion = both ? and(district, village) : district;
		const followup = testUuid("add-companion");
		const record = testUuid("record-id");
		const converted = memberConversion(
			conversion,
			{
				uuid: followup,
				name: "Add companion",
				type: "followup",
				fields: [
					f({ kind: "text", id: "record_id", uuid: record }),
					// When both links are needed, only the conversion reads village.
					...(both ? [] : [f({ kind: "text", id: "note", relevant: village })]),
				],
			},
			site,
		);
		const doc = editDoc(converted, (doc) => {
			doc.caseTypes?.push({
				name: "pet",
				properties: [{ name: "district", label: proseText("District") }],
			});
			// The ID can name a visit despite the member label. Until that link
			// resolves, the conversion looks unconditional and the reader can lose
			// the link that a member keeps when the group is skipped.
			doc.forms[followup].caseOperations = [
				...(doc.forms[followup].caseOperations ?? []),
				{
					uuid: testUuid("link-companion"),
					id: "link_companion",
					action: "update",
					caseType: "member",
					target: { kind: "expression", expr: term(formField(record)) },
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "link_companion"],
						keepTargetId: true,
						noImplicitUpdate: true,
					},
					links: [
						{
							...companion,
							target: { kind: "expression", expr: term(literal("pet-1")) },
							keepTargetId: true,
						},
					],
				},
			];
		});
		if (site !== "group condition") {
			const verdict = mutationCommitVerdict(
				doc,
				[],
				LOOKUP_CONTEXT_UNAVAILABLE,
			);
			expect(verdict.ok ? [] : verdict.findings).toEqual([]);
		}
		const reading = readHqApp(await inputFor(exportedBody(doc)));
		if (reading.kind !== "read")
			throw new Error(JSON.stringify(reading.findings));
		expect(reading.defects).toEqual([]);
		const adopted = reading.draft.doc;
		const graph = new CaseRelationCatalog(adopted.caseTypes ?? []);
		expect(graph.edges("visit", "companion")).toEqual([companion]);
		expect(graph.edges("member", "guardian")).toEqual([guardian]);
		expect(graph.edges("visit", "guardian")).toEqual([guardian]);
		if (site === "group condition") {
			expect(adopted.fields[fieldNamed(adopted, "visits")]).toMatchObject({
				kind: "group",
				relevant: conversion,
			});
		} else {
			const flag = fieldNamed(adopted, "convert_member");
			expect(adopted.fields[flag]).toMatchObject({
				kind: "hidden",
				calculate: conversion,
			});
			const type = site === "create condition" ? "survey" : "registration";
			const visit = Object.values(adopted.forms).find(
				(form) => form.type === type,
			);
			const operations = visit?.caseOperations ?? [];
			const [convert, connect] = operations.slice(-2);
			expect(adopted.fields[fieldNamed(adopted, "connect")]).toMatchObject({
				kind: "case_change",
				operationUuid: connect.uuid,
			});
			if (site === "create condition") {
				expect(operations).toHaveLength(2);
				expect(convert).toMatchObject({
					action: "create",
					caseType: "member",
					retype: "visit",
					retypeCondition: term(formField(flag)),
				});
				expect(connect).toMatchObject({
					target: { kind: "op", opUuid: convert.uuid },
					placement: { noImplicitUpdate: true },
					links: [guardian],
				});
			} else if (site === "retype condition") {
				expect(
					adopted.fields[fieldNamed(adopted, "visits")],
				).not.toHaveProperty("relevant");
				expect(adopted.fields[fieldNamed(adopted, "convert")]).toMatchObject({
					kind: "case_change",
					operationUuid: convert.uuid,
				});
				expect(convert).toMatchObject({
					action: "update",
					retype: "visit",
					retypeCondition: term(formField(flag)),
				});
			} else {
				expect(convert).toMatchObject({
					action: "update",
					retype: "visit",
					condition: term(formField(flag)),
					placement: {
						kind: "save-to-case",
						path: ["nova_operations", "nova_condition_convert", "convert"],
					},
				});
			}
		}
		if (!both)
			expect(adopted.fields[fieldNamed(adopted, "note")]).toMatchObject({
				relevant: village,
			});
	},
);

it.each([
	{ type: "registration", connect: "same" },
	{ type: "survey", repeated: true, create: "row", connect: "same" },
] as const)(
	"keeps both owners when the conversion reads a wildcard root ($type)",
	async (visit) => {
		// Changing a blank answer to "visit" triggers the connection. The
		// wildcard path can leave the conversion group hidden.
		await checkOwners(visit, [guardian], true);
	},
);

it.each(["independent", "random"] as const)(
	"keeps both owners when the groups can run separately (%s)",
	(connect) => {
		const doc = visitForm({ type: "registration", connect });
		const graph = appCaseRelationCatalog(doc);
		expect(graph.edges("member")).toEqual([guardian]);
		expect(graph.edges("visit")).toEqual([guardian]);
	},
);

it("allows a wildcard target to retain the full ID after the key answer changes", () => {
	const answer = testUuid("key-answer");
	const uuid = testUuid("create-keyed-member");
	const create = {
		uuid,
		id: "member",
		action: "create",
		caseType: "member",
		target: { kind: "new", idFrom: answer },
		name: term(formField(answer)),
	} as const;
	const distinct = (field: ReturnType<typeof formField>) =>
		caseOperationTargetsProvablyDistinct(
			{ kind: "op", opUuid: uuid },
			{ kind: "expression", expr: term(field) },
			new Map([[uuid, create]]),
		);
	expect(distinct(formField(answer))).toBe(true);
	expect(
		distinct({
			...formField(answer),
			spelling: "absolute",
			rootWildcard: true,
		}),
	).toBe(false);
});
