import type { ExpressionContext } from "@/lib/domain/expression/context";
import type { Choice, Term } from "@/lib/domain/expression/types";
import { userPropertiesOf } from "@/lib/domain/users";
import { asUuid, type Uuid } from "@/lib/domain/uuid";
import { userPropertySlugVerdict } from "../validator/userPropertySlug";
import type { FormParseScope } from "./formParseScope";

const NO_SLUGS: ReadonlySet<string> = new Set();

/** A fixed operand names the same options in a direct comparison and
 * in a chain of comparisons read as a membership or a switch. */
export function formChoice(
	text: string,
	uuid: Uuid,
	context: ExpressionContext,
): Choice | undefined {
	const field = context.form?.fields.get(uuid);
	const choices = field?.choices;
	if (field === undefined || choices?.kind !== "inline") return undefined;
	const values = field.kind === "multi_select" ? text.split(" ") : [text];
	const options: Uuid[] = [];
	for (const value of values) {
		const option = choices.options.find(
			(candidate) => candidate.value === value,
		);
		if (option === undefined) return undefined;
		options.push(option.uuid);
	}
	const [first, ...rest] = options;
	return first === undefined
		? undefined
		: { kind: "choice", field: uuid, options: [first, ...rest] };
}

/** One exact, case-insensitively unique authored worker property becomes an
 * identity. External or reserved names retain their declared name. */
export function formUserProperty(
	scope: Pick<FormParseScope, "doc">,
	slug: string,
	source?: "worker-record",
): Term {
	const matches = Object.entries(userPropertiesOf(scope.doc)).filter(
		([, property]) => property.slug.toLowerCase() === slug.toLowerCase(),
	);
	const own =
		matches.length === 1 &&
		matches[0][1].slug === slug &&
		userPropertySlugVerdict(slug, NO_SLUGS).ok
			? asUuid(matches[0][0])
			: undefined;
	const provenance = source === undefined ? {} : { source };
	return own === undefined
		? { kind: "session-user", field: slug, ...provenance }
		: { kind: "session-user-property", userPropertyUuid: own, ...provenance };
}
