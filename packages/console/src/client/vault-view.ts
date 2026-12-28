// Read-only vault tree (vlist tree plugin) and note pane viewer.
// Read only. Names and paths are plain text (textContent); a note's rendered HTML is built safe
// (vault-markdown.ts) and cut to an allowlist in an inert document before it reaches the page.
import { createVList, selection, tree } from "vlist";
import "vlist/styles/tree";
import { createSvgIcon } from "./lists";
import {
  allowedAttribute,
  allowedTag,
  NOTE_ID_PREFIX,
  noteHeadingId,
  renderNoteHtml,
} from "./vault-markdown";
import {
  ancestorFolders,
  folderIndex,
  groupSearchHits,
  noteTitle,
  type Frontmatter,
  type VaultNode,
  type VaultSearchHit,
  type VaultSearchResult,
} from "./vault";

const PATH_FOLDER = "M10 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-8l-2-2z";
const PATH_NOTE = "M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm2 16H8v-2h8v2zm0-4H8v-2h8v2zm-3-5V3.5L18.5 9H13z";
const PATH_CHEVRON = "M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z";
export const PATH_BOOK = "M18 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zM6 4h5v8l-2.5-1.5L6 12V4z";

export const VAULT_ROW_HEIGHT = 36;

type TreeItem = VaultNode & { children?: TreeItem[] };

export type VaultTree = {
  setNodes(nodes: VaultNode[], expand?: readonly string[]): void;
  select(path: string | null): void;
  destroy(): void;
};

function treeRow(item: TreeItem): HTMLElement {
  const row = document.createElement("div");
  row.className = "vault-tree__row vault-tree__row--" + item.type;
  const chevron = document.createElement("span");
  chevron.className = "vault-tree__chevron";
  if (item.type === "folder") chevron.append(createSvgIcon(PATH_CHEVRON));
  const icon = document.createElement("span");
  icon.className = "vault-tree__icon";
  icon.append(createSvgIcon(item.type === "folder" ? PATH_FOLDER : PATH_NOTE));
  const name = document.createElement("span");
  name.className = "vault-tree__name";
  name.textContent = item.type === "file" ? item.name.replace(/\.md$/i, "") : item.name;
  row.title = item.id;
  row.append(chevron, icon, name);
  return row;
}

/** The open vault as a tree: folders expand on click, a note opens on select. */
export function createVaultTree(options: {
  container: HTMLElement;
  nodes: VaultNode[];
  selected: string | null;
  expand?: readonly string[];
  onOpen: (path: string) => void;
  /** A folder row also opens the folder's index note, when it has one. */
  onFolder?: (folder: string) => void;
}): VaultTree {
  let selected = options.selected;
  const initialExpand = new Set([...(options.expand ?? []), ...(selected ? ancestorFolders(selected) : [])]);
  const items: TreeItem[] = options.nodes;
  const list = createVList({
    container: options.container,
    ariaLabel: "Vault notes",
    items,
    item: { height: VAULT_ROW_HEIGHT, template: (item: TreeItem) => treeRow(item) },
  }, [
    tree<TreeItem>({
      children: "children",
      label: item => item.name,
      indent: 16,
      paddingStart: 8,
      expanded: [...initialExpand],
      expandOnClick: true,
    }),
    selection<TreeItem>({
      mode: "single",
      initial: selected ? [selected] : undefined,
      isDisabled: item => item.type === "folder",
    }),
  ]);

  let quiet = false;
  const off = list.on("selection:change", ({ items }) => {
    if (quiet) return;
    const chosen = items[0];
    if (chosen && chosen.type === "file" && chosen.id !== selected) {
      selected = chosen.id;
      options.onOpen(chosen.id);
    }
  });
  const offClick = list.on("item:click", ({ item }) => {
    if (item.type === "folder") options.onFolder?.(item.id);
  });

  const reveal = (path: string) => {
    for (const folder of ancestorFolders(path)) list.expand(folder);
    const index = list.getTreeLayout().flatNodes.findIndex(node => node.id === path);
    if (index >= 0) list.scrollToIndex(index, "center");
  };
  if (selected) requestAnimationFrame(() => { if (selected) reveal(selected); });

  return {
    setNodes(nodes, expand = []) {
      const keep = new Set([...list.getExpanded().map(String), ...expand]);
      quiet = true;
      list.setItems(nodes as TreeItem[]);
      for (const id of keep) list.expand(id);
      if (selected) list.select(selected);
      quiet = false;
    },
    select(path) {
      selected = path;
      quiet = true;
      list.clearSelection();
      if (path) {
        list.select(path);
        reveal(path);
      }
      quiet = false;
    },
    destroy() {
      off?.();
      offClick?.();
      list.destroy();
    },
  };
}

