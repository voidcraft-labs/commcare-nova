/**
 * Two apps, each published to its own project space, for the journey that
 * shows Preview playing what a project space keeps in CommCare HQ.
 *
 * Both apps have a patient list, an intake form with one required question
 * and a separate patient Search with faster loading. Each deployment holds
 * a `push` baseline, CommCare HQ's own read of the app right after a publish,
 * and the first's holds fuzzy search in case lists and the asterisk on
 * required questions on (`yes`), where its twin holds both at Nova's own `no`.
 * Preview, the stream and the Publishing card all read those two facts from
 * the baseline, so the fixture writes the baseline and nothing else of
 * CommCare HQ.
 */

import { gzipSync } from "node:zlib";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { normalizeHqAppSource } from "@/lib/deployment/hqSourceBaseline";
import type { AppBaselineWrite } from "@/lib/deployment/types";
import {
	type BlueprintDoc,
	calculatedColumn,
	plainColumn,
	simpleSearchInputDef,
} from "@/lib/domain";
import {
	eq,
	ifExpr,
	input,
	literal,
	prop,
	term,
} from "@/lib/domain/expression";
import { proseText } from "@/lib/domain/prose";
import { buildUrl } from "@/lib/routing/location";
import { KEPT_BASELINE_SEED } from "./keptBaselineFixture";

/** One of the two apps, under its name. */
export function buildKeptBaselineBlueprint(
	appId: string,
	appName: string,
): BlueprintDoc {
	const { patients, intake, caseType, other } = KEPT_BASELINE_SEED;
	const prompt = testUuid("kept-search-name");
	const status = testUuid("kept-search-status");
	return buildDoc({
		appId,
		appName,
		caseTypes: [{ name: caseType, properties: [] }],
		modules: [
			{
				uuid: patients.moduleUuid,
				name: patients.moduleName,
				caseType,
				caseListConfig: {
					/* The name orders the list, so it keeps the sort key fuzzy
					 * search reads. */
					columns: [
						plainColumn(patients.columnUuid, "case_name", "Patient", {
							visibleInList: true,
							visibleInDetail: true,
							sort: { direction: "asc", priority: 0 },
						}),
					],
					searchInputs: [],
				},
				forms: [
					{
						name: patients.formName,
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
			{
				uuid: intake.moduleUuid,
				name: intake.moduleName,
				forms: [
					{
						uuid: intake.formUuid,
						name: intake.formName,
						type: "survey",
						fields: [
							f({
								kind: "text",
								id: "blood_pressure",
								label: proseText(intake.questionLabel),
								required: "true()",
							}),
						],
					},
				],
			},
			{
				name: "Find patients",
				caseType,
				caseSearchConfig: { formsReadSearch: true },
				caseListConfig: {
					optimizations: true,
					// Status supplies the implicit order. Ada sorts before Ben's
					// diagnostic, so filtering can find a match before it stops.
					columns: [
						{
							...calculatedColumn(status, "Status", term(literal("Local")), {
								visibleInDetail: false,
							}),
							loadBehavior: "cache",
							searchResultCalculation: {
								expression: ifExpr(
									eq(prop(caseType, "case_name"), literal(other)),
									term(input(prompt)),
									term(literal("1. Ready")),
								),
							},
						},
						plainColumn(testUuid("kept-patient"), "case_name", "Patient"),
					],
					searchInputs: [
						simpleSearchInputDef(
							prompt,
							"patient_name",
							"Patient name",
							"text",
							"case_name",
						),
					],
				},
				forms: [
					{
						name: "Check status",
						type: "followup",
						fields: [f({ kind: "text", id: "note", label: "Note" })],
					},
				],
			},
		],
	});
}

/** The `push` baseline of a project space holding both settings at `value`. */
export function keptBaselineWrite(
	remoteAppId: string,
	value: "yes" | "no",
): AppBaselineWrite {
	const read = normalizeHqAppSource({
		doc_type: "Application",
		name: "Patients",
		langs: ["en"],
		translations: { en: { en: "English" } },
		profile: {
			properties: {
				"cc-fuzzy-search-enabled": value,
				"cc-label-required-questions-with-asterisk": value,
			},
		},
		modules: [],
		_attachments: {},
	});
	if ("malformed" in read)
		throw new Error(
			`The kept-settings fixture's CommCare HQ read did not normalize: ${read.malformed}`,
		);
	return {
		origin: "push",
		remoteAppId,
		sourceGzip: gzipSync(Buffer.from(read.text, "utf8")),
		sourceBytes: read.bytes,
		sourceDigest: read.digest,
		ownership: {
			addOns: [],
			profileProperties: [...KEPT_BASELINE_SEED.ownedProfileProperties],
			profileCustomProperties: [],
			autoGpsCapture: false,
		},
		observedAt: KEPT_BASELINE_SEED.observedAt,
		discard: null,
		novaRevision: null,
		mediaFiles: { kind: "set", files: null },
		firstPublish: { kind: "set", list: null },
	};
}

/** Where the journey opens each screen of one app. */
export function keptBaselineRoutes(appId: string) {
	const base = `/build/${appId}`;
	return {
		patients: buildUrl(base, {
			kind: "module",
			moduleUuid: KEPT_BASELINE_SEED.patients.moduleUuid,
		}),
		intake: buildUrl(base, {
			kind: "form",
			moduleUuid: KEPT_BASELINE_SEED.intake.moduleUuid,
			formUuid: KEPT_BASELINE_SEED.intake.formUuid,
		}),
		publishing: buildUrl(base, { kind: "app-setup", section: "publishing" }),
	};
}
