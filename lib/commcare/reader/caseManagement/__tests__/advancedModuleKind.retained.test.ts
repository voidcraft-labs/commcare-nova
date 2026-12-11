/**
 * Where the shapes that could hold an advanced menu Nova would write as a
 * basic one read, over the retained `hq-advanced` base (Households, then the
 * advanced menus Member visits and Member reviews, each choosing a household
 * and then a member linked to it by `parent`).
 *
 * Contract: a reading never holds an advanced menu Nova would send back
 * basic. Two guards stand: `compareEntryFactsSteps` gives a `moduleKind`
 * difference no finding explains as `unrecognized` `entry-fact:moduleKind`,
 * and `guardAdvancedKind` makes an `advancedKindBlockers` blocker on the
 * settled document, with no finding in the menu, the reader's defect
 * `advanced-kind-unplaced`. No manifest entry names a changed kind: every
 * shape below reads under its own entry first or keeps the menu advanced. The
 * blockers a reading can meet are the chain link's and several cases chosen
 * at once: `readAdvancedMenu` holds every advanced menu as advanced, and
 * reads no grid. The chain blocker needs a parent link `writeAdvancedChains`
 * does not pin while the app's writers give the pair of case types several
 * link names: here a second writer, a Households subcase linking each member
 * to its household by `household`, stands beside every shape. Each shape is
 * one way the link could be left unpinned, and the test holds the exact
 * findings each reads with, so a kind difference or a defect (each an
 * `unrecognized` finding) fails it. The plausible failure: a shape that
 * reaches a blocker no entry refuses.
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

const F = "forms-and-case-writes";
const NO_WORKER = `${F}/load-index-name-no-worker-runs-in-the-list-filter`;
const NOT_HELD = `${F}/load-index-name-a-worker-runs-that-nova-does-not-hold`;
const OTHER_LOAD = `${F}/loadupdateaction-case-index-tag-naming-a-load-other-than-the-one`;

type Json = Record<string, unknown>;

/** The object at `path` under `root`, read as the retained app holds it. */
function at(root: Json, ...path: (string | number)[]): Json {
	let value: unknown = root;
	for (const step of path) value = (value as Json)[step as string];
	return value as Json;
}

function list(root: Json, ...path: (string | number)[]): Json[] {
	return at(root, ...path) as unknown as Json[];
}

/** Member visits' loads: the household, then the member linked to it. */
function loads(app: Json): Json[] {
	return list(app, "modules", 1, "forms", 0, "actions", "load_update_cases");
}

/** A second writer of the household to member link, under `household`. */
const SECOND_LINK = {
	case_type: "member",
	name_update: {
		question_path: "/data/new_member",
		update_mode: "always",
		doc_type: "ConditionalCaseUpdate",
	},
	repeat_context: "",
	relationship: "child",
	condition: {
		type: "always",
		question: null,
		answer: null,
		operator: "=",
		doc_type: "FormActionCondition",
	},
	reference_id: "household",
	case_properties: {},
	close_condition: {
		type: "never",
		question: null,
		answer: null,
		operator: "=",
		doc_type: "FormActionCondition",
	},
	doc_type: "OpenSubCaseAction",
};

/** A change to the app as HQ stores it, and to its application resource
 *  where the change adds a form that resource lists. */
interface Change {
	readonly source: (app: Json) => void;
	readonly application?: (app: Json) => void;
}

async function codesOf(change: Change): Promise<string[]> {
	const input = laneInputOf(retainedBase("hq-advanced"));
	const edit = <T extends { body?: string }>(
		answer: T,
		apply: (app: Json) => void,
	): T => {
		if (answer.body === undefined) return answer;
		const app = JSON.parse(answer.body) as Json;
		apply(app);
		return { ...answer, body: JSON.stringify(app) };
	};
	const reading = await readForLane({
		...input,
		source: edit(input.source, (app) => {
			change.source(app);
			list(app, "modules", 0, "forms", 1, "actions", "subcases").push(
				SECOND_LINK,
			);
		}),
		application: edit(input.application, change.application ?? (() => {})),
	});
	if (reading.kind === "read") return [];
	if (reading.kind !== "account")
		throw new Error(`Expected a reading, the reading was ${reading.kind}.`);
	return reading.findings.map((finding) => finding.code);
}

