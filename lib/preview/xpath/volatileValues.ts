import type { DayNumberEpoch } from "./coreDays";
import type { XPathRuntimeValue } from "./runtimeValues";
import { javaInt32 } from "./scalarJavaRosaFunctions";

export type VolatileFunctionName =
	| "now"
	| "today"
	| "random"
	| "uuid"
	| "encrypt-iv";

export interface VolatileObservation {
	readonly name: VolatileFunctionName;
	readonly value: number | string;
}

export type ObserveVolatile = (
	name: VolatileFunctionName,
	args: readonly XPathRuntimeValue[],
	read: () => number | string,
) => number | string;

/** Only the worker's clock or entropy crosses this boundary. Results of
 * lookups, branch conditions and authored calculations always run again. */
export function matchesVolatileObservation(
	observation: VolatileObservation | undefined,
	name: VolatileFunctionName,
	args: readonly XPathRuntimeValue[],
	epoch: DayNumberEpoch,
): observation is VolatileObservation {
	if (observation?.name !== name) return false;
	const { value } = observation;
	switch (name) {
		case "now":
		case "today":
			return (
				typeof value === "number" &&
				Number.isSafeInteger(value) &&
				Math.abs(value) <= 8.64e15
			);
		case "random":
			return typeof value === "number" && value >= 0 && value < 1;
		case "encrypt-iv":
			return (
				typeof value === "string" &&
				typeof args[0] === "number" &&
				value.length === args[0] * 2 &&
				/^[0-9a-f]+$/.test(value)
			);
		case "uuid":
			if (typeof value !== "string") return false;
			return args.length === 0
				? /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
						value,
					)
				: value.length ===
						Math.max(0, javaInt32(args[0] ?? Number.NaN, epoch)) &&
						/^[0-9A-Z]*$/.test(value);
	}
}
