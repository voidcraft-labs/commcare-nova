// components/builder/case-list-config/tile/TileGroupingSection.tsx
//
// Grouping, on the tile canvas: show the cases that share a connection
// together, under one heading drawn from the first of them.
//
// Three things this surface has to say out loud, because none is
// visible from the arrangement:
//
//   1. **A group is one choice.** Web Apps keeps only the group's first
//      case in the rendered collection
//      (`views.js::CaseTileGroupedListView.initialize`), so the rows
//      beneath the heading carry no id and no handler and choosing
//      anywhere in the group opens that first case. Nova shows what the
//      device does rather than inventing per-row selection.
//   2. **Cases with no such connection land in one group.** The device
//      evaluates the connection to the empty string for them and treats
//      it as an ordinary key, so they cluster together. Which cases
//      those are is stored data, not document structure, so the commit
//      gate cannot speak to it: the surface MEASURES it and states the
//      consequence instead (`docs/architecture/contracts.md`
//      § What the commit gate may read). Measured, measured zero, and
//      not-yet-known stay three different sentences.
//   3. **On Android, a form left unfinished for a case with no such
//      connection can't be opened again.** It is CommCare's own reader of
//      the saved session, the same for an app made in CommCare HQ
//      (`tileModel.ts::groupingReopenNotice` holds the sentence and why),
//      said only where the app runs on Android. That Android shows every
//      case as its own tile is the `tile-grouping` platform note.
//
"use client";

import { useId, useRef, useState } from "react";
import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";
import { Field, FieldDescription, FieldLabel } from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import { useDeclaredPlatforms } from "@/lib/doc/hooks/useDeclaredPlatforms";
import { useOwnerPlatformFeatures } from "@/lib/doc/hooks/usePlatformNotes";
import {
	type CaseListConfig,
	type CaseTileGrouping,
	type CaseTileLayout,
	type CaseType,
	caseTileGroupingIdentifierSchema,
	caseTileHeaderRowsSchema,
	orderedColumns,
	type TileCell,
	tileCellFor,
	tileConnectionNeedsWebApps,
	tileGroupHeaderRowChoices,
	type Uuid,
} from "@/lib/domain";
import type {
	CaseTileConnectionPredicate,
	CaseTileConnectionTest,
} from "@/lib/domain/caseTileConnectionTest";
import { useMissingConnectionCount } from "@/lib/preview/hooks/useCaseDataBinding";
import { PlatformNoteRow } from "../../shared/PlatformNoteRow";
import { PositionOperand, TileConnectionTest } from "./TileConnectionTest";
import { groupingReopenNotice } from "./tileModel";

/** What a new grouping starts as: the connection nearly every case list
 *  means, and the shallowest heading its tile can carry. */
const DEFAULT_CONNECTION = "parent";

