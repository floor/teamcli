import "material/themes/baseline-contrast";
import {
  applyScheme,
  content,
  createScheme,
  expressive,
  fidelity,
  fruitSalad,
  monochrome,
  neutral,
  rainbow,
  tonalSpot,
  vibrant,
  type DynamicScheme,
  type SchemeFactory,
  type SchemeMode,
} from "material/theme";

export const THEME_STORAGE_KEY = "team-console-theme";

export type ThemeMode = "system" | "light" | "dark";
export type ThemeStyle =
  | "baseline"
  | "vibrant"
  | "expressive"
  | "fidelity"
  | "content"
  | "neutral"
  | "monochrome"
  | "rainbow"
  | "fruit-salad";
export type ThemeContrast = "standard" | "medium" | "high";
export type ThemeDirection = "ltr" | "rtl";

export type ThemeColorOption = {
  id: string;
  more?: boolean;
  hex: string;
  label: string;
};

export type ThemeStyleOption = {
  id: ThemeStyle;
  label: string;
};

export type ThemeContrastOption = {
  id: ThemeContrast;
  label: string;
  level: number;
};

export type ThemeDirectionOption = {
  id: ThemeDirection;
  label: string;
};

export type ThemeState = {
  mode: ThemeMode;
  color: string;
  style: ThemeStyle;
  contrast: ThemeContrast;
  direction: ThemeDirection;
};

export type ThemeRootAttributes = {
  "data-theme": string;
  "data-theme-color": string;
  "data-theme-style": ThemeStyle;
  "data-theme-mode": SchemeMode;
  "data-theme-contrast": Exclude<ThemeContrast, "standard"> | null;
  dir: ThemeDirection;
  colorScheme: SchemeMode;
};

export const THEME_MODES: readonly ThemeMode[] = ["system", "light", "dark"] as const;

export const THEME_COLORS: readonly ThemeColorOption[] = [
  { id: "purple", hex: "#6750A4", label: "Purple" },
  { id: "blue", hex: "#0061A4", label: "Blue" },
  { id: "teal", hex: "#006A6A", label: "Teal" },
  { id: "green", hex: "#386A20", label: "Green" },
  { id: "orange", hex: "#9C4400", label: "Orange" },
  { id: "pink", hex: "#B42579", label: "Pink" },
  { id: "crimson", hex: "#AF2850", label: "Crimson", more: true },
  { id: "red", hex: "#AF2E27", label: "Red", more: true },
  { id: "amber", hex: "#875200", label: "Amber", more: true },
  { id: "gold", hex: "#755B00", label: "Gold", more: true },
  { id: "lime", hex: "#566500", label: "Lime", more: true },
  { id: "emerald", hex: "#006D42", label: "Emerald", more: true },
  { id: "turquoise", hex: "#006B59", label: "Turquoise", more: true },
  { id: "cyan", hex: "#00677C", label: "Cyan", more: true },
  { id: "sky", hex: "#00658C", label: "Sky", more: true },
  { id: "indigo", hex: "#1D50DD", label: "Indigo", more: true },
  { id: "violet", hex: "#8235C3", label: "Violet", more: true },
  { id: "magenta", hex: "#932EAD", label: "Magenta", more: true },
] as const;

export const THEME_STYLES: readonly ThemeStyleOption[] = [
  { id: "baseline", label: "Baseline" },
  { id: "neutral", label: "Neutral" },
  { id: "vibrant", label: "Vibrant" },
  { id: "expressive", label: "Expressive" },
  { id: "fidelity", label: "Fidelity" },
  { id: "content", label: "Content" },
  { id: "monochrome", label: "Monochrome" },
  { id: "rainbow", label: "Rainbow" },
  { id: "fruit-salad", label: "Fruit salad" },
] as const;

export const THEME_CONTRASTS: readonly ThemeContrastOption[] = [
  { id: "standard", label: "Standard", level: 0 },
  { id: "medium", label: "Medium", level: 0.5 },
  { id: "high", label: "High", level: 1 },
] as const;

