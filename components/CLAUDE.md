# components: cross-component frontend conventions

The conventions every React component in the app obeys: builder, chat, preview, landing, docs. Builder-specific behavior (the flipbook, drag-and-drop, the inspector rail, the case-list workspace) lives in `components/builder/CLAUDE.md`.

## Design-system authority

The **CommCare Nova design system** leads, and it lives in this repo at
`design/`. It owns the palette, the type scale, the control anatomy, the
interaction model, the brand, and the voice. Where it and this codebase
disagree, the design system is right and the code is the thing to change.
`design/readme.md` is the intent; `design/tokens/*.css` are the values of
record; the `design/components/core/*.prompt.md` files are each primitive's
contract. Design exploration happens in the Claude Design project of the same
name (`719bad67-96ae-4c3a-8d35-f5c2029c9f51`).

**Google Material 3** remains useful background for foundations, adaptive
layout, accessibility, and content hierarchy, and **Apple HIG** for platform
polish, but neither overrides a Nova rule, and neither is permission to copy
another product's authoring model or component catalog.

The project owner's current Material 3 distillation is available on the owner's machine at
`/Users/braxtonperry/work/personal/docs/material3_design_system.md`. That path is
an execution reference, not a repo or build dependency. A supervisor or reviewer
with access reads the relevant sections while preparing a UI slice and records
every concrete new rule here or in the nearest subtree `CLAUDE.md`. Implementers
then follow the repo-recorded contract; no shipped decision or delegated task may
require undocumented access to a personal file.

Precedence is: accessibility and semantic behavior; the feature's explicit Nova
product/UX contract; the Nova design system's tokens, components, and voice;
Material 3; then Apple HIG polish. In practice:

- use semantic HTML, landmarks/headings, logical DOM and focus order, visible
  keyboard focus, and trigger-to-surface focus entry/return;
- design adaptive behavior, not a scaled desktop canvas: review compact, medium,
  expanded, large, and extra-large widths and deliberately show/hide, reflow, or
  swap panes and navigation;
- give every control the one 44px height (`--hit-target`); it is a floor for
  pointer targets and the exact height of buttons, inputs, and toggles alike,
  with adequate spacing and keyboard alternatives;
- represent enabled, disabled, hover, focus, pressed, selected, and dragged
  states consistently with the established Nova semantic tokens and more than
  color alone; and
- use restrained motion to explain state or spatial relationship, respect
  reduced motion, stabilize loading layouts, and make exits faster than entries.

`components/shadcn` remains the implementation source of generic controls. M3
guidance shapes their use and Nova's system; it does not bypass the wrappers or
introduce one-off Android-styled controls.

## Primitives come from `components/shadcn`

