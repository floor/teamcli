import "material/styles/base";
import "material/styles/space";
import "material/styles/scaffold";
import "material/elements/css/drawer";
import "material/elements/css/navigation-rail";
import "material/elements/css/button";
import "material/elements/css/icon-button";
import "material/elements/css/menu";
import "material/elements/css/tooltip";
import "material/styles/icon-button";
import "material/styles/search";
import "material/styles/dialog";
import "material/styles/list";
import "material/styles/menu";
import "material/styles/card";
import "material/styles/chips";
import "material/styles/button";
import "material/styles/text-field";
import "material/styles/divider";
import "material/styles/progress";
import "material/styles/badge";
import "vlist/styles";
import "./style.css";
import { createScaffold } from "material/components/scaffold";
import {
  defineButton,
  defineDrawer,
  defineIconButton,
  defineMenu,
  defineNavigationRail,
  defineTooltip,
} from "material/elements";
import { createIconButton } from "material/components/icon-button";
import { createSearch, type SearchSuggestion } from "material/components/search";
import { createDialog } from "material/components/dialog";
import {
  createList,
  type ListItem,
} from "material/components/list";
import {
  createCard,
  createCardContent,
  createCardHeader,
} from "material/components/card";
import {
  createAssistChip,
  createChips,
  createFilterChip,
  type ChipConfig,
} from "material/components/chips";
import { createButton, type ButtonComponent } from "material/components/button";
import { createTextField } from "material/components/text-field";
import { createDivider } from "material/components/divider";
import { createProgress } from "material/components/progress";
import { renderListRow } from "material/components/list";
import { createSnackbar, type SnackbarComponent } from "material/components/snackbar";
import "material/styles/snackbar";
import { modelChoicesFor, modelName, seatModelLabel } from "./models";
import { shortSince } from "./time";
import { liveSnackbarMessage } from "./livestatus";
import { autosize, createVList, snapshots } from "vlist";
import { formatRoute, parseRoute, scrollKey, teamOfSeatKey, type Route } from "./route";
import "./components/composer/styles.css";
import {
  createComposer,
  COMPOSER_ICONS,
  type ComposerAction,
  type ComposerKind,
  type ComposerStatusTone,
  type ComposerSubmitEvent,
} from "./components/composer";
import {
  createNonOverlapping,
  groupTeams,
  newestFirst,
  seatKey,
  seatLabel,
  parseContext,
  type ModelList,
  type LogSnapshot,
  type LogSnapshotEntry,
  type Seat,
  type StatusSnapshot,
  type StatusWarning,
  type Team1Event,
} from "../server/team1";
import {
  REMOTE_ALARMS_NOTE,
  type AttentionItem,
  type AttentionSnapshot,
} from "../server/attention";
import {
  INBOX_WINDOW_LABEL,
  inboxTitle,
  type InboxMessage,
  type InboxMessageState,
  type InboxSnapshot,
  type InboxWarning,
  type TeamInbox,
} from "../server/inbox";
import {
  formatPaceLabel,
  formatWallLabel,
  USAGE_SORT_REASON,
  USAGE_VIEW_TITLE,
  type UsageAccount,
  type UsageWindow,
} from "../server/usage";
import {
  filterProjects,
  groupProjects,
} from "./projects";
import {
  ALL_TEAMS_VALUE,
  attentionDrawerValue,
  buildAttentionDrawerModel,
  buildEventsDrawerModel,
  buildInboxDrawerModel,
  buildTeamsDrawerModel,
  buildUsageDrawerModel,
  EVENTS_ALL_VALUE,
  INBOX_OWNER_VALUE,
  isDrawerGroup,
  ownerInboxUnreadCount,
  parseAttentionDrawerValue,
  parseUsageLabValue,
  teamSeatInboxUnreadCount,
  USAGE_ALL_VALUE,
  USAGE_NO_LAB_VALUE,
  type AttentionDrawerKind,
  type DrawerEntry,
  type DrawerModel,
  type InboxSelection,
} from "./drawers";
import {
  attentionFilterOptions,
  buildAttentionListItems,
  buildEventListItems,
  buildInboxListItems,
  buildMaterialRowElement,
  buildSeatListItems,
  buildUsageListItems,
  createManagedGroupedList,
  createManagedLogList,
  createSvgIcon,
  createManagedPlainList,
  eventFilterOptions,
  eventStableKey,
  inboxFilterOptions,
  seatFilterOptions,
  usageFilterOptions,
  usagePaceFilterLabel,
  type AttentionListFilters,
  type AttentionListRow,
  type EventListFilters,
  type EventListRow,
  type InboxListFilters,
  type InboxListRow,
  type InboxStateFilter,
  type ManagedVList,
  type NamedOption,
  type SeatListFilters,
  type SeatListRow,
  type UsageListRow,
  type UsagePaceFilter,
} from "./lists";
import {
  applyColorChoice,
  applyRuntimeTheme,
  DEFAULT_THEME_STATE,
  modeToggleAriaLabel,
  nextModeForToggle,
  readStoredThemeState,
  resolveSchemeMode,
  THEME_COLORS,
  THEME_CONTRASTS,
  THEME_DIRECTIONS,
  THEME_STYLES,
  writeStoredThemeState,
  type ThemeContrast,
  type ThemeDirection,
  type ThemeState,
  type ThemeStyle,
} from "./theme";
import {
  buildConversation,
  changesLabel,
  chatFooterParts,
  chatTitle,
  composerModelLabel,
  formatRelative,
  askText,
  formatBytes,
  isSendKey,
  questionBody,
  splitAttachments,
  quoteForReply,
  type ChatEventKind,
  type ChatItem,
  type LocalSend,
} from "./chat";
import { renderMarkdown } from "./markdown";
import {
  attachVaultSearch,
  createVaultTree,
  createVaultViewer,
  PATH_BOOK,
  scrollParent,
  type VaultSearchHit,
  type VaultTree,
} from "./vault-view";
import { createSentImageStore, mayBeRaster, pairConfirmed, sniffRaster, type SentImage } from "./sent-images";
import { defaultNote, filterVaultTree, flattenNotes, folderIndex, notePaths, type VaultNode } from "./vault";

type Destroyable = { destroy: () => void };
type ViewId = "attention" | "teams" | "inbox" | "events" | "vault" | "usage";
type AttentionFilter = AttentionDrawerKind;
type InboxFilter = "all" | "waiting" | "answered";

const svg = (path: string) =>
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="' + path + '"/></svg>';

const PATH_ATTENTION = "M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z";
const PATH_TEAMS = "M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z";
const PATH_INBOX = "M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm0 12h-4c0 1.66-1.35 3-3 3s-3-1.34-3-3H5V5h14v10z";
const PATH_EVENTS = "M4 4h16v2H4zm0 7h16v2H4zm0 7h16v2H4z";
const PATH_USAGE = "M4 13h4v8H4zm6-6h4v14h-4zm6-5h4v19h-4z";
const PATH_ERROR = "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z";
const PATH_HOURGLASS = "M6 2v6h.01L6 8.01 10 12l-4 4 .01.01H6V22h12v-5.99h-.01L18 16l-4-4 4-3.99-.01-.01H18V2H6zm10 14.5V20H8v-3.5l4-4 4 4zm-4-5l-4-4V4h8v3.5l-4 4z";
const PATH_MAIL = "M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z";
const PATH_PERSON = "M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z";
const PATH_BOLT = "M7 2v11h3v9l7-12h-4l4-8z";
const PATH_CHECK_24 = "M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4z";
const PATH_ARROW_DROP_DOWN = "M7 10l5 5 5-5z";

const ICON_ATTENTION = svg(PATH_ATTENTION);
const ICON_TEAMS = svg(PATH_TEAMS);
const ICON_INBOX = svg(PATH_INBOX);
const ICON_EVENTS = svg(PATH_EVENTS);
const ICON_USAGE = svg(PATH_USAGE);
const ICON_MENU = svg("M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z");
const ICON_SEARCH = svg("M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z");
const ICON_UNFOLD_MORE = svg("M12 5.83 15.17 9l1.41-1.41L12 3 7.41 7.59 8.83 9 12 5.83zm0 12.34L8.83 15l-1.41 1.41L12 21l4.59-4.59L15.17 15 12 18.17z");
const ICON_UNFOLD_LESS = svg("M7.41 18.59 8.83 20 12 16.83 15.17 20l1.41-1.41L12 14l-4.59 4.59zm9.18-13.18L15.17 4 12 7.17 8.83 4 7.41 5.41 12 10l4.59-4.59z");
const ICON_BACK = svg("M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z");
const ICON_SEND = svg("M2.01 21L23 12 2.01 3 2 10l15 2-15 2z");
const ICON_ERROR = svg(PATH_ERROR);
const ICON_MAIL = svg(PATH_MAIL);
const ICON_PERSON = svg(PATH_PERSON);
const ICON_BOLT = svg(PATH_BOLT);
const ICON_ARROW_DROP_DOWN = svg(PATH_ARROW_DROP_DOWN);
const ICON_CHECK = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="m382-354 339-339q12-12 28-12t28 12q12 12 12 28.5T777-636L410-268q-12 12-28 12t-28-12L182-440q-12-12-11.5-28.5T183-497q12-12 28.5-12t28.5 12l142 143Z"/></svg>';
const ICON_TUNE = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M451.5-131.5Q440-143 440-160v-160q0-17 11.5-28.5T480-360q17 0 28.5 11.5T520-320v40h280q17 0 28.5 11.5T840-240q0 17-11.5 28.5T800-200H520v40q0 17-11.5 28.5T480-120q-17 0-28.5-11.5ZM160-200q-17 0-28.5-11.5T120-240q0-17 11.5-28.5T160-280h160q17 0 28.5 11.5T360-240q0 17-11.5 28.5T320-200H160Zm131.5-171.5Q280-383 280-400v-40H160q-17 0-28.5-11.5T120-480q0-17 11.5-28.5T160-520h120v-40q0-17 11.5-28.5T320-600q17 0 28.5 11.5T360-560v160q0 17-11.5 28.5T320-360q-17 0-28.5-11.5ZM480-440q-17 0-28.5-11.5T440-480q0-17 11.5-28.5T480-520h320q17 0 28.5 11.5T840-480q0 17-11.5 28.5T800-440H480Zm131.5-171.5Q600-623 600-640v-160q0-17 11.5-28.5T640-840q17 0 28.5 11.5T680-800v40h120q17 0 28.5 11.5T840-720q0 17-11.5 28.5T800-680H680v40q0 17-11.5 28.5T640-600q-17 0-28.5-11.5ZM160-680q-17 0-28.5-11.5T120-720q0-17 11.5-28.5T160-760h320q17 0 28.5 11.5T520-720q0 17-11.5 28.5T480-680H160Z"/></svg>';
const ICON_TUNE_FILL = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M451.5-131.5Q440-143 440-160v-160q0-17 11.5-28.5T480-360q17 0 28.5 11.5T520-320v40h280q17 0 28.5 11.5T840-240q0 17-11.5 28.5T800-200H520v40q0 17-11.5 28.5T480-120q-17 0-28.5-11.5ZM160-200q-17 0-28.5-11.5T120-240q0-17 11.5-28.5T160-280h160q17 0 28.5 11.5T360-240q0 17-11.5 28.5T320-200H160Zm131.5-171.5Q280-383 280-400v-40H160q-17 0-28.5-11.5T120-480q0-17 11.5-28.5T160-520h120v-40q0-17 11.5-28.5T320-600q17 0 28.5 11.5T360-560v160q0 17-11.5 28.5T320-360q-17 0-28.5-11.5ZM480-440q-17 0-28.5-11.5T440-480q0-17 11.5-28.5T480-520h320q17 0 28.5 11.5T840-480q0 17-11.5 28.5T800-440H480Zm131.5-171.5Q600-623 600-640v-160q0-17 11.5-28.5T640-840q17 0 28.5 11.5T680-800v40h120q17 0 28.5 11.5T840-720q0 17-11.5 28.5T800-680H680v40q0 17-11.5 28.5T640-600q-17 0-28.5-11.5ZM160-680q-17 0-28.5-11.5T120-720q0-17 11.5-28.5T160-760h320q17 0 28.5 11.5T520-720q0 17-11.5 28.5T480-680H160Z"/></svg>';
const ICON_DARK_MODE = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M480-120q-151 0-255.5-104.5T120-480q0-138 90-239.5T440-838q13-2 23 3.5t16 14.5q6 9 6.5 21t-7.5 23q-17 26-25.5 55t-8.5 61q0 90 63 153t153 63q31 0 61.5-9t54.5-25q11-7 22.5-6.5T819-479q10 5 15.5 15t3.5 24q-14 138-117.5 229T480-120Zm0-80q88 0 158-48.5T740-375q-20 5-40 8t-40 3q-123 0-209.5-86.5T364-660q0-20 3-40t8-40q-78 32-126.5 102T200-480q0 116 82 198t198 82Zm-10-270Z"/></svg>';
const ICON_LIGHT_MODE = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="M565-395q35-35 35-85t-35-85q-35-35-85-35t-85 35q-35 35-35 85t35 85q35 35 85 35t85-35Zm-226.5 56.5Q280-397 280-480t58.5-141.5Q397-680 480-680t141.5 58.5Q680-563 680-480t-58.5 141.5Q563-280 480-280t-141.5-58.5ZM80-440q-17 0-28.5-11.5T40-480q0-17 11.5-28.5T80-520h80q17 0 28.5 11.5T200-480q0 17-11.5 28.5T160-440H80Zm720 0q-17 0-28.5-11.5T760-480q0-17 11.5-28.5T800-520h80q17 0 28.5 11.5T920-480q0 17-11.5 28.5T880-440h-80ZM451.5-771.5Q440-783 440-800v-80q0-17 11.5-28.5T480-920q17 0 28.5 11.5T520-880v80q0 17-11.5 28.5T480-760q-17 0-28.5-11.5Zm0 720Q440-63 440-80v-80q0-17 11.5-28.5T480-200q17 0 28.5 11.5T520-160v80q0 17-11.5 28.5T480-40q-17 0-28.5-11.5ZM226-678l-43-42q-12-11-11.5-28t11.5-29q12-12 29-12t28 12l42 43q11 12 11 28t-11 28q-11 12-27.5 11.5T226-678Zm494 495-42-43q-11-12-11-28.5t11-27.5q11-12 27.5-11.5T734-282l43 42q12 11 11.5 28T777-183q-12 12-29 12t-28-12Zm-42-495q-12-11-11.5-27.5T678-734l42-43q11-12 28-11.5t29 11.5q12 12 12 29t-12 28l-43 42q-12 11-28 11t-28-11ZM183-183q-12-12-12-29t12-28l43-42q12-11 28.5-11t27.5 11q12 11 11.5 27.5T282-226l-42 43q-11 12-28 11.5T183-183Zm297-297Z"/></svg>';
const colorDotSvg = (hex: string, open: boolean) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="${open ? 7 : 9}" fill="${hex}"/>${open ? '<circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-width="2"/>' : ""}</svg>`;
const colorSwatchSvg = (hex: string, selected: boolean) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="${hex}"/>${selected ? '<path d="m7 12 3 3 7-7" fill="none" stroke="white" stroke-width="2"/>' : ""}</svg>`;

const VIEW_IDS: readonly ViewId[] = ["attention", "teams", "inbox", "events", "vault", "usage"];
const isViewId = (id: string): id is ViewId => (VIEW_IDS as readonly string[]).includes(id);

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};

let view: ViewId = "attention";
let attention: AttentionItem[] = [];
let attentionLoaded = false;
let attentionUnavailable = false;
let attentionFilter: AttentionFilter = "all";
let attentionFacetFilters: Omit<AttentionListFilters, "kind"> = {};
let seats: Seat[] = [];
let warnings: StatusWarning[] = [];
let seatFilters: SeatListFilters = {};
let selectedTeamKey: string | null = null;
let selectedInboxSelection: InboxSelection = { kind: "owner" };
let inboxFacetFilters: Omit<InboxListFilters, "state"> = {};
let selectedEventsTeamKey: string | null = null;
let eventFilters: EventListFilters = {};
let selectedUsageLab: string | null = null;
let usageLabFilter: string | null = null;
let usageStateFilter: UsagePaceFilter = "all";
let usageAccounts: UsageAccount[] = [];
// Attention lives inside Inbox, so both share one drawer state.
const inboxDrawerExpanded = new Map<string, boolean>();
const drawerExpandedByView: Record<ViewId, Map<string, boolean>> = {
  attention: inboxDrawerExpanded,
  teams: new Map(),
  inbox: inboxDrawerExpanded,
  events: new Map(),
  vault: new Map(),
  usage: new Map(),
};
// Read-only vaults: open vault tree, open note, and filter.
let vaults: string[] = [];
let selectedVault: string | null = null;
let vaultNodes: VaultNode[] = [];
let vaultPaths: string[] = [];
let vaultFilter = "";
let selectedNotePath: string | null = null;
let vaultTree: VaultTree | null = null;
let vaultWatch: EventSource | null = null;
const VAULT_PREFIX = "__vault__:";
/** A seat's 1.0 display name (name ?? seat), looked up by team and seat. */
const nameOf = (team: string, seatName: string): string =>
  seats.find(s => s.team === team && s.seat === seatName)?.name || seatName;
let lastDesktopDrawerSig = "";
let lastModalDrawerSig = "";
let inboxTeams: TeamInbox[] = [];
let inboxWarnings: InboxWarning[] = [];
let inboxWindowLabel: string = INBOX_WINDOW_LABEL;
let inboxLoaded = false;
let inboxUnavailable = false;
let inboxFilter: InboxStateFilter = "all";
let inboxTimer: ReturnType<typeof setInterval> | null = null;
let remoteAlarmsNote: string = REMOTE_ALARMS_NOTE;
let eventsError: string | null = null;
let selected: Seat | null = null;
let selectedEventId: string | null = null;
let selectedInboxId: string | null = null;
let selectedUsageAccount: string | null = null;
let logStream: EventSource | null = null;
let stopLogSnapshot: (() => void) | null = null;
let eventStream: EventSource | null = null;
let detailDisposers: Destroyable[] = [];
let activeBackButton: ButtonComponent | null = null;

type ActiveViewShell = {
  view: ViewId;
  headerEl: HTMLElement;
  titleEl: HTMLElement;
  notesEl: HTMLElement;
  actionSlot: HTMLElement;
  warningsSlot: HTMLElement;
  warningsDisposers: Destroyable[];
  warningsSig: string;
  filtersSlot: HTMLElement;
  filterDisposers: Destroyable[];
  filterMenus: HTMLElementTagNameMap["m-menu"][];
  filtersSig: string;
  emptySlot: HTMLElement;
  emptyDisposers: Destroyable[];
  emptySig: string;
  listHost: HTMLElement;
  vlist: ManagedVList<AttentionListRow | SeatListRow | InboxListRow | EventListRow | UsageListRow> | null;
  actionSig: string;
  actionDisposers: Destroyable[];
  notesSig: string;
  destroy: () => void;
};

let activeViewShell: ActiveViewShell | null = null;

const eventKey = (event: Team1Event): string => eventStableKey(event);

const events = new Map<string, Team1Event>();
let eventFrame = 0;

const notice = element("p", "", "notice");
notice.setAttribute("role", "status");

defineDrawer();
defineNavigationRail();
defineButton();
defineIconButton();
defineMenu();
defineTooltip();

// Persistent list pane structure: toolbar stays mounted across view renders
// so modal drawer focus restoration and the reserved phone controls slot stay intact.
const listPane = element("section", "", "pane-content pane-content--list");
const paneToolbar = element("div", "", "pane-toolbar header__actions");
const menuButton = createIconButton({
  icon: ICON_MENU,
  ariaLabel: "Open navigation",
  tooltip: true,
});
menuButton.element.setAttribute("aria-expanded", "false");
menuButton.element.setAttribute("aria-haspopup", "dialog");

const phoneSearchButton = document.createElement("m-button");
phoneSearchButton.className = "phone-search-button";
phoneSearchButton.setAttribute("variant", "tonal");
phoneSearchButton.setAttribute("aria-label", "Search (⌘K)");
phoneSearchButton.setAttribute("icon", ICON_SEARCH);

const phoneThemeControls = element("div", "", "phone-theme-controls");
phoneThemeControls.id = "phone-theme-controls";
phoneThemeControls.dataset.themeControlsSlot = "phone";
paneToolbar.append(menuButton.element, phoneSearchButton, phoneThemeControls);

const listBody = element("div", "", "pane-body");

listPane.append(paneToolbar, listBody);

const detail = element("section", "", "pane-content");

// Leading shell: 88px navigation rail (56px tonal search button, views, reserved footer slot)
// beside a 240px dense standard drawer on one surface-container-low surface with 16px outer corners.
const railSearchButton = document.createElement("m-button");
railSearchButton.id = "search-trigger";
railSearchButton.className = "header__search";
railSearchButton.setAttribute("variant", "tonal");
railSearchButton.setAttribute("aria-label", "Search (⌘K)");
railSearchButton.setAttribute("icon", ICON_SEARCH);
railSearchButton.append(element("span", "Search", "header__search-label"));

const railHeader = element("div", "", "site-rail-top");
railHeader.setAttribute("slot", "header");
railHeader.append(railSearchButton);

const rail = document.createElement("m-navigation-rail");
rail.setAttribute("no-toggle", "");
rail.setAttribute("aria-label", "Primary navigation");
rail.setAttribute("value", "inbox");

const VAULT_READY = true;

// Attention lives inside the Inbox drawer as its first entry.
const RAIL_VIEWS: ReadonlyArray<{ id: ViewId; label: string; icon: string }> = [
  { id: "teams", label: "Teams", icon: ICON_TEAMS },
  { id: "inbox", label: "Inbox", icon: ICON_INBOX },
  { id: "events", label: "Events", icon: ICON_EVENTS },
  ...(VAULT_READY ? [{ id: "vault" as const, label: "Vault", icon: svg(PATH_BOOK) }] : []),
  { id: "usage", label: "Usage", icon: ICON_USAGE },
];

const railItemMap = new Map<ViewId, HTMLElement>();
rail.append(railHeader);
for (const entry of RAIL_VIEWS) {
  const item = document.createElement("m-navigation-rail-item");
  item.setAttribute("value", entry.id);
  item.setAttribute("icon", entry.icon);
  item.textContent = entry.label;
  railItemMap.set(entry.id, item);
  rail.append(item);
}

rail.addEventListener("change", event => {
  const next = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (next && isViewId(next)) {
    void navigate(next);
  }
});

function setRailActive(id: ViewId) {
  const railId = id === "attention" ? "inbox" : id;
  rail.setAttribute("value", railId);
  rail.value = railId;
}

const railFooter = element("div", "", "header__themes rail-footer");
railFooter.id = "rail-footer";
railFooter.dataset.themeControlsSlot = "rail";

// Theme controls: one shared group of three <m-icon-button>s + two <m-menu>s that moves
// between #rail-footer (>= 600px) and #phone-theme-controls (< 600px).
const darkColorSchemeMedia = window.matchMedia("(prefers-color-scheme: dark)");
const systemPrefersDark = () => darkColorSchemeMedia.matches;

let themeState: ThemeState = { ...DEFAULT_THEME_STATE };

function safeLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

let colorMenuOpen = false;
let themeMenuOpen = false;

const colorButton = document.createElement("m-icon-button");
colorButton.id = "color-picker";
colorButton.setAttribute("aria-label", "Color");
colorButton.setAttribute("aria-haspopup", "menu");
colorButton.setAttribute("aria-expanded", "false");
colorButton.setAttribute("icon", colorDotSvg(themeState.color, false));

