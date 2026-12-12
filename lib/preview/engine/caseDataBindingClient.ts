// lib/preview/engine/caseDataBindingClient.ts
//
// Client-bundle-safe helpers for the running-app view's data
// binding — the client-side surface consumed by React components
// in the case-list-config + preview screens. Mirror of
// `./caseDataBindingHelpers.ts`, which carries
// `import "server-only"` and reaches into the case-store's Cloud
// SQL connector graph. Every export here transforms in-memory
// shapes (`CaseRow` / `CaseRowWithCalculated` / `JsonValue` /
// `CalculatedValue` / `BlueprintDoc`) without touching `CaseStore`
// or any Postgres surface, so `"use client"` components that render
// a row's display value or project a doc-store snapshot down to the
// `BlueprintDoc` data shape can value-import from here
// without dragging `lib/case-store/index.ts` (which transitively
// pulls in the Cloud SQL connector + `google-auth-library`) into
// their bundle.
//
// The running-app Server Actions (`./caseDataBinding.ts`) compose
// this module with `./caseDataBindingHelpers.ts`. Tests that
// exercise the I/O helpers against a real `PostgresCaseStore` reach
// into `caseDataBindingHelpers.ts` directly; tests of the
// projections + mappers reach here.
//
// Typed-error mappers live here too: `mapPopulateSampleCasesError`,
// `mapFilterPreviewError`, and `mapSubmitFormError` only inspect
// typed-error classes via
// `instanceof` — no runtime dependency on the case-store's I/O
// surface — so they're safe to ship to the client. The error
// classes are pulled directly from `@/lib/case-store/errors` (the
// leaf module) rather than the package barrel because the barrel
// also value-exports `withOwnerContext`, which pulls the Postgres
// connection layer in.

import {
	CaptureSubmissionRejectedError,
	CaseNotFoundError,
	CasePropertiesValidationError,
	CaseTypeNotInBlueprintError,
	SchemaNotSyncedError,
	SubmissionRejectedError,
	ViewerTimeZoneUnreadableError,
} from "@/lib/case-store/errors";
// Leaf module for the same client-bundle reason as `errors` above: the
// canonical scalar-name map is pure data, while the case-store barrel would
// pull connection code into this client boundary.
import {
	restoredCasePropertyText,
	restoredCaseValue,
} from "@/lib/case-store/restoredCaseValue";
import { RESERVED_SCALAR_COLUMN_BY_PROPERTY } from "@/lib/case-store/sql/dataTypeTokens";
import type { BlueprintDoc } from "@/lib/domain";
import { pickByKeys } from "@/lib/domain";
import { blueprintDocSchema } from "@/lib/domain/blueprint";
import { unreadableViewerTimeZoneMessage } from "@/lib/domain/deviceTimeZone";
import { ownRecordValue } from "@/lib/domain/records";
import { canonicalJsonText } from "@/lib/utils/canonicalJsonText";
import type {
	CaseRow,
	JsonValue,
	LoadFilterPreviewResult,
	PopulateSampleCasesResult,
	SubmissionResult,
} from "./caseDataBindingTypes";
import { deviceCaseDate } from "./deviceCaseDate";

/**
 * The keys `blueprintDocSchema` declares — the persisted shape Server
 * Actions accept. Computed once at module load by reading
 * `blueprintDocSchema.shape` so `pickBlueprintDoc` (called from React
 * render paths on every state change) doesn't re-walk the schema each
 * call.
 *
 * Single source of truth: the Zod schema. Add a property to
 * `blueprintDocSchema` and it surfaces in this set automatically.
 */
const BLUEPRINT_DOC_KEYS: ReadonlySet<string> = new Set(
	Object.keys(blueprintDocSchema.shape),
);

/**
 * Project a `BlueprintDoc` (or superset like the doc store's
 * `BlueprintDocState`) down to the data shape Server
 * Actions accept — every schema field plus `fieldParent`, nothing
 * else. The doc store carries action methods (`applyMany`,
 * `beginAgentWrite`, `endAgentWrite`, `load`) alongside data fields;
 * passing raw state into a Server Action would throw at React's RSC
 * serializer.
 *
 * Filters the source by the keys the schema declares, then re-attaches
 * `fieldParent` from the input — `fieldParent` is the in-memory reverse
 * index, rebuilt from `fieldOrder` on load and never persisted, so the
 * schema doesn't declare it. The explicit per-key filter is what makes
 * this projection (rather than a tolerant strip-via-parse): every
 * unknown key is dropped at the boundary, every known key is preserved
 * verbatim, and the doc-store invariants guarantee the remaining values
 * are already valid for the schema.
 *
 * This preserves nested identity for React subscriptions. The identity-keyed
 * records still have null prototypes: call `toRscSerializableDoc` at the actual
 * Server Action dispatch to copy them into Flight-compatible plain objects.
 */
