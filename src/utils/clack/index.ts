import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { setInterval } from 'node:timers';
import { URL } from 'node:url';
import * as path from 'path';
import { NPM } from '../../utils/package-manager';
// @ts-expect-error - clack is ESM and TS complains about that. It works though
import * as clack from '@clack/prompts';
import * as Sentry from '@sentry/node';
import axios from 'axios';
import chalk from 'chalk';
import { gte, minVersion, validRange } from 'semver';
import opn from 'opn';
import { traceStep } from '../../telemetry';
import { WIZARD_VERSION } from '../../version';
import { debug } from '../debug';
import {
  type PackageDotJson,
  getPackageVersion,
  hasPackageInstalled,
} from '../package-json';
import {
  type PackageManager,
  _detectPackageManger,
  packageManagers,
} from '../package-manager';
import { fulfillsVersionRange } from '../semver';
import type { Feature, SentryProjectData, WizardOptions } from '../types';
import { getUncommittedOrUntrackedFilePaths, isInGitRepo } from '../git';
import { gitignoreHasEntry } from '../sentrycli-utils';

export const SENTRY_DOT_ENV_FILE = '.env.sentry-build-plugin';
export const SENTRY_CLI_RC_FILE = '.sentryclirc';
export const SENTRY_PROPERTIES_FILE = 'sentry.properties';

const SAAS_URL = 'https://sentry.io/';

const DUMMY_AUTH_TOKEN = '_YOUR_SENTRY_AUTH_TOKEN_';

interface WizardProjectData {
  apiKeys?: {
    token?: string;
  };
  projects?: SentryProjectData[];
}

export interface CliSetupConfig {
  filename: string;
  name: string;
  gitignore: boolean;

  likelyAlreadyHasAuthToken(contents: string): boolean;
  tokenContent(authToken: string): string;

  likelyAlreadyHasOrgAndProject(contents: string): boolean;
  orgAndProjContent(org: string, project: string): string;

  likelyAlreadyHasUrl?(contents: string): boolean;
  urlContent?(url: string): string;
}

export interface CliSetupConfigContent {
  authToken: string;
  org?: string;
  project?: string;
  url?: string;
}

export const rcCliSetupConfig: CliSetupConfig = {
  filename: SENTRY_CLI_RC_FILE,
  name: 'source maps',
  gitignore: true,
  likelyAlreadyHasAuthToken: function (contents: string): boolean {
    return !!(contents.includes('[auth]') && contents.match(/token=./g));
  },
  tokenContent: function (authToken: string): string {
    return `[auth]\ntoken=${authToken}`;
  },
  likelyAlreadyHasOrgAndProject: function (contents: string): boolean {
    return !!(
      contents.includes('[defaults]') &&
      contents.match(/org=./g) &&
      contents.match(/project=./g)
    );
  },
  orgAndProjContent: function (org: string, project: string): string {
    return `[defaults]\norg=${org}\nproject=${project}`;
  },
};

export const propertiesCliSetupConfig: Required<CliSetupConfig> = {
  filename: SENTRY_PROPERTIES_FILE,
  gitignore: true,
  name: 'debug files',
  likelyAlreadyHasAuthToken(contents: string): boolean {
    return !!contents.match(/auth\.token=./g);
  },
  tokenContent(authToken: string): string {
    return `auth.token=${authToken}`;
  },
  likelyAlreadyHasOrgAndProject(contents: string): boolean {
    return !!(
      contents.match(/defaults\.org=./g) &&
      contents.match(/defaults\.project=./g)
    );
  },
  orgAndProjContent(org: string, project: string): string {
    return `defaults.org=${org}\ndefaults.project=${project}`;
  },
  likelyAlreadyHasUrl(contents: string): boolean {
    return !!contents.match(/defaults\.url=./g);
  },
  urlContent(url: string): string {
    return `defaults.url=${url}`;
  },
};

/**
 * Aborts the wizard and sets the Sentry transaction status to `cancelled` or `aborted`.
 *
 * @param message The message to display to the user.
 * @param status The status to set on the Sentry transaction. Defaults to `1`.
 */
export async function abort(message?: string, status?: number): Promise<never> {
  clack.outro(message ?? 'Wizard setup cancelled.');
  const activeSpan = Sentry.getActiveSpan();
  const rootSpan = activeSpan ? Sentry.getRootSpan(activeSpan) : undefined;
  // 'cancelled' doesn't increase the `failureRate()` shown in the Sentry UI
  // 'aborted' increases the failure rate
  // see: https://docs.sentry.io/product/insights/overview/metrics/#failure-rate
  if (rootSpan) {
    rootSpan.setStatus({
      code: status === 0 ? 1 : 2, // 1 = ok/cancelled, 2 = error/aborted
      message: status === 0 ? 'cancelled' : 'aborted',
    });
    rootSpan.end();
  }
  const sentrySession = Sentry.getCurrentScope().getSession();
  if (sentrySession) {
    sentrySession.status = status === 0 ? 'abnormal' : 'crashed';
    Sentry.captureSession(true);
  }
  await Sentry.flush(3000).catch(() => {
    // Ignore flush errors during abort
  });
  return process.exit(status ?? 1);
}

export async function abortIfCancelled<T>(
  input: T | Promise<T>,
): Promise<Exclude<T, symbol>> {
  if (clack.isCancel(await input)) {
    clack.cancel('Wizard setup cancelled.');
    const activeSpan = Sentry.getActiveSpan();
    const rootSpan = activeSpan ? Sentry.getRootSpan(activeSpan) : undefined;
    if (rootSpan) {
      rootSpan.setStatus({ code: 1, message: 'cancelled' });
      rootSpan.end();
    }
    Sentry.captureSession(true);
    await Sentry.flush(3000).catch(() => {
      // Ignore flush errors during abort
    });
    process.exit(0);
  } else {
    return input as Exclude<T, symbol>;
  }
}

export function printWelcome(options: {
  wizardName: string;
  promoCode?: string;
  message?: string;
  telemetryEnabled?: boolean;
}): void {
  // eslint-disable-next-line no-console
  console.log('');
  clack.intro(chalk.inverse(` ${options.wizardName} `));

  let welcomeText =
    options.message ||
    `The ${options.wizardName} will help you set up Sentry for your application.\nThank you for using Sentry :)`;

  if (options.promoCode) {
    welcomeText = `${welcomeText}\n\nUsing promo-code: ${options.promoCode}`;
  }

  welcomeText = `${welcomeText}\n\nVersion: ${WIZARD_VERSION}`;

  if (options.telemetryEnabled) {
    welcomeText = `${welcomeText}

This wizard sends telemetry data and crash reports to Sentry. This helps us improve the Wizard.
You can turn this off at any time by running ${chalk.cyanBright(
      'sentry-wizard --disable-telemetry',
    )}.`;
  }

  clack.note(welcomeText);
}

/**
 * Confirms if the user wants to continue with the wizard if the project is not a git repository.
 *
 * @param options.ignoreGitChanges If true, the wizard will not check if the project is a git repository.
 * @param options.cwd The directory of the project. If undefined, the current process working directory will be used.
 */
export async function confirmContinueIfNoOrDirtyGitRepo({
  ignoreGitChanges,
  cwd,
  nonInteractive = false,
}: {
  ignoreGitChanges: boolean | undefined;
  cwd: string | undefined;
  nonInteractive?: boolean;
}): Promise<void> {
  return traceStep('check-git-status', async () => {
    if (
      !isInGitRepo({
        cwd: cwd,
      }) &&
      ignoreGitChanges !== true
    ) {
      if (nonInteractive) {
        clack.log.error(
          'Project is not inside a git repository in non-interactive mode. Run from a git repository or pass --ignore-git-changes to skip this safety check.',
        );
        Sentry.setTag('continue-without-git', false);
        await abort();
      }

      const continueWithoutGit = await abortIfCancelled(
        clack.confirm({
          message:
            'You are not inside a git repository. The wizard will create and update files. Do you want to continue anyway?',
        }),
      );

      Sentry.setTag('continue-without-git', continueWithoutGit);

      if (!continueWithoutGit) {
        await abort(undefined, 0);
      }
      // return early to avoid checking for uncommitted files
      return;
    }

    const uncommittedOrUntrackedFilePaths = getUncommittedOrUntrackedFilePaths({
      cwd: cwd,
    });

    if (uncommittedOrUntrackedFilePaths.length && ignoreGitChanges !== true) {
      clack.log.warn(
        `You have uncommitted or untracked files in your repo:

${uncommittedOrUntrackedFilePaths.map((file) => `- ${file}`).join('\n')}

The wizard will create and update files.`,
      );

      if (nonInteractive) {
        clack.log.error(
          'Project has uncommitted or untracked files in non-interactive mode. Commit or stash your changes, or pass --ignore-git-changes to skip this safety check.',
        );
        Sentry.setTag('continue-with-dirty-repo', false);
        await abort();
      }

      const continueWithDirtyRepo = await abortIfCancelled(
        clack.confirm({
          message: 'Do you want to continue anyway?',
        }),
      );

      Sentry.setTag('continue-with-dirty-repo', continueWithDirtyRepo);

      if (!continueWithDirtyRepo) {
        await abort(undefined, 0);
      }
    }
  });
}

