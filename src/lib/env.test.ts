import { test, expect } from "bun:test";
import { parseEnv } from "./env";

const KEY = "a".repeat(64);
const base = { APP_ENCRYPTION_KEY: KEY, DATABASE_URL: "postgres://localhost/meta" };

test("throws when APP_ENCRYPTION_KEY is missing or wrong length", () => {
  expect(() => parseEnv({ DATABASE_URL: "x" })).toThrow();
  expect(() => parseEnv({ ...base, APP_ENCRYPTION_KEY: "short" })).toThrow();
});
