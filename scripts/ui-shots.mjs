import { main } from "./ui-shots/cli.mjs";

// The shared UI screenshot tool: what it does is said in ui-shots/README.md.
//
//   node scripts/ui-shots.mjs --help
const code = await main(process.argv.slice(2));
process.exitCode = code;
