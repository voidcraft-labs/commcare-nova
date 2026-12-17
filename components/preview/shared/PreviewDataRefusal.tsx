"use client";

/**
 * The running app's refusal of data a device holds none of: no places for
 * the worker, a table with no rows (`lib/preview/engine/dataRefusal.ts`).
 * A phone stops there, so Preview shows what it does and what to change, in
 * place of the screen, and reports nothing: the app is right, the data is
 * empty.
 *
 * A form's refusal arrives on the engine's entry state, and a menu, Search or
 * form screen holds the refusal of what it reads as its own state
 * (`engine/dataRefusal.ts::readPreviewScreen`), so none leaves the render as
 * an error a framework would log. {@link PreviewDataRefusalBoundary} stays
 * around each menu screen and the form screen as the backstop for a read no
 * screen holds yet; it passes every other error to the boundary above it.
 * It catches only while Preview runs the app: the authoring canvas reads no
 * worker's data, so a refusal there is a fault and is reported as one.
 */

import React from "react";
import {
	useBuilderLanguage,
	useLocalizedField,
} from "@/components/builder/localization/BuilderLocalizationProvider";
import { FORM_PRIMARY_ACTION_CLS } from "@/components/preview/screens/formActionButtonStyles";
import { useBlueprintDocApi } from "@/lib/doc/hooks/useBlueprintDoc";
import { useModule } from "@/lib/doc/hooks/useEntity";
import { useProseProjection } from "@/lib/doc/hooks/useProseProjection";
import { usePersonas } from "@/lib/doc/hooks/useUserCollections";
import type { Uuid } from "@/lib/domain";
import {
	type PreviewDataRefusalReason,
	type PreviewDataRefusalStage,
	previewDataRefusalOf,
	previewDataRefusalSubject,
	searchInputForTable,
} from "@/lib/preview/engine/dataRefusal";
import { usePreviewLookupStatus } from "@/lib/preview/engine/useLookupPreviewData";
import { useSelectedPreviewIdentity } from "@/lib/preview/hooks/useSelectedPreviewIdentity";
import {
	type DataRefusalCopyNames,
	type DataRefusalSurface,
	dataRefusalCopy,
	runtimeMessage,
} from "@/lib/preview/runtimeMessages";
import { useEditMode, usePreviewPersonaUuid } from "@/lib/session/hooks";
import { AndroidScreenMediaScope } from "./AndroidScreenMediaScope";

export interface PanelProps {
	readonly surface: DataRefusalSurface;
	readonly reason: PreviewDataRefusalReason;
	/** The module whose Search screen refused, which names its prompt. */
	readonly moduleUuid?: Uuid;
	readonly action?: PanelAction;
}

export function PreviewDataRefusalPanel(props: PanelProps) {
	const fieldUuid =
		props.reason.kind === "empty-choice-table"
			? props.reason.fieldUuid
			: undefined;
	return fieldUuid === undefined ? (
		<RefusalPanel {...props} />
	) : (
		<QuestionRefusalPanel {...props} fieldUuid={fieldUuid} />
	);
}

function QuestionRefusalPanel(
	props: PanelProps & { readonly fieldUuid: Uuid },
) {
	const projectProse = useProseProjection();
	const question = useLocalizedField(props.fieldUuid);
	const label =
		question !== undefined && "label" in question && question.label
			? projectProse(question.label)
			: undefined;
	return <RefusalPanel {...props} question={label || undefined} />;
}

function RefusalPanel({
	surface,
	reason,
	moduleUuid,
	action,
	question,
}: PanelProps & { readonly question?: string }) {
	const { language } = useBuilderLanguage();
	const lookup = usePreviewLookupStatus();
	const personaUuid = usePreviewPersonaUuid();
	const worker = usePersonas().find(
		(persona) => persona.uuid === personaUuid,
	)?.name;
	const module = useModule(moduleUuid);
	const named =
		reason.kind === "empty-choice-table"
			? searchInputForTable(
					module?.caseListConfig?.searchInputs ?? [],
					reason.tableId,
				)
			: undefined;
	const input = named === undefined ? undefined : named.label || named.name;
	const subject = previewDataRefusalSubject(
		reason,
		lookup.kind === "data" ? lookup.data : undefined,
	);
	const names: DataRefusalCopyNames = {
		...(worker === undefined ? {} : { worker }),
		...(question === undefined ? {} : { question }),
		...(input === undefined ? {} : { input }),
	};
	const copy = dataRefusalCopy(language, surface, subject, names);
	return (
		<div className="flex h-full items-center justify-center px-6 py-10">
			<div
				role="alert"
				data-preview-data-refusal={subject.kind}
				data-preview-data-refusal-surface={surface}
				className="flex max-w-md flex-col items-start gap-4 rounded-2xl border border-pv-input-border bg-pv-surface p-6 shadow-sm"
			>
				<div className="space-y-2">
					<h2 className="text-lg font-semibold text-nova-text">{copy.title}</h2>
					<p className="text-sm leading-relaxed text-nova-text-secondary">
						{copy.body}
					</p>
				</div>
				{action !== undefined && (
					<button
						type="button"
						onClick={action.onClick}
						className={FORM_PRIMARY_ACTION_CLS}
					>
						{action.label}
					</button>
				)}
			</div>
		</div>
	);
}

