import {
	ANDROID_CALLOUT_STRENGTH,
	type AndroidCalloutRecordKey,
	type CaseRowWithCalculated,
} from "@/lib/case-store/store";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import { caseListStepDatumId } from "@/lib/commcare/formLinkProjection";
import { sharedFormSyntax } from "@/lib/commcare/reader/syntaxRead";
import {
	deviceLookupArgumentRows,
	deviceLookupResultWire,
	isLegacyLookupProject,
	lookupEvaluateExtrasControl,
} from "@/lib/commcare/suite/case-list/deviceLookup";
import { inlineSearchInstance } from "@/lib/commcare/suite/case-search/types";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { concat, literal, prop, term } from "@/lib/domain/expression/builders";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import { xpathToString } from "../xpath/coerce";
import { evaluateInDeviceZone } from "../xpath/coreDays";
import { evaluate } from "../xpath/evaluator";
import { invokeGeneratedJavaRosaFunction } from "../xpath/generatedJavaRosaFunctions";
import { javaTrim } from "../xpath/javaString";
import { dayNumberEpochOf, type XPathValue } from "../xpath/types";
import type { PreviewSearchSessionValues } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { SearchScreenXPath } from "./searchExpressionEvaluation";
import {
	type CaseDatabaseSnapshot,
	caseDatabaseXPathInstance,
	type SearchResultsSnapshot,
	searchResultsXPathInstance,
	secondaryXPathInstances,
} from "./xpathInstances";

/** The native host decodes the Android result before passing it into Preview.
 * Presence of `primary` carries Intent.hasExtra("odk_intent_data"), even when
 * the parcel's declared value is null. Identity providers send their matches
 * in Android's order with display strengths already resolved. */
export interface AndroidListLookupReturn {
	readonly primary?: string | null;
	readonly extras?: ReadonlyMap<string, string | null>;
	readonly matches?: readonly {
		readonly key: string;
		readonly strength: string;
	}[];
}

export type AndroidListLookupResult =
	| { readonly kind: "unchanged" }
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "matches"; readonly values: ReadonlyMap<string, string> };

export function androidListLookupResult(
	result: AndroidListLookupReturn | null,
	responseKeys: readonly string[],
): AndroidListLookupResult {
	if (result === null) return { kind: "unchanged" };
	if (Object.hasOwn(result, "primary")) {
		if (typeof result.primary === "string") {
			return { kind: "text", text: javaTrim(result.primary) };
		}
		for (const key of responseKeys) {
			const value = result.extras?.get(key);
			if (typeof value === "string") return { kind: "text", text: value };
		}
		return { kind: "unchanged" };
	}
	if (result.matches === undefined) return { kind: "unchanged" };
	// Core's OrderedHashtable retains the first insertion's position and
	// replaces its value on subsequent puts. Count this table, even if no
	// authorized row has a returned key.
	return {
		kind: "matches",
		values: new Map(result.matches.map(({ key, strength }) => [key, strength])),
	};
}

/** The row loader supplies eligible, authorized rows in case-list order.
 * Multiple cases can share one extra key and each receives its own row. */
export function androidListLookupRows<Row>(
	rows: readonly Row[],
	keyFor: (row: Row) => string | undefined,
	values: ReadonlyMap<string, string>,
): readonly { readonly row: Row; readonly strength: string }[] {
	const byKey = new Map<string, Row[]>();
	for (const row of rows) {
		const key = keyFor(row);
		if (key === undefined || !values.has(key)) continue;
		const matching = byKey.get(key);
		if (matching === undefined) byKey.set(key, [row]);
		else matching.push(row);
	}
	return [...values].flatMap(([key, strength]) =>
		(byKey.get(key) ?? []).map((row) => ({ row, strength })),
	);
}

