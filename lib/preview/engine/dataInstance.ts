import {
	fieldBindType,
	fieldKindBindType,
} from "@/lib/commcare/xform/bindType";
import { PREVIEW_CAPTURE_NAME_ATTRIBUTE } from "@/lib/commcare/xform/captureUrlNode";
import {
	activityWireContent,
	CONNECT_BLOCK_SHAPES,
} from "@/lib/commcare/xform/connectActivity";
import type { XFormDataRootRuntimeAttributes } from "@/lib/commcare/xform/dataRootAttributes";
import { formMetaNames } from "@/lib/commcare/xform/metaNames";
import type { Field, Uuid } from "@/lib/domain";
import { isCaptureFieldKind } from "@/lib/domain";
import {
	FORM_METADATA_ROLES,
	type FormMetadataRole,
	isFormMetadataClock,
} from "@/lib/domain/expression/formMetadata";
import { wireTimeOfDay } from "@/lib/domain/temporalValues";
import type {
	XPathInstance,
	XPathNode,
} from "@/lib/preview/xpath/runtimeValues";
import { XPathDate, type XPathValue } from "@/lib/preview/xpath/types";
import { type CoreAnswerType, coreAnswerType } from "./answerCast";
import type { FieldTreeNode } from "./fieldTree";
import { stripIndices } from "./instancePaths";
import { previewQueryWrapperName } from "./queryWrapperName";

/** JavaRosa-shaped scalar value of one held answer, by the data type Core
 * gives its node (`answerCast.ts::coreAnswerType`, from the field's bind):
 * `XPathPathExpr.unpackValue` reads an IntegerData or DecimalData as a
 * number, a DateData or DateTimeData as a Date, every other answer as text.
 *
 * A datetime answer is held as Nova's canonical text, which carries the
 * offset of its own instant, so it reads by that offset exactly: the instant
 * Core's `DateTimeData` holds, a repeated hour's occurrence included. A date
 * answer reads as Core's `DateData` of its local midnight. A time answer
 * reads as its wall clock with no zone, as Core's `TimeData.uncast` gives it
 * (`XPathPathExpr.unpackValue` falls through to it), where storage keeps a
 * `Z` tag. */
export function answerXPathValue(
	type: CoreAnswerType,
	raw: string,
): XPathValue {
	if (raw === "") return "";
	switch (type) {
		case "int":
		case "long":
		case "decimal": {
			const numeric = Number(raw);
			// IntegerData and LongData lose the sign before XPath reads the
			// answer as a double. DecimalData retains it for division.
			if (numeric === 0 && type !== "decimal") return 0;
			return Number.isNaN(numeric) ? raw : numeric;
		}
		case "boolean":
			return raw === "1";
		case "date":
			return XPathDate.parse(raw) ?? raw;
		case "datetime":
			return XPathDate.parseExactInstant(raw) ?? raw;
		case "time":
			return wireTimeOfDay(raw);
		default:
			return raw;
	}
}

/** `answerXPathValue` for a field read by its kind alone, which is its bind
 * type for every field but a Hidden Value writing a typed property. Shared
 * by the server's committed close-condition evaluation so a numeric or
 * temporal condition cannot change meaning at the submit seam. */
export function formAnswerXPathValue(
	kind: Field["kind"],
	raw: string,
): XPathValue {
	return answerXPathValue(coreAnswerType(fieldKindBindType(kind), kind), raw);
}

/** A hidden calculation's runtime value, kept beside its answer text: Core
 * holds a calculate's number, boolean or Date as that type
 * (`Recalculate.wrapData`), never as the text Nova submits. */
export type CalculatedScalar = string | number | boolean | XPathDate;

/** Structured clone loses the Date class. App Tests also pass the checkpoint
 * through JSON, which turns non-finite numbers into null and drops the sign
 * of zero. Keep these numbers distinct from answers with the same text. */
export type CalculatedScalarSnapshot =
	| string
	| number
	| boolean
	| {
			readonly kind: "number";
			readonly value: "-0" | "Infinity" | "-Infinity" | "NaN";
	  }
	| {
			readonly kind: "date";
			readonly calendarDays: number;
			readonly timeMilliseconds: number | null;
	  };

function snapshotCalculatedScalar(
	value: CalculatedScalar,
): CalculatedScalarSnapshot {
	if (typeof value === "number") {
		if (Object.is(value, -0)) return { kind: "number", value: "-0" };
		if (Number.isFinite(value)) return value;
		if (Number.isNaN(value)) return { kind: "number", value: "NaN" };
		return { kind: "number", value: value < 0 ? "-Infinity" : "Infinity" };
	}
	return value instanceof XPathDate
		? {
				kind: "date",
				calendarDays: value.calendarDays,
				timeMilliseconds: value.timeMilliseconds,
			}
		: value;
}

function restoreCalculatedScalar(
	value: CalculatedScalarSnapshot,
): CalculatedScalar {
	if (typeof value !== "object") return value;
	return value.kind === "number"
		? Number(value.value)
		: XPathDate.fromParts(value.calendarDays, value.timeMilliseconds);
}

