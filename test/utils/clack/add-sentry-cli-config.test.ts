import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSentryCliConfig } from '../../../src/utils/clack';

vi.mock('@clack/prompts', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('addSentryCliConfig', () => {
  let projectDir: string;
  let gitignorePath: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project'));
    gitignorePath = path.join(projectDir, '.gitignore');
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('creates .gitignore with the config file when it does not exist', async () => {
    await addSentryCliConfig({ authToken: 'sntrys_test' });

    expect(
      fs.readFileSync(path.join(projectDir, '.sentryclirc'), 'utf8'),
    ).toContain('token=sntrys_test');
    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      '\n# Sentry Config File\n.sentryclirc\n',
    );
  });

  it('adds the config file when .gitignore only mentions it in a comment', async () => {
    fs.writeFileSync(gitignorePath, '# .sentryclirc\n');

    await addSentryCliConfig({ authToken: 'sntrys_test' });

    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      '# .sentryclirc\n\n# Sentry Config File\n.sentryclirc\n',
    );
  });

  it('does not add the config file again when .gitignore has it', async () => {
    fs.writeFileSync(gitignorePath, 'node_modules\n/.sentryclirc\n');

    await addSentryCliConfig({ authToken: 'sntrys_test' });

    expect(fs.readFileSync(gitignorePath, 'utf8')).toBe(
      'node_modules\n/.sentryclirc\n',
    );
  });
});
