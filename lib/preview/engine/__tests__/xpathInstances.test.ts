import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { DESTINATIONS_LOOKUP } from "@/lib/__tests__/lookupFixtures";
import { namedParentSearchDoc } from "@/lib/commcare/__tests__/searchEmissionFixture";
import {
	type LocationProperty,
	type OrganizationLevel,
	proseText,
} from "@/lib/domain";
import {
	lookupColumnIdSchema,
	lookupRowIdSchema,
	lookupTableIdSchema,
} from "@/lib/domain/lookupIds";
import { parseLookupRevision } from "@/lib/lookup/schema";
import type { LocationFixtureRow } from "@/lib/organization/footprint";
import {
	androidDevice,
	webAppsDevice,
} from "@/lib/preview/engine/__tests__/fixtures/previewDevices";
import { evaluateAsync } from "../../xpath/asyncEvaluator";
import { evaluateInDeviceZone } from "../../xpath/coreDays";
import { evaluate } from "../../xpath/evaluator";
import type { XPathInstance } from "../../xpath/runtimeValues";
import { XPathDate } from "../../xpath/types";
import type { CaseRow } from "../caseDataBindingTypes";
import { readPreviewScreen } from "../dataRefusal";
import { previewAsMe, previewSessionValues } from "../identity";
import { previewLookupData } from "../lookupEvaluation";
import {
	caseDatabaseXPathInstance,
	commcareSessionXPathInstance,
	INLINE_SEARCH_INPUT_INSTANCE_ID,
	locationsXPathInstance,
	lookupXPathInstances,
	SEARCH_INPUT_INSTANCE_ID,
	searchInputXPathInstance,
	searchScreenXPathInstances,
	secondaryXPathInstances,
	selectedCasesXPathInstance,
} from "../xpathInstances";

function row(overrides: Partial<CaseRow> = {}): CaseRow {
	return {
		case_id: "case-1",
		app_id: "app-1",
		case_type: "patient",
		owner_id: "worker-1",
		status: "open",
		opened_on: new Date("2026-08-01T00:00:00.000Z"),
		modified_on: new Date("2026-08-02T00:00:00.000Z"),
		closed_on: null,
		case_name: "Ada",
		external_id: null,
		parent_case_id: null,
		properties: { district: "north" },
		...overrides,
	};
}

function context(instances: ReadonlyMap<string, XPathInstance>) {
	const mainInstance = instances.values().next().value;
	if (!mainInstance) throw new Error("Fixture requires an XPath instance");
	return {
		contextPath: "/data",
		position: undefined,
		getValue: () => undefined,
		mainInstance,
		resolveXPathInstance: (id: string) => instances.get(id),
	};
}

it("keeps a saved status beside the lifecycle and reads the built-in modification date", () => {
	const saved = row({
		status: "closed",
		saved_case_properties: {
			status: "  Needs review  ",
			last_modified: "Roster updated",
		},
	});
	const instance = caseDatabaseXPathInstance({
		rows: [saved, row({ case_id: "case-2" })],
		indices: [],
	});
	const ctx = context(new Map([["casedb", instance]]));
	const record = "instance('casedb')/casedb/case[@case_id='case-1']";
	// Name, two dates, index, attachment, userid, district and saved
	// status. The saved modification date cannot shadow the built-in.
	expect(evaluate(`count(${record}/*)`, ctx)).toBe(8);
	expect(evaluate(`string(${record}/*[1])`, ctx)).toBe("Ada");
	expect(evaluate(`string(${record}/@status)`, ctx)).toBe("closed");
	expect(evaluate(`string(${record}/status)`, ctx)).toBe("Needs review");
	expect(evaluate(`string(${record}/last_modified)`, ctx)).toBe("2026-08-02");
	expect(
		evaluate(
			"count(instance('casedb')/casedb/case[@case_id='case-2']/status)",
			ctx,
		),
	).toBe(0);
});

it("caches a missing case child only after a direct scalar read in that instance", () => {
	const saved = row();
	const open = () => {
		const instance = caseDatabaseXPathInstance({ rows: [saved], indices: [] });
		return context(new Map([["casedb", instance]]));
	};
	const ctx = open();
	const cases = "instance('casedb')/casedb/case";
	const selected = `${cases}[@case_id='case-1']`;
	const count = `count(${selected}/flag)`;
	const children = `count(${selected}/*)`;
	const enough = `count(${selected}[count(*) > 7])`;
	expect(evaluate(children, ctx)).toBe(7);
	expect(evaluate(enough, ctx)).toBe(0);
	expect(evaluate(`count(${cases}/flag)`, ctx)).toBe(0);
	expect(evaluate(`${selected}/flag`, ctx)).toBe("");
	expect(evaluate(count, ctx)).toBe(0);
	expect(evaluate(`${cases}/flag`, ctx)).toBe("");
	expect(evaluate(count, ctx)).toBe(1);
	expect(evaluate(children, ctx)).toBe(8);
	expect(evaluate(enough, ctx)).toBe(1);
	expect(evaluate(children, open())).toBe(7);
	const patients = `${cases}[@case_type = 'patient']`;
	expect(
		evaluate(
			`count(${patients}[index/parent = 'house']) + count(${patients}/index/parent)`,
			ctx,
		),
	).toBe(0);
	expect(evaluate(count, open())).toBe(0);
	expect(saved.properties).toEqual({ district: "north" });
});

