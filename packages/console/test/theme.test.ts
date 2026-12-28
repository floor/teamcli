import { Script } from "node:vm";
import { describe, expect, test } from "bun:test";
import {
  applyColorChoice,
  applyRuntimeTheme,
  contrastLevelFor,
  DEFAULT_THEME_STATE,
  modeToggleAriaLabel,
  nextModeForToggle,
  parseThemeState,
  readStoredThemeState,
  resolveSchemeMode,
  rootAttributesForTheme,
  schemeFactoryFor,
  serializeThemeState,
  THEME_COLORS,
  THEME_STORAGE_KEY,
  THEME_STYLES,
  validateThemeState,
  writeStoredThemeState,
  type ThemeState,
} from "../src/client/theme";
import { tonalSpot } from "material/theme";

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map);
    },
  };
}

describe("theme state validation and storage", () => {
  test("valid state round-trips through serialize/parse and localStorage", () => {
    const custom: ThemeState = {
      mode: "dark",
      color: "#006A6A",
      style: "expressive",
      contrast: "high",
      direction: "rtl",
    };

    const json = serializeThemeState(custom);
    expect(parseThemeState(json)).toEqual(custom);

    const storage = memoryStorage();
    expect(writeStoredThemeState(custom, storage)).toBe(true);
    expect(storage.dump()[THEME_STORAGE_KEY]).toBe(json);
    expect(readStoredThemeState(storage)).toEqual(custom);
  });

  test("missing, malformed, or invalid values fall back to defaults", () => {
    expect(parseThemeState(null)).toEqual(DEFAULT_THEME_STATE);
    expect(parseThemeState(undefined)).toEqual(DEFAULT_THEME_STATE);
    expect(parseThemeState("")).toEqual(DEFAULT_THEME_STATE);
    expect(parseThemeState("{broken json")).toEqual(DEFAULT_THEME_STATE);
    expect(parseThemeState("[]")).toEqual(DEFAULT_THEME_STATE);
    expect(parseThemeState('"dark"')).toEqual(DEFAULT_THEME_STATE);
    expect(readStoredThemeState(memoryStorage())).toEqual(DEFAULT_THEME_STATE);

    expect(
      validateThemeState({
        mode: "sepia",
        color: "#123456",
        style: "neon",
        contrast: "ultra",
        direction: "ttb",
      }),
    ).toEqual(DEFAULT_THEME_STATE);

    // Valid sibling fields are kept while invalid ones fall back, and valid hex normalizes case
    expect(
      validateThemeState({
        mode: "light",
        color: "#0061a4",
        style: "invalid-style",
        contrast: "medium",
        direction: "invalid",
      }),
    ).toEqual({
      mode: "light",
      color: "#0061A4",
      style: "baseline",
      contrast: "medium",
      direction: "ltr",
    });
  });

  test("the head script restores the same validated choices before the stylesheet", async () => {
    const html = await Bun.file(new URL("../src/client/index.html", import.meta.url)).text();
    const script = new Script(html.split('<link rel="stylesheet"')[0]!.match(/<script>([\s\S]*?)<\/script>/)![1]!);
    const restore = (raw: string) => {
      const attributes: Record<string, string | null> = {};
      const root = {
        style: { colorScheme: "" },
        classList: { toggle() {} },
        setAttribute(name: string, value: string) { attributes[name] = value; },
        removeAttribute(name: string) { attributes[name] = null; },
      };
      script.runInNewContext({
        document: { documentElement: root },
        window: { matchMedia: () => ({ matches: true }) },
        localStorage: memoryStorage({ [THEME_STORAGE_KEY]: raw }),
      });
      expect({ dir: "ltr", ...attributes, colorScheme: root.style.colorScheme })
        .toEqual(rootAttributesForTheme(parseThemeState(raw), true));
    };

    restore("{bad");
    restore('{"color":"__proto__","mode":"auto","direction":"vertical","style":"invalid"}');
    expect(THEME_COLORS.filter(option => !option.more)).toHaveLength(6);
    expect(THEME_COLORS.filter(option => option.more)).toHaveLength(12);
    for (const { hex } of THEME_COLORS) {
      restore(JSON.stringify({ color: hex.toLowerCase(), mode: "light", style: "rainbow", contrast: "high", direction: "rtl" }));
    }
    for (const { id } of THEME_STYLES) restore(JSON.stringify({ style: id }));
  });

  test("storage errors are caught without throwing", () => {
    const throwingStorage = {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("QuotaExceededError");
      },
    };
    expect(readStoredThemeState(throwingStorage)).toEqual(DEFAULT_THEME_STATE);
    expect(writeStoredThemeState(DEFAULT_THEME_STATE, throwingStorage)).toBe(false);
    expect(readStoredThemeState(null)).toEqual(DEFAULT_THEME_STATE);
    expect(writeStoredThemeState(DEFAULT_THEME_STATE, null)).toBe(false);
  });
});

