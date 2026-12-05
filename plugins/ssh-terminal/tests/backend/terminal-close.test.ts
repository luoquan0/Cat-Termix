import { describe, expect, it } from "vitest";
import { classifyTerminalClose } from "../../src/backend/terminal-close.js";

describe("terminal close classification", () => {
  it("closes the tab only after a successful shell exit", () => {
    expect(classifyTerminalClose(0)).toEqual({
      type: "session_ended",
      code: 0,
    });
  });

  it(
    "keeps the terminal recoverable after a transport close without an exit code",
    () => {
      expect(classifyTerminalClose(null)).toEqual({
        type: "disconnected",
        message: "Connection lost",
        graceful: false,
      });
    },
  );

  it(
    "treats a non-zero shell exit as unexpected instead of closing the tab",
    () => {
      expect(classifyTerminalClose(255)).toEqual({
        type: "disconnected",
        message: "SSH shell exited unexpectedly with code 255",
        graceful: false,
        exitCode: 255,
      });
    },
  );
});