export interface XPathTemplateNode {
	readonly name: string;
	/** The path segment the engine keys the node's values by, where it
	 * differs from its element name: a query repeat's wrapper is named apart
	 * from its rows and keyed by the repeat's own path. */
	readonly pathName?: string;
	/** A generated duplicate sibling has its own fixed storage segment. */
	readonly fixedStorageOccurrence?: true;
	/** A physical query repeat row occupies the wrapper's slot in Nova's answer store. */
	readonly storageAtParent?: true;
	/** Count-placement query identities are elements backed by the same
	 * captured row and wrapper state as model iteration's attributes. */
	readonly parentAttribute?: "ids" | "count" | "current_index" | "id" | "index";
	/** A query repeat's wrapper, whose `@current_index` counts the relevant
	 * rows beside it. */
	readonly queryWrapper?: true;
	/** The data type Core gives the node, which decides how it reads. */
	readonly answerType: CoreAnswerType;
	readonly initialText?: string;
	/** The generated question companion's bind follows this sibling. */
	readonly relevantSibling?: string;
	readonly repeat: boolean;
	readonly children: readonly XPathTemplateNode[];
	readonly attributes?: Readonly<Record<string, string>>;
}

/**
 * Flat data store keyed by absolute path.
 * Paths: /data/field_id, /data/group_id/child_id, /data/repeat_id[0]/child_id
 *
 * Repeat cardinality is tracked EXPLICITLY in `counts`, keyed by the
 * concrete repeat container path (`/data/orders`, `/data/a[0]/b`) — never
 * derived from which value keys happen to exist. Deriving from keys broke
 * two ways: a repeat with no leaf descendants (only structural children)
 * counted 0 and went dead, and a repeat's count silently followed whatever
 * keys other operations left behind. `set` auto-extends counts from a
 * path's indexed segments so restore/rename flows that write indexed paths
 * directly keep the map consistent.
 */
export interface DataInstanceSnapshot {
	readonly values: readonly (readonly [string, string])[];
	readonly counts: readonly (readonly [string, number])[];
	readonly generatedRelevance?: readonly (readonly [string, boolean])[];
	readonly calculatedScalars: readonly (readonly [
		string,
		CalculatedScalarSnapshot,
	])[];
	readonly attributes: readonly (readonly [
		string,
		Readonly<Record<string, string>>,
	])[];
}

export class DataInstance {
	private data = new Map<string, string>();
	private counts = new Map<string, number>();
	private generatedRelevance = new Map<string, boolean>();
	/** Hidden calculations retain Core's number, boolean or Date answer type
	 * even though the UI and submission answer store use text. */
	private calculatedScalars = new Map<string, CalculatedScalar>();
	/** Per-occurrence attributes absent from Nova's authored field tree. Query-
	 * bound repeats use these for the JavaRosa-created `@id` and `@index`
	 * values on each materialized iteration. */
	private elementAttributes = new Map<
		string,
		Readonly<Record<string, string>>
	>();
	private metadataTemplate?: XPathTemplateNode;
	private xpathTemplate: readonly XPathTemplateNode[] = [];
	private activityShapes = new Map<
		string,
		(typeof CONNECT_BLOCK_SHAPES)[keyof typeof CONNECT_BLOCK_SHAPES]
	>();
	private boundActivityLeaves = new Set<string>();
	private countCarrierPaths = new Set<string>();

	hasCountCarrier(path: string): boolean {
		return this.countCarrierPaths.has(stripIndices(path));
	}

	/** Every generated element inherits its activity's relevance at this particular repeat row. */
	addActivityRelevance(relevance: Map<string, boolean>): void {
		if (!this.activityShapes.size) return;
		for (const [path, shown] of relevance) {
			const shape = this.activityShapes.get(stripIndices(path));
			if (!shape) continue;
			const block = `${path}/${shape.element}`;
			relevance.set(block, shown);
			for (const leaf of shape.leaves) relevance.set(`${block}/${leaf}`, shown);
		}
	}

	hasActivities(): boolean {
		return this.activityShapes.size > 0;
	}

	hasActivityCalculation(path: string): boolean {
		return this.boundActivityLeaves.has(stripIndices(path));
	}
	/** The index-free paths of the query repeats, whose wrappers hold
	 * `@ids`, `@count` and the computed `@current_index`. */
	private queryRepeatPaths = new Set<string>();
	private rootAttributes: Readonly<Record<string, string>>;

	get rootName(): string {
		return this.name;
	}

	get rootPath(): string {
		return `/${this.rootName}`;
	}

	constructor(
		rootAttributes: XFormDataRootRuntimeAttributes | undefined = undefined,
		private name = "data",
	) {
		this.rootAttributes = rootAttributes ? { ...rootAttributes } : {};
	}

	/** Exact live topology, including zero-row repeats and query row identities.
	 * This is an entry checkpoint, never a projection of final form answers. */
	checkpoint(): DataInstanceSnapshot {
		return structuredClone({
			values: [...this.data],
			calculatedScalars: [...this.calculatedScalars].map(
				([path, value]) => [path, snapshotCalculatedScalar(value)] as const,
			),
			counts: [...this.counts],
			attributes: [...this.elementAttributes],
			...(this.generatedRelevance.size > 0 && {
				generatedRelevance: [...this.generatedRelevance],
			}),
		});
	}

