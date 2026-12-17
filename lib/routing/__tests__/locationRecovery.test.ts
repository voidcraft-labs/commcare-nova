import { describe, expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import { buildDoc, editDoc, f } from "@/lib/__tests__/docHelpers";
import { toPersistableDoc } from "@/lib/doc/fieldParent";
import { createBlueprintDocStore } from "@/lib/doc/store";
import { parsePathToLocation } from "../location";
import { advanceLocationRecovery } from "../locationRecovery";
import type { PreviousLocationTopology } from "../topologyRecovery";

function fixture() {
	const built = buildDoc({
		modules: [
			{ name: "Care", forms: [{ type: "survey", name: "Intake" }] },
			{
				name: "Visits",
				forms: [
					{
						type: "survey",
						name: "Visit",
						fields: [f({ kind: "text", id: "name" })],
					},
				],
			},
		],
	});
	const [parent, child] = built.moduleOrder;
	const form = built.formOrder[child][0];
	const field = built.fieldOrder[form][0];
	const doc = editDoc(built, (doc) => {
		doc.modules[child].parentModuleUuid = parent;
	});
	const store = createBlueprintDocStore();
	store.getState().load(doc);
	let previous: PreviousLocationTopology | undefined;
	return {
		store,
		parent,
		child,
		form,
		field,
		visit: (segments: string[]) => {
			const doc = store.getState().doc;
			const result = advanceLocationRecovery(
				previous,
				segments,
				parsePathToLocation(segments, doc),
				doc,
			);
			previous = result.topology;
			return result;
		},
	};
}

describe("location recovery", () => {
	it("keeps canonical URLs and canonicalizes old nested selection or stale references once", () => {
		const h = fixture();
		expect(h.visit([h.field]).replacement).toBeUndefined();
		expect(h.visit([h.form, h.field]).replacement).toEqual({
			kind: "form",
			moduleUuid: h.child,
			formUuid: h.form,
			selectedUuid: h.field,
		});
		expect(h.visit([h.form, "missing-field"]).replacement).toEqual({
			kind: "form",
			moduleUuid: h.child,
			formUuid: h.form,
		});
		expect(h.visit([h.form]).replacement).toBeUndefined();
		expect(h.visit(["missing-entity"]).replacement).toEqual({ kind: "home" });
		expect(h.visit([]).replacement).toBeUndefined();
	});
	it.each(["cases", "search-config", "detail-config"])(
		"leaves retired %s bookmarks unresolved",
		(token) => {
			const h = fixture();
			const prior = h.visit([h.child]).topology;
			const result = h.visit([h.child, token]);
			expect(result).toEqual({ topology: prior });
		},
	);
	it("recovers an unchanged URL through real remote child and parent deletion", () => {
		const h = fixture();
		expect(h.visit([h.form]).replacement).toBeUndefined();
		h.store.getState().applyMany([{ kind: "removeModule", uuid: h.child }]);
		expect(h.visit([h.form]).replacement).toEqual({
			kind: "module",
			moduleUuid: h.parent,
		});
		expect(h.visit([h.parent]).replacement).toBeUndefined();
		h.store.getState().applyMany([{ kind: "removeModule", uuid: h.parent }]);
		expect(h.visit([h.parent]).replacement).toEqual({ kind: "home" });
		expect(h.visit([]).replacement).toBeUndefined();
	});
	it("does not carry former ancestry into an intentional navigation", () => {
		const h = fixture();
		h.visit([h.form]);
		h.store.getState().applyMany([{ kind: "removeModule", uuid: h.child }]);
		expect(h.visit(["missing-bookmark"]).replacement).toEqual({ kind: "home" });
	});
	it("keeps the chosen listing route and recovers its parent if that route is removed", () => {
		const h = fixture();
		const doc = toPersistableDoc(h.store.getState().doc);
		const listing = testUuid("listed visit route");
		h.store.getState().load({
			...doc,
			moduleOrder: [...doc.moduleOrder, listing],
			formOrder: { ...doc.formOrder, [listing]: [] },
			modules: {
				...doc.modules,
				[listing]: {
					uuid: listing,
					id: "listed_visits",
					name: "Listed visits",
					parentModuleUuid: h.parent,
					formsFromMenu: { menuUuid: h.child },
				},
			},
		});
		const path = [listing, "forms", h.form];
		expect(h.visit(path)).toMatchObject({
			topology: {
				location: { kind: "form", moduleUuid: listing, formUuid: h.form },
			},
		});
		expect(h.visit(path).replacement).toBeUndefined();
		h.store.getState().applyMany([{ kind: "removeModule", uuid: listing }]);
		expect(h.visit(path).replacement).toEqual({
			kind: "module",
			moduleUuid: h.parent,
		});
	});
});
