import type { CompanionApp } from "../companion-app.js";

export type CliState = ReturnType<CompanionApp["getCliState"]>;
export const cliCredential = (port: number) => "cli-token-" + port;

export class CliError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export function requireInput(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CliError("INVALID_INPUT", message);
}

export function positiveInt(value: string, name: string): number {
  requireInput(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)), name + " 必须是正整数");
  return Number(value);
}
