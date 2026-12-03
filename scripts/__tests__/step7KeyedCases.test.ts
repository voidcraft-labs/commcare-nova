import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { keyedCreateApp } from "@/lib/deployment/reading/__tests__/servedHqApp";
import type { BlueprintDoc } from "@/lib/domain";
import { convertKeyedCaseOrigins } from "../migrations/step7-keyed-cases";

it("recovers a shared key for an existing app from its adopted namespace", () => {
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
	const prefix = "nova-case-v1:6a2a4ff6-d872-5db2-ad07-aa04dcf38390:";
	const scope = { appId: app.appId, projectId: "a-project" };
	const common = {
		...scope,
		prefix,
		caseType: operation.caseType,
		deploymentId: testUuid("adopted-deployment"),
		mappingId: testUuid("adopted-app"),
		mappingToken: testUuid("mapping-generation"),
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
			{ ...common, operationUuid: operation.uuid },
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
		legacyScopes: expect.arrayContaining([
			{
				formUuid: source.uuid,
				operationUuid: operation.uuid,
				caseType: operation.caseType,
			},
			{
				formUuid: otherForm,
				operationUuid: otherCreate,
				caseType: operation.caseType,
			},
		]),
	});
	expect(convertKeyedCaseOrigins(converted, facts, scope)).toEqual(converted);
});
