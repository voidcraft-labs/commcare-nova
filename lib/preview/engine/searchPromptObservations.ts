import type { DayNumberEpoch } from "../xpath/coreDays";
import {
	matchesVolatileObservation,
	type ObserveVolatile,
	type VolatileObservation,
} from "../xpath/volatileValues";
import type { SearchInputValues } from "./runtimeBindings";

// Like the range-opening key, this can never be an authored prompt name.
// Keep it out of the query's inputs and the form's Search instance.
const prefix = "=observed:";
export const promptObservationKey = (name: string) => prefix + name;
export const isPromptObservation = (name: string) => name.startsWith(prefix);

/** A generated prompt may read the device clock or draw a random value.
 * Keep only those inputs from the screen that ran the Search. The claim
 * evaluates the saved expression again, including every lookup and guard.
 * A changed expression, extra observation or malformed sequence cannot
 * reproduce the complete submission checked by selectionMembership. */
export function withPromptObservations(
	mode: "capture" | SearchInputValues | undefined,
	name: string,
	epoch: DayNumberEpoch,
	values: Map<string, string>,
	evaluate: (observe?: ObserveVolatile) => string,
): string {
	if (!mode) return evaluate();
	const key = promptObservationKey(name);
	const source = mode === "capture" ? undefined : mode.get(key);
	if (mode !== "capture" && source === undefined) return evaluate();
	let earlier: readonly VolatileObservation[] | undefined;
	if (source !== undefined) {
		try {
			const parsed: unknown = JSON.parse(source);
			if (!Array.isArray(parsed)) return evaluate();
			earlier = parsed;
		} catch {
			return evaluate();
		}
	}
	const recorded: VolatileObservation[] = [];
	const result = evaluate((fn, args, read) => {
		const prior = earlier?.[recorded.length];
		const value =
			prior && matchesVolatileObservation(prior, fn, args, epoch)
				? prior.value
				: read();
		recorded.push({ name: fn, value });
		return value;
	});
	if (recorded.length) values.set(key, JSON.stringify(recorded));
	return result;
}
