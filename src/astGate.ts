import {
  Project,
  SourceFile,
  SyntaxKind,
  Node,
  DiagnosticCategory,
  ModuleKind,
  ModuleResolutionKind,
} from "ts-morph";
import path from "node:path";

export interface AstViolation {
  ruleId: number;
  ruleName: string;
  file: string;
  line: number;
  column: number;
  message: string;
  hint: string;
}

export interface AstGateResult {
  file: string;
  passed: boolean;
  violations: AstViolation[];
}

const FORBIDDEN_SELECTOR_PATTERNS = [
  { name: "XPath", regex: /^(?:\/|\.\/|xpath=)|\/\/[a-zA-Z]/ },
  { name: "Raw CSS Class", regex: /(?:^|[\s>+~]|[a-zA-Z0-9_-])\.[a-zA-Z0-9_-]+/ },
  { name: "Raw CSS ID", regex: /(?:^|[\s>+~])#[a-zA-Z0-9_-]+/ },
  {
    name: "Attribute Selector",
    regex: /\[\s*[\w-]+(?:\s*[\^$*~|]?=\s*['"][^'"]*['"])?\s*\]/,
  },
  {
    name: "Tag Combinator",
    regex:
      /\b(?:div|span|button|input|a|p|ul|li|ol|nav|header|footer|form|section|main|table|tr|td|th|select|option)\s*[\s>]\s*(?:div|span|button|input|a|p|ul|li|ol|nav|header|footer|form|section|main|table|tr|td|th|select|option)\b/i,
  },
  { name: "Brittle Pseudo-Selector", regex: /:(?:has|has-text|nth-child)\(/ },
];

const EPHEMERAL_ID_PATTERNS = [
  /^e_\d+$/,
  /^node_\d+$/,
  /^e\d{1,4}$/,
  /\b(?:aria-)?ref\s*=\s*['"]?e_?\d+['"]?/i,
  /\bdata-ref\s*=\s*['"]?e_?\d+['"]?/i,
];

const ASYNC_PLAYWRIGHT_METHODS = new Set([
  "goto",
  "waitForURL",
  "addInitScript",
  "clearCookies",
  "waitForLoadState",
  "waitForResponse",
  "waitForRequest",
  "waitForNavigation",
  "waitForFunction",
  "click",
  "dblclick",
  "fill",
  "press",
  "pressSequentially",
  "check",
  "uncheck",
  "selectOption",
  "screenshot",
  "reload",
  "setContent",
  "close",
  "hover",
  "focus",
  "blur",
  "clear",
  "setInputFiles",
  "scrollIntoViewIfNeeded",
  "tap",
  "waitFor",
  "toBeAttached",
  "toBeChecked",
  "toBeDisabled",
  "toBeEditable",
  "toBeEmpty",
  "toBeEnabled",
  "toBeFocused",
  "toBeHidden",
  "toBeInViewport",
  "toBeVisible",
  "toContainText",
  "toHaveAttribute",
  "toHaveClass",
  "toHaveCount",
  "toHaveCSS",
  "toHaveId",
  "toHaveJSProperty",
  "toHaveRole",
  "toHaveText",
  "toHaveValue",
  "toHaveValues",
  "toHaveTitle",
  "toHaveURL",
  "toHaveScreenshot",
]);

const RAW_LOCATOR_METHODS = new Set(["locator", "$", "$$", "waitForSelector"]);
const AMBIGUOUS_SYNC_METHODS = new Set(["clear", "close", "delete"]);

const HARDCODED_EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const HARDCODED_PASSWORDS = new Set(["password123", "admin123", "secret123", "testpass"]);
const CONTEXT_SENSITIVE_CREDENTIALS = new Set(["secret", "admin", "password"]);

const INTERACTIVE_ROLES_REQUIRING_NAME = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "combobox",
  "tab",
  "menuitem",
  "checkbox",
  "radio",
  "switch",
  "option",
]);

const WEB_FIRST_REPLACEMENT_METHODS = new Set([
  "isVisible",
  "isHidden",
  "isEnabled",
  "isDisabled",
  "isChecked",
  "isEditable",
  "textContent",
  "innerText",
  "inputValue",
  "getAttribute",
  "count",
]);

function isExemptLocatorQuery(node: Node): boolean {
  let curr = node.getParent();
  while (curr) {
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const expr = curr.getExpression();
      const callName = expr.isKind(SyntaxKind.PropertyAccessExpression)
        ? expr.getName()
        : expr.isKind(SyntaxKind.Identifier)
          ? expr.getText()
          : "";
      if (callName.startsWith("getBy") || RAW_LOCATOR_METHODS.has(callName)) {
        return true;
      }
    }
    if (curr.isKind(SyntaxKind.PropertyAssignment)) {
      if (["name", "hasText", "hasNotText", "exact", "role"].includes(curr.getName())) {
        return true;
      }
    }
    if (Node.isStatement(curr)) break;
    curr = curr.getParent();
  }
  return false;
}

function isSensitiveCredentialContext(node: Node): boolean {
  let curr = node.getParent();
  while (curr) {
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const expr = curr.getExpression();
      const callName = expr.isKind(SyntaxKind.PropertyAccessExpression)
        ? expr.getName()
        : expr.isKind(SyntaxKind.Identifier)
          ? expr.getText()
          : "";
      if (["fill", "type", "pressSequentially", "selectOption"].includes(callName)) {
        // Only treat as sensitive if the target locator/variable looks credential-related
        const receiverText = expr.isKind(SyntaxKind.PropertyAccessExpression)
          ? expr.getExpression().getText()
          : "";
        if (/password|pwd|secret|token|auth|email|user/i.test(receiverText)) {
          return true;
        }
      }
    }
    if (curr.isKind(SyntaxKind.VariableDeclaration)) {
      if (/password|pwd|secret|credential|token|auth/i.test(curr.getName())) {
        return true;
      }
    }
    if (curr.isKind(SyntaxKind.PropertyAssignment)) {
      if (/password|pwd|secret|credential|token|auth/i.test(curr.getName())) {
        return true;
      }
    }
    if (curr.isKind(SyntaxKind.BinaryExpression)) {
      if (/password|pwd|secret|credential|token|auth/i.test(curr.getLeft().getText())) {
        return true;
      }
    }
    if (Node.isStatement(curr)) break;
    curr = curr.getParent();
  }
  return false;
}

