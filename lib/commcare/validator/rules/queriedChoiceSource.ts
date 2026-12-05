import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { uuidSchema } from "@/lib/domain/uuid";
import { compileSuiteNavigation } from "../../compiler";
import { el } from "../../elementBuilders";
import { expandDoc } from "../../expander";
import { moduleExpressionContexts } from "../../expressionContext";
import {
	readSuiteDetailSources,
	suiteSearchScope,
} from "../../hq/suiteDetailSources";
import type { LookupWireNaming } from "../../lookup/naming";
import { recognizedChoiceRef } from "../../lookup/readPath";
import {
	choiceBindingProblem,
	conflictingChoiceRepeatPaths,
	namedMainChoicePath,
	queriedChoicePaths,
	searchChoiceBindingProblem,
} from "../../queriedChoices";
import { serializeXml } from "../../serializeXml";
import { searchPromptWire } from "../../suite/case-search/searchPrompts";
import { rethrowWorkStop } from "../../workMeter";
import { formEmission } from "../../xform/documentFormEmission";
import type { FormExpressionEmission } from "../../xform/formExpressions";
import { serializeWire } from "../../xpath/wire/serialize";
import { type ValidationError, validationError } from "../errors";

/** Checks the paths CommCare will bind before an edit can commit. */
export function validateQueriedChoiceSources(
	doc: BlueprintDoc,
	formUuid: Uuid,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): ValidationError[] {
	let emission: FormExpressionEmission | undefined;
	const errors: ValidationError[] = [];
	const fields = formExpressionFacts(doc, formUuid)?.fields;
	if (!fields) return errors;
	let conflictingPaths: ReadonlySet<string> | undefined;
	for (const fieldUuid of fields.keys()) {
		const field = doc.fields[fieldUuid];
		if (
			(field?.kind !== "single_select" && field?.kind !== "multi_select") ||
			field.optionsSource.kind !== "query"
		)
			continue;
		let problem: string | undefined;
		try {
			emission ??= formEmission(doc, formUuid, naming()).emission;
			const question = emission.projection.path({
				kind: "field",
				uuid: fieldUuid,
			});
			if (!question)
				throw new Error("The choice question has no path in its form.");
			const paths = queriedChoicePaths(
				field.optionsSource,
				fieldUuid,
				emission.lower,
			);
			problem = choiceBindingProblem(paths, question.toWire());
			const mainSource = namedMainChoicePath(paths.rows, question.toWire());
			if (!problem && mainSource !== undefined) {
				const { projection } = emission;
				conflictingPaths ??= conflictingChoiceRepeatPaths(
					Array.from(fields.keys()).flatMap((uuid) => {
						const field = doc.fields[uuid];
						const path = projection.path({ kind: "field", uuid });
						return !field || field.kind === "hidden" || !path
							? []
							: [
									{
										path: path.segments().map((step) => step.name),
										repeat: field.kind === "repeat",
									},
								];
					}),
				);
				if (conflictingPaths.has(mainSource))
					problem =
						"CommCare treats this choice source as a repeat. Choose a row below the form root and put its visible questions in a matching repeat.";
			}
			if (!problem && field.optionsSource.rows.kind === "table-rows") {
				const table = naming().maybeTableFor(field.optionsSource.rows.tableId);
				if (table) {
					const { rowLabel, rowValue, rowSort } = field.optionsSource;
					for (const [part, expression, projection] of [
						["label", rowLabel, paths.label],
						["value", rowValue, paths.value],
						["sort", rowSort, paths.sort],
					] as const) {
						if (expression?.kind !== "filtered-nodes" || !projection) continue;
						const ref = serializeWire(projection, {
							target: "xform",
							constraint: false,
						}).text;
						if (
							!recognizedChoiceRef(ref, {
								column: (name) =>
									table.columns.find((c) => c.wireName === name)?.id,
								attribute: (name) =>
									table.attributes?.find((a) => a.wireName === name)?.id,
							})
						) {
							problem = `CommCare HQ's form editor cannot find the choice ${part} in this table.`;
							break;
						}
					}
				}
			}
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			problem = error.message;
		}
		if (problem)
			errors.push(
				validationError(
					"QUERY_CHOICE_BINDING_INVALID",
					"field",
					problem,
					{
						moduleUuid,
						formUuid,
						fieldUuid,
						fieldId: field.id,
						field: "optionsSource",
					},
					{ guidance: problem },
				),
			);
	}
	return errors;
}