	restoreCheckpoint(snapshot: DataInstanceSnapshot): void {
		this.data = new Map(snapshot.values);
		this.calculatedScalars = new Map(
			snapshot.calculatedScalars.map(([path, value]) => [
				path,
				restoreCalculatedScalar(value),
			]),
		);
		this.counts = new Map(snapshot.counts);
		this.generatedRelevance = new Map(snapshot.generatedRelevance);
		this.elementAttributes = new Map(structuredClone(snapshot.attributes));
	}

	setRoot(
		rootName: string,
		rootAttributes: XFormDataRootRuntimeAttributes,
	): void {
		this.name = rootName;
		this.rootAttributes = { ...rootAttributes };
	}

	/** Refresh authored topology without resetting live answers or repeat
	 * counts. `bindTypeOf` is the bind the XForm emitter writes for a field
	 * (`bindType.ts::fieldBindType`), whose Hidden Value type reads the
	 * property the field's answer is saved to. */
	refreshTemplate(
		tree: readonly FieldTreeNode[],
		bindTypeOf: FieldBindTypeOf = kindBindType,
		countCarriers: ReadonlyMap<Uuid, string> = new Map(),
	): void {
		this.xpathTemplate = xpathTemplateFromFields(
			tree,
			bindTypeOf,
			countCarriers,
		);
		const previousCounts = this.countCarrierPaths;
		this.countCarrierPaths = new Set();
		const priorActivityLeaves = this.boundActivityLeaves;
		this.activityShapes.clear();
		this.boundActivityLeaves = new Set();
		this.queryRepeatPaths = new Set();
		const walk = (nodes: readonly FieldTreeNode[], prefix: string): void => {
			for (const node of nodes) {
				const path = `${prefix}/${node.field.id}`;
				const carrier = countCarriers.get(node.field.uuid);
				if (carrier !== undefined)
					this.countCarrierPaths.add(`${prefix}/${carrier}`);
				if (node.field.kind === "connect_activity") {
					const content = activityWireContent(node.field.activity);
					const shape = CONNECT_BLOCK_SHAPES[content.block];
					this.activityShapes.set(path, shape);
					for (const { leaf, expression } of content.calculations)
						if (expression)
							this.boundActivityLeaves.add(`${path}/${shape.element}/${leaf}`);
				}
				if (
					node.field.kind === "repeat" &&
					node.field.repeat_mode === "query_bound"
				)
					this.queryRepeatPaths.add(path);
				walk(node.children ?? [], path);
			}
		};
		walk(tree, this.rootPath);
		if (priorActivityLeaves.size > 0 || previousCounts.size > 0) {
			for (const path of this.data.keys()) {
				const leaf = stripIndices(path);
				if (
					(priorActivityLeaves.has(leaf) &&
						!this.boundActivityLeaves.has(leaf)) ||
					(previousCounts.has(leaf) && !this.countCarrierPaths.has(leaf))
				)
					this.delete(path);
			}
		}
	}

	/** The rows of a repeat that are relevant: a query wrapper's
	 * `@current_index`. Model iteration calculates it as `count(<rows>)` and
	 * the count placement's position node as `count(../item)`, and Core drops
	 * a row that is not relevant from that nodeset
	 * (`XPathLazyNodeset.java::performEvaluation`). */
	relevantRowCount(
		repeatPath: string,
		isRelevant: (path: string) => boolean,
	): number {
		let rows = 0;
		for (let index = 0; index < this.getRepeatCount(repeatPath); index++)
			if (isRelevant(`${repeatPath}[${index}]`)) rows += 1;
		return rows;
	}

	/** Initialize from a field tree, creating an entry for each non-structural field. */
	initFromFields(
		tree: FieldTreeNode[],
		prefix = this.rootPath,
		bindTypeOf: FieldBindTypeOf = kindBindType,
		countCarriers?: ReadonlyMap<Uuid, string>,
	): void {
		if (prefix === this.rootPath) {
			this.refreshTemplate(tree, bindTypeOf, countCarriers);
		}
		for (const node of tree) {
			const f = node.field;
			const path = `${prefix}/${f.id}`;

			if (f.kind === "group" || f.kind === "section") {
				// Groups and sections don't have values — recurse into children
				if (node.children) this.initFromFields(node.children, path, bindTypeOf);
			} else if (f.kind === "repeat") {
				// The template supplies fields for a future insert. It is not a submitted row.
				this.counts.set(path, 0);
				if (node.children)
					this.initFromFields(node.children, `${path}[0]`, bindTypeOf);
			} else {
				// Installing the template must not grow the repeats containing this leaf.
				this.data.set(path, "");
			}
		}
	}

	/** Add the same generated metadata subtree that HQ appends to the form. */
	setFormMetadata(
		withLocation: boolean,
		values: Readonly<Partial<Record<FormMetadataRole, string>>>,
	): void {
		this.metadataTemplate = withLocation
			? META_WITH_LOCATION_TEMPLATE
			: META_TEMPLATE;
		for (const [role, value] of Object.entries(values))
			this.set(this.formMetadataPath(role as FormMetadataRole), value);
		if (!withLocation) this.delete(this.formMetadataPath("location"));
	}

