import { startFixture } from "../examples/typescript/agent.js";
import { walkthrough } from "./behavioural-demo.js";
const { server, base } = await startFixture();
try {
  await walkthrough(undefined, base);
} finally {
  server.close();
  server.closeAllConnections();
}