const colorMenu = document.createElement("m-menu");
colorMenu.setAttribute("anchor", "color-picker");
colorMenu.setAttribute("position", "bottom-end");
colorMenu.setAttribute("aria-label", "Color");
colorMenu.setAttribute("max-height", "min(80dvh, 640px)");
colorMenu.anchor = colorButton;

const makeColorMenuItem = (entry: (typeof THEME_COLORS)[number]) => {
  const item = document.createElement("m-menu-item");
  item.setAttribute("value", "color:" + entry.id);
  item.setAttribute("label", entry.label);
  item.setAttribute("icon", colorSwatchSvg(entry.hex, false));
  return item;
};

for (const entry of THEME_COLORS) {
  if (!entry.more) colorMenu.append(makeColorMenuItem(entry));
}
const moreColors = THEME_COLORS.filter(entry => entry.more);
if (moreColors.length > 0) {
  const colorDivider = document.createElement("m-menu-item");
  colorDivider.setAttribute("divider", "");
  const moreGroup = document.createElement("m-menu-item");
  moreGroup.setAttribute("value", "group-more");
  moreGroup.setAttribute("label", "More colors");
  for (const entry of moreColors) {
    moreGroup.append(makeColorMenuItem(entry));
  }
  colorMenu.append(colorDivider, moreGroup);
}

const themeButton = document.createElement("m-icon-button");
themeButton.id = "theme-picker";
themeButton.setAttribute("aria-label", "Style and contrast");
themeButton.setAttribute("aria-haspopup", "menu");
themeButton.setAttribute("aria-expanded", "false");
themeButton.setAttribute("icon", ICON_TUNE);

const themeMenu = document.createElement("m-menu");
themeMenu.setAttribute("anchor", "theme-picker");
themeMenu.setAttribute("position", "bottom-end");
themeMenu.setAttribute("aria-label", "Style and contrast");
themeMenu.setAttribute("max-height", "min(80dvh, 640px)");
themeMenu.anchor = themeButton;

for (const style of THEME_STYLES) {
  const item = document.createElement("m-menu-item");
  item.setAttribute("value", "style:" + style.id);
  item.setAttribute("label", style.label);
  themeMenu.append(item);
}
const themeDivider = document.createElement("m-menu-item");
themeDivider.setAttribute("divider", "");
const contrastGroup = document.createElement("m-menu-item");
contrastGroup.setAttribute("value", "group-contrast");
contrastGroup.setAttribute("label", "Contrast");
contrastGroup.setAttribute("supporting-text", THEME_CONTRASTS[0]!.label);
for (const contrast of THEME_CONTRASTS) {
  const item = document.createElement("m-menu-item");
  item.setAttribute("value", "contrast:" + contrast.id);
  item.setAttribute("label", contrast.label);
  contrastGroup.append(item);
}
const directionGroup = document.createElement("m-menu-item");
directionGroup.setAttribute("value", "group-direction");
directionGroup.setAttribute("label", "Direction");
directionGroup.setAttribute("supporting-text", THEME_DIRECTIONS[0]!.label);
for (const direction of THEME_DIRECTIONS) {
  const item = document.createElement("m-menu-item");
  item.setAttribute("value", "direction:" + direction.id);
  item.setAttribute("label", direction.label);
  directionGroup.append(item);
}
themeMenu.append(themeDivider, contrastGroup, directionGroup);

const modeButton = document.createElement("m-icon-button");
modeButton.id = "theme-toggle";
modeButton.setAttribute("aria-label", modeToggleAriaLabel(themeState.mode, systemPrefersDark()));
modeButton.setAttribute("icon", ICON_DARK_MODE);

const themeControls = element("div", "", "theme-controls");
themeControls.setAttribute("role", "group");
themeControls.setAttribute("aria-label", "Appearance");
themeControls.append(colorButton, colorMenu, themeButton, themeMenu, modeButton);

function setOptionalAttr(item: Element, key: string, value: string | null) {
  if (value === null) {
    if (item.hasAttribute(key)) item.removeAttribute(key);
  } else if (item.getAttribute(key) !== value) {
    item.setAttribute(key, value);
  }
}

function syncThemeMenus() {
  const activeColor = THEME_COLORS.find(entry => entry.hex === themeState.color) ?? THEME_COLORS[0]!;
  const activeContrast = THEME_CONTRASTS.find(entry => entry.id === themeState.contrast) ?? THEME_CONTRASTS[0]!;
  const activeDirection = THEME_DIRECTIONS.find(entry => entry.id === themeState.direction) ?? THEME_DIRECTIONS[0]!;

  for (const item of colorMenu.querySelectorAll("m-menu-item")) {
    const value = item.getAttribute("value") ?? "";
    if (value === "group-more") {
      setOptionalAttr(item, "supporting-text", activeColor.more ? activeColor.label : null);
      continue;
    }
    if (value.startsWith("color:")) {
      const id = value.slice(6);
      const entry = THEME_COLORS.find(color => color.id === id);
      if (entry) {
        setOptionalAttr(item, "icon", colorSwatchSvg(entry.hex, entry.hex === activeColor.hex));
      }
    }
  }

  for (const item of themeMenu.querySelectorAll("m-menu-item")) {
    const value = item.getAttribute("value") ?? "";
    if (value === "group-contrast") {
      setOptionalAttr(item, "supporting-text", activeContrast.label);
      continue;
    }
    if (value === "group-direction") {
      setOptionalAttr(item, "supporting-text", activeDirection.label);
      continue;
    }
    if (value.startsWith("style:")) {
      const id = value.slice(6);
      const disabled = activeColor.id !== "purple" && (id === "rainbow" || id === "fruit-salad");
      setOptionalAttr(item, "disabled", disabled ? "" : null);
      continue;
    }
    if (value.startsWith("contrast:")) {
      const id = value.slice(9);
      setOptionalAttr(item, "icon", id === activeContrast.id ? ICON_CHECK : null);
      continue;
    }
    if (value.startsWith("direction:")) {
      const id = value.slice(10);
      setOptionalAttr(item, "icon", id === activeDirection.id ? ICON_CHECK : null);
    }
  }

  themeMenu.component?.setSelected("style:" + themeState.style);
}

function syncThemeControlsUI() {
  const prefersDark = systemPrefersDark();
  const resolved = resolveSchemeMode(themeState.mode, prefersDark);
  colorButton.setAttribute("icon", colorDotSvg(themeState.color, colorMenuOpen));
  themeButton.setAttribute("icon", themeMenuOpen ? ICON_TUNE_FILL : ICON_TUNE);
  modeButton.setAttribute("icon", resolved === "dark" ? ICON_LIGHT_MODE : ICON_DARK_MODE);
  modeButton.setAttribute("aria-label", modeToggleAriaLabel(themeState.mode, prefersDark));
  syncThemeMenus();
}

function commitThemeState(
  next: ThemeState,
  options: { persist: boolean },
) {
  // Generation is synchronous and staged. Failure leaves the previous palette,
  // controls and stored choice intact.
  try {
    themeState = applyRuntimeTheme(next, {
      systemPrefersDark: systemPrefersDark(),
      target: document.documentElement,
    }).state;
  } catch {
    syncThemeControlsUI();
    return;
  }
  if (options.persist) writeStoredThemeState(themeState, safeLocalStorage());
  syncThemeControlsUI();
}

colorMenu.addEventListener("open", event => {
  if (event.target !== colorMenu) return;
  if (themeMenu.hasAttribute("open")) themeMenu.hide();
  colorMenuOpen = true;
  colorButton.setAttribute("aria-expanded", "true");
  colorButton.setAttribute("icon", colorDotSvg(themeState.color, true));
  syncThemeMenus();
});

colorMenu.addEventListener("close", event => {
  if (event.target !== colorMenu) return;
  colorMenuOpen = false;
  colorButton.setAttribute("aria-expanded", "false");
  colorButton.setAttribute("icon", colorDotSvg(themeState.color, false));
});

colorMenu.addEventListener("select", event => {
  const value = (event as CustomEvent<{ value?: string }>).detail?.value ?? "";
  if (!value.startsWith("color:")) return;
  const id = value.slice(6);
  const entry = THEME_COLORS.find(color => color.id === id);
  if (!entry) return;
  commitThemeState(applyColorChoice(themeState, entry.hex), { persist: true });
});

themeMenu.addEventListener("open", event => {
  if (event.target !== themeMenu) return;
  if (colorMenu.hasAttribute("open")) colorMenu.hide();
  themeMenuOpen = true;
  themeButton.setAttribute("aria-expanded", "true");
  themeButton.setAttribute("icon", ICON_TUNE_FILL);
  syncThemeMenus();
});

themeMenu.addEventListener("close", event => {
  if (event.target !== themeMenu) return;
  themeMenuOpen = false;
  themeButton.setAttribute("aria-expanded", "false");
  themeButton.setAttribute("icon", ICON_TUNE);
});

themeMenu.addEventListener("select", event => {
  const value = (event as CustomEvent<{ value?: string }>).detail?.value ?? "";
  if (value.startsWith("style:")) {
    const id = value.slice(6);
    if (THEME_STYLES.some(style => style.id === id)) {
      commitThemeState({ ...themeState, style: id as ThemeStyle }, { persist: true });
    }
  } else if (value.startsWith("contrast:")) {
    const id = value.slice(9);
    if (THEME_CONTRASTS.some(contrast => contrast.id === id)) {
      commitThemeState({ ...themeState, contrast: id as ThemeContrast }, { persist: true });
    }
  } else if (value.startsWith("direction:")) {
    const id = value.slice(10);
    if (THEME_DIRECTIONS.some(direction => direction.id === id)) {
      commitThemeState({ ...themeState, direction: id as ThemeDirection }, { persist: true });
    }
  }
});

modeButton.addEventListener("click", () => {
  const nextMode = nextModeForToggle(themeState.mode, systemPrefersDark());
  commitThemeState({ ...themeState, mode: nextMode }, { persist: true });
});

darkColorSchemeMedia.addEventListener("change", () => {
  if (themeState.mode === "system") {
    commitThemeState(themeState, { persist: false });
  }
});

// Track which theme control owns focus so crossing 600px (where CSS hides the old
// slot before ResizeObserver fires) still restores focus to the exact same button.
let activeThemeControl: HTMLElement | null = null;
let themeControlsSlot: "rail" | "phone" | null = null;

function resolveThemeControlForNode(node: EventTarget | null): HTMLElement | null {
  if (!(node instanceof Node)) return null;
  if (node === colorButton || colorButton.contains(node) || node === colorMenu || colorMenu.contains(node)) {
    return colorButton;
  }
  if (node === themeButton || themeButton.contains(node) || node === themeMenu || themeMenu.contains(node)) {
    return themeButton;
  }
  if (node === modeButton || modeButton.contains(node)) {
    return modeButton;
  }
  return null;
}

document.addEventListener("focusin", event => {
  activeThemeControl = resolveThemeControlForNode(event.target);
});

themeControls.addEventListener("focusout", event => {
  const next = resolveThemeControlForNode(event.relatedTarget);
  if (next) {
    activeThemeControl = next;
    return;
  }
  const left = resolveThemeControlForNode(event.target);
  if (left && left.getClientRects().length > 0) {
    activeThemeControl = null;
  }
});

function closeMenuSilently(menu: HTMLElementTagNameMap["m-menu"], opener: HTMLElement) {
  if (!menu.hasAttribute("open")) return;
  if (menu.component) {
    menu.component.close(undefined, false);
  } else {
    menu.hide();
  }
  opener.setAttribute("aria-expanded", "false");
  if (menu === colorMenu) {
    colorMenuOpen = false;
    colorButton.setAttribute("icon", colorDotSvg(themeState.color, false));
  } else if (menu === themeMenu) {
    themeMenuOpen = false;
    themeButton.setAttribute("icon", ICON_TUNE);
  }
}

function moveThemeControlsToSlot(slot: "rail" | "phone") {
  if (themeControlsSlot === slot) return;
  const focusedNow = resolveThemeControlForNode(document.activeElement);
  const restoreTarget = focusedNow ?? (document.activeElement === document.body ? activeThemeControl : null);

  closeMenuSilently(colorMenu, colorButton);
  closeMenuSilently(themeMenu, themeButton);

  const compact = slot === "phone";
  colorMenu.toggleAttribute("dense", !compact);
  themeMenu.toggleAttribute("dense", !compact);

  const target = compact ? phoneThemeControls : railFooter;
  target.append(themeControls);
  themeControlsSlot = slot;
  syncThemeMenus();

  if (restoreTarget) {
    restoreTarget.focus({ preventScroll: true });
    activeThemeControl = restoreTarget;
  }
}

const primaryRail = element("div", "", "site-primary-rail");
primaryRail.id = "site-primary-rail";
primaryRail.append(rail, railFooter);

const expandAllButton = document.createElement("m-icon-button");
expandAllButton.id = "site-drawer-expand-all";
expandAllButton.className = "site-drawer__expand-all";
expandAllButton.setAttribute("variant", "standard");
expandAllButton.setAttribute("size", "xs");
expandAllButton.setAttribute("aria-label", "Expand all");
expandAllButton.setAttribute("icon", ICON_UNFOLD_MORE);
expandAllButton.hidden = true;

const expandAllTooltip = document.createElement("m-tooltip");
expandAllTooltip.setAttribute("for", "site-drawer-expand-all");
expandAllTooltip.setAttribute("text", "Expand all");
expandAllTooltip.setAttribute("position", "bottom");

const desktopDrawer = document.createElement("m-drawer");
desktopDrawer.className = "site-drawer";
desktopDrawer.setAttribute("open", "");
desktopDrawer.setAttribute("dense", "");
desktopDrawer.setAttribute("aria-label", "Projects and teams");

const drawerWrap = element("div", "", "site-drawer-wrap");
drawerWrap.append(expandAllButton, expandAllTooltip, desktopDrawer);

const railDrawer = element("div", "", "site-rail-drawer");
railDrawer.append(drawerWrap);

const modalDrawer = document.createElement("m-drawer");
modalDrawer.className = "console-modal-drawer";
modalDrawer.setAttribute("modal", "");
modalDrawer.setAttribute("aria-label", "Console navigation");

const navShell = element("div", "", "nav-shell");
navShell.append(primaryRail, railDrawer);

const scaffold = createScaffold({
  layout: "list-detail",
  leading: navShell,
  panes: { list: listPane, detail },
  labels: {
    list: "Attention, teams, inbox, events and usage",
    detail: "Seat, message, event and usage detail",
  },
  safeAreas: true,
});

const appRoot = document.querySelector("#app")!;
appRoot.append(scaffold.element, modalDrawer);
modalDrawer.toggleAttribute("dense", scaffold.getSize() !== "compact");
moveThemeControlsToSlot(scaffold.getSize() === "compact" ? "phone" : "rail");
commitThemeState(readStoredThemeState(safeLocalStorage()), { persist: false });

let searchTrigger: HTMLElement | null = null;

function buildSearchSuggestions(query: string): SearchSuggestion[] {
  const groups = filterProjects(groupProjects(seats), query);
  const suggestions: SearchSuggestion[] = [];
  for (const group of groups) {
    for (const team of group.teams) {
      suggestions.push({
        text: team.label,
        value: team.key,
        supportingText: group.label,
        group: group.key,
        icon: ICON_TEAMS,
      });
    }
  }
  return suggestions;
}

const searchBox = createSearch({
  fullWidth: true,
  collapseOnBlur: false,
  expandOnFocus: true,
  showClearButton: true,
  placeholder: "Search projects and teams",
  ariaLabel: "Search projects and teams",
  noSuggestionsText: "No matching projects or teams",
  onInput: event => {
    searchBox.setSuggestions(buildSearchSuggestions(event.value));
  },
  onSuggestionSelect: event => {
    const teamKey = event.suggestion?.value;
    if (!teamKey) return;
    closeSearchDialog(false);
    handleDrawerSelect(teamKey);
  },
  onSubmit: event => {
    const first = buildSearchSuggestions(event.value)[0];
    if (!first?.value) return;
    closeSearchDialog(false);
    handleDrawerSelect(first.value);
  },
  onCollapse: () => {
    if (searchDialog.isOpen()) {
      searchDialog.close();
    }
  },
});

const searchDialog = createDialog({
  ariaLabel: "Search projects and teams",
  layer: "top",
  size: "medium",
  closeButton: false,
  closeOnOverlayClick: true,
  closeOnEscape: true,
  on: {
    afteropen: () => {
      searchBox.setSuggestions(buildSearchSuggestions(searchBox.getValue()));
      searchBox.expand();
      searchBox.focus();
    },
    close: () => {
      searchBox.setValue("", false);
      if (searchBox.isExpanded()) {
        searchBox.collapse();
      }
      const opener = searchTrigger;
      searchTrigger = null;
      if (opener && opener.isConnected && opener.getClientRects().length > 0) {
        opener.focus({ preventScroll: true });
      }
    },
  },
});

searchDialog.getContentElement()?.append(searchBox.element);

function openSearchDialog(trigger: HTMLElement | null) {
  searchTrigger = trigger;
  searchBox.setValue("", false);
  searchBox.setSuggestions(buildSearchSuggestions(""));
  if (!searchDialog.isOpen()) {
    searchDialog.open();
  } else {
    searchBox.expand();
    searchBox.focus();
  }
}

function closeSearchDialog(restoreFocus = true) {
  if (!restoreFocus) searchTrigger = null;
  if (searchBox.isExpanded()) {
    searchBox.collapse();
  }
  if (searchDialog.isOpen()) {
    searchDialog.close();
  }
}

menuButton.on("click", () => {
  modalDrawer.setAttribute("open", "");
});

railSearchButton.addEventListener("click", () => {
  openSearchDialog(railSearchButton);
});

phoneSearchButton.addEventListener("click", () => {
  openSearchDialog(phoneSearchButton);
});

window.addEventListener("keydown", event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (searchDialog.isOpen()) closeSearchDialog(true);
    else openSearchDialog(trigger);
  }
});

// Keep view identifiers outside the project and machine:team namespaces.
const modalViewId = (id: ViewId) => "__view_" + id;

function drawerProjectGroups(drawer: HTMLElement): HTMLElement[] {
  return Array.from(drawer.children).filter(
    (node): node is HTMLElement =>
      node.localName === "m-drawer-item" &&
      Array.from(node.children).some(child => child.localName === "m-drawer-item"),
  );
}

function isDesktopDrawerAllExpanded(): boolean {
  const groups = drawerProjectGroups(desktopDrawer);
  return groups.length > 0 && groups.every(group => group.hasAttribute("expanded"));
}

let desktopAllowExpandAll = false;

function syncExpandAllButton() {
  const groups = drawerProjectGroups(desktopDrawer);
  expandAllButton.hidden = !desktopAllowExpandAll || groups.length === 0;
  if (expandAllButton.hidden) return;
  const allExpanded = isDesktopDrawerAllExpanded();
  const label = allExpanded ? "Collapse all" : "Expand all";
  expandAllButton.setAttribute("aria-label", label);
  expandAllButton.setAttribute("icon", allExpanded ? ICON_UNFOLD_LESS : ICON_UNFOLD_MORE);
  expandAllTooltip.setAttribute("text", label);
}

function toggleAllDesktopGroups() {
  const groups = drawerProjectGroups(desktopDrawer);
  if (!groups.length) return;
  const allExpanded = isDesktopDrawerAllExpanded();
  const expandedMap = drawerExpandedByView[view];
  for (const group of groups) {
    const id = group.getAttribute("value") ?? "";
    if (!id) continue;
    expandedMap.set(id, !allExpanded);
    if (allExpanded) {
      desktopDrawer.collapseSection(id);
      group.removeAttribute("expanded");
    } else {
      desktopDrawer.expandSection(id);
      group.setAttribute("expanded", "");
    }
  }
  syncExpandAllButton();
  syncDrawers("desktop");
}

expandAllButton.addEventListener("click", toggleAllDesktopGroups);

desktopDrawer.addEventListener("change", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (id) handleDrawerSelect(id);
});

desktopDrawer.addEventListener("expand", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (id) {
    drawerExpandedByView[view].set(id, true);
    syncExpandAllButton();
    syncDrawers("desktop");
  }
});

desktopDrawer.addEventListener("collapse", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (id) {
    drawerExpandedByView[view].set(id, false);
    syncExpandAllButton();
    syncDrawers("desktop");
  }
});

modalDrawer.addEventListener("change", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  modalDrawer.removeAttribute("open");
  if (id) handleDrawerSelect(id);
});

modalDrawer.addEventListener("open", () => {
  menuButton.element.setAttribute("aria-expanded", "true");
});

modalDrawer.addEventListener("close", () => {
  menuButton.element.setAttribute("aria-expanded", "false");
});

modalDrawer.addEventListener("expand", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (id) {
    drawerExpandedByView[view].set(id, true);
    syncDrawers("modal");
  }
});

modalDrawer.addEventListener("collapse", event => {
  const id = (event as CustomEvent<{ value?: string }>).detail?.value;
  if (id) {
    drawerExpandedByView[view].set(id, false);
    syncDrawers("modal");
  }
});

function createDrawerEntryNodes(entries: readonly DrawerEntry[]): HTMLElement[] {
  return entries.map(entry => {
    const el = document.createElement("m-drawer-item");
    el.setAttribute("value", entry.value);
    if (isDrawerGroup(entry)) {
      if (entry.expanded) {
        el.setAttribute("expanded", "");
      }
      el.append(document.createTextNode(entry.label));
      for (const child of entry.items) {
        const childEl = document.createElement("m-drawer-item");
        childEl.setAttribute("value", child.value);
        if (child.badge) childEl.setAttribute("badge", child.badge);
        if (child.disabled) childEl.setAttribute("disabled", "");
        childEl.textContent = child.label;
        el.append(childEl);
      }
      return el;
    }
    if (entry.badge) el.setAttribute("badge", entry.badge);
    if (entry.disabled) el.setAttribute("disabled", "");
    el.textContent = entry.label;
    return el;
  });
}

function buildCurrentDrawerModel(includeOverview: boolean): DrawerModel {
  const expanded = drawerExpandedByView[view];
  if (view === "inbox" || view === "attention") {
    return buildInboxDrawerModel({
      seats,
      inboxTeams,
      selection: selectedInboxSelection,
      expanded,
      attentionCount: attention.length,
      attentionActive: view === "attention",
    });
  }
  if (view === "events") {
    return buildEventsDrawerModel({
      seats,
      events: [...events.values()],
      selectedTeamKey: selectedEventsTeamKey,
      expanded,
      includeOverview,
    });
  }
  if (view === "vault") {
    // The drawer lists configured vaults.
    return {
      ariaLabel: "Vaults",
      entries: vaults.map(name => ({ value: VAULT_PREFIX + name, label: name })),
      activeValue: selectedVault ? VAULT_PREFIX + selectedVault : "",
      allowExpandAll: false,
    };
  }
  if (view === "usage") {
    return buildUsageDrawerModel({
      accounts: usageAccounts,
      selectedLab: selectedUsageLab,
      includeOverview,
    });
  }
  return buildTeamsDrawerModel({
    seats,
    selectedTeamKey,
    expanded,
    includeOverview,
  });
}

