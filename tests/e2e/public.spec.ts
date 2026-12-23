import { expect, test } from "@playwright/test";

test("ordinary public load makes no Worker summary request", async ({ page }) => {
  const summaryRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/summary.json") summaryRequests.push(request.url());
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Results are not published" })).toBeVisible();
  expect(summaryRequests).toEqual([]);
  await page.waitForTimeout(150);
  expect(summaryRequests).toEqual([]);
});

test("explicit public action performs one credential-free summary read", async ({ page }) => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/summary.json") requests.push({ url: request.url(), headers: request.headers() });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "View published results" }).click();
  await expect(page.getByText("The operator has not enabled public results", { exact: false })).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0]?.headers.authorization).toBeUndefined();
});

test("renders only the allowlisted completed-session aggregate after an explicit click", async ({ page }) => {
  await page.route("**/summary.json", async (route) => route.fulfill({
    contentType: "application/json",
    json: {
      schemaVersion: 1,
      enabled: true,
      asOf: "2027-01-06T21:02:00.000Z",
      simulation: true,
      status: "RUNNING",
      startingBalanceUsd: "100000.00",
      economicEquityUsd: "100019.98",
      grossEquityUsd: "100020.10",
      sessions: 2,
      aggregate: {
        economicEquityUsd: "100019.98",
        grossEquityUsd: "100020.10",
        cumulativeFeesUsd: "0.04",
        cumulativeOperationsUsd: "0.08",
        completedSessions: 2,
      },
      methodology: "reconciled-paper-account-session-snapshot-v1",
    },
  }));
  await page.goto("/");
  await page.getByRole("button", { name: "View published results" }).click();
  await expect(page.getByText("$100019.98", { exact: true })).toBeVisible();
  await expect(page.getByText("$100020.10", { exact: true })).toBeVisible();
  await expect(page.getByText("Reconciled completed-session snapshots", { exact: true })).toBeVisible();
});
