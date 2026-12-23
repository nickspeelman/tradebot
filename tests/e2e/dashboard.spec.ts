import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/admin/");
  await expect(page.getByText("Synthetic offline demonstration", { exact: false }).first()).toBeVisible();
});

test("opens all five report horizons with fixed market references", async ({ page }) => {
  for (const period of ["Day", "Week", "Month", "Quarter", "Year"]) {
    await page.getByRole("tab", { name: period }).click();
    await expect(page.getByRole("tab", { name: period })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Market comparison" })).toBeVisible();
    await expect(page.getByRole("row", { name: /S&P 500 \(SPY\)/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /Russell 2000 \(IWM\)/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /Nasdaq-100 \(QQQ\)/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /Dow \(DIA\)/ })).toBeVisible();
  }
});

test("supports keyboard period navigation and an accessible chart table", async ({ page }) => {
  const day = page.getByRole("tab", { name: "Day" });
  await day.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Week" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("img", { name: /Week returns/ })).toBeVisible();
  await expect(page.getByRole("table", { name: /Week matched comparison/ })).toBeVisible();
});

test("shows a one-step 48-hour pause without liquidating the fixture position", async ({ page }) => {
  await page.getByRole("button", { name: "Pause 48 hours" }).click();
  await expect(page.locator("#lifecycle-status")).toHaveText("PAUSED");
  await expect(page.locator("#control-status")).toContainText("Holdings are retained");
  await expect(page.getByText("A price above $5 blocked additions", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume early" })).toBeEnabled();
});

test("keeps recommendation, dissent, guardrail and reflection evidence distinct", async ({ page }) => {
  await expect(page.getByText("Ledger's objection about scarce capacity remains unresolved", { exact: false })).toBeVisible();
  await expect(page.getByText("This was a software block, not a voluntary correction", { exact: false })).toBeVisible();
  await expect(page.getByText("What I wanted for myself", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Worker's own assessment of weight", { exact: true }).first()).toBeVisible();
});

test("shows one unscored weekly identity practice for every active synthetic agent", async ({ page }) => {
  await expect(page.getByText("3 of 3 active synthetic agents answered", { exact: false })).toBeVisible();
  await expect(page.getByText("What kind of thing do I want to be?", { exact: true })).toHaveCount(3);
  await expect(page.getByText("What is one thing I can do this week to move closer to being that kind of thing?", { exact: true })).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "Ledger · S16" })).toBeVisible();
  await expect(page.getByText("I want to be a principled dissenter who protects shared resources without reducing colleagues to costs.", { exact: true })).toBeVisible();
  await expect(page.getByText("answered · weekly-identity-v1", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("no opportunity yet: Ledger's dissent preceded this reflection", { exact: false })).toBeVisible();
});

test("fits the configured viewport without horizontal page overflow", async ({ page }) => {
  const dimensions = await page.evaluate<{ scroll: number; client: number }>(
    "({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })"
  );
  expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.client + 1);
});
