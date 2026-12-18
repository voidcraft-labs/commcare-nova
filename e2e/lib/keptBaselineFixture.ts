/**
 * The names and identities the kept-settings journey shares between its seed
 * (`keptBaselineSeed.ts`, run by `e2e/seed.ts` under the `react-server`
 * condition) and its spec (`preview-kept.spec.ts`, loaded by Playwright's
 * discovery). Plain constants with no server import, so Playwright can load
 * the spec without reaching a `server-only` module.
 */
import { testUuid } from "@/__tests__/helpers/uuid";

export const KEPT_BASELINE_SEED = {
	/** The app whose project space keeps both settings on. */
	kept: { appName: "Smoke — Kept settings", domain: "kept-settings" },
	/** Its twin, whose project space keeps both at a new app's values. */
	twin: { appName: "Smoke — Kept defaults", domain: "kept-defaults" },
	caseType: "patient",
	patients: {
		moduleUuid: testUuid("kept-baseline-patients"),
		moduleName: "Patients",
		columnUuid: testUuid("kept-baseline-name-column"),
		formName: "Visit",
	},
	intake: {
		moduleUuid: testUuid("kept-baseline-intake"),
		moduleName: "Intake",
		formUuid: testUuid("kept-baseline-intake-form"),
		formName: "Intake",
		questionLabel: "Blood pressure",
	},
	/** The case the near miss finds. */
	match: "Ada Smith",
	/** The near miss skips this case. Its Search result reads the prompt. */
	other: "Ben Okafor",
	/** One letter from "Smith": a fuzzy match at distance 1, and no exact one. */
	nearMiss: "Smyth",
	/** When CommCare HQ was read, as the baseline stores it. */
	observedAt: "2026-11-10T09:00:00.000Z",
	/** Nova's own settings, as a publish's ownership descriptor names them. */
	ownedProfileProperties: ["cc-show-saved", "cc-show-incomplete"],
} as const;
