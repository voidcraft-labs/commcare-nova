import {
	type BlueprintDoc,
	caseListDeviceLookupSchema,
	type Module,
	requestedRecordTypes,
	type Uuid,
} from "@/lib/domain";
import { checkExpression, slotContext } from "@/lib/domain/expression";
import { sharedFormSyntax } from "../../../reader/syntaxRead";
import { lookupEvaluateExtrasControl } from "../../../suite/case-list/deviceLookup";
import { type ValidationError, validationError } from "../../errors";
import type { LookupTypeIndex } from "../../lookupTypeContext";
import { propertyExists } from "./shared";

const LOOKUP_MESSAGES = {
	layout:
		"Use a case list or a custom case tile to look up cases with an Android app.",
	configuration:
		"Give the Android app an action, a lookup name, and named values and responses.",
	"confidence-property":
		"Choose a property from a record type available in this case list.",
	"confidence-formula":
		"Use a calculation that can supply a key for each case on the Android list.",
	"extra-formula":
		"Use a value that the Android lookup can calculate before a worker chooses a case.",
};

export function caseListDeviceLookup(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (config?.deviceLookup === undefined) return [];
	const { resultFormula, resultProperty, evaluateExtras, evaluationControls } =
		config.deviceLookup;
	const formulaContext =
		resultFormula &&
		slotContext(
			doc,
			{ entity: "module", uuid: moduleUuid, slot: "device_lookup_result_key" },
			lookupTables ?? new Map(),
		);
	const invalidExtra = config.deviceLookup.extras.some((extra) => {
		if ("legacyText" in extra) {
			if (extra.legacyLiteral) {
				return (
					evaluateExtras === true ||
					evaluationControls?.at(-1)?.value ===
						lookupEvaluateExtrasControl.value
				);
			}
			const parsed = sharedFormSyntax(extra.legacyText);
			return parsed.ok && parsed.node !== undefined;
		}
		if (!("formula" in extra)) return false;
		const context = slotContext(
			doc,
			{
				entity: "module",
				uuid: moduleUuid,
				slot: "device_lookup_extra_value",
				member: { extraUuid: extra.uuid },
			},
			lookupTables ?? new Map(),
		);
		return (
			!context || checkExpression(extra.formula, context).errors.length > 0
		);
	});
	const reason =
		mod.caseType === undefined || config.tile?.namedSlots
			? "layout"
			: !caseListDeviceLookupSchema.safeParse(config.deviceLookup).success
				? "configuration"
				: resultProperty !== undefined &&
						!requestedRecordTypes(mod.caseType, config).some((caseType) =>
							propertyExists(doc, caseType, resultProperty),
						)
					? "confidence-property"
					: resultFormula !== undefined &&
							(!formulaContext ||
								checkExpression(resultFormula, formulaContext).errors.length >
									0)
						? "confidence-formula"
						: invalidExtra
							? "extra-formula"
							: undefined;
	return reason === undefined
		? []
		: [
				validationError(
					"CASE_LIST_DEVICE_LOOKUP_INVALID",
					"module",
					LOOKUP_MESSAGES[reason],
					{ moduleUuid, moduleName: mod.name },
					{ reason },
				),
			];
}
