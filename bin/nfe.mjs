#!/usr/bin/env node
// Thin launcher: Node >= 24 runs the TypeScript sources directly (type stripping),
// so the toolchain has zero build step and zero runtime dependencies.
import("../src/cli.ts").then((m) => m.main(process.argv.slice(2)));
