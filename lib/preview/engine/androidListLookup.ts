import type { AndroidCalloutRecordKey } from "@/lib/case-store/store";
import { moduleExpressionContexts } from "@/lib/commcare/expressionContext";
import {
	deviceLookupArgumentRows,
	lookupEvaluateExtrasControl,
} from "@/lib/commcare/suite/case-list/deviceLookup";
import { serializeWire } from "@/lib/commcare/xpath/wire/serialize";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { concat, literal, prop, term } from "@/lib/domain/expression/builders";
import type { CaseListDeviceLookup } from "@/lib/domain/modules";
import { xpathToString } from "../xpath/coerce";
import { javaTrim } from "../xpath/javaString";
import type { XPathValue } from "../xpath/types";
import type { PreviewSearchSessionValues } from "./identity";
import type { PreviewLookupData } from "./lookupEvaluation";
import type { SearchScreenXPath } from "./searchExpressionEvaluation";
import {
	type CaseDatabaseSnapshot,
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

/** The physical argument rows are the same ones the suite and HQ JSON
 * carry. Core keeps the final row for each key and consumes the force-evaluate
 * control itself. The legacy installer sends the saved spelling instead. */
export async function androidListLookupExtraValues(args: {
	readonly lookup: CaseListDeviceLookup;
	readonly doc: BlueprintDoc;
	readonly moduleUuid: Uuid;
	readonly session: PreviewSearchSessionValues;
	readonly sessionData: Readonly<Record<string, string>>;
	readonly caseDatabase: CaseDatabaseSnapshot | null;
	readonly lookupData?: PreviewLookupData;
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
	);
	const rows = new Map(physical.map((row) => [row.key, row]));
	const control = rows.get(lookupEvaluateExtrasControl.key);
	const force =
		control !== undefined &&
		"protocolText" in control &&
		control.protocolText === lookupEvaluateExtrasControl.value;
	rows.delete(lookupEvaluateExtrasControl.key);
	const literal = args.legacyPlainText && !force;
	const instances = secondaryXPathInstances({
		session: args.session,
		sessionData: args.sessionData,
		caseDatabase: args.caseDatabase,
		lookupData: args.lookupData ?? null,
		includeFixtureAliases: true,
	});
	const payload: [string, string][] = [];
	for (const [key, row] of rows) {
		const text =
			"protocolText" in row
				? row.protocolText
				: serializeWire(row.expression, {
						target: "suite",
						interpolation: "none",
					}).text;
		// A syntactically invalid row that survives only as a legacy literal
		// has no worker expression. Core silently skips it in the parsed mode.
		if (!literal && row.expression === undefined) continue;
		payload.push([
			key,
			literal
				? text
				: xpathToString(await args.evaluate({ source: text, instances })),
		]);
	}
	return payload;
}
