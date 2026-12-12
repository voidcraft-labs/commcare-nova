// components/preview/shared/useColumnDisplayContext.ts
//
// The display context every running case-list surface projects its cells
// through: the Results list, the Quick Filter that has to match what
// those cells say, and the tile pinned above a module's forms. One
// derivation, so option labels, calculated temporal semantics, and the
// current day can never differ between two surfaces showing one case.

"use client";
import { useMemo } from "react";
import {
	useBuilderLanguage,
	useLocalizedValues,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { useEffectiveCaseTypes } from "@/lib/doc/hooks/useCaseTypes";
import { useExpressionLookupTypes } from "@/lib/doc/hooks/useExpressionSlotContext";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import { workerOutputOverrides } from "@/lib/doc/localizationWorkspace";
import type {
	BlueprintDoc,
	CaseListConfig,
	CaseProperty,
	Column,
	Uuid,
} from "@/lib/domain";
import { caseImageView } from "@/lib/domain/caseImageFiles";
import type { CaseQueryReading } from "@/lib/domain/expression/temporalType";
import { searchResultDetailColumns } from "@/lib/domain/searchResultDetail";
import {
	type CalculatedTemporalType,
	type ColumnDisplayContext,
	calculatedColumnContext,
	resolveCalculatedTemporalType,
} from "@/lib/preview/columnDisplay";
import { workerCaseImageFile } from "@/lib/preview/engine/caseImageFile";
import {
	columnOutputWording,
	projectLocalizedCaseProperties,
	relatedColumnProperties,
} from "@/lib/preview/localizedCaseProperties";
import { previewPlatformRules } from "@/lib/preview/platform";
import {
	usePreviewPlatform,
	usePreviewPlatformRules,
} from "@/lib/session/hooks";
import { useLocalCalendarDay } from "@/lib/ui/hooks/useLocalCalendarDay";

/**
 * `fallbackProperties` covers the window where the effective view has no
 * entry for the module's case type yet; the materializable catalog the
 * caller already holds is the closest honest stand-in.
 */
export function useColumnDisplayContext(
	config: CaseListConfig | undefined,
	currentCaseType: string | undefined,
	fallbackProperties: readonly CaseProperty[],
	owner: {
		readonly doc: BlueprintDoc;
		readonly moduleUuid: Uuid;
		readonly searchOutput?: boolean;
		readonly completedSearch?: boolean;
		/** Which rows the surface shows: the device's cases or HQ's
		 *  results rows. The read decides it, never the module. */
		readonly reading: CaseQueryReading["columns"];
	},
): ColumnDisplayContext & {
	readonly recordCalculatedTemporalTypes: ColumnDisplayContext["calculatedTemporalTypes"];
	readonly detailWording: Pick<
		ColumnDisplayContext,
		| "columnProperties"
		| "imageDescription"
		| "imageFile"
		| "caseImagePresentation"
	>;
} {
	const {
		labelMarkdown: markdownRendering,
		caseLocationDetail,
		readsCaseImageDescriptions,
	} = usePreviewPlatformRules();
	const effectiveCaseTypes = useEffectiveCaseTypes();
	const effectiveCaseType = effectiveCaseTypes.find(
		(candidate) => candidate.name === currentCaseType,
	);
	const localizedValues = useLocalizedValues();
	const { language, profileUuid } = useBuilderLanguage();
	const platform = usePreviewPlatform();
	const caseProperties = useMemo(
		() =>
			projectLocalizedCaseProperties(
				currentCaseType,
				effectiveCaseType?.properties ?? fallbackProperties,
				localizedValues,
			),
		[
			currentCaseType,
			effectiveCaseType?.properties,
			fallbackProperties,
			localizedValues,
		],
	);
	const relatedProperties = useMemo(
		() =>
			relatedColumnProperties(
				config,
				currentCaseType,
				effectiveCaseTypes,
				localizedValues,
			),
		[config, currentCaseType, effectiveCaseTypes, localizedValues],
	);
	const { searchOutput = false } = owner;
	const explicitValues = useMemo(
		() => workerOutputOverrides(owner.doc, language),
		[owner.doc, language],
	);
	const [rowWording, detailWording] = useMemo(() => {
		const file = workerCaseImageFile(
			owner.doc,
			language,
			profileUuid,
			platform,
		);
		return [false, true].map((detail) => ({
			...columnOutputWording(
				config,
				currentCaseType,
				effectiveCaseTypes,
				caseProperties,
				relatedProperties,
				explicitValues,
				searchOutput,
				detail,
			),
			...(previewPlatformRules(platform).addressedMedia === "media-mount" && {
				caseImagePresentation: detail ? ("detail" as const) : ("row" as const),
			}),
			imageFile: (
				row: Parameters<typeof file>[0],
				column: NonNullable<Parameters<typeof file>[2]>,
			) => file(row, caseImageView(searchOutput, detail), column),
		}));
	}, [
		owner.doc,
		language,
		profileUuid,
		platform,
		config,
		currentCaseType,
		effectiveCaseTypes,
		caseProperties,
		relatedProperties,
		explicitValues,
		searchOutput,
	]);
	const today = useLocalCalendarDay();
	const projectProse = useProseProjection();
	const lookupTypes = useExpressionLookupTypes();
	const { doc, moduleUuid, reading: columnsReading, completedSearch } = owner;
	const { calculatedTemporalTypes, recordCalculatedTemporalTypes } =
		useMemo(() => {
			const recordCalculatedTemporalTypes = new Map<
				Column["uuid"],
				CalculatedTemporalType
			>();
			const menu = doc.modules[moduleUuid];
			const results =
				completedSearch && menu
					? new Set(
							searchResultDetailColumns(doc, menu, platform).map(
								({ columnUuid }) => columnUuid,
							),
						)
					: undefined;
			const calculatedTemporalTypes = results?.size
				? new Map<Column["uuid"], CalculatedTemporalType>()
				: recordCalculatedTemporalTypes;
			const resolve = (
				column: Extract<Column, { kind: "calculated" }>,
				result: boolean,
			) => {
				const context = calculatedColumnContext(
					doc,
					moduleUuid,
					column,
					lookupTypes,
					result,
				);
				if (context === undefined)
					throw new Error(
						"The calculated column has no owning expression slot.",
					);
				return resolveCalculatedTemporalType(column, context, columnsReading);
			};
			for (const column of config?.columns ?? []) {
				if (column.kind !== "calculated") continue;
				const record = resolve(column, false);
				if (record) recordCalculatedTemporalTypes.set(column.uuid, record);
				if (calculatedTemporalTypes === recordCalculatedTemporalTypes) continue;
				const shown =
					results?.has(column.uuid) && column.searchResultCalculation
						? resolve(column, true)
						: record;
				if (shown) calculatedTemporalTypes.set(column.uuid, shown);
			}
			return { calculatedTemporalTypes, recordCalculatedTemporalTypes };
		}, [
			config,
			doc,
			moduleUuid,
			lookupTypes,
			columnsReading,
			completedSearch,
			platform,
		]);
	return useMemo(
		() => ({
			...rowWording,
			detailWording,
			language,
			markdownRendering,
			caseLocationDetail,
			readsCaseImageDescriptions,
			calculatedTemporalTypes,
			recordCalculatedTemporalTypes,
			caseProperties,
			relatedProperties,
			today,
			reading: columnsReading,
			projectProse,
		}),
		[
			rowWording,
			detailWording,
			language,
			markdownRendering,
			caseLocationDetail,
			readsCaseImageDescriptions,
			calculatedTemporalTypes,
			recordCalculatedTemporalTypes,
			caseProperties,
			relatedProperties,
			today,
			columnsReading,
			projectProse,
		],
	);
}
