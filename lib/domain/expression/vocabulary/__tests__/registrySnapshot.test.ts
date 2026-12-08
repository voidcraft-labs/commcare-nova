/**
 * The function lists every consumer reads, as the table projects them,
 * against `registry.generated.json`: the same lists as the hand-kept
 * registry answered them before the table replaced it. A row whose arity,
 * types, argument sets or result typing moves fails here, whatever the
 * probes built from it would say. The snapshot has no write mode: a change
 * to it is a hand edit reviewed with the evidence for the row it moves.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { registrySnapshot } from "./registrySnapshot";

describe("the function lists", () => {
	it("project the table as the hand-kept registry answered", () => {
		expect(registrySnapshot()).toEqual(
			JSON.parse(
				readFileSync(
					join(import.meta.dirname, "..", "registry.generated.json"),
					"utf8",
				),
			),
		);
	});
});
