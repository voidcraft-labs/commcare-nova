import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
	CaseListWorkspaceCanvas,
	CaseListWorkspaceControllerBridge,
} from "@/components/builder/case-list-config/CaseListConfigWorkspace";
import {
	CaseListWorkspaceProvider,
	useCaseListInspector,
} from "@/components/builder/case-list-config/CaseListWorkspaceProvider";
import { EditGuardProvider } from "@/components/builder/contexts/EditGuardContext";
import { Button } from "@/components/shadcn/button";
import { buildDoc, caseListConfig, editDoc } from "@/lib/__tests__/docHelpers";
import { evaluateCommit } from "@/lib/commcare/validator/gate";
import { columnSnapshotMutations } from "@/lib/doc/caseListColumnMutations";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { useBlueprintMutations } from "@/lib/doc/hooks/useBlueprintMutations";
import { useModule } from "@/lib/doc/hooks/useEntity";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { BlueprintDocProvider } from "@/lib/doc/provider";
import {
	advancedSearchInputDef,
	blueprintDocSchema,
	type CaseType,
	linkColumn,
	NEW_APP_SETTINGS,
	plainColumn,
	simpleSearchInputDef,
	tileCell,
	uuidSchema,
} from "@/lib/domain";
import {
	ancestorPath,
	and,
	count,
	dateLiteral,
	type Expression,
	eq,
	gt,
	ifExpr,
	input,
	literal,
	lt,
	prop,
	relationStep,
	sessionContext,
	term,
	today,
	whenInput,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { invalidateCaseData } from "@/lib/preview/hooks/caseDataInvalidation";
import { pushBuilderHistory } from "@/lib/routing/useClientPath";
import {
	BuilderSessionProvider,
	useBuilderSession,
} from "@/lib/session/provider";

const scenario =
	new URLSearchParams(location.search).get("scenario") ?? "results";
const appId = "native-workspace";
const nameId = uuidSchema.parse("00000000-0000-7000-8000-000000006001"),
	dobId = uuidSchema.parse("00000000-0000-7000-8000-000000006002"),
	searchId = uuidSchema.parse("00000000-0000-7000-8000-000000006003");
const siblingId = uuidSchema.parse("00000000-0000-7000-8000-000000006004");
const registerFormId = uuidSchema.parse("00000000-0000-7000-8000-000000006005");
const viewer = scenario.endsWith("-viewer");
const caseTypes: CaseType[] = [
	{
		name: "patient",
		properties: [
			{ name: "case_name", label: proseText("Client name"), data_type: "text" },
			{ name: "dob", label: proseText("Birth date"), data_type: "date" },
			{ name: "region", label: proseText("Region"), data_type: "text" },
			{ name: "stage", label: proseText("Status"), data_type: "text" },
			{ name: "photo_url", label: proseText("Photo"), data_type: "text" },
		],
	},
];
if (scenario === "map") {
	caseTypes[0].properties.push(
		{
			name: "home_point",
			label: proseText("Home location"),
			data_type: "geopoint",
		},
		{
			name: "service_area",
			label: proseText("Assigned area"),
			data_type: "text",
		},
		{
			name: "priority_color",
			label: proseText("Visit color"),
			data_type: "text",
		},
	);
}
const sharedChoice =
	scenario === "shared-choice" || scenario === "search-shared-choice";
// Clients belong to households, whose address a column can show.
if (
	scenario === "related" ||
	sharedChoice ||
	scenario === "search-direct-parent" ||
	scenario === "search-linked-choice"
) {
	caseTypes[0] = { ...caseTypes[0], parent_type: "household" } as CaseType;
	caseTypes.push({
		name: "household",
		properties: [
			{
				name: "case_name",
				label: proseText("Household name"),
				data_type: "text",
			},
			{ name: "address", label: proseText("Address"), data_type: "text" },
		],
	});
}
if (scenario === "search-nested-parent-date") {
	caseTypes[0] = { ...caseTypes[0], parent_type: "household" };
	caseTypes.push(
		{
			name: "household",
			parent_type: "district",
			properties: [{ name: "case_name", label: proseText("Household name") }],
		},
		{
			name: "district",
			properties: [
				{ name: "case_name", label: proseText("District name") },
				{
					name: "visit_date",
					label: proseText("Visit date"),
					data_type: "date",
				},
			],
		},
	);
}
const config = caseListConfig([{ field: "case_name", header: "Name" }]);
config.columns = [
	scenario === "map"
		? plainColumn(nameId, "priority_color", "Visit color")
		: plainColumn(nameId, "case_name", "Client name"),
	plainColumn(dobId, "dob", "Birth date"),
];
config.listColumnOrder = [nameId, dobId];
config.detailColumnOrder = [dobId, nameId];
if (scenario === "lookup-sum") {
	config.deviceLookup = {
		action: "org.nova.proof.CASE_LOOKUP",
		label: "Find a client",
		extras: [
			{
				name: "visit_limit",
				expression: {
					kind: "arith",
					op: "+",
					left: { kind: "term", term: { kind: "literal", value: 1 } },
					right: { kind: "term", term: { kind: "literal", value: 2 } },
				},
			},
		],
		responses: ["first"],
	};
}
if (scenario === "photo-link") {
	caseTypes[0].properties.push({
		name: "aΩprobe",
		label: proseText("Updated photo"),
		data_type: "text",
	});
	config.columns[1] = linkColumn(
		dobId,
		"photo_url",
		"Client photo",
		"View photo",
	);
}
if (
	scenario === "choice-labels-and-values" ||
	scenario === "search-linked-choice"
) {
	for (const type of caseTypes) {
		type.properties.push({
			name: "village",
			label: proseText("Village"),
			data_type: "single_select",
			options: [{ value: "south", label: proseText("Southern district") }],
		});
	}
	config.columns = [
		plainColumn(nameId, "village", "Village"),
		plainColumn(dobId, "village", "Village code"),
	];
}
if (sharedChoice) {
	// On Patient Results, parent is Household. On Visits, parent is Patient.
	for (const type of caseTypes) {
		type.properties.push(
			{
				name: "district",
				label: proseText("District"),
				data_type: "single_select",
				options: [{ value: "north", label: proseText("North") }],
			},
			type.name === "household"
				? {
						name: "village",
						label: proseText("Village"),
						data_type: "single_select",
						options: [{ value: "oak", label: proseText("Oak Valley") }],
					}
				: { name: "village", label: proseText("Village"), data_type: "text" },
			{ name: "site_code", label: proseText("Site code"), data_type: "text" },
		);
	}
	caseTypes.push({ name: "visit", parent_type: "patient", properties: [] });
	config.columns[1] = plainColumn(dobId, "district", "District", {
		via: [{ identifier: "parent" }],
		showChoice: "saved-value",
	});
	config.detailColumnOrder = [nameId, dobId];
	config.detailTabs = [
		{
			uuid: uuidSchema.parse("00000000-0000-7000-8000-000000006006"),
			title: "Summary",
			startColumnUuid: nameId,
		},
		{
			uuid: uuidSchema.parse("00000000-0000-7000-8000-000000006007"),
			title: "Visits",
			startColumnUuid: dobId,
			rowSource: {
				kind: "records",
				rows: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							{ kind: "case-row-type" },
							{ kind: "case-type", caseType: "visit" },
						),
					],
				},
			},
		},
	];
}
if (scenario.startsWith("search"))
	config.searchInputs = [
		simpleSearchInputDef(searchId, "name", "Name", "text", "case_name"),
	];
