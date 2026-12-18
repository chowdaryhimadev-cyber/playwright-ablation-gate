# `playwright-ablation-gate`

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![Playwright Ablation Gate](https://github.com/chowdaryhimadev-cyber/playwright-ablation-gate/actions/workflows/ablation-gate.yml/badge.svg)](https://github.com/chowdaryhimadev-cyber/playwright-ablation-gate/actions/workflows/ablation-gate.yml)

**Catch fake-green AI-generated Playwright tests before they merge.**

**44-second Demo (Excalidraw Benchmark):** [Watch `assets/demo.mp4`](./assets/demo.mp4)

## The Problem

AI coding agents (Cursor, Claude Code, Codex, Playwright Test Agents) routinely generate Playwright tests that **pass green (`1/1 passed`) for the wrong reason**—asserting elements that were already visible before any user action ran, or emitting `waitForTimeout()`, `networkidle`, raw CSS selectors, and unawaited calls.

`playwright-ablation-gate` is a zero-LLM, zero-Python CI gate that runs on **any** `.spec.ts` suite in 30 seconds:
1. **`ts-morph` Static AST Gate:** Blocks `waitForTimeout()`, `networkidle`, `{ force: true }`, raw CSS/XPath, unawaited Playwright promises, hardcoded credentials, naked `getByRole()`, conditional `expect()`, and assertion-free `test()` blocks.
2. **`ts-morph` AST Action Ablation (with POM & Config Support):** Inherits your repo's `playwright.config.{ts,js,mjs,cjs}` (`baseURL`, `storageState`, `webServer`), resolves local Page Object / helper methods via `ts-morph`, runs a baseline pass check first (rejecting broken & pass-on-retry flaky tests), and strips state-mutating actions while preserving `page.goto()`, `beforeEach`, and login setup. Per-test verdicts from Playwright's JSON reporter:
   - **`KILLED`** → Passed baseline, then failed when actions were removed (causally valid, `exit 0`).
   - **`SURVIVED`** → Still passed green with actions removed (hollow/vacuous test, **fails CI with `exit 2`**).
   - **`BASELINE_FAILED`** → Failed baseline or passed only on retry (**fails CI with `exit 2`**, never misclassified as `KILLED`).
   - **`ERROR`** → Browser launch, syntax, or timeout failure (**fails closed with `exit 2`**).

## How It Works

1. **`ts-morph` Static AST Gate:** Scans `.spec.ts` files for Playwright anti-patterns (`waitForTimeout`, `networkidle`, `{ force: true }`, raw CSS/XPath selectors, unawaited promises, hardcoded credentials, conditional `expect()`, and assertion-free `test()` blocks).
2. **Baseline Green Verification:** Runs the suite with Playwright's JSON reporter first. Broken or pass-on-retry flaky tests fail immediately as `BASELINE_FAILED` (never misclassified as `KILLED`).
3. **`AsyncLocalStorage` Runtime Action Ablation:** Intercepts runtime `Page` and `Locator` state-mutating actions while preserving `beforeEach`, `page.goto()`, and login setup. Real tests fail without their actions (`KILLED`, `exit 0`); hollow tests still pass green (`SURVIVED`, `exit 2`).

## Local Excalidraw Validation (`excalidraw/excalidraw @ 0d01218`)

Evaluated 15 authored specs (10 real user-workflow specs + 5 hollow AI-style specs) against a local production build of [`excalidraw/excalidraw`](https://github.com/excalidraw/excalidraw) at commit `0d01218` (all 15 passing baseline green in standard Playwright):

| Suite | Authored Specs | Baseline | Ablation Verdict | False Positives |
| --- | --- | --- | --- | --- |
| Real user workflows (`canvas-workflows.spec.ts`) | 10 | 10/10 passed | **10/10 `KILLED` (`PASS`, exit 0)** | 0 across these 10 specs |
| Hollow AI-style specs (`drawing-and-menus.spec.ts`) | 5 | 5/5 passed | **5/5 `SURVIVED` (`FAIL`, exit 2)** | 0 |

Total runtime (AST + Baseline + Action Ablation): **1m44s**.

### Known Limitations

- **AST Gate vs. Action Ablation:** Static AST rules catch syntax-level anti-patterns (`waitForTimeout`, raw CSS selectors, unawaited promises). Semantic hollow assertions (like asserting only `toHaveTitle` after drawing) pass the AST gate and are caught by runtime Action Ablation.
- **Runtime Scale:** Sequential ablation takes a few seconds per test (`1m44s` for 15 specs), so `v0.1` is designed for PR-diff and critical-path specs rather than 500-spec full-suite runs.
- **State & Isolation Boundaries:** Tests that mutate shared backend/database state without per-test isolation may behave differently on ablation reruns; `pnpm` strict-hoisting monorepos are not yet broadly benchmarked.

## Quickstart

```bash
git clone https://github.com/chowdaryhimadev-cyber/playwright-ablation-gate.git
cd playwright-ablation-gate
npm ci
npx playwright install chromium
npm run build

# Run the built-in Todo app demo (playwright.config.ts + webServer + TodoPage POM)
node dist/cli.js ./demo

# Run AST Gate + Action Ablation on any Playwright folder or spec
node dist/cli.js ./path/to/tests
```

# Reuse an existing CI Playwright JSON report to skip re-running baseline
npx playwright-ablation-gate ./tests --baseline-report ./playwright-report.json

# Fast static-only mode (for pre-commit hooks)
npx playwright-ablation-gate ./tests --ast-only

# Machine-readable JSON output
npx playwright-ablation-gate ./tests --json
```

## Sample Output

```text
playwright-ablation-gate · mode: full · files: 2
-------------------------------------------------------------------------------------------------------------
FILE / TEST                                                   | AST GATE  | ABLATION        | VERDICT
-------------------------------------------------------------------------------------------------------------
demo/tests/broken-baseline.spec.ts                            | PASS      | BASELINE_FAILED | FAIL (exit 2)
  └─ broken test fails baseline before ablation               |           | BASELINE_FAILED | FAIL
demo/tests/todo-suite.spec.ts                                 | PASS      | SURVIVED        | FAIL (exit 2)
  └─ valid POM test: adding a todo updates list and counter   |           | KILLED          | PASS
  └─ hollow AI test: asserts heading already visible befo...  |           | SURVIVED        | FAIL
-------------------------------------------------------------------------------------------------------------

Result: 0/2 files passed · Gate FAILED (exit 2)
```

## CLI Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | All checks passed (`AST GATE: PASS` and all tests `KILLED`). |
| `1` | Invalid CLI arguments, missing target path, or CLI runtime error. |
| `2` | Gate failed (`AST GATE: FAIL`, `BASELINE_FAILED`, `SURVIVED`, or `ERROR`). |

## GitHub Actions Workflow Example

Drop [`.github/workflows/ablation-gate.yml`](.github/workflows/ablation-gate.yml) into your repository:

```yaml
- name: Run Playwright Ablation Gate
  run: npx playwright-ablation-gate ./tests
```

---

*Extracted from the verification core of [`playwright-ablation-v1`](https://github.com/chowdaryhimadev-cyber/playwright-ablation-v1) (full trace-to-IR Playwright compiler).*