function isPlaywrightObject(callerNode: Node | undefined): boolean {
  if (!callerNode) return false;
  try {
    const typeText = callerNode.getType().getText();
    if (/\b(?:Set<|Map<|WeakSet<|WeakMap<|Array<|EventEmitter|ReadableStream|WritableStream|Console)\b/.test(typeText)) {
      return false;
    }
    if (/\b(?:Page|Locator|FrameLocator|Frame|BrowserContext|Browser)\b/.test(typeText)) {
      return true;
    }
  } catch {
    // Fallback to heuristic
  }
  const text = callerNode.getText().toLowerCase();
  if (/^(?:set|map|arr|list|cache|stream|fs|console|process|db)$/.test(text)) {
    return false;
  }
  return (
    text.includes("page") ||
    text.includes("locator") ||
    text.includes("frame") ||
    text.includes("getby") ||
    text.includes("expect(")
  );
}

function isChainedCall(callNode: Node): boolean {
  const parent = callNode.getParent();
  return Boolean(parent && parent.isKind(SyntaxKind.PropertyAccessExpression));
}

function isAwaitedOrReturned(node: Node): boolean {
  let curr = node.getParent();
  while (curr) {
    if (
      curr.isKind(SyntaxKind.AwaitExpression) ||
      curr.isKind(SyntaxKind.ReturnStatement) ||
      curr.isKind(SyntaxKind.ArrowFunction)
    ) {
      return true;
    }
    if (curr.isKind(SyntaxKind.VariableDeclaration)) return true;
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const expr = curr.getExpression();
      if (expr.isKind(SyntaxKind.PropertyAccessExpression)) {
        const name = expr.getName();
        if (["all", "race", "allSettled", "then", "catch"].includes(name)) return true;
      }
    }
    if (Node.isStatement(curr)) break;
    curr = curr.getParent();
  }
  return false;
}

