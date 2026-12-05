import "server-only";

import { targetAndroidAppLabels } from "@/lib/commcare/androidAppDependencies";
import { log } from "@/lib/logger";
import type { PreviewSearchCatalog } from "@/lib/preview/searchSettings";
import {
	type PreviewSearchTarget,
	previewSearchTargetKey,
	resolvePreviewSearchFacts,
} from "@/lib/preview/searchSettings";
import {
	previewSearchCatalogIn,
	readAuthorizedPreviewSearchCatalog,
} from "./previewSearchSettings";
import {
	previewProjectSpace,
	resolvePreviewDeploymentTarget,
	resolvePreviewFactsTarget,
} from "./previewTarget";
import {
	type DeploymentScope,
	holdTargetFacts,
	planFeatureConfirmedOn,
	readDeploymentPreviewRecords,
	targetFactsOf,
	withDeploymentReadSnapshot,
} from "./store";
import type { PreviewDeploymentAnswer } from "./types";

/**
 * The project space Preview may honestly name for an app.
 *
 * Its own module rather than a member of `service.ts`, because every
 * preview surface that resolves an identity calls it (the builder page,
 * the authorized action context, the form submission), and none of them
 * should drag the publish lifecycle's expander, media bundler, and HQ
 * client into their import graph to ask one question of one table.
 *
 * Best effort by design: a deployment read that faults must not take a
 * preview action down with it. Failing to `null` degrades to the existing,
 * always-honest behavior of leaving `commcare_project` absent.
 */
export async function previewProjectSpaceFor(
	scope: DeploymentScope,
	selection?: { readonly target?: PreviewSearchTarget },
): Promise<string | null> {
	return (await previewRestoreSettingsFor(scope, selection)).projectSpace;
}

export async function previewRestoreSettingsFor(
	scope: DeploymentScope,
	selection?: { readonly target?: PreviewSearchTarget },
): Promise<{
	readonly projectSpace: string | null;
	readonly workerRecords: boolean | null;
}> {
	try {
		if (selection !== undefined) {
			const catalog = await readAuthorizedPreviewSearchCatalog(
				scope.appId,
				scope.projectId,
				scope.actorUserId,
			);
			const facts = resolvePreviewSearchFacts(catalog, selection.target);
			return {
				projectSpace: facts.projectSpace ?? null,
				workerRecords: facts.workerRecords ?? null,
			};
		}
		const deployments = await readDeploymentPreviewRecords(scope);
		return {
			projectSpace: previewProjectSpace(
				resolvePreviewDeploymentTarget(deployments),
			),
			workerRecords: null,
		};
	} catch (error) {
		log.warn("[deployment] preview project space unavailable", {
			appId: scope.appId,
			error: error instanceof Error ? error.message : String(error),
		});
		return { projectSpace: null, workerRecords: null };
	}
}

/** A new submission must use the same destination context as the form entry. */
export async function previewRestoreSettingsForSubmission(
	scope: DeploymentScope,
	selection?: {
		readonly target?: PreviewSearchTarget;
		readonly revision: string;
	},
): Promise<
	| {
			readonly projectSpace: string | null;
			readonly workerRecords: boolean | null;
	  }
	| undefined
> {
	if (selection === undefined) return previewRestoreSettingsFor(scope);
	const catalog = await readAuthorizedPreviewSearchCatalog(
		scope.appId,
		scope.projectId,
		scope.actorUserId,
	);
	if (selection.target !== undefined) {
		const key = previewSearchTargetKey(selection.target);
		if (
			!catalog.profiles.some(
				(profile) => previewSearchTargetKey(profile.target) === key,
			)
		)
			return undefined;
	}
	const facts = resolvePreviewSearchFacts(catalog, selection.target);
	if (facts.revision !== selection.revision) return undefined;
	return {
		projectSpace: facts.projectSpace ?? null,
		workerRecords: facts.workerRecords ?? null,
	};
}

/**
 * What Preview may name and play of where an app is published
 * (`PreviewDeploymentAnswer`), from one read of the deployment records.
 *
 * A fault reading the records or the facts throws: a failed read is no
 * answer, and `null` is one (Preview names nothing, and plays Nova's own
 * values). The stream's deployment lane calls this, so a fault is retried
 * and never announced.
 */
export async function readPreviewDeploymentAnswer(
	scope: DeploymentScope,
	includeSearchCatalog = false,
): Promise<PreviewDeploymentAnswer & { searchCatalog?: PreviewSearchCatalog }> {
	/* The records and the facts of one moment, for a caller allowed to see
	 * them then; the facts' bytes are read in the snapshot and projected once
	 * it has given its connection back. */
	const { projectSpace, target, held, geocoder, search } =
		await withDeploymentReadSnapshot(scope, "view", async (snapshot) => {
			const deployments = await readDeploymentPreviewRecords(snapshot);
			const target = resolvePreviewFactsTarget(deployments);
			return {
				search: includeSearchCatalog
					? {
							searchCatalog: await previewSearchCatalogIn(
								snapshot.db,
								scope,
								deployments,
							),
						}
					: {},
				projectSpace: previewProjectSpace(
					resolvePreviewDeploymentTarget(deployments),
				),
				target,
				held: target === null ? null : await holdTargetFacts(snapshot, target),
				/* Web Apps' address search rests on the Geocoder plan feature,
				 * which only a person's confirmation tells Nova about. */
				geocoder:
					target !== null &&
					(await planFeatureConfirmedOn(snapshot, target, "geocoder")),
			};
		});
	if (target === null || held === null)
		return { projectSpace, targetFacts: null, ...search };
	const facts = targetFactsOf(held);
	const androidAppLabels =
		facts === null ? undefined : targetAndroidAppLabels(facts.uiText);
	return {
		projectSpace,
		...search,
		targetFacts:
			facts === null
				? null
				: {
						...(androidAppLabels !== undefined && { androidAppLabels }),
						...(geocoder && { geocoderConfirmed: true as const }),
						fuzzyListSearch:
							facts.profileProperties["cc-fuzzy-search-enabled"] === "yes",
						markRequiredQuestions:
							facts.profileProperties[
								"cc-label-required-questions-with-asterisk"
							] === "yes",
					},
	};
}

/**
 * `readPreviewDeploymentAnswer` for an answer that must not fail with it: the
 * builder page's first render, and the answer to a publish or a refresh whose
 * write has already landed. A fault is logged once and gives `null`, which is
 * no answer: the page seeds Nova's own values until the stream's
 * connect-time read announces the real ones, and a tab handed `null` keeps
 * what it holds until the stream's deployment lane, which the write poked,
 * brings the new answer.
 */
export async function previewDeploymentAnswerFor(
	scope: DeploymentScope,
): Promise<PreviewDeploymentAnswer | null> {
	try {
		return await readPreviewDeploymentAnswer(scope);
	} catch (error) {
		log.warn("[deployment] preview deployment answer unavailable", {
			appId: scope.appId,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
}
