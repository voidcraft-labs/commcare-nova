"use client";

import { useMemo } from "react";
import { useAppStructure } from "@/lib/doc/hooks/useAppStructure";
import { previewSessionValues } from "@/lib/preview/engine/identity";
import { previewLeafAsksParentCase } from "@/lib/preview/engine/parentCaseSelection";
import { withNavigationWidth } from "@/lib/preview/engine/previewDevice";
import type { PreviewScreen } from "@/lib/preview/engine/types";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import { useNavigationDeviceCases } from "@/lib/preview/engine/useNavigationDeviceCases";
import {
	previewMenuCaseContext,
	previewModuleVisibility,
	previewRoutingModuleVisibility,
} from "@/lib/preview/menuProjection";
import { previewRunningScreenForLocation } from "@/lib/preview/screenProjection";
import type { Location } from "@/lib/routing/types";
import {
	useEditMode,
	usePreviewDevice,
	usePreviewEntryPointLaunch,
	usePreviewMenuCaseSelections,
	usePreviewParentCaseRequest,
	usePreviewTaskContinuation,
} from "@/lib/session/hooks";
import { continuesPreviewCommand } from "../taskContinuation";
import { usePreviewMenuSource } from "./usePreviewMenuSource";
import { useSelectedPreviewIdentityState } from "./useSelectedPreviewIdentity";

/**
 * Project a URL location through the same running-menu and case-admission
 * rules everywhere that needs to describe the visible preview screen.
 */
export function usePreviewScreenForLocation(loc: Location): PreviewScreen {
	const { moduleOrder, formOrder } = useAppStructure();
	const menuSource = usePreviewMenuSource();
	const mode = useEditMode();
	const endpointLaunch = usePreviewEntryPointLaunch();
	const bypass =
		mode === "preview" &&
		endpointLaunch?.ignoreDisplayConditions === true &&
		JSON.stringify(endpointLaunch.location) === JSON.stringify(loc);
	const menuCaseSelections = usePreviewMenuCaseSelections();
	const parentRequest = usePreviewParentCaseRequest();
	const continuation = usePreviewTaskContinuation();
	const continuesExistingTask =
		mode === "preview" && continuesPreviewCommand(continuation, loc);
	const identityState = useSelectedPreviewIdentityState();
	const identity =
		identityState.kind === "ready" ? identityState.identity : null;
	const device = usePreviewDevice();
	const session = useMemo(
		() => previewSessionValues(identity, withNavigationWidth(device)),
		[identity, device],
	);
	const lookup = usePreviewLookupStatus();
	const deviceCases = useNavigationDeviceCases(menuSource.caseTypes);
	const moduleVisibility = useMemo(
		() =>
			previewRoutingModuleVisibility(
				menuSource.doc,
				previewModuleVisibility(menuSource.doc, {
					authoring: mode === "edit" || bypass,
					session,
					lookup,
					deviceCases,
				}),
			),
		[lookup, menuSource, mode, session, bypass, deviceCases],
	);
	const atCaseRecord = loc.kind === "cases" && loc.caseId !== undefined;
	const directRunningModuleUuid =
		(mode === "preview" || atCaseRecord) &&
		loc.kind !== "home" &&
		loc.kind !== "app-setup" &&
		loc.kind !== "project-data" &&
		loc.kind !== "module" &&
		loc.kind !== "module-condition"
			? loc.moduleUuid
			: undefined;
	const leafFormUuid = "formUuid" in loc ? loc.formUuid : undefined;
	/* A leaf whose entry chooses the parent case enters through its module,
	 * which asks for it; a registration or a survey opens without one
	 * (`parentCaseSelection.ts::previewLeafAsksParentCase`). */
	const requiredCaseAdmissionModuleUuid = useMemo(() => {
		if (continuesExistingTask) return undefined;
		if (directRunningModuleUuid === undefined) return undefined;
		const selectingFor =
			parentRequest?.selectingModuleUuid === directRunningModuleUuid
				? parentRequest.returnModuleUuids.at(-1)
				: undefined;
		return previewMenuCaseContext(
			menuSource,
			directRunningModuleUuid,
			menuCaseSelections,
			selectingFor,
		).requiredParentCase &&
			(selectingFor !== undefined ||
				previewLeafAsksParentCase(
					menuSource.doc,
					directRunningModuleUuid,
					leafFormUuid,
				))
			? directRunningModuleUuid
			: undefined;
	}, [
		directRunningModuleUuid,
		leafFormUuid,
		menuCaseSelections,
		menuSource,
		parentRequest,
		continuesExistingTask,
	]);

	return useMemo(
		() =>
			previewRunningScreenForLocation({
				loc,
				mode,
				doc: menuSource.doc,
				moduleOrder,
				modules: menuSource.modules,
				formOrder,
				moduleVisibility,
				...(requiredCaseAdmissionModuleUuid !== undefined && {
					requiredCaseAdmissionModuleUuid,
				}),
				continuesExistingTask,
			}),
		[
			loc,
			mode,
			moduleOrder,
			menuSource.modules,
			menuSource.doc,
			formOrder,
			moduleVisibility,
			requiredCaseAdmissionModuleUuid,
			continuesExistingTask,
		],
	);
}
