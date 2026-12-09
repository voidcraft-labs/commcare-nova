/**
 * A Save to Case create whose owner row has a condition, beside the text
 * guard HQ's form builder saves, read from CommCare HQ's own bytes: the
 * retained `hq-questions` base with the create `proof/matrix/variants/questions.py`
 * puts in its first form (`_with_save_to_case`), changed as the rows
 * `hq-questions/save-to-case-conditional-owner-aliased-create` and
 * `hq-questions/save-to-case-owner-condition` change it.
 *
 * Contract: where the guard still requires the owner (`string-length(owner) > 0`
 * among its conjuncts) and the owner's condition can be false, the guard's case
 * ID is blank whenever the owner is left out, and Core refuses that submission
 * (`CaseXmlParserUtil.validateMandatoryProperty`, the walk
 * `proof/editors/test_remaining_save_to_case.py::test_existing_case_with_conditional_create_owner_and_saved_owner_guard`).
 * The reading refuses the block under that entry, and the owner's condition,
 * the value that makes the class, is recorded under it, not under the entry
 * that holds an owner condition. That holds whether the case ID is fresh or
 * can reuse a case, and whatever the requiring block is named or holds: Core
 * refuses a blank case ID on any block. Where the guard skips the owner's
 * check when the condition is false (Nova's own print), the block comes in
 * with the condition. Where every condition that leaves the requiring block
 * out stands above the owner and the owner's own condition is among them, the
 * block is never sent without the owner, and nothing is refused at runtime:
 * the owner's condition is not that class.
 *
 * Plausible failure: the owner condition claimed as held by the expression
 * stage before the block is refused at settle, so the claim log and the
 * finding disagree about one value (what the proof lane's parity found).
 */
import { describe, expect, it } from "vitest";
import { laneInputOf, retainedBase } from "@/__tests__/helpers/retainedHqApps";
import { readForLane } from "@/proof/reader/laneReading";

const READING_MS = 180_000;
const Q = "questions";
const REFUSED = `${Q}/savetocase-owner-condition-on-an-aliased-create`;
const HELD = `${Q}/savetocase-owner-id-condition`;

const OPS = "/data/nova_operations";
const MAKE = `${OPS}/make_household/case`;
const GUARD = `${OPS}/nova_guard_make_household_text/case`;
const CASE_XMLNS = 'xmlns="http://commcarehq.org/case/transaction/v2"';
const TRIM = "&apos;^[\\x00-\\x20]+|[\\x00-\\x20]+$&apos;, &apos;&apos;";
const NAME = "current()/../../../make_household/case/create/case_name";
const OWNER = "current()/../../../make_household/case/create/owner_id";
const OWNER_BIND = `<bind nodeset="${MAKE}/create/owner_id" calculate="replace(/data/meta/userID, ${TRIM})"/>`;
const ID_SETVALUE = `<setvalue event="xforms-ready" ref="${MAKE}/@case_id" value="uuid()"/>`;
const REQUIRED_OWNER = `string-length(${NAME}) &gt; 0 and string-length(${NAME}) &lt;= 255 and string-length(${OWNER}) &gt; 0 and string-length(${OWNER}) &lt;= 255`;
const DATA = `<nova_operations><make_household vellum:role="SaveToCase" vellum:case_type="household"><case case_id="" date_modified="" user_id="" ${CASE_XMLNS}><create><case_type/><case_name/><owner_id/></create><update><head/></update></case></make_household><nova_guard_make_household_text vellum:role="SaveToCase" vellum:case_type="household"><case case_id="" date_modified="" user_id="" ${CASE_XMLNS}><update><case_type/></update></case></nova_guard_make_household_text></nova_operations>`;
const BINDS = [
	`<bind nodeset="${MAKE}/create/case_type" calculate="&apos;household&apos;"/>`,
	`<bind nodeset="${MAKE}/create/case_name" calculate="replace(/data/full_name, ${TRIM})"/>`,
	OWNER_BIND,
	`<bind nodeset="${MAKE}/update/head" calculate="/data/full_name"/>`,
	`<bind type="xsd:dateTime" nodeset="${MAKE}/@date_modified" calculate="/data/meta/timeEnd"/>`,
	`<bind nodeset="${MAKE}/@user_id" calculate="/data/meta/userID"/>`,
	`<bind nodeset="${GUARD}/update/case_type" calculate="&apos;household&apos;"/>`,
	`<bind type="xsd:dateTime" nodeset="${GUARD}/@date_modified" calculate="/data/meta/timeEnd"/>`,
	`<bind nodeset="${GUARD}/@user_id" calculate="/data/meta/userID"/>`,
	`<bind nodeset="${GUARD}/@case_id" calculate="if(${REQUIRED_OWNER}, current()/../../../make_household/case/@case_id, &apos;&apos;)"/>`,
].join("");
const FIRST_SETVALUE = '<setvalue event="xforms-ready" ref="/data/rounds/@ids"';

/** `text` with each `[old, new]` replaced, each `old` held to occur once. */
function replaced(text: string, pairs: readonly (readonly [string, string])[]) {
	let out = text;
	for (const [old, next] of pairs) {
		expect(out.split(old).length - 1, old).toBe(1);
		// A function, so the `$&` in the trim pattern is no replacement pattern.
		out = out.replace(old, () => next);
	}
	return out;
}

/** The first form of `hq-questions` with the variant's create put in, `pairs`
 *  then made, and the guard's name changed to `guardName`. */
