import {useSyncExternalStore} from "react";
import type {Destination, Source} from "./workspace-sources";

// The source picker and the current conversation are mounted in separate React roots.
type Request = {room:Destination; finish(refs?:Source[]):void};
const listeners = new EventTarget();
let pending:Request | undefined;
function change(value:Request | undefined) {
  pending = value;
  listeners.dispatchEvent(new Event("change"));
}
export function requestTimeline(room:Destination, finish:Request["finish"]) {
  const request = {room,finish};
  change(request);
  return () => {if (pending === request) change(undefined);};
}
const subscribe = (listener:()=>void) => {
  listeners.addEventListener("change",listener);
  return () => listeners.removeEventListener("change",listener);
};
export const useTimelineRequest = () => useSyncExternalStore(subscribe,() => pending);
export function finishTimeline(request:Request,refs?:Source[]) {
  if (pending !== request) return;
  change(undefined);
  request.finish(refs);
}
export function abandonTimeline(request:Request) {
  if (pending === request) change(undefined);
}
