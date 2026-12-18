import "server-only";

import { z } from "zod";
import {
	CaseNotFoundError,
	ViewerTimeZoneUnreadableError,
} from "@/lib/case-store";
import { CaseSearchUnavailableError } from "@/lib/case-store/searchRequest";
import type { SearchClaimSelection } from "@/lib/case-store/store";
import { AppAccessError } from "@/lib/db/appAccess";
import {
	caseSelectionMaximum,
	effectiveCaseSearchConfig,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { unreadableViewerTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import { menuWithInheritedCaseSettings } from "@/lib/domain/listedForms";
import type { PreviewMenuCaseSelection } from "@/lib/session/types";
import { previewMenuCaseContext, previewMenuSourceOf } from "../menuProjection";
import { runningCaseMembershipQuery } from "./caseDataBindingHelpers";
import { reportUnexpectedActionError } from "./caseDataBindingTelemetry";
import type { ClaimSearchedCasesResult } from "./caseDataBindingTypes";
import {
	matchesSavedSearchRanges,
	savedRangeAnswers,
} from "./savedSearchRanges";
import {
	readSearchAnswerKey,
	searchDraftKey,
	searchDraftPart,
} from "./searchDraftKeys";
import { isPromptObservation } from "./searchPromptObservations";
import { serverPreviewDataRefusalOf } from "./serverDataRefusal";
import {
	type ServerSearchRequest,
	type ServerSearchWorld,
	serverRecordsRead,
} from "./serverSearchRead";

const recordIds = z
	.array(z.string().min(1).max(255))
	.min(1)
	.max(100)
	.refine((ids) => new Set(ids).size === ids.length);
const workerAnswers = z.array(
	z.strictObject({ name: z.string().min(1), value: z.string() }),
);
export const searchClaimInputSchema = z.strictObject({
	moduleUuid: uuidSchema,
	answers: workerAnswers,
	defaultSearch: z.literal(true).optional(),
});
export const searchClaimSourceSchema = searchClaimInputSchema.extend({
	caseIds: recordIds,
});
export type SearchClaimSource = z.infer<typeof searchClaimSourceSchema>;
export const claimPriorSelectionsSchema = z.array(
	searchClaimSourceSchema.extend({
		answers: workerAnswers.optional(),
	}),
);
export type ClaimPriorSelection = z.infer<
	typeof claimPriorSelectionsSchema
>[number];

export class SearchChoiceUnavailable extends Error {
	constructor() {
		super(
			"These records are no longer available from this search. Search again to choose the records to open.",
		);
	}
}

/** A viewer turned away by the write fence can ask for edit access.
 * Keep any other access refusal indistinguishable from a missing app. */
export function claimAccessRefusal(err: AppAccessError, viewerMessage: string) {
	return {
		kind: "refused" as const,
		message:
			err.reason === "insufficient_role" ? viewerMessage : "App not found.",
	};
}

/** A worker needs the same answer whether a menu or a form asked for the case. */
export function searchClaimFailure(
	err: unknown,
	appId: string,
): ClaimSearchedCasesResult {
	const refusal = serverPreviewDataRefusalOf(err);
	if (refusal) return { kind: "refused", message: refusal.message };
	if (
		err instanceof SearchChoiceUnavailable ||
		err instanceof CaseSearchUnavailableError
	)
		return { kind: "refused", message: err.message };
	if (err instanceof CaseNotFoundError)
		return {
			kind: "case-gone",
			message:
				"This case is no longer available from this search. Search again to see the records you can open.",
		};
	if (err instanceof AppAccessError)
		return claimAccessRefusal(
			err,
			"Opening a case from a search claims it for the worker, which writes to the app's case data, and a viewer of this Project can't write there. A Project admin can give you edit access.",
		);
	if (err instanceof ViewerTimeZoneUnreadableError)
		return {
			kind: "refused",
			message: unreadableViewerTimeZoneMessage(err.reported),
		};
	reportUnexpectedActionError("claimSearchedCases", err, { appId });
	return {
		kind: "refused",
		message: "Couldn't open this case. Try again in a moment.",
	};
}

type SearchClaimMembership = SearchClaimSelection & {
	readonly prerequisiteModule?: Uuid;
};

/** Each choice carries the complete submission that produced its Results.
 * The committed screen determines which answers a worker could change. */
async function selectionMembership(
	world: ServerSearchWorld,
	source: ClaimPriorSelection,
	prior: boolean,
	formEntry?: ServerSearchRequest["formEntry"],
): Promise<SearchClaimMembership> {
	/* A menu listing another menu's forms keeps its own Search and takes its
	 * case type and selection from that menu. */
	const mod = menuWithInheritedCaseSettings(world.doc, source.moduleUuid);
	if (!mod?.caseType || source.caseIds.length > caseSelectionMaximum(mod))
		throw new SearchChoiceUnavailable();
	const searching = source.answers !== undefined;
	const search = searching ? effectiveCaseSearchConfig(mod) : undefined;
	if (searching && (!search || (formEntry && search.formsReadSearch)))
		throw new SearchChoiceUnavailable();
	const submittedForChoice = searching && !source.defaultSearch;
	const answers = submittedForChoice ? source.answers : undefined;
	const fields = mod.caseListConfig?.searchInputs ?? [];
	const names = new Set(fields.map(({ name }) => name));
	const submitted = new Map(
		source.answers?.map(({ name, value }) => [
			readSearchAnswerKey(name, names),
			value,
		]),
	);
	if (source.answers && submitted.size !== source.answers.length)
		throw new SearchChoiceUnavailable();
	const observations = new Map(
		[...submitted].filter(([key]) => isPromptObservation(key)),
	);
	// A browser opening captures the answer at the time Search was opened.
	// Keep just those signed fields, so a later clock or lookup change cannot
	// change the query or authorize other caller-supplied defaults.
	const openedRanges = new Map<Uuid, Record<string, string>>();
	for (const [key, receipt] of submitted) {
		const part = searchDraftPart(key);
		if (part?.part !== "opening") continue;
		const field = fields.find(({ name }) => name === part.name);
		if (!field || !submitted.has(searchDraftKey(part.name, "starting")))
			throw new SearchChoiceUnavailable();
		openedRanges.set(field.uuid, {
			...savedRangeAnswers(part.name, submitted),
			[key]: receipt,
		});
	}
	if (
		openedRanges.size &&
		!matchesSavedSearchRanges(
			{
				appId: world.appId,
				moduleUuid: source.moduleUuid,
				caseType: mod.caseType,
				viewerTimeZone: world.timeZone,
			},
			{
				scope: { projectId: world.projectId },
				identity: world.identity,
				device: world.device,
				blueprint: world.doc,
			},
			fields,
			submitted,
		)
	)
		throw new SearchChoiceUnavailable();
	const prepared = await serverRecordsRead(
		world,
		{
			moduleUuid: source.moduleUuid,
			answers,
			formEntry,
			submittedForChoice,
			openedRanges,
			...(observations.size && { promptObservations: observations }),
		},
		() => new SearchChoiceUnavailable(),
	);
	if (
		!prepared.read ||
		prepared.refusal ||
		searching !== prepared.searched ||
		(source.defaultSearch === true && !prepared.search.defaultSearch) ||
		(searching &&
			(!prepared.search.hasSubmitted ||
				!prepared.read.searchPopulation?.request)) ||
		(!searching && !prepared.read.restoreScope)
	)
		throw new SearchChoiceUnavailable();
	// Recheck generated values for every submitted Search, including a
	// parent choice or an inline Search. A pending form datum also keeps
	// the opening answers of a default Search.
	if (
		(formEntry || submittedForChoice || observations.size) &&
		source.answers
	) {
		const values = prepared.search.inputValues;
		if (
			submitted.size !== values.size ||
			[...values].some(([key, value]) => submitted.get(key) !== value)
		)
			throw new SearchChoiceUnavailable();
	}
	return {
		query: runningCaseMembershipQuery(prepared.read),
		caseIds: source.caseIds,
		...(prior && { prerequisite: true, prerequisiteModule: source.moduleUuid }),
	};
}

export function searchClaimSelection(
	world: ServerSearchWorld,
	source: SearchClaimSource,
	formEntry?: ServerSearchRequest["formEntry"],
) {
	return selectionMembership(world, source, false, formEntry);
}

/** Reconstruct only the menu selections that supply an entry's earlier datums.
 * A parent may have come from its own completed search and need not be in the
 * restore yet. Every parent is checked against its own list in the claim's
 * transaction, even when the post itself claims only the child. */
export async function searchClaimMemberships(
	world: ServerSearchWorld,
	sources: readonly SearchClaimSource[],
	prior: readonly ClaimPriorSelection[],
	sealedSource?: Omit<SearchClaimSource, "caseIds">,
): Promise<SearchClaimMembership[]> {
	const priorByMenu = new Map(
		prior.map((source) => [source.moduleUuid, source]),
	);
	if (priorByMenu.size !== prior.length) throw new SearchChoiceUnavailable();
	const supplied: Record<string, PreviewMenuCaseSelection> =
		Object.create(null);
	for (const source of prior) {
		const module = menuWithInheritedCaseSettings(world.doc, source.moduleUuid);
		if (module?.caseType)
			supplied[source.moduleUuid] = {
				caseType: module.caseType,
				cases: source.caseIds.map((caseId) => ({ caseId })),
			};
	}
	const selections: Record<string, PreviewMenuCaseSelection> =
		Object.create(null);
	const memberships: SearchClaimMembership[] = [];
	const visiting = new Set<Uuid>();
	const parents = async (moduleUuid: Uuid) => {
		if (visiting.has(moduleUuid)) throw new SearchChoiceUnavailable();
		visiting.add(moduleUuid);
		const frame = previewMenuCaseContext(
			previewMenuSourceOf(world.doc),
			moduleUuid,
			supplied,
		);
		if (frame.requiredParentCase) throw new SearchChoiceUnavailable();
		const id = frame.parentModuleUuid;
		if (id && !selections[id]) {
			const source = priorByMenu.get(id);
			if (!source) throw new SearchChoiceUnavailable();
			await parents(id);
			memberships.push(
				await selectionMembership({ ...world, selections }, source, true),
			);
			selections[id] = supplied[id];
		}
		visiting.delete(moduleUuid);
	};
	for (const source of sources) {
		await parents(source.moduleUuid);
		memberships.push(
			await searchClaimSelection({ ...world, selections }, source),
		);
	}
	if (sealedSource) {
		await parents(sealedSource.moduleUuid);
		memberships.push(
			await searchClaimSelection(
				{ ...world, selections },
				{ ...sealedSource, caseIds: [] },
			),
		);
	}
	return memberships;
}
