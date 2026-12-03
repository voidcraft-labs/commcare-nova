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

export function caseTileConnectionMatches(
	test: CaseTileConnectionTest,
	valueOf: (field: CaseTileConnectionField) => string,
): boolean {
	switch (test.kind) {
		case "is":
			return valueOf(test.field) === test.value;
		case "is-not":
			return valueOf(test.field) !== test.value;
		case "all":
			return test.tests.every((child) =>
				caseTileConnectionMatches(child, valueOf),
			);
		case "any":
			return test.tests.some((child) =>
				caseTileConnectionMatches(child, valueOf),
			);
		case "not":
			return !caseTileConnectionMatches(test.test, valueOf);
		case "constant":
			return test.matches;
	}
}