if (scenario === "search-read-only-name") {
	caseTypes[0].properties.push({
		name: "_number",
		label: proseText("Number"),
		data_type: "text",
	});
	config.searchInputs = [
		advancedSearchInputDef(
			searchId,
			"number",
			"Number",
			"text",
			whenInput(
				input(searchId),
				eq(prop("patient", "_number"), input(searchId)),
			),
		),
	];
}
if (scenario === "search-direct-parent")
	config.searchInputs = [
		simpleSearchInputDef(
			searchId,
			"parent_address",
			"Parent address",
			"text",
			"address",
			{ matching: "project-space", via: ancestorPath(relationStep("parent")) },
		),
	];
if (scenario === "search-nested-parent-date")
	config.searchInputs = [
		simpleSearchInputDef(
			searchId,
			"district_date",
			"District date",
			"date",
			"visit_date",
			{
				matching: "project-space",
				via: ancestorPath(relationStep("parent"), relationStep("parent")),
			},
		),
	];
if (
	scenario === "search-required-restored-cases" ||
	scenario === "search-required-filtered-cases"
) {
	const filtered = scenario === "search-required-filtered-cases";
	const where: Expression[] = [
		eq({ kind: "case-row-type" }, { kind: "case-type", caseType: "patient" }),
	];
	if (filtered)
		where.push(
			and(
				count(term(input(siblingId))),
				eq(prop("patient", "region"), literal("North")),
			),
		);
	caseTypes.push({
		name: "household",
		properties: [{ name: "case_name", label: proseText("Household name") }],
	});
	config.searchInputs = [
		...(filtered
			? [simpleSearchInputDef(siblingId, "name", "Name", "text", "case_name")]
			: []),
		simpleSearchInputDef(searchId, "region", "Region", "text", "region", {
			required: {
				when: gt(
					count({ kind: "cases", source: "casedb", where }),
					literal(filtered ? 1 : 0),
				),
				message: "Give a region",
			},
		}),
	];
}
if (
	scenario === "search-required-property" ||
	scenario === "search-checked-property"
) {
	const required = scenario === "search-required-property";
	const position = count(term(input(siblingId)));
	const names = count({
		kind: "filtered-nodes",
		of: {
			kind: "project",
			of: {
				kind: "cases",
				source: "casedb",
				first: true,
				where: [
					eq(
						{ kind: "case-row-type" },
						{ kind: "case-type", caseType: "patient" },
					),
				],
			},
			value: prop("patient", "case_name"),
		},
		// HQ interpolates relative steps in a requirement. A validation
		// can also test the property itself and the case that owns it.
		where: required
			? [position]
			: [
					eq({ kind: "choice-row-node" }, literal("Amina")),
					eq(
						{ kind: "restored-property", name: "region", parentRow: true },
						literal("North"),
					),
					position,
				],
	});
	config.searchInputs = [
		simpleSearchInputDef(siblingId, "name", "Name", "text", "case_name"),
		simpleSearchInputDef(
			uuidSchema.parse("00000000-0000-7000-8000-000000006008"),
			"stage",
			"Status",
			"text",
			"stage",
		),
		simpleSearchInputDef(
			searchId,
			"region",
			"Region",
			"text",
			"region",
			required
				? {
						required: { when: gt(names, literal(0)), message: "Give a region" },
					}
				: {
						validation: {
							rule: gt(names, literal(0)),
							message: "Check the region",
						},
					},
		),
	];
}
if (scenario === "search-date")
	config.searchInputs = [
		simpleSearchInputDef(searchId, "dob", "Birth date", "date", "dob", {
			default: today(),
		}),
	];