function isInsideTestCallback(node: Node): boolean {
  let curr = node.getParent();
  while (curr) {
    if (curr.isKind(SyntaxKind.CallExpression)) {
      const exprText = curr.getExpression().getText();
      if (exprText === "test" || exprText.startsWith("test.")) {
        return true;
      }
    }
    curr = curr.getParent();
  }
  return false;
}

export class StandaloneAstValidator {
  private project: Project;
  private violations: AstViolation[] = [];

  constructor() {
    this.project = new Project({
      useInMemoryFileSystem: false,
      compilerOptions: {
        module: ModuleKind.ESNext,
        moduleResolution: ModuleResolutionKind.Bundler,
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        noEmit: true,
      },
    });
  }

  private addViolation(
    ruleId: number,
    ruleName: string,
    sf: SourceFile,
    node: Node,
    message: string,
    hint: string
  ): void {
    const start = node.getStart();
    const pos = sf.getLineAndColumnAtPos(start);
    this.violations.push({
      ruleId,
      ruleName,
      file: sf.getFilePath(),
      line: pos.line,
      column: pos.column,
      message,
      hint,
    });
  }

  public validateFile(filePath: string): AstGateResult {
    const absPath = path.resolve(filePath);
    const sf = this.project.addSourceFileAtPath(absPath);
    sf.refreshFromFileSystemSync();
    return this.validateSourceFile(sf);
  }

  public validateSource(virtualPath: string, code: string): AstGateResult {
    const sf = this.project.createSourceFile(virtualPath, code, { overwrite: true });
    return this.validateSourceFile(sf);
  }

  public validateSourceFile(sf: SourceFile): AstGateResult {
    this.violations = [];

    this.checkSyntacticDiagnostics(sf);
    this.checkNoRawSelectors(sf);
    this.checkNoEphemeralIds(sf);
    this.checkNoUnawaitedAndAntiPatternWaits(sf);
    this.checkNoHardcodedCredentials(sf);
    this.checkNoAnyTypes(sf);
    this.checkNoNakedRoleLocators(sf);
    this.checkNoConditionalInTests(sf);
    this.checkPreferWebFirstAssertions(sf);
    this.checkHasBehavioralAssertion(sf);

    return {
      file: sf.getFilePath(),
      passed: this.violations.length === 0,
      violations: [...this.violations],
    };
  }

  private checkSyntacticDiagnostics(sf: SourceFile): void {
    const diags = this.project.getProgram().getSyntacticDiagnostics(sf);
    for (const d of diags) {
      if (d.getCategory() === DiagnosticCategory.Error) {
        const start = d.getStart() ?? 0;
        const pos = sf.getLineAndColumnAtPos(start);
        const msg = d.getMessageText();
        const text = typeof msg === "string" ? msg : msg.getMessageText();
        this.violations.push({
          ruleId: 1,
          ruleName: "TypeScript Syntax Diagnostics",
          file: sf.getFilePath(),
          line: pos.line,
          column: pos.column,
          message: text,
          hint: "Fix TypeScript syntax errors before running Playwright.",
        });
      }
    }
  }

  private checkNoRawSelectors(sf: SourceFile): void {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = call.getExpression();
      const methodName = expr.isKind(SyntaxKind.PropertyAccessExpression)
        ? expr.getName()
        : expr.isKind(SyntaxKind.Identifier)
          ? expr.getText()
          : "";
      if (!RAW_LOCATOR_METHODS.has(methodName)) continue;

      const args = call.getArguments();
      if (args.length === 0) continue;
      const firstArg = args[0];
      if (
        !firstArg.isKind(SyntaxKind.StringLiteral) &&
        !firstArg.isKind(SyntaxKind.NoSubstitutionTemplateLiteral)
      ) {
        continue;
      }
      const selectorText = firstArg.getLiteralValue();
      if (/^\[?data-testid=/i.test(selectorText)) continue;

      for (const pattern of FORBIDDEN_SELECTOR_PATTERNS) {
        if (pattern.regex.test(selectorText)) {
          this.addViolation(
            2,
            "No Raw CSS/XPath Selectors",
            sf,
            firstArg,
            `Forbidden ${pattern.name} selector "${selectorText}" in ${methodName}().`,
            "Use user-facing semantic locators: getByRole(), getByLabel(), getByPlaceholder(), getByText(), or getByTestId()."
          );
          break;
        }
      }
    }
  }

