import type {
  ActionResponse,
  ContentRequest,
  EnvTarget,
  EnvVar,
  PingResponse,
  RunState,
  StopResponse,
} from '../lib/env';

type BuildRow = {
  el: HTMLElement;
  name: HTMLInputElement;
  value: HTMLInputElement | null;
  typeButton: HTMLButtonElement | null;
  deleteButton: HTMLButtonElement;
};

type DeleteTarget = {
  name: string;
  deleteButton: HTMLButtonElement;
};

type ActiveRun = {
  target: EnvTarget;
  controller: AbortController;
  state: RunState;
};

class StopError extends Error {
  constructor() {
    super('Stopped by user.');
    this.name = 'StopError';
  }
}

// Selectors for the Cloudflare dashboard DOM (Kumo design system).
const BUILD_ROW = '[data-sentry-component="KumoBuildVariableEditorRow"]';
const BUILD_TABLE = '[data-sentry-source-file="WorkersBuildVariablesTable.tsx"]';
const EMPTY_ROW = '[data-sentry-component="SettingsEmptyRow"]';
const SETTINGS_CARD = '[data-sentry-component="SettingsCard"]';
const PAGE_SECTION = '[data-sentry-component="PageSettingsSection"]';

const RUNTIME_SECTION =
  'section#variables[data-sentry-component="PageSettingsSection"], [data-sentry-component="PageSettingsSection"]#variables, section#variables';
const RUNTIME_TABLE = 'table[data-sentry-component="WorkersVariablesTable"]';
const ADD_VAR_DIALOG_BODY =
  '[data-sentry-component="AddEnvironmentVariableDialogBody"], [data-sentry-source-file="AddEnvironmentVariableDialog.tsx"]';

const RETRY_BACKOFF_MS = 150;

let activeRun: ActiveRun | null = null;
let lastRunState: RunState | null = null;
let lastRunPath: string | null = null;

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new StopError();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new StopError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new StopError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeText(el: Element | null | undefined): string {
  return el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
}

function isVisible(el: Element | null | undefined): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest('[hidden]')) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeout = 4000,
  interval = 100,
  signal?: AbortSignal,
): Promise<T | null> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const value = check();
    if (value) return value;
    await sleep(interval, signal);
  }
  throwIfAborted(signal);
  return null;
}

function dispatchPointerClick(el: HTMLElement) {
  el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, composed: true }));
  el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true }));
  el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, composed: true }));
  el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, composed: true }));
  el.click();
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.focus();
  const proto =
    field instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) {
    setter.call(field, value);
  } else {
    field.value = value;
  }
  // Reset React's value tracker so synthetic onChange fires reliably.
  const tracker = (field as unknown as { _valueTracker?: { setValue: (v: string) => void } })._valueTracker;
  if (tracker) {
    tracker.setValue(value === '' ? '__cf_prev__' : '');
  }
  field.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  field.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

function findAnyOverlayDialog(): HTMLElement | null {
  return (
    [
      ...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], [data-kumo-component="Dialog"]',
      ),
    ].find((el) => isVisible(el) && !el.querySelector(ADD_VAR_DIALOG_BODY)) ?? null
  );
}

function findDeleteDialog(): HTMLElement | null {
  return (
    [
      ...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [role="alertdialog"], [data-kumo-component="Dialog"]',
      ),
    ].find(
      (el) =>
        isVisible(el) &&
        !el.hasAttribute('data-ending-style') &&
        !el.querySelector(ADD_VAR_DIALOG_BODY),
    ) ?? null
  );
}