it("reads the left case property before the right branch only for eager operators", () => {
	const instance = caseDatabaseXPathInstance({ rows: [row()], indices: [] });
	const ctx = context(new Map([["casedb", instance]]));
	const cases = "instance('casedb')/casedb/case";
	const branch = (name: string) => `if(count(${name}) = 1, early, late)`;
	expect(evaluate(`count(${cases}[flag = ${branch("flag")}])`, ctx)).toBe(1);
	expect(evaluate(`count(${cases}/early)`, ctx)).toBe(1);
	expect(evaluate(`count(${cases}/late)`, ctx)).toBe(0);
	expect(evaluate(`count(${cases}[score < ${branch("score")}])`, ctx)).toBe(0);
	expect(evaluate(`count(${cases}/late)`, ctx)).toBe(1);
});

it.each([false, true])(
	"expands case predicates in operand and row order (async: %s)",
	async (asyncPath) => {
		const first = row({ properties: { score: "1" } });
		const second = row({ case_id: "case-2", properties: {} });
		const read = (source: string, rows: CaseRow[]) => {
			const instance = caseDatabaseXPathInstance({ rows, indices: [] });
			const ctx = context(new Map([["casedb", instance]]));
			return asyncPath ? evaluateAsync(source, ctx, {}) : evaluate(source, ctx);
		};
		const cases = "instance('casedb')/casedb/case";
		const patients = `${cases}[@case_type = 'patient']`;
		const test = asyncPath
			? "regex('a', 'a') and flag != 'yes'"
			: "flag != 'yes'";
		expect(
			await read(
				`${patients}[${test}]/score > count(${cases}[@status = 'open']/flag)`,
				[first],
			),
		).toBe(true);
		const score = `${patients}[${test}]/score`;
		const late = asyncPath
			? "regex('a', 'a') and late = 'yes'"
			: "late = 'yes'";
		const right = `${patients}[count(${patients}/score) = 1][${late}][1]/amount`;
		expect(
			await read(
				`count(${patients}[score < ${right}]) + count(${patients}/late)`,
				[second],
			),
		).toBe(1);
		expect(
			await read(
				`count(${patients}[if(true(), score, 0) < cond(false(), 0, ${right})]) + count(${patients}/late)`,
				[second],
			),
		).toBe(1);
		expect(
			await read(`if(true(), ${score}, 0) > count(${patients}/flag)`, [first]),
		).toBe(true);
		expect(
			await read(
				`cond(false(), 0, true(), if(false(), 0, ${score}), 0) > if(true(), count(${patients}/flag), 0)`,
				[first],
			),
		).toBe(true);
		expect(
			await read(
				`if(count(${patients}[flag = 'yes']) = 0, ${score}, 0) > count(${patients}/flag)`,
				[first],
			),
		).toBe(false);
		expect(
			await read(`count(${patients}[${test}][count(${patients}/flag) = 2])`, [
				first,
				second,
			]),
		).toBe(1);
		expect(
			await read(
				`${patients}[${test}][count(${patients}/flag) = 2][1]/@case_id`,
				[first, second],
			),
		).toBe("case-2");
	},
);

// StandardCaseReadsRuntimeTest observes the same case tree in Core. A count
// after the expression distinguishes a delayed read from a skipped one.
it.each([false, true])(
	"reads case arguments when the consuming function needs them (async: %s)",
	async (asyncPath) => {
		const patients = "instance('casedb')/casedb/case[@case_type='patient']";
		const count = `count(${patients}/flag)`;
		const predicate = asyncPath ? "sleep(1, flag != 'yes')" : "flag != 'yes'";
		const names = `${patients}[${predicate}]/case_name`;
		const read = async (source: string) => {
			const instance = caseDatabaseXPathInstance({
				rows: [row()],
				indices: [],
			});
			const ctx = context(new Map([["casedb", instance]]));
			const delays: number[] = [];
			const result = asyncPath
				? await evaluateAsync(source, ctx, {
						delay: async (ms) => {
							delays.push(ms);
						},
					})
				: evaluate(source, ctx);
			return [result, evaluate(count, ctx), delays];
		};
		const once = asyncPath ? [1] : [];
		for (const path of [
			names,
			`cond(false(), '', if(true(), ${names}, ''))`,
			`depend(${names}, 'given')`,
			`coalesce('', ${names})`,
		]) {
			expect(await read(`concat(${path}, ${count})`), path).toEqual([
				"Ada0",
				1,
				once,
			]);
		}
		for (const name of ["coalesce", "depend"]) {
			expect(await read(`${name}('given', ${names})`)).toEqual([
				"given",
				0,
				[],
			]);
			expect(await read(`${name}('given', count(${names}))`)).toEqual([
				"given",
				1,
				once,
			]);
		}
		expect(await read(`concat(coalesce(${names}, 'given'), ${count})`)).toEqual(
			["Ada1", 1, once],
		);
		expect(await read(`substr('', ${names})`)).toEqual(["", 0, []]);
		expect(await read(`format-date('', ${names})`)).toEqual(["", 0, []]);
		const afterFlag = `${patients}[${count}=1][${predicate}]/case_name`;
		expect(
			await read(`count(${patients}[concat(flag, ${afterFlag})='Ada'])`),
		).toEqual([1, 1, once]);
		expect(
			await read(`join(${names}, ${patients}[${count}=0]/case_name)`),
		).toEqual(["Ada", 1, once]);
		if (asyncPath)
			expect(await read(`concat(sleep(2, ${names}), ${count})`)).toEqual([
				"Ada0",
				1,
				[2, 1],
			]);
	},
);

