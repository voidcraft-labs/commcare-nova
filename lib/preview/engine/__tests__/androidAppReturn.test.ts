import { expect, it } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { AndroidAppAction } from "@/lib/domain/fields/androidApp";
import { type AndroidAppReturn, androidAppWrites } from "../androidAppReturn";

const invoking = testUuid("meter"),
	count = testUuid("count"),
	text = testUuid("text");
const action: AndroidAppAction = {
	kind: "open-app",
	action: "org.example.MEASURE",
	send: [],
	receive: [
		{ name: "measurement", question: text },
		{ name: "measurement", question: count },
	],
};
const messages = {
	registration: (outcome: string) => outcome,
	scanned: (count: number) => String(count),
};
function run(result: AndroidAppReturn | null, supplied = action) {
	return androidAppWrites(invoking, supplied, result, messages);
}
it("distinguishes cancellation, absent primary, empty primary, null mapping, and a bundle-only return", () => {
	const values = new Map([["measurement", { value: null }]]);
	expect(run(null)).toEqual({ writes: [], reportedSuccess: false });
	expect(run({ primary: "" })).toEqual({
		writes: [{ question: invoking, value: "" }],
		reportedSuccess: true,
	});
	const direct = run({ extras: values });
	expect(direct).toEqual({
		writes: [
			{ question: invoking, value: "" },
			{ question: text, value: "", capture: {} },
			{ question: count, value: "", capture: {} },
		],
		reportedSuccess: true,
	});
	expect(run({ bundle: values })).toEqual({
		...direct,
		reportedSuccess: false,
	});
	expect(run({ extras: values, bundle: new Map() }).writes).toEqual([
		{ question: invoking, value: "" },
	]);
	expect(
		run(
			{ primary: "3" },
			{ ...action, receive: [{ name: "odk_intent_data", question: count }] },
		).writes,
	).toEqual([
		{ question: invoking, value: "3" },
		{ question: count, value: "3", capture: {} },
	]);
});

it("keeps the binary and text destinations when Android returns both under the primary extra", () => {
	const primary = "content://provider/direct.bin";
	const name = "odk_intent_data";
	const file = new File(["primary capture"], "direct.bin");
	const bundledFile = new File(["bundled capture"], "bundle.bin");
	const supplied = { ...action, receive: [{ name, question: text }] };
	const extras = new Map([[name, { value: primary, file }]]);
	expect(run({ primary, extras }, supplied).writes).toEqual([
		{ question: invoking, value: primary },
		{ question: text, value: primary, capture: { file } },
	]);
	const nested = "content://provider/bundle.bin";
	const bundle = new Map([[name, { value: nested, file: bundledFile }]]);
	expect(run({ primary, extras, bundle }, supplied).writes).toEqual([
		{ question: invoking, value: primary },
		{ question: text, value: nested, capture: { file: bundledFile } },
	]);
});

it("plays Android enrollment writes in order without receiving discarded template data", () => {
	const supplied = {
		...action,
		receive: [
			{ name: "right_thumb_template", question: invoking },
			{ name: "match_guid", question: text },
		],
	};
	expect(
		run(
			{
				deviceIdentity: {
					success: true,
					writes: [
						{ kind: "named", name: "right_thumb_template", value: "AQ==\n" },
						{ kind: "registration", outcome: "partial" },
						{ kind: "named", name: "match_guid", value: "" },
					],
				},
			},
			supplied,
		),
	).toEqual({
		reportedSuccess: true,
		writes: [
			{ question: invoking, value: "AQ==\n" },
			{ question: invoking, value: "partial" },
			{ question: text, value: "" },
		],
	});
});

it("dispatches by parcel and clears every unscanned Simprints finger with a mapped destination", () => {
	const app: AndroidAppAction = {
		...action,
		receive: [
			{ name: "RIGHT_THUMB", question: count },
			{ name: "LEFT_THUMB", question: text },
		],
	};
	const simulated = {
		guid: null,
		templates: new Map([["LEFT_THUMB", Uint8Array.of(1)]]),
	};
	expect(
		run({ simprintsRegistration: simulated, primary: "ignored" }, app),
	).toEqual({
		writes: [
			{ question: count, value: "" },
			{ question: text, value: "AQ==\n" },
			{ question: invoking, value: "1" },
		],
		reportedSuccess: true,
	});
	expect(
		run(
			{
				simprintsRegistration: simulated,
				registration: { guid: "other", templates: new Map() },
				primary: "ignored",
			},
			app,
		),
	).toEqual({
		writes: [{ question: invoking, value: "success" }],
		reportedSuccess: true,
	});
});

it("uses native response destinations in Android order when two returned names both fill one question", () => {
	const app: AndroidAppAction = {
		...action,
		receive: [
			{ name: "measurement", question: count },
			{ name: "correction", question: count },
			...[
				"photo",
				"guid",
				"match_guid",
				"match_confidence",
				"match_strength",
				"face_template",
				"RIGHT_THUMB",
				"LEFT_THUMB",
			].map((name) => ({ name, question: text })),
		],
	};
	const pairs = [
		["correction", { value: "9" }],
		["measurement", { value: "7" }],
	] as const;
	for (const entries of [pairs, [...pairs].reverse()]) {
		expect(
			run({ bundle: new Map<string, { value: string }>(entries) }, app)
				.writes.filter((write) => write.question === count)
				.map((write) => write.value),
		).toEqual(["7", "9"]);
	}
});
