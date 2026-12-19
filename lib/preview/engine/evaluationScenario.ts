import { z } from "zod";
import type { CaseRow } from "@/lib/case-store";
import { type BlueprintDoc, entryCaseTypes } from "@/lib/domain";
import { ancestorLink } from "@/lib/domain/advancedModule";
import {
	compileCasePropertyValidator,
	createCasePropertyValidator,
} from "@/lib/domain/expression/casePropertyValidator";
import { caseTypeToJsonSchema } from "@/lib/domain/expression/jsonSchema";
import { FormEvaluationInputError } from "@/lib/preview/engine/formEvaluationTypes";
import type { CaseDatabaseSnapshot } from "@/lib/preview/engine/xpathInstances";
import {
	decodeCaseProperties,
	encodeCaseProperties,
} from "./casePropertyTransport";

const identity = z
	.string()
	.min(1)
	.max(200)
	.refine((value) => value.trim().length > 0);
const timestamp = z.iso.datetime({ offset: true }).optional();
// Keep the tool's record-shaped input schema. Zod, like Flight, omits the
// exact __proto__ member when parsing a record. Validate its value too.
const scenarioProperties = z
	.preprocess(
		(input, ctx) => {
			if (!input || typeof input !== "object" || Array.isArray(input))
				return input;
			if (Object.hasOwn(input, "\0")) {
				ctx.addIssue({
					code: "custom",
					message: "Invalid case property name.",
				});
				return z.NEVER;
			}
			return encodeCaseProperties(input);
		},
		z.record(
			z
				.string()
				.min(1)
				.max(200)
				.describe("Case property name, up to 200 characters."),
			z.union([
				z.string().max(10_000),
				z.number(),
				z.array(z.string().max(10_000)).max(100),
			]),
		),
	)
	.transform((properties) => decodeCaseProperties(properties));

export const evaluationScenarioSchema = z
	.strictObject({
		records: z
			.array(
				z.strictObject({
					id: identity,
					caseType: identity,
					name: z.string().min(1).max(1000).optional(),
					parentId: identity.optional(),
					properties: scenarioProperties.optional(),
					openedOn: timestamp,
					modifiedOn: timestamp,
					closedOn: timestamp,
					externalId: identity.optional(),
				}),
			)
			.max(200),
	})
	.refine(
		(value) => JSON.stringify(value).length <= 1_000_000,
		"Test records exceed the evaluation size limit.",
	)
	.describe(
		"Test records available to this form, replacing actual records for this evaluation only. IDs are your own labels; parentId refers to another supplied record. Properties use the app's declared names and types. Nothing is saved.",
	);

export type EvaluationScenario = z.infer<typeof evaluationScenarioSchema>;

/** An explicit test population, never combined with the worker's real rows.
 * Property admission uses the same derived schema as stored cases. */
export function evaluationScenarioCases(
	doc: BlueprintDoc,
	ownerId: string,
	scenario: EvaluationScenario,
): CaseDatabaseSnapshot {
	const ajv = createCasePropertyValidator();
	const types = new Map(entryCaseTypes(doc).map((type) => [type.name, type]));
	const validators = new Map(
		[...types].map(([name, type]) => [
			name,
			compileCasePropertyValidator(ajv, caseTypeToJsonSchema(type)),
		]),
	);
	const records = new Map(
		scenario.records.map((record) => [record.id, record]),
	);
	if (records.size !== scenario.records.length)
		throw new FormEvaluationInputError("Each test record needs a distinct ID.");
	const rows: CaseRow[] = [];
	const indices: CaseDatabaseSnapshot["indices"][number][] = [];
	for (const record of scenario.records) {
		const type = types.get(record.caseType);
		const validate = validators.get(record.caseType);
		if (!type || !validate)
			throw new FormEvaluationInputError(
				`Test record ${record.id} uses an unknown case type: ${record.caseType}.`,
			);
		const properties = record.properties ?? {};
		if (!validate(properties))
			throw new FormEvaluationInputError(
				`Test record ${record.id} has invalid properties: ${ajv.errorsText(validate.errors)}.`,
			);
		let parentIdentifier: string | undefined;
		if (record.parentId !== undefined) {
			const parent = records.get(record.parentId);
			if (
				!parent ||
				parent.id === record.id ||
				type.parent_type !== parent.caseType
			)
				throw new FormEvaluationInputError(
					`Test record ${record.id} needs a supplied parent of its declared parent type.`,
				);
			// The index a form's read of the parent walks, under the
			// relationship the app's links under it state, so the record's
			// form reads the parent the test supplied and its lists list it
			// as they list a submitted one.
			const link = ancestorLink(
				doc,
				record.caseType,
				parent.caseType,
				type.relationship ?? "child",
			);
			parentIdentifier = link.identifier;
			indices.push({
				case_id: record.id,
				ancestor_id: parent.id,
				target_case_type: parent.caseType,
				identifier: parentIdentifier,
				relationship: link.relationship,
				depth: 1,
			});
		}
		rows.push({
			case_id: record.id,
			app_id: doc.appId,
			case_type: record.caseType,
			owner_id: ownerId,
			case_name: record.name ?? record.id,
			status: record.closedOn ? "closed" : "open",
			opened_on: record.openedOn ? new Date(record.openedOn) : null,
			modified_on: record.modifiedOn ? new Date(record.modifiedOn) : null,
			closed_on: record.closedOn ? new Date(record.closedOn) : null,
			external_id: record.externalId ?? null,
			// The case's `parent` index alone, as the case store keeps it
			// (`lib/case-store/postgres/store.ts::parentColumn`); the edge above
			// names the parent under any other index.
			parent_case_id:
				parentIdentifier === "parent" ? (record.parentId ?? null) : null,
			properties,
		});
	}
	for (const record of records.values()) {
		const seen = new Set<string>();
		let current: typeof record | undefined = record;
		while (current) {
			if (seen.has(current.id))
				throw new FormEvaluationInputError(
					"Test records contain a parent cycle.",
				);
			seen.add(current.id);
			current = current.parentId ? records.get(current.parentId) : undefined;
		}
	}
	return { rows, indices };
}
