/**
 * Save to Case blocks in sources CommCare HQ served, retained under
 * `proof/hq-reads/`.
 *
 * Contract: a block is read as an operation only in the shape Nova's
 * emitter writes today. The two `targeted-migration-*` reads hold HQ's read
 * of an app Nova exported before the migration its witness names
 * (`proof/migrations/<id>/`). A block whose shape
 * Nova no longer writes is the one finding
 * `questions/savetocase-block-outside-nova-s-own-block-shape` at its place
 * and no operation, with no canonicalization that would make an old shape
 * read as today's (a block Nova still writes, in a form whose changes the
 * gate refuses together, is that refusal's finding instead); a block of a
 * shape Nova still writes raises nothing, and
 * a guard of a block that raises it raises nothing of its own. The
 * plausible failure: a block of a shape Nova no longer writes read into an
 * operation, which the first publish would write in another shape, moving
 * an export path.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordDialectRoundTrip } from "@/lib/agent/authoring/recordRoundTrip";
import { planPlacements } from "@/lib/commcare/placement";
import { type LaneReadInput, readForLane } from "@/proof/reader/laneReading";
import {
	readerInput,
	retainedSourceBody,
	sourceFromBody,
} from "../../__tests__/readerInput";
import { readCasesOfBody } from "./caseReading";
import { readHqApp } from "./heldReading";

const OUTSIDE = "questions/savetocase-block-outside-nova-s-own-block-shape";

interface BlockPlace {
	readonly menu: number;
	readonly form: number;
	readonly path: string;
}

/** Every block the form stage finds in a retained source, and the whole reading's findings of the
 *  new entry, each by its place. */
async function blocksAndFindings(
	read: string,
	edit?: (body: Record<string, unknown>) => void,
) {
	const body = retainedSourceBody(`${read}/app-source`);
	edit?.(body);
	const firstPass = await readCasesOfBody(body);
	const blocks: BlockPlace[] = firstPass.forms.flatMap((form) =>
		(form.xform?.saveToCaseBlocks ?? []).map((block) => ({
			menu: form.place.kind === "form" ? form.place.menu : -1,
			form: form.place.kind === "form" ? form.place.form : -1,
			path: block.path.join("/"),
		})),
	);
	// The whole reading, the re-emission test of each block included.
	const outcome = readHqApp({
		...readerInput(await sourceFromBody(body)),
		recordDialect: recordDialectRoundTrip,
	});
	const findings = outcome.kind === "account" ? outcome.findings : [];
	const outside: BlockPlace[] = findings
		.filter((finding) => finding.code === OUTSIDE)
		.map((finding) => {
			const place = finding.place as {
				menu: number;
				form: number;
				path: string;
			};
			return { menu: place.menu, form: place.form, path: place.path };
		});
	return { blocks, outside, outcome };
}

