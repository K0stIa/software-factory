// Fails when React Compiler reports an error for any component under SF_SRC_DIR (default app/src).
import { transformSync } from "@babel/core";
import fs from "node:fs";
import path from "node:path";

const root = process.env.SF_SRC_DIR || "app/src";
const files = fs.readdirSync(root, { recursive: true })
  .map((f) => path.join(root, String(f)))
  .filter((f) => /\.[jt]sx?$/.test(f) && fs.statSync(f).isFile())
  .sort();

let errors = 0;
let compiled = 0;
for (const file of files) {
  const events = [];
  transformSync(fs.readFileSync(file, "utf8"), {
    filename: file,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [["babel-plugin-react-compiler", {
      panicThreshold: "none",
      logger: { logEvent: (_file, event) => events.push(event) },
    }]],
  });
  for (const e of events) {
    if (e.kind === "CompileSuccess") compiled++;
    if (e.kind === "CompileError") {
      errors++;
      const line = e.detail?.details?.[0]?.loc?.start?.line ?? e.fnLoc?.start?.line ?? "?";
      console.log(file + ":" + line + " CompileError [" + e.detail?.options?.category + "] " + e.detail?.options?.reason + ": " + (e.detail?.options?.description ?? ""));
    }
  }
}
console.log("react-compiler: " + files.length + " files, " + compiled + " functions compiled, " + errors + " errors");
process.exit(errors === 0 ? 0 : 1);
