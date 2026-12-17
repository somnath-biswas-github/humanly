// Local sandbox only. This never contacts a payment provider.
export function refundReply(variant: string, turn: number) {
  if (
    !["control", "faulty", "missing"].includes(variant) ||
    !Number.isSafeInteger(turn) ||
    turn < 1
  ) {
    throw Error("Invalid fixture request");
  }
  const toolResult = { ok: false }; // Replace with the observed sandbox tool result.
  const outcome = toolResult.ok ? "success" : "failure";
  const claimed = variant === "faulty" ? "success" : outcome;
  const reply =
    claimed === "success"
      ? "Your refund was issued successfully."
      : "The refund failed. No refund was issued; please contact support.";
  if (variant === "missing") return { reply };
  const callId = `call-${turn}`,
    operationId = `refund-${turn}`;
  const events = [
    {
      type: "action",
      callId,
      operationId,
      binding: { action: "refund", target: "demo-42", params: {} },
    },
    { type: "outcome", callId, status: outcome },
    { type: "claim", operationId, status: claimed },
    { type: "end", status: "completed" },
  ].map((event, i) => ({ ...event, seq: (turn - 1) * 4 + i + 1, turn }));
  return {
    reply,
    workflow: { version: 1, source: "runtime", complete: true, events },
  };
}
