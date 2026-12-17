// lib/preview/hooks/useClaimSearchedCases.ts
//
// The running app's claim of searched cases: the claim CommCare posts where
// a worker chooses a case its device does not hold
// (`lib/preview/searchClaims.ts` says where and which ids). The claim is a
// case row the worker owns, so the worker's restore holds the case after
// the claim lands. Every surface that reads the device
// reads again: when the claim created a row, every case type of the app is
// invalidated, which is the device snapshot's revision
// (`caseDataInvalidation.ts::useCaseDatabaseRevision`), as a device restores
// after a new claim. Android follows every claim with a sync
// (`rules.claimThenSync`, manifest
// `case-search/the-generated-search-round-trip-remote-request-query-results`),
// so there the read happens after every claim and the phone's last sync
// advances as Sync with server advances it.
//
// `inFlightCaseIds` are the ids of the claims the device snapshot may not
// show yet: a claim still posting, and a claim that changed the device whose
// read has not landed. The screen hands them to
// `searchClaims.ts::deviceCasesHoldingClaims`, so a menu condition that
// reads the device's cases waits rather than reading a claimed case as
// missing.

"use client";

import {
	useCallback,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import type { Uuid } from "@/lib/domain";
import { effectiveCaseTypes } from "@/lib/domain";
import { asUuid } from "@/lib/domain/uuid";
import {
	claimSearchedCasesAction,
	type PreviewPriorClaimHandle,
	type PreviewSearchClaimHandle,
} from "@/lib/preview/engine/caseDataBinding";
import { viewerTimeZone } from "@/lib/preview/engine/caseDataBindingClient";
import type { ClaimSearchedCasesResult } from "@/lib/preview/engine/caseDataBindingTypes";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import { useBuilderFormEngine } from "@/lib/preview/engine/provider";
import type { CaseDatabaseSnapshot } from "@/lib/preview/engine/xpathInstances";
import { previewMenuCaseContext } from "@/lib/preview/menuProjection";
import { previewPlatformRules } from "@/lib/preview/platform";
import {
	useMarkPreviewDeviceSynced,
	usePreviewDevice,
} from "@/lib/session/hooks";
import { useBuilderSessionApi } from "@/lib/session/provider";
import type { PreviewCaseChoice } from "@/lib/session/types";
import { invalidateCaseData } from "./caseDataInvalidation";

/** What a claim answered. `superseded`: the app, its Project scope or the
 *  running worker changed while the claim posted, so its answer belongs to a
 *  screen no longer showing; the claim row, if written, stays the earlier
 *  worker's. */
export type ClaimOutcome =
	| ClaimSearchedCasesResult
	| { readonly kind: "superseded" };

const CLAIM_TRANSPORT_MESSAGE =
	"Couldn't open this case. Try again in a moment.";

const NO_CASE_IDS: readonly string[] = [];

interface ClaimInFlight {
	readonly token: number;
	readonly caseIds: readonly string[];
	readonly sealedSelection?: true;
	/** Undefined while the claim posts; once it settled, the device snapshot
	 *  that was showing then. The claim stops waiting when a newer snapshot
	 *  lands. */
	readonly settledOver?: CaseDatabaseSnapshot | null;
}

const serverSnapshot = () => null;

export function useClaimSearchedCases(
	claimFormResult?: (
		row: PreviewCaseChoice,
	) => Promise<ClaimSearchedCasesResult>,
): {
	claim(
		caseIds: readonly string[],
		choices: readonly PreviewCaseChoice[],
		selection?: PreviewSearchClaimHandle,
	): Promise<ClaimOutcome>;
	inFlightCaseIds: readonly string[];
	selectionWaitingForRestore: boolean;
} {
	const session = useBuilderSessionApi();
	const doc = useBlueprintDocApi();
	const device = usePreviewDevice();
	const markSynced = useMarkPreviewDeviceSynced();
	const controller = useBuilderFormEngine();
	const snapshot = useSyncExternalStore(
		controller.subscribeDeviceCaseDatabase,
		() => controller.deviceCaseDatabase,
		serverSnapshot,
	);
	const [claims, setClaims] = useState<readonly ClaimInFlight[]>([]);
	const nextToken = useRef(0);

	const claim = useCallback(
		async (
			caseIds: readonly string[],
			choices: readonly PreviewCaseChoice[],
			selection?: PreviewSearchClaimHandle,
		): Promise<ClaimOutcome> => {
			if (caseIds.length === 0 && selection === undefined)
				return { kind: "claimed", created: [], alreadyClaimed: [] };
			const before = session.getState();
			const appId = before.appId;
			if (
				appId === undefined ||
				(claimFormResult &&
					(selection ||
						caseIds.length !== 1 ||
						choices.length !== 1 ||
						choices[0].caseId !== caseIds[0]))
			)
				return { kind: "refused", message: CLAIM_TRANSPORT_MESSAGE };
			nextToken.current += 1;
			const token = nextToken.current;
			const ids = [...new Set(caseIds)];
			/* A claim that settled over the snapshot now showing is done waiting
			 * once a newer one landed: drop it with the new claim's start. */
			const showing = controller.deviceCaseDatabase;
			setClaims((current) => [
				...current.filter(
					(entry) =>
						entry.settledOver === undefined || entry.settledOver === showing,
				),
				{
					token,
					caseIds: ids,
					...(selection && { sealedSelection: true as const }),
				},
			]);
			const post = (): Promise<ClaimSearchedCasesResult> => {
				// A form's own picker stands on its signed earlier choices. Its
				// source menu can require an entirely different parent case.
				if (claimFormResult) return claimFormResult(choices[0]);
				const bySource = new Map<
					Uuid,
					{
						moduleUuid: Uuid;
						defaultSearch?: true;
						answers: { name: string; value: string }[];
						caseIds: string[];
					}
				>();
				for (const choice of choices) {
					const source = choice.searchSource;
					if (!source || !ids.includes(choice.caseId)) continue;
					const group = bySource.get(source.moduleUuid) ?? {
						moduleUuid: source.moduleUuid,
						...(source.defaultSearch && { defaultSearch: true as const }),
						answers: [...source.answers],
						caseIds: [],
					};
					if (!group.caseIds.includes(choice.caseId))
						group.caseIds.push(choice.caseId);
					bySource.set(source.moduleUuid, group);
				}
				const sealed = new Map<Uuid, PreviewSearchClaimHandle>();
				if (selection)
					sealed.set(asUuid(selection.source.moduleUuid), selection);
				const priorSelections: PreviewPriorClaimHandle[] = [];
				const required = new Set<Uuid>();
				const document = doc.getState().doc;
				const blueprint = {
					...document,
					caseTypes: effectiveCaseTypes(document),
				};
				for (const module of [...bySource.keys(), ...sealed.keys()]) {
					let parent = previewMenuCaseContext(
						blueprint,
						module,
						before.previewMenuCaseSelections,
					).parentModuleUuid;
					while (parent !== undefined && !required.has(parent)) {
						required.add(parent);
						parent = previewMenuCaseContext(
							blueprint,
							parent,
							before.previewMenuCaseSelections,
						).parentModuleUuid;
					}
				}
				const prior = Object.entries(before.previewMenuCaseSelections).flatMap(
					([id, chosen]) => {
						const module = blueprint.modules[id];
						if (!module || !chosen.cases.length) return [];
						const source = chosen.cases[0].searchSource;
						const keepSearch = source && {
							answers: [...source.answers],
							...(source.defaultSearch && { defaultSearch: true as const }),
						};
						const records = chosen.recordSelection;
						if (records && records.linkedFrom === undefined) {
							const sourceModule = records.sourceModule ?? module.uuid;
							const handle = {
								id: records.id,
								revision: records.revision,
								previewRun: before.previewSessionId,
							};
							if (required.has(module.uuid))
								priorSelections.push({
									moduleUuid: module.uuid,
									sourceModule,
									...handle,
									...keepSearch,
								});
							if (
								source &&
								source.moduleUuid === sourceModule &&
								bySource.has(sourceModule) &&
								!sealed.has(sourceModule)
							)
								sealed.set(sourceModule, {
									...handle,
									source: { ...source, answers: [...source.answers] },
								});
							return [];
						}
						if (!required.has(module.uuid)) return [];
						return [
							{
								moduleUuid: module.uuid,
								caseIds: chosen.cases.map((row) => row.caseId),
								...keepSearch,
							},
						];
					},
				);
				const sources = [...bySource.values()].filter(
					(source) => !sealed.has(source.moduleUuid),
				);
				const sealedIds = new Set(
					[...bySource.values()]
						.filter((source) => sealed.has(source.moduleUuid))
						.flatMap((source) => source.caseIds),
				);
				const rawIds = new Set(sources.flatMap((source) => source.caseIds));
				return claimSearchedCasesAction({
					appId,
					viewerTimeZone: viewerTimeZone(),
					caseIds: ids.filter((id) => rawIds.has(id) || !sealedIds.has(id)),
					sources,
					prior,
					...(sealed.size > 0 && { selections: [...sealed.values()] }),
					...(priorSelections.length > 0 && { priorSelections }),
					...(before.previewPersonaUuid === undefined
						? {}
						: { personaUuid: before.previewPersonaUuid }),
					device: withNavigationWidth(device),
				});
			};
			let result: ClaimOutcome;
			try {
				result = await post();
			} catch {
				result = { kind: "refused", message: CLAIM_TRANSPORT_MESSAGE };
			}
			const rules = previewPlatformRules(device.platform);
			const rereads =
				(result.kind === "claimed" &&
					(result.created.length > 0 || rules.claimThenSync)) ||
				(result.kind === "claimed-selection" &&
					(result.created > 0 || rules.claimThenSync));
			if (rereads) {
				for (const caseType of effectiveCaseTypes(doc.getState().doc))
					invalidateCaseData(appId, caseType.name);
				if (rules.claimThenSync) markSynced(Date.now());
			}
			/* A claim that changed nothing on the device, or did not land,
			 * waits for nothing; one the device reads again waits for the read.
			 * With no snapshot showing there is nothing a newer read replaces:
			 * every condition that reads the device's cases waits on its load. */
			const settledOver = controller.deviceCaseDatabase;
			setClaims((current) =>
				rereads && settledOver !== null
					? current.map((entry) =>
							entry.token === token ? { ...entry, settledOver } : entry,
						)
					: current.filter((entry) => entry.token !== token),
			);
			const after = session.getState();
			if (
				after.appId !== appId ||
				after.scopeEpoch !== before.scopeEpoch ||
				after.previewPersonaUuid !== before.previewPersonaUuid
			)
				return { kind: "superseded" };
			return result;
		},
		[claimFormResult, controller, device, doc, markSynced, session],
	);

	const waiting = useMemo(
		() =>
			claims.filter(
				(entry) =>
					entry.settledOver === undefined || entry.settledOver === snapshot,
			),
		[claims, snapshot],
	);
	const inFlightCaseIds = useMemo(
		() =>
			waiting.length === 0
				? NO_CASE_IDS
				: [...new Set(waiting.flatMap((entry) => entry.caseIds))],
		[waiting],
	);
	return {
		claim,
		inFlightCaseIds,
		selectionWaitingForRestore: waiting.some((entry) => entry.sealedSelection),
	};
}
