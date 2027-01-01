# Development notes

- Run `npm run typecheck` and `npm test` before handing changes over. Tests spawn the
  bundled `runtime/` helper on loopback and fake helpers in temp dirs; keep them hermetic.
- The plugin server runs as an esbuild bundle inside eval(), so it cannot use
  `import.meta`/`__dirname` to find its own files. `server/paths.ts` reads the plugin
  directory from `<PASEO_HOME>/config.json` (or `REMOTE_BROWSER_PLUGIN_ROOT`) on every
  call so `paseo plugin update` cannot leave it pointing at a deleted directory.
- Tests load server modules straight into Node; keep explicit `.ts` extensions on
  relative imports inside `server/` and `shared/`.
- The client bundle must not import from `server/`; shared contracts and helper types
  live in `shared/`. DOM code lives only in `client/web.ts` (gated on `Platform.OS ===
  "web"`); everything else uses React Native primitives and `client/kit/`.
- `client/kit/` is a verbatim copy of the root `ui-kit/`. Change `ui-kit/` and run
  `node scripts/sync-ui-kit.mjs --write` from the root; never edit the copy.
- `runtime/` is the independent remote-browser runtime copied from team-work
  (`remote-browser/src` and `public/viewer.html`). Keep it self-contained; the plugin
  integration lives in `index.server.ts`, `server/`, `client/`, and `shared/`.
- Reloading is safe: `paseo plugin reload remote-browser` stops the helper process and
  releases the lease. Attached Chrome stays open; a browser the helper launched closes.
- The daemon currently runs Paseo 0.23.2 with Node 24.23.0 inside Electron; keep
  `requirements.paseo` and the `@getpaseo/plugin` devDependency aligned with the repo's
  existing `>=0.18.2` / `0.18.2` baseline.
