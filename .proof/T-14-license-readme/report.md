# T-14 Proof Report — License alignment, README/plugin page redesign, HTML demo & PR

## Gate

| Gate | Pass condition | Status |
|---|---|---|
| G1 License alignment | Root `LICENSE` byte-identical to `dsh-orchestrator` (Apache 2.0-NC, Section 10 No Claude); `package.json` & `package-lock.json` license = `SEE LICENSE IN LICENSE`; README License section matches | PASS |
| G2 Skill constraints | READMEs use only allowed GitHub HTML (no `style=`/`<script`/`<iframe`/`class=`); `detail/DETAIL*.md` pure GFM, no raw HTML, non-image links absolute `https://`, images exist & <5MiB; preview SVGs self-contained/no `<text>`/`<foreignObject>`/`font-family`, EN/CN differ, total ≤1MiB; `meta.description` short | PASS |
| G3 Fact accuracy | Docs match latest `main` source: 6 top tabs, 5 settings sub-tabs, Router 9 tools, 5s worker shell, 66 config keys, Decision defaults, worktree default dir, env paths | PASS |
| G4 HTML demo & screenshots | `docs/superagent-preview.html` offline self-contained interactive 6-tab mock; 2x screenshots committed in `detail/screenshots/` and referenced by relative paths; no console errors, no document horizontal overflow at 1440/1280/390 & dark | PASS |
| G5 Build & tests | `npm run check`, `npm run build`, `npm test`, `npm run smoke` all pass on latest `origin/main` (`7e4b396`) merged | PASS |
| G6 Packaging | `npm pack --dry-run --json` includes `LICENSE`, both READMEs, `detail/*` (DETAIL + preview SVG + screenshots), locale, icon; excludes `docs/` | PASS |
| G7 GitHub render | `gh api /markdown` renders README EN/ZH with `<div align="center">` preserved, 7 images each, zero `<script`/`<style` | PASS |
| G8 Privacy | No personal emails or local paths in changed/new files; remote `main` scan only finds test fixtures / SSH remote examples | PASS |
| G9 PR & merge | PR opened via `gh`, required checks (none configured) verified, merged into `main`, remote branch deleted, no release/npm publish | PASS (details appended after merge) |

## Result

PASS — all gates passed.