export async function askToInstallSentryCLI(): Promise<boolean> {
  return await abortIfCancelled(
    clack.confirm({
      message:
        "You don't have Sentry CLI installed. Do you want to install it?",
    }),
  );
}

export async function askForItemSelection(
  items: string[],
  message: string,
): Promise<{ value: string; index: number }> {
  const selection: { value: string; index: number } | symbol =
    await abortIfCancelled(
      clack.select({
        maxItems: 12,
        message: message,
        options: items.map((item, index) => {
          return {
            value: { value: item, index: index },
            label: item,
          };
        }),
      }),
    );

  return selection;
}

export async function confirmContinueIfPackageVersionNotSupported({
  packageId,
  packageName,
  packageVersion,
  acceptableVersions,
  note,
}: {
  packageId: string;
  packageName: string;
  packageVersion: string;
  acceptableVersions: string;
  note?: string;
}): Promise<void> {
  return traceStep(`check-package-version`, async () => {
    Sentry.setTag(`${packageName.toLowerCase()}-version`, packageVersion);
    const isSupportedVersion = fulfillsVersionRange({
      acceptableVersions,
      version: packageVersion,
      canBeLatest: true,
    });

    if (isSupportedVersion) {
      Sentry.setTag(`${packageName.toLowerCase()}-supported`, true);
      return;
    }

    clack.log.warn(
      `You have an unsupported version of ${packageName} installed:

  ${packageId}@${packageVersion}`,
    );

    clack.note(
      note ??
        `Please upgrade to ${acceptableVersions} if you wish to use the Sentry Wizard.`,
    );
    const continueWithUnsupportedVersion = await abortIfCancelled(
      clack.confirm({
        message: 'Do you want to continue anyway?',
      }),
    );
    Sentry.setTag(
      `${packageName.toLowerCase()}-continue-with-unsupported-version`,
      continueWithUnsupportedVersion,
    );

    if (!continueWithUnsupportedVersion) {
      await abort(undefined, 0);
    }
  });
}

const JS_SDK_V11_MIGRATION_GUIDE_URL =
  'https://docs.sentry.io/platforms/javascript/migration/v10-to-v11/';

/** Docs guide slugs of the SDKs that have a platform-specific migration guide. */
const JS_SDK_V11_MIGRATION_GUIDE_SLUGS: Record<string, string> = {
  '@sentry/angular': 'angular',
  '@sentry/cloudflare': 'cloudflare',
  '@sentry/nextjs': 'nextjs',
  '@sentry/nuxt': 'nuxt',
  '@sentry/react-router': 'react-router',
  '@sentry/remix': 'remix',
  '@sentry/sveltekit': 'sveltekit',
};

function getSdkV11MigrationGuideUrl(packageName: string): string {
  const slug = JS_SDK_V11_MIGRATION_GUIDE_SLUGS[packageName];

  return slug
    ? `https://docs.sentry.io/platforms/javascript/guides/${slug}/migration/v10-to-v11/`
    : JS_SDK_V11_MIGRATION_GUIDE_URL;
}

/**
 * Logs a link to the v10 to v11 migration guide if @param packageName is
 * already installed at a version below v11. The wizard updates the SDK to v11,
 * which contains breaking changes the user must apply to their code.
 */
export function printSdkV11MigrationGuideIfOutdated(
  packageName: string,
  packageJson: PackageDotJson,
): void {
  const installedRange = getPackageVersion(packageName, packageJson);
  const installedVersion =
    installedRange && validRange(installedRange)
      ? minVersion(installedRange)
      : null;

  if (!installedVersion || gte(installedVersion, '11.0.0')) {
    return;
  }

  clack.log.warn(
    `The wizard updates ${chalk.cyan(
      packageName,
    )} to version 11, which has ${chalk.bold('breaking changes')}.
Follow the migration guide to update your code: ${chalk.cyan(
      getSdkV11MigrationGuideUrl(packageName),
    )}`,
  );
}

type InstallPackageOptions = {
  /** The string that is passed to the package manager CLI as identifier to install (e.g. `@sentry/nextjs`, or `@sentry/nextjs@^8`) */
  packageName: string;
  alreadyInstalled: boolean;
  askBeforeUpdating?: boolean;
  /** Overrides what is shown in the installation logs in place of the `packageName` option. Useful if the `packageName` is ugly (e.g. `@sentry/nextjs@^8`) */
  packageNameDisplayLabel?: string;
  packageManager?: PackageManager;
  /** Add force install flag to command to skip install precondition fails */
  forceInstall?: boolean;
  /** Install as a dev dependency (@default: false) */
  devDependency?: boolean;
};

/**
 * Installs or updates a package with the user's package manager.
 *
 * IMPORTANT: This function modifies the `package.json`! Be sure to re-read
 * it if you make additional modifications to it after calling this function!
 */
