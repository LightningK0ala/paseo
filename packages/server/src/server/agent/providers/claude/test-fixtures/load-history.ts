import pino from "pino";

import { ClaudeAgentClient } from "../agent.js";

/** Resumes a session in its own process, so a test can choose how much heap it gets. */
const [sessionId, cwd] = process.argv.slice(2);
const client = new ClaudeAgentClient({
  logger: pino({ level: "silent" }),
  resolveVersion: async () => "2.1.220",
});
const session = await client.resumeSession({ provider: "claude", sessionId }, { cwd });
let events = 0;
for await (const _event of session.streamHistory()) events += 1;
await session.close();
process.stdout.write(JSON.stringify({ events }));
