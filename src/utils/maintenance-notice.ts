const MAINTENANCE_NOTICE = `Sentry Wizard is in maintenance mode. It is moving to the Sentry CLI as \`sentry wizard\`.
Learn more: https://cli.sentry.dev/commands/wizard/
`;

let printed = false;

/**
 * Prints the maintenance notice to stderr once per process, so it does not
 * mix with prompts or output on stdout and never waits for input.
 */
export function printMaintenanceNotice(): void {
  if (printed) {
    return;
  }
  printed = true;
  process.stderr.write(MAINTENANCE_NOTICE);
}
