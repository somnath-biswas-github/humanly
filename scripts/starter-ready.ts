import { setTimeout as sleep } from "node:timers/promises";

// Only the sandbox advertises this marker. Never probe a developer's real agent.
export async function waitForStarter(base: string, timeout = 30000) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base))
    throw Error("Fixture agent must be local");
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/ready`, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(1000, deadline - Date.now())),
        ),
        redirect: "error",
      });
      if (response.ok && (await response.text()) === "humanly-refund-v1")
        return;
      throw Error(
        `Unexpected service at ${base}. Use the LangGraph starter from this checkout, not your own agent. Check the port and restart the starter.`,
      );
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof DOMException))
        throw error;
    }
    await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  throw Error(
    `LangGraph is not ready at ${base}. Start python examples/langgraph/agent.py, wait for Ready and check the port. No evaluation ran.`,
  );
}