it.each([false, true])(
	"projects a matched row before another row can read its missing child (async: %s)",
	async (asyncPath) => {
		const rows = [row(), row({ case_id: "case-2", case_name: "Bea" })];
		const instance = caseDatabaseXPathInstance({ rows, indices: [] });
		const ctx = context(new Map([["casedb", instance]]));
		const patients = "instance('casedb')/casedb/case[@case_type='patient']";
		const first = asyncPath ? "regex(case_name, 'Ada')" : "case_name = 'Ada'";
		const later = `count(${patients}[flag != 'yes']) > 0`;
		const source = `count(${patients}[if(${first}, true(), ${later})]/flag)`;
		expect(
			asyncPath ? await evaluateAsync(source, ctx) : evaluate(source, ctx),
		).toBe(1);
		expect(evaluate(`count(${patients}/flag)`, ctx)).toBe(2);
	},
);

it("reads Android's completed Search results and stops only when the form reaches the missing answers", () => {
	const results = {
		totalMatches: 1,
		rows: [
			{
				case_id: "case-1",
				case_type: "patient",
				case_name: "Ada",
				owner_id: "worker-1",
				opened_on: null,
				modified_on: null,
				external_id: null,
				properties: {},
				indices: [],
			},
		],
	};
	const inputs = new Map([["client_name", "Ada"]]);
	const doc = namedParentSearchDoc();
	const [, parent] = doc.moduleOrder;
	const read = (device: ReturnType<typeof androidDevice>) =>
		context(
			secondaryXPathInstances({
				session: previewSessionValues(null, device),
				lookupData: null,
				caseDatabase: null,
				searchAnswers: inputs,
				searchResults: results,
				menus: doc.modules,
				searches: [
					{
						menu: parent,
						submission: "family",
						answers: [["first_name", ""]],
					},
				],
			}),
		);
	const answer =
		"instance('search-input:results:inline')/input/field[@name='client_name']";
	const returned = "instance('results:inline')/results/case/case_name";
	const android = read(androidDevice());
	expect(
		evaluate(`if(count(${returned}) > 0, ${returned}, ${answer})`, android),
	).toBe("Ada");
	expect(
		readPreviewScreen(() => evaluate(`count(${answer})`, android)),
	).toMatchObject({
		kind: "refused",
		refusal: { reason: { kind: "search-answers-not-loaded" } },
	});
	const web = read(webAppsDevice());
	expect(evaluate(answer, web)).toBe("Ada");
	const earlier =
		"instance('search-input:results:FamilyLookup')/input/field[@name='first_name']";
	expect(evaluate(`count(${earlier})`, web)).toBe(1);
	expect(
		readPreviewScreen(() => evaluate(`count(${earlier})`, android)),
	).toMatchObject({
		kind: "refused",
		refusal: { reason: { kind: "search-answers-not-loaded" } },
	});
});

it("reads the trimmed type of a case restored from HQ", () => {
	const instance = caseDatabaseXPathInstance({
		rows: [row({ case_type: "  east region  " })],
		indices: [],
	});
	expect(
		evaluate(
			"string(instance('casedb')/casedb/case/@case_type)",
			context(new Map([["casedb", instance]])),
		),
	).toBe("east region");
});

it("reads restored case dates and an unsynced device's transaction dates", () => {
	const stamp = new Date("2026-01-02T03:00:00Z");
	const cases = [
		row({ case_id: "restored", opened_on: stamp, modified_on: stamp }),
		row({
			case_id: "local",
			opened_on: stamp,
			modified_on: stamp,
			deviceLocalOpenedOn: true,
			deviceLocalModifiedOn: true,
		}),
		row({
			case_id: "local-update",
			opened_on: stamp,
			modified_on: stamp,
			deviceLocalModifiedOn: true,
		}),
	];
	for (const [caseId, opened, modified] of [
		["restored", "2026-01-02", "2026-01-02"],
		["local", "2026-01-01", "2026-01-01"],
		["local-update", "2026-01-02", "2026-01-01"],
	]) {
		for (const [property, expected] of [
			["date_opened", opened],
			["last_modified", modified],
		]) {
			const observed = evaluateInDeviceZone("America/New_York", () => {
				const instance = caseDatabaseXPathInstance({
					rows: cases,
					indices: [],
				});
				return String(
					evaluate(
						`string(instance('casedb')/casedb/case[@case_id='${caseId}']/${property})`,
						context(new Map([["casedb", instance]])),
					),
				);
			});
			expect(observed).toBe(expected);
		}
	}
});