	formMetadataPath(role: FormMetadataRole): string {
		return `${this.rootPath}/meta/${formMetaNames[role]}`;
	}

	/** Structural view consumed by the nodeset-aware XPath evaluator. */
	asXPathInstance(
		isRelevant: (path: string) => boolean = () => true,
	): XPathInstance {
		return new FormXPathInstance(
			this,
			this.metadataTemplate === undefined
				? this.xpathTemplate
				: [...this.xpathTemplate, this.metadataTemplate],
			isRelevant,
			this.rootAttributes,
			false,
		);
	}

	asDeviceXPathInstance(
		template: readonly XPathTemplateNode[],
		isRelevant: (path: string) => boolean,
	): XPathInstance & { contextAt(path: string): XPathNode | undefined } {
		return new FormXPathInstance(
			this,
			template,
			isRelevant,
			this.rootAttributes,
			true,
		);
	}

	get(path: string): string | undefined {
		return this.data.get(path);
	}

	set(path: string, value: string, calculatedScalar?: CalculatedScalar): void {
		this.data.set(path, value);
		if (calculatedScalar === undefined) this.calculatedScalars.delete(path);
		else this.calculatedScalars.set(path, calculatedScalar);
		this.extendCountsFor(path);
	}

	calculatedScalar(path: string): CalculatedScalar | undefined {
		return this.calculatedScalars.get(path);
	}

	has(path: string): boolean {
		return this.data.has(path);
	}

	/** Drop a path's value — and, if the path is a repeat container, its
	 *  instance count. Used when a field is retyped (its old value is stale
	 *  under the new kind) or removed remotely, so a later re-seed at the
	 *  same path starts empty rather than resurfacing the old answer. */
	delete(path: string): void {
		this.data.delete(path);
		this.calculatedScalars.delete(path);
		this.counts.delete(path);
		this.elementAttributes.delete(path);
		this.generatedRelevance.delete(path);
	}

	setGeneratedRelevance(path: string, relevant: boolean): void {
		this.generatedRelevance.set(path, relevant);
	}

	isGeneratedRelevant(path: string): boolean {
		return this.generatedRelevance.get(path) !== false;
	}

	/** Replace the runtime attributes for one concrete element occurrence. */
	setElementAttributes(
		path: string,
		attributes: Readonly<Record<string, string>>,
	): void {
		this.elementAttributes.set(path, { ...attributes });
	}

	elementAttributesAt(path: string): Readonly<Record<string, string>> {
		return this.elementAttributes.get(path) ?? {};
	}

	/** Register an empty template for a repeat added in the Builder. */
	ensureRepeat(repeatPath: string): void {
		if (!this.counts.has(repeatPath)) this.counts.set(repeatPath, 0);
	}

	/** Insert an empty copy of the authored subtree. Nested repeats keep
	 * their templates until their own binding or a worker inserts a row. */
	addRepeatInstance(repeatPath: string): number {
		const count = this.getRepeatCount(repeatPath);
		const newIndex = count;

		const templatePrefix = `${repeatPath}[0]/`;
		for (const [key] of this.data) {
			if (!key.startsWith(templatePrefix)) continue;
			const suffix = key.slice(templatePrefix.length);
			// Skip keys inside nested instances >= 1 — template shape only.
			if (/\[[1-9]\d*\]/.test(suffix)) continue;
			this.data.set(`${repeatPath}[${newIndex}]/${suffix}`, "");
		}
		// A new copy never inherits another row’s inner memberships.
		for (const key of [...this.counts.keys()]) {
			if (!key.startsWith(templatePrefix)) continue;
			const suffix = key.slice(templatePrefix.length);
			if (/\[[1-9]\d*\]/.test(suffix)) continue;
			this.counts.set(`${repeatPath}[${newIndex}]/${suffix}`, 0);
		}

		this.counts.set(repeatPath, newIndex + 1);
		return newIndex;
	}

