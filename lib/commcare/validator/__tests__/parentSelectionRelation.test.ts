/**
 * The relation an advanced menu's parent selection gives the checker is the
 * index its forms' loads follow on the device.
 *
 * "Member visits" chooses a member under "Households" and holds no link. Its
 * form carries a new visit into "Review visit", so the menu is emitted
 * advanced, and its loads follow `home`, the one index the app writes from a
 * member to a household (`advancedEntryDatums.ts::advancedLoadChain`). A read
 * through `parent` from a member reaches nothing on the device, so the
 * checker refuses it; once the link is gone the menu is basic and keeps the
 * `parent` it always named.
 */

import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { applyMutations } from "@/lib/doc/mutations";
import { buildReferenceIndex } from "@/lib/doc/referenceIndex";
import type { Mutation } from "@/lib/doc/types";
import { advancedLoadChain } from "@/lib/domain/advancedEntryDatums";
import { appCaseRelationCatalog } from "@/lib/domain/appCaseRelations";
import type { BlueprintDoc } from "@/lib/domain/blueprint";
import { eq, literal, prop, term } from "@/lib/domain/expression";
import type { Expression } from "@/lib/domain/expression/types";
import {
	ancestorIndexNamesApp,
	ancestorIndexNamesUuid as uuid,
} from "@/proof/targeted/documents/ancestorIndexNames";
import { runValidation } from "../runner";

function apply(doc: BlueprintDoc, mutations: Mutation[]): BlueprintDoc {
	return produce(doc, (draft) => {
		applyMutations(draft, mutations);
	});
}

/** The app without "Members", whose basic parent selection names `parent`,
 *  without the member type's declared parent and the form reads of the
 *  household that need it, and with "Member visits" listing only members
 *  whose household, reached through `identifier`, has a remark. Only the
 *  menu's selection and the form that adds a member relate the two types. */
function memberVisitsReading(identifier: string): BlueprintDoc {
	const app = apply(ancestorIndexNamesApp(), [
		{ kind: "removeModule", uuid: uuid("members") },
		...["household-remark", "remark-seen", "no-remark"].map(
			(read): Mutation => ({
				kind: "removeField",
				uuid: uuid(`visit-member-${read}`),
			}),
		),
	]);
	const filter = eq(
		term(
			prop("member", "remark", {
				kind: "ancestor",
				via: [{ identifier }],
			}),
		),
		term(literal("x")),
	) as Expression;
	return apply(
		produce(app, (draft) => {
			const config = draft.modules[uuid("member-visits")]?.caseListConfig;
			if (config) config.filter = filter;
			const member = draft.caseTypes?.find((type) => type.name === "member");
			if (member) delete member.parent_type;
			// Edited outside a mutation: the next apply indexes it afresh.
			delete draft.refIndex;
		}),
		[],
	);
}

function memberIndexes(doc: BlueprintDoc): string[] {
	return appCaseRelationCatalog(doc)
		.edges("member")
		.map((edge) => edge.identifier);
}

describe("an advanced menu's parent selection", () => {
	it("gives the checker the index its loads follow", () => {
		const doc = memberVisitsReading("home");
		const loads = advancedLoadChain(doc, uuid("visit-member"));
		expect(loads.at(-1)?.identifier).toBe("home");
		expect(memberIndexes(doc)).toEqual(["home"]);
		expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	});

	it("refuses a read through an index no member case holds", () => {
		const codes = runValidation(
			memberVisitsReading("parent"),
			LOOKUP_CONTEXT_UNAVAILABLE,
		).map((finding) => finding.code);
		expect(codes).toContain("CASE_LIST_FILTER_TYPE_ERROR");
	});

	it("names the menu's own index again once the menu is basic, and the index follows", () => {
		const doc = memberVisitsReading("parent");
		const basic = apply(doc, [
			{
				kind: "removeFormLink",
				formUuid: uuid("visit-member"),
				uuid: uuid("open-review"),
			},
		]);
		expect(memberIndexes(basic)).toEqual(["home", "parent"]);
		expect(runValidation(basic, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
		expect(basic.refIndex).toEqual(buildReferenceIndex(basic));

		const link = doc.forms[uuid("visit-member")]?.formLinks?.[0];
		if (link === undefined) throw new Error("the form's link is missing");
		const advanced = apply(basic, [
			{ kind: "addFormLink", formUuid: uuid("visit-member"), link },
		]);
		expect(memberIndexes(advanced)).toEqual(["home"]);
		expect(advanced.refIndex).toEqual(buildReferenceIndex(advanced));
	});
});
