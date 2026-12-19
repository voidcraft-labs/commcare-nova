/**
 * Works out each pressed search's device values on the session, as the
 * device does when it sends the request, and records them on the module's
 * search (`PreviewSearchState.deviceValues`).
 *
 * It sits beside the case database and lookup providers, above every
 * screen, so a search's values are worked out from its Search press however
 * the worker moves on: Results leaving before they are in doesn't stop them,
 * and nothing works them out later, after a claim has changed the device's
 * cases. The module's Results and forms wait for this record
 * (`useSubmittedSearchDeviceValues`'s `waitsForRecord`).
 */
"use client";

import { useLayoutEffect, useState } from "react";
import type { BlueprintDoc } from "@/lib/domain";
import { usePreviewMenuSource } from "@/lib/preview/hooks/usePreviewMenuSource";
import {
	usePreviewSearchesAwaitingDeviceValues,
	useRecordPreviewSearchDeviceValues,
	useSetPreviewSearchRevision,
} from "@/lib/session/hooks";
import type { SearchAwaitingDeviceValues } from "@/lib/session/previewSearchState";
import { usePreviewSearchConfiguration } from "../searchConfigurationContext";
import { useCompletedStandingSearchAnswers } from "./usePreviewStandingSearch";
import {
	useCaseListStepSession,
	useSubmittedSearchDeviceValues,
} from "./useSearchCsqlRuntime";

export function SearchDeviceValuesRecorder() {
	const { facts, catalog } = usePreviewSearchConfiguration();
	const setRevision = useSetPreviewSearchRevision();
	const revision = catalog === null ? undefined : facts.revision;
	useLayoutEffect(() => setRevision(revision), [setRevision, revision]);
	const awaiting = usePreviewSearchesAwaitingDeviceValues();
	const { doc } = usePreviewMenuSource();
	const earlierSearchAnswers = useCompletedStandingSearchAnswers(
		doc,
		awaiting.length > 0,
	);
	return (
		<>
			{awaiting.map((search) => (
				<SearchDeviceValuesJob
					key={`${search.moduleUuid}\u0000${search.submission}`}
					doc={doc}
					earlierSearchAnswers={earlierSearchAnswers}
					search={search}
				/>
			))}
		</>
	);
}

function SearchDeviceValuesJob({
	doc,
	earlierSearchAnswers,
	search,
}: {
	readonly doc: BlueprintDoc;
	readonly earlierSearchAnswers: ReturnType<
		typeof useCompletedStandingSearchAnswers
	>;
	readonly search: SearchAwaitingDeviceValues;
}) {
	const record = useRecordPreviewSearchDeviceValues();
	const moduleUuid = doc.modules[search.moduleUuid]?.uuid;
	const stepSession = useCaseListStepSession(doc, moduleUuid);
	/* A navigation change must not swap earlier answers while this
	 * submission waits for the device's cases or lookup tables. */
	const [request] = useState(() => ({
		submission: {
			key: search.submission,
			answers: new Map(Object.entries(search.answers)),
			openingSearch: search.automatic,
		},
		earlierSearchAnswers,
	}));
	useSubmittedSearchDeviceValues({
		doc,
		moduleUuid,
		...request,
		onWorkedOut: (key, values) => record(search.moduleUuid, key, values),
		sessionData: stepSession.data,
	});
	return null;
}
