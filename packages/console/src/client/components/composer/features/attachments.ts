import { createIcon, el } from "../dom";
import { COMPOSER_DEFAULTS, COMPOSER_EVENTS, COMPOSER_ICONS } from "../constants";
import { listen, type ComposerHost } from "./host";

/**
 * Files on the message: chips above the text (an image as a thumbnail), each with a remove ×.
 * They come from addFiles(), a paste (a screenshot with Cmd+V) or a drop on the composer.
 * Off by default: then every file is refused with "attach-rejected" (reason "disabled").
 */
export const withAttachments = () => <T extends ComposerHost>(host: T): T & {
  attachments: { add(files: readonly File[]): void; get(): File[]; clear(): void; pick(): void; setEnabled(enabled: boolean): void; isEnabled(): boolean };
} => {
  const tray = host.parts.attachments;
  let enabled = !!host.config.attachments?.enabled;
  const maxBytes = host.config.attachments?.maxBytes ?? COMPOSER_DEFAULTS.ATTACH_MAX_BYTES;
  const maxFiles = host.config.attachments?.maxFiles ?? COMPOSER_DEFAULTS.ATTACH_MAX_FILES;
  const items: { file: File; url: string | null }[] = [];

  const render = () => {
    tray.replaceChildren(...items.map((item, index) => {
      const chip = el("span", host.part("attachment") + (item.url ? " " + host.part("attachment") + "--image" : ""));
      chip.title = item.file.name;
      if (item.url) {
        const img = el("img", host.part("thumbnail"));
        img.src = item.url;
        img.alt = item.file.name;
        chip.append(img);
      } else {
        chip.append(el("span", host.part("attachment-name"), item.file.name));
      }
      const remove = el("button", host.part("attachment-remove"));
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + item.file.name);
      remove.append(createIcon(COMPOSER_ICONS.CLOSE));
      remove.addEventListener("click", () => {
        const [gone] = items.splice(index, 1);
        if (gone?.url) URL.revokeObjectURL(gone.url);
        render();
        host.parts.field.focus();
      });
      chip.append(remove);
      return chip;
    }));
    tray.hidden = items.length === 0;
  };

  const add = (files: readonly File[]) => {
    for (const file of files) {
      if (!enabled) {
        host.emit(COMPOSER_EVENTS.ATTACH_REJECTED, { reason: "disabled", file });
        return;
      }
      if (items.length >= maxFiles) {
        host.emit(COMPOSER_EVENTS.ATTACH_REJECTED, { reason: "too-many", file });
        break;
      }
      if (file.size > maxBytes) {
        host.emit(COMPOSER_EVENTS.ATTACH_REJECTED, { reason: "too-large", file });
        continue;
      }
      items.push({ file, url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null });
    }
    render();
  };
  const clear = () => {
    for (const item of items) if (item.url) URL.revokeObjectURL(item.url);
    items.length = 0;
    render();
  };

  listen(host, host.parts.field, "paste", event => {
    const files = [...(event.clipboardData?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    add(files);
  });
  listen(host, host.element, "dragover", event => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      host.element.classList.add(host.mod("dragging"));
    }
  });
  listen(host, host.element, "dragleave", () => host.element.classList.remove(host.mod("dragging")));
  listen(host, host.element, "drop", event => {
    host.element.classList.remove(host.mod("dragging"));
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length) return;
    event.preventDefault();
    add(files);
  });
  host.cleanups.push(clear);

  // Attach (the + panel): the browser's own file picker, several files at once.
  const picker = el("input", host.part("picker")) as HTMLInputElement;
  picker.type = "file";
  picker.multiple = true;
  picker.hidden = true;
  host.element.append(picker);
  listen(host, picker, "change", () => {
    add([...(picker.files ?? [])]);
    picker.value = "";
    host.parts.field.focus();
  });
  const pick = () => {
    if (!enabled) {
      host.emit(COMPOSER_EVENTS.ATTACH_REJECTED, { reason: "disabled" });
      return;
    }
    picker.click();
  };

  render();
  return {
    ...host,
    attachments: {
      add,
      get: () => items.map(item => item.file),
      clear,
      pick,
      setEnabled: (value: boolean) => { enabled = value; },
      isEnabled: () => enabled,
    },
  };
};
