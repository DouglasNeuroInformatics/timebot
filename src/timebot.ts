import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import puppeteer from 'puppeteer-core';
import type { Frame, Page } from 'puppeteer-core';

const PORTAL_URL = 'https://portailrh-rech.comtl.rtss.qc.ca/';

/** Hostname of the Keycloak server the portal redirects to for login */
const LOGIN_HOSTNAME = 'connex-auth.lgisolutions.com';

/**
 * Questions the portal asks (client-side, before anything is submitted) after clicking "Approuver".
 * The bot answers "Oui" to these and refuses to answer anything else.
 */
const APPROVAL_PROMPTS = [/heures de formation et d.orientation/i, /approuver ce relevé de présence/i];

/** Set on a frame's window before an action that reloads it, so we can tell when the new document is in */
const STALE_MARKER = '__timebotStale';

type Timesheet = {
  employeeApproved: boolean;
  end: string;
  linkId: string;
  managerApproved: boolean;
  period: string;
  start: string;
};

type ApproveOptions = {
  dryRun: boolean;
  executablePath?: string;
  headed: boolean;
  log: (message: string) => void;
  password: string;
  username: string;
};

type ApproveResult = {
  /** Timesheets approved in this run (or that would have been, in a dry run) */
  approved: Timesheet[];
  /** The most recent timesheet in the list */
  latest: Timesheet | undefined;
};

/** An error that should stop the run immediately, rather than be retried while polling */
class TimebotError extends Error {
  override name = 'TimebotError';
}

/**
 * Log in to the portal and approve every timesheet that is still open and not yet approved by the employee.
 */
async function approveTimesheets(options: ApproveOptions): Promise<ApproveResult> {
  const { log } = options;
  const browser = await puppeteer.launch({
    ...(options.executablePath ? { executablePath: options.executablePath } : { channel: 'chrome' }),
    defaultViewport: { height: 1024, width: 1280 },
    headless: !options.headed
  });
  const page = await browser.newPage();
  try {
    log('Logging in');
    await login(page, options.username, options.password);

    log('Opening the timesheet list');
    const timesheets = await openTimesheetList(page);
    const pending = timesheets.filter((sheet) => !sheet.employeeApproved && !sheet.managerApproved).reverse();
    log(`Found ${timesheets.length} timesheets, ${pending.length} waiting for approval`);

    const approved: Timesheet[] = [];
    for (const sheet of pending) {
      log(`Opening timesheet ${sheet.period} (${sheet.start} to ${sheet.end})`);
      await openTimesheet(page, sheet);
      await approveOpenTimesheet(page, sheet, options);
      approved.push(sheet);
    }

    if (approved.length > 0 && !options.dryRun) {
      log('Checking the timesheet list for the approval');
      const after = await openTimesheetList(page);
      for (const sheet of approved) {
        const updated = after.find((other) => other.period === sheet.period);
        if (!updated?.employeeApproved) {
          throw new TimebotError(
            `Submitted the approval for ${sheet.period}, but the timesheet list still shows it as not approved`
          );
        }
      }
    }

    return { approved, latest: timesheets[0] };
  } catch (err) {
    const path = join(tmpdir(), `timebot-error-${Date.now()}.png`);
    try {
      await page.screenshot({ path });
      if (err instanceof Error) {
        err.message += ` (screenshot: ${path})`;
      }
    } catch {
      // The browser may already be gone; the original error is what matters
    }
    throw err;
  } finally {
    await browser.close();
  }
}

