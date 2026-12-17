import { test, expect } from "@playwright/test";
import { TodoPage } from "../pages/TodoPage.js";

test("broken test fails baseline before ablation", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Write docs");

  // Intentionally wrong expectation: fails baseline (must report BASELINE_FAILED, never KILLED)
  await expect(todoPage.remainingStatus).toHaveText("99 items left", { timeout: 1500 });
});