export function TileGroupingSection({
	moduleUuid,
	config,
	tile,
	caseType,
	appId,
	onGroupingChange,
}: {
	readonly moduleUuid: Uuid;
	readonly config: CaseListConfig;
	readonly tile: CaseTileLayout;
	readonly caseType: CaseType | undefined;
	readonly appId: string;
	readonly onGroupingChange: (next: CaseTileGrouping | undefined) => void;
}) {
	const grouping = tile.grouping;
	const platforms = useDeclaredPlatforms();
	const noteFeatures = useOwnerPlatformFeatures(
		{ kind: "module", moduleUuid },
		["tile-grouping"],
	);
	// The cells the tile SHOWS. `tileCellFor` is the one decision about
	// that, shared with both emitters: a hidden, order-driving column
	// keeps a stored cell but is not on the tile, so it must not widen
	// this arithmetic either.
	const cells: TileCell[] = [];
	for (const column of orderedColumns(config, "list")) {
		const cell = tileCellFor(column, tile);
		if (cell === undefined) continue;
		cells.push(cell);
	}
	const choices = tileGroupHeaderRowChoices(cells);
	const groupingKeyId = useId();
	const reopenNotice = groupingReopenNotice(grouping, platforms);
	const connection =
		grouping?.identifier === "*" ? "matching" : grouping?.identifier;

	return (
		<div className="space-y-3">
			<ToggleRow
				label="Group cases by a connection"
				description="Connected cases appear together under one heading."
				checked={grouping !== undefined}
				onChange={(on) =>
					onGroupingChange(
						on
							? {
									identifier: DEFAULT_CONNECTION,
									headerRows: choices[0] ?? 1,
								}
							: undefined,
					)
				}
			/>
			{grouping !== undefined && (
				<div className="space-y-4 rounded-lg border border-white/[0.04] bg-nova-deep/30 px-3 py-3">
					<ConnectionNameField
						value={grouping.identifier}
						caseType={caseType}
						includesAndroid={platforms.includes("android")}
						onCommit={(identifier) =>
							onGroupingChange({ ...grouping, identifier })
						}
					/>
					<Field>
						<FieldLabel htmlFor={groupingKeyId}>Group by</FieldLabel>
						<Select
							value={grouping.key ?? "case"}
							onValueChange={(key) => {
								if (
									key !== "case" &&
									key !== "case-type" &&
									key !== "relationship"
								)
									return;
								onGroupingChange({
									...grouping,
									key: key === "case" ? undefined : key,
								});
							}}
						>
							<SelectTrigger
								id={groupingKeyId}
								aria-label="Group by"
								className="h-11 w-full"
							>
								<SelectValue>
									{grouping.key === "case-type"
										? "Connected case type"
										: grouping.key === "relationship"
											? "Connection kind"
											: "Connected case"}
								</SelectValue>
							</SelectTrigger>
							<SelectContent align="start">
								<SelectItem value="case">Connected case</SelectItem>
								<SelectItem value="case-type">Connected case type</SelectItem>
								<SelectItem value="relationship">Connection kind</SelectItem>
							</SelectContent>
						</Select>
					</Field>
					{grouping.predicates?.map((predicate, index) => {
						const predicates = grouping.predicates ?? [];
						const replace = (next: CaseTileConnectionPredicate | undefined) => {
							const updated = predicates.toSpliced(
								index,
								1,
								...(next === undefined ? [] : [next]),
							);
							onGroupingChange({
								...grouping,
								predicates: updated.length ? updated : undefined,
							});
						};
						return predicate.kind === "position" ||
							predicate.kind === "each-position" ||
							predicate.kind === "calculate-position" ? (
							<TileConnectionPosition
								// biome-ignore lint/suspicious/noArrayIndexKey: Filters are edited at the same ordered position.
								key={index}
								selection={predicate}
								onChange={replace}
							/>
						) : (
							<TileConnectionTest
								// biome-ignore lint/suspicious/noArrayIndexKey: Typing changes the filter without moving it.
								key={index}
								value={predicate}
								onChange={replace}
							/>
						);
					})}
					<TileConnectionTest
						value={grouping.test}
						onChange={(test) => onGroupingChange({ ...grouping, test })}
					/>
					<button
						type="button"
						className="text-sm text-nova-text underline"
						onClick={() =>
							onGroupingChange({
								...grouping,
								predicates: [
									...(grouping.predicates ?? []),
									...(grouping.test ? [grouping.test] : []),
									{ kind: "position", position: 1 },
								],
								test: undefined,
							})
						}
					>
						Choose by position
					</button>
					<HeadingDepthField
						key={grouping.headerRows}
						value={grouping.headerRows}
						onChange={(headerRows) =>
							onGroupingChange({ ...grouping, headerRows })
						}
					/>
					<p className="text-[13px] leading-relaxed text-nova-text-muted">
						{grouping.headerRows < 0
							? "Each case has its own tile and opens on its own. The list keeps connected cases together in its order."
							: "Choosing a group opens its first case. The rows below the heading are there to read."}
					</p>
					<div className="text-[13px] leading-relaxed text-nova-text-muted">
						<p>
							Cases with no{" "}
							{grouping.test || grouping.predicates ? "matching " : ""}
							{grouping.identifier === "*" ? "" : `${connection} `}connection
							appear together in one group.
						</p>
						<MissingConnectionCount
							appId={appId}
							caseType={caseType?.name}
							identifier={grouping.identifier}
							test={grouping.test}
							predicates={grouping.predicates}
						/>
					</div>
					<PlatformNoteRow features={noteFeatures} />
					{reopenNotice !== null && (
						<p className="text-[13px] leading-relaxed text-nova-text-muted">
							{reopenNotice}
						</p>
					)}
				</div>
			)}
		</div>
	);
}