describe("Save to Case blocks of an earlier shape, as CommCare HQ served them", () => {
	it("finds the inactive Basic extension metadata HQ cannot keep when its case editor saves", async () => {
		const { blocks, outcome } = await blocksAndFindings(
			"targeted-migration-extension-children",
		);
		expect(blocks).toHaveLength(2);
		expect(outcome.kind).toBe("account");
		if (outcome.kind !== "account")
			throw new Error("Expected a source finding.");
		expect(outcome.findings).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					code: "forms-and-case-writes/subcases-relationship-extension",
				}),
			]),
		);
	});

	it("keeps an authored extension and the inactive Basic child that allocates its case ID", async () => {
		const { blocks, outside, outcome } = await blocksAndFindings(
			"targeted-migration-extension-children",
			(body) => {
				const modules = body.modules as readonly {
					forms: readonly {
						actions: {
							subcases?: {
								relationship?: string;
								condition: { type: string };
							}[];
						};
					}[];
				}[];
				for (const menu of modules)
					for (const form of menu.forms)
						for (const child of form.actions.subcases ?? [])
							if (
								child.condition.type === "never" &&
								child.relationship === "extension"
							)
								child.relationship = "child";
			},
		);
		expect(blocks).toHaveLength(2);
		expect(outside).toEqual([]);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const doc = outcome.draft.doc;
		for (const block of blocks) {
			const form =
				doc.forms[doc.formOrder[doc.moduleOrder[block.menu]][block.form]];
			const episode = form.caseOperations?.filter(
				(operation) =>
					operation.action === "create" && operation.caseType === "episode",
			);
			expect(episode).toEqual([
				expect.objectContaining({
					condition: { kind: "match-none" },
					placement: {
						kind: "basic",
						slot: "subcase",
						index: 0,
					},
				}),
				expect.objectContaining({
					placement: expect.objectContaining({
						kind: "save-to-case",
						path: block.path.split("/"),
					}),
					target: {
						kind: "new",
						expr: {
							kind: "term",
							term: {
								kind: "session-datum",
								datum: {
									kind: "new-child-case",
									caseType: "episode",
									operation: episode?.[0]?.uuid,
								},
							},
						},
					},
					links: [
						expect.objectContaining({
							identifier: "parent",
							relationship: "extension",
							targetType: "patient",
						}),
					],
				}),
			]);
		}
	});

	it("reports the unbounded repeat read on the form that makes it", async () => {
		const { blocks, outside, outcome } = await blocksAndFindings(
			"targeted-migration-case-writes",
		);
		// The follow-up's update, the conditional update, the create in a repeat (its answers and
		// the earlier create's id read through `current()`), the own close in a block of its own
		// and the several-case form's shared update of every selected case are written today as
		// they were then, and each guard is its operation's. The keyed create is read too: its id
		// is compared under the prefix the source's calculate holds, which names the app Nova
		// exported then.
		const keyed = "nova_operations/nova_keyed_add_referral/add_referral";
		const shared =
			"nova_selected_cases/item/nova_operations/nova_condition_update_selected_cases/nova_update_selected_cases";
		expect(blocks).toContainEqual({ menu: 1, form: 0, path: keyed });
		expect(blocks).toContainEqual({ menu: 2, form: 0, path: shared });
		const findings = outcome.kind === "account" ? outcome.findings : [];
		for (const path of [keyed, shared])
			expect(
				findings.filter(
					(finding) => (finding.place as { path?: string }).path === path,
				),
			).toEqual([]);
		expect(outside).toEqual([]);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "account")
			throw new Error("The retained read is unbounded.");
		expect(outcome.findings).toEqual([
			expect.objectContaining({
				place: expect.objectContaining({ kind: "form", menu: 1, form: 3 }),
				detail: expect.objectContaining({ reason: "many-values:repeat" }),
			}),
		]);
	});

	it("keeps the retained Discharge form's conditional close beside its own change", async () => {
		const { outcome } = await blocksAndFindings(
			"targeted-migration-case-writes",
			(body) => {
				const attachments = body._attachments as Record<string, string>;
				const comparison = "/data/rounds/departed = &apos;yes&apos;";
				const [key] = Object.keys(attachments).filter((key) =>
					attachments[key].includes(comparison),
				);
				if (key === undefined)
					throw new Error("The retained formula is missing.");
				// Repair the sibling in this copy so the reader can return the
				// document. The untouched source keeps its own assertion above.
				attachments[key] = attachments[key].replace(
					comparison,
					`count(/data/rounds/departed[. = &apos;yes&apos;]) &gt; 0`,
				);
			},
		);
		expect(outcome.defects).toEqual([]);
		if (outcome.kind !== "read")
			throw new Error(JSON.stringify(outcome.findings));
		const discharge = Object.values(outcome.draft.doc.forms).find(
			(form) => form.name === "Discharge",
		);
		expect(discharge?.caseOperations).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: "discharge_household",
					action: "close",
					caseType: "household",
					target: { kind: "session" },
					condition: expect.any(Object),
					placement: {
						kind: "save-to-case",
						path: [
							"nova_operations",
							"nova_condition_discharge_household",
							"discharge_household",
						],
					},
				}),
			]),
		);
	});
});

it("holds the editor label and conditional owner row of an authored block targeting another case type", async () => {
	const source = JSON.parse(
		readFileSync(
			"proof/hq-reads/worker-choice-journeys/save-to-case-owner-catalog.json",
			"utf8",
		),
	) as LaneReadInput;
	const reading = await readForLane({ ...source, claims: "counts" });
	if (reading.kind !== "read") throw new Error(JSON.stringify(reading));
	const doc = reading.doc;
	const [menu] = doc.moduleOrder;
	const [formUuid] = doc.formOrder[menu];
	const [operation] = doc.forms[formUuid].caseOperations ?? [];
	expect(operation).toMatchObject({
		action: "update",
		caseType: "person",
		placement: {
			kind: "save-to-case",
			path: ["save_person"],
			editorCaseType: "visit",
			nativeOwnerUpdate: { position: 1, raw: true },
		},
		target: {
			kind: "expression",
			expr: { term: { value: "owner-condition-case" } },
		},
		ownerCondition: { kind: "eq", right: { term: { value: "transfer" } } },
	});
	const planned = planPlacements(doc, formUuid);
	expect(planned.inexpressible).toEqual([]);
	expect(planned.placements.get(operation.uuid)).toMatchObject({
		held: true,
		placement: operation.placement,
	});
});
