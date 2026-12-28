import { COMPOSER_EVENTS } from "../constants";
import { listen, type ComposerHost } from "./host";

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  start(): void;
  stop(): void;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};

/** The mic button: browser dictation into the field, where the browser has it. */
export const withDictation = (insert: (host: ComposerHost, text: string) => void) => <T extends ComposerHost>(host: T): T & {
  dictation: { stop(): void; isAvailable(): boolean };
} => {
  const mic = host.parts.mic;
  const scope = globalThis as unknown as Record<string, unknown>;
  const Ctor = (scope.SpeechRecognition ?? scope.webkitSpeechRecognition) as (new () => Recognition) | undefined;
  const available = host.config.dictation !== false && !!Ctor;
  let session: Recognition | null = null;

  if (!available) {
    mic.disabled = true;
    const why = host.config.dictation === false ? "Dictation is off" : "Dictation isn't available in this browser";
    mic.setAttribute("aria-label", why);
    mic.title = why;
  }
  const stop = () => session?.stop();
  listen(host, mic, "click", () => {
    if (!Ctor || !available) return;
    if (session) {
      session.stop();
      return;
    }
    const current = new Ctor();
    session = current;
    current.lang = navigator.language || "en-US";
    current.interimResults = false;
    current.continuous = true;
    current.onresult = event => {
      let heard = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!;
        if (result.isFinal) heard += result[0]!.transcript;
      }
      if (heard.trim()) insert(host, heard.trim());
    };
    current.onend = () => {
      session = null;
      mic.classList.remove(host.part("mic") + "--listening");
      mic.setAttribute("aria-pressed", "false");
    };
    current.onerror = event => host.emit(COMPOSER_EVENTS.NOTICE, { message: "Dictation stopped · " + event.error });
    mic.classList.add(host.part("mic") + "--listening");
    mic.setAttribute("aria-pressed", "true");
    current.start();
  });
  host.cleanups.push(stop);
  return { ...host, dictation: { stop, isAvailable: () => available } };
};
