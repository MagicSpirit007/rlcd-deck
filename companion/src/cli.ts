#!/usr/bin/env node
import { runCli } from "./cli/run.js";

const argv = process.argv.slice(2);
const { exitCode, text } = await runCli(argv);
const stream = exitCode && !argv.includes("--json") ? process.stderr : process.stdout;
stream.write(text + "\n");
process.exitCode = exitCode;
