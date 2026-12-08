"use client";

import { useId } from "react";
import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";
import { BlurCommitTextInput } from "@/components/builder/shared/primitives/BlurCommitTextInput";
import { Button } from "@/components/shadcn/button";
import { Field, FieldLabel } from "@/components/shadcn/field";
import { Input } from "@/components/shadcn/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/shadcn/select";
import {
	type CaseTileConnectionTest,
	type CaseTilePositionOperand,
	type CaseTileRowLeaf,
	type CaseTileTextOperand,
	caseTileConnectionFields,
	caseTileRowLeafSchema,
	caseTileTextComparisons,
	tilePositionNumberFunctions,
	tilePositionOperators,
} from "@/lib/domain/caseTileConnectionTest";

const START: CaseTileConnectionTest = {
	kind: "is",
	field: "relationship",
	value: "child",
};
const LABELS = {
	"connected-case": "Connected case ID",
	"case-type": "Connected case type",
	relationship: "Connection kind",
};
const TEXT_OPERATORS = {
	"=": "Equals another value",
	"!=": "Does not equal another value",
	"starts-with": "Starts with",
	"ends-with": "Ends with",
	contains: "Contains",
} as const;
const EMPTY_TEXT = { kind: "text", value: "" } as const;

const POSITION_COMPARE = {
	kind: "compare-position",
	operation: "=",
	left: "position",
	right: 1,
} as const satisfies CaseTileConnectionTest;

const positionOperatorLabels = {
	"=": "Equals",
	"!=": "Does not equal",
	"<": "Is less than",
	"<=": "Is at most",
	">": "Is greater than",
	">=": "Is at least",
} as const;

const POSITION_ARITHMETIC = {
	"+": "Add",
	"-": "Subtract",
	"*": "Multiply",
	div: "Divide",
	mod: "Remainder",
	negate: "Change sign",
	int: "Keep the whole part",
	abs: "Absolute value",
	floor: "Round down",
	ceiling: "Round up",
	round: "Round to the nearest whole number",
	"string-length": "Count text characters",
	choose: "Choose by condition",
} as const;

const DEFAULT_CASE_LEAF: CaseTileRowLeaf = { name: "case_name" };

function TileCaseLeaf({
	label,
	value,
	onChange,
}: {
	label: string;
	value: CaseTileRowLeaf;
	onChange: (value: CaseTileRowLeaf) => void;
}) {
	const connection = "connection" in value ? value : undefined;
	const source =
		"connection" in value
			? "connection"
			: value.attribute
				? "attribute"
				: "property";
	return (
		<div className="space-y-2">
			<Select
				value={source}
				onValueChange={(selected) => {
					if (selected === "attribute")
						onChange({ name: "case_id", attribute: true });
					if (selected === "property") onChange(DEFAULT_CASE_LEAF);
					if (selected === "connection") onChange({ connection: "parent" });
				}}
			>
				<SelectTrigger aria-label={`${label} source`}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="property">Case property</SelectItem>
					<SelectItem value="attribute">Case attribute</SelectItem>
					<SelectItem value="connection">Another connection</SelectItem>
				</SelectContent>
			</Select>
			<BlurCommitTextInput
				ariaLabel={`${label} name`}
				value={"connection" in value ? value.connection : value.name}
				onCommit={(name) => {
					const next = caseTileRowLeafSchema.safeParse(
						connection
							? { ...connection, connection: name }
							: { ...value, name },
					);
					if (next.success) onChange(next.data);
				}}
			/>
			{connection && (
				<BlurCommitTextInput
					ariaLabel={`${label} connection attribute`}
					value={connection.indexAttribute ?? ""}
					onCommit={(indexAttribute) => {
						const next = caseTileRowLeafSchema.safeParse({
							connection: connection.connection,
							...(indexAttribute && { indexAttribute }),
						});
						if (next.success) onChange(next.data);
					}}
				/>
			)}
		</div>
	);
}

