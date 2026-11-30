import { expect, it } from "vitest";
import { plainColumn } from "@/lib/domain/modules";
import { patients, uuid } from "../../caseList/__tests__/fixtures";
import {
	emittedApp,
	listOf,
	readLists,
} from "../../caseList/__tests__/listReading";

const username = "instance('commcaresession')/session/context/username";
const numericDefault = `if(number(${username}) > number('m'), 'north', 'south')`;
const source = patients([plainColumn(uuid(1), "case_name", "Name")], {
	searchInputs: [
		{
			uuid: uuid(9),
			name: "village",
			label: "Village",
			kind: "simple",
			type: "text",
			property: "village",
		},
	],
	search: {},
});

async function readDefault(expression: string) {
	return readLists(source, {
		edit(app) {
			const prompts = app.modules[0]?.search_config.properties as {
				default_value?: string;
			}[];
			prompts[0].default_value = expression;
		},
	});
}

it.each(["username", "userid", "deviceid"] as const)(
	"keeps a session %s comparison in a simple text Search starting value",
	async (field) => {
		const rawDefault = `if(instance('commcaresession')/session/context/${field} > 'm', 'north', 'south')`;
		const reading = await readDefault(rawDefault);
		expect(reading.findings).toEqual([]);
		expect(listOf(reading).searchInputs[0]).toMatchObject({
			kind: "simple",
			type: "text",
			default: {
				kind: "if",
				cond: {
					kind: "gt",
					left: {
						kind: "term",
						term: {
							kind: "session-context",
							field,
						},
					},
					right: { kind: "term", term: { kind: "literal", value: "m" } },
				},
			},
		});
		const doc = reading.ctx.doc;
		if (doc === undefined)
			throw new Error("Expected the assembled Search default");
		const app = await emittedApp(doc);
		expect(app.modules[0]?.search_config.properties).toMatchObject([
			{ default_value: rawDefault },
		]);
	},
);

it("keeps the worker's numeric conversion in a Search starting value", async () => {
	const reading = await readDefault(numericDefault);
	expect(reading.findings).toEqual([]);
	const input = listOf(reading).searchInputs[0];
	expect(input).toMatchObject({
		default: {
			kind: "if",
			cond: {
				kind: "gt",
				left: { kind: "call", fn: "number" },
				right: { kind: "call", fn: "number" },
			},
		},
	});
	const doc = reading.ctx.doc;
	if (!doc) throw new Error("Expected the assembled Search default");
	const app = await emittedApp(doc);
	expect(app.modules[0]?.search_config.properties).toMatchObject([
		{ default_value: numericDefault },
	]);
});

it.each([
	numericDefault.replace("number('m')", "number(concat('m', 'x'))"),
	`if(${username} < 'm', 'north', 'south')`,
	`if(${username} > '12:00', 'north', 'south')`,
	`if('009' <= string-length(${username}), 'north', 'south')`,
	`if('012' >= '12', 'north', 'south')`,
])(
	"keeps a worker's numeric comparison when HQ reopens %s",
	async (expression) => {
		const reading = await readDefault(expression);
		expect(reading.findings).toEqual([]);
		const doc = reading.ctx.doc;
		if (!doc) throw new Error("Expected the assembled Search default");
		const app = await emittedApp(doc);
		expect(app.modules[0]?.search_config.properties).toMatchObject([
			{ default_value: expression },
		]);
	},
);
