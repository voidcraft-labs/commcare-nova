// The keys a document holds.
//
// A document can be held on an object that has more on it: a copy that adds
// its holder's own bookkeeping beside the document's keys. Whatever asks what
// document such an object holds reads these keys and no others, so a key that
// is not the document's is no change to the document.
//
// The list is written out, not read from the schema: this module is read
// while the schema's own modules are still loading. The compiler holds it to
// the document's type, so a key added to or taken from `BlueprintDocShape` fails
// here until the list follows.

import type { BlueprintDocShape } from "./blueprint";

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
	userProperties: true,
	userPropertyOrder: true,
	userTypeOrder: true,
	userTypes: true,
} as const satisfies Record<keyof BlueprintDocShape, true>;

/** Every key of a document, in one fixed order. */
export const documentKeys: readonly (keyof BlueprintDocShape)[] = Object.freeze(
	Object.keys(DOCUMENT_KEYS) as (keyof BlueprintDocShape)[],
);
