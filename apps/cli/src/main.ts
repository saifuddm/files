import { run } from "./cli.ts";
import { nodeContext } from "./context.ts";

process.exitCode = await run(process.argv.slice(2), nodeContext());
