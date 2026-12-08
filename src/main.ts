#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

import { Command, Option } from 'commander';

import packageConfig from '../package.json' with { type: 'json' };
import { approveTimesheets } from './timebot.js';

import type { Timesheet } from './timebot.js';

type ProgramOptions = {
  dryRun: boolean;
  envFile?: string;
  executablePath?: string;
  headed: boolean;
  password?: string;
  username?: string;
  verbose: boolean;
};

const program = new Command();

program
  .name('dtb')
  .description(packageConfig.description)
  .version(packageConfig.version)
  .allowExcessArguments(false)
  .addOption(new Option('-u, --username <username>', 'portal username').env('TIMEBOT_USERNAME'))
  .addOption(
    new Option('-p, --password <password>', 'portal password (prefer the env var or --env-file)').env(
      'TIMEBOT_PASSWORD'
    )
  )
  .option('--env-file <path>', 'read TIMEBOT_USERNAME and TIMEBOT_PASSWORD from a dotenv file')
  .option('--dry-run', 'do every step except the final password confirmation', false)
  .option('--headed', 'show the browser window', false)
  .addOption(
    new Option('--executable-path <path>', 'Chrome executable (default: the installed Google Chrome)').env(
      'TIMEBOT_CHROME_PATH'
    )
  )
  .option('-v, --verbose', 'log each step', false)
  .action(async function (this: Command) {
    const options = this.opts<ProgramOptions>();
    const fileEnv = options.envFile ? parseEnv(await readFile(options.envFile, 'utf8')) : {};
    const username = options.username ?? fileEnv.TIMEBOT_USERNAME;
    const password = options.password ?? fileEnv.TIMEBOT_PASSWORD;
    if (!username || !password) {
      this.error('error: missing credentials: set TIMEBOT_USERNAME and TIMEBOT_PASSWORD, or pass --env-file');
    }

    try {
      const { approved, latest } = await approveTimesheets({
        dryRun: options.dryRun,
        executablePath: options.executablePath,
        headed: options.headed,
        log: (message) => {
          if (options.verbose) {
            console.error(`${timestamp()} ${message}`);
          }
        },
        password,
        username
      });
      if (approved.length > 0) {
        const verb = options.dryRun ? 'Dry run, ready to approve' : 'Approved';
        approved.forEach((sheet) => console.log(`${timestamp()} ${verb} timesheet ${describe(sheet)}`));
      } else if (latest) {
        console.log(`${timestamp()} Nothing to approve: timesheet ${describe(latest)} is already approved`);
      } else {
        console.log(`${timestamp()} Nothing to approve: no timesheets found`);
      }
    } catch (err) {
      console.error(`${timestamp()} Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

function describe(sheet: Timesheet) {
  return `${sheet.period} (${sheet.start} to ${sheet.end})`;
}

function timestamp() {
  return new Date().toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' });
}

await program.parseAsync(process.argv);
