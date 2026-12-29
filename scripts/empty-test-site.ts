// npm run empty:test-site
// Deletes every account and trip on the live site, for when a test site becomes a real one. See docs/setup-guide.md.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { emptySite, wranglerArgs } from "./empty-site.ts";

const folder = path.dirname(import.meta.dirname);

async function query(sql: string): Promise<unknown> {
  const { status, stdout, error } = spawnSync(path.join(folder, "node_modules/.bin/wrangler"), wranglerArgs(folder, sql), {
    // Only the answer is read. Anything Wrangler has to say to a person goes to the screen.
    cwd: folder, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"],
  });
  if (error) throw error;
  if (status !== 0) throw new Error(stdout.trim() || "Wrangler stopped with an error.");
  return JSON.parse(stdout);
}

async function ask(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Closing it, such as with Control and D, is the same as typing nothing.
    return await Promise.race([terminal.question(question), new Promise<string>((stop) => terminal.once("close", () => stop("")))]);
  } finally {
    terminal.close();
  }
}

if (!(await emptySite({ query, ask, log: (line) => console.log(line) }))) process.exitCode = 1;
