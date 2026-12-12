// A stand-in for ZCode's app-server (`zcode app-server --stdio`) in the isolated instance: the
// plugin is started with ZCODE_CLI_PATH naming this file, so the real ZCode is never run — the
// plugin takes the path from the environment when the file exists, and would otherwise use the
// real one, which it looks for at an absolute path that the fake HOME does not reach.
//
// It answers the one request the Skills settings page makes, `skills/referenceCatalog`, from
// zcode-catalog.json beside it, and declines everything else with "Method not found". Every
// start and every request is appended to zcode-app-server.log beside it, so a round can count
// how many times the catalog was asked for.
//
// The protocol, as the plugin's ZcodeProtocolClient writes it: one JSON object per line on
// stdin, { id, method, params }; the reply is { id, result } or { id, error } on stdout.
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

if (process.argv.slice(2).join(" ") !== "app-server --stdio") {
  process.stderr.write("fake zcode app-server: started for something other than `app-server --stdio`\n");
  process.exit(2);
}
const note = (line) => {
  try {
    appendFileSync(join(__dirname, "zcode-app-server.log"), `${new Date().toISOString()} ${process.pid} ${line}\n`);
  } catch {
    // A log that cannot be written is no reason to stop answering.
  }
};
note("start");

const reply = (message) => {
  if (!process.stdout.destroyed) process.stdout.write(`${JSON.stringify(message)}\n`);
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    // A notification or an event carries no id and wants no answer.
    if (!message || typeof message !== "object" || message.id === undefined || typeof message.method !== "string") continue;
    note(`request ${message.method}`);
    if (message.method === "skills/referenceCatalog") {
      let result = { skills: [] };
      try {
        result = JSON.parse(readFileSync(join(__dirname, "zcode-catalog.json"), "utf8"));
      } catch {
        // No catalog file: an empty one.
      }
      reply({ id: message.id, result });
      continue;
    }
    reply({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
});
process.stdin.on("end", () => process.exit(0));
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(signal, () => process.exit(0));
