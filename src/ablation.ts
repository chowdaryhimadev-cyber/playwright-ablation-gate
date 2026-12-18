import {
  Project,
  SourceFile,
  SyntaxKind,
  ExpressionStatement,
  CallExpression,
  Node,
  ModuleKind,
  ModuleResolutionKind,
} from "ts-morph";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parsePlaywrightJsonReport,
  type ParsedPlaywrightReport,
  type ParsedTestCase,
} from "./playwrightReport.js";

export type AblationVerdict = "KILLED" | "SURVIVED" | "NOT_ABLATABLE" | "BASELINE_FAILED" | "ERROR";

export type AblationPhaseEvent =
  | { phase: "baseline_start"; configUsed: string | null }
  | { phase: "baseline_done"; passed: number; total: number }
  | { phase: "ablation_start"; actionCount: number; actions: string[] }
  | { phase: "ablation_done"; verdict: AblationVerdict };

export interface TestAblationVerdict {
  title: string;
  verdict: AblationVerdict;
  ablatedActions: string[];
  error?: string;
}

export interface AblationResult {
  file: string;
  verdict: AblationVerdict;
  configUsed: string | null;
  ablatedActions: string[];
  tests: TestAblationVerdict[];
  returncode: number | null;
  output: string;
}

export interface CommandOutput {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type CommandRunner = (
  cmd: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }
) => CommandOutput;

const MUTATING_ACTIONS = new Set([
  "click",
  "dblclick",
  "fill",
  "type",
  "press",
  "pressSequentially",
  "check",
  "uncheck",
  "selectOption",
  "hover",
  "dragTo",
  "setInputFiles",
  "tap",
  "clear",
]);

const PRESERVED_METHODS = new Set([
  "goto",
  "setContent",
  "addInitScript",
  "clearCookies",
  "waitForURL",
  "waitForLoadState",
]);

const LOGIN_FILL_RE = /(?:user(?:name)?|email|login|pass(?:word|code)?|pin)/i;
const LOGIN_CLICK_RE = /(?:login|log[\s_-]?in|sign[\s_-]?in|auth(?:enticate)?|submit)/i;
const LOGIN_HELPER_RE = /^(?:login|logIn|signIn|authenticate|authSetup)$/i;

export const INFRA_ERROR_RE =
  /(?:browserType\.launch|Executable doesn't exist|Host system is missing dependencies|No tests found|Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError:\s*require is not defined|Please run the following command to download new browsers|is not recognized as an internal or external command|EADDRINUSE|webServer.*timed out)/i;

const CONFIG_FILENAMES = [
  "playwright.config.ts",
  "playwright.config.js",
  "playwright.config.mjs",
  "playwright.config.cjs",
];

function getDeepestMethodName(call: CallExpression): string {
  const expr = call.getExpression();
  if (expr.isKind(SyntaxKind.PropertyAccessExpression)) {
    return expr.getName();
  }
  return expr.getText();
}

function isExpectCall(call: CallExpression): boolean {
  let curr: Node | undefined = call;
  while (curr) {
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const expr = curr.getExpression();
      if (expr.isKind(SyntaxKind.Identifier) && expr.getText() === "expect") {
        return true;
      }
    }
    curr = curr.getParent();
  }
  return false;
}

function isLocalProjectSourceFile(sf: SourceFile): boolean {
  const fp = sf.getFilePath().replace(/\\/g, "/");
  if (fp.includes("/node_modules/")) return false;
  if (fp.endsWith(".d.ts")) return false;
  return true;
}

