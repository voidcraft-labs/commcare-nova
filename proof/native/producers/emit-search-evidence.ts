import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import AdmZip from "adm-zip";
import { testUuid } from "../../../__tests__/helpers/uuid";
import { editDoc } from "../../../lib/__tests__/docHelpers";
import {
	searchEmissionFixture,
	searchEmissionScenarios,
} from "../../../lib/commcare/__tests__/searchEmissionFixture";
import { compileCcz } from "../../../lib/commcare/compiler";
import { expandDoc } from "../../../lib/commcare/expander";
import { runValidation } from "../../../lib/commcare/validator/runner";
import { toPersistableDoc } from "../../../lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "../../../lib/doc/lookupReferences";
import {
	type BlueprintDoc,
	blueprintDocSchema,
	calculatedColumn,
} from "../../../lib/domain";
import {
	datetimeLiteral,
	eq,
	gt,
	ifExpr,
	literal,
	prop,
	term,
} from "../../../lib/domain/expression/builders";

const output = process.argv[2];
if (!output)
	throw new Error(
		"Usage: node --conditions=react-server --import tsx proof/native/producers/emit-search-evidence.ts OUTPUT_DIRECTORY",
	);
const runtimeTarget = {
	server: "production",
	domain: "nova-search-evidence",
	appId: "search-evidence",
} as const;

function application(doc: BlueprintDoc, scenario: string) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
	if (findings.length) throw new Error(JSON.stringify({ scenario, findings }));
	return expandDoc(doc, { runtimeTarget });
}

mkdirSync(output, { recursive: true });
for (const scenario of searchEmissionScenarios) {
	const doc = searchEmissionFixture(scenario);
	const hq = application(doc, scenario);
	const zip = new AdmZip(compileCcz(hq, doc.appName, doc, { runtimeTarget }));
	if (scenario === "named-parent") {
		writeFileSync(
			resolve(output, "named-parent.form.xml"),
			zip.readAsText("modules-0/forms-0.xml"),
		);
		writeFileSync(
			resolve(output, "named-parent.strings.txt"),
			zip.readAsText("default/app_strings.txt"),
		);
	}
	writeFileSync(resolve(output, `${scenario}.json`), JSON.stringify(hq));
	writeFileSync(
		resolve(output, `${scenario}.suite.xml`),
		zip.readAsText("suite.xml"),
	);
}

// Formplayer chooses the Search instance from the installed profile. Keep
// the same columns and request in both released applications.
const clocks = resolve(output, "result-clocks");
mkdirSync(clocks, { recursive: true });
const timed = editDoc(searchEmissionFixture("inline"), (doc) => {
	const list = doc.modules[doc.moduleOrder[0]].caseListConfig;
	if (!list) throw new Error("The inline Search needs a case list.");
	const modified = prop("patient", "last_modified");
	// These two identical expressions come from different editor slots.
	// Only the Results formula prints an instant comparison.
	const equal = ifExpr(
		eq(modified, modified),
		term(literal("same")),
		term(literal("different")),
	);
	const ordinary = calculatedColumn(
		testUuid("ordinary-equality"),
		"Ordinary",
		equal,
		{
			visibleInDetail: false,
		},
	);
	list.columns.push(ordinary);
	list.listColumnOrder.push(ordinary.uuid);
	list.detailColumnOrder.push(ordinary.uuid);
	const window = ifExpr(
		gt(modified, datetimeLiteral("2026-09-30T06:59:00Z")),
		term(literal("after")),
		term(literal(9)),
	);
	for (const [header, expression] of [
		["Modified", term(modified)],
		["Window", window],
		["Search equality", equal],
	] as const) {
		const uuid = testUuid(`search-result-${header}`);
		list.columns.push({
			...calculatedColumn(uuid, header, term(literal("")), {
				visibleInDetail: false,
			}),
			searchResultCalculation: { expression, searchOnly: true },
		});
		list.listColumnOrder.push(uuid);
		list.detailColumnOrder.push(uuid);
	}
});
const unindexed = editDoc(timed, (doc) => {
	doc.appSettings.searchResultMode = "unindexed";
});
for (const [mode, doc] of Object.entries({ indexed: timed, unindexed })) {
	writeFileSync(
		resolve(clocks, `${mode}.json`),
		JSON.stringify(application(doc, mode)),
	);
}
