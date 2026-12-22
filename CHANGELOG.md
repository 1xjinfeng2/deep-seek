# Changelog

All notable changes to dsh-my-market are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
Semantic Versioning. The version shown in the UI is injected at build time
from `package.json` (see `tools/build.mjs`).

## [0.2.0] - 2026-12-22

### Added
- Catalog schema validation (`validateCatalog`) on both server and client: missing `q` / `avatar` / `keywords` are flagged, nameless items are filtered, categories without `q` are backfilled from the local taxonomy.
- Offline-first cache (30 min TTL) for home, discover and search results: cached items paint immediately, then refresh in the background; failures keep showing cached data.
- git-sourced plugins carry a pinned commit and are labelled as needing manual update in the update plan, instead of being silently skipped.
- One-click server deployment bundle (`tools/build-deploy-bundle.mjs` → `deploy-server/deploy-bundle.sh`); no more hand-pasted base64 chunks.
- Install failures (including `application=failed` and pending build scripts) surface a rollback hint for `dsh-undo-savepoint`.
- Build info (version / commit / date) injected into the UI, replacing the hard-coded `v2` label.
- 13 pure helpers in `src/pure.js` as the single source of truth, inlined at build time; duplicate helper definitions removed.

### Changed
- Package metadata prepared for publication: `0.2.0`, `private: false`, MIT, keywords, trimmed `files` list (runtime caches and one-off ops scripts excluded).
- README rewritten for the released product (real features, build / config / FAQ / privacy).

### Fixed
- Update install specs can carry a pinned commit; `confirmInstall` shows it when present.

## [0.1.0] - 2026-12-22

### Added
- Host agent tools: `my_market_search`, `my_market_detail`, `my_market_install`, `my_market_github` (public npm/GitHub APIs, no npx/npm/uvx).
- Web panel with three tabs: Home (top-100 curated plugins), Discover (10 purpose categories), Installed (list / enable-disable / one-click update / batch uninstall).
- Direct install, favorites (cross-tab sync), sort (downloads / active heat / name / updated), pagination with ARIA.
- Chinese UI with 225 built-in translations (data-driven from `i18n/translations.json`, inlined at build).
- Optional catalog server: curated JSON + translation proxy, with automatic fallback to public APIs.
- Multi-source indexes (user-configurable third-party JSON feeds, merged with npm results).
- Build system: `src/pure.js` + `src/client.js` + `i18n/translations.json` -> single `lib/client.js` via `tools/build.mjs`.
- Unit tests for pure logic (`tools/test-logic.mjs`, 11 cases).

### Fixed
- Install/update/uninstall/enable results are judged by `ChangeResult.application`, not `r.ok` (avoids "fake success").
- Update candidates strictly newer than installed version; retry preserves registry.
- Installed cards no longer offer a second install; cache cross-checks avoid false "updatable" badges.
- Detail view back restores the origin tab and scroll position.
- Error normalization, timeout guards, and CORS/URL safety on the optional server.

### Notes
- The optional server is a pure enhancement: the plugin is fully usable on any machine without it.
- git-sourced plugins may not be updatable if their `dshReleases` compatibility table lacks the running DSH version.
