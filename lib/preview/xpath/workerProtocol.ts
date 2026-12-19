import type { LookupChoice } from "../engine/types";
import type { ChoiceProjection } from "./choiceRows";
import type { DayNumberEpoch } from "./coreDays";
import type { CaseBlank, CaseBlanks } from "./evaluator";
import type { XPathInitializationContext } from "./initializationContext";
import type { XPathFormText } from "./types";
import type { VolatileObservation } from "./volatileValues";

/**
 * Structured-clone-safe protocol for browser XPath evaluation.
 *
 * `source`, instance values, and node paths are deliberately confined to the
 * request. Only the bounded `error` is diagnostic data. Refusals and reads
 * travel beside it and must never be attached to diagnostics.
 */

export const XPATH_WORKER_PROTOCOL_VERSION = 16 as const;

/** Build identity shared by the host chunk and the independently bundled
 * public Worker. Production receives Cloud Build's immutable UUID; local and
 * test builds deliberately share the stable `local` identity. */
export const XPATH_WORKER_BUILD_ID =
	process.env.NEXT_PUBLIC_NOVA_BUILD_ID?.trim() || "local";

/** A finite, non-identifying label for the surface requesting evaluation. */
export type XPathWorkerProfile =
	| "form"
	| "form-link"
	| "lookup"
	| "navigation"
	| "search";

/** An XPath Date as its two parts: the local calendar day it was built on and
 * the instant it holds, when it has a clock. */
export interface SerializedXPathDate {
	readonly kind: "date";
	readonly calendarDays: number;
	readonly timeMilliseconds: number | null;
}

export type SerializedXPathValue =
	| string
	| number
	| boolean
	| SerializedXPathDate;

export interface XPathWorkerNodeSnapshot {
	readonly invalidCaseOpenedDate?: true;
	readonly fixtureSourceIndex?: number;
	readonly fixtureIndexOnlyQuery?: boolean;
	readonly indexedFixtureFields?: readonly string[];
	readonly plainFixtureElement?: true;
	readonly fixedFixtureTemplate?: true;
	readonly strictAttributeTemplate?: true;
	readonly name: string;
	readonly path: string;
	readonly kind: "element" | "attribute";
	readonly multiplicity: number;
	readonly value: SerializedXPathValue;
	readonly relevant: boolean;
	readonly children: readonly XPathWorkerNodeSnapshot[];
	readonly attributes: readonly XPathWorkerNodeSnapshot[];
	readonly templateChildren?: readonly XPathWorkerNodeSnapshot[];
	readonly templateAttributes?: readonly XPathWorkerNodeSnapshot[];
	readonly childTemplateNames?: readonly string[];
	readonly attributeTemplateNames?: readonly string[];
}

export interface XPathWorkerInstanceSnapshot {
	readonly id: string | null;
	readonly aliases?: readonly string[];
	readonly root: XPathWorkerNodeSnapshot;
}

export interface XPathWorkerNodeAddress {
	readonly instanceId: string | null;
	readonly path: string;
}

export interface XPathWorkerPathValue {
	readonly path: string;
	readonly value: SerializedXPathValue;
}

export interface XPathWorkerPathRelevance {
	readonly path: string;
	readonly relevant: boolean;
}

/**
 * One immutable evaluation-world projection. The host may provide a
 * structural main instance, named secondary instances, scalar path fallbacks,
 * or any combination needed by the selected profile.
 */
export interface XPathWorkerInstances {
	/** One worker-local evaluation world. The first request initializes the
	 * structural instances; later requests in the same revision reuse them and
	 * carry only changed main-instance values plus per-expression context. */
	readonly worldKey?: string;
	readonly initializeWorld?: boolean;
	/** Initial or reset case tree for the current platform request. */
	readonly caseBlanks?: CaseBlanks;
	readonly locale?: string;
	/** The form's own text for `jr:itext` and `jr:choice-name`; part of the
	 * world, so it travels with the world's first request. */
	readonly formText?: XPathFormText;
	readonly main?: XPathWorkerInstanceSnapshot;
	readonly secondary?: readonly XPathWorkerInstanceSnapshot[];
	readonly pathValues?: readonly XPathWorkerPathValue[];
	/** Effective relevance changes for nodes already cached in `main`.
	 * Ancestor relevance is folded in by the host before crossing the worker
	 * boundary, matching the relevant flags in the initial snapshot. */
	readonly pathRelevance?: readonly XPathWorkerPathRelevance[];
	readonly contextPath: string;
	readonly initializationContext?: XPathInitializationContext;
	readonly position?: number;
	readonly contextNode?: XPathWorkerNodeAddress;
	readonly originalContextNode?: XPathWorkerNodeAddress;
}

