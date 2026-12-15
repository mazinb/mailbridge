import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseConfig } from "../src/config.js";

it("config/mailbridge.example.yaml is valid", () => {
  const cfg = parseConfig(readFileSync("config/mailbridge.example.yaml", "utf8"), { ZORO_WEBHOOK_SECRET: "x" });
  expect(cfg.routes.length).toBeGreaterThan(0);
});
