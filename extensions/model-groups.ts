/** Pi entry: cross-protocol model groups with fallback and circuit breakers. */
import { registerPiModelGroupsExtension } from "../src/index.js";
import type { ExtensionAPILike } from "../src/types.js";

export default function modelGroupsExtension(pi: ExtensionAPILike): void {
  registerPiModelGroupsExtension(pi);
}