function regionsLookup(tag = "regions") {
	const tableId = lookupTableIdSchema.parse(
		"11111111-1111-7111-8111-111111111111",
	);
	const valueId = lookupColumnIdSchema.parse(
		"22222222-2222-7222-8222-222222222222",
	);
	const nameId = lookupColumnIdSchema.parse(
		"33333333-3333-7333-8333-333333333333",
	);
	return previewLookupData({
		projectRevision: "1",
		definitions: [
			{
				id: tableId,
				name: "Regions",
				tag,
				definitionRevision: parseLookupRevision("1"),
				columns: [
					{
						id: valueId,
						wireName: "value",
						label: "Value",
						dataType: "text",
					},
					{ id: nameId, wireName: "name", label: "Name", dataType: "text" },
				],
			},
		],
		rowsByTable: new Map([
			[
				tableId,
				[
					{
						id: lookupRowIdSchema.parse("44444444-4444-7444-8444-444444444444"),
						values: { [valueId]: "north", [nameId]: "Northern" },
					},
				],
			],
		]),
	});
}

describe("Preview structural XPath instances", () => {
	it("keeps an empty casedb snapshot as valid empty nodesets", () => {
		const instance = caseDatabaseXPathInstance({ rows: [], indices: [] });
		const ctx = context(new Map([["casedb", instance]]));
		expect(evaluate("count(instance('casedb')/casedb/case)", ctx)).toBe(0);
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_type='patient'])",
				ctx,
			),
		).toBe(0);
		expect(evaluate("sum(instance('casedb')/casedb/case/score)", ctx)).toBe(0);
		expect(
			evaluate("count(instance('casedb')/casedb/case/@category)", ctx),
		).toBe(0);
		expect(evaluate("count(instance('casedb')/casedb/case/@state)", ctx)).toBe(
			0,
		);
	});

	it("reads optional restored attributes across types, falling back only when the modern property is absent", () => {
		const instance = caseDatabaseXPathInstance({
			rows: [
				row({
					case_id: "legacy",
					external_id: "lookup-1",
					properties: { current_status: "active", patient_type: "adult" },
				}),
				row({
					case_id: "modern",
					case_type: "outreach",
					properties: {
						state: "active",
						current_status: "other",
						category: "adult",
						patient_type: "other",
					},
				}),
				row({ case_id: "without" }),
			],
			indices: [],
		});
		const ctx = context(new Map([["casedb", instance]]));
		const cases = "instance('casedb')/casedb/case";
		for (const [name, value] of [
			["state", "active"],
			["category", "adult"],
		]) {
			expect(evaluate(`count(${cases}[@${name} = '${value}'])`, ctx)).toBe(2);
			expect(evaluate(`count(${cases}[${name} = '${value}'])`, ctx)).toBe(1);
			expect(evaluate(`count(${cases}/@${name})`, ctx)).toBe(2);
		}
		expect(evaluate(`count(${cases}[@external_id = 'lookup-1'])`, ctx)).toBe(1);
		expect(evaluate(`count(${cases}/@external_id)`, ctx)).toBe(1);
	});

	it("projects the case's location column as its location_id property where it holds text", () => {
		// CommCare HQ's restore writes the column back as the case's `location_id`
		// element only where it holds text (`V2CaseXMLGenerator.add_custom_properties`).
		const instance = caseDatabaseXPathInstance(
			{
				rows: [
					row({ case_id: "placed", location_id: "district-7" }),
					row({ case_id: "blank", location_id: "" }),
					row({ case_id: "none" }),
				],
				indices: [],
			},
			[],
		);
		const ctx = context(new Map([["casedb", instance]]));
		expect(
			evaluate(
				"instance('casedb')/casedb/case[@case_id='placed']/location_id",
				ctx,
			),
		).toBe("district-7");
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='blank' or @case_id='none']/location_id)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[location_id = 'district-7'])",
				ctx,
			),
		).toBe(1);
	});

	it("counts cleared scalar children locally and omits them from fresh restores", () => {
		const instance = caseDatabaseXPathInstance({
			rows: [
				row({ case_id: "restored", external_id: "", location_id: "" }),
				row({
					case_id: "device",
					external_id: "",
					location_id: "",
					deviceEmptyExternalId: true,
					deviceEmptyLocationId: true,
				}),
			],
			indices: [],
		});
		const ctx = context(new Map([["casedb", instance]]));
		for (const [id, count] of [
			["restored", 0],
			["device", 1],
		] as const) {
			const path = `instance('casedb')/casedb/case[@case_id='${id}']`;
			for (const leaf of ["@external_id", "external_id", "location_id"])
				expect(evaluate(`count(${path}/${leaf})`, ctx)).toBe(count);
		}
	});

	it("projects the device casedb attributes, properties, and parent index", () => {
		const openedAt = new Date(2026, 7, 1, 12);
		const modifiedAt = new Date(2026, 7, 2, 12);
		const instance = caseDatabaseXPathInstance(
			{
				rows: [
					row({ case_id: "household-1", case_type: "household" }),
					row({
						case_id: "patient-1",
						case_type: "  patient  ",
						parent_case_id: "household-1",
						external_id: "ext-1",
						opened_on: openedAt,
						modified_on: modifiedAt,
						properties: {
							district: "north",
							score: 7,
							decimal_zero: 0,
							decimal_retained: "0.0",
							active: true,
						},
					}),
				],
				indices: [
					{
						case_id: "patient-1",
						ancestor_id: "household-1",
						identifier: "parent",
						relationship: "child",
						depth: 1,
						target_case_type: "household",
					},
					{
						case_id: "patient-1",
						ancestor_id: "host-1",
						identifier: "host_case",
						relationship: "extension",
						depth: 1,
						target_case_type: "host",
					},
				],
			},
			[
				{
					name: "patient",
					properties: [
						{
							name: "decimal_zero",
							label: proseText("Decimal zero"),
							data_type: "decimal",
						},
					],
				},
			],
		);
		const ctx = context(new Map([["casedb", instance]]));
		const patientNode = instance
			.root()
			.children("casedb")[0]
			?.children("case")
			.find((node) => node.attributes("case_id")[0]?.value() === "patient-1");
		const opened = patientNode?.children("date_opened")[0]?.value();
		const modified = patientNode?.children("last_modified")[0]?.value();
		expect(opened).toBeInstanceOf(XPathDate);
		expect((opened as XPathDate).timeMilliseconds).toBeNull();
		expect(modified).toBeInstanceOf(XPathDate);
		expect((modified as XPathDate).timeMilliseconds).toBeNull();

		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_type='patient'])",
				ctx,
			),
		).toBe(1);
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/decimal_zero)",
				ctx,
			),
		).toBe("0.0");
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/decimal_retained)",
				ctx,
			),
		).toBe("0.0");
		expect(
			evaluate(
				"instance('casedb')/casedb/case[@case_id='patient-1']/district",
				ctx,
			),
		).toBe("north");
		expect(
			evaluate(
				"instance('casedb')/casedb/case[@case_id='patient-1']/@external_id",
				ctx,
			),
		).toBe("ext-1");
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='household-1']/@external_id)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='patient-1']/@category) + count(instance('casedb')/casedb/case[@case_id='patient-1']/@state)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/@category) = '' and string(instance('casedb')/casedb/case[@case_id='patient-1']/@state) = ''",
				ctx,
			),
		).toBe(true);
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/external_id)",
				ctx,
			),
		).toBe("ext-1");
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='patient-1']/missing_property)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"number(instance('casedb')/casedb/case[@case_id='patient-1']/score) = 7 and instance('casedb')/casedb/case[@case_id='patient-1']/active = true()",
				ctx,
			),
		).toBe(true);
		expect(
			evaluate(
				"index-of(instance('casedb')/casedb/case[@case_id='patient-1']/score, '7')",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"index-of(instance('casedb')/casedb/case[@case_id='patient-1']/active, 'true')",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/date_opened)",
				ctx,
			),
		).toBe("2026-08-01");
		expect(
			evaluate(
				"number(instance('casedb')/casedb/case[@case_id='patient-1']/date_opened) = number(date('2026-08-01'))",
				ctx,
			),
		).toBe(true);
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_id='patient-1']/last_modified)",
				ctx,
			),
		).toBe("2026-08-02");
		expect(
			evaluate(
				"number(instance('casedb')/casedb/case[@case_id='patient-1']/last_modified) = number(date('2026-08-02'))",
				ctx,
			),
		).toBe(true);
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='household-1']/index) + count(instance('casedb')/casedb/case[@case_id='household-1']/attachment)",
				ctx,
			),
		).toBe(2);
		expect(
			evaluate(
				"instance('casedb')/casedb/case[@case_id='patient-1']/index/parent[@case_type='household']",
				ctx,
			),
		).toBe("household-1");
		expect(
			evaluate(
				"instance('casedb')/casedb/case[@case_id='patient-1']/index/host_case[@relationship='extension'][@case_type='host']",
				ctx,
			),
		).toBe("host-1");
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='patient-1']/index/not_yet_written)",
				ctx,
			),
		).toBe(0);
		expect(
			evaluate(
				"count(instance('casedb')/casedb/case[@case_id='patient-1']/index/not_yet_written/@case_type) + count(instance('casedb')/casedb/case[@case_id='patient-1']/index/not_yet_written/@relationship)",
				ctx,
			),
		).toBe(0);
	});

	it("uses retained schema types for case types no longer in the Blueprint", () => {
		const instance = caseDatabaseXPathInstance({
			rows: [
				row({
					case_type: "retired_patient",
					properties: { score: 1e21 },
				}),
			],
			indices: [],
			propertyTypes: { retired_patient: { score: "decimal" } },
		});
		const ctx = context(new Map([["casedb", instance]]));
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_type='retired_patient']/score)",
				ctx,
			),
		).toBe("1.0E21");
	});

	it("uses the stored schema type while Blueprint schema healing is pending", () => {
		const instance = caseDatabaseXPathInstance(
			{
				rows: [row({ properties: { score: 1e21 } })],
				indices: [],
				propertyTypes: { patient: { score: "decimal" } },
			},
			[
				{
					name: "patient",
					properties: [
						{
							name: "score",
							label: proseText("Score"),
							data_type: "text",
						},
					],
				},
			],
		);
		const ctx = context(new Map([["casedb", instance]]));
		expect(
			evaluate(
				"string(instance('casedb')/casedb/case[@case_type='patient']/score)",
				ctx,
			),
		).toBe("1.0E21");
	});

	it("appends present companion counts after an opening value in frame order", () => {
		const session = previewSessionValues(null, webAppsDevice());
		const instance = commcareSessionXPathInstance(
			session,
			{ fingerprintquery: "opening" },
			[0, 3],
		);
		const ctx = context(new Map([["commcaresession", instance]]));
		const value = "instance('commcaresession')/session/data/fingerprintquery";
		expect(evaluate(`count(${value})`, ctx)).toBe(3);
		expect(evaluate(`string(${value}[1])`, ctx)).toBe("opening");
		expect(evaluate(`string(${value}[2])`, ctx)).toBe("0");
		expect(evaluate(`string(${value}[3])`, ctx)).toBe("3");
		expect(evaluate(`string(${value}[4])`, ctx)).toBe("");
		expect(() => evaluate(`string(${value})`, ctx)).toThrow(
			"XPath nodeset has more than one node",
		);
	});

	it("counts absent companion nodes without letting a scalar read use one", () => {
		const id = "commcaresession";
		const instance = commcareSessionXPathInstance(
			previewSessionValues(null, webAppsDevice()),
			{ case_id: "household-1" },
		);
		const ctx = context(new Map([[id, instance]]));
		const value = "instance('commcaresession')/session/data/fingerprintquery";
		expect(evaluate(`count(${value}[1])`, ctx)).toBe(0);
		expect(
			evaluate(
				`if(count(${value}) = 0, 'No result', string(${value}[1]))`,
				ctx,
			),
		).toBe("No result");
		expect(() => evaluate(`string(${value}[1])`, ctx)).toThrow(
			"XPath references a path that does not exist",
		);
	});

	it("projects commcaresession context, user data, and entry data", () => {
		const identity = previewAsMe({
			id: "worker-1",
			name: "Ada Lovelace",
			email: "ada@example.test",
		});
		const instance = commcareSessionXPathInstance(
			previewSessionValues(identity, webAppsDevice()),
			{
				case_id: "patient-1",
			},
		);
		const ctx = context(new Map([["commcaresession", instance]]));

		expect(
			evaluate("instance('commcaresession')/session/context/userid", ctx),
		).toBe("worker-1");
		expect(
			evaluate("instance('commcaresession')/session/data/case_id", ctx),
		).toBe("patient-1");
		/* The device supplies these; a device with no measured window holds no
		 * `window_width`, as Core skips a null. */
		expect(
			evaluate("instance('commcaresession')/session/context/drift", ctx),
		).toBe("0");
		expect(
			evaluate("instance('commcaresession')/session/context/applanguage", ctx),
		).toBe("en");
		expect(
			evaluate("instance('commcaresession')/session/context/deviceid", ctx),
		).toBe("Formplayer");
		const width = "instance('commcaresession')/session/context/window_width";
		expect(evaluate(width, ctx)).toBe("");
		expect(evaluate(`count(${width})`, ctx)).toBe(0);
	});

	it("projects a completed search's answers as the inline search-input instance", () => {
		const instance = searchInputXPathInstance(
			new Map([
				["patient_name", "Zzz"],
				["search_time", "2026-09-04T10:00:00Z"],
			]),
		);
		const ctx = context(new Map([[INLINE_SEARCH_INPUT_INSTANCE_ID, instance]]));

		expect(
			evaluate(
				"instance('search-input:results:inline')/input/field[@name='patient_name']",
				ctx,
			),
		).toBe("Zzz");
		expect(
			evaluate(
				"count(instance('search-input:results:inline')/input/field)",
				ctx,
			),
		).toBe(2);
		expect(
			evaluate(
				"count(instance('search-input:results:inline')/input/field[@name='missing'])",
				ctx,
			),
		).toBe(0);
	});

	it("gives the Search screen its answers under both of Core's ids, the session's datums and the suite fixtures", () => {
		const instances = searchScreenXPathInstances({
			session: previewSessionValues(
				previewAsMe({
					id: "worker-1",
					name: "Ada Lovelace",
					email: "ada@example.test",
				}),
				webAppsDevice(),
			),
			answers: new Map([["patient_name", "Zzz"]]),
			sessionData: { case_id: "household-1" },
			lookupData: regionsLookup("search-input"),
		});
		const ctx = context(instances);

		for (const id of [SEARCH_INPUT_INSTANCE_ID, "search-input"]) {
			expect(
				evaluate(`instance('${id}')/input/field[@name='patient_name']`, ctx),
			).toBe("Zzz");
			// An unanswered prompt holds no node, as `getUserQueryValues(false)`
			// leaves it out.
			expect(
				evaluate(`count(instance('${id}')/input/field[@name='missing'])`, ctx),
			).toBe(0);
		}
		expect(
			evaluate("instance('commcaresession')/session/data/case_id", ctx),
		).toBe("household-1");
		expect(
			evaluate(
				"instance('item-list:search-input')/search-input_list/search-input[value='north']/name",
				ctx,
			),
		).toBe("Northern");
	});

	it("gives positional Search choices the same nodes and order through both aliases", () => {
		const instances = searchScreenXPathInstances({
			session: previewSessionValues(
				previewAsMe({
					id: "worker-1",
					name: "Amara",
					email: "amara@example.test",
				}),
				webAppsDevice(),
			),
			answers: new Map([
				["b", "district-two"],
				["a", "district-one"],
			]),
		});
		expect(instances.get("search-input")).toBe(
			instances.get(SEARCH_INPUT_INSTANCE_ID),
		);
		const ctx = context(instances);
		expect(evaluate("instance('search-input')/input/field[1]/@name", ctx)).toBe(
			"a",
		);
		expect(
			evaluate(
				"count(instance('search-input')/input/field[count(instance('search-input:results')/input/field) = 1])",
				ctx,
			),
		).toBe(2);
	});

	it("projects lookup fixtures under their XForm-local table tag", () => {
		const data = regionsLookup();
		const instances = lookupXPathInstances(data);

		expect(
			evaluate(
				"instance('regions')/regions_list/regions[value='north']/name",
				context(instances),
			),
		).toBe("Northern");
	});

	it("keeps catalog order and both fixture aliases when selecting lookup instances", () => {
		const regions = regionsLookup();
		const data = previewLookupData({
			projectRevision: "1",
			definitions: [...regions.definitions, DESTINATIONS_LOOKUP.definition],
			rowsByTable: new Map(regions.rowsByTable).set(
				DESTINATIONS_LOOKUP.tableId,
				[],
			),
		});
		const requiredInstances = new Set([
			"item-list:destinations",
			"item-list:regions",
			"regions",
			"missing",
		]);
		const selected = lookupXPathInstances(data, {
			requiredInstances,
			includeFixtureAliases: true,
		});
		expect([...selected.keys()]).toEqual([
			"regions",
			"item-list:regions",
			"item-list:destinations",
		]);
		expect([
			...lookupXPathInstances(data, { requiredInstances }).keys(),
		]).toEqual(["regions"]);
		expect([...lookupXPathInstances(data).keys()]).toEqual([
			"regions",
			"destinations",
		]);
	});

	it("counts no rows in an empty lookup table", () => {
		const tableId = lookupTableIdSchema.parse(
			"11111111-1111-7111-8111-111111111111",
		);
		const valueId = lookupColumnIdSchema.parse(
			"22222222-2222-7222-8222-222222222222",
		);
		const data = previewLookupData({
			projectRevision: "1",
			definitions: [
				{
					id: tableId,
					name: "Regions",
					tag: "regions",
					definitionRevision: parseLookupRevision("1"),
					columns: [
						{
							id: valueId,
							wireName: "value",
							label: "Value",
							dataType: "text",
						},
					],
				},
			],
			rowsByTable: new Map([[tableId, []]]),
		});
		const instances = lookupXPathInstances(data);
		const ctx = context(instances);

		expect(
			evaluate("count(instance('regions')/regions_list/regions)", ctx),
		).toBe(0);
		expect(
			evaluate(
				"count(instance('regions')/regions_list/regions[value='north'])",
				ctx,
			),
		).toBe(0);
	});
});

