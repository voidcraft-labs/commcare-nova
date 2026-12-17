import { describe, expect, it } from "vitest";
import {
	CLINIC_A,
	CLINIC_B,
	caseChoiceDoc,
	caseChoiceInput,
	caseChoiceSnapshot,
	choiceRow,
	choiceUuid,
	memberId,
} from "@/lib/__tests__/caseChoiceFixture";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import {
	wireRow,
	wireTable,
} from "@/lib/commcare/lookup/__tests__/lookupWireCorpus";
import {
	eq,
	formField,
	literal,
	prop,
	tableColumn,
	tableLookup,
	term,
	typeOf,
} from "@/lib/domain/expression";
import { slotContext } from "@/lib/domain/expression/context";
import { assertAdmittedPreviewDoc } from "../../__tests__/fixtures/admittedDoc";
import { createInProcessXPathWorkerFactory } from "../../xpath/inProcessWorkerClient";
import { XPathRuntime } from "../../xpath/workerClient";
import { deserializeXPathWorkerValue } from "../../xpath/workerProjection";
import { FormEngine, type FormEngineAsyncEvaluator } from "../formEngine";
import { previewLookupData } from "../lookupEvaluation";
import { caseDatabaseRequirements } from "../useCaseDatabaseSnapshot";

function workerFor(engine: FormEngine) {
	const runtime = new XPathRuntime({
		workerFactory: createInProcessXPathWorkerFactory(),
	});
	const world = engine.createWorkerWorld("case-choice-test");
	const evaluateAsync = (async (
		source,
		path,
		resultMode = "scalar",
		stateOverrides,
	) => {
		const result = await runtime.request({
			dayNumberEpoch: "device-zone",
			entryKey: "case-choice-entry",
			revision: 0,
			profile: "form",
			source,
			resultMode,
			instances: engine.workerInstances(path, world, stateOverrides),
		});
		if (!result.ok) throw new Error(`${result.error.code}`);
		if (result.choices !== undefined) return result.choices;
		return result.nodesetValues === undefined
			? deserializeXPathWorkerValue(result.value)
			: { kind: "nodeset-values", values: result.nodesetValues };
	}) as FormEngineAsyncEvaluator;
	return { runtime, evaluateAsync };
}

