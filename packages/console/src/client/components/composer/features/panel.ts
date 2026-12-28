import { createIcon, el } from "../dom";
import { COMPOSER_EVENTS, COMPOSER_ICONS } from "../constants";
import type { ComposerAction, ComposerKind } from "../types";
import { listen, type ComposerHost } from "./host";

type Entry =
  | { type: "kind"; kind: ComposerKind }
  | { type: "action"; action: ComposerAction; parent: string | null }
  | { type: "divider" };

/**
 * The + panel: a rounded panel above the composer, its full width. A search field filters
 * the items; the first group is how the message is sent (kinds), then a divider and the
 * actions (some open a submenu with ›). Arrows move, Enter chooses, Esc closes (or goes
 * back from a submenu). "/" in an empty field opens it too.
 */
export const withPanel = () => <T extends ComposerHost>(host: T): T & {
  panel: {
    open(): void; close(): void; isOpen(): boolean;
    setKind(kind: string): void; getKind(): string | null;
    setActions(actions: ComposerAction[]): void;
  };
} => {
  const panel = el("div", host.part("panel"));
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Add to the message");
  panel.hidden = true;
  const search = el("input", host.part("search"));
  search.type = "search";
  search.placeholder = host.config.searchPlaceholder ?? "";
  search.setAttribute("aria-label", host.config.searchPlaceholder || "Search");
  const back = el("button", host.part("back"));
  back.type = "button";
  back.hidden = true;
  const list = el("div", host.part("list"));
  list.setAttribute("role", "listbox");
  panel.append(search, back, list);
  host.parts.bar.prepend(panel);
  host.parts.panel = panel;

  let kinds: ComposerKind[] = host.config.kinds ?? [];
  let actions: ComposerAction[] = host.config.actions ?? [];
  let kind: string | null = host.config.kind ?? kinds.find(k => !k.disabled)?.value ?? null;
  let submenu: { parent: ComposerAction; items: ComposerAction[] | null } | null = null;
  let active = 0;
  let rendered: { entry: Entry; node: HTMLElement }[] = [];

  const matches = (label: string, description = "") => {
    const query = search.value.trim().toLowerCase();
    return !query || label.toLowerCase().includes(query) || description.toLowerCase().includes(query);
  };

  // A long submenu (e.g. a worktree's files) shows the first matches; typing narrows it.
  const SUBMENU_LIMIT = 200;
  let hiddenCount = 0;
  const entries = (): Entry[] => {
    hiddenCount = 0;
    if (submenu) {
      const found = (submenu.items ?? []).filter(a => matches(a.label, a.description));
      hiddenCount = Math.max(0, found.length - SUBMENU_LIMIT);
      return found.slice(0, SUBMENU_LIMIT).map(action => ({ type: "action", action, parent: submenu!.parent.value }));
    }
    const first: Entry[] = kinds.filter(k => matches(k.label, k.description)).map(k => ({ type: "kind", kind: k }));
    const second: Entry[] = [];
    for (const action of actions) {
      if (matches(action.label, action.description)) second.push({ type: "action", action, parent: null });
      // While searching, static submenu items that match are listed too.
      if (search.value.trim() && Array.isArray(action.submenu)) {
        for (const child of action.submenu) {
          if (matches(child.label, child.description)) second.push({ type: "action", action: child, parent: action.value });
        }
      }
    }
    return first.length && second.length ? [...first, { type: "divider" }, ...second] : [...first, ...second];
  };

  const isEnabled = (entry: Entry) =>
    entry.type === "kind" ? !entry.kind.disabled : entry.type === "action" ? !entry.action.disabled : false;

  const renderKindChip = () => {
    const chosen = kinds.find(k => k.value === kind);
    const chip = host.parts.kindChip;
    chip.replaceChildren();
    if (chosen) {
      if (chosen.icon) chip.append(createIcon(chosen.icon, host.part("icon") + " " + host.part("icon") + "--" + (chosen.color ?? "primary")));
      chip.append(el("span", host.part("kind-label"), chosen.label));
      chip.title = chosen.description ?? chosen.label;
    }
    chip.hidden = !chosen;
  };

  const render = () => {
    const items = entries();
    rendered = [];
    list.replaceChildren(...items.map(entry => {
      if (entry.type === "divider") {
        const divider = el("div", host.part("divider"));
        divider.setAttribute("role", "separator");
        return divider;
      }
      const item = el("div", host.part("item"));
      item.setAttribute("role", "option");
      const label = entry.type === "kind" ? entry.kind.label : entry.action.label;
      const description = entry.type === "kind" ? entry.kind.description : entry.action.description;
      const icon = entry.type === "kind" ? entry.kind.icon : entry.action.icon;
      const color = entry.type === "kind" ? entry.kind.color : undefined;
      const note = entry.type === "kind" ? entry.kind.note : entry.action.note;
      const iconHolder = el("span", host.part("item-icon"));
      if (icon) iconHolder.append(createIcon(icon, host.part("icon") + (color ? " " + host.part("icon") + "--" + color : "")));
      item.append(iconHolder, el("span", host.part("item-label"), label));
      if (description) item.append(el("span", host.part("item-description"), description));
      if (note) item.append(el("span", host.part("item-note"), note));
      const selected = entry.type === "kind" ? entry.kind.value === kind : !!entry.action.checked;
      if (selected) item.append(createIcon(COMPOSER_ICONS.CHECK, host.part("item-check")));
      if (entry.type === "action" && entry.action.submenu && !search.value.trim()) {
        item.append(createIcon(COMPOSER_ICONS.CHEVRON_RIGHT, host.part("item-chevron")));
      }
      item.setAttribute("aria-selected", String(selected));
      if (!isEnabled(entry)) {
        item.setAttribute("aria-disabled", "true");
        item.classList.add(host.part("item") + "--disabled");
      }
      item.addEventListener("pointerenter", () => {
        const index = rendered.findIndex(r => r.node === item);
        if (index >= 0 && isEnabled(entry)) setActive(index);
      });
      item.addEventListener("click", () => choose(entry));
      rendered.push({ entry, node: item });
      return item;
    }));
    if (submenu && submenu.items === null) list.append(el("div", host.part("empty"), "Loading…"));
    else if (!rendered.length) list.append(el("div", host.part("empty"), "Nothing matches."));
    else if (hiddenCount > 0) list.append(el("div", host.part("empty"), hiddenCount + " more · type to narrow"));
    const firstEnabled = rendered.findIndex(r => isEnabled(r.entry));
    setActive(active < rendered.length && rendered[active] && isEnabled(rendered[active]!.entry) ? active : Math.max(0, firstEnabled));
  };

  const setActive = (index: number) => {
    active = index;
    rendered.forEach((r, i) => r.node.classList.toggle(host.part("item") + "--active", i === index));
    const node = rendered[index]?.node;
    if (node) {
      node.id ||= host.part("option") + "-" + Math.random().toString(36).slice(2, 8);
      search.setAttribute("aria-activedescendant", node.id);
      node.scrollIntoView?.({ block: "nearest" });
    }
  };

  const move = (step: number) => {
    if (!rendered.length) return;
    let index = active;
    for (let i = 0; i < rendered.length; i++) {
      index = (index + step + rendered.length) % rendered.length;
      if (isEnabled(rendered[index]!.entry)) break;
    }
    setActive(index);
  };

  const openSubmenu = (action: ComposerAction) => {
    submenu = { parent: action, items: Array.isArray(action.submenu) ? action.submenu : null };
    back.hidden = false;
    back.replaceChildren(createIcon(COMPOSER_ICONS.CHEVRON_LEFT), el("span", "", action.label));
    search.value = "";
    active = 0;
    render();
    if (typeof action.submenu === "function") {
      const opened = submenu;
      void action.submenu().then(items => {
        if (submenu !== opened) return;
        opened.items = items;
        render();
      }, () => {
        if (submenu !== opened) return;
        opened.items = [];
        render();
      });
    }
  };

  const closeSubmenu = () => {
    submenu = null;
    back.hidden = true;
    search.value = "";
    active = 0;
    render();
  };

  const choose = (entry: Entry) => {
    if (!isEnabled(entry)) return;
    if (entry.type === "kind") {
      kind = entry.kind.value;
      renderKindChip();
      host.emit(COMPOSER_EVENTS.KIND, { kind });
      close();
      return;
    }
    if (entry.type !== "action") return;
    if (entry.action.submenu && !search.value.trim()) {
      openSubmenu(entry.action);
      return;
    }
    host.emit(COMPOSER_EVENTS.ACTION, { value: entry.action.value, parent: entry.parent });
    // A submenu stays open so several items can be picked (e.g. recipients).
    if (entry.parent === null) close();
  };

  const open = () => {
    if (!panel.hidden) return;
    submenu = null;
    back.hidden = true;
    search.value = "";
    active = 0;
    panel.hidden = false;
    host.parts.add.setAttribute("aria-expanded", "true");
    render();
    search.focus();
  };
  const close = (focusField = true) => {
    if (panel.hidden) return;
    panel.hidden = true;
    host.parts.add.setAttribute("aria-expanded", "false");
    if (focusField) host.parts.field.focus();
  };

  listen(host, search, "input", () => {
    active = 0;
    render();
  });
  listen(host, back, "click", () => {
    closeSubmenu();
    search.focus();
  });
  listen(host, panel, "keydown", event => {
    if (event.key === "ArrowDown") { event.preventDefault(); move(1); }
    else if (event.key === "ArrowUp") { event.preventDefault(); move(-1); }
    else if (event.key === "Enter") {
      event.preventDefault();
      const entry = rendered[active]?.entry;
      if (entry) choose(entry);
    } else if (event.key === "ArrowRight") {
      const entry = rendered[active]?.entry;
      if (entry?.type === "action" && entry.action.submenu && !entry.action.disabled && !search.value) { event.preventDefault(); openSubmenu(entry.action); }
    } else if (event.key === "Escape" || (event.key === "ArrowLeft" && submenu && !search.value)) {
      event.preventDefault();
      if (submenu) closeSubmenu(); else close();
    }
  });
  listen(host, host.parts.add, "click", () => {
    if (panel.hidden) open(); else close();
  });
  listen(host, host.parts.field, "keydown", event => {
    if (event.key === "/" && !host.parts.field.value && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      open();
    }
  });
  listen(host, document, "pointerdown", event => {
    if (!panel.hidden && !panel.contains(event.target as Node) && !host.parts.add.contains(event.target as Node)) close(false);
  });

  renderKindChip();
  return {
    ...host,
    panel: {
      open,
      close: () => close(false),
      isOpen: () => !panel.hidden,
      setKind: (value: string) => {
        kind = value;
        renderKindChip();
        if (!panel.hidden) render();
      },
      getKind: () => kind,
      setActions: (next: ComposerAction[]) => {
        actions = next;
        if (submenu) {
          const parent = next.find(a => a.value === submenu!.parent.value);
          if (parent && Array.isArray(parent.submenu)) submenu = { parent, items: parent.submenu };
        }
        if (!panel.hidden) render();
      },
    },
  };
};
