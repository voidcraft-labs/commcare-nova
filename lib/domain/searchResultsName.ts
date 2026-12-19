import { z } from "zod";

/** HQ's Case List editor accepts an ASCII initial letter followed by Python word
 * characters (letters, numbers and underscore). Its suite loader recognizes
 * certain built-in instances by substring and cannot host them as search names. */
export const searchResultsNameSchema = z
	.string()
	.refine(
		(name) => /^[A-Za-z][\p{L}\p{N}_]*$/u.test(name),
		"Choose a name that starts with A to Z or a to z. The rest can use letters, numbers and underscores.",
	)
	.refine(
		(name) =>
			!["casedb", "ledgerdb", "fixture", "session"].some((word) =>
				name.includes(word),
			),
		"This name overlaps a reserved name. You can use another name, such as FamilySearch.",
	);
