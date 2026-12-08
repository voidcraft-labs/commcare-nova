/**
 * The first menu's chosen case where an app runs on Android.
 *
 * Where every form a menu lists on the app's first menu opens one chosen
 * case, HQ builds every frame through the first menu with that case ahead
 * of its first command (`workflow.py::WorkflowHelper.get_frame_children`,
 * `_root_module_datums`). Android keeps that case on the first menu when a
 * worker steps back, for the next command that asks for a case under the
 * same datum id (`CommCareSession.stepBack`, `getNeededData`); Web Apps
 * rebuilds only the destination a worker chose. So the gate's first-menu
 * rules (`formsInMenuAbove.ts`, `lib/domain/postSubmit.ts`) refuse more where
 * the app runs on Android: an entry point, an after-submit link or module
 * return, a Register return, and an after-submit or otherwise Previous,
 * each of which could hand the kept case to a command that reads that datum
 * as another kind or number of records.
 *
 * A reading of CommCare HQ's app for an app Nova holds on Web Apps alone
 * (`ReaderInput.held.runsOnlyOn`) asks this of the document it read: where
 * any rule refuses it on Android, the reading offers Web Apps alone, as the
 * gate admits the app Nova published.
 */

import {
	afterEmptySearchRegistrationFormOf,
	type BlueprintDoc,
	moduleShowsFormsInMenuAbove,
	otherwiseDestinationsOffered,
	postSubmitDestinationsOffered,
	type Uuid,
} from "@/lib/domain";
import { validEntryPoints } from "./app";
import { caseListRegistrationForm } from "./case-search/caseListRegistration";
import { firstMenuSharedCaseFrames } from "./formsInMenuAbove";

export interface FirstMenuCaseOnAndroid {
	/** Whether any first-menu rule refuses the document on Android that Web
	 *  Apps admits. */
	readonly refused: boolean;
	/** Each host whose Register return Android refuses. */
	readonly registerHosts: readonly Uuid[];
	/** Each form whose stored after-submit destination Android withholds. */
	readonly afterSubmit: readonly Uuid[];
	/** Each form whose otherwise destination Android withholds. */
	readonly otherwise: readonly Uuid[];
}

/** No first-menu refusal of Android's alone. */
export const NO_FIRST_MENU_CASE_ON_ANDROID: FirstMenuCaseOnAndroid = {
	refused: false,
	registerHosts: [],
	afterSubmit: [],
	otherwise: [],
};

/** `doc` as an app that runs where `runsOnlyOn` says. */
function runningOn(
	doc: BlueprintDoc,
	runsOnlyOn: "web-apps" | undefined,
): BlueprintDoc {
	const { runsOnlyOn: _declared, ...settings } = doc.appSettings;
	return {
		...doc,
		appSettings:
			runsOnlyOn === undefined ? settings : { ...settings, runsOnlyOn },
	};
}

/** `doc` as an app that runs on Web Apps alone, where the gate's first-menu
 *  rules refuse least: what a reading settles its menus under before the
 *  declaration it offers is decided. */
export function runningOnWebApps(doc: BlueprintDoc): BlueprintDoc {
	return runningOn(doc, "web-apps");
}

/**
 * The first-menu refusals of `doc` on Android that Web Apps does not make,
 * by the gate's own rules over `doc` declared for both platforms and for Web
 * Apps alone. A refusal both make is not Android's alone, and is answered
 * wherever the document is read.
 */
export function firstMenuCaseOnAndroid(
	doc: BlueprintDoc,
): FirstMenuCaseOnAndroid {
	if (
		!doc.moduleOrder.some((uuid) =>
			moduleShowsFormsInMenuAbove(doc.modules[uuid]),
		)
	)
		return NO_FIRST_MENU_CASE_ON_ANDROID;
	const android = runningOn(doc, undefined);
	const web = runningOn(doc, "web-apps");
	const entryPoints = (on: BlueprintDoc) =>
		validEntryPoints(on).filter(
			(error) =>
				(error.details as { reason?: unknown } | undefined)?.reason ===
				"first-menu-shared-case",
		).length;
	const frames = (on: BlueprintDoc) =>
		firstMenuSharedCaseFrames(on).filter(
			(error) => error.code === "FORM_LINK_TARGET_SHARES_FIRST_MENU_CASE",
		).length;
	const registerReturn = (on: BlueprintDoc, hostUuid: Uuid) =>
		caseListRegistrationForm(on.modules[hostUuid], hostUuid, on).some(
			(error) =>
				(error.details as { reason?: unknown } | undefined)?.reason ===
				"parent-shares-first-menu-case",
		);
	const registerHosts = doc.moduleOrder.filter(
		(uuid) =>
			doc.modules[uuid]?.caseListRegistrationForm !== undefined &&
			registerReturn(android, uuid) &&
			!registerReturn(web, uuid),
	);
	const forms = doc.moduleOrder.flatMap((moduleUuid) =>
		(doc.formOrder[moduleUuid] ?? []).flatMap((formUuid) => {
			const form = doc.forms[formUuid];
			return form === undefined ? [] : [{ moduleUuid, formUuid, form }];
		}),
	);
	const afterSubmit = forms
		.filter(
			({ moduleUuid, formUuid, form }) =>
				form.formLinks === undefined &&
				form.postSubmit !== undefined &&
				afterEmptySearchRegistrationFormOf(doc, moduleUuid) !== formUuid &&
				!postSubmitDestinationsOffered(android, formUuid).includes(
					form.postSubmit,
				) &&
				postSubmitDestinationsOffered(web, formUuid).includes(form.postSubmit),
		)
		.map(({ formUuid }) => formUuid);
	const otherwise = forms
		.filter(({ formUuid, form }) => {
			const slot = form.otherwise;
			return (
				slot?.kind === "destination" &&
				!otherwiseDestinationsOffered(android, formUuid).includes(
					slot.destination,
				) &&
				otherwiseDestinationsOffered(web, formUuid).includes(slot.destination)
			);
		})
		.map(({ formUuid }) => formUuid);
	const refused =
		registerHosts.length > 0 ||
		afterSubmit.length > 0 ||
		otherwise.length > 0 ||
		entryPoints(android) > entryPoints(web) ||
		frames(android) > frames(web);
	return refused
		? { refused, registerHosts, afterSubmit, otherwise }
		: NO_FIRST_MENU_CASE_ON_ANDROID;
}