export async function installPackage({
  packageName,
  alreadyInstalled,
  askBeforeUpdating = true,
  packageNameDisplayLabel,
  packageManager,
  forceInstall = false,
  devDependency = false,
}: InstallPackageOptions): Promise<{ packageManager?: PackageManager }> {
  return traceStep('install-package', async () => {
    if (alreadyInstalled && askBeforeUpdating) {
      const shouldUpdatePackage = await abortIfCancelled(
        clack.confirm({
          message: `The ${chalk.bold.cyan(
            packageNameDisplayLabel ?? packageName,
          )} package is already installed. Do you want to update it to the latest version?`,
        }),
      );

      if (!shouldUpdatePackage) {
        return {};
      }
    }

    const sdkInstallSpinner = clack.spinner();

    const pkgManager = packageManager || (await getPackageManager());

    if (pkgManager.name === 'pnpm') {
      clack.log.info(
        `If you use pnpm 11, dependency build scripts require explicit approval. If installation fails with ${chalk.cyan(
          'ERR_PNPM_IGNORED_BUILDS',
        )}, review the pending packages, run ${chalk.cyan(
          'pnpm approve-builds',
        )}, and then rerun the wizard.`,
      );
    }

    sdkInstallSpinner.start(
      `${alreadyInstalled ? 'Updating' : 'Installing'} ${chalk.bold.cyan(
        packageNameDisplayLabel ?? packageName,
      )} with ${chalk.bold(pkgManager.label)}.`,
    );

    try {
      await new Promise<void>((resolve, reject) => {
        const installArgs = [
          pkgManager.installCommand,
          ...(devDependency ? ['-D'] : []),
          pkgManager.registry
            ? `${pkgManager.registry}:${packageName}`
            : packageName,
          ...(pkgManager.flags ? pkgManager.flags.split(' ') : []),
          ...(forceInstall ? [pkgManager.forceInstallFlag] : []),
        ];

        const stringifiedInstallCmd = `${pkgManager.name} ${installArgs.join(
          ' ',
        )}`;

        function handleErrorAndReject(
          code: number | null,
          cause: Error | string,
          type: 'spawn_error' | 'process_error',
        ) {
          const output = [stdout, stderr].filter(Boolean).join('\n');
          // Write a log file so we can better troubleshoot issues
          fs.writeFileSync(
            join(
              process.cwd(),
              `sentry-wizard-installation-error-${Date.now()}.log`,
            ),
            output,
            { encoding: 'utf8' },
          );

          Sentry.captureException('Package Installation Error', {
            tags: {
              'install-command': stringifiedInstallCmd,
              'package-manager': pkgManager.name,
              'package-name': packageName,
              'error-type': type,
            },
          });

          reject(
            new Error(
              `Installation command ${chalk.cyan(
                stringifiedInstallCmd,
              )} exited with code ${code ?? 'null'}.`,
              {
                cause,
              },
            ),
          );
        }

        const installProcess = childProcess.spawn(
          pkgManager.name,
          installArgs,
          {
            shell: true,
            // Ignoring Yarn `stdout` to prevent certain node + yarn v4 (observed on ubuntu + snap)
            // combinations from crashing here. See #851
            stdio: [
              'pipe',
              pkgManager.name === 'yarn' ? 'ignore' : 'pipe',
              'pipe',
            ],
          },
        );

        let stdout = '';
        let stderr = '';

        // Defining data as unknown to avoid TS and ESLint errors because of `any` type
        installProcess.stdout?.on('data', (data: unknown) => {
          if (data && data.toString && typeof data.toString === 'function') {
            stdout += data.toString();
          }
        });
        installProcess.stderr?.on('data', (data: unknown) => {
          if (data && data.toString && typeof data.toString === 'function') {
            stderr += data.toString();
          }
        });

        installProcess.on('error', (err) => {
          handleErrorAndReject(null, err, 'spawn_error');
        });

        installProcess.on('close', (code) => {
          if (code !== 0) {
            handleErrorAndReject(code, stderr, 'process_error');
          } else {
            resolve();
          }
        });
      });
    } catch (e) {
      sdkInstallSpinner.stop('Installation failed.');
      clack.log.error(
        `${chalk.red(
          'Encountered the following error during installation:',
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        )}\n\n${e}\n\n${chalk.dim(
          "The wizard has created a `sentry-wizard-installation-error-*.log` file. Review it for sensitive information before sharing it. If you think this issue is caused by the Sentry wizard, create an issue on GitHub and include the redacted log file's content:\nhttps://github.com/getsentry/sentry-wizard/issues",
        )}`,
      );
      await abort();
    }

    sdkInstallSpinner.stop(
      `${alreadyInstalled ? 'Updated' : 'Installed'} ${chalk.bold.cyan(
        packageNameDisplayLabel ?? packageName,
      )} with ${chalk.bold(pkgManager.label)}.`,
    );

    return { packageManager: pkgManager };
  });
}

export async function addSentryCliConfig(
  { authToken, org, project, url }: CliSetupConfigContent,
  setupConfig: CliSetupConfig = rcCliSetupConfig,
): Promise<void> {
  return traceStep('add-sentry-cli-config', async () => {
    const configPath = join(process.cwd(), setupConfig.filename);
    const configExists = fs.existsSync(configPath);

    let configContents =
      (configExists && fs.readFileSync(configPath, 'utf8')) || '';
    configContents = addAuthTokenToSentryConfig(
      configContents,
      authToken,
      setupConfig,
    );
    configContents = addOrgAndProjectToSentryConfig(
      configContents,
      org,
      project,
      setupConfig,
    );
    configContents = addUrlToSentryConfig(configContents, url, setupConfig);

    try {
      await fs.promises.writeFile(configPath, configContents, {
        encoding: 'utf8',
        flag: 'w',
      });
      clack.log.success(
        `${configExists ? 'Saved' : 'Created'} ${chalk.cyan(
          setupConfig.filename,
        )}.`,
      );
    } catch {
      clack.log.warning(
        `Failed to add auth token to ${chalk.cyan(
          setupConfig.filename,
        )}. Uploading ${
          setupConfig.name
        } during build will likely not work locally.`,
      );
    }

    if (setupConfig.gitignore) {
      await addCliConfigFileToGitIgnore(setupConfig.filename);
    } else {
      clack.log.warn(
        chalk.yellow('DO NOT commit auth token to your repository!'),
      );
    }
  });
}

function addAuthTokenToSentryConfig(
  configContents: string,
  authToken: string | undefined,
  setupConfig: CliSetupConfig,
): string {
  if (!authToken) {
    return configContents;
  }

  if (setupConfig.likelyAlreadyHasAuthToken(configContents)) {
    clack.log.warn(
      `${chalk.cyan(
        setupConfig.filename,
      )} already has auth token. Will not add one.`,
    );
    return configContents;
  }

  const newContents = `${configContents}\n${setupConfig.tokenContent(
    authToken,
  )}\n`;
  clack.log.success(
    `Added auth token to ${chalk.cyan(
      setupConfig.filename,
    )} for you to test uploading ${setupConfig.name} locally.`,
  );
  return newContents;
}

function addOrgAndProjectToSentryConfig(
  configContents: string,
  org: string | undefined,
  project: string | undefined,
  setupConfig: CliSetupConfig,
): string {
  if (!org || !project) {
    return configContents;
  }

  if (setupConfig.likelyAlreadyHasOrgAndProject(configContents)) {
    clack.log.warn(
      `${chalk.cyan(
        setupConfig.filename,
      )} already has org and project. Will not add them.`,
    );
    return configContents;
  }

  const newContents = `${configContents}\n${setupConfig.orgAndProjContent(
    org,
    project,
  )}\n`;
  clack.log.success(
    `Added default org and project to ${chalk.cyan(
      setupConfig.filename,
    )} for you to test uploading ${setupConfig.name} locally.`,
  );
  return newContents;
}

function addUrlToSentryConfig(
  configContents: string,
  url: string | undefined,
  setupConfig: CliSetupConfig,
): string {
  if (!url || !setupConfig.urlContent || !setupConfig.likelyAlreadyHasUrl) {
    return configContents;
  }

  if (setupConfig.likelyAlreadyHasUrl(configContents)) {
    clack.log.warn(
      `${chalk.cyan(setupConfig.filename)} already has url. Will not add one.`,
    );
    return configContents;
  }

  const newContents = `${configContents}\n${setupConfig.urlContent(url)}\n`;
  clack.log.success(
    `Added default url to ${chalk.cyan(
      setupConfig.filename,
    )} for you to test uploading ${setupConfig.name} locally.`,
  );
  return newContents;
}

export async function addDotEnvSentryBuildPluginFile(
  authToken: string,
): Promise<void> {
  const envVarContent = `# DO NOT commit this file to your repository!
# The SENTRY_AUTH_TOKEN variable is picked up by the Sentry Build Plugin.
# It's used for authentication when uploading source maps.
# You can also set this env variable in your own \`.env\` files and remove this file.
SENTRY_AUTH_TOKEN=${authToken}
`;

  const dotEnvFilePath = join(process.cwd(), SENTRY_DOT_ENV_FILE);
  const dotEnvFileExists = fs.existsSync(dotEnvFilePath);

  if (dotEnvFileExists) {
    const dotEnvFileContent = fs.readFileSync(dotEnvFilePath, 'utf8');

    const hasAuthToken = !!dotEnvFileContent.match(
      /^\s*SENTRY_AUTH_TOKEN\s*=/g,
    );

    if (hasAuthToken) {
      clack.log.warn(
        `${chalk.bold.cyan(
          SENTRY_DOT_ENV_FILE,
        )} already has auth token. Will not add one.`,
      );
    } else {
      try {
        await fs.promises.writeFile(
          dotEnvFilePath,
          `${dotEnvFileContent}\n${envVarContent}`,
          {
            encoding: 'utf8',
            flag: 'w',
          },
        );
        clack.log.success(
          `Added auth token to ${chalk.bold.cyan(SENTRY_DOT_ENV_FILE)}`,
        );
      } catch {
        clack.log.warning(
          `Failed to add auth token to ${chalk.bold.cyan(
            SENTRY_DOT_ENV_FILE,
          )}. Uploading source maps during build will likely not work locally.`,
        );
      }
    }
  } else {
    try {
      await fs.promises.writeFile(dotEnvFilePath, envVarContent, {
        encoding: 'utf8',
        flag: 'w',
      });
      clack.log.success(
        `Created ${chalk.bold.cyan(
          SENTRY_DOT_ENV_FILE,
        )} with auth token for you to test source map uploading locally.`,
      );
    } catch {
      clack.log.warning(
        `Failed to create ${chalk.bold.cyan(
          SENTRY_DOT_ENV_FILE,
        )} with auth token. Uploading source maps during build will likely not work locally.`,
      );
    }
  }

  await addCliConfigFileToGitIgnore(SENTRY_DOT_ENV_FILE);
}