function variant(
	pairs: readonly (readonly [string, string])[],
	guardName = "nova_guard_make_household_text",
) {
	const base = retainedBase("hq-questions");
	const body = JSON.parse(base.source.body as string);
	const formId = body.modules[0].forms[0].unique_id as string;
	const key = `${formId}.xml`;
	body._attachments[key] = replaced(body._attachments[key], [
		["<intro />", `${DATA}\n\t\t\t\t\t<intro />`],
		[FIRST_SETVALUE, `${BINDS}${ID_SETVALUE}\n\t\t\t${FIRST_SETVALUE}`],
		["<h:body>", `<h:body>\n\t\t<group ref="${OPS}"/>`],
		...pairs,
	])
		.split("nova_guard_make_household_text")
		.join(guardName);
	return laneInputOf({
		...base,
		source: { ...base.source, body: JSON.stringify(body) },
	});
}

const conditionalOwner = [
	OWNER_BIND,
	`${OWNER_BIND.slice(0, -"/>".length)} relevant="/data/age &gt; 5"/>`,
] as const;
const reusedId = [
	ID_SETVALUE,
	ID_SETVALUE.replace("uuid()", "&apos;household-01&apos;"),
] as const;
const skippedOwnerCheck = [
	REQUIRED_OWNER,
	`(not(/data/age &gt; 5) or string-length(${OWNER}) &gt; 0 and string-length(${OWNER}) &lt;= 255) and string-length(${NAME}) &gt; 0 and string-length(${NAME}) &lt;= 255`,
] as const;

const guardUpdatesMore = [
	"<update><case_type/></update>",
	"<update><case_type/><checked/></update>",
] as const;
/** A `relevant` on the group that holds both blocks, written before the guard's binds. */
const groupCondition = (condition: string) =>
	[
		`<bind nodeset="${GUARD}/@user_id"`,
		`<bind nodeset="${OPS}" relevant="${condition}"/><bind nodeset="${GUARD}/@user_id"`,
	] as const;

interface Record {
	readonly artifact: string;
	readonly where: string;
	readonly key: string | null;
	readonly entry: string;
}

/** The entries the claim log records the owner row's `relevant` under. */
function ownerConditionEntries(claims: string): string[] {
	return [
		...new Set(
			claims
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line) as Record)
				.filter(
					(record) =>
						record.artifact === "form:0.0" &&
						record.key === "xform:model/bind@relevant" &&
						record.where.endsWith("/@relevant") &&
						(record.entry === REFUSED || record.entry === HELD),
				)
				.map((record) => record.entry),
		),
	];
}

describe("a Save to Case create with a conditional owner beside the saved owner guard", () => {
	it.each([
		["a case ID that can reuse a case", [conditionalOwner, reusedId]],
		["a fresh case ID", [conditionalOwner]],
	] as const)(
		"is refused at the owner's condition with %s",
		async (_, pairs) => {
			const reading = await readForLane(variant(pairs));
			expect(reading.kind).toBe("account");
			if (reading.kind !== "account") return;
			expect(reading.findings.map((finding) => finding.code)).toEqual([
				REFUSED,
			]);
			expect(ownerConditionEntries(reading.claims)).toEqual([REFUSED]);
		},
		READING_MS,
	);

	it.each([
		[
			"renamed in the form builder",
			[conditionalOwner, reusedId],
			"check_household",
		],
		[
			"with a second update row",
			[conditionalOwner, reusedId, guardUpdatesMore],
			undefined,
		],
		[
			"in a group sent on a wider condition than the owner's",
			[conditionalOwner, reusedId, groupCondition("/data/age &gt; 1")],
			undefined,
		],
	] as const)(
		"is refused at the owner's condition beside a requiring block %s",
		async (_, pairs, guardName) => {
			const reading = await readForLane(variant(pairs, guardName));
			expect(reading.kind).toBe("account");
			if (reading.kind !== "account") return;
			expect(reading.findings.map((finding) => finding.code)).toContain(
				REFUSED,
			);
			expect(ownerConditionEntries(reading.claims)).toEqual([REFUSED]);
		},
		READING_MS,
	);

	it(
		"is no runtime refusal where the requiring block is sent only on the owner's own condition",
		async () => {
			const reading = await readForLane(
				variant([
					conditionalOwner,
					reusedId,
					groupCondition("/data/age &gt; 5"),
				]),
			);
			// Nova prints no guard that requires an owner its condition can leave
			// out, so the block is one outside Nova's shape, its owner condition
			// the one Nova holds.
			expect(reading.kind).toBe("account");
			if (reading.kind !== "account") return;
			expect(reading.findings.map((finding) => finding.code)).toEqual([
				`${Q}/savetocase-block-outside-nova-s-own-block-shape`,
			]);
			expect(ownerConditionEntries(reading.claims)).toEqual([HELD]);
		},
		READING_MS,
	);

	it(
		"comes in with its condition where the guard skips the owner's check when the condition is false",
		async () => {
			const reading = await readForLane(
				variant([conditionalOwner, reusedId, skippedOwnerCheck]),
			);
			expect(reading.kind).toBe("read");
			if (reading.kind !== "read") return;
			expect(ownerConditionEntries(reading.claims)).toEqual([HELD]);
			const [operation] = Object.values(reading.doc.forms).flatMap(
				(form) => form.caseOperations ?? [],
			);
			expect(operation).toMatchObject({
				action: "create",
				ownerCondition: { kind: "gt" },
			});
		},
		READING_MS,
	);
});
