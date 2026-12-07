// lib/domain/fields/int.ts
//
// Whole-number integer field. Supports XPath validation and a `default_value`
// seed (a computed value belongs on a `hidden` field, not a `calculate` on
// this visible control). Maps to CommCare <input> with xsd:int type. Suitable
// for fields like age, count, quantity, score.

import tabler123 from "@iconify-icons/tabler/123";
import { z } from "zod";
import type { FieldKindMetadata } from "../kinds";
import { displaySchemas } from "../questionDisplaySchemas";
import { androidAppQuestionSchema } from "./androidApp";
import {
	formLogicSchema,
	inputFieldBaseSchema,
	proseTemplateSchema,
} from "./base";

export const intFieldSchema = inputFieldBaseSchema.extend({
	kind: z.literal("int"),
	inputWidth: displaySchemas.inputWidth.optional(),
	androidApp: androidAppQuestionSchema.optional(),
	validate: formLogicSchema.optional(),
	validate_msg: proseTemplateSchema.optional(),
	extended_validate_msg: proseTemplateSchema.optional(),
	default_value: formLogicSchema.optional(),
	/** A starting value already saved in a CommCare form that casts its result at opening. */
	heldStartingValue: z.literal(true).optional(),
});

export type IntField = z.infer<typeof intFieldSchema>;

export const intFieldMetadata: FieldKindMetadata<"int"> = {
	kind: "int",
	xformKind: "input",
	dataType: "xsd:int",
	icon: tabler123,
	label: "Number",
	isStructural: false,
	isContainer: false,
	carriesValidation: true,
	saDocs: "Whole-number input (age, count, quantity).",
	convertTargets: ["decimal"],
};
