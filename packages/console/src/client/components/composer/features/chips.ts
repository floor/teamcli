import { createIcon, el } from "../dom";
import { COMPOSER_EVENTS, COMPOSER_ICONS } from "../constants";
import type { ComposerChange, ComposerChip } from "../types";
import type { ComposerHost } from "./host";

/** The row above the composer: "Changes +N -M", then context chips (each with a remove ×). */
export const withChips = () => <T extends ComposerHost>(host: T): T & {
  chips: { setChanges(changes: ComposerChange | null): void; setChips(chips: ComposerChip[]): void; getChips(): ComposerChip[] };
} => {
  const row = el("div", host.part("chips"));
  const changes = el("span", host.part("changes"));
  const context = el("span", host.part("context"));
  row.append(changes, context);
  host.element.append(row);
  host.parts.chips = row;
  host.parts.changes = changes;
  host.parts.contextChips = context;

  let current: ComposerChip[] = [];
  const sync = () => {
    row.hidden = changes.hidden && current.length === 0;
  };
  const setChanges = (value: ComposerChange | null) => {
    changes.replaceChildren();
    const has = !!value && (value.insertions > 0 || value.deletions > 0 || (value.files ?? 0) > 0);
    if (has && value) {
      changes.append(
        el("span", host.part("changes-label"), "Changes"),
        el("span", host.part("plus"), "+" + value.insertions),
        el("span", host.part("minus"), "-" + value.deletions),
      );
      changes.title = value.files === undefined ? "" : value.files + (value.files === 1 ? " file changed" : " files changed");
    }
    changes.hidden = !has;
    sync();
  };
  const setChips = (chips: ComposerChip[]) => {
    current = [...chips];
    context.replaceChildren(...current.map(chip => {
      const item = el("span", host.part("chip"));
      item.append(el("span", host.part("chip-label"), chip.label));
      const remove = el("button", host.part("chip-remove"));
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove " + chip.label);
      remove.append(createIcon(COMPOSER_ICONS.CLOSE));
      remove.addEventListener("click", () => {
        current = current.filter(c => c.value !== chip.value);
        setChips(current);
        host.emit(COMPOSER_EVENTS.CHIP_REMOVE, { value: chip.value });
      });
      item.append(remove);
      return item;
    }));
    sync();
  };
  setChanges(host.config.changes ?? null);
  setChips([]);
  return { ...host, chips: { setChanges, setChips, getChips: () => [...current] } };
};
