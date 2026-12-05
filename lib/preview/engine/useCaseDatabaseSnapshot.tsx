"use client";

import { memo, type ReactNode, useLayoutEffect, useMemo } from "react";
import { useReconcilerContext } from "@/lib/collab/context";
import { useBlueprintDocEq } from "@/lib/doc/hooks/useBlueprintDoc";
import {
	type BlueprintDoc,
	effectivePostSubmit,
	isDeviceCaseOptionsSource,
	isOrdinaryCaseSearchConfig,
	materializableCaseTypes,
	moduleUuidOfForm,
	proseSurfaceReads,
	USERCASE_CASE_TYPE,
} from "@/lib/domain";
import { slotContext } from "@/lib/domain/expression/context";
import { entrySelectionSettings } from "@/lib/domain/formEntryCases";
import { expressionSlotValues } from "@/lib/domain/referenceSlots";
import { useCaseDatabaseRevision } from "@/lib/preview/hooks/caseDataInvalidation";
import { useRestoreScopeKey } from "@/lib/preview/hooks/useRestoreScopeKey";
import {
	useAccessPhase,
	useAppId,
	usePreviewDevice,
	usePreviewPersonaUuid,
	useProjectScopeEpoch,
} from "@/lib/session/hooks";
import { useEngineController } from "../hooks/useEngineController";
import { useReloadableResource } from "../hooks/useReloadableResource";
import { loadCaseDatabaseSnapshotAction } from "./caseDataBinding";
import type { CaseDatabaseControllerState } from "./engineController";
import {
	appReadsPlaces,
	expressionReadsCaseDatabase,
} from "./expressionCaseReads";
import { moduleFirstMenuCases } from "./frameLanding";
import { previewDeviceKey } from "./previewDevice";
import { moduleSearchReadsCaseDatabase } from "./searchCsqlRuntime";
import {
	searchChoicesReadRestoredCases,
	searchConstraintsReadRestoredCases,
	searchDefaultsReadRestoredCases,
} from "./searchExpressionEvaluation";
import type { CaseDatabaseSnapshot } from "./xpathInstances";

type CaseDatabaseState =
	| { readonly kind: "idle" }
	| { readonly kind: "loading" }
	| {
			readonly kind: "data";
			readonly token: string;
			readonly snapshot: CaseDatabaseSnapshot;
	  }
	| { readonly kind: "error"; readonly token: string };

interface CaseDatabaseRequirements {
	readonly required: boolean;
	readonly caseTypes: readonly string[];
	/** The snapshot carries the worker's `locations` fixture: some form reads
	 * places (`expressionCaseReads.ts::appReadsPlaces`). */
	readonly places: boolean;
}

const CaseDatabaseResourceBoundary = memo(
	function CaseDatabaseResourceBoundary({
		state,
		children,
	}: {
		readonly state: "idle" | "loading" | "ready" | "error";
		readonly children: ReactNode;
	}) {
		return (
			<>
				<span
					hidden
					aria-hidden="true"
					data-builder-resource="case-database"
					data-state={state}
				/>
				{children}
			</>
		);
	},
);

/** Canonical carrier scan shared by the hook and focused contract tests. A
 * session-only form-link reference must load casedb even when no form bind
 * reads it, because links execute after submission against the same device
 * instance world. */
