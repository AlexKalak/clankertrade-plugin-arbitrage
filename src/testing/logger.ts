import { pino } from "pino";
import type { Logger } from "../logger.js";

/** Silent logger for tests (no output, real logging API). */
export const silentLogger: Logger = pino({ level: "silent" });
