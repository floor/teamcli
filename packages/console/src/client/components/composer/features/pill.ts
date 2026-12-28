import { createTextField } from "material/components/text-field";
import { createIconButton } from "material/components/icon-button";
import { createMenu } from "material/components/menu";
import { createIcon, el, iconMarkup } from "../dom";
import { COMPOSER_EVENTS, COMPOSER_ICONS } from "../constants";
import type { ComposerDetail, ComposerModelChoice } from "../types";
import { listen, type ComposerHost } from "./host";

/**
 * Slim composer pill built from material parts: a multiline text field that
 * grows up to maxRows, tonal icon buttons (+, mic), a filled send button, and a material
 * menu for the model's details. 56dp high with a constant 28dp corner, like the search bar.
 */
export const withPill = () => <T extends ComposerHost>(host: T): T & {
  pill: {
    setModel(label: string, details?: ComposerDetail[]): void;
    setModelChoices(choices: ComposerModelChoice[] | null): void;
    closeModelMenu(): void;
  };
} => {
  const bar = el("div", host.part("bar"));
  const pill = el("div", host.part("pill"));
  const attachments = el("div", host.part("attachments"));
  attachments.hidden = true;

  const add = createIconButton({ icon: iconMarkup(COMPOSER_ICONS.ADD), ariaLabel: "Add", variant: "tonal", size: "s" } as never);
  add.element.classList.add(host.part("add"));
  add.element.setAttribute("aria-haspopup", "dialog");
  add.element.setAttribute("aria-expanded", "false");

  const textField = createTextField({
    type: "multiline",
    variant: "outlined",
    rows: 1,
    maxRows: host.config.maxRows ?? 8,
    placeholder: host.config.placeholder ?? "",
    ariaLabel: host.config.fieldLabel || host.config.placeholder || "Message",
    controlLabelOnly: true,
    class: host.part("field"),
  } as never);
  const field = textField.input as HTMLTextAreaElement;

  const kindChip = el("span", host.part("kind"));
  kindChip.hidden = true;

  const model = el("button", host.part("model"));
  model.type = "button";
  const modelText = el("span", host.part("model-text"));
  model.append(modelText, createIcon(COMPOSER_ICONS.EXPAND));

  const mic = createIconButton({ icon: iconMarkup(COMPOSER_ICONS.MIC), ariaLabel: "Dictate", variant: "tonal", size: "s" } as never);
  mic.element.classList.add(host.part("mic"));
  const send = createIconButton({ icon: iconMarkup(COMPOSER_ICONS.SEND), ariaLabel: "Send", variant: "filled", size: "s" } as never);
  send.element.classList.add(host.part("send"));

  const row = el("div", host.part("row"));
  row.append(add.element, textField.element, kindChip, model, mic.element, send.element);
  pill.append(attachments, row);
  bar.append(pill);
  host.element.append(bar);

  // Model menu above the model button: read-only details, or selectable model choices
  // with efforts as a submenu; picking an option emits "model".
  const modelMenu = createMenu({
    opener: model,
    items: [],
    position: "top-end",
    ariaLabel: "Model",
    layer: "top",
  } as never);
  let choosing = false;
  modelMenu.on("select", event => {
    const data = (event as { itemData?: { model: string; effort: string | null } }).itemData;
    if (!choosing || !data) {
      event.preventDefault();
      return;
    }
    host.emit(COMPOSER_EVENTS.MODEL, { value: data.model, effort: data.effort });
  });

  Object.assign(host.parts, {
    bar,
    pill,
    attachments,
    add: add.element as HTMLButtonElement,
    field,
    kindChip,
    model,
    modelText,
    modelMenu: modelMenu.element,
    mic: mic.element as HTMLButtonElement,
    send: send.element as HTMLButtonElement,
  });

  listen(host, field, "input", () => {
    pill.classList.toggle(host.part("pill") + "--multiline", field.scrollHeight > field.clientHeight + 4 || field.value.includes("\n"));
    host.emit(COMPOSER_EVENTS.INPUT, { value: field.value });
  });

  let details: ComposerDetail[] = [];
  let choices: ComposerModelChoice[] | null = null;
  const renderMenu = () => {
    choosing = !!choices?.length;
    if (choices?.length) {
      modelMenu.setItems(choices.map((choice, index) => {
        const efforts = choice.efforts ?? [];
        return {
          id: "model-" + index,
          text: (choice.current ? "✓ " : "") + choice.label,
          supportingText: choice.description,
          disabled: !!choice.disabled,
          data: { model: choice.value, effort: null },
          ...(efforts.length && !choice.disabled ? {
            hasSubmenu: true,
            submenu: efforts.map((effort, e) => ({
              id: "model-" + index + "-effort-" + e,
              text: (effort.current ? "✓ " : "") + effort.label,
              data: { model: choice.value, effort: effort.value },
            })),
          } : {}),
        };
      }) as never);
    } else {
      modelMenu.setItems(details.map((detail, index) => ({
        id: "detail-" + index,
        text: detail.value,
        supportingText: detail.label,
      })));
    }
    model.disabled = !choosing && details.length === 0;
  };
  const setModel = (label: string, next: ComposerDetail[] = []) => {
    modelText.textContent = label;
    model.hidden = !label;
    model.setAttribute("aria-label", label ? "Model: " + label : "Model");
    details = next;
    renderMenu();
  };
  const setModelChoices = (next: ComposerModelChoice[] | null) => {
    choices = next;
    renderMenu();
  };

  host.cleanups.push(() => {
    modelMenu.destroy();
    textField.destroy?.();
    add.destroy?.();
    mic.destroy?.();
    send.destroy?.();
  });
  setModel(host.config.model ?? "", host.config.modelDetails ?? []);
  return { ...host, pill: { setModel, setModelChoices, closeModelMenu: () => { modelMenu.close(); } } };
};