/** The companion's response field evaluates once for every eligible record. */
export function androidCalloutRecordKey(
	caseType: string,
	lookup: CaseListDeviceLookup,
): AndroidCalloutRecordKey | undefined {
	if (lookup.resultHeading === undefined) return undefined;
	if (lookup.resultFormula !== undefined)
		return { kind: "expression", expression: lookup.resultFormula };
	const affixes = lookup.resultKeyAffixes;
	if (lookup.resultProperty === undefined)
		return { kind: "record-id", ...affixes };
	const property = term(prop(caseType, lookup.resultProperty));
	if (affixes === undefined)
		return { kind: "expression", expression: property };
	const tokens = [
		...(affixes.prefix === undefined ? [] : [term(literal(affixes.prefix))]),
		property,
		...(affixes.suffix === undefined ? [] : [term(literal(affixes.suffix))]),
	];
	return {
		kind: "expression",
		expression: concat(tokens[0], ...tokens.slice(1)),
	};
}

/** The pinned Android client recognizes this project through its account
 * domain in the installed profile. Use the same resolved HQ project as the
 * rest of the worker session. A later force-evaluate row still wins. */
export function androidCalloutLegacyProject(
	session: PreviewSearchSessionValues,
): boolean {
	return isLegacyLookupProject(session.user.commcare_project);
}

export function androidLookupEvaluatesArguments(
	lookup: CaseListDeviceLookup,
	legacyPlainText: boolean,
): boolean {
	if (!legacyPlainText) return true;
	const control = lookup.evaluationControls?.at(-1);
	return control === undefined
		? lookup.evaluateExtras === true
		: control.value === lookupEvaluateExtrasControl.value;
}

/** The physical argument rows are the same ones the suite and HQ JSON
 * carry. Core keeps the final row for each key and consumes the force-evaluate
 * control itself. The legacy installer sends the saved spelling instead. */
export async function androidListLookupExtraValues(args: {
	readonly lookup: CaseListDeviceLookup;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly session: PreviewSearchSessionValues;
	readonly sessionData: Readonly<Record<string, string>>;
	readonly caseListLookupCounts?: readonly number[];
	readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
	readonly caseDatabase: CaseDatabaseSnapshot | null;
	readonly searchResults?: SearchResultsSnapshot;
	readonly searchResultsInstance?: string;
	readonly searchAnswers?: ReadonlyMap<string, string>;
	readonly lookupData?: PreviewLookupData;
	readonly suiteScope?: ReadonlyMap<string, string>;
	readonly legacyPlainText: boolean;
	readonly evaluate: (xpath: SearchScreenXPath) => Promise<XPathValue>;
}): Promise<[string, string][]> {
	const physical = deviceLookupArgumentRows(
		args.lookup,
		moduleExpressionContexts(
			args.doc,
			args.moduleUuid,
			args.lookupData?.naming,
		),
		"suite",
		args.lookupData?.naming,
		caseListStepDatumId(args.doc, args.moduleUuid),
	);
	const rows = new Map(physical.map((row) => [row.key, row]));
	rows.delete(lookupEvaluateExtrasControl.key);
	const literal = !androidLookupEvaluatesArguments(
		args.lookup,
		args.legacyPlainText,
	);
	const instances = secondaryXPathInstances({
		session: args.session,
		sessionData: args.sessionData,
		caseListLookupCounts: args.caseListLookupCounts,
		selectedCases: args.selectedCases,
		caseDatabase: args.caseDatabase,
		caseTypes: args.doc.caseTypes ?? undefined,
		organization: args.doc,
		searchResults: args.searchResults,
		searchResultsInstance: args.searchResultsInstance,
		searchAnswers: args.searchAnswers,
		searchResultsName: args.doc.modules[args.moduleUuid].searchResultsName,
		lookupData: args.lookupData ?? null,
		includeFixtureAliases: true,
		suiteScope: args.suiteScope,
	});
	const payload: [string, string][] = [];
	for (const [key, row] of rows) {
		const text =
			"protocolText" in row
				? row.protocolText
				: serializeWire(row.expression, {
						target: "suite",
					}).text;
		// A syntactically invalid row that survives only as a legacy literal
		// has no worker expression. Core silently skips it in the parsed mode.
		if (!literal && row.expression === undefined) {
			if (!("parseInOrdinaryMode" in row && row.parseInOrdinaryMode)) continue;
			const syntax = sharedFormSyntax(text);
			if (!syntax.ok || syntax.node === undefined) continue;
		}
		payload.push([
			key,
			literal
				? text
				: xpathToString(await args.evaluate({ source: text, instances })),
		]);
	}
	return payload;
}