async function addCliConfigFileToGitIgnore(filename: string): Promise<void> {
  const gitignorePath = join(process.cwd(), '.gitignore');

  try {
    const gitignoreContent = fs.existsSync(gitignorePath)
      ? await fs.promises.readFile(gitignorePath, 'utf8')
      : '';
    if (gitignoreHasEntry(gitignoreContent, filename)) {
      clack.log.info(
        `${chalk.bold('.gitignore')} already has ${chalk.bold(
          filename,
        )}. Will not add it again.`,
      );
      return;
    }

    await fs.promises.appendFile(
      gitignorePath,
      `\n# Sentry Config File\n${filename}\n`,
      { encoding: 'utf8' },
    );
    clack.log.success(
      `Added ${chalk.cyan(filename)} to ${chalk.cyan('.gitignore')}.`,
    );
  } catch {
    clack.log.error(
      `Failed adding ${chalk.cyan(filename)} to ${chalk.cyan(
        '.gitignore',
      )}. Please add it manually!`,
    );
  }
}

/**
 * Returns the changed or untracked files for the formatter step, or null if not
 * in a git repo or nothing changed.
 */
function getFormatterTargetFiles(): string[] | null {
  if (!isInGitRepo({ cwd: undefined })) {
    return null;
  }

  const changedOrUntrackedFiles =
    getUncommittedOrUntrackedFilePaths().filter(Boolean);

  return changedOrUntrackedFiles.length ? changedOrUntrackedFiles : null;
}

/** Resolves a package's bin entry point from the target project, or null. */
function resolveFormatterBinary(
  packageName: string,
  binName: string,
): string | null {
  const requireFromProject = createRequire(join(process.cwd(), 'package.json'));

  const packageJsonCandidates: string[] = [];
  try {
    packageJsonCandidates.push(
      requireFromProject.resolve(`${packageName}/package.json`),
    );
  } catch {
    // Package may not expose package.json via exports; fall through.
  }
  packageJsonCandidates.push(
    join(process.cwd(), 'node_modules', packageName, 'package.json'),
  );

  for (const packageJsonPath of packageJsonCandidates) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
        bin?: string | Record<string, string>;
      };
      const relativeBin =
        typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
      if (relativeBin) {
        return join(dirname(packageJsonPath), relativeBin);
      }
    } catch {
      // Try the next candidate.
    }
  }

  return null;
}

/**
 * Runs a formatter without passing file names through a shell (command
 * injection) and with a `--` separator (option injection). POSIX runs `npx`
 * directly; Windows resolves the bin and runs it via Node, since `npx.cmd`
 * would otherwise need a shell.
 *
 * @param packageName The npm package that provides the formatter.
 * @param binName The bin entry to run from that package (Windows only).
 * @param subArgs The formatter flags and subcommands.
 * @param files The file paths to format.
 * @param options.ignoreExitCode When true, a non-zero exit or unresolved binary resolves instead of rejecting.
 */
function runFormatterCommand(
  packageName: string,
  binName: string,
  subArgs: string[],
  files: string[],
  { ignoreExitCode }: { ignoreExitCode: boolean },
): Promise<void> {
  let command: string;
  let args: string[];

  if (process.platform === 'win32') {
    const binPath = resolveFormatterBinary(packageName, binName);
    if (!binPath) {
      return ignoreExitCode
        ? Promise.resolve()
        : Promise.reject(
            new Error(`Could not resolve the ${packageName} binary.`),
          );
    }
    command = process.execPath;
    args = [binPath, ...subArgs, '--', ...files];
  } else {
    command = 'npx';
    args = [packageName, ...subArgs, '--', ...files];
  }

  return new Promise<void>((resolve, reject) => {
    const child = childProcess.spawn(command, args, {
      shell: false,
      stdio: 'ignore',
    });

    child.on('error', (err) => {
      if (ignoreExitCode) {
        resolve();
      } else {
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (code !== 0 && !ignoreExitCode) {
        reject(new Error(`Formatter exited with code ${code ?? 'null'}.`));
      } else {
        resolve();
      }
    });
  });
}

/**
 * Runs available formatters (Prettier and/or Biome) on the changed or untracked files in the project.
 * This function provides a unified interface for running multiple formatters with a single user prompt.
 *
 * @param _opts The directory of the project. If undefined, the current process working directory will be used.
 */
export async function runFormatters(_opts: {
  cwd: string | undefined;
}): Promise<void> {
  return traceStep('run-formatters', async () => {
    const targetFiles = getFormatterTargetFiles();
    if (!targetFiles) {
      return;
    }

    const packageJson = await getPackageDotJson();
    const prettierInstalled = hasPackageInstalled('prettier', packageJson);
    const biomeInstalled = hasPackageInstalled('@biomejs/biome', packageJson);

    Sentry.setTag('prettier-installed', prettierInstalled);
    Sentry.setTag('biome-installed', biomeInstalled);

    if (!prettierInstalled && !biomeInstalled) {
      return;
    }

    // Determine prompt message based on what's installed
    const formattersAvailable = [];
    if (prettierInstalled) formattersAvailable.push('Prettier');
    if (biomeInstalled) formattersAvailable.push('Biome');

    const message =
      formattersAvailable.length === 1
        ? `Looks like you have ${formattersAvailable[0]} in your project. Do you want to run it on your files?`
        : `Looks like you have ${formattersAvailable.join(
            ' and ',
          )} in your project. Do you want to run them on your files?`;

    const shouldRun = await abortIfCancelled(clack.confirm({ message }));

    if (!shouldRun) {
      return;
    }

    const spinner = clack.spinner();
    spinner.start('Running formatters on your files.');

    try {
      // Run Prettier first if installed (handles general formatting)
      if (prettierInstalled) {
        await runFormatterCommand(
          'prettier',
          'prettier',
          ['--ignore-unknown', '--write'],
          targetFiles,
          { ignoreExitCode: false },
        );
      }

      // Run Biome if installed (handles linting + additional formatting)
      if (biomeInstalled) {
        // Format first
        await runFormatterCommand(
          '@biomejs/biome',
          'biome',
          ['format', '--write'],
          targetFiles,
          // Ignore errors, just continue
          { ignoreExitCode: true },
        );

        // Then lint with fixes (using --unsafe for auto-fixable issues)
        // See: https://biomejs.dev/linter/#unsafe-fixes
        // The --unsafe flag applies potentially behavior-changing fixes like removing unused imports.
        // This is acceptable for wizard-generated code which may have fixable issues.
        await runFormatterCommand(
          '@biomejs/biome',
          'biome',
          ['check', '--write', '--unsafe'],
          targetFiles,
          // Ignore errors, Biome exits non-zero if there are remaining issues
          { ignoreExitCode: true },
        );
      }

      spinner.stop('Formatters have processed your files.');
    } catch (e) {
      spinner.stop('Formatting encountered an issue.');
      clack.log.warn(
        'Formatting encountered an issue. There may be formatting or linting issues in your updated files.',
      );
    }
  });
}

/**
 * Runs prettier on the changed or untracked files in the project.
 *
 * @param options.cwd The directory of the project. If undefined, the current process working directory will be used.
 */
export async function runPrettierIfInstalled(_opts: {
  cwd: string | undefined;
}): Promise<void> {
  return traceStep('run-prettier', async () => {
    const changedOrUntrackedFiles = getFormatterTargetFiles();
    if (!changedOrUntrackedFiles) {
      return;
    }

    const packageJson = await getPackageDotJson();
    const prettierInstalled = hasPackageInstalled('prettier', packageJson);

    Sentry.setTag('prettier-installed', prettierInstalled);

    if (!prettierInstalled) {
      return;
    }

    // prompt the user if they want to run prettier
    const shouldRunPrettier = await abortIfCancelled(
      clack.confirm({
        message:
          'Looks like you have Prettier in your project. Do you want to run it on your files?',
      }),
    );

    if (!shouldRunPrettier) {
      return;
    }

    const prettierSpinner = clack.spinner();
    prettierSpinner.start('Running Prettier on your files.');

    try {
      await runFormatterCommand(
        'prettier',
        'prettier',
        ['--ignore-unknown', '--write'],
        changedOrUntrackedFiles,
        { ignoreExitCode: false },
      );
    } catch (e) {
      prettierSpinner.stop('Prettier failed to run.');
      clack.log.warn(
        'Prettier failed to run. There may be formatting issues in your updated files.',
      );
      return;
    }

    prettierSpinner.stop('Prettier has formatted your files.');
  });
}

/**
 * Runs Biome on the changed or untracked files in the project.
 *
 * @param options.cwd The directory of the project. If undefined, the current process working directory will be used.
 */
export async function runBiomeIfInstalled(_opts: {
  cwd: string | undefined;
}): Promise<void> {
  return traceStep('run-biome', async () => {
    const changedOrUntrackedFiles = getFormatterTargetFiles();
    if (!changedOrUntrackedFiles) {
      return;
    }

    const packageJson = await getPackageDotJson();
    const biomeInstalled = hasPackageInstalled('@biomejs/biome', packageJson);

    Sentry.setTag('biome-installed', biomeInstalled);

    if (!biomeInstalled) {
      return;
    }

    // prompt the user if they want to run biome
    const shouldRunBiome = await abortIfCancelled(
      clack.confirm({
        message:
          'Looks like you have Biome in your project. Do you want to run it on your files?',
      }),
    );

    if (!shouldRunBiome) {
      return;
    }

    const biomeSpinner = clack.spinner();
    biomeSpinner.start('Running Biome on your files.');

    try {
      // Use biome format --write for formatting (always succeeds if it can format)
      // Then biome check --write for lint fixes
      // We ignore exit codes because Biome exits non-zero if there are unfixable issues
      await runFormatterCommand(
        '@biomejs/biome',
        'biome',
        ['format', '--write'],
        changedOrUntrackedFiles,
        // Ignore errors, just continue
        { ignoreExitCode: true },
      );

      await runFormatterCommand(
        '@biomejs/biome',
        'biome',
        ['check', '--write', '--unsafe'],
        changedOrUntrackedFiles,
        // Ignore errors, Biome exits non-zero if there are remaining issues
        { ignoreExitCode: true },
      );
    } catch (e) {
      biomeSpinner.stop('Biome encountered an issue.');
      clack.log.warn(
        'Biome encountered an issue. There may be formatting or linting issues in your updated files.',
      );
      return;
    }

    biomeSpinner.stop('Biome has formatted your files.');
  });
}

/**
 * Checks if @param packageId is listed as a dependency in @param packageJson.
 * If not, it will ask users if they want to continue without the package.
 *
 * Use this function to check if e.g. a the framework of the SDK is installed
 *
 * @param packageJson the package.json object
 * @param packageId the npm name of the package
 * @param packageName a human readable name of the package
 */
export async function ensurePackageIsInstalled(
  packageJson: PackageDotJson,
  packageId: string,
  packageName: string,
): Promise<void> {
  return traceStep('ensure-package-installed', async () => {
    const installed = hasPackageInstalled(packageId, packageJson);

    Sentry.setTag(`${packageName.toLowerCase()}-installed`, installed);

    if (!installed) {
      Sentry.setTag(`${packageName.toLowerCase()}-installed`, false);
      const continueWithoutPackage = await abortIfCancelled(
        clack.confirm({
          message: `${packageName} does not seem to be installed. Do you still want to continue?`,
          initialValue: false,
        }),
      );

      if (!continueWithoutPackage) {
        await abort(undefined, 0);
      }
    }
  });
}

export async function getPackageDotJson(): Promise<PackageDotJson> {
  const packageJsonFileContents = await fs.promises
    .readFile(join(process.cwd(), 'package.json'), 'utf8')
    .catch(() => {
      clack.log.error(
        'Could not find package.json. Make sure to run the wizard in the root of your app!',
      );
      return abort();
    });

  let packageJson: PackageDotJson | undefined = undefined;

  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    packageJson = JSON.parse(packageJsonFileContents);
  } catch {
    clack.log.error(
      `Unable to parse your ${chalk.cyan(
        'package.json',
      )}. Make sure it has a valid format!`,
    );

    await abort();
  }

  return packageJson || {};
}

