<script lang="ts">
  import { NAME_RE, mergeEnv, parsePaste, toPayload, validateRows, type EnvVar } from '../../lib/env';

  // ── Types ──────────────────────────────────────────────────────────────────

  type Feedback = { text: string; tone: 'ok' | 'error' | 'neutral' } | null;

  type CfResponse = {
    ok: boolean;
    found: boolean;
    rows: number;
    log: string[];
    error?: string;
    warning?: string;
  };

  // ── Extension context guard ────────────────────────────────────────────────

  const hasExtensionRuntime =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'chrome-extension:' ||
      window.location.protocol === 'moz-extension:');

  // ── State ──────────────────────────────────────────────────────────────────

  let rows: EnvVar[] = $state([{ var_name: '', value: '', is_secret: false }]);
  let selected: number[] = $state([]);
  let connected: boolean = $state(false);
  let cfRowCount: number = $state(0);
  let cfStatusText: string = $state('Open Settings → Build');
  let syncing: boolean = $state(false);
  let confirmAction: 'sync' | 'clear' | null = $state(null);
  let feedback: Feedback = $state(null);

  let triggerEl: HTMLElement | null = null;
  let dialogEl: HTMLDivElement | null = $state(null);
  let gridEl: HTMLDivElement | null = $state(null);

  // ── Derived ────────────────────────────────────────────────────────────────

  const payload = $derived(toPayload(rows));
  const issues = $derived(validateRows(rows));
  const selectableIndices = $derived(
    rows
      .map((r, i) => ({ r, i }))
      .filter(({ r, i }) => !(i === rows.length - 1 && r.var_name.trim() === '' && r.value === ''))
      .map(({ i }) => i),
  );
  const allSelected = $derived(
    selectableIndices.length > 0 && selected.length === selectableIndices.length,
  );
  const firstIssue = $derived(issues[0] ?? null);
  const secretCount = $derived(payload.filter((r) => r.is_secret).length);
  const canSync = $derived(connected && !syncing && issues.length === 0 && payload.length > 0);
  const isEmpty = $derived(
    rows.length === 1 && rows[0]!.var_name.trim() === '' && rows[0]!.value === '',
  );

  // ── Ping loop ──────────────────────────────────────────────────────────────

  let pingController: AbortController | null = null;

  async function ping() {
    if (!hasExtensionRuntime) {
      connected = false;
      cfStatusText = 'Open Settings → Build';
      return;
    }

    pingController?.abort();
    pingController = new AbortController();

    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        connected = false;
        cfStatusText = 'Open Settings → Build';
        return;
      }

      const response: CfResponse = await browser.tabs.sendMessage(tab.id, { type: 'cf-ping' });
      if (pingController.signal.aborted) return;

      connected = response.found;
      if (response.found) {
        cfRowCount = response.rows;
        cfStatusText = `Cloudflare · ${cfRowCount} on page`;
      } else {
        cfStatusText = 'Go to Settings → Build';
      }
    } catch {
      if (pingController.signal.aborted) return;
      connected = false;
      if (!syncing) {
        cfStatusText = 'Open Settings → Build';
      }
    }
  }

  $effect(() => {
    void ping();
    if (!hasExtensionRuntime) return;
    const id = setInterval(ping, 3000);
    const onFocus = () => void ping();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener('focus', onFocus);
      pingController?.abort();
    };
  });

  // ── Progress messages from content script ─────────────────────────────────

  $effect(() => {
    if (!hasExtensionRuntime) return;
    function onMessage(message: unknown) {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        (message as { type: string }).type === 'cf-progress' &&
        'message' in message
      ) {
        feedback = { text: String((message as { message: unknown }).message), tone: 'neutral' };
      }
    }
    browser.runtime.onMessage.addListener(onMessage);
    return () => browser.runtime.onMessage.removeListener(onMessage);
  });

  // ── Storage ────────────────────────────────────────────────────────────────

  let storageReady = false;

  function loadStoredRows(raw: unknown) {
    if (!Array.isArray(raw) || raw.length === 0) return;
    const valid = raw.filter(
      (r): r is EnvVar =>
        r !== null &&
        typeof r === 'object' &&
        typeof (r as EnvVar).var_name === 'string' &&
        typeof (r as EnvVar).value === 'string' &&
        typeof (r as EnvVar).is_secret === 'boolean',
    );
    if (valid.length > 0) {
      rows = [...valid, { var_name: '', value: '', is_secret: false }];
    }
  }

  $effect(() => {
    if (hasExtensionRuntime) {
      browser.storage.local.get('rows').then((data) => {
        storageReady = true;
        loadStoredRows(data.rows);
      });
    } else {
      storageReady = true;
      try {
        const params = new URLSearchParams(window.location.search);
        if (params.has('demo')) {
          rows = [
            { var_name: 'DATABASE_URL', value: 'postgres://worker:prod@db.example.internal/app', is_secret: true },
            { var_name: 'STRIPE_SECRET_KEY', value: 'sk_live_51N9xExampleSecretKey', is_secret: true },
            { var_name: 'VITE_API_URL', value: 'https://api.example.workers.dev', is_secret: false },
            { var_name: 'PUBLIC_STAGE', value: 'production', is_secret: false },
            { var_name: 'SENTRY_DSN', value: 'https://a1b2c3@o12345.ingest.sentry.io/99', is_secret: true },
            { var_name: '', value: '', is_secret: false },
          ];
          return;
        }
        const saved = localStorage.getItem('cf_build_env_rows');
        if (saved) loadStoredRows(JSON.parse(saved));
      } catch {
        // Ignore preview storage failures
      }
    }
  });

  function persist() {
    if (!storageReady) return;
    const saved = rows.filter((r) => r.var_name.trim() !== '' || r.value !== '');
    if (hasExtensionRuntime) {
      browser.storage.local.set({ rows: saved });
    } else {
      try {
        localStorage.setItem('cf_build_env_rows', JSON.stringify(saved));
      } catch {
        // Ignore preview storage failures
      }
    }
  }

  // ── Row management ─────────────────────────────────────────────────────────

  function ensureDraft() {
    const last = rows[rows.length - 1];
    if (!last || last.var_name !== '' || last.value !== '') {
      rows = [...rows, { var_name: '', value: '', is_secret: false }];
    }
  }

  function onCellInput(index: number) {
    feedback = null;
    if (index === rows.length - 1) ensureDraft();
    persist();
  }

  function removeRow(index: number) {
    feedback = null;
    if (rows.length === 1) {
      rows = [{ var_name: '', value: '', is_secret: false }];
    } else {
      rows = rows.filter((_, i) => i !== index);
      ensureDraft();
    }
    selected = selected.filter((i) => i !== index).map((i) => (i > index ? i - 1 : i));
    persist();
  }

  function selectRow(index: number) {
    selected = selected.includes(index)
      ? selected.filter((i) => i !== index)
      : [...selected, index];
  }

  function toggleAll() {
    selected = allSelected ? [] : [...selectableIndices];
  }

  function deleteSelected() {
    feedback = null;
    const keep = new Set(selected);
    const next = rows.filter((_, i) => !keep.has(i));
    rows = next;
    ensureDraft();
    selected = [];
    persist();
  }

  function toggleSecret(indices: number[]) {
    const allSecret = indices.every((i) => rows[i]?.is_secret);
    rows = rows.map((row, i) => (indices.includes(i) ? { ...row, is_secret: !allSecret } : row));
    persist();
  }

  function applyParsedEnv(parsed: EnvVar[], replaceIndex?: number) {
    if (replaceIndex !== undefined) {
      const before = rows.slice(0, replaceIndex);
      const after = rows.slice(replaceIndex + 1);
      rows = mergeEnv([...before, ...after], parsed);
    } else {
      rows = mergeEnv(rows, parsed);
    }
    ensureDraft();
    selected = [];
    persist();
    feedback = {
      text: `Staged ${parsed.length} ${parsed.length === 1 ? 'variable' : 'variables'} from paste.`,
      tone: 'ok',
    };
  }

  function handlePaste(event: ClipboardEvent, index: number) {
    const text = event.clipboardData?.getData('text') ?? '';
    const parsed = parsePaste(text);
    if (!parsed) return;
    event.preventDefault();
    applyParsedEnv(parsed, index);
  }

  function handleGridPaste(event: ClipboardEvent) {
    if ((event.target as HTMLElement)?.tagName === 'INPUT') return;
    const text = event.clipboardData?.getData('text') ?? '';
    const parsed = parsePaste(text);
    if (!parsed) return;
    event.preventDefault();
    applyParsedEnv(parsed);
  }

  async function pasteFromClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      const parsed = parsePaste(text);
      if (parsed && parsed.length > 0) {
        applyParsedEnv(parsed);
        return;
      }
      feedback = {
        text: text.trim()
          ? 'Clipboard does not look like KEY=value lines or spreadsheet columns.'
          : 'Clipboard is empty.',
        tone: 'neutral',
      };
    } catch {
      const draftInput = gridEl?.querySelector<HTMLInputElement>(
        'tbody tr:last-child input.cell-name',
      );
      draftInput?.focus();
      feedback = { text: 'Press Ctrl+V or ⌘V to paste your .env here.', tone: 'neutral' };
    }
  }

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && confirmAction) {
      event.preventDefault();
      cancelConfirm();
      return;
    }

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (confirmAction) {
        void confirm();
      } else if (canSync) {
        openConfirm('sync');
      }
    }
  }

  // ── Confirm dialog ─────────────────────────────────────────────────────────

  function openConfirm(action: 'sync' | 'clear') {
    triggerEl = document.activeElement as HTMLElement | null;
    confirmAction = action;
  }

  function cancelConfirm() {
    confirmAction = null;
    setTimeout(() => triggerEl?.focus(), 0);
  }

  function trapFocus(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      void confirm();
      return;
    }

    if (event.key !== 'Tab') return;
    const dialog = event.currentTarget as HTMLElement;
    const focusable = [
      ...dialog.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((el) => !el.hasAttribute('disabled'));
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey) {
      if (document.activeElement === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  $effect(() => {
    if (confirmAction && dialogEl) {
      const primaryBtn = dialogEl.querySelector<HTMLElement>('button.primary, button.danger');
      primaryBtn?.focus();
    }
  });

  async function confirm() {
    if (!confirmAction || syncing) return;
    const action = confirmAction;
    confirmAction = null;
    syncing = true;
    feedback = { text: 'Syncing with Cloudflare…', tone: 'neutral' };

    try {
      if (!hasExtensionRuntime) throw new Error('Open inside the extension on dash.cloudflare.com.');
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active Cloudflare tab found.');

      const request =
        action === 'clear'
          ? { type: 'cf-clear' as const, vars: [] as EnvVar[] }
          : { type: 'cf-sync' as const, vars: payload };

      const response: CfResponse = await browser.tabs.sendMessage(tab.id, request);

      if (!response.ok) {
        feedback = { text: response.error ?? 'Something went wrong. Try again.', tone: 'error' };
      } else if (response.warning) {
        feedback = { text: response.warning, tone: 'error' };
      } else {
        const n = payload.length;
        feedback = {
          text:
            action === 'clear'
              ? 'Cleared — remember to save in Cloudflare.'
              : `Filled ${n} ${n === 1 ? 'variable' : 'variables'} — review and save in Cloudflare.`,
          tone: 'ok',
        };
        if (action === 'clear') {
          rows = [{ var_name: '', value: '', is_secret: false }];
          selected = [];
          persist();
        }
        cfRowCount = response.rows;
        cfStatusText = `Cloudflare · ${cfRowCount} on page`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Operation failed.';
      feedback = { text: msg, tone: 'error' };
    } finally {
      syncing = false;
      setTimeout(() => triggerEl?.focus(), 0);
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<main class="app">
  <header class="bar">
    <div class="brand">
      <svg class="mark" viewBox="0 0 18 18" width="18" height="18" fill="none" aria-hidden="true">
        <rect x="2" y="3" width="14" height="5" rx="1.5" stroke="currentColor" stroke-width="1.5" />
        <rect x="2" y="10" width="9" height="5" rx="1.5" stroke="currentColor" stroke-width="1.5" />
        <circle cx="14.5" cy="12.5" r="1.5" fill="currentColor" />
      </svg>
      <h1>Build env</h1>
    </div>

    <div class="bar-right">
      <div class="status" class:is-connected={connected} aria-live="polite">
        <span class="dot" aria-hidden="true"></span>
        <span class="status-text">{cfStatusText}</span>
      </div>

      <button class="btn secondary sm" type="button" onclick={pasteFromClipboard}>
        Paste .env
      </button>
    </div>
  </header>

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="grid"
    bind:this={gridEl}
    aria-label="Environment variables ledger"
    role="region"
    tabindex="0"
    onpaste={handleGridPaste}
  >
    <table aria-label="Build variables">
      <thead>
        <tr>
          <th scope="col" class="col-check">
            <input
              type="checkbox"
              checked={allSelected}
              indeterminate={selected.length > 0 && !allSelected}
              onchange={toggleAll}
              disabled={selectableIndices.length === 0}
              aria-label={allSelected ? 'Deselect all rows' : 'Select all rows'}
            />
          </th>
          <th scope="col" class="col-name">Name</th>
          <th scope="col" class="col-value">Value</th>
          <th scope="col" class="col-type">Type</th>
          <th scope="col" class="col-remove"><span class="sr-only">Remove</span></th>
        </tr>
      </thead>
      <tbody>
        {#each rows as row, index (index)}
          {@const trimmed = row.var_name.trim()}
          {@const invalid = trimmed !== '' && !NAME_RE.test(trimmed)}
          {@const duplicate =
            trimmed !== '' && rows.some((other, i) => i !== index && other.var_name.trim() === trimmed)}
          {@const missingName = trimmed === '' && row.value !== ''}
          {@const badRow = invalid || duplicate || missingName}
          {@const isDraft = index === rows.length - 1 && trimmed === '' && row.value === ''}
          <tr
            class:selected={selected.includes(index)}
            class:is-draft={isDraft}
            class:is-bad={badRow}
            onauxclick={() => {
              if (!isDraft) toggleSecret([index]);
            }}
            oncontextmenu={(event) => {
              if (isDraft) return;
              event.preventDefault();
              toggleSecret([index]);
            }}
          >
            <td class="col-check">
              {#if !isDraft}
                <input
                  type="checkbox"
                  checked={selected.includes(index)}
                  onclick={(e) => e.stopPropagation()}
                  onchange={() => selectRow(index)}
                  aria-label={`Select ${trimmed || `row ${index + 1}`}`}
                />
              {/if}
            </td>
            <td class="col-name">
              <input
                class="cell cell-name"
                class:bad={invalid || duplicate || missingName}
                bind:value={row.var_name}
                oninput={() => onCellInput(index)}
                onpaste={(event) => handlePaste(event, index)}
                placeholder={isDraft ? 'Add variable or paste .env…' : 'NAME'}
                aria-label={`Name, row ${index + 1}`}
                aria-invalid={badRow || undefined}
                aria-errormessage={invalid ? `err-name-${index}` : duplicate ? `err-dup-${index}` : undefined}
                autocapitalize="off"
                autocomplete="off"
                spellcheck="false"
                maxlength={255}
              />
              {#if invalid}
                <span id="err-name-{index}" class="sr-only" role="alert">
                  Invalid name: use letters, digits, and underscores only.
                </span>
              {:else if duplicate}
                <span id="err-dup-{index}" class="sr-only" role="alert">
                  Duplicate name — each variable name must be unique.
                </span>
              {/if}
            </td>
            <td class="col-value">
              <input
                class="cell cell-value"
                class:masked={row.is_secret}
                bind:value={row.value}
                oninput={() => onCellInput(index)}
                onpaste={(event) => handlePaste(event, index)}
                placeholder={isDraft ? 'Value' : 'Empty'}
                aria-label={`Value, row ${index + 1}`}
                autocomplete="off"
                spellcheck="false"
                maxlength={100000}
              />
            </td>
            <td class="col-type">
              {#if !isDraft}
                <button
                  type="button"
                  class="type-chip"
                  class:is-secret={row.is_secret}
                  onclick={() => toggleSecret([index])}
                  aria-pressed={row.is_secret}
                  aria-label={`${trimmed || `Row ${index + 1}`}: ${row.is_secret ? 'Secret, click to set as Variable' : 'Variable, click to set as Secret'}`}
                >
                  {#if row.is_secret}
                    <svg viewBox="0 0 12 12" width="11" height="11" fill="none" aria-hidden="true">
                      <rect x="2.25" y="5.25" width="7.5" height="5" rx="1" stroke="currentColor" stroke-width="1.2" />
                      <path d="M4 5.25V3.75a2 2 0 1 1 4 0v1.5" stroke="currentColor" stroke-width="1.2" />
                    </svg>
                    <span>Secret</span>
                  {:else}
                    <span>Variable</span>
                  {/if}
                </button>
              {/if}
            </td>
            <td class="col-remove">
              {#if !isDraft}
                <button
                  class="remove"
                  type="button"
                  onclick={() => removeRow(index)}
                  aria-label={`Remove ${trimmed || `row ${index + 1}`}`}
                  title="Remove row"
                >
                  ×
                </button>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>

    {#if isEmpty}
      <div class="empty-hint">
        <p>Paste a <code>.env</code> file or spreadsheet columns anywhere, or type a variable above.</p>
        <p class="empty-sub">
          Public prefixes (<code>VITE_</code>, <code>NEXT_PUBLIC_</code>, <code>PUBLIC_</code>) default to Variable; all others default to Secret.
        </p>
      </div>
    {/if}
  </div>

  {#if firstIssue}
    <div class="banner is-error" role="alert">
      <span class="banner-text">
        {firstIssue}{#if issues.length > 1} · +{issues.length - 1} more{/if}
      </span>
    </div>
  {:else if feedback}
    <div
      class="banner"
      class:is-ok={feedback.tone === 'ok'}
      class:is-error={feedback.tone === 'error'}
      aria-live="polite"
    >
      <span class="banner-text">{feedback.text}</span>
      {#if !syncing}
        <button
          type="button"
          class="banner-dismiss"
          onclick={() => (feedback = null)}
          aria-label="Dismiss notice"
        >
          ×
        </button>
      {/if}
    </div>
  {/if}

  <footer class="footer">
    {#if selected.length > 0}
      <div class="footer-left">
        <span class="summary"><strong>{selected.length}</strong> selected</span>
        <button class="btn ghost sm" type="button" onclick={() => (selected = [])}>
          Deselect
        </button>
      </div>

      <div class="footer-right">
        <button
          class="btn secondary"
          type="button"
          disabled={syncing}
          onclick={() => toggleSecret(selected)}
        >
          {selected.some((i) => rows[i]?.is_secret) ? 'Set variable' : 'Set secret'}
        </button>
        <button
          class="btn danger-text"
          type="button"
          disabled={syncing}
          onclick={deleteSelected}
          aria-label={`Delete ${selected.length} selected row${selected.length === 1 ? '' : 's'}`}
        >
          Delete
        </button>
      </div>
    {:else}
      <div class="footer-left">
        <p class="summary" aria-live="polite" aria-atomic="true">
          <strong>{payload.length}</strong> {payload.length === 1 ? 'variable' : 'variables'}
          {#if payload.length > 0}
            <span class="summary-muted">· {secretCount} {secretCount === 1 ? 'secret' : 'secrets'}</span>
          {/if}
        </p>
      </div>

      <div class="footer-right">
        <button
          id="clear-btn"
          class="btn danger-text"
          type="button"
          disabled={!connected || syncing}
          onclick={() => openConfirm('clear')}
          aria-label="Clear all variables from Cloudflare"
          title={!connected ? 'Open Cloudflare Workers → Settings → Build first' : 'Delete all build variables from Cloudflare'}
        >
          Clear Cloudflare
        </button>
        <button
          id="sync-btn"
          class="btn primary"
          type="button"
          disabled={!canSync}
          onclick={() => openConfirm('sync')}
          aria-label={issues.length > 0 ? firstIssue ?? 'Fix errors before syncing' : `Sync ${payload.length} variable${payload.length === 1 ? '' : 's'} to Cloudflare (Ctrl+Enter)`}
          title={!connected ? 'Open Cloudflare Workers → Settings → Build first' : issues.length > 0 ? (firstIssue ?? 'Fix errors first') : payload.length === 0 ? 'Add at least one variable' : 'Sync to Cloudflare (Ctrl+Enter)'}
        >
          {syncing ? 'Syncing…' : payload.length > 0 ? `Sync ${payload.length}` : 'Sync'}
        </button>
      </div>
    {/if}
  </footer>

  {#if confirmAction}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      class="overlay"
      role="dialog"
      tabindex="-1"
      aria-modal="true"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-desc"
      onkeydown={trapFocus}
      onclick={(e) => {
        if (e.target === e.currentTarget) cancelConfirm();
      }}
      bind:this={dialogEl}
    >
      <div class="dialog">
        <h2 id="confirm-title">
          {confirmAction === 'clear' ? 'Clear all Cloudflare variables?' : `Sync ${payload.length} ${payload.length === 1 ? 'variable' : 'variables'}?`}
        </h2>
        <p id="confirm-desc">
          {#if confirmAction === 'clear'}
            This deletes every build variable and secret from Cloudflare. Remember to click Save in the dashboard afterward.
          {:else}
            This replaces existing build variables on Cloudflare with your {payload.length} staged {payload.length === 1 ? 'variable' : 'variables'}. Remember to click Save in the dashboard afterward.
          {/if}
        </p>
        <div class="dialog-actions">
          <button class="btn secondary" type="button" onclick={cancelConfirm}>Cancel</button>
          <button
            class="btn {confirmAction === 'clear' ? 'danger' : 'primary'}"
            type="button"
            onclick={confirm}
          >
            {confirmAction === 'clear' ? 'Clear all' : 'Sync to Cloudflare'}
          </button>
        </div>
      </div>
    </div>
  {/if}
</main>
