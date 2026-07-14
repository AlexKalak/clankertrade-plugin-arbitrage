import "reflect-metadata";
import { existsSync } from "node:fs";

// Repository tests connect to Postgres via DATABASE_DSN / TEST_DATABASE_DSN.
// Load .env so those are available (Vitest doesn't populate process.env from it).
if (existsSync(".env")) {
  process.loadEnvFile(".env");
}