function TileConnectionPosition({
	selection,
	onChange,
}: {
	readonly selection: Extract<
		CaseTileConnectionPredicate,
		{ kind: "position" | "each-position" | "calculate-position" }
	>;
	readonly onChange: (
		predicate: CaseTileConnectionPredicate | undefined,
	) => void;
}) {
	const id = useId();
	return (
		<Field>
			<FieldLabel htmlFor={id}>Position among matching connections</FieldLabel>
			<Select
				value={selection.kind}
				onValueChange={(kind) => {
					if (kind === "each-position") onChange({ kind });
					else if (kind === "position") onChange({ kind, position: 1 });
					else if (kind === "calculate-position")
						onChange({ kind, value: "position" });
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="position">Specific position</SelectItem>
					<SelectItem value="each-position">Every connection</SelectItem>
					<SelectItem value="calculate-position">
						Calculated position
					</SelectItem>
				</SelectContent>
			</Select>
			{selection.kind === "position" && (
				<Input
					aria-label="Specific position"
					type="number"
					defaultValue={selection.position}
					onBlur={(event) => {
						const value = event.currentTarget.valueAsNumber;
						if (Number.isFinite(value) && value !== selection.position)
							onChange({ kind: "position", position: value || 0 });
						else event.currentTarget.value = String(selection.position);
					}}
				/>
			)}
			{selection.kind === "calculate-position" && (
				<PositionOperand
					label="Position calculation"
					value={selection.value}
					onChange={(value) => onChange({ ...selection, value })}
				/>
			)}
			<FieldDescription>
				Connections start at 1. This choice applies after the filters above it.
			</FieldDescription>
			<button
				type="button"
				className="text-sm text-nova-text underline"
				onClick={() => onChange(undefined)}
			>
				Remove position
			</button>
		</Field>
	);
}

/**
 * The saved name of the connection to group by, the same field
 * `shared/primitives/RelationPathBuilder.tsx` uses for the same thing,
 * so grouping coins no second word for it. Committed on blur or Enter,
 * abandoned on Escape, and never committed while malformed: the name is
 * written straight into the grouping expression, so its shape is what
 * makes that expression total.
 */
function ConnectionNameField({
	value,
	caseType,
	includesAndroid,
	onCommit,
}: {
	readonly value: string;
	readonly caseType: CaseType | undefined;
	readonly includesAndroid: boolean;
	readonly onCommit: (next: string) => void;
}) {
	const id = useId();
	const [draft, setDraft] = useState(value);
	const skipNextBlurCommit = useRef(false);
	const normalized = draft.trim();
	const validName =
		normalized === "*" ||
		caseTileGroupingIdentifierSchema.safeParse(normalized).success;
	const supported = !includesAndroid || !tileConnectionNeedsWebApps(normalized);
	const valid = validName && supported;
	const guidanceId = `${id}-guidance`;
	const errorId = `${id}-error`;
	const commit = () => {
		if (!valid || normalized === value) {
			setDraft(value);
			return;
		}
		setDraft(normalized);
		onCommit(normalized);
	};
	const parentType = caseType?.parent_type;

	return (
		<Field>
			<FieldLabel htmlFor={id}>Connection name</FieldLabel>
			<Input
				id={id}
				value={draft}
				onChange={(event) => setDraft(event.target.value)}
				onBlur={() => {
					if (skipNextBlurCommit.current) {
						skipNextBlurCommit.current = false;
						return;
					}
					commit();
				}}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						skipNextBlurCommit.current = true;
						commit();
						event.currentTarget.blur();
					} else if (event.key === "Escape") {
						event.preventDefault();
						skipNextBlurCommit.current = true;
						setDraft(value);
						event.currentTarget.blur();
					}
				}}
				autoComplete="off"
				data-1p-ignore
				aria-invalid={!valid}
				aria-describedby={valid ? guidanceId : `${guidanceId} ${errorId}`}
				className="h-11"
			/>
			<FieldDescription id={guidanceId}>
				{parentType === undefined
					? "Use a saved connection name such as parent or host, or * to consider all connections."
					: `These cases are connected to ${parentType} through parent. Enter * to consider all connections.`}
			</FieldDescription>
			{!valid && (
				<p id={errorId} role="alert" className="text-sm text-nova-rose">
					{validName
						? "Android cannot read this connection name. You can choose a supported name or use Web Apps only."
						: "Start with a supported letter or underscore. Use letters, numbers, underscores, hyphens, or periods."}
				</p>
			)}
		</Field>
	);
}

