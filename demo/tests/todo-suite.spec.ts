import { test, expect } from "@playwright/test";
import { TodoPage } from "../pages/TodoPage.js";

test("valid POM test: adding a todo updates list and counter", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Ship ablation gate");

  await expect(todoPage.taskList).toContainText("Ship ablation gate");
  await expect(todoPage.remainingStatus).toHaveText("1 item left");
});

test("hollow AI test: asserts heading already visible before action", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Buy coffee");

  // Hollow assertion: heading was already visible on initial page load!
  await expect(todoPage.heading).toBeVisible();
});
