import { resultsToJson, resultsToXlsx } from "./export";
import type { ResultSet } from "./types";

self.onmessage = ({ data }: MessageEvent<{ format: string; grids: ResultSet[] }>) => {
  try {
    const bytes = data.format === "json" ? new TextEncoder().encode(resultsToJson(data.grids)) : resultsToXlsx(data.grids);
    self.postMessage({ bytes }, { transfer: [bytes.buffer] });
  } catch (reason) {
    self.postMessage({ error: String(reason) });
  }
};
