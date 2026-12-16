// lib/case-store/__tests__/fixtures/simpleBlueprint.ts
//
// Shared "case-types-only" `BlueprintDoc` builder for case-store
// tests that exercise types operating against case data — the
// store contract harness, the sample generator, the
// preview-engine binding, and any future case-store consumer
// whose tests don't need the full module/form/field tree.
//
// ## Why this lives here, not inline at every test
//
// The `BlueprintDoc` shape carries every field the doc store
// holds (modules, forms, fields, ordering maps, fieldParent).
// Tests that only touch case-types end up filling the rest with
// empty defaults; that boilerplate copied verbatim across four+
// files is the duplication this fixture removes. Adding a new
// `BlueprintDoc` field surfaces an exhaustivity error at one
// site rather than four.
//
// ## Why a separate file from `storeContract.ts`
//
// `storeContract.ts` exports a function (`runStoreContract`)
// that callers invoke from inside their own `describe(...)`
// block. Pulling its private `buildBlueprint` helper out as a
// public export would conflate two concerns: contract-test
// orchestration and fixture construction. A dedicated file lets
// every consumer import the fixture without dragging the
// contract harness into their test file.

import { hydratePersistedBlueprint } from "@/lib/doc/fieldParent";
import type { BlueprintDoc, CaseType } from "@/lib/domain";

// ---------------------------------------------------------------
// `buildSimpleBlueprint`
// ---------------------------------------------------------------

/**
 * Build a `BlueprintDoc` whose `caseTypes` field contains exactly
 * the supplied case types. Every other blueprint field fills with
 * empty defaults — useful when the test cares only about case-data
 * behavior and ignores module / form / field structure.
 *
 * `appId` is parameterized so each call site pins its own value;
 * stable per-suite ids surface against the right namespace if the
 * per-test database isolation ever regresses.
 */
export function buildSimpleBlueprint(
	caseTypes: CaseType[],
	appId: string,
): BlueprintDoc {
	return hydratePersistedBlueprint({
		appId,
		appName: `${appId}-test-app`,
		connectRoles: [],
		appSettings: { showSavedForms: false, showIncompleteForms: false },
		caseTypes,
		modules: {},
		forms: {},
		fields: {},
		moduleOrder: [],
		formOrder: {},
		fieldOrder: {},
	});
}
