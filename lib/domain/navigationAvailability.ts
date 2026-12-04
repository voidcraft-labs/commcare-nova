import type { BlueprintDoc } from "./blueprint";
import { simplifyForEmission } from "./expression/simplify";
import type { Expression } from "./expression/types";
import { effectiveAppLocalization } from "./localization";
import { conditionModulesOf, menuScreenEntries } from "./menuScreens";
import type { Module } from "./modules";
import {
	isNavigationIconAddress,
	type NavigationMedia,
	navigationFilesInLanguage,
} from "./navigationMedia";
import type { Uuid } from "./uuid";

type AndroidNavigationSource = Pick<
	BlueprintDoc,
	| "modules"
	| "moduleOrder"
	| "forms"
	| "formOrder"
	| "caseTypes"
	| "localization"
	| "appSettings"
>;

export function pickAndroidNavigationSource(
	doc: AndroidNavigationSource,
): AndroidNavigationSource {
	const {
		modules,
		moduleOrder,
		forms,
		formOrder,
		caseTypes,
		localization,
		appSettings,
	} = doc;
	return {
		modules,
		moduleOrder,
		forms,
		formOrder,
		caseTypes,
		localization,
		appSettings,
	};
}

type IconOwner =
	| { kind: "menu" | "case-list" | "registration"; moduleUuid: Uuid }
	| { kind: "form"; moduleUuid: Uuid; formUuid: Uuid };

function isHidden(condition: Expression | undefined): boolean {
	if (!condition) return false;
	const child = simplifyForEmission(condition);
	if (child.kind === "match-none") return true;
	// Numeric literal conditions are shared by both predicate interpreters.
	if (child.kind !== "eq" && child.kind !== "neq") return false;
	const { left, right } = child;
	if (left.kind !== "term" || right.kind !== "term") return false;
	const lhs = left.term.kind === "literal" ? left.term.value : undefined;
	const rhs = right.term.kind === "literal" ? right.term.value : undefined;
	return (
		typeof lhs === "number" &&
		typeof rhs === "number" &&
		(child.kind === "eq" ? lhs !== rhs : lhs === rhs)
	);
}

function offered(
	carrier: Pick<Module, "hiddenFromMenu" | "displayCondition"> | undefined,
): boolean {
	return (
		carrier !== undefined &&
		!carrier.hiddenFromMenu &&
		!isHidden(carrier.displayCondition)
	);
}

/** Icons drawn by an Android menu or registration action in this installation. */
export function androidNetworkNavigationIcons(
	doc: AndroidNavigationSource,
	profileLanguages?: readonly string[],
): readonly IconOwner[] {
	const holdsAddress = (carrier: NavigationMedia | undefined) =>
		Object.values(carrier?.mediaByLanguage ?? {}).some(
			(slots) => slots.iconAddressOverride || slots.ordinaryIconAddress,
		) ||
		Object.values(carrier?.mediaByFormerCode ?? {}).some(
			(slots) => slots.ordinaryIconAddress,
		);
	if (
		!Object.values(doc.modules).some(
			(module) =>
				holdsAddress(module) ||
				holdsAddress(module.caseListMenuItem) ||
				(module.caseListRegistrationForm?.kind === "always" &&
					holdsAddress(module.caseListRegistrationForm)),
		) &&
		!Object.values(doc.forms).some(holdsAddress)
	)
		return [];
	const app = effectiveAppLocalization(doc.localization);
	const usesNetworkIcon = (carrier: NavigationMedia | undefined) =>
		Boolean(
			carrier &&
				(carrier.mediaByLanguage || carrier.mediaByFormerCode) &&
				(profileLanguages ?? app.languageOrder).some((language) => {
					const { iconAddress } = navigationFilesInLanguage(
						carrier,
						language,
						app,
						profileLanguages,
					);
					return (
						iconAddress !== undefined && isNavigationIconAddress(iconAddress)
					);
				}),
		);
	const owners: IconOwner[] = [];
	const forms = new Set<Uuid>();
	const offeredFrom = (moduleUuid: Uuid) =>
		conditionModulesOf(doc, moduleUuid).every((uuid) =>
			offered(doc.modules[uuid]),
		);
	const screens = [
		{ kind: "first-menu" } as const,
		...doc.moduleOrder.map(
			(moduleUuid) => ({ kind: "menu", moduleUuid }) as const,
		),
	];
	for (const screen of screens)
		for (const entry of menuScreenEntries(doc, screen)) {
			if (!offeredFrom(entry.moduleUuid)) continue;
			const { moduleUuid } = entry;
			const module = doc.modules[moduleUuid];
			switch (entry.kind) {
				case "menu":
					if (usesNetworkIcon(module))
						owners.push({ kind: "menu", moduleUuid });
					break;
				case "case-list":
					if (usesNetworkIcon(module?.caseListMenuItem))
						owners.push({ kind: "case-list", moduleUuid });
					break;
				case "form": {
					if (forms.has(entry.formUuid)) break;
					const form = doc.forms[entry.formUuid];
					if (offered(form) && usesNetworkIcon(form)) {
						owners.push(entry);
						forms.add(entry.formUuid);
					}
					break;
				}
			}
		}
	for (const moduleUuid of doc.moduleOrder) {
		const button = doc.modules[moduleUuid]?.caseListRegistrationForm;
		if (button?.kind !== "always" || !usesNetworkIcon(button)) continue;
		if (
			button.showWhen?.kind === "condition" &&
			isHidden(button.showWhen.condition)
		)
			continue;
		owners.push({ kind: "registration", moduleUuid });
	}
	return owners;
}

export function androidNavigationIconIssue(
	doc: AndroidNavigationSource,
	profileUuid?: Uuid,
): string | undefined {
	const profile =
		profileUuid !== undefined
			? doc.appSettings.installationProfiles?.[profileUuid]
			: undefined;
	if (profileUuid !== undefined && !profile) return undefined;
	const [icon] = androidNetworkNavigationIcons(doc, profile?.languages);
	if (!icon) return undefined;
	const name =
		icon.kind === "form"
			? doc.forms[icon.formUuid]?.name
			: doc.modules[icon.moduleUuid]?.name;
	const subject = name ? `“${name}”` : "A menu in this app";
	return `${subject} uses a web address for its icon. CommCare for Android can’t open that screen with this installation. You can choose another installation or replace the icon with an uploaded image.`;
}
