import { describe, expect, it } from "vitest";
import { buildDoc, caseListConfig, f } from "@/lib/__tests__/docHelpers";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import type { LookupValidationContext } from "@/lib/doc/lookupReferences";
import { MutationWireCanonicalityError } from "@/lib/doc/mutationAdmission";
import { proseText } from "@/lib/domain/prose";
import type { LookupRevision } from "@/lib/lookup/types";
import {
	foldReadableAppChangeHistory,
	replayCanonicalAppChangeSuffix,
	UnreadableBaselineShapeError,
} from "../canonicalMutationFold";

const SOURCE_PROJECT = "project-source";
const DESTINATION_PROJECT = "project-destination";
const BASELINE = toPersistableDoc(
	buildDoc({
		appName: "Original",
		modules: [
			{
				name: "Cases",
				caseType: "patient",
				caseListConfig: caseListConfig([
					{ field: "case_name", header: "Name" },
				]),
				forms: [
					{
						name: "Register",
						type: "registration",
						fields: [
							f({
								kind: "text",
								id: "case_name",
								label: proseText("Name"),
								caseWrite: {
									caseType: "patient",
									property: "case_name",
								},
							}),
						],
					},
				],
			},
		],
		caseTypes: [
			{
				name: "patient",
				properties: [{ name: "case_name", label: proseText("Name") }],
			},
		],
	}),
);
const INVALID_BASELINE = { ...BASELINE, appName: "" };
const MODULE_HISTORY_BASELINE = toPersistableDoc(
	buildDoc({
		appName: "Module history",
		modules: ["One", "Two", "Three"].map((name) => ({
			name,
			forms: [
				{
					name: `${name} survey`,
					type: "survey" as const,
					fields: [
						f({
							kind: "text",
							id: `${name.toLowerCase()}_question`,
							label: proseText(`${name} question`),
						}),
					],
				},
			],
		})),
	}),
);

function row(seq: string, mutations: unknown) {
	return {
		seq,
		batch_id: `fixture:${seq}`,
		run_id: null,
		actor_id: "fixture-user",
		kind: "autosave",
		mutationsText: JSON.stringify(mutations),
		from_project_id: null,
		to_project_id: null,
	};
}

function move(
	seq: string,
	fromProjectId: string,
	toProjectId: string,
	mutations: unknown = [],
) {
	return {
		...row(seq, mutations),
		kind: "project-move",
		from_project_id: fromProjectId,
		to_project_id: toProjectId,
	};
}

function replay(
	overrides: Partial<Parameters<typeof replayCanonicalAppChangeSuffix>[0]> = {},
) {
	const finalProjectId = overrides.expectedFinalProjectId ?? SOURCE_PROJECT;
	const finalLookupContext: LookupValidationContext =
		overrides.finalLookupContext ?? {
			kind: "available",
			projectId: finalProjectId,
			projectRevision: "0" as LookupRevision,
			definitions: [],
		};
	return replayCanonicalAppChangeSuffix({
		baselineSnapshotText: JSON.stringify(BASELINE),
		baselineSeq: "4",
		baselineProjectId: SOURCE_PROJECT,
		expectedHeadSeq: "4",
		expectedFinalProjectId: SOURCE_PROJECT,
		suffix: [],
		finalLookupContext,
		...overrides,
	});
}

