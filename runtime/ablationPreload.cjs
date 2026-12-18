"use strict";

const Module = require("node:module");
const fs = require("node:fs");
const { AsyncLocalStorage } = require("node:async_hooks");

const mode = process.env.ABLATION_MODE; // "record" | "ablate"
const traceFile = process.env.ABLATION_TRACE_FILE;

if (mode === "record" || mode === "ablate") {
  const hookStorage = new AsyncLocalStorage();
  const MUTATING_METHODS = [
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
  ];

  const LOGIN_FILL_RE = /(?:user(?:name)?|email|login|pass(?:word|code)?|pin)/i;
  const LOGIN_CLICK_RE = /(?:login|log[\s_-]?in|sign[\s_-]?in|auth(?:enticate)?|submit)/i;

  let getTestInfo = null;
  let patchedPrototypes = false;
  const testState = new Map(); // title -> { sawCredFill: boolean, loginDone: boolean, suppressedCount: number }

  function recordTrace(entry) {
    if (!traceFile) return;
    try {
      fs.appendFileSync(traceFile, JSON.stringify(entry) + "\n", "utf-8");
    } catch {
      // Ignore trace write errors in worker shutdown
    }
  }

  function currentTestTitle() {
    if (!getTestInfo) return null;
    try {
      const info = getTestInfo();
      if (!info) return null;
      if (Array.isArray(info.titlePath) && info.titlePath.length > 0) {
        // titlePath[0] is usually the file name; join remaining segments
        const parts = info.titlePath.slice(1).filter(Boolean);
        return parts.length > 0 ? parts.join(" › ") : info.title || null;
      }
      return info.title || null;
    } catch {
      return null;
    }
  }

  function describeTarget(receiver, args) {
    try {
      if (receiver && typeof receiver._selector === "string") {
        return receiver._selector;
      }
      if (args && typeof args[0] === "string") {
        return args[0];
      }
    } catch {
      // ignore
    }
    return "";
  }

  function shouldSuppress(method, receiver, args, title) {
    if (mode !== "ablate") return false;
    if (hookStorage.getStore() === true) return false;
    if (!title) return false;

    let state = testState.get(title);
    if (!state) {
      state = { sawCredFill: false, loginDone: false, suppressedCount: 0 };
      testState.set(title, state);
    }

    const targetDesc = describeTarget(receiver, args);
    // Preserve leading login prefix if detected
    if (!state.loginDone) {
      if (
        (method === "fill" || method === "type" || method === "pressSequentially") &&
        LOGIN_FILL_RE.test(targetDesc)
      ) {
        state.sawCredFill = true;
        return false;
      }
      if (
        state.sawCredFill &&
        (method === "click" || method === "press") &&
        LOGIN_CLICK_RE.test(targetDesc)
      ) {
        state.loginDone = true;
        return false;
      }
      state.loginDone = true;
    }

    return true;
  }

  function patchProto(proto, kind) {
    if (!proto || proto.__ablationPatched) return;
    proto.__ablationPatched = true;

    for (const method of MUTATING_METHODS) {
      const orig = proto[method];
      if (typeof orig !== "function") continue;

      proto[method] = function (...args) {
        const inHook = hookStorage.getStore() === true;
        const title = currentTestTitle();
        const target = describeTarget(this, args);

        if (inHook || !title) {
          return orig.apply(this, args);
        }

        const suppressed = shouldSuppress(method, this, args, title);
        if (suppressed) {
          const st = testState.get(title);
          if (st) st.suppressedCount = (st.suppressedCount || 0) + 1;
        }
        recordTrace({
          title,
          kind,
          method,
          target,
          suppressed,
        });

        if (suppressed) {
          return Promise.resolve(undefined);
        }
        return orig.apply(this, args);
      };
    }

    if (kind === "Page" && mode === "ablate") {
      const WAIT_EVENT_METHODS = ["waitForResponse", "waitForRequest", "waitForNavigation", "waitForEvent"];
      for (const waitMethod of WAIT_EVENT_METHODS) {
        const origWait = proto[waitMethod];
        if (typeof origWait !== "function") continue;
        proto[waitMethod] = function (...args) {
          const inHook = hookStorage.getStore() === true;
          const title = currentTestTitle();
          if (inHook || !title) {
            return origWait.apply(this, args);
          }
          const origPromise = origWait.apply(this, args);
          return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              const st = testState.get(title);
              if (st && st.suppressedCount > 0) {
                settled = true;
                reject(new Error(`Ablation suppressed triggering action; ${waitMethod} did not occur within 1500ms`));
              }
            }, 1500);
            if (typeof timer.unref === "function") timer.unref();
            Promise.resolve(origPromise).then(
              (val) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(val);
              },
              (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(err);
              }
            );
          });
        };
      }
    }
  }

  function attachToPage(page) {
    if (!page || patchedPrototypes) return page;
    try {
      const pageProto = Object.getPrototypeOf(page);
      patchProto(pageProto, "Page");
      if (typeof page.locator === "function") {
        const probeLoc = page.locator("__ablation_probe__");
        if (probeLoc) {
          patchProto(Object.getPrototypeOf(probeLoc), "Locator");
        }
      }
      patchedPrototypes = true;
    } catch {
      // Fallback: ignore if prototype inspection fails
    }
    return page;
  }

  function wrapContext(ctx) {
    if (!ctx || ctx.__ablationCtxWrapped) return ctx;
    ctx.__ablationCtxWrapped = true;
    const origNewPage = ctx.newPage;
    if (typeof origNewPage === "function") {
      ctx.newPage = async function (...args) {
        const page = await origNewPage.apply(this, args);
        return attachToPage(page);
      };
    }
    return ctx;
  }

  function wrapBrowser(browser) {
    if (!browser || browser.__ablationBrowserWrapped) return browser;
    browser.__ablationBrowserWrapped = true;
    const origNewContext = browser.newContext;
    if (typeof origNewContext === "function") {
      browser.newContext = async function (...args) {
        const ctx = await origNewContext.apply(this, args);
        return wrapContext(ctx);
      };
    }
    const origNewPage = browser.newPage;
    if (typeof origNewPage === "function") {
      browser.newPage = async function (...args) {
        const page = await origNewPage.apply(this, args);
        return attachToPage(page);
      };
    }
    return browser;
  }

  function wrapBrowserType(bt) {
    if (!bt || bt.__ablationBtWrapped) return bt;
    bt.__ablationBtWrapped = true;
    const origLaunch = bt.launch;
    if (typeof origLaunch === "function") {
      bt.launch = async function (...args) {
        const browser = await origLaunch.apply(this, args);
        return wrapBrowser(browser);
      };
    }
    const origPersistent = bt.launchPersistentContext;
    if (typeof origPersistent === "function") {
      bt.launchPersistentContext = async function (...args) {
        const ctx = await origPersistent.apply(this, args);
        return wrapContext(ctx);
      };
    }
  }

  function wrapTestHooks(testObj) {
    if (!testObj || testObj.__ablationHooksWrapped) return;
    try {
      testObj.__ablationHooksWrapped = true;
    } catch {
      return;
    }
    for (const hookName of ["beforeEach", "beforeAll", "afterEach", "afterAll"]) {
      try {
        const origHook = testObj[hookName];
        if (typeof origHook !== "function") continue;
        testObj[hookName] = function (...args) {
          const fnIdx = args.findIndex((a) => typeof a === "function");
          if (fnIdx === -1) return origHook.apply(this, args);
          const fn = args[fnIdx];
          const wrappedFn = function (...hookArgs) {
            return hookStorage.run(true, () => fn.apply(this, hookArgs));
          };
          // Preserve Playwright fixture destructuring inspection on fn.toString()
          wrappedFn.toString = () => fn.toString();
          const nextArgs = [...args];
          nextArgs[fnIdx] = wrappedFn;
          return origHook.apply(this, nextArgs);
        };
      } catch {
        // Ignore read-only / getter-only ESM namespace exports
      }
    }
    try {
      const origExtend = testObj.extend;
      if (typeof origExtend === "function") {
        testObj.extend = function (...args) {
          const extended = origExtend.apply(this, args);
          wrapTestHooks(extended);
          return extended;
        };
      }
    } catch {
      // Ignore read-only / getter-only ESM namespace exports
    }
  }

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const exp = origLoad.apply(this, arguments);
    if (exp && typeof exp === "object") {
      try {
        if (exp.Page && exp.Page.prototype) {
          patchProto(exp.Page.prototype, "Page");
        }
        if (exp.Locator && exp.Locator.prototype) {
          patchProto(exp.Locator.prototype, "Locator");
        }
      } catch {
        // ignore getter-only exports
      }
      try {
        if (exp.inprocess && typeof exp.inprocess === "object" && exp.inprocess.playwright) {
          wrapBrowserType(exp.inprocess.playwright.chromium);
          wrapBrowserType(exp.inprocess.playwright.firefox);
          wrapBrowserType(exp.inprocess.playwright.webkit);
        }
      } catch {
        // ignore getter-only exports
      }
      try {
        if (exp.chromium && exp.firefox && exp.webkit) {
          wrapBrowserType(exp.chromium);
          wrapBrowserType(exp.firefox);
          wrapBrowserType(exp.webkit);
        }
        if (typeof exp.currentTestInfo === "function") {
          getTestInfo = exp.currentTestInfo;
        }
        if (typeof exp.info === "function") {
          getTestInfo = exp.info;
        } else if (exp.test && typeof exp.test.info === "function") {
          getTestInfo = exp.test.info;
        }
        if (typeof exp.beforeEach === "function" && typeof exp.extend === "function") {
          wrapTestHooks(exp);
        }
        if (exp.test && typeof exp.test.beforeEach === "function") {
          wrapTestHooks(exp.test);
        }
      } catch {
        // ignore getter-only ESM exports
      }
    }
    return exp;
  };
}
