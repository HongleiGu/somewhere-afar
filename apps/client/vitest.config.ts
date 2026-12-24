import { defineConfig } from "vitest/config";

// Tests run in Node against the real hub (no browser plugins needed).
export default defineConfig({ test: { environment: "node" } });