async function confirmDialogButton(
  dialog: HTMLElement,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const button = await waitFor(
    () =>
      [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(
        (candidate) =>
          isVisible(candidate) &&
          !candidate.disabled &&
          candidate.getAttribute('aria-disabled') !== 'true' &&
          /^(delete|remove|confirm|yes|ok|proceed)/i.test(normalizeText(candidate)),
      ) ?? null,
    1200,
    40,
    signal,
  );
  if (!button) return false;

  throwIfAborted(signal);
  dispatchPointerClick(button);
  log('Confirmed deletion in dialog');
  await waitFor(() => !findAnyOverlayDialog(), 3000, 40, signal);
  return true;
}

async function deleteAllRows(
  getTargets: () => DeleteTarget[],
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  let deleted = 0;
  for (let guard = 0; guard < 250; guard++) {
    throwIfAborted(signal);
    const initialTargets = getTargets();
    if (initialTargets.length === 0) return deleted;

    const initialTarget = initialTargets[initialTargets.length - 1];
    if (!initialTarget) return deleted;
    const targetName = initialTarget.name;
    const before = initialTargets.length;

    let removed = false;
    for (let attempt = 0; attempt < 3 && !removed; attempt++) {
      throwIfAborted(signal);
      await waitFor(() => !findAnyOverlayDialog(), 2500, 40, signal);

      const currentTargets = getTargets();
      if (currentTargets.length < before) {
        removed = true;
        break;
      }

      const freshTarget =
        (targetName ? currentTargets.find((t) => t.name === targetName) : null) ??
        currentTargets[currentTargets.length - 1];
      if (!freshTarget) {
        removed = true;
        break;
      }

      const ready = await waitFor(
        () =>
          freshTarget.deleteButton.isConnected &&
          !freshTarget.deleteButton.disabled &&
          freshTarget.deleteButton.getAttribute('aria-disabled') !== 'true' &&
          !freshTarget.deleteButton.closest('[inert]'),
        2500,
        40,
        signal,
      );
      if (!ready) {
        throw new Error(`Delete button for “${targetName || 'variable'}” remained unavailable.`);
      }

      freshTarget.deleteButton.scrollIntoView({ block: 'nearest' });
      dispatchPointerClick(freshTarget.deleteButton);

      // Race row removal (immediate delete) against confirmation dialog opening.
      const outcome = await waitFor<'removed' | HTMLElement>(
        () => {
          if (getTargets().length < before) return 'removed';
          const dialog = findDeleteDialog();
          return dialog ?? false;
        },
        1800,
        40,
        signal,
      );

      if (outcome === 'removed') {
        removed = true;
        break;
      }

      if (outcome) {
        const confirmed = await confirmDialogButton(outcome, log, signal);
        if (confirmed) {
          const gone = await waitFor(() => getTargets().length < before, 10000, 50, signal);
          if (gone) {
            removed = true;
            break;
          }
          throw new Error(
            `Could not delete “${targetName}”. Complete the confirmation dialog in Cloudflare, then try again.`,
          );
        }
      }

      if (getTargets().length < before) {
        removed = true;
        break;
      }

      // Only back off on a retry when a click failed to open a dialog or remove the row.
      await sleep(RETRY_BACKOFF_MS, signal);
    }

    if (!removed) {
      throw new Error(
        `Could not delete “${targetName}”. Complete the confirmation dialog in Cloudflare, then try again.`,
      );
    }

    log(`Deleted ${targetName || 'variable'}`);
    deleted++;
  }
  throw new Error('Stopped after deleting 250 variables to protect against runaway loops.');
}

// ── Build variables & secrets ────────────────────────────────────────────────

const BUILD_NAME_SELECTORS = [
  'input[id^="buildvar-key"]',
  'input[placeholder="Name"]',
  'input[placeholder="Variable name" i]',
  'input[placeholder*="name" i]',
  'input[aria-label*="name" i]',
  'input[data-kumo-part="input"][placeholder*="name" i]',
  'input[data-kumo-part="input"][aria-label*="name" i]',
].join(', ');

type EnvKind = 'production' | 'preview';

function getEnvTabs(section: HTMLElement): {
  production: HTMLButtonElement | null;
  preview: HTMLButtonElement | null;
} {
  const header = section.querySelector(':scope > header') ?? section.querySelector('header') ?? section;
  const tabs = [...header.querySelectorAll<HTMLButtonElement>('[role="tab"]')].filter(isVisible);
  const production = tabs.find((tab) => /^production$/i.test(normalizeText(tab))) ?? null;
  const preview = tabs.find((tab) => /^previews?(\s*base)?$/i.test(normalizeText(tab))) ?? null;
  return { production, preview };
}

async function ensureSectionEnv(
  section: HTMLElement,
  env: EnvKind,
  sectionName: string,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  throwIfAborted(signal);
  const { production, preview } = getEnvTabs(section);
  const targetTab = env === 'preview' ? preview : production;

  if (!targetTab) {
    return env === 'production';
  }

  if (targetTab.getAttribute('aria-selected') !== 'true') {
    dispatchPointerClick(targetTab);
    const switched = await waitFor(
      () => targetTab.getAttribute('aria-selected') === 'true',
      2500,
      50,
      signal,
    );
    if (!switched) {
      throw new Error(
        `Could not switch to the ${env === 'preview' ? 'Previews Base' : 'Production'} tab in ${sectionName}.`,
      );
    }
    log(`Switched to ${env === 'preview' ? 'Previews Base' : 'Production'}`);
  }
  return true;
}

function pingEnvSection(
  section: HTMLElement | null,
  getVisibleCount: (section: HTMLElement) => number,
  getHiddenCount: (panel: HTMLElement) => number,
  panelMarkerSelector: string,
) {
  if (!section) {
    return {
      production: { found: false, tabFound: false, rows: 0 },
      preview: { found: false, tabFound: false, rows: 0 },
    };
  }

  const { production, preview } = getEnvTabs(section);
  const visibleRows = getVisibleCount(section);

  if (!production && !preview) {
    return {
      production: { found: true, tabFound: false, rows: visibleRows },
      preview: { found: false, tabFound: false, rows: 0 },
    };
  }

  const hiddenPanel = [...section.querySelectorAll<HTMLElement>('[role="tabpanel"], [hidden]')].find(
    (el) => Boolean(el.querySelector(panelMarkerSelector)) && !isVisible(el),
  );
  const previewSelected = preview?.getAttribute('aria-selected') === 'true';

  const prodFound = Boolean(production);
  const previewFound = Boolean(preview);

  if (previewSelected) {
    return {
      production: {
        found: prodFound,
        tabFound: prodFound,
        rows: prodFound && hiddenPanel ? getHiddenCount(hiddenPanel) : 0,
      },
      preview: { found: previewFound, tabFound: previewFound, rows: visibleRows },
    };
  }

  return {
    production: { found: prodFound, tabFound: prodFound, rows: prodFound ? visibleRows : 0 },
    preview: {
      found: previewFound,
      tabFound: previewFound,
      rows: previewFound && hiddenPanel ? getHiddenCount(hiddenPanel) : 0,
    },
  };
}

function isRuntimeContainer(el: Element): boolean {
  if (el.id === 'variables') return true;
  if (el.querySelector(RUNTIME_TABLE)) return true;
  const heading = normalizeText(el.querySelector('h2, h3, [data-sentry-component="SettingsCardTitle"]'));
  return /runtime variables/i.test(heading);
}

function hasBuildControls(container: HTMLElement): boolean {
  const hasVisibleRowOrInput = [
    ...container.querySelectorAll<HTMLElement>(`${BUILD_ROW}, input[id^="buildvar-key"]`),
  ].some(isVisible);
  return hasVisibleRowOrInput || getBuildAddButton(container) !== null;
}

function findBuildCard(): HTMLElement | null {
  // 1. Direct marker lookup — prefer the enclosing PageSettingsSection so header tabs
  //    (Production / Previews Base) are part of the returned section.
  const directMarker = [
    ...document.querySelectorAll<HTMLElement>(`${BUILD_ROW}, ${BUILD_TABLE}, input[id^="buildvar-key"]`),
  ].find(isVisible);
  if (directMarker) {
    const container =
      directMarker.closest<HTMLElement>(`${PAGE_SECTION}, section`) ??
      directMarker.closest<HTMLElement>(SETTINGS_CARD) ??
      directMarker.parentElement;
    if (container && isVisible(container) && !isRuntimeContainer(container) && hasBuildControls(container)) {
      return container;
    }
  }

  // 2. Fallback by heading ("Builds" or "Variables and secrets" with build controls).
  const containers = [...document.querySelectorAll<HTMLElement>(`${PAGE_SECTION}, ${SETTINGS_CARD}, section`)];
  return (
    containers.find((container) => {
      if (!isVisible(container) || isRuntimeContainer(container)) return false;
      const heading = normalizeText(
        container.querySelector(':scope > header h2, :scope > header h3, [data-sentry-component="SettingsCardTitle"], h2, h3'),
      );
      if (/^builds$/i.test(heading) || /build.*variables/i.test(heading)) {
        return hasBuildControls(container);
      }
      if (/variables and secrets/i.test(heading)) {
        return hasBuildControls(container);
      }
      return false;
    }) ?? null
  );
}

function getBuildRows(card: HTMLElement): BuildRow[] {
  const nameInputs = [...card.querySelectorAll<HTMLInputElement>(BUILD_NAME_SELECTORS)].filter(isVisible);
  const rows: BuildRow[] = [];

  for (const name of nameInputs) {
    const el =
      name.closest<HTMLElement>(BUILD_ROW) ??
      name.closest<HTMLElement>('[data-sentry-component="InlineEditorRow"]') ??
      name.closest<HTMLElement>('[data-kumo-component="InlineEditor"]') ??
      ((): HTMLElement | null => {
        let parent: HTMLElement | null = name.parentElement;
        while (parent && parent !== card) {
          if (
            parent.querySelector(
              'button[aria-label="Delete"], button[aria-label*="delete" i], button[aria-label*="remove" i], input[id^="buildvar-value"], input[placeholder="Value"], input[placeholder*="value" i]',
            )
          ) {
            return parent;
          }
          parent = parent.parentElement;
        }
        return null;
      })();
    if (!el || !isVisible(el)) continue;

    const value = el.querySelector<HTMLInputElement>(
      [
        'input[id^="buildvar-value"]',
        'input[placeholder="Value"]',
        'input[placeholder*="value" i]',
        'input[aria-label*="value" i]',
        'input[data-kumo-part="input"]:not(:first-of-type)',
      ].join(', '),
    );

    const typeButton =
      el.querySelector<HTMLButtonElement>('button[aria-label="Type"]') ??
      el.querySelector<HTMLButtonElement>('button[aria-label*="type" i]') ??
      el.querySelector<HTMLButtonElement>('[data-kumo-component="Select"] button') ??
      el.querySelector<HTMLButtonElement>('button[data-kumo-part="trigger"]') ??
      [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        /^(secret|variable|plain|encrypted)/i.test(normalizeText(b)),
      ) ??
      null;

    const deleteButton =
      el.querySelector<HTMLButtonElement>('button[aria-label="Delete"]') ??
      el.querySelector<HTMLButtonElement>('button[aria-label*="delete" i]') ??
      el.querySelector<HTMLButtonElement>('button[aria-label*="remove" i]') ??
      [...el.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => isVisible(b) && b !== typeButton && b.textContent?.trim() === '',
      ) ??
      null;

    // Saved Secret rows render a "Rotate" button instead of a value <input>.
    if (deleteButton) {
      rows.push({ el, name, value, typeButton, deleteButton });
    }
  }

  return rows;
}

function findAddButtonInScope(root: HTMLElement): HTMLButtonElement | null {
  const emptyRowBtn = root.querySelector<HTMLButtonElement>(
    '[data-sentry-component="SettingsEmptyRow"] button',
  );
  if (
    emptyRowBtn &&
    isVisible(emptyRowBtn) &&
    !emptyRowBtn.disabled &&
    emptyRowBtn.getAttribute('aria-disabled') !== 'true' &&
    /^add(\s+(row|variable|secret))?$/i.test(normalizeText(emptyRowBtn))
  ) {
    return emptyRowBtn;
  }

  const footer = root.querySelector<HTMLButtonElement>('[data-sentry-component="AddRowFooter"] button');
  if (
    footer &&
    isVisible(footer) &&
    !footer.disabled &&
    footer.getAttribute('aria-disabled') !== 'true'
  ) {
    return footer;
  }

  return (
    [...root.querySelectorAll<HTMLButtonElement>('button')].find((btn) => {
      if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const text = normalizeText(btn);
      const aria = btn.getAttribute('aria-label') ?? '';
      return (
        /^add(\s+(row|variable|secret))?$/i.test(text) ||
        /^add(\s+(row|variable|secret))?$/i.test(aria)
      );
    }) ?? null
  );
}

function getBuildAddButton(card: HTMLElement): HTMLButtonElement | null {
  const inner = [...card.querySelectorAll<HTMLElement>(`${BUILD_TABLE}, ${EMPTY_ROW}`)].find(
    isVisible,
  );
  if (inner) {
    const btn = findAddButtonInScope(inner);
    if (btn) return btn;
  }
  return findAddButtonInScope(card);
}

async function setBuildType(row: BuildRow, secret: boolean, signal?: AbortSignal) {
  throwIfAborted(signal);
  const typeButton = row.typeButton;
  if (!typeButton) throw new Error('Could not find the Type selector in the build variable row.');
  const wanted = secret ? 'Secret' : 'Variable';
  if (new RegExp(`^${wanted}`, 'i').test(normalizeText(typeButton))) return;

  typeButton.click();
  const option = await waitFor(
    () =>
      [...document.querySelectorAll<HTMLElement>('[role="option"], [data-kumo-component="Option"], [role="menuitem"]')].find(
        (el) => isVisible(el) && new RegExp(`^${wanted}`, 'i').test(normalizeText(el)),
      ),
    2500,
    50,
    signal,
  );
  if (!option) throw new Error(`Could not find the dropdown option for ${wanted}.`);

  throwIfAborted(signal);
  dispatchPointerClick(option);

  const changed = await waitFor(
    () => new RegExp(`^${wanted}`, 'i').test(normalizeText(typeButton)),
    1500,
    50,
    signal,
  );
  if (!changed) throw new Error(`The row type did not change to ${wanted}.`);
}

type EditableBuildRow = BuildRow & { value: HTMLInputElement; typeButton: HTMLButtonElement };

function isEditableBuildRow(row: BuildRow): row is EditableBuildRow {
  return !row.name.disabled && row.value !== null && row.typeButton !== null;
}

async function addBuildRows(
  card: HTMLElement,
  vars: EnvVar[],
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  const drafts = getBuildRows(card)
    .filter(isEditableBuildRow)
    .filter((row) => row.name.value.trim() === '');

  for (const variable of vars) {
    throwIfAborted(signal);
    let row = drafts.shift() ?? null;

    if (!row) {
      const add = getBuildAddButton(card);
      if (!add) throw new Error('Could not find the Add button in Build variables and secrets.');

      const before = getBuildRows(card).length;
      add.click();
      const created = await waitFor(() => getBuildRows(card).length > before, 4000, 100, signal);
      if (!created) throw new Error('The Add button did not create a new row.');
      const lastRow = getBuildRows(card).at(-1);
      if (!lastRow || !isEditableBuildRow(lastRow)) {
        throw new Error('Could not find newly created editable row in Build variables and secrets.');
      }
      row = lastRow;
    }

    await setBuildType(row, variable.is_secret, signal);
    throwIfAborted(signal);
    setFieldValue(row.name, variable.var_name);
    setFieldValue(row.value, variable.value);

    if (row.name.value !== variable.var_name) {
      throw new Error(`Could not type the name ${variable.var_name}.`);
    }
    log(`Added ${variable.var_name}`);
  }
  return vars.length;
}

// ── Runtime variables & secrets ──────────────────────────────────────────────

function findRuntimeSection(): HTMLElement | null {
  const byId = document.querySelector<HTMLElement>(RUNTIME_SECTION);
  if (byId && isVisible(byId)) return byId;

  const sections = [...document.querySelectorAll<HTMLElement>(PAGE_SECTION)];
  return (
    sections.find((section) => {
      if (!isVisible(section)) return false;
      const heading = normalizeText(section.querySelector('h2, h3'));
      return /runtime variables and secrets/i.test(heading) || Boolean(section.querySelector(RUNTIME_TABLE));
    }) ?? null
  );
}

function countRuntimeTableRows(container: Element | null | undefined): number {
  if (!container) return 0;
  return container.querySelectorAll(`${RUNTIME_TABLE} tbody tr`).length;
}

function countHiddenBuildRows(container: Element | null | undefined): number {
  if (!container) return 0;
  return [...container.querySelectorAll<HTMLInputElement>(BUILD_NAME_SELECTORS)].filter(
    (input) => input.value.trim() !== '',
  ).length;
}

function getRuntimeRows(section: HTMLElement): DeleteTarget[] {
  const tables = [...section.querySelectorAll<HTMLTableElement>(RUNTIME_TABLE)];
  const visibleTable = tables.find(isVisible);
  if (!visibleTable) return [];

  const rows: DeleteTarget[] = [];
  for (const tr of visibleTable.querySelectorAll<HTMLTableRowElement>('tbody tr')) {
    if (!isVisible(tr)) continue;
    const nameEl = tr.querySelector<HTMLElement>(
      'td:nth-child(2) button[aria-label], td:nth-child(2) [data-sentry-element="Text"], td:nth-child(2)',
    );
    const name = (nameEl?.getAttribute('aria-label') || normalizeText(nameEl)).trim();
    const deleteButton =
      tr.querySelector<HTMLButtonElement>('button[aria-label="Delete"]') ??
      tr.querySelector<HTMLButtonElement>('button[aria-label*="delete" i]') ??
      tr.querySelector<HTMLButtonElement>('button[aria-label*="remove" i]');
    if (deleteButton) {
      rows.push({ name, deleteButton });
    }
  }
  return rows;
}

function getRuntimeAddButton(section: HTMLElement): HTMLButtonElement | null {
  return (
    [...section.querySelectorAll<HTMLButtonElement>('button')].find((btn) => {
      if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
      const text = normalizeText(btn);
      const aria = btn.getAttribute('aria-label') ?? '';
      return /^add\s+variable$/i.test(text) || /^add\s+variable$/i.test(aria);
    }) ?? null
  );
}

function findAddVariableDialog(): HTMLElement | null {
  return (
    [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((dialog) => {
      if (!isVisible(dialog)) return false;
      if (dialog.querySelector(ADD_VAR_DIALOG_BODY)) return true;
      return /add environment variable/i.test(normalizeText(dialog.querySelector('h2, h3')));
    }) ?? null
  );
}

function getDialogFormRows(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>('[data-sentry-component="AddVariableFormRow"]')].filter(
    isVisible,
  );
}

function isCheckboxChecked(checkbox: HTMLElement): boolean {
  return checkbox.getAttribute('aria-checked') === 'true' || checkbox.hasAttribute('data-checked');
}

async function setRuntimeSecretCheckbox(
  formRow: HTMLElement,
  secret: boolean,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  const checkbox =
    formRow.querySelector<HTMLElement>('[role="checkbox"][aria-label="Secret"]') ??
    formRow.querySelector<HTMLElement>('[data-kumo-component="Checkbox"][role="checkbox"]') ??
    formRow.querySelector<HTMLElement>('[role="checkbox"]');
  if (!checkbox) throw new Error('Could not find the Secret checkbox in the Add variable dialog.');

  if (isCheckboxChecked(checkbox) === secret) return;

  dispatchPointerClick(checkbox);
  const updated = await waitFor(() => isCheckboxChecked(checkbox) === secret, 1200, 30, signal);
  if (!updated) {
    throw new Error(`Could not toggle the Secret checkbox to ${secret ? 'checked' : 'unchecked'}.`);
  }
}

async function addRuntimeVars(
  section: HTMLElement,
  vars: EnvVar[],
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<number> {
  if (vars.length === 0) return 0;
  throwIfAborted(signal);

  let dialog = findAddVariableDialog();
  if (dialog && getDialogFormRows(dialog).length > 1) {
    const cancelBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button[type="button"]')].find(
      (btn) => isVisible(btn) && /^cancel$/i.test(normalizeText(btn)),
    );
    if (cancelBtn) {
      cancelBtn.click();
      await waitFor(() => !findAddVariableDialog(), 2500, 50, signal);
      dialog = null;
    }
  }
  if (!dialog) {
    const addButton = getRuntimeAddButton(section);
    if (!addButton) {
      throw new Error('Could not find the Add variable button in Runtime variables and secrets.');
    }
    addButton.click();
    dialog = await waitFor(findAddVariableDialog, 4000, 50, signal);
    if (!dialog) {
      throw new Error('Clicking Add variable did not open the Add environment variable dialog.');
    }
  }

  const addRowButton = [...dialog.querySelectorAll<HTMLButtonElement>('button[type="button"]')].find(
    (btn) => isVisible(btn) && !btn.disabled && /^add$/i.test(normalizeText(btn)),
  );

  for (let i = 0; i < vars.length; i++) {
    throwIfAborted(signal);
    const variable = vars[i]!;
    if (getDialogFormRows(dialog).length <= i) {
      if (!addRowButton) {
        throw new Error('Could not find the Add row button inside the Add environment variable dialog.');
      }
      const before = getDialogFormRows(dialog).length;
      addRowButton.click();
      const added = await waitFor(() => getDialogFormRows(dialog!).length > before, 2500, 40, signal);
      if (!added) throw new Error('Could not add another variable row in the dialog.');
    }

    const formRow = getDialogFormRows(dialog)[i];
    if (!formRow) throw new Error(`Could not find dialog row ${i + 1}.`);
    formRow.scrollIntoView({ block: 'nearest' });

    const nameInput = formRow.querySelector<HTMLInputElement>(
      'input[aria-label="Key"], input[id$="-name"], input',
    );
    const valueField = formRow.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      'textarea[aria-label="Value"], textarea[id$="-value"], textarea, input[aria-label="Value"]',
    );
    if (!nameInput || !valueField) {
      throw new Error(`Could not find Key/Value fields in dialog row ${i + 1}.`);
    }

    setFieldValue(nameInput, variable.var_name);
    setFieldValue(valueField, variable.value);
    await setRuntimeSecretCheckbox(formRow, variable.is_secret, signal);

    if (nameInput.value !== variable.var_name) {
      throw new Error(`Could not type the key ${variable.var_name}.`);
    }
    log(`Staged ${variable.var_name}`);
  }

  const submitButton = dialog.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!submitButton) {
    throw new Error('Could not find the Add variable submit button in the dialog.');
  }

  const enabled = await waitFor(
    () => !submitButton.disabled && submitButton.getAttribute('aria-disabled') !== 'true',
    2500,
    50,
    signal,
  );
  if (!enabled) {
    throw new Error('Cloudflare kept the Add variable button disabled. Check all variable names and values.');
  }

  throwIfAborted(signal);
  submitButton.click();
  log(`Submitting ${vars.length} runtime ${vars.length === 1 ? 'variable' : 'variables'}…`);

  const closed = await waitFor(() => !findAddVariableDialog(), 30000, 100, signal);
  if (!closed) {
    const alertText = normalizeText(dialog.querySelector('[role="alert"]'));
    throw new Error(
      alertText || 'The Add environment variable dialog did not close. Check Cloudflare for validation errors.',
    );
  }

  await waitFor(() => getRuntimeRows(section).length >= vars.length, 4000, 100, signal);
  return vars.length;
}