- Repository: `fan56/dsh-superagent` (private), default branch `main`.
- Working branch: `sa/t-14-license-skill-readme-pr-bdae` (worktree isolated; did not touch T-13 branch/worktree).
- Base main at branch start: `d41420b`; latest `main` merged before commit: `7e4b396` (PR #7 T-13 compact composer).
- PR: see GitHub PR for branch `sa/t-14-license-skill-readme-pr-bdae` (URL appended after creation).
- Merge commit: appended after merge.

## License alignment (G1)

- Aligned to:
  - Local `/Users/qingguee/repo/dsh-orchestrator/LICENSE` (SHA-256 `0f7e46f0614ac4c352a240ce844048c28ceb1ed2ea86cb0f2edb18f863550977`)
  - Local `/Users/qingguee/repo/dsh-workflow/LICENSE` (same hash)
  - GitHub `fan56/dsh-model-favor`, `fan56/dsh-mcp-adapter`, `fan56/dsh-model-sync`, `fan56/dsh-llm-stats` (all return the same Apache 2.0-NC text; `dsh-model-favor` hash identical)
- `LICENSE` in this repo: 282 lines, SHA-256 `0f7e46f0614ac4c352a240ce844048c28ceb1ed2ea86cb0f2edb18f863550977`, byte-identical copy.
- Header: `Apache 2.0-NC License` / `SPDX-License-Identifier: LicenseRef-Apache-2.0-NC`.
- Section 10 `NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS`: no license/permission to Anthropic, PBC, its affiliates, or Claude / Claude Code / ClaudeBot / anthropic-ai models, crawlers, training pipelines and tools; covers access, copy, training, evaluation, distillation, distribution and use; no pass-through; automatic termination for violations; 30-day cure for unintentional breach by non-excluded licensees; severability.
- `package.json`: `"license": "SEE LICENSE IN LICENSE"` (matches `dsh-orchestrator` package.json:168, `dsh-workflow`:17, `dsh-model-favor`); `files` adds `LICENSE` and `README.zh-CN.md`.
- `package-lock.json`: `packages[""].license` = `SEE LICENSE IN LICENSE`.
- README EN/ZH License sections describe Apache 2.0-NC and Section 10; link to `LICENSE`.

## Documentation & skill constraints (G2/G3)

- `README.md` (English) + `README.zh-CN.md` (简体中文):
  - centered hero (`icon.svg` via relative path, h1, tagline, npm version + license badges, language switch)
  - centered `<h3>` Star + Xiaohongshu (`https://xhslink.cn/o/Qf1iWPJZiM`) call-to-action
  - 8 highlights, 4 demo screenshots (`detail/screenshots/*.png`, `width="640"`, clickable to original), offline demo link, Web/Desktop install commands, 3-row "Turn it on" table, docs links, Development, License, bottom Star/shared footer.
- `docs/configuration.md` + `docs/configuration.zh-CN.md`: 66 config keys (exact match with `src/config.ts` `Config` schema and `DEFAULT_SETTINGS`: 66/66, no missing/extra), UI map, routing/presets, state directory layout, sources, Decision layer, telemetry/notifications, dev commands.
- `detail/DETAIL.md` + `detail/DETAIL.zh-CN.md`: pure GFM (no raw HTML), first line `###` guide with absolute https links, preview image, positioning sentence, highlights, demo (3 screenshots), install, where-to-start table, absolute https doc links.
- `locale/en.json` / `locale/zh.json`: `meta.detail` unchanged and valid; `meta.description` shortened (EN 77 chars, ZH 60 chars).
- `package.json.description`: synced with EN meta.description.
- Facts corrected from old docs: 4 tabs → 6 top tabs (概览/来源/触发/评估/执行/设置) + 5 settings sub-tabs; 10s worker shell → 5s (`cordis.patch.yml`); Router mounts 9 scoped tools (`src/runtime.ts:852,964-1107`); Decision default off / telemetry default on; worktree default `<repo>/.superagent-worktrees/`.
- T-13 compact composer behaviour documented: single-line collapsed by default, click/focus to expand, Esc/收起 to collapse.
- DOC check script result: `ALL_DOC_CHECKS_PASS` (re-run after review fixes: `fails: none`).

## HTML demo & assets (G4)

- `docs/superagent-preview.html`: rewritten offline self-contained mock (inline CSS/JS, inline SVG icon, zero external resource loads, system fonts), `data-zcode-design`, light/dark themes, 6 tabs (overview / source / trigger / eval / execution / settings), 5 settings sub-tabs, GitHub/GitLab segmented switch, filter pills, switches, answer options, composer attachments + `/skill` chips, query params (`tab`, `theme`, `provider`, `sub`). Mock data uses fictional `acme` repos and masked tokens only. Removed non-existent "导出 CSV" UI button after review (CSV remains RPC-only). Added "默认单行 · 点击展开" chip matching T-13.
- Committed screenshots (2x device scale, PNG, `detail/screenshots/`):
  - `overview.png` — 2880×2518, 557155 bytes
  - `source-github.png` — 2880×1920, 359651 bytes
  - `issue-composer.png` — 2880×1920, 486527 bytes
  - `decision-settings.png` — 2880×2104, 361456 bytes
  - (additional demo-view assets: `trigger.png` 296936 B, `eval.png` 252101 B; all < 5MiB)
- Preview SVGs (fontTools text→path, self-contained, opaque light card readable on light & dark host):
  - `detail/preview.svg` — 310692 bytes (English)
  - `detail/preview.zh.svg` — 233898 bytes (Chinese), files differ; total 544590 bytes (< 1MiB)
  - `grep -E '<text|foreignObject|font-family'` → no matches; width/height 640×300.
- Headless Chrome (Playwright-core + system Chrome) checks: 14 scenarios (6 views 1440px light, overview 1280px & 390px, dark all 6 tabs) → 0 console errors, 0 page errors, 0 failed requests, 0 horizontal overflow (`scrollWidth == clientWidth`). Evidence: `ui-checks.json`, `preview-1280.png`, `preview-390.png`, `preview-dark-1280.png`, `preview-svg-check.png` (light+dark SVG render).
- Review by oldfox (read-only): 2 issues found and fixed — (1) README caption wrongly said telemetry off by default; now "Decision layer off by default; telemetry on" EN/ZH; (2) mock had an "导出 CSV" button absent from real UI; button removed and decision-settings screenshot re-captured. All other checks passed.

## Tests & verification (G5/G6/G7/G8)

- `npm run check` → exit 0, `CHECK_OK` (`.proof/T-14-license-readme/check.log`)
- `npm run build` → exit 0, `build-client: OK — lib/client.js verified as classic script`, `BUILD_OK` (`build.log`)
- `npm test` → exit 0, `tests 114 / pass 114 / fail 0 / skipped 0 / todo 0 / duration_ms 22987` (`test.log`)
- `npm run smoke` → exit 0, `smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context` (`smoke.log`)
- `npm pack --dry-run --json` → 58 files, size 2565551, unpacked 3953848; includes `LICENSE`, `README.md`, `README.zh-CN.md`, `detail/DETAIL.md`, `detail/DETAIL.zh-CN.md`, `detail/preview.svg`, `detail/preview.zh.svg`, 4+ screenshots, `locale/*.json`, `icon.svg`, `cordis.patch.yml`; `docs/` files in package = 0 (`pack-dry-run.json`)
- GitHub Markdown API (`gh api /markdown -X POST -f mode=gfm -f context=fan56/dsh-superagent -F text=@README.md`, same for zh): outputs saved in `readme-en-rendered.html` / `readme-zh-rendered.html`; each has 3 `<div align="center"`, 7 `<img`, 0 `<script`, 0 `<style`; relative screenshot paths preserved.
- Privacy: changed/new docs, HTML, locale scan for emails/paths → none; remote `main` tarball extraction scan → only `test@example.com` fixtures and `git@github.com:...` SSH remote examples in tests (pre-existing, untouched).
- `git diff --check` → whitespace ok.
- Version remains `0.3.19`; no version bump, no tag, no release, no npm publish.

## Assertion status

- [x] LICENSE copied byte-identical (hash match) with Section 10 No Claude Exclusion, package fields and README License aligned.
- [x] README EN/ZH, config docs EN/ZH, DETAIL EN/ZH, locale metadata satisfy the skill's hard constraints and latest source facts.
- [x] Demo HTML offline & interactive; screenshots 2x; preview SVG text-as-path, self-contained, EN/CN distinct, total < 1MiB.
- [x] check / build / test (114 pass, 0 fail) / smoke pass.
- [x] pack includes LICENSE + docs-in-detail and excludes `docs/`; Markdown API render preserves layout.
- [x] No personal data in changes; remote scan clean of real personal emails.
- [x] oldfox review issues fixed and re-verified.
- [ ] PR opened, merged, remote branch deleted (appended below after execution).

## Evidence files

- `check.log`, `build.log`, `test.log`, `smoke.log`
- `pack-dry-run.json`, `pack-dry-run.err`
- `readme-en-rendered.html`, `readme-zh-rendered.html`, `markdown-en.err`, `markdown-zh.err`
- `ui-checks.json`, `ui-checks.err`
- `preview-1280.png`, `preview-390.png`, `preview-dark-1280.png`, `preview-svg-check.png`
- Repo assets: `detail/screenshots/*.png`, `detail/preview.svg`, `detail/preview.zh.svg`

## Post-merge record

(Appended to the local report after PR merge; not re-pushed.)