/** The screen a refusal boundary stands around. */
export type RefusalBoundarySurface = "menu" | "form";

interface PanelAction {
	readonly label: string;
	readonly onClick: () => void;
}

interface BoundaryProps {
	/** `menu` for a menu screen, `form` for the form screen; a refused choice
	 * list is its Search screen's, whatever this says. */
	readonly surface: RefusalBoundarySurface;
	readonly moduleUuid?: Uuid;
	/** The panel's next step: the form screen's Back. */
	readonly action?: PanelAction;
	/** Whether Preview is running the app. The same screens render the
	 * authoring canvas, which reads no worker's data and shows no phone's
	 * stop, so a refusal caught there is passed on as the fault it is. */
	readonly previewing: boolean;
	/** Changing it tries the screen again: the screen itself, the lookup data,
	 * the worker and the mode each can make the data there or take the read
	 * away. */
	readonly resetKeys: readonly unknown[];
	/** The document, which the boundary watches only while it shows a
	 * refusal: any edit can be the one that fixes it, so each tries the
	 * screen again. */
	readonly doc: RefusalDoc;
	readonly children: React.ReactNode;
}

/** What a document store publishes: its document beside state of its own. */
interface RefusalDocState {
	readonly doc: unknown;
}

/** A document store: each commit replaces its document, and a write of the
 *  store's own flags publishes the same document again. */
interface RefusalDoc {
	readonly subscribe: (
		listener: (state: RefusalDocState, previous: RefusalDocState) => void,
	) => () => void;
	readonly getState: () => RefusalDocState;
}

interface BoundaryState {
	readonly error: unknown;
	readonly caughtWith: readonly unknown[] | undefined;
	/** The document when the refusal was caught. */
	readonly caughtAt: unknown;
}

/** What the boundary does with its document watch after it renders. */
export interface RefusalWatchStep {
	/** Drop the watch it holds. */
	readonly unwatch: boolean;
	/** `watch` the document, `retry` the screen now, or neither. */
	readonly next: "watch" | "retry" | "none";
}

/**
 * The boundary watches the document exactly while a refusal shows, and the
 * document it is given, so no commit after the refusal goes unseen: one that
 * landed before the watch began, or a different document, tries the screen
 * again at once.
 */
export function refusalWatchStep(args: {
	readonly refused: boolean;
	/** The document the boundary watches, if any. */
	readonly watched: RefusalDoc | undefined;
	readonly doc: RefusalDoc;
	readonly caughtAt: unknown;
}): RefusalWatchStep {
	const { refused, watched, doc } = args;
	if (!refused) return { unwatch: watched !== undefined, next: "none" };
	if (watched === doc) return { unwatch: false, next: "none" };
	return {
		unwatch: watched !== undefined,
		next: doc.getState().doc === args.caughtAt ? "watch" : "retry",
	};
}

/**
 * The panel the boundary shows for an error a screen threw as it rendered,
 * or `undefined` for one it rethrows: an error that is not Core's data
 * refusal, and any error on the authoring canvas, where no screen reads a
 * worker's data. A refused choice list is its Search screen's; on the form
 * screen the refusal names its own stage, since a read at the links comes
 * after the form was saved. The screen's next step rides along.
 */
export function boundaryRefusalPanel(
	error: unknown,
	screen: Pick<
		BoundaryProps,
		"surface" | "moduleUuid" | "action" | "previewing"
	>,
): PanelProps | undefined {
	if (!screen.previewing) return undefined;
	const refusal = previewDataRefusalOf(error);
	if (refusal === undefined) return undefined;
	const stage: PreviewDataRefusalStage | "menu" =
		screen.surface === "form" ? refusal.stage : "menu";
	return {
		surface: refusal.reason.kind === "empty-choice-table" ? "search" : stage,
		reason: refusal.reason,
		...(screen.moduleUuid === undefined
			? {}
			: { moduleUuid: screen.moduleUuid }),
		...(screen.action === undefined ? {} : { action: screen.action }),
	};
}