function createModalMainViewNodes(): HTMLElement[] {
  const attentionBadge = attention.length > 0 ? String(attention.length) : null;
  const ownerUnread = ownerInboxUnreadCount(inboxTeams);
  const inboxBadge = ownerUnread > 0 ? String(ownerUnread) : null;
  return RAIL_VIEWS.map(entry => {
    const item = document.createElement("m-drawer-item");
    item.setAttribute("value", modalViewId(entry.id));
    item.setAttribute("icon", entry.icon);
    if (entry.id === "attention" && attentionBadge) {
      item.setAttribute("badge", attentionBadge);
    }
    if (entry.id === "inbox" && inboxBadge) {
      item.setAttribute("badge", inboxBadge);
    }
    item.textContent = entry.label;
    return item;
  });
}

function modalActiveValue(modalModel: DrawerModel): string {
  if (view === "inbox" || view === "attention") return modalModel.activeValue;
  if (view === "teams") return selectedTeamKey ?? modalViewId("teams");
  if (view === "events") return selectedEventsTeamKey ?? modalViewId("events");
  if (view === "usage") return selectedUsageLab === null ? modalViewId("usage") : modalModel.activeValue;
  if (view === "vault") return selectedVault ? VAULT_PREFIX + selectedVault : modalViewId("vault");
  return modalViewId(view);
}

function syncDrawers(skipDrawer?: "desktop" | "modal") {
  const desktopModel = buildCurrentDrawerModel(true);
  desktopAllowExpandAll = desktopModel.allowExpandAll;
  const desktopSig = JSON.stringify([view, desktopModel.ariaLabel, desktopModel.entries]);

  if (desktopSig !== lastDesktopDrawerSig) {
    lastDesktopDrawerSig = desktopSig;
    if (skipDrawer !== "desktop") {
      desktopDrawer.setAttribute("aria-label", desktopModel.ariaLabel);
      desktopDrawer.setAttribute("value", desktopModel.activeValue);
      desktopDrawer.replaceChildren(...createDrawerEntryNodes(desktopModel.entries));
      queueMicrotask(() => {
        desktopDrawer.value = desktopModel.activeValue;
      });
    }
  } else if (skipDrawer !== "desktop") {
    desktopDrawer.setAttribute("value", desktopModel.activeValue);
    desktopDrawer.value = desktopModel.activeValue;
  }
  syncExpandAllButton();

  const modalModel = buildCurrentDrawerModel(false);
  const ownerUnread = ownerInboxUnreadCount(inboxTeams);
  const modalSig = JSON.stringify([view, attention.length, ownerUnread, modalModel.entries]);
  const modalValue = modalActiveValue(modalModel);
  if (modalSig !== lastModalDrawerSig) {
    lastModalDrawerSig = modalSig;
    if (skipDrawer !== "modal") {
      const divider = document.createElement("m-drawer-item");
      divider.setAttribute("type", "divider");
      modalDrawer.setAttribute("value", modalValue);
      modalDrawer.replaceChildren(
        ...createModalMainViewNodes(),
        divider,
        ...createDrawerEntryNodes(modalModel.entries),
      );
      queueMicrotask(() => {
        modalDrawer.value = modalValue;
      });
    }
  } else if (skipDrawer !== "modal") {
    modalDrawer.setAttribute("value", modalValue);
    modalDrawer.value = modalValue;
  }

  if (searchDialog.isOpen()) {
    searchBox.setSuggestions(buildSearchSuggestions(searchBox.getValue()));
  }
}

function clearManualCollapseForTeam(targetView: ViewId, teamKey: string) {
  const allGroups = groupProjects(seats);
  const ownerGroup = allGroups.find(group => group.teams.some(team => team.key === teamKey));
  if (ownerGroup && drawerExpandedByView[targetView].get(ownerGroup.key) === false) {
    drawerExpandedByView[targetView].delete(ownerGroup.key);
  }
}

function handleDrawerSelect(id: string) {
  const viewId = VIEW_IDS.find(candidate => modalViewId(candidate) === id);
  if (viewId) {
    setRailActive(viewId);
    void navigate(viewId);
    return;
  }

  if (id === ALL_TEAMS_VALUE) {
    setRailActive("teams");
    void navigate("teams");
    return;
  }

  if (id === INBOX_OWNER_VALUE) {
    selectedInboxSelection = { kind: "owner" };
    selectedInboxId = null;
    inboxFacetFilters = {};
    if (view !== "inbox") {
      setRailActive("inbox");
      void navigate("inbox", { inboxSelection: { kind: "owner" } });
    } else {
      emptyDetail("Select a message to read", "Read-only peek across owner inboxes.");
      scaffold.dismiss();
      syncDrawers();
      renderInbox(false);
    }
    return;
  }

  const attentionKind = parseAttentionDrawerValue(id);
  if (attentionKind) {
    attentionFilter = attentionKind;
    if (view !== "attention") {
      setRailActive("attention");
      void navigate("attention", { attentionFilter: attentionKind });
    } else {
      syncDrawers();
      renderAttention(false);
    }
    return;
  }

  if (id === EVENTS_ALL_VALUE) {
    selectedEventsTeamKey = null;
    selectedEventId = null;
    eventFilters = {};
    if (view !== "events") {
      setRailActive("events");
      void navigate("events");
    } else {
      emptyDetail("Select an event to inspect", "Live team activity, newest first.");
      scaffold.dismiss();
      syncDrawers();
      renderEvents(false);
    }
    return;
  }

  if (id.startsWith(VAULT_PREFIX)) {
    const name = id.slice(VAULT_PREFIX.length);
    setRailActive("vault");
    scaffold.dismiss();
    void navigate("vault", { vault: name });
    return;
  }

  if (id === USAGE_ALL_VALUE || id === USAGE_NO_LAB_VALUE || parseUsageLabValue(id) !== null) {
    selectedUsageLab = id === USAGE_ALL_VALUE
      ? null
      : id === USAGE_NO_LAB_VALUE
        ? USAGE_NO_LAB_VALUE
        : parseUsageLabValue(id);
    usageLabFilter = null;
    selectedUsageAccount = null;
    if (view !== "usage") {
      setRailActive("usage");
      void navigate("usage", { usageLab: selectedUsageLab });
    } else {
      scaffold.dismiss();
      syncDrawers();
      renderUsageList(usageAccounts, false);
    }
    return;
  }

  if (view === "attention") {
    // A team picked from the Inbox drawer while Attention shows opens that team's inbox.
    clearManualCollapseForTeam("inbox", id);
    setRailActive("inbox");
    void navigate("inbox", { inboxSelection: { kind: "team", teamKey: id } });
    return;
  }

  if (view === "inbox") {
    clearManualCollapseForTeam("inbox", id);
    selectedInboxSelection = { kind: "team", teamKey: id };
    selectedInboxId = null;
    inboxFacetFilters = {};
    emptyDetail("Select a message to read", "Read-only peek across seat inboxes.");
    scaffold.dismiss();
    syncDrawers();
    renderInbox(false);
    return;
  }

  if (view === "events") {
    clearManualCollapseForTeam("events", id);
    selectedEventsTeamKey = id;
    selectedEventId = null;
    eventFilters = {};
    emptyDetail("Select an event to inspect", "Live team activity, newest first.");
    scaffold.dismiss();
    syncDrawers();
    renderEvents(false);
    return;
  }

  clearManualCollapseForTeam("teams", id);
  setRailActive("teams");
  void navigate("teams", { teamKey: id });
}

function syncBackButtonVisibility(visiblePanes?: readonly string[]) {
  if (!activeBackButton) return;
  const visible = visiblePanes ?? scaffold.getVisible();
  activeBackButton.element.hidden = visible.length > 1;
}

scaffold.on("panechange", ({ visible }) => {
  syncBackButtonVisibility(visible);
});

scaffold.on("sizechange", ({ size }) => {
  moveThemeControlsToSlot(size === "compact" ? "phone" : "rail");
  modalDrawer.toggleAttribute("dense", size !== "compact");
  if (activeViewShell) {
    for (const menu of activeViewShell.filterMenus) {
      menu.toggleAttribute("dense", size !== "compact");
    }
  }
  if (size !== "compact" && size !== "medium" && modalDrawer.hasAttribute("open")) {
    modalDrawer.removeAttribute("open");
  }
});

function trackDetail<T extends Destroyable>(component: T): T {
  detailDisposers.push(component);
  return component;
}

async function getJSON<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed");
  return data as T;
}

function clearList() {
  activeViewShell?.destroy();
  activeViewShell = null;
  listBody.replaceChildren();
}

function stopSeatLog() {
  logStream?.close();
  logStream = null;
  stopLogSnapshot?.();
  stopLogSnapshot = null;
}

function stopInboxPolling() {
  if (inboxTimer !== null) {
    clearInterval(inboxTimer);
    inboxTimer = null;
  }
}

function clearDetail() {
  stopSeatLog();
  for (const component of detailDisposers) component.destroy();
  detailDisposers = [];
  activeBackButton = null;
  detail.replaceChildren();
}

function emptyDetail(title: string, supportingText = "") {
  clearDetail();
  const card = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  card.setHeader(createCardHeader({
    title,
    subtitle: supportingText || undefined,
    headingLevel: 2,
    class: "card-header--wrap",
  }));
  detail.append(card.element);
}

function addDetailBackButton(label: string) {
  const back = trackDetail(createButton({
    text: label,
    variant: "text",
    icon: ICON_BACK,
    class: "detail-back",
  }));
  back.on("click", () => scaffold.dismiss());
  activeBackButton = back;
  syncBackButtonVisibility();
  detail.append(back.element);
}

function disposeAll(list: Destroyable[]) {
  for (const item of list) item.destroy();
  list.length = 0;
}

function ensureViewShell(targetView: ViewId): ActiveViewShell {
  if (activeViewShell && activeViewShell.view === targetView) {
    return activeViewShell;
  }
  clearList();

  const headerEl = element("header", "", "pane-header");
  const titleRow = element("div", "", "pane-header-row");
  const titleEl = element("h1", "", "pane-title");
  const actionSlot = element("div", "", "view-slot");
  titleRow.append(titleEl, actionSlot);
  const notesEl = element("div", "", "view-slot");
  headerEl.append(titleRow, notice, notesEl);

  const warningsSlot = element("div", "", "view-slot");
  const filtersSlot = element("div", "", "filter-bar view-slot");
  const emptySlot = element("div", "", "view-slot");
  const listHost = element("div", "", "console-vlist");
  listHost.hidden = true;

  listBody.append(headerEl, warningsSlot, filtersSlot, emptySlot, listHost);

  const shell: ActiveViewShell = {
    view: targetView,
    headerEl,
    titleEl,
    notesEl,
    actionSlot,
    warningsSlot,
    warningsDisposers: [],
    warningsSig: "",
    filtersSlot,
    filterDisposers: [],
    filterMenus: [],
    filtersSig: "",
    emptySlot,
    emptyDisposers: [],
    emptySig: "",
    listHost,
    vlist: null,
    actionSig: "",
    actionDisposers: [],
    notesSig: "",
    destroy() {
      shell.vlist?.destroy();
      shell.vlist = null;
      disposeAll(shell.warningsDisposers);
      disposeAll(shell.filterDisposers);
      disposeAll(shell.emptyDisposers);
      disposeAll(shell.actionDisposers);
      shell.filterMenus.length = 0;
    },
  };

  activeViewShell = shell;
  return shell;
}

function updateShellHeader(
  shell: ActiveViewShell,
  title: string,
  notes: readonly string[] = [],
  action?: { key: string; render: () => { element: HTMLElement; dispose?: () => void } },
) {
  if (shell.titleEl.textContent !== title) {
    shell.titleEl.textContent = title;
  }
  const notesSig = JSON.stringify(notes);
  if (shell.notesSig !== notesSig) {
    shell.notesSig = notesSig;
    shell.notesEl.replaceChildren(...notes.map(text => element("p", text, "notice")));
  }
  const nextActionSig = action ? action.key : "";
  if (shell.actionSig !== nextActionSig) {
    shell.actionSig = nextActionSig;
    disposeAll(shell.actionDisposers);
    shell.actionSlot.replaceChildren();
    if (action) {
      const built = action.render();
      if (built.dispose) shell.actionDisposers.push({ destroy: built.dispose });
      shell.actionSlot.append(built.element);
    }
  }
}

function updateShellWarnings(
  shell: ActiveViewShell,
  messages: readonly string[],
  heading = "Warnings",
) {
  const sig = JSON.stringify([heading, messages]);
  if (shell.warningsSig === sig) return;
  shell.warningsSig = sig;
  disposeAll(shell.warningsDisposers);
  shell.warningsSlot.replaceChildren();
  if (!messages.length) return;
  const card = createCard({
    variant: "filled",
    fullWidth: true,
    class: "alert-card",
    aria: { role: "alert" },
  });
  shell.warningsDisposers.push(card);
  card.setHeader(createCardHeader({
    title: heading,
    subtitle: messages.length === 1 ? "1 source issue" : messages.length + " source issues",
    icon: ICON_ATTENTION,
    headingLevel: 3,
    class: "card-header--wrap",
  }));
  const list = element("div", "", "alert-list");
  for (const message of messages) {
    list.append(element("p", message, "alert-item"));
  }
  card.addContent(createCardContent({ children: [list] }));
  shell.warningsSlot.append(card.element);
}

function showShellEmpty(
  shell: ActiveViewShell,
  options: { loadingLabel?: string; title: string; subtitle?: string },
) {
  shell.vlist?.destroy();
  shell.vlist = null;
  shell.listHost.hidden = true;
  shell.listHost.replaceChildren();

  const sig = JSON.stringify(options);
  if (shell.emptySig === sig) return;
  shell.emptySig = sig;
  disposeAll(shell.emptyDisposers);
  shell.emptySlot.replaceChildren();

  const stack = element("div", "", "card-stack");
  if (options.loadingLabel) {
    const progress = createProgress({
      variant: "linear",
      indeterminate: true,
      ariaLabel: options.loadingLabel,
    });
    shell.emptyDisposers.push(progress);
    stack.append(progress.element);
  }
  const card = createCard({ variant: "outlined", fullWidth: true });
  shell.emptyDisposers.push(card);
  card.setHeader(createCardHeader({
    title: options.title,
    subtitle: options.subtitle,
    headingLevel: 3,
    class: "card-header--wrap",
  }));
  stack.append(card.element);
  shell.emptySlot.append(stack);
}

function clearShellEmpty(shell: ActiveViewShell) {
  if (shell.emptySig !== "") {
    shell.emptySig = "";
    disposeAll(shell.emptyDisposers);
    shell.emptySlot.replaceChildren();
  }
  shell.listHost.hidden = false;
}

type FacetMenuFilterConfig = {
  id: string;
  label: string;
  allLabel: string;
  value: string | null;
  options: readonly NamedOption[];
  onChange: (value: string | null) => void;
};

let filterChipSeq = 0;

function updateShellFilters(
  shell: ActiveViewShell,
  config: {
    primary?: {
      chips: ChipConfig[];
      onChange: (value: string) => void;
    };
    facets: readonly FacetMenuFilterConfig[];
    hasActiveSecondary: boolean;
    onClearSecondary: () => void;
  },
) {
  const visibleFacets = config.facets.filter(
    facet => facet.options.length > 1 || facet.value !== null,
  );
  const sig = JSON.stringify({
    primary: config.primary?.chips.map(c => [c.value, c.label, c.selected]) ?? null,
    facets: visibleFacets.map(f => [f.id, f.label, f.value, f.options]),
    clear: config.hasActiveSecondary,
  });
  if (shell.filtersSig === sig) return;
  shell.filtersSig = sig;

  disposeAll(shell.filterDisposers);
  shell.filterMenus.length = 0;
  shell.filtersSlot.replaceChildren();

  if (!config.primary && visibleFacets.length === 0 && !config.hasActiveSecondary) {
    return;
  }

  if (config.primary && config.primary.chips.length > 0) {
    const set = createChips({
      chips: config.primary.chips,
      multiSelect: false,
      selectionRequired: true,
      onChange: event => {
        if (typeof event.value === "string") config.primary!.onChange(event.value);
      },
    });
    shell.filterDisposers.push(set);
    const primary = element("div", "", "primary-filters");
    primary.append(set.element);
    shell.filtersSlot.append(primary);
  }

  const compact = scaffold.getSize() === "compact";
  for (const facet of visibleFacets) {
    const activeOption = facet.value !== null
      ? facet.options.find(opt => opt.value === facet.value)
      : undefined;
    const chipLabel = activeOption ? facet.label + ": " + activeOption.label : facet.label;
    const anchorId = "filter-chip-" + facet.id + "-" + (++filterChipSeq);

    const chip = createFilterChip({
      label: chipLabel,
      selected: facet.value !== null,
      trailingIcon: ICON_ARROW_DROP_DOWN,
      onChange: () => {
        chip.setSelected(facet.value !== null);
      },
    });
    chip.action.id = anchorId;
    chip.action.setAttribute("aria-haspopup", "menu");
    chip.action.setAttribute("aria-expanded", "false");

    const menu = document.createElement("m-menu");
    menu.setAttribute("anchor", anchorId);
    menu.setAttribute("position", "bottom-start");
    menu.setAttribute("aria-label", facet.label + " filter");
    menu.setAttribute("max-height", "min(60dvh, 360px)");
    menu.toggleAttribute("dense", !compact);
    menu.anchor = chip.action;

    const allItem = document.createElement("m-menu-item");
    allItem.setAttribute("value", "__all__");
    allItem.setAttribute("label", facet.allLabel);
    if (facet.value === null) allItem.setAttribute("icon", ICON_CHECK);
    menu.append(allItem);

    for (const option of facet.options) {
      const item = document.createElement("m-menu-item");
      item.setAttribute("value", "v:" + option.value);
      item.setAttribute("label", option.label);
      if (facet.value === option.value) item.setAttribute("icon", ICON_CHECK);
      menu.append(item);
    }

    menu.addEventListener("open", event => {
      if (event.target !== menu) return;
      for (const other of shell.filterMenus) {
        if (other !== menu && other.hasAttribute("open")) other.hide();
      }
      chip.action.setAttribute("aria-expanded", "true");
    });

    menu.addEventListener("close", event => {
      if (event.target !== menu) return;
      chip.action.setAttribute("aria-expanded", "false");
    });

    menu.addEventListener("select", event => {
      const raw = (event as CustomEvent<{ value?: string }>).detail?.value ?? "";
      if (raw === "__all__") {
        facet.onChange(null);
      } else if (raw.startsWith("v:")) {
        facet.onChange(raw.slice(2));
      }
    });

    shell.filterMenus.push(menu);
    shell.filterDisposers.push(chip, {
      destroy() {
        if (menu.hasAttribute("open")) menu.hide();
        menu.remove();
      },
    });
    shell.filtersSlot.append(chip.element, menu);
  }

  if (config.hasActiveSecondary) {
    const clearChip = createAssistChip({
      label: "Clear",
      onClick: () => config.onClearSecondary(),
    });
    shell.filterDisposers.push(clearChip);
    shell.filtersSlot.append(clearChip.element);
  }
}

function formatWarning(warning: StatusWarning): string {
  const label = warning.team ? warning.team + " (" + warning.machine + ")" : warning.machine;
  return label + " — " + warning.message;
}

function formatInboxWarning(warning: InboxWarning): string {
  return warning.team + " (" + warning.machine + ") " + warning.address + " — " + warning.message;
}

function seatStateIconPath(state: string): string {
  const normalized = state.trim().toLowerCase();
  if (normalized === "failed") return PATH_ERROR;
  if (normalized === "blocked" || normalized === "out of quota") return PATH_ATTENTION;
  if (normalized === "working") return PATH_BOLT;
  return PATH_PERSON;
}

function seatStateIcon(state: string): string {
  const normalized = state.trim().toLowerCase();
  if (normalized === "failed") return ICON_ERROR;
  if (normalized === "blocked" || normalized === "out of quota") return ICON_ATTENTION;
  if (normalized === "working") return ICON_BOLT;
  return ICON_PERSON;
}

function attentionIconPath(kind: AttentionItem["kind"]): string {
  if (kind === "failed") return PATH_ERROR;
  if (kind === "alarm") return PATH_ATTENTION;
  if (kind === "idle_waiting") return PATH_HOURGLASS;
  if (kind === "owner_inbox") return PATH_INBOX;
  return PATH_MAIL;
}

function updateAttentionBadge() {
  const attentionItem = railItemMap.get("attention");
  if (!attentionItem) return;
  if (attention.length > 0) {
    attentionItem.setAttribute("badge", String(attention.length));
    attentionItem.setAttribute(
      "badge-label",
      attention.length === 1 ? "1 item needs attention" : attention.length + " items need attention",
    );
  } else {
    attentionItem.removeAttribute("badge");
    attentionItem.removeAttribute("badge-label");
  }
}

