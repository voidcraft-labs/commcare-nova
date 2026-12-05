import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	EMITTED_KEYED_PREFIX,
	keyedCreateApp,
} from "@/lib/deployment/reading/__tests__/servedHqApp";
import type { BlueprintDoc } from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { convertKeyedCaseOrigins } from "../migrations/step7-keyed-cases";

it.each(["adopted", "nova-created"] as const)(
	"recovers a shared key for an existing app from a %s target",
	(ownership) => {
		const app = keyedCreateApp();
		const source = Object.values(app.forms)[0];
		const operation = source.caseOperations?.find(
			(candidate) =>
				candidate.action === "create" &&
				candidate.target.kind === "new" &&
				candidate.target.idFrom !== undefined,
		);
		if (operation?.action !== "create")
			throw new Error("The fixture needs a keyed case create.");
		const otherForm = testUuid("second-keyed-form");
		const otherCreate = testUuid("second-keyed-create");
		const anchor = {
			formUuid: source.uuid,
			operationUuid: operation.uuid,
			caseType: operation.caseType,
		};
		const prefix =
			ownership === "adopted"
				? "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:"
				: EMITTED_KEYED_PREFIX;
		const scope = { appId: app.appId, projectId: "a-project" };
		const common = {
			...scope,
			prefix,
			caseType: operation.caseType,
			deploymentId: testUuid("adopted-deployment"),
			mappingId: testUuid("adopted-app"),
			mappingToken: testUuid("mapping-generation"),
			ownership,
			baselineDigest: "a".repeat(64),
			baselineRevision: "8",
		};
		const saved: BlueprintDoc = {
			...app,
			forms: {
				[source.uuid]: {
					...source,
					caseOperations: [
						{
							...operation,
							placement: {
								kind: "save-to-case" as const,
								path: ["prior"] as [string],
							},
						},
					],
				},
				[otherForm]: {
					...source,
					uuid: otherForm,
					caseOperations: [
						{
							...operation,
							uuid: otherCreate,
							placement: {
								kind: "save-to-case" as const,
								path: ["next"] as [string],
							},
						},
					],
				},
			},
		};
		const facts = {
			digest: "0".repeat(64),
			rows: [
				...(ownership === "adopted"
					? [{ ...common, operationUuid: operation.uuid }]
					: []),
				{ ...common, operationUuid: otherCreate },
			],
		};
		const converted = convertKeyedCaseOrigins(saved, facts, scope);
		const first = converted.forms[source.uuid]?.caseOperations?.[0].placement;
		const second = converted.forms[otherForm]?.caseOperations?.[0].placement;
		if (first?.kind !== "save-to-case" || second?.kind !== "save-to-case")
			throw new Error(
				"The updated snapshot needs both retained case placements.",
			);
		expect(first.keyedCaseOrigin).toEqual(second.keyedCaseOrigin);
		expect(first.keyedCaseOrigin).toMatchObject({
			prefix,
			...(ownership === "nova-created" && { legacyAnchor: anchor }),
			legacyScopes: expect.arrayContaining([
				anchor,
				{
					formUuid: otherForm,
					operationUuid: otherCreate,
					caseType: operation.caseType,
				},
			]),
		});
		expect(convertKeyedCaseOrigins(converted, facts, scope)).toEqual(converted);
		const additional = ["third", "fourth"].map((label) => ({
			formUuid: testUuid(`${label}-keyed-form`),
			operationUuid: testUuid(`${label}-keyed-create`),
			caseType: operation.caseType,
		}));
		const secondPrefix = authoredCaseIdPrefix({ ...scope, ...additional[0] });
		const held = saved.forms[otherForm].caseOperations?.[0];
		if (!held) throw new Error("The fixture needs a retained case change.");
		const moreForms: BlueprintDoc = {
			...saved,
			forms: {
				...saved.forms,
				...Object.fromEntries(
					additional.map(({ formUuid, operationUuid }) => [
						formUuid,
						{
							...source,
							uuid: formUuid,
							caseOperations: [{ ...held, uuid: operationUuid }],
						},
					]),
				),
			},
		};
		const bothTargets = convertKeyedCaseOrigins(
			moreForms,
			{
				...facts,
				rows: [
					...facts.rows,
					{
						...common,
						prefix: secondPrefix,
						operationUuid: additional[1].operationUuid,
						baselineRevision: "12",
						ownership: "nova-created",
						deploymentId: testUuid("another-deployment"),
						mappingId: testUuid("another-mapping"),
					},
				],
			},
			scope,
		);
		for (const group of [
			[otherForm, prefix],
			[additional[1].formUuid, secondPrefix],
		] as const) {
			const placement =
				bothTargets.forms[group[0]].caseOperations?.[0].placement;
			expect(placement).toMatchObject({
				keyedCaseOrigin: { prefix: group[1], legacyScopes: expect.any(Array) },
			});
		}
		if (ownership === "nova-created")
			expect(
				convertKeyedCaseOrigins(
					saved,
					{
						...facts,
						rows: facts.rows.map((row) => ({ ...row, baselineDigest: null })),
					},
					scope,
				),
			).toBe(saved);
	},
);