export function caseDatabaseRequirements(
	doc: BlueprintDoc,
): CaseDatabaseRequirements {
	const explicitReference = [
		...Object.values(doc.fields).map((field) => ({
			entity: "field" as const,
			uuid: field.uuid,
		})),
		...Object.values(doc.forms).map((form) => ({
			entity: "form" as const,
			uuid: form.uuid,
		})),
	].some((owner) =>
		expressionSlotValues(doc, owner).some(
			({ ref, expression }) =>
				(ref.slot === "form_entry_value" ||
					ref.slot === "form_selection_source" ||
					slotContext(doc, ref, new Map())?.ruleSet === "form") &&
				expressionReadsCaseDatabase(expression, doc),
		),
	);
	// Prose has typed references too, but deliberately is not an XPath carrier.
	// Labels, hints, help and inline choices must load the same structural cases
	// as calculations; literal text that resembles a hashtag is not a read.
	const proseReference = Object.values(doc.fields).some((field) =>
		proseSurfaceReads(field, doc).some((read) =>
			read.template?.parts.some(
				(part) =>
					part.kind === "case-ref" ||
					part.kind === "user-ref" ||
					part.kind === "user-property-ref",
			),
		),
	);
	/* Menu display conditions are navigation XPath, not form XPath, so the
	 * scan above passes over them; one that reads the device's cases (a
	 * worker property, a case-first form's chosen case) waits on the same
	 * snapshot (`displayConditionEvaluation.ts`). */
	const navigationReference = [
		...Object.values(doc.modules),
		...Object.values(doc.forms),
	].some(
		(item) =>
			(item.displayCondition !== undefined &&
				expressionReadsCaseDatabase(item.displayCondition, doc)) ||
			(item.badge?.kind === "calculation" &&
				expressionReadsCaseDatabase(item.badge.expression, doc)),
	);
	/* A search's runtime pieces are worked out on the device before it sends
	 * them (`searchCsqlRuntime.ts::evaluateSearchCsqlRuntime`); one that reads
	 * the device's cases waits on the same snapshot. */
	const searchReference = Object.values(doc.modules).some((module) => {
		const condition = isOrdinaryCaseSearchConfig(module.caseSearchConfig)
			? module.caseSearchConfig.searchButtonDisplayCondition
			: undefined;
		const inputs = module.caseListConfig?.searchInputs ?? [];
		return (
			(condition !== undefined &&
				expressionReadsCaseDatabase(condition, doc)) ||
			moduleSearchReadsCaseDatabase(module) ||
			searchConstraintsReadRestoredCases(inputs) ||
			searchDefaultsReadRestoredCases(inputs) ||
			searchChoicesReadRestoredCases(inputs)
		);
	});
	const listActionReference = Object.values(doc.modules).some((module) => {
		const action = module.caseListRegistrationForm;
		return (
			action?.kind === "always" &&
			action.showWhen?.kind === "condition" &&
			expressionReadsCaseDatabase(action.showWhen.condition, doc)
		);
	});
	const lookupReference = Object.values(doc.modules).some((module) =>
		expressionSlotValues(doc, { entity: "module", uuid: module.uuid }).some(
			({ ref, expression }) =>
				ref.slot === "device_lookup_extra_value" &&
				expressionReadsCaseDatabase(expression, doc),
		),
	);
	/* After-submit routing can carry an existing case, select an unchanged
	 * related case, or walk an unchanged ancestor even when none of its authored
	 * XPath mentions `instance('casedb')`. The transaction patch contains only
	 * affected rows, so linked tasks and Previous in case-bearing apps need the entry-time
	 * device snapshot as its baseline. A form with destinations pushes
	 * frames that may carry a case, and its otherwise may be Previous; a form
	 * without them reads its after-submit destination. */
	const hasAfterSubmitTask = Object.values(doc.forms).some((form) => {
		if (form.formLinks !== undefined) return true;
		const destination = effectivePostSubmit(doc, form.uuid);
		if (destination === "previous") return true;
		if (destination !== "module" && destination !== "parentMenu") return false;
		const module = moduleUuidOfForm(doc, form.uuid);
		const target =
			module &&
			(destination === "parentMenu"
				? doc.modules[module]?.parentModuleUuid
				: module);
		return target !== undefined && moduleFirstMenuCases(doc, target).length > 0;
	});
	const hasCaseBearingModule = Object.values(doc.modules).some(
		(module) => module.caseType !== undefined,
	);
	const caseChoices = Object.values(doc.fields).some(
		(field) =>
			(field.kind === "single_select" || field.kind === "multi_select") &&
			isDeviceCaseOptionsSource(field.optionsSource),
	);
	const entryRecords = Object.values(doc.forms).some(
		(form) => entrySelectionSettings(form)?.length,
	);
	const required =
		doc.appSettings.caseSharing === true ||
		entryRecords ||
		caseChoices ||
		explicitReference ||
		proseReference ||
		navigationReference ||
		listActionReference ||
		searchReference ||
		lookupReference ||
		(hasAfterSubmitTask && hasCaseBearingModule);
	const caseTypes = required
		? [
				...materializableCaseTypes(doc).map((caseType) => caseType.name),
				USERCASE_CASE_TYPE,
			].sort()
		: [];
	return { required, caseTypes, places: required && appReadsPlaces(doc) };
}