function renderAttention(preserveScroll = true) {
  syncRoute();
  const shell = ensureViewShell("attention");
  updateShellHeader(shell, "Attention", [remoteAlarmsNote]);
  updateShellWarnings(shell, [
    ...warnings.map(formatWarning),
    ...(eventsError ? ["local events stream — " + eventsError] : []),
  ]);

  if (!attentionLoaded && !attentionUnavailable && !attention.length) {
    updateShellFilters(shell, {
      facets: [],
      hasActiveSecondary: false,
      onClearSecondary: () => {},
    });
    showShellEmpty(shell, {
      loadingLabel: "Checking seats and alarms",
      title: "Checking seats and alarms…",
    });
    return;
  }

  if (!attention.length) {
    updateShellFilters(shell, {
      facets: [],
      hasActiveSecondary: false,
      onClearSecondary: () => {},
    });
    const message = attentionUnavailable
      ? "Attention data is unavailable."
      : warnings.length || eventsError
        ? "No issues found in the available data."
        : "Nothing needs attention right now.";
    showShellEmpty(shell, { title: message });
    return;
  }

  const urgentCount = attention.filter(i => i.kind === "failed" || i.kind === "alarm").length;
  const idleWaitingCount = attention.filter(i => i.kind === "idle_waiting").length;
  const waitingCount = attention.filter(i => i.kind === "waiting").length;
  const ownerInboxCount = attention.filter(i => i.kind === "owner_inbox").length;
  const kindCounts: Array<{ key: Exclude<AttentionFilter, "all">; label: string; count: number }> = [
    { key: "urgent", label: "Failures & alarms", count: urgentCount },
    { key: "idle_waiting", label: "Idle with work waiting", count: idleWaitingCount },
    { key: "waiting", label: "Messages waiting", count: waitingCount },
    { key: "owner_inbox", label: "Owner messages waiting", count: ownerInboxCount },
  ];
  const populatedKinds = kindCounts.filter(k => k.count > 0);
  const options = attentionFilterOptions(attention, seats);
  const hasSecondary = Boolean(
    attentionFacetFilters.machine ||
    attentionFacetFilters.teamKey ||
    attentionFacetFilters.lab ||
    attentionFacetFilters.state ||
    attentionFacetFilters.role,
  );

  updateShellFilters(shell, {
    primary: populatedKinds.length > 1
      ? {
          chips: [
            {
              type: "filter",
              label: "All (" + attention.length + ")",
              value: "all",
              selected: attentionFilter === "all",
            },
            ...populatedKinds.map(entry => ({
              type: "filter" as const,
              label: entry.label + " (" + entry.count + ")",
              value: entry.key,
              selected: attentionFilter === entry.key,
            })),
          ],
          onChange: value => {
            attentionFilter = value as AttentionFilter;
            syncDrawers();
            renderAttention(false);
          },
        }
      : undefined,
    facets: [
      {
        id: "att-machine",
        label: "Machine",
        allLabel: "All machines",
        value: attentionFacetFilters.machine ?? null,
        options: options.machines.map(m => ({ value: m, label: m })),
        onChange: value => {
          attentionFacetFilters = { ...attentionFacetFilters, machine: value };
          renderAttention(false);
        },
      },
      {
        id: "att-team",
        label: "Team",
        allLabel: "All teams",
        value: attentionFacetFilters.teamKey ?? null,
        options: options.teams,
        onChange: value => {
          attentionFacetFilters = { ...attentionFacetFilters, teamKey: value };
          renderAttention(false);
        },
      },
      {
        id: "att-lab",
        label: "Lab",
        allLabel: "All labs",
        value: attentionFacetFilters.lab ?? null,
        options: options.labs.map(l => ({ value: l, label: l })),
        onChange: value => {
          attentionFacetFilters = { ...attentionFacetFilters, lab: value };
          renderAttention(false);
        },
      },
      {
        id: "att-state",
        label: "State",
        allLabel: "All states",
        value: attentionFacetFilters.state ?? null,
        options: options.states.map(s => ({ value: s, label: s })),
        onChange: value => {
          attentionFacetFilters = { ...attentionFacetFilters, state: value };
          renderAttention(false);
        },
      },
      {
        id: "att-role",
        label: "Role",
        allLabel: "All roles",
        value: attentionFacetFilters.role ?? null,
        options: options.roles.map(r => ({ value: r, label: r })),
        onChange: value => {
          attentionFacetFilters = { ...attentionFacetFilters, role: value };
          renderAttention(false);
        },
      },
    ],
    hasActiveSecondary: hasSecondary,
    onClearSecondary: () => {
      attentionFacetFilters = {};
      renderAttention(false);
    },
  });

  const rows = buildAttentionListItems(attention, seats, {
    kind: attentionFilter,
    ...attentionFacetFilters,
  });

  if (!rows.length) {
    const chosen = kindCounts.find(k => k.key === attentionFilter);
    showShellEmpty(shell, {
      title: hasSecondary
        ? "No attention items match these filters."
        : chosen
          ? "No " + chosen.label.toLowerCase() + " right now."
          : "Nothing needs attention right now.",
    });
    return;
  }

  clearShellEmpty(shell);
  const selectedKey = selected ? seatKey(selected) : null;
  const matchedRowId = selectedKey
    ? rows.find(row => row.seatKey === selectedKey)?.id ?? null
    : null;

  if (shell.vlist) {
    shell.vlist.setItems(rows, { preserveScroll });
    shell.vlist.setSelected(matchedRowId);
    return;
  }

  shell.vlist = createManagedGroupedList<AttentionListRow>({
    container: shell.listHost,
    scrollKey: listScrollKey,
    ariaLabel: "Attention",
    items: rows,
    estimatedHeight: 88,
    initialSelectedId: matchedRowId,
    renderItem: (row, _index, state) => {
      const { item } = row;
      return buildMaterialRowElement({
        selected: state.selected,
        leadingPath: attentionIconPath(item.kind),
        headline: item.seat ? nameOf(item.team, item.seat) + " · " + item.team : item.team,
        overline: [
          item.lab ?? "unknown",
          item.since ? "since " + new Date(item.since).toLocaleString() : "since unknown",
        ].join(" · "),
        supportingText: item.what,
        trailingText: item.waiting > 0 ? item.waiting + " waiting" : undefined,
      });
    },
    onSelect: row => {
      const { item } = row;
      if (item.kind === "owner_inbox") {
        setRailActive("inbox");
        void navigate("inbox", { inboxSelection: { kind: "owner" } });
        return;
      }
      if (!row.seatKey) return;
      const seatRow = seats.find(seat => seatKey(seat) === row.seatKey);
      if (seatRow) showSeat(seatRow);
    },
  });
}

function renderTeams(preserveScroll = true) {
  syncRoute();
  const shell = ensureViewShell("teams");
  const allGroups = groupTeams(seats);

  if (selectedTeamKey !== null) {
    const chosenGroup = allGroups.find(group => group.key === selectedTeamKey);
    const showAllAction = {
      key: "teams-show-all",
      render: () => {
        const btn = createButton({ text: "All teams", variant: "text", size: "xs" });
        btn.on("click", () => {
          void navigate("teams");
        });
        return { element: btn.element, dispose: () => btn.destroy() };
      },
    };

    if (!chosenGroup) {
      updateShellHeader(shell, "Team", [], showAllAction);
      updateShellWarnings(shell, warnings.map(formatWarning));
      updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
      showShellEmpty(shell, {
        title: seats.length ? "Selected team is not currently available." : "Loading team…",
      });
      return;
    }

    const project = chosenGroup.seats.find(seat => seat.project !== null)?.project ?? null;
    updateShellHeader(
      shell,
      chosenGroup.team + " · " + chosenGroup.machine,
      ["Project: " + (project ?? "Unassigned")],
      showAllAction,
    );
    updateShellWarnings(shell, warnings.map(formatWarning));

    const teamSeats = chosenGroup.seats;
    const options = seatFilterOptions(teamSeats);
    const hasSecondary = Boolean(seatFilters.lab || seatFilters.state || seatFilters.role);
    updateShellFilters(shell, {
      facets: [
        {
          id: "seat-lab",
          label: "Lab",
          allLabel: "All labs",
          value: seatFilters.lab ?? null,
          options: options.labs.map(l => ({ value: l, label: l })),
          onChange: value => {
            seatFilters = { ...seatFilters, lab: value };
            renderTeams(false);
          },
        },
        {
          id: "seat-state",
          label: "State",
          allLabel: "All states",
          value: seatFilters.state ?? null,
          options: options.states.map(s => ({ value: s, label: s })),
          onChange: value => {
            seatFilters = { ...seatFilters, state: value };
            renderTeams(false);
          },
        },
        {
          id: "seat-role",
          label: "Role",
          allLabel: "All roles",
          value: seatFilters.role ?? null,
          options: options.roles.map(r => ({ value: r, label: r })),
          onChange: value => {
            seatFilters = { ...seatFilters, role: value };
            renderTeams(false);
          },
        },
      ],
      hasActiveSecondary: hasSecondary,
      onClearSecondary: () => {
        seatFilters = {};
        renderTeams(false);
      },
    });

    const rows = buildSeatListItems(teamSeats, {
      lab: seatFilters.lab,
      state: seatFilters.state,
      role: seatFilters.role,
    });
    mountSeatsVList(shell, rows, preserveScroll, hasSecondary);
    return;
  }

  updateShellHeader(shell, "agents", [], agentsGroupedAction());
  updateShellWarnings(shell, warnings.map(formatWarning));

  if (!seats.length) {
    updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
    showShellEmpty(shell, {
      title: warnings.length ? "No teams available from reachable sources." : "No TeamCLI 1.0 seats found.",
    });
    return;
  }

  const options = seatFilterOptions(seats);
  if (seatFilters.machine && !options.machines.includes(seatFilters.machine)) {
    seatFilters = { ...seatFilters, machine: null };
  }
  const hasSecondary = Boolean(
    seatFilters.teamKey ||
    seatFilters.lab ||
    seatFilters.state ||
    seatFilters.role,
  );

  updateShellFilters(shell, {
    primary: options.machines.length > 1
      ? {
          chips: [
            {
              type: "filter",
              label: "All (" + seats.length + ")",
              value: "all",
              selected: !seatFilters.machine,
            },
            ...options.machines.map(machine => {
              const count = seats.filter(seat => seat.machine === machine).length;
              return {
                type: "filter" as const,
                label: machine + " (" + count + ")",
                value: machine,
                selected: seatFilters.machine === machine,
              };
            }),
          ],
          onChange: value => {
            seatFilters = { ...seatFilters, machine: value === "all" ? null : value };
            renderTeams(false);
          },
        }
      : undefined,
    facets: [
      {
        id: "seat-team",
        label: "Team",
        allLabel: "All teams",
        value: seatFilters.teamKey ?? null,
        options: options.teams,
        onChange: value => {
          seatFilters = { ...seatFilters, teamKey: value };
          renderTeams(false);
        },
      },
      {
        id: "seat-lab",
        label: "Lab",
        allLabel: "All labs",
        value: seatFilters.lab ?? null,
        options: options.labs.map(l => ({ value: l, label: l })),
        onChange: value => {
          seatFilters = { ...seatFilters, lab: value };
          renderTeams(false);
        },
      },
      {
        id: "seat-state",
        label: "State",
        allLabel: "All states",
        value: seatFilters.state ?? null,
        options: options.states.map(s => ({ value: s, label: s })),
        onChange: value => {
          seatFilters = { ...seatFilters, state: value };
          renderTeams(false);
        },
      },
      {
        id: "seat-role",
        label: "Role",
        allLabel: "All roles",
        value: seatFilters.role ?? null,
        options: options.roles.map(r => ({ value: r, label: r })),
        onChange: value => {
          seatFilters = { ...seatFilters, role: value };
          renderTeams(false);
        },
      },
    ],
    hasActiveSecondary: hasSecondary,
    onClearSecondary: () => {
      seatFilters = { machine: seatFilters.machine ?? null };
      renderTeams(false);
    },
  });

  const grouped = buildSeatListItems(seats, seatFilters);
  const rows = seatsGrouped ? grouped : flattenSeatRows(grouped);
  mountSeatsVList(shell, rows, preserveScroll, hasSecondary || Boolean(seatFilters.machine));
}

// The agents list uses material's M3 two-line items:
//   (state icon)  Name · role                     3m
//                 done · Claude Opus 5.5 high
// Density -2 (material's option): 72px - 8px.
const AGENT_LIST_DENSITY = -2;
const AGENT_ROW_HEIGHT = 72 + 4 * AGENT_LIST_DENSITY;
const AGENT_SUBHEADER_HEIGHT = 44;
const PATH_CHECK_CIRCLE = "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z";
const PATH_CIRCLE_OUTLINE = "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z";

/** One small circular progress per working seat, kept across row renders and pruned on each mount. */
const agentProgress = new Map<string, ReturnType<typeof createProgress>>();

function agentWorkingIcon(key: string): HTMLElement {
  let progress = agentProgress.get(key);
  if (!progress) {
    progress = createProgress({ variant: "circular", indeterminate: true, size: 20, ariaLabel: "Working" });
    agentProgress.set(key, progress);
  }
  return progress.element;
}

function pruneAgentProgress(workingKeys: Set<string>) {
  for (const [key, progress] of agentProgress) {
    if (workingKeys.has(key)) continue;
    progress.destroy();
    agentProgress.delete(key);
  }
}

function agentStateKind(state: string): "done" | "idle" | "working" | "failed" | "other" {
  const normalized = state.trim().toLowerCase();
  if (normalized === "done") return "done";
  if (normalized === "idle") return "idle";
  if (normalized === "working") return "working";
  if (normalized === "failed" || normalized === "blocked" || normalized === "out of quota") return "failed";
  return "other";
}

function agentStateIcon(seat: Seat, kind: ReturnType<typeof agentStateKind>): HTMLElement {
  const icon = document.createElement("span");
  icon.className = "seat-state seat-state--" + kind;
  if (kind === "working") {
    icon.append(agentWorkingIcon(seatKey(seat)));
  } else {
    icon.append(createSvgIcon(kind === "done" ? PATH_CHECK_CIRCLE : kind === "failed" ? PATH_ERROR : PATH_CIRCLE_OUTLINE));
  }
  return icon;
}

function buildAgentRow(seat: Seat, isSelected: boolean): HTMLElement {
  const kind = agentStateKind(seat.state);
  const metaText = [seatModelLabel(seat), seat.waiting > 0 ? seat.waiting + " waiting" : ""].filter(Boolean).join(" · ");
  const since = shortSince(seat.since);
  const row = renderListRow({
    lines: 2,
    selected: isSelected,
    headline: seat.role ? seatLabel(seat) + " · " + seat.role : seatLabel(seat),
    supportingText: metaText ? seat.state + " · " + metaText : seat.state,
    leading: { type: "icon", content: agentStateIcon(seat, kind) },
    trailing: since ? { type: "text", content: since } : undefined,
  });
  // The state word keeps its colour: material wrote the supporting line as text; split off the word.
  const supporting = row.querySelector(".mtrl-list__supporting");
  if (supporting) {
    const word = element("span", seat.state, "seat-state seat-state--" + kind);
    supporting.replaceChildren(word, metaText ? " · " + metaText : "");
  }
  row.title = [seat.seat + "@" + seat.team, seat.role, seat.state, seatModelLabel(seat),
    seat.since ? "since " + new Date(seat.since).toLocaleString() : ""].filter(Boolean).join(" · ");
  return row;
}

function buildAgentSubheader(label: string, meta: string | undefined): HTMLElement {
  return renderListRow({ kind: "subheader", headline: meta ? label + " · " + meta : label });
}

let seatsGrouped = localStorage.getItem("console.agents.grouped") !== "flat";

/** The "agents" header action: grouped by team, or one flat list. */
function agentsGroupedAction() {
  return {
    key: "agents-grouped-" + (seatsGrouped ? "on" : "off"),
    render: () => {
      const btn = createButton({ text: seatsGrouped ? "grouped" : "flat", variant: "text", size: "xs" });
      btn.element.setAttribute("aria-label", seatsGrouped ? "Grouped by team; show one flat list" : "Flat list; group by team");
      btn.on("click", () => {
        seatsGrouped = !seatsGrouped;
        localStorage.setItem("console.agents.grouped", seatsGrouped ? "grouped" : "flat");
        renderTeams(false);
      });
      return { element: btn.element, dispose: () => btn.destroy() };
    },
  };
}

/** Flat mode keeps the list's one quiet header: every seat under "All agents". */
function flattenSeatRows(rows: SeatListRow[]): SeatListRow[] {
  const meta = rows.length === 1 ? "1 seat" : rows.length + " seats";
  return rows.map(row => ({ ...row, groupKey: "all", groupLabel: "All agents", groupMeta: meta, hasFailed: false }));
}

function mountSeatsVList(
  shell: ActiveViewShell,
  rows: SeatListRow[],
  preserveScroll: boolean,
  hasActiveFilter: boolean,
) {
  if (!rows.length) {
    showShellEmpty(shell, {
      title: hasActiveFilter ? "No seats match these filters." : "No TeamCLI 1.0 seats found.",
    });
    return;
  }

  clearShellEmpty(shell);
  const selectedKey = selected ? seatKey(selected) : null;
  const matchedId = selectedKey && rows.some(row => row.id === selectedKey) ? selectedKey : null;
  pruneAgentProgress(new Set(rows.filter(row => agentStateKind(row.seat.state) === "working").map(row => seatKey(row.seat))));

  if (shell.vlist) {
    shell.vlist.setItems(rows, { preserveScroll });
    shell.vlist.setSelected(matchedId);
    return;
  }

  // Material's list density option, on the list host only.
  shell.listHost.style.setProperty("--mtrl-density", String(AGENT_LIST_DENSITY));
  shell.vlist = createManagedGroupedList<SeatListRow>({
    container: shell.listHost,
    scrollKey: listScrollKey,
    ariaLabel: "Seats",
    items: rows,
    estimatedHeight: AGENT_ROW_HEIGHT,
    headerHeight: AGENT_SUBHEADER_HEIGHT,
    headerTemplate: (label, meta) => buildAgentSubheader(label, meta),
    initialSelectedId: matchedId,
    renderItem: (row, _index, state) => buildAgentRow(row.seat, state.selected),
    onSelect: row => {
      showSeat(row.seat);
    },
  });
}

function formatInboxState(state: InboxMessage["state"]): string {
  if (state === "needs_action") return "Needs action";
  if (state === "unread_notice") return "Unread notice";
  if (state === "answered") return "Answered";
  return "Read or handled";
}

function inboxStateIconPath(state: InboxMessage["state"]): string {
  if (state === "needs_action") return PATH_ATTENTION;
  if (state === "unread_notice") return PATH_MAIL;
  if (state === "answered") return PATH_CHECK_24;
  return PATH_INBOX;
}

function inboxStateIcon(state: InboxMessage["state"]): string {
  if (state === "needs_action") return ICON_ATTENTION;
  if (state === "unread_notice") return ICON_MAIL;
  if (state === "answered") return ICON_CHECK;
  return ICON_INBOX;
}

function showInboxMessage(
  teamInbox: TeamInbox,
  sectionLabel: string,
  message: InboxMessage,
  messageId: string,
) {
  selected = null;
  selectedInboxId = messageId;
  queueMicrotask(() => syncRoute());
  clearDetail();
  addDetailBackButton("Back to inbox");

  const card = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  card.setHeader(createCardHeader({
    title: inboxTitle(message),
    subtitle: teamInbox.team + " · " + teamInbox.machine + " · " + sectionLabel,
    icon: inboxStateIcon(message.state),
    headingLevel: 2,
    class: "card-header--wrap",
  }));

  const metaItems: ListItem[] = [
    {
      id: "state",
      overline: "Status",
      headline: [
        formatInboxState(message.state),
        message.kind,
        message.id !== null ? "#" + String(message.id) : null,
      ].filter(Boolean).join(" · "),
      lines: 2,
    },
    {
      id: "time",
      overline: "Time",
      headline: message.at ? new Date(message.at).toLocaleString() : "Time unknown",
      supportingText: message.replyTo ? "Reply to " + message.replyTo : undefined,
      lines: message.replyTo ? 3 : 2,
    },
  ];
  const metaList = trackDetail(createList({
    items: metaItems,
    trackSelection: false,
    ariaLabel: "Message details",
    class: "list--wrap",
  }));

  const divider = trackDetail(createDivider());
  const body = element("pre", message.text || "(empty message)", "log-output");
  body.setAttribute("aria-label", "Message text");

  const contentWrap = element("div", "", "log-card-body");
  contentWrap.append(metaList.element, divider.element, body);
  card.addContent(createCardContent({ children: [contentWrap] }));
  detail.append(card.element);
  scaffold.show("detail");
}

function renderInbox(preserveScroll = true) {
  syncRoute();
  const shell = ensureViewShell("inbox");
  const windowNoteText = "Counts reflect " + inboxWindowLabel + ".";

  if (selectedInboxSelection.kind === "team") {
    const { teamKey } = selectedInboxSelection;
    const chosenTeam = inboxTeams.find(team => team.key === teamKey);
    const chosenSeatTeam = groupTeams(seats).find(group => group.key === teamKey);
    const title = chosenTeam
      ? chosenTeam.team + " · " + chosenTeam.machine
      : chosenSeatTeam
        ? chosenSeatTeam.team + " · " + chosenSeatTeam.machine
        : "Team inbox";
    const project = chosenSeatTeam?.seats.find(seat => seat.project !== null)?.project ?? null;
    updateShellHeader(
      shell,
      title,
      project ? ["Project: " + project, windowNoteText] : [windowNoteText],
    );

    const targetTeam = chosenTeam ?? chosenSeatTeam;
    const teamWarnings = targetTeam
      ? inboxWarnings.filter(
          w => w.machine === targetTeam.machine && w.team === targetTeam.team && !w.address.startsWith("team@"),
        )
      : [];
    updateShellWarnings(shell, teamWarnings.map(formatInboxWarning));

    if (!inboxLoaded && !inboxUnavailable && !chosenTeam) {
      updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
      showShellEmpty(shell, { loadingLabel: "Loading inbox", title: "Loading inbox…" });
      return;
    }

    if (!chosenTeam) {
      updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
      showShellEmpty(shell, {
        title: inboxUnavailable ? "Inbox data is unavailable." : "No inbox data available for this team.",
      });
      return;
    }

    const seatWaitingTotal = teamSeatInboxUnreadCount(chosenTeam);
    const allTeamRows = buildInboxListItems({
      seats,
      inboxTeams,
      selection: { kind: "team", teamKey },
    });
    const options = inboxFilterOptions(allTeamRows);
    const hasSecondary = Boolean(inboxFacetFilters.lab || inboxFacetFilters.role);
    const primaryValue: InboxFilter = inboxFilter === "waiting" || inboxFilter === "answered" ? inboxFilter : "all";

    updateShellFilters(shell, {
      primary: {
        chips: [
          { type: "filter", label: "All", value: "all", selected: primaryValue === "all" && inboxFilter === "all" },
          {
            type: "filter",
            label: "Waiting (" + seatWaitingTotal + ")",
            value: "waiting",
            selected: inboxFilter === "waiting",
          },
          { type: "filter", label: "Answered", value: "answered", selected: inboxFilter === "answered" },
        ],
        onChange: value => {
          inboxFilter = value as InboxStateFilter;
          renderInbox(false);
        },
      },
      facets: [
        {
          id: "inbox-state",
          label: "State",
          allLabel: "All states",
          value: inboxFilter === "needs_action" || inboxFilter === "unread_notice" || inboxFilter === "answered" || inboxFilter === "handled"
            ? inboxFilter
            : null,
          options: options.states.map(state => ({ value: state, label: formatInboxState(state) })),
          onChange: value => {
            inboxFilter = (value as InboxMessageState | null) ?? "all";
            renderInbox(false);
          },
        },
        {
          id: "inbox-lab",
          label: "Lab",
          allLabel: "All labs",
          value: inboxFacetFilters.lab ?? null,
          options: options.labs.map(l => ({ value: l, label: l })),
          onChange: value => {
            inboxFacetFilters = { ...inboxFacetFilters, lab: value };
            renderInbox(false);
          },
        },
        {
          id: "inbox-role",
          label: "Role",
          allLabel: "All roles",
          value: inboxFacetFilters.role ?? null,
          options: options.roles.map(r => ({ value: r, label: r })),
          onChange: value => {
            inboxFacetFilters = { ...inboxFacetFilters, role: value };
            renderInbox(false);
          },
        },
      ],
      hasActiveSecondary: hasSecondary,
      onClearSecondary: () => {
        inboxFacetFilters = {};
        renderInbox(false);
      },
    });

    const rows = buildInboxListItems({
      seats,
      inboxTeams,
      selection: { kind: "team", teamKey },
      filters: {
        state: inboxFilter,
        lab: inboxFacetFilters.lab,
        role: inboxFacetFilters.role,
      },
    });

    mountInboxVList(
      shell,
      rows,
      preserveScroll,
      chosenTeam.seats.length
        ? inboxFilter === "all" && !hasSecondary
          ? "No recent messages."
          : "No seat inbox messages match this filter."
        : "No seat inboxes found for this team.",
      chosenTeam.team + " seat inboxes",
    );
    return;
  }

  updateShellHeader(shell, "Owner inbox", [windowNoteText]);
  const ownerWarnings = inboxWarnings.filter(w => w.address.startsWith("team@"));
  updateShellWarnings(shell, ownerWarnings.map(formatInboxWarning));

  if (!inboxLoaded && !inboxUnavailable && !inboxTeams.length) {
    updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
    showShellEmpty(shell, { loadingLabel: "Loading inbox", title: "Loading inbox…" });
    return;
  }

  if (!inboxTeams.length) {
    updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
    showShellEmpty(shell, {
      title: inboxUnavailable
        ? "Inbox data is unavailable."
        : ownerWarnings.length
          ? "No owner inbox messages available from reachable teams."
          : "No teams found.",
    });
    return;
  }

  const ownerWaitingAll = ownerInboxUnreadCount(inboxTeams);
  const allOwnerRows = buildInboxListItems({
    seats,
    inboxTeams,
    selection: { kind: "owner" },
  });
  const options = inboxFilterOptions(allOwnerRows);
  const hasSecondary = Boolean(inboxFacetFilters.machine || inboxFacetFilters.teamKey);

  updateShellFilters(shell, {
    primary: {
      chips: [
        { type: "filter", label: "All", value: "all", selected: inboxFilter === "all" },
        {
          type: "filter",
          label: "Waiting (" + ownerWaitingAll + ")",
          value: "waiting",
          selected: inboxFilter === "waiting",
        },
        { type: "filter", label: "Answered", value: "answered", selected: inboxFilter === "answered" },
      ],
      onChange: value => {
        inboxFilter = value as InboxStateFilter;
        renderInbox(false);
      },
    },
    facets: [
      {
        id: "owner-machine",
        label: "Machine",
        allLabel: "All machines",
        value: inboxFacetFilters.machine ?? null,
        options: options.machines.map(m => ({ value: m, label: m })),
        onChange: value => {
          inboxFacetFilters = { ...inboxFacetFilters, machine: value };
          renderInbox(false);
        },
      },
      {
        id: "owner-team",
        label: "Team",
        allLabel: "All teams",
        value: inboxFacetFilters.teamKey ?? null,
        options: options.teams,
        onChange: value => {
          inboxFacetFilters = { ...inboxFacetFilters, teamKey: value };
          renderInbox(false);
        },
      },
      {
        id: "owner-state",
        label: "State",
        allLabel: "All states",
        value: inboxFilter === "needs_action" || inboxFilter === "unread_notice" || inboxFilter === "answered" || inboxFilter === "handled"
          ? inboxFilter
          : null,
        options: options.states.map(state => ({ value: state, label: formatInboxState(state) })),
        onChange: value => {
          inboxFilter = (value as InboxMessageState | null) ?? "all";
          renderInbox(false);
        },
      },
    ],
    hasActiveSecondary: hasSecondary,
    onClearSecondary: () => {
      inboxFacetFilters = {};
      renderInbox(false);
    },
  });

  const rows = buildInboxListItems({
    seats,
    inboxTeams,
    selection: { kind: "owner" },
    filters: {
      state: inboxFilter,
      machine: inboxFacetFilters.machine,
      teamKey: inboxFacetFilters.teamKey,
    },
  });

  mountInboxVList(
    shell,
    rows,
    preserveScroll,
    inboxFilter === "all" && !hasSecondary
      ? "No recent owner inbox messages."
      : "No owner inbox messages match this filter.",
    "Owner inbox",
  );
}

