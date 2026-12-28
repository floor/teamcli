import { createComponentConfig, createElementConfig } from "material/core";
import { COMPOSER_DEFAULTS } from "./constants";
import type { ComposerConfig } from "./types";

export const defaultConfig: ComposerConfig = {
  placeholder: COMPOSER_DEFAULTS.PLACEHOLDER,
  searchPlaceholder: COMPOSER_DEFAULTS.SEARCH_PLACEHOLDER,
  model: "",
  modelDetails: [],
  branch: null,
  busy: false,
  changes: null,
  kinds: [],
  actions: [],
  attachments: { enabled: false },
  dictation: true,
  maxLength: COMPOSER_DEFAULTS.MAX_LENGTH,
  maxRows: COMPOSER_DEFAULTS.MAX_ROWS,
  disabled: false,
};

export type ResolvedComposerConfig = ComposerConfig & { componentName: string; prefix: string };

export const createBaseConfig = (config: ComposerConfig = {}): ResolvedComposerConfig =>
  createComponentConfig(defaultConfig as never, config as never, "composer") as unknown as ResolvedComposerConfig;

export const getElementConfig = (config: ResolvedComposerConfig) =>
  createElementConfig(config as never, { tag: "div", className: null });
