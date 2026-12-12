import { expect, it } from "vitest";
import { buildDoc, f } from "@/lib/__tests__/docHelpers";
import { walkExpressionTerms } from "@/lib/domain/expression/walk";
import { readHqApp } from "../caseManagement/__tests__/heldReading";
import { exportedBody, inputFor } from "./novaExport";

function locationDoc({
	app = true,
	form = false,
	connect = false,
	root = "data",
} = {}) {
	const fields = [
		f({ kind: "geopoint", id: "point" }),
		f({
			kind: "hidden",
			id: "fix",
			calculate: `string(/${root}/meta/location)`,
		}),
	];
	if (connect)
		fields.push(
			f({
				kind: "connect_activity",
				id: "lesson",
				activity: {
					kind: "learning-module",
					name: "Practice",
					description: "Review the lesson",
					estimatedHours: 1,
				},
			}),
		);
	return buildDoc(
		{
			connectRoles: connect ? ["learn"] : [],
			modules: [
				{
					name: "Visits",
					forms: [{ name: "Visit", type: "survey", fields }],
				},
			],
		},
		(doc) => {
			const visit = Object.values(doc.forms)[0];
			if (app) doc.appSettings.captureLocation = true;
			if (form) visit.captureLocation = true;
			if (root !== "data") visit.dataRootName = root;
		},
	);
}

it.each([
	{ app: true, form: false, connect: false, root: "data" },
	{ app: true, form: false, connect: false, root: "visit" },
	{ app: false, form: true, connect: false, root: "data" },
	{ app: true, form: true, connect: false, root: "data" },
	{ app: false, form: false, connect: true, root: "data" },
])(
	"binds /$root/meta/location with app=$app, form=$form, Connect=$connect",
	async (settings) => {
		const body = exportedBody(locationDoc(settings));
		const result = readHqApp(await inputFor(body));
		expect(result.defects).toEqual([]);
		if (result.kind !== "read")
			throw new Error(JSON.stringify(result.findings));
		const { doc } = result.draft;
		const visit = Object.values(doc.forms)[0];
		expect(doc.appSettings.captureLocation).toBe(settings.app || undefined);
		expect(visit.captureLocation).toBe(settings.form || undefined);
		expect(visit.dataRootName ?? "data").toBe(settings.root);
		expect(doc.connectRoles).toEqual(settings.connect ? ["learn"] : []);
		const fix = Object.values(doc.fields).find((field) => field.id === "fix");
		if (fix?.kind !== "hidden" || !fix.calculate) throw new Error("Lost fix");
		const terms: unknown[] = [];
		walkExpressionTerms(fix.calculate, (term) => terms.push(term));
		expect(terms).toMatchObject([
			{
				kind: "form-node",
				node: { kind: "form-meta", form: visit.uuid, role: "location" },
			},
		]);
		const entry = settings.connect
			? "application-and-settings/45-hq-auto-gps-capture"
			: "application-and-settings/45p-hq-auto-gps-capture-on-an-app-that-is-not-a-connect-app";
		expect(result.claims.counts[entry]).toBe(1);
	},
);

it.each([
	{
		name: "a GPS question alone cannot supply automatic location",
		edits: { root: { auto_gps_capture: false } },
		code: "expressions-and-data/a-form-expression-outside-what-nova-types",
	},
	{
		name: "automatic location cannot supply a missing question",
		edits: {
			xml: (xml: string) =>
				xml.replaceAll("/data/meta/location", "/data/absent"),
		},
		code: "expressions-and-data/an-expression-core-cannot-evaluate-as-its-author-meant",
	},
])("$name", async ({ edits, code }) => {
	const body = exportedBody(locationDoc(), edits);
	const result = readHqApp(await inputFor(body));
	expect(result.defects).toEqual([]);
	expect(result.kind).toBe("account");
	if (result.kind === "read") return;
	expect(result.findings.map((one) => [one.code, one.detail?.reason])).toEqual([
		[code, "parse:unknown-field"],
	]);
});
