import {createContext} from "react";
import type {ChannelMessage} from "../relay/contracts";

export function selectableMessage(row: ChannelMessage) {
  return !row.membership && !row.huddle && !!(row.content || row.attachments.length) &&
    (!row.delivery || row.delivery === "accepted" || row.delivery === "seen");
}

export const MessageSelection = createContext<{
  rows: ReadonlyMap<string, ChannelMessage>;
  toggle(row: ChannelMessage): void;
  label: string;
} | null>(null);
