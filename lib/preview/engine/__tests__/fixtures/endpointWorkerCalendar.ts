import {
	dateLiteral,
	eq,
	ifExpr,
	literal,
	term,
	today,
} from "@/lib/domain/expression";

/** The two offsets put the same instant a day apart, at least an hour from
 * midnight. Pick the day the server isn't on, whatever its own zone. */
export function endpointWorkerCalendar() {
	const at = new Date();
	const west = at.getUTCHours() < 11 ? -12 : -10;
	const shifted = (hours: number) => new Date(at.getTime() + hours * 3_600_000);
	const offset = shifted(west).getUTCDate() === at.getDate() ? west + 24 : west;
	const day = shifted(offset).toISOString().slice(0, 10);
	const onWorkerDay = () => eq(today(), dateLiteral(day));
	return {
		viewerTimeZone: `${offset < 0 ? "-" : "+"}${Math.abs(offset)}:00`,
		onWorkerDay,
		value: (local: string, other: string) =>
			ifExpr(onWorkerDay(), term(literal(local)), term(literal(other))),
	};
}