function linkedBy(name: string): Change {
	return {
		source: (app) => {
			at(loads(app)[1] as Json, "case_index").reference_id = name;
		},
	};
}

/** A third member load, linked to the load `tag` names. */
function thirdLoad(tag: string): Change {
	return {
		source: (app) => {
			const third = structuredClone(loads(app)[1]) as Json;
			third.case_tag = "load_member2";
			third.case_properties = {};
			third.preload = {};
			at(third, "case_index").tag = tag;
			loads(app).push(third);
		},
	};
}

const SECOND_XMLNS = "http://openrosa.org/formdesigner/second-member-visit";

/** A second Member visits form, the first's copy under its own ids, whose
 *  member load is linked to its household by `name`: in the app as HQ
 *  stores it, its form source beside it, and in the application resource. */
function secondVisitForm(name: string): Change {
	const copy = (app: Json, uniqueId: string) => {
		const forms = list(app, "modules", 1, "forms");
		const first = forms[0] as Json;
		const second = structuredClone(first);
		second.unique_id = uniqueId;
		second.xmlns = SECOND_XMLNS;
		second.name = { en: "Second visit" };
		forms.push(second);
		return { first, second };
	};
	return {
		source: (app) => {
			const { first, second } = copy(app, "5ec0d0f0a0b0c0d0e0f0a0b0c0d0e0f0");
			const secondLoads = list(second, "actions", "load_update_cases");
			at(secondLoads[1] as Json, "case_index").reference_id = name;
			const attachments = at(app, "_attachments") as Record<string, string>;
			attachments[`${second.unique_id}.xml`] = (
				attachments[`${first.unique_id}.xml`] as string
			).replaceAll(first.xmlns as string, SECOND_XMLNS);
		},
		application: (app) => {
			copy(app, "5ec0d0f0a0b0c0d0e0f0a0b0c0d0e0f1");
		},
	};
}

/** Each shape and the findings its reading gives. */
const SHAPES: Record<string, readonly [Change, readonly string[]]> = {
	"the second link alone": [{ source: () => {} }, []],
	"the member load's name as the second link's": [linkedBy("household"), []],
	'the member load linked by "ʰparent"': [linkedBy("ʰparent"), [NOT_HELD]],
	"the member load linked by a decomposed accent": [
		linkedBy("métrique"),
		[NO_WORKER],
	],
	"the member load linked by a blank name": [linkedBy(""), [NO_WORKER]],
	'the member load linked by "*"': [linkedBy("*"), [NO_WORKER]],
	'the member load linked by "my/parent"': [linkedBy("my/parent"), [NO_WORKER]],
	'the member load linked by "@relationship"': [
		linkedBy("@relationship"),
		[NO_WORKER],
	],
	'the member load linked by "parent "': [linkedBy("parent "), [NOT_HELD]],
	'the member load linked by "parent[1]"': [linkedBy("parent[1]"), [NOT_HELD]],
	'the member load linked by "µparent"': [linkedBy("µparent"), [NOT_HELD]],
	"the member load with no link": [
		{
			source: (app) => {
				loads(app)[1] = {
					...loads(app)[1],
					case_index: {
						tag: "",
						reference_id: "parent",
						relationship: "child",
						relationship_question: "",
						doc_type: "CaseIndex",
					},
				};
			},
		},
		[],
	],
	"a third load linked to the first": [
		thirdLoad("load_household0"),
		[OTHER_LOAD],
	],
	"a third load linked to the second": [thirdLoad("load_member1"), []],
	"two forms of the menu naming the two links": [
		secondVisitForm("household"),
		[],
	],
	"several members chosen at once": [
		{
			source: (app) => {
				at(app, "modules", 1, "case_details", "short").multi_select = true;
			},
		},
		[],
	],
};

describe("an advanced menu beside a second writer of its link", () => {
	it.each(Object.keys(SHAPES))(
		"reads %s under its own entries, with no kind difference or defect",
		async (name) => {
			const [change, findings] = SHAPES[name] ?? [{ source: () => {} }, []];
			const codes = await codesOf(change);
			expect(codes).toEqual(findings);
		},
		180_000,
	);
});