if (scenario === "search-calendar-calculation")
	config.searchInputs = [
		simpleSearchInputDef(searchId, "dob", "Birth dates", "date-range", "dob", {
			default: term(literal("2024-03-01 to 2024-03-31")),
		}),
	];
if (scenario === "search-text")
	config.searchInputs = [
		simpleSearchInputDef(searchId, "name", "Name", "text", "case_name", {
			mode: { kind: "exact" },
			default: term(literal("Maya")),
		}),
	];
if (scenario === "search-ordered-default")
	config.searchInputs = [
		simpleSearchInputDef(searchId, "region", "Region", "text", "region", {
			default: ifExpr(
				eq(sessionContext("username"), literal("20")),
				term(literal("north")),
				term(literal("south")),
			),
		}),
	];
if (scenario === "search-clone")
	config.searchInputs = [
		advancedSearchInputDef(
			searchId,
			"name",
			"Name",
			"text",
			and(
				lt(prop("patient", "dob"), dateLiteral("2026-01-01")),
				eq(prop("patient", "region"), literal("North")),
			),
		),
	];
if (
	scenario === "search-address-removal" ||
	scenario === "search-address-unmatched-topic"
) {
	const otherAddressId = uuidSchema.parse(
		"00000000-0000-7000-8000-000000006006",
	);
	config.searchInputs = [
		{
			kind: "address",
			type: "address",
			uuid: searchId,
			name: "address",
			label: "Find an address",
			excludeFromRequest: true,
		},
		{
			kind: "address",
			type: "address",
			uuid: otherAddressId,
			name: "backup_address",
			label: "Alternative address",
			excludeFromRequest: true,
		},
		{
			...simpleSearchInputDef(siblingId, "region", "Region", "text", "region"),
			addressReceiver:
				scenario === "search-address-unmatched-topic"
					? { kind: "unsubscribed-topic", topic: "address||city" }
					: { kind: "address", source: searchId, parts: ["city"] },
		},
		{
			...simpleSearchInputDef(
				uuidSchema.parse("00000000-0000-7000-8000-000000006007"),
				"name",
				"Client name",
				"text",
				"case_name",
			),
			addressReceiver: { kind: "address", source: searchId, parts: ["city"] },
		},
	];
}
if (scenario === "search-dependencies") {
	const dependency = whenInput(
		input(searchId),
		eq(prop("patient", "case_name"), input(searchId)),
	);
	config.filter = dependency;
	config.searchInputs?.push(
		advancedSearchInputDef(siblingId, "region", "Region", "text", dependency),
	);
}
if (scenario === "selection" || scenario === "selection-viewer") {
	config.tile = { persistOnForms: true };
	config.columns = config.columns.map((c, i) => ({
		...c,
		tile: tileCell(0, i, 12, 1),
	}));
}
if (scenario === "selection-viewer") {
	config.selection = { kind: "multiple", maximum: 8 };
	config.tile = {};
}
// A tile list holding Birth date off the list: the case's Details alone
// shows it, as a reading of a detail-only column brings it in.
if (scenario === "tile-off-list") {
	config.tile = {};
	config.columns = [
		plainColumn(nameId, "case_name", "Client name", {
			tile: tileCell(0, 0, 12, 1),
		}),
		plainColumn(dobId, "dob", "Birth date", {
			visibleInList: false,
			notOnList: true,
		}),
	];
}
if (scenario === "case-position")
	config.filter = and(
		term(literal(2)),
		eq(prop("patient", "region"), literal("North")),
	);
