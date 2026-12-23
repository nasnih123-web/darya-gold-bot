// Bundles the local trade-copier relay (copier-relay/src) into ONE file, dist-relay/copier-relay.cjs, with the
// `ws` library inlined, so the owner needs only Node.js (no npm install). Also writes start scripts.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

rmSync("dist-relay", { recursive: true, force: true });
mkdirSync("dist-relay", { recursive: true });
await build({
  entryPoints: ["copier-relay/src/main.ts"],
  outfile: "dist-relay/copier-relay.cjs",
  bundle: true,
  platform: "node",
  target: "node18",
  format: "cjs",
  minify: false,
  legalComments: "inline",
  // optional native speed-ups of `ws`; it falls back to pure JS when they are absent
  external: ["bufferutil", "utf-8-validate"],
  logLevel: "info",
});
writeFileSync("dist-relay/start-relay-windows.cmd", "@echo off\r\ncd /d %~dp0\r\nnode copier-relay.cjs --log relay-log.jsonl\r\npause\r\n");
writeFileSync("dist-relay/start-relay.sh", "#!/bin/sh\ncd \"$(dirname \"$0\")\"\nexec node copier-relay.cjs --log relay-log.jsonl\n", { mode: 0o755 });
cpSync("copier-relay/README.fa.md", "dist-relay/README.fa.md");
console.log("relay build ok → dist-relay/");
