import { expect, test, type Page } from "@playwright/test";

import { mockLangGraphAPI } from "./utils/mock-api";

/**
 * The form submits a one-time wall time as-is and the Gateway resolves it in
 * the task's timezone — the same authority and tz database that evaluate
 * cron. These specs pin that contract with preview responses the real
 * server produces (`POST /api/scheduled-tasks/preview-once`).
 */

async function openOnceForm(page: Page, timezone: string, runAt: string) {
  mockLangGraphAPI(page, { threads: [], scheduledTasks: [] });
  await page.goto("/workspace/scheduled-tasks");
  await page.getByTestId("scheduled-task-new").click();
  const form = page.getByTestId("scheduled-task-form");
  await form.getByRole("button", { name: "One-time" }).click();
  await form.getByLabel("Title", { exact: true }).fill("Once task");
  await form.getByLabel("Instructions").fill("Summarize");
  await page.getByTestId("schedule-timezone").click();
  await page.getByRole("option", { name: timezone, exact: true }).click();
  await form.getByLabel("Run at").fill(runAt);
  return form;
}

test("submits the wall time as-is and shows the server's instant", async ({
  page,
}) => {
  const writes: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.replace(/\/$/, "") ===
        "/api/scheduled-tasks"
    ) {
      writes.push(request.postDataJSON() as Record<string, unknown>);
    }
  });
  const form = await openOnceForm(page, "America/New_York", "2027-07-15T09:30");
  await page.route("**/api/scheduled-tasks/preview-once", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        run_at: "2027-07-15T13:30:00Z",
        local_time: "2027-07-15T09:30:00-04:00",
      }),
    }),
  );
  // The server's instant, visible before saving; it can differ from the
  // browser's own reading whenever the two tz databases disagree.
  await expect(
    page.getByTestId("schedule-preview-instant"),
  ).toContainText("2027-07-15 13:30 UTC");
  const submit = form.getByRole("button", { name: "Create", exact: true });
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    schedule_spec: { run_at: "2027-07-15T09:30:00" },
    timezone: "America/New_York",
  });
});

test("blocks a time the server rejects even when the browser accepts it", async ({
  page,
}) => {
  const form = await openOnceForm(page, "America/New_York", "2027-03-14T01:30");
  await page.route("**/api/scheduled-tasks/preview-once", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        detail: {
          code: "invalid_schedule",
          message: "Cannot preview one-time schedule: local time does not exist",
        },
      }),
    }),
  );
  await expect(form.getByRole("alert")).toContainText(
    "This local time does not exist",
  );
  await expect(
    form.getByRole("button", { name: "Create", exact: true }),
  ).toBeDisabled();
});

test("accepts a time the browser rejects when the server resolves it", async ({
  page,
}) => {
  const writes: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname.replace(/\/$/, "") ===
        "/api/scheduled-tasks"
    ) {
      writes.push(request.postDataJSON() as Record<string, unknown>);
    }
  });
  // 02:30 on the 2027 spring-forward day does not exist under the browser's
  // rules; the server's tz database says it does, and its verdict wins.
  const form = await openOnceForm(page, "America/New_York", "2027-03-14T02:30");
  await page.route("**/api/scheduled-tasks/preview-once", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        run_at: "2027-03-14T06:30:00Z",
        local_time: "2027-03-14T01:30:00-05:00",
      }),
    }),
  );
  await expect(form.getByRole("alert")).toHaveCount(0);
  const submit = form.getByRole("button", { name: "Create", exact: true });
  await expect(submit).toBeEnabled();
  await expect(
    page.getByTestId("schedule-preview-instant"),
  ).toContainText("2027-03-14 06:30 UTC");
  await submit.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({
    schedule_spec: { run_at: "2027-03-14T02:30:00" },
    timezone: "America/New_York",
  });
});

test("shows the server's next occurrence for a cron schedule", async ({
  page,
}) => {
  mockLangGraphAPI(page, { threads: [], scheduledTasks: [] });
  await page.route("**/api/scheduled-tasks/preview-cron", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        cron: "30 9 * * *",
        timezone: "America/New_York",
        start_at: "2027-07-15T00:00:00Z",
        occurrences: [
          {
            run_at: "2027-07-15T13:30:00Z",
            local_time: "2027-07-15T09:30:00-04:00",
          },
        ],
      }),
    }),
  );
  await page.goto("/workspace/scheduled-tasks");
  await page.getByTestId("scheduled-task-new").click();
  const form = page.getByTestId("scheduled-task-form");
  await form.getByLabel("Title", { exact: true }).fill("Daily task");
  await form.getByLabel("Instructions").fill("Summarize");
  await page.getByTestId("schedule-timezone").click();
  await page
    .getByRole("option", { name: "America/New_York", exact: true })
    .click();
  await expect(
    page.getByTestId("schedule-preview-instant"),
  ).toContainText("2027-07-15 13:30 UTC");
});