if (scenario.startsWith("filter"))
	config.filter = eq(prop("patient", "region"), literal("North"));
const built = buildDoc({
	appName: "Native case workspace",
	// The selection and results scenarios turn on Several cases, and the
	// search scenario's chooser adds a single-date Search field (Birth date);
	// both run in Web Apps alone.
	...(scenario === "selection" ||
	scenario === "results" ||
	scenario === "search" ||
	scenario === "search-nested-parent-date"
		? { appSettings: { ...NEW_APP_SETTINGS, runsOnlyOn: "web-apps" } }
		: {}),
	caseTypes,
	modules: [
		{
			name: "Clients",
			caseType: "patient",
			caseListConfig: config,
			...(scenario.startsWith("search") || scenario.startsWith("filter")
				? {
						caseSearchConfig:
							scenario === "search-remove" || scenario === "filter-owner"
								? {
										...(scenario === "search-remove"
											? { searchScreenTitle: "Find a client" }
											: {}),
										searchButtonDisplayCondition: eq(
											sessionContext("username"),
											literal("ada"),
										),
										excludedOwnerIds: term(sessionContext("userid")),
									}
								: {},
					}
				: {}),
			forms: [
				{
					name: "Visit",
					type: "followup",
					fields: [
						{
							kind: "text",
							id: "stage",
							label: proseText("Status"),
							default_value: term(literal("pending")),
							caseWrite: { caseType: "patient", property: "stage" },
						},
						{
							kind: "image",
							id: "photo",
							label: proseText("Photo"),
							caseWrite: {
								caseType: "patient",
								property: "photo_url",
							},
						},
					],
				},
			],
		},
		// A menu holding the registration a list action offers on Clients.
		{
			name: "Registration",
			caseType: "patient",
			caseListConfig: caseListConfig([{ field: "case_name", header: "Name" }]),
			forms: [
				{
					uuid: registerFormId,
					name: "Register client",
					type: "registration",
					fields: [
						{
							kind: "text",
							id: "client_name",
							label: proseText("Client name"),
							caseWrite: { caseType: "patient", property: "case_name" },
						},
					],
				},
			],
		},
	],
});
const source = editDoc(built, (source) => {
	// Clients' list offers Registration's form, with a condition a viewer reads.
	if (scenario.startsWith("list-action"))
		source.modules[source.moduleOrder[0]].caseListRegistrationForm = {
			kind: "always",
			formUuid: registerFormId,
			afterSubmit: "case-list",
			...(scenario === "list-action-viewer" && {
				showWhen: {
					kind: "condition" as const,
					// The list reads the worker's records, so its button may count them.
					condition: gt(
						{
							kind: "count",
							via: { kind: "cases", source: "casedb", where: [] },
						},
						literal(0),
					),
				},
			}),
		};
});
const gate = evaluateCommit({
	nextDoc: source,
	lookupContext: LOOKUP_CONTEXT_UNAVAILABLE,
});
if (!gate.ok) throw new Error(JSON.stringify(gate));
const persisted = toPersistableDoc(source);
blueprintDocSchema.parse(persisted);
const moduleUuid = source.moduleOrder[0];
pushBuilderHistory(
	`/build/${appId}/${moduleUuid}/${scenario.startsWith("search") ? "search" : "results"}`,
	true,
);

