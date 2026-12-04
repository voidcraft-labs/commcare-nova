"use client";

import { useMemo } from "react";
import { workerNavigationAudio } from "@/lib/commcare/multimedia/navigationAudioLocale";
import { useBlueprintDocShallow } from "@/lib/doc/hooks/useBlueprintDoc";
import {
	type BlueprintDoc,
	effectiveAppLocalization,
	type LanguageTag,
	type MediaAssetId,
	type Uuid,
} from "@/lib/domain";
import { installationLanguages } from "@/lib/domain/installationProfiles";
import {
	type NavigationMedia,
	navigationFilesInLanguage,
} from "@/lib/domain/navigationMedia";
import { recordFromEntries } from "@/lib/domain/records";
import { pickBlueprintDoc } from "../engine/caseDataBindingClient";
import type { PreviewMenuSource } from "../menuProjection";

const EMPTY_CASE_TYPES: PreviewMenuSource["caseTypes"] = [];

/** The actual immutable document and its menu slices, used together for slot-aware navigation. */
export function usePreviewMenuSource(
	language?: LanguageTag,
	profileUuid?: Uuid,
): PreviewMenuSource & {
	readonly doc: BlueprintDoc;
	readonly audioAt: (carrier: NavigationMedia | undefined) => {
		readonly audioLabel?: MediaAssetId;
		readonly audioAddress?: string;
	};
} {
	// Results and Details send this document to a Server Action. Store methods,
	// history flags and store-only indexes are not document fields; shallow selection also
	// keeps their updates from restarting an unchanged case-data request.
	const doc = useBlueprintDocShallow(pickBlueprintDoc);
	return useMemo(() => {
		const app = effectiveAppLocalization(doc.localization);
		const profile =
			profileUuid && doc.appSettings.installationProfiles?.[profileUuid];
		const order = profile ? installationLanguages(doc, profileUuid) : undefined;
		function projected<T extends NavigationMedia>(carrier: T): T {
			if (!language || (!carrier.mediaByLanguage && !carrier.mediaByFormerCode))
				return carrier;
			return {
				...carrier,
				icon: navigationFilesInLanguage(carrier, language, app, order).icon,
				audioLabel: undefined,
				...workerNavigationAudio(carrier, app, language, order),
			};
		}
		const modules = !language
			? doc.modules
			: recordFromEntries(
					Object.entries(doc.modules).map(([id, mod]) => {
						const register = mod.caseListRegistrationForm;
						const tile = projected(mod),
							item = mod.caseListMenuItem && projected(mod.caseListMenuItem);
						const action =
							register?.kind === "always" ? projected(register) : register;
						return [
							id,
							item === mod.caseListMenuItem && action === register
								? tile
								: {
										...tile,
										...(item && { caseListMenuItem: item }),
										...(action && { caseListRegistrationForm: action }),
									},
						];
					}),
				);
		const forms = !language
			? doc.forms
			: recordFromEntries(
					Object.entries(doc.forms).map(([id, form]) => [id, projected(form)]),
				);
		return {
			doc,
			modules,
			forms,
			moduleOrder: doc.moduleOrder,
			caseTypes: doc.caseTypes ?? EMPTY_CASE_TYPES,
			formOrder: doc.formOrder,
			audioAt(carrier: NavigationMedia | undefined) {
				if (!carrier || !language) return { audioLabel: carrier?.audioLabel };
				return workerNavigationAudio(carrier, app, language, order);
			},
		};
	}, [doc, language, profileUuid]);
}
