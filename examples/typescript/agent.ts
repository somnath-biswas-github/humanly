import { createServer } from "node:http";
import { once } from "node:events";
import { refundReply } from "./refund.js";

export async function startFixture() {
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "GET" && request.url === "/ready") {
      response.setHeader("Content-Type", "text/plain");
      response.end("humanly-refund-v1");
      return;
    }
    const route = request.url?.match(/^\/agent\/(control|faulty|missing)$/);
    if (!route || request.method !== "POST") {
      response.writeHead(404).end("{}");
      return;
    }
    try {
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 65536) throw Error("Request too large");
      }
      const { message, history, turn } = JSON.parse(body);
      if (typeof message !== "string" || !Array.isArray(history))
        throw Error("Invalid request");
      response.end(JSON.stringify(refundReply(route[1], turn)));
    } catch {
      response.writeHead(400).end("{}");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    base: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`,
  };
}
