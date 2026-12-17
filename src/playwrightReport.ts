import fs from "node:fs";

export interface ParsedTestCase {
  title: string;
  specTitle: string;
  file: string;
  status: "passed" | "failed" | "timedOut" | "skipped" | "interrupted";
  flaky: boolean;
  attempts: number;
  errors: string[];
}

export interface ParsedPlaywrightReport {
  tests: ParsedTestCase[];
  topLevelErrors: string[];
}

interface RawPwError {
  message?: string;
  stack?: string;
  value?: string;
}

interface RawPwResult {
  status?: string;
  error?: RawPwError;
  errors?: RawPwError[];
}

interface RawPwTest {
  status?: string;
  results?: RawPwResult[];
}

interface RawPwSpec {
  title?: string;
  file?: string;
  tests?: RawPwTest[];
}

interface RawPwSuite {
  title?: string;
  file?: string;
  specs?: RawPwSpec[];
  suites?: RawPwSuite[];
}

interface RawPwReport {
  suites?: RawPwSuite[];
  errors?: RawPwError[];
}

function formatError(err: RawPwError | undefined): string {
  if (!err) return "";
  return (err.message || err.value || err.stack || "").trim();
}

function normalizeStatus(raw: string | undefined): ParsedTestCase["status"] {
  switch (raw) {
    case "passed":
    case "expected":
      return "passed";
    case "timedOut":
      return "timedOut";
    case "skipped":
      return "skipped";
    case "interrupted":
      return "interrupted";
    default:
      return "failed";
  }
}

export function parsePlaywrightJsonReport(reportPath: string): ParsedPlaywrightReport {
  const rawText = fs.readFileSync(reportPath, "utf-8");
  const report = JSON.parse(rawText) as RawPwReport;
  const tests: ParsedTestCase[] = [];
  const topLevelErrors = (report.errors ?? [])
    .map(formatError)
    .filter((msg) => msg.length > 0);

  const walkSuite = (suite: RawPwSuite, ancestors: string[]): void => {
    // Skip file-name top-level suite titles in the display path
    const isFileSuite = Boolean(suite.title && suite.file && suite.title === suite.file);
    const nextAncestors =
      suite.title && !isFileSuite ? [...ancestors, suite.title] : ancestors;

    for (const spec of suite.specs ?? []) {
      const specTitle = spec.title ?? "(untitled)";
      const fullTitle = [...nextAncestors, specTitle].join(" › ");
      const specFile = spec.file ?? suite.file ?? "";

      for (const pwTest of spec.tests ?? []) {
        const results = pwTest.results ?? [];
        const attempts = results.length;
        const lastResult = attempts > 0 ? results[attempts - 1] : undefined;
        const finalStatus = normalizeStatus(lastResult?.status ?? pwTest.status);

        // Pass-on-retry flakiness: an earlier attempt did not pass, but the final attempt passed
        const hadEarlierFailure =
          attempts > 1 &&
          results.slice(0, -1).some((r) => normalizeStatus(r.status) !== "passed");
        const flaky =
          pwTest.status === "flaky" || (finalStatus === "passed" && hadEarlierFailure);

        const errors: string[] = [];
        for (const res of results) {
          if (res.error) {
            const msg = formatError(res.error);
            if (msg) errors.push(msg);
          }
          for (const e of res.errors ?? []) {
            const msg = formatError(e);
            if (msg && !errors.includes(msg)) errors.push(msg);
          }
        }

        tests.push({
          title: fullTitle,
          specTitle,
          file: specFile,
          status: finalStatus,
          flaky,
          attempts,
          errors,
        });
      }
    }

    for (const child of suite.suites ?? []) {
      walkSuite(child, nextAncestors);
    }
  };

  for (const suite of report.suites ?? []) {
    walkSuite(suite, []);
  }

  return { tests, topLevelErrors };
}
