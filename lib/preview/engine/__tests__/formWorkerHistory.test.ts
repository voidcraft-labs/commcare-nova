import { expect, it } from "vitest";
import {
	decodeWorkerAnswer,
	encodeWorkerAnswer,
	type FormWorkerAnswer,
} from "../formWorkerHistory";

it("keeps a narrative's complete edit history within the form submission body limit", () => {
	const path = "/data/visits[0]/worker_narrative";
	const narrative = "Visit detail 😀 ".repeat(200);
	const encoded: FormWorkerAnswer[] = [];
	let previous: string | undefined;
	for (const next of [
		...Array.from({ length: narrative.length }, (_, index) =>
			narrative.slice(0, index + 1),
		),
		narrative.slice(0, 40),
		"different answer",
		"",
	]) {
		encoded.push(encodeWorkerAnswer(previous, { path, value: next }));
		previous = next;
	}
	expect(Buffer.byteLength(JSON.stringify(encoded))).toBeLessThan(400_000);
	let decoded: string | undefined;
	for (const [index, answer] of encoded.entries()) {
		decoded = decodeWorkerAnswer(decoded, answer)?.value;
		if (index < narrative.length)
			expect(decoded).toBe(narrative.slice(0, index + 1));
	}
	expect(decoded).toBe("");
	expect(
		decodeWorkerAnswer("short", { path, value: "suffix", keepPrefix: 100 }),
	).toBeUndefined();
});
