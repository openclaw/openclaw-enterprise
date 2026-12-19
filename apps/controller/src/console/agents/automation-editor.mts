import { button, element, field } from "../dom.mjs";

export type AutomationSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number }
  | { kind: "cron"; expr: string; tz?: string };

export interface AutomationFields {
  name: string;
  enabled: boolean;
  schedule: AutomationSchedule;
  prompt: string;
}

export function automationSchedule(value: unknown): AutomationSchedule | undefined {
  if (typeof value !== "object" || value === null) {
    return;
  }
  const schedule = value as Record<string, unknown>;
  if (
    schedule.kind === "at" &&
    typeof schedule.at === "string" &&
    Number.isFinite(Date.parse(schedule.at))
  ) {
    return { kind: "at", at: schedule.at };
  }
  if (
    schedule.kind === "every" &&
    typeof schedule.everyMs === "number" &&
    Number.isSafeInteger(schedule.everyMs) &&
    schedule.everyMs > 0
  ) {
    return { kind: "every", everyMs: schedule.everyMs };
  }
  if (schedule.kind === "cron" && typeof schedule.expr === "string") {
    return {
      kind: "cron",
      expr: schedule.expr,
      ...(typeof schedule.tz === "string" && schedule.tz ? { tz: schedule.tz } : {}),
    };
  }
}

export function describeSchedule(schedule: AutomationSchedule | undefined): string {
  if (!schedule) {
    return "Custom schedule";
  }
  if (schedule.kind === "at") {
    return new Date(schedule.at).toLocaleString();
  }
  if (schedule.kind === "cron") {
    return `${schedule.expr} (${schedule.tz ?? "Gateway time zone"})`;
  }
  for (const [label, duration] of [
    ["hour", 3_600_000],
    ["minute", 60_000],
    ["second", 1000],
  ] as const) {
    if (schedule.everyMs % duration === 0) {
      const quantity = schedule.everyMs / duration;
      return `Every ${quantity} ${label}${quantity === 1 ? "" : "s"}`;
    }
  }
  return `Every ${schedule.everyMs} ms`;
}

function sameSchedule(left: AutomationSchedule, right: AutomationSchedule): boolean {
  if (left.kind === "at" && right.kind === "at") {
    return Date.parse(left.at) === Date.parse(right.at);
  }
  if (left.kind === "every" && right.kind === "every") {
    return left.everyMs === right.everyMs;
  }
  return (
    left.kind === "cron" &&
    right.kind === "cron" &&
    left.expr === right.expr &&
    left.tz === right.tz
  );
}

export function automationChanges(
  previous: AutomationFields,
  next: AutomationFields,
): Partial<AutomationFields> {
  return {
    ...(previous.name === next.name ? {} : { name: next.name }),
    ...(previous.prompt === next.prompt ? {} : { prompt: next.prompt }),
    ...(previous.enabled === next.enabled ? {} : { enabled: next.enabled }),
    ...(sameSchedule(previous.schedule, next.schedule) ? {} : { schedule: next.schedule }),
  };
}

function localWallTime(date: Date) {
  return date.valueOf() - date.getTimezoneOffset() * 60_000;
}

function localDateTime(value: string) {
  return new Date(localWallTime(new Date(value))).toISOString().slice(0, -1);
}

function oneTimeInstant(value: string) {
  const instant = new Date(value);
  // A local parse moves times in a daylight-saving gap forward. Interpret the same fields
  // as UTC for the comparison so seconds and fractional-second formatting do not matter.
  if (localWallTime(instant) !== Date.parse(value + "Z")) {
    throw new Error("That date and time does not exist in your time zone. Choose another time.");
  }
  return instant.toISOString();
}

function intervalMilliseconds(value: string, unit: string): number | undefined {
  const parts = /^([0-9]*)(?:[.]([0-9]*))?(?:e([+-]?[0-9]+))?$/i.exec(value);
  if (!parts) {
    return;
  }
  const [, whole = "", fraction = "", exponent = "0"] = parts;
  const digits = (whole + fraction).replace(/^0+/, "");
  const shift = Number(exponent) - fraction.length;
  if (!digits || !Number.isSafeInteger(shift) || shift > 15) {
    return;
  }
  // Multiply the decimal coefficient before moving its point. Never round a fractional result
  // or build a huge power of ten from an exponent supplied in the number field.
  const scaled = (BigInt(digits) * BigInt(unit)).toString();
  const end = scaled.length + shift;
  if (end < 1 || end > 16 || (shift < 0 && /[1-9]/.test(scaled.slice(end)))) {
    return;
  }
  const result = Number(shift < 0 ? scaled.slice(0, end) : scaled.padEnd(end, "0"));
  return Number.isSafeInteger(result) && result > 0 ? result : undefined;
}

function option(value: string, label: string) {
  return element("option", { value }, label);
}