function resolveLocalImportPath(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates: string[] = [base];
  if (/\.(mjs|cjs|js)$/.test(base)) {
    candidates.push(
      base.replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts").replace(/\.js$/, ".ts")
    );
  }
  if (!path.extname(base)) {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      path.join(base, "index.ts"),
      path.join(base, "index.js")
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function loadBoundedLocalImports(
  project: Project,
  entrySf: SourceFile,
  maxDepth = 2,
  maxFiles = 32
): void {
  const visited = new Set<string>([path.resolve(entrySf.getFilePath())]);
  const queue: Array<{ sf: SourceFile; depth: number }> = [{ sf: entrySf, depth: 0 }];

  while (queue.length > 0 && visited.size < maxFiles) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const fromPath = current.sf.getFilePath();
    if (!fs.existsSync(fromPath)) continue;

    for (const imp of current.sf.getImportDeclarations()) {
      const spec = imp.getModuleSpecifierValue();
      const resolved = resolveLocalImportPath(fromPath, spec);
      if (!resolved) continue;
      const absResolved = path.resolve(resolved);
      if (visited.has(absResolved) || absResolved.replace(/\\/g, "/").includes("/node_modules/")) {
        continue;
      }
      visited.add(absResolved);
      const childSf =
        project.getSourceFile(absResolved) ?? project.addSourceFileAtPath(absResolved);
      queue.push({ sf: childSf, depth: current.depth + 1 });
    }
  }
}

function resolveCalleeDeclaration(call: CallExpression): Node | undefined {
  const expr = call.getExpression();
  const sym = expr.isKind(SyntaxKind.PropertyAccessExpression)
    ? expr.getNameNode().getSymbol()
    : expr.getSymbol();
  if (!sym) return undefined;

  const decls = sym.getDeclarations();
  for (const decl of decls) {
    if (!isLocalProjectSourceFile(decl.getSourceFile())) continue;
    if (
      decl.isKind(SyntaxKind.MethodDeclaration) ||
      decl.isKind(SyntaxKind.FunctionDeclaration) ||
      decl.isKind(SyntaxKind.ArrowFunction) ||
      decl.isKind(SyntaxKind.FunctionExpression)
    ) {
      return decl;
    }
    if (decl.isKind(SyntaxKind.VariableDeclaration)) {
      const init = decl.getInitializer();
      if (
        init &&
        (init.isKind(SyntaxKind.ArrowFunction) || init.isKind(SyntaxKind.FunctionExpression))
      ) {
        return init;
      }
    }
  }
  return undefined;
}

function nodeContainsMutatingPlaywrightCall(
  bodyNode: Node,
  visited: Set<Node>,
  depth: number
): boolean {
  if (depth > 3 || visited.has(bodyNode)) return false;
  visited.add(bodyNode);

  for (const call of bodyNode.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    if (isExpectCall(call)) continue;
    const methodName = getDeepestMethodName(call);
    if (PRESERVED_METHODS.has(methodName)) continue;
    if (MUTATING_ACTIONS.has(methodName)) return true;

    const nestedDecl = resolveCalleeDeclaration(call);
    if (nestedDecl && nodeContainsMutatingPlaywrightCall(nestedDecl, visited, depth + 1)) {
      return true;
    }
  }
  return false;
}

function isMutatingActionStatement(stmt: ExpressionStatement): {
  isMutating: boolean;
  methodName: string;
  text: string;
  isLoginHelper: boolean;
} {
  let expr = stmt.getExpression();
  if (expr.isKind(SyntaxKind.AwaitExpression)) {
    expr = expr.getExpression();
  }
  if (!expr.isKind(SyntaxKind.CallExpression)) {
    return { isMutating: false, methodName: "", text: "", isLoginHelper: false };
  }
  if (isExpectCall(expr)) {
    return { isMutating: false, methodName: "", text: "", isLoginHelper: false };
  }

  const methodName = getDeepestMethodName(expr);
  if (PRESERVED_METHODS.has(methodName)) {
    return { isMutating: false, methodName, text: "", isLoginHelper: false };
  }

  const text = stmt.getText().replace(/\s+/g, " ").trim();
  if (MUTATING_ACTIONS.has(methodName)) {
    return { isMutating: true, methodName, text, isLoginHelper: false };
  }

  // Bounded cross-file POM / helper method resolution via ts-morph type checker
  const decl = resolveCalleeDeclaration(expr);
  if (decl && nodeContainsMutatingPlaywrightCall(decl, new Set<Node>(), 0)) {
    return {
      isMutating: true,
      methodName,
      text,
      isLoginHelper: LOGIN_HELPER_RE.test(methodName),
    };
  }

  return { isMutating: false, methodName, text: "", isLoginHelper: false };
}

function findLoginPrefixEnd(
  actions: Array<{
    stmt: ExpressionStatement;
    methodName: string;
    text: string;
    isLoginHelper: boolean;
  }>
): number {
  if (actions.length > 1 && actions[0].isLoginHelper) {
    return 1;
  }
  let sawCredFill = false;
  for (let i = 0; i < actions.length; i++) {
    const { methodName, text } = actions[i];
    if (
      (methodName === "fill" || methodName === "type" || methodName === "pressSequentially") &&
      LOGIN_FILL_RE.test(text)
    ) {
      sawCredFill = true;
    } else if (
      sawCredFill &&
      (methodName === "click" || methodName === "press") &&
      LOGIN_CLICK_RE.test(text)
    ) {
      if (i + 1 < actions.length) {
        return i + 1;
      }
      return 0;
    }
  }
  return 0;
}

function extractTestTitle(testCall: CallExpression): string {
  const firstArg = testCall.getArguments()[0];
  if (!firstArg) return "(untitled)";
  if (
    firstArg.isKind(SyntaxKind.StringLiteral) ||
    firstArg.isKind(SyntaxKind.NoSubstitutionTemplateLiteral)
  ) {
    return firstArg.getLiteralValue();
  }
  return firstArg.getText();
}

function extractDescribeAncestors(node: Node): string[] {
  const ancestors: string[] = [];
  let curr = node.getParent();
  while (curr) {
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const exprText = curr.getExpression().getText();
      if (exprText === "test.describe" || exprText === "test.describe.only") {
        ancestors.unshift(extractTestTitle(curr));
      }
    }
    curr = curr.getParent();
  }
  return ancestors;
}

