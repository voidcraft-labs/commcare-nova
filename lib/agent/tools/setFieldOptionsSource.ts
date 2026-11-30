import type { z } from "zod";
import { withChoicePreservation } from "@/lib/doc/kindConversionCascade";
import { replaceFieldOptionsSourceMutation } from "@/lib/doc/lookupOptionsSourceMutations";
import type { Uuid } from "@/lib/domain";
import { findAuthoredBlueprintIdentity } from "@/lib/domain";
import { prepareToolOptionsSource } from "../contentProcessing";
import { projectedOptionsSourceSchema } from "../toolSchemaGenerator";
import type { ToolInvocationContext } from "../workspace/types";
import {
	guardedMutate,
	type MutatingToolResult,
	toToolErrorResult,
} from "./common";
import {
	fieldAddressSchema,
	resolveFieldAddress,
} from "./shared/entityAddresses";
import type { MutationSuccess } from "./shared/toolCallSummary";

export const setFieldOptionsSourceInputSchema = fieldAddressSchema
	.extend({
		source: projectedOptionsSourceSchema.describe(
			"The complete replacement choice source. Use kind inline with at least one option, kind lookup with the table and its value/label columns, or kind cases with caseType, labelProperty (default case_name), and optional sortProperty and filter. A single-select can use kind available-cases for restored cases across all types, with optional labelProperty and sortProperty. Set status to open or closed to show only cases with that status. Replacing one kind discards the previous source. Use propertyMatch with a case property name and its exact stored text to narrow choices across case types. Set alternateText for a second stored value and alternateProperty to use a different property. Set requireBoth to true with a different property and its stored value when both comparisons must match.",
		),
	})
	.strict();

export type SetFieldOptionsSourceInput = z.infer<
	typeof setFieldOptionsSourceInputSchema
>;
export type SetFieldOptionsSourceResult =
	| (MutationSuccess & {
			options?: Array<{ uuid: Uuid; value: string }>;
			preservedChoiceCount?: number;
	  })
	| { error: string };

export const setFieldOptionsSourceTool = {
	description:
		"Atomically replace a single- or multiple-choice field's complete choice source. The source is inline choices, a Project data table, or cases available to the worker. Case choices save record IDs and do not fetch additional cases.",
	inputSchema: setFieldOptionsSourceInputSchema,
	async execute(
		input: SetFieldOptionsSourceInput,
		ctx: ToolInvocationContext,
	): Promise<MutatingToolResult<SetFieldOptionsSourceResult>> {
		const doc = ctx.snapshot.doc;
		try {
			const address = resolveFieldAddress(doc, input);
			if (!address.ok) {
				return {
					kind: "mutate",
					mutations: [],
					result: { error: address.error },
				};
			}
			const { field } = address;
			if (field.kind !== "single_select" && field.kind !== "multi_select") {
				return {
					kind: "mutate",
					mutations: [],
					result: {
						error: `"${field.id}" is not a single- or multiple-choice field.`,
					},
				};
			}

			// The one `optionUuid` -> `uuid` bridge, run before the identity
			// guard so admission sees the stored shape it will persist.
			const source = prepareToolOptionsSource(
				input.source,
				field.optionsSource,
			);
			// A replacement may keep identities this field already owns, but may
			// not capture another authored object's UUID or repeat one inside the
			// source — the same rule `editField` applies to the same slot.
			if (source.kind === "inline") {
				const ownOptionUuids = new Set<Uuid>(
					field.optionsSource.kind === "inline"
						? field.optionsSource.options.map((option) => option.uuid)
						: [],
				);
				const seen = new Set<Uuid>();
				for (const option of source.options) {
					const existing = findAuthoredBlueprintIdentity(doc, option.uuid);
					if (
						seen.has(option.uuid) ||
						(existing !== undefined && !ownOptionUuids.has(option.uuid))
					) {
						return {
							kind: "mutate",
							mutations: [],
							result: {
								error: `Option UUID ${option.uuid} is duplicated in this call or already belongs to another authored object.`,
							},
						};
					}
					seen.add(option.uuid);
				}
			}

			const mutation = replaceFieldOptionsSourceMutation(
				field.uuid,
				field.kind,
				source,
			);
			const planned = withChoicePreservation(doc, [mutation]);
			const commit = await guardedMutate(
				ctx,
				planned.mutations,
				"field:options",
			);
			if (!commit.ok) {
				return {
					kind: "mutate",
					mutations: [],
					result: { error: commit.error },
				};
			}
			return {
				kind: "mutate",
				// The admitted batch that actually committed, never the locally
				// built array — those are the same values only until admission
				// has anything to say about them.
				mutations: commit.mutations,
				result: {
					ok: true,
					...(planned.preservedChoiceCount > 0 && {
						preservedChoiceCount: planned.preservedChoiceCount,
					}),
					...(source.kind === "inline" && {
						options: source.options.map(({ uuid, value }) => ({ uuid, value })),
					}),
					summary: { subject: field.id },
				},
			};
		} catch (error) {
			return toToolErrorResult(error);
		}
	},
};