/** A Search choice must bind in Core before it can be edited or published. */
export function validateQueriedSearchChoiceSources(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
): ValidationError[] {
	const mod = doc.modules[moduleUuid];
	const inputs = mod.caseListConfig?.searchInputs ?? [];
	const errors: ValidationError[] = [];
	const required = new Map<number, readonly string[]>();
	const invalid = (index: number, problem: string) => {
		const input = inputs[index];
		return validationError(
			"CASE_LIST_SEARCH_INPUT_OPTIONS_FILTER_SCOPE",
			"module",
			problem,
			{
				moduleUuid,
				moduleName: mod.name,
				field: `caseListConfig.searchInputs[${index}].options`,
			},
			{
				inputUuid: input.uuid,
				inputName: input.name,
				index: String(index),
				guidance: problem,
			},
		);
	};
	for (const [index, input] of inputs.entries()) {
		if (!("options" in input) || input.options.kind !== "query") continue;
		let problem: string | undefined;
		try {
			const lookup = naming();
			const types = moduleExpressionContexts(doc, moduleUuid, lookup);
			const itemset = searchPromptWire(input, undefined, types, lookup).itemset;
			if (!itemset) throw new Error("The Search field has no choice paths.");
			const label = itemset.label;
			const paths = {
				rows: itemset.nodeset,
				label:
					label.k === "call" && label.fn === "jr:itext" ? label.args[0] : label,
				value: itemset.value,
				sort: itemset.sort,
			};
			// Core ends the translation marker at the first closing
			// parenthesis, even when the label path contains a call.
			problem =
				input.options.labelAsTranslationId &&
				serializeWire(paths.label, { target: "suite" }).text.includes(")")
					? "CommCare cannot open Search when a translation-key choice label contains a closing parenthesis. Use a choice label that returns text."
					: searchChoiceBindingProblem(paths);
			if (!problem) {
				const rowRefs = new Set(
					[...serializeWire(paths.rows, { target: "suite" }).instances].map(
						({ id }) => id,
					),
				);
				const other = [
					...new Set(
						[paths.label, paths.value, paths.sort]
							.flatMap((path) => [
								...serializeWire(path, { target: "suite" }).instances,
							])
							.map(({ id }) => id)
							.filter((id) => id.startsWith("item-list:") && !rowRefs.has(id)),
					),
				];
				if (other.length) required.set(index, other);
			}
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			problem = error.message;
		}
		if (problem) errors.push(invalid(index, problem));
	}
	if (required.size && !errors.length) {
		const scope = suiteSearchScope(doc.moduleOrder.indexOf(moduleUuid));
		const needed = new Set([...required.values()].flat());
		try {
			const missing = missingSearchChoiceFixtures(doc, naming(), scope, needed);
			for (const [index, ids] of required) {
				const id = ids.find((id) => missing.has(id));
				if (id) {
					const tag = id.slice("item-list:".length);
					errors.push(
						invalid(
							index,
							`Search’s choice label, code or order reads “${tag}”. CommCare needs another part of the same Search entry to load that table, such as a starting value or its choice rows.`,
						),
					);
				}
			}
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			for (const index of required.keys())
				errors.push(invalid(index, error.message));
		}
	}
	return errors;
}

function missingSearchChoiceFixtures(
	doc: BlueprintDoc,
	lookupNaming: LookupWireNaming,
	scope: string,
	needed: ReadonlySet<string>,
): ReadonlySet<string> {
	const reads = new Map([[scope, needed]]);
	const runtimeTarget = {
		server: "production",
		appId: doc.appId,
		domain: "nova-search-validation",
	} as const;
	const profiles = Object.keys(doc.appSettings.installationProfiles ?? {}).map(
		(id) => uuidSchema.parse(id),
	);
	const missing = new Set<string>();
	for (const installationProfileUuid of [undefined, ...profiles]) {
		const options = {
			runtimeTarget,
			lookupNaming,
			installationProfileUuid,
			entryMetadataOnly: true as const,
		};
		const app = expandDoc(doc, options);
		const suite = compileSuiteNavigation(app, doc, options);
		const declarations = readSuiteDetailSources(
			serializeXml(el("suite", {}, [...suite])),
			reads,
		)?.get(scope);
		if (declarations)
			for (const [id, source] of declarations)
				if (source !== `jr://fixture/${id}`) missing.add(id);
	}
	return missing;
}
