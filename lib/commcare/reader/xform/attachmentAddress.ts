import {
	type AttachmentUrlTarget,
	FORM_ATTACHMENT_API_PATH,
} from "../../xform/captureUrlNode";
import type { FormSyntax } from "../../xpath/formSyntax";

function ungroup(node: FormSyntax): FormSyntax {
	while (node.kind === "group") node = node.value;
	return node;
}

/** Find the address literal in the guarded attachment calculation. Callers
 * compare the whole tree with the emitter before treating it as a capture. */
export function attachmentTargetIn(
	node: FormSyntax,
): AttachmentUrlTarget | undefined {
	const guard = ungroup(node);
	if (guard.kind !== "call" || guard.name !== "if" || guard.args.length !== 3)
		return;
	const address = ungroup(guard.args[2]);
	if (
		address.kind !== "call" ||
		address.name !== "concat" ||
		address.args.length !== 4
	)
		return;
	const prefix = ungroup(address.args[0]);
	if (prefix.kind !== "string") return;
	if (!URL.canParse(prefix.value)) return;
	const url = new URL(prefix.value);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		!url.pathname.startsWith("/a/") ||
		!url.pathname.endsWith(FORM_ATTACHMENT_API_PATH)
	)
		return;
	const domain = url.pathname.slice(3, -FORM_ATTACHMENT_API_PATH.length);
	if (
		!domain ||
		domain.includes("/") ||
		prefix.value !== `${url.origin}/a/${domain}${FORM_ATTACHMENT_API_PATH}`
	)
		return;
	return { origin: url.origin, domain };
}
