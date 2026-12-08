import { CASE_DEVICE_NAME_PROPERTY } from "../standardCaseProperties";
import type { Expression, PropertyRef } from "./types";
import { walkPropertyRefs } from "./walk";

/** The sentence a server Search condition reading the saved `name` leaf is
 * refused with. */
export const SEARCH_NAME_READ_REFUSAL =
	"This search reads a property called name, which CommCare HQ's search reads as the case's name: no case it searches holds a property called name. You can search by case_name, the case's name.";

/** A read of the saved `name` leaf, which CommCare HQ's case search reads as
 * the case's name (`case_search/const.py::INDEXED_METADATA_BY_KEY`). An
 * index key keeps its own spelling. */
export function isPlainSearchNameRead(property: PropertyRef): boolean {
	return (
		property.property === CASE_DEVICE_NAME_PROPERTY &&
		property.searchIndexKey === undefined
	);
}

/** Whether `expression` reads the saved `name` leaf anywhere. */
export function readsPlainSearchName(expression: Expression): boolean {
	let found = false;
	walkPropertyRefs(expression, (property) => {
		found ||= isPlainSearchNameRead(property);
	});
	return found;
}