export function pickBlueprintDoc<T extends BlueprintDoc>(
	state: T,
): BlueprintDoc {
	// `state` may carry doc-store-only extras (action methods, the
	// action methods) on top of the persisted shape. The
	// generic narrows to `T extends BlueprintDoc`, so `pickByKeys`
	// returns `Partial<T>` — every persisted slot is preserved by
	// value but typed as optional after the projection. We re-assert
	// the persisted-slot shape on the spread, then re-attach the
	// in-memory `fieldParent` reverse index (rebuilt from `fieldOrder`
	// on load, not part of the persisted schema).
	const picked = pickByKeys(state, BLUEPRINT_DOC_KEYS);
	return {
		...(picked as Omit<BlueprintDoc, "fieldParent">),
		fieldParent: state.fieldParent,
	};
}

/** Browser-side identity of the exact persistable blueprint a submission was
 * evaluated against. The server hashes its committed document with the same
 * canonical JSON bytes before it derives operations, so a save or collaborator
 * race is refused instead of mixing client routing with a newer server program. */
export async function blueprintRevisionDigest(
	doc: BlueprintDoc,
): Promise<string> {
	const { fieldParent: _fieldParent, ...persistable } = pickBlueprintDoc(doc);
	const subtle = globalThis.crypto?.subtle;
	if (subtle === undefined) {
		throw new Error(
			"WebCrypto is unavailable for the blueprint revision fence.",
		);
	}
	const digest = await subtle.digest(
		"SHA-256",
		new TextEncoder().encode(canonicalJsonText(persistable)),
	);
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

/**
 * Flatten a `CaseRow`'s JSONB document + reserved scalar columns into
 * one case's `Map<string, string>` property bag — the inner map of the
 * per-case-type `CaseDataByType` shape `caseRowsToFormPreloads`
 * assembles for the form engine. The scalar columns fold in under
 * their one canonical Nova name so the form engine sees one source — the same
 * source the SQL compilers use.
 *
 * `null` values become `""` — the form engine treats missing
 * case-data the same as empty, and JSONB `null` is the same
 * domain state as "no value preloaded".
 */
export function caseRowToFormPreload(row: CaseRow): Map<string, string> {
	const preload = new Map<string, string>();
	for (const key of new Set([...Object.keys(row.properties), "userid"])) {
		const value = restoredCaseValue(row, key, row.properties[key]);
		if (value !== undefined && !(value instanceof Date)) {
			preload.set(
				key,
				Array.isArray(value)
					? value.map(jsonValueToString).join(" ")
					: jsonValueToString(value),
			);
		}
	}
	// Written LAST so the scalar columns shadow impossible same-named JSONB
	// keys. CommCare-private output spellings never enter Preview's accepted
	// or evaluated vocabulary.
	for (const property of RESERVED_SCALAR_COLUMN_BY_PROPERTY.keys()) {
		preload.set(property, caseRowDisplayValue(row, property, "casedb"));
	}
	return preload;
}

/**
 * Build the per-case-type preload the form engine consumes,
 * POSITIONALLY: each reachable case type's namespace binds to the
 * row at that type's blueprint depth — depth 0 the bound case,
 * depth d the (d−1)-th ancestor — flattened through
 * `caseRowToFormPreload`.
 *
 * Positional binding is the wire's semantic: typed form-case reads
 * emit a blueprint-fixed casedb walk of `depth` index hops with NO
 * case-type filter, each under the index the app links that type to
 * its parent by (`lib/commcare/caseTypeDepths.ts::caseTypeHopMap`), so
 * when the live parent chain doesn't mirror the blueprint's
 * `parent_type` chain (a re-parented row, data predating a
 * hierarchy edit), the device reads whatever row sits at the hop
 * count — and the preview must show the same row, not a same-named
 * row at a different depth. A depth past the chain's end binds
 * nothing and the namespace reads blank, exactly like the wire
 * walk landing past the chain. `reachableCaseTypes`' cycle guard
 * means each type appears once (a self-parented chain addresses
 * the loaded case at depth 0), so the name-keyed map is exact.
 */
export function caseRowsToFormPreloads(
	primary: CaseRow,
	ancestors: ReadonlyArray<CaseRow>,
	reachable: ReadonlyArray<{ name: string; depth: number }>,
): Map<string, Map<string, string>> {
	const byType = new Map<string, Map<string, string>>();
	for (const t of reachable) {
		const row = t.depth === 0 ? primary : ancestors[t.depth - 1];
		if (row !== undefined) {
			byType.set(t.name, caseRowToFormPreload(row));
		}
	}
	return byType;
}

/** Resolve one case and its chain of `parent` indices from a captured device
 * database, then apply the same positional case-type projection as the normal
 * server row loader. The map it builds supplies the own case's preloads; a
 * form's ancestor read over this database evaluates the wire's own walk. This is the post-submit path: it must consume the exact
 * entry snapshot plus the transaction-returned patch, never a newer database
 * read that could disagree with structural `casedb`. */
export function caseDatabaseToFormPreloads(
	snapshot: {
		readonly rows: readonly CaseRow[];
		readonly indices: readonly {
			readonly case_id: string;
			readonly ancestor_id: string;
			readonly identifier: string;
			readonly depth: number;
		}[];
	},
	caseId: string,
	reachable: ReadonlyArray<{ name: string; depth: number }>,
): Map<string, Map<string, string>> | undefined {
	const rowsById = new Map(snapshot.rows.map((row) => [row.case_id, row]));
	const primary = rowsById.get(caseId);
	if (primary === undefined) return undefined;
	const ancestors: CaseRow[] = [];
	const seen = new Set([caseId]);
	let currentId = caseId;
	const maxDepth = Math.max(0, ...reachable.map(({ depth }) => depth));
	for (let depth = 0; depth < maxDepth; depth += 1) {
		const parentId = snapshot.indices.find(
			(index) =>
				index.case_id === currentId &&
				index.identifier === "parent" &&
				index.depth === 1,
		)?.ancestor_id;
		if (parentId === undefined || seen.has(parentId)) break;
		const parent = rowsById.get(parentId);
		if (parent === undefined) break;
		ancestors.push(parent);
		seen.add(parentId);
		currentId = parentId;
	}
	return caseRowsToFormPreloads(primary, ancestors, reachable);
}

/**
 * Coerce a JSONB value to its row-cell display string. Strings pass
 * through verbatim; numbers / booleans round-trip via `String(...)`;
 * arrays + objects emit `JSON.stringify(...)` so the agent / debug
 * inspector sees the round-trippable shape. JSONB `null` collapses
 * to `""` — the form engine treats missing case data the same as
 * empty, and the running-app preview surfaces an empty cell rather
 * than the literal string "null".
 */
function jsonValueToString(value: JsonValue): string {
	if (value === null) return "";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	// Arrays + objects: round-trippable shape for agent / debug
	// inspection. The form engine has no native handling.
	return JSON.stringify(value);
}

/**
 * Timestamp scalar → display string. `Date` renders as its ISO
 * form (same coercion the calculated-cell arm uses); a driver
 * that returns the raw string passes through; `null` is an empty
 * cell.
 */
function timestampDisplayValue(value: Date | string | null): string {
	if (value === null) return "";
	if (value instanceof Date) return value.toISOString();
	return value;
}

/**
 * Read a column's display value off a `CaseRow`. Resolves the
 * canonical case-metadata names onto their scalar columns first, then falls
 * through to `row.properties`, `""` for absent. Lives here so every render
 * surface uses the same coercion.
 */
export function caseRowDisplaySourceValue(
	row: CaseRow,
	field: string,
	reading?: "casedb" | "results",
): JsonValue | Date | string | null | undefined {
	const raw = rawCaseRowValue(row, field);
	if (reading === "casedb") {
		if (field === "date_opened")
			return (
				deviceCaseDate(row.opened_on, row.deviceLocalOpenedOn)?.toISOString() ??
				""
			);
		if (field === "last_modified")
			return (
				deviceCaseDate(
					row.modified_on,
					row.deviceLocalModifiedOn,
				)?.toISOString() ?? ""
			);
		return restoredCaseValue(row, field, raw);
	}
	if (reading === "results") {
		if (field === "owner_id") return row.owner_id || row.modified_by || "";
		if (typeof raw === "number" && row.decimalProperties?.includes(field))
			return restoredCasePropertyText(raw, "decimal");
	}
	return raw;
}

function rawCaseRowValue(
	row: CaseRow,
	field: string,
): JsonValue | Date | string | null | undefined {
	switch (field) {
		case "case_name":
			return row.case_name;
		case "case_id":
			return row.case_id;
		case "case_type":
			return row.case_type;
		case "owner_id":
			return row.owner_id ?? "";
		case "status":
			return row.status ?? "";
		case "external_id":
			return row.external_id ?? "";
		case "location_id":
			return row.location_id ?? "";
		case "date_opened":
			return row.opened_on;
		case "last_modified":
			return row.modified_on;
		default:
			return ownRecordValue(row.properties, field);
	}
}

export function caseRowDisplayValue(
	row: CaseRow,
	field: string,
	reading?: "results" | "casedb",
): string {
	const value = caseRowDisplaySourceValue(row, field, reading);
	if (value instanceof Date) return timestampDisplayValue(value);
	if (value === undefined) return "";
	return jsonValueToString(value);
}

// ---------------------------------------------------------------
// Typed-error mappers
// ---------------------------------------------------------------
//
// Each mapper inspects an arbitrary thrown value and routes the
// case-store's typed user-domain errors to dedicated arms on the
// matching result union. Generic `Error`s and non-Error throws
// collapse to the `error` arm with a default message. The mappers
// only `instanceof`-check error classes — no I/O, no `CaseStore`
// dependency — so they're client-bundle safe.

/**
 * Map errors from `seedSampleCases` to typed result arms. The
 * three typed errors get dedicated arms so internal vocabulary
 * (e.g. AJV's "Properties payload failed validation for case type
 * ...") doesn't leak through the generic `error` arm into the
 * user-facing path.
 *
 * Lives here (not inline at the Server Action) so the mapping is
 * testable against the case-store contract harness without
 * driving `getSession` / `withOwnerContext`.
 */
export function mapPopulateSampleCasesError(
	err: unknown,
): PopulateSampleCasesResult {
	if (err instanceof CaseTypeNotInBlueprintError) {
		return { kind: "missing-case-type", caseType: err.caseType };
	}
	if (err instanceof SchemaNotSyncedError) {
		return { kind: "schema-not-synced", caseType: err.caseType };
	}
	if (err instanceof CasePropertiesValidationError) {
		return {
			kind: "validation-failure",
			caseType: err.caseType,
			failures: err.failures,
		};
	}
	return {
		kind: "error",
		message: "We couldn't add sample data. Try again.",
	};
}

/**
 * Map errors from `readFilterPreview` to typed `LoadFilterPreviewResult`
 * arms. The typed case-store errors get dedicated arms so the filter
 * inspector can re-resolve or await schema sync instead of rendering an
 * undifferentiated error message. Generic errors fall through to `error`.
 */
export function mapFilterPreviewError(err: unknown): LoadFilterPreviewResult {
	if (err instanceof CaseTypeNotInBlueprintError) {
		return { kind: "missing-case-type", caseType: err.caseType };
	}
	if (err instanceof SchemaNotSyncedError) {
		return { kind: "schema-not-synced", caseType: err.caseType };
	}
	if (err instanceof ViewerTimeZoneUnreadableError) {
		return {
			kind: "error",
			message: unreadableViewerTimeZoneMessage(err.reported),
		};
	}
	return {
		kind: "error",
		message: "We couldn't load the preview. Try again.",
	};
}

/**
 * Map the case-store's typed errors to typed `SubmissionResult`
 * arms. Mirrors `mapPopulateSampleCasesError` — the four user-
 * domain error classes each get a dedicated discriminator so the
 * running-app view's error toast surfaces structured detail rather
 * than the wrapped invariant body. A generic `Error` falls through
 * to the `error` arm; non-Error throws (rare but possible from RSC
 * framework code) collapse to a default message.
 */
export function mapSubmitFormError(err: unknown): SubmissionResult {
	if (err instanceof CaptureSubmissionRejectedError) {
		return { kind: "error", message: err.message };
	}
	if (err instanceof SubmissionRejectedError) {
		return { kind: "submission-rejected", rejection: err.rejection };
	}
	if (err instanceof CaseNotFoundError) {
		return { kind: "case-not-found", caseId: err.caseId };
	}
	if (err instanceof CasePropertiesValidationError) {
		return {
			kind: "case-properties-validation",
			caseType: err.caseType,
			failures: err.failures,
		};
	}
	if (err instanceof CaseTypeNotInBlueprintError) {
		return { kind: "missing-case-type", caseType: err.caseType };
	}
	if (err instanceof SchemaNotSyncedError) {
		return { kind: "schema-not-synced", caseType: err.caseType };
	}
	if (err instanceof ViewerTimeZoneUnreadableError) {
		return { kind: "error", message: err.message };
	}
	return {
		kind: "error",
		message: "We couldn't submit this form. Try again.",
	};
}

/**
 * The browser's IANA timezone, sent with case-data reads so calculated
 * columns' `format-date` renders wall time the way the device would —
 * in Preview the author's browser stands in for the device. The server
 * reads it as Preview does (`lib/domain/deviceTimeZone.ts`), and refuses a
 * read whose dates depend on an id it cannot read
 * (`ViewerTimeZoneUnreadableError`).
 */
export function viewerTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
