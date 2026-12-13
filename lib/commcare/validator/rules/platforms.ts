/**
 * Where an app runs, held at the commit gate: a structural feature the app
 * holds that reads unavailable on a platform it declares
 * (`lib/domain/platforms.ts`) is refused, one finding per use. Expression
 * leaves are the checker's (`platform-unavailable`, which keeps its slot's
 * code); this rule reads structural features.
 *
 * An app rule, scope-exempt, because a declaration change has no module or
 * form footprint and a scoped commit (adding a date-and-time question to one
 * form) must still meet it.
 */

import {
	type BlueprintDoc,
	declaredPlatforms,
	PLATFORM_FEATURE_IDS,
	type Platform,
	type PlatformFeatureUse,
	platformFeatureUses,
	platformRefusalMessage,
	unavailablePlatform,
} from "@/lib/domain";
import { generatedSearchChecks } from "../../generatedSearchWording";
import { type ValidationError, validationError } from "../errors";

/** A feature the app holds that reads unavailable on a platform it declares
 * (`lib/domain/platforms.ts`), one finding per use. Expression leaves are the
 * checker's (`platform-unavailable`); this rule reads structural features. */
export function platformFeatureAvailability(
	doc: BlueprintDoc,
): ValidationError[] {
	const platforms = declaredPlatforms(doc);
	const features = new Set(
		PLATFORM_FEATURE_IDS.filter(
			(id) => unavailablePlatform(id, platforms) !== undefined,
		),
	);
	if (features.size === 0) return [];
	return platformFeatureUses(doc, {
		features,
		structuralOnly: true,
		activeSearchValidationCaptions: (module) =>
			new Set(generatedSearchChecks(doc, module).keys()),
	}).map((use) => platformFeatureError(doc, use, platforms));
}

function platformFeatureError(
	doc: BlueprintDoc,
	use: PlatformFeatureUse,
	platforms: readonly Platform[],
): ValidationError {
	const platform = unavailablePlatform(use.feature, platforms);
	if (platform === undefined)
		throw new Error(
			`The platform rule found a use of ${use.feature}, which every platform this app declares runs. Ask platformFeatureUses only for features a declared platform can't run.`,
		);
	const base = { feature: use.feature, platform };
	const message = (subject: string) =>
		platformRefusalMessage({
			feature: use.feature,
			platform,
			platforms,
			subject,
		});
	const owner = use.owner;
	switch (owner.kind) {
		case "app":
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"app",
				message("This app"),
				{},
				{ ...base, connectRoles: doc.connectRoles.join(",") },
			);
		case "module": {
			const moduleName = doc.modules[owner.moduleUuid]?.name ?? "";
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"module",
				message(`Module "${moduleName}"`),
				{ moduleUuid: owner.moduleUuid, moduleName },
				base,
			);
		}
		case "form": {
			const moduleName = doc.modules[owner.moduleUuid]?.name ?? "";
			const formName = doc.forms[owner.formUuid]?.name ?? "";
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"form",
				message(`Form "${formName}"`),
				{
					moduleUuid: owner.moduleUuid,
					moduleName,
					formUuid: owner.formUuid,
					formName,
				},
				{ ...base, ...(use.site.kind === "slot" && { slot: use.site.slot }) },
			);
		}
		case "field": {
			const moduleName = doc.modules[owner.moduleUuid]?.name ?? "";
			const formName = doc.forms[owner.formUuid]?.name ?? "";
			const fieldId = doc.fields[owner.fieldUuid]?.id ?? "";
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"field",
				message(`Question "${fieldId}" in form "${formName}"`),
				{
					moduleUuid: owner.moduleUuid,
					moduleName,
					formUuid: owner.formUuid,
					formName,
					fieldUuid: owner.fieldUuid,
					fieldId,
				},
				use.feature === "web-case-property-read" && use.site.kind === "slot"
					? { ...base, slot: use.site.slot }
					: base,
			);
		}
		case "column": {
			const module = doc.modules[owner.moduleUuid];
			const moduleName = module?.name ?? "";
			const column = module?.caseListConfig?.columns.find(
				(candidate) => candidate.uuid === owner.columnUuid,
			);
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"module",
				message(`Column "${column?.header ?? ""}" in module "${moduleName}"`),
				{ moduleUuid: owner.moduleUuid, moduleName },
				{
					...base,
					columnUuid: owner.columnUuid,
					columnHeader: column?.header ?? "",
					...(use.site.kind === "slot" && { slot: use.site.slot }),
				},
			);
		}
		case "search-input": {
			const module = doc.modules[owner.moduleUuid];
			const moduleName = module?.name ?? "";
			const inputs = module?.caseListConfig?.searchInputs ?? [];
			const index = inputs.findIndex((input) => input.uuid === owner.inputUuid);
			const inputName = inputs[index]?.name ?? "";
			return validationError(
				"PLATFORM_FEATURE_UNAVAILABLE",
				"module",
				message(`Search field "${inputName}" in module "${moduleName}"`),
				{ moduleUuid: owner.moduleUuid, moduleName },
				{
					...base,
					inputUuid: owner.inputUuid,
					inputName,
					slot: `caseListConfig.searchInputs[${index}]`,
				},
			);
		}
		default:
			throw new Error(
				`The platform rule found ${use.feature} on a ${owner.kind}, and no structural feature a declaration can refuse belongs to one. Locate the finding at its owner in rules/platforms.ts.`,
			);
	}
}
