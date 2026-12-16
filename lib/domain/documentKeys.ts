// The keys a document holds.
//
// A document is often held on an object that has more on it. The doc store
// keeps its actions, its undo flags and its revision counters as keys beside
// its document's. Whatever asks what document such an object holds reads
// these keys and no others, so a counter that moves is no change to the
// document.
//
// The list is written out, not read from the schema: this module is read
// while the schema's own modules are still loading. The compiler holds it to
// the document's type, so a key added to or taken from `BlueprintDoc` fails
// here until the list follows.

import type { BlueprintDoc } from "./blueprint";

const DOCUMENT_KEYS = {
	appId: true,
	appName: true,
	appSettings: true,
	automationOrder: true,
	automations: true,
	caseTypes: true,
	connectRoles: true,
	fieldOrder: true,
	fieldParent: true,
	fields: true,
	formOrder: true,
	forms: true,
	localization: true,
	locationProperties: true,
	locationPropertyOrder: true,
	logo: true,
	moduleOrder: true,
	modules: true,
	organizationLevelOrder: true,
	organizationLevels: true,
	personaOrder: true,
	personas: true,
	publishedQuestions: true,
	refIndex: true,
	userProperties: true,
	userPropertyOrder: true,
	userTypeOrder: true,
	userTypes: true,
} as const satisfies Record<keyof BlueprintDoc, true>;

/** Every key of a document, in one fixed order. */
export const documentKeys: readonly (keyof BlueprintDoc)[] = Object.freeze(
	Object.keys(DOCUMENT_KEYS) as (keyof BlueprintDoc)[],
);
