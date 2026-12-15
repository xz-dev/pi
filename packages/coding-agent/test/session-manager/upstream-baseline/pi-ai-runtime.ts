/**
 * Narrow runtime resolution for `@earendil-works/pi-ai` inside the baseline
 * driver processes. Both session-manager implementations import only two
 * runtime values from pi-ai (everything else is type-only and erased):
 * `uuidv7` and `getCurrentSystemMessage`. pins.ts proves the underlying source
 * files are byte-identical between upstream and this commit, so resolving them
 * from local source is lossless for either implementation. Importing the full
 * pi-ai index would pull every provider into the driver process for no gain.
 */
export { getCurrentSystemMessage } from "../../../../ai/src/utils/transcript.ts";
export { uuidv7 } from "../../../../ai/src/utils/uuid.ts";
