import type { Uuid } from "@/lib/domain/uuid";
import type { JavaRosaFunction } from "../functionCapabilities";
import type { InstanceDecl } from "./instances";

export type WireFunction =
	| JavaRosaFunction
	| "jr:itext"
	| "jr:choice-name"
	| "here";
export type WireComparison = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type WireArithmetic = "+" | "-" | "*" | "div" | "mod";

/** Resolved wire identities only. No raw expression or arbitrary variable arm. */
export type WireExpr =
	| { readonly k: "str"; readonly value: string }
	| { readonly k: "num"; readonly value: number }
	| {
			readonly k: "cmp";
			readonly op: WireComparison;
			readonly left: WireExpr;
			readonly right: WireExpr;
	  }
	| {
			readonly k: "arith";
			readonly op: WireArithmetic;
			/** Legacy companion lookups may receive the saved addition text verbatim. */
			readonly compact?: true;
			readonly left: WireExpr;
			readonly right: WireExpr;
	  }
	| {
			readonly k: "and" | "or";
			readonly items: readonly [WireExpr, WireExpr, ...WireExpr[]];
	  }
	| { readonly k: "neg"; readonly value: WireExpr }
	/** Its operand in parentheses whatever its precedence: HQ's
	 * `XPath.paren(force=True)`, which a menu's conjoined condition spells. */
	| { readonly k: "paren"; readonly expr: WireExpr }
	| {
			readonly k: "call";
			readonly fn: WireFunction;
			readonly args: readonly WireExpr[];
			/** An authored Java pattern, even when its text happens to match
			 * a constant in Nova's generated XPath. Never printed. */
			readonly authoredPattern?: true;
	  }
	| WirePath
	| {
			readonly k: "expansion";
			readonly of: "case" | "worker" | "search";
			readonly expr: WireExpr;
	  }
	| { readonly k: "case-id-var" | "next-input-var" | "calculated-property-var" }
	| { readonly k: "enum-label-var" | "hq-enum-var"; readonly index: number }
	| { readonly k: "image-alt-var"; readonly value: string }
	| {
			readonly k: "case-text-variable";
			readonly textUuid: Uuid;
			readonly variant?: number;
	  }
	| { readonly k: "detail-language-var" }
	| { readonly k: "image-mapping-variable"; readonly key: string }
	| { readonly k: "endpoint-argument-var"; readonly name: string };

export interface WirePath {
	readonly k: "path";
	readonly root: WireRoot;
	readonly steps: readonly WireStep[];
	/** Core's refusal of this read over an instance with no rows is the
	 * behavior wanted, so it is never guarded (`emptyRows.ts`): a case
	 * owner moved to a place, where a worker assigned nowhere must stop the
	 * form at the read rather than write a blank owner. */
	readonly refusesEmpty?: true;
}

export type WireRoot =
	| {
			readonly k: "form";
			readonly name?: string;
			readonly spelling: "hashtag" | "absolute" | "wildcard";
			readonly predicates?: readonly WireExpr[];
	  }
	| { readonly k: "context" | "current" | "hq-case" | "hq-worker" }
	| { readonly k: "instance"; readonly decl: InstanceDecl }
	/** The chosen cases a multi-select list's auto-launch condition reads,
	 * `instance('next_input')`. Core builds it into the condition's own
	 * evaluation context (`MultiSelectEntityScreen::getAutoLaunchEvaluationContext`),
	 * so no suite element declares it and it adds no declaration. */
	| { readonly k: "next-input" };

export interface WireStep {
	readonly axis: "child" | "attribute" | "self" | "parent" | "wildcard";
	readonly name?: string;
	readonly predicates: readonly WireExpr[];
}

export type WireMode = { readonly formRootName?: string } & (
	| { readonly target: "xform"; readonly constraint: boolean }
	| { readonly target: "vellum"; readonly constraint: boolean }
	| { readonly target: "suite" }
	| { readonly target: "preview" }
	| {
			readonly target: "hq-json";
			readonly interpolation:
				| "none"
				| "case"
				| "no-case"
				| "no-dots"
				| "enum-key";
	  }
);

export type NonShadowWireMode = Exclude<
	WireMode,
	{ readonly target: "vellum" }
>;

export interface SerializedWire {
	readonly text: string;
	readonly instances: ReadonlySet<InstanceDecl>;
	readonly usesDetailLanguage?: true;
	readonly usesAuthoredPattern?: true;
}