/** The nearest ancestor that scrolls (the console's pane around the note). */
export function scrollParent(el: HTMLElement): HTMLElement {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

// --- Vault search on the list pane's filter field ---

export type { VaultSearchHit } from "./vault";

export type VaultSearch = { clear(): void; destroy(): void };

/**
 * Typing filters the tree at once (`onFilter`) and, after 300ms, searches the
 * vault's text; the dropdown lists the notes (title, path, snippet). Arrow keys move, Enter
 * opens, Escape closes, a click outside closes.
 */
export function attachVaultSearch(options: {
  input: HTMLInputElement;
  host: HTMLElement;
  search: (query: string) => Promise<VaultSearchHit[]>;
  onSelect: (path: string) => void;
  onFilter: (query: string) => void;
}): VaultSearch {
  const { input, onSelect } = options;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const debounceDelay = 300;
  let results: VaultSearchResult[] = [];
  let selectedIndex = -1;

  const element = options.host;
  element.classList.add("docs-search");
  const dropdownEl = document.createElement("div");
  dropdownEl.className = "docs-search-dropdown";
  dropdownEl.id = "vault-search-results";
  dropdownEl.setAttribute("role", "listbox");
  dropdownEl.setAttribute("aria-label", "Notes that match");
  element.append(dropdownEl);
  input.setAttribute("aria-controls", dropdownEl.id);
  input.setAttribute("aria-autocomplete", "list");
  input.autocomplete = "off";
  input.spellcheck = false;

  const status = (text: string, className: string) => {
    const el = document.createElement("div");
    el.className = className;
    el.textContent = text;
    return el;
  };

  const openDropdown = () => {
    dropdownEl.classList.add("open");
    input.setAttribute("aria-expanded", "true");
  };
  const closeDropdown = () => {
    dropdownEl.classList.remove("open");
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
    selectedIndex = -1;
  };

  const selectResult = (result: VaultSearchResult) => {
    closeDropdown();
    onSelect(result.path);
  };

  const setSelection = (index: number) => {
    const items = dropdownEl.querySelectorAll<HTMLElement>(".docs-search-result");
    items[selectedIndex]?.classList.remove("selected");
    items[selectedIndex]?.setAttribute("aria-selected", "false");
    selectedIndex = index;
    const item = items[index];
    if (item) {
      item.classList.add("selected");
      item.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", item.id);
      item.scrollIntoView({ block: "nearest" });
    }
  };

  const moveSelection = (direction: number) => {
    if (!results.length) return;
    let next = selectedIndex + direction;
    if (next < 0) next = results.length - 1;
    if (next >= results.length) next = 0;
    setSelection(next);
  };

  const renderResults = () => {
    dropdownEl.replaceChildren();
    if (!results.length) {
      dropdownEl.append(status("No notes match", "docs-search-empty"));
      openDropdown();
      return;
    }
    results.forEach((result, index) => {
      const item = document.createElement("div");
      item.className = "docs-search-result";
      item.id = "vault-search-result-" + index;
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", "false");
      const title = document.createElement("div");
      title.className = "docs-search-result-title";
      title.textContent = result.title;
      const path = document.createElement("div");
      path.className = "docs-search-result-path";
      path.textContent = result.path;
      item.append(title, path);
      if (result.snippet) {
        const snippet = document.createElement("div");
        snippet.className = "docs-search-result-snippet";
        snippet.textContent = result.snippet;
        item.append(snippet);
      }
      item.addEventListener("mousedown", event => event.preventDefault());
      item.addEventListener("click", event => {
        event.stopPropagation();
        selectResult(result);
      });
      item.addEventListener("mouseenter", () => setSelection(index));
      dropdownEl.append(item);
    });
    openDropdown();
  };

  const search = async (query: string) => {
    if (query.length < 2) {
      results = [];
      closeDropdown();
      return;
    }
    dropdownEl.replaceChildren(status("Searching…", "docs-search-loading"));
    openDropdown();
    try {
      const hits = await options.search(query);
      // Verify the input hasn't changed while waiting
      if (input.value.trim() !== query) return;
      results = groupSearchHits(hits);
    } catch {
      if (input.value.trim() !== query) return;
      results = [];
    }
    selectedIndex = -1;
    renderResults();
  };

  const onInput = () => {
    const query = input.value.trim();
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = null;
    // Filter the tree at once (the console's own tree filter)
    options.onFilter(input.value);
    if (!query) {
      results = [];
      closeDropdown();
      return;
    }
    // Debounce the text search
    debounceTimer = setTimeout(() => { void search(query); }, debounceDelay);
  };

  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      if (!dropdownEl.classList.contains("open")) return;
      event.preventDefault();
      event.stopPropagation();
      closeDropdown();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!dropdownEl.classList.contains("open") && results.length) openDropdown();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (selectedIndex >= 0 && selectedIndex < results.length) selectResult(results[selectedIndex]!);
      else if (results.length === 1) selectResult(results[0]!);
    }
  };

  const onFocus = () => {
    if (results.length) openDropdown();
  };

  // Close dropdown on outside click
  const handleOutsideClick = (event: MouseEvent) => {
    if (!element.contains(event.target as Node)) closeDropdown();
  };

  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onKeydown);
  input.addEventListener("focus", onFocus);
  document.addEventListener("click", handleOutsideClick);

  return {
    clear() {
      input.value = "";
      results = [];
      closeDropdown();
      options.onFilter("");
    },
    destroy() {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = null;
      input.removeEventListener("input", onInput);
      input.removeEventListener("keydown", onKeydown);
      input.removeEventListener("focus", onFocus);
      document.removeEventListener("click", handleOutsideClick);
      dropdownEl.remove();
    },
  };
}

