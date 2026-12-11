import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import AdmZip from "adm-zip";
import {
	groupedRootChildFixture,
	groupedRootChildRefused,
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
function suiteOf(doc: ReturnType<typeof tileFixture>) {
	const hq = expandDoc(doc);
	const zip = new AdmZip(
		compileCcz(hq, doc.appName, doc, {
			runtimeTarget: NATIVE_RUNTIME_TARGET,
		}),
	);
	return { hq, suite: zip.readAsText("suite.xml") };
}
function admittedSuite(doc: ReturnType<typeof tileFixture>) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const findings = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE);
	if (findings.length) throw new Error(JSON.stringify(findings));
	return suiteOf(doc);
}
/** A control built past the gate: the gate refuses it with `code` alone,
 *  and the suite is what the emitter writes of it all the same. */
function refusedSuite(doc: ReturnType<typeof tileFixture>, code: string) {
	blueprintDocSchema.parse(toPersistableDoc(doc));
	const codes = runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE).map(
		(finding) => finding.code,
	);
	if (codes.length === 0 || codes.some((one) => one !== code))
		throw new Error(`Expected only ${code}, the gate answered ${codes}`);
	return suiteOf(doc);
}
for (const scenario of tileScenarios) {
	const doc = tileFixture(scenario);
	const { hq, suite } = admittedSuite(doc);
	writeFileSync(resolve(output, `${scenario}.json`), JSON.stringify(hq));
	writeFileSync(resolve(output, `${scenario}.suite.xml`), suite);
}
// A menu placed under a grouped root: only the suite, which
// TileGroupingRuntimeTest opens; the tile step's HQ import reads the `.json`
// sources alone. The shapes Nova's gate refuses are built past it, so Core
// shows each refusal is exactly where a submenu cannot open.
for (const scenario of groupedRootChildScenarios) {
	const doc = groupedRootChildFixture(scenario);
	writeFileSync(
		resolve(output, `grouped-root-child-${scenario}.suite.xml`),
		(groupedRootChildRefused.has(scenario)
			? refusedSuite(doc, "NESTED_MENU_GROUPED_ROOT_CASE_NOT_CHOSEN")
			: admittedSuite(doc)
		).suite,
	);
}
