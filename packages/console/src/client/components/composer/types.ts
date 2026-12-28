// Self-contained chat composer component (no console-specific imports).

/** How a message is sent: shown in the first group of the + panel, chosen kind as a chip. */
/** The footer status dot: the lasting state of what the composer talks to. */
export type ComposerStatusTone = "live" | "retrying" | "snapshot";

export interface ComposerKind {
  value: string;
  label: string;
  description?: string;
  /** An SVG path (24×24 viewBox) for the kind's small coloured icon. */
  icon?: string;
  /** A color role for the icon: "primary" | "secondary" | "tertiary" | "error" | "success" | "warning". */
  color?: string;
  /** Shown but not choosable (e.g. "coming"). */
  disabled?: boolean;
  /** Short muted note after a disabled item, e.g. "coming". */
  note?: string;
}

/** An item in the + panel's second group; `submenu` opens a list with a › chevron. */
export interface ComposerAction {
  value: string;
  label: string;
  description?: string;
  icon?: string;
  disabled?: boolean;
  note?: string;
  /** Items of a submenu, given now or loaded when it opens. */
  submenu?: ComposerAction[] | (() => Promise<ComposerAction[]>);
  /** In a submenu: shows a check (e.g. a chosen recipient). */
  checked?: boolean;
}

export interface ComposerChange {
  insertions: number;
  deletions: number;
  files?: number;
}

/** A read-only detail of the model menu (model, lab, effort, CLI). */
export interface ComposerDetail {
  label: string;
  value: string;
}

/** A model the menu offers; efforts open as a submenu. */
export interface ComposerModelChoice {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  current?: boolean;
  efforts?: { value: string; label: string; current?: boolean }[];
}

/** The context window in use, for the footer's ring. */
export interface ComposerContext {
  used: number;
  limit: number;
  /** When the seat reported it (ISO time). */
  at?: string | null;
}

/** A chip above the text (e.g. an extra recipient), with a remove ×. */
export interface ComposerChip {
  value: string;
  label: string;
}

export interface ComposerAttachmentConfig {
  /** Off: files dropped or pasted are refused with an "attach-rejected" event. */
  enabled?: boolean;
  /** @default 20 MB */
  maxBytes?: number;
  /** @default 10 */
  maxFiles?: number;
}

export interface ComposerConfig {
  /** @default "Send follow-up" */
  placeholder?: string;
  /** Accessible name of the text field. @default the placeholder */
  fieldLabel?: string;
  /** @default "Search…" */
  searchPlaceholder?: string;
  /** The model's readable name, e.g. "Claude Opus 5.5 High"; empty hides the model button. */
  model?: string;
  modelDetails?: ComposerDetail[];
  /** The branch under the composer (icon + name); empty hides it. */
  branch?: string | null;
  /** Shows the small spinner at the right under the composer. */
  busy?: boolean;
  /** The "Changes +N -M" chip above the composer; null hides it. */
  changes?: ComposerChange | null;
  kinds?: ComposerKind[];
  /** The chosen kind's value. */
  kind?: string;
  actions?: ComposerAction[];
  attachments?: ComposerAttachmentConfig;
  /** Browser dictation (Web Speech API) on the mic button. @default true */
  dictation?: boolean;
  /** Longest text that can be sent (checked on send; no counter is shown). @default 16000 */
  maxLength?: number;
  /** Lines the field grows to before it scrolls. @default 8 */
  maxRows?: number;
  disabled?: boolean;
  class?: string;
  /** @default "mtrl" */
  prefix?: string;
  /** @default "composer" */
  componentName?: string;
  parent?: HTMLElement | string | null;
}

export interface ComposerSubmitEvent {
  text: string;
  kind: string | null;
  files: File[];
  chips: ComposerChip[];
}

export interface ComposerEvents {
  submit: (event: ComposerSubmitEvent) => void;
  input: (event: { value: string }) => void;
  kind: (event: { kind: string }) => void;
  /** A panel action (or a submenu item, with its parent's value). */
  action: (event: { value: string; parent: string | null }) => void;
  "attach-rejected": (event: { reason: "disabled" | "too-large" | "too-many"; file?: File }) => void;
  /** Something the user should read (e.g. "Too long to send"). */
  notice: (event: { message: string }) => void;
  "chip-remove": (event: { value: string }) => void;
  /** A model (and effort) picked in the model menu. */
  model: (event: { value: string; effort: string | null }) => void;
}

export interface ComposerComponent {
  element: HTMLElement;
  getValue(): string;
  setValue(value: string): ComposerComponent;
  /** Inserts text at the caret. */
  insertText(text: string): ComposerComponent;
  focus(): ComposerComponent;
  clear(): ComposerComponent;
  setModel(label: string, details?: ComposerDetail[]): ComposerComponent;
  /** The model choices (selectable menu), or null for the read-only details. */
  setModelChoices(choices: ComposerModelChoice[] | null): ComposerComponent;
  /** The context ring in the footer; null hides it. */
  setContext(context: ComposerContext | null): ComposerComponent;
  setBranch(branch: string | null): ComposerComponent;
  setBusy(busy: boolean): ComposerComponent;
  /** A short status in the footer, by the spinner (e.g. "Live"), with a small dot for its tone. */
  setStatus(text: string, tone?: ComposerStatusTone): ComposerComponent;
  setChanges(changes: ComposerChange | null): ComposerComponent;
  setKind(kind: string): ComposerComponent;
  getKind(): string | null;
  setActions(actions: ComposerAction[]): ComposerComponent;
  setChips(chips: ComposerChip[]): ComposerComponent;
  getChips(): ComposerChip[];
  setAttachmentsEnabled(enabled: boolean): ComposerComponent;
  /** Adds files as if dropped (respects the limits). */
  addFiles(files: readonly File[]): ComposerComponent;
  /** Opens the browser's file picker (the + panel's Attach). */
  pickFiles(): ComposerComponent;
  getFiles(): File[];
  clearFiles(): ComposerComponent;
  /** While a send is out: the send button is disabled. */
  setSending(sending: boolean): ComposerComponent;
  setDisabled(disabled: boolean): ComposerComponent;
  openPanel(): ComposerComponent;
  closePanel(): ComposerComponent;
  isPanelOpen(): boolean;
  getClass(name: string): string;
  on<K extends keyof ComposerEvents>(event: K, handler: ComposerEvents[K]): ComposerComponent;
  off<K extends keyof ComposerEvents>(event: K, handler: ComposerEvents[K]): ComposerComponent;
  destroy(): void;
}
