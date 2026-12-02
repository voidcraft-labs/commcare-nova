import {
	type BlueprintDoc,
	caseListDeviceLookupSchema,
	type Module,
	type Uuid,
} from "@/lib/domain";
import { checkExpression, slotContext } from "@/lib/domain/expression";
import { type ValidationError, validationError } from "../../errors";
import type { LookupTypeIndex } from "../../lookupTypeContext";
import { resolvePropertyDataType } from "./shared";

const LOOKUP_MESSAGES = {
	layout:
		"Use a case list or a custom case tile to look up cases with an Android app.",
	"confidence-rows": "Show lookup confidence in a case list with rows.",
	configuration:
		"Give the Android app an action, a lookup name, and named values and responses.",
	"confidence-property":
		"Choose a text property from the only record type in this case list.",
	"confidence-formula":
		"Use a calculation that can supply a key for each case on the Android list.",
};

export function caseListDeviceLookup(
	mod: Module,
	moduleUuid: Uuid,
	doc: BlueprintDoc,
	lookupTables?: LookupTypeIndex,
): ValidationError[] {
	const config = mod.caseListConfig;
	if (config?.deviceLookup === undefined) return [];
	const { resultFormula, resultProperty } = config.deviceLookup;
	const formulaContext =
		resultFormula &&
		slotContext(
			doc,
			{ entity: "module", uuid: moduleUuid, slot: "device_lookup_result_key" },
			lookupTables ?? new Map(),
		);
	const reason =
		mod.caseType === undefined || config.tile?.namedSlots
			? "layout"
			: config.deviceLookup.resultHeading !== undefined &&
					config.tile !== undefined
				? "confidence-rows"
				: !caseListDeviceLookupSchema.safeParse(config.deviceLookup).success
					? "configuration"
					: resultProperty !== undefined &&
							((config.additionalCaseTypes?.length ?? 0) > 0 ||
								resolvePropertyDataType(doc, mod.caseType, resultProperty) !==
									"text")
						? "confidence-property"
						: resultFormula !== undefined &&
								(!formulaContext ||
									checkExpression(resultFormula, formulaContext).errors.length >
										0)
							? "confidence-formula"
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