export function automationEditor(initial?: AutomationFields) {
  const form = element("form");
  const name = element("input", { type: "text", required: true, maxlength: 200, autofocus: true });
  const prompt = element("textarea", { required: true, maxlength: 16_384, rows: 4 });
  const kind = element(
    "select",
    {},
    option("every", "Repeating interval"),
    option("cron", "Cron expression"),
    option("at", "One time"),
  );
  const interval = element("input", { type: "number", min: 0, step: "any" });
  const units = element(
    "select",
    {},
    option("3600000", "Hours"),
    option("60000", "Minutes"),
    option("1000", "Seconds"),
    option("1", "Milliseconds"),
  );
  const expr = element("input", { type: "text", maxlength: 256, placeholder: "0 9 * * 1-5" });
  const tz = element("input", { type: "text", maxlength: 128, placeholder: "America/New_York" });
  const at = element("input", { type: "datetime-local", step: "0.001" });
  const enabled = element("input", { type: "checkbox" });
  const intervalFields = element(
    "div",
    {},
    field({ label: "Repeat every", control: interval }),
    field({ label: "Interval unit", control: units }),
  );
  const cronFields = element(
    "div",
    {},
    field({ label: "Cron expression", control: expr }),
    field({
      label: "Time zone (optional)",
      control: tz,
      help: "Leave blank to use the Gateway’s time zone.",
    }),
  );
  const atField = field({
    label: "Date and time",
    control: at,
    help: "Choose a future date and time in your browser’s time zone.",
  });
  name.value = initial?.name ?? "";
  const initialNameField = name.value;
  prompt.value = initial?.prompt ?? "";
  // The textarea exposes native CRLF and CR line endings as LF.
  const initialPromptField = prompt.value;
  enabled.checked = initial?.enabled ?? true;
  kind.value = initial?.schedule.kind ?? "every";
  interval.value = "60";
  units.value = "60000";
  if (initial?.schedule.kind === "every") {
    const duration =
      [3_600_000, 60_000, 1000, 1].find(
        (unit) => initial.schedule.kind === "every" && initial.schedule.everyMs % unit === 0,
      ) ?? 1;
    units.value = String(duration);
    interval.value = String(initial.schedule.everyMs / duration);
  }
  if (initial?.schedule.kind === "cron") {
    expr.value = initial.schedule.expr;
    tz.value = initial.schedule.tz ?? "";
  }
  const initialDate = initial?.schedule.kind === "at" ? localDateTime(initial.schedule.at) : null;
  at.value = initialDate ?? "";
  const initialDateField = at.value;
  function showSchedule() {
    const every = kind.value === "every";
    const cron = kind.value === "cron";
    const once = kind.value === "at";
    intervalFields.hidden = !every;
    interval.disabled = !every;
    units.disabled = !every;
    interval.required = every;
    cronFields.hidden = !cron;
    expr.disabled = !cron;
    tz.disabled = !cron;
    expr.required = cron;
    atField.hidden = !once;
    at.disabled = !once;
    at.required = once;
  }
  kind.addEventListener("change", showSchedule);
  showSchedule();
  form.append(
    field({ label: "Name", control: name }),
    field({
      label: "Prompt",
      control: prompt,
      ...(!initial && {
        help: "The Gateway does not send a run notification. Check Run history for status and any recorded summary.",
      }),
    }),
    field({ label: "Schedule", control: kind }),
    intervalFields,
    cronFields,
    atField,
    element("label", {}, enabled, "Enabled"),
  );
  const submit = button(initial ? "Save changes" : "Create automation", () => {}, {
    type: "submit",
    tone: "primary",
  });
  function values(): AutomationFields {
    let schedule: AutomationSchedule;
    if (kind.value === "at") {
      schedule =
        initial?.schedule.kind === "at" && at.value === initialDateField
          ? initial.schedule
          : { kind: "at", at: oneTimeInstant(at.value) };
    } else if (kind.value === "cron") {
      if (!expr.value.trim()) {
        throw new Error("Enter a cron expression.");
      }
      schedule = {
        kind: "cron",
        expr: expr.value.trim(),
        ...(tz.value.trim() ? { tz: tz.value.trim() } : {}),
      };
    } else {
      const everyMs = intervalMilliseconds(interval.value, units.value);
      if (everyMs === undefined) {
        throw new Error("Enter a positive interval in whole milliseconds.");
      }
      schedule = { kind: "every", everyMs };
    }
    if (!name.value.trim() || !prompt.value.trim()) {
      throw new Error("Enter a name and prompt.");
    }
    return {
      name: initial && name.value === initialNameField ? initial.name : name.value.trim(),
      enabled: enabled.checked,
      prompt: initial && prompt.value === initialPromptField ? initial.prompt : prompt.value,
      schedule,
    };
  }
  return { form, submit, values };
}
