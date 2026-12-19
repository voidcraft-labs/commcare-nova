/**
 * Expression function signatures shared by authoring, validation and
 * documentation: projections of the function table
 * (`expression/vocabulary/functions.ts`), which holds each Core function's
 * arity and types.
 */
import {
	type CaseStoreGroup,
	FUNCTION_ROW_ENTRIES,
	type FunctionRow,
	type FunctionSpec,
	functionNames,
} from "./expression/vocabulary/functions";

export type {
	FunctionSpec,
	XPathType,
} from "./expression/vocabulary/functions";

function signature(row: FunctionRow): FunctionSpec {
	const {
		surface: _surface,
		effect: _effect,
		family: _family,
		call: _call,
		arms: _arms,
		recordDialect: _recordDialect,
		caseStore: _caseStore,
		searchScalar: _searchScalar,
		...spec
	} = row;
	return spec;
}

/**
 * Functions Nova admits in authored XForm XPath: every row but the handlers
 * a Core site installs.
 *
 * Membership is intentionally narrower than "known XPath": every ordinary
 * call is either native in JavaRosa or has a proven lowering at the wire
 * boundary. `instance()` and `current()` are the two path-only parser
 * intrinsics; xpathValidator enforces their position separately.
 */
export const FUNCTION_REGISTRY: ReadonlyMap<string, FunctionSpec> = new Map(
	FUNCTION_ROW_ENTRIES.filter(([, row]) => row.surface.kind !== "handler").map(
		([name, row]): [string, FunctionSpec] => [name, signature(row)],
	),
);

/** Case-insensitive lookup for suggesting corrections (e.g. "Today" → "today"). */
export function findCaseInsensitiveMatch(name: string): string | undefined {
	const lower = name.toLowerCase();
	for (const key of FUNCTION_REGISTRY.keys()) {
		if (key.toLowerCase() === lower) return key;
	}
	return undefined;
}

export type FunctionArity = Pick<
	FunctionSpec,
	"minArgs" | "maxArgs" | "argumentStep"
>;

const caseStore = (...groups: CaseStoreGroup[]): ReadonlySet<string> =>
	new Set(
		functionNames(
			(row) => row.caseStore !== undefined && groups.includes(row.caseStore),
		),
	);

/** Scalar calls compiled with the held-value rules for a case datum. */
export const CASE_MATH_FUNCTIONS: readonly string[] = [...caseStore("math")];

export const CASE_DATUM_NUMERIC_CALLS = caseStore("math", "datum-numeric");

/** String rewrites keep Core's UTF-16 units through a nested calculation. */
export const CASE_UTF16_REWRITE_CALLS = caseStore("utf16");

export const CASE_SELECTION_CALLS = caseStore("selection");

/** Core's ordered sequence operations. The kind and position of the
 * argument determine whether it reads a sequence or a scalar value. */
export const CASE_SEQUENCE_CALLS = caseStore("sequence");

/** Device Boolean results can be composed into text or used in a bracket. */
export const CASE_BOOLEAN_CALLS = caseStore("boolean");

export const CASE_DATA_CALLS = caseStore("data");

/** Pure scalar calls shared by the worker's Search settings and form XPath.
 * Their caller still supplies the slot's scope and cardinality checks. */
export const WORKER_SEARCH_SCALAR_CALLS: ReadonlySet<string> = new Set(
	functionNames((row) => row.searchScalar === true),
);

/** Query expressions share ordinary operations with forms. Relationships and
 * record selection add functions whose arguments have a different scope. */