async function login(page: Page, username: string, password: string) {
  await page.goto(PORTAL_URL, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#kc-form');
  await page.type('#username', username);
  await page.type('#password', password);
  await page.click('#kc-login');

  await poll('the portal to load after login', async () => {
    if (new URL(page.url()).hostname === LOGIN_HOSTNAME) {
      const error = await page.evaluate(() => {
        const el = document.querySelector('#input-error, .kc-feedback-text, .alert-error, [class*="alert"]');
        return el?.textContent?.trim();
      });
      if (error) {
        throw new TimebotError(`Login failed: ${error}`);
      }
      return false;
    }
    return evaluateIn(page, 'Menu', () => document.querySelectorAll('a').length > 0);
  });

  // The menu appears before the rest of the portal has loaded, and using it that early can leave the action bar on its
  // "Not Found" placeholder for the whole session. Give the page and its frames time to load, but carry on if something
  // never finishes: the steps that follow check the frames they need.
  await poll('the rest of the portal to load', () => page.evaluate(() => document.readyState === 'complete')).catch(
    () => null
  );
}

/** Open "Relevé de présence > Relevé de l'employé" from the menu and read the list of timesheets */
async function openTimesheetList(page: Page): Promise<Timesheet[]> {
  await waitForIdle(page);
  await markStale(page, 'WorkspaceListWorkList');
  const clicked = await evaluateIn(page, 'Menu', () => {
    const link = [...document.querySelectorAll('a')].find((a) => a.textContent?.trim() === "Relevé de l'employé");
    link?.click();
    return link !== undefined;
  });
  if (!clicked) {
    throw new TimebotError(`Could not find "Relevé de l'employé" in the portal menu`);
  }

  return poll('the timesheet list', () =>
    evaluateIn(
      page,
      'WorkspaceListWorkList',
      (marker) => {
        // Until the frame has loaded, rows are missing and the portal ignores clicks on the links
        if (Reflect.has(window, marker) || document.readyState !== 'complete') {
          return null;
        }
        const rows = [...document.querySelectorAll('tr')].filter((row) =>
          row.querySelector('input[name^="employee-approval"]')
        );
        if (rows.length === 0) {
          return null;
        }
        return rows.map((row) => {
          const cells = row.querySelectorAll('td');
          const link = row.querySelector('a[id^="link_"]');
          return {
            employeeApproved: row.querySelector<HTMLInputElement>('input[name^="employee-approval"]')?.checked ?? false,
            end: cells[3]?.textContent?.trim() ?? '',
            linkId: link?.id ?? '',
            managerApproved: row.querySelector<HTMLInputElement>('input[name^="manager-approval"]')?.checked ?? false,
            period: link?.textContent?.trim() ?? '',
            start: cells[2]?.textContent?.trim() ?? ''
          };
        });
      },
      STALE_MARKER
    )
  );
}

/** Show a timesheet in the document pane (the portal opens the most recent one by default) */
async function openTimesheet(page: Page, sheet: Timesheet) {
  const isShowing = () =>
    evaluateIn(
      page,
      'TimeSheetDocumentPage',
      (start, end, marker) => {
        if (Reflect.has(window, marker) || document.readyState !== 'complete') {
          return false;
        }
        const text = document.body.innerText;
        return text.includes(start) && text.includes(end);
      },
      sheet.start,
      sheet.end,
      STALE_MARKER
    );

  // Let the default timesheet finish loading, so it is not reloaded for nothing. If it never loads, carry on: clicking
  // the link below opens the right one.
  await poll(
    'the document pane to load',
    () => evaluateIn(page, 'TimeSheetDocumentPage', () => document.readyState === 'complete'),
    10_000
  ).catch(() => null);

  if (!(await isShowing().catch(() => false))) {
    await waitForIdle(page);
    await markStale(page, 'TimeSheetDocumentPage');
    await markStale(page, 'WorkspaceActionBarDoc');
    await evaluateIn(page, 'WorkspaceListWorkList', (id) => document.getElementById(id)?.click(), sheet.linkId);
  }

  await poll(`timesheet ${sheet.period} to open`, isShowing);
  await poll(`the action bar for timesheet ${sheet.period}`, () =>
    evaluateIn(
      page,
      'WorkspaceActionBarDoc',
      (marker) =>
        !Reflect.has(window, marker) &&
        document.readyState === 'complete' &&
        document.querySelector('td[title]') !== null,
      STALE_MARKER
    )
  );
  await waitForIdle(page);
}

/** Click "Approuver", answer the portal's questions, then confirm with the password */
async function approveOpenTimesheet(page: Page, sheet: Timesheet, options: ApproveOptions) {
  const { log } = options;
  const clicked = await evaluateIn(page, 'WorkspaceActionBarDoc', () => {
    const button = document.querySelector<HTMLElement>('td[title="Approbation du relevé"]');
    button?.click();
    return button !== null;
  });
  if (!clicked) {
    throw new TimebotError(
      `Timesheet ${sheet.period} is not approved, but the portal does not offer "Approuver" for it`
    );
  }

  // The portal asks one or more Oui/Non questions, then opens the password panel for the approval
  const answered = new Set<string>();
  await poll('the password confirmation panel', async () => {
    const prompt = await visiblePrompt(page);
    if (prompt !== null && !answered.has(prompt)) {
      if (!APPROVAL_PROMPTS.some((pattern) => pattern.test(prompt))) {
        throw new TimebotError(`The portal asked an unexpected question: "${prompt}"`);
      }
      log(`Answering "Oui" to: ${prompt}`);
      answered.add(prompt);
      await page.evaluate(() => document.querySelector<HTMLElement>('#cbButton0')?.click());
      return false;
    }
    return evaluateIn(page, 'Confirmation', () => {
      const actionRef = document.querySelector<HTMLInputElement>('#m_actionRef');
      return actionRef?.value === 'approval';
    });
  });

  if (options.dryRun) {
    log('Dry run: cancelling at the password prompt');
    await evaluateIn(page, 'Confirmation', () => document.querySelector<HTMLElement>('input[name="CANCEL"]')?.click());
    return;
  }

  log('Confirming with the password');
  await waitForIdle(page);
  await evaluateIn(
    page,
    'Confirmation',
    (password) => {
      const input = document.querySelector<HTMLInputElement>('input[name="password"]');
      if (input) {
        input.value = password;
      }
      document.querySelector<HTMLElement>('input[name="OK"]')?.click();
    },
    options.password
  );

  // Give the portal a moment to start the request, then wait for it to finish
  await sleep(1000);
  await waitForIdle(page);

  // Read and dismiss any message the portal shows in response
  const message = await visiblePrompt(page);
  if (message !== null) {
    log(`The portal said: ${message}`);
    await page.evaluate(() => document.querySelector<HTMLElement>('#cbButton0')?.click());
    await waitForIdle(page);
  }
}

/** The text of the portal's modal message box, if one is showing */
async function visiblePrompt(page: Page): Promise<null | string> {
  return page.evaluate(() => {
    const message = document.querySelector<HTMLElement>('#cbMessage');
    return message && message.getClientRects().length > 0 ? message.innerText.trim() : null;
  });
}

/** Wait until the portal is not processing a request (its frames may still be loading the response) */
async function waitForIdle(page: Page) {
  await poll('the portal to finish processing', () =>
    evaluateIn(page, 'Confirmation', () => {
      const controller = Reflect.get(window, 'm_portalController') as undefined | { isWaiting(): boolean };
      if (!controller) {
        throw new Error('m_portalController is not available');
      }
      return !controller.isWaiting();
    })
  );
}

async function markStale(page: Page, frameName: string) {
  await evaluateIn(page, frameName, (marker) => Reflect.set(window, marker, true), STALE_MARKER).catch(() => null);
}

function findFrame(page: Page, name: string): Frame | undefined {
  return page.frames().find((frame) => frame.name() === name);
}

/** Run a function in the portal frame with this name; resolves to null if the frame does not exist (yet) */
async function evaluateIn<Args extends unknown[], Result>(
  page: Page,
  frameName: string,
  fn: (...args: Args) => Result,
  ...args: Args
): Promise<Awaited<Result> | null> {
  const frame = findFrame(page, frameName);
  if (!frame) {
    return null;
  }
  return frame.evaluate(fn as (...args: unknown[]) => Result, ...args);
}

/**
 * Call `fn` until it returns a truthy value. Errors are treated as "not ready yet" (the portal reloads its frames
 * constantly, which interrupts evaluation), except for `TimebotError`, which stops immediately.
 */
async function poll<T>(
  description: string,
  fn: () => Promise<false | null | T | undefined>,
  timeout = 30_000
): Promise<Exclude<T, false | null | undefined>> {
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  for (;;) {
    try {
      const result = await fn();
      if (result) {
        return result as Exclude<T, false | null | undefined>;
      }
    } catch (err) {
      if (err instanceof TimebotError) {
        throw err;
      }
      lastError = err;
    }
    if (Date.now() > deadline) {
      const reason = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
      throw new TimebotError(`Timed out after ${timeout / 1000}s waiting for ${description}${reason}`);
    }
    await sleep(250);
  }
}

export { approveTimesheets, TimebotError };
export type { ApproveOptions, ApproveResult, Timesheet };