export function PositionOperand({
	label,
	value,
	onChange,
}: {
	readonly label: string;
	readonly value: CaseTilePositionOperand;
	readonly onChange: (value: CaseTilePositionOperand) => void;
}) {
	const id = useId();
	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Select
				value={
					typeof value === "number"
						? "number"
						: value === "position"
							? value
							: value.operation
				}
				onValueChange={(choice) => {
					if (choice === "position") onChange(choice);
					else if (choice === "number") onChange(1);
					else if (choice === "count-case-leaf")
						onChange({ operation: choice, leaf: DEFAULT_CASE_LEAF });
					else if (choice === "string-length")
						onChange({
							operation: choice,
							text: { kind: "connection", field: "case-type" },
						});
					else if (choice === "negate") onChange({ operation: choice, value });
					else if (choice === "choose")
						onChange({ operation: choice, when: START, yes: value, no: 0 });
					else {
						const numberFunction = tilePositionNumberFunctions.find(
							(name) => name === choice,
						);
						if (numberFunction) {
							onChange({ operation: numberFunction, value });
							return;
						}
						const operation = tilePositionOperators.find(
							(option) => option === choice,
						);
						if (operation) {
							const left =
								typeof value === "object" && "left" in value
									? value.left
									: value;
							const right =
								typeof value === "object" && "left" in value ? value.right : 1;
							onChange({ operation, left, right });
						}
					}
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="position">Connection position</SelectItem>
					<SelectItem value="number">Number</SelectItem>
					<SelectItem value="count-case-leaf">Count a case value</SelectItem>
					{(
						[
							...tilePositionOperators,
							"negate",
							...tilePositionNumberFunctions,
							"string-length",
							"choose",
						] as const
					).map((operator) => (
						<SelectItem value={operator} key={operator}>
							{POSITION_ARITHMETIC[operator]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{typeof value === "number" && (
				<Input
					key={value}
					aria-label={`${label} number`}
					type="number"
					defaultValue={value}
					onBlur={(event) => {
						const measured = event.currentTarget.valueAsNumber;
						if (Number.isFinite(measured)) onChange(measured || 0);
						else event.currentTarget.value = String(value);
					}}
				/>
			)}
			{typeof value === "object" && (
				<div className="space-y-2 border-l pl-3">
					{value.operation === "count-case-leaf" ? (
						<TileCaseLeaf
							label={label}
							value={value.leaf}
							onChange={(leaf) => onChange({ ...value, leaf })}
						/>
					) : value.operation === "string-length" ? (
						<TextOperand
							label="Text to measure"
							value={value.text}
							onChange={(text) => onChange({ ...value, text })}
						/>
					) : value.operation === "choose" ? (
						<>
							<ConnectionCondition
								value={value.when}
								onChange={(when) => onChange({ ...value, when })}
							/>
							<PositionOperand
								label="When the condition matches"
								value={value.yes}
								onChange={(yes) => onChange({ ...value, yes })}
							/>
							<PositionOperand
								label="When the condition does not match"
								value={value.no}
								onChange={(no) => onChange({ ...value, no })}
							/>
						</>
					) : "value" in value ? (
						<PositionOperand
							label="Value"
							value={value.value}
							onChange={(next) => onChange({ ...value, value: next })}
						/>
					) : (
						<>
							<PositionOperand
								label="First operand"
								value={value.left}
								onChange={(left) => onChange({ ...value, left })}
							/>
							<PositionOperand
								label="Second operand"
								value={value.right}
								onChange={(right) => onChange({ ...value, right })}
							/>
						</>
					)}
				</div>
			)}
		</Field>
	);
}

function TextOperand({
	label,
	value,
	onChange,
}: {
	readonly label: string;
	readonly value: CaseTileTextOperand;
	readonly onChange: (value: CaseTileTextOperand) => void;
}) {
	const id = useId();
	return (
		<Field>
			<FieldLabel htmlFor={id}>{label}</FieldLabel>
			<Select
				value={value.kind === "connection" ? value.field : value.kind}
				onValueChange={(selection) => {
					const field = caseTileConnectionFields.find(
						(item) => item === selection,
					);
					if (field) onChange({ kind: "connection", field });
					else if (selection === "case-leaf" && value.kind !== "case-leaf")
						onChange({ kind: "case-leaf", leaf: DEFAULT_CASE_LEAF });
					else if (selection === "text" && value.kind !== "text")
						onChange(EMPTY_TEXT);
					else if (selection === "concat" && value.kind !== "concat")
						onChange({ kind: "concat", parts: [value] });
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{caseTileConnectionFields.map((field) => (
						<SelectItem key={field} value={field}>
							{LABELS[field]}
						</SelectItem>
					))}
					<SelectItem value="text">Text</SelectItem>
					<SelectItem value="case-leaf">Case value</SelectItem>
					<SelectItem value="concat">Join values</SelectItem>
				</SelectContent>
			</Select>
			{value.kind === "text" && (
				<Input
					aria-label={`${label} text`}
					value={value.value}
					onChange={(event) =>
						onChange({ kind: "text", value: event.currentTarget.value })
					}
				/>
			)}
			{value.kind === "case-leaf" && (
				<TileCaseLeaf
					label={label}
					value={value.leaf}
					onChange={(leaf) => onChange({ ...value, leaf })}
				/>
			)}
			{value.kind === "concat" && (
				<div className="space-y-2 border-l pl-3">
					{value.parts.map((part, index) => (
						// biome-ignore lint/suspicious/noArrayIndexKey: Equal operands are allowed and edit in their physical order.
						<div key={index} className="space-y-2">
							<TextOperand
								label={`Part ${index + 1}`}
								value={part}
								onChange={(next) =>
									onChange({
										kind: "concat",
										parts: value.parts.map((item, position) =>
											position === index ? next : item,
										),
									})
								}
							/>
							{value.parts.length > 0 && (
								<Button
									type="button"
									variant="ghost"
									onClick={() =>
										onChange({
											kind: "concat",
											parts: value.parts.filter(
												(_, position) => position !== index,
											),
										})
									}
								>
									Remove part
								</Button>
							)}
						</div>
					))}
					<Button
						type="button"
						variant="outline"
						onClick={() =>
							onChange({
								kind: "concat",
								parts: [...value.parts, EMPTY_TEXT],
							})
						}
					>
						Add part
					</Button>
				</div>
			)}
		</Field>
	);
}

function ConnectionConditionActions({
	value,
	onChange,
	alternate,
	label,
}: {
	readonly value: CaseTileConnectionTest;
	readonly onChange: (value: CaseTileConnectionTest) => void;
	readonly alternate: CaseTileConnectionTest;
	readonly label: string;
}) {
	return (
		<div className="flex flex-wrap gap-1">
			<Button type="button" variant="ghost" onClick={() => onChange(alternate)}>
				{label}
			</Button>
			{value.kind !== "position-truth" && (
				<Button
					type="button"
					variant="ghost"
					onClick={() =>
						onChange({ kind: "position-truth", value: "position" })
					}
				>
					Check whether a position value is true
				</Button>
			)}
			{value.kind !== "text-present" && (
				<Button
					type="button"
					variant="ghost"
					onClick={() =>
						onChange({
							kind: "text-present",
							value: { kind: "connection", field: "connected-case" },
						})
					}
				>
					Check for text
				</Button>
			)}
			<Button
				type="button"
				variant="ghost"
				onClick={() =>
					onChange({
						kind: "choose",
						when: value,
						yes: { kind: "constant", matches: true },
						no: { kind: "constant", matches: false },
					})
				}
			>
				Choose by condition
			</Button>
			<Button
				type="button"
				variant="outline"
				onClick={() => onChange({ kind: "all", tests: [value, START] })}
			>
				Add condition
			</Button>
			<Button
				type="button"
				variant="ghost"
				onClick={() => onChange({ kind: "not", test: value })}
			>
				Negate
			</Button>
		</div>
	);
}

export function TileConnectionTest({
	value,
	onChange,
}: {
	readonly value: CaseTileConnectionTest | undefined;
	readonly onChange: (value: CaseTileConnectionTest | undefined) => void;
}) {
	return (
		<div className="space-y-2">
			<ToggleRow
				label="Filter the connection"
				checked={value !== undefined}
				onChange={(checked) => onChange(checked ? START : undefined)}
			/>
			{value && <ConnectionCondition value={value} onChange={onChange} />}
		</div>
	);
}

function ConnectionCondition({
	value,
	onChange,
}: {
	readonly value: CaseTileConnectionTest;
	readonly onChange: (value: CaseTileConnectionTest) => void;
}) {
	const caption = useId();
	if (value.kind === "compare-position") {
		const labels = Object.entries(positionOperatorLabels) as [
			keyof typeof positionOperatorLabels,
			string,
		][];
		return (
			<div className="space-y-2">
				<PositionOperand
					label="First value"
					value={value.left}
					onChange={(left) => onChange({ ...value, left })}
				/>
				<Select
					value={value.operation}
					onValueChange={(operation) => {
						const selected = labels.find(([key]) => key === operation);
						if (selected) onChange({ ...value, operation: selected[0] });
					}}
				>
					<SelectTrigger aria-label="Position comparison">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{labels.map(([operator, label]) => (
							<SelectItem key={operator} value={operator}>
								{label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<PositionOperand
					label="Second value"
					value={value.right}
					onChange={(right) => onChange({ ...value, right })}
				/>
				<ConnectionConditionActions
					value={value}
					onChange={onChange}
					alternate={START}
					label="Compare a connection value"
				/>
			</div>
		);
	}
	if (value.kind === "position-truth")
		return (
			<div className="space-y-2">
				<PositionOperand
					label="Value to check"
					value={value.value}
					onChange={(operand) => onChange({ ...value, value: operand })}
				/>
				<ConnectionConditionActions
					value={value}
					onChange={onChange}
					alternate={POSITION_COMPARE}
					label="Compare positions"
				/>
			</div>
		);
	if (value.kind === "match-text")
		return (
			<div className="space-y-2">
				<TextOperand
					label="First value"
					value={value.value}
					onChange={(operand) => onChange({ ...value, value: operand })}
				/>
				<Select
					value={value.operation}
					onValueChange={(selection) => {
						const operation = caseTileTextComparisons.find(
							(item) => item === selection,
						);
						if (operation) onChange({ ...value, operation });
					}}
				>
					<SelectTrigger aria-label="Text comparison">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{caseTileTextComparisons.map((operation) => (
							<SelectItem key={operation} value={operation}>
								{TEXT_OPERATORS[operation]}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<TextOperand
					label="Second value"
					value={value.pattern}
					onChange={(pattern) => onChange({ ...value, pattern })}
				/>
				<ConnectionConditionActions
					value={value}
					onChange={onChange}
					alternate={START}
					label="Compare a connection value"
				/>
			</div>
		);
	if (value.kind === "not")
		return (
			<div className="space-y-2">
				<Button
					type="button"
					variant="outline"
					onClick={() => onChange(value.test)}
				>
					Remove negation
				</Button>
				<ConnectionCondition
					value={value.test}
					onChange={(test) => onChange({ ...value, test })}
				/>
			</div>
		);
	if (value.kind === "text-present")
		return (
			<div className="space-y-2">
				<TextOperand
					label="Value to check for text"
					value={value.value}
					onChange={(operand) => onChange({ ...value, value: operand })}
				/>
				<ConnectionConditionActions
					value={value}
					onChange={onChange}
					alternate={START}
					label="Compare a connection value"
				/>
			</div>
		);
	if (value.kind === "choose")
		return (
			<div className="space-y-2">
				{(
					[
						["when", "Condition"],
						["yes", "When the condition matches"],
						["no", "When the condition does not match"],
					] as const
				).map(([part, label]) => (
					<fieldset className="space-y-2 border-l pl-3" key={part}>
						<legend className="text-sm">{label}</legend>
						<ConnectionCondition
							value={value[part]}
							onChange={(test) => onChange({ ...value, [part]: test })}
						/>
					</fieldset>
				))}
				<Button
					type="button"
					variant="ghost"
					onClick={() => onChange(value.when)}
				>
					Keep the condition
				</Button>
			</div>
		);
	if (value.kind === "constant")
		return (
			<div className="space-y-2">
				<ToggleRow
					label="Match every connection"
					checked={value.matches}
					onChange={(matches) => onChange({ ...value, matches })}
				/>
				<Button type="button" variant="outline" onClick={() => onChange(START)}>
					Compare a value
				</Button>
			</div>
		);
	if (value.kind === "all" || value.kind === "any")
		return (
			<fieldset className="space-y-2 border-l pl-3">
				<legend className="text-sm">Match conditions</legend>
				<Select
					value={value.kind}
					onValueChange={(kind) => {
						if (kind === "all" || kind === "any") onChange({ ...value, kind });
					}}
				>
					<SelectTrigger aria-label="Match conditions">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="all">Match all</SelectItem>
						<SelectItem value="any">Match any</SelectItem>
					</SelectContent>
				</Select>
				{value.tests.map((test, index) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: Identical predicates are allowed; inputs follow the current position.
					<div key={`${caption}-${index}`} className="space-y-2">
						<ConnectionCondition
							value={test}
							onChange={(next) =>
								onChange({
									...value,
									tests: value.tests.map((item, at) =>
										at === index ? next : item,
									),
								})
							}
						/>
						<Button
							type="button"
							variant="ghost"
							onClick={() => {
								const tests = value.tests.filter((_item, at) => at !== index);
								onChange(tests.length === 1 ? tests[0] : { ...value, tests });
							}}
						>
							Remove condition
						</Button>
					</div>
				))}
				<Button
					type="button"
					variant="outline"
					onClick={() => onChange({ ...value, tests: [...value.tests, START] })}
				>
					Add condition
				</Button>
			</fieldset>
		);
	if (value.kind !== "is" && value.kind !== "is-not") return null;
	return (
		<div className="space-y-2">
			<Select
				value={value.field}
				onValueChange={(name) => {
					const field = caseTileConnectionFields.find(
						(candidate) => candidate === name,
					);
					if (field) onChange({ ...value, field });
				}}
			>
				<SelectTrigger aria-label="Connection value">
					<SelectValue>{LABELS[value.field]}</SelectValue>
				</SelectTrigger>
				<SelectContent>
					{caseTileConnectionFields.map((field) => (
						<SelectItem key={field} value={field}>
							{LABELS[field]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Select
				value={value.kind}
				onValueChange={(kind) => {
					if (kind === "is" || kind === "is-not") onChange({ ...value, kind });
					else {
						const operation = caseTileTextComparisons.find(
							(item) => item === kind,
						);
						if (operation)
							onChange({
								kind: "match-text",
								operation,
								value: { kind: "connection", field: value.field },
								pattern: { kind: "text", value: value.value },
							});
					}
				}}
			>
				<SelectTrigger aria-label="Comparison">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="is">Is</SelectItem>
					<SelectItem value="is-not">Is not</SelectItem>
					{caseTileTextComparisons.map((operation) => (
						<SelectItem key={operation} value={operation}>
							{TEXT_OPERATORS[operation]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			<Field>
				<FieldLabel htmlFor={caption}>Compare with</FieldLabel>
				<Input
					id={caption}
					value={value.value}
					onChange={(event) =>
						onChange({ ...value, value: event.target.value })
					}
				/>
			</Field>
			<ConnectionConditionActions
				value={value}
				onChange={onChange}
				alternate={POSITION_COMPARE}
				label="Compare positions"
			/>
		</div>
	);
}