function Surface() {
	const module = useModule(moduleUuid);
	const inspector = useCaseListInspector();
	const mutations = useBlueprintMutations();
	const beginAccessRefresh = useBuilderSession((s) => s.beginAccessRefresh);
	const applyAccessSnapshot = useBuilderSession((s) => s.applyAccessSnapshot);
	useEffect(() => {
		const peer = () => {
			const field = Object.values(source.fields).find((f) => f.id === "stage");
			if (!field) throw new Error("Missing peer field");
			const outcome = mutations.updateField(field.uuid, "text", {
				label: proseText("Peer status"),
			});
			if (!outcome.ok) throw new Error("Peer field refused");
		};
		window.addEventListener("native-peer-selection", peer);
		return () => window.removeEventListener("native-peer-selection", peer);
	}, [mutations]);
	if (!module?.caseListConfig) throw new Error("Missing workspace module");
	return (
		<>
			<div
				style={{
					display: "grid",
					gridTemplateColumns: "minmax(0, 1fr) 340px",
					gap: 20,
					height: 620,
					minWidth: 0,
				}}
			>
				<section
					aria-label="Case workspace"
					style={{ minWidth: 0, minHeight: 0 }}
				>
					<CaseListWorkspaceCanvas />
				</section>
				<aside
					aria-label="Workspace properties"
					data-case-workspace-inspector
					style={{ overflowY: "auto", minWidth: 0 }}
				>
					{inspector?.inspector ? (
						<>
							<h2 data-builder-secondary-header="inspector">
								{inspector.inspector.title}
							</h2>
							<Button onClick={inspector.onClose}>Close properties</Button>
							{inspector.inspector.body}
						</>
					) : null}
				</aside>
			</div>
			<Button
				onMouseDown={(e) => e.preventDefault()}
				onClick={() => {
					const current = module.caseListConfig?.columns[0];
					if (!current) return;
					const result = mutations.commitMany(
						columnSnapshotMutations(moduleUuid, current, {
							...current,
							header: "Peer label",
						}),
					);
					if (!result.ok) throw new Error("Peer label failed");
				}}
			>
				Peer changes label
			</Button>
			<Button
				onMouseDown={(e) => e.preventDefault()}
				onClick={() => {
					const result = mutations.commitMany([
						{
							kind: "setCaseListMeta",
							uuid: moduleUuid,
							patch: { selection: { kind: "multiple", maximum: 18 } },
						},
					]);
					if (!result.ok) throw new Error("Peer limit failed");
				}}
			>
				Peer changes limit
			</Button>

			<Button onClick={() => invalidateCaseData(appId, "patient")}>
				Case data changed
			</Button>
			<Button onClick={() => invalidateCaseData(appId, "household")}>
				Other case data changed
			</Button>
			<Button onClick={() => beginAccessRefresh()}>Refresh access</Button>
			<Button
				onClick={() =>
					applyAccessSnapshot({
						projectId: "native-project",
						role: "owner",
						canEdit: true,
					})
				}
			>
				Access confirmed
			</Button>
			<Button
				onClick={() => {
					const result = mutations.commitMany([
						{
							kind: "setCaseListMeta",
							uuid: moduleUuid,
							patch: {
								filter: eq(prop("patient", "region"), literal("South")),
							},
						},
					]);
					if (!result.ok) throw new Error("Peer filter failed");
				}}
			>
				Peer changes filter
			</Button>
			<Button
				onClick={() => {
					const result = mutations.commitMany([
						{
							kind: "setCaseListMeta",
							uuid: moduleUuid,
							patch: {
								filter: whenInput(
									input(searchId),
									eq(prop("patient", "case_name"), literal("North")),
								),
							},
						},
					]);
					if (!result.ok) throw new Error("Peer dependency failed");
				}}
			>
				Peer simplifies dependency
			</Button>
			<Button
				onClick={() => {
					const result = mutations.commitMany([
						{
							kind: "setCaseListMeta",
							uuid: moduleUuid,
							patch: { filter: null },
						},
						{
							kind: "updateSearchInput",
							moduleUuid,
							uuid: siblingId,
							searchInput: {
								kind: "advanced",
								name: "region",
								label: "Region",
								type: "text",
								predicate: eq(prop("patient", "region"), literal("North")),
							},
						},
					]);
					if (!result.ok) throw new Error("Peer dependency cleanup failed");
				}}
			>
				Peer clears dependencies
			</Button>
			<Button onClick={() => {}}>Leave workspace</Button>
			<output aria-label="Saved module" style={{ display: "none" }}>
				{JSON.stringify(module)}
			</output>
		</>
	);
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing root");
root.style.maxWidth = "1240px";
createRoot(root).render(
	<BuilderSessionProvider
		init={{
			appId,
			projectId: "native-project",
			role: "owner",
			canEdit: !viewer,
		}}
	>
		<BlueprintDocProvider
			initialDoc={persisted}
			appId={appId}
			canEdit={!viewer}
		>
			<EditGuardProvider>
				<CaseListWorkspaceProvider
					controllerComponent={CaseListWorkspaceControllerBridge}
				>
					<Surface />
				</CaseListWorkspaceProvider>
			</EditGuardProvider>
		</BlueprintDocProvider>
	</BuilderSessionProvider>,
);
