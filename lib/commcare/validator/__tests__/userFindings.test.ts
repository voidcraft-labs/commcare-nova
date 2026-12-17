// Complete-runner diagnostics on deliberately invalid user collections. These
// candidates are not claimed to have passed schema or persistence admission.
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import {
	buildDoc,
	editDoc,
	withUserSequences,
} from "@/lib/__tests__/docHelpers";
import {
	expectAdmittedDoc,
	surveyFixture,
} from "@/lib/agent/__tests__/admittedFixture";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import type { BlueprintDoc } from "@/lib/domain";
import { eq, literal, sessionUserProperty } from "@/lib/domain/expression";
import type { ValidationError, ValidationErrorCode } from "../errors";
import { errorWithinScope, runValidation } from "../runner";

const USER_FINDING_CODES = [
	"USER_PROPERTY_SLUG_INVALID",
	"USER_PROPERTY_SLUG_DUPLICATE",
	"USER_TYPE_NAME_DUPLICATE",
	"PERSONA_NAME_DUPLICATE",
	"PERSONA_USER_TYPE_UNKNOWN",
	"USER_DATA_UNKNOWN_PROPERTY",
	"USER_DATA_INVALID_CHOICE",
	"USER_PROPERTY_CHOICES_DUPLICATE",
] as const satisfies readonly ValidationErrorCode[];
const USER_FINDING_CODE_SET: ReadonlySet<ValidationErrorCode> = new Set(
	USER_FINDING_CODES,
);

function userDoc(): BlueprintDoc {
	const propertyUuid = testUuid("property-region");
	const unknownPropertyUuid = testUuid("property-missing");
	const roleOneUuid = testUuid("role-one");
	const roleTwoUuid = testUuid("role-two");
	const personaOneUuid = testUuid("persona-one");
	const personaTwoUuid = testUuid("persona-two");
	return withUserSequences({
		...expectAdmittedDoc(surveyFixture()),
		userProperties: {
			[propertyUuid]: {
				uuid: propertyUuid,
				slug: "region",
				label: "Region",
				choices: ["north", "north"],
			},
			[testUuid("property-duplicate")]: {
				uuid: testUuid("property-duplicate"),
				slug: "region",
				label: "Duplicate region",
			},
			[testUuid("property-invalid")]: {
				uuid: testUuid("property-invalid"),
				slug: "has spaces",
				label: "Invalid",
			},
		},
		userTypes: {
			[roleOneUuid]: {
				uuid: roleOneUuid,
				name: "Nurse",
				values: {
					[propertyUuid]: "south",
					[unknownPropertyUuid]: "orphaned",
				},
			},
			[roleTwoUuid]: {
				uuid: roleTwoUuid,
				name: "nurse",
				values: { [unknownPropertyUuid]: "also orphaned" },
			},
		},
		personas: {
			[personaOneUuid]: {
				uuid: personaOneUuid,
				name: "Amina",
				userTypeUuid: testUuid("role-missing"),
				values: { [unknownPropertyUuid]: "orphaned" },
			},
			[personaTwoUuid]: {
				uuid: personaTwoUuid,
				name: "amina",
				values: { [propertyUuid]: "south" },
			},
		},
	});
}

