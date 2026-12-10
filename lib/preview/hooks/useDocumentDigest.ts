/**
 * The digest of the document the builder holds
 * (`caseDataBindingClient.ts::blueprintRevisionDigest`, the identity a signed
 * opening and a kept Search response name), worked out once per document and
 * shared by every reader of that document.
 */
"use client";

import { useEffect, useState } from "react";
import type { BlueprintDoc } from "@/lib/domain";
import { blueprintRevisionDigest } from "../engine/caseDataBindingClient";

const digests = new WeakMap<BlueprintDoc, Promise<string>>();

/** The digest of `doc`, worked out once for each document. */
export function documentDigest(doc: BlueprintDoc): Promise<string> {
	let digest = digests.get(doc);
	if (digest === undefined) {
		digest = blueprintRevisionDigest(doc);
		digests.set(doc, digest);
	}
	return digest;
}

/** The digest of `doc` once it is worked out, and `undefined` until then or
 *  where the browser cannot work one out (a page without WebCrypto). A
 *  digest of an earlier document is never returned for a later one. */
export function useDocumentDigest(
	doc: BlueprintDoc | undefined,
): string | undefined {
	const [held, setHeld] = useState<{
		readonly doc: BlueprintDoc;
		readonly digest: string;
	}>();
	useEffect(() => {
		if (doc === undefined) return;
		let live = true;
		documentDigest(doc).then(
			(digest) => {
				if (live) setHeld({ doc, digest });
			},
			() => {
				/* No digest: nothing waits on one, and a form that needs one
				 * names the failure as its opening asks for it. */
			},
		);
		return () => {
			live = false;
		};
	}, [doc]);
	return held !== undefined && held.doc === doc ? held.digest : undefined;
}
