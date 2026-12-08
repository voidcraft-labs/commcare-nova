import { expect, it } from "vitest";
import type { SubmissionMutation } from "../caseDataBindingTypes";
import {
	decodeWorkerAnswer,
	encodeWorkerAnswer,
	type FormWorkerAnswer,
} from "../formWorkerHistory";
import { unpackSubmissionWorkerHistory } from "../workerHistoryArchive";
import { packSubmissionWorkerHistory } from "../workerHistoryTransport";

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

it("keeps both unchanged ends when editing a long note in place", () => {
	const path = "/data/worker_narrative";
	const original = "Visit detail 😀 ".repeat(1024);
	const introduction =
		"During the seasonal rounds, the worker met with both residents present. ";
	const encoded: FormWorkerAnswer[] = [];
	let previous: string | undefined;
	for (const text of [
		original,
		...Array.from(
			{ length: introduction.length },
			(_, index) => introduction.slice(0, index + 1) + original,
		),
		`${introduction}${original.slice(0, 100)}[checked]${original.slice(100)}`,
	]) {
		const answer = encodeWorkerAnswer(previous, { path, value: text });
		encoded.push(answer);
		expect(decodeWorkerAnswer(previous, answer)?.value).toBe(text);
		previous = text;
	}
	expect(Buffer.byteLength(JSON.stringify(encoded))).toBeLessThan(32_000);
	expect(
		decodeWorkerAnswer("short", {
			path,
			value: "x",
			keepPrefix: 3,
			keepSuffix: 3,
		}),
	).toBeUndefined();
});

it("packs a long form history below the action limit and restores the same receipt input", async () => {
	const mutation: SubmissionMutation = {
		kind: "survey",
		formUuid: "form",
		entryKey: "entry",
		attachmentRefs: [],
		operationAnswers: {
			root: [],
			repeats: [],
			workerHistory: {
				actions: Array.from({ length: 12_000 }, (_, index) => ({
					kind: "answers",
					answers: [
						{
							path: "/data/worker_interview/observation",
							value: "x",
							...(index > 0 && { keepPrefix: index }),
						},
					],
				})),
				reads: [],
			},
		},
	};
	expect(Buffer.byteLength(JSON.stringify(mutation))).toBeGreaterThan(
		1024 * 1024,
	);
	const packed = await packSubmissionWorkerHistory(mutation);
	expect(packed.mutation.operationAnswers?.workerHistory).toBeUndefined();
	const archive = packed.historyData?.get("history");
	expect(archive).toBeInstanceOf(Blob);
	expect((archive as Blob).size).toBeLessThan(64 * 1024);
	expect(
		await unpackSubmissionWorkerHistory(packed.mutation, packed.historyData),
	).toEqual(mutation);
	await expect(
		unpackSubmissionWorkerHistory(mutation, packed.historyData),
	).rejects.toMatchObject({
		name: "CaptureSubmissionRejectedError",
	});
});
