import { createIcon, el } from "../dom";
import { COMPOSER_ICONS } from "../constants";
import type { ComposerHost } from "./host";
import type { ComposerContext, ComposerStatusTone } from "../types";
import { contextLabel, contextLevel, contextShare, reportedContext, type ContextLevel } from "../context";

/** The line under the composer, plain text: the branch on the left, a spinner at the right while busy. */
export const withFooter = () => <T extends ComposerHost>(host: T): T & {
  footer: {
    setBranch(branch: string | null): void;
    setBusy(busy: boolean): void;
    setStatus(text: string, tone?: ComposerStatusTone): void;
    setContext(context: ComposerContext | null): void;
  };
} => {
  const footer = el("div", host.part("footer"));
  const branch = el("span", host.part("branch"));
  // A short status by the spinner (e.g. "Live"), announced politely.
  const status = el("span", host.part("status"));
  status.setAttribute("role", "status");
  const spinner = el("span", host.part("spinner"));
  spinner.setAttribute("role", "progressbar");
  spinner.setAttribute("aria-label", "Working");
  // Context usage ring: amber from 80%, red from 90%, "—" when unreported; hover shows
  // used / limit and reported timestamp. Uses its own part name ("context-meter").
  const meter = el("span", host.part("context-meter"));
  meter.setAttribute("role", "img");
  const dash = el("span", host.part("context-none"), "—");
  dash.setAttribute("aria-hidden", "true");
  const SVG = "http://www.w3.org/2000/svg";
  const ring = document.createElementNS(SVG, "svg");
  ring.setAttribute("viewBox", "0 0 20 20");
  ring.setAttribute("class", host.part("context-ring"));
  ring.setAttribute("aria-hidden", "true");
  const track = document.createElementNS(SVG, "circle");
  const arc = document.createElementNS(SVG, "circle");
  for (const circle of [track, arc]) {
    circle.setAttribute("cx", "10");
    circle.setAttribute("cy", "10");
    circle.setAttribute("r", "8");
    circle.setAttribute("fill", "none");
    circle.setAttribute("stroke-width", "3");
  }
  track.setAttribute("class", host.part("context-track"));
  arc.setAttribute("class", host.part("context-arc"));
  arc.setAttribute("transform", "rotate(-90 10 10)");
  ring.append(track, arc);
  meter.append(ring, dash);
  footer.append(branch, status, meter, spinner);
  host.element.append(footer);
  host.parts.footer = footer;
  host.parts.branch = branch;
  host.parts.spinner = spinner;

  const setBranch = (value: string | null) => {
    branch.replaceChildren();
    if (value) {
      branch.append(createIcon(COMPOSER_ICONS.BRANCH), el("span", host.part("branch-name"), value));
      branch.title = value;
    }
    branch.hidden = !value;
  };
  const setBusy = (busy: boolean) => {
    spinner.hidden = !busy;
  };
  // The small dot before the status shows the lasting state: live, retrying or a snapshot.
  const tones: ComposerStatusTone[] = ["live", "retrying", "snapshot"];
  const setStatus = (text: string, tone?: ComposerStatusTone) => {
    status.textContent = text;
    status.title = text;
    for (const each of tones) status.classList.toggle(host.part("status") + "--" + each, each === tone);
  };
  const levels: ContextLevel[] = ["amber", "red"];
  const setContext = (context: ComposerContext | null) => {
    const valid = reportedContext(context);
    const label = contextLabel(valid);
    meter.title = label;
    meter.setAttribute("aria-label", label);
    ring.style.display = valid ? "" : "none";
    dash.hidden = !!valid;
    const level = valid ? contextLevel(contextShare(valid)) : "ok";
    for (const each of levels) meter.classList.toggle(host.part("context-meter") + "--" + each, each === level);
    if (!valid) return;
    const length = 2 * Math.PI * 8;
    arc.setAttribute("stroke-dasharray", (contextShare(valid) * length).toFixed(2) + " " + length.toFixed(2));
  };
  setContext(null);
  setBranch(host.config.branch ?? null);
  setBusy(!!host.config.busy);
  return { ...host, footer: { setBranch, setBusy, setStatus, setContext } };
};
