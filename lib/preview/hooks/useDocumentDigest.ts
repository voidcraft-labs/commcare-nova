/**
 * The digest of the document the builder holds
 * (`caseDataBindingClient.ts::blueprintRevisionDigest`, the identity a signed
 * opening and a kept Search response name), worked out once per document and
 * shared by every reader of that document.
 */
"use client";

import { useEffect, useState } from "react";
import type { BlueprintDoc, Uuid } from "@/lib/domain";
import { blueprintRevisionDigest } from "../engine/caseDataBindingClient";
import {
	type SearchDocumentDigests,
	withSearchDocumentDigests,
} from "../standingSearchRunAgain";
import { searchResultsDocument } from "../workerModule";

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

/** The digest of the document each menu's Search runs on for `route`'s
 *  entry (`workerModule.ts::searchResultsDocument`), by menu, as each is
 *  worked out, and `undefined` until the first set for this document and
 *  route is. A menu that comes to hold a response joins the record once its
 *  digest is worked out, and every digest already worked out for the same
 *  document and route stays meanwhile, so a reader planning by menu loses
 *  no menu it already had. A menu listing another menu's forms, or the
 *  parent list of such a menu's entry, runs its Search on a document of its
 *  own; any other menu runs it on `doc`. */
export function useSearchDocumentDigests(
	doc: BlueprintDoc | undefined,
	menus: readonly Uuid[],
	route: Uuid | undefined,
): Readonly<Record<string, string>> | undefined {
	const key = [...new Set(menus)].sort().join("\u0000");
	const [held, setHeld] = useState<SearchDocumentDigests>();
	useEffect(() => {
		if (doc === undefined) return;
		let live = true;
		const keyed = key === "" ? [] : (key.split("\u0000") as Uuid[]);
		Promise.all(
			keyed.map(
				async (menu) =>
					[
						menu,
						await documentDigest(searchResultsDocument(doc, menu, route).doc),
					] as const,
			),
		).then(
			(worked) => {
				if (live)
					setHeld((previous) =>
						withSearchDocumentDigests(previous, doc, route, worked),
					);
			},
			() => {
				/* No digest: nothing waits on one, as `useDocumentDigest`. */
			},
		);
		return () => {
			live = false;
		};
	}, [doc, key, route]);
	return held !== undefined && held.doc === doc && held.route === route
		? held.digests
		: undefined;
}