/** Element names of a node's children, in document order. */
function childNames(instance: XPathInstance, ...path: string[]): string[] {
	let nodes = instance.root().children();
	for (const name of path) {
		const next = nodes.find((node) => node.name === name);
		if (next === undefined) throw new Error(`No ${name} in the instance.`);
		nodes = next.children();
	}
	return nodes.map((node) => node.name);
}

describe("the selected-entities instance of a several-case datum", () => {
	// Core: `VirtualInstances.buildSelectedValuesInstance` builds
	// `<results><value>id</value>…</results>` in selection order, under the
	// datum's id, which the form declares as the instance id.
	const instance = selectedCasesXPathInstance("selected_cases", [
		"case-b",
		"case-a",
		"case-c",
	]);
	const ctx = context(new Map([["selected_cases", instance]]));

	it("holds one value per chosen case, in the order the worker chose them", () => {
		expect(childNames(instance, "results")).toEqual([
			"value",
			"value",
			"value",
		]);
		expect(
			evaluate("join(' ', instance('selected_cases')/results/value)", ctx),
		).toBe("case-b case-a case-c");
		expect(
			evaluate("count(instance('selected_cases')/results/value)", ctx),
		).toBe(3);
		// HQ's own membership read of the selection (`entries.py`).
		expect(
			evaluate(
				"selected(join(' ', instance('selected_cases')/results/value), 'case-a')",
				ctx,
			),
		).toBe(true);
	});

	it("counts no values in an empty selection, not a missing instance", () => {
		const empty = selectedCasesXPathInstance("selected_cases", []);
		expect(
			evaluate(
				"count(instance('selected_cases')/results/value)",
				context(new Map([["selected_cases", empty]])),
			),
		).toBe(0);
	});

	it("serves each selection of an entry under its own datum id", () => {
		const instances = secondaryXPathInstances({
			session: previewSessionValues(null, webAppsDevice()),
			lookupData: null,
			caseDatabase: null,
			selectedCases: { selected_cases: ["p-1", "p-2"] },
		});
		expect(
			evaluate(
				"count(instance('selected_cases')/results/value)",
				context(instances),
			),
		).toBe(2);
	});
});