// ── Messaging & execution ────────────────────────────────────────────────────

function emitRunState(state: RunState) {
  lastRunPath = location.pathname;
  lastRunState = { ...state, log: [...state.log] };
  browser.runtime.sendMessage({ type: 'cf-progress', runState: lastRunState }).catch(() => {});
}

function getCurrentTargetRows(target: EnvTarget): number {
  if (target === 'build-production' || target === 'build-preview') {
    const card = findBuildCard();
    return card ? getBuildRows(card).filter((row) => row.name.value.trim() !== '').length : 0;
  }
  const section = findRuntimeSection();
  return section ? getRuntimeRows(section).length : 0;
}

function targetDisplayName(target: EnvTarget): string {
  if (target === 'build-preview') return 'build Previews Base';
  if (target === 'build-production') return 'build Production';
  if (target === 'runtime-preview') return 'runtime Previews Base';
  return 'runtime Production';
}

async function run(
  type: 'cf-clear' | 'cf-sync',
  target: EnvTarget,
  vars: EnvVar[],
): Promise<ActionResponse> {
  if (activeRun) {
    return {
      ok: false,
      target,
      found: true,
      rows: getCurrentTargetRows(target),
      log: [],
      error: 'Another process is already running on this page. Stop it first.',
    };
  }

  const controller = new AbortController();
  const state: RunState = {
    status: 'running',
    target,
    message: `Starting ${targetDisplayName(target)} sync…`,
    log: [],
  };
  const currentRun: ActiveRun = { target, controller, state };
  activeRun = currentRun;
  emitRunState(state);

  const { signal } = controller;
  const report = (line: string) => {
    state.log.push(line);
    state.message = line;
    emitRunState(state);
  };

  try {
    const isRuntime = target === 'runtime-production' || target === 'runtime-preview';
    const env: EnvKind =
      target === 'runtime-preview' || target === 'build-preview' ? 'preview' : 'production';
    const envLabel = env === 'preview' ? 'Previews Base' : 'Production';

    if (isRuntime) {
      const section = findRuntimeSection();
      if (!section) {
        const msg =
          'Could not find the Runtime variables and secrets section. Open your Worker → Settings and keep that page visible.';
        state.status = 'error';
        state.message = msg;
        state.log.push(msg);
        emitRunState(state);
        return { ok: false, target, found: false, rows: 0, log: [...state.log], error: msg };
      }

      const { production: prodTab, preview: previewTab } = getEnvTabs(section);
      const hasSectionTabs = Boolean(prodTab || previewTab);
      const hasEnv = await ensureSectionEnv(section, env, 'Runtime variables and secrets', report, signal);
      if (!hasEnv) {
        const msg = `Could not find the ${envLabel} tab in Runtime variables and secrets.`;
        state.status = 'error';
        state.message = msg;
        state.log.push(msg);
        emitRunState(state);
        return { ok: false, target, found: false, rows: 0, log: [...state.log], error: msg };
      }

      report(hasSectionTabs ? `Found Runtime variables and secrets (${envLabel})` : 'Found Runtime variables and secrets');
      const deleted = await deleteAllRows(() => getRuntimeRows(section), report, signal);
      const added = type === 'cf-sync' ? await addRuntimeVars(section, vars, report, signal) : 0;
      const finalCount = getRuntimeRows(section).length;

      const scopeSuffix = hasSectionTabs ? ` ${envLabel}` : ' runtime';
      const doneMsg =
        type === 'cf-clear' || vars.length === 0
          ? deleted > 0
            ? `Cleared ${deleted}${scopeSuffix} ${deleted === 1 ? 'variable' : 'variables'} — review changes in Cloudflare.`
            : 'Nothing to clear.'
          : `Synced ${added}${scopeSuffix} ${added === 1 ? 'variable' : 'variables'} — review changes in Cloudflare.`;

      state.status = 'done';
      state.message = doneMsg;
      state.log.push(doneMsg);
      emitRunState(state);

      return { ok: true, target, found: true, rows: finalCount, log: [...state.log] };
    }

    const card = findBuildCard();
    if (!card) {
      const msg =
        'Could not find the Builds variables section. Open your Worker → Settings and keep that page visible.';
      state.status = 'error';
      state.message = msg;
      state.log.push(msg);
      emitRunState(state);
      return { ok: false, target, found: false, rows: 0, log: [...state.log], error: msg };
    }

    const { production: buildProdTab, preview: buildPreviewTab } = getEnvTabs(card);
    const hasBuildTabs = Boolean(buildProdTab || buildPreviewTab);
    const hasEnv = await ensureSectionEnv(card, env, 'Builds', report, signal);
    if (!hasEnv) {
      const msg = `Could not find the ${envLabel} tab in Builds.`;
      state.status = 'error';
      state.message = msg;
      state.log.push(msg);
      emitRunState(state);
      return { ok: false, target, found: false, rows: 0, log: [...state.log], error: msg };
    }

    report(hasBuildTabs ? `Found Builds variables (${envLabel})` : 'Found Builds variables');
    const deleted = await deleteAllRows(
      () =>
        getBuildRows(card)
          .filter((row) => row.name.value.trim() !== '')
          .map((row) => ({ name: row.name.value.trim(), deleteButton: row.deleteButton })),
      report,
      signal,
    );
    const added = type === 'cf-sync' ? await addBuildRows(card, vars, report, signal) : 0;
    const finalCount = getBuildRows(card).filter((row) => row.name.value.trim() !== '').length;

    const buildScopeSuffix = hasBuildTabs ? ` ${envLabel}` : '';
    const doneMsg =
      type === 'cf-clear' || vars.length === 0
        ? deleted > 0
          ? `Cleared ${deleted} build${buildScopeSuffix} ${deleted === 1 ? 'variable' : 'variables'} — remember to save in Cloudflare.`
          : 'Nothing to clear.'
        : `Synced ${added} build${buildScopeSuffix} ${added === 1 ? 'variable' : 'variables'} — remember to save in Cloudflare.`;

    state.status = 'done';
    state.message = doneMsg;
    state.log.push(doneMsg);
    emitRunState(state);

    return { ok: true, target, found: true, rows: finalCount, log: [...state.log] };
  } catch (error) {
    const rows = getCurrentTargetRows(target);
    if (error instanceof StopError) {
      const msg = `Stopped ${targetDisplayName(target)} process — ${rows} on page.`;
      state.status = 'stopped';
      state.message = msg;
      state.log.push(msg);
      emitRunState(state);
      return {
        ok: false,
        stopped: true,
        target,
        found: true,
        rows,
        log: [...state.log],
        error: msg,
      };
    }

    const msg = error instanceof Error ? error.message : String(error);
    state.status = 'error';
    state.message = msg;
    state.log.push(msg);
    emitRunState(state);
    return {
      ok: false,
      target,
      found: true,
      rows,
      log: [...state.log],
      error: msg,
    };
  } finally {
    if (activeRun === currentRun) {
      activeRun = null;
    }
  }
}

