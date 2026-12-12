// lib/case-store/sample/heuristic.ts
//
// `HeuristicCaseGenerator` — the shipped `SampleCaseGenerator`.
// Schema-driven, deterministic per `(appId, caseType.name, seed)`.
// Per-`data_type` dispatch with a property-name heuristic that
// picks a matching pool variant (e.g. `name` → names pool,
// `address` → address pool, `age` → uniform 15-80, etc.); pools
// live under `./pools/`.
//
// The generator does NOT write to the database, derive
// `case_indices`, or validate against JSON Schema —
// `CaseStore.generateSampleData` routes generated rows through the
// same bulk-insert path real inserts use, so all three concerns
// run uniformly at the case-store layer.

import {
	CASE_SCALAR_PROPERTY_NAMES,
	type CaseProperty,
	type CasePropertyDataType,
	type CaseType,
} from "@/lib/domain";
import { unhandledKindMessage } from "@/lib/domain/expression/errors";
import { recordFromEntries } from "@/lib/domain/records";
import type { JsonObject, JsonValue } from "../sql/database";
import type { CaseInsert } from "../store";
import type { SampleCaseGenerator, SampleGeneratorArgs } from "./generator";
import { pickAddressLine } from "./pools/addresses";
import {
	composeDateRangeGenerators,
	type DateRangeGenerators,
	pickDateRangeKindForPropertyName,
} from "./pools/dates";
import { pickCityClusteredGeopoint } from "./pools/geopoints";
import { pickFullName, pickGivenName } from "./pools/names";
import { createSeededPrng, type SeededPrng } from "./prng";

// ---------------------------------------------------------------
// `HeuristicCaseGenerator`
// ---------------------------------------------------------------

/**
 * The shipped `SampleCaseGenerator`. Stateless — every call
 * constructs a fresh PRNG and date-range generators from the seed.
 */
export class HeuristicCaseGenerator implements SampleCaseGenerator {
	generate(args: SampleGeneratorArgs): ReadonlyArray<CaseInsert> {
		const caseType = args.caseType;
		const generatorSeed = `${args.appId}::${caseType.name}::${args.seed}`;
		const prng = createSeededPrng(generatorSeed);
		// External IDs get an independent stream. Adding this standard
		// top-level value must not advance the long-standing property/name/
		// parent PRNG sequence and silently re-randomize every other sample.
		const externalIdStart =
			1000 + createSeededPrng(`${generatorSeed}::external-id`).pickIndex(8000);
		const dateGenerators = composeDateRangeGenerators(prng, REFERENCE_DATE);

		// Empty parent-id list produces orphan rows (parent_case_id
		// stays null) — still valid case data.
		const parentIds = resolveParentIds({
			caseType,
			parentRefs: args.parentRefs,
		});

		const rows: CaseInsert[] = [];
		for (let i = 0; i < args.count; i++) {
			const properties: JsonObject = recordFromEntries<JsonValue>([]);
			for (const property of caseType.properties) {
				// Explicit standard entries can remain in the catalog for
				// authoring metadata/order, but every standard value is backed
				// by a first-class case column. The JSONB generator must use the
				// same exclusion set as schema and index projection.
				if (CASE_SCALAR_PROPERTY_NAMES.has(property.name)) continue;
				properties[property.name] = pickValueForProperty({
					property,
					prng,
					dateGenerators,
				});
			}
			rows.push({
				case_type: caseType.name,
				// Pool contract guarantees non-empty, satisfying the
				// column's `length > 0` CHECK.
				case_name: pickFullName(prng),
				// Standard case metadata lives in its scalar column, not the
				// JSONB property document. A seed-specific starting number plus
				// the row position keeps the default sample batch both realistic
				// and collision-free.
				external_id: sampleExternalId({
					caseTypeName: caseType.name,
					start: externalIdStart,
					rowIndex: i,
				}),
				status: "open",
				properties,
				// `?? null` is defensive — `pickIndex(N)` returns
				// `[0, N)` so the lookup is defined whenever
				// `length > 0`, but surfacing `null` is safer than
				// `undefined` reaching the JSONB serializer.
				parent_case_id:
					parentIds.length > 0
						? (parentIds[prng.pickIndex(parentIds.length)] ?? null)
						: null,
			});
		}
		return rows;
	}
}

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

