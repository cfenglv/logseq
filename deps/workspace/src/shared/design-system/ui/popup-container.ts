import { createContext, type RefObject } from "react";

/** An embedded view can keep menus inside its host's modal and theme. */
export const PopupContainer = createContext<RefObject<HTMLElement | null> | undefined>(undefined);
