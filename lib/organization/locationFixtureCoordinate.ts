/** Coordinate text in the worker's location fixture. HQ writes decimal(20,10). */
export function locationFixtureCoordinateText(value: string | null): string {
	if (value === null) return "";
	const negative = value.startsWith("-");
	const unsigned = negative ? value.slice(1) : value;
	const [whole = "0", fraction = ""] = unsigned.split(".");
	return `${negative ? "-" : ""}${whole}.${fraction.padEnd(10, "0").slice(0, 10)}`;
}