	/** Remove a repeat instance and renumber higher indices. */
	removeRepeatInstance(repeatPath: string, index: number): void {
		const count = this.getRepeatCount(repeatPath);
		if (!Number.isInteger(index) || index < 0 || index >= count) return;
		if (count === 1) {
			this.setRepeatCount(repeatPath, 0);
			return;
		}

		// Remove value + nested-count keys for this index
		const prefix = `${repeatPath}[${index}]/`;
		for (const key of [...this.data.keys()]) {
			if (key.startsWith(prefix)) {
				this.data.delete(key);
				this.calculatedScalars.delete(key);
			}
		}
		for (const key of [...this.counts.keys()]) {
			if (key.startsWith(prefix)) this.counts.delete(key);
		}
		for (const key of [...this.elementAttributes.keys()]) {
			if (key === prefix.slice(0, -1) || key.startsWith(prefix)) {
				this.elementAttributes.delete(key);
			}
		}

		for (const key of this.generatedRelevance.keys())
			if (key.startsWith(prefix)) this.generatedRelevance.delete(key);

		// Renumber higher indices
		for (let i = index + 1; i < count; i++) {
			const oldPrefix = `${repeatPath}[${i}]/`;
			const newPrefix = `${repeatPath}[${i - 1}]/`;
			for (const key of [...this.data.keys()]) {
				if (key.startsWith(oldPrefix)) {
					const suffix = key.slice(oldPrefix.length);
					const value = this.data.get(key) ?? "";
					const scalar = this.calculatedScalars.get(key);
					this.data.delete(key);
					this.calculatedScalars.delete(key);
					this.set(newPrefix + suffix, value, scalar);
				}
			}
			for (const key of [...this.counts.keys()]) {
				if (key.startsWith(oldPrefix)) {
					const suffix = key.slice(oldPrefix.length);
					const nested = this.counts.get(key) ?? 1;
					this.counts.delete(key);
					this.counts.set(newPrefix + suffix, nested);
				}
			}
			for (const key of [...this.elementAttributes.keys()]) {
				const oldElementPath = oldPrefix.slice(0, -1);
				if (key !== oldElementPath && !key.startsWith(oldPrefix)) continue;
				const suffix = key.slice(oldElementPath.length);
				const attributes = this.elementAttributes.get(key) ?? {};
				this.elementAttributes.delete(key);
				this.elementAttributes.set(newPrefix.slice(0, -1) + suffix, attributes);
			}
			for (const [key, relevant] of this.generatedRelevance) {
				if (!key.startsWith(oldPrefix)) continue;
				this.generatedRelevance.delete(key);
				this.generatedRelevance.set(
					newPrefix + key.slice(oldPrefix.length),
					relevant,
				);
			}
		}

		this.counts.set(repeatPath, count - 1);
	}

	/** Live instance count for a repeat container path. Zero for paths
	 *  that aren't registered repeats. */
	getRepeatCount(repeatPath: string): number {
		return this.counts.get(repeatPath) ?? 0;
	}

	/** Set membership without dropping the template needed for later inserts. */
	setRepeatCount(repeatPath: string, target: number): void {
		if (!Number.isSafeInteger(target) || target < 0) {
			throw new Error("Repeat count must be a nonnegative safe integer.");
		}
		let current = this.getRepeatCount(repeatPath);
		if (target === 0) {
			const firstPrefix = `${repeatPath}[0]/`;
			for (const key of [...this.data.keys()]) {
				if (!key.startsWith(`${repeatPath}[`)) continue;
				this.calculatedScalars.delete(key);
				if (key.startsWith(firstPrefix)) this.data.set(key, "");
				else this.data.delete(key);
			}
			for (const key of [...this.counts.keys()]) {
				if (key === repeatPath || !key.startsWith(`${repeatPath}[`)) continue;
				if (key.startsWith(firstPrefix)) this.counts.set(key, 0);
				else this.counts.delete(key);
			}
			for (const key of [...this.elementAttributes.keys()]) {
				if (key.startsWith(`${repeatPath}[`)) {
					this.elementAttributes.delete(key);
				}
			}
			for (const key of this.generatedRelevance.keys())
				if (key.startsWith(`${repeatPath}[`))
					this.generatedRelevance.delete(key);
			this.counts.set(repeatPath, 0);
			return;
		}
		while (current < target) {
			this.addRepeatInstance(repeatPath);
			current += 1;
		}
		while (current > target) {
			this.removeRepeatInstance(repeatPath, current - 1);
			current -= 1;
		}
	}

	/** Move a key — its value and/or its repeat count — to a new path.
	 *  The old key is deleted so index-free reads can't resurrect the
	 *  pre-rename value. */
	rename(from: string, to: string): void {
		this.renameMany([{ from, to }]);
	}

	/**
	 * Atomically move a batch of value/count keys.
	 *
	 * Every source is snapshotted and removed before any destination is
	 * written. That ordering preserves swaps and chains (`a→b`, `b→c`) from
	 * the same authored mutation batch; sequential `rename` calls would let
	 * the first write overwrite the second move's source.
	 */
	renameMany(moves: ReadonlyArray<{ from: string; to: string | null }>): void {
		const snapshots = moves.map(({ from, to }) => ({
			from,
			to,
			hasData: this.data.has(from),
			value: this.data.get(from) ?? "",
			scalar: this.calculatedScalars.get(from),
			count: this.counts.get(from),
			attributes: this.elementAttributes.get(from),
			relevance: this.generatedRelevance.get(from),
		}));
		for (const { from } of snapshots) {
			this.data.delete(from);
			this.calculatedScalars.delete(from);
			this.counts.delete(from);
			this.elementAttributes.delete(from);
			this.generatedRelevance.delete(from);
		}
		for (const {
			to,
			hasData,
			value,
			scalar,
			count,
			attributes,
			relevance,
		} of snapshots) {
			if (to === null) continue;
			if (hasData) this.set(to, value, scalar);
			if (count !== undefined) this.counts.set(to, count);
			if (relevance !== undefined) this.generatedRelevance.set(to, relevance);
			if (attributes !== undefined) {
				this.elementAttributes.set(to, attributes);
			}
		}
	}

