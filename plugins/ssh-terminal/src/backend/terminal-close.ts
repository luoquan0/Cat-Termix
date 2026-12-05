export type TerminalCloseNotification =
  | { type: "session_ended"; code: 0 }
  | {
      type: "disconnected";
      message: string;
      graceful: false;
      exitCode?: number;
    };

/**
 * A zero exit code is the only close treated as an intentional shell exit.
 * Missing or non-zero exit status can result from a transport failure and must
 * leave the terminal tab available for reconnect/recovery.
 */
export function classifyTerminalClose(
  code: number | null,
): TerminalCloseNotification {
  if (code === 0) return { type: "session_ended", code: 0 };
  return {
    type: "disconnected",
    message:
      code === null
        ? "Connection lost"
        : `SSH shell exited unexpectedly with code ${code}`,
    graceful: false,
    ...(code === null ? {} : { exitCode: code }),
  };
}