describe("user finding identity and scoping", () => {
	it.each(["2fa_region", "-area"])(
		"rejects the XML-unsafe worker-property slug %s",
		(slug) => {
			const propertyUuid = testUuid(`property-${slug}`);
			const doc: BlueprintDoc = withUserSequences({
				...expectAdmittedDoc(surveyFixture()),
				userProperties: {
					[propertyUuid]: {
						uuid: propertyUuid,
						slug,
						label: "Invalid worker information",
					},
				},
			});

			const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
				(finding) => finding.code === "USER_PROPERTY_SLUG_INVALID",
			);
			expect(findings).toHaveLength(1);
			expect(findings[0]).toMatchObject({
				code: "USER_PROPERTY_SLUG_INVALID",
				details: { userPropertyUuid: propertyUuid, slug },
			});
		},
	);

	it("keeps independent invalid user entities distinct", () => {
		const findings = runValidation(
			userDoc(),
			LOOKUP_CONTEXT_UNAVAILABLE,
		).filter((finding) => USER_FINDING_CODE_SET.has(finding.code));

		const grouped = new Map<ValidationErrorCode, ValidationError[]>();
		for (const finding of findings) {
			const group = grouped.get(finding.code) ?? [];
			group.push(finding);
			grouped.set(finding.code, group);
		}

		expect(grouped.get("USER_DATA_UNKNOWN_PROPERTY")).toHaveLength(3);
		expect(grouped.get("USER_DATA_INVALID_CHOICE")).toHaveLength(2);
	});

	it("retains every app-wide user finding under a form-only scope", () => {
		const findings = runValidation(userDoc(), LOOKUP_CONTEXT_UNAVAILABLE);
		const userFindings = findings.filter((finding) =>
			USER_FINDING_CODE_SET.has(finding.code),
		);
		const unrelatedScope = {
			formUuids: new Set([testUuid("unrelated-form")]),
		};

		expect(
			[...new Set(userFindings.map((finding) => finding.code))].sort(),
		).toEqual([...USER_FINDING_CODES].sort());
		expect(
			userFindings.every((finding) =>
				errorWithinScope(finding, unrelatedScope),
			),
		).toBe(true);

		const scoped = runValidation(userDoc(), LOOKUP_CONTEXT_UNAVAILABLE, {
			scope: unrelatedScope,
		}).filter((finding) => USER_FINDING_CODE_SET.has(finding.code));
		expect(scoped).toEqual(userFindings);
	});

	it("reports every member of each duplicate group independent of record order", () => {
		const properties = [
			{
				uuid: testUuid("property-a"),
				slug: "Region",
				label: "Region A",
			},
			{
				uuid: testUuid("property-b"),
				slug: "region",
				label: "Region B",
			},
			{
				uuid: testUuid("property-c"),
				slug: "REGION",
				label: "Region C",
			},
		] as const;
		const roles = [
			{ uuid: testUuid("role-a"), name: "Nurse" },
			{ uuid: testUuid("role-b"), name: " nurse " },
			{ uuid: testUuid("role-c"), name: "NURSE" },
		] as const;
		const personas = [
			{ uuid: testUuid("persona-a"), name: "Amina" },
			{ uuid: testUuid("persona-b"), name: " amina " },
			{ uuid: testUuid("persona-c"), name: "AMINA" },
		] as const;
		// `reverse` flips the RECORDS' key order while every sequence stays put:
		// the sequence decides what the author sees, so the findings must not
		// move when the storage map happens to enumerate the other way.
		const make = (reverse: boolean): BlueprintDoc =>
			produce(expectAdmittedDoc(surveyFixture()), (draft) => {
				draft.userProperties = Object.fromEntries(
					(reverse ? [...properties].reverse() : properties).map((property) => [
						property.uuid,
						property,
					]),
				);
				draft.userPropertyOrder = properties.map((property) => property.uuid);
				draft.userTypes = Object.fromEntries(
					(reverse ? [...roles].reverse() : roles).map((role) => [
						role.uuid,
						role,
					]),
				);
				draft.userTypeOrder = roles.map((role) => role.uuid);
				draft.personas = Object.fromEntries(
					(reverse ? [...personas].reverse() : personas).map((persona) => [
						persona.uuid,
						persona,
					]),
				);
				draft.personaOrder = personas.map((persona) => persona.uuid);
			});
		const duplicateFindings = (doc: BlueprintDoc) =>
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter((finding) =>
				[
					"USER_PROPERTY_SLUG_DUPLICATE",
					"USER_TYPE_NAME_DUPLICATE",
					"PERSONA_NAME_DUPLICATE",
				].includes(finding.code),
			);

		// Every member of the group is reported, in the sequence the author
		// sees them in.
		const expected = [
			...properties.map((property) => ({
				code: "USER_PROPERTY_SLUG_DUPLICATE",
				details: { userPropertyUuid: property.uuid },
			})),
			...roles.map((role) => ({
				code: "USER_TYPE_NAME_DUPLICATE",
				details: { userTypeUuid: role.uuid },
			})),
			...personas.map((persona) => ({
				code: "PERSONA_NAME_DUPLICATE",
				details: { personaUuid: persona.uuid },
			})),
		];
		expect(duplicateFindings(make(false))).toMatchObject(expected);
		expect(duplicateFindings(make(true))).toMatchObject(expected);
	});

	it("reports missing role and worker-property identities", () => {
		const roleUuid = testUuid("role");
		const personaUuid = testUuid("persona");
		const doc: BlueprintDoc = withUserSequences({
			...expectAdmittedDoc(surveyFixture()),
			userTypes: {
				[roleUuid]: {
					uuid: roleUuid,
					name: "Role",
					values: { [testUuid("missing-property")]: "orphaned" },
				},
			},
			personas: {
				[personaUuid]: {
					uuid: personaUuid,
					name: "Asha",
					userTypeUuid: testUuid("missing-role"),
				},
			},
		});

		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
		expect(
			findings.filter(
				(finding) => finding.code === "PERSONA_USER_TYPE_UNKNOWN",
			),
		).toMatchObject([{ details: { personaUuid } }]);
		expect(
			findings.filter(
				(finding) => finding.code === "USER_DATA_UNKNOWN_PROPERTY",
			),
		).toMatchObject([
			{
				details: {
					ownerKind: "userType",
					ownerUuid: roleUuid,
					propertyUuid: testUuid("missing-property"),
				},
			},
		]);
	});

	it("gives duplicate accepted values a stable property finding", () => {
		const propertyUuid = testUuid("property-choices");
		const doc: BlueprintDoc = withUserSequences({
			...expectAdmittedDoc(surveyFixture()),
			userProperties: {
				[propertyUuid]: {
					uuid: propertyUuid,
					slug: "region",
					label: "Region",
					choices: ["north", "south", "north"],
				},
			},
		});

		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(finding) => finding.code === "USER_PROPERTY_CHOICES_DUPLICATE",
		);
		expect(findings).toMatchObject([
			{ details: { userPropertyUuid: propertyUuid, slug: "region" } },
		]);
	});

	it("admits a persona with no optional choice value", () => {
		const propertyUuid = testUuid("optional-choice");
		const personaUuid = testUuid("persona");
		const doc: BlueprintDoc = withUserSequences({
			...expectAdmittedDoc(surveyFixture()),
			userProperties: Object.fromEntries([
				[
					propertyUuid,
					{
						uuid: propertyUuid,
						slug: "region",
						label: "Region",
						choices: ["north"],
					},
				],
			]),
			personas: {
				[personaUuid]: {
					uuid: personaUuid,
					name: "Asha",
				},
			},
		});

		expectAdmittedDoc(doc);
		expect(
			runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
				(finding) => finding.code === "USER_DATA_INVALID_CHOICE",
			),
		).toEqual([]);
	});

	it("reports every entity participating in one app-global uuid collision", () => {
		const built = buildDoc({ modules: [{ name: "Patients" }] });
		const moduleUuid = built.moduleOrder[0];
		const doc = editDoc(built, (doc) => {
			doc.userProperties = {
				[moduleUuid]: {
					uuid: moduleUuid,
					slug: "region",
					label: "Region",
				},
			};
		});

		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(finding) => finding.code === "BLUEPRINT_ENTITY_UUID_DUPLICATE",
		);
		expect(
			findings.map((finding) => finding.details?.entityKind).sort(),
		).toEqual(["module", "userProperty"]);
		expect(
			findings.every((finding) => finding.details?.entityUuid === moduleUuid),
		).toBe(true);
	});

	it("rejects a dangling custom worker-property identity", () => {
		const propertyUuid = testUuid("missing-worker-property");
		const doc = buildDoc({
			modules: [
				{
					name: "Patients",
					displayCondition: eq(
						sessionUserProperty(propertyUuid),
						literal("north"),
					),
				},
			],
		});

		const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).filter(
			(finding) => finding.code === "USER_PROPERTY_REFERENCE_UNKNOWN",
		);
		expect(findings).toMatchObject([
			{ details: { userPropertyUuid: propertyUuid } },
		]);
	});
});