	/** Get all entries (for debugging). */
	entries(): [string, string][] {
		return [...this.data.entries()];
	}

	/** Values addressable by the XPath worker, including runtime attributes. A
	 * calculated Date is named by its answer text, which changes exactly when
	 * the held value does; its value itself crosses through the node. */
	xpathValueEntries(
		isRelevant: (path: string) => boolean = () => true,
	): [string, string | number | boolean][] {
		return [
			...[...this.data].map(
				([path, raw]): [string, string | number | boolean] => {
					const scalar = this.calculatedScalars.get(path);
					return [
						path,
						scalar === undefined || scalar instanceof XPathDate ? raw : scalar,
					];
				},
			),
			...[...this.elementAttributes.entries()].flatMap(([path, attributes]) =>
				Object.entries(attributes).map(
					([name, value]) => [`${path}/@${name}`, value] as [string, string],
				),
			),
			...[...this.elementAttributes.keys()].flatMap(
				(path): [string, string][] =>
					this.isQueryWrapperPath(path)
						? [
								[
									`${path}/@current_index`,
									String(this.relevantRowCount(path, isRelevant)),
								],
							]
						: [],
			),
		];
	}

	/** Whether a concrete path is a query repeat's wrapper (the repeat's own
	 * path, never one of its rows). */
	isQueryWrapperPath(path: string): boolean {
		return !path.endsWith("]") && this.queryRepeatPaths.has(stripIndices(path));
	}

	/** Repeat cardinality is topology even when the retained `[0]` template
	 * values make a zero-row repeat's value-key set look unchanged. */
	xpathRepeatCountEntries(): [string, number][] {
		return [...this.counts.entries()];
	}

	/** Grow every repeat count along a path's indexed segments so the map
	 *  admits the instance the path names — `/data/a[2]/b[1]/c` implies at
	 *  least 3 instances of `/data/a` and 2 of `/data/a[2]/b`. */
	private extendCountsFor(path: string): void {
		let rest = path;
		let prefix = "";
		for (;;) {
			const open = rest.indexOf("[");
			if (open === -1) return;
			const close = rest.indexOf("]", open);
			if (close === -1) return;
			const repeatPath = prefix + rest.slice(0, open);
			const index = Number.parseInt(rest.slice(open + 1, close), 10);
			if (Number.isInteger(index)) {
				const current = this.counts.get(repeatPath) ?? 0;
				if (index + 1 > current) this.counts.set(repeatPath, index + 1);
			}
			prefix += rest.slice(0, close + 1);
			rest = rest.slice(close + 1);
		}
	}
}

/** The bind a field's node takes. */
export type FieldBindTypeOf = (
	field: Field,
) => ReturnType<typeof fieldBindType>;

/** A field's bind with no case write to read: its kind's. */
function kindBindType(field: Field): ReturnType<typeof fieldBindType> {
	return fieldBindType(field, [], []);
}

function activityChildren(
	field: Extract<Field, { kind: "connect_activity" }>,
): readonly XPathTemplateNode[] {
	const content = activityWireContent(field.activity);
	const shape = CONNECT_BLOCK_SHAPES[content.block];
	return [
		{
			name: shape.element,
			answerType: "untyped",
			repeat: false,
			attributes: { id: field.id },
			children: shape.leaves.map((leaf) => ({
				name: leaf,
				answerType: "untyped",
				repeat: false,
				children: [],
				initialText: content.texts[leaf] ?? "",
			})),
		},
	];
}

function xpathTemplateFromFields(
	tree: readonly FieldTreeNode[],
	bindTypeOf: FieldBindTypeOf,
	countCarriers: ReadonlyMap<Uuid, string>,
): readonly XPathTemplateNode[] {
	return tree.flatMap((node): XPathTemplateNode[] => {
		const query =
			node.field.kind === "repeat" && node.field.repeat_mode === "query_bound";
		const own: XPathTemplateNode = {
			name: node.field.id,
			answerType: coreAnswerType(bindTypeOf(node.field), node.field.kind),
			repeat: node.field.kind === "repeat",
			children:
				node.field.kind === "connect_activity"
					? activityChildren(node.field)
					: xpathTemplateFromFields(
							node.children ?? [],
							bindTypeOf,
							countCarriers,
						),
			...(query ? { attributes: { id: "", index: "" } } : {}),
			...(isCaptureFieldKind(node.field.kind) && {
				attributes: { [PREVIEW_CAPTURE_NAME_ATTRIBUTE]: "" },
			}),
		};
		if (!query) {
			const carrier = countCarriers.get(node.field.uuid);
			return carrier === undefined
				? [own]
				: [
						own,
						{ name: carrier, answerType: "int", repeat: false, children: [] },
					];
		}
		return [
			{
				name: previewQueryWrapperName(node.field.id),
				pathName: node.field.id,
				queryWrapper: true,
				answerType: "untyped",
				repeat: false,
				children: [],
				attributes: { ids: "", count: "", current_index: "" },
			},
			own,
		];
	});
}

