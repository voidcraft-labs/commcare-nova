import AdmZip from "adm-zip";
import { assert, type IProperty, type Parameters } from "fast-check";
import { expect } from "vitest";
import { compileCcz } from "@/lib/commcare/compiler";
import { expandDoc } from "@/lib/commcare/expander";
import { validateBindingResolution } from "@/lib/commcare/validator/bindingResolutionOracle";
import {
	checkCaseReferences,
	validateHqJson,
} from "@/lib/commcare/validator/hqJsonOracle";
import { validateMediaSuite } from "@/lib/commcare/validator/mediaSuiteOracle";
import { runValidation } from "@/lib/commcare/validator/runner";
import { validateSuite } from "@/lib/commcare/validator/suiteOracle";
import { validateXForm } from "@/lib/commcare/validator/xformOracle";
import { rebuildFieldParent, toPersistableDoc } from "@/lib/doc/fieldParent";
import { LOOKUP_CONTEXT_UNAVAILABLE } from "@/lib/doc/lookupReferences";
import { type BlueprintDoc, blueprintDocSchema } from "@/lib/domain";

import { expectEntryDatumAgreement } from "./entryDatumAgreement";
import { manifestFor } from "./fixtureMediaManifest";
import { TEST_RUNTIME_TARGET } from "./runtimeTargetFixture";
import { onlyXml, readXmlEvidence, xmlChildren } from "./xmlEvidence";

export { manifestFor };

// Select fast-check's synchronous overload explicitly. This boundary cannot
// accept asyncProperty, and must not create an artificial async test lifetime.
export const assertGenerated: <Ts>(
	property: IProperty<Ts>,
	parameters: Parameters<Ts>,
) => void = assert;

/**
 * One expansion and archive per sample, shared by two different corpora.
 * Nova's oracles check their supported syntax, not native CommCare execution.
 * Additional checks join actual suite entries to archived forms by namespace,
 * and verify complete resource cardinality and media bytes independently.
 */