  private checkNoEphemeralIds(sf: SourceFile): void {
    for (const lit of sf.getDescendantsOfKind(SyntaxKind.StringLiteral)) {
      const val = lit.getLiteralValue();
      if (EPHEMERAL_ID_PATTERNS.some((p) => p.test(val))) {
        this.addViolation(
          3,
          "No Ephemeral Snapshot Refs",
          sf,
          lit,
          `Ephemeral accessibility ref "${val}" hardcoded in test.`,
          "Replace snapshot ref IDs (e_12, node_3) with durable semantic locators."
        );
      }
    }
  }

  private checkNoUnawaitedAndAntiPatternWaits(sf: SourceFile): void {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = call.getExpression();
      if (!expr.isKind(SyntaxKind.PropertyAccessExpression)) continue;
      const methodName = expr.getName();
      const caller = expr.getExpression();

      // Ban waitForTimeout
      if (methodName === "waitForTimeout") {
        this.addViolation(
          5,
          "No waitForTimeout",
          sf,
          call,
          "page.waitForTimeout() is banned (flaky arbitrary sleep).",
          "Use web-first assertions (await expect(locator).toBeVisible()) or waitForURL/waitForResponse."
        );
      }

      // Ban networkidle
      if (
        (methodName === "waitForLoadState" || methodName === "goto" || methodName === "reload") &&
        call.getArguments().some((a) => /['"]networkidle['"]/.test(a.getText()))
      ) {
        this.addViolation(
          6,
          "No networkidle Wait",
          sf,
          call,
          'The "networkidle" wait strategy is banned (hangs on SPAs with polling/WebSockets).',
          'Use "domcontentloaded" plus auto-waiting web-first assertions.'
        );
      }

      // Ban { force: true }
      if (["click", "dblclick", "check", "uncheck", "hover", "tap"].includes(methodName)) {
        const hasForce = call
          .getArguments()
          .some((a) => a.isKind(SyntaxKind.ObjectLiteralExpression) && /\bforce\s*:\s*true\b/.test(a.getText()));
        if (hasForce) {
          this.addViolation(
            7,
            "No force: true",
            sf,
            call,
            `{ force: true } on .${methodName}() is banned (masks obscured or disabled UI).`,
            "Wait for the element to become actionable or dismiss blocking overlays."
          );
        }
      }

      // Unawaited Playwright calls
      if (!ASYNC_PLAYWRIGHT_METHODS.has(methodName)) continue;
      if (isChainedCall(call)) continue;
      if (AMBIGUOUS_SYNC_METHODS.has(methodName) && !isPlaywrightObject(caller)) continue;
      if (methodName === "waitFor" && !isPlaywrightObject(caller)) continue;
      if (methodName === "expect") continue;

      // Skip locator.not.* intermediate property if not a matcher call
      if (!isAwaitedOrReturned(call)) {
        this.addViolation(
          4,
          "No Unawaited Playwright Promises",
          sf,
          call,
          `Missing await on Playwright async call .${methodName}().`,
          `Prefix with "await" so Playwright executes and tracks the action or assertion.`
        );
      }
    }
  }

  private checkNoHardcodedCredentials(sf: SourceFile): void {
    for (const lit of sf.getDescendantsOfKind(SyntaxKind.StringLiteral)) {
      const val = lit.getLiteralValue().trim();
      if (!val || isExemptLocatorQuery(lit)) continue;

      const lower = val.toLowerCase();
      if (HARDCODED_PASSWORDS.has(lower)) {
        this.addViolation(
          9,
          "No Hardcoded Credentials",
          sf,
          lit,
          `Hardcoded password literal "${val}" detected.`,
          "Read credentials from process.env (e.g. process.env.TEST_PASSWORD || '')."
        );
        continue;
      }

      if (isSensitiveCredentialContext(lit)) {
        if (HARDCODED_EMAIL_REGEX.test(val) || CONTEXT_SENSITIVE_CREDENTIALS.has(lower)) {
          this.addViolation(
            9,
            "No Hardcoded Credentials",
            sf,
            lit,
            `Hardcoded credential literal "${val}" in sensitive context.`,
            "Use process.env.* or test fixtures instead of inline credential literals."
          );
        }
      }
    }
  }

  private checkNoAnyTypes(sf: SourceFile): void {
    for (const node of sf.getDescendantsOfKind(SyntaxKind.AnyKeyword)) {
      this.addViolation(
        8,
        "Strict Typing (No any)",
        sf,
        node,
        'Explicit "any" type is forbidden.',
        "Use explicit Playwright types (Page, Locator, FrameLocator) or unknown."
      );
    }
  }

  private checkNoNakedRoleLocators(sf: SourceFile): void {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = call.getExpression();
      if (!expr.isKind(SyntaxKind.PropertyAccessExpression) || expr.getName() !== "getByRole") {
        continue;
      }
      const args = call.getArguments();
      if (args.length !== 1) continue; // Has options object
      const roleArg = args[0];
      if (!roleArg.isKind(SyntaxKind.StringLiteral)) continue;
      const role = roleArg.getLiteralValue();
      if (!INTERACTIVE_ROLES_REQUIRING_NAME.has(role)) continue;

      // Allow if scoped inside another locator chain (e.g. row.getByRole('button')) or disambiguated with .first()/.last()/.nth()
      const receiverText = expr.getExpression().getText();
      const parentChain = call.getParent()?.getText() ?? "";
      const hasDisambiguation =
        /\.(?:first|last|nth)\s*\(/.test(parentChain) ||
        /\.(?:getByRole|getByText|locator|filter)\s*\(/.test(receiverText);
      if (!hasDisambiguation) {
        this.addViolation(
          10,
          "No Naked Role Locators",
          sf,
          call,
          `Naked getByRole('${role}') without a { name } option or disambiguator risks strict-mode ambiguity.`,
          `Pass { name: '...' } or scope/disambiguate with .filter() / .first().`
        );
      }
    }
  }

  private checkNoConditionalInTests(sf: SourceFile): void {
    for (const ifStmt of sf.getDescendantsOfKind(SyntaxKind.IfStatement)) {
      if (!isInsideTestCallback(ifStmt)) continue;
      const hasExpect = ifStmt
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .some((c) => c.getExpression().getText() === "expect");
      if (hasExpect) {
        this.addViolation(
          11,
          "No Conditional Assertions",
          sf,
          ifStmt,
          "Conditional expect() inside if (...) can silently skip verification.",
          "Make test assertions unconditional and deterministic."
        );
      }
    }
  }

  private checkPreferWebFirstAssertions(sf: SourceFile): void {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() !== "expect") continue;
      const arg = call.getArguments()[0];
      if (!arg || !arg.isKind(SyntaxKind.AwaitExpression)) continue;
      const inner = arg.getExpression();
      if (!inner.isKind(SyntaxKind.CallExpression)) continue;
      const innerExpr = inner.getExpression();
      if (!innerExpr.isKind(SyntaxKind.PropertyAccessExpression)) continue;
      const methodName = innerExpr.getName();
      if (WEB_FIRST_REPLACEMENT_METHODS.has(methodName)) {
        this.addViolation(
          12,
          "Prefer Web-First Assertions",
          sf,
          call,
          `Non-retrying expect(await ...${methodName}()) is flaky.`,
          `Use web-first auto-retrying assertions like await expect(locator).toBeVisible() or toHaveText().`
        );
      }
    }
  }

  private checkHasBehavioralAssertion(sf: SourceFile): void {
    for (const call of sf.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const exprText = call.getExpression().getText();
      if (exprText !== "test" && exprText !== "test.only") continue;
      const args = call.getArguments();
      if (args.length < 2) continue;
      const fn = args[args.length - 1];
      const hasExpect = fn
        .getDescendantsOfKind(SyntaxKind.CallExpression)
        .some((c) => c.getExpression().getText() === "expect");
      if (!hasExpect) {
        this.addViolation(
          13,
          "Missing Behavioral Assertion",
          sf,
          call,
          "test(...) block contains zero expect() assertions.",
          "Add at least one awaited web-first expect() assertion verifying application state."
        );
      }
    }
  }
}
