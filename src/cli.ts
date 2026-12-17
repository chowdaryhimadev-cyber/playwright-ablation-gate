#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { StandaloneAstValidator, type AstGateResult } from "./astGate.js";
import {
  runActionAblation,
  type AblationPhaseEvent,
  type AblationResult,
  type AblationVerdict,
} from "./ablation.js";

export interface GateFileReport {
  file: string;
  ast: AstGateResult;
  ablation: AblationResult | null;
  verdict: "PASS" | "FAIL";
}

export interface GateRunReport {
  mode: "ast-only" | "full";
  passed: boolean;
  exitCode: number;
  files: GateFileReport[];
}

function findSpecFiles(targetPath: string): string[] {
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Path not found: ${targetPath}`);
  }
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    return [abs];
  }
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === "node_modules" ||
        entry.name === "dist" ||
        entry.name.startsWith(".ablation-stage-") ||
        entry.name.includes(".__ablation_tmp_") ||
        entry.name.includes(".__baseline_tmp_")
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".spec.ts")) {
        results.push(full);
      }
    }
  };
  walk(abs);
  return results.sort();
}

export function runGate(
  targets: string[],
  options: { astOnly?: boolean; baselineReportPath?: string; verbose?: boolean } = {}
): GateRunReport {
  const astOnly = Boolean(options.astOnly);
  const verbose = Boolean(options.verbose);
  const useColor = Boolean(
    (process.stdout.isTTY || process.env.FORCE_COLOR === "1") && !process.env.NO_COLOR
  );
  const specFiles = Array.from(new Set(targets.flatMap((t) => findSpecFiles(t))));

  if (specFiles.length === 0) {
    return {
      mode: astOnly ? "ast-only" : "full",
      passed: false,
      exitCode: 2,
      files: [],
    };
  }

  if (verbose) {
    console.log("");
    console.log(
      colorize(
        `playwright-ablation-gate · mode: ${astOnly ? "ast-only" : "full"} · files: ${specFiles.length}`,
        "1;36",
        useColor
      )
    );
  }

  const validator = new StandaloneAstValidator();
  const files: GateFileReport[] = [];
  let allPassed = true;

  for (const specFile of specFiles) {
    const rel = (path.relative(process.cwd(), specFile) || specFile).replace(/\\/g, "/");
    if (verbose) {
      console.log("");
      console.log(`${colorize("►", "1;36", useColor)} ${colorize(rel, "1", useColor)}`);
    }

    const ast = validator.validateFile(specFile);
    if (verbose) {
      const astStatus = ast.passed
        ? colorize("PASS (13 rules)", "32", useColor)
        : colorize(`FAIL (${ast.violations.length} violation(s))`, "91", useColor);
      const connector = astOnly || !ast.passed ? "└─" : "├─";
      console.log(`  ${colorize(connector, "90", useColor)} [1/3] AST Gate .............. ${astStatus}`);
    }

    let ablation: AblationResult | null = null;
    let filePassed = ast.passed;

    if (!astOnly && ast.passed) {
      ablation = runActionAblation(specFile, {
        baselineReportPath: options.baselineReportPath,
        onPhase: verbose
          ? (ev: AblationPhaseEvent) => {
              if (ev.phase === "baseline_start") {
                const cfg = ev.configUsed
                  ? path.basename(ev.configUsed)
                  : "default config";
                console.log(
                  `  ${colorize("├─", "90", useColor)} [2/3] Baseline Run .......... running (${cfg})...`
                );
              } else if (ev.phase === "baseline_done") {
                const status =
                  ev.passed > 0
                    ? colorize(`PASS (${ev.passed}/${ev.total} passed)`, "32", useColor)
                    : colorize(`FAILED (0/${ev.total} passed — skipping ablation)`, "91", useColor);
                console.log(`  ${colorize("├─", "90", useColor)} [2/3] Baseline Result ....... ${status}`);
              } else if (ev.phase === "ablation_start") {
                const detail =
                  ev.actionCount > 0
                    ? `stripping ${ev.actionCount} action(s)`
                    : "intercepting runtime Page/Locator actions";
                console.log(
                  `  ${colorize("├─", "90", useColor)} [3/3] Action Ablation ....... ${detail} → running Playwright...`
                );
              } else if (ev.phase === "ablation_done") {
                const status =
                  ev.verdict === "KILLED"
                    ? colorize("KILLED", "32", useColor)
                    : ev.verdict === "NOT_ABLATABLE"
                      ? colorize("NOT_ABLATABLE", "90", useColor)
                      : colorize(ev.verdict, "91", useColor);
                console.log(`  ${colorize("└─", "90", useColor)} [3/3] Ablation Verdict ...... ${status}`);
              }
            }
          : undefined,
      });
      filePassed =
        (ablation.verdict === "KILLED" || ablation.verdict === "NOT_ABLATABLE") &&
        ablation.tests.length > 0 &&
        ablation.tests.every((t) => t.verdict === "KILLED" || t.verdict === "NOT_ABLATABLE");
    }

    if (!filePassed) allPassed = false;

    files.push({
      file: specFile,
      ast,
      ablation,
      verdict: filePassed ? "PASS" : "FAIL",
    });
  }

  return {
    mode: astOnly ? "ast-only" : "full",
    passed: allPassed,
    exitCode: allPassed ? 0 : 2,
    files,
  };
}

function colorize(text: string, code: string, useColor: boolean): string {
  return useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function formatAblationLabel(verdict: AblationVerdict | "SKIPPED", useColor: boolean): string {
  const padded = pad(verdict, 16);
  if (verdict === "KILLED") return colorize(padded, "32", useColor);
  if (verdict === "NOT_ABLATABLE" || verdict === "SKIPPED") return colorize(padded, "90", useColor);
  return colorize(padded, "91", useColor);
}

function printSummaryTable(report: GateRunReport): void {
  const useColor = Boolean(
    (process.stdout.isTTY || process.env.FORCE_COLOR === "1") && !process.env.NO_COLOR
  );
  const relFiles = report.files.map((f) =>
    (path.relative(process.cwd(), f.file) || f.file).replace(/\\/g, "/")
  );

  const allLabels: string[] = [...relFiles];
  for (const entry of report.files) {
    if (entry.ablation) {
      for (const t of entry.ablation.tests) {
        allLabels.push(`  └─ ${t.title}`);
      }
    }
  }
  const fileColWidth = Math.min(62, Math.max(28, ...allLabels.map((s) => s.length)) + 2);
  const clip = (s: string): string =>
    s.length > fileColWidth - 2 ? s.slice(0, fileColWidth - 5) + "..." : s;

  const pipe = colorize("|", "90", useColor);
  const header = `${pad("FILE / TEST", fileColWidth)}| ${pad("AST GATE", 10)}| ${pad("ABLATION", 16)}| VERDICT`;
  const coloredHeader = `${colorize(pad("FILE / TEST", fileColWidth), "1", useColor)}${pipe} ${colorize(pad("AST GATE", 10), "1", useColor)}${pipe} ${colorize(pad("ABLATION", 16), "1", useColor)}${pipe} ${colorize("VERDICT", "1", useColor)}`;
  const divider = colorize("-".repeat(header.length + 8), "90", useColor);

  console.log("");
  console.log(
    colorize(
      `playwright-ablation-gate · mode: ${report.mode} · files: ${report.files.length}`,
      "1;36",
      useColor
    )
  );
  console.log(divider);
  console.log(coloredHeader);
  console.log(divider);

  for (let i = 0; i < report.files.length; i++) {
    const entry = report.files[i];
    const rel = relFiles[i];
    const astLabel = entry.ast.passed
      ? colorize(pad("PASS", 10), "32", useColor)
      : colorize(pad(`FAIL (${entry.ast.violations.length})`, 10), "91", useColor);
    const ablationLabel =
      report.mode === "ast-only"
        ? colorize(pad("SKIPPED", 16), "90", useColor)
        : entry.ablation
          ? formatAblationLabel(entry.ablation.verdict, useColor)
          : colorize(pad("SKIPPED", 16), "90", useColor);
    const verdictLabel =
      entry.verdict === "PASS"
        ? colorize("PASS (exit 0)", "32", useColor)
        : colorize("FAIL (exit 2)", "91", useColor);

    console.log(`${pad(clip(rel), fileColWidth)}${pipe} ${astLabel}${pipe} ${ablationLabel}${pipe} ${verdictLabel}`);

    if (entry.ablation && entry.ablation.tests.length > 0) {
      for (const t of entry.ablation.tests) {
        const plainSub = pad(clip(`  └─ ${t.title}`), fileColWidth);
        const coloredSub = plainSub.replace("└─", colorize("└─", "90", useColor));
        const tAbl = formatAblationLabel(t.verdict, useColor);
        const tVerdict =
          t.verdict === "KILLED" || t.verdict === "NOT_ABLATABLE"
            ? colorize("PASS", "32", useColor)
            : colorize("FAIL", "91", useColor);
        console.log(`${coloredSub}${pipe} ${pad("", 10)}${pipe} ${tAbl}${pipe} ${tVerdict}`);
      }
    }
  }
  console.log(divider);

  for (const entry of report.files) {
    const rel = (path.relative(process.cwd(), entry.file) || entry.file).replace(/\\/g, "/");
    if (!entry.ast.passed) {
      console.log("");
      console.log(colorize(`AST Violations in ${rel}:`, "91", useColor));
      for (const v of entry.ast.violations) {
        console.log(`  [Rule ${v.ruleId}: ${v.ruleName}] line ${v.line}:${v.column} — ${v.message}`);
        console.log(`    Hint: ${v.hint}`);
      }
    } else if (
      entry.ablation &&
      entry.ablation.verdict !== "KILLED" &&
      entry.ablation.verdict !== "NOT_ABLATABLE"
    ) {
      console.log("");
      console.log(colorize(`Gate Failure in ${rel} (${entry.ablation.verdict}):`, "91", useColor));
      const failingTests = entry.ablation.tests.filter(
        (t) => t.verdict !== "KILLED" && t.verdict !== "NOT_ABLATABLE"
      );
      if (failingTests.length > 0) {
        for (const t of failingTests) {
          console.log(`  • [${t.verdict}] ${t.title}: ${t.error || "Failed gate."}`);
        }
      } else {
        console.log(`  ${entry.ablation.output}`);
      }
    }
  }

  const passedFiles = report.files.filter((f) => f.verdict === "PASS").length;
  const summaryText = report.passed
    ? colorize(`Result: ${passedFiles}/${report.files.length} files passed · Gate PASSED (exit 0)`, "32", useColor)
    : colorize(`Result: ${passedFiles}/${report.files.length} files passed · Gate FAILED (exit 2)`, "91", useColor);
  console.log("");
  console.log(summaryText);
  console.log("");
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  let astOnly = false;
  let jsonMode = false;
  let baselineReportPath: string | undefined;
  const targets: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--ast-only") {
      astOnly = true;
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--baseline-report") {
      baselineReportPath = rawArgs[++i];
      if (!baselineReportPath) {
        console.error("ERROR: --baseline-report requires a file path.");
        process.exit(1);
      }
    } else if (arg.startsWith("--baseline-report=")) {
      baselineReportPath = arg.slice("--baseline-report=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: playwright-ablation-gate [paths...] [--ast-only] [--json] [--baseline-report <path>]"
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      console.error(`Unknown flag: ${arg}`);
      process.exit(1);
    } else {
      targets.push(arg);
    }
  }

  const effectiveTargets = targets.length > 0 ? targets : ["./tests"];

  let report: GateRunReport;
  try {
    report = runGate(effectiveTargets, { astOnly, baselineReportPath, verbose: !jsonMode });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (jsonMode) {
      console.log(JSON.stringify({ error: msg, exitCode: 1 }, null, 2));
    } else {
      console.error(`ERROR: ${msg}`);
    }
    process.exit(1);
  }

  if (report.files.length === 0) {
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.error("ERROR: No .spec.ts files found in target path(s).");
    }
    process.exit(2);
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printSummaryTable(report);
  }

  process.exit(report.exitCode);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")).toLowerCase();

if (isMain) {
  main();
}
