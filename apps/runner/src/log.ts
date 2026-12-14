/**
 * JSON lines on stderr (the container's log driver rotates them). Only codes, counts and ids go in: never the
 * credential, a frame's payload, a message's text or a tool's arguments.
 */
export type LogFields = Readonly<Record<string, string | number | boolean>>;
export type Logger = (level: "info" | "warn" | "error", msg: string, fields?: LogFields) => void;

export const jsonLogger: Logger = (level, msg, fields) => {
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), level, msg, ...fields })}\n`);
};

export const silentLogger: Logger = () => {};