/** Treat the JavaRosa response expression as a case-list calculation over
 * the same authorized candidate rows. The case index and the supplied
 * fixture/session instances are those available to the worker's device. */
export function rankAndroidCalloutFormulaRows(args: {
	readonly lookup: CaseListDeviceLookup;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly rows: readonly CaseRowWithCalculated[];
	readonly values: ReadonlyMap<string, string>;
	readonly caseDatabase: CaseDatabaseSnapshot;
	readonly searchResults?: SearchResultsSnapshot;
	readonly searchResultsInstance?: string;
	readonly searchAnswers?: ReadonlyMap<string, string>;
	readonly lookupData?: PreviewLookupData;
	readonly suiteScope?: ReadonlyMap<string, string>;
	readonly session: PreviewSearchSessionValues;
	readonly sessionData: Readonly<Record<string, string>>;
	readonly caseListLookupCounts?: readonly number[];
	readonly selectedCases?: Readonly<Record<string, readonly string[]>>;
	readonly timeZone?: string;
}): CaseRowWithCalculated[] {
	// The result row supplies the relative context. A remote Search result
	// lives in the query instance and never enters the worker's casedb.
	const instances = secondaryXPathInstances({
		session: args.session,
		sessionData: args.sessionData,
		caseListLookupCounts: args.caseListLookupCounts,
		selectedCases: args.selectedCases,
		caseDatabase: args.caseDatabase,
		caseTypes: args.doc.caseTypes ?? undefined,
		organization: args.doc,
		searchResults: args.searchResults,
		searchResultsInstance: args.searchResultsInstance,
		searchAnswers: args.searchAnswers,
		searchResultsName: args.doc.modules[args.moduleUuid].searchResultsName,
		lookupData: args.lookupData ?? null,
		includeFixtureAliases: true,
		suiteScope: args.suiteScope,
	});
	const caseTypes = args.doc.caseTypes ?? [];
	const searchInstance =
		args.searchResultsInstance ??
		inlineSearchInstance(args.doc.modules[args.moduleUuid].searchResultsName);
	const rowContext = args.searchResults
		? (instances.get(searchInstance) ??
			searchResultsXPathInstance(
				args.searchResults.rows,
				caseTypes,
				searchInstance,
			))
		: (instances.get("casedb") ??
			caseDatabaseXPathInstance(args.caseDatabase, caseTypes));
	const nodes = new Map(
		rowContext
			.root()
			.children(args.searchResults ? "results" : "casedb")[0]
			?.children("case")
			.map((node) => [String(node.attributes("case_id")[0]?.value()), node]),
	);
	const expression = deviceLookupResultWire(
		args.lookup,
		moduleExpressionContexts(
			args.doc,
			args.moduleUuid,
			args.lookupData?.naming,
		),
		"suite",
		args.lookupData?.naming,
		caseListStepDatumId(args.doc, args.moduleUuid),
	);
	const source = serializeWire(expression, {
		target: "suite",
	}).text;
	return androidListLookupRows(
		args.rows,
		(row) => {
			const contextNode = nodes.get(row.case_id);
			if (!contextNode) return undefined;
			return evaluateInDeviceZone(args.timeZone, () =>
				xpathToString(
					evaluate(source, {
						contextNode,
						contextPath: contextNode.path,
						position: undefined,
						getValue: () => undefined,
						resolveXPathInstance: (id) => instances.get(id),
						invokeGeneratedFunction: invokeGeneratedJavaRosaFunction,
						dayNumberEpoch: dayNumberEpochOf(args.session),
					}),
				),
			);
		},
		args.values,
	).map(({ row, strength }) => ({
		...row,
		calculated: { ...row.calculated, [ANDROID_CALLOUT_STRENGTH]: strength },
	}));
}