/**
 * Strip state-mutating Playwright actions (including resolved local POM/helper methods)
 * inside `test(...)` / `test.only(...)` blocks using `ts-morph` AST transforms, while
 * preserving `beforeEach`/`beforeAll` hooks, `page.goto(...)`, `page.setContent(...)`,
 * and leading login prefixes.
 */
export function ablateSpecSource(
  code: string,
  specPath = "spec.ts"
): {
  ablatedCode: string;
  ablatedActions: string[];
  ablatedByTest: Record<string, string[]>;
} {
  const absPath = path.isAbsolute(specPath) ? specPath : path.resolve(specPath);
  const useDiskProject = fs.existsSync(absPath);

  const project = new Project({
    useInMemoryFileSystem: !useDiskProject,
    compilerOptions: {
      module: ModuleKind.ESNext,
      moduleResolution: ModuleResolutionKind.Bundler,
      strict: false,
      skipLibCheck: true,
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      noEmit: true,
    },
  });

  const sf = project.createSourceFile(useDiskProject ? absPath : specPath, code, {
    overwrite: true,
  });

  if (useDiskProject) {
    loadBoundedLocalImports(project, sf);
  }

  const ablatedActions: string[] = [];
  const ablatedByTest: Record<string, string[]> = {};

  const testCalls = sf.getDescendantsOfKind(SyntaxKind.CallExpression).filter((call) => {
    const exprText = call.getExpression().getText();
    return exprText === "test" || exprText === "test.only";
  });

  const replacements: Array<{
    start: number;
    end: number;
    text: string;
    summary: string;
    testTitle: string;
  }> = [];

  for (const testCall of testCalls) {
    const args = testCall.getArguments();
    if (args.length < 2) continue;
    const callback = args[args.length - 1];
    if (
      !callback.isKind(SyntaxKind.ArrowFunction) &&
      !callback.isKind(SyntaxKind.FunctionExpression)
    ) {
      continue;
    }

    const describes = extractDescribeAncestors(testCall);
    const specTitle = extractTestTitle(testCall);
    const fullTitle = [...describes, specTitle].join(" › ");
    ablatedByTest[fullTitle] = [];

    const stmts = callback.getDescendantsOfKind(SyntaxKind.ExpressionStatement);
    const candidates: Array<{
      stmt: ExpressionStatement;
      methodName: string;
      text: string;
      isLoginHelper: boolean;
    }> = [];

    for (const stmt of stmts) {
      const info = isMutatingActionStatement(stmt);
      if (info.isMutating) {
        candidates.push({
          stmt,
          methodName: info.methodName,
          text: info.text,
          isLoginHelper: info.isLoginHelper,
        });
      }
    }

    if (candidates.length === 0) continue;

    const prefixEnd = findLoginPrefixEnd(candidates);
    const targets = candidates.slice(prefixEnd);

    for (const target of targets) {
      const sanitized = target.text.replace(/\*\//g, "* /");
      replacements.push({
        start: target.stmt.getStart(),
        end: target.stmt.getEnd(),
        text: `/* [ABLATED] ${sanitized} */`,
        summary: target.text,
        testTitle: fullTitle,
      });
    }
  }

  // Apply replacements from bottom to top so offsets remain valid
  replacements.sort((a, b) => b.start - a.start);
  let ablatedCode = code;
  for (const rep of replacements) {
    ablatedCode = ablatedCode.slice(0, rep.start) + rep.text + ablatedCode.slice(rep.end);
    ablatedActions.unshift(rep.summary);
    ablatedByTest[rep.testTitle].unshift(rep.summary);
  }

  return { ablatedCode, ablatedActions, ablatedByTest };
}

function defaultRunner(
  cmd: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }
): CommandOutput {
  const res = spawnSync(cmd, args, {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout,
    encoding: "utf-8",
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error,
  };
}

export function findNearestPlaywrightConfig(startDir: string): string | null {
  let curr = path.resolve(startDir);
  while (true) {
    for (const name of CONFIG_FILENAMES) {
      const candidate = path.join(curr, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function findNearestPlaywrightPkg(startDir: string): string | null {
  try {
    const req = createRequire(path.join(path.resolve(startDir), "package.json"));
    const pkgJson = req.resolve("@playwright/test/package.json");
    const candidate = path.dirname(pkgJson);
    if (fs.existsSync(path.join(candidate, "cli.js"))) return candidate;
  } catch {
    // Fall back to directory walk when package is not resolvable from startDir
  }
  let curr = path.resolve(startDir);
  while (true) {
    const candidate = path.join(curr, "node_modules", "@playwright", "test");
    if (fs.existsSync(path.join(candidate, "cli.js"))) return candidate;
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }
  return null;
}

function resolveSelfPlaywrightPkg(): string {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return path.join(pkgRoot, "node_modules", "@playwright", "test");
}

function resolvePreloadScript(): string {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  return path.join(pkgRoot, "runtime", "ablationPreload.cjs");
}

function parseRuntimeTrace(tracePath: string): Record<string, string[]> {
  const byTitle: Record<string, string[]> = {};
  if (!fs.existsSync(tracePath)) return byTitle;
  const lines = fs.readFileSync(tracePath, "utf-8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const ev = JSON.parse(trimmed) as {
        title?: string;
        kind?: string;
        method?: string;
        target?: string;
        suppressed?: boolean;
      };
      if (!ev.title || !ev.method) continue;
      const label = ev.target ? `${ev.kind || "Locator"}.${ev.method}(${ev.target})` : `${ev.kind || "Locator"}.${ev.method}()`;
      if (!byTitle[ev.title]) byTitle[ev.title] = [];
      if (ev.suppressed !== false) {
        byTitle[ev.title].push(label);
      }
    } catch {
      // Ignore malformed trace line
    }
  }
  return byTitle;
}

function runPlaywrightJson(params: {
  targetSpec: string;
  configPath: string | null;
  pwPkgDir: string;
  runner: CommandRunner;
  timeoutMs: number;
  jsonOutPath: string;
  extraRetries?: number;
  extraEnv?: Record<string, string>;
}): { cmdOut: CommandOutput; report: ParsedPlaywrightReport | null } {
  const specDir = path.dirname(params.targetSpec);
  let tempFallbackConfig: string | null = null;
  let effectiveConfig = params.configPath;
  let cwd = params.configPath ? path.dirname(params.configPath) : specDir;

  try {
    if (!effectiveConfig) {
      const token = crypto.randomBytes(5).toString("hex");
      tempFallbackConfig = path.join(os.tmpdir(), `playwright.ablation.${token}.config.mjs`);
      const testDirNormalized = specDir.replace(/\\/g, "/");
      const specBase = path.basename(params.targetSpec);
      fs.writeFileSync(
        tempFallbackConfig,
        [
          `export default {`,
          `  testDir: ${JSON.stringify(testDirNormalized)},`,
          `  testMatch: [${JSON.stringify(specBase)}],`,
          `  timeout: 15000,`,
          `  use: { headless: true },`,
          `};`,
        ].join("\n"),
        "utf-8"
      );
      effectiveConfig = tempFallbackConfig;
      cwd = specDir;
    }

    const pwCli = path.join(params.pwPkgDir, "cli.js");
    const relSpec = path.relative(cwd, params.targetSpec).replace(/\\/g, "/");
    const args = [
      pwCli,
      "test",
      relSpec,
      `--config=${effectiveConfig}`,
      "--reporter=json",
      `--retries=${params.extraRetries ?? 0}`,
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PLAYWRIGHT_JSON_OUTPUT_FILE: params.jsonOutPath,
      ...(params.extraEnv ?? {}),
    };

    const cmdOut = params.runner(process.execPath, args, {
      cwd,
      env,
      timeout: params.timeoutMs,
    });

    let report: ParsedPlaywrightReport | null = null;
    if (fs.existsSync(params.jsonOutPath)) {
      try {
        report = parsePlaywrightJsonReport(params.jsonOutPath);
      } catch {
        report = null;
      }
    }

    return { cmdOut, report };
  } finally {
    if (tempFallbackConfig) {
      fs.rmSync(tempFallbackConfig, { force: true });
    }
  }
}

function matchTestInReport(
  report: ParsedPlaywrightReport,
  title: string,
  specTitle: string
): ParsedTestCase | undefined {
  return (
    report.tests.find((t) => t.title === title) ??
    report.tests.find((t) => t.specTitle === specTitle)
  );
}

function filterReportTestsForFile(
  report: ParsedPlaywrightReport,
  absSpec: string
): ParsedTestCase[] {
  const normTarget = absSpec.replace(/\\/g, "/").toLowerCase();
  const baseTarget = path.basename(absSpec).toLowerCase();
  const exact = report.tests.filter((t) => {
    const f = t.file.replace(/\\/g, "/").toLowerCase();
    return f === normTarget || normTarget.endsWith("/" + f) || path.basename(f) === baseTarget;
  });
  return exact.length > 0 ? exact : report.tests;
}

function rollupVerdict(tests: TestAblationVerdict[]): AblationVerdict {
  if (tests.length === 0) return "ERROR";
  if (tests.some((t) => t.verdict === "ERROR")) return "ERROR";
  if (tests.some((t) => t.verdict === "BASELINE_FAILED")) return "BASELINE_FAILED";
  if (tests.some((t) => t.verdict === "SURVIVED")) return "SURVIVED";
  if (tests.some((t) => t.verdict === "KILLED")) return "KILLED";
  return "NOT_ABLATABLE";
}

export function runActionAblation(
  specPath: string,
  options?: {
    timeoutMs?: number;
    runner?: CommandRunner;
    baselineReportPath?: string;
    engine?: "runtime" | "ast";
    onPhase?: (event: AblationPhaseEvent) => void;
  }
): AblationResult {
  const absSpec = path.resolve(specPath);
  const specDir = path.dirname(absSpec);
  const timeoutMs = options?.timeoutMs ?? 300_000;
  const runner = options?.runner ?? defaultRunner;
  const useRuntimeEngine = (options?.engine ?? "runtime") === "runtime" && !options?.runner;

  const configPath = findNearestPlaywrightConfig(specDir);
  const nearestPw = findNearestPlaywrightPkg(specDir);
  const pwPkgDir = nearestPw ?? resolveSelfPlaywrightPkg();

  const originalCode = fs.readFileSync(absSpec, "utf-8");
  const { ablatedCode, ablatedActions, ablatedByTest } = useRuntimeEngine
    ? { ablatedCode: "", ablatedActions: [] as string[], ablatedByTest: {} as Record<string, string[]> }
    : ablateSpecSource(originalCode, absSpec);

  const runToken = crypto.randomBytes(5).toString("hex");
  const baselineJson = path.join(os.tmpdir(), `pw-baseline-${runToken}.json`);
  const ablatedJson = path.join(os.tmpdir(), `pw-ablated-${runToken}.json`);
  const runtimeTraceFile = path.join(os.tmpdir(), `pw-ablation-trace-${runToken}.jsonl`);
  const stem = path.basename(absSpec).replace(/\.spec\.ts$/i, "");
  const stagedAblatedSpec = path.join(specDir, `${stem}.__ablation_tmp_${runToken}.spec.ts`);
  const stagedBaselineSpec = !nearestPw
    ? path.join(specDir, `${stem}.__baseline_tmp_${runToken}.spec.ts`)
    : null;

  const preloadPath = resolvePreloadScript().replace(/\\/g, "/");
  const preloadFlag = /\s/.test(preloadPath) ? `--require ${JSON.stringify(preloadPath)}` : `--require ${preloadPath}`;
  const buildRuntimeEnv = (ablationMode: "record" | "ablate"): Record<string, string> => {
    const existingOpts = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : "";
    return {
      NODE_OPTIONS: `${existingOpts}${preloadFlag}`,
      ABLATION_MODE: ablationMode,
      ABLATION_TRACE_FILE: runtimeTraceFile,
    };
  };

  const rewritePwImportIfIsolated = (src: string): string => {
    if (nearestPw) return src;
    const pwPkgForward = pwPkgDir.replace(/\\/g, "/");
    return src.replace(/from\s+['"]@playwright\/test['"]/g, `from ${JSON.stringify(pwPkgForward)}`);
  };

  try {
    options?.onPhase?.({ phase: "baseline_start", configUsed: configPath });
    // ── Step 1: Baseline Pass Check ─────────────────────────────────────────
    let baselineReport: ParsedPlaywrightReport | null = null;
    let baselineOutput = "";

    if (options?.baselineReportPath) {
      try {
        baselineReport = parsePlaywrightJsonReport(path.resolve(options.baselineReportPath));
      } catch (err) {
        return {
          file: absSpec,
          verdict: "ERROR",
          configUsed: configPath,
          ablatedActions,
          tests: [],
          returncode: 1,
          output: `Failed to read --baseline-report: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    } else {
      let baselineTarget = absSpec;
      if (stagedBaselineSpec) {
        fs.writeFileSync(stagedBaselineSpec, rewritePwImportIfIsolated(originalCode), "utf-8");
        baselineTarget = stagedBaselineSpec;
      }

      const baseRun = runPlaywrightJson({
        targetSpec: baselineTarget,
        configPath,
        pwPkgDir,
        runner,
        timeoutMs,
        jsonOutPath: baselineJson,
      });

      baselineOutput = `${baseRun.cmdOut.stdout}\n${baseRun.cmdOut.stderr}`.trim();
      baselineReport = baseRun.report;

      if (baseRun.cmdOut.error) {
        return {
          file: absSpec,
          verdict: "ERROR",
          configUsed: configPath,
          ablatedActions,
          tests: [],
          returncode: baseRun.cmdOut.status ?? 124,
          output: `Baseline runner error: ${baseRun.cmdOut.error.message}`,
        };
      }

      const baseTopErrors = baselineReport?.topLevelErrors.join("\n") ?? "";
      const baseCombined = `${baselineOutput}\n${baseTopErrors}`.trim();
      if (
        (!baselineReport || baselineReport.tests.length === 0) &&
        (baseRun.cmdOut.status !== 0 || INFRA_ERROR_RE.test(baseCombined))
      ) {
        return {
          file: absSpec,
          verdict: "ERROR",
          configUsed: configPath,
          ablatedActions,
          tests: [],
          returncode: baseRun.cmdOut.status,
          output: `Infrastructure/browser-launch failure during baseline: ${baseCombined.slice(-1000)}`,
        };
      }
    }

    const baselineTests = baselineReport ? filterReportTestsForFile(baselineReport, absSpec) : [];
    if (baselineTests.length === 0) {
      return {
        file: absSpec,
        verdict: "ERROR",
        configUsed: configPath,
        ablatedActions,
        tests: [],
        returncode: 1,
        output: "No test results recorded in baseline Playwright JSON report.",
      };
    }

    const testVerdicts: TestAblationVerdict[] = [];
    const passingBaselineTests: ParsedTestCase[] = [];

    for (const bt of baselineTests) {
      const joinedErr = bt.errors.join("\n");
      if (INFRA_ERROR_RE.test(joinedErr)) {
        testVerdicts.push({
          title: bt.title,
          verdict: "ERROR",
          ablatedActions: ablatedByTest[bt.title] ?? [],
          error: `Infrastructure/browser-launch failure: ${joinedErr.slice(0, 500)}`,
        });
      } else if (bt.flaky) {
        testVerdicts.push({
          title: bt.title,
          verdict: "BASELINE_FAILED",
          ablatedActions: ablatedByTest[bt.title] ?? [],
          error: `Flaky test passed only on retry (${bt.attempts} attempts).`,
        });
      } else if (bt.status !== "passed") {
        testVerdicts.push({
          title: bt.title,
          verdict: "BASELINE_FAILED",
          ablatedActions: ablatedByTest[bt.title] ?? [],
          error: joinedErr.slice(0, 500) || `Baseline status: ${bt.status}`,
        });
      } else {
        passingBaselineTests.push(bt);
      }
    }

    // If zero tests passed baseline cleanly, never run ablation
    options?.onPhase?.({
      phase: "baseline_done",
      passed: passingBaselineTests.length,
      total: baselineTests.length,
    });
    if (passingBaselineTests.length === 0) {
      return {
        file: absSpec,
        verdict: rollupVerdict(testVerdicts),
        configUsed: configPath,
        ablatedActions,
        tests: testVerdicts,
        returncode: 1,
        output: baselineOutput.slice(-1000) || "Baseline tests failed; ablation skipped.",
      };
    }

    // If no mutating actions exist anywhere in the file (AST mode), mark NOT_ABLATABLE
    if (!useRuntimeEngine && ablatedActions.length === 0) {
      for (const pt of passingBaselineTests) {
        testVerdicts.push({
          title: pt.title,
          verdict: "NOT_ABLATABLE",
          ablatedActions: [],
          error: "No state-mutating Playwright actions found in this test.",
        });
      }
      return {
        file: absSpec,
        verdict: rollupVerdict(testVerdicts),
        configUsed: configPath,
        ablatedActions: [],
        tests: testVerdicts,
        returncode: 0,
        output: "No state-mutating Playwright actions found to ablate.",
      };
    }

    // ── Step 2: Run Ablated Spec with Per-Test JSON Attribution ──────────────
    let ablationTarget = absSpec;
    if (useRuntimeEngine) {
      fs.rmSync(runtimeTraceFile, { force: true });
      if (stagedBaselineSpec) {
        fs.writeFileSync(stagedBaselineSpec, rewritePwImportIfIsolated(originalCode), "utf-8");
        ablationTarget = stagedBaselineSpec;
      }
      options?.onPhase?.({
        phase: "ablation_start",
        actionCount: 0,
        actions: [],
      });
    } else {
      options?.onPhase?.({
        phase: "ablation_start",
        actionCount: ablatedActions.length,
        actions: ablatedActions,
      });
      fs.writeFileSync(stagedAblatedSpec, rewritePwImportIfIsolated(ablatedCode), "utf-8");
      ablationTarget = stagedAblatedSpec;
    }

    const ablRun = runPlaywrightJson({
      targetSpec: ablationTarget,
      configPath,
      pwPkgDir,
      runner,
      timeoutMs,
      jsonOutPath: ablatedJson,
      extraEnv: useRuntimeEngine ? buildRuntimeEnv("ablate") : undefined,
    });

    const ablOutput = `${ablRun.cmdOut.stdout}\n${ablRun.cmdOut.stderr}`.trim();
    const ablTopErrors = ablRun.report?.topLevelErrors.join("\n") ?? "";
    const ablCombined = `${ablOutput}\n${ablTopErrors}`.trim();

    if (ablRun.cmdOut.error) {
      for (const pt of passingBaselineTests) {
        testVerdicts.push({
          title: pt.title,
          verdict: "ERROR",
          ablatedActions: ablatedByTest[pt.title] ?? [],
          error: `Ablation runner error: ${ablRun.cmdOut.error.message}`,
        });
      }
      return {
        file: absSpec,
        verdict: "ERROR",
        configUsed: configPath,
        ablatedActions,
        tests: testVerdicts,
        returncode: ablRun.cmdOut.status ?? 124,
        output: `Ablation runner error: ${ablRun.cmdOut.error.message}`,
      };
    }

    if (
      (!ablRun.report || ablRun.report.tests.length === 0) &&
      (ablRun.cmdOut.status !== 0 || INFRA_ERROR_RE.test(ablCombined))
    ) {
      for (const pt of passingBaselineTests) {
        testVerdicts.push({
          title: pt.title,
          verdict: "ERROR",
          ablatedActions: ablatedByTest[pt.title] ?? [],
          error: `Infrastructure/browser-launch failure: ${ablCombined.slice(-500)}`,
        });
      }
      return {
        file: absSpec,
        verdict: "ERROR",
        configUsed: configPath,
        ablatedActions,
        tests: testVerdicts,
        returncode: ablRun.cmdOut.status,
        output: `Infrastructure/browser-launch failure: ${ablCombined.slice(-1000)}`,
      };
    }

    const runtimeTraceByTest = useRuntimeEngine ? parseRuntimeTrace(runtimeTraceFile) : {};
    const allRecordedActions: string[] = useRuntimeEngine
      ? Object.values(runtimeTraceByTest).flat()
      : ablatedActions;

    // Per-test attribution from ablated JSON report
    for (const pt of passingBaselineTests) {
      const testActions = useRuntimeEngine
        ? (runtimeTraceByTest[pt.title] ?? runtimeTraceByTest[pt.specTitle] ?? [])
        : (ablatedByTest[pt.title] ?? ablatedByTest[pt.specTitle] ?? []);
      if (testActions.length === 0) {
        testVerdicts.push({
          title: pt.title,
          verdict: "NOT_ABLATABLE",
          ablatedActions: [],
          error: "No state-mutating actions observed in this test.",
        });
        continue;
      }

      const matched = ablRun.report ? matchTestInReport(ablRun.report, pt.title, pt.specTitle) : undefined;
      if (!matched) {
        testVerdicts.push({
          title: pt.title,
          verdict: "ERROR",
          ablatedActions: testActions,
          error: "Test was missing from ablated Playwright JSON report.",
        });
        continue;
      }

      const errText = matched.errors.join("\n");
      if (INFRA_ERROR_RE.test(errText)) {
        testVerdicts.push({
          title: pt.title,
          verdict: "ERROR",
          ablatedActions: testActions,
          error: `Infrastructure/browser-launch failure: ${errText.slice(0, 500)}`,
        });
      } else if (matched.status === "passed") {
        testVerdicts.push({
          title: pt.title,
          verdict: "SURVIVED",
          ablatedActions: testActions,
          error: `Still passed green after stripping ${testActions.length} action(s).`,
        });
      } else {
        testVerdicts.push({
          title: pt.title,
          verdict: "KILLED",
          ablatedActions: testActions,
        });
      }
    }

    const finalVerdict = rollupVerdict(testVerdicts);
    options?.onPhase?.({ phase: "ablation_done", verdict: finalVerdict });
    return {
      file: absSpec,
      verdict: finalVerdict,
      configUsed: configPath,
      ablatedActions: allRecordedActions,
      tests: testVerdicts,
      returncode: ablRun.cmdOut.status,
      output: ablCombined.slice(-1000),
    };
  } finally {
    fs.rmSync(stagedAblatedSpec, { force: true });
    if (stagedBaselineSpec) fs.rmSync(stagedBaselineSpec, { force: true });
    fs.rmSync(baselineJson, { force: true });
    fs.rmSync(ablatedJson, { force: true });
    fs.rmSync(runtimeTraceFile, { force: true });
  }
}
