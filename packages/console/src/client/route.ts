// URL hash routing so reloads reopen the same view and selection:
//   #/<view>/<drawer>?<filter>=<value>&sel=<selection>
// e.g. #/teams/local%3Aalpha-core?lab=google&sel=local%3Areviewer-1%40alpha-core
// Pure: parse and format only (the app reads and applies it).

export const ROUTE_VIEWS = ["attention", "teams", "inbox", "events", "vault", "usage"] as const;
export type RouteView = (typeof ROUTE_VIEWS)[number];

export type Route = {
  view: RouteView;
  /** The drawer item: a team key, a project key, "owner", a lab… (view-specific). */
  drawer: string | null;
  /** Filters by name; empty values are left out. */
  filters: Record<string, string>;
  /** The open item: a seat key, a message id, an event id, an account. */
  selection: string | null;
};

const SELECTION = "sel";

/** A vault note lives in the path: #/vault/<vault>/<folder>/<note>.md */
const pathStyle = (route: Pick<Route, "view" | "drawer">) => route.view === "vault" && !!route.drawer;

export function formatRoute(route: Route): string {
  let hash = "#/" + route.view;
  if (route.drawer) hash += "/" + encodeURIComponent(route.drawer);
  if (pathStyle(route) && route.selection) hash += "/" + route.selection.split("/").map(encodeURIComponent).join("/");
  const params = new URLSearchParams();
  for (const name of Object.keys(route.filters).sort()) {
    const value = route.filters[name];
    if (value && name !== SELECTION) params.set(name, value);
  }
  if (route.selection && !pathStyle(route)) params.set(SELECTION, route.selection);
  const query = params.toString();
  return query ? hash + "?" + query : hash;
}

/** Reads a hash; null when it names no known view (then the console opens its default). */
export function parseRoute(hash: string): Route | null {
  const raw = hash.replace(/^#/, "");
  if (!raw.startsWith("/")) return null;
  const [path = "", query = ""] = raw.slice(1).split("?");
  const [viewPart, ...rest] = path.split("/");
  const view = ROUTE_VIEWS.find(v => v === viewPart);
  if (!view) return null;
  let drawer: string | null = null;
  let selection: string | null = null;
  try {
    if (view === "vault" && rest.length) {
      drawer = decodeURIComponent(rest[0]!) || null;
      selection = rest.slice(1).map(decodeURIComponent).join("/") || null;
    } else if (rest.length) {
      drawer = decodeURIComponent(rest.join("/")) || null;
    }
  } catch {
    drawer = null;
    selection = null;
  }
  const params = new URLSearchParams(query);
  const filters: Record<string, string> = {};
  for (const [name, value] of params) {
    if (!value) continue;
    if (name === SELECTION) selection = value;
    else filters[name] = value;
  }
  return { view, drawer, filters, selection };
}

/** The team a seat key belongs to ("local:reviewer-1@alpha-core" → "local:alpha-core"). */
export function teamOfSeatKey(key: string): string | null {
  const match = /^([^:]+):[^@]+@(.+)$/.exec(key);
  return match ? match[1] + ":" + match[2] : null;
}

/** The sessionStorage key for a list's scroll position (per view and drawer item). */
export function scrollKey(route: Pick<Route, "view" | "drawer">, list = "list"): string {
  return "console.scroll." + route.view + "." + (route.drawer ?? "") + "." + list;
}
