import { createContext, useContext } from "react";
import type { createRendererReads } from "./renderer-reads.ts";

export const RendererReads = createContext<ReturnType<typeof createRendererReads> | null>(null);

export function useRendererReads() {
  const reads = useContext(RendererReads);
  if (!reads) throw new Error("Missing renderer reads provider");
  return reads;
}
