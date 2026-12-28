// Single snackbar message for the live connection in plain words; raw errors stay in Events.

export type LiveFeedState = "live" | "reconnecting" | "stopped";

export type LiveFeedSummary = { label: string; state: LiveFeedState };

const MAX_NAMES = 3;

function joinNames(names: string[]): string {
  if (names.length <= MAX_NAMES) return names.join(", ");
  return names.slice(0, MAX_NAMES).join(", ") + " and " + (names.length - MAX_NAMES) + " more";
}

/**
 * The one line the snackbar shows, or null when every feed is live.
 * Feeds with the same label are merged, never repeated.
 */
export function liveSnackbarMessage(feeds: readonly LiveFeedSummary[], stalled: boolean): string | null {
  const down = feeds.filter(feed => feed.state !== "live");
  const names = [...new Set(down.map(feed => feed.label))];
  if (!names.length && !stalled) return null;
  const retrying = stalled || down.some(feed => feed.state === "reconnecting");
  const head = names.length ? "Lost the live link to " + joinNames(names) : "Lost the live link";
  return retrying ? head + " · retrying" : head;
}