describe("the flat locations fixture", () => {
	const level = (
		code: string,
		name: string,
		parent?: OrganizationLevel,
	): OrganizationLevel => ({
		uuid: testUuid(`fixture-level-${code}`),
		code,
		name,
		...(parent === undefined ? {} : { parentLevelUuid: parent.uuid }),
		caseFlow: { workers: "none", ownsCases: true },
		addressBook: { reach: "own-branch" },
	});
	const state = level("state", "State");
	const district = level("district", "District", state);
	const clinic = level("clinic", "Health clinic", district);
	const beds: LocationProperty = {
		uuid: testUuid("fixture-property-beds"),
		slug: "beds",
		label: "Beds",
	};
	const ward: LocationProperty = {
		uuid: testUuid("fixture-property-ward"),
		slug: "ward",
		label: "Ward",
	};
	const organization = {
		organizationLevels: Object.fromEntries(
			[state, district, clinic].map((entry) => [entry.uuid, entry]),
		),
		organizationLevelOrder: [state.uuid, district.uuid, clinic.uuid],
		locationProperties: { [beds.uuid]: beds, [ward.uuid]: ward },
		locationPropertyOrder: [beds.uuid, ward.uuid],
	};
	const place = (
		overrides: Partial<LocationFixtureRow> &
			Pick<LocationFixtureRow, "id" | "siteCode" | "levelUuid">,
	): LocationFixtureRow => ({
		name: overrides.id,
		externalId: null,
		latitude: null,
		longitude: null,
		values: {},
		lineage: {},
		...overrides,
	});
	const rows = [
		place({
			id: "loc-zed",
			siteCode: "zed",
			name: "Zed clinic",
			levelUuid: clinic.uuid,
			latitude: "12.5",
			longitude: "-3.25",
			values: { [beds.uuid]: "12" },
			lineage: { [district.uuid]: "loc-east", [state.uuid]: "loc-top" },
		}),
		place({
			id: "loc-east",
			siteCode: "east",
			name: "East",
			levelUuid: district.uuid,
			externalId: "E-1",
			lineage: { [state.uuid]: "loc-top" },
		}),
		place({
			id: "loc-alpha",
			siteCode: "alpha",
			name: "Alpha clinic",
			levelUuid: clinic.uuid,
			lineage: { [district.uuid]: "loc-east", [state.uuid]: "loc-top" },
		}),
	];
	const instance = locationsXPathInstance(rows, organization);
	const ctx = context(new Map([["locations", instance]]));

	// HQ: `locations/fixtures.py::FlatLocationSerializer._get_fixture_node`.
	it("orders places by site code, as HQ's fixture does", () => {
		expect(
			evaluate(
				"join(' ', instance('locations')/locations/location/site_code)",
				ctx,
			),
		).toBe("alpha east zed");
	});

	it("writes the place's level code and id, and an id attribute for every level", () => {
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-zed']/@type",
				ctx,
			),
		).toBe("clinic");
		const zed = "instance('locations')/locations/location[@id = 'loc-zed']";
		expect(evaluate(`${zed}/@clinic_id`, ctx)).toBe("loc-zed");
		expect(evaluate(`${zed}/@district_id`, ctx)).toBe("loc-east");
		expect(evaluate(`${zed}/@state_id`, ctx)).toBe("loc-top");
		// A level below the place is present and empty.
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-east']/@clinic_id",
				ctx,
			),
		).toBe("");
		expect(
			evaluate(
				"count(instance('locations')/locations/location[@id = 'loc-east']/@clinic_id)",
				ctx,
			),
		).toBe(1);
	});

	it("writes HQ's fixed children in HQ's order, location_type holding the level's name", () => {
		expect(childNames(instance, "locations", "location")).toEqual([
			"name",
			"site_code",
			"external_id",
			"latitude",
			"longitude",
			"location_type",
			"supply_point_id",
			"location_data",
		]);
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-zed']/location_type",
				ctx,
			),
		).toBe("Health clinic");
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-east']/external_id",
				ctx,
			),
		).toBe("E-1");
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-alpha']/external_id",
				ctx,
			),
		).toBe("");
	});

	it("prints coordinates as HQ's ten-place decimals, blank where unset", () => {
		const zed = "instance('locations')/locations/location[@id = 'loc-zed']";
		expect(evaluate(`${zed}/latitude`, ctx)).toBe("12.5000000000");
		expect(evaluate(`${zed}/longitude`, ctx)).toBe("-3.2500000000");
		expect(
			evaluate(
				"instance('locations')/locations/location[@id = 'loc-east']/latitude",
				ctx,
			),
		).toBe("");
	});

	it("gives every place one child per place-information field, empty where unset", () => {
		const zed = "instance('locations')/locations/location[@id = 'loc-zed']";
		expect(evaluate(`${zed}/location_data/beds`, ctx)).toBe("12");
		expect(evaluate(`${zed}/location_data/ward`, ctx)).toBe("");
		expect(evaluate(`count(${zed}/location_data/ward)`, ctx)).toBe(1);
	});

	it("reads a level's places by their level code", () => {
		expect(
			evaluate(
				"count(instance('locations')/locations/location[@type = 'clinic'])",
				ctx,
			),
		).toBe(2);
	});

	it("is an empty fixture for a worker assigned nowhere", () => {
		const empty = context(
			new Map([["locations", locationsXPathInstance([], organization)]]),
		);
		expect(
			evaluate("count(instance('locations')/locations/location)", empty),
		).toBe(0);
		// The device reads the flat copy of an empty fixture, which has no
		// `location` step, and refuses the read (emptyInstanceParity.test.ts).
		expect(() =>
			evaluate(
				"instance('locations')/locations/location[@type = 'clinic']/name",
				empty,
			),
		).toThrow("does not exist in the instance");
	});

	it("rides the device snapshot into the engine's instances", () => {
		const instances = secondaryXPathInstances({
			session: previewSessionValues(null, webAppsDevice()),
			lookupData: null,
			caseDatabase: { rows: [], indices: [], locations: rows },
			organization,
		});
		expect(
			evaluate(
				"count(instance('locations')/locations/location)",
				context(instances),
			),
		).toBe(3);
	});
});
