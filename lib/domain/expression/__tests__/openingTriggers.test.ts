import { expect, it, vi } from "vitest";
import { testUuid } from "@/__tests__/helpers/uuid";
import type { Uuid } from "../../uuid";
import { nearestOpeningTime, nextOpeningTriggers } from "../openingTriggers";

it.each([8, 128])(
	"reuses a late trigger through %i intermediate calculations",
	(size) => {
		const early = testUuid("early");
		const late = testUuid("late");
		const chain = Array.from({ length: size }, (_, i) =>
			testUuid(`relay-${i}`),
		);
		const followers = Array.from({ length: size }, (_, i) =>
			testUuid(`reader-${i}`),
		);
		const reads = new Map<Uuid, Set<Uuid>>();
		for (const [i, field] of chain.entries())
			reads.set(field, new Set(i === 0 ? [early, late] : [chain[i - 1]]));
		for (const field of followers) reads.set(field, new Set([chain[size - 1]]));

		// Each calculation either has its own starting answer or is a
		// shared dependency of many calculations with starting answers.
		for (const fields of [chain, followers]) {
			const defaults = new Map(
				[early, ...fields, late].map((id, i) => [id, i]),
			);
			const first = new Map([...reads.keys()].map((id) => [id, 0]));
			const last = new Map([...reads.keys()].map((id) => [id, size + 1]));
			const visits = vi.spyOn(last, "get");
			try {
				const next = nextOpeningTriggers(defaults, first, last, reads);
				expect([...next]).toEqual(fields.map((id) => [id, size + 1]));
				expect(visits.mock.calls.length).toBeLessThanOrEqual(10 * size);
			} finally {
				visits.mockRestore();
			}
		}
		// A second, earlier input must not force a fresh walk of the
		// losing branch for every reader.
		const middle = testUuid("middle");
		for (const field of followers) reads.get(field)?.add(middle);
		const defaults = new Map(
			[early, ...followers, middle, late].map((id, i) => [id, i]),
		);
		const first = new Map([...reads.keys()].map((id) => [id, 0]));
		const last = new Map([...reads.keys()].map((id) => [id, size + 2]));
		const visits = vi.spyOn(last, "get");
		try {
			const next = nearestOpeningTime(defaults, first, last, reads);
			for (let i = 0; i < size; ++i)
				expect(next(followers[i], i + 1)).toBe(size + 1);
			expect(visits.mock.calls.length).toBeLessThanOrEqual(10 * size);
			expect(next(chain[size - 1], size)).toBe(size + 2);
			expect(next(followers[0], size + 1)).toBe(size + 2);
			expect(next(followers[0], 0)).toBe(size + 1);
		} finally {
			visits.mockRestore();
		}
	},
);

it.each([8, 128])(
	"shares the interval when %i capture queries arrive in reverse order",
	(size) => {
		const early = testUuid("early");
		const late = testUuid("late");
		const relays = Array.from({ length: size }, (_, i) =>
			testUuid(`capture-${i}`),
		);
		const defaults = new Map([
			[early, 0],
			[late, size + 1],
		]);
		const first = new Map(relays.map((id) => [id, 0]));
		const last = new Map(relays.map((id) => [id, size + 1]));
		const reads = new Map(
			relays.map((id, i) => [id, new Set(i ? [relays[i - 1]] : [early, late])]),
		);
		const next = nearestOpeningTime(defaults, first, last, reads);
		const visits = vi.spyOn(last, "get");
		try {
			// Start at the shortest suffix and move back toward the form's start.
			for (const [i, id] of relays.entries())
				expect(next(id, size - i)).toBe(size + 1);
			expect(visits.mock.calls.length).toBeLessThanOrEqual(10 * size);
		} finally {
			visits.mockRestore();
		}
	},
);

it.each([8, 128])(
	"indexes %i starting answers that read one calculation",
	(size) => {
		const shared = testUuid("shared");
		const defaults = new Map(
			Array.from(
				{ length: size + 1 },
				(_, i) => [testUuid(`start-${i}`), 3 * i] as const,
			),
		);
		let edges = 0;
		class Readers extends Set<Uuid> {
			override [Symbol.iterator]() {
				edges += this.size;
				return super[Symbol.iterator]();
			}
		}
		const reads = new Map([[shared, new Readers(defaults.keys())]]);
		const next = nearestOpeningTime(
			defaults,
			new Map([[shared, 0]]),
			new Map([[shared, 3 * size]]),
			reads,
		);
		for (let i = 0; i < size; i++) {
			// Each temporary answer expires one step before the next reader.
			expect(next(shared, 3 * i + 1)).toBe(3 * i + 3);
		}
		expect(edges).toBeGreaterThan(0);
		expect(edges).toBeLessThanOrEqual(2 * (size + 1));
	},
);

it("expires a shared answer at its own event and keeps other branches independent", () => {
	const [early, both, right, middle, later, end, left, other] = [
		"early",
		"both",
		"right",
		"middle",
		"later",
		"end",
		"left",
		"other",
	].map(testUuid);
	const defaults = new Map(
		[early, both, right, middle, later, end].map((id, i) => [id, i]),
	);
	const reads = new Map([
		[both, new Set([left, other])],
		[right, new Set([other])],
		[later, new Set([left])],
		[left, new Set([early, middle, end])],
		[other, new Set([early, end])],
	]);
	const first = new Map([...reads.keys()].map((id) => [id, 0]));
	const last = new Map([...reads.keys()].map((id) => [id, 5]));
	expect([...nextOpeningTriggers(defaults, first, last, reads)]).toEqual([
		[both, 3],
		[right, 5],
		[later, 5],
	]);
});

it("distinguishes a source's own default from the next event reaching it in a cycle", () => {
	const [one, two, late] = ["one", "two", "late"].map(testUuid);
	const defaults = new Map([one, two, late].map((id, i) => [id, i]));
	const reads = new Map([
		[one, new Set([two])],
		[two, new Set([one, late])],
	]);
	const first = new Map([
		[one, 0],
		[two, 0],
	]);
	const last = new Map([
		[one, 2],
		[two, 2],
	]);
	expect([...nextOpeningTriggers(defaults, first, last, reads)]).toEqual([
		[one, 1],
		[two, 2],
	]);
});
