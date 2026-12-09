#!/usr/bin/env node
/**
 * Fetch the rlm sources pi-agy imports (extensions/rlm/) from github.com/ymadd/pi-rlm at the tag pinned in
 * package.json (`piBuild.rlmRef`). extensions/rlm/ is git-ignored; it is rebuilt when the pinned ref changes.
 *
 * RLM_SRC=<path to a pi-rlm checkout> copies from a local checkout instead (for changes not yet tagged).
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { rlmRepo, rlmRef } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).piBuild;
const DEST = join(ROOT, "extensions", "rlm");
const MARK = join(DEST, ".ref");
const want = process.env.RLM_SRC ? `local:${resolve(process.env.RLM_SRC)}` : `${rlmRepo}@${rlmRef}`;

if (!process.env.RLM_SRC && existsSync(MARK) && readFileSync(MARK, "utf8").trim() === want) process.exit(0);

let src = process.env.RLM_SRC ? resolve(process.env.RLM_SRC) : undefined;
let tmp;
if (!src) {
  tmp = mkdtempSync(join(tmpdir(), "pi-rlm-"));
  execFileSync("git", ["clone", "--quiet", "--depth", "1", "--branch", rlmRef, `https://github.com/${rlmRepo}.git`, tmp], { stdio: "inherit" });
  src = tmp;
}
try {
  rmSync(DEST, { recursive: true, force: true });
  cpSync(join(src, "extensions", "rlm"), DEST, { recursive: true });
  writeFileSync(MARK, want + "\n");
  console.log(`extensions/rlm ← ${want}`);
} finally {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}