/**
 * Module-level reference date for date-range pools. Pinned so the
 * same `(appId, caseType.name, seed)` yields the same output
 * without any clock read. Bumping this shifts every `dob` /
 * `registration` / `recent-event` value; snapshot-style tests
 * would re-baseline.
 */
const REFERENCE_DATE = new Date("2026-05-01T00:00:00.000Z");

/**
 * Resolve the parent-id list for the case type. Empty list when
 * the case type has no `parent_type` or no matching entry in
 * `parentRefs` — the generator emits orphan rows.
 */
function resolveParentIds(args: {
	caseType: CaseType;
	parentRefs: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
}): ReadonlyArray<string> {
	if (args.caseType.parent_type === undefined) {
		return [];
	}
	if (args.parentRefs === undefined) {
		return [];
	}
	const matches = args.parentRefs.get(args.caseType.parent_type);
	return matches ?? [];
}

/**
 * Per-`data_type` dispatch. The explicit `CasePropertyDataType`
 * annotation pins the switch as exhaustive at compile time; a
 * future enum variant surfaces as a `never` assignment.
 */
function pickValueForProperty(args: {
	property: CaseProperty;
	prng: SeededPrng;
	dateGenerators: DateRangeGenerators;
}): JsonValue {
	const dataType: CasePropertyDataType = args.property.data_type ?? "text";
	switch (dataType) {
		case "text":
			return pickTextValue(args.property, args.prng);
		case "int":
			return pickIntValue(args.property, args.prng);
		case "decimal":
			return pickDecimalValue(args.property, args.prng);
		case "date":
			return args.dateGenerators.pickDate(
				pickDateRangeKindForPropertyName(args.property.name),
			);
		case "datetime":
			return args.dateGenerators.pickDatetime(
				pickDateRangeKindForPropertyName(args.property.name),
			);
		case "time":
			return args.dateGenerators.pickTime();
		case "single_select":
			return pickSingleSelectValue(args.property, args.prng);
		case "multi_select":
			return pickMultiSelectValue(args.property, args.prng);
		case "geopoint":
			return pickCityClusteredGeopoint(args.prng);
		default: {
			const _exhaustive: never = dataType;
			throw new Error(
				unhandledKindMessage({
					where: "case-store.HeuristicCaseGenerator.pickValueForProperty",
					family: "CasePropertyDataType",
					received: _exhaustive,
					knownKinds: [
						"text",
						"int",
						"decimal",
						"date",
						"datetime",
						"time",
						"single_select",
						"multi_select",
						"geopoint",
					],
				}),
			);
		}
	}
}

const MEDICATION_EXAMPLES = [
	"Amoxicillin",
	"Paracetamol",
	"Metformin",
	"Oral rehydration salts",
	"Iron and folic acid",
	"Artemether-lumefantrine",
] as const;

const MEDICATION_PROPERTY_TERMS: ReadonlySet<string> = new Set([
	"medication",
	"medications",
	"medicine",
	"medicines",
	"drug",
	"drugs",
	"treatment",
	"treatments",
]);

const MEDICATION_DOSE_EXAMPLES = [
	"500 mg",
	"250 mg",
	"10 mL",
	"1 tablet",
	"2 tablets",
	"5 mg once daily",
] as const;

const MEDICATION_STATUS_EXAMPLES = [
	"Active",
	"Completed",
	"Paused",
	"Stopped",
	"Awaiting refill",
] as const;

const MEDICATION_NOTE_EXAMPLES = [
	"Take with food",
	"Morning dose confirmed",
	"No side effects reported",
	"Review at next visit",
	"Refill requested",
] as const;

const FACILITY_EXAMPLES = [
	"Riverside Health Centre",
	"Central Community Clinic",
	"North District Hospital",
	"Hillview Medical Centre",
	"Lakeside Health Post",
	"Green Valley Clinic",
] as const;

const FACILITY_PROPERTY_TERMS: ReadonlySet<string> = new Set([
	"clinic",
	"clinics",
	"facility",
	"facilities",
	"hospital",
	"hospitals",
	"site",
	"sites",
]);

