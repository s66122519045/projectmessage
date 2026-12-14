import { messenger } from "./messenger.js";
import { line } from "./line.js";

export const channels = { messenger, line };

export function channelOf(conv) {
  return channels[conv?.channel] || messenger;
}
