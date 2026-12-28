/** The command line itself was wrong, or a rule of the CLI refused it. Exit code 2. */
export class UsageError extends Error {
  constructor(
    message: string,
    public readonly recoveryAction?: string,
  ) {
    super(message);
  }
}

/** The command was understood and could not be carried out. Exit code 1. */
export class CliError extends Error {
  constructor(
    message: string,
    public readonly recoveryAction?: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

/** The person pressed Ctrl+C while the command was waiting. Exit code 130. */
export class Interrupted extends Error {}