describe("replayCanonicalAppChangeSuffix", () => {
	it("allows historical invalid state to be healed before the one final gate", () => {
		const result = replay({
			baselineSnapshotText: JSON.stringify(INVALID_BASELINE),
			expectedHeadSeq: "5",
			suffix: [row("5", [{ kind: "setAppName", name: "Recovered" }])],
		});
		expect(result.snapshot.appName).toBe("Recovered");
	});

	it("does not gate an invalid intermediate document against today's context", () => {
		const result = replay({
			expectedHeadSeq: "6",
			suffix: [
				row("5", [{ kind: "setAppName", name: "" }]),
				row("6", [{ kind: "setAppName", name: "Recovered" }]),
			],
		});
		expect(result.snapshot.appName).toBe("Recovered");
	});

	it("admits a malformed later envelope before replaying an invalid Project move", () => {
		const invalidMove = move("5", "different-source", DESTINATION_PROJECT);
		expect(() =>
			replay({ expectedHeadSeq: "5", suffix: [invalidMove] }),
		).toThrow(/does not start in the folded Project/);
		expect(() =>
			replay({
				expectedHeadSeq: "6",
				suffix: [invalidMove, row("6", [{ kind: "not-a-mutation" }])],
			}),
		).toThrow(MutationWireCanonicalityError);
	});

	it("rejects a final document that fails the absolute gate", () => {
		expect(() =>
			replay({
				expectedHeadSeq: "5",
				suffix: [row("5", [{ kind: "setAppName", name: "" }])],
			}),
		).toThrow(/fails the final absolute commit gate \(EMPTY_APP_NAME\)/);
	});

	it("folds empty and mutation-bearing Project moves in exact order", () => {
		const finalProject = "project-final";
		const result = replay({
			expectedHeadSeq: "7",
			expectedFinalProjectId: finalProject,
			suffix: [
				move("5", SOURCE_PROJECT, DESTINATION_PROJECT),
				move("6", DESTINATION_PROJECT, finalProject, [
					{ kind: "setAppName", name: "Moved" },
				]),
				row("7", [{ kind: "setAppName", name: "Canonical" }]),
			],
		});
		expect(result.projectId).toBe(finalProject);
		expect(result.snapshot.appName).toBe("Canonical");
		expect(result.mutations).toBe(2);
	});

	it("rejects a Project move whose source does not equal folded scope", () => {
		expect(() =>
			replay({
				expectedHeadSeq: "5",
				expectedFinalProjectId: DESTINATION_PROJECT,
				suffix: [move("5", "different-source", DESTINATION_PROJECT)],
			}),
		).toThrow(/does not start in the folded Project/);
	});

	it("rejects a folded Project that does not reach the app row", () => {
		expect(() =>
			replay({
				expectedHeadSeq: "5",
				expectedFinalProjectId: SOURCE_PROJECT,
				suffix: [move("5", SOURCE_PROJECT, DESTINATION_PROJECT)],
			}),
		).toThrow(/does not reach the app's final Project/);
	});

	it("rejects lookup definitions from any Project except the final scope", () => {
		expect(() =>
			replay({
				finalLookupContext: {
					kind: "available",
					projectId: "wrong-project",
					projectRevision: "0" as LookupRevision,
					definitions: [],
				},
			}),
		).toThrow(/requires definitions from the app's final Project/);
	});

	it("rejects fold-baseline rows after the selected greatest baseline", () => {
		expect(() =>
			replay({
				expectedHeadSeq: "5",
				suffix: [
					{
						...row("5", []),
						kind: "fold-baseline",
					},
				],
			}),
		).toThrow(/greatest fold baseline/);
	});

	it("returns a canonical snapshot after a valid contiguous suffix", () => {
		const result = replay({
			expectedHeadSeq: "5",
			suffix: [row("5", [{ kind: "setAppName", name: "Canonical" }])],
		});
		expect(result.snapshot.appName).toBe("Canonical");
		expect(result.projectId).toBe(SOURCE_PROJECT);
		expect(result.headSeq).toBe("5");
		expect(result.batches).toBe(1);
		expect(result.mutations).toBe(1);
	});

	it("replays a historical narrow move before an explicit reparent", () => {
		const [one, , three] = MODULE_HISTORY_BASELINE.moduleOrder;
		const result = replay({
			baselineSnapshotText: JSON.stringify(MODULE_HISTORY_BASELINE),
			expectedHeadSeq: "6",
			suffix: [
				// Historical rows have no parentModuleUuid. They remain a reorder in
				// the module's current sibling group instead of being reinterpreted as
				// an explicit promotion to the root.
				row("5", [{ kind: "moveModule", uuid: three, after: null }]),
				row("6", [
					{
						kind: "moveModule",
						uuid: three,
						parentModuleUuid: one,
						after: null,
					},
				]),
			],
		});
		expect(result.snapshot.modules[three]?.parentModuleUuid).toBe(one);
		expect(result.snapshot.moduleOrder).toEqual([
			one,
			three,
			MODULE_HISTORY_BASELINE.moduleOrder[1],
		]);
		expect(result.mutations).toBe(2);
	});

	it("admits the final safe sequence exactly and cannot advance past it", () => {
		const final = String(Number.MAX_SAFE_INTEGER);
		const beforeFinal = String(Number.MAX_SAFE_INTEGER - 1);
		const result = replay({
			baselineSeq: beforeFinal,
			expectedHeadSeq: final,
			suffix: [row(final, [{ kind: "setAppName", name: "At the boundary" }])],
		});
		expect(result.headSeq).toBe(final);

		expect(() =>
			replay({
				baselineSeq: final,
				expectedHeadSeq: final,
				suffix: [row(final, [{ kind: "setAppName", name: "Cannot advance" }])],
			}),
		).toThrow(/cannot advance/);
	});
});

describe("foldReadableAppChangeHistory", () => {
	const readable = (name: string) => [{ kind: "setAppName", name }];
	/** A large stored batch an earlier release wrote: its 24th mutation is
	 * a retired kind today's admission refuses. */
	const earlierRelease = Array.from({ length: 40 }, (_, index) =>
		index === 23
			? { kind: "setConnectType", connectType: "learn" }
			: { kind: "setAppName", name: "Earlier" },
	);
	const history = (
		suffix: ReturnType<typeof row>[],
		overrides: Partial<Parameters<typeof foldReadableAppChangeHistory>[0]> = {},
	) => ({
		baselineSnapshotText: JSON.stringify(BASELINE),
		baselineSeq: "4",
		baselineProjectId: SOURCE_PROJECT,
		targetSeq: String(4 + suffix.length),
		suffix,
		...overrides,
	});

	it("observes every readable state and stops at the first stored edit it refuses", () => {
		const names: string[] = [];
		const outcome = foldReadableAppChangeHistory(
			history([
				row("5", readable("Read first")),
				row("6", earlierRelease),
				row("7", readable("Never read")),
			]),
			{ observe: (doc) => names.push(doc.appName) },
		);
		expect(outcome).toEqual({
			kind: "unreadable",
			at: {
				seq: 6,
				part: "change",
				mutationIndex: 23,
				mutationKind: "setConnectType",
			},
		});
		expect(names).toEqual(["Original", "Read first"]);
	});

	it("names no kind that is not a plain word", () => {
		const outcome = foldReadableAppChangeHistory(
			history([row("5", [{ kind: "set app/name <b>", name: "x" }])]),
		);
		expect(outcome).toEqual({
			kind: "unreadable",
			at: { seq: 5, part: "change", mutationIndex: 0 },
		});
	});

	it("stops at a fold baseline document this release refuses", () => {
		const outcome = foldReadableAppChangeHistory(
			history([row("5", readable("Never read"))], {
				baselineSnapshotText: JSON.stringify({
					...BASELINE,
					connectType: "learn",
				}),
			}),
		);
		expect(outcome).toEqual({
			kind: "unreadable",
			at: { seq: 4, part: "snapshot", mutationIndex: null },
		});
	});

	it("treats a baseline document its projection cannot read as unreadable, and stops on any other projection error", () => {
		const unreadable = foldReadableAppChangeHistory(
			history([row("5", readable("Never read"))]),
			{
				projectBaseline: () => {
					throw new UnreadableBaselineShapeError("an older shape");
				},
			},
		);
		expect(unreadable).toEqual({
			kind: "unreadable",
			at: { seq: 4, part: "snapshot", mutationIndex: null },
		});
		expect(() =>
			foldReadableAppChangeHistory(history([row("5", readable("x"))]), {
				projectBaseline: () => {
					throw new Error("a different app");
				},
			}),
		).toThrow("a different app");
	});

	it("reads a readable segment to its target like the bounded fold", () => {
		const outcome = foldReadableAppChangeHistory(
			history([row("5", readable("Renamed"))]),
		);
		expect(outcome).toMatchObject({
			kind: "read",
			result: { headSeq: "5", projectId: SOURCE_PROJECT },
		});
		if (outcome.kind === "read")
			expect(outcome.result.snapshot.appName).toBe("Renamed");
	});

	it("still throws on a gap in the sequence, which is no matter of dialect", () => {
		expect(() =>
			foldReadableAppChangeHistory(
				history([row("6", readable("Out of order"))], { targetSeq: "6" }),
			),
		).toThrow("not contiguous");
	});
});
