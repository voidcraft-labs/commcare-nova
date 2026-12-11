import {
	type CaseListDeviceLookup,
	caseListLookupResultPropertySchema,
} from "@/lib/domain/modules";
import type { FormSyntax } from "../../xpath/formSyntax";
import { sharedFormSyntax } from "../syntaxRead";
import { literalText } from "./literalText";

/**
 * The compact result key of an Android case list lookup, as a stored
 * `lookup_field_template` spells it. The reader holds such a template as the
 * key (`details.ts::textDeviceLookup`), and Nova's emission writes a result
 * formula this reads as a key in the key's own print
 * (`suite/case-list/deviceLookup.ts::deviceLookupResultWire`), so a formula
 * and its key print one template
 * (`caseList/index.ts::lookupResultFormulasAsKeys`).
 */

function lookupResultTextProperty(
	node: FormSyntax | undefined,
): string | undefined {
	while (node?.kind === "group") node = node.value;
	// Core's detail Text already converts the key to text. These two
	// wrappers keep the same key, even when its property is absent.
	if (
		node?.kind === "call" &&
		((node.name === "string" && node.args.length === 1) ||
			(node.name === "concat" &&
				node.args.length === 2 &&
				literalText(node.args[1], true) === ""))
	)
		node = node.args[0];
	while (node?.kind === "group") node = node.value;
	if (node?.kind === "axis" && node.axis === "child") node = node.value;
	const property = caseListLookupResultPropertySchema.safeParse(
		node?.kind === "name" && !node.wildcard ? node.name : undefined,
	);
	return property.success ? property.data : undefined;
}

export type LookupResultKey = Pick<
	CaseListDeviceLookup,
	"resultProperty" | "resultKeyAffixes"
>;

function directLookupResultKey(
	node: FormSyntax | undefined,
): LookupResultKey | undefined {
	while (node?.kind === "group") node = node.value;
	if (
		node?.kind === "axis" &&
		node.axis === "attribute" &&
		node.value.kind === "name" &&
		!node.value.wildcard &&
		node.value.name === "case_id"
	)
		return {};
	const resultProperty = lookupResultTextProperty(node);
	return resultProperty === undefined ? undefined : { resultProperty };
}

/** The compact result key a stored `lookup_field_template` spells: the
 *  case's id, one text property of the row, either between fixed texts;
 *  undefined for any other formula. */
export function lookupResultKey(template: string): LookupResultKey | undefined {
	const parsed = sharedFormSyntax(template);
	if (!parsed.ok) return undefined;
	let { node } = parsed;
	while (node?.kind === "group") node = node.value;
	const direct = directLookupResultKey(node);
	if (direct !== undefined) return direct;
	if (node?.kind !== "call" || node.name !== "concat" || node.args.length < 2)
		return undefined;
	let key: LookupResultKey | undefined;
	let prefix = "";
	let suffix = "";
	for (const arg of node.args) {
		const literal = literalText(arg, true);
		if (literal !== undefined) {
			if (key === undefined) prefix += literal;
			else suffix += literal;
		} else {
			if (key !== undefined) return undefined;
			key = directLookupResultKey(arg);
			if (key === undefined) return undefined;
		}
	}
	if (key === undefined || (!prefix && !suffix)) return undefined;
	return {
		...key,
		resultKeyAffixes: {
			...(prefix !== "" && { prefix }),
			...(suffix !== "" && { suffix }),
		},
	};
}