export async function updatePackageDotJson(
  packageDotJson: PackageDotJson,
): Promise<void> {
  try {
    await fs.promises.writeFile(
      join(process.cwd(), 'package.json'),
      // TODO: maybe figure out the original indentation
      JSON.stringify(packageDotJson, null, 2),
      {
        encoding: 'utf8',
        flag: 'w',
      },
    );
  } catch {
    clack.log.error(`Unable to update your ${chalk.cyan('package.json')}.`);

    await abort();
  }
}

/**
 * Use this function to get the used JS Package manager.
 *
 * This function:
 * - attempts to auto-detect the used package manager and return it
 * - if unsuccessful, returns the passed fallback package manager
 * - if no fallback is passed, it asks the user to select a package manager
 *
 * The result is cached on the first invocation to avoid asking the user multiple times.
 *
 * @param fallback the package manager to use if auto-detection fails and you don't want to
 * ask the user. This is useful in cases where asking users would be too intrusive/low in value
 * and where it's okay to fall back to a default package manager. Use this with caution.
 */
export async function getPackageManager(
  fallback?: PackageManager,
): Promise<PackageManager> {
  const globalWithSentryWizard: typeof global & {
    __sentry_wizard_cached_package_manager?: PackageManager;
  } = global;

  if (globalWithSentryWizard.__sentry_wizard_cached_package_manager) {
    return globalWithSentryWizard.__sentry_wizard_cached_package_manager;
  }

  const detectedPackageManager = _detectPackageManger();

  if (detectedPackageManager) {
    globalWithSentryWizard.__sentry_wizard_cached_package_manager =
      detectedPackageManager;
    return detectedPackageManager;
  }

  if (fallback) {
    // explicitly avoiding to cache the fallback in case this function
    // gets called again without a fallback (or a different fallback)
    // later on in the wizard flow.
    return fallback;
  }

  const selectedPackageManager: PackageManager | symbol =
    await abortIfCancelled(
      clack.select({
        message: 'Please select your package manager.',
        options: packageManagers.map((packageManager) => ({
          value: packageManager,
          label: packageManager.label,
        })),
      }),
    );

  globalWithSentryWizard.__sentry_wizard_cached_package_manager =
    selectedPackageManager;

  Sentry.setTag('package-manager', selectedPackageManager.name);

  return selectedPackageManager;
}

export function isUsingTypeScript() {
  try {
    return fs.existsSync(join(process.cwd(), 'tsconfig.json'));
  } catch {
    return false;
  }
}

/**
 * Checks if we already got project data from a previous wizard invocation.
 * If yes, this data is returned.
 * Otherwise, we start the login flow and ask the user to select a project.
 *
 * Use this function to get project data for the wizard.
 *
 * @param options wizard options
 * @param platform the platform of the wizard
 * @returns project data (org, project, token, url)
 */
export async function getOrAskForProjectData(
  options: WizardOptions,
  platform?:
    | 'javascript-angular'
    | 'javascript-nextjs'
    | 'javascript-nuxt'
    | 'javascript-react-router'
    | 'javascript-remix'
    | 'javascript-sveltekit'
    | 'node-cloudflare-workers'
    | 'apple-ios'
    | 'android'
    | 'react-native'
    | 'flutter',
): Promise<
  | {
      sentryUrl: string;
      selfHosted: boolean;
      selectedProject: SentryProjectData;
      authToken: string;
      spotlight: false;
    }
  | {
      spotlight: true;
    }