`components/shadcn` (shadcn on Base UI, restyled to Nova) is the ONE source of generic controls, button, badge, input, select, switch, checkbox, radio-group (`RadioGroup`, rows wearing `selectableRowCls`; an item that cannot be chosen stays focusable and says why), tooltip (`SimpleTooltip` for the everyday `content`+child case; `TooltipProvider` mounts ONCE in `(app)/layout.tsx`), dialog, alert-dialog, drawer, dropdown-menu, popover, skeleton, spinner, tabs, date-picker (`DatePicker`, the Button + Popover + Calendar composition as ONE component; feature code never assembles that popover itself and never renders a native `<input type="date">`/`"datetime-local"`, whose browser picker pops over Nova's theme), time-field (`TimeField`, locale-clock text entry, example "2:30 PM"; its strict parse/format pair lives in `lib/ui/clockTime.ts`). Never hand-roll one, never use a native `<select>`/`<dialog>`/checkbox, and never reach for raw `@base-ui/react` when a wrapper exists; a missing primitive lands via `npx shadcn add <name>` and then gets the Nova pass (icons → Tabler/iconify, `nova-*` tokens, disabled/hover rules below), the CLI writes registry-stock files, so re-adding with `--overwrite` reverts the Nova pass; restore it from git if that happens. Composites (checkbox-cards, pickers, editable rows) compose these primitives rather than duplicating them.

**A primitive rendered inside the previewed app has to be re-pointed at the `--pv-*` palette, and the override needs a `dark:` twin.** `app/layout.tsx` puts `dark` on `<html>` permanently, so a primitive's own `dark:bg-input/30` / `dark:border-input` is always live and a bare `bg-*`/`border-*` passed from a call site loses to it, pass both variants (`components/preview/form/fields/DateField.tsx` carries the worked example). Only re-point what actually differs: `--ring` and `--destructive` already resolve to the violet and rose the preview uses, so focus and error states need nothing. A token remap scoped to `.preview-theme` would retire these strings, but that wrapper also holds Nova chrome, so it is its own change.

A button-acting part (`Button`, any `*Trigger` / `*Close`) whose `render` prop swaps in a non-`<button>`, e.g. `render={<Link/>}` for a link styled as a button, must also pass `nativeButton={false}` (Base UI's documented pattern; its dev warning fires otherwise). The check is against the final DOM element, so `render={<Button/>}` into a trigger needs nothing.

Calendar's DayPicker component overrides keep stable component identities.
Parent edits and acknowledgements must not replace its native grid or focused
day button. Changing locale belongs in DayPicker's context, not a newly created
component function inside render.

## Icons

Always `@iconify/react/offline`: the default `@iconify/react` export hydrates via effects and renders an empty span for 1–3 frames. Icon data is imported synchronously (the field/module/form kind metadata in `lib/domain` carries `IconifyIcon` object data, not an id string). A missing Tabler icon goes in the project's extras file with SVG from tabler.io. This applies INSIDE `components/shadcn` too, vendored components get every library icon (lucide) swapped to Tabler.

## Deferred focus

A focus handoff after a screen or control changes is a fallback. If the person
focuses another control or starts typing before it runs, their choice wins.
Use `lib/ui/hooks/useDeferredFocus` for a one-frame handoff and keep its owner
mounted until the destination exists. Intentional modal focus traps and
readiness-gated form reveals retain their own lifecycle owners. A reveal
watches for later interaction with `onNewFocusIntent` from the moment the
form requests focus.

## Identifiers

Mint a UUID in browser code with the `uuid` package (`v4`, or `v7` where order
helps), never `crypto.randomUUID`: a browser offers it only in a secure
context, so the builder opened over plain http on a LAN address would throw.
`uuid` draws on `crypto.getRandomValues`, which every browsing context holds.
`lib/lint/randomUuid.grit` refuses `crypto.randomUUID()` here and in the
client directories of `lib`.

## Inputs

Every `<input>` / `<textarea>` gets `autoComplete="off"` and `data-1p-ignore` (keeps password managers off non-credential fields).

A label + control + helper-text + error stack is `Field` / `FieldLabel` / `FieldDescription` / `FieldError` from `components/shadcn/field.tsx` (`FieldGroup` for the stack, `FieldSet` + `FieldLegend` for a named group, a fieldset's legend is also what names the group for a screen reader, and for a Playwright `getByRole("group", { name })`). Hand-rolling that as `div` + `Label` + `p` re-invents the type scale and spacing per surface, which is how one dialog ended up a notch smaller than the rest of the app.

**No call site raises a control to the touch floor, because there is nothing to raise.** `Button`, `Input`, `Textarea`, `SelectTrigger`, and `Switch` are each exactly 44px in their one size; none takes a `size` prop except `Button`'s `size="icon"`, which is the same 44px as a square. A `SelectTrigger` that has to show a long authored value across several lines passes `wrapValue`, which swaps its fixed height for `min-h-11` and keeps the value and chevron centred; that is the only height variation in the set.

Authored names, labels, and selected values must remain legible in narrow surfaces. Let the containing row/control grow and wrap (`overflow-wrap: anywhere` for imported values with no natural breaks); do not silently truncate distinct choices into the same-looking label. A genuinely fixed compact surface needs an equally accessible full-value disclosure for pointer and keyboard users.

In Web Apps Preview, an editable case question with `webChoiceRefused` offers
“Clear selection” in the worker's language beside its warning. The action sends
an empty answer through the widget even if filtering already removed every
choice. The engine resolves the warning and checks required answers as usual.

## Dialogs

**Only the middle of a dialog scrolls.** `DialogContent` / `AlertDialogContent` is a flex COLUMN that caps its own height; the header and footer are `shrink-0` and the content between them goes in `DialogBody` / `AlertDialogBody`, which takes the remaining height and scrolls inside it. Wrap it, a dialog whose middle is left bare falls back to scrolling the whole panel, which puts the actions below the fold and carries the title and the close button off the top, so the user has to scroll back up to dismiss what they opened.

Three rules make that hold everywhere:

- **A wrapper between the panel and the header/footer defeats it.** `shrink-0` only reaches direct flex children, so a dialog whose panel holds a single `<form>` (or any grouping div) has to put `flex min-h-0 flex-1 flex-col` on THAT element and the body inside it.
- **A confirmation with no middle is handled for you.** A header sitting directly on the footer becomes the scroller itself (`[&:has(+[data-slot=…-footer])]` in both primitives), so the question scrolls and the choice stays, no call-site change and no second scrollbar when a body IS present.
- **The body's negative inline margin is load-bearing.** It cancels the panel's `p-5` and re-applies it to the content, putting the scroll track hard against the panel's inside edge rather than floating 20px in. The panels also set `[scrollbar-gutter:auto]`, because the app-wide `stable` gutter would otherwise reserve a second dead strip on a panel that no longer scrolls. A panel with its own padding (`p-0` + custom chrome) passes `className="mx-0 px-0"`.

A Base UI drawer's popup always contains `DrawerContent`. Besides providing the
primitive's semantic content boundary, that marker tells its swipe controller
that a mouse drag over readable content is text selection, not dismissal. A
popup with content mounted directly beneath it can translate the whole surface
away while someone selects chat text even though the DOM remains mounted.

## Floating elements

Use the `components/shadcn` wrappers (`dropdown-menu`, `select`, `popover`, `tooltip`) everywhere, including predicate cards and searchable pickers; never import their raw `@base-ui/react` counterparts in feature code. Rich menus with frozen search or footer regions compose the shared `DropdownMenuPortal`, `DropdownMenuPositioner`, and `DropdownMenuPopup` exports rather than rebuilding those layers. They source their chrome from `lib/styles.ts` (`MENU_*` / `POPOVER_*`), so ordinary and rich menus cannot drift. `MENU_ITEM_BASE` owns the item BOX, its 44px floor, padding, wrapping, and vertical centering: an item already grows for a second line (a description or a disabled reason) and centers its content at any height, so a call site that re-states `min-h-11`/`py-*` or re-aligns with `items-start` only reintroduces the top-heavy one-line item that centralizing fixed. Style the item's CONTENT, never its box. Those chrome constants carry `nova-floating`: any scroll area inside a floating surface drops the app-wide reserved scrollbar gutter (`globals.css`) so a short list sits flush with the popup edge, never re-add a per-popup gutter workaround; a floating scroll area that genuinely wants a reserved gutter opts back in with `[scrollbar-gutter:stable]`. A roomy `DropdownMenuContent` or `DropdownMenuSubContent` sets `preferredMinWidth` instead of a `min-w-*` class; the wrapper caps that preference against Base UI's collision-safe available width so a menu can't escape a narrow canvas. Never use `@floating-ui/react` in app code. One floating-tree coordinator owns dismiss + focus, so a dropdown with submenus needs a trigger to establish the tree. Put glass / elevated styles on the **positioner**, not the popup, `will-change: transform` on the positioner creates a compositing boundary that breaks a descendant `backdrop-filter`. **Surface and stacking plane are separate axes: the `MENU_*` / `POPOVER_*` constants describe a surface and carry no `z-*`, so every positioner states its plane itself with `FLOATING_LAYER_CLS`.** These elements portal to `document.body` and therefore stack in the ROOT context against dialogs, one that declares no plane paints by DOM order and reads as "the menu opened but nothing appeared". `FLOATING_LAYER_CLS` is `z-modal`, co-planar with dialogs, so a select or popover opened INSIDE a dialog floats above it and portal order (later mount paints later) settles ties; `z-tooltip` is the one deliberate step above. The tiers *below* it (`z-popover`, `z-popover-top`) are for in-flow overlays that stack inside an ancestor rather than escaping to the body, reaching for one on a positioner is what put an XPath validation alert behind the dialog hosting the field. No test checks each positioner for a plane (`lib/__tests__/utils.test.ts` pins only that the surface constants carry none and that `FLOATING_LAYER_CLS` wins over them), so every new positioner passes `FLOATING_LAYER_CLS` itself. A bare `<SelectValue />` requires `items` on the `Select` root: Base UI never reads the selected `SelectItem`'s children for the trigger, so without `items` (or explicit `SelectValue` children) the trigger renders the raw stored value — `needs-review` where the menu said "Needs review". Option dropdowns use the menu primitive for ARIA (selects open BELOW the trigger, `alignItemWithTrigger` stays off; a translucent glass popup over its own trigger reads as a smear); searchable pickers use autocomplete in uncontrolled mode and commit on item-press, except when the input value must be set programmatically: the GPS picker's address search is controlled with `mode="none"` so a pin-drag's reverse-geocode can overwrite the box and so an async server list replaces local filtering, and `FieldPicker` is controlled so a new selection (a pick, an undo, a peer's edit) shows its ID and discards typed text. Never reset a picker by changing its `key` instead: the remount removes the focused input, focus falls to the page, and an enclosing popover reclaims it a moment later, taking it from whatever control the person reached next. A real text input nested inside a dropdown must use `handleMenuSearchInputKeyDown` from `lib/ui/menuSearchInput`: Base UI's printable-key typeahead otherwise prevents the browser's text insertion, while navigation, activation, Escape, and Tab still need to reach the menu. Never `createPortal` a fixed-position element to `body`, it causes SSR hydration mismatches, and fixed positioning doesn't need a portal anyway. Floating surfaces come in two tiers: frosted glass and a near-opaque elevated tier that stacks above glass (glass-on-glass loses blur).

The Tiptap toolbar retains its Radix popover adapter to preserve the editor's portaled-focus boundary. Its link and image panels use Radix's `Title` and
`Description` parts for their accessible names and descriptions, with explicit
labels on each address and image-description input.

Docs use the current Fumadocs static-search hook and official dialog primitives.
Their framework adapter projects the docs route parameters onto the public base
URL; raw Next pathnames differ across the hostname rewrite during hydration.
The 404 owns its named grid area directly, so no broad `main` selector controls
ordinary library pages.

## Animation + DOM listeners

Menu and popover entrances and exits fade without scaling. A nested popup may open before its parent finishes entering; changing the anchor's measured size during that transition feeds the child's width update back into ResizeObserver. Keep those dimensions stable, with the shared `MENU_POPUP_CLS` and `POPOVER_POPUP_CLS` owning the transition.

Animate with `motion/react` (never `framer-motion`). Time-bounded animations clear their state via `onAnimationEnd` filtered on `e.animationName`, not a timer. Click-outside / Escape / observer listeners clean up through React 19 ref-callback cleanup, not `useEffect`.

## RSC + auth

Pages are Server Components; the server layout is the auth gate (`requireAuth` / `requireAdminAccess` in an RSC parent, props down). Client code must NEVER re-gate on session state, push `'use client'` down to small leaves. The Better Auth client disables refetch-on-focus (the default briefly nulls session data on tab switch, which a re-gating client would misread as signed-out).

Build recovery is URL-backed. The first `data-design-session` scope on
`/build/new` immediately replaces the URL with `/build/new?design=<id>`; a
scope that already names a materialized app reloads `/build/<appId>` when the
activation receipt was missed. Failed app cards remain links; the authorized
build page admits interrupted builds and apps with materialized design lineage,
because a later-slice failure does not invalidate the sequence-one app.
A bring-in is URL-backed too: `/build/new?hq=choose` is the picker, and
`/build/new?hq=app&…` names one CommCare HQ app and the Project it is added to.
Nothing is stored for it, so opening the address reads the app again. The flow
reads the query through `useBuilderSearchFrom`, seeded by the server so the
first paint agrees. One key in the tab's session storage lets a reload during a
create send that create again.

Chat continuations are server-issued input rounds, hydrated with the thread and
published through `data-input-round` only after the pause commits. A visible
question tool part alone grants no interaction: cards and the typed-answer
route enable only the exact pending round's tool-call IDs. Each round may
trigger one automatic answer POST; text and review pauses need a deliberate
user action. Answer attachments await the SDK's committed tool output and use
the same round ID. Stale/consumed responses freeze that Chat instance, refetch
the exact authoritative transcript, and reconnect to its active stream without
re-driving or retaining a richer local copy. Every callback belongs to both its
Project epoch and its current Chat instance. Legacy pauses without a round may
accept a deliberate fresh text turn, never automatic question replay.

A client leaf that branches its render on `useAuth().isPending` will hydration-mismatch: the auth client resolves the session synchronously client-side (`isPending` false on first paint) while SSR has none (`isPending` true), so server and client first-render differ. Gate the first render on a `mounted` flag (see `AccountMenu`).

Chat keeps staged files and text until they can be sent. A reading or failed
document disables Send and refuses keyboard/form submission. Failed files offer
retry and removal. A source rejected by the server leaves a persistent recovery
row with Read files and retry and Send without files. The first explicitly
checks/prepares the rejected documents through the existing extraction endpoint
before resending; the latter removes only unaccepted references. The ordinary
composer stays disabled until that recovery finishes. Question replies use the same admission.

## Theme

Dark "Twilight and first light": a four-step warm plum surface stack (`#171221` page → `#1d1729` wells → `#251d34` cards → `#2f2543` raised), lit by Nova's lilac and a low wash of dawn. Violet is the single non-semantic accent; emerald / amber / rose are reserved for semantic state, never decoration; dawn and orchid are light and presence, never controls. Every color is a CSS custom property in `globals.css`; never hardcode one, if a one-off color appears, promote it to a token (reuse one, or add a new `--nova-*`). Z-index is a semantic token scale, use the Tailwind classes that reference it. `cn` is taught that scale (`lib/utils.ts::Z_INDEX_SCALE`), so passing a later `z-*` token genuinely REPLACES an earlier one; add any new `--z-index-*` key there too, or the drift test in `lib/__tests__/utils.test.ts` fails. Without that list tailwind-merge keeps both classes and generated-stylesheet order (alphabetical by token name) picks the winner, which is how a Select popup meant for `z-modal` sat at `z-popover-top` and rendered behind the dialog that opened it, open but invisible.

**Contrast is calibrated into the tokens (WCAG 2.2 AA, 4.5:1; the theme is dark-only, so every text token must clear it on every surface).** The rules that keep it that way:

- **Light is action.** `--nova-action` (the luminous lilac `--nova-violet-bright`) is the primary CTA fill, and it is the brightest thing on the page. There is no separate "blue'd" button hue. `--nova-violet` stays the brand accent: borders, glow, the logo, violet-tinted fills, selected states, dots.
- **No fill carries white text.** Every accent fill (action lilac, dawn, emerald, amber, rose, orchid) is luminous and takes dusk text, `--nova-action-ink` (which is `--nova-void`, 8.2:1 under the CTA). `text-white` on a fill is always wrong.
- **Two names, and which one you want depends on what you are naming.** `commcare nova` (always lowercase, even opening a sentence) is the PRODUCT and the wordmark: accounts, apps, plans, and billing belong to it. `Nova` (capitalized) is the AGENT you talk to, so it takes verbs a person takes — Nova asks, builds, answers, doesn't bill. The test is whether you could swap in a colleague's name: "your Nova account" fails it and is really the product, while "Nova doesn't bill anything on top" passes. The two rules point opposite directions on purpose and both have been swept, so a violation is a regression.
- **Dawn is light, never a control.** `--nova-dawn` is the logomark's crescent, the low warm bloom behind hero surfaces, and rare quiet celebration. Never a border, never a fill, never semantic.
- **The sphere has a size floor, and `Logo` enforces it.** The brand guideline draws the flattened crescent for "favicons, avatars, and anything under 32px", so `Logo` picks the variant from the size rather than trusting each call site to remember: under `FULL_MARK_MIN` it renders flat, and `variant="flat"` only forces it where the size alone wouldn't (a light background, print). A 14px full sphere in a header is the favicon's own argument used against it.
- **The full sphere has one diameter: 44px.** The three flat rungs hold the illustration's ratio (wordmark ~1.3× the mark); the two rungs that render the full mark, `chrome` and `hero`, both pin it at 44px, so the landing page and the header show the same world rather than two sizes of it. `chrome` set the number, because 44 is the control band every header control stands in, and neither rung scales the wordmark with the sphere: in chrome proportional type would be 57px, which makes the lockup taller than the buttons beside it and turns the header into a title card (the sphere is the brand and the word is its label, so the type stays at 32px), and in hero a proportional 56px wordmark overflows the landing's `max-w-md` column, so the type keeps its 48px display size. The header shows the mark alone below 800px, which is the width the ROW measures rather than a nominal "phone" one: the nearest named breakpoint below it would take the word away for another 244px of perfectly usable width.
- **One header, mounted once, for the whole signed-in app.** It lives in `(app)/layout.tsx` (`components/ui/AppChrome.tsx`), ABOVE both route groups, because `(site)` and `build` are siblings: a header owned by either is destroyed and rebuilt on every crossing, and nothing that is rebuilt can animate across the moment it is rebuilt. `components/ui/AppHeader.tsx` is the presentational band — 64px (one 44px control with real air, and the same band the builder's breadcrumb and sidebar headers already stand in; 60px on windows under 360px tall), `px-2 sm:px-4`, and a mark with no padding of its own so the band's inset is the only thing between the sphere and the edge. **No filling may set the height, the insets, or the brand**: two headers 8px apart with their marks 4px apart is what this replaced, and the hop was visible on every crossing. `stacked` is the one geometry variant, for a row too narrow to hold its tools beside everything else — the tools take their own row, nothing shrinks, and the tools and account boxes keep their identities across that switch because they can own live subscriptions or portal targets. The band observes intrinsic slot widths, including Preview identity/language and presence changes, and adds a tools row before they overlap. When the center cannot fit between the mark and account either, it gets its own row. Measure the same content in both layouts so the header can return to one row. Responsive header controls transition colors only: animating widths/padding at a breakpoint makes the fit change during menu positioning.
- **A surface fills the band from below, by claim and portal** (`components/ui/headerSlots.tsx`). The builder's controls read the doc and session stores, which live far under the band, so they stay in the builder's tree — where context reaches them — and only their DOM lands in the band's cells. Alongside that they CLAIM the band (`homeLabel`, `markOnly`, `stacked`), and the site's own menus, which are simply the UNCLAIMED state, step aside for the duration. **The claim belongs to the APP, not the route**: `/build/new` before a send has no app, so it claims nothing and wears the site band exactly — nav, switcher and all — and the band changes hands when a build STARTS. Taking the menus away when the page merely opens makes a screen the user has committed nothing on feel like somewhere they cannot leave. Claims are compared by value, so rebuilding one every render is free.
	- **An affordance that must be reachable from EVERY surface belongs in the account menu, not the band's own menus.** The site's menus are the UNCLAIMED state, so anything standing in them is gone for the whole of a build. That is right for navigation (the builder is where you navigated TO) and wrong for help, which someone reaches for most during a build: Docs and Give feedback are rows in `AccountMenu`, beside Files and Settings, because the account control is the one thing the band carries on every signed-in surface.
	- **A claim can only come from BELOW the band, so the band's server render is structurally unclaimed** — it emits the whole lockup and the site's menus whatever the surface. Three things cover that, and each covers a different instant. The site's menus are server-rendered UNCONDITIONALLY, because they are the only navigation on every non-builder page and gating them on a client mount takes them out of the HTML entirely (invisible for the whole hydration window, absent for good if the bundle never lands). A page that is ALREADY a build says so in its HTML (`build/[id]/layout.tsx` renders `data-nova-build-open`), and one `:has()` rule in `globals.css` collapses the wordmark and hides the site menus from the FIRST PAINT, with no script and nothing to animate. And `BuilderBandClaim`, in that same layout, claims in the first client commit, ahead of a page that awaits an app snapshot.
	- **`handoff` is on the claim because the band cannot infer it.** Watching `markOnly` go true cannot tell a build STARTING from a page that was already a build settling in — from the band's side both are "the mark lost its word", since its own first render is always unclaimed. Only the claiming surface knows, because it knows whether it opened with an app. Get this wrong and every hard load of a build plays the brand gesture.
	- **The Builder account menu portals from inside `BuilderProvider`, just like Preview and Publish.** Its Files dialog needs the live session, Project-reset registry, and explicit `appId`; a menu rendered by `AppChrome` cannot inherit those contexts from a descendant. The site menu instead receives `canManageFiles` from the active Project. The account position remains in the one header band.
- **Nothing in the band simply appears.** `components/ui/headerMotion.tsx` is the one arrival/departure for every cluster on every surface: in from just above, out the same way, exits about two thirds the length of entrances, and an arrival delayed by `HEADER_HANDOFF_DELAY` so a swap reads as one gesture with two beats. **`AnimatePresence` is the switch, and its absence is a decision**: a cluster wrapped in one lingers on the way out, and a cluster that isn't is gone the instant its condition turns false. The builder's controls are deliberately the second kind — they leave because app access stopped being resolved, and an element mid-fade is still on screen and still takes a click, which is the whole point of unmounting them. Render the presence UNCONDITIONALLY and let its child come and go; swapping the presence itself for other content takes the exit with it. **The leaving and arriving clusters share one grid cell, stacked**: side by side they both hold layout width for the length of the swap (an entering cluster is transparent, not weightless), and the visible menus would jump sideways to make room for something nobody can see yet. That placement rule reaches DIRECT children only, so a portal target inside the cell must be a real box — `display: contents` is skipped by the rule while the portaled cluster it holds, which is the actual grid item, is left unplaced and auto-flows into a second row.
- **The mark's hover text appears only when the wordmark isn't beside it** — a bare sphere needs naming, a lockup does not, and a tooltip repeating the words already on screen is noise centred under the wrong thing. It is composed from the `Tooltip` / `TooltipTrigger` / `TooltipContent` primitives rather than `SimpleTooltip`, which returns its child BARE when there is no content: that moves the mark between two positions in the tree, React rebuilds the link, and the fresh `Logo` renders already collapsed — the handoff loses its wordmark half while the sphere, owned by the band and not remounted, still swells. Keep the trigger, drop only the popup.
- **The chrome wordmark collapses; it is never swapped away.** `Logo`'s `chrome` rung sets the word in a grid track that goes to `0fr`, with the gap riding inside it as the clip's padding so word and gap leave together. Two independent reasons close that track and they share one collapse: `markOnly` (the SURFACE — inside a build the app carries its own name, and the sphere is now the exit) and the row's own width rule above. Direction owns the curve: collapsing accelerates because the word is being drawn in, unfolding decelerates on the shared entrance ease because it is arriving.
- **The lockup aligns on the lowercase INK, not on the two boxes.** The ink band sits 0.132em below the text box's centre, so centring the boxes leaves the mark visibly high. `Logo` moves whichever box is the shorter of the two: the mark drops when the type is taller, the type rises when the mark is. Moving the wrong one carries it outside the lockup, which is how a taller-than-type mark taking the drop ends up hanging the sphere below the header row. (On the near-square `hero` rung the drop pokes a few pixels past the line box; a transform moves paint, not layout, so nothing beside it shifts.) **Chrome floors the text baseline to a whole pixel**, so a rung whose `0.875 × font-size` is not an integer lands up to a pixel high however right the constant is; that is why `chrome` is 32 and not 33. Verify with a baseline probe (a zero-sized `inline-block` on `vertical-align: baseline`, whose bottom edge IS the baseline) plus an 8×-rasterised canvas scan for the real ink extents. Reconstructing the baseline from half-leading arithmetic reports a 3px error that is not there, and `actualBoundingBox*` is rounded enough to hide the pixel-flooring that is.
- **The mark's standby state is weather, and its hover state is the rim.** Two separate animations with two separate jobs, both CSS, both in `globals.css` rather than in `Logo` (half of it is a hover state the component cannot see). Standby is a TERMINATOR crossing a globe, and three things make it read that way rather than as a shape resizing. It is **one ellipse of light anchored at the limb** (`77% 92%`, where 147deg meets the edge) growing outward across the face, so the crescent is never drawn — it is what is left where that ellipse crosses the body, with `border-radius` doing the cutting. Anything centred in the middle closes in from every side at once and reads as a disc shrinking. It grows on **two independent axes**, `--nova-logo-dawn-reach` along the light and `--nova-logo-dawn-spread` across it, driven by **two animations on unrelated periods** (9.36s and 7.2s, both derived from `--duration-breathe`) that realign only every 93.6s, because a single cycle returns to frame one on the beat and that return is what reads as a rewind. And the rise declares `linear` with **per-keyframe easing**: light sweeping a sphere at a steady rate does not appear steady, so segments low on the face ease in and high ones ease out. One curve across the whole cycle is what makes it look like a flat shape sliding into place. Do not reintroduce a conic gradient for the angular falloff — it converges to a point at the centre, so as soon as the light reaches past the middle it shows its apex and the mark reads as a folded paper fan. **The dawn belongs INSIDE the silhouette**, so its place in the paint order is load-bearing: it shares the body's box and paints over it, because under the body only the spill past the edge shows, and that is a halo around the sphere rather than first light on it. For the same reason its softness lives in the gradient's stops and not in a `filter` — a blur renders past the element's own box and puts the warmth back outside the edge. Hover belongs to `.nova-logo-rim`, which brightens and sharpens, with `.nova-logo-pulse` swelling from zero over it — starting and ending at nothing so pointing at the mark and leaving it neither jump. **Only a mark inside an `a` or a `button` reacts at all**, because lighting a logo that sits on a landing page promises a click that does nothing. Every layer is sized in `em` against the mark's own `font-size`, which `Logo` sets to the mark's diameter, so one rule serves the 14px docs mark and the 44px header mark; that `font-size` is load-bearing, and without it a 44px mark beside 32px type lights its edge as if it were 32px across. Reduced motion is served by the global near-zero rule, which drops each layer back to the values declared on its own class, so **those resting values must read as mid-wave** — they are the entire still-mark appearance, and a keyframe extreme there looks caught rather than settled. There is a third state, and it happens once: **the handoff**, when a build starts and the lockup collapses. The word is drawn in, and then the sphere plays the hover gesture as a one-shot — the rim passing through exactly its hover values, the swell riding over it — on the beat the word lands, so the two halves read as cause and effect. It is armed by the collapse itself and never by a caller (a header that renders `markOnly` from its first frame never had a word to take in), and it clears on `animationend` rather than a timer, so state and animation cannot disagree. Every absorb keyframe starts and ends at the resting value its class declares, so removing the animation moves nothing.
- **The logomark appears once on screen at a time.** It breathes; a second one running the same wave beside it stops reading as presence. So `/build/new` carries the whole lockup in the header rather than a hero over the chat box (Nova began as that logo above that box, which is why it was there), the builder's own loading state is a spinner rather than a second lockup under the mark already in the band, and starting a build draws the one that is left into the sphere it leaves by. The flat sibling in the favicon does not count.
- **A keycap animates its cap, never its ink.** `.nova-keycap` pins its fill, border, shadow, and travel to one frame, eases only opacity, and deliberately omits `color`. Hover and press move the cap and leave the text alone, so nothing needs an animated colour — and a control that SWAPS variant needs it left out, because the crown is a gradient and gradients between different colour spaces do not interpolate. The fill changes in one frame while an animated colour crawls behind it for 200ms, which is the Preview toggle sitting in pale-text-on-a-bright-cap long enough to read as a rendering bug. Any control that flips between a luminous fill (dusk ink) and a tinted one (light ink) depends on this.
- **Don't fade text with opacity.** `text-nova-*/NN` and `opacity-*` on a text element drop it below AA on dark surfaces; step down the solid ladder (`text` → `secondary` → `muted`) instead. Opacity dimming is only for genuinely disabled affordances, which WCAG exempts.

**Interaction states** are measured in *perceptual lightness* (oklab/oklch L, because WCAG relative luminance is not perceptually uniform, so a fixed luminance step looks uneven across colors). The model is color-independent:

- **Hover is always more light, never less.** A solid fill hovers to the base mixed one step (10%) toward white in oklch: the `--*-hover` tokens are `color-mix(in oklch, <base>, white 10%)`. The oklch mix holds the hue so nothing washes out, and dusk text gains contrast as the fill lifts. CTAs add a glow swell. A hover that dims or fades is a bug.
- **Buttons are soft keycaps.** A crown gradient lit from above over a darker side wall `--key-wall` (3px) tall, and press is real travel: the cap sinks as the wall collapses. The whole anatomy lives in the `.nova-keycap-*` classes in `globals.css`; `components/shadcn/button.tsx` only picks a variant and lays out the label. Ghost and link stay flat text-tier with a 1px press nudge, which is exactly what makes the keycaps read as actionable beside them.
- **One control height, no ladder.** Button = input = toggle = 44px (`--hit-target`), each in exactly one size. `size="icon"` is that same 44px as a square. The floor also covers menu items, composer controls, dialog actions, and icon buttons near text. **If a layout seems to need a smaller button, change the layout, never the button.** The one sanctioned exception is the chat attachment chip (`components/chat/AttachmentChip.tsx`): a 44px control inside a 32px pill extends its hover/press bounds past the visible chip, which reads as broken highlights floating around the chrome, so its controls are compact chip-local buttons clipped to the chip and focused with the inset ring. Do not cite it as precedent for shrinking a standalone control.
- **A className on a Button sets layout, never anatomy.** Width, margin, and grid placement are fine; height, padding, radius, color, and shadow are the variant's job. The same rule covers a `*Trigger` whose `render` is a Button: its className merges onto that Button, so anatomy spelled there is the same override one step removed. **If a layout looks like it needs a smaller control, change the layout** — a strip that can't hold four real-sized tabs scrolls sideways, an action that can't sit beside a heading takes its own row.
- **The variants, and what each is for.** The design system names seven (`default` the lilac keycap, `secondary`, `outline`, `destructive`, `warning`, `ghost`, `link`). Nova adds three, and between them they cover everything that used to be reached by overriding: `ghost-destructive` and `ghost-action` are ghost's semantic siblings, identical anatomy with the hue as the only difference, for the inline icon and text actions whose intent is destructive or constructive and where a rose or lilac keycap would shout; `field` is a trigger that PRESENTS a value and opens a menu (the expression-card pickers, "which case does this change", the date picker), wearing the input's anatomy instead of a crown and growing rather than truncating an authored name.
- **Four shapes are not Buttons at all**, and live as shared treatments in `lib/styles.ts` because each was previously re-spelled at every call site: `DISCLOSURE_ROW_CLS` (a "More settings" trigger that spans its container and reveals rather than acts), `LIST_ROW_CLS` / `LIST_ROW_INTERACTIVE_CLS` (the primary target filling a card row edge to edge — pick by whether the row around it already lights up, because two nested hovers is a seam), `POPOVER_ROW_CLS` (a choice in a popover, sharing the real menu-item box), and `selectableRowCls` / `selectableSegmentCls` / `selectableIconCls` / `selectableMenuItemCls` (a control that holds a SELECTED state — four boxes over one skin, so a selected tab, a selected sidebar row, and the chosen item in a menu read as the same idea in different geometry).
- **Selected is a skin, never a background painted under an action variant.** A `ghost` Button with a selected tint keeps ghost's own neutral hover, and that hover REPLACES the tint — so pointing at the tab you are already on visibly dims it, which is the exact opposite of the hover rule. Dropping the hover to avoid that is the other half of the same bug: the one chosen row becomes the only thing on screen that never answers the pointer. The shared skin composes both — selected sits above idle in lightness, and hovering either goes one step further up (measured in oklab L: idle 0.21 → idle-hover 0.26 → selected 0.29 → selected-hover 0.34 on the workspace strip). Base UI menus drive rows through `data-highlighted` rather than `:hover`, which is why the menu member of the family is spelled in that vocabulary.
- **A state the primitive already draws needs no branch.** `aria-invalid` and `disabled` are styled by the button itself; passing the attribute and then also spelling out a rose border or a dimmed label says it twice and lets the two drift.
- **Foreground icon/text controls** climb a 3-rung ladder: idle `text-nova-text-secondary` → hover `text-nova-text` → disabled = idle at `--disabled-opacity`.
- **Disabled = `opacity-(--disabled-opacity)` (0.6) everywhere**, one value, calibrated so keycap labels hold ≥3.6:1 and secondary-base text ≥3:1 on every surface in the stack. Don't reintroduce 30/40/50.
- **Disabled keeps pointer events and shows `cursor-not-allowed`; hover effects are gated so they never fire while disabled** (`not-disabled:hover:` / `not-data-[disabled]:hover:`). `pointer-events-none` would silence the cursor; an ungated hover restyle on a disabled control falsely signals interactivity. The shadcn button/select/switch already encode this, and hand-rolled interactive elements must too. Disabled text controls are also `select-none`: a selection swept from surrounding text (double-clicking a status line above a frozen composer) otherwise paints a highlight across the control's placeholder, gluing two unrelated interaction levels into one selection.
- **One keyboard focus ring, keyboard-only.** Violet-bright border plus a soft 3px ring at 45% alpha. Anything focusable that is not already a Button, Input, Textarea, or Select wears `.nova-focusable` (or `.nova-focusable-inset` inside a clipping parent, `.nova-focusable-within` on a wrapper) rather than inventing a ring. An InputGroup owns the ring on its wrapper; its inner Input or Textarea opts out so the control cannot draw a clipped internal divider. A mouse press never leaves a standing ring.
- **Radius is soft everywhere.** Inputs and cards 12px (`rounded-lg`); buttons, dialogs, menus, and popovers 18px (`rounded-xl`); the composer 24px; badges are full pills. Genuinely round is reserved for toggles and the brand dot.
- **Motion settles, never snaps.** Default UI transitions are 0.2s; entrances fade and rise on `--ease-out`; ambient motion (the 3.6s breath, blooms) is slow enough to ignore. Reduced motion uses near-zero durations, not `none`, so lifecycles still complete.

**Voice.** Sentence case everywhere except the product name, which is always lowercase `commcare nova`. No em dashes, in UI copy or docs or code comments; a comma, a colon, or a new sentence carries the aside. No ellipsis in buttons, menu items, or placeholders, including in-progress labels ("Creating blank app", not "Creating blank app…"). Skip the period on single-line labels, tooltips, placeholders, and one-sentence dialog bodies. Use contractions, spell out Latin abbreviations, write "and" not "&", and use `·` as the metadata separator. Errors take responsibility and offer the next step. No emoji.

**Reviewed-build chat.** The design protocol's contract/review/revision tool
parts render in the conversation as the same grouped, plain-language tool
cards the build tools use (`lib/chat/toolSummary.ts` carries their action
phrases; a run of them collapses under "N design steps"), so the transcript
shows the work happening instead of bare stacked thinking blocks — but their
raw payloads never face the user: the model-facing success instructions and
rejection diagnostics are suppressed (`toolDetail` returns null for the
protocol set in `lib/chat/internalToolParts.ts`), and a rejected call reads
as a silent failed row Nova's own prose explains. The reviewed outline names
review status without finding counts or severity language. Its cards scroll
with the transcript, while the one live design stage line is the final status
directly above the composer. A terminal design-build error replaces any stale
working stage; automatic recovery never invents a user-authored retry message
in the transcript.

The design-only `waitForInput` terminal is also protocol-internal. It renders
no mutation row or interactive card. Its completed durable tool part still
drives the activity line to the needs-input state after the stream closes, and
its short visible acknowledgement is replayed with that tool part after process
replacement so the hold never appears beneath an unanswered user message. Only
the person's next message resumes the design. It never enters the
answered-`askQuestions` auto-resend path. If that typed continuation fails
before the server accepts it, the retained optimistic message gets one explicit
Try again action that resubmits the exact transcript without appending a second
message or replacing the paused hold twice. That retry synchronously reclaims
the design-backed creation path before it sends, so the still-fading blank-app
action cannot race it.

The activity row directly above the composer is the chat surface's only
rotating progress indicator. A disabled send button keeps its send arrow, and
in-flight tool rows, attachment chips, thread rows, and secondary actions use
still semantic glyphs. Expanding a batched tool run must never reveal one
spinner per call. The conversation stays pinned throughout the shared
near-bottom range; only moving beyond it reveals the scroll-to-latest button,
and browser scroll anchoring stays disabled because `ChatScrollController` is
the sole owner of transcript following.

Question-card answer handlers belong to the currently committed card identity.
A final answer retires that handler synchronously, so repeated activation or a
callback from an unmounted card cannot publish twice. Thread recovery keeps a
longer local text or reasoning part only when the server part is its strict
prefix and the remaining part metadata agrees; equal part counts alone do not
prove equal transcript progress.

## Component tests

Read `docs/testing.md` before adding or substantially changing tests. Test observable
behavior at the smallest boundary that can catch the defect. Own and await async
work through teardown, including failure paths; never copy sleeps or blanket
cleanup from an existing test.

Task lists can legitimately be empty after work is complete. Describe the
availability condition neutrally; do not tell a worker to change app settings
merely because existing records no longer qualify for that task.

## Documentation search

`components/docs/DocsProvider.tsx` passes the complete `useStaticSearch` result
to Fumadocs' `SearchDialog`. Its list owns failure announcements, stale-result
labels and keyboard selection reset. Nova's wording belongs in
`lib/docs/translations.ts`, including both search failure keys; do not add a
second error status outside the list.
