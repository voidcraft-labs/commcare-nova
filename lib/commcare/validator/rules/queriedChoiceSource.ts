import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { formExpressionFacts } from "@/lib/domain/expression/context";
import { uuidSchema } from "@/lib/domain/uuid";
import { moduleExpressionContexts } from "../../expressionContext";
import { searchChoiceDeclarationsForMenus } from "../../hq/searchChoiceDeclarations";
import type { LookupWireNaming } from "../../lookup/naming";
import { recognizedChoiceRef } from "../../lookup/readPath";
import {
	choiceBindingProblem,
	conflictingChoiceRepeatPaths,
	isSearchChoiceFixture,
	namedMainChoicePath,
	queriedChoicePaths,
	searchChoiceBindingProblem,
	searchChoiceFixtureSource,
} from "../../queriedChoices";
import { searchPromptWire } from "../../suite/case-search/searchPrompts";
import { rethrowWorkStop } from "../../workMeter";
import { formEmission } from "../../xform/documentFormEmission";
import type { FormExpressionEmission } from "../../xform/formExpressions";
import { evaluableInstances, readFormSyntax } from "../../xpath/formSyntax";
import { serializeWire } from "../../xpath/wire/serialize";
import type { WireExpr } from "../../xpath/wire/tree";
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
	modules: readonly Uuid[],
	naming: () => LookupWireNaming,
): ReadonlyMap<Uuid, ValidationError[]> {
	const findings = new Map<Uuid, ValidationError[]>();
	const requests = new Map<Uuid, ReadonlySet<string>>();
	const checks = new Map<
		Uuid,
		(missing: ReadonlySet<string> | Error) => ValidationError[]
	>();
	for (const moduleUuid of modules) {
		const { errors, required, check } = searchChoiceReads(
			doc,
			moduleUuid,
			naming,
		);
		if (errors.length) findings.set(moduleUuid, errors);
		else if (required.size) {
			requests.set(moduleUuid, new Set([...required.values()].flat()));
			checks.set(moduleUuid, check);
		}
	}
	if (requests.size) {
		try {
			const missing = missingSearchChoiceFixtures(doc, naming(), requests);
			for (const [uuid, check] of checks)
				findings.set(uuid, check(missing.get(uuid) ?? new Set()));
		} catch (error) {
			rethrowWorkStop(error);
			if (!(error instanceof Error)) throw error;
			for (const [uuid, check] of checks) findings.set(uuid, check(error));
		}
	}
	return findings;
}

function searchChoiceReads(
	doc: BlueprintDoc,
	moduleUuid: Uuid,
	naming: () => LookupWireNaming,
) {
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
				// Every instance the three paths can read, on every branch or
				// not: the entry declares none of them on their account. Only a
				// branch no worker can reach reads nothing.
				const other = [
					...new Set(
						[paths.label, paths.value, paths.sort].flatMap((path) =>
							[...evaluatedInstanceIds(path)].filter(
								(id) => !rowRefs.has(id) && !isSearchInputInstance(id),
							),
						),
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
	function check(missing: ReadonlySet<string> | Error) {
		if (missing instanceof Error)
			return [...required.keys()].map((index) =>
				invalid(index, missing.message),
			);
		for (const [index, ids] of required) {
			const id = ids.find((id) => missing.has(id));
			if (id)
				errors.push(
					invalid(
						index,
						`Search’s choice label, code or order reads ${searchChoiceReadName(id)}. CommCare needs another part of the same Search entry to load those data, such as a starting value or its choice rows.`,
					),
				);
		}
		return errors;
	}
	return { errors, required, check };
}

/** The instances Core can read when it evaluates a choice label, code or
 * order: `formSyntax.ts::evaluableInstances` over the printed expression,
 * which the suite oracle reads the same way. An expression the grammar cannot
 * read counts every instance it names. */
function evaluatedInstanceIds(path: WireExpr): ReadonlySet<string> {
	const printed = serializeWire(path, { target: "suite" });
	const parsed = readFormSyntax(printed.text);
	return parsed.ok && parsed.node
		? evaluableInstances(parsed.node)
		: new Set([...printed.instances].map(({ id }) => id));
}

/** Core adds the Search's own answers to the context its choice label, code
 * and order run in (`RemoteQuerySessionManager.java::populateItemSetChoices`
 * through `getEvaluationContextWithUserInputInstance`); every other instance
 * comes from the entry's declarations. */
function isSearchInputInstance(id: string) {
	return id === "search-input" || id.startsWith("search-input:");
}

function searchChoiceReadName(id: string) {
	if (id.startsWith("item-list:")) return `“${id.slice("item-list:".length)}”`;
	if (id === "groups") return "worker groups";
	if (id === "locations") return "places";
	if (id === "commcaresession") return "the worker’s session";
	if (id === "casedb") return "the cases on the device";
	return `the data in “${id}”`;
}

/** The instances a Search entry reads only in its choice label, code or
 * order and does not declare, or declares from another source. HQ declares
 * an entry's instances from the expressions it scans, and those three are not
 * among them, so another part of the entry must read each one. */
function missingSearchChoiceFixtures(
	doc: BlueprintDoc,
	lookupNaming: LookupWireNaming,
	requests: ReadonlyMap<Uuid, ReadonlySet<string>>,
): ReadonlyMap<Uuid, ReadonlySet<string>> {
	const profiles = Object.keys(doc.appSettings.installationProfiles ?? {}).map(
		(id) => uuidSchema.parse(id),
	);
	const missing = new Map<Uuid, Set<string>>();
	for (const installationProfileUuid of [undefined, ...profiles]) {
		const byMenu = searchChoiceDeclarationsForMenus(
			doc,
			lookupNaming,
			requests,
			installationProfileUuid,
		);
		for (const [uuid, declarations] of byMenu)
			for (const [id, source] of declarations)
				if (
					source === null ||
					(isSearchChoiceFixture(id) &&
						source !== searchChoiceFixtureSource(id) &&
						!(
							id === "locations" &&
							source === "jr://fixture/commtrack:locations"
						))
				) {
					const ids = missing.get(uuid) ?? new Set<string>();
					ids.add(id);
					missing.set(uuid, ids);
				}
	}
	return missing;
}