function mountInboxVList(
  shell: ActiveViewShell,
  rows: InboxListRow[],
  preserveScroll: boolean,
  emptyTitle: string,
  ariaLabel: string,
) {
  if (!rows.length) {
    showShellEmpty(shell, { title: emptyTitle });
    return;
  }

  clearShellEmpty(shell);
  // A message named in the URL opens once its row is here.
  const restoredRow = takePendingSelection("inbox", rows);
  if (restoredRow) {
    selectedInboxId = restoredRow.id;
    queueMicrotask(() => showInboxMessage(restoredRow.teamInbox, restoredRow.sectionLabel, restoredRow.message, restoredRow.id));
  }
  const matchedId = selectedInboxId && rows.some(row => row.id === selectedInboxId)
    ? selectedInboxId
    : null;

  if (shell.vlist) {
    shell.vlist.setItems(rows, { preserveScroll });
    shell.vlist.setSelected(matchedId);
    return;
  }

  shell.vlist = createManagedGroupedList<InboxListRow>({
    container: shell.listHost,
    scrollKey: listScrollKey,
    ariaLabel,
    items: rows,
    estimatedHeight: 92,
    initialSelectedId: matchedId,
    renderItem: (row, _index, state) => {
      const msg = row.message;
      return buildMaterialRowElement({
        selected: state.selected,
        leadingPath: inboxStateIconPath(msg.state),
        headline: inboxTitle(msg),
        overline: [
          formatInboxState(msg.state),
          msg.kind,
          msg.at ? new Date(msg.at).toLocaleString() : "time unknown",
        ].filter(Boolean).join(" · "),
        supportingText: msg.text || "(empty message)",
      });
    },
    onSelect: row => {
      showInboxMessage(row.teamInbox, row.sectionLabel, row.message, row.id);
    },
  });
}

// Seat detail pane rendered as a chat conversation. Sends made from this console in this
// session, per seat, keep their routing notice under the message they belong to.
const chatSends = new Map<string, LocalSend[]>();
// Images sent by this tab, per conversation, kept in memory only (see sent-images.ts).
const sentImages = createSentImageStore();

/** Keep the confirmed raster images of a send for its conversation (first bytes checked). */
async function keepSentImages(conversation: string, picked: readonly File[], confirmed: readonly { name: string; size: number }[]) {
  for (const { file, name, size } of pairConfirmed(picked, confirmed)) {
    if (!mayBeRaster(file)) continue;
    try {
      const mime = sniffRaster(new Uint8Array(await file.slice(0, 16).arrayBuffer()));
      if (mime) sentImages.add(conversation, name, size, file, mime);
    } catch {
      // Unreadable now (moved, permission): it stays a name chip.
    }
  }
}

/** A sent image full size, in a modal dialog; Escape, the button or a click outside closes it. */
function openSentImage(image: SentImage) {
  const dialog = document.createElement("dialog");
  dialog.className = "image-viewer";
  dialog.setAttribute("aria-label", image.name);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "image-viewer__close";
  close.textContent = "Close";
  const img = document.createElement("img");
  img.className = "image-viewer__img";
  img.src = image.url;
  img.alt = image.name;
  const caption = element("p", image.name + " · " + formatBytes(image.size), "image-viewer__caption");
  dialog.append(close, img, caption);
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** A sent file in a bubble: a thumbnail when this tab has the image, else a neutral name chip. */
function attachmentChip(conversation: string, file: { name: string; size: number }): HTMLElement {
  const image = sentImages.get(conversation, file.name, file.size);
  const label = file.name + " · " + formatBytes(file.size);
  if (!image) return element("span", label, "chat-msg__file");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "chat-msg__thumb";
  button.title = label + " · open full size";
  button.setAttribute("aria-label", "Open " + file.name + " full size");
  const img = document.createElement("img");
  img.src = image.url;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  // A file that no longer decodes becomes a name chip.
  img.addEventListener("error", () => button.replaceWith(element("span", label, "chat-msg__file")), { once: true });
  button.append(img);
  button.addEventListener("click", () => openSentImage(image));
  return button;
}

type WorktreeInfo = { branch: string | null; files: number; insertions: number; deletions: number };

const PATH_COPY = "M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z";
const PATH_REPLY = "M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z";
const PATH_PLAY = "M8 5v14l11-7z";
const PATH_TIMER = "M15 1H9v2h6V1zm-4 13h2V8h-2v6zm8.03-6.61 1.42-1.42c-.43-.51-.9-.99-1.41-1.41l-1.42 1.42A8.962 8.962 0 0 0 12 4c-4.97 0-9 4.03-9 9s4.02 9 9 9 9-4.03 9-9c0-2.12-.74-4.07-1.97-5.61zM12 20c-3.87 0-7-3.13-7-7s3.13-7 7-7 7 3.13 7 7-3.13 7-7 7z";
const PATH_QUEUE = "M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-1 9h-4v4h-2v-4H9V9h4V5h2v4h4v2z";
const PATH_ROUTE = "M12 2 4.5 20.29l.71.71L12 18l6.79 3 .71-.71z";
const PATH_BRANCH = "M17 3a3 3 0 0 0-1 5.83V10a2 2 0 0 1-2 2h-4a4 4 0 0 0-2 .54V8.83a3 3 0 1 0-2 0v6.34a3 3 0 1 0 2.17.08A2 2 0 0 1 10 14h4a4 4 0 0 0 4-4V8.83A3 3 0 0 0 17 3z";
const PATH_MORE = "M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z";
const PATH_ARROW_UP = "M4 12l1.41 1.41L11 7.83V20h2V7.83l5.58 5.59L20 12l-8-8-8 8z";
const PATH_PLUS = "M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z";
const PATH_MIC = "M12 14c1.66 0 2.99-1.34 2.99-3L15 5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm5.3-3c0 3-2.54 5.1-5.3 5.1S6.7 14 6.7 11H5c0 3.41 2.72 6.23 6 6.72V21h2v-3.28c3.28-.48 6-3.3 6-6.72h-1.7z";
const PATH_EXPAND = "M16.59 8.59 12 13.17 7.41 8.59 6 10l6 6 6-6z";
const PATH_CLOSE = "M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z";
/**
 * Files travel with `send --attach`: up to 10 regular
 * files of 20 MiB, local and remote. The server stages them privately and removes them after.
 */
const ATTACH_AVAILABLE = true;
const ATTACH_MAX_BYTES = 20 * 1024 * 1024;
const ATTACH_MAX_FILES = 10;
const MESSAGE_MAX_CHARS = 16000;
const CHAT_EVENT_PATHS: Record<ChatEventKind, string> = {
  started: PATH_PLAY,
  worked: PATH_TIMER,
  failed: PATH_ERROR,
  queued: PATH_QUEUE,
  notice: PATH_ROUTE,
  error: PATH_ERROR,
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function showSeat(seat: Seat) {
  selected = seat;
  queueMicrotask(() => syncRoute());
  const isLocalSeat = (s: Seat) => (s.local !== undefined ? s.local : s.machine === "local");
  const isRemote = !isLocalSeat(seat);
  const sendsKey = seatKey(seat);
  const address = seat.seat + "@" + seat.team;
  clearDetail();
  addDetailBackButton(view === "attention" ? "Back to attention" : "Back to teams");
  let current: Seat = seats.find(s => seatKey(s) === sendsKey) ?? seat;

  const chat = element("div", "", "seat-chat");

  // Header: the seat's current task as the title, a small state icon, and a "…" menu.
  const header = element("header", "", "seat-chat__header");
  const stateIcon = element("span", "", "seat-chat__state");
  const title = element("h2", address, "seat-chat__title");
  const moreButton = trackDetail(createIconButton({ icon: svg(PATH_MORE), ariaLabel: "More actions", tooltip: true }));
  const moreId = "seat-chat-more-" + Math.random().toString(36).slice(2, 8);
  moreButton.element.id = moreId;
  moreButton.element.setAttribute("aria-haspopup", "menu");
  moreButton.element.setAttribute("aria-expanded", "false");
  const moreMenu = document.createElement("m-menu");
  moreMenu.setAttribute("anchor", moreId);
  moreMenu.setAttribute("position", "bottom-end");
  moreMenu.setAttribute("aria-label", "Seat actions");
  for (const [value, label] of [["copy-address", "Copy address"], ["copy-log", "Copy conversation"], ["refresh", "Refresh now"]] as const) {
    const item = document.createElement("m-menu-item");
    item.setAttribute("value", value);
    item.setAttribute("label", label);
    moreMenu.append(item);
  }
  moreMenu.addEventListener("open", () => moreButton.element.setAttribute("aria-expanded", "true"));
  moreMenu.addEventListener("close", () => moreButton.element.setAttribute("aria-expanded", "false"));
  moreButton.on("click", () => {
    if (moreMenu.hasAttribute("open")) moreMenu.hide(); else moreMenu.show();
  });
  header.append(stateIcon, title, moreButton.element, moreMenu);

  const renderHeader = () => {
    stateIcon.replaceChildren(createSvgIcon(seatStateIconPath(current.state)));
    stateIcon.className = "seat-chat__state seat-chat__state--" + current.state.replace(/[^a-z_-]/gi, "");
    stateIcon.title = current.state;
    title.textContent = chatTitle(current, inboxTeams);
    title.title = address;
  };

  // The conversation is a reverse vlist (reads bottom-up and stays at the end).
  const scroller = element("div", "", "seat-chat__conversation");
  const listHost = element("div", "", "seat-chat__vlist");
  const emptyNote = element("p", "Loading conversation…", "seat-chat__empty");
  const newMessages = trackDetail(createButton({ text: "New messages ↓", variant: "tonal", size: "s" } as never));
  newMessages.element.classList.add("seat-chat__new");
  newMessages.element.hidden = true;
  scroller.append(listHost, emptyNote, newMessages.element);
  // The status ("Live", retrying…) sits in the composer's footer, by the spinner; its
  // small dot keeps the lasting state of the live link (live, retrying, snapshot).
  let statusText = "";
  let statusTone: ComposerStatusTone | undefined;
  const status = {
    get textContent() { return statusText; },
    set textContent(value: string) {
      statusText = value;
      composer.setStatus(value, statusTone);
    },
  };
  const setLinkStatus = (text: string, tone: ComposerStatusTone) => {
    statusTone = tone;
    status.textContent = text;
  };

  // Reusable chat composer component (src/client/components/composer).
  // Task sends with --task; Ask has no flag and prefixes "Question:"; Note sends plain.
  const composerKinds: ComposerKind[] = [
    { value: "task", label: "Task", description: "Track it as a task with a result", icon: COMPOSER_ICONS.TASK, color: "warning" },
    { value: "ask", label: "Ask", description: "Ask a question, expect a reply", icon: COMPOSER_ICONS.ASK, color: "success" },
    { value: "note", label: "Note", description: "For information, no reply needed", icon: COMPOSER_ICONS.NOTE, color: "primary" },
  ];
  // Files ›: the seat's tracked paths (read-only git ls-files in its own worktree, local seats only).
  const loadFiles = async (): Promise<ComposerAction[]> => {
    const files = await getJSON<{ paths: string[]; truncated: boolean }>(
      "/api/files?" + new URLSearchParams({ team: seat.team, seat: seat.seat }));
    return files.paths.map(path => ({ value: path, label: path }));
  };
  // Seats picked under "Seats ›": the same message goes to them too.
  let extraRecipients: Seat[] = [];
  const composerActions = (): ComposerAction[] => [
    { value: "attach", label: "Attach", description: "Up to 10 files, 20 MB each", icon: COMPOSER_ICONS.ATTACH, disabled: !ATTACH_AVAILABLE, note: ATTACH_AVAILABLE ? undefined : "coming" },
    {
      value: "seats",
      label: "Seats",
      description: "Send the same message to other seats too",
      icon: COMPOSER_ICONS.SEATS,
      submenu: seats
        .filter(s => seatKey(s) !== sendsKey)
        .map(s => ({
          value: seatKey(s),
          label: seatLabel(s) + " · " + s.team,
          description: [s.role, isLocalSeat(s) ? null : s.machine].filter(Boolean).join(" · ") || undefined,
          checked: extraRecipients.some(r => seatKey(r) === seatKey(s)),
        })),
    },
    isRemote
      ? { value: "files", label: "Files", description: "Insert a worktree path", icon: COMPOSER_ICONS.FILES, disabled: true, note: "Local seats only" }
      : { value: "files", label: "Files", description: "Insert a worktree path", icon: COMPOSER_ICONS.FILES, submenu: loadFiles },
  ];
  const composer = createComposer({
    placeholder: "Send follow-up",
    fieldLabel: "Message " + seatLabel(seat),
    searchPlaceholder: "Search seats, messages, files…",
    kinds: composerKinds,
    kind: "note",
    actions: composerActions(),
    attachments: { enabled: ATTACH_AVAILABLE, maxBytes: ATTACH_MAX_BYTES, maxFiles: ATTACH_MAX_FILES },
    maxLength: MESSAGE_MAX_CHARS,
    class: "seat-chat__composer-bar",
  });
  const syncRecipients = () => {
    composer.setChips(extraRecipients.map(s => ({ value: seatKey(s), label: "Also to " + seatLabel(s) + " · " + s.team })));
    composer.setActions(composerActions());
  };
  composer.on("action", ({ value, parent }) => {
    if (parent === "seats") {
      const target = seats.find(s => seatKey(s) === value);
      if (!target) return;
      extraRecipients = extraRecipients.some(r => seatKey(r) === value)
        ? extraRecipients.filter(r => seatKey(r) !== value)
        : [...extraRecipients, target];
      syncRecipients();
    } else if (parent === null && value === "attach") {
      composer.closePanel();
      composer.pickFiles();
    } else if (parent === "files") {
      composer.insertText(value);
      composer.closePanel();
      composer.focus();
    }
  });
  composer.on("chip-remove", ({ value }) => {
    extraRecipients = extraRecipients.filter(r => seatKey(r) !== value);
    composer.setActions(composerActions());
  });
  composer.on("notice", ({ message }) => { status.textContent = message; });
  composer.on("attach-rejected", ({ reason, file }) => {
    status.textContent = reason === "disabled"
      ? "Attaching files is off for this chat."
      : reason === "too-many"
        ? "At most " + ATTACH_MAX_FILES + " files a message."
        : (file?.name ?? "A file") + " is over 20 MB.";
  });
  // Files dropped anywhere on the chat go to the composer.
  chat.addEventListener("dragover", event => {
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  chat.addEventListener("drop", event => {
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!files.length || composer.element.contains(event.target as Node)) return;
    event.preventDefault();
    composer.addFiles(files);
  });


  // The model, the spinner while working, the branch and the changes, the context ring.
  const renderFooter = () => {
    composer.setBusy(current.state === "working");
    composer.setActions(composerActions());
    composer.setModel(seatModelLabel(current, { capitalizeEffort: true }) || "Model unknown", [
      { label: "Model", value: current.model ? modelName(current.model) : "unknown" },
      { label: "Lab", value: current.lab ?? "unknown" },
      { label: "Effort", value: current.effort ?? "unknown" },
      { label: "CLI", value: current.cli ?? "unknown" },
    ]);
    composer.setContext(current.context ?? null);
  };

  // The model menu lists `model --list` choices; a pick applies from the
  // next turn. While the list can't be read, the menu stays the read-only details above.
  let modelList: ModelList | null = null;
  const loadModels = async () => {
    try {
      modelList = await getJSON<ModelList>("/api/model?" + new URLSearchParams({ team: seat.team, seat: seat.seat }));
    } catch {
      modelList = null;
    }
    if (!active) return;
    composer.setModelChoices(modelList ? modelChoicesFor(modelList) : null);
  };
  composer.on("model", ({ value, effort }) => {
    void (async () => {
      status.textContent = "Changing the model…";
      try {
        await getJSON<{ message: string }>("/api/model", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ team: seat.team, seat: seat.seat, model: value, effort }),
        });
        if (!active) return;
        status.textContent = "From the next turn: " + modelName(value) + (effort ? " " + effort : "");
        void loadModels();
        void refreshSeats();
      } catch (error) {
        if (active) status.textContent = "The model wasn't changed · " + String(error);
      }
    })();
  });
  void loadModels();

  const renderWorktree = (info: WorktreeInfo | null) => {
    composer.setBranch(info?.branch ?? null);
    composer.setChanges(info && changesLabel(info) ? info : null);
  };

  renderHeader();
  renderFooter();
  chat.append(header, scroller, composer.element);
  detail.append(chat);

  status.textContent = "Loading conversation…";
  let entries: LogSnapshotEntry[] = [];
  let lastSig = "";

  // One row per message or event line; each row (and its Markdown) is built once and
  // cached by its key and text, so scrolling never re-renders it.
  type ChatRow = ChatItem & { id: string };
  const rowCache = new Map<string, { sig: string; node: HTMLElement }>();
  let lastAnswerKey: string | null = null;
  const cachedRow = (item: ChatItem): HTMLElement => {
    const files = item.type === "message" ? item.attachments ?? [] : [];
    const sig = item.text + "\u0000" + (item.at ?? "") + "\u0000" + files.map(f => f.name + ":" + f.size).join("|")
      + "\u0000" + sentImages.size;
    const hit = rowCache.get(item.key);
    if (hit && hit.sig === sig) return hit.node;
    const node = renderItem(item);
    rowCache.set(item.key, { sig, node });
    return node;
  };

  const renderItem = (item: ChatItem): HTMLElement => {
    if (item.type === "event") {
      const row = element("div", "", "chat-event chat-event--" + item.kind);
      row.append(createSvgIcon(CHAT_EVENT_PATHS[item.kind]), element("span", item.text, "chat-event__text"));
      if (item.at) row.title = new Date(item.at).toLocaleString();
      return row;
    }
    const row = element("div", "", "chat-msg chat-msg--" + item.role);
    if (item.role === "owner") {
      // An Ask is marked: a "Question" label over the text, without the prefix.
      // Files team1 listed at the end show as names and sizes; their paths are never used.
      const split = splitAttachments(item.text);
      const body = split.body;
      const attached = split.files.length ? split.files : [...(item.attachments ?? [])];
      const question = questionBody(body);
      if (question !== null) {
        row.classList.add("chat-msg--question");
        row.append(element("span", "Question", "chat-msg__label"), element("p", question, "chat-msg__owner"));
      } else {
        row.append(element("p", body, "chat-msg__owner"));
      }
      if (attached.length) {
        const list = element("div", "", "chat-msg__files");
        // Images this tab sent here are thumbnails; anything else is a name chip.
        for (const file of attached) list.append(attachmentChip(sendsKey, file));
        row.append(list);
      }
      return row;
    }
    row.dataset.key = item.key;
    row.append(renderMarkdown(item.text));
    const actions = element("div", "", "chat-msg__actions");
    const copy = trackDetail(createIconButton({ icon: svg(PATH_COPY), ariaLabel: "Copy", size: "xs", tooltip: true } as never));
    copy.on("click", () => { void copyText(item.text); });
    const reply = trackDetail(createIconButton({ icon: svg(PATH_REPLY), ariaLabel: "Reply", size: "xs", tooltip: true } as never));
    reply.on("click", () => {
      composer.setValue(quoteForReply(item.text) + composer.getValue());
      composer.focus();
    });
    const time = element("span", "", "chat-msg__time");
    const suffix = item.source === "inbox" ? "to the owner inbox" : "";
    time.dataset.suffix = suffix;
    if (item.at) {
      time.dataset.at = item.at;
      time.title = new Date(item.at).toLocaleString();
    }
    time.textContent = [formatRelative(item.at), suffix].filter(Boolean).join(" · ");
    actions.append(copy.element, reply.element, time);
    row.append(actions);
    return row;
  };

  let shown: ChatRow[] = [];
  let atBottom = true;
  let chatPlaced = false;
  const conversationList = createVList<ChatRow>({
    container: listHost,
    ariaLabel: "Conversation with " + seat.seat,
    items: [],
    reverse: true,
    item: { estimatedHeight: 96, template: (row: ChatRow) => cachedRow(row) },
  } as never, [autosize<ChatRow>(), snapshots<ChatRow>({ restorePosition: "anchor" } as never)]) as ReturnType<typeof createVList<ChatRow>> & {
    getScrollSnapshot(): unknown;
    restoreScroll(snapshot: unknown, restoreSelection?: boolean): Promise<void>;
  };
  // The chat's scroll place is kept when it is not at the end (sessionStorage).
  const chatScrollKey = scrollKey({ view, drawer: sendsKey }, "chat");
  let chatSaveTimer: ReturnType<typeof setTimeout> | null = null;
  // At the end or not, from the list's own scroll element (scroll events are caught on the way down).
  listHost.addEventListener("scroll", event => {
    const target = event.target as HTMLElement;
    atBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 32;
    if (atBottom) newMessages.element.hidden = true;
    if (chatSaveTimer !== null) clearTimeout(chatSaveTimer);
    chatSaveTimer = setTimeout(() => {
      chatSaveTimer = null;
      try {
        if (atBottom) sessionStorage.removeItem(chatScrollKey);
        else sessionStorage.setItem(chatScrollKey, JSON.stringify(conversationList.getScrollSnapshot()));
      } catch {}
    }, 200);
  }, { capture: true, passive: true });
  const scrollToEnd = () => {
    if (shown.length) conversationList.scrollToIndex(shown.length - 1, "end");
    newMessages.element.hidden = true;
    atBottom = true;
  };
  newMessages.on("click", scrollToEnd);

  const markLastAnswer = () => {
    const last = [...shown].reverse().find(item => item.type === "message" && item.role === "seat");
    const key = last?.key ?? null;
    if (key === lastAnswerKey) return;
    if (lastAnswerKey) rowCache.get(lastAnswerKey)?.node.classList.remove("chat-msg--last");
    lastAnswerKey = key;
    if (key) rowCache.get(key)?.node.classList.add("chat-msg--last");
  };

  const renderThread = (force = false) => {
    const conversation = buildConversation({
      seat,
      entries,
      inboxTeams,
      localSends: chatSends.get(sendsKey) ?? [],
    });
    const sig = JSON.stringify(conversation.map(m => [m.key, m.text.length, m.at]));
    if (!force && sig === lastSig) {
      for (const el of listHost.querySelectorAll<HTMLElement>(".chat-msg__time[data-at]")) {
        el.textContent = [formatRelative(el.dataset.at ?? null), el.dataset.suffix].filter(Boolean).join(" · ");
      }
      return;
    }
    const first = !lastSig;
    lastSig = sig;
    const next: ChatRow[] = conversation.map(item => ({ ...item, id: item.key }));
    // Only new lines at the end: append (reverse mode keeps a view at the end there).
    const appendOnly = shown.length > 0 && next.length > shown.length &&
      shown.every((item, index) => item.key === next[index]!.key && item.text === next[index]!.text && item.at === next[index]!.at);
    const wasAtBottom = atBottom;
    if (appendOnly) {
      const added = next.slice(shown.length);
      shown = next;
      for (const item of added) cachedRow(item);
      conversationList.appendItems(added);
      if (!wasAtBottom) newMessages.element.hidden = false;
    } else {
      shown = next;
      conversationList.setItems(next);
      // The first time the chat has lines: back to its kept place, else to the end.
      const placing = !chatPlaced && next.length > 0;
      if (placing) chatPlaced = true;
      let saved: string | null = null;
      try {
        saved = placing ? sessionStorage.getItem(chatScrollKey) : null;
      } catch {}
      if (saved) {
        atBottom = false;
        requestAnimationFrame(() => { void conversationList.restoreScroll(JSON.parse(saved!), false); });
      } else if (first || placing || wasAtBottom) {
        requestAnimationFrame(scrollToEnd);
      }
    }
    // Forget rows that left the conversation (bounded cache).
    const keys = new Set(next.map(item => item.key));
    for (const key of rowCache.keys()) if (!keys.has(key)) rowCache.delete(key);
    markLastAnswer();
    emptyNote.hidden = next.length > 0;
    emptyNote.textContent = "No messages yet.";
  };

  let active = true;
  const chatAbort = new AbortController();
  // Snapshot reads may overlap (a turn ends while another read is out). Each read is numbered;
  // a read that started before the one already shown is dropped, so a stale snapshot can
  // never replace the one holding the final answer.
  let snapshotSeq = 0;
  let shownSeq = 0;
  const loadSnapshot = async (fresh: boolean) => {
    if (!active) return;
    const seq = ++snapshotSeq;
    try {
      const snapshot = await getJSON<LogSnapshot>(
        "/api/log/snapshot?" + new URLSearchParams({ team: seat.team, seat: seat.seat, ...(fresh ? { fresh: "1" } : {}) }),
        { signal: chatAbort.signal },
      );
      if (!active || seq < shownSeq) return;
      shownSeq = seq;
      mergeSnapshot(snapshot.entries);
      current = seats.find(s => seatKey(s) === sendsKey) ?? current;
      renderHeader();
      renderFooter();
      renderLiveStatus();
      renderThread();
    } catch (error) {
      if (!active) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      status.textContent = "Couldn't load the conversation";
    }
  };
  const poll = { run: () => loadSnapshot(true) };
  const pollWorktree = async () => {
    if (isRemote || !active) return;
    try {
      const info = await getJSON<WorktreeInfo>("/api/worktree?" + new URLSearchParams({ team: seat.team, seat: seat.seat }));
      if (active) renderWorktree(info);
    } catch {
      if (active) renderWorktree(null);
    }
  };
  // No timers. The snapshot loads once; new turns arrive on the live stream
  // (team1 log -f --json), and seat state and inbox replies follow team1's events.
  // A newer snapshot wins, but it never drops what an earlier one already showed: a turn it
  // lacks (newer than its last turn) is kept, and a turn it shows unfinished keeps the
  // finished copy already on screen.
  function mergeSnapshot(next: LogSnapshotEntry[]) {
    const previous = new Map<number, LogSnapshotEntry>();
    for (const entry of entries) if (entry.id !== null) previous.set(entry.id, entry);
    const merged = next.map(entry => {
      const before = entry.id === null ? undefined : previous.get(entry.id);
      return before && before.endedAt && !entry.endedAt ? before : entry;
    });
    const lastId = merged.reduce((max, entry) => (entry.id !== null && entry.id > max ? entry.id : max), -1);
    const newer = [...previous.values()].filter(entry => entry.id! > lastId).sort((a, b) => a.id! - b.id!);
    entries = [...merged, ...newer];
  }
  let liveEndedMessage = "";
  // The turn running now, from the live log (work lines are counted, never shown).
  let liveTurn: { turn: number; lines: number } | null = null;
  const renderLiveStatus = () => {
    if (liveEndedMessage) return;
    setLinkStatus(liveTurn
      ? "Working · " + liveTurn.lines + (liveTurn.lines === 1 ? " step" : " steps")
      : "Live", "live");
  };
  let wasLive = false;
  let lostLive = false;
  // Manual fallback for a remote chat whose log is not live.
  const chatRefresh = trackDetail(createButton({ text: "Refresh", variant: "text" }));
  chatRefresh.element.classList.add("seat-chat__refresh");
  chatRefresh.element.hidden = true;
  const refreshChat = () => {
    void poll.run();
    void pollWorktree();
    void refreshInbox().then(() => { if (active) { renderHeader(); renderThread(true); } });
  };
  chatRefresh.on("click", refreshChat);
  scroller.append(chatRefresh.element);
  liveLogListener = event => {
    if (!active) return;
    if (event.kind === "start") {
      liveTurn = { turn: event.turn, lines: 0 };
      renderLiveStatus();
    } else if (event.kind === "work") {
      if (!liveTurn || liveTurn.turn !== event.turn) liveTurn = { turn: event.turn, lines: 0 };
      liveTurn.lines = Math.max(liveTurn.lines, event.position + 1);
      renderLiveStatus();
    } else {
      if (liveTurn?.turn === event.turn) liveTurn = null;
      renderLiveStatus();
      // The final answer is in the log snapshot: read it once, fresh, now the turn is over.
      void loadSnapshot(true);
      void pollWorktree();
    }
  };
  liveLogState = feed => {
    if (!active) return;
    if (feed.state === "live") {
      liveEndedMessage = "";
      chatRefresh.element.hidden = true;
      // Back after a drop: a turn may have ended unseen, so read the snapshot once, fresh.
      if (wasLive && lostLive) {
        liveTurn = null;
        void loadSnapshot(true);
      }
      wasLive = true;
      lostLive = false;
      renderLiveStatus();
      return;
    }
    if (wasLive) lostLive = true;
    // Plain words only; the raw detail is in the Events view.
    liveEndedMessage = feed.state;
    if (feed.state === "reconnecting") {
      setLinkStatus(feed.retryInMs ? "Retrying" : "Connecting…", "retrying");
      chatRefresh.element.hidden = true;
    } else {
      setLinkStatus(isRemote ? "Snapshot from " + seat.machine : "Snapshot", "snapshot");
      chatRefresh.element.hidden = false;
    }
  };
  liveStateListener = () => {
    if (!active) return;
    current = seats.find(s => seatKey(s) === sendsKey) ?? current;
    renderHeader();
    renderFooter();
    renderThread();
  };
  liveChatRefresh = refreshChat;
  setLiveChat(seat);
  stopLogSnapshot = () => {
    active = false;
    liveLogListener = null;
    liveLogState = null;
    liveStateListener = null;
    liveChatRefresh = null;
    chatAbort.abort();
    composer.destroy();
    conversationList.destroy();
    rowCache.clear();
    setLiveChat(null);
  };
  void loadSnapshot(false);
  void pollWorktree();
  void refreshInbox().then(() => { if (active) { renderHeader(); renderThread(); } });

  moreMenu.addEventListener("select", event => {
    const value = (event as CustomEvent<{ value?: string }>).detail?.value;
    if (value === "copy-address") void copyText(address);
    if (value === "copy-log") void copyText(entries.map(e => e.text).join("\n\n"));
    if (value === "refresh") {
      void poll.run();
      void pollWorktree();
      void refreshInbox().then(() => { if (active) { renderHeader(); renderThread(true); } });
    }
  });

  // The composer checks empty and too-long text itself; a send goes to this seat, then to
  // each seat picked under "Seats ›" (one team1 send each, same text).
  const submit = async (event: ComposerSubmitEvent) => {
    const kind = event.kind === "task" || event.kind === "ask" ? event.kind : "note";
    const files = [...event.files];
    // team1 send needs a body; files alone go with a one-line note.
    const typed = event.text.trim() ? event.text : files.length ? "Files attached." : "";
    const text = kind === "ask" ? askText(typed) : typed;
    if (!text.trim()) return;
    const recipients = [...extraRecipients];
    composer.setSending(true);
    const pending: LocalSend = { text, at: new Date().toISOString(), notice: "Sending…" };
    const list = chatSends.get(sendsKey) ?? [];
    list.push(pending);
    chatSends.set(sendsKey, list);
    composer.setValue("");
    renderThread(true);
    requestAnimationFrame(scrollToEnd);
    type SendReply = { message: string; attachments?: { name: string; size: number }[] };
    const sendTo = (target: { team: string; seat: string }) => {
      if (!files.length) {
        return getJSON<SendReply>("/api/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ team: target.team, seat: target.seat, text, kind }),
        });
      }
      // With files: multipart; the browser sets the boundary.
      const form = new FormData();
      form.set("team", target.team);
      form.set("seat", target.seat);
      form.set("text", text);
      form.set("kind", kind);
      for (const file of files) form.append("files", file, file.name);
      return getJSON<SendReply>("/api/send", { method: "POST", body: form });
    };
    try {
      const response = await sendTo(seat);
      pending.notice = response.message || (isRemote
        ? "Sent for routing to " + seat.machine + " (no proof of receipt)"
        : "Message sent");
      if (response.attachments?.length) {
        pending.notice += " · " + response.attachments.map(a => a.name + " (" + formatBytes(a.size) + ")").join(", ");
        // Confirmed: the bubble lists the files, and raster images become thumbnails.
        pending.attachments = response.attachments.map(a => ({ name: a.name, size: a.size }));
        await keepSentImages(sendsKey, files, response.attachments);
      }
      if (files.length) composer.clearFiles();
      if (recipients.length) {
        const also: string[] = [];
        const failed: string[] = [];
        for (const other of recipients) {
          try {
            const reply = await sendTo(other);
            if (reply.attachments?.length) await keepSentImages(seatKey(other), files, reply.attachments);
            also.push(seatLabel(other) + " · " + other.team);
          } catch (error) {
            failed.push(seatLabel(other) + " · " + other.team + " (" + String(error) + ")");
          }
        }
        if (also.length) pending.notice += " · also sent to " + also.join(", ");
        if (failed.length) pending.notice += " · not sent to " + failed.join(", ");
        extraRecipients = [];
        syncRecipients();
      }
    } catch (error) {
      pending.notice = "Not sent · " + String(error);
      pending.failed = true;
      if (!composer.getValue()) composer.setValue(event.text);
    } finally {
      composer.setSending(false);
      if (active) renderThread(true);
    }
  };
  composer.on("submit", event => { void submit(event); });

  scaffold.show("detail");
}

