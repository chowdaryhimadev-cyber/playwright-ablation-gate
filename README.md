# `playwright-ablation-gate`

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

## Real-World Benchmark (`excalidraw/excalidraw`)

Evaluated against a local production build of [`excalidraw/excalidraw`](https://github.com/excalidraw/excalidraw) across 15 Playwright tests (all 15 passing baseline green in standard Playwright):

| Suite | Tests | Baseline | Ablation Verdict | False Positives |
| --- | --- | --- | --- | --- |
| Real user workflows (`canvas-workflows.spec.ts`) | 10 | 10/10 passed | **10/10 `KILLED` (`PASS`, exit 0)** | 0 |
| Hollow AI-style specs (`drawing-and-menus.spec.ts`) | 5 | 5/5 passed | **5/5 `SURVIVED` (`FAIL`, exit 2)** | 0 |

Total runtime (AST + Baseline + Action Ablation): **1m44s**.

## Quickstart

```bash
npm install
npx playwright install chromium
npm run build

# Run AST Gate + Action Ablation on any Playwright folder or spec
npx playwright-ablation-gate ./tests

# Try the included Todo app demo (real playwright.config.ts + webServer + TodoPage POM)
npx playwright-ablation-gate ./demo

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

## GitHub Action

Drop [`.github/workflows/ablation-gate.yml`](.github/workflows/ablation-gate.yml) into your repository:

```yaml
- name: Run Playwright Ablation Gate
  run: npx playwright-ablation-gate ./tests
```

---

*Extracted from the verification core of [`playwright-ablation-v1`](https://github.com/chowdaryhimadev-cyber/playwright-ablation-v1) (full trace-to-IR Playwright compiler).*
