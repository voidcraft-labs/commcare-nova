// lib/preview/afterSubmitStack.ts
//
// The stack of after-submit frames a running session holds, as CommCare
// Core's session holds it. A submission pushes every frame whose condition
// holds, in emitted order, and the frame pushed last runs first
// (`session/CommCareSession.java::finishExecuteAndPop` →
// `finishAndPop`). When frames remain beneath the one that pops, the popped
// frame's steps become a snapshot (`SessionFrame.java::captureSnapshot`),
// and at the next completion every remaining frame is dropped when the
// worker's path no longer begins with it (`CommCareSession.java::cleanStack`
// over `SessionFrame.java::isSnapshotIncompatible`). Formplayer rebuilds its
// session from the frame on top and keeps nothing beneath it
// (`services/MenuSessionFactory.java::rebuildSessionFromFrame` →
// `session/MenuSession.java::resetSession`), which is the `"top"` mode.
//
// Pure: no React, no store. Preview's form screen and App Tests both read it,
// each with its own route type.

import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { moduleParent } from "@/lib/domain/moduleHierarchy";
import type { PreviewPlatformRules } from "./platform";

/** One step of a session path, as Core's frame steps name them. */
export type AfterSubmitPathStep =
	| { readonly kind: "menu"; readonly moduleUuid: Uuid }
	| ({ readonly kind: "case" } & AfterSubmitPathCases)
	| {
			readonly kind: "form";
			readonly moduleUuid: Uuid;
			readonly formUuid: Uuid;
			/** A linked registration or child allocation has already taken its ID. */
			readonly entryKey?: string;
	  };

/** A pushed frame: where it goes, computed when it is pushed (Core fixes a
 *  frame's datums then, `StackFrameStep.defineStep`), and the steps it
 *  installs, which become the snapshot when it is popped with frames left. */
export interface PendingAfterSubmitFrame<Route> {
	readonly route: Route;
	readonly landing: readonly AfterSubmitPathStep[];
}

export interface AfterSubmitStackState<Route> {
	/** In push order: the last is on top. */
	readonly pending: readonly PendingAfterSubmitFrame<Route>[];
	/** The landing of the frame popped last while frames remained. */
	readonly snapshot: readonly AfterSubmitPathStep[] | undefined;
}

export const EMPTY_AFTER_SUBMIT_STACK: AfterSubmitStackState<never> =
	Object.freeze({ pending: Object.freeze([]), snapshot: undefined });

function matchesSnapshotStep(
	a: AfterSubmitPathStep,
	b: AfterSubmitPathStep,
): boolean {
	switch (a.kind) {
		case "menu":
			return b.kind === "menu" && a.moduleUuid === b.moduleUuid;
		case "form":
			return (
				b.kind === "form" &&
				a.moduleUuid === b.moduleUuid &&
				a.formUuid === b.formUuid &&
				(a.entryKey === undefined || a.entryKey === b.entryKey)
			);
		case "case":
			return (
				b.kind === "case" &&
				a.moduleUuid === b.moduleUuid &&
				// A menu prefix can supply different forms' own choices.
				(a.selectionUuid === undefined ||
					a.selectionUuid === b.selectionUuid) &&
				a.caseIds.length === b.caseIds.length &&
				a.caseIds.every((caseId, index) => caseId === b.caseIds[index])
			);
	}
}

/** Whether `path` begins with `snapshot`, step by step (`caseIds` compared
 *  as ordered lists); an empty snapshot is always compatible
 *  (`SessionFrame.isSnapshotIncompatible`). */
export function pathBeginsWith(
	path: readonly AfterSubmitPathStep[],
	snapshot: readonly AfterSubmitPathStep[],
): boolean {
	if (snapshot.length > path.length) return false;
	return snapshot.every((step, index) => {
		const at = path[index];
		return at !== undefined && matchesSnapshotStep(step, at);
	});
}

/** One completion: drop the pending frames when `submittedPath` does not
 *  begin with the snapshot (Core's `cleanStack`), push this submission's
 *  frames in push order, pop the top. `next` is undefined when nothing is
 *  left, which is the app home (`postSubmitAppHome`). Under `"top"` nothing
 *  stays pending. */
export function completeAfterSubmit<Route>(
	state: AfterSubmitStackState<Route>,
	submittedPath: readonly AfterSubmitPathStep[],
	pushed: readonly PendingAfterSubmitFrame<Route>[],
	mode: PreviewPlatformRules["afterSubmitFrames"],
): {
	readonly next: Route | undefined;
	readonly state: AfterSubmitStackState<Route>;
} {
	const kept =
		state.snapshot !== undefined &&
		!pathBeginsWith(submittedPath, state.snapshot)
			? []
			: state.pending;
	const stack = [...kept, ...pushed];
	const top = stack.pop();
	if (top === undefined)
		return { next: undefined, state: EMPTY_AFTER_SUBMIT_STACK };
	if (mode === "top" || stack.length === 0)
		return { next: top.route, state: EMPTY_AFTER_SUBMIT_STACK };
	return { next: top.route, state: { pending: stack, snapshot: top.landing } };
}

/** One selection step. A collection holds several ordered ids in one step.
 * A form can also have several independent steps on the same list. */
export interface AfterSubmitPathCases {
	readonly moduleUuid: Uuid;
	readonly selectionUuid?: Uuid;
	readonly caseIds: readonly string[];
}

/**
 * A frame's landing and the submitted entry must agree on every menu and
 * selection before the form. Keep a shared parent choice at its menu, then
 * follow the entry order even where a later choice uses an earlier list.
 */
export function afterSubmitPath(
	doc: Pick<BlueprintDoc, "modules" | "moduleOrder">,
	target: {
		readonly moduleUuid: Uuid;
		readonly formUuid?: Uuid;
		readonly entryKey?: string;
	},
	cases: readonly AfterSubmitPathCases[],
): AfterSubmitPathStep[] {
	const chain: Uuid[] = [];
	for (
		let moduleUuid: Uuid | null | undefined = target.moduleUuid;
		moduleUuid && !chain.includes(moduleUuid);
		moduleUuid = moduleParent(doc, moduleUuid)
	)
		chain.unshift(moduleUuid);
	const held = cases.filter((entry) => entry.caseIds.length > 0);
	// A plain menu selection map has no entry order of its own. Read it from
	// root to leaf, followed by any selections outside the structural chain.
	if (!held.some((entry) => entry.selectionUuid)) {
		const order = new Map(chain.map((uuid, index) => [uuid, index]));
		held.sort(
			(a, b) =>
				(order.get(a.moduleUuid) ?? chain.length) -
				(order.get(b.moduleUuid) ?? chain.length),
		);
	}
	const steps: AfterSubmitPathStep[] = [];
	let next = 0;
	for (const moduleUuid of chain) {
		steps.push({ kind: "menu", moduleUuid });
		if (held[next]?.moduleUuid === moduleUuid) {
			steps.push({ kind: "case", ...held[next] });
			next++;
		}
	}
	for (const entry of held.slice(next)) steps.push({ kind: "case", ...entry });
	if (target.formUuid !== undefined)
		steps.push({
			kind: "form",
			moduleUuid: target.moduleUuid,
			formUuid: target.formUuid,
			...(target.entryKey !== undefined && { entryKey: target.entryKey }),
		});
	return steps;
}
