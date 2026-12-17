/** Real shape commands, gate, reducer and paged projection. Place services
 * return controlled authorized snapshots/receipts; revision arguments and
 * confirmation forwarding here do not prove SQL locks or token enforcement. */

import type { ToolUIPart } from "ai";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { testUuid } from "@/__tests__/helpers/uuid";
import { expectAdmittedDoc } from "@/lib/agent/__tests__/admittedFixture";
import {
	makeCanonicalGenesisDoc,
	makeToolWorkspaceHarness,
	type ToolWorkspaceHarness,
} from "@/lib/agent/__tests__/fixtures";
import {
	toolAction,
	toolDetail,
	toolRunLabel,
	toolStatus,
} from "@/lib/chat/toolSummary";
import { CommitReauthError } from "@/lib/db/commitGuard";
import {
	type BlueprintDoc,
	type BlueprintDocShape,
	type Uuid,
	uuidSchema,
} from "@/lib/domain";
import { OrganizationError } from "@/lib/organization/errors";
import * as organizationPages from "@/lib/organization/pages";
import * as organizationService from "@/lib/organization/service";
import type { OrganizationSnapshot } from "@/lib/organization/types";
import {
	addLocationPropertiesInputSchema,
	addLocationPropertiesTool,
	addOrganizationLevelsInputSchema,
	addOrganizationLevelsTool,
	createLocationTool,
	createLocationToolInputSchema,
	getOrganizationTool,
	moveLocationToolInputSchema,
	setLocationArchivedTool,
	setLocationArchivedToolInputSchema,
	updateLocationPropertyInputSchema,
	updateLocationToolInputSchema,
	updateOrganizationLevelInputSchema,
} from "../organization";

const APP_ID = "organization-tool-app";

function makeHarness(initialDoc: BlueprintDocShape): ToolWorkspaceHarness {
	return makeToolWorkspaceHarness(expectAdmittedDoc(initialDoc), {
		appId: APP_ID,
		userId: "member",
		runId: "run",
	});
}

function withStoredLevel(
	doc: BlueprintDoc,
	uuid: Uuid,
	propertyUuid?: Uuid,
): BlueprintDoc {
	const next = structuredClone(doc);
	next.organizationLevels = {
		[uuid]: {
			uuid,
			code: "facility",
			name: "Facility",
			caseFlow: { workers: "none", ownsCases: false },
			addressBook: { reach: "own-branch" },
		},
	};
	next.organizationLevelOrder = [uuid];
	if (propertyUuid !== undefined) {
		next.locationProperties = {
			[propertyUuid]: { uuid: propertyUuid, slug: "detail", label: "Detail" },
		};
		next.locationPropertyOrder = [propertyUuid];
	}
	return expectAdmittedDoc(next);
}
const organizationPageSchema = z.object({
	levels: z.array(z.object({ uuid: uuidSchema })),
	placeInformation: z.array(z.object({ uuid: uuidSchema })),
	locations: z.array(z.looseObject({ id: uuidSchema })),
	page: z.object({
		returned: z.number(),
		complete: z.boolean(),
		nextCursor: z.string().nullable(),
	}),
});
function continuation(data: unknown): string {
	const page = organizationPageSchema.parse(data).page;
	if (page.nextCursor === null) throw new Error("fixture needs another page");
	return page.nextCursor;
}

/** Supply controlled SQL page answers to exercise the tool's combined
 * level, property and row cursor. The database suite proves its keyset. */
function servePages(snapshot: OrganizationSnapshot) {
	return vi
		.spyOn(organizationPages, "readPlacePage")
		.mockImplementation(async (_scope, query) => {
			if (query.revision && query.revision !== snapshot.revision)
				throw new OrganizationError("conflict", "Places changed.", {
					currentRevision: snapshot.revision,
				});
			const start = Number(query.cursor ?? 0);
			const filtered = snapshot.locations.filter(
				(row) => !query.query || row.name.toLowerCase().includes(query.query),
			);
			const end = start + (query.limit ?? 40);
			return {
				revision: snapshot.revision,
				total: snapshot.locations.length,
				...(snapshot.hq && {
					hq: {
						...snapshot.hq,
						leftOut: { ...snapshot.hq.leftOut },
						goneIds: [],
					},
				}),
				matching: filtered.length,
				nextCursor: end < filtered.length ? String(end) : null,
				locations: filtered.slice(start, end).map((row) => ({
					...row,
					path: [],
					hasChildren: false,
					hasNextSibling: false,
					previousId: null,
					gone: false,
				})),
			};
		});
}

