import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { foldCanonicalAppChangeSuffixBounded } from "@/lib/db/canonicalMutationFold";
import {
	EMITTED_KEYED_PREFIX,
	keyedCreateApp,
} from "@/lib/deployment/reading/__tests__/servedHqApp";
import {
	canonicalTargetIdentity,
	EMPTY_TARGET_IDENTITY,
} from "@/lib/deployment/targetIdentity";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { BlueprintDoc } from "@/lib/domain";
import { authoredCaseIdPrefix } from "@/lib/domain/caseOperationIdentity";
import { canonicalJsonDigest } from "@/lib/utils/canonicalJson";
import { projectKeyedCaseHistory } from "../lib/keyedCaseOriginHistory";
import { caseKeysFromImportReceipt } from "../lib/keyedCaseOriginReceipt";
import {
	convertKeyedCaseOrigins,
	heldKeyedScopes,
	keyedCaseOriginFactsSchema,
} from "../migrations/step7-keyed-cases";

it("admits a saved mixture of fixed and calculated case key declarations in a recovery plan", () => {
	const appId = "mixed-case-key-declarations";
	const rows = ["", "sample"].map((caseType) => {
		const scope = {
			formUuid: testUuid(`form:${caseType}`),
			operationUuid: testUuid(`writer:${caseType}`),
			caseType,
		};
		return {
			appId,
			projectId: "samples",
			deploymentId: testUuid("sample deployment"),
			mappingId: testUuid("sample mapping"),
			mappingToken: testUuid("sample mapping token"),
			operationUuid: scope.operationUuid,
			caseType,
			prefix: authoredCaseIdPrefix({ appId, ...scope }),
		};
	});
	const evidence = { rows, digest: canonicalJsonDigest(rows) };
	expect(keyedCaseOriginFactsSchema.parse(evidence)).toEqual(evidence);
});

it("recovers an earlier case type without carrying its key into the changed type", () => {
	const appId = "app-for-retyped-case";
	const anchor = {
		formUuid: testUuid("case-key-anchor-form"),
		operationUuid: testUuid("case-key-anchor"),
		caseType: "sample",
	};
	const original = {
		formUuid: testUuid("case-key-form"),
		operationUuid: testUuid("retyped-case-key"),
		caseType: "sample",
	};
	const retyped = { ...original, caseType: "other" };
	const older = {
		operationUuid: original.operationUuid,
		caseType: original.caseType,
		prefix: authoredCaseIdPrefix({ appId, ...anchor }),
	};
	const remaining = {
		operationUuid: original.operationUuid,
		caseType: retyped.caseType,
		prefix: authoredCaseIdPrefix({
			appId,
			...retyped,
			operationUuid: testUuid("different key"),
		}),
	};
	const digest = canonicalJsonDigest(
		canonicalTargetIdentity({
			...EMPTY_TARGET_IDENTITY,
			keyedCaseIds: [older],
		}),
	);
	expect(
		caseKeysFromImportReceipt(
			appId,
			{ ...EMPTY_TARGET_IDENTITY, keyedCaseIds: [remaining] },
			[anchor, original, retyped],
			[original],
			digest,
		),
	).toEqual([older]);
});

it("finds a historical keyed change after replaying a released Connect-shaped baseline", () => {
	const doc = keyedCreateApp();
	const { connectRoles, ...snapshot } = toPersistableDoc(doc);
	expect(connectRoles ?? []).toEqual([]);
	const observed: string[] = [];
	const result = foldCanonicalAppChangeSuffixBounded(
		{
			baselineSnapshotText: JSON.stringify({ ...snapshot, connectType: null }),
			baselineSeq: 8,
			baselineProjectId: "a-project",
			targetSeq: 9,
			suffix: [
				{
					seq: 9,
					batch_id: "historic-batch",
					run_id: null,
					actor_id: "historic-builder",
					kind: "autosave",
					mutationsText: JSON.stringify([
						{ kind: "setAppName", name: "Published samples" },
					]),
					from_project_id: null,
					to_project_id: null,
				},
			],
		},
		{
			projectBaseline: projectKeyedCaseHistory(doc.appId),
			observe(held, projectId) {
				expect(projectId).toBe("a-project");
				expect(heldKeyedScopes(held)).toEqual(heldKeyedScopes(doc));
				observed.push(held.appName);
			},
		},
	);
	expect(observed).toEqual([doc.appName, "Published samples"]);
	expect(result.snapshot.appName).toBe("Published samples");
});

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
		const oldNamespace = authoredCaseIdPrefix({
			...scope,
			...{
				formUuid: otherForm,
				operationUuid: otherCreate,
				caseType: operation.caseType,
			},
		});
		const joined = convertKeyedCaseOrigins(
			saved,
			{
				...facts,
				rows: [
					...facts.rows,
					{
						...common,
						operationUuid: otherCreate,
						prefix: oldNamespace,
						priorObservedAt: "2025-01-01T09:00:00.000Z",
					},
					{
						...common,
						operationUuid: otherCreate,
						priorObservedAt: "2025-02-01T09:00:00.000Z",
					},
				],
			},
			scope,
		);
		for (const uuid of [source.uuid, otherForm])
			expect(joined.forms[uuid].caseOperations?.[0]?.placement).toMatchObject({
				keyedCaseOrigin: { prefix, legacyScopes: [anchor] },
			});
		const freshPrefix = `nova-case-v1:${testUuid("a fresh HQ key space")}:`;
		const fresh = convertKeyedCaseOrigins(
			saved,
			{
				...facts,
				rows: [
					...[operation.uuid, otherCreate].map((operationUuid) => ({
						...common,
						operationUuid,
						prefix: freshPrefix,
					})),
					{
						...common,
						operationUuid: operation.uuid,
						priorObservedAt: "2025-01-01T09:00:00.000Z",
					},
					{
						...common,
						operationUuid: otherCreate,
						prefix: oldNamespace,
						priorObservedAt: "2025-01-01T09:00:00.000Z",
					},
				],
			},
			scope,
		);
		for (const uuid of [source.uuid, otherForm])
			expect(fresh.forms[uuid].caseOperations?.[0]?.placement).toMatchObject({
				keyedCaseOrigin: { prefix: freshPrefix, newNamespace: true },
			});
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
		const addedToSharedKey = additional[1];
		const expanded = convertKeyedCaseOrigins(
			moreForms,
			{
				...facts,
				rows: [
					...facts.rows.map((row) => ({ ...row, ended: true as const })),
					...[
						...(ownership === "adopted" ? [operation.uuid] : []),
						otherCreate,
						addedToSharedKey.operationUuid,
					].map((operationUuid) => ({
						...common,
						operationUuid,
						baselineRevision: "12",
						deploymentId: testUuid("expanded-deployment"),
						mappingId: testUuid("expanded-mapping"),
					})),
				],
			},
			scope,
		);
		for (const uuid of [source.uuid, otherForm, addedToSharedKey.formUuid]) {
			const placement = expanded.forms[uuid].caseOperations?.[0].placement;
			expect(placement).toMatchObject({
				keyedCaseOrigin: {
					prefix,
					legacyScopes: expect.arrayContaining([anchor, addedToSharedKey]),
				},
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
