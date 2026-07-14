import { pino, type Logger } from "pino";

export type { Logger };

/**
 * Root logger. Level is read directly from the environment here (before config
 * validation) so that config-loading failures are still logged at the intended
 * verbosity. Pretty-prints in development when a TTY is attached.
 */
export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  ...(process.stdout.isTTY
    ? { transport: { target: "pino-pretty", options: { colorize: true } } }
    : {}),
});
