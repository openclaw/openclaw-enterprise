export const appearanceOptions = {
  system: "System",
  light: "Light",
  dark: "Dark",
} as const;

type Appearance = keyof typeof appearanceOptions;

const storageKey = "oce.console.appearance";
const root = document.documentElement;

function applyAppearance(value: unknown): Appearance {
  if (value === "light" || value === "dark") {
    root.dataset.appearance = value;
    return value;
  }
  delete root.dataset.appearance;
  return "system";
}

function loadAppearance() {
  try {
    return applyAppearance(localStorage.getItem(storageKey));
  } catch {
    return applyAppearance(null);
  }
}

// The shell loads this module before first paint. CSS handles the System choice.
let appearance = loadAppearance();

export function currentAppearance(): Appearance {
  return appearance;
}

export function saveAppearance(value: string): boolean {
  appearance = applyAppearance(value);
  try {
    if (appearance === "system") {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, appearance);
    }
    return true;
  } catch {
    return false;
  }
}