/** The state that renders the screen again. */
const RETRY: BoundaryState = {
	error: undefined,
	caughtWith: undefined,
	caughtAt: undefined,
};

/**
 * Catch Core's data refusal while Preview renders a menu, Search or form
 * screen, and show the screen's refusal panel in its place; let every other
 * error, and every error on the authoring canvas, reach the boundary above,
 * which reports it as the fault it is.
 */
export class PreviewDataRefusalBoundary extends React.Component<
	BoundaryProps,
	BoundaryState
> {
	state: BoundaryState = {
		error: undefined,
		caughtWith: undefined,
		caughtAt: undefined,
	};
	#watch: { readonly doc: RefusalDoc; readonly stop: () => void } | undefined;

	static getDerivedStateFromError(error: unknown): Partial<BoundaryState> {
		return { error };
	}

	static getDerivedStateFromProps(
		props: BoundaryProps,
		state: BoundaryState,
	): Partial<BoundaryState> | null {
		if (state.error === undefined) return null;
		if (state.caughtWith === undefined)
			return {
				caughtWith: props.resetKeys,
				caughtAt: props.doc.getState().doc,
			};
		const changed =
			state.caughtWith.length !== props.resetKeys.length ||
			state.caughtWith.some((key, index) => key !== props.resetKeys[index]);
		return changed ? RETRY : null;
	}

	componentDidMount(): void {
		this.#watchWhileRefused();
	}

	componentDidUpdate(): void {
		this.#watchWhileRefused();
	}

	componentWillUnmount(): void {
		this.#watch?.stop();
		this.#watch = undefined;
	}

	/** Watch the document exactly while a refusal shows (`refusalWatchStep`). */
	#watchWhileRefused(): void {
		const { doc } = this.props;
		const step = refusalWatchStep({
			refused:
				this.state.error !== undefined &&
				boundaryRefusalPanel(this.state.error, this.props) !== undefined,
			watched: this.#watch?.doc,
			doc,
			caughtAt: this.state.caughtAt,
		});
		if (step.unwatch) {
			this.#watch?.stop();
			this.#watch = undefined;
		}
		if (step.next === "retry") this.setState(RETRY);
		else if (step.next === "watch")
			this.#watch = {
				doc,
				stop: doc.subscribe((state, previous) => {
					if (state.doc !== previous.doc) this.setState(RETRY);
				}),
			};
	}

	render() {
		const { error } = this.state;
		if (error === undefined) return this.props.children;
		const panel = boundaryRefusalPanel(error, this.props);
		/* Not the data's doing: rethrow so the outer boundary reports it. */
		if (panel === undefined) throw error;
		return <PreviewDataRefusalPanel {...panel} />;
	}
}

/**
 * A menu, Search or form screen under the refusal boundary. It tries the
 * screen again when the document, the lookup data, the worker or the screen
 * itself changes, since each can give the device the data it lacked, and
 * when Preview starts or stops running the app, since the authoring canvas
 * reads none of it. The form screen passes `back`, the Back its own refusal
 * panel offers, so a phone's stop on a form reads the same whichever of the
 * two shows it.
 */
export function PreviewDataRefusalScope({
	screenKey,
	surface = "menu",
	moduleUuid,
	back,
	children,
}: {
	readonly screenKey: string;
	readonly surface?: RefusalBoundarySurface;
	readonly moduleUuid?: Uuid;
	readonly back?: () => void;
	readonly children: React.ReactNode;
}) {
	const doc = useBlueprintDocApi();
	const lookup = usePreviewLookupStatus();
	const worker = useSelectedPreviewIdentity();
	const mode = useEditMode();
	const { language, profileUuid } = useBuilderLanguage();
	return (
		<PreviewDataRefusalBoundary
			surface={surface}
			{...(moduleUuid === undefined ? {} : { moduleUuid })}
			{...(back === undefined
				? {}
				: {
						action: {
							label: runtimeMessage(language, "back"),
							onClick: back,
						},
					})}
			previewing={mode === "preview"}
			resetKeys={[screenKey, lookup, worker, mode]}
			doc={doc}
		>
			<AndroidScreenMediaScope
				enabled={mode === "preview"}
				screenKey={screenKey}
				worker={worker}
				language={language}
				profileUuid={profileUuid}
			>
				{children}
			</AndroidScreenMediaScope>
		</PreviewDataRefusalBoundary>
	);
}