/** Earlier chat layout variant kept for reference. */
function showSeatChatFirstPass(seat: Seat) {
  selected = seat;
  const isRemote = seat.local !== undefined ? !seat.local : seat.machine !== "local";
  const sendsKey = seatKey(seat);
  clearDetail();
  addDetailBackButton(view === "attention" ? "Back to attention" : "Back to teams");

  const chat = element("div", "", "seat-chat");
  const title = element("h2", seat.seat + "@" + seat.team, "seat-chat__title");
  const scroller = element("div", "", "seat-chat__log");
  scroller.setAttribute("role", "log");
  scroller.setAttribute("aria-label", "Conversation with " + seat.seat);
  scroller.tabIndex = 0;
  const thread = element("div", "", "seat-chat__thread");
  const status = element("p", "Loading conversation…", "seat-chat__status");
  status.setAttribute("role", "status");
  scroller.append(thread, status);

  const form = element("form", "", "seat-chat__composer");
  const field = trackDetail(createTextField({
    variant: "outlined",
    type: "multiline",
    rows: 1,
    maxRows: 8,
    maxLength: 16000,
    placeholder: "Message " + seat.seat + "…",
    class: "seat-chat__field",
  }));
  field.input.setAttribute("aria-label", "Message " + seat.seat);
  const sendButton = trackDetail(createIconButton({
    icon: ICON_SEND,
    ariaLabel: "Send message",
    variant: "filled",
    type: "submit",
  }));
  form.append(field.element, sendButton.element);

  const footer = element("p", "", "seat-chat__footer");
  const renderFooter = (current: Seat) => {
    footer.replaceChildren();
    chatFooterParts(current).forEach((part, index) => {
      if (index > 0) footer.append(element("span", "·", "seat-chat__sep"));
      footer.append(element("span", part, index === 3 && current.state === "failed" ? "seat-chat__fact seat-chat__fact--error" : "seat-chat__fact"));
    });
  };
  renderFooter(seat);

  chat.append(title, scroller, form, footer);
  detail.append(chat);

  let entries: LogSnapshotEntry[] = [];
  let lastSig = "";
  const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;

  const renderThread = (force = false) => {
    const conversation = buildConversation({
      seat,
      entries,
      inboxTeams,
      localSends: chatSends.get(sendsKey) ?? [],
    }) as Array<ChatItem & { role?: string; notice?: string; source?: string }>;
    const sig = JSON.stringify(conversation.map(m => [m.key, m.text.length, m.notice ?? ""]));
    if (!force && sig === lastSig) return;
    const follow = !lastSig || atEnd();
    lastSig = sig;
    thread.replaceChildren(...conversation.map(message => {
      const row = element("div", "", "chat-msg chat-msg--" + message.role);
      const bubble = element("div", "", "chat-msg__bubble");
      if (message.role === "seat") bubble.append(renderMarkdown(message.text));
      else bubble.append(element("p", message.text, "chat-msg__plain"));
      row.append(bubble);
      const meta = [
        message.at ? new Date(message.at).toLocaleString() : null,
        message.source === "inbox" ? "to the owner inbox" : null,
      ].filter(Boolean).join(" · ");
      if (meta) row.append(element("span", meta, "chat-msg__meta"));
      if (message.notice) row.append(element("span", message.notice, "chat-msg__notice"));
      return row;
    }));
    if (!conversation.length) status.textContent = "No messages yet.";
    if (follow) scroller.scrollTop = scroller.scrollHeight;
  };

  let active = true;
  const inflight: { controller: AbortController | null } = { controller: null };
  const poll = createNonOverlapping(async () => {
    if (!active) return;
    const controller = new AbortController();
    inflight.controller = controller;
    try {
      const snapshot = await getJSON<LogSnapshot>(
        "/api/log/snapshot?" + new URLSearchParams({ team: seat.team, seat: seat.seat }),
        { signal: controller.signal },
      );
      if (!active) return;
      entries = snapshot.entries;
      const current = seats.find(s => seatKey(s) === sendsKey);
      if (current) renderFooter(current);
      const updated = snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleTimeString() : new Date().toLocaleTimeString();
      status.textContent = (isRemote ? "Snapshot from " + seat.machine + " · " : "") + "updated " + updated;
      renderThread();
    } catch (error) {
      if (!active) return;
      if (error instanceof DOMException && error.name === "AbortError") return;
      status.textContent = "Conversation unavailable · " + String(error);
    } finally {
      if (inflight.controller === controller) inflight.controller = null;
    }
  });
  stopLogSnapshot = () => {
    active = false;
    inflight.controller?.abort();
  };
  void poll.run();
  void refreshInbox().then(() => { if (active) renderThread(); });

  const submit = async () => {
    const text = field.getValue();
    if (!text.trim()) {
      field.input.focus();
      return;
    }
    sendButton.disable();
    const pending: LocalSend = { text, at: new Date().toISOString(), notice: "Sending…" };
    const list = chatSends.get(sendsKey) ?? [];
    list.push(pending);
    chatSends.set(sendsKey, list);
    field.setValue("");
    lastSig = "";
    renderThread(true);
    scroller.scrollTop = scroller.scrollHeight;
    try {
      const response = await getJSON<{ message: string }>("/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ team: seat.team, seat: seat.seat, text }),
      });
      pending.notice = response.message || (isRemote
        ? "Sent for routing to " + seat.machine + " (no proof of receipt)"
        : "Message sent");
    } catch (error) {
      pending.notice = "Not sent · " + String(error);
      if (!field.getValue()) field.setValue(text);
    } finally {
      sendButton.enable();
      if (active) renderThread(true);
    }
  };

  form.addEventListener("submit", event => {
    event.preventDefault();
    void submit();
  });
  field.input.addEventListener("keydown", event => {
    if (isSendKey(event as KeyboardEvent)) {
      event.preventDefault();
      void submit();
    }
  });

  scaffold.show("detail");
}

/** Earlier card-based seat pane kept for reference. */
function showSeatCards(seat: Seat) {
  selected = seat;
  const isRemote = seat.local !== undefined ? !seat.local : seat.machine !== "local";
  clearDetail();
  addDetailBackButton(view === "attention" ? "Back to attention" : "Back to teams");

  // Seat overview card
  const infoCard = trackDetail(createCard({
    variant: "outlined",
    fullWidth: true,
    class: seat.state === "failed" ? "card--error-outline" : undefined,
  }));
  infoCard.setHeader(createCardHeader({
    title: seat.seat + "@" + seat.team,
    subtitle: [seat.machine, seat.project, seat.state, seat.role ?? "No role"].filter(Boolean).join(" · "),
    icon: seatStateIcon(seat.state),
    headingLevel: 2,
    class: "card-header--wrap",
  }));

  const metaItems: ListItem[] = [
    {
      id: "model",
      overline: "Model & lab",
      headline: (seat.model ?? "No model") + " · " + (seat.lab ?? "unknown"),
      supportingText: [
        seat.cli ? "cli " + seat.cli : null,
        seat.since ? "since " + new Date(seat.since).toLocaleString() : "since unknown",
      ].filter(Boolean).join(" · "),
      lines: 3,
    },
    {
      id: "status",
      overline: "Queue & state",
      headline: seat.state + " · waiting " + seat.waiting,
      supportingText: seat.reason ?? undefined,
      lines: seat.reason ? 3 : 2,
    },
  ];
  const metaList = trackDetail(createList({
    items: metaItems,
    trackSelection: false,
    ariaLabel: "Seat metadata",
    class: "list--wrap",
  }));
  infoCard.addContent(createCardContent({
    padding: false,
    class: "card-list",
    children: [metaList.element],
  }));

  // Send message card (only write action in the console)
  const sendCard = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  sendCard.setHeader(createCardHeader({
    title: "Send message",
    subtitle: isRemote
      ? "Forwarded for routing to " + seat.machine + " (no proof of receipt)"
      : "Delivered via team1 send",
    headingLevel: 3,
    class: "card-header--wrap",
  }));

  const form = element("form", "", "send-form");
  const field = trackDetail(createTextField({
    label: "Message to " + seat.seat,
    variant: "outlined",
    type: "multiline",
    rows: 3,
    maxLength: 16000,
    required: true,
    supportingText: isRemote
      ? "Remote send: forwarded for routing to " + seat.machine + " (no proof of receipt)."
      : undefined,
  }));
  const send = trackDetail(createButton({
    text: "Send message",
    variant: "filled",
    icon: ICON_SEND,
    type: "submit",
  }));
  const result = element("p", "", "notice");
  result.setAttribute("role", "status");
  const actions = element("div", "", "send-actions");
  actions.append(send.element, result);
  form.append(field.element, actions);

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (!field.getValue().trim()) {
      field.setError(true, "Enter a message");
      return;
    }
    send.disable();
    field.setError(false);
    result.className = "notice";
    result.textContent = "Sending…";
    try {
      const response = await getJSON<{ message: string }>("/api/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ team: seat.team, seat: seat.seat, text: field.getValue() }),
      });
      field.setValue("");
      result.className = "notice";
      result.textContent = response.message || (isRemote
        ? "Sent for routing to " + seat.machine + " (no proof of receipt)"
        : "Message sent");
    } catch (error) {
      result.className = "error-text";
      result.textContent = String(error);
    } finally {
      send.enable();
    }
  });

  sendCard.addContent(createCardContent({ children: [form] }));

  // Log card (live SSE for local seats, snapshot for remote seats)
  const logCard = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  logCard.setHeader(createCardHeader({
    title: isRemote ? "Log snapshot" : "Live log",
    subtitle: isRemote ? "Snapshot" : "Streamed via team1 log -f",
    headingLevel: 3,
    class: "card-header--wrap",
  }));
  const live = element(
    "p",
    isRemote ? "snapshot · loading…" : "Connecting to live log…",
    "notice",
  );
  live.setAttribute("role", "status");
  const logDivider = trackDetail(createDivider());
  const logHost = element("div", "", "console-vlist log-vlist");

  const logBody = element("div", "", "log-card-body");
  logBody.append(live, logDivider.element, logHost);
  logCard.addContent(createCardContent({ children: [logBody] }));

  detail.append(infoCard.element, sendCard.element, logCard.element);

  const logList = trackDetail(createManagedLogList({
    container: logHost,
    ariaLabel: isRemote ? "Remote seat log snapshot" : "Live seat log",
  }));

  if (isRemote) {
    let active = true;
    const inflight: { controller: AbortController | null } = { controller: null };
    const poll = createNonOverlapping(async () => {
      if (!active) return;
      const controller = new AbortController();
      inflight.controller = controller;
      try {
        const snapshot = await getJSON<LogSnapshot>(
          "/api/log/snapshot?" + new URLSearchParams({ team: seat.team, seat: seat.seat }),
          { signal: controller.signal },
        );
        if (!active) return;
        logList.applySnapshot(snapshot.text);
        const updated = snapshot.updatedAt
          ? new Date(snapshot.updatedAt).toLocaleTimeString()
          : new Date().toLocaleTimeString();
        live.textContent = snapshot.text
          ? "snapshot · updated " + updated
          : "snapshot · updated " + updated + " · no text";
      } catch (error) {
        if (!active) return;
        if (error instanceof DOMException && error.name === "AbortError") return;
        live.textContent = "snapshot · " + String(error);
      } finally {
        if (inflight.controller === controller) inflight.controller = null;
      }
    });
    stopLogSnapshot = () => {
      active = false;
      inflight.controller?.abort();
    };
    void poll.run();
  } else {
    const stream = new EventSource("/api/log?" + new URLSearchParams({ team: seat.team, seat: seat.seat }));
    logStream = stream;
    let reconnecting = false;
    stream.onopen = () => {
      if (reconnecting) logList.reset();
      reconnecting = false;
      live.textContent = "Following live log";
    };
    stream.addEventListener("line", event => {
      logList.appendLine(String(JSON.parse(event.data)));
    });
    stream.onerror = () => {
      reconnecting = true;
      live.textContent = "Log disconnected; reconnecting…";
    };
    for (const name of ["ended", "failed"]) {
      stream.addEventListener(name, event => {
        live.textContent = JSON.parse((event as MessageEvent).data).message;
        stream.close();
      });
    }
  }
  scaffold.show("detail");
}