function formMetadataTemplate(withLocation: boolean): XPathTemplateNode {
	return {
		name: "meta",
		answerType: "untyped",
		repeat: false,
		children: FORM_METADATA_ROLES.filter(
			(role) => withLocation || role !== "location",
		).map((role) => ({
			name: formMetaNames[role],
			answerType: isFormMetadataClock(role) ? "datetime" : "untyped",
			repeat: false,
			children: [],
		})),
	};
}
const META_TEMPLATE = formMetadataTemplate(false);
const META_WITH_LOCATION_TEMPLATE = formMetadataTemplate(true);

class FormXPathInstance implements XPathInstance {
	readonly id = null;
	private readonly rootNode: FormXPathNode;

	constructor(
		readonly data: DataInstance,
		template: readonly XPathTemplateNode[],
		readonly relevance: (path: string) => boolean,
		rootAttributes: Readonly<Record<string, string>>,
		readonly physicalPaths = false,
	) {
		this.rootNode = new FormXPathNode({
			instance: this,
			name: "",
			path: "/",
			multiplicity: 0,
			children: [
				{
					name: data.rootName,
					answerType: "untyped",
					repeat: false,
					children: template,
					attributes: rootAttributes,
				},
			],
		});
	}

	root(): XPathNode {
		return this.rootNode;
	}

	contextAt(path: string): XPathNode | undefined {
		return this.rootNode.atStoragePath(path);
	}
}

class FormXPathNode implements XPathNode {
	readonly instanceId = null;
	readonly kind = "element" as const;
	readonly name: string;
	readonly path: string;
	readonly storagePath: string;
	readonly multiplicity: number;
	private readonly instance: FormXPathInstance;
	private readonly template?: XPathTemplateNode;
	private readonly childTemplates: readonly XPathTemplateNode[];
	private readonly duplicateChildNames: ReadonlySet<string>;
	private readonly attributeSpecs: Readonly<Record<string, string>>;
	private readonly parentNode?: FormXPathNode;

	constructor(args: {
		instance: FormXPathInstance;
		name: string;
		path: string;
		storagePath?: string;
		multiplicity: number;
		template?: XPathTemplateNode;
		children?: readonly XPathTemplateNode[];
		attributes?: Readonly<Record<string, string>>;
		parent?: FormXPathNode;
	}) {
		this.instance = args.instance;
		this.name = args.name;
		this.path = args.path;
		this.storagePath = args.storagePath ?? args.path;
		this.multiplicity = args.multiplicity;
		this.template = args.template;
		this.childTemplates = args.children ?? args.template?.children ?? [];
		this.duplicateChildNames = args.instance.physicalPaths
			? duplicateTemplateNames(this.childTemplates)
			: EMPTY_DUPLICATE_CHILD_NAMES;
		this.attributeSpecs = args.attributes ?? args.template?.attributes ?? {};
		this.parentNode = args.parent;
	}

	value(): XPathValue {
		if (this.template === undefined || this.childTemplates.length > 0)
			return "";
		const attribute = this.template.parentAttribute;
		const raw =
			(attribute === undefined
				? this.instance.data.get(this.storagePath)
				: this.parentNode?.attributeValue(attribute)) ??
			this.template.initialText ??
			"";
		return (
			this.instance.data.calculatedScalar(this.storagePath) ??
			answerXPathValue(this.template.answerType, raw)
		);
	}

	parent(): XPathNode | undefined {
		return this.parentNode;
	}

	children(name?: string): readonly XPathNode[] {
		return this.childNodes(name, false);
	}

	private childNodes(
		name: string | undefined,
		schemaOnly: boolean,
	): FormXPathNode[] {
		const result: FormXPathNode[] = [];
		const positions =
			this.duplicateChildNames.size > 0 ? new Map<string, number>() : undefined;
		for (const template of this.childTemplates) {
			if (name !== undefined && name !== "*" && template.name !== name)
				continue;
			const valuePath = template.storageAtParent
				? this.storagePath
				: joinInstancePath(
						this.storagePath,
						template.pathName ?? template.name,
					);
			const count =
				template.repeat && !schemaOnly
					? this.instance.data.getRepeatCount(valuePath)
					: 1;
			for (let index = 0; index < count; index += 1) {
				const duplicated = this.duplicateChildNames.has(template.name);
				const position = duplicated
					? (positions?.get(template.name) ?? 0)
					: index;
				result.push(
					this.childNode(template, valuePath, {
						physical: template.repeat || duplicated ? position : undefined,
						storage: template.repeat
							? index
							: duplicated && !template.fixedStorageOccurrence
								? position
								: undefined,
					}),
				);
				if (duplicated) positions?.set(template.name, position + 1);
			}
		}
		return result;
	}

	templateChildren(name?: string): readonly XPathNode[] {
		return this.childNodes(name, true);
	}

