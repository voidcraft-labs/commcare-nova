/**
 * The slots each stored case-change arm holds, read from its schema, so the
 * planner that writes a case change's patch and the reducer that applies it
 * agree on every slot without a hand-kept list that a new slot can miss.
 */
import { z } from "zod";
import { type CaseOperation, caseOperationSchema } from "@/lib/domain";

type Action = CaseOperation["action"];

/** Slots that are no scalar of a case change: its identity and action, the
 *  keyed write and link collections with their own patches, and the held
 *  placement that only `holdPlacements` writes. */
const MEMBER_SLOTS: ReadonlySet<string> = new Set([
	"uuid",
	"action",
	"writes",
	"links",
	"placement",
]);

function forbids(slot: unknown): boolean {
	return slot instanceof z.ZodOptional && slot.unwrap() instanceof z.ZodNever;
}

const ARMS = new Map<
	Action,
	{ readonly declared: readonly string[]; readonly holds: Set<string> }
>(
	caseOperationSchema.options.map((arm) => {
		const entries = Object.entries(arm.shape);
		return [
			arm.shape.action.value,
			{
				declared: entries.map(([key]) => key),
				holds: new Set(
					entries.filter(([, slot]) => !forbids(slot)).map(([key]) => key),
				),
			},
		];
	}),
);

function armOf(action: Action) {
	const arm = ARMS.get(action);
	if (arm === undefined) throw new Error(`No case change arm for ${action}.`);
	return arm;
}

/** Whether a case change of `action` can hold a value in `key`. */
export function caseOperationArmHolds(action: Action, key: string): boolean {
	return armOf(action).holds.has(key);
}

/**
 * The scalar slots a patch of a case change of `action` names: every slot
 * its arm declares, including those it declares empty, so a patch can clear
 * a value another action held there.
 */
export function caseOperationScalarSlots(action: Action): readonly string[] {
	return armOf(action).declared.filter((key) => !MEMBER_SLOTS.has(key));
}

/** Every scalar slot any arm declares: what an edit of one case change can
 *  carry from the snapshot an author saw onto the change as it stands. */
export const CASE_OPERATION_SCALAR_SLOTS: readonly string[] = [
	...new Set(
		[...ARMS.keys()].flatMap((action) => caseOperationScalarSlots(action)),
	),
];
