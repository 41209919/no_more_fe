import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Machine } from "../machine/compile.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export type Platform = "android" | "ios";

interface PlatformLayout {
  /** where the shell sources live in this repository */
  sources: string;
  /** where machine.json belongs inside the generated project */
  machinePath: string;
}

const LAYOUT: Record<Platform, PlatformLayout> = {
  android: { sources: "platform/android", machinePath: join("app", "src", "main", "assets", "machine.json") },
  ios: { sources: "platform/ios", machinePath: join("Resources", "machine.json") },
};

function copyTree(srcDir: string, destDir: string, written: string[], prefix: string): void {
  for (const entry of readdirSync(srcDir)) {
    const src = join(srcDir, entry);
    if (statSync(src).isDirectory()) {
      copyTree(src, destDir, written, `${prefix}${entry}/`);
      continue;
    }
    const dest = join(destDir, entry);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    written.push(relative(destDir, dest).replace(/\\/g, "/"));
  }
}

export function platformSourcesDir(platform: Platform): string {
  return join(REPO_ROOT, LAYOUT[platform].sources);
}

/**
 * Copy the checked-in platform shell into outDir and drop the compiled machine next to it.
 * The shell itself never re-derives semantics: it reads machine.json and runs its own port of
 * the virtual machine, so behaviour stays pinned to the same IR as the web demo.
 */
export function writePlatformShell(machine: Machine, platform: Platform, outDir: string): string[] {
  const sources = platformSourcesDir(platform);
  if (!existsSync(sources)) throw new Error(`missing platform shell at ${sources}`);
  const written: string[] = [];
  copyTree(sources, outDir, written, "");
  const machinePath = join(outDir, LAYOUT[platform].machinePath);
  mkdirSync(dirname(machinePath), { recursive: true });
  writeFileSync(machinePath, JSON.stringify(machine, null, 2), "utf8");
  written.push(relative(outDir, machinePath).replace(/\\/g, "/"));
  return written.sort();
}
