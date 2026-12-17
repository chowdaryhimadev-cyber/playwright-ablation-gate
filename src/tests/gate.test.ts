import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StandaloneAstValidator } from "../astGate.js";
import {
  ablateSpecSource,
  findNearestPlaywrightConfig,
  runActionAblation,
} from "../ablation.js";

const VALID_SPEC = `import { test, expect } from '@playwright/test';

test('valid workflow updates status', async ({ page }) => {
  await page.setContent('<button>Save</button><div role="status">Idle</div><script>document.querySelector("button").onclick = () => { document.querySelector("[role=status]").textContent = "Saved"; };</script>');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved');
});
`;

test("1. AST Gate rejects anti-patterns (waitForTimeout, networkidle, raw CSS, unawaited, hardcoded password, force)", () => {
  const validator = new StandaloneAstValidator();
  const badSpec = `import { test, expect } from '@playwright/test';

test('bad spec', async ({ page }) => {
  await page.goto('https://example.com', { waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  await page.locator('.btn-primary').click({ force: true });
  page.getByRole('button', { name: 'Submit' }).click();
  await page.getByLabel('Password').fill('password123');
  if (true) {
    await expect(page.getByRole('button')).toBeVisible();
  }
});
`;
  const res = validator.validateSource("bad.spec.ts", badSpec);
  assert.equal(res.passed, false);
  const ruleIds = new Set(res.violations.map((v) => v.ruleId));
  assert.ok(ruleIds.has(2), "Expected Rule 2 (Raw CSS)");
  assert.ok(ruleIds.has(4), "Expected Rule 4 (Unawaited promise)");
  assert.ok(ruleIds.has(5), "Expected Rule 5 (waitForTimeout)");
  assert.ok(ruleIds.has(6), "Expected Rule 6 (networkidle)");
  assert.ok(ruleIds.has(7), "Expected Rule 7 (force: true)");
  assert.ok(ruleIds.has(9), "Expected Rule 9 (Hardcoded password)");
  assert.ok(ruleIds.has(10), "Expected Rule 10 (Naked getByRole)");
  assert.ok(ruleIds.has(11), "Expected Rule 11 (Conditional expect)");
});

test("2. AST Gate passes clean semantic Playwright spec", () => {
  const validator = new StandaloneAstValidator();
  const res = validator.validateSource("valid.spec.ts", VALID_SPEC);
  assert.equal(res.passed, true, `Unexpected violations: ${JSON.stringify(res.violations)}`);
});

test("3. ts-morph Action Ablation strips multi-line actions while preserving beforeEach, goto, and login prefix", () => {
  const spec = `import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.goto('https://example.com');
  await page.getByRole('button', { name: 'Accept Cookies' }).click();
});

test('multi-line action ablation', async ({ page }) => {
  await page.goto('https://example.com/login');
  await page.getByLabel('Username').fill(process.env.TEST_USER || '');
  await page.getByLabel('Password').fill(process.env.TEST_PASS || '');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page
    .getByRole('button', { name: 'Create Item' })
    .click({
      delay: 10,
    });
  await expect(page.getByRole('heading', { name: 'Created' })).toBeVisible();
});
`;
  const { ablatedCode, ablatedActions } = ablateSpecSource(spec, "multiline.spec.ts");
  assert.equal(ablatedActions.length, 1);
  assert.ok(ablatedActions[0].includes("Create Item"));
  assert.ok(ablatedCode.includes("Accept Cookies"), "beforeEach hook action must be preserved");
  assert.ok(ablatedCode.includes("page.goto('https://example.com/login')"), "goto must be preserved");
  assert.ok(ablatedCode.includes("Sign in"), "leading login prefix must be preserved");
  assert.ok(ablatedCode.includes("/* [ABLATED]"), "multi-line action must be replaced cleanly");
});

test("4. Cross-file POM method ablation resolves TodoPage.addTodo while preserving TodoPage.goto", () => {
  const todoSpecPath = path.resolve("demo/tests/todo-suite.spec.ts");
  const code = fs.readFileSync(todoSpecPath, "utf-8");
  const { ablatedCode, ablatedActions, ablatedByTest } = ablateSpecSource(code, todoSpecPath);

  assert.equal(ablatedActions.length, 2, `Expected 2 POM addTodo calls ablated, got: ${JSON.stringify(ablatedActions)}`);
  assert.ok(ablatedActions.every((a) => a.includes("todoPage.addTodo(")));
  assert.ok(ablatedCode.includes("await todoPage.goto();"), "Navigation helper todoPage.goto() must be preserved");
  assert.equal(
    ablatedByTest["valid POM test: adding a todo updates list and counter"]?.length,
    1
  );
  assert.equal(
    ablatedByTest["hollow AI test: asserts heading already visible before action"]?.length,
    1
  );
});

test("5. Config inheritance discovers nearest playwright.config.ts upward", () => {
  const todoSpecDir = path.resolve("demo/tests");
  const cfg = findNearestPlaywrightConfig(todoSpecDir);
  assert.ok(cfg, "Expected demo/playwright.config.ts to be discovered");
  assert.equal(path.basename(cfg), "playwright.config.ts");
});