describe("organization authoring tools", () => {
	it("creates a declared parent and child in the same tool call", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		const parentUuid = testUuid("11111111-1111-4111-8111-111111111111");
		const childUuid = testUuid("22222222-2222-4222-8222-222222222222");
		const result = await h.runTool(addOrganizationLevelsTool, {
			levels: [
				{
					uuid: parentUuid,
					code: "region",
					name: "Region",
					caseFlow: { workers: "none", ownsCases: false },
					addressBook: { reach: "own-branch" },
				},
				{
					uuid: childUuid,
					code: "facility",
					name: "Facility",
					parentLevelUuid: parentUuid,
					caseFlow: { workers: "none", ownsCases: true },
					addressBook: { reach: "own-branch" },
				},
			],
		});

		expect(result.result).toMatchObject({ uuids: [parentUuid, childUuid] });
		expect(h.currentDoc().organizationLevels?.[childUuid]).toMatchObject({
			parentLevelUuid: parentUuid,
		});
	});

	it("creates levels and place-information fields through guarded mutations", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		const level = await h.runTool(addOrganizationLevelsTool, {
			levels: [
				{
					code: "facility",
					name: "Facility",
					caseFlow: {
						workers: "assigned",
						ownsCases: true,
						descendantCases: { kind: "none" },
					},
					addressBook: { reach: "own-branch" },
				},
			],
		});
		if (!("uuids" in level.result)) throw new Error("level creation failed");
		const levelUuid = level.result.uuids[0];
		expect(h.currentDoc().organizationLevels?.[levelUuid]).toMatchObject({
			code: "facility",
			name: "Facility",
		});

		const property = await h.runTool(addLocationPropertiesTool, {
			properties: [
				{
					slug: "phone",
					label: "Phone",
					levelUuids: [levelUuid],
				},
			],
		});
		if (!("uuids" in property.result)) {
			throw new Error("property creation failed");
		}
		expect(
			h.currentDoc().locationProperties?.[property.result.uuids[0]],
		).toMatchObject({ slug: "phone", levelUuids: [levelUuid] });
	});

	it("honors a predeclared place-information identity", async () => {
		const h = makeHarness(makeCanonicalGenesisDoc("Organization", APP_ID));
		const locationPropertyUuid = testUuid("declared-location-property");
		const property = await h.runTool(addLocationPropertiesTool, {
			properties: [
				{
					locationPropertyUuid,
					slug: "facility_code",
					label: "Facility code",
				},
			],
		});
		expect(property.result).toMatchObject({ uuids: [locationPropertyUuid] });
		expect(
			h.currentDoc().locationProperties?.[locationPropertyUuid],
		).toMatchObject({ slug: "facility_code" });
	});

	it("the input schema and generated wire schema refuse level-code updates", () => {
		const ajv = new Ajv({ strict: false });
		addFormats(ajv);
		const validate = ajv.compile(
			z.toJSONSchema(updateOrganizationLevelInputSchema, {
				target: "draft-7",
				io: "input",
			}),
		);
		const valid = { uuid: testUuid("level-update"), name: "Renamed facility" };
		expect(updateOrganizationLevelInputSchema.safeParse(valid).success).toBe(
			true,
		);
		expect(validate(valid), JSON.stringify(validate.errors)).toBe(true);
		const invalid = { ...valid, code: "renamed" };
		expect(updateOrganizationLevelInputSchema.safeParse(invalid).success).toBe(
			false,
		);
		expect(validate(invalid)).toBe(false);
	});

	it("accepts null as absence on add and preserves unique-choice validation", () => {
		expect(
			addOrganizationLevelsInputSchema.safeParse({
				levels: [
					{
						code: "facility",
						name: "Facility",
						description: null,
						parentLevelUuid: null,
						caseFlow: { workers: "none", ownsCases: false },
						addressBook: { reach: "own-branch" },
					},
				],
			}).success,
		).toBe(true);
		expect(
			addLocationPropertiesInputSchema.safeParse({
				properties: [
					{
						slug: "kind",
						label: "Kind",
						required: null,
						choices: null,
						levelUuids: null,
					},
				],
			}).success,
		).toBe(true);
		expect(
			updateLocationPropertyInputSchema.safeParse({
				uuid: testUuid("property"),
				choices: ["Clinic", "Clinic"],
			}).success,
		).toBe(false);
	});

	it("requires parents to appear before children in one add call", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		const parentUuid = testUuid("parent-later");
		const childUuid = testUuid("child-first");
		const result = await h.runTool(addOrganizationLevelsTool, {
			levels: [
				{
					uuid: childUuid,
					code: "facility",
					name: "Facility",
					parentLevelUuid: parentUuid,
					caseFlow: { workers: "none", ownsCases: false },
					addressBook: { reach: "own-branch" },
				},
				{
					uuid: parentUuid,
					code: "region",
					name: "Region",
					caseFlow: { workers: "none", ownsCases: false },
					addressBook: { reach: "own-branch" },
				},
			],
		});
		expect(result.result).toMatchObject({
			error: expect.stringMatching(/parent.*before/i),
		});
	});

	it("requires the current revision on all four place-write schemas", () => {
		const locationUuid = testUuid("location");
		const levelUuid = testUuid("level");
		for (const [schema, input] of [
			[createLocationToolInputSchema, { levelUuid, name: "Clinic" }],
			[updateLocationToolInputSchema, { locationUuid, name: "Renamed clinic" }],
			[moveLocationToolInputSchema, { locationUuid, parentUuid: null }],
			[setLocationArchivedToolInputSchema, { locationUuid, archived: false }],
		] as const) {
			expect(schema.safeParse(input).success).toBe(false);
			expect(
				schema.safeParse({ ...input, expectedRevision: "4" }).success,
			).toBe(true);
		}
	});

	it("treats null create optionals as absence", () => {
		const parsed = createLocationToolInputSchema.parse({
			levelUuid: testUuid("level-null-optionals"),
			name: "Clinic",
			siteCode: null,
			values: null,
			expectedRevision: "0",
		});
		expect(parsed.siteCode).toBeUndefined();
		expect(parsed.values).toEqual({});
	});

	it("returns a bounded searchable page without custom values by default", async () => {
		const doc = withStoredLevel(
			makeCanonicalGenesisDoc("Organization", APP_ID),
			testUuid("level"),
			testUuid("property"),
		);
		const h = makeHarness(doc);
		const snapshot = {
			revision: "7",
			locations: Array.from({ length: 60 }, (_, index) => ({
				id: testUuid(`location-${index}`),
				levelUuid: testUuid("level"),
				parentId: null,
				siteCode: `clinic_${index}`,
				name: `Clinic ${index}`,
				externalId: null,
				latitude: null,
				longitude: null,
				values: { [testUuid("property")]: "secret" },
				archivedAt: null,
				orderKey: String(index),
			})),
		} as const;
		servePages(snapshot);
		const first = await h.runTool(getOrganizationTool, {
			query: "clinic",
			limit: 25,
			includeValues: false,
		});
		const nextCursor = continuation(first.data);
		const result = await h.runTool(getOrganizationTool, {
			query: "clinic",
			cursor: nextCursor,
			limit: 25,
			includeValues: false,
		});
		expect(result.data).toMatchObject({
			revision: "7",
			page: {
				returned: 25,
				matching: 60,
				total: 60,
				complete: false,
				nextCursor: expect.any(String),
			},
		});
		const data = organizationPageSchema.parse(result.data);
		expect(data.locations).toHaveLength(25);
		expect(data.locations[0]).not.toHaveProperty("values");
	});

	it("says on every page that the places are CommCare HQ's while they are, and never otherwise", async () => {
		const doc = withStoredLevel(
			makeCanonicalGenesisDoc("Organization", APP_ID),
			testUuid("level"),
		);
		const h = makeHarness(doc);
		const locations = Array.from({ length: 3 }, (_, index) => ({
			id: testUuid(`managed-${index}`),
			levelUuid: testUuid("level"),
			parentId: null,
			siteCode: `clinic_${index}`,
			name: `Clinic ${index}`,
			externalId: null,
			latitude: null,
			longitude: null,
			values: {},
			archivedAt: null,
			orderKey: String(index),
		}));
		let read: ReturnType<typeof servePages> | undefined;
		try {
			read = servePages({
				revision: "4",
				locations,
				hq: {
					server: "india",
					domain: "district-health",
					refreshedAt: "2026-11-02T09:30:00.000Z",
					leftOut: {},
					goneIds: [],
				},
			});
			const first = await h.runTool(getOrganizationTool, { limit: 2 });
			const second = await h.runTool(getOrganizationTool, {
				cursor: continuation(first.data),
				limit: 2,
			});
			for (const page of [first.data, second.data])
				expect(page).toMatchObject({
					places_managed_in_commcare_hq: {
						project_space: "district-health",
						refreshed_at: "2026-11-02T09:30:00.000Z",
					},
				});

			read = servePages({ revision: "4", locations });
			const plain = await h.runTool(getOrganizationTool, { limit: 50 });
			expect(organizationPageSchema.parse(plain.data).locations).toHaveLength(
				3,
			);
			expect(plain.data).not.toHaveProperty("places_managed_in_commcare_hq");
		} finally {
			read?.mockRestore();
		}
	});

	it("bounds levels, place information, and places in one paged stream", async () => {
		const doc = structuredClone(
			makeCanonicalGenesisDoc("Organization", APP_ID),
		);
		const levels = Array.from({ length: 40 }, (_, index) => {
			const uuid = testUuid(`bounded-level-${index}`);
			return {
				uuid,
				code: `level_${index}`,
				name: `Level ${index}`,
				caseFlow: { workers: "none" as const, ownsCases: false },
				addressBook: { reach: "own-branch" as const },
			};
		});
		const properties = Array.from({ length: 40 }, (_, index) => {
			const uuid = testUuid(`bounded-property-${index}`);
			return {
				uuid,
				slug: `property_${index}`,
				label: `Property ${index}`,
			};
		});
		doc.organizationLevels = Object.fromEntries(
			levels.map((level) => [level.uuid, level]),
		);
		doc.organizationLevelOrder = levels.map((level) => level.uuid);
		doc.locationProperties = Object.fromEntries(
			properties.map((property) => [property.uuid, property]),
		);
		doc.locationPropertyOrder = properties.map((property) => property.uuid);
		const locations = Array.from({ length: 40 }, (_, index) => ({
			id: testUuid(`bounded-location-${index}`),
			levelUuid: levels[0].uuid,
			parentId: null,
			siteCode: `clinic_${index}`,
			name: `Clinic ${index}`,
			externalId: null,
			latitude: null,
			longitude: null,
			values: {},
			archivedAt: null,
			orderKey: String(index),
		}));
		servePages({
			revision: "7",
			locations,
		});
		const h = makeHarness(doc);

		let cursor: string | undefined;
		const levelIds: Uuid[] = [];
		const propertyIds: Uuid[] = [];
		const locationIds: Uuid[] = [];
		const cursors = new Set<string>();
		let completed = false;
		for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
			const page = await h.runTool(getOrganizationTool, {
				limit: 25,
				...(cursor === undefined ? {} : { cursor }),
			});
			const data = organizationPageSchema.parse(page.data);
			expect(data.page.returned).toBeLessThanOrEqual(25);
			expect(
				data.levels.length +
					data.placeInformation.length +
					data.locations.length,
			).toBe(data.page.returned);
			levelIds.push(...data.levels.map((item) => item.uuid));
			propertyIds.push(...data.placeInformation.map((item) => item.uuid));
			locationIds.push(...data.locations.map((item) => item.id));
			if (data.page.complete) {
				expect(data.page.nextCursor).toBeNull();
				completed = true;
				break;
			}
			if (data.page.nextCursor === null) throw new Error("cursor missing");
			expect(cursors.has(data.page.nextCursor)).toBe(false);
			cursors.add(data.page.nextCursor);
			cursor = data.page.nextCursor;
		}
		expect(completed).toBe(true);
		expect(levelIds).toEqual(levels.map((item) => item.uuid));
		expect(propertyIds).toEqual(properties.map((item) => item.uuid));
		expect(locationIds).toEqual(locations.map((item) => item.id));
	});

	it("propagates terminal chat authorization loss from place writers", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		vi.spyOn(organizationService, "createLocation").mockRejectedValueOnce(
			new CommitReauthError("Project membership changed."),
		);
		await expect(
			h.runTool(createLocationTool, {
				levelUuid: testUuid("terminal-level"),
				name: "Clinic",
				externalId: null,
				latitude: null,
				longitude: null,
				values: {},
				parentId: null,
				expectedRevision: "0",
			}),
		).rejects.toBeInstanceOf(CommitReauthError);
	});

	it("projects archive preflight and forwards its exact confirmed impact to the writer", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		const locationUuid = testUuid("archive-location");
		const impact = {
			revision: "9" as const,
			confirmationToken: "a".repeat(64),
			affectedLocationCount: 1,
			unassignedPersonaCount: 0,
			unassignedPersonaPreview: [],
			ownedCases: 2,
			blockingOwnerRuleFormCount: 0,
			blockingOwnerRuleFormPreview: [],
			blockingAutomationCount: 0,
			blockingAutomationPreview: [],
		};
		vi.spyOn(
			organizationService,
			"describeArchiveImpact",
		).mockResolvedValueOnce(impact);
		const write = vi
			.spyOn(organizationService, "setLocationArchived")
			.mockResolvedValueOnce({
				revision: "10",
				archivedCount: 1,
				unassignedPersonaCount: 0,
				impact,
			});

		const preflight = await h.runTool(setLocationArchivedTool, {
			locationUuid,
			archived: true,
			expectedRevision: "9",
			confirm: false,
		});
		expect(preflight).toMatchObject({
			kind: "read",
			data: {
				confirmationRequired: true,
				expectedRevisionForConfirmation: "9",
				message: expect.stringContaining("expectedRevisionForConfirmation"),
				impact,
			},
		});
		expect(write).not.toHaveBeenCalled();
		const part = {
			type: "tool-setLocationArchived",
			toolCallId: "archive",
			state: "output-available",
			input: { expectedRevision: "9" },
			output: preflight.data,
		} as ToolUIPart;
		expect(toolRunLabel([part])).toBe("1 activity");
		expect(toolAction(part)).not.toContain("Updated");
		expect(toolDetail(part)).toContain("Nothing has changed");
		expect(toolDetail(part)).not.toMatch(
			/confirm=true|expectedRevision|confirmedImpact/,
		);
		const blocked = {
			...part,
			output: { ...preflight.data, confirmationRequired: false, blocked: true },
		} as ToolUIPart;
		expect(toolStatus(blocked)).toBe("failed");
		expect(toolDetail(blocked)).toContain("Nothing has changed");

		const saved = await h.runTool(setLocationArchivedTool, {
			locationUuid,
			archived: true,
			expectedRevision: "9",
			confirm: true,
			confirmedImpact: impact,
		});
		expect(toolRunLabel([{ ...part, output: saved.data } as ToolUIPart])).toBe(
			"1 change",
		);
		expect(write).toHaveBeenCalledWith(
			expect.anything(),
			locationUuid,
			true,
			"9",
			impact,
		);
	});

	it("returns the archive revision at the same result depth on every branch", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		vi.spyOn(organizationService, "setLocationArchived").mockResolvedValueOnce({
			revision: "11",
			archivedCount: 1,
			unassignedPersonaCount: 0,
		});
		const result = await h.runTool(setLocationArchivedTool, {
			locationUuid: testUuid("unarchive-location"),
			archived: false,
			expectedRevision: "10",
		});
		expect(result).toMatchObject({ kind: "read", data: { revision: "11" } });
		expect(result.data).not.toHaveProperty("result");
		const part = {
			type: "tool-setLocationArchived",
			toolCallId: "archive",
			state: "output-available",
			input: { expectedRevision: "10" },
			output: result.data,
		} as ToolUIPart;
		expect(toolRunLabel([part])).toBe("1 change");
		const unchanged = {
			...part,
			input: { expectedRevision: "11" },
		} as ToolUIPart;
		expect(toolRunLabel([unchanged])).toBe("1 activity");
		expect(toolAction(unchanged)).toBe("Nothing to change");
	});

	it("rejects a continuation cursor after the organization revision changes", async () => {
		const doc = withStoredLevel(
			makeCanonicalGenesisDoc("Organization", APP_ID),
			testUuid("paged-level"),
		);
		const h = makeHarness(doc);
		const location = {
			id: testUuid("paged-location"),
			levelUuid: testUuid("paged-level"),
			parentId: null,
			siteCode: "clinic",
			name: "Clinic",
			externalId: null,
			latitude: null,
			longitude: null,
			values: {},
			archivedAt: null,
			orderKey: "a0",
		} as const;
		servePages({
			revision: "7",
			locations: [
				location,
				{
					...location,
					id: testUuid("paged-location-2"),
					siteCode: "clinic_2",
					orderKey: "a1",
				},
			],
		});
		const first = await h.runTool(getOrganizationTool, { limit: 1 });
		const cursor = continuation(first.data);
		servePages({ revision: "8", locations: [location] });
		const second = await h.runTool(getOrganizationTool, { cursor, limit: 1 });
		expect(second.data).toMatchObject({ restart: true, revision: "8" });
	});

	it("rejects a continuation cursor after only the organization shape changes", async () => {
		const doc = withStoredLevel(
			makeCanonicalGenesisDoc("Organization", APP_ID),
			testUuid("blueprint-paged-level"),
		);
		const h = makeHarness(doc);
		const location = {
			id: testUuid("blueprint-paged-location"),
			levelUuid: testUuid("blueprint-paged-level"),
			parentId: null,
			siteCode: "clinic",
			name: "Clinic",
			externalId: null,
			latitude: null,
			longitude: null,
			values: {},
			archivedAt: null,
			orderKey: "a0",
		} as const;
		servePages({
			revision: "7",
			locations: [
				location,
				{
					...location,
					id: testUuid("blueprint-paged-location-2"),
					siteCode: "clinic_2",
					orderKey: "a1",
				},
			],
		});
		const first = await h.runTool(getOrganizationTool, { limit: 1 });
		const cursor = continuation(first.data);
		/* The shape half now comes from the workspace document, so a real
		 * level add — not a bumped sequence — is what moves it between pages. */
		await h.runTool(addOrganizationLevelsTool, {
			levels: [
				{
					uuid: testUuid("blueprint-paged-new-level"),
					code: "district",
					name: "District",
					caseFlow: { workers: "none", ownsCases: false },
					addressBook: { reach: "own-branch" },
				},
			],
		});
		vi.spyOn(organizationPages, "readPlaceState").mockResolvedValue({
			revision: "7",
			total: 2,
		});
		const second = await h.runTool(getOrganizationTool, { cursor, limit: 1 });
		expect(second.data).toMatchObject({ restart: true, revision: "7" });
	});

	it("marks an owner-rule archive preflight blocked instead of confirmable", async () => {
		const doc = makeCanonicalGenesisDoc("Organization", APP_ID);
		const h = makeHarness(doc);
		vi.spyOn(
			organizationService,
			"describeArchiveImpact",
		).mockResolvedValueOnce({
			revision: "9",
			confirmationToken: "b".repeat(64),
			affectedLocationCount: 1,
			unassignedPersonaCount: 0,
			unassignedPersonaPreview: [],
			ownedCases: 0,
			blockingOwnerRuleFormCount: 1,
			blockingOwnerRuleFormPreview: ["Visit"],
			blockingAutomationCount: 0,
			blockingAutomationPreview: [],
		});
		const result = await h.runTool(setLocationArchivedTool, {
			locationUuid: testUuid("blocked-location"),
			archived: true,
			expectedRevision: "9",
		});
		expect(result).toMatchObject({
			data: { blocked: true, confirmationRequired: false },
		});
	});
});