export const QUERY_FUNCTIONS: ReadonlyMap<string, FunctionArity> = new Map([
	["numeric", { minArgs: 1, maxArgs: 1 }],
	["string", { minArgs: 1, maxArgs: 1 }],
	["string-length", { minArgs: 1, maxArgs: 1 }],
	...functionNames((row) => row.recordDialect === true).map(
		(name): [string, FunctionArity] => {
			const spec = FUNCTION_REGISTRY.get(name);
			if (!spec)
				throw new Error(`Missing shared expression signature: ${name}`);
			return [name, spec];
		},
	),
	...Object.entries({
		"project-today": [0, 0],
		"form-start-time": [0, 0],
		"form-completion-time": [0, 0],
		position: [0, 1],
		null: [0, 0],
		here: [0, 0],
		self: [0, 0],
		unbounded: [0, 0],
		"acting-user": [0, 0],
		"selected-case-row-id": [0, 0],
		"detail-language": [0, 0],
		"node-is-blank": [1, 1],
		"string-is-blank": [1, 1],
		unowned: [0, 0],
		children: [0, 2],
		related: [0, 2],
		ancestor: [1, -1],
		"ancestor-id": [2, 2],
		reached: [1, -1],
		link: [1, 2],
		property: [2, 3],
		via: [2, 2],
		field: [1, 2],
		search: [1, 2],
		user: [1, 1],
		session: [1, 1],
		"external-user": [1, 1],
		"worker-record": [1, 1],
		"device-records": [0, -1],
		"device-context-values": [0, -1],
		"search-answers": [0, -1],
		"search-answer-name": [0, 0],
		"choice-value": [0, 0],
		"search-results": [1, -1],
		"search-result-at": [2, -1],
		"listed-case-property": [1, 2],
		"record-property": [1, 3],
		"record-id": [0, 0],
		"stored-property": [1, 1],
		"record-attribute": [1, 1],
		"device-record-at": [1, -1],
		"table-rows": [1, -1],
		"row-value": [2, -1],
		location: [1, 1],
		"owner-location": [2, 2],
		"table-column": [2, 2],
		"row-detail": [1, 1],
		"value-with": [3, 3],
		"value-at": [2, 2],
		"value-detail": [2, 2],
		literal: [1, 2],
		"server-number": [1, 1],
		"search-json": [1, 1],
		"search-terms": [0, -1],
		"search-value": [1, 1],
		"search-template": [3, -1],
		"search-count-compare": [4, 5],
		"stored-search-property": [1, 2],
		"indexed-case-name": [0, 1],
		"indexed-case-type": [0, 1],
		"search-index-key": [1, 2],
		"search-index-step": [1, 2],
		quotient: [2, 2],
		"id-of": [1, 1],
		"filter-case-change": [2, -1],
		"case-change-name": [1, 2],
		"case-change-type": [1, 2],
		"case-change-owner": [1, 2],
		"case-change-modifier": [1, 2],
		"case-change-modified-at": [1, 2],
		"case-change-property": [2, -1],
		"case-change-link": [2, 3],
		"case-change-link-type": [2, 3],
		"case-change-link-relationship": [2, 3],
		"case-text": [1, 1],
		"capture-link": [1, 1],
		lookup: [3, 3],
		"date-add": [3, 4],
		"keyword-equals": [2, 2],
		"keyword-not-equals": [2, 2],
		datetime: [1, 1],
		count: [1, 2],
		all: [0, -1],
		any: [0, -1],
		in: [2, -1],
		"matches-pattern": [2, 2],
		between: [3, 5],
		"selected-any": [2, -1],
		"search-selected-all": [2, 2],
		"selected-all": [2, -1],
		fuzzy: [2, 2],
		phonetic: [2, 2],
		"fuzzy-date": [2, 2],
		"within-distance": [4, 5],
		"search-radius": [1, 1],
		"when-provided": [2, 2],
		exists: [1, 2],
		missing: [1, 2],
		// The record's own case type, and the case chosen in an earlier menu
		// with one of its properties.
		"record-type": [0, 0],
		"linked-record-id": [1, 1],
		"result-field": [1, 1],
		"chosen-case": [1, 1],
		"chosen-case-property": [2, 2],
		// A record or value the form opens with, by the name the form gives it.
		"opening-record": [1, 1],
		"opening-value": [1, 1],
		"new-case-id": [0, 2],
		// Several values a case value is compared with by `=` or `!=`, in a
		// slot CommCare's server search alone reads.
		list: [1, -1],
		// The records a Details tab lists: the device's cases of one type, a
		// data table's rows or every place the worker can see.
		cases: [1, -1],
		places: [0, -1],
		"places-root": [0, -1],
		"worker-groups": [0, -1],
		"worker-groups-root": [0, -1],
		"worker-group-field": [1, 2],
		// A field of the place a Details tab of places lists: a built-in
		// field, an organization level's place, or a place property.
		"place-field": [1, 1],
		"place-level": [1, 1],
		"place-property": [1, 1],
	}).map(([name, [minArgs, maxArgs]]): [string, FunctionArity] => [
		name,
		{ minArgs, maxArgs },
	]),
	["switch", { minArgs: 4, maxArgs: -1, argumentStep: 2 }],
]);

export function functionArgumentCount(spec: FunctionArity): string {
	if (spec.minArgs === spec.maxArgs) return `${spec.minArgs} arguments`;
	if (spec.argumentStep === 2)
		return `an ${spec.minArgs % 2 === 0 ? "even" : "odd"} number of arguments, at least ${spec.minArgs}`;
	return spec.maxArgs === -1
		? `${spec.minArgs} or more arguments`
		: `${spec.minArgs} to ${spec.maxArgs} arguments`;
}

export function functionArityIssue(
	name: string,
	count: number,
	spec: FunctionArity,
): string | undefined {
	if (
		count >= spec.minArgs &&
		(spec.maxArgs === -1 || count <= spec.maxArgs) &&
		(count - spec.minArgs) % (spec.argumentStep ?? 1) === 0
	)
		return;
	return `${name}() needs ${functionArgumentCount(spec)}; received ${count}.`;
}