> {
  // Spotlight mode: Skip authentication and use local development setup
  if (options.spotlight) {
    clack.log.info(
      `Spotlight mode enabled! Setting up for local development without Sentry account needed.\n
        Note: Your app will only send data to the local Spotlight debugger, not to Sentry.`,
    );

    return { spotlight: true };
  }

  if (options.preSelectedProject) {
    return {
      selfHosted: options.preSelectedProject.selfHosted,
      sentryUrl: options.url ?? SAAS_URL,
      authToken: options.preSelectedProject.authToken,
      selectedProject: options.preSelectedProject.project,
      spotlight: false,
    };
  }
  const { url: sentryUrl, selfHosted } = await traceStep(
    'ask-self-hosted',
    () => askForSelfHosted(options.url, options.saas),
  );

  const { projects, apiKeys } = await traceStep('login', () =>
    askForWizardLogin({
      promoCode: options.promoCode,
      url: sentryUrl,
      platform: platform,
      orgSlug: options.orgSlug,
      projectSlug: options.projectSlug,
      comingFrom: options.comingFrom,
    }),
  );

  if (!projects || !projects.length) {
    clack.log.error(
      'No projects found. Please create a project in Sentry and try again.',
    );
    Sentry.setTag('no-projects-found', true);
    await abort();
    // This rejection won't return due to the abort call but TS doesn't know that
    return Promise.reject();
  }

  const selectedProject = await traceStep('select-project', () =>
    askForProjectSelection(projects, options.orgSlug, options.projectSlug),
  );

  const { token } = apiKeys ?? {};

  if (!token) {
    clack.log.error(`Didn't receive an auth token. This shouldn't happen :(

Please let us know if you think this is a bug in the wizard:
${chalk.cyan('https://github.com/getsentry/sentry-wizard/issues')}`);

    clack.log.info(`In the meantime, we'll add a dummy auth token (${chalk.cyan(
      `"${DUMMY_AUTH_TOKEN}"`,
    )}) for you to replace later.
Create your auth token here:
${chalk.cyan(
  selfHosted
    ? `${sentryUrl}organizations/${selectedProject.organization.slug}/settings/auth-tokens`
    : `https://${selectedProject.organization.slug}.sentry.io/settings/auth-tokens`,
)}`);
  }

  return {
    sentryUrl,
    selfHosted,
    authToken: apiKeys?.token || DUMMY_AUTH_TOKEN,
    selectedProject,
    spotlight: false,
  };
}

/**
 * Asks users if they are using SaaS or self-hosted Sentry and returns the validated URL.
 *
 * If users started the wizard with a --url arg, that URL is used as the default and we skip
 * the self-hosted question. However, the passed url is still validated and in case it's
 * invalid, users are asked to enter a new one until it is valid.
 *
 * @param urlFromArgs the url passed via the --url arg
 */
async function askForSelfHosted(
  urlFromArgs?: string,
  saas?: boolean,
): Promise<{
  url: string;
  selfHosted: boolean;
}> {
  if (saas) {
    Sentry.setTag('url', SAAS_URL);
    Sentry.setTag('self-hosted', false);
    return { url: SAAS_URL, selfHosted: false };
  }

  if (!urlFromArgs) {
    const choice: 'saas' | 'self-hosted' | symbol = await abortIfCancelled(
      clack.select({
        message: 'Are you using Sentry SaaS or self-hosted Sentry?',
        options: [
          { value: 'saas', label: 'Sentry SaaS (sentry.io)' },
          {
            value: 'self-hosted',
            label: 'Self-hosted/on-premise/single-tenant',
          },
        ],
      }),
    );

    if (choice === 'saas') {
      Sentry.setTag('url', SAAS_URL);
      Sentry.setTag('self-hosted', false);
      return { url: SAAS_URL, selfHosted: false };
    }
  }

  let validUrl: string | undefined;
  let tmpUrlFromArgs = urlFromArgs;

  while (validUrl === undefined) {
    const url =
      tmpUrlFromArgs ||
      (await abortIfCancelled(
        clack.text({
          message: `Please enter the URL of your ${
            urlFromArgs ? '' : 'self-hosted '
          }Sentry instance.`,
          placeholder: 'https://sentry.io/',
        }),
      ));
    tmpUrlFromArgs = undefined;

    try {
      validUrl = new URL(url).toString();

      // We assume everywhere else that the URL ends in a slash
      if (!validUrl.endsWith('/')) {
        validUrl += '/';
      }
    } catch {
      clack.log.error(
        `Please enter a valid URL. (It should look something like "https://sentry.mydomain.com/", got ${url})`,
      );
    }
  }

  const isSelfHostedUrl = new URL(validUrl).host !== new URL(SAAS_URL).host;

  Sentry.setTag('url', validUrl);
  Sentry.setTag('self-hosted', isSelfHostedUrl);

  return { url: validUrl, selfHosted: true };
}

/**
 * Exported for testing
 */
export async function askForWizardLogin(options: {
  url: string;
  promoCode?: string;
  platform?:
    | 'javascript-angular'
    | 'javascript-nextjs'
    | 'javascript-nuxt'
    | 'javascript-react-router'
    | 'javascript-remix'
    | 'javascript-sveltekit'
    | 'node-cloudflare-workers'
    | 'apple-ios'
    | 'android'
    | 'react-native'
    | 'flutter';
  orgSlug?: string;
  projectSlug?: string;
  comingFrom?: string;
}): Promise<WizardProjectData> {
  const { orgSlug, projectSlug, url, platform, promoCode, comingFrom } =
    options;

  Sentry.setTag('has-promo-code', !!promoCode);

  const projectAndOrgPreselected = !!(orgSlug && projectSlug);

  const hasSentryAccount =
    projectAndOrgPreselected || (await askHasSentryAccount());

  Sentry.setTag('already-has-sentry-account', hasSentryAccount);

  const wizardHash = await makeInitialWizardHashRequest(url);

  const loginUrl = new URL(`${url}account/settings/wizard/${wizardHash}/`);

  if (orgSlug) {
    loginUrl.searchParams.set('org_slug', orgSlug);
  }

  if (projectSlug) {
    loginUrl.searchParams.set('project_slug', projectSlug);
  }

  if (!hasSentryAccount) {
    loginUrl.searchParams.set('signup', '1');
  }

  if (platform) {
    loginUrl.searchParams.set('project_platform', platform);
  }

  if (promoCode) {
    loginUrl.searchParams.set('code', promoCode);
  }

  if (comingFrom) {
    loginUrl.searchParams.set('partner', comingFrom);
  }

  const urlToOpen = loginUrl.toString();
  clack.log.info(
    `${chalk.bold(
      `If the browser window didn't open automatically, please open the following link to ${
        hasSentryAccount ? 'log' : 'sign'
      } into Sentry:`,
    )}\n\n${chalk.cyan(urlToOpen)}`,
  );

  // opn throws in environments that don't have a browser (e.g. remote shells) so we just noop here
  const noop = () => {}; // eslint-disable-line @typescript-eslint/no-empty-function
  opn(urlToOpen, { wait: false }).then((cp) => cp.on('error', noop), noop);

  const loginSpinner = clack.spinner();

  loginSpinner.start('Waiting for you to log in using the link above');

  const data = await new Promise<WizardProjectData>((resolve) => {
    const pollingInterval = setInterval(() => {
      axios
        .get<WizardProjectData>(`${url}api/0/wizard/${wizardHash}/`, {
          headers: {
            'Accept-Encoding': 'deflate',
          },
        })
        .then((result) => {
          resolve(result.data);
          clearTimeout(timeout);
          clearInterval(pollingInterval);
          void axios.delete(`${url}api/0/wizard/${wizardHash}/`);
        })
        .catch(() => {
          // noop - just try again
        });
    }, 500);

    const timeout = setTimeout(() => {
      clearInterval(pollingInterval);
      loginSpinner.stop(
        'Login timed out. No worries - it happens to the best of us.',
      );

      Sentry.setTag('opened-wizard-link', false);
      void abort('Please restart the Wizard and log in to complete the setup.');
    }, 180_000);
  });

  loginSpinner.stop('Login complete.');
  Sentry.setTag('opened-wizard-link', true);

  return data;
}

/**
 * This first request to Sentry creates a cache on the Sentry backend whose key is returned.
 * We use this key later on to poll for the actual project data.
 */
async function makeInitialWizardHashRequest(url: string): Promise<string> {
  const reqUrl = `${url}api/0/wizard/`;
  try {
    return (await axios.get<{ hash: string }>(reqUrl)).data.hash;
  } catch (e: unknown) {
    if (url !== SAAS_URL) {
      clack.log.error(
        `Loading Wizard failed. Did you provide the right URL? (url: ${reqUrl})`,
      );
      clack.log.info(JSON.stringify(e, null, 2));
      await abort(
        chalk.red(
          'Please check your configuration and try again.\n\n   Let us know if you think this is an issue with the wizard or Sentry: https://github.com/getsentry/sentry-wizard/issues',
        ),
      );
    } else {
      clack.log.error('Loading Wizard failed.');
      clack.log.info(JSON.stringify(e, null, 2));
      await abort(
        chalk.red(
          'Please try again in a few minutes and let us know if this issue persists: https://github.com/getsentry/sentry-wizard/issues',
        ),
      );
    }
  }

  // We don't get here as we abort in an error case but TS doesn't know that
  return 'invalid hash';
}

async function askHasSentryAccount(): Promise<boolean> {
  const hasSentryAccount = await clack.confirm({
    message: 'Do you already have a Sentry account?',
  });

  return abortIfCancelled(hasSentryAccount);
}

async function askForProjectSelection(
  projects: SentryProjectData[],
  orgSlug?: string,
  projectSlug?: string,
): Promise<SentryProjectData> {
  const label = (project: SentryProjectData): string => {
    return `${project.organization.slug}/${project.slug}`;
  };

  const filteredProjects = filterProjectsBySlugs(
    projects,
    orgSlug,
    projectSlug,
  );

  if (filteredProjects.length === 1) {
    const selection = filteredProjects[0];

    Sentry.setTag('project', selection.slug);
    Sentry.setUser({ id: selection.organization.slug });
    clack.log.step(`Selected project ${label(selection)}`);

    return selection;
  }

  if (filteredProjects.length === 0) {
    clack.log.warn('Could not find a project with the provided slugs.');
  }

  const sortedProjects = filteredProjects.length ? filteredProjects : projects;
  sortedProjects.sort((a: SentryProjectData, b: SentryProjectData) => {
    return label(a).localeCompare(label(b));
  });

  const selection: SentryProjectData | symbol = await abortIfCancelled(
    clack.select({
      maxItems: 12,
      message: 'Select your Sentry project.',
      options: sortedProjects.map((project) => {
        return {
          value: project,
          label: label(project),
        };
      }),
    }),
  );

  Sentry.setTag('project', selection.slug);
  Sentry.setUser({ id: selection.organization.slug });

  return selection;
}

function filterProjectsBySlugs(
  projects: SentryProjectData[],
  orgSlug?: string,
  projectSlug?: string,
): SentryProjectData[] {
  if (!orgSlug && !projectSlug) {
    return projects;
  }
  if (orgSlug && !projectSlug) {
    return projects.filter((p) => p.organization.slug === orgSlug);
  }
  if (!orgSlug && projectSlug) {
    return projects.filter((p) => p.slug === projectSlug);
  }

  return projects.filter(
    (p) => p.organization.slug === orgSlug && p.slug === projectSlug,
  );
}

/**
 * Asks users if they have a config file for @param tool (e.g. Vite).
 * If yes, asks users to specify the path to their config file.
 *
 * Use this helper function as a fallback mechanism if the lookup for
 * a config file with its most usual location/name fails.
 *
 * @param toolName Name of the tool for which we're looking for the config file
 * @param configFileName Name of the most common config file name (e.g. vite.config.js)
 *
 * @returns a user path to the config file or undefined if the user doesn't have a config file
 */
export async function askForToolConfigPath(
  toolName: string,
  configFileName: string,
): Promise<string | undefined> {
  const hasConfig = await abortIfCancelled(
    clack.confirm({
      message: `Do you have a ${toolName} config file (e.g. ${chalk.cyan(
        configFileName,
      )})?`,
      initialValue: true,
    }),
  );

  if (!hasConfig) {
    return undefined;
  }

  return await abortIfCancelled(
    clack.text({
      message: `Please enter the path to your ${toolName} config file:`,
      placeholder: join('.', configFileName),
      validate: (value) => {
        if (!value) {
          return 'Please enter a path.';
        }

        try {
          fs.accessSync(value);
        } catch {
          return 'Could not access the file at this path.';
        }
      },
    }),
  );
}

type ShowCopyPasteInstructionsOptions = { codeSnippet: string } & (
  | {
      filename: string;
      hint?: string;
    }
  | {
      instructions: string;
    }
);

/**
 * Prints copy/paste-able instructions to the console.
 * Afterwards asks the user if they added the code snippet to their file.
 *
 * While there's no point in providing a "no" answer here, it gives users time to fulfill the
 * task before the wizard continues with additional steps.
 *
 * Use this function if you want to show users instructions on how to add/modify
 * code in their file. This is helpful if automatic insertion failed or is not possible/feasible.
 *
 * @param filename the name of the file to which the code snippet should be applied.
 * If a path is provided, only the filename will be used.
 *
 * @param codeSnippet the snippet to be printed. Use {@link makeCodeSnippet}  to create the
 * diff-like format for visually highlighting unchanged or modified lines of code.
 *
 * @param hint (optional) a hint to be printed after the main instruction to add
 * the code from @param codeSnippet to their @param filename.
 *
 * More guidelines on copy/paste instructions:
 * @see {@link https://develop.sentry.dev/sdk/setup-wizards/#copy--paste-snippets}
 *
 * TODO: refactor copy paste instructions across different wizards to use this function.
 *       this might require adding a custom message parameter to the function
 */
export async function showCopyPasteInstructions(
  opts: ShowCopyPasteInstructionsOptions,
): Promise<void> {
  if ('instructions' in opts) {
    clack.log.step(opts.instructions);
  } else {
    const defaultInstructions = `Add the following code to your ${chalk.cyan(
      basename(opts.filename),
    )} file:${opts.hint ? chalk.dim(` (${chalk.dim(opts.hint)})`) : ''}`;

    clack.log.step(defaultInstructions);
  }

  // Padding the code snippet to be printed with a \n at the beginning and end
  // This makes it easier to distinguish the snippet from the rest of the output
  // Intentionally logging directly to console here so that the code can be copied/pasted directly
  // eslint-disable-next-line no-console
  console.log(`\n${opts.codeSnippet}\n`);

  await abortIfCancelled(
    clack.select({
      message: 'Did you apply the snippet above?',
      options: [{ label: 'Yes, continue!', value: true }],
      initialValue: true,
    }),
  );
}

/**
 * Callback that exposes formatting helpers for a code snippet.
 * @param unchanged - Formats text as old code.
 * @param plus - Formats text as new code.
 * @param minus - Formats text as removed code.
 */
type CodeSnippetFormatter = (
  unchanged: (txt: string) => string,
  plus: (txt: string) => string,
  minus: (txt: string) => string,
) => string;

/**
 * Crafts a code snippet that can be used to e.g.
 * - print copy/paste instructions to the console
 * - create a new config file.
 *
 * @param colors set this to true if you want the final snippet to be colored.
 * This is useful for printing the snippet to the console as part of copy/paste instructions.
 *
 * @param callback the callback that returns the formatted code snippet.
 * It exposes takes the helper functions for marking code as unchanged, new or removed.
 * These functions no-op if no special formatting should be applied
 * and otherwise apply the appropriate formatting/coloring.
 * (@see {@link CodeSnippetFormatter})
 *
 * @see {@link showCopyPasteInstructions} for the helper with which to display the snippet in the console.
 *
 * @returns a string containing the final, formatted code snippet.
 */
export function makeCodeSnippet(
  colors: boolean,
  callback: CodeSnippetFormatter,
): string {
  const unchanged = (txt: string) => (colors ? chalk.grey(txt) : txt);
  const plus = (txt: string) => (colors ? chalk.greenBright(txt) : txt);
  const minus = (txt: string) => (colors ? chalk.redBright(txt) : txt);

  return callback(unchanged, plus, minus);
}

/**
 * Creates a new config file with the given @param filepath and @param codeSnippet.
 *
 * Use this function to create a new config file for users. This is useful
 * when users answered that they don't yet have a config file for a tool.
 *
 * (This doesn't mean that they don't yet have some other way of configuring
 * their tool but we can leave it up to them to figure out how to merge configs
 * here.)
 *
 * @param filepath absolute path to the new config file
 * @param codeSnippet the snippet to be inserted into the file
 * @param moreInformation (optional) the message to be printed after the file was created
 * For example, this can be a link to more information about configuring the tool.
 *
 * @returns true on success, false otherwise
 */
export async function createNewConfigFile(
  filepath: string,
  codeSnippet: string,
  moreInformation?: string,
): Promise<boolean> {
  if (!isAbsolute(filepath)) {
    debug(`createNewConfigFile: filepath is not absolute: ${filepath}`);
    return false;
  }

  const prettyFilename = chalk.cyan(relative(process.cwd(), filepath));

  try {
    await fs.promises.writeFile(filepath, codeSnippet);

    clack.log.success(`Added new ${prettyFilename} file.`);

    if (moreInformation) {
      clack.log.info(chalk.gray(moreInformation));
    }

    return true;
  } catch (e) {
    debug(e);
    clack.log.warn(
      `Could not create a new ${prettyFilename} file. Please create one manually and follow the instructions below.`,
    );
  }

  return false;
}

export async function askShouldCreateExamplePage(
  customRoute?: string,
): Promise<boolean> {
  const route = chalk.cyan(customRoute ?? '/sentry-example-page');

  const createExamplePage = await traceStep('ask-create-example-page', () =>
    abortIfCancelled(
      clack.select({
        message: `Do you want to create an example page ("${route}") to test your Sentry setup?`,
        initialValue: true,
        options: [
          {
            value: true,
            label: 'Yes',
            hint: 'Recommended - Check your git status before committing!',
          },
          { value: false, label: 'No' },
        ],
      }),
    ),
  );

  Sentry.setTag('create-example-page', createExamplePage);
  return createExamplePage;
}

export async function askShouldCreateExampleComponent(): Promise<boolean> {
  return traceStep('ask-create-example-component', () =>
    abortIfCancelled(
      clack.select({
        message: `Do you want to create an example component to test your Sentry setup?`,
        options: [
          {
            value: true,
            label: 'Yes',
            hint: 'Recommended - Check your git status before committing!',
          },
          { value: false, label: 'No' },
        ],
      }),
    ),
  );
}

export async function featureSelectionPrompt<F extends ReadonlyArray<Feature>>(
  features: F,
): Promise<{ [key in F[number]['id']]: boolean }> {
  return traceStep('feature-selection', async () => {
    const selectedFeatures: Record<string, boolean> = {};

    for (const feature of features) {
      const selected = await abortIfCancelled(
        clack.select({
          message: feature.prompt,
          initialValue: true,
          options: [
            {
              value: true,
              label: 'Yes',
              hint: feature.enabledHint,
            },
            {
              value: false,
              label: 'No',
              hint: feature.disabledHint,
            },
          ],
        }),
      );

      selectedFeatures[feature.id] = selected;
    }

    return selectedFeatures as { [key in F[number]['id']]: boolean };
  });
}

export async function askShouldInstallPackage(
  pkgName: string,
): Promise<boolean> {
  return traceStep(`ask-install-package`, () =>
    abortIfCancelled(
      clack.confirm({
        message: `Do you want to install ${chalk.cyan(pkgName)}?`,
      }),
    ),
  );
}

export async function askShouldAddPackageOverride(
  pkgName: string,
  pkgVersion: string,
): Promise<boolean> {
  return traceStep(`ask-add-package-override`, () =>
    abortIfCancelled(
      clack.confirm({
        message: `Do you want to add an override for ${chalk.cyan(
          pkgName,
        )} version ${chalk.cyan(pkgVersion)}?`,
      }),
    ),
  );
}

async function getBuildCommand(): Promise<string | null> {
  const packageDotJson = await getPackageDotJson();
  return typeof packageDotJson.scripts?.build === 'string' ? 'build' : null;
}

export function artifactsExist(relativePath: string): boolean {
  return fs.existsSync(path.join(process.cwd(), relativePath));
}

export async function askToRunBuildOrEnterPathOrProceed({
  relativeArtifactPath,
}: {
  relativeArtifactPath: string;
}): Promise<{ validPath: boolean; relativeArtifactPath?: string }> {
  const options: { label: string; value: string }[] = [];

  const buildCommand = await getBuildCommand();

  if (buildCommand) {
    options.push({
      label: 'Let the wizard run the build command',
      value: 'run-build',
    });
  }

  options.push(
    {
      label: 'Enter a different path manually',
      value: 'manual',
    },
    {
      label: 'Proceed anyway — I believe the path is correct',
      value: 'proceed',
    },
  );

  const whatToDo = await abortIfCancelled(
    clack.select({
      message: `We couldn't find build artifacts at "${relativeArtifactPath}". What would you like to do?`,
      options,
      initialValue: buildCommand ? 'run-build' : 'manual',
    }),
  );

  if (whatToDo === 'proceed') {
    return {
      validPath: true,
    };
  }

  if (whatToDo === 'run-build' && buildCommand) {
    const ranBuildAndCheckArtifacts = await runBuildAndCheckArtifacts(
      buildCommand,
      relativeArtifactPath,
    );

    if (ranBuildAndCheckArtifacts.validPath === false) {
      return await askToRunBuildOrEnterPathOrProceed({ relativeArtifactPath });
    }

    return ranBuildAndCheckArtifacts;
  }

  return {
    validPath: false,
  };
}