function showEvent(row: Team1Event) {
  selected = null;
  selectedEventId = eventKey(row);
  queueMicrotask(() => syncRoute());
  clearDetail();
  addDetailBackButton("Back to events");

  const actor = [row.seat, row.team].filter(Boolean).join("@");
  const card = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  card.setHeader(createCardHeader({
    title: row.type,
    subtitle: [new Date(row.at).toLocaleString(), actor || null].filter(Boolean).join(" · "),
    icon: ICON_EVENTS,
    headingLevel: 2,
    class: "card-header--wrap",
  }));

  const metaItems: ListItem[] = [
    {
      id: "meta",
      overline: "Event metadata",
      headline: [
        row.id !== undefined ? "#" + String(row.id) : null,
        row.team ? "team " + row.team : null,
        row.seat ? "seat " + row.seat : null,
        row.entity ? "entity " + row.entity : null,
      ].filter(Boolean).join(" · ") || "No extra fields",
      lines: 2,
    },
  ];
  const metaList = trackDetail(createList({
    items: metaItems,
    trackSelection: false,
    ariaLabel: "Event metadata",
    class: "list--wrap",
  }));
  const divider = trackDetail(createDivider());
  const payload = element("pre", JSON.stringify(row.data ?? {}, null, 2), "log-output");
  payload.setAttribute("aria-label", "Event payload");

  const body = element("div", "", "log-card-body");
  body.append(metaList.element, divider.element, payload);
  card.addContent(createCardContent({ children: [body] }));
  detail.append(card.element);
  scaffold.show("detail");
}

function renderEvents(preserveScroll = true) {
  syncRoute();
  const shell = ensureViewShell("events");
  const chosenTeam = selectedEventsTeamKey
    ? groupTeams(seats).find(group => group.key === selectedEventsTeamKey) ?? null
    : null;
  updateShellHeader(
    shell,
    chosenTeam ? "Events · " + chosenTeam.team + " · " + chosenTeam.machine : "Events",
  );
  updateShellWarnings(shell, []);

  const allEvents = [...events.values()];
  if (!allEvents.length) {
    updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
    showShellEmpty(shell, {
      loadingLabel: "Waiting for events",
      title: "Waiting for events…",
    });
    return;
  }

  const scopedRows = buildEventListItems(
    allEvents,
    seats,
    { teamKey: selectedEventsTeamKey },
    { limit: 300 },
  );
  const options = eventFilterOptions(scopedRows, seats);
  const hasSecondary = Boolean(
    eventFilters.machine ||
    (!selectedEventsTeamKey && eventFilters.teamKey) ||
    eventFilters.lab ||
    eventFilters.state ||
    eventFilters.role,
  );

  updateShellFilters(shell, {
    facets: [
      ...(selectedEventsTeamKey
        ? []
        : [
            {
              id: "ev-machine",
              label: "Machine",
              allLabel: "All machines",
              value: eventFilters.machine ?? null,
              options: options.machines.map(m => ({ value: m, label: m })),
              onChange: (value: string | null) => {
                eventFilters = { ...eventFilters, machine: value };
                renderEvents(false);
              },
            },
            {
              id: "ev-team",
              label: "Team",
              allLabel: "All teams",
              value: eventFilters.teamKey ?? null,
              options: options.teams,
              onChange: (value: string | null) => {
                eventFilters = { ...eventFilters, teamKey: value };
                renderEvents(false);
              },
            },
          ]),
      {
        id: "ev-lab",
        label: "Lab",
        allLabel: "All labs",
        value: eventFilters.lab ?? null,
        options: options.labs.map(l => ({ value: l, label: l })),
        onChange: value => {
          eventFilters = { ...eventFilters, lab: value };
          renderEvents(false);
        },
      },
      {
        id: "ev-state",
        label: "State",
        allLabel: "All states",
        value: eventFilters.state ?? null,
        options: options.states.map(s => ({ value: s, label: s })),
        onChange: value => {
          eventFilters = { ...eventFilters, state: value };
          renderEvents(false);
        },
      },
      {
        id: "ev-role",
        label: "Role",
        allLabel: "All roles",
        value: eventFilters.role ?? null,
        options: options.roles.map(r => ({ value: r, label: r })),
        onChange: value => {
          eventFilters = { ...eventFilters, role: value };
          renderEvents(false);
        },
      },
    ],
    hasActiveSecondary: hasSecondary,
    onClearSecondary: () => {
      eventFilters = {};
      renderEvents(false);
    },
  });

  const rows = buildEventListItems(
    allEvents,
    seats,
    {
      teamKey: selectedEventsTeamKey ?? eventFilters.teamKey,
      machine: selectedEventsTeamKey ? null : eventFilters.machine,
      lab: eventFilters.lab,
      state: eventFilters.state,
      role: eventFilters.role,
    },
    { limit: 300 },
  );

  if (!rows.length) {
    showShellEmpty(shell, {
      title: hasSecondary ? "No events match these filters." : "No events for this team yet.",
    });
    return;
  }

  clearShellEmpty(shell);
  const restoredEvent = takePendingSelection("events", rows);
  if (restoredEvent) {
    selectedEventId = restoredEvent.id;
    queueMicrotask(() => showEvent(restoredEvent.event));
  }
  const matchedId = selectedEventId && rows.some(row => row.id === selectedEventId)
    ? selectedEventId
    : null;

  if (shell.vlist) {
    shell.vlist.setItems(rows, { preserveScroll });
    shell.vlist.setSelected(matchedId);
    return;
  }

  shell.vlist = createManagedGroupedList<EventListRow>({
    container: shell.listHost,
    scrollKey: listScrollKey,
    ariaLabel: "Events",
    items: rows,
    estimatedHeight: 88,
    initialSelectedId: matchedId,
    countLabel: "event",
    renderItem: (row, _index, state) => {
      const ev = row.event;
      const actor = [ev.seat, ev.team].filter(Boolean).join("@");
      return buildMaterialRowElement({
        selected: state.selected,
        leadingPath: ev.type.startsWith("alarm") ? PATH_ATTENTION : PATH_EVENTS,
        headline: ev.type,
        overline: [new Date(ev.at).toLocaleString(), actor || null].filter(Boolean).join(" · "),
        supportingText: JSON.stringify(ev.data ?? {}),
      });
    },
    onSelect: row => {
      showEvent(row.event);
    },
  });
}

// Live updates are pushed over one SSE connection (never polled), carrying events
// (and, while a chat is open, that seat's log). Seat state, attention, inbox counts and chat
// lines update when an event arrives, never on a timer.
type FeedStatus = {
  feed: string;
  kind: "events" | "log";
  machine: string;
  state: "live" | "reconnecting" | "stopped";
  message: string;
  retryInMs?: number;
};

let liveStream: EventSource | null = null;
let liveChatSeat: { team: string; seat: string } | null = null;
/** A record of the open chat's live log (server: LiveLogEvent; no work line text). */
type LiveLogEvent =
  | { kind: "start"; turn: number }
  | { kind: "work"; turn: number; position: number }
  | { kind: "end"; turn: number; outcome: string | null };
let liveLogListener: ((event: LiveLogEvent) => void) | null = null;
/** Set when the stream is reopened after a stall, so the open chat catches up once. */
let liveRecovering = false;
let liveLogState: ((status: FeedStatus) => void) | null = null;
let liveStateListener: (() => void) | null = null;
let liveChatRefresh: (() => void) | null = null;
let liveRefreshPending: ReturnType<typeof setTimeout> | null = null;
const feedStates = new Map<string, FeedStatus>();
let liveStalled = false;
let stallTimer: ReturnType<typeof setTimeout> | null = null;
const STALL_AFTER_MS = 45_000;

function feedLabel(status: FeedStatus): string {
  const name = status.feed.replace(/^events:@?/, "").replace(/^log:/, "");
  // Plain words for the snackbar: the team's name, or "this machine" for the local events feed.
  return status.machine === "local" && status.kind === "events" && (name === "local" || name === "") ? "this machine" : name;
}

// One material snackbar, bottom centre, one line in plain words, with Retry; it clears
// when every feed recovers. Never raw error text (that stays in Events).
let liveSnackbar: SnackbarComponent | null = null;
/** The dismissed message: not shown again until it changes or the feeds recover. */
let liveSnackbarDismissed: string | null = null;

function liveSnackbarInstance(): SnackbarComponent {
  if (liveSnackbar) return liveSnackbar;
  liveSnackbar = createSnackbar({
    message: "",
    action: "Retry",
    duration: "indefinite",
    position: "center",
    queueBehavior: "replace",
    onAction: () => {
      liveSnackbarDismissed = null;
      liveRecovering = true;
      connectLive();
      manualRefresh();
    },
    onClose: event => {
      if (event.reason === "escape" || event.reason === "close-button") liveSnackbarDismissed = liveSnackbar?.getMessage() ?? null;
    },
  });
  return liveSnackbar;
}

function renderLiveBar() {
  const eventFeeds = [...feedStates.values()].filter(status => status.kind === "events");
  const message = liveSnackbarMessage(
    eventFeeds.map(status => ({ label: feedLabel(status), state: status.state })),
    liveStalled,
  );
  if (!message) {
    liveSnackbarDismissed = null;
    if (liveSnackbar?.isOpen() || liveSnackbar?.state === "queued") liveSnackbar.hide();
    return;
  }
  if (message === liveSnackbarDismissed) return;
  const snackbar = liveSnackbarInstance();
  if (snackbar.getMessage() !== message) snackbar.setMessage(message);
  if (snackbar.state === "hidden") snackbar.show();
}

/** Manual refresh fallback: fetch current snapshots once, now. */
function manualRefresh() {
  void (async () => {
    await refreshSeats();
    if (view === "attention") await refreshAttention();
    await refreshInbox();
    liveStateListener?.();
    liveChatRefresh?.();
  })();
}

/** Any message on the stream proves it is alive; silence past the ping interval is a stall. */
function noteLiveTraffic() {
  if (stallTimer !== null) clearTimeout(stallTimer);
  if (liveStalled) {
    liveStalled = false;
    renderLiveBar();
  }
  stallTimer = setTimeout(() => {
    stallTimer = null;
    liveStalled = true;
    renderLiveBar();
    liveRecovering = true;
    connectLive();
  }, STALL_AFTER_MS);
}

function handleEventEntry(row: Team1Event) {
  events.set(eventKey(row), row);
  // A turn's end carries the seat's context usage; the ring follows it immediately.
  if (row.type === "turn.ended" && row.seat && row.team) {
    const data = row.data as { context?: unknown } | undefined;
    const seat = seats.find(s => s.team === row.team && s.seat === row.seat);
    if (seat && data && "context" in data) seat.context = parseContext(data.context);
  }
  if (events.size > 500) {
    const oldest = newestFirst([...events.values()]).at(-1)!;
    events.delete(eventKey(oldest));
  }
  if (view === "events" && !eventFrame) {
    eventFrame = requestAnimationFrame(() => {
      eventFrame = 0;
      if (view === "events") {
        syncDrawers();
        renderEvents();
      }
    });
  }
}

/** One refresh per burst of events (coalesced, started by an event, not by a clock). */
function scheduleLiveRefresh() {
  if (liveRefreshPending !== null) return;
  liveRefreshPending = setTimeout(() => {
    liveRefreshPending = null;
    void (async () => {
      await refreshSeats();
      if (view === "attention") await refreshAttention();
      await refreshInbox();
      liveStateListener?.();
    })();
  }, 600);
}

function connectLive() {
  liveStream?.close();
  const query = liveChatSeat ? "?" + new URLSearchParams(liveChatSeat) : "";
  const stream = new EventSource("/api/live" + query);
  liveStream = stream;
  eventStream = stream;
  const chatFeed = liveChatSeat ? "log:" + liveChatSeat.seat + "@" + liveChatSeat.team : null;
  let opened = false;
  stream.onopen = () => {
    eventsError = null;
    noteLiveTraffic();
    if (view === "events") notice.textContent = "Live · newest first";
    // Catch up once on whatever changed while the connection was down.
    scheduleLiveRefresh();
    // A reopened stream may have missed a turn's end: the open chat reads its snapshot once.
    if (opened || liveRecovering) liveChatRefresh?.();
    opened = true;
    liveRecovering = false;
  };
  stream.onerror = () => {
    if (view === "events") notice.textContent = "Live updates disconnected; reconnecting…";
  };
  stream.addEventListener("ping", noteLiveTraffic);
  stream.addEventListener("entry", event => {
    noteLiveTraffic();
    handleEventEntry(JSON.parse((event as MessageEvent).data) as Team1Event);
    scheduleLiveRefresh();
  });
  stream.addEventListener("log", event => {
    noteLiveTraffic();
    const { feed, event: record } = JSON.parse((event as MessageEvent).data) as { feed: string; event: LiveLogEvent };
    if (feed === chatFeed && record) liveLogListener?.(record);
  });
  stream.addEventListener("feed", event => {
    noteLiveTraffic();
    const status = JSON.parse((event as MessageEvent).data) as FeedStatus;
    if (status.kind === "log") {
      if (status.feed === chatFeed) liveLogState?.(status);
      return;
    }
    feedStates.set(status.feed, status);
    if (status.feed === "events:local") {
      eventsError = status.state === "live" ? null : status.message;
      if (view === "events") {
        notice.textContent = status.state === "live" ? "Live · newest first" : "Local events " + status.state + " · " + status.message;
      }
    }
    renderLiveBar();
  });
}

function setLiveChat(seat: { team: string; seat: string } | null) {
  const same = seat === null
    ? liveChatSeat === null
    : liveChatSeat !== null && liveChatSeat.team === seat.team && liveChatSeat.seat === seat.seat;
  if (same && liveStream) return;
  liveChatSeat = seat ? { team: seat.team, seat: seat.seat } : null;
  connectLive();
}

function followEvents() {
  if (!liveStream) connectLive();
}

function formatUsageTime(value: string | null): string {
  if (!value) return "unknown";
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString();
}

function buildUsageWindowBlock(win: UsageWindow): HTMLElement {
  const isOver = win.paceLevel === "over";
  const used = win.usedPercent !== null ? win.usedPercent + "% used" : "usage unavailable";
  const pace = formatPaceLabel(win.pace);
  const statusLabel = isOver
    ? "Over pace (above 1.00x)"
    : win.paceLevel === "normal"
      ? "Within even pace"
      : "Pace not yet known";

  const block = element("div", "", isOver ? "usage-window usage-window--over" : "usage-window");
  const header = element("div", "", "usage-window__header");
  header.append(
    element("span", win.window + " · " + used, "usage-window__name"),
    element(
      "span",
      pace + " · " + statusLabel,
      isOver ? "usage-window__pace usage-window__pace--over" : "usage-window__pace",
    ),
  );
  block.append(header);

  if (win.usedPercent !== null) {
    const clamped = Math.max(0, Math.min(100, win.usedPercent));
    const progress = trackDetail(createProgress({
      variant: "linear",
      value: clamped,
      max: 100,
      ariaLabel: win.window + " usage " + clamped + "%",
      class: isOver ? "progress--over-pace" : undefined,
    }));
    block.append(progress.element);
  }

  const meta = [
    "Resets " + formatUsageTime(win.resetsAt),
    win.fullAt ? "Projected full " + formatUsageTime(win.fullAt) : null,
    "Measured " + formatUsageTime(win.at),
  ].filter(Boolean).join(" · ");
  block.append(element("p", meta, "usage-window__meta"));
  return block;
}

function showUsageAccount(account: UsageAccount, openDetailPane: boolean) {
  selected = null;
  queueMicrotask(() => syncRoute());
  clearDetail();
  addDetailBackButton("Back to usage");

  if (account.wall) {
    const wallCard = trackDetail(createCard({
      variant: "filled",
      fullWidth: true,
      class: "alert-card",
      aria: { role: "alert" },
    }));
    wallCard.setHeader(createCardHeader({
      title: "Account limited",
      subtitle: formatWallLabel(account.wall, formatUsageTime),
      icon: ICON_ERROR,
      headingLevel: 2,
      class: "card-header--wrap",
    }));
    detail.append(wallCard.element);
  }

  const labsLabel = account.labs.length ? account.labs.join(", ") : "No labs listed";
  const paceSummary = account.maxPace !== null ? " · max pace " + formatPaceLabel(account.maxPace) : "";

  const windowsCard = trackDetail(createCard({
    variant: "outlined",
    fullWidth: true,
    class: account.overPace || account.wall ? "card--error-outline" : undefined,
  }));
  windowsCard.setHeader(createCardHeader({
    title: account.account,
    subtitle: labsLabel + paceSummary,
    icon: account.wall ? ICON_ERROR : account.overPace ? ICON_ATTENTION : ICON_USAGE,
    headingLevel: 2,
    class: "card-header--wrap",
  }));

  const windowsChildren: HTMLElement[] = [];
  if (!account.windows.length) {
    windowsChildren.push(element("p", "No windows reported.", "notice"));
  } else {
    const overWindows = account.windows.filter(w => w.paceLevel === "over");
    const otherWindows = account.windows.filter(w => w.paceLevel !== "over");

    if (overWindows.length) {
      windowsChildren.push(element("h3", "Over pace", "section-label"));
      const group = element("div", "", "usage-windows");
      for (const win of overWindows) group.append(buildUsageWindowBlock(win));
      windowsChildren.push(group);
    }

    if (otherWindows.length) {
      if (overWindows.length) windowsChildren.push(trackDetail(createDivider()).element);
      windowsChildren.push(element("h3", "Reporting windows", "section-label"));
      const group = element("div", "", "usage-windows");
      for (const win of otherWindows) group.append(buildUsageWindowBlock(win));
      windowsChildren.push(group);
    }
  }
  const windowsStack = element("div", "", "card-stack");
  windowsStack.append(...windowsChildren);
  windowsCard.addContent(createCardContent({ children: [windowsStack] }));

  const tokensCard = trackDetail(createCard({ variant: "outlined", fullWidth: true }));
  tokensCard.setHeader(createCardHeader({
    title: "Tokens per day",
    headingLevel: 3,
    class: "card-header--wrap",
  }));
  if (!account.tokens.length) {
    tokensCard.addContent(createCardContent({
      children: [element("p", "No daily token totals reported.", "notice")],
    }));
  } else {
    const tokensHost = element("div", "", "console-vlist tokens-vlist");
    tokensHost.style.blockSize = Math.min(Math.max(account.tokens.length * 56 + 4, 56), 320) + "px";
    const tokenRows = account.tokens.map((token, idx) => ({
      id: "tokens-" + idx,
      day: token.day,
      tokens: token.tokens,
    }));
    trackDetail(createManagedPlainList({
      container: tokensHost,
      ariaLabel: account.account + " daily tokens",
      items: tokenRows,
      estimatedHeight: 56,
      renderItem: token => buildMaterialRowElement({
        lines: 1,
        headline: token.day,
        trailingText: token.tokens !== null
          ? token.tokens.toLocaleString() + " tokens"
          : "Unavailable",
      }),
    }));
    tokensCard.addContent(createCardContent({
      padding: false,
      children: [tokensHost],
    }));
  }

  detail.append(windowsCard.element, tokensCard.element);
  if (openDetailPane) scaffold.show("detail");
}

function usageAccountSummaryLine(account: UsageAccount): string {
  const labs = account.labs.length ? account.labs.join(", ") : "No labs listed";
  if (!account.windows.length) return labs + " · No windows reported";
  const winSummary = account.windows
    .map(win => {
      const pct = win.usedPercent !== null ? win.usedPercent + "%" : "n/a";
      return win.window + " " + pct + " (" + formatPaceLabel(win.pace) + ")";
    })
    .join(" · ");
  return labs + " · " + winSummary;
}

function usageAccountOverline(account: UsageAccount): string {
  if (account.wall) return formatWallLabel(account.wall, formatUsageTime);
  if (account.overPace && account.maxPace !== null) {
    return "Over pace · max " + formatPaceLabel(account.maxPace);
  }
  if (account.maxPace !== null) return "Max pace " + formatPaceLabel(account.maxPace);
  return account.windows.length ? "Pace not yet known" : "No windows reported";
}

function renderUsageList(accounts: UsageAccount[], preserveScroll = true) {
  const shell = ensureViewShell("usage");
  const scopeNote = "Local only: covers accounts on this machine (does not include remote machines).";
  const heading = selectedUsageLab === null
    ? USAGE_VIEW_TITLE
    : selectedUsageLab === USAGE_NO_LAB_VALUE
      ? USAGE_VIEW_TITLE + " · Other"
      : USAGE_VIEW_TITLE + " · " + selectedUsageLab;
  updateShellHeader(shell, heading, [scopeNote, USAGE_SORT_REASON]);
  updateShellWarnings(shell, []);

  if (!accounts.length) {
    updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
    showShellEmpty(shell, { title: "No usage reported." });
    return;
  }

  const effectiveLab = selectedUsageLab ?? usageLabFilter;
  const drawerLab = selectedUsageLab;
  const scopedForOptions = drawerLab
    ? accounts.filter(account =>
        selectedUsageLab === USAGE_NO_LAB_VALUE
          ? account.labs.length === 0
          : account.labs.includes(drawerLab),
      )
    : accounts;
  const options = usageFilterOptions(scopedForOptions);
  const hasSecondary = Boolean(!selectedUsageLab && usageLabFilter);

  updateShellFilters(shell, {
    primary: options.states.length > 1
      ? {
          chips: [
            { type: "filter", label: "All", value: "all", selected: usageStateFilter === "all" },
            ...options.states.map(state => ({
              type: "filter" as const,
              label: usagePaceFilterLabel(state),
              value: state,
              selected: usageStateFilter === state,
            })),
          ],
          onChange: value => {
            usageStateFilter = value as UsagePaceFilter;
            renderUsageList(usageAccounts, false);
          },
        }
      : undefined,
    facets: selectedUsageLab
      ? []
      : [
          {
            id: "usage-lab",
            label: "Lab",
            allLabel: "All labs",
            value: usageLabFilter,
            options: options.labs,
            onChange: value => {
              usageLabFilter = value;
              renderUsageList(usageAccounts, false);
            },
          },
        ],
    hasActiveSecondary: hasSecondary,
    onClearSecondary: () => {
      usageLabFilter = null;
      renderUsageList(usageAccounts, false);
    },
  });

  const rows = buildUsageListItems(accounts, {
    lab: effectiveLab,
    state: usageStateFilter,
  });

  if (!rows.length) {
    showShellEmpty(shell, {
      title: usageStateFilter !== "all" || effectiveLab
        ? "No usage accounts match these filters."
        : "No usage reported.",
    });
    return;
  }

  clearShellEmpty(shell);
  const activeEntry = rows.find(entry => entry.id === selectedUsageAccount) ?? rows[0]!;
  const isInitialRender = !shell.vlist;

  if (shell.vlist) {
    shell.vlist.setItems(rows, { preserveScroll });
    shell.vlist.setSelected(activeEntry.id);
  } else {
    shell.vlist = createManagedGroupedList<UsageListRow>({
      container: shell.listHost,
      scrollKey: listScrollKey,
      ariaLabel: USAGE_VIEW_TITLE,
      items: rows,
      estimatedHeight: 100,
      initialSelectedId: activeEntry.id,
      countLabel: "account",
      renderItem: (row, _index, state) => {
        const { account } = row;
        return buildMaterialRowElement({
          selected: state.selected,
          leadingPath: account.wall ? PATH_ERROR : account.overPace ? PATH_ATTENTION : PATH_USAGE,
          overline: usageAccountOverline(account),
          headline: account.account,
          supportingText: usageAccountSummaryLine(account),
        });
      },
      onSelect: row => {
        selectedUsageAccount = row.id;
        showUsageAccount(row.account, true);
      },
    });
  }

  // Fill the laptop detail pane without opening it on phones.
  if (isInitialRender || selectedUsageAccount !== activeEntry.id) {
    selectedUsageAccount = activeEntry.id;
    showUsageAccount(activeEntry.account, false);
  }
}

