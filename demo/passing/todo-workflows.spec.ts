import { test, expect } from "@playwright/test";
import { TodoPage } from "../pages/TodoPage.js";

test("add todo updates task list and remaining counter", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Ship ablation gate");

  await expect(todoPage.taskList).toContainText("Ship ablation gate");
  await expect(todoPage.remainingStatus).toHaveText("1 item left");
});

test("completing a todo decrements remaining counter and filters Completed", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Write AST rules");
  await todoPage.toggleTodo("Write AST rules");
  await todoPage.filterBy("Completed");

  await expect(todoPage.taskList).toContainText("Write AST rules");
  await expect(todoPage.remainingStatus).toHaveText("0 items left");
});

test("filtering Active hides completed todos while keeping active ones", async ({ page }) => {
  const todoPage = new TodoPage(page);
  await todoPage.goto();
  await todoPage.addTodo("Active task");
  await todoPage.addTodo("Done task");
  await todoPage.toggleTodo("Done task");
  await todoPage.filterBy("Active");

  await expect(todoPage.taskList).toContainText("Active task");
  await expect(todoPage.taskList).not.toContainText("Done task");
  await expect(todoPage.remainingStatus).toHaveText("1 item left");
});
