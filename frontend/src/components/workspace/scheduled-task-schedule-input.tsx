"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GatewayApiError } from "@/core/api/errors";
import { useI18n } from "@/core/i18n/hooks";
import {
  previewCronSchedule,
  previewOnceSchedule,
  type CronPreview,
  type OncePreview,
} from "@/core/scheduled-tasks/api";
import {
  describeSchedule,
  clampIntervalAmount,
  intervalToSeconds,
  maxIntervalAmount,
  minIntervalAmount,
  onceStoredWallInput,
  pad2,
  parseCron,
  secondsToInterval,
  serializeCron,
  wallTimeRunAt,
  WEEKDAYS,
  validZonedLocalToUtcIso,
  type CronParts,
  type CronPreset,
  type IntervalUnit,
  type ScheduleLocale,
  type ScheduleSpec,
  type ScheduleType,
  type Weekday,
} from "@/core/scheduled-tasks/cron";
import {
  browserTimeZone,
  formatTaskDateTime,
} from "@/core/scheduled-tasks/format";

type InstantPreview = {
  run_at: string;
  local_time: string;
};

type PreviewState =
  | { phase: "idle" }
  | { phase: "pending"; input: string; data?: InstantPreview }
  | { phase: "ok"; input: string; data: InstantPreview }
  | { phase: "invalid"; input: string }
  | { phase: "unavailable"; input: string };

/** The state only counts while it still describes the current input. */
function previewFor(state: PreviewState, input: string): PreviewState | null {
  return "input" in state && state.input === input ? state : null;
}

/**
 * Resolve a local input the way the server does: the Gateway answers with
 * the instant (and its task-zone wall time) from the tz database that
 * admission and the scheduler use. Debounced; nothing is fetched for an
 * incomplete or disabled input, and a stale answer never shows.
 */
function useServerInstantPreview(
  body: { run_at?: string; cron?: string; timezone: string },
  kind: "once" | "cron",
  enabled: boolean,
): PreviewState {
  const [state, setState] = useState<PreviewState>({ phase: "idle" });
  const key = (kind === "once" ? body.run_at : body.cron)?.trim() ?? "";
  const input = `${kind}:${key}:${body.timezone}`;
  useEffect(() => {
    if (!enabled || !key) {
      setState({ phase: "idle" });
      return;
    }
    let cancelled = false;
    setState((prev) => {
      const usable = previewFor(prev, input);
      // Keep the previous instant visible while the next one loads.
      return usable?.phase === "ok"
        ? ({ phase: "pending", input, data: usable.data } as PreviewState)
        : { phase: "pending", input };
    });
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const data =
            kind === "once"
              ? await previewOnceSchedule({
                  run_at: body.run_at ?? "",
                  timezone: body.timezone,
                })
              : await previewCronSchedule({
                  cron: body.cron ?? "",
                  timezone: body.timezone,
                  count: 1,
                });
          const instant: InstantPreview | undefined =
            kind === "once"
              ? (data as OncePreview)
              : (data as CronPreview).occurrences?.[0];
          if (
            !cancelled &&
            instant &&
            typeof instant.run_at === "string" &&
            typeof instant.local_time === "string"
          ) {
            setState({ phase: "ok", input, data: instant });
          } else if (!cancelled) {
            setState({ phase: "unavailable", input });
          }
        } catch (err) {
          if (!cancelled) {
            setState({
              phase:
                err instanceof GatewayApiError && err.code === "invalid_schedule"
                  ? "invalid"
                  : "unavailable",
              input,
            });
          }
        }
      })();
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, input, kind, key, body.run_at, body.cron, body.timezone]);
  return state;
}

/** A value that only updates after it has stopped changing for `delayMs`. */
function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/** "2027-07-15T09:30:00+00:00" → "2027-07-15 09:30"; the server only answers in UTC. */
function utcLabel(iso: string): string {
  return iso.replace("T", " ").slice(0, 16);
}

export type ScheduleValue = {
  schedule_type: ScheduleType;
  schedule_spec: ScheduleSpec;
  timezone: string;
};