function sameRequirements(
	left: CaseDatabaseRequirements,
	right: CaseDatabaseRequirements,
): boolean {
	return (
		left.required === right.required &&
		left.places === right.places &&
		left.caseTypes.length === right.caseTypes.length &&
		left.caseTypes.every(
			(caseType, index) => right.caseTypes[index] === caseType,
		)
	);
}

/** Select only the facts that control the expensive device snapshot. The
 * server re-reads the committed blueprint; the client scan merely avoids
 * loading every case row for an app whose forms never address casedb. */
function useCaseDatabaseRequirements(): CaseDatabaseRequirements {
	return useBlueprintDocEq(caseDatabaseRequirements, sameRequirements);
}

/** Installs one device-scoped casedb snapshot on the long-lived form-engine
 * controller. It follows worker assignment, Project scope, and every affected
 * case-type invalidation; the action independently reauthorizes each read. */
export function PreviewCaseDatabaseProvider({
	children,
}: {
	children: ReactNode;
}) {
	const controller = useEngineController();
	const appId = useAppId();
	const accessPhase = useAccessPhase();
	const scopeEpoch = useProjectScopeEpoch();
	const personaUuid = usePreviewPersonaUuid();
	const device = usePreviewDevice();
	const deviceKey = previewDeviceKey(device);
	const restoreScopeKey = useRestoreScopeKey(personaUuid);
	const reconciler = useReconcilerContext();
	const runtimeScopeId = reconciler?.projectScopeId ?? "provider-light";
	const requirements = useCaseDatabaseRequirements();
	const caseRevision = useCaseDatabaseRevision(appId, requirements.caseTypes);

	const reloadToken = useMemo(
		() =>
			[
				runtimeScopeId,
				String(scopeEpoch),
				appId ?? "",
				accessPhase,
				personaUuid ?? "me",
				deviceKey,
				restoreScopeKey,
				requirements.caseTypes.join(","),
				requirements.places ? "places" : "",
				caseRevision,
			].join("\u0000"),
		[
			runtimeScopeId,
			scopeEpoch,
			appId,
			accessPhase,
			personaUuid,
			deviceKey,
			restoreScopeKey,
			requirements.caseTypes,
			requirements.places,
			caseRevision,
		],
	);

	const { state, reload } = useReloadableResource<CaseDatabaseState>({
		prepare: () => {
			if (
				!requirements.required ||
				appId === undefined ||
				accessPhase !== "authorized"
			) {
				return { notReady: { kind: "idle" } };
			}
			const selectedAppId = appId;
			return {
				fetch: async () => {
					const result = await loadCaseDatabaseSnapshotAction(
						selectedAppId,
						personaUuid,
						requirements.places,
						device,
					);
					return result.kind === "data"
						? { kind: "data", token: reloadToken, snapshot: result.snapshot }
						: { kind: "error", token: reloadToken };
				},
			};
		},
		loading: { kind: "loading" },
		toError: () => ({ kind: "error", token: reloadToken }),
		keepStale: (previous) => previous.kind === "data",
		reloadToken,
	});

	const controllerState = useMemo((): CaseDatabaseControllerState => {
		if (!requirements.required) return { required: false };
		if (
			accessPhase === "authorized" &&
			state.kind === "data" &&
			state.token === reloadToken
		) {
			return { required: true, status: "ready", snapshot: state.snapshot };
		}
		if (
			accessPhase === "authorized" &&
			state.kind === "error" &&
			state.token === reloadToken
		) {
			return { required: true, status: "error" };
		}
		return { required: true, status: "loading" };
	}, [accessPhase, reloadToken, requirements.required, state]);

	/* Descendant form activation uses passive effects. Commit the gate in a
	 * layout effect so it is installed before any descendant activation without
	 * mutating the long-lived controller during a render React may abandon. The
	 * setter semantic-compares states and changes controller state only on a
	 * material transition. */
	useLayoutEffect(() => {
		controller.setCaseDatabaseState(controllerState);
	}, [controller, controllerState]);
	/* A screen that waits on the device's cases offers a retry of a failed
	 * load through the controller (`useNavigationDeviceCases.ts`). */
	useLayoutEffect(() => {
		controller.setDeviceCaseDatabaseReload(reload);
		return () => controller.setDeviceCaseDatabaseReload(undefined);
	}, [controller, reload]);

	return (
		<CaseDatabaseResourceBoundary
			state={controllerState.required ? controllerState.status : "idle"}
		>
			{children}
		</CaseDatabaseResourceBoundary>
	);
}