export const THEME_DIRECTIONS: readonly ThemeDirectionOption[] = [
  { id: "ltr", label: "Left to right" },
  { id: "rtl", label: "Right to left" },
] as const;

export const DEFAULT_THEME_STATE: Readonly<ThemeState> = {
  mode: "system",
  color: THEME_COLORS[0]!.hex,
  style: "baseline",
  contrast: "standard",
  direction: "ltr",
};

const COLOR_MAP = new Map<string, string>(
  THEME_COLORS.map(option => [option.hex.toUpperCase(), option.hex]),
);

const STYLE_SET = new Set<string>(THEME_STYLES.map(option => option.id));
const MODE_SET = new Set<string>(THEME_MODES);
const CONTRAST_SET = new Set<string>(THEME_CONTRASTS.map(option => option.id));
const DIRECTION_SET = new Set<string>(THEME_DIRECTIONS.map(option => option.id));

const VARIANT_FACTORIES: Record<ThemeStyle, SchemeFactory> = {
  baseline: tonalSpot,
  vibrant,
  expressive,
  fidelity,
  content,
  neutral,
  monochrome,
  rainbow,
  "fruit-salad": fruitSalad,
};

const CONTRAST_LEVELS: Record<ThemeContrast, number> = {
  standard: 0,
  medium: 0.5,
  high: 1,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeThemeColor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return COLOR_MAP.get(value.trim().toUpperCase()) ?? null;
}

export function validateThemeState(raw: unknown): ThemeState {
  if (!isRecord(raw)) return { ...DEFAULT_THEME_STATE };

  const mode = typeof raw.mode === "string" && MODE_SET.has(raw.mode)
    ? (raw.mode as ThemeMode)
    : DEFAULT_THEME_STATE.mode;

  const color = normalizeThemeColor(raw.color) ?? DEFAULT_THEME_STATE.color;

  const requested = typeof raw.style === "string" && STYLE_SET.has(raw.style)
    ? (raw.style as ThemeStyle)
    : DEFAULT_THEME_STATE.style;

  // Expressive color schemes apply these two styles only for Purple.
  const style = color !== DEFAULT_THEME_STATE.color && (requested === "rainbow" || requested === "fruit-salad")
    ? "baseline" : requested;

  const contrast = typeof raw.contrast === "string" && CONTRAST_SET.has(raw.contrast)
    ? (raw.contrast as ThemeContrast)
    : DEFAULT_THEME_STATE.contrast;

  const direction = typeof raw.direction === "string" && DIRECTION_SET.has(raw.direction)
    ? (raw.direction as ThemeDirection)
    : DEFAULT_THEME_STATE.direction;

  return { mode, color, style, contrast, direction };
}

export function parseThemeState(raw: string | null | undefined): ThemeState {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ...DEFAULT_THEME_STATE };
  }
  try {
    return validateThemeState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THEME_STATE };
  }
}

export function serializeThemeState(state: ThemeState): string {
  return JSON.stringify(validateThemeState(state));
}

export function readStoredThemeState(
  storage?: Pick<Storage, "getItem"> | null,
): ThemeState {
  if (!storage) return { ...DEFAULT_THEME_STATE };
  try {
    return parseThemeState(storage.getItem(THEME_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_THEME_STATE };
  }
}

export function writeStoredThemeState(
  state: ThemeState,
  storage?: Pick<Storage, "setItem"> | null,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(THEME_STORAGE_KEY, serializeThemeState(state));
    return true;
  } catch {
    return false;
  }
}

export function resolveSchemeMode(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): SchemeMode {
  if (mode === "light" || mode === "dark") return mode;
  return systemPrefersDark ? "dark" : "light";
}

export function nextModeForToggle(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): SchemeMode {
  return resolveSchemeMode(mode, systemPrefersDark) === "dark" ? "light" : "dark";
}

export function modeToggleAriaLabel(
  mode: ThemeMode,
  systemPrefersDark: boolean,
): string {
  return nextModeForToggle(mode, systemPrefersDark) === "dark"
    ? "Switch site to dark mode"
    : "Switch site to light mode";
}

