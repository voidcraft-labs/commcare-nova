"use client";

import { useId } from "react";
import { ToggleRow } from "@/components/builder/inspector/inspectorChrome";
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
	caseTileConnectionFields,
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

const POSITION_COMPARE = {
	kind: "compare-position",
	operation: "=",
	left: "position",
	right: "last",
} as const satisfies CaseTileConnectionTest;

const positionOperatorLabels = {
	"=": "Equals",
	"!=": "Does not equal",
	"<": "Is less than",
	"<=": "Is at most",
	">": "Is greater than",
	">=": "Is at least",
} as const;

function PositionOperand({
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
				value={typeof value === "number" ? "number" : value}
				onValueChange={(choice) => {
					if (choice === "position" || choice === "last") onChange(choice);
					else if (choice === "number") onChange(1);
				}}
			>
				<SelectTrigger id={id}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="position">Connection position</SelectItem>
					<SelectItem value="last">Last position</SelectItem>
					<SelectItem value="number">Number</SelectItem>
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
		</Field>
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
				<div className="flex flex-wrap gap-1">
					<Button type="button" variant="ghost" onClick={() => onChange(START)}>
						Compare a connection value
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
			</div>
		);
	}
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
				}}
			>
				<SelectTrigger aria-label="Comparison">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="is">Is</SelectItem>
					<SelectItem value="is-not">Is not</SelectItem>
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
			<div className="flex flex-wrap gap-1">
				<Button
					type="button"
					variant="ghost"
					onClick={() => onChange(POSITION_COMPARE)}
				>
					Compare positions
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
		</div>
	);
}
