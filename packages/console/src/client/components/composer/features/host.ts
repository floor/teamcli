import type { ElementComponent } from "material/core/compose";
import type { ResolvedComposerConfig } from "../config";

/** The DOM parts each feature adds; the api reads them. */
export interface ComposerParts {
  chips: HTMLElement;
  changes: HTMLElement;
  contextChips: HTMLElement;
  bar: HTMLElement;
  pill: HTMLElement;
  attachments: HTMLElement;
  add: HTMLButtonElement;
  field: HTMLTextAreaElement;
  kindChip: HTMLElement;
  model: HTMLButtonElement;
  modelText: HTMLElement;
  modelMenu: HTMLElement;
  mic: HTMLButtonElement;
  send: HTMLButtonElement;
  panel: HTMLElement;
  footer: HTMLElement;
  branch: HTMLElement;
  spinner: HTMLElement;
}

export interface ComposerHost extends ElementComponent {
  config: ResolvedComposerConfig & Record<string, unknown>;
  parts: ComposerParts;
  emit(event: string, data?: unknown): unknown;
  on(event: string, handler: (...args: never[]) => void): unknown;
  off(event: string, handler: (...args: never[]) => void): unknown;
  /** Cleanups registered by features, run on destroy. */
  cleanups: (() => void)[];
  /** Element class: `mtrl-composer__<name>`. */
  part(name: string): string;
  /** Modifier class: `mtrl-composer--<name>`. */
  mod(name: string): string;
}

/** Starts the parts table and the class helpers (first feature after withElement). */
export const withParts = () => <T extends ElementComponent>(component: T): T & Pick<ComposerHost, "parts" | "cleanups" | "part" | "mod"> => {
  const root = component.getClass((component.config.componentName as string) || "composer");
  return {
    ...component,
    parts: {} as ComposerParts,
    cleanups: [],
    part: (name: string) => root + "__" + name,
    mod: (name: string) => root + "--" + name,
  };
};

/** Adds a DOM listener that is removed on destroy. */
export const listen = <K extends keyof HTMLElementEventMap>(
  host: Pick<ComposerHost, "cleanups">,
  target: HTMLElement | Document,
  type: K,
  handler: (event: HTMLElementEventMap[K]) => void,
) => {
  target.addEventListener(type, handler as EventListener);
  host.cleanups.push(() => target.removeEventListener(type, handler as EventListener));
};
