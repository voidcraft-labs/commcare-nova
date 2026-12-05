import { caseTypeNameSchema } from "@/lib/domain/expression/types";
import { isJsonObject } from "../jsonCursor";

/** The same menu list runs even before the separate Search screen is enabled. */
export function additionalListTypesOf(search: unknown): string[] {
	const values = isJsonObject(search)
		? search.additional_case_types
		: undefined;
	return Array.isArray(values)
		? values.filter(
				(value): value is string => caseTypeNameSchema.safeParse(value).success,
			)
		: [];
}
