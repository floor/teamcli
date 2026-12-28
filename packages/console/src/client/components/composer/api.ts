import { COMPOSER_DEFAULTS, COMPOSER_EVENTS } from "./constants";
import type { ComposerAction, ComposerChange, ComposerChip, ComposerComponent, ComposerContext, ComposerDetail, ComposerEvents, ComposerModelChoice, ComposerStatusTone } from "./types";
import { listen, type ComposerHost } from "./features/host";

/** Inserts text at the caret (a space between words), then grows the field. */
export const insertAtCaret = (host: ComposerHost, text: string) => {
  const field = host.parts.field;
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  const before = field.value.slice(0, start);
  const after = field.value.slice(end);
  const gap = before && !/\s$/.test(before) && !/^\s/.test(text) ? " " : "";
  field.value = before + gap + text + after;
  const caret = (before + gap + text).length;
  field.setSelectionRange(caret, caret);
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

type Built = ComposerHost & {
  chips: { setChanges(changes: ComposerChange | null): void; setChips(chips: ComposerChip[]): void; getChips(): ComposerChip[] };
  pill: { setModel(label: string, details?: ComposerDetail[]): void; setModelChoices(choices: ComposerModelChoice[] | null): void; closeModelMenu(): void };
  panel: { open(): void; close(): void; isOpen(): boolean; setKind(kind: string): void; getKind(): string | null; setActions(actions: ComposerAction[]): void };
  attachments: { add(files: readonly File[]): void; get(): File[]; clear(): void; pick(): void; setEnabled(enabled: boolean): void; isEnabled(): boolean };
  dictation: { stop(): void; isAvailable(): boolean };
  footer: { setBranch(branch: string | null): void; setBusy(busy: boolean): void; setStatus(text: string, tone?: ComposerStatusTone): void; setContext(context: ComposerContext | null): void };
  lifecycle: { destroy(): void };
};

/**
 * The public api. Enter sends (Shift+Enter is a new line; IME composition is left alone);
 * the send button sends; a send emits "submit" with the text, the kind, the files and the
 * chips. Text longer than maxLength is not sent: a "notice" says so.
 */
export const withAPI = () => (host: Built): ComposerComponent => {
  const { field, send } = host.parts;
  let sending = false;
  let disabled = !!host.config.disabled;
  const maxLength = host.config.maxLength ?? COMPOSER_DEFAULTS.MAX_LENGTH;

  const syncSend = () => {
    send.disabled = sending || disabled;
    field.disabled = disabled;
    host.parts.add.disabled = disabled;
  };

  const submit = () => {
    if (sending || disabled) return;
    const text = field.value;
    const files = host.attachments.get();
    if (!text.trim() && files.length === 0) {
      field.focus();
      return;
    }
    if (text.length > maxLength) {
      host.emit(COMPOSER_EVENTS.NOTICE, { message: "Too long to send: " + text.length + " of " + maxLength + " characters." });
      field.focus();
      return;
    }
    host.emit(COMPOSER_EVENTS.SUBMIT, { text, kind: host.panel.getKind(), files, chips: host.chips.getChips() });
  };

  listen(host, send, "click", submit);
  listen(host, field, "keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });
  syncSend();

  const api: ComposerComponent = {
    element: host.element,
    getValue: () => field.value,
    setValue(value) {
      field.value = value;
      // The material text field grows on input: let it measure the new value.
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return api;
    },
    insertText(text) {
      insertAtCaret(host, text);
      return api;
    },
    focus() {
      field.focus();
      return api;
    },
    clear() {
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
      host.attachments.clear();
      return api;
    },
    setModel(label, details) {
      host.pill.setModel(label, details);
      return api;
    },
    setModelChoices(choices) {
      host.pill.setModelChoices(choices);
      return api;
    },
    setContext(context) {
      host.footer.setContext(context);
      return api;
    },
    setBranch(branch) {
      host.footer.setBranch(branch);
      return api;
    },
    setBusy(busy) {
      host.footer.setBusy(busy);
      return api;
    },
    setStatus(text, tone) {
      host.footer.setStatus(text, tone);
      return api;
    },
    setChanges(changes) {
      host.chips.setChanges(changes);
      return api;
    },
    setKind(kind) {
      host.panel.setKind(kind);
      return api;
    },
    getKind: () => host.panel.getKind(),
    setActions(actions) {
      host.panel.setActions(actions);
      return api;
    },
    setChips(chips) {
      host.chips.setChips(chips);
      return api;
    },
    getChips: () => host.chips.getChips(),
    setAttachmentsEnabled(enabled) {
      host.attachments.setEnabled(enabled);
      return api;
    },
    addFiles(files) {
      host.attachments.add(files);
      return api;
    },
    pickFiles() {
      host.attachments.pick();
      return api;
    },
    getFiles: () => host.attachments.get(),
    clearFiles() {
      host.attachments.clear();
      return api;
    },
    setSending(value) {
      sending = value;
      syncSend();
      return api;
    },
    setDisabled(value) {
      disabled = value;
      syncSend();
      return api;
    },
    openPanel() {
      host.panel.open();
      return api;
    },
    closePanel() {
      host.panel.close();
      return api;
    },
    isPanelOpen: () => host.panel.isOpen(),
    getClass: name => host.getClass(name),
    on(event, handler) {
      host.on(event, handler as never);
      return api;
    },
    off(event, handler) {
      host.off(event, handler as never);
      return api;
    },
    destroy() {
      for (const cleanup of host.cleanups.splice(0)) cleanup();
      host.lifecycle.destroy();
      host.destroy();
    },
  };
  return api;
};

export type { ComposerEvents };