function parseInitialInterval(initial: ScheduleValue): {
  amount: number | null;
  unit: IntervalUnit;
} {
  const raw = initial.schedule_spec.every_seconds;
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return secondsToInterval(raw);
  }
  return {
    amount: initial.schedule_type === "interval" ? null : 60,
    unit: "minutes",
  };
}

const PRESETS: CronPreset[] = [
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "custom",
];

const FALLBACK_TIMEZONES = [
  "UTC",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
];

function timezoneOptions(): string[] {
  const supported = (
    Intl as unknown as {
      supportedValuesOf?: (key: string) => string[] | undefined;
    }
  ).supportedValuesOf?.("timeZone");
  if (Array.isArray(supported) && supported.length > 0) {
    return supported;
  }
  return FALLBACK_TIMEZONES;
}

const TIMEZONE_OPTIONS = timezoneOptions();

export function ScheduledTaskScheduleInput({
  initial,
  onChange,
  scheduleTypeLocked = false,
  minIntervalSeconds,
}: {
  initial: ScheduleValue;
  onChange: (value: ScheduleValue) => void;
  scheduleTypeLocked?: boolean;
  /** Server floor for intervals (`/api/features`); the default when unknown. */
  minIntervalSeconds?: number;
}) {
  const { t, locale } = useI18n();
  const schedLocale: ScheduleLocale = locale.startsWith("zh") ? "zh" : "en";
  const labels = t.scheduledTasks;

  const [scheduleType, setScheduleType] = useState<ScheduleType>(
    initial.schedule_type,
  );
  const initialCron =
    initial.schedule_spec.cron ??
    (initial.schedule_type === "cron" ? "" : "0 9 * * *");
  const [preset, setPreset] = useState<CronPreset>(
    () => parseCron(initialCron).preset,
  );
  const [parts, setParts] = useState<CronParts>(
    () => parseCron(initialCron).parts,
  );
  const [timezone, setTimezone] = useState<string>(
    () => initial.timezone || browserTimeZone(),
  );
  const [runAtLocal, setRunAtLocal] = useState<string>(
    initial.schedule_type === "once" && initial.schedule_spec.run_at
      ? onceStoredWallInput(initial.schedule_spec.run_at, timezone)
      : "",
  );

  // Minute-precision wall time cannot retain seconds or identify the later
  // occurrence of a repeated DST time. Keep the mounted task's original
  // instant while its schedule fields match, even if the parent echoes edits
  // back through initial. Task switches remount this component with a key.
  const [initialOnce] = useState(() =>
    initial.schedule_type === "once" && initial.schedule_spec.run_at
      ? {
          runAt: initial.schedule_spec.run_at,
          local: runAtLocal,
          timezone,
        }
      : null,
  );
  const initialInterval = parseInitialInterval(initial);
  const [intervalAmount, setIntervalAmount] = useState(initialInterval.amount);
  const [intervalAmountText, setIntervalAmountText] = useState(
    initialInterval.amount === null ? "" : String(initialInterval.amount),
  );
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(
    initialInterval.unit,
  );
  const [intervalEdited, setIntervalEdited] = useState(false);

  // A local wall input is resolved by the server in the task's timezone —
  // the same authority and tz database that evaluate the cron presets — so
  // "09:30" means one instant whether the task runs once or daily. The form
  // submits the wall time itself and shows the server's instant; the
  // browser's own conversion stays only as the immediate gate while the
  // server is unreachable, never as a second opinion about the instant.
  const completeRunAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(runAtLocal);
  const oncePreviewInput = useMemo(
    () => ({
      runAtLocal: scheduleType === "once" && completeRunAt ? runAtLocal : "",
      timezone,
    }),
    [scheduleType, completeRunAt, runAtLocal, timezone],
  );
  const debouncedOnce = useDebouncedValue(oncePreviewInput, 400);
  const oncePreview = useServerInstantPreview(
    {
      run_at: debouncedOnce.runAtLocal
        ? wallTimeRunAt(debouncedOnce.runAtLocal)
        : "",
      timezone: debouncedOnce.timezone,
    },
    "once",
    !!debouncedOnce.runAtLocal,
  );
  const oncePreviewState = previewFor(
    oncePreview,
    `once:${
      debouncedOnce.runAtLocal ? wallTimeRunAt(debouncedOnce.runAtLocal) : ""
    }:${debouncedOnce.timezone}`,
  );
  const oncePreviewData =
    oncePreviewState?.phase === "pending"
      ? (oncePreviewState.data ?? undefined)
      : oncePreviewState?.phase === "ok"
        ? oncePreviewState.data
        : undefined;
  const onceServerInvalid =
    oncePreviewState?.phase === "invalid";
  const browserOnceInvalid =
    completeRunAt && !validZonedLocalToUtcIso(runAtLocal, timezone);
  const invalidOnceTime =
    scheduleType === "once" &&
    !!runAtLocal &&
    (browserOnceInvalid || onceServerInvalid) &&
    !oncePreviewData;

  const cronExpr =
    preset === "custom" ? (parts.raw ?? "") : serializeCron(preset, parts);
  const cronPreviewInput = useMemo(
    () => ({
      cron: scheduleType === "cron" ? cronExpr.trim() : "",
      timezone,
    }),
    [scheduleType, cronExpr, timezone],
  );
  const debouncedCron = useDebouncedValue(cronPreviewInput, 400);
  const cronPreview = useServerInstantPreview(
    { cron: debouncedCron.cron, timezone: debouncedCron.timezone },
    "cron",
    !!debouncedCron.cron,
  );
  const cronPreviewState = previewFor(
    cronPreview,
    `cron:${debouncedCron.cron}:${debouncedCron.timezone}`,
  );
  const cronPreviewData =
    cronPreviewState && (cronPreviewState.phase === "ok" || cronPreviewState.phase === "pending")
      ? (cronPreviewState.data ?? undefined)
      : undefined;
  const serverInstant =
    scheduleType === "once"
      ? oncePreviewData
      : cronPreviewData;

  // The value the form submits for a wall-time edit: naive ISO the server
  // resolves in the task's zone, or nothing while the local time is invalid.
  const onceRunAt =
    scheduleType === "once" && runAtLocal && !invalidOnceTime
      ? wallTimeRunAt(runAtLocal)
      : null;

  // Hold the latest onChange in a ref so the effect below does not depend on
  // it. This avoids a re-render loop: if the parent passes an inline
  // onChange (new reference each render), depending on it directly would
  // re-fire the effect every render and call onChange again, looping.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Emit on every change including mount. On mount this syncs the parent with
  // the browser-detected timezone and the canonicalized cron, so the submitted
  // value always matches what the user sees in the preview.
  useEffect(() => {
    if (scheduleType === "once") {
      const unchanged =
        runAtLocal === initialOnce?.local && timezone === initialOnce.timezone;
      const runAt = unchanged ? initialOnce.runAt : onceRunAt;
      onChangeRef.current({
        schedule_type: "once",
        schedule_spec: runAt ? { run_at: runAt } : {},
        timezone,
      });
      return;
    }
    if (scheduleType === "interval") {
      if (intervalAmount === null) {
        onChangeRef.current({
          schedule_type: "interval",
          schedule_spec: {},
          timezone,
        });
        return;
      }
      // Existing API-approved intervals may be below the default UI floor.
      // Preserve their cadence on edit/duplicate until the amount or unit is
      // explicitly changed; the server owns the configurable minimum.
      const amount = intervalEdited
        ? clampIntervalAmount(intervalAmount, intervalUnit, minIntervalSeconds)
        : intervalAmount;
      onChangeRef.current({
        schedule_type: "interval",
        schedule_spec: {
          every_seconds: intervalToSeconds(amount, intervalUnit),
        },
        timezone,
      });
      return;
    }
    const cron =
      preset === "custom" ? (parts.raw ?? "") : serializeCron(preset, parts);
    onChangeRef.current({
      schedule_type: "cron",
      schedule_spec: cron ? { cron } : {},
      timezone,
    });
  }, [
    scheduleType,
    preset,
    parts,
    onceRunAt,
    runAtLocal,
    timezone,
    initialOnce,
    intervalAmount,
    intervalUnit,
    intervalEdited,
    minIntervalSeconds,
  ]);

  function updateParts(patch: Partial<CronParts>) {
    setParts((prev) => ({ ...prev, ...patch }));
  }

  function changePreset(next: CronPreset) {
    setParts((prev) => {
      const merged = { ...prev };
      if (next === "weekly" && (merged.weekdays ?? []).length === 0) {
        merged.weekdays = ["mon"];
      }
      if (next === "monthly" && merged.dayOfMonth == null) {
        merged.dayOfMonth = 1;
      }
      if (next === "custom" && preset !== "custom") {
        // Open the current schedule, not a daily fallback or an older draft.
        merged.raw = serializeCron(preset, prev);
      }
      return merged;
    });
    setPreset(next);
  }

  function toggleWeekday(w: Weekday) {
    setParts((prev) => {
      const set = new Set(prev.weekdays ?? []);
      if (set.has(w)) {
        if (set.size <= 1) {
          return prev;
        }
        set.delete(w);
      } else {
        set.add(w);
      }
      return { ...prev, weekdays: WEEKDAYS.filter((d) => set.has(d)) };
    });
  }

  const preview = describeSchedule(
    {
      scheduleType,
      preset,
      parts,
      runAtLocal,
      intervalAmount: intervalAmount ?? undefined,
      intervalUnit,
      timezone,
    },
    schedLocale,
  );

  return (
    <div className="flex flex-col gap-2" data-testid="schedule-input">
      {!scheduleTypeLocked && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant={scheduleType === "cron" ? "default" : "outline"}
            size="sm"
            aria-pressed={scheduleType === "cron"}
            onClick={() => setScheduleType("cron")}
          >
            {labels.scheduleType.cron}
          </Button>
          <Button
            variant={scheduleType === "once" ? "default" : "outline"}
            size="sm"
            aria-pressed={scheduleType === "once"}
            onClick={() => setScheduleType("once")}
          >
            {labels.scheduleType.once}
          </Button>
          <Button
            variant={scheduleType === "interval" ? "default" : "outline"}
            size="sm"
            aria-pressed={scheduleType === "interval"}
            onClick={() => setScheduleType("interval")}
          >
            {labels.scheduleType.interval}
          </Button>
        </div>
      )}

      {scheduleType === "cron" ? (
        <>
          <Select
            value={preset}
            onValueChange={(v) => changePreset(v as CronPreset)}
          >
            <SelectTrigger
              aria-label={labels.preset.label}
              className="w-full"
              data-testid="schedule-preset"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PRESETS.map((p) => (
                <SelectItem key={p} value={p}>
                  {labels.preset[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {preset === "hourly" && (
            <Input
              type="number"
              min={0}
              max={59}
              value={parts.minute ?? 0}
              onChange={(e) => updateParts({ minute: Number(e.target.value) })}
              aria-label={labels.fields.minute}
            />
          )}

          {(preset === "daily" ||
            preset === "weekly" ||
            preset === "monthly") && (
            <Input
              type="time"
              value={`${pad2(parts.hour ?? 9)}:${pad2(parts.minute ?? 0)}`}
              onChange={(e) => {
                const [h, m] = e.target.value.split(":").map(Number);
                updateParts({ hour: h, minute: m });
              }}
              aria-label={labels.fields.time}
            />
          )}

          {preset === "weekly" && (
            <div className="flex flex-wrap gap-1">
              <span className="text-muted-foreground w-full text-sm">
                {labels.fields.weekday}
              </span>
              {WEEKDAYS.map((w) => {
                const active = (parts.weekdays ?? []).includes(w);
                return (
                  <Button
                    key={w}
                    variant={active ? "default" : "outline"}
                    size="sm"
                    onClick={() => toggleWeekday(w)}
                    aria-pressed={active}
                  >
                    {labels.weekdays[w]}
                  </Button>
                );
              })}
            </div>
          )}

          {preset === "monthly" && (
            <Input
              type="number"
              min={1}
              max={31}
              value={parts.dayOfMonth ?? 1}
              onChange={(e) =>
                updateParts({ dayOfMonth: Number(e.target.value) })
              }
              aria-label={labels.fields.dayOfMonth}
            />
          )}

          {preset === "custom" && (
            <div className="flex flex-col gap-1">
              <Input
                value={parts.raw ?? ""}
                onChange={(e) => updateParts({ raw: e.target.value })}
                placeholder={labels.fields.cronPlaceholder}
                aria-label={labels.fields.cron}
              />
              <a
                href="https://crontab.guru/"
                target="_blank"
                rel="noreferrer"
                className="text-muted-foreground text-xs hover:underline"
              >
                {labels.cronHelp} ↗
              </a>
            </div>
          )}
        </>
      ) : scheduleType === "interval" ? (
        <div className="flex gap-2">
          <Input
            type="number"
            min={minIntervalAmount(intervalUnit, minIntervalSeconds)}
            max={maxIntervalAmount(intervalUnit)}
            value={intervalAmountText}
            onChange={(e) => {
              // Do not clamp on every keystroke: typing 90 would otherwise
              // become 9 -> 60, then 600. Emit/blur still apply the floor.
              const raw = e.target.value;
              setIntervalEdited(true);
              setIntervalAmountText(raw);
              const next = Number(raw);
              if (!Number.isInteger(next) || next <= 0) {
                return;
              }
              setIntervalAmount(next);
            }}
            onBlur={() => {
              if (
                !intervalEdited ||
                (intervalAmount === null && !intervalAmountText)
              )
                return;
              const next = clampIntervalAmount(
                Number(intervalAmountText),
                intervalUnit,
                minIntervalSeconds,
              );
              setIntervalAmount(next);
              setIntervalAmountText(String(next));
            }}
            aria-label={labels.fields.intervalAmount}
          />
          <Select
            value={intervalUnit}
            onValueChange={(value) => {
              const unit = value as IntervalUnit;
              setIntervalEdited(true);
              setIntervalUnit(unit);
              if (intervalAmount === null) return;
              const next = clampIntervalAmount(
                intervalAmount,
                unit,
                minIntervalSeconds,
              );
              setIntervalAmount(next);
              setIntervalAmountText(String(next));
            }}
          >
            <SelectTrigger
              aria-label={labels.fields.intervalUnit}
              className="w-36"
              data-testid="schedule-interval-unit"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="seconds">
                {labels.fields.intervalUnitSeconds}
              </SelectItem>
              <SelectItem value="minutes">
                {labels.fields.intervalUnitMinutes}
              </SelectItem>
              <SelectItem value="hours">
                {labels.fields.intervalUnitHours}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : (
        <Input
          type="datetime-local"
          value={runAtLocal}
          onChange={(e) => setRunAtLocal(e.target.value)}
          aria-label={labels.fields.runAt}
          aria-invalid={invalidOnceTime}
        />
      )}

      <Select value={timezone} onValueChange={setTimezone}>
        <SelectTrigger
          aria-label={labels.fields.timezone}
          className="w-full"
          data-testid="schedule-timezone"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TIMEZONE_OPTIONS.map((tzOption) => (
            <SelectItem key={tzOption} value={tzOption}>
              {tzOption}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {invalidOnceTime && (
        <p role="alert" className="text-destructive text-sm">
          {labels.fields.invalidRunAt}
        </p>
      )}
      <div
        className="text-muted-foreground text-sm"
        data-testid="schedule-preview"
      >
        {scheduleType === "interval" && intervalAmount === null
          ? labels.apiErrors.invalidSchedule
          : preview}
      </div>
      {serverInstant && (
        <div
          className="text-muted-foreground text-xs"
          data-testid="schedule-preview-instant"
        >
          {labels.fields.serverInstant
            .replace(
              "{utc}",
              utcLabel(serverInstant.run_at),
            )
            .replace(
              "{local}",
              formatTaskDateTime(serverInstant.local_time, {
                timeZone: timezone,
                locale,
              }),
            )
            .replace("{timezone}", timezone)}
        </div>
      )}
      {scheduleType === "interval" &&
        (intervalUnit === "seconds" ||
          minIntervalAmount(intervalUnit, minIntervalSeconds) > 1) && (
          <div
            className="text-muted-foreground text-xs"
            data-testid="schedule-interval-min-hint"
          >
            {labels.fields.intervalMinHint.replace(
              "{n}",
              String(minIntervalAmount("seconds", minIntervalSeconds)),
            )}
          </div>
        )}
    </div>
  );
}
