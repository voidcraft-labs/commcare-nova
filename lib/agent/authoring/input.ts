import { randomUUID } from "node:crypto";
import { v5 as uuidv5 } from "uuid";
import { z } from "zod";
import type { ToolInvocationContext } from "@/lib/agent/workspace/types";
import { parseProseAtom } from "@/lib/doc/expressionText";
import { findContainingForm } from "@/lib/doc/mutations/helpers";
import {
	appLanguageIdentitySchema,
	type BlueprintDoc,
	effectiveAppLocalization,
	fieldKinds,
	languageTag,
	menuWithInheritedCaseSettings,
	moduleUuidOfForm,
	orderedCaseOperations,
	SEARCH_INPUT_RUNTIME_VALUE_TYPES,
	searchInputRuntimeValueType,
	type TranslationEntry,
	type TranslationUnit,
	translationUnitProseSlot,
	translationUnitsById,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import type { SearchInputDecl } from "@/lib/domain/expression/context";
import { readPlaceNames } from "@/lib/organization/pages";
import { bindToolAddress, formOfAuthoredEntryPoint } from "./addresses";
import {
	type AuthoringScopeOptions,
	authoringValueScope,
	enclosingAuthoringTable,
} from "./bindings";
import { allocateCreationIdentities, prepareFormNames } from "./creations";
import { AuthoringInputError } from "./errors";
import {
	type AuthoredExpression,
	parseAuthoringExpression,
} from "./expressionSyntax";
import {
	authoringFingerprint,
	translationReviewRevision,
} from "./fingerprints";
import { prepareFormAuthoring, stageFieldDefaults } from "./formPreparation";
import { parseAuthoringIcon } from "./icons";
import { bindNamedIdentity } from "./identityBindings";
import { namedIdentityInputs } from "./identitySchema";
import { parseAuthoringMessage } from "./messages";
import { proseSlotAt, proseValuePrinter } from "./proseSlots";
import {
	parseQueryCaseNodeTest,
	parseQueryPredicate,
	parseQueryReference,
	parseQueryRelationship,
	parseQueryValue,
} from "./queryExpressions";
import { currentRecordExpression } from "./recordComparisons";
import {
	type AuthoringPath,
	type AuthoringValueDecoders,
	decodeAuthoringValues,
} from "./schema";
import {
	normalizeText,
	printAuthoringText,
	textHoldsCalculatedValue,
} from "./text";
import { authoringToolSchema } from "./toolSchema";

type Input = Record<string, unknown>;
const record = z.record(z.string(), z.unknown());
const records = z.array(record);
const expression = z.union([z.string(), z.boolean()]);
const valueExpression = z.union([z.string(), z.number(), z.boolean()]);

function optionalId(value: unknown): Uuid | undefined {
	return value == null ? undefined : uuidSchema.parse(value);
}

function searchType(input: Input) {
	if (input.kind === "hidden") return "text" as const;
	const found = Object.entries(SEARCH_INPUT_RUNTIME_VALUE_TYPES).find(
		([type]) => type === input.type,
	);
	if (!found)
		throw new AuthoringInputError(
			`Unknown Search answer type: ${String(input.type)}.`,
		);
	return found[1];
}

function collectPlaceNames(node: AuthoredExpression, names: Set<string>) {
	if (node.kind === "call") {
		const [argument] = node.args;
		if (
			node.name === "location" &&
			argument?.kind === "literal" &&
			typeof argument.value === "string"
		)
			names.add(argument.value);
		for (const child of node.args) collectPlaceNames(child, names);
	} else if (node.kind === "binary") {
		collectPlaceNames(node.left, names);
		collectPlaceNames(node.right, names);
	} else if (node.kind === "negative") collectPlaceNames(node.value, names);
}

function readsTableCatalog(node: AuthoredExpression): boolean {
	switch (node.kind) {
		case "call":
			return (
				["lookup", "table-column", "table-rows"].includes(node.name) ||
				node.args.some((arg) => readsTableCatalog(arg))
			);
		case "binary":
			return readsTableCatalog(node.left) || readsTableCatalog(node.right);
		case "negative":
			return readsTableCatalog(node.value);
		case "reference":
			return node.namespace === "row";
		default:
			return false;
	}
}

function formScope(doc: BlueprintDoc, formUuid: Uuid): AuthoringScopeOptions {
	const moduleUuid = moduleUuidOfForm(doc, formUuid);
	const form = doc.forms[formUuid];
	return {
		doc,
		formUuid,
		moduleUuid,
		currentCaseType:
			(form?.type === "followup" || form?.type === "close") && moduleUuid
				? doc.modules[moduleUuid]?.caseType
				: undefined,
		operations: (form ? orderedCaseOperations(form) : []).map((operation) => ({
			uuid: operation.uuid,
			name: operation.id,
		})),
	};
}

interface ScopedInput {
	path: AuthoringPath;
	options: AuthoringScopeOptions;
}

/** The prepared request is bound once inside the workspace invocation. It owns
 * no persistence and never retries a canonical write or rebinds a receipt. */
export async function prepareAuthoringInput<S extends z.ZodType>(args: {
	toolName: string;
	schema: S;
	input: unknown;
	ctx: ToolInvocationContext;
}): Promise<z.output<S>> {
	try {
		return await prepareInput(args);
	} catch (error) {
		if (error instanceof z.ZodError)
			throw new AuthoringInputError(
				error.issues
					.map(
						(issue) => `${issue.path.join(".") || "input"}: ${issue.message}`,
					)
					.join("; "),
			);
		throw error;
	}
}

async function prepareInput<S extends z.ZodType>(args: {
	toolName: string;
	schema: S;
	input: unknown;
	ctx: ToolInvocationContext;
}): Promise<z.output<S>> {
	const { toolName, schema, ctx } = args;
	const input = record.parse(structuredClone(args.input));
	const doc = ctx.snapshot.doc;
	bindToolAddress(toolName, input, doc);
	const fieldUuid = optionalId(input.fieldUuid);
	const formUuid =
		optionalId(input.formUuid) ??
		formOfAuthoredEntryPoint(toolName, input, doc) ??
		(fieldUuid ? findContainingForm(doc, fieldUuid) : undefined);
	const moduleUuid =
		optionalId(input.moduleUuid) ??
		(formUuid ? moduleUuidOfForm(doc, formUuid) : undefined);
	const root: AuthoringScopeOptions = {
		doc,
		...(formUuid
			? { ...formScope(doc, formUuid), moduleUuid }
			: { moduleUuid }),
		...(!formUuid &&
			moduleUuid && {
				currentCaseType: menuWithInheritedCaseSettings(doc, moduleUuid)
					?.caseType,
			}),
	};
	const scopes: ScopedInput[] = [{ path: [], options: root }];
	if (toolName === "updateCaseProperty")
		root.currentCaseType = z.string().parse(input.caseType);
	if (toolName === "updateModule" && input.case_type !== undefined)
		root.currentCaseType =
			z.string().nullable().parse(input.case_type) ?? undefined;
	const existingField = fieldUuid ? doc.fields[fieldUuid] : undefined;
	const existingOptions =
		existingField &&
		"optionsSource" in existingField &&
		existingField.optionsSource.kind === "inline"
			? existingField.optionsSource.options
			: [];
	// Disposable places are an external effect, without a staged mutation
	// receipt. Keep their allocated identities stable if this call is replayed
	// after its committed result was lost, including references by place name.
	if (toolName === "startAppTest" && input.places !== undefined) {
		const places = records.parse(input.places);
		input.places = places;
		for (const [index, place] of places.entries())
			place.uuid ??= uuidv5(
				JSON.stringify([
					ctx.appId,
					ctx.userId,
					ctx.invocation.requestId,
					index,
				]),
				uuidv5.URL,
			);
	}
	stageFieldDefaults(toolName, input, doc);
	/* An otherwise link omitted or null linkUuid asks Nova to mint it; one
	 * identity then keys its carried values here and in the tool. Only the
	 * link arm has the slot, so the generic creation walk does not mint it. */
	if (toolName === "setFormOtherwise") {
		const otherwise = record.safeParse(input.otherwise);
		if (
			otherwise.success &&
			otherwise.data.kind === "link" &&
			otherwise.data.linkUuid == null
		)
			input.otherwise = {
				...otherwise.data,
				linkUuid: uuidSchema.parse(randomUUID()),
			};
	}
	/* A page named by no sectionUuid is a new page; it takes its identity
	 * here, so a calculated value in its title is parsed in that page's own
	 * label slot (`proseSlots.ts`) and the planner creates the page under it. */
	if (toolName === "setFormSections" && Array.isArray(input.sections))
		input.sections = records
			.parse(input.sections)
			.map((section) =>
				section.sectionUuid == null
					? { ...section, sectionUuid: uuidSchema.parse(randomUUID()) }
					: section,
			);
	allocateCreationIdentities(toolName, input, (spec, item) => {
		if (spec.entityKind !== "option" || typeof item.value !== "string")
			return undefined;
		const matches = existingOptions.filter(
			(option) => option.value === item.value,
		);
		return matches.length === 1 ? matches[0].uuid : undefined;
	});
	if (toolName === "createModule")
		root.moduleUuid = uuidSchema.parse(input.moduleUuid);

	if (toolName === "createModule") {
		root.currentCaseType =
			z.string().nullish().parse(input.case_type) ?? undefined;
	} else if (toolName === "addFields") {
		if (!formUuid)
			throw new AuthoringInputError(
				"Choose the form that will receive these fields.",
			);
		const prepared = prepareFormNames({
			doc,
			formUuid,
			fields: z.array(z.unknown()).parse(input.fields),
			parent: z.string().optional().parse(input.parentUuid),
		});
		root.fields = prepared.names;
		input.fields = prepared.fields;
	} else if (toolName === "editField") {
		if (!fieldUuid || !formUuid || !existingField)
			throw new AuthoringInputError("The field is no longer in this app.");
		const updates = record.parse(input.updates);
		updates.kind ??= existingField.kind;
		root.fields = prepareFormNames({
			doc,
			formUuid,
			edit: {
				uuid: fieldUuid,
				id: z.string().optional().parse(updates.id),
				kind: z.enum(fieldKinds).parse(updates.kind),
			},
		}).names;
		input.updates = updates;
	}

	if (toolName === "configureCaseList" || toolName === "addSearchInputs") {
		const additions = records.parse(input.searchInputs ?? []);
		const inputs: SearchInputDecl[] = additions
			.filter((item) => item.kind !== "address")
			.map((item) => ({
				uuid: uuidSchema.parse(item.searchInputUuid),
				name: z.string().parse(item.name),
				data_type: searchType(item),
			}));
		root.inputs = [
			...(moduleUuid
				? (doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? []).map(
						(item) => ({
							uuid: item.uuid,
							name: item.name,
							data_type: searchInputRuntimeValueType(item),
						}),
					)
				: []),
			...inputs,
		];
	}
	if (toolName === "updateSearchInput" && moduleUuid) {
		if (typeof input.searchInputUuid === "string")
			bindNamedIdentity({
				toolName,
				input,
				scope: root,
				slot: {
					family: "search-input",
					path: ["searchInputUuid"],
					value: input.searchInputUuid,
					replace: (value) => {
						input.searchInputUuid = value;
					},
				},
			});
		const replacement = record.parse(input.searchInput);
		const uuid = uuidSchema.parse(input.searchInputUuid);
		const current = doc.modules[moduleUuid]?.caseListConfig?.searchInputs ?? [];
		root.inputs = [
			...current
				.filter((item) => item.uuid !== uuid)
				.map((item) => ({
					uuid: item.uuid,
					name: item.name,
					data_type: searchInputRuntimeValueType(item),
				})),
			...(replacement.kind === "address"
				? []
				: [
						{
							uuid,
							name: z.string().parse(replacement.name),
							data_type: searchType(replacement),
						},
					]),
		];
	}
	if (toolName === "addCaseOperations") {
		root.operations = [
			...(root.operations ?? []),
			...records.parse(input.operations).map((operation) => ({
				uuid: uuidSchema.parse(operation.operationUuid),
				name: z.string().parse(record.parse(operation.operation).id),
			})),
		];
	}
	if (toolName === "addAutomations") {
		for (const [index, automation] of records
			.parse(input.automations)
			.entries())
			scopes.push({
				path: ["automations", index],
				options: {
					...root,
					currentCaseType: z.string().parse(automation.caseType),
				},
			});
	} else if (toolName === "updateAutomation") {
		root.currentCaseType = z
			.string()
			.parse(record.parse(input.automation).caseType);
	}

	// Read authorized catalogs only when a name or expression needs them. These
	// server reads prepare no rows and add no model context.
	let tables: AuthoringScopeOptions["tables"];
	let locations: AuthoringScopeOptions["locations"];
	let tablesLoaded = false;
	async function loadTables() {
		if (tablesLoaded) return;
		tables = (await ctx.lookupCatalog?.())?.definitions;
		tablesLoaded = true;
	}
	const placeNames = new Set<string>();
	async function loadLocations(names: Iterable<string>) {
		const missing = [...names].filter((name) => !placeNames.has(name));
		if (!missing.length || ctx.appId === null) return;
		for (const name of missing) placeNames.add(name);
		const matches = await readPlaceNames(
			{
				appId: ctx.appId,
				projectId: ctx.projectId,
				actorUserId: ctx.userId,
				role: "tool",
			},
			missing,
		);
		locations = [
			...new Map(
				[...(locations ?? []), ...matches].map((row) => [row.uuid, row]),
			).values(),
		];
	}
	const lookupIndex = () =>
		new Map((tables ?? []).map((table) => [table.id, table]));
	const units =
		toolName === "updateTranslations" ? translationUnitsById(doc) : undefined;
	const translated = new Map<number, TranslationUnit>();
	const reviewed = new Map<number, TranslationEntry>();
	if (units) {
		const identity = appLanguageIdentitySchema.parse(
			Object.fromEntries(
				Object.entries(record.parse(input.language)).filter(
					([, value]) => value != null,
				),
			),
		);
		const entries =
			effectiveAppLocalization(doc.localization).translations[
				languageTag(identity)
			] ?? {};
		const updates = records.parse(input.updates);
		input.updates = updates;
		for (const [index, update] of updates.entries()) {
			const unit = [...units.values()].find(
				(unit) => unit.id === update.unitId,
			);
			if (!unit)
				throw new AuthoringInputError(
					`Translation ${String(update.unitId)} is no longer in this app.`,
				);
			translated.set(index, unit);
			if (update.operation === "review") {
				const entry = entries[unit.id];
				if (
					!entry ||
					update.revision !==
						translationReviewRevision(languageTag(identity), unit, entry)
				)
					throw new AuthoringInputError(
						"The source or translation changed. Read the current translation before reviewing it.",
					);
				reviewed.set(index, entry);
				delete update.revision;
				if (
					typeof entry.value !== "string" &&
					entry.value.parts.some((part) => part.kind === "value")
				)
					await loadTables();
				update.expectedValue =
					typeof entry.value === "string"
						? entry.value
						: printAuthoringText(
								entry.value,
								doc,
								proseValuePrinter(
									doc,
									translationUnitProseSlot(unit),
									lookupIndex(),
								),
							);
				update.expectedSourceFingerprint = authoringFingerprint(
					entry.sourceFingerprint,
				);
				update.expectedCurrentSourceFingerprint = authoringFingerprint(
					unit.sourceFingerprint,
				);
			}
			for (const key of [
				"expectedSourceFingerprint",
				"expectedCurrentSourceFingerprint",
			]) {
				if (update[key] === undefined) continue;
				const proof =
					key === "expectedSourceFingerprint" && update.operation === "review"
						? entries[unit.id]?.sourceFingerprint
						: unit.sourceFingerprint;
				if (proof === undefined || update[key] !== authoringFingerprint(proof))
					throw new AuthoringInputError(
						"The source text changed. Read its current translation entry before editing it.",
					);
				update[key] = proof;
			}
			const owner = unit.owner;
			scopes.push({
				path: ["updates", index],
				options: {
					doc,
					...("formUuid" in owner
						? formScope(doc, owner.formUuid)
						: "moduleUuid" in owner
							? {
									moduleUuid: owner.moduleUuid,
									currentCaseType: menuWithInheritedCaseSettings(
										doc,
										owner.moduleUuid,
									)?.caseType,
								}
							: {}),
				},
			});
		}
	}

	function optionsAt(path: AuthoringPath) {
		const selected = scopes
			.filter((scope) =>
				scope.path.every((part, index) => path[index] === part),
			)
			.at(-1);
		if (!selected)
			throw new AuthoringInputError("This content has no authoring scope.");
		return { ...selected.options, tables, locations };
	}
	const references = namedIdentityInputs(
		toolName,
		authoringToolSchema(toolName, schema).identitySchema,
		input,
	).filter((slot) => !uuidSchema.validate(slot.value));
	if (references.some((slot) => slot.family.startsWith("lookup-")))
		await loadTables();
	await loadLocations(
		references
			.filter((slot) => slot.family === "location")
			.map((slot) => slot.value),
	);
	// Resolve owners before their children, independent of JSON property order.
	const priority = (family: string) =>
		family === "module" || family === "lookup-table"
			? 0
			: family === "form" || family === "lookup-column"
				? 1
				: family === "field"
					? 2
					: 3;
	for (const slot of references.sort(
		(a, b) => priority(a.family) - priority(b.family),
	))
		bindNamedIdentity({ toolName, input, slot, scope: optionsAt(slot.path) });
	const preparedForms = prepareFormAuthoring({
		toolName,
		input,
		ctx,
		formUuid,
		moduleUuid: root.moduleUuid,
		lookup: lookupIndex,
		authoringAt(path) {
			const scope = scopeAt(path);
			return {
				resolveFormExactName: scope.resolveFieldPath,
				resolveFormShortName: scope.resolveField,
				selectedCaseType: scope.currentCaseType,
			};
		},
	});
	for (const scope of scopes) {
		if (scope.options.formUuid !== undefined)
			scope.options.form = preparedForms.forms.get(scope.options.formUuid);
	}
	const expressionPlaces = new Set<string>();
	let needsTables = false;
	const scanFamily =
		(family: string) => (value: unknown, path: AuthoringPath) => {
			if (family === "xpath") {
				needsTables = true;
				preparedForms.register(value, path);
			}
			// A calculated value is form logic, which may read a data table. It
			// is read by the rule the text's parse reads it by.
			if (
				(family === "text" || family === "localized") &&
				typeof value === "string" &&
				textHoldsCalculatedValue(value)
			)
				needsTables = true;
			if (
				["condition", "caseNodeTest", "value", "reference"].includes(family)
			) {
				const expression = parseAuthoringExpression(
					valueExpression.parse(value),
				);
				collectPlaceNames(expression, expressionPlaces);
				needsTables ||=
					enclosingAuthoringTable(input, path) !== undefined ||
					readsTableCatalog(expression);
			}
			return value;
		};
	const scan: AuthoringValueDecoders = {
		text: scanFamily("text"),
		message: scanFamily("message"),
		localized: scanFamily("localized"),
		xpath: scanFamily("xpath"),
		condition: scanFamily("condition"),
		caseNodeTest: scanFamily("caseNodeTest"),
		value: scanFamily("value"),
		reference: scanFamily("reference"),
		relationship: scanFamily("relationship"),
		icon: scanFamily("icon"),
		moduleIcon: scanFamily("moduleIcon"),
		formIcon: scanFamily("formIcon"),
		datum: scanFamily("datum"),
	};
	decodeAuthoringValues(schema, input, scan);
	if (needsTables) await loadTables();
	await loadLocations(expressionPlaces);

	function scopeAt(path: AuthoringPath, family?: "record") {
		const searchValidation = [
			"configureCaseList",
			"addSearchInputs",
			"updateSearchInput",
		].includes(toolName);
		const options = optionsAt(path);
		return authoringValueScope(
			{
				...options,
				currentRecordExpression:
					family === "record"
						? currentRecordExpression(toolName, input, path, options, fieldUuid)
						: undefined,
			},
			input,
			path,
			searchValidation,
		);
	}
	function textAt(value: unknown, path: AuthoringPath) {
		const scope = scopeAt(path);
		const slot = proseSlotAt(toolName, input, path, doc);
		return normalizeText(z.string().parse(value), (name) =>
			parseProseAtom(
				{
					doc,
					formUuid: scope.formUuid,
					form: optionsAt(path).form,
					authoring: {
						resolveFormExactName: scope.resolveFieldPath,
						resolveFormShortName: scope.resolveField,
						selectedCaseType: scope.currentCaseType,
					},
				},
				name,
				slot,
				lookupIndex(),
			),
		);
	}
	const decoders: AuthoringValueDecoders = {
		text: textAt,
		xpath: (_value, path) => preparedForms.parse(path),
		datum: (_value, path) => preparedForms.datum(path),
		condition: (value, path) =>
			parseQueryPredicate(expression.parse(value), scopeAt(path, "record")),
		caseNodeTest: (value, path) =>
			parseQueryCaseNodeTest(
				valueExpression.parse(value),
				scopeAt(path, "record"),
			),
		value: (value, path) =>
			parseQueryValue(valueExpression.parse(value), scopeAt(path, "record")),
		reference: (value, path) =>
			parseQueryReference(valueExpression.parse(value), scopeAt(path)),
		relationship: (value) => parseQueryRelationship(z.string().parse(value)),
		message(value, path) {
			const scope = scopeAt(path);
			return parseAuthoringMessage(
				z.string().parse(value),
				scope.currentCaseType ?? "",
				scope.typeContext.facts.caseTypes,
			);
		},
		localized(value, path) {
			const index = path[1];
			const entry = typeof index === "number" ? reviewed.get(index) : undefined;
			if (entry && path.at(-1) === "expectedValue")
				return structuredClone(entry.value);
			const unit =
				typeof index === "number" ? translated.get(index) : undefined;
			if (!unit)
				throw new AuthoringInputError(
					"Choose the source text before translating it.",
				);
			return unit.valueKind === "text"
				? z.string().parse(value)
				: textAt(value, path);
		},
		icon: parseAuthoringIcon,
		moduleIcon: parseAuthoringIcon,
		formIcon: parseAuthoringIcon,
	};
	return schema.parse(decodeAuthoringValues(schema, input, decoders));
}