const renderUsageTask = createNonOverlapping(async () => {
  const shell = ensureViewShell("usage");
  const scopeNote = "Local only: covers accounts on this machine (does not include remote machines).";
  updateShellHeader(shell, USAGE_VIEW_TITLE, [scopeNote, USAGE_SORT_REASON]);
  updateShellWarnings(shell, []);
  updateShellFilters(shell, { facets: [], hasActiveSecondary: false, onClearSecondary: () => {} });
  notice.textContent = "Loading usage…";
  showShellEmpty(shell, { loadingLabel: "Loading usage", title: "Loading usage…" });
  try {
    const accounts = await getJSON<UsageAccount[]>("/api/usage");
    usageAccounts = accounts;
    if (view !== "usage") return;
    notice.textContent = "Updated " + new Date().toLocaleTimeString();
    syncDrawers();
    renderUsageList(accounts, false);
  } catch (error) {
    if (view === "usage") {
      const errShell = ensureViewShell("usage");
      updateShellHeader(errShell, USAGE_VIEW_TITLE, [scopeNote, USAGE_SORT_REASON]);
      notice.textContent = String(error);
      updateShellWarnings(errShell, [String(error)], "Usage unavailable");
      showShellEmpty(errShell, { title: "Usage unavailable." });
    }
  }
});

async function renderUsage() {
  syncRoute();
  await renderUsageTask.run();
}

function checkSelectedSeat() {
  if (!selected) return;
  const current = seats.find(seat => seatKey(seat) === seatKey(selected!));
  if (current) return;
  const sourceWarned = warnings.some(warning =>
    warning.machine === selected!.machine && (warning.team === null || warning.team === selected!.team),
  );
  if (!sourceWarned) {
    selected = null;
    emptyDetail("Seat is no longer available");
  }
}

const refreshAttentionTask = createNonOverlapping(async () => {
  try {
    const snapshot = await getJSON<AttentionSnapshot>("/api/attention");
    const nextEventsError = snapshot.eventsConnected ? null : snapshot.eventsError || "Alarm stream disconnected.";
    const seatsChanged = JSON.stringify(snapshot.seats) !== JSON.stringify(seats);
    const changed =
      !attentionLoaded || attentionUnavailable ||
      JSON.stringify(snapshot.items) !== JSON.stringify(attention) ||
      JSON.stringify(snapshot.warnings) !== JSON.stringify(warnings) ||
      snapshot.remoteAlarmsNote !== remoteAlarmsNote ||
      nextEventsError !== eventsError;
    attentionLoaded = true;
    attentionUnavailable = false;
    attention = snapshot.items;
    seats = snapshot.seats;
    warnings = snapshot.warnings;
    remoteAlarmsNote = snapshot.remoteAlarmsNote;
    eventsError = nextEventsError;
    updateAttentionBadge();
    if (seatsChanged || changed) syncDrawers();
    if (view === "attention") {
      const updated = snapshot.updatedAt
        ? new Date(snapshot.updatedAt).toLocaleTimeString()
        : new Date().toLocaleTimeString();
      const warningCount = warnings.length + (eventsError ? 1 : 0);
      notice.textContent = warningCount
        ? "Updated " + updated + " · " + warningCount + (warningCount === 1 ? " warning" : " warnings")
        : "Updated " + updated;
      if (changed) renderAttention();
      checkSelectedSeat();
    }
  } catch (error) {
    attentionUnavailable = true;
    if (view === "attention") {
      notice.textContent = "Refresh failed. " + String(error);
      renderAttention();
    }
  }
});

async function refreshAttention() {
  await refreshAttentionTask.run();
}

const refreshSeatsTask = createNonOverlapping(async () => {
  try {
    const snapshot = await getJSON<StatusSnapshot>("/api/status");
    const nextSeats = snapshot.seats;
    const nextWarnings = snapshot.warnings;
    const seatsChanged = JSON.stringify(nextSeats) !== JSON.stringify(seats);
    const changed =
      seatsChanged ||
      JSON.stringify(nextWarnings) !== JSON.stringify(warnings);
    seats = nextSeats;
    warnings = nextWarnings;
    if (seatsChanged) syncDrawers();
    if (view === "teams") {
      const updated = snapshot.updatedAt
        ? new Date(snapshot.updatedAt).toLocaleTimeString()
        : new Date().toLocaleTimeString();
      notice.textContent = warnings.length
        ? "Updated " + updated + " · " + warnings.length + (warnings.length === 1 ? " warning" : " warnings")
        : "Updated " + updated;
      if (changed) renderTeams();
      checkSelectedSeat();
    }
  } catch (error) {
    if (view === "teams") notice.textContent = String(error);
  }
});

async function refreshSeats() {
  await refreshSeatsTask.run();
}

const refreshInboxTask = createNonOverlapping(async () => {
  try {
    const snapshot = await getJSON<InboxSnapshot>("/api/inbox");
    const changed =
      !inboxLoaded || inboxUnavailable ||
      snapshot.windowLabel !== inboxWindowLabel ||
      JSON.stringify(snapshot.teams) !== JSON.stringify(inboxTeams) ||
      JSON.stringify(snapshot.warnings) !== JSON.stringify(inboxWarnings);
    inboxLoaded = true;
    inboxUnavailable = false;
    inboxWindowLabel = snapshot.windowLabel || INBOX_WINDOW_LABEL;
    inboxTeams = snapshot.teams;
    inboxWarnings = snapshot.warnings;
    if (changed) syncDrawers();
    if (view === "inbox") {
      const updated = snapshot.updatedAt
        ? new Date(snapshot.updatedAt).toLocaleTimeString()
        : new Date().toLocaleTimeString();
      notice.textContent = inboxWarnings.length
        ? "Updated " + updated + " · live · " + inboxWarnings.length + (inboxWarnings.length === 1 ? " warning" : " warnings")
        : "Updated " + updated + " · live";
      if (changed) renderInbox();
    }
  } catch (error) {
    inboxUnavailable = true;
    if (view === "inbox") {
      notice.textContent = "Refresh failed. " + String(error);
      renderInbox();
    }
  }
});

async function refreshInbox() {
  await refreshInboxTask.run();
}

// --- Read-only Vault view ---
// The drawer lists the vaults; the list pane is the open vault as a tree (vlist's tree plugin),
// narrowed by the filter field; the note pane renders the note. A file watcher pushes changes.

function stopVaultWatch() {
  vaultWatch?.close();
  vaultWatch = null;
}

function followVault(vault: string) {
  if (vaultWatch && vaultWatch.url.endsWith("vault=" + encodeURIComponent(vault))) return;
  stopVaultWatch();
  const stream = new EventSource("/api/vault/watch?" + new URLSearchParams({ vault }));
  vaultWatch = stream;
  let treeReload: ReturnType<typeof setTimeout> | null = null;
  stream.addEventListener("change", event => {
    if (view !== "vault" || selectedVault !== vault) return;
    const { paths } = JSON.parse((event as MessageEvent).data) as { paths: string[] };
    // The open note changed: read it again in place. Anything else may add or remove a note.
    if (selectedNotePath && paths.includes(selectedNotePath)) void openVaultNote(selectedNotePath, null, { keepScroll: true });
    if (paths.some(path => !vaultPaths.includes(path)) && treeReload === null) {
      treeReload = setTimeout(() => {
        treeReload = null;
        void loadVaultTree(vault);
      }, 500);
    }
  });
}

async function loadVaultTree(vault: string) {
  const result = await getJSON<{ nodes: VaultNode[]; truncated: boolean }>(
    "/api/vault/tree?" + new URLSearchParams({ vault }));
  if (view !== "vault" || selectedVault !== vault) return;
  vaultNodes = result.nodes;
  vaultPaths = notePaths(result.nodes);
  mountVaultTree();
}

function mountVaultTree() {
  const shell = activeViewShell;
  if (!shell || shell.view !== "vault") return;
  const { nodes, expand } = filterVaultTree(vaultNodes, vaultFilter);
  if (!nodes.length) {
    vaultTree?.destroy();
    vaultTree = null;
    showShellEmpty(shell, { title: vaultFilter ? "No note names match." : "This vault has no notes." });
    return;
  }
  clearShellEmpty(shell);
  if (vaultTree) {
    vaultTree.setNodes(nodes, expand);
    return;
  }
  shell.listHost.replaceChildren();
  vaultTree = createVaultTree({
    container: shell.listHost,
    nodes,
    expand,
    selected: selectedNotePath,
    onOpen: path => { void openVaultNote(path, null); },
    // A folder row opens its index.md / README.md when present.
    onFolder: folder => {
      const index = folderIndex(folder, vaultPaths);
      if (index && index !== selectedNotePath) void openVaultNote(index, null);
    },
  });
  shell.filterDisposers.push({ destroy: () => { vaultTree?.destroy(); vaultTree = null; } });
}

/**
 * Open a note in the note pane: the tree selects it and the viewer renders it.
 * `keepScroll` re-reads the open note in place (watcher); `reveal: false` leaves a phone
 * on the list (default note).
 */
async function openVaultNote(path: string, heading: string | null, options: { keepScroll?: boolean; reveal?: boolean } = {}) {
  const vault = selectedVault;
  if (!vault) return;
  selectedNotePath = path;
  queueMicrotask(() => syncRoute());
  vaultTree?.select(path);
  let note: { text: string; modifiedAt: string };
  try {
    note = await getJSON("/api/vault/note?" + new URLSearchParams({ vault, path }));
  } catch {
    if (selectedNotePath !== path) return;
    emptyDetail("This note can't be read", path);
    return;
  }
  if (view !== "vault" || selectedVault !== vault || selectedNotePath !== path) return;
  const scroller = detail.isConnected ? scrollParent(detail) : null;
  const scrollTop = options.keepScroll && scroller ? scroller.scrollTop : 0;
  clearDetail();
  addDetailBackButton("Back to " + vault);
  const viewer = trackDetail(createVaultViewer({
    onNavigate: (target, targetHeading) => {
      if (target === selectedNotePath && targetHeading) viewer.scrollToHeading(targetHeading);
      else void openVaultNote(target, targetHeading);
    },
  }));
  viewer.setFileList(flattenNotes(vaultNodes));
  detail.append(viewer.element);
  viewer.render({ vault, path, text: note.text, modifiedAt: note.modifiedAt, paths: vaultPaths });
  if (scroller) {
    if (options.keepScroll) scroller.scrollTop = scrollTop;
    else if (!(heading && viewer.scrollToHeading(heading))) scroller.scrollTop = 0;
  }
  if (options.reveal !== false) scaffold.show("detail");
}

/** Vault search on the filter field: the tree narrows as you type; the dropdown searches text. */
async function searchVaultText(query: string): Promise<VaultSearchHit[]> {
  const vault = selectedVault;
  if (!vault) return [];
  const { hits } = await getJSON<{ hits: VaultSearchHit[] }>(
    "/api/vault/search?" + new URLSearchParams({ vault, q: query }));
  return selectedVault === vault ? hits : [];
}

async function renderVault() {
  syncRoute();
  const shell = ensureViewShell("vault");
  if (!vaults.length) {
    try {
      vaults = (await getJSON<{ vaults: string[] }>("/api/vaults")).vaults;
    } catch {
      vaults = [];
    }
    if (view !== "vault") return;
  }
  if (!selectedVault || !vaults.includes(selectedVault)) selectedVault = vaults[0] ?? null;
  syncDrawers();
  syncRoute();
  updateShellHeader(shell, selectedVault ? "Vault · " + selectedVault : "Vault");
  updateShellWarnings(shell, []);
  if (!selectedVault) {
    showShellEmpty(shell, { title: "No vaults configured. Set CONSOLE_VAULTS_ROOT to browse read-only notes." });
    return;
  }
  if (!shell.filtersSig) {
    shell.filtersSig = "vault";
    const field = createTextField({ label: "Search notes", variant: "outlined", value: vaultFilter } as never);
    shell.filterDisposers.push(field);
    const input = (field as unknown as { input: HTMLInputElement }).input;
    const host = element("div", "", "vault-search-field");
    host.append(field.element);
    const search = attachVaultSearch({
      input,
      host,
      search: searchVaultText,
      onSelect: path => { void openVaultNote(path, null); },
      onFilter: query => {
        vaultFilter = query;
        mountVaultTree();
        syncRoute();
      },
    });
    shell.filterDisposers.push(search);
    shell.filtersSlot.replaceChildren(host);
  }
  if (!vaultNodes.length) showShellEmpty(shell, { loadingLabel: "Loading the vault", title: "Loading " + selectedVault + "…" });
  const vault = selectedVault;
  try {
    await loadVaultTree(vault);
  } catch {
    if (view === "vault" && selectedVault === vault) showShellEmpty(shell, { title: "This vault can't be read." });
    return;
  }
  followVault(vault);
  if (pendingSelection?.view === "vault") {
    const path = pendingSelection.id;
    pendingSelection = null;
    if (vaultPaths.includes(path)) {
      void openVaultNote(path, null);
      return;
    }
  }
  // With no note requested, the vault opens on its root index / README.
  if (!selectedNotePath) {
    const home = defaultNote(vaultNodes);
    if (home) void openVaultNote(home, null, { reveal: false });
  }
}

// --- URL hash route state ---

/** The item named in the URL, opened once its view has it. */
let pendingSelection: { view: ViewId; id: string } | null = null;
/** While a route is being applied, renders must not rewrite the hash. */
let applyingRoute = false;

function takePendingSelection<T extends { id: string | number }>(viewId: ViewId, rows: readonly T[]): T | null {
  if (!pendingSelection || pendingSelection.view !== viewId) return null;
  const id = pendingSelection.id;
  const row = rows.find(r => String(r.id) === id) ?? null;
  if (row) pendingSelection = null;
  return row;
}

const filterEntries = (filters: object): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(filters)) {
    if (typeof value === "string" && value) out[name] = value;
  }
  return out;
};

function currentRoute(): Route {
  if (view === "teams") {
    return { view, drawer: selectedTeamKey, filters: filterEntries(seatFilters), selection: selected ? seatKey(selected) : null };
  }
  if (view === "attention") {
    return {
      view,
      drawer: attentionFilter === "all" ? null : attentionFilter,
      filters: filterEntries(attentionFacetFilters),
      selection: selected ? seatKey(selected) : null,
    };
  }
  if (view === "inbox") {
    return {
      view,
      drawer: selectedInboxSelection.kind === "team" ? selectedInboxSelection.teamKey : null,
      filters: filterEntries({ ...inboxFacetFilters, state: inboxFilter === "all" ? "" : inboxFilter }),
      selection: selectedInboxId ?? (selected ? "seat:" + seatKey(selected) : null),
    };
  }
  if (view === "events") {
    return { view, drawer: selectedEventsTeamKey, filters: filterEntries(eventFilters), selection: selectedEventId };
  }
  if (view === "vault") {
    return { view, drawer: selectedVault, filters: filterEntries({ q: vaultFilter }), selection: selectedNotePath };
  }
  return {
    view,
    drawer: selectedUsageLab,
    filters: filterEntries({ lab: usageLabFilter ?? "", pace: usageStateFilter === "all" ? "" : usageStateFilter }),
    selection: selectedUsageAccount,
  };
}

const listScrollKey = () => scrollKey(currentRoute());

/** Writes the current place to the hash: replaceState, or pushState for a real view change. */
function syncRoute(push = false) {
  if (applyingRoute) return;
  const hash = formatRoute(currentRoute());
  if (hash === location.hash) return;
  if (push) history.pushState(null, "", hash);
  else history.replaceState(null, "", hash);
}

/** Opens the place a hash names: its view, drawer item, filters and open item. */
async function applyRoute(route: Route) {
  applyingRoute = true;
  try {
    pendingSelection = route.selection ? { view: route.view, id: route.selection } : null;
    const options: Parameters<typeof navigate>[1] = { fromRoute: true, filters: route.filters };
    if (route.view === "teams") options.teamKey = route.drawer;
    if (route.view === "attention" && route.drawer) options.attentionFilter = route.drawer as AttentionFilter;
    if (route.view === "inbox") {
      options.inboxSelection = route.drawer ? { kind: "team", teamKey: route.drawer } : { kind: "owner" };
      if (route.filters.state === "waiting" || route.filters.state === "answered") options.inboxFilter = route.filters.state;
    }
    if (route.view === "events") options.eventsTeamKey = route.drawer;
    if (route.view === "usage") options.usageLab = route.drawer;
    if (route.view === "vault") options.vault = route.drawer;
    await navigate(route.view, options);
    // A seat named in the URL: open its chat; a seat that is gone falls back to its team.
    const pending = pendingSelection as { view: ViewId; id: string } | null;
    if (pending && (pending.view === "teams" || pending.view === "attention" || pending.id.startsWith("seat:"))) {
      const key = pending.id.replace(/^seat:/, "");
      if (!seats.length) await refreshSeats();
      const seat = seats.find(s => seatKey(s) === key);
      pendingSelection = null;
      if (seat) {
        showSeat(seat);
      } else if (seats.length) {
        const team = teamOfSeatKey(key);
        if (team && seats.some(s => s.machine + ":" + s.team === team)) {
          await navigate("teams", { fromRoute: true, teamKey: team });
        }
      }
    }
  } finally {
    applyingRoute = false;
    syncRoute();
  }
}

window.addEventListener("popstate", () => {
  const route = parseRoute(location.hash);
  if (route && (route.view !== "vault" || VAULT_READY)) void applyRoute(route);
});

async function navigate(
  id: ViewId,
  options?: {
    inboxFilter?: InboxFilter;
    inboxSelection?: InboxSelection;
    teamKey?: string | null;
    attentionFilter?: AttentionFilter;
    eventsTeamKey?: string | null;
    usageLab?: string | null;
    /** The vault to open. */
    vault?: string | null;
    /** Filters named in the URL (applied after the view's reset). */
    filters?: Record<string, string>;
    /** Opened from the URL or history: replace, do not push. */
    fromRoute?: boolean;
  },
) {
  const changedView = id !== view;
  view = id;
  selected = null;
  selectedEventId = null;
  selectedInboxId = null;
  selectedTeamKey = id === "teams" ? (options?.teamKey ?? null) : null;
  if (id === "teams") {
    seatFilters = {};
  }
  if (id === "attention") {
    attentionFacetFilters = {};
    if (options?.attentionFilter !== undefined) {
      attentionFilter = options.attentionFilter;
    }
  }
  if (id === "inbox") {
    inboxFilter = options?.inboxFilter ?? "all";
    inboxFacetFilters = {};
    selectedInboxSelection = options?.inboxSelection ?? { kind: "owner" };
  }
  if (id === "events") {
    selectedEventsTeamKey = options?.eventsTeamKey ?? null;
    eventFilters = {};
  }
  if (id === "usage") {
    selectedUsageLab = options?.usageLab ?? null;
    usageLabFilter = null;
    usageStateFilter = "all";
    selectedUsageAccount = null;
  }
  if (id === "vault") {
    const nextVault = options?.vault ?? selectedVault;
    if (nextVault !== selectedVault) vaultNodes = [];
    // A fresh list pane: the filter field and the tree follow the vault and the URL's filter.
    if (activeViewShell?.view === "vault") clearList();
    selectedVault = nextVault;
    selectedNotePath = null;
    vaultFilter = options?.filters?.q ?? "";
  } else {
    stopVaultWatch();
  }
  const routeFilters = options?.filters;
  if (routeFilters) {
    const pick = (...names: string[]) => Object.fromEntries(names.filter(n => routeFilters[n]).map(n => [n, routeFilters[n]!]));
    if (id === "teams") seatFilters = pick("machine", "teamKey", "lab", "state", "role") as SeatListFilters;
    if (id === "attention") attentionFacetFilters = pick("machine", "teamKey", "lab", "state", "role") as typeof attentionFacetFilters;
    if (id === "inbox") inboxFacetFilters = pick("machine", "teamKey", "lab", "role") as typeof inboxFacetFilters;
    if (id === "events") eventFilters = pick("machine", "teamKey", "lab", "state", "role") as EventListFilters;
    if (id === "usage") {
      usageLabFilter = routeFilters.lab ?? null;
      const pace = routeFilters.pace;
      if (pace === "limited" || pace === "over_pace" || pace === "normal" || pace === "unknown") usageStateFilter = pace;
      if (pendingSelection?.view === "usage") {
        selectedUsageAccount = pendingSelection.id;
        pendingSelection = null;
      }
    }
  }
  if (!options?.fromRoute) {
    // A real view change is a history entry; a change inside the view replaces it.
    if (changedView) syncRoute(true);
    else syncRoute();
  }
  notice.textContent = "";
  setRailActive(id);
  syncDrawers();
  stopInboxPolling();
  emptyDetail(
    id === "attention" || id === "teams"
      ? "Select a seat to follow its work"
      : id === "inbox"
        ? "Select a message to read"
        : id === "events"
          ? "Select an event to inspect"
          : id === "vault"
            ? "Select a note to read"
            : USAGE_VIEW_TITLE,
    id === "attention" || id === "teams"
      ? "Follow live logs or remote snapshots and send a message."
      : id === "inbox"
        ? "Read-only peek across team and seat inboxes."
        : id === "events"
          ? "Live team activity, newest first."
          : id === "vault"
            ? "Read only. Search notes by name and text from the field above the tree."
            : "Select an account to view reporting windows, pace and daily tokens.",
  );
  scaffold.dismiss();
  if (id === "attention") {
    renderAttention(false);
    await refreshAttention();
  }
  if (id === "teams") {
    renderTeams(false);
    await refreshSeats();
  }
  if (id === "inbox") {
    renderInbox(false);
    if (!seats.length) void refreshSeats();
    await refreshInbox();
  }
  if (id === "events") {
    if (!seats.length) void refreshSeats();
    renderEvents(false);
    followEvents();
  }
  if (id === "vault") {
    await renderVault();
  }
  if (id === "usage") {
    await renderUsage();
  }
}

connectLive();
// Open the view named in the URL hash (so reloads stay in place), else Inbox.
{
  const route = parseRoute(location.hash);
  if (route && (route.view !== "vault" || VAULT_READY)) await applyRoute(route);
  else await navigate("attention", { fromRoute: true });
  syncRoute();
}
window.addEventListener("pagehide", () => {
  stopSeatLog();
  stopInboxPolling();
  liveStream?.close();
  stopVaultWatch();
  // Revoke in-memory sent-image object URLs when leaving the page.
  sentImages.releaseAll();
});