export function checkCompilerEvidence(doc: BlueprintDoc): void {
	// A generated document arrives without its derived parent index; a
	// hydrated one is frozen and already holds it.
	if (!Object.isFrozen(doc)) rebuildFieldParent(doc);
	const schema = blueprintDocSchema.safeParse(toPersistableDoc(doc));
	if (!schema.success)
		throw new Error(`Invalid generated schema: ${schema.error.message}`);
	expect(runValidation(doc, LOOKUP_CONTEXT_UNAVAILABLE)).toEqual([]);
	expectEntryDatumAgreement(doc);
	const manifest = manifestFor(doc);
	const manifestPaths = new Set(
		Array.from(manifest.values(), (a) => a.wirePath),
	);
	const hq = expandDoc(doc, { assets: manifest });
	expect(validateHqJson(hq)).toEqual([]);
	/* Every app leaves the flat location list to the project space's own
	 * setting, which publish asks the person to confirm. */
	expect(hq.location_fixture_restore).toBe("project_default");
	/* HQ's version and the app's logo are the target's: a create stores the
	 * server's default build and an update excludes the key, and a logo
	 * reaches HQ through its own uploader. */
	expect(hq).not.toHaveProperty("build_spec");
	expect(hq).not.toHaveProperty("logo_refs");
	expect(checkCaseReferences(hq)).toEqual([]);
	const sources = Object.entries(hq._attachments).filter(([path]) =>
		path.endsWith(".xml"),
	);
	expect(sources).toHaveLength(Object.keys(doc.forms).length);
	for (const [path, source] of sources) {
		if (typeof source !== "string")
			throw new Error(`Missing XForm source ${path}`);
		expect(validateXForm(source, path, doc.appName, manifestPaths)).toEqual([]);
	}
	const zip = new AdmZip(
		compileCcz(hq, doc.appName, doc, {
			runtimeTarget: TEST_RUNTIME_TARGET,
			assets: manifest,
		}),
	);
	const read = (path: string): string => {
		const entry = zip.getEntry(path);
		if (!entry) throw new Error(`Archive is missing ${path}`);
		return entry.getData().toString("utf8");
	};
	const suiteXml = read("suite.xml");
	const strings = new Map<string, string>();
	for (const line of read("default/app_strings.txt").split("\n")) {
		const eq = line.indexOf("=");
		if (eq >= 0) strings.set(line.slice(0, eq), line.slice(eq + 1));
	}
	expect(
		validateSuite(suiteXml, new Set(strings.keys()), {
			appStringValues: strings,
			manifest: manifestPaths,
		}),
	).toEqual([]);
	const bundled = zip
		.getEntries()
		.filter((e) => !e.isDirectory && e.entryName.startsWith("commcare/"));
	expect(new Set(bundled.map((e) => e.entryName))).toEqual(manifestPaths);
	expect(validateMediaSuite(read("media_suite.xml"), manifestPaths)).toEqual(
		[],
	);
	for (const asset of manifest.values()) {
		if (!asset.bytes)
			throw new Error(`Fixture has no media bytes: ${asset.wirePath}`);
		// Compare the complete byte buffers natively. Generic deep equality walks
		// each indexed byte in JavaScript and dominates the generated corpus.
		const archived = zip.getEntry(asset.wirePath)?.getData();
		expect(archived?.equals(asset.bytes), asset.wirePath).toBe(true);
	}

	const suite = readXmlEvidence(suiteXml);
	const forms = new Map<string, { path: string; xml: string }>();
	const resources = xmlChildren(suite, "xform");
	expect(resources).toHaveLength(Object.keys(doc.forms).length);
	const resourcePaths = new Set<string>();
	for (const xform of resources) {
		const resource = onlyXml(xmlChildren(xform, "resource"));
		const local = onlyXml(
			xmlChildren(resource, "location").filter(
				(e) => e.attributes.authority === "local",
			),
		);
		const path = local.text.replace(/^\.\//, "");
		expect(resourcePaths.has(path)).toBe(false);
		resourcePaths.add(path);
		const xml = read(path);
		const root = readXmlEvidence(xml);
		const head = onlyXml(xmlChildren(root, "head"));
		const model = onlyXml(
			head.children.filter(
				(node) =>
					node.name === "model" && node.uri === "http://www.w3.org/2002/xforms",
			),
		);
		const main = onlyXml(
			xmlChildren(model, "instance").filter((e) => !e.attributes.src),
		);
		const namespace = onlyXml(main.children).uri;
		expect(namespace).toBeTruthy();
		expect(forms.has(namespace)).toBe(false);
		forms.set(namespace, { path, xml });
	}
	const archivedForms = zip
		.getEntries()
		.filter((e) => /^modules-\d+\/forms-\d+\.xml$/.test(e.entryName));
	expect(new Set(archivedForms.map((e) => e.entryName))).toEqual(resourcePaths);
	const visited = new Set<string>();
	for (const entry of xmlChildren(suite, "entry")) {
		const formElements = xmlChildren(entry, "form");
		if (formElements.length === 0) continue; // Case-list browsing is formless.
		const namespace = onlyXml(formElements).text;
		expect(visited.has(namespace)).toBe(false);
		visited.add(namespace);
		const form = forms.get(namespace);
		if (!form) throw new Error(`Suite entry names an absent form ${namespace}`);
		const sessions = xmlChildren(entry, "session");
		expect(sessions.length).toBeLessThanOrEqual(1);
		const datums = sessions.flatMap((session) => xmlChildren(session, "datum"));
		const datumIds = new Set(datums.map((d) => d.attributes.id));
		expect(datumIds.size).toBe(datums.length);
		expect(
			validateBindingResolution(form.xml, form.path, doc.appName, datumIds),
		).toEqual([]);
	}
	expect(visited).toEqual(new Set(forms.keys()));
}