const GENERIC_TEXT_EXAMPLES = [
	"Follow-up needed",
	"Ready for review",
	"Information confirmed",
	"No concerns reported",
	"Details updated",
	"Awaiting confirmation",
] as const;

const STATUS_TEXT_EXAMPLES = [
	"Active",
	"Pending",
	"Complete",
	"Needs follow-up",
	"On hold",
] as const;

const IDENTIFIER_TERMS: ReadonlySet<string> = new Set([
	"id",
	"identifier",
	"code",
	"number",
	"reference",
	"ref",
	"record",
	"serial",
]);

type NonEmptyTextExamples = readonly [string, ...string[]];

function pickTextExample(
	examples: NonEmptyTextExamples,
	prng: SeededPrng,
): string {
	return examples[prng.pickIndex(examples.length)] ?? examples[0];
}

function includesAny(
	terms: readonly string[],
	candidates: ReadonlySet<string>,
): boolean {
	return terms.some((term) => candidates.has(term));
}

function identifierPrefix(terms: readonly string[]): string {
	if (terms.includes("patient") || terms.includes("client")) return "PAT";
	if (terms.includes("household") || terms.includes("family")) return "HH";
	if (terms.includes("visit") || terms.includes("appointment")) return "VIS";
	if (terms.includes("external")) return "EXT";
	if (terms.includes("record")) return "REC";
	if (
		terms.includes("clinic") ||
		terms.includes("facility") ||
		terms.includes("hospital")
	) {
		return "FAC";
	}
	const semantic = terms.find(
		(term) => term.length > 1 && !IDENTIFIER_TERMS.has(term),
	);
	return (semantic ?? "REF").slice(0, 3).toUpperCase();
}

function sampleExternalId(args: {
	caseTypeName: string;
	start: number;
	rowIndex: number;
}): string {
	const caseTypeTerms = args.caseTypeName
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
	const number = String(args.start + args.rowIndex).padStart(4, "0");
	return `${identifierPrefix(caseTypeTerms)}-${number}`;
}

function pickIdentifierValue(
	terms: readonly string[],
	prng: SeededPrng,
): string {
	const number = String(1000 + prng.pickIndex(9000));
	return `${identifierPrefix(terms)}-${number}`;
}

/**
 * Property-name heuristic for text values. Domain-specific matches
 * precede the broad `name` rule so `medication_name` and
 * `clinic_name` remain useful examples instead of becoming people.
 */
function pickTextValue(property: CaseProperty, prng: SeededPrng): string {
	const normalized = property.name.toLowerCase();
	const terms = normalized.split(/[^a-z0-9]+/).filter(Boolean);
	const medicationRelated = includesAny(terms, MEDICATION_PROPERTY_TERMS);
	if (
		medicationRelated &&
		(terms.includes("dose") ||
			terms.includes("dosage") ||
			terms.includes("strength"))
	) {
		return pickTextExample(MEDICATION_DOSE_EXAMPLES, prng);
	}
	if (medicationRelated && terms.includes("status")) {
		return pickTextExample(MEDICATION_STATUS_EXAMPLES, prng);
	}
	if (
		medicationRelated &&
		(terms.includes("notes") ||
			terms.includes("note") ||
			terms.includes("comment") ||
			terms.includes("instructions"))
	) {
		return pickTextExample(MEDICATION_NOTE_EXAMPLES, prng);
	}
	if (normalized.includes("phone")) {
		return pickPhoneNumber(prng);
	}
	if (normalized.includes("email")) {
		return pickEmail(prng);
	}
	if (
		normalized.includes("address") ||
		normalized.includes("street") ||
		normalized.includes("village") ||
		normalized.includes("location")
	) {
		return pickAddressLine(prng);
	}
	if (includesAny(terms, IDENTIFIER_TERMS)) {
		return pickIdentifierValue(terms, prng);
	}
	if (
		medicationRelated &&
		(terms.length === 1 ||
			terms.includes("name") ||
			terms.includes("given") ||
			terms.includes("current") ||
			terms.includes("prescribed"))
	) {
		return pickTextExample(MEDICATION_EXAMPLES, prng);
	}
	const facilityRelated = includesAny(terms, FACILITY_PROPERTY_TERMS);
	if (
		facilityRelated &&
		(terms.length === 1 ||
			terms.includes("name") ||
			terms.includes("assigned") ||
			terms.includes("current"))
	) {
		return pickTextExample(FACILITY_EXAMPLES, prng);
	}
	if (normalized.includes("first_name") || normalized.includes("given")) {
		return pickGivenName(prng);
	}
	if (normalized.includes("name")) {
		return pickFullName(prng);
	}
	if (terms.includes("status") || terms.includes("state")) {
		return pickTextExample(STATUS_TEXT_EXAMPLES, prng);
	}
	return pickTextExample(GENERIC_TEXT_EXAMPLES, prng);
}