	attributes(name?: string): readonly XPathNode[] {
		const names = this.instance.physicalPaths
			? Object.keys(this.attributeSpecs)
			: [
					...new Set([
						...Object.keys(this.attributeSpecs),
						...Object.keys(
							this.instance.data.elementAttributesAt(this.storagePath),
						),
						...(this.template?.queryWrapper ? ["current_index"] : []),
					]),
				];
		return names
			.filter((attributeName) =>
				name === undefined || name === "*" ? true : attributeName === name,
			)
			.map(
				(attributeName) =>
					new FormXPathAttributeNode({
						parent: this,
						name: attributeName,
						value:
							this.instance.data.calculatedScalar(
								`${this.storagePath}/@${attributeName}`,
							) ??
							this.attributeValue(attributeName) ??
							"",
					}),
			);
	}

	private attributeValue(name: string): string | undefined {
		if (name === "current_index" && this.template?.queryWrapper)
			return String(
				this.instance.data.relevantRowCount(
					this.storagePath,
					this.instance.relevance,
				),
			);
		return (
			this.instance.data.get(`${this.storagePath}/@${name}`) ??
			this.instance.data.elementAttributesAt(this.storagePath)[name] ??
			this.attributeSpecs[name]
		);
	}

	atStoragePath(path: string): XPathNode | undefined {
		if (this.storagePath === path) return this;
		if (path.startsWith(`${this.storagePath}/@`))
			return this.attributes(path.slice(this.storagePath.length + 2))[0];
		if (
			this.storagePath !== "/" &&
			!path.startsWith(`${this.storagePath}/`) &&
			!path.startsWith(`${this.storagePath}[`)
		)
			return undefined;
		for (const child of this.childNodes(undefined, false)) {
			const found = child.atStoragePath(path);
			if (found !== undefined) return found;
		}
		return undefined;
	}

	templateAttributes(name?: string): readonly XPathNode[] {
		return this.attributes(name);
	}

	hasChildTemplate(name?: string): boolean {
		return this.childTemplates.some(
			(template) =>
				name === undefined || name === "*" || template.name === name,
		);
	}

	hasAttributeTemplate(name?: string): boolean {
		return Object.keys(this.attributeSpecs).some(
			(attributeName) =>
				name === undefined || name === "*" || attributeName === name,
		);
	}

	isRelevant(): boolean {
		const sibling = this.template?.relevantSibling;
		const path =
			sibling === undefined || this.parentNode === undefined
				? this.storagePath
				: joinInstancePath(this.parentNode.storagePath, sibling);
		if (this.path === "/") return true;
		return (
			this.instance.relevance(path) &&
			this.instance.data.isGeneratedRelevant(this.storagePath) &&
			(!this.instance.physicalPaths || this.parentNode?.isRelevant() !== false)
		);
	}

	private childNode(
		template: XPathTemplateNode,
		valuePath: string,
		index: { readonly physical?: number; readonly storage?: number },
	): FormXPathNode {
		const path = this.instance.physicalPaths
			? joinInstancePath(this.path, template.name)
			: valuePath;
		return new FormXPathNode({
			instance: this.instance,
			name: template.name,
			path: index.physical === undefined ? path : `${path}[${index.physical}]`,
			storagePath:
				index.storage === undefined
					? valuePath
					: `${valuePath}[${index.storage}]`,
			multiplicity: index.physical ?? 0,
			template,
			parent: this,
		});
	}
}

const EMPTY_DUPLICATE_CHILD_NAMES: ReadonlySet<string> = new Set();

const duplicateNamesByTemplate = new WeakMap<
	readonly XPathTemplateNode[],
	ReadonlySet<string>
>();

/** JavaRosa numbers siblings with the same local name even when no repeat
 * control owns them. HQ can append these alongside authored case blocks. */
function duplicateTemplateNames(
	nodes: readonly XPathTemplateNode[],
): ReadonlySet<string> {
	const known = duplicateNamesByTemplate.get(nodes);
	if (known !== undefined) return known;
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const { name } of nodes) {
		if (seen.has(name)) duplicates.add(name);
		seen.add(name);
	}
	duplicateNamesByTemplate.set(nodes, duplicates);
	return duplicates;
}

function joinInstancePath(parent: string, name: string): string {
	return parent === "/" ? `/${name}` : `${parent}/${name}`;
}

class FormXPathAttributeNode implements XPathNode {
	readonly instanceId = null;
	readonly kind = "attribute" as const;
	readonly multiplicity = 0;
	readonly name: string;
	readonly path: string;
	private readonly parentNode: FormXPathNode;
	private readonly scalar: XPathValue;

	constructor(args: {
		readonly parent: FormXPathNode;
		readonly name: string;
		readonly value: XPathValue;
	}) {
		this.parentNode = args.parent;
		this.name = args.name;
		this.path = `${args.parent.path}/@${args.name}`;
		this.scalar = args.value;
	}

	value(): XPathValue {
		return this.scalar;
	}

	parent(): XPathNode {
		return this.parentNode;
	}

	children(): readonly XPathNode[] {
		return [];
	}

	attributes(): readonly XPathNode[] {
		return [];
	}

	templateChildren(): readonly XPathNode[] {
		return [];
	}

	templateAttributes(): readonly XPathNode[] {
		return [];
	}

	hasChildTemplate(): boolean {
		return false;
	}

	hasAttributeTemplate(): boolean {
		return false;
	}

	isRelevant(): boolean {
		return this.parentNode.isRelevant();
	}
}
