import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import AdmZip from "adm-zip";
import {
	groupedRootChildFixture,
	groupedRootChildScenarios,
} from "../../../lib/commcare/__tests__/groupedRootChildFixture";
import {
	tileFixture,
	tileScenarios,
} from "../../../lib/commcare/__tests__/tileFixture";
import { compileCcz } from "../../../lib/commcare/compiler";
import { expandDoc } from "../../../lib/commcare/expander";
import { runValidation } from "../../../lib/commcare/validator/runner";
import { toPersistableDoc } from "../../../lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "../../../lib/doc/lookupReferences";
import { blueprintDocSchema } from "../../../lib/domain";
import { NATIVE_RUNTIME_TARGET } from "./runtimeTarget";

const output = process.argv[2];
if (!output)
	throw new Error(
		"Usage: node --conditions=react-server --import tsx proof/native/producers/emit-tile-evidence.ts OUTPUT_DIRECTORY",
	);
mkdirSync(output, { recursive: true });
function admittedSuite(doc: ReturnType<typeof tileFixture>) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
	if (findings.length) throw new Error(JSON.stringify(findings));
	const hq = expandDoc(doc);
	const zip = new AdmZip(
		compileCcz(hq, doc.appName, doc, {
			runtimeTarget: NATIVE_RUNTIME_TARGET,
		}),
	);
	return { hq, suite: zip.readAsText("suite.xml") };
}
for (const scenario of tileScenarios) {
	const doc = tileFixture(scenario);
	const { hq, suite } = admittedSuite(doc);
	writeFileSync(resolve(output, `${scenario}.json`), JSON.stringify(hq));
	writeFileSync(resolve(output, `${scenario}.suite.xml`), suite);
}
// A menu of another case type placed under a grouped root: only the suite,
// which TileGroupingRuntimeTest opens; the tile step's HQ import reads the
// `.json` sources alone.
for (const scenario of groupedRootChildScenarios) {
	writeFileSync(
		resolve(output, `grouped-root-child-${scenario}.suite.xml`),
		admittedSuite(groupedRootChildFixture(scenario)).suite,
	);
}
