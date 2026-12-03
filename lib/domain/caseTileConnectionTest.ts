import { z } from "zod";

export const caseTileConnectionFields = [
	"connected-case",
	"case-type",
	"relationship",
] as const;
export type CaseTileConnectionField = (typeof caseTileConnectionFields)[number];

const comparisonSchema = z.strictObject({
	kind: z.enum(["is", "is-not"]),
	field: z.enum(caseTileConnectionFields),
	value: z.string(),
});

export type CaseTileConnectionTest =
	| z.infer<typeof comparisonSchema>
	| { kind: "all" | "any"; tests: CaseTileConnectionTest[] }
	| { kind: "not"; test: CaseTileConnectionTest }
	| { kind: "constant"; matches: boolean };

export const caseTileConnectionTestSchema: z.ZodType<CaseTileConnectionTest> =
	z.lazy(() =>
		z.union([
			comparisonSchema,
			z.strictObject({
				kind: z.enum(["all", "any"]),
				tests: z.array(caseTileConnectionTestSchema).min(2),
			}),
			z.strictObject({
				kind: z.literal("not"),
				test: caseTileConnectionTestSchema,
			}),
			z.strictObject({ kind: z.literal("constant"), matches: z.boolean() }),
		]),
	);

export const caseTileConnectionPredicateSchema = z.union([
	caseTileConnectionTestSchema,
	z.strictObject({ kind: z.literal("position"), position: z.number() }),
]);
export type CaseTileConnectionPredicate = z.infer<
	typeof caseTileConnectionPredicateSchema
>;

/** CommCare truncates the number and uses Java's saturating double-to-int
 * conversion. Position is one-based, so zero and negative values match none. */
export function tileConnectionPosition(value: number): number {
	return Math.max(0, Math.min(2_147_483_647, Math.trunc(value)));
}

/** A position leaves at most one connection. Further positions either keep
 * that connection or leave the selection empty. */
export function planTileConnectionSelection(
	predicates: readonly CaseTileConnectionPredicate[] | undefined,
	test: CaseTileConnectionTest | undefined,
) {
	const before: CaseTileConnectionTest[] = [];
	const after: CaseTileConnectionTest[] = [];
	let position: number | undefined;
	for (const predicate of predicates ?? []) {
		if (predicate.kind === "position") {
			const next = tileConnectionPosition(predicate.position);
			position = position === undefined ? next : next === 1 ? position : 0;
		} else {
			(position === undefined ? before : after).push(predicate);
		}
	}
	if (test !== undefined) (position === undefined ? before : after).push(test);
	return { before, position, after };
}

export function caseTileConnectionMatches(
	test: CaseTileConnectionTest,
	readField: (field: CaseTileConnectionField) => string,
): boolean {
	switch (test.kind) {
		case "is":
			return readField(test.field) === test.value;
		case "is-not":
			return readField(test.field) !== test.value;
		case "all":
			return test.tests.every((child) =>
				caseTileConnectionMatches(child, readField),
			);
		case "any":
			return test.tests.some((child) =>
				caseTileConnectionMatches(child, readField),
			);
		case "not":
			return !caseTileConnectionMatches(test.test, readField);
		case "constant":
			return test.matches;
	}
}