function getPossibleBuildFolders(): string[] {
  const commonBuildFolders = ['build', 'dist', 'out', '.next'];

  return commonBuildFolders.filter((folder) =>
    fs.existsSync(path.join(process.cwd(), folder)),
  );
}

async function promptForAlternativeArtifactPath(): Promise<string | undefined> {
  const folders = getPossibleBuildFolders();

  if (!folders.length) {
    return undefined;
  }

  if (folders.length === 1) {
    const [onlyFolder] = folders;

    const confirmed = await abortIfCancelled(
      clack.select({
        message: `Detected one possible build folder. Use "${onlyFolder}" as your build artifacts folder?`,
        options: [
          {
            value: true,
            label: 'Yes',
          },
          { value: false, label: 'No' },
        ],
      }),
    );

    return confirmed ? onlyFolder : undefined;
  }

  const selected = await abortIfCancelled(
    clack.select({
      message: `Detected multiple possible build folders. Is one of these your build artifacts folder?`,
      options: [
        ...folders.map((f) => ({ value: f, label: f })),
        { value: false, label: 'No' },
      ],
    }),
  );

  if (selected) {
    return String(selected);
  }

  return undefined;
}

async function runBuildCommand(buildCommand: string): Promise<boolean> {
  const packageManager = await getPackageManager(NPM);
  const command = `${packageManager.runScriptCommand} ${buildCommand}`;
  const spinner = clack.spinner();

  spinner.start(`Running ${chalk.cyan(command)}...`);
  try {
    execSync(command, {
      stdio: 'inherit',
      cwd: process.cwd(),
    });
    spinner.stop('Build finished running.');
    return true;
  } catch (error) {
    spinner.stop(
      `Build failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    clack.log.error(
      'Failed to run your build command. Please run it manually and try again.',
    );
    return false;
  }
}

async function runBuildAndCheckArtifacts(
  buildCommand: string,
  relativeArtifactPath: string,
): Promise<{ validPath: boolean; relativeArtifactPath?: string }> {
  const buildRan = await runBuildCommand(buildCommand);

  if (!buildRan) {
    return { validPath: false };
  }

  const found = artifactsExist(relativeArtifactPath);

  if (found) {
    clack.log.success('Build completed and build artifacts folder found!');
    return { validPath: true };
  }

  clack.log.warn(
    `Build ran, but build artifacts folder still not found at ${relativeArtifactPath}.`,
  );

  const fallbackPath = await promptForAlternativeArtifactPath();

  if (!fallbackPath) {
    return { validPath: false };
  }

  return {
    validPath: artifactsExist(fallbackPath),
    relativeArtifactPath: fallbackPath,
  };
}