describe("case choices in the captured device world", () => {
	it.each([
		{ stagedAsync: false, status: undefined },
		{ stagedAsync: true, status: undefined, projected: true },
		{ stagedAsync: false, status: undefined, ownerLabels: true },
		{ stagedAsync: true, status: undefined, ownerLabels: true },
		{ stagedAsync: true, status: undefined, storedRanks: true },
		{ stagedAsync: true, status: undefined, storedCaseId: true },
		{ stagedAsync: true, status: undefined },
		{ stagedAsync: false, status: "open" },
		{ stagedAsync: true, status: "open" },
		{ stagedAsync: false, status: "closed" },
		{ stagedAsync: true, status: "closed" },
		{
			stagedAsync: false,
			status: undefined,
			propertyMatch: { property: "survey_ready", text: "yes" },
		},
		{
			stagedAsync: true,
			status: "open",
			propertyMatch: { property: "survey_ready", text: "yes" },
		},
		{
			stagedAsync: true,
			status: "open",
			propertyMatch: {
				property: "survey_ready",
				text: "yes",
				alternateText: "pending",
			},
		},
		...([false, true] as const).map((stagedAsync) => ({
			stagedAsync,
			status: "open" as const,
			propertyMatch: {
				property: "survey_ready",
				text: "yes",
				alternateProperty: "survey_phase",
				alternateText: "pending",
				requireBoth: true as const,
			},
		})),
	] as const)(
		"filters the restored choices where asked and keeps opaque IDs (worker=$stagedAsync status=$status)",
		async (arm) => {
			const { stagedAsync, status } = arm;
			const propertyMatch =
				"propertyMatch" in arm ? arm.propertyMatch : undefined;
			const form = choiceUuid("all-visible");
			const question = choiceUuid("all-cases-question");
			const copy = choiceUuid("copy-unrefined-id");
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					modules: [
						{
							name: "Directory",
							forms: [
								{
									uuid: form,
									name: "Choose a case",
									type: "survey",
									fields: [
										f({
											uuid: question,
											kind: "single_select",
											id: "case_choice",
											label: "Case",
											optionsSource: {
												kind: "available-cases",
												...("storedCaseId" in arm && {
													labelProperty: "case-id",
												}),
												...("storedRanks" in arm && {
													labelProperty: "rank",
													sortProperty: "rank",
												}),
												...("ownerLabels" in arm && {
													labelProperty: "userid",
													sortProperty: "userid",
												}),
												...("projected" in arm && {
													labelProperty: "case_id",
													sortProperty: "case_name",
												}),
												...(status !== undefined && { status }),
												...(propertyMatch !== undefined && { propertyMatch }),
											},
										}),
										f({
											uuid: copy,
											kind: "hidden",
											id: "id_copy",
											calculate: term(formField(question)),
										}),
									],
								},
							],
						},
					],
				}),
			);
			const rows: ReturnType<typeof choiceRow>[] = [
				{
					...choiceRow("old service key", "former", "Former service"),
					owner_id: "team-b",
					properties: { survey_ready: "yes", survey_phase: "pending" },
				},
				{
					...choiceRow("closed host key", "former", "Closed host"),
					status: "closed" as const,
				},
				choiceRow("worker-profile-key", "commcare-user", "apple"),
				{
					...choiceRow("pending-service", "outpost", "Pending service"),
					properties: { survey_ready: "pending", survey_phase: "pending" },
				},
				{
					...choiceRow("current outpost", "outpost", "Zebra"),
					properties: { survey_ready: "yes", survey_phase: "complete" },
				},
			].map((row, index) => ({
				...row,
				...(index === 0 && { owner_id: null, modified_by: "team-b" }),
				properties: {
					...row.properties,
					...(index !== 0 && { "case-id": "different from the real ID" }),
					rank: [" Zebra ", "apple", "Apple", " Zebra", "\u00a0Zebra"][index],
				},
			}));
			const available = rows.filter(
				(row) =>
					(status === undefined || row.status === status) &&
					(propertyMatch === undefined ||
						("requireBoth" in propertyMatch
							? row.case_id === "old service key"
							: row.properties?.survey_ready === propertyMatch.text ||
								("alternateText" in propertyMatch &&
									row.properties?.survey_ready ===
										propertyMatch.alternateText))),
			);
			const selectedId =
				status === "closed" ? "closed host key" : "old service key";
			const context = slotContext(
				doc,
				{ entity: "field", uuid: copy, slot: "calculate" },
				new Map(),
			);
			if (context === undefined)
				throw new Error("Expected the calculated field context.");
			expect(
				typeOf(term(formField(question)), context)?.caseIdOf,
			).toBeUndefined();
			expect(caseDatabaseRequirements(doc).required).toBe(true);
			const engine = new FormEngine(
				caseChoiceInput(doc, form),
				undefined,
				undefined,
				undefined,
				undefined,
				{ rows, indices: [] },
				{ stagedAsync },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const displayed =
					"projected" in arm
						? [rows[1], rows[0], rows[3], rows[4], rows[2]]
						: "storedRanks" in arm
							? [rows[2], rows[0], rows[3], rows[1], rows[4]]
							: available;
				expect(engine.getState("/data/case_choice").choices).toEqual(
					displayed.map((row, index) => ({
						key: row.case_id,
						value: row.case_id,
						label:
							"storedCaseId" in arm
								? row === rows[0]
									? ""
									: row.case_id
								: "ownerLabels" in arm
									? (row.owner_id ?? row.modified_by ?? "")
									: "storedRanks" in arm
										? ["Apple", "Zebra", "Zebra", "apple", "\u00a0Zebra"][index]
										: "projected" in arm
											? row.case_id
											: row.case_name,
					})),
				);
				if (stagedAsync)
					await engine.setValueAsync(
						"/data/case_choice",
						selectedId,
						evaluateAsync,
					);
				else engine.setValue("/data/case_choice", selectedId);
				expect(engine.getState("/data/case_choice").value).toBe(selectedId);
				expect(engine.getState("/data/id_copy").value).toBe(selectedId);
			} finally {
				runtime.dispose();
			}
		},
	);
	it.each([
		["single_select", false],
		["single_select", true],
		["multi_select", false],
		["multi_select", true],
	] as const)(
		"recalculates %s choices across restored types when an earlier answer changes (worker=%s)",
		async (kind, stagedAsync) => {
			const form = choiceUuid("query-form");
			const filter = choiceUuid("readiness");
			const service = choiceUuid("service");
			const backupFilter = choiceUuid("backup-filter");
			const services = (status: typeof filter) => ({
				kind: "query",
				rows: {
					kind: "cases",
					source: "casedb",
					where: [
						eq(
							{ kind: "restored-property", name: "survey_ready" },
							formField(status),
						),
					],
				},
				rowValue: term({ kind: "restored-property", name: "service_code" }),
				rowLabel: term({ kind: "prop", property: "case_name" }),
				rowSort: term({ kind: "restored-property", name: "priority" }),
			});
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					modules: [
						{
							name: "Directory",
							forms: [
								{
									uuid: form,
									name: "Services",
									type: "survey",
									fields: [
										f({
											uuid: filter,
											kind: "text",
											id: "readiness",
											label: "Readiness",
										}),
										f({
											kind,
											uuid: service,
											id: "services",
											label: "Services",
											optionsSource: services(filter),
										}),
										f({
											kind: "hidden",
											id: "copy",
											calculate: term(formField(service)),
										}),
										f({
											kind: "hidden",
											id: "backup_filter",
											uuid: backupFilter,
											calculate:
												"if(#form/readiness = 'closed' and #form/copy != '', 'closed', 'ready')",
										}),
										f({
											kind: "single_select",
											id: "backup",
											label: "Backup service",
											optionsSource: services(backupFilter),
										}),
									],
								},
							],
						},
					],
				}),
			);
			const rows = [
				["alpha", "clinic", "Alpha", "2", "ready"],
				["beta", "outpost", "Beta", "10", "ready"],
				["gamma", "clinic", "Gamma", "10", "ready"],
				["delta", "outpost", "Delta", "2", "closed"],
			].map(([code, type, name, priority, ready]) => ({
				...choiceRow(`${code}-id`, type, name),
				properties: { service_code: code, priority, survey_ready: ready },
			}));
			const engine = new FormEngine(
				caseChoiceInput(doc, form),
				undefined,
				undefined,
				undefined,
				undefined,
				{ rows, indices: [] },
				{ stagedAsync },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const answer = async (path: string, value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(path, value, evaluateAsync);
					else engine.setValue(path, value);
				};
				const choices = () =>
					engine
						.getState("/data/services")
						.choices?.map(({ label, value }) => [label, value]);
				expect(choices()).toEqual([]);
				await answer("/data/readiness", "ready");
				expect(choices()).toEqual([
					["Beta", "beta"],
					["Gamma", "gamma"],
					["Alpha", "alpha"],
				]);
				await answer(
					"/data/services",
					kind === "multi_select" ? "beta gamma" : "gamma",
				);
				expect(engine.getState("/data/copy").value).toBe(
					kind === "multi_select" ? "beta gamma" : "gamma",
				);
				await answer("/data/backup", "alpha");
				await answer("/data/readiness", "closed");
				expect(choices()).toEqual([["Delta", "delta"]]);
				expect(engine.getState("/data/copy").value).toBe("");
				// Removing the first selection restores the backup's filter
				// before its list refreshes. Only selecting Delta changes it.
				expect(engine.getState("/data/backup").value).toBe("alpha");
				await answer("/data/services", "delta");
				expect(engine.getState("/data/services").value).toEqual("delta");
				expect(engine.getState("/data/backup").value).toBe("");
			} finally {
				runtime.dispose();
			}
		},
	);
	it.each([false, true])(
		"keeps a stable 30-member roster across back navigation and collects final membership (worker=%s)",
		async (stagedAsync) => {
			const doc = assertAdmittedPreviewDoc(caseChoiceDoc());
			const selected = new Map([["clinic", new Map([["case_id", CLINIC_A]])]]);
			const engine = new FormEngine(
				caseChoiceInput(doc, choiceUuid("attendance")),
				"clinic",
				selected,
				undefined,
				undefined,
				caseChoiceSnapshot(),
				// The entry's session holds the chosen clinic, as a device's does.
				{ stagedAsync, sessionData: { case_id: CLINIC_A } },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const answer = async (value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(
							"/data/entry/attendees",
							value,
							evaluateAsync,
						);
					else engine.setValue("/data/entry/attendees", value);
				};
				const enter = async (section: string) => {
					if (stagedAsync)
						await engine.enterSectionAsync(choiceUuid(section), evaluateAsync);
					else engine.enterSection(choiceUuid(section));
				};
				expect(engine.getState("/data/entry/attendees").choices).toHaveLength(
					30,
				);
				expect(engine.getRepeatCount("/data/entry/roster")).toBe(30);
				await answer(`${memberId(0)} ${memberId(1)}`);
				await enter("review");
				await enter("entry");
				await answer(`${memberId(1)} ${memberId(29)}`);
				await enter("review");
				expect(engine.getRepeatCount("/data/entry/roster")).toBe(30);
				const submission = engine.computeSubmissionMutation({
					caseIds: [CLINIC_A],
					entryKey: choiceUuid("entry-key"),
				});
				const rows = submission.operationAnswers?.repeats[0].iterations.map(
					(answers) => new Map(answers.map((a) => [a.fieldUuid, a.value])),
				);
				expect(rows).toHaveLength(30);
				expect(
					rows
						?.filter((row) => row.get(choiceUuid("attended")) === "yes")
						.map((row) => row.get(choiceUuid("member-id"))),
				).toEqual([memberId(1), memberId(29)]);
			} finally {
				runtime.dispose();
			}
		},
	);
	it.each([false, true])(
		"sorts offered rows by their saved text, keeps ties, and recomputes membership (worker=%s)",
		async (stagedAsync) => {
			const doc = editDoc(caseChoiceDoc(), (doc) => {
				const members = doc.fields[choiceUuid("members")];
				if (
					members.kind !== "multi_select" ||
					members.optionsSource.kind !== "cases"
				)
					throw new Error("Expected member case choices.");
				members.optionsSource.sortProperty = "attendance";
			});
			assertAdmittedPreviewDoc(doc);
			const snapshot = caseChoiceSnapshot();
			const firstInOrder = new Set<string>([memberId(0), memberId(1)]);
			const rankedRows = snapshot.rows.map((row) => ({
				...row,
				properties: {
					attendance: firstInOrder.has(row.case_id) ? "10" : "2",
				},
			}));
			const engine = new FormEngine(
				caseChoiceInput(doc),
				undefined,
				undefined,
				undefined,
				undefined,
				{ ...snapshot, rows: rankedRows },
				{ stagedAsync },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const answer = async (path: string, value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(path, value, evaluateAsync);
					else engine.setValue(path, value);
				};
				expect(
					engine.getState("/data/clinic").choices?.map((c) => c.value),
				).toEqual([CLINIC_A, CLINIC_B]);
				expect(engine.getState("/data/members").choices).toEqual([]);
				await answer("/data/clinic", CLINIC_A);
				expect(engine.getState("/data/members").choices).toHaveLength(30);
				expect(engine.getState("/data/members").choices?.slice(0, 2)).toEqual([
					{ key: memberId(0), value: memberId(0), label: "Alex" },
					{ key: memberId(1), value: memberId(1), label: "Alex" },
				]);
				await answer("/data/members", `${memberId(0)} ${memberId(1)}`);
				expect(engine.getState("/data/selected").value).toBe(
					`${memberId(0)} ${memberId(1)}`,
				);
				await answer("/data/clinic", CLINIC_B);
				expect(
					engine.getState("/data/members").choices?.map((c) => c.value),
				).toEqual([memberId(30)]);
				expect(engine.getState("/data/members").value).toBe("");
				expect(engine.getState("/data/selected").value).toBe("");
			} finally {
				runtime.dispose();
			}
		},
	);

	it.each([false, true])(
		"scopes earlier-answer choice filters to each repeat row (worker=%s)",
		async (stagedAsync) => {
			const doc = assertAdmittedPreviewDoc(
				buildDoc({
					caseTypes: caseChoiceDoc().caseTypes,
					modules: [
						{
							name: "Directory",
							forms: [
								{
									uuid: choiceUuid("directory"),
									name: "Directory",
									type: "survey",
									fields: [
										f({
											kind: "repeat",
											id: "visits",
											label: "Visits",
											children: [
												f({
													kind: "text",
													uuid: choiceUuid("region"),
													id: "region",
													label: "Region",
												}),
												f({
													kind: "single_select",
													id: "clinic",
													label: "Clinic",
													optionsSource: {
														kind: "cases",
														caseType: "clinic",
														labelProperty: "case_name",
														filter: eq(
															prop("clinic", "region"),
															formField(choiceUuid("region")),
														),
													},
												}),
											],
										}),
									],
								},
							],
						},
					],
				}),
			);
			const engine = new FormEngine(
				caseChoiceInput(doc),
				undefined,
				undefined,
				undefined,
				undefined,
				{
					...caseChoiceSnapshot(),
					rows: caseChoiceSnapshot().rows.map((row) => ({
						...row,
						properties: {
							...row.properties,
							region: row.case_id === CLINIC_A ? "east" : "west",
						},
					})),
				},
				{ stagedAsync },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				const answer = async (path: string, value: string) => {
					if (stagedAsync)
						await engine.setValueAsync(path, value, evaluateAsync);
					else engine.setValue(path, value);
				};
				for (let i = engine.getRepeatCount("/data/visits"); i < 2; i++) {
					if (stagedAsync)
						await engine.addRepeatAsync("/data/visits", evaluateAsync);
					else engine.addRepeat("/data/visits");
				}
				await answer("/data/visits[0]/region", "east");
				await answer("/data/visits[1]/region", "west");
				expect(
					engine
						.getState("/data/visits[0]/clinic")
						.choices?.map((c) => c.value),
				).toEqual([CLINIC_A]);
				expect(
					engine
						.getState("/data/visits[1]/clinic")
						.choices?.map((c) => c.value),
				).toEqual([CLINIC_B]);
				await answer("/data/visits[0]/clinic", CLINIC_A);
				await answer("/data/visits[1]/clinic", CLINIC_B);
				await answer("/data/visits[0]/region", "west");
				expect(engine.getState("/data/visits[0]/clinic").value).toBe("");
				expect(engine.getState("/data/visits[1]/clinic").value).toBe(CLINIC_B);
			} finally {
				runtime.dispose();
			}
		},
	);

	it.each([false, true])(
		"waits for nested lookup data and evaluates it in the captured worker world (worker=%s)",
		async (stagedAsync) => {
			const table = wireTable("clinics", [{ name: "id", type: "text" }]);
			const doc = editDoc(caseChoiceDoc(), (doc) => {
				const field = doc.fields[choiceUuid("clinic")];
				if (
					field.kind !== "single_select" ||
					field.optionsSource.kind !== "cases"
				)
					throw new Error("Expected case choices");
				field.optionsSource.filter = eq(
					prop("clinic", "case_id"),
					tableLookup(
						table.id,
						table.columns[0].id,
						eq(tableColumn(table.id, table.columns[0].id), literal(CLINIC_A)),
					),
				);
			});
			const data = previewLookupData({
				projectRevision: "1",
				definitions: [table],
				rowsByTable: new Map([
					[table.id, [wireRow(table, "east", { id: CLINIC_A })]],
				]),
			});
			const loading = new FormEngine(
				caseChoiceInput(doc),
				undefined,
				undefined,
				undefined,
				undefined,
				caseChoiceSnapshot(),
			);
			expect(loading.usesLookupData()).toBe(true);
			expect(loading.lookupDataCoversForm()).toBe(false);
			expect(loading.getState("/data/clinic").choices).toBeUndefined();
			const engine = new FormEngine(
				caseChoiceInput(doc),
				undefined,
				undefined,
				undefined,
				data,
				caseChoiceSnapshot(),
				{ stagedAsync },
			);
			const { runtime, evaluateAsync } = workerFor(engine);
			try {
				if (stagedAsync) await engine.initializeAsync(evaluateAsync);
				expect(engine.lookupDataCoversForm()).toBe(true);
				expect(
					engine.getState("/data/clinic").choices?.map((c) => c.value),
				).toEqual([CLINIC_A]);
			} finally {
				runtime.dispose();
			}
		},
	);

	it("requires a snapshot for an unfiltered source and distinguishes loading from no cases", () => {
		const doc = caseChoiceDoc();
		expect(caseDatabaseRequirements(doc).required).toBe(true);
		const loading = new FormEngine(caseChoiceInput(doc));
		expect(loading.getState("/data/clinic").choices).toBeUndefined();
		const empty = new FormEngine(
			caseChoiceInput(doc),
			undefined,
			undefined,
			undefined,
			undefined,
			{ rows: [], indices: [] },
		);
		expect(empty.getState("/data/clinic").choices).toEqual([]);
		const snapshot = caseChoiceSnapshot();
		const one = new FormEngine(
			caseChoiceInput(doc),
			undefined,
			undefined,
			undefined,
			undefined,
			{ ...snapshot, rows: [{ ...snapshot.rows[0], status: "closed" }] },
		);
		expect(one.getState("/data/clinic").choices).toEqual([
			{ key: CLINIC_A, value: CLINIC_A, label: "East clinic" },
		]);
	});
});
