import { useSyncExternalStore } from "react";
import type { RelaySession } from "./src/features/relay/session";

export type ConnectionLabels = {
  connecting: string;
  reconnecting: string;
  unavailable: string;
  offlineHistory: string;
};

export function ChatConnectionNotice({session, labels, waitingForHistory = false}: {
  session: RelaySession;
  labels: ConnectionLabels;
  waitingForHistory?: boolean;
}) {
  const status = useSyncExternalStore(session.live.subscribe, () => session.live.snapshot().status);
  if (status === "connected") return null;
  const message = status === "connecting" ? labels.connecting
    : status === "retrying" ? labels.reconnecting : labels.unavailable;
  return <p className="ls-buzz-connection-notice" role="status">
    {message}{waitingForHistory && status !== "connecting" && <> {labels.offlineHistory}</>}
  </p>;
}
