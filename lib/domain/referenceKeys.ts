// lib/domain/referenceKeys.ts
//
// The key vocabulary of the reference index (`lib/doc/referenceIndex.ts`),
// which answers "who references X?" and "who declares X?" of a document.
// An edge keys on the IDENTITY of what is referenced, never on text:
//
//   - `u:<uuid>`: an entity reference by stable uuid. An expression
//     slot's form-local leaf and a `capture-link` carry the target uuid
//     directly; form-link targets store uuids outright; prose reference
//     atoms carry the uuid directly. Renames never change these keys.
//   - `l:<uuid>`: an app-scoped location-row reference. Location UUIDs are
//     intentionally outside the Blueprint entity namespace even when the raw
//     UUID text happens to match an authored entity.
//   - `p:<uuid>`: a custom worker-information property reference by stable
//     uuid. Renaming its saved slug never changes the key.
//   - `w:<name>`: a read of a worker field by its name: an expression's
//     `session-user` leaf or a prose `user-ref` part, which name a field no
//     Nova entity holds. Declaring worker information under that name, or
//     renaming worker information to it, rebinds exactly these reads to the
//     property's identity in the same batch (`lib/doc/userMutations.ts`).
//   - `c:<caseType>/<property>`: a case-property reference. Typed XPath/prose
//     `case-ref` atoms, predicate-AST `PropertyRef` leaves (keyed under the
//     walk's DESTINATION type, mirroring the rename rewriter's matching rule),
//     and module config's contextual property slots all land here.
//   - `t:<caseType>`: a reference that NAMES a case type: a case
//     operation's stored `caseType`, a module's own `caseType` (slot id
//     `case_type`; consumers that treat ownership separately filter on the
//     slot), a typed `case-ref` atom's namespace, a predicate-AST term's origin
//     type, and relation-walk type hints. Contextual module property slots do
//     not produce a `t:` edge because they follow the module's current type.
//
// Each edge records WHERE the reference lives: the carrying entity's uuid
// plus the slot id from the reference-slot registry
// (`lib/domain/referenceSlots.ts`), never character offsets.

import type { Uuid } from "./uuid";

/** Target key for an entity reference by stable uuid. */
export function entityTargetKey(uuid: Uuid | string): string {
	return `u:${uuid}`;
}

/** Target key for an app-scoped organization location row. */
export function locationTargetKey(uuid: Uuid | string): string {
	return `l:${uuid}`;
}

export const USER_PROPERTY_TARGET_PREFIX = "p:";

/** Target key for a custom worker-information property identity. */
export function userPropertyTargetKey(uuid: Uuid | string): string {
	return `${USER_PROPERTY_TARGET_PREFIX}${uuid}`;
}

/** Target key for a read of a worker field by its name, from the session or
 *  from the worker's record. */
export function workerFieldNameTargetKey(name: string): string {
	return `w:${name}`;
}

/**
 * Target key for a case-property reference. The `/` join is unambiguous
 * in practice: both halves are identifier-shaped (hashtag segments and
 * case-property names exclude `/`), and every consumer constructs the
 * key from a `(caseType, property)` pair through this function — never
 * by parsing a key back apart.
 */
export function casePropertyTargetKey(
	caseType: string,
	property: string,
): string {
	return `c:${caseType}/${property}`;
}

/** Target key for a reference that names a case type. */
export function caseTypeTargetKey(caseType: string): string {
	return `t:${caseType}`;
}

/** Declarations-index key for a `(caseType, property)` pair. */
export function casePropertyDeclKey(
	caseType: string,
	property: string,
): string {
	return `${caseType}/${property}`;
}