test("6. runActionAblation fails closed as ERROR on browser launch crash and timeout", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-ablation-unit-"));
  const specFile = path.join(tmpDir, "sample.spec.ts");
  fs.writeFileSync(specFile, VALID_SPEC, "utf-8");

  try {
    const launchErr = runActionAblation(specFile, {
      runner: () => ({
        status: 1,
        stdout: "",
        stderr: "Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium",
      }),
    });
    assert.equal(launchErr.verdict, "ERROR");

    const timeoutErr = runActionAblation(specFile, {
      runner: () => ({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("spawnSync node ETIMEDOUT"),
      }),
    });
    assert.equal(timeoutErr.verdict, "ERROR");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. Baseline failure and pass-on-retry flakiness return BASELINE_FAILED (never KILLED)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-ablation-base-"));
  const specFile = path.join(tmpDir, "flaky-and-broken.spec.ts");
  const baselineReport = path.join(tmpDir, "baseline.json");
  fs.writeFileSync(specFile, VALID_SPEC, "utf-8");

  fs.writeFileSync(
    baselineReport,
    JSON.stringify({
      suites: [
        {
          title: "flaky-and-broken.spec.ts",
          file: "flaky-and-broken.spec.ts",
          specs: [
            {
              title: "broken baseline test",
              file: "flaky-and-broken.spec.ts",
              tests: [{ status: "unexpected", results: [{ status: "failed", error: { message: "Expected 99" } }] }],
            },
            {
              title: "flaky retry test",
              file: "flaky-and-broken.spec.ts",
              tests: [
                {
                  status: "flaky",
                  results: [{ status: "failed", error: { message: "Transient" } }, { status: "passed" }],
                },
              ],
            },
          ],
        },
      ],
      errors: [],
    }),
    "utf-8"
  );

  try {
    let runnerCalled = false;
    const res = runActionAblation(specFile, {
      baselineReportPath: baselineReport,
      runner: () => {
        runnerCalled = true;
        return { status: 1, stdout: "", stderr: "" };
      },
    });
    assert.equal(runnerCalled, false, "Ablation must NOT run when zero tests passed baseline cleanly");
    assert.equal(res.verdict, "BASELINE_FAILED");
    assert.equal(res.tests.length, 2);
    assert.equal(res.tests[0].verdict, "BASELINE_FAILED");
    assert.equal(res.tests[1].verdict, "BASELINE_FAILED");
    assert.ok(res.tests[1].error?.includes("Flaky test passed only on retry"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("8. Live Chromium E2E on real demo app (playwright.config.ts + baseURL + webServer + POM + multi-test attribution)", () => {
  const cliPath = path.resolve("dist/cli.js");
  const demoDir = path.resolve("demo/tests");

  // 1. --ast-only passes both clean demo specs
  const astRes = spawnSync(process.execPath, [cliPath, demoDir, "--ast-only", "--json"], {
    encoding: "utf-8",
  });
  assert.equal(astRes.status, 0, `ast-only failed: ${astRes.stdout}\n${astRes.stderr}`);

  // 2. Full gate on demo/tests -> catches SURVIVED in multi-test todo-suite AND BASELINE_FAILED in broken-baseline
  const fullRes = spawnSync(process.execPath, [cliPath, demoDir, "--json"], {
    encoding: "utf-8",
  });
  assert.equal(fullRes.status, 2, `Expected exit 2 on demo/tests, got ${fullRes.status}:\n${fullRes.stdout}\n${fullRes.stderr}`);

  const report = JSON.parse(fullRes.stdout);
  assert.equal(report.files.length, 2);

  const brokenEntry = report.files.find((f: { file: string }) => f.file.endsWith("broken-baseline.spec.ts"));
  assert.ok(brokenEntry, "Missing broken-baseline.spec.ts in report");
  assert.equal(brokenEntry.ablation.verdict, "BASELINE_FAILED");
  assert.ok(brokenEntry.ablation.configUsed.endsWith("playwright.config.ts"));

  const todoEntry = report.files.find((f: { file: string }) => f.file.endsWith("todo-suite.spec.ts"));
  assert.ok(todoEntry, "Missing todo-suite.spec.ts in report");
  assert.equal(todoEntry.ablation.verdict, "SURVIVED", "Multi-test file with 1 KILLED and 1 SURVIVED must roll up to SURVIVED");
  assert.equal(todoEntry.ablation.tests.length, 2);

  const validTest = todoEntry.ablation.tests.find((t: { title: string }) => t.title.includes("valid POM test"));
  const hollowTest = todoEntry.ablation.tests.find((t: { title: string }) => t.title.includes("hollow AI test"));
  assert.equal(validTest?.verdict, "KILLED", `Expected valid POM test KILLED, got ${JSON.stringify(validTest)}`);
  assert.equal(hollowTest?.verdict, "SURVIVED", `Expected hollow AI test SURVIVED, got ${JSON.stringify(hollowTest)}`);
});

test("9. Runtime interception handles test.extend fixtures and classifies read-only tests as NOT_ABLATABLE", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-ablation-runtime-"));
  const specFile = path.join(tmpDir, "fixture-and-readonly.spec.ts");
  fs.writeFileSync(
    specFile,
    `import { test as base, expect } from '@playwright/test';

class CounterFixture {
  constructor(private readonly page: import('@playwright/test').Page) {}
  async load() {
    await this.page.setContent('<button>Inc</button><span role="status">0</span><script>document.querySelector("button").onclick=()=>{document.querySelector("[role=status]").textContent="1"}</script>');
  }
  async increment() {
    await this.page.getByRole('button', { name: 'Inc' }).click();
  }
}

const test = base.extend<{ counter: CounterFixture }>({
  counter: async ({ page }, use) => {
    await use(new CounterFixture(page));
  },
});

test('test.extend fixture action is KILLED by runtime interception', async ({ counter, page }) => {
  await counter.load();
  await counter.increment();
  await expect(page.getByRole('status')).toHaveText('1');
});

test('read-only initial render check is NOT_ABLATABLE', async ({ counter, page }) => {
  await counter.load();
  await expect(page.getByRole('status')).toHaveText('0');
});
`,
    "utf-8"
  );

  const cliPath = path.resolve("dist/cli.js");
  try {
    const res = spawnSync(process.execPath, [cliPath, specFile, "--json"], {
      encoding: "utf-8",
    });
    assert.equal(res.status, 0, `Expected exit 0 for KILLED + NOT_ABLATABLE, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
    const report = JSON.parse(res.stdout);
    const entry = report.files[0];
    assert.equal(entry.ablation.tests.length, 2);

    const fixtureTest = entry.ablation.tests.find((t: { title: string }) => t.title.includes("test.extend"));
    const readOnlyTest = entry.ablation.tests.find((t: { title: string }) => t.title.includes("read-only"));
    assert.equal(fixtureTest?.verdict, "KILLED", `Expected KILLED, got ${JSON.stringify(fixtureTest)}`);
    assert.equal(readOnlyTest?.verdict, "NOT_ABLATABLE", `Expected NOT_ABLATABLE, got ${JSON.stringify(readOnlyTest)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("10. Promise.all([waitForResponse, click]) resolves fast as KILLED instead of timing out as ERROR", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-ablation-waitfor-"));
  const specFile = path.join(tmpDir, "wait-for-response.spec.ts");
  fs.writeFileSync(
    specFile,
    `import { test, expect } from '@playwright/test';

test('Promise.all waitForResponse with click is KILLED', async ({ page }) => {
  await page.route('https://example.test/api/ping', (route) => route.fulfill({ status: 200, body: 'ok' }));
  await page.setContent('<button>Ping</button><p role="status">idle</p><script>document.querySelector("button").onclick = async () => { await fetch("https://example.test/api/ping"); document.querySelector("[role=status]").textContent = "done"; };</script>');
  await Promise.all([
    page.waitForResponse('https://example.test/api/ping'),
    page.getByRole('button', { name: 'Ping' }).click(),
  ]);
  await expect(page.getByRole('status')).toHaveText('done');
});
`,
    "utf-8"
  );

  const cliPath = path.resolve("dist/cli.js");
  try {
    const start = Date.now();
    const res = spawnSync(process.execPath, [cliPath, specFile, "--json"], {
      encoding: "utf-8",
    });
    const elapsedMs = Date.now() - start;
    assert.equal(res.status, 0, `Expected exit 0 (KILLED), got ${res.status}:\n${res.stdout}\n${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.files[0].ablation.verdict, "KILLED");
    assert.ok(elapsedMs < 30_000, `Expected fast KILLED without hanging 30s+, took ${elapsedMs}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("11. ablationPreload safely handles getter-only ESM-style module exports without throwing", () => {
  const preloadPath = path.resolve("runtime/ablationPreload.cjs").replace(/\\/g, "/");
  const script = `
    const Module = require('node:module');
    const origLoad = Module._load;
    const getterExports = Object.defineProperty({}, 'beforeEach', { get() { return () => {}; }, enumerable: true });
    Object.defineProperty(getterExports, 'extend', { get() { return () => getterExports; }, enumerable: true });
    Object.freeze(getterExports);
    Module._load = function (req) {
      if (req === '__fake_esm_pw__') return getterExports;
      return origLoad.apply(this, arguments);
    };
    process.env.ABLATION_MODE = 'ablate';
    require(${JSON.stringify(preloadPath)});
    const loaded = require('__fake_esm_pw__');
    if (!loaded || typeof loaded.beforeEach !== 'function') process.exit(1);
  `;
  const res = spawnSync(process.execPath, ["-e", script], { encoding: "utf-8" });
  assert.equal(res.status, 0, `Preload threw on getter-only exports: ${res.stderr}`);
});
