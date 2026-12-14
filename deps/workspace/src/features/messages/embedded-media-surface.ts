import { createContext } from "react";

/** The surrounding desktop surface when a conversation is embedded in another UI. */
export const EmbeddedMediaSurface = createContext<{
  className: string;
  colorMode: string;
  closeLabel: string;
  quoteLabel?: string;
} | null>(null);
