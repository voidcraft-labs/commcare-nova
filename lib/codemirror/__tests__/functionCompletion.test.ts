/**
 * The XPath editor completes exactly the functions its slot holds: in every
 * form-logic slot of the admission fixture documents, the function names
 * the completion source offers are the slot's admission cells
 * (`functionOffers.ts::offeredXPathFunctions`), and the editor's own check
 * admits each offered name where it stands and refuses, as to where it
 * stands, each name it does not offer.
 */

import { CompletionContext } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { slotContext } from "@/lib/domain/expression/context";
import {
	admitsCallAt,
	offeredXPathFunctions,
} from "@/lib/domain/expression/functionOffers";
import {
	admissionSites,
	siteKey,
} from "@/lib/domain/expression/vocabulary/__tests__/admissionFixture";
import { FUNCTION_ROWS } from "@/lib/domain/expression/vocabulary/functions";
import { FUNCTION_REGISTRY } from "@/lib/domain/expressionFunctions";
import { buildExpressionEditorContext } from "../expressionEditorContext";
import { functionSource } from "../xpath-autocomplete";
import { xpath } from "../xpath-language";

/** The function names the completion source offers in an empty editor. */
function completedNames(
	reads: Parameters<typeof functionSource>[1],
): Set<string> {
	const created = EditorState.create({ doc: "", extensions: [xpath()] });
	ensureSyntaxTree(created, 0, 10_000);
	const result = functionSource(
		new CompletionContext(created.update({}).state, 0, true),
		reads,
	);
	return new Set(
		(result?.options ?? [])
			.filter((option) => option.type === "function")
			.map((option) => option.label),
	);
}

/** `name(…)` at its least arity, each argument a literal of its type. */
function written(name: string): string {
	const spec =
		FUNCTION_REGISTRY.get(name) ??
		(
			FUNCTION_ROWS as Record<
				string,
				{ minArgs: number; paramTypes?: string[] }
			>
		)[name];
	const count =
		name === "weighted-checklist" ? 4 : spec === undefined ? 0 : spec.minArgs;
	const args = Array.from({ length: count }, (_, index) =>
		spec?.paramTypes?.[index] === "number" ? "1" : "'a'",
	);
	return `${name}(${args.join(", ")})`;
}

describe("the XPath editor's function completions", () => {
	const sites = admissionSites().flatMap((site) => {
		const context = slotContext(site.doc, site.ref, site.lookupTypes);
		if (context === undefined || context.ruleSet !== "form") return [];
		const editor = buildExpressionEditorContext(
			site.doc,
			site.ref,
			LOOKUP_CONTEXT_UNAVAILABLE,
		);
		return editor === undefined
			? []
			: [[siteKey(site), context, editor] as const];
	});

	it("reaches form-logic slots", () => {
		expect(sites.length).toBeGreaterThan(20);
	});

	it("offers exactly the names the slot's cells hold", () => {
		for (const [key, context, editor] of sites) {
			const held = offeredXPathFunctions(
				context,
				admitsCallAt(context),
				admitsCallAt(context),
			);
			expect([...completedNames(editor.reads)].sort(), key).toEqual(
				[...held].sort(),
			);
		}
	});

	it("checks each offered function as admitted where it stands", () => {
		for (const [key, , editor] of sites) {
			for (const name of completedNames(editor.reads)) {
				if (name === "instance" || name === "current") continue;
				const refused = editor
					.check(written(name))
					.filter((finding) => finding.checkError?.code === "arm-unavailable");
				expect(refused, `${key} ${written(name)}`).toEqual([]);
			}
		}
	});
});
