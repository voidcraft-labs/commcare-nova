"use client";

import { useMemo } from "react";
import { useBlueprintDocShallow } from "@/lib/doc/hooks/useBlueprintDoc";
import type {
	BlueprintDoc,
	LanguageTag,
	MediaAssetId,
	Uuid,
} from "@/lib/domain";
import type { NavigationMedia } from "@/lib/domain/navigationMedia";
import { recordFromEntries } from "@/lib/domain/records";
import { usePreviewPlatform } from "@/lib/session/hooks";
import { pickBlueprintDoc } from "../engine/caseDataBindingClient";
import { previewNavigationMedia } from "../engine/navigationMedia";
import type { PreviewMenuSource } from "../menuProjection";

const EMPTY_CASE_TYPES: PreviewMenuSource["caseTypes"] = [];

/** The actual immutable document and its menu slices, used together for slot-aware navigation. */
export function usePreviewMenuSource(
	language?: LanguageTag,
	profileUuid?: Uuid,
): PreviewMenuSource & {
	readonly doc: BlueprintDoc;
	readonly iconAddressAt: (
		carrier: NavigationMedia | undefined,
	) => string | undefined;
	readonly audioAt: (carrier: NavigationMedia | undefined) => {
		readonly audioLabel?: MediaAssetId;
		readonly audioAddress?: string;
	};
} {
	// Results and Details send this document to a Server Action. Store methods,
	// history flags and store-only indexes are not document fields; shallow selection also
	// keeps their updates from restarting an unchanged case-data request.
	const doc = useBlueprintDocShallow(pickBlueprintDoc);
	const platform = usePreviewPlatform();
	return useMemo(() => {
		const { projected, iconAddressAt, audioAt } = previewNavigationMedia(
			doc,
			language,
			profileUuid,
			platform,
		);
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
			appSettings: doc.appSettings,
			caseTypes: doc.caseTypes ?? EMPTY_CASE_TYPES,
			formOrder: doc.formOrder,
			iconAddressAt,
			audioAt,
		};
	}, [doc, language, platform, profileUuid]);
}
