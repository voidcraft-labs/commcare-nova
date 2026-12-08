/**
 * Every fact the function lists hand to a consumer, as plain data: each
 * registry signature (arity, parameter and result types, and the argument
 * sets its functions answer for 0 to 12 arguments), each function set and
 * the stored `CALL_FUNCTIONS` order. `registry.generated.json` holds this
 * snapshot as the hand-kept lists answered it before the table replaced
 * them; `registrySnapshot.test.ts` holds the table's projections to it.
 */
import {
	CSQL_QUERY_FUNCTIONS,
	CSQL_VALUE_FUNCTIONS,
	JAVAROSA_CONTEXT_FUNCTIONS,
	JAVAROSA_LOWERED_FUNCTIONS,
	JAVAROSA_NATIVE_FUNCTION_NAMES,
	JAVAROSA_PATH_INITIALIZERS,
} from "@/lib/commcare/xpath/functionCapabilities";
import { CALL_FUNCTIONS } from "@/lib/domain/expression/types";
import {
	CASE_BOOLEAN_CALLS,
	CASE_DATA_CALLS,
	CASE_DATUM_NUMERIC_CALLS,
	CASE_MATH_FUNCTIONS,
	CASE_SELECTION_CALLS,
	CASE_SEQUENCE_CALLS,
	CASE_UTF16_REWRITE_CALLS,
	FUNCTION_REGISTRY,
	QUERY_FUNCTIONS,
	WORKER_SEARCH_SCALAR_CALLS,
} from "@/lib/domain/expressionFunctions";

const COUNTS = Array.from({ length: 13 }, (_, count) => count);

const sorted = (values: Iterable<string>) => [...values].sort();

function argumentSets(
	answer: ((count: number) => ReadonlySet<number>) | undefined,
) {
	return answer === undefined
		? undefined
		: COUNTS.map((count) => [...answer(count)].sort((a, b) => a - b));
}

export function registrySnapshot() {
	return {
		registry: [...FUNCTION_REGISTRY].map(([name, spec]) => [
			name,
			{
				minArgs: spec.minArgs,
				maxArgs: spec.maxArgs,
				returnType: spec.returnType,
				evaluation: spec.evaluation ?? null,
				volatile: spec.volatile ?? null,
				paramTypes: spec.paramTypes ?? null,
				booleanCoercion: spec.booleanCoercion ?? null,
				argumentStep: spec.argumentStep ?? null,
				manyArguments: argumentSets(spec.manyArguments) ?? null,
				manyArgumentsJointly: spec.manyArgumentsJointly ?? null,
				passThrough: argumentSets(spec.passThrough) ?? null,
				returnsBranch: spec.returnsBranch ?? null,
				integral: spec.integral ?? null,
				integralOverIntegers: spec.integralOverIntegers ?? null,
			},
		]),
		callFunctions: [...CALL_FUNCTIONS],
		queryFunctions: sorted(QUERY_FUNCTIONS.keys()).map((name) => {
			const arity = QUERY_FUNCTIONS.get(name);
			return [
				name,
				{
					minArgs: arity?.minArgs,
					maxArgs: arity?.maxArgs,
					argumentStep: arity?.argumentStep ?? null,
				},
			];
		}),
		sets: {
			CASE_MATH_FUNCTIONS: sorted(CASE_MATH_FUNCTIONS),
			CASE_DATUM_NUMERIC_CALLS: sorted(CASE_DATUM_NUMERIC_CALLS),
			CASE_UTF16_REWRITE_CALLS: sorted(CASE_UTF16_REWRITE_CALLS),
			CASE_SELECTION_CALLS: sorted(CASE_SELECTION_CALLS),
			CASE_SEQUENCE_CALLS: sorted(CASE_SEQUENCE_CALLS),
			CASE_BOOLEAN_CALLS: sorted(CASE_BOOLEAN_CALLS),
			CASE_DATA_CALLS: sorted(CASE_DATA_CALLS),
			WORKER_SEARCH_SCALAR_CALLS: sorted(WORKER_SEARCH_SCALAR_CALLS),
			JAVAROSA_NATIVE_FUNCTION_NAMES: sorted(JAVAROSA_NATIVE_FUNCTION_NAMES),
			JAVAROSA_LOWERED_FUNCTIONS: sorted(JAVAROSA_LOWERED_FUNCTIONS),
			JAVAROSA_PATH_INITIALIZERS: sorted(JAVAROSA_PATH_INITIALIZERS),
			JAVAROSA_CONTEXT_FUNCTIONS: sorted(JAVAROSA_CONTEXT_FUNCTIONS),
			CSQL_VALUE_FUNCTIONS: sorted(CSQL_VALUE_FUNCTIONS),
			CSQL_QUERY_FUNCTIONS: sorted(CSQL_QUERY_FUNCTIONS),
		},
	};
}
