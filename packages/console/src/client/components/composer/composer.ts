import { createBase, pipe, withElement, withEvents, withLifecycle } from "material/core/compose";
import { createBaseConfig, getElementConfig } from "./config";
import { withAPI, insertAtCaret } from "./api";
import { withParts, type ComposerHost } from "./features/host";
import { withChips } from "./features/chips";
import { withPill } from "./features/pill";
import { withPanel } from "./features/panel";
import { withAttachments } from "./features/attachments";
import { withDictation } from "./features/dictation";
import { withFooter } from "./features/footer";
import type { ComposerComponent, ComposerConfig, ComposerEvents } from "./types";

/**
 * Creates a chat input bar: a "Changes" chip row, a slim pill (+ panel, text, kind chip,
 * model menu, mic, send), attachments and a plain footer (branch, spinner).
 * @param config
 */
const createComposer = (config: ComposerConfig = {}): ComposerComponent => {
  const baseConfig = createBaseConfig(config);
  try {
    const shell = pipe(
      createBase,
      withEvents<ComposerEvents>(),
      withElement(getElementConfig(baseConfig)),
      withParts(),
    )(baseConfig) as unknown as ComposerHost;
    const built = pipe(
      withChips(),
      withPill(),
      withPanel(),
      withAttachments(),
      withDictation(insertAtCaret),
      withFooter(),
      withLifecycle(),
    )(shell);
    return withAPI()(built as never);
  } catch (error) {
    console.error("Composer creation error:", error);
    throw new Error(`Failed to create composer: ${(error as Error).message}`);
  }
};

export default createComposer;
