# Development notes

- `npm run typecheck` / `npm test` before handing changes over. Tests run the
  real `git` binary against a temp-dir fixture repo; keep them hermetic.
- The client bundle must not import anything from `server/`, not even types —
  shared data types live in `shared/types.ts`.
- Reloading is safe anytime (no provider sessions to lose):
  `paseo plugin reload git-manager`. Client-side changes may need the Paseo
  app to reload the plugin bundle (reopen the panel or restart the app).
- The daemon runs Paseo 0.18.2 — keep `paseo-plugin.json` requirements and the
  `@getpaseo/plugin` devDependency aligned with it.
- New git read paths: add the parsing as an exported pure-ish function in
  `server/git-ops.ts` plus a fixture-repo test before wiring an RPC contract
  in `shared/contracts.ts` and a handler in `index.server.ts`.
- Tests load `server/git-ops.ts` straight into Node, so the modules it
  imports need the explicit `.ts` extension (`./repo-discovery.ts`); only
  the bundled entry points may import without one.
- Layout follows the measured panel width. GitPanel decides the layout
  (`PHONE_WIDTH`, `NARROW_WIDTH`, `STACK_WIDTH`, `MEDIUM_WIDTH`) and hands
  one `Metrics` down through `MetricsContext`, with the phone flag through
  `TouchContext`. A view takes its type, row and icon sizes from
  `useMetrics()` and asks `useTouchLayout()` whether to grow to finger
  size; it does not read `layout.compact` again or keep a size of its own,
  or the density switch will not reach it. A new number goes into
  `client/metrics.ts` with a case in `tests/metrics.test.mts`.
- The kit is the repository's `ui-kit/`, copied verbatim into `client/kit/`.
  To change a part, change `ui-kit/` and run `node scripts/sync-ui-kit.mjs
  --write` from the root; never edit the copy. The root's
  `node scripts/check-ui-rules.mjs` refuses a colour or font size written
  in a view, a text character standing in for an icon, and a state passed in
  a prop the host never reads. A colour that is not the host's — the lane,
  status and ref colours kept from IDEA — belongs in `client/colors.ts`
  with a `ui-rules-allow` comment, with its ink chosen for contrast
  (`inkOn`, `statusText`).
- `GitPanel` sits above its own `KitProvider` (in `PanelFrame`), where
  `useKit()` would return the kit's fallback palette: it makes its palette
  with `makePalette(theme.colors)`. Nothing below the frame needs to. The
  frame's is the panel's only `KitProvider`: `InPanel` gives the metrics
  back, not the theme.
- A dialog opens through `Dialog` from `client/parts.tsx`, never the kit's
  own. On a phone the host draws a dialog as a sheet outside the panel's
  React tree, where the metrics are gone (the kit's colors hold there by
  themselves: `useKit()` falls back to the palette of the provider rendered
  last); the panel's `Dialog` gives the metrics back (`InPanel`). Content
  put into the host's own `Modal` needs that wrapper too.
- The selection boxes are the panel's own (`TriCheckbox`, `CheckRow`): a
  box with three states, and a box on a row that toggles whole, neither of
  which the kit has. They answer Space, as the kit's `Checkbox` does.
- A phone has no hover: anything that is only reachable by hovering needs
  a tap equivalent (see `RefSheet`).
- The commit details are one `DetailBody` in two shells
  (`client/CommitDetails.tsx`): `CommitPane` under the log where the panel
  is not a phone, `CommitSheet` where it is. A change to what they show goes
  into the body and reaches both; `m.phone` in the body says which shell it
  is drawn in. The sheet's title is one line, so there the body leads its
  message card with the subject.