export function applyColorChoice(state: ThemeState, rawColor: string): ThemeState {
  const validated = validateThemeState(state);
  const color = normalizeThemeColor(rawColor);
  if (!color) return validated;
  return validateThemeState({
    ...validated,
    color,
    style: validated.style === "monochrome" ? "baseline" : validated.style,
  });
}

export function contrastLevelFor(contrast: ThemeContrast): number {
  return CONTRAST_LEVELS[contrast];
}

export function schemeFactoryFor(style: ThemeStyle): SchemeFactory {
  return VARIANT_FACTORIES[style];
}

export function rootAttributesForTheme(
  state: ThemeState,
  systemPrefersDark: boolean,
): ThemeRootAttributes {
  const validated = validateThemeState(state);
  const resolvedMode = resolveSchemeMode(validated.mode, systemPrefersDark);
  const color = THEME_COLORS.find(option => option.hex === validated.color)!.id;
  return {
    "data-theme": color === "purple" ? validated.style : `${color}-${validated.style}`,
    "data-theme-color": color,
    "data-theme-style": validated.style,
    "data-theme-mode": resolvedMode,
    "data-theme-contrast": validated.contrast === "standard" ? null : validated.contrast,
    dir: validated.direction,
    colorScheme: resolvedMode,
  };
}

export function applyRootAttributes(
  target: HTMLElement,
  attrs: ThemeRootAttributes,
): void {
  target.setAttribute("data-theme", attrs["data-theme"]);
  target.setAttribute("data-theme-style", attrs["data-theme-style"]);
  target.setAttribute("data-theme-color", attrs["data-theme-color"]);
  target.setAttribute("data-theme-mode", attrs["data-theme-mode"]);
  if (attrs["data-theme-contrast"] !== null) {
    target.setAttribute("data-theme-contrast", attrs["data-theme-contrast"]);
  } else {
    target.removeAttribute("data-theme-contrast");
  }
  if (attrs.dir === "rtl") target.setAttribute("dir", "rtl");
  else target.removeAttribute("dir");
  target.style.colorScheme = attrs.colorScheme;
  target.classList.toggle("dark-theme", attrs.colorScheme === "dark");
}

// Only clear properties written by this module when returning to the shipped palette.
const runtimeRoles = new WeakMap<HTMLElement, string[]>();

export function applyRuntimeTheme(
  state: ThemeState,
  options: {
    systemPrefersDark: boolean;
    target?: HTMLElement;
    createSchemeFn?: typeof createScheme;
    applySchemeFn?: typeof applyScheme;
  },
): { state: ThemeState; resolvedMode: SchemeMode; scheme: DynamicScheme } {
  const validated = validateThemeState(state);
  const resolvedMode = resolveSchemeMode(validated.mode, options.systemPrefersDark);
  const createFn = options.createSchemeFn ?? createScheme;
  const applyFn = options.applySchemeFn ?? applyScheme;

  const scheme = createFn(validated.color, {
    variant: schemeFactoryFor(validated.style),
    mode: resolvedMode,
    contrast: contrastLevelFor(validated.contrast),
  });

  if (options.target) {
    const target = options.target;
    const attrs = rootAttributesForTheme(validated, options.systemPrefersDark);
    // Material's hand-tuned Purple Baseline is already in styles/base. Generating
    // tonalSpot from the same seed gives a different primary and different surfaces.
    if (attrs["data-theme"] === "baseline") {
      for (const role of runtimeRoles.get(target) ?? []) target.style.removeProperty(role);
      runtimeRoles.delete(target);
    } else {
      // Stage the full palette so a generator failure cannot leave half a scheme.
      const staged = target.ownerDocument.createElement("div");
      applyFn(scheme, staged);
      const roles = Array.from(staged.style);
      for (const role of roles) target.style.setProperty(role, staged.style.getPropertyValue(role));
      runtimeRoles.set(target, roles);
    }
    applyRootAttributes(target, attrs);
  }

  return { state: validated, resolvedMode, scheme };
}
