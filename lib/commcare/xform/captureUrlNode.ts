// lib/commcare/xform/captureUrlNode.ts
//
// The node a capture field's case property actually reads, and the
// expression that fills it.
//
// One home for the callers that must not disagree: the XForm builder
// emits the node and its bind where a basic action names it, and
// `casePlacementPlan.ts` names the same node as that action's question
// path. If they drifted, the case property would point at a node that does
// not exist and the write would silently vanish. A Save to Case row has no
// sibling: its calculate is the same address, built over the capture where
// the row reads it (`xform/caseOps.ts`).
//
// The indirection is not a stylistic choice. CommCare HQ decides
// `<attachment>` versus `<update>` by looking at the question path alone:
// `corehq/apps/app_manager/xform.py::XFormCaseBlock.is_attachment` collects
// every `<upload ref>` in the body and `::add_case_updates` routes the update
// into an attachment block if the path is one of them, without consulting
// the `MM_CASE_PROPERTIES` toggle, which case processing then requires
// (`corehq/form_processor/backends/sql/update_strategy.py::SqlCaseUpdateStrategy._apply_attachments_action`).
// Pointing a capture's write at the capture question would therefore emit
// an attachment block on a domain that silently drops it, and no property
// at all.

import type { Uuid } from "@/lib/domain";
import { w } from "../xpath/wire/builders";
import type { WireExpr } from "../xpath/wire/tree";
import { FormPath } from "./formPath";
import type { GeneratedNodePlan } from "./generatedNodes";

/** Preview’s attribute on the exact capture occurrence the worker attached. */
export const PREVIEW_CAPTURE_NAME_ATTRIBUTE = "nova-preview-capture-name";

/**
 * The two halves of an attachment URL that the deployment target supplies.
 *
 * Declared here rather than in `lib/deployment` because `lib/commcare`
 * imports nothing of the deployment layer: the deployment layer may read the
 * wire package, never the other way round. What travels across is an origin and
 * a project space, already resolved — the emitter never learns what a
 * deployment is.
 */
export interface AttachmentUrlTarget {
	readonly origin: string;
	readonly domain: string;
}

export type CaptureUrlTarget =
	| AttachmentUrlTarget
	| { readonly previewAttachmentPrefix: string };

/**
 * The form instance's own submission id.
 *
 * `meta/instanceID` is seeded client-side at form open — HQ emits
 * `<setvalue event="xforms-ready" ref="meta/instanceID" value="uuid()"/>`
 * in `app_manager/xform.py::XForm.add_case_and_meta` — and the receiver
 * takes that exact value as the stored form's id
 * (`form_processor/utils/xform.py::extract_meta_instance_id`). So a
 * calculate reading it during the session names the submission the
 * attachment will actually hang off.
 *
 * The node is absent from Nova's emitted source on the HQ-upload path,
 * because HQ regenerates the whole meta block at build time and a
 * `<meta>` child of `<data>` in the uploaded source makes the app
 * unopenable in HQ's form builder. Referencing it from an expression body
 * is still safe, and is what the existing
 * `@date_modified` bind in `caseOps.ts` already relies on: JavaRosa
 * resolves calculates by dependency graph after the document is whole, not
 * in document order.
 */

/** The path segment of HQ's machine-readable attachment endpoint. */
export const FORM_ATTACHMENT_API_PATH = "/api/form_attachment/v1/";

/**
 * The node carrying a capture's case-bound URL.
 *
 * A sibling of the capture question rather than a node hoisted to the form
 * root, so a capture inside a repeat produces one URL per iteration and
 * lands in the same child-create bucket as the capture itself. Its name is
 * the form's plan of generated nodes' (`generatedNodes.ts::url`), which steps
 * around every authored sibling.
 */
export function captureUrlNodePath(
	plan: GeneratedNodePlan,
	captureUuid: Uuid,
	capturePath: FormPath,
): FormPath {
	const segments = capturePath.segments();
	const last = segments[segments.length - 1];
	if (last === undefined || last.kind !== "element") {
		throw new Error(
			`A capture field's path must end in an element step, but ${capturePath.toXPath()} does not. ` +
				`The URL node is emitted as that element's sibling, so there is nowhere to put it.`,
		);
	}
	return capturePath.parent().child(plan.url(captureUuid));
}

/**
 * The address of a capture's submitted file: the calculate of the node, and
 * of a Save to Case row that saves the link. `capture` is the capture's
 * path, or its read where the row stands (a `current()` path in a repeat).
 *
 * Blank in, blank out. The guard is load-bearing on the HQ path: HQ
 * generates `relevant="count(<question path>) > 0"` for every case update
 * from the node it was given. The sibling follows the capture's relevance;
 * while active, without the value guard a form submitted with no attachment
 * would write an address ending in a bare slash. With it, clearing an attachment writes `""` — a real
 * blank that keeps the property honest about what the case now holds.
 */
export function captureUrlCalculate(
	capturePath: FormPath | WireExpr,
	target: CaptureUrlTarget,
	formRootName = capturePath instanceof FormPath
		? capturePath.segments()[0].name
		: "data",
): WireExpr {
	const capture =
		capturePath instanceof FormPath ? capturePath.toWire() : capturePath;
	if ("previewAttachmentPrefix" in target) {
		if (capture.k !== "path")
			throw new Error("A capture must resolve to a form path.");
		const attached = w.append(capture, [
			w.attr(PREVIEW_CAPTURE_NAME_ATTRIBUTE),
		]);
		return w.call("if", [
			w.and(w.ne(attached, w.str("")), w.eq(capture, attached)),
			w.call("concat", [w.str(target.previewAttachmentPrefix), attached]),
			w.str(""),
		]);
	}
	const prefix = w.str(
		`${target.origin}/a/${target.domain}${FORM_ATTACHMENT_API_PATH}`,
	);
	return w.call("if", [
		w.eq(capture, w.str("")),
		w.str(""),
		w.call("concat", [
			prefix,
			w.form(["meta", "instanceID"], "absolute", formRootName),
			w.str("/"),
			capture,
		]),
	]);
}