function pickPhoneNumber(prng: SeededPrng): string {
	// Country codes biased toward common CommCare-deployment regions.
	const countryCodes = ["+1", "+44", "+91", "+234", "+254", "+27", "+880"];
	const country = countryCodes[prng.pickIndex(countryCodes.length)] ?? "+1";
	const digits = String(prng.pickIndex(10_000_000_000)).padStart(10, "0");
	return `${country} ${digits}`;
}

function pickEmail(prng: SeededPrng): string {
	const given = pickGivenName(prng).toLowerCase();
	const idx = prng.pickIndex(10_000);
	return `${given}${idx}@example.org`;
}

/**
 * Property-name heuristic: `age` → uniform 15-80;
 * `count` / `quantity` / `number` / `total` / `qty` → 0-1000;
 * default 0-100.
 */
function pickIntValue(property: CaseProperty, prng: SeededPrng): number {
	const normalized = property.name.toLowerCase();
	if (normalized.includes("age")) {
		// Working-age band for case-management demos; child + elder
		// out of scope for this distribution.
		return 15 + prng.pickIndex(65);
	}
	if (
		normalized.includes("count") ||
		normalized.includes("quantity") ||
		normalized.includes("number") ||
		normalized.includes("total") ||
		normalized.includes("qty")
	) {
		return prng.pickIndex(1000);
	}
	return prng.pickIndex(100);
}

/**
 * Property-name heuristic: `weight` → 2.5-100 kg;
 * `height` → 40-200 cm; `temperature` → 35.5-40.5 °C;
 * default `[0, 100)`.
 */
function pickDecimalValue(property: CaseProperty, prng: SeededPrng): number {
	const normalized = property.name.toLowerCase();
	if (normalized.includes("weight")) {
		return Math.round((2.5 + prng.pickFloat() * 97.5) * 100) / 100;
	}
	if (normalized.includes("height")) {
		return Math.round((40 + prng.pickFloat() * 160) * 100) / 100;
	}
	if (normalized.includes("temperature")) {
		return Math.round((35.5 + prng.pickFloat() * 5) * 100) / 100;
	}
	return Math.round(prng.pickFloat() * 10000) / 100;
}

/**
 * Uniform sample over the option set. Empty-options blueprints
 * (mid-edit) return `""` — matches the JSON Schema validator's
 * permissive fallback.
 */
function pickSingleSelectValue(
	property: CaseProperty,
	prng: SeededPrng,
): string {
	if (property.options === undefined || property.options.length === 0) {
		return "";
	}
	const option = property.options[prng.pickIndex(property.options.length)];
	return option?.value ?? "";
}

/**
 * 1 to min(3, options.length) distinct options without replacement
 * via Fisher-Yates. Empty-options returns `[]`.
 *
 * `pickIndex(k) + 1` lifts uniform `[0, k)` to uniform `[1, k]`
 * without the clamp bias a fixed-3 draw would have when the option
 * set is smaller than 3.
 */
function pickMultiSelectValue(
	property: CaseProperty,
	prng: SeededPrng,
): string[] {
	if (property.options === undefined || property.options.length === 0) {
		return [];
	}
	const optionValues = property.options.map((o) => o.value);
	for (let i = optionValues.length - 1; i > 0; i--) {
		const j = prng.pickIndex(i + 1);
		const a = optionValues[i] as string;
		const b = optionValues[j] as string;
		optionValues[i] = b;
		optionValues[j] = a;
	}
	const sliceCount = prng.pickIndex(Math.min(3, optionValues.length)) + 1;
	return optionValues.slice(0, sliceCount);
}
