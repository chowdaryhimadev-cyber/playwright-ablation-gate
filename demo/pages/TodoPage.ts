import type { Locator, Page } from "@playwright/test";

export class TodoPage {
  readonly page: Page;
  readonly heading: Locator;
  readonly taskInput: Locator;
  readonly addButton: Locator;
  readonly taskList: Locator;
  readonly remainingStatus: Locator;

  constructor(page: Page) {
    this.page = page;
    this.heading = page.getByRole("heading", { name: "Todo Workspace" });
    this.taskInput = page.getByLabel("New task");
    this.addButton = page.getByRole("button", { name: "Add Task" });
    this.taskList = page.getByRole("list", { name: "Task list" });
    this.remainingStatus = page.getByRole("status");
  }

  async goto(): Promise<void> {
    await this.page.goto("/");
  }

  async addTodo(title: string): Promise<void> {
    await this.taskInput.fill(title);
    await this.addButton.click();
  }

  async toggleTodo(title: string): Promise<void> {
    await this.page.getByRole("checkbox", { name: title }).check();
  }

  async filterBy(tab: "All" | "Active" | "Completed"): Promise<void> {
    await this.page.getByRole("button", { name: tab }).click();
  }
}
