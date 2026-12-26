import { expect, test } from "@playwright/test";

import { mockLangGraphAPI } from "./utils/mock-api";

for (const mode of ["create", "edit"] as const) {
  test(`${mode} blocks a nonexistent local time and submits the corrected instant`, async ({
    page,
  }) => {
    const writes: Record<string, unknown>[] = [];
    page.on("request", (request) => {
      // Exact task create/update only: the form's debounced schedule
      // previews POST under /api/scheduled-tasks/preview-* and must not count.
      if (
        request.method() === (mode === "create" ? "POST" : "PATCH") &&
        /\/api\/scheduled-tasks(\/(?!preview)[^/]+)?\/?$/.test(
          new URL(request.url()).pathname,
        )
      ) {
        writes.push(request.postDataJSON() as Record<string, unknown>);
      }
    });
    mockLangGraphAPI(page, {
      threads: [],
      scheduledTasks:
        mode === "create"
          ? []
          : [
              {
                id: "dst-task",
                thread_id: null,
                title: "DST task",
                prompt: "Summarize",
                schedule_type: "once",
                schedule_spec: { run_at: "2027-03-14T06:30:00Z" },
                timezone: "America/New_York",
                status: "enabled",
                next_run_at: "2027-03-14T06:30:00Z",
                last_run_at: null,
                last_run_id: null,
                last_error: null,
                run_count: 0,
                created_at: "2026-09-01T00:00:00Z",
                updated_at: "2026-09-01T00:00:00Z",
              },
            ],
    });
    await page.goto("/workspace/scheduled-tasks");
    if (mode === "create") {
      await page.getByTestId("scheduled-task-new").click();
    } else {
      await page
        .getByTestId("scheduled-task-detail")
        .getByRole("button", { name: "Edit", exact: true })
        .click();
    }
    const form = page.getByTestId("scheduled-task-form");
    if (mode === "create") {
      await form.getByRole("button", { name: "One-time" }).click();
      await form.getByLabel("Title", { exact: true }).fill("DST task");
      await form.getByLabel("Instructions").fill("Summarize");
      await form.getByTestId("schedule-timezone").click();
      await page
        .getByRole("option", { name: "America/New_York", exact: true })
        .click();
    }
    const submit = form.getByRole("button", {
      name: mode === "create" ? "Create" : "Save changes",
      exact: true,
    });
    await form.getByLabel("Run at").fill("2027-03-14T02:30");
    await expect(form.getByRole("alert")).toContainText(
      "This local time does not exist",
    );
    await expect(submit).toBeDisabled();
    expect(writes).toHaveLength(0);
    await form.getByLabel("Run at").fill("");
    await expect(submit).toBeDisabled();
    await form.getByLabel("Run at").fill("2027-03-14T03:30");
    await expect(form.getByRole("alert")).toHaveCount(0);
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect.poll(() => writes.length).toBe(1);
    // The wall time is submitted as-is: the Gateway resolves it in the
    // task's timezone with the same tz database that evaluates cron, so the
    // local input and the equivalent cron cannot disagree.
    expect(writes[0]).toMatchObject({
      schedule_spec: { run_at: "2027-03-14T03:30:00" },
      timezone: "America/New_York",
    });
    expect(writes[0]).not.toHaveProperty("invalidRunAt");
  });
}
