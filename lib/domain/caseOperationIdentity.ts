import { v5 as uuidv5 } from "uuid";
import type { Uuid } from "./uuid";

/**
 * Stable, Nova-owned identity derivation for a create whose key comes from a
 * form answer.
 *
 * CommCare accepts caller-authored case ids, but a raw answer can collide with
 * a case that is not present in the device's restored casedb. Core would then
 * create locally while HQ would merge into that unseen case. Namespacing the
 * key by app, form, operation, and declared type makes the only ordinary merge
 * the intentional retry/duplicate-key merge for this exact create definition.
 *
 * The namespace UUID and tuple serialization are wire protocol. Changing
 * either would change the case id for an already-deployed form.
 */
export const AUTHORED_CASE_ID_VERSION = "nova-case-v1";

export const KEYED_CASE_ORIGIN_REPAIR_ACTOR = "system:hq-keyed-case-origins";
export const KEYED_CASE_ORIGIN_REPAIR_BATCH = "hq-keyed-case-origins:";
export const AUTHORED_CASE_ID_NAMESPACE_UUID =
	"5f94d90d-9e8c-45b5-888e-8370cbbec356";

/** HQ stores `CommCareCase.case_id` in varchar(255). */
export const MAX_AUTHORED_CASE_ID_LENGTH = 255;

/** `nova-case-v1:` + UUIDv5 + `:` is always 50 UTF-16 code units. */
export const AUTHORED_CASE_ID_PREFIX_LENGTH = 50;
export const MAX_AUTHORED_CASE_KEY_LENGTH =
	MAX_AUTHORED_CASE_ID_LENGTH - AUTHORED_CASE_ID_PREFIX_LENGTH;

export interface AuthoredCaseIdScope {
	readonly appId: string;
	readonly formUuid: Uuid;
	readonly operationUuid: Uuid;
	readonly caseType: string;
	/** Shared by blocks that read the same saved HQ namespace. */
	readonly retainedPrefix?: string;
}

export function caseIdOriginPrefix(
	origin: { readonly caseType: string; readonly prefix: string } | undefined,
	caseType: string,
): string | undefined {
	return origin?.caseType === caseType ? origin.prefix : undefined;
}

/** A lone block keeps the identity that older Nova apps already computed. */
export function sharedCaseIdOriginPrefix(
	origin:
		| {
				readonly caseType: string;
				readonly prefix: string;
				readonly legacyScopes?: readonly unknown[];
				readonly newNamespace?: true;
		  }
		| undefined,
	caseType: string,
): string | undefined {
	return origin?.legacyScopes || origin?.newNamespace
		? caseIdOriginPrefix(origin, caseType)
		: undefined;
}

export type AuthoredCaseIdResult =
	| { readonly ok: true; readonly caseId: string }
	| {
			readonly ok: false;
			readonly reason: "blank" | "too-long";
			readonly maxKeyLength: number;
	  };

/** A group that grows from one previously deployed block keeps that
 * block's derived namespace, including on Nova-created HQ targets. */
export function caseIdScopeWithOrigin(
	scope: AuthoredCaseIdScope,
	origin:
		| (NonNullable<Parameters<typeof sharedCaseIdOriginPrefix>[0]> & {
				readonly legacyAnchor?: Omit<
					AuthoredCaseIdScope,
					"appId" | "retainedPrefix"
				>;
		  })
		| undefined,
): AuthoredCaseIdScope {
	const retainedPrefix = sharedCaseIdOriginPrefix(origin, scope.caseType);
	if (retainedPrefix === undefined) return scope;
	if (origin?.legacyAnchor !== undefined)
		return { appId: scope.appId, ...origin.legacyAnchor };
	return { ...scope, retainedPrefix };
}

/**
 * The exact UUIDv5 name. JSON array serialization is deliberate: it is
 * deterministic and preserves boundaries even if a future app id contains a
 * delimiter. Do not replace it with delimiter joining.
 */
export function authoredCaseIdNamespaceName(
	scope: AuthoredCaseIdScope,
): string {
	if (scope.retainedPrefix !== undefined) {
		return JSON.stringify([
			AUTHORED_CASE_ID_VERSION,
			scope.appId,
			scope.retainedPrefix,
		]);
	}
	return JSON.stringify([
		AUTHORED_CASE_ID_VERSION,
		scope.appId,
		scope.formUuid,
		scope.operationUuid,
		scope.caseType,
	]);
}

export function authoredCaseIdPrefix(scope: AuthoredCaseIdScope): string {
	const namespace = uuidv5(
		authoredCaseIdNamespaceName(scope),
		AUTHORED_CASE_ID_NAMESPACE_UUID,
	);
	const prefix = `${AUTHORED_CASE_ID_VERSION}:${namespace}:`;
	// Keep the bound in sync if the marker or UUID representation ever changes.
	if (prefix.length !== AUTHORED_CASE_ID_PREFIX_LENGTH) {
		throw new Error(
			`Authored case-id prefix length changed from ${AUTHORED_CASE_ID_PREFIX_LENGTH} to ${prefix.length}. This is a wire migration, not a refactor.`,
		);
	}
	return prefix;
}

/** The shape `authoredCaseIdPrefix` writes: the version marker, a lowercase
 *  version-5 UUID and a colon. The deployment ledger's
 *  `app_deployment_keyed_case_ids_prefix_shape` CHECK states the same
 *  pattern, so a prefix this admits is one the ledger stores. */
const AUTHORED_CASE_ID_PREFIX_SHAPE =
	/^nova-case-v1:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:$/;

/** Whether `text` is a prefix `authoredCaseIdPrefix` could have written. */
export function isAuthoredCaseIdPrefix(text: string): boolean {
	return AUTHORED_CASE_ID_PREFIX_SHAPE.test(text);
}

/** Core's xsd:int answer is printed as signed decimal text in a case ID. */
export function wholeNumberCaseKey(value: string): string {
	if (!/^[+-]?[0-9]+$/.test(value)) return "";
	const number = Number(value);
	return Number.isInteger(number) &&
		number >= -2_147_483_648 &&
		number <= 2_147_483_647
		? String(number)
		: "";
}

/**
 * Derive the concrete opaque case id used by Preview/CaseStore.
 *
 * The key is exact: Nova does not trim, case-fold, or Unicode-normalize it.
 * Only the zero-length string is blank. The length check deliberately uses JS
 * UTF-16 code units, matching Java's `String.length()` used by JavaRosa's
 * `string-length()`; PostgreSQL's varchar character count is no stricter.
 */
export function deriveAuthoredCaseId(
	scope: AuthoredCaseIdScope,
	key: string,
): AuthoredCaseIdResult {
	if (key.length === 0) {
		return {
			ok: false,
			reason: "blank",
			maxKeyLength: MAX_AUTHORED_CASE_KEY_LENGTH,
		};
	}
	if (key.length > MAX_AUTHORED_CASE_KEY_LENGTH) {
		return {
			ok: false,
			reason: "too-long",
			maxKeyLength: MAX_AUTHORED_CASE_KEY_LENGTH,
		};
	}
	return { ok: true, caseId: `${authoredCaseIdPrefix(scope)}${key}` };
}