function HeadingDepthField({
	value,
	onChange,
}: {
	readonly value: number;
	readonly onChange: (next: number) => void;
}) {
	const id = useId();
	return (
		<Field>
			<FieldLabel htmlFor={id}>Rows in the heading</FieldLabel>
			<Input
				id={id}
				type="number"
				defaultValue={value}
				onBlur={(event) => {
					const raw = event.currentTarget.valueAsNumber;
					const count = caseTileHeaderRowsSchema.safeParse(
						Object.is(raw, -0) ? 0 : raw,
					);
					if (
						count.success &&
						event.currentTarget.value !== "" &&
						count.data !== value
					)
						onChange(count.data);
					else event.currentTarget.value = String(value);
				}}
			/>
			<FieldDescription>
				A field belongs to the heading when its top row is inside it. Zero keeps
				every field in the body. A negative value shows individual tiles in
				group order.
			</FieldDescription>
		</Field>
	);
}

/**
 * The measured population with no such connection. Three distinct
 * sentences, never collapsed: a measured number, a measured zero, and
 * a not-yet-known. Rendering an unknown as zero would tell an author
 * their data is clean when nothing has counted it, and rendering it as
 * still-counting would promise a number that is not coming — so the
 * not-yet-known splits again on whether a count is actually in flight.
 */
function MissingConnectionCount({
	appId,
	caseType,
	identifier,
	test,
	predicates,
}: {
	readonly appId: string;
	readonly caseType: string | undefined;
	readonly identifier: string;
	readonly test?: CaseTileConnectionTest;
	readonly predicates?: readonly CaseTileConnectionPredicate[];
}) {
	const { state } = useMissingConnectionCount({
		appId,
		caseType,
		identifier,
		test,
		predicates,
	});
	const connection =
		identifier === "*"
			? "matching"
			: test || predicates
				? `matching ${identifier}`
				: identifier;
	if (state.kind === "count") {
		return (
			<p className="mt-1">
				{state.count === 0
					? `Every case has a ${connection} connection right now.`
					: `${state.count.toLocaleString()} ${state.count === 1 ? "case has" : "cases have"} no ${connection} connection right now.`}
			</p>
		);
	}
	// `idle` joins the failures rather than the wait: `usePerCaseTypeResource`
	// returns it only when the request was never made — no case type resolved,
	// or access not yet granted — and every state a live request passes through
	// is `loading`. Reading it as "counting" would leave a count that is not
	// coming permanently in flight.
	if (
		state.kind === "error" ||
		state.kind === "unauthenticated" ||
		state.kind === "idle"
	) {
		return (
			<p className="mt-1">
				How many cases have no {connection} connection is not available right
				now.
			</p>
		);
	}
	return <p className="mt-1">Counting the cases with no connection.</p>;
}
