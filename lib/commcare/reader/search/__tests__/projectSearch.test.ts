import { expect, it } from "vitest";
import { expandDoc, expandedFormSources } from "@/lib/commcare/expander";
import { commtrackReasons } from "@/lib/commcare/planPrivileges";
import { requiredProjectSpaceCapabilities } from "@/lib/commcare/projectSpaceCompatibility";
import { targetWireIdentity } from "@/lib/commcare/wireIdentity";
import { plainColumn, projectSearchOf } from "@/lib/domain/modules";
import { patients, uuid } from "../../caseList/__tests__/fixtures";
import { closedCodes, readLists } from "../../caseList/__tests__/listReading";
import { readProjectSearchBindings } from "../../context";

it("reads repeated service parameters as ordered values and publishes them under the selected destination's id", async () => {
	const source = patients([plainColumn(uuid(1), "case_name", "Name")], {
		search: {},
	});
	const rows = [
		{ property: "_xpath_query", defaultValue: "'district'" },
		{ property: "_xpath_query", defaultValue: "'north'" },
		{ property: "include_closed", defaultValue: "''" },
	];
	const read = await readLists(source, {
		edit(app) {
			const config = app.modules[0]?.search_config;
			if (!config) throw new Error("The source has no menu.");
			config.case_search_endpoint_id = 17;
			config.default_properties = rows;
		},
	});
	expect(closedCodes(read)).toEqual([]);
	const doc = read.ctx.doc;
	const module = read.ctx.draft.modules[0];
	if (!doc || !module) throw new Error("The menu did not read.");
	const search = projectSearchOf(doc.modules[module.uuid]);
	if (!search) throw new Error("The menu lost its project search.");
	expect(search.defaults.map((parameter) => parameter.name)).toEqual(
		rows.map((row) => row.property),
	);
	expect(new Set(search.defaults.map((parameter) => parameter.uuid)).size).toBe(
		3,
	);
	expect(readProjectSearchBindings(read.ctx)).toEqual([
		{ searchUuid: search.searchUuid, endpointId: 17 },
	]);
	const emitTo = (id: number) =>
		expandDoc(doc, {
			identity: targetWireIdentity(
				[],
				[],
				[{ searchUuid: search.searchUuid, endpointId: id }],
			),
		}).modules[0]?.search_config;
	expect(emitTo(17)).toMatchObject({
		case_search_endpoint_id: 17,
		default_properties: rows,
	});
	expect(emitTo(91)).toMatchObject({
		case_search_endpoint_id: 91,
		default_properties: rows,
	});
	// Plan inspection reads the exact submitted forms even before a search
	// service has been chosen. Only the emitted menu needs the target ID.
	expect(commtrackReasons(doc, undefined)).toEqual([]);
	const forms = expandedFormSources(doc);
	expect(forms.size).toBeGreaterThan(0);
	for (const endpointId of [17, 91]) {
		const identity = targetWireIdentity(
			[],
			[],
			[{ searchUuid: search.searchUuid, endpointId }],
		);
		const attached = expandDoc(doc, { identity })._attachments;
		for (const [id, xml] of forms) {
			expect(xml).toBe(attached[`${identity.formUniqueId(id)}.xml`]);
		}
	}
	expect(() => expandDoc(doc)).toThrow("Choose a project space");
});

it("keeps opaque parameter names on a project-supplied search", async () => {
	const source = patients([plainColumn(uuid(1), "case_name", "Name")], {
		search: {},
	});
	const names = ["parent/name", "visit/date window"];
	const read = await readLists(source, {
		edit(app) {
			const config = app.modules[0].search_config;
			config.case_search_endpoint_id = 17;
			config.properties = names.map((name) => ({
				doc_type: "CaseSearchProperty",
				name,
				label: { en: name },
			}));
		},
	});
	expect(closedCodes(read)).toEqual([]);
	const doc = read.ctx.doc;
	if (!doc) throw new Error("Expected the project Search to read.");
	const menu = doc.modules[doc.moduleOrder[0]];
	const service = projectSearchOf(menu);
	if (!service) throw new Error("Expected an endpoint-bound Search.");
	expect(menu.caseListConfig?.searchInputs.map(({ name }) => name)).toEqual(
		names,
	);
	expect(
		requiredProjectSpaceCapabilities(doc).map(({ id }) => id),
	).not.toContain("related-case-search");
	const emitted = expandDoc(doc, {
		identity: targetWireIdentity(
			[],
			[],
			[{ searchUuid: service.searchUuid, endpointId: 17 }],
		),
	});
	expect(
		emitted.modules[0].search_config.properties.map(({ name }) => name),
	).toEqual(names);
});

it("keeps an address picker and its recipient on a project-supplied search", async () => {
	const source = patients([plainColumn(uuid(1), "case_name", "Name")], {
		search: {},
	});
	const read = await readLists(source, {
		edit(app) {
			const config = app.modules[0].search_config;
			config.case_search_endpoint_id = 17;
			config.properties = [
				{
					doc_type: "CaseSearchProperty",
					name: "home",
					label: { en: "Address" },
					appearance: "address",
					exclude: true,
				},
				{
					doc_type: "CaseSearchProperty",
					name: "district",
					label: { en: "District" },
					receiver_expression: "home-region",
				},
			];
		},
	});
	expect(closedCodes(read)).toEqual([]);
	const doc = read.ctx.doc;
	const menu = read.ctx.draft.modules[0];
	if (!doc || !menu) throw new Error("Expected an address-assisted search.");
	const inputs = doc.modules[menu.uuid].caseListConfig?.searchInputs;
	expect(inputs).toMatchObject([
		{ kind: "address", name: "home", excludeFromRequest: true },
		{
			kind: "parameter",
			name: "district",
			sendAnswer: true,
			addressReceiver: {
				kind: "address",
				source: inputs?.[0].uuid,
				parts: ["region"],
			},
		},
	]);
	const search = projectSearchOf(doc.modules[menu.uuid]);
	if (!search) throw new Error("Expected the original service binding.");
	const config = expandDoc(doc, {
		identity: targetWireIdentity(
			[],
			[],
			[{ searchUuid: search.searchUuid, endpointId: 17 }],
		),
	}).modules[0].search_config;
	expect(config).toMatchObject({
		case_search_endpoint_id: 17,
		properties: [
			{ name: "home", appearance: "address", exclude: true },
			{ name: "district", receiver_expression: "home-region" },
		],
	});
});