// --- Note pane viewer ---

/**
 * The rendered note in the page's document: parsed in an inert document (nothing in it runs or
 * loads), cut down to the allowlist, then imported node by node. Never innerHTML on the page.
 */
export function sanitizedFragment(html: string): DocumentFragment {
  const parsed = new DOMParser().parseFromString("<!doctype html><body>" + html + "</body>", "text/html");
  const clean = (parent: Element) => {
    for (const child of [...parent.children]) {
      const tag = child.tagName.toLowerCase();
      if (!allowedTag(tag)) {
        child.remove();
        continue;
      }
      for (const attr of [...child.attributes]) {
        if (!allowedAttribute(tag, attr.name, attr.value)) child.removeAttribute(attr.name);
      }
      if (tag === "input") child.setAttribute("disabled", "");
      clean(child);
    }
  };
  clean(parsed.body);
  const fragment = document.createDocumentFragment();
  for (const node of [...parsed.body.childNodes]) fragment.append(document.importNode(node, true));
  return fragment;
}

/** Formats a YYYY-MM-DD or full timestamp for display; falls back to raw value. */
function formatDate(value: string): string {
  const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + "T00:00:00" : value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

const STATUS_CONFIG: Record<string, { label: string; className: string }> = {
  draft: { label: "Draft", className: "docs-meta__badge--draft" },
  review: { label: "In Review", className: "docs-meta__badge--review" },
  published: { label: "Published", className: "docs-meta__badge--published" },
};

/** Builds frontmatter metadata elements: status badge, created, updated (file mtime if unset). */
function buildFrontmatter(fm: Frontmatter, modifiedAt: string): HTMLElement {
  const meta = document.createElement("div");
  meta.className = "docs-meta";
  if (fm.status) {
    const cfg = STATUS_CONFIG[fm.status.toLowerCase()] ?? { label: fm.status, className: "docs-meta__badge--draft" };
    const badge = document.createElement("span");
    badge.className = "docs-meta__badge " + cfg.className;
    badge.textContent = cfg.label;
    meta.append(badge);
  }
  const date = (text: string) => {
    const span = document.createElement("span");
    span.className = "docs-meta__date";
    span.textContent = text;
    meta.append(span);
  };
  if (fm.created) date("Created " + formatDate(fm.created));
  const updated = fm.updated ?? modifiedAt;
  if (updated && updated !== fm.created) date("Updated " + formatDate(updated));
  return meta;
}

export type VaultViewer = {
  element: HTMLElement;
  render(note: { vault: string; path: string; text: string; modifiedAt: string; paths: readonly string[] }): void;
  setFileList(files: { path: string; name: string }[]): void;
  scrollToHeading(heading: string): boolean;
  clear(): void;
  destroy(): void;
};

/**
 * Note viewer: breadcrumbs, rendered note, table of contents with scroll spy, and
 * prev / next navigation. Internal links and [[wiki links]] call `onNavigate`.
 * The console's pane scrolls, not the viewer, so the scroll spy watches the viewport (which the
 * pane clips) and the breadcrumbs stay on top.
 */
export function createVaultViewer(options: {
  onNavigate: (path: string, heading: string | null) => void;
}): VaultViewer {
  const onNavigate = options.onNavigate;
  let currentPath = "";
  let currentPaths: readonly string[] = [];
  let tocEntries: { id: string; element: HTMLElement; linkEl: HTMLElement }[] = [];
  let observer: IntersectionObserver | null = null;
  let fileList: { path: string; name: string }[] = [];

  // --- DOM elements ---
  const element = document.createElement("div");
  element.className = "docs-viewer";

  // Breadcrumbs bar
  const breadcrumbsEl = document.createElement("nav");
  breadcrumbsEl.className = "docs-breadcrumbs";
  breadcrumbsEl.setAttribute("aria-label", "Path");
  element.append(breadcrumbsEl);

  // Main wrapper: content + toc side by side
  const wrapperEl = document.createElement("div");
  wrapperEl.className = "docs-viewer-wrapper";
  element.append(wrapperEl);

  // Content area (the rendered note)
  const contentEl = document.createElement("article");
  contentEl.className = "docs-viewer-content md";
  wrapperEl.append(contentEl);

  // Table of contents sidebar
  const tocEl = document.createElement("nav");
  tocEl.className = "docs-toc";
  tocEl.setAttribute("aria-label", "On this page");
  wrapperEl.append(tocEl);

  // --- Private functions ---

  /** Highlight the active TOC entry by ID. */
  const highlightTocEntry = (activeId: string) => {
    for (const entry of tocEntries) entry.linkEl.classList.toggle("active", entry.id === activeId);
  };

  /** Manual TOC highlight from the scroll position, alongside the IntersectionObserver. */
  const updateTocHighlight = () => {
    if (!tocEntries.length) return;
    const top = breadcrumbsEl.getBoundingClientRect().bottom + 40;
    let active = tocEntries[0]!;
    for (const entry of tocEntries) {
      if (entry.element.getBoundingClientRect().top <= top) active = entry;
      else break;
    }
    highlightTocEntry(active.id);
  };

  /** Breadcrumbs from the vault and the note's path: vault › folder › note. */
  const updateBreadcrumbs = (vault: string, filePath: string) => {
    breadcrumbsEl.replaceChildren();
    if (!filePath) return;
    const segments = filePath.split("/").filter(Boolean);
    const crumbs = [{ label: vault, folder: "" }, ...segments.map((segment, index) => ({
      label: index === segments.length - 1 ? noteTitle(segment) : segment,
      folder: segments.slice(0, index + 1).join("/"),
    }))];
    crumbs.forEach((crumbData, index) => {
      if (index > 0) {
        const separator = document.createElement("span");
        separator.className = "docs-breadcrumbs-separator";
        separator.textContent = "›";
        separator.setAttribute("aria-hidden", "true");
        breadcrumbsEl.append(separator);
      }
      const isLast = index === crumbs.length - 1;
      // A folder crumb opens the folder's index note, when it has one (desk: folder/index.md)
      const target = isLast ? null : folderIndex(crumbData.folder, currentPaths);
      const crumb = document.createElement(target && target !== filePath ? "a" : "span");
      crumb.className = "docs-breadcrumbs-item";
      crumb.textContent = crumbData.label;
      if (isLast) {
        crumb.classList.add("docs-breadcrumbs-current");
        crumb.setAttribute("aria-current", "page");
      } else if (crumb instanceof HTMLAnchorElement && target) {
        crumb.classList.add("docs-breadcrumbs-link");
        crumb.href = "#";
        crumb.title = target;
        crumb.addEventListener("click", event => {
          event.preventDefault();
          onNavigate(target, null);
        });
      }
      breadcrumbsEl.append(crumb);
    });
  };

  /** Build the table of contents from h2/h3 headings in rendered content. */
  const buildToc = () => {
    tocEl.replaceChildren();
    tocEntries = [];
    const headings = [...contentEl.querySelectorAll<HTMLElement>("h2[id], h3[id]")];
    tocEl.classList.toggle("docs-toc-empty", headings.length === 0);
    if (!headings.length) return;

    const tocTitle = document.createElement("div");
    tocTitle.className = "docs-toc-title";
    tocTitle.textContent = "On this page";
    tocEl.append(tocTitle);

    const tocList = document.createElement("ul");
    tocList.className = "docs-toc-list";
    for (const heading of headings) {
      const id = heading.id;
      const li = document.createElement("li");
      li.className = "docs-toc-item docs-toc-" + heading.tagName.toLowerCase();
      const link = document.createElement("a");
      link.className = "docs-toc-link";
      link.href = "#";
      link.textContent = heading.textContent ?? "";
      link.addEventListener("click", event => {
        event.preventDefault();
        heading.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      li.append(link);
      tocList.append(li);
      tocEntries.push({ id, element: heading, linkEl: link });
    }
    tocEl.append(tocList);
  };

  /** Set up IntersectionObserver for TOC scroll-spy highlighting. */
  const setupScrollSpy = () => {
    observer?.disconnect();
    observer = null;
    if (!tocEntries.length || typeof IntersectionObserver === "undefined") return;
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) highlightTocEntry((entry.target as HTMLElement).id);
      }
    }, { root: null, rootMargin: "0px 0px -70% 0px", threshold: 0 });
    for (const entry of tocEntries) observer.observe(entry.element);
  };

  /** Build the bottom prev/next navigation from the flat file list. */
  const buildBottomNav = () => {
    if (!fileList.length || !currentPath) return;
    const index = fileList.findIndex(f => f.path === currentPath);
    if (index === -1) return;
    const prev = index > 0 ? fileList[index - 1]! : null;
    const next = index < fileList.length - 1 ? fileList[index + 1]! : null;
    if (!prev && !next) return;

    const nav = document.createElement("nav");
    nav.className = "docs-bottom-nav";
    nav.setAttribute("aria-label", "Previous and next notes");
    const navLink = (file: { path: string; name: string }, direction: string, extra: string) => {
      const link = document.createElement("a");
      link.className = "docs-bottom-nav-link " + extra;
      link.href = "#";
      link.title = file.path;
      const dir = document.createElement("span");
      dir.className = "docs-bottom-nav-direction";
      dir.textContent = direction;
      const title = document.createElement("span");
      title.className = "docs-bottom-nav-title";
      title.textContent = file.name;
      link.append(dir, title);
      link.addEventListener("click", event => {
        event.preventDefault();
        onNavigate(file.path, null);
      });
      return link;
    };
    // An empty spacer keeps next aligned right
    nav.append(prev ? navLink(prev, "← Previous", "docs-bottom-nav-prev") : document.createElement("div"));
    if (next) nav.append(navLink(next, "Next →", "docs-bottom-nav-next"));
    contentEl.append(nav);
  };

  const scrollToHeading = (heading: string): boolean => {
    const ids = [noteHeadingId(heading), NOTE_ID_PREFIX + heading];
    for (const id of ids) {
      const target = contentEl.querySelector<HTMLElement>("#" + CSS.escape(id));
      if (target) {
        target.scrollIntoView({ block: "start" });
        return true;
      }
    }
    return false;
  };

  // --- Public functions ---

  const render: VaultViewer["render"] = note => {
    currentPath = note.path;
    currentPaths = note.paths;
    const { html, frontmatter } = renderNoteHtml(note.text, { path: note.path, paths: note.paths });
    contentEl.replaceChildren(sanitizedFragment(html));

    // The meta line goes under the note's title (desk: after </h1>)
    const meta = buildFrontmatter(frontmatter, note.modifiedAt);
    const title = contentEl.querySelector("h1");
    if (title && title === contentEl.firstElementChild) title.after(meta);
    else contentEl.prepend(meta);

    updateBreadcrumbs(note.vault, note.path);
    buildBottomNav();
    buildToc();
    setupScrollSpy();
  };

  const clear = () => {
    contentEl.replaceChildren();
    breadcrumbsEl.replaceChildren();
    tocEl.replaceChildren();
    tocEntries = [];
    currentPath = "";
    observer?.disconnect();
    observer = null;
  };

  // --- Event listeners ---

  // Internal note links and [[wiki links]] open in the tree; #anchors scroll the note
  contentEl.addEventListener("click", event => {
    const link = (event.target as Element | null)?.closest?.("a.docs-internal-link, a.docs-anchor-link") as HTMLAnchorElement | null;
    if (!link) return;
    event.preventDefault();
    if (link.classList.contains("docs-anchor-link")) {
      if (link.dataset.heading) scrollToHeading(link.dataset.heading);
      return;
    }
    const docPath = link.dataset.docPath;
    if (docPath) onNavigate(docPath, link.dataset.heading ?? null);
  });

  // Handle TOC scroll highlighting on scroll (whichever pane scrolls: scroll events don't bubble)
  let scrollFrame = 0;
  const onScroll = (event: Event) => {
    if (scrollFrame || !(event.target instanceof Node) || !event.target.contains(element)) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      updateTocHighlight();
    });
  };
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });

  return {
    element,
    render,
    setFileList(files) { fileList = files || []; },
    scrollToHeading,
    clear,
    destroy() {
      clear();
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      document.removeEventListener("scroll", onScroll, { capture: true });
      element.remove();
    },
  };
}