export interface XPathRuntimeRequest {
	readonly entryKey: string;
	readonly revision: number;
	readonly profile: XPathWorkerProfile;
	readonly source: string;
	readonly instances: XPathWorkerInstances;
	/** The midnight a day number counts from on the platform Preview plays
	 * (`lib/preview/platform.ts`, `dayNumberEpoch`). Per request, because one
	 * worker serves evaluations of either platform. */
	readonly dayNumberEpoch: DayNumberEpoch;
	readonly observeVolatile?: true;
	/** Scalar is the ordinary XPath contract. Query-bound repeats need each
	 * selected node's lexical value so Preview can seed the same per-iteration
	 * `@id` values as JavaRosa without cloning nodes or paths back. */
	readonly resultMode?:
		| "scalar"
		| "nodeset-values-or-scalar"
		| ChoiceProjection;
}

interface XPathWorkerMessageIdentity {
	readonly protocolVersion: typeof XPATH_WORKER_PROTOCOL_VERSION;
	readonly buildId: string;
	readonly requestId: number;
	readonly entryKey: string;
	readonly revision: number;
	readonly profile: XPathWorkerProfile;
}

export interface XPathWorkerEvaluateRequest
	extends XPathWorkerMessageIdentity,
		XPathRuntimeRequest {
	readonly operation: "evaluate";
}

export interface XPathWorkerCancelRequest extends XPathWorkerMessageIdentity {
	readonly operation: "cancel";
}

export interface XPathWorkerRetireRequest {
	readonly protocolVersion: typeof XPATH_WORKER_PROTOCOL_VERSION;
	readonly buildId: string;
	readonly operation: "retire";
	readonly entryKey: string;
	readonly revision: number;
	readonly profile: XPathWorkerProfile;
}

export type XPathWorkerRequest =
	| XPathWorkerEvaluateRequest
	| XPathWorkerCancelRequest
	| XPathWorkerRetireRequest;

export type XPathRuntimeErrorCode =
	| "cancelled"
	| "evaluation-failed"
	| "invalid-request"
	| "protocol-mismatch"
	| "retired"
	| "stale"
	| "timeout"
	| "worker-failed";

/** Bounded worker-side failure metadata. This deliberately describes only
 * which runtime boundary failed and the broad exception category; it never
 * carries XPath source, instance paths, case data, or authored values. */
export interface XPathRuntimeFailureReason {
	readonly phase: "world" | "projection" | "evaluation";
	readonly kind:
		| "admission"
		| "dom-exception"
		| "invalid-path"
		| "nodeset-cardinality"
		| "range-error"
		| "runtime-error"
		| "type-error"
		| "unsupported"
		| "world-unavailable"
		| "unknown";
}

/** Safe to surface to internal diagnostics. It never includes evaluation data. */
export interface XPathRuntimeError {
	readonly code: XPathRuntimeErrorCode;
	readonly reason?: XPathRuntimeFailureReason;
	readonly operation: "evaluate";
	readonly entryKey: string;
	readonly revision: number;
	readonly profile: XPathWorkerProfile;
}

/** A custom warning can fall back to standard wording after reading the
 * device. Those reads still belong to the evaluation that took them. */
interface XPathEvaluationReads {
	readonly newCaseBlanks?: readonly CaseBlank[];
	readonly observations?: readonly VolatileObservation[];
}

export interface XPathRuntimeSuccess extends XPathEvaluationReads {
	readonly ok: true;
	readonly entryKey: string;
	readonly revision: number;
	readonly profile: XPathWorkerProfile;
	readonly value: SerializedXPathValue;
	readonly nodesetValues?: readonly string[];
	readonly choices?: readonly LookupChoice[];
}

/**
 * The data a device would refuse to read: a value read through a path that
 * reached nothing in a secondary instance (no places, a table with no rows).
 * It names the instance, which is author data, so it rides beside the
 * diagnostic `error` rather than inside it; the host presents it as a
 * refusal and never reports it. A simulation limit travels on this same
 * channel so it stays separate from both diagnostics and Core's failures.
 */
export type XPathWorkerDataRefusal =
	| {
			readonly instanceId: string;
			readonly missingInstance?: true;
			readonly missingSessionDatum?: true;
	  }
	| { readonly kind: "invalid-case-opened-date" }
	| { readonly kind: "search-replay-limit" };

export interface XPathRuntimeFailure extends XPathEvaluationReads {
	readonly ok: false;
	readonly error: XPathRuntimeError;
	readonly refusal?: XPathWorkerDataRefusal;
}

export type XPathRuntimeResult = XPathRuntimeSuccess | XPathRuntimeFailure;

export interface XPathWorkerEvaluateSuccess
	extends XPathWorkerMessageIdentity,
		XPathRuntimeSuccess {
	readonly operation: "evaluate";
}

export interface XPathWorkerEvaluateFailure
	extends XPathWorkerMessageIdentity,
		XPathRuntimeFailure {
	readonly operation: "evaluate";
}

/** Pause the host's CPU watchdog only while a JavaRosa function intentionally
 * yields through the worker timer boundary. No authored value or duration
 * crosses back to the host. */
export interface XPathWorkerWatchdogResponse
	extends XPathWorkerMessageIdentity {
	readonly operation: "watchdog";
	readonly state: "pause" | "resume";
}

export type XPathWorkerResponse =
	| XPathWorkerEvaluateSuccess
	| XPathWorkerEvaluateFailure
	| XPathWorkerWatchdogResponse;
