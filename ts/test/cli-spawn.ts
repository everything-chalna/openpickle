// Test entry: runs the CLI against a base URL passed as an argument, never via the environment.
import { runCli } from "../src/cli.ts";

const [baseUrl, ...args] = process.argv.slice(2);
if (!baseUrl) {
  console.error("missing base url");
  process.exit(2);
}
process.exit(await runCli(args, { baseUrl, env: process.env }));