describe("theme behaviour rules", () => {
  test("choosing a colour resets Monochrome style to Baseline and preserves other styles", () => {
    const mono: ThemeState = {
      ...DEFAULT_THEME_STATE,
      style: "monochrome",
      color: "#6750A4",
    };
    expect(applyColorChoice(mono, "#0061A4")).toEqual({
      ...mono,
      color: "#0061A4",
      style: "baseline",
    });

    const vibrantState: ThemeState = {
      ...DEFAULT_THEME_STATE,
      style: "vibrant",
      color: "#6750A4",
    };
    expect(applyColorChoice(vibrantState, "#386A20")).toEqual({
      ...vibrantState,
      color: "#386A20",
      style: "vibrant",
    });

    // Unlisted colour is ignored without mutating style
    expect(applyColorChoice(mono, "#000000")).toEqual(mono);
  });

  test("Rainbow and Fruit salad are only available for Purple", () => {
    for (const style of ["rainbow", "fruit-salad"] as const) {
      const current = { ...DEFAULT_THEME_STATE, style };
      expect(applyColorChoice(current, current.color).style).toBe(style);
      for (const { hex } of THEME_COLORS.slice(1)) {
        expect(applyColorChoice(current, hex).style).toBe("baseline");
        expect(validateThemeState({ ...current, color: hex }).style).toBe("baseline");
      }
    }
  });

  test("mode resolution and next-mode toggle label follow system when unset", () => {
    expect(resolveSchemeMode("system", false)).toBe("light");
    expect(resolveSchemeMode("system", true)).toBe("dark");
    expect(resolveSchemeMode("light", true)).toBe("light");
    expect(resolveSchemeMode("dark", false)).toBe("dark");

    expect(nextModeForToggle("system", false)).toBe("dark");
    expect(modeToggleAriaLabel("system", false)).toBe("Switch site to dark mode");

    expect(nextModeForToggle("system", true)).toBe("light");
    expect(modeToggleAriaLabel("system", true)).toBe("Switch site to light mode");

    expect(nextModeForToggle("light", true)).toBe("dark");
    expect(modeToggleAriaLabel("light", true)).toBe("Switch site to dark mode");

    expect(nextModeForToggle("dark", false)).toBe("light");
    expect(modeToggleAriaLabel("dark", false)).toBe("Switch site to light mode");
  });

  test("contrast maps standard, medium, and high to 0, 0.5, and 1", () => {
    expect(contrastLevelFor("standard")).toBe(0);
    expect(contrastLevelFor("medium")).toBe(0.5);
    expect(contrastLevelFor("high")).toBe(1);
  });

  test("root attributes omit data-theme-contrast for standard and include it for medium/high", () => {
    expect(rootAttributesForTheme(DEFAULT_THEME_STATE, false)).toEqual({
      "data-theme": "baseline",
      "data-theme-color": "purple",
      "data-theme-style": "baseline",
      "data-theme-mode": "light",
      "data-theme-contrast": null,
      dir: "ltr",
      colorScheme: "light",
    });

    expect(
      rootAttributesForTheme(
        {
          mode: "dark",
          color: THEME_COLORS[1]!.hex,
          style: "expressive",
          contrast: "high",
          direction: "rtl",
        },
        false,
      ),
    ).toEqual({
      "data-theme": "blue-expressive",
      "data-theme-color": "blue",
      "data-theme-style": "expressive",
      "data-theme-mode": "dark",
      "data-theme-contrast": "high",
      dir: "rtl",
      colorScheme: "dark",
    });
  });

  test("every style maps to a runtime scheme factory and creates a scheme", () => {
    expect(schemeFactoryFor("baseline")).toBe(tonalSpot);
    for (const style of THEME_STYLES) {
      const result = applyRuntimeTheme(
        { ...DEFAULT_THEME_STATE, style: style.id, contrast: "medium" },
        { systemPrefersDark: true },
      );
      expect(result.resolvedMode).toBe("dark");
      expect(result.scheme).toBeDefined();
    }
  });

  test("createScheme failure throws before mutating the target element", () => {
    let mutated = false;
    const fakeTarget = {
      setAttribute() {
        mutated = true;
      },
      removeAttribute() {
        mutated = true;
      },
      style: { colorScheme: "" },
      classList: {
        toggle() {
          mutated = true;
        },
      },
    } as unknown as HTMLElement;

    expect(() =>
      applyRuntimeTheme(DEFAULT_THEME_STATE, {
        systemPrefersDark: false,
        target: fakeTarget,
        createSchemeFn: () => {
          throw new Error("scheme failure");
        },
      }),
    ).toThrow("scheme failure");
    expect(mutated).toBe(false);
  });
});
