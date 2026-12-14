import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { rolldown } from "rolldown";

const root = createRequire(new URL("../../package.json", import.meta.url));
const webpack = root("webpack");
const ts = root("typescript");
const dest = path.resolve("../../static/workspace");
const entry = path.resolve("node_modules/.cache/workspace-runtime.cjs");

// Keep the protocol adapters in the module's dependency tree until webpack
// resolves the Node exports of nostr-tools and ws for Electron.
const runtime = await rolldown({
  input: "workspace-runtime.ts",
  platform: "node",
  external: [/^nostr-tools(?:\/|$)/, /^node:/, "ws"],
  transform: { define: { "import.meta.env": "{}" } },
  plugins: [{
    name: "raw-text",
    load(id) {
      if (id.endsWith("?raw")) {
        return "export default " + JSON.stringify(readFileSync(id.slice(0, -4), "utf8"));
      }
    },
  }],
});
try {
  await runtime.write({ file: entry, format: "cjs", codeSplitting: false });
} finally {
  await runtime.close();
}

await new Promise((resolve, reject) => {
  webpack({
    mode: "production", target: "node", devtool: false, entry,
    output: { path: dest, filename: "buzz-runtime.cjs", library: { type: "commonjs2" } },
    // Use the built-in ws framing rather than optional native bindings.
    plugins: [new webpack.DefinePlugin({
      "process.env.WS_NO_BUFFER_UTIL": "true",
      "process.env.WS_NO_UTF_8_VALIDATE": "true",
    })],
    optimization: { minimize: false },
    performance: { hints: false },
  }, (err, stats) => {
    if (err) return reject(err);
    if (stats.hasErrors()) return reject(new Error(stats.toString({ all: false, errors: true })));
    resolve();
  });
});

for (const name of ["LICENSE", "NOTICE.md"]) {
  copyFileSync(name, path.join(dest, name));
}

for (const name of ["bundled/codex/rpc", "features/agent-protection/json-stream"]) {
  const source = readFileSync("src/" + name + ".ts", "utf8");
  const output = path.join(dest, "compiled", name + ".js");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  mkdirSync(path.dirname(output), { recursive: true });
  writeFileSync(output, outputText);
}
