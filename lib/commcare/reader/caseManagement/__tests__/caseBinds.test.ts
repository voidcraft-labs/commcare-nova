import { expect, it } from "vitest";
import { inventoryIndex } from "../../../surface/inventory";
import { parseXml } from "../../../xmlParse";
import { Accounting } from "../../accounting";
import { formPlace } from "../../place";
import { parseXFormSource } from "../../xform/parse";
import { caseBinds } from "../caseBinds";

function form(instance: string, paths: readonly string[]) {
	const xmlns = "http://example.org/visit";
	const document = parseXml(`
		<h:html xmlns:h="http://www.w3.org/1999/xhtml" xmlns="http://www.w3.org/2002/xforms">
			<h:head><h:title>Visit</h:title><model>
				<instance><data xmlns="${xmlns}" uiVersion="1" version="1">${instance}</data></instance>
				${paths.map((path) => `<bind nodeset="${path}"/>`).join("")}
			</model></h:head>
			<h:body/>
		</h:html>
	`);
	const accounting = new Accounting(inventoryIndex(), { log: "counts" });
	const place = formPlace(0, 0, "Patients", "Visit");
	const parsed = parseXFormSource({
		document,
		cursor: accounting.xml(document, 0, 0, place),
		accounting,
		formPlace: place,
		xmlns,
		intentIds: new Set(),
	});
	if ("refused" in parsed) throw new Error("Expected the visit form");
	return parsed;
}

it("keeps the first bind on each node and later declarations in source order within the block", () => {
	const path = "/data/visit/case";
	const parsed = form(
		'<visit><case case_id=""><index><home/></index></case></visit><visit2><case/></visit2>',
		[
			path,
			`${path}/@case_id`,
			`${path}/index/home`,
			"/data/visit2/case",
			` ${path}/index/home `,
			"/data/visit2/case",
			`${path}/@case_id`,
		],
	);
	const binds = caseBinds(parsed);
	const prefix = ["visit", "case"];
	const [block, id, home, , nextHome, , nextId] = parsed.binds;
	const under = binds.under(prefix);
	expect([...under.keys()]).toEqual(["", "@case_id", "index/home"]);
	expect(under.get("")).toBe(block);
	expect(under.get("@case_id")).toBe(id);
	expect(under.get("index/home")).toBe(home);
	expect(binds.first([...prefix, "index", "home"])).toBe(home);
	expect(binds.first([...prefix, "index"])).toBeUndefined();
	expect(binds.steps(id)).toEqual(["/", "data", ...prefix, "@case_id"]);
	const later = binds.later(["visit"]);
	expect(later).toHaveLength(2);
	expect(later[0]).toBe(nextHome);
	expect(later[1]).toBe(nextId);
});

it("finds exact source declarations for a refused path without treating it as a case bind", () => {
	const invalid = "/data/visit/case/index/home[";
	const parsed = form("<visit><case><index><home/></index></case></visit>", [
		` ${invalid} `,
		"/other/visit/case/index/home",
		"visit/case/index/home",
		invalid,
	]);
	const binds = caseBinds(parsed);
	const [bad, other, relative, repeated] = parsed.binds;
	const sources = binds.source(invalid);
	expect(sources).toHaveLength(2);
	expect(sources[0]).toBe(bad);
	expect(sources[1]).toBe(repeated);
	expect(binds.source("/data/visit/case/index/home")).toHaveLength(0);
	expect(binds.steps(bad)).toBeUndefined();
	expect(binds.steps(other)?.slice(0, 2)).toEqual(["/", "other"]);
	expect(binds.steps(relative)).toEqual(["visit", "case", "index", "home"]);
	expect(binds.under([]).size).toBe(0);
	expect(binds.later([])).toHaveLength(0);
});

it("reads the form once across sibling blocks and repeated requests for an exact bind", () => {
	const blocks = Array.from({ length: 48 }, (_, i) => `visit_${i}`);
	const paths = blocks.map((name) => `/data/${name}/case`);
	const parsed = form(
		blocks.map((name) => `<${name}><case/></${name}>`).join(""),
		paths,
	);
	expect(parsed.binds).toHaveLength(blocks.length);
	let sourceReads = 0;
	for (const { attribs } of parsed.binds) {
		const path = attribs.nodeset;
		Object.defineProperty(attribs, "nodeset", {
			get() {
				sourceReads++;
				return path;
			},
		});
	}
	// Counting the source alone would miss a scan comparing each request
	// with every previously parsed path. Count those comparisons too.
	let prefixReads = 0;
	for (const [i, name] of blocks.entries()) {
		const prefix = [name, "case"];
		Object.defineProperty(prefix, 0, {
			get() {
				prefixReads++;
				return name;
			},
		});
		const binds = caseBinds(parsed);
		expect(binds.under(prefix).get("")).toBe(parsed.binds[i]);
		expect(binds.later(prefix)).toHaveLength(0);
		expect(binds.first(prefix)).toBe(parsed.binds[i]);
		expect(binds.first([blocks[0], "case"])).toBe(parsed.binds[0]);
		expect(binds.first([name, "other"])).toBeUndefined();
		expect(binds.source(paths[i])[0]).toBe(parsed.binds[i]);
		expect(binds.source(paths[0])[0]).toBe(parsed.binds[0]);
	}
	expect(sourceReads).toBe(parsed.binds.length);
	expect(prefixReads).toBeGreaterThan(0);
	expect(prefixReads).toBeLessThanOrEqual(6 * blocks.length);
});
