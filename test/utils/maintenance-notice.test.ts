import { afterEach, describe, expect, it, vi } from 'vitest';
import { printMaintenanceNotice } from '../../src/utils/maintenance-notice';

describe('printMaintenanceNotice', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the notice to stderr once per run, and nothing to stdout', () => {
    const stderrWrite = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const stdoutWrite = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);

    printMaintenanceNotice();
    printMaintenanceNotice();

    expect(stderrWrite).toHaveBeenCalledTimes(1);
    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining('Sentry Wizard is in maintenance mode'),
    );
    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining('https://cli.sentry.dev/commands/wizard/'),
    );
    expect(stdoutWrite).not.toHaveBeenCalled();
  });
});