function ping(): PingResponse {
  if (!activeRun && lastRunPath !== null && lastRunPath !== location.pathname) {
    lastRunState = null;
    lastRunPath = null;
  }

  const build = pingEnvSection(
    findBuildCard(),
    (section) => getBuildRows(section).filter((row) => row.name.value.trim() !== '').length,
    countHiddenBuildRows,
    `${BUILD_TABLE}, ${BUILD_ROW}, input[id^="buildvar-key"], ${EMPTY_ROW}`,
  );

  const runtime = pingEnvSection(
    findRuntimeSection(),
    (section) => getRuntimeRows(section).length,
    countRuntimeTableRows,
    RUNTIME_TABLE,
  );

  return {
    ok: true,
    targets: {
      'build-production': build.production,
      'build-preview': build.preview,
      'runtime-production': runtime.production,
      'runtime-preview': runtime.preview,
    },
    runState: activeRun ? activeRun.state : lastRunState,
  };
}

function stopActiveRun(): StopResponse {
  if (!activeRun) {
    return { ok: true, stopped: false };
  }
  activeRun.state.message = 'Stopping…';
  emitRunState(activeRun.state);
  activeRun.controller.abort();
  return { ok: true, stopped: true };
}

export default defineContentScript({
  matches: ['https://dash.cloudflare.com/*'],
  runAt: 'document_idle',
  main() {
    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message !== 'object') return;
      const request = message as ContentRequest;

      if (request.type === 'cf-ping') {
        sendResponse(ping());
        return;
      }

      if (request.type === 'cf-stop') {
        sendResponse(stopActiveRun());
        return;
      }

      if (request.type === 'cf-clear-status') {
        if (!activeRun) {
          lastRunState = null;
          lastRunPath = null;
        }
        sendResponse({ ok: true });
        return;
      }

      if (request.type === 'cf-clear' || request.type === 'cf-sync') {
        const target: EnvTarget =
          request.target === 'build-preview' ||
          request.target === 'build-production' ||
          request.target === 'runtime-preview' ||
          request.target === 'runtime-production'
            ? request.target
            : 'build-production';
        const vars = request.type === 'cf-sync' ? request.vars : [];
        void run(request.type, target, vars).then(sendResponse);
        // Chrome keeps the message channel open when the listener returns true.
        return true as unknown as void;
      }
    });
  },
});
