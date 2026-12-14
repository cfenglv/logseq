# Workspace sources

The selected files under `src/`, `browser-host/` and `docs/`, the patches and the license
notices come from [block/buzz-app](https://github.com/block/buzz-app/tree/5fd53650c210919002ecf093b6d890ae253ccd61).
Paths match that revision so an upstream update can compare the old revision, new
revision and local files directly. Preserve local edits to shared components and
protocol helpers. The `workspace-*` entries, `browser-host/channel-send.mjs` and
`build-host.mjs` belong to the Logseq integration.

Use Node 24 and Corepack. After installing the root dependencies, run
`pnpm workspace:install` from the root to install the separately locked module
dependencies. Repeat after a lockfile change. Run `pnpm workspace:build` after
source changes to rebuild the renderer and Electron helpers into
`static/`. No Buzz checkout or independent desktop runtime is required.

On updates, follow new imports (including lazy imports, styles and assets),
review renamed or removed files and reconcile package versions and patches
with the upstream lockfile. Update the revision link after verifying the build.
