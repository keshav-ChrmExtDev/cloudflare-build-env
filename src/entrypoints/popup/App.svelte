<script lang="ts">
  import { tick } from 'svelte';
  import {
    NAME_RE,
    copyEnvVars,
    diffEnvVars,
    mergeEnv,
    parsePaste,
    toPayload,
    validateRows,
    type ActionResponse,
    type EnvDiff,
    type EnvTarget,
    type EnvVar,
    type PingResponse,
    type RunState,
    type StopResponse,
    type TargetStatus,
  } from '../../lib/env';

  // ── Types ──────────────────────────────────────────────────────────────────

  type Feedback = { text: string; tone: 'ok' | 'error' | 'neutral' } | null;
  type SectionTab = 'build' | 'runtime';
  type EnvKind = 'production' | 'preview';
  type CopyKind = 'copy-prod' | 'copy-build';
  type CopySpec = {
    kind: CopyKind;
    sourceTarget: EnvTarget;
    destTarget: EnvTarget;
    destEnv: EnvKind;
    sourceLabel: string;
    destLabel: string;
    diff: EnvDiff;
    destCount: number;
    existingNote: string;
  };

  type ListsState = Record<EnvTarget, EnvVar[]>;
  type TargetsStatus = Record<EnvTarget, TargetStatus>;

  const STORAGE_KEY = 'state';
  const LEGACY_STORAGE_KEY = 'rows';
  const PREVIEW_STORAGE_KEY = 'cf_worker_env_state';
  const LEGACY_PREVIEW_STORAGE_KEY = 'cf_build_env_rows';

  const blankRow = (): EnvVar => ({ var_name: '', value: '', is_secret: false });

  const emptyTargetsStatus = (): TargetsStatus => ({
    'build-production': { found: false, tabFound: false, rows: 0 },
    'build-preview': { found: false, tabFound: false, rows: 0 },
    'runtime-production': { found: false, tabFound: false, rows: 0 },
    'runtime-preview': { found: false, tabFound: false, rows: 0 },
  });

  // ── Extension context guard ────────────────────────────────────────────────

  const hasExtensionRuntime =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'chrome-extension:' ||
      window.location.protocol === 'moz-extension:');

  // ── State ──────────────────────────────────────────────────────────────────

  let activeSection = $state<SectionTab>('build');
  let buildEnv = $state<EnvKind>('production');
  let runtimeEnv = $state<EnvKind>('production');
  let lists: ListsState = $state({
    'build-production': [blankRow()],
    'build-preview': [blankRow()],
    'runtime-production': [blankRow()],
    'runtime-preview': [blankRow()],
  });
  let selected: number[] = $state([]);
  let targetsStatus: TargetsStatus = $state(emptyTargetsStatus());
  let hasCloudflareTab: boolean = $state(false);
  let syncing: boolean = $state(false);
  let stopping: boolean = $state(false);
  let remoteRunning = $state<RunState | null>(null);
  let confirmAction: 'sync' | 'clear' | CopyKind | null = $state(null);
  let feedback: Feedback = $state(null);
  let runLog: string[] = $state([]);
  let logOpen: boolean = $state(false);
  let lastRunState: RunState | null = null;
  let demoMode = false;

  let triggerEl: HTMLElement | null = null;
  let dialogEl: HTMLDivElement | null = $state(null);
  let gridEl: HTMLDivElement | null = $state(null);

  let scrollByTarget: Record<EnvTarget, number> = {
    'build-production': 0,
    'build-preview': 0,
    'runtime-production': 0,
    'runtime-preview': 0,
  };
  let restoringScroll = false;
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Derived ────────────────────────────────────────────────────────────────

  const buildProdFound = $derived(targetsStatus['build-production'].found);
  const buildProdTabFound = $derived(targetsStatus['build-production'].tabFound);
  const buildPreviewFound = $derived(targetsStatus['build-preview'].found);
  const buildPreviewTabFound = $derived(targetsStatus['build-preview'].tabFound);
  const buildFound = $derived(buildProdFound || buildPreviewFound);

  const runtimeProdFound = $derived(targetsStatus['runtime-production'].found);
  const runtimeProdTabFound = $derived(targetsStatus['runtime-production'].tabFound);
  const runtimePreviewFound = $derived(targetsStatus['runtime-preview'].found);
  const runtimePreviewTabFound = $derived(targetsStatus['runtime-preview'].tabFound);
  const runtimeFound = $derived(runtimeProdFound || runtimePreviewFound);

  const envProdTabFound = $derived(activeSection === 'build' ? buildProdTabFound : runtimeProdTabFound);
  const envPreviewTabFound = $derived(
    activeSection === 'build' ? buildPreviewTabFound : runtimePreviewTabFound,
  );
  const hasEnvTabs = $derived(envProdTabFound || envPreviewTabFound);

  function resolveEnv(rawEnv: EnvKind, prodTabFound: boolean, previewTabFound: boolean): EnvKind {
    if (prodTabFound && previewTabFound) return rawEnv;
    if (previewTabFound) return 'preview';
    return 'production';
  }

  function targetFor(section: SectionTab, env: EnvKind): EnvTarget {
    if (section === 'build') return env === 'preview' ? 'build-preview' : 'build-production';
    return env === 'preview' ? 'runtime-preview' : 'runtime-production';
  }

  const selectedEnv: EnvKind = $derived(activeSection === 'build' ? buildEnv : runtimeEnv);
  const activeEnv: EnvKind = $derived(
    resolveEnv(selectedEnv, envProdTabFound, envPreviewTabFound),
  );
  const activeTarget: EnvTarget = $derived(targetFor(activeSection, activeEnv));
  const rows = $derived(lists[activeTarget]);

  const targetShortLabel = $derived(activeEnv === 'preview' ? 'Previews Base' : 'Production');
  const sectionLabel = $derived(activeSection === 'build' ? 'Build' : 'Runtime');
  const targetFullLabel = $derived(
    hasEnvTabs
      ? `${activeSection === 'build' ? 'build' : 'runtime'} ${targetShortLabel}`
      : activeSection === 'build'
        ? 'build'
        : 'runtime',
  );

  const activeStatus = $derived(targetsStatus[activeTarget]);
  const connected = $derived(activeStatus.found);
  const cfRowCount = $derived(activeStatus.rows);

  const buildProdCount = $derived(toPayload(lists['build-production']).length);
  const buildPreviewCount = $derived(toPayload(lists['build-preview']).length);
  const buildTotalCount = $derived(
    (buildProdTabFound || !buildPreviewTabFound ? buildProdCount : 0) +
      (buildPreviewTabFound ? buildPreviewCount : 0),
  );

  const runtimeProdCount = $derived(toPayload(lists['runtime-production']).length);
  const runtimePreviewCount = $derived(toPayload(lists['runtime-preview']).length);
  const runtimeTotalCount = $derived(
    (runtimeProdTabFound || !runtimePreviewTabFound ? runtimeProdCount : 0) +
      (runtimePreviewTabFound ? runtimePreviewCount : 0),
  );

  const envProdTarget: EnvTarget = $derived(
    activeSection === 'build' ? 'build-production' : 'runtime-production',
  );
  const envPreviewTarget: EnvTarget = $derived(
    activeSection === 'build' ? 'build-preview' : 'runtime-preview',
  );
  const prodPreviewDiff = $derived(
    diffEnvVars(lists[envProdTarget], lists[envPreviewTarget]),
  );
  const buildRuntimeDiff = $derived(
    diffEnvVars(lists['build-production'], lists['runtime-production']),
  );

  const envProdCount = $derived(activeSection === 'build' ? buildProdCount : runtimeProdCount);
  const envPreviewCount = $derived(
    activeSection === 'build' ? buildPreviewCount : runtimePreviewCount,
  );

  function getCopySpec(kind: CopyKind): CopySpec {
    if (kind === 'copy-prod') {
      return {
        kind,
        sourceTarget: envProdTarget,
        destTarget: envPreviewTarget,
        destEnv: 'preview',
        sourceLabel: `${sectionLabel} Production`,
        destLabel: `${sectionLabel} Previews Base`,
        diff: prodPreviewDiff,
        destCount: envPreviewCount,
        existingNote: 'keep existing Preview overrides',
      };
    }
    const buildSourceLabel = buildProdTabFound ? 'Build Production' : 'Build';
    const runtimeDestLabel = runtimeProdTabFound ? 'Runtime Production' : 'Runtime';
    return {
      kind,
      sourceTarget: 'build-production',
      destTarget: 'runtime-production',
      destEnv: 'production',
      sourceLabel: buildSourceLabel,
      destLabel: runtimeDestLabel,
      diff: buildRuntimeDiff,
      destCount: runtimeProdCount,
      existingNote: 'keep existing Runtime values',
    };
  }

  const activeCopySpec: CopySpec | null = $derived(
    confirmAction === 'copy-prod' || confirmAction === 'copy-build'
      ? getCopySpec(confirmAction)
      : null,
  );

  const cfStatusText = $derived.by(() => {
    if (connected) {
      return hasEnvTabs
        ? `${sectionLabel} · ${targetShortLabel} · ${cfRowCount}`
        : `${sectionLabel} · ${cfRowCount}`;
    }
    if (hasCloudflareTab) {
      return hasEnvTabs
        ? `${sectionLabel} ${targetShortLabel} not on page`
        : `${sectionLabel} not on page`;
    }
    return 'Open Worker → Settings';
  });

  const payload = $derived(toPayload(rows));
  const issues = $derived(validateRows(rows, activeTarget));
  const nameCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      const name = row.var_name.trim();
      if (name !== '') counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return counts;
  });
  const selectableIndices = $derived(
    rows
      .map((r, i) => ({ r, i }))
      .filter(({ r, i }) => !(i === rows.length - 1 && r.var_name.trim() === '' && r.value === ''))
      .map(({ i }) => i),
  );
  const allSelected = $derived(
    selectableIndices.length > 0 && selected.length === selectableIndices.length,
  );
  const busy = $derived(syncing || remoteRunning !== null);
  const firstIssue = $derived(issues[0] ?? null);
  const secretCount = $derived(payload.filter((r) => r.is_secret).length);
  const willClearViaSync = $derived(payload.length === 0 && cfRowCount > 0);
  const canSync = $derived(
    connected && !busy && issues.length === 0 && (payload.length > 0 || cfRowCount > 0),
  );
  const isEmpty = $derived(
    rows.length === 1 && rows[0]!.var_name.trim() === '' && rows[0]!.value === '',
  );

  // ── Run state helpers ──────────────────────────────────────────────────────

  function toneForStatus(status: RunState['status']): 'ok' | 'error' | 'neutral' {
    if (status === 'done') return 'ok';
    if (status === 'error') return 'error';
    return 'neutral';
  }

  function applyRunState(state: RunState | null, shouldPersist = true) {
    if (!state) return;
    lastRunState = state;
    feedback = { text: state.message, tone: toneForStatus(state.status) };
    runLog = state.log;
    if (!syncing) {
      remoteRunning = state.status === 'running' ? state : null;
      if (state.status !== 'running') stopping = false;
    }
    if (shouldPersist) persist();
  }

  // ── Ping loop ──────────────────────────────────────────────────────────────

  let pingController: AbortController | null = null;

  async function ping() {
    if (!hasExtensionRuntime) {
      if (!demoMode) {
        hasCloudflareTab = false;
        targetsStatus = emptyTargetsStatus();
      }
      return;
    }

    pingController?.abort();
    pingController = new AbortController();

    try {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) {
        hasCloudflareTab = false;
        targetsStatus = emptyTargetsStatus();
        return;
      }

      const response: PingResponse = await browser.tabs.sendMessage(tab.id, { type: 'cf-ping' });
      if (pingController.signal.aborted) return;

      const prevTarget = activeTarget;
      hasCloudflareTab = true;
      targetsStatus = response.targets;
      if (activeTarget !== prevTarget) {
        void restoreScroll(activeTarget);
      }

      if (response.runState) {
        applyRunState(response.runState);
      } else if (!syncing && remoteRunning !== null) {
        remoteRunning = null;
        stopping = false;
        lastRunState = null;
        feedback = { text: 'Cloudflare page was reloaded. Check page state.', tone: 'neutral' };
        persist();
      }
    } catch {
      if (pingController.signal.aborted) return;
      if (!syncing) {
        hasCloudflareTab = false;
        remoteRunning = null;
        targetsStatus = emptyTargetsStatus();
      }
    }
  }

  $effect(() => {
    void ping();
    if (!hasExtensionRuntime) return;
    const id = setInterval(ping, remoteRunning ? 1000 : 3000);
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
        'runState' in message
      ) {
        const incoming = (message as { runState: RunState | null }).runState;
        applyRunState(incoming);
      }
    }
    browser.runtime.onMessage.addListener(onMessage);
    return () => browser.runtime.onMessage.removeListener(onMessage);
  });

  // ── Storage ────────────────────────────────────────────────────────────────

  let storageReady = false;

  function sanitizeRows(raw: unknown): EnvVar[] {
    if (!Array.isArray(raw)) return [blankRow()];
    const valid = raw.filter(
      (r): r is EnvVar =>
        r !== null &&
        typeof r === 'object' &&
        typeof (r as EnvVar).var_name === 'string' &&
        typeof (r as EnvVar).value === 'string' &&
        typeof (r as EnvVar).is_secret === 'boolean',
    );
    return valid.length > 0 ? [...valid, blankRow()] : [blankRow()];
  }

  function sanitizeRunState(raw: unknown): RunState | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Partial<RunState> & { target?: string };
    const validTarget =
      r.target === 'build-production' ||
      r.target === 'build-preview' ||
      r.target === 'runtime-production' ||
      r.target === 'runtime-preview';
    if (
      (r.status === 'running' || r.status === 'done' || r.status === 'stopped' || r.status === 'error') &&
      validTarget &&
      typeof r.message === 'string' &&
      Array.isArray(r.log)
    ) {
      return {
        status: r.status,
        target: r.target as EnvTarget,
        message: r.message,
        log: r.log.filter((line): line is string => typeof line === 'string'),
      };
    }
    return null;
  }

  function applyStoredState(rawState: unknown, legacyRows?: unknown) {
    if (rawState && typeof rawState === 'object') {
      const parsed = rawState as {
        activeSection?: unknown;
        buildEnv?: unknown;
        runtimeEnv?: unknown;
        activeTarget?: unknown;
        lists?: Partial<Record<EnvTarget | 'build' | 'runtime', unknown>>;
        lastRunState?: unknown;
        scrollByTarget?: Partial<Record<EnvTarget, unknown>>;
      };

      if (parsed.scrollByTarget && typeof parsed.scrollByTarget === 'object') {
        const cleanPos = (v: unknown) =>
          typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
        scrollByTarget = {
          'build-production': cleanPos(parsed.scrollByTarget['build-production']),
          'build-preview': cleanPos(parsed.scrollByTarget['build-preview']),
          'runtime-production': cleanPos(parsed.scrollByTarget['runtime-production']),
          'runtime-preview': cleanPos(parsed.scrollByTarget['runtime-preview']),
        };
      }

      if (parsed.activeSection === 'build' || parsed.activeSection === 'runtime') {
        activeSection = parsed.activeSection;
      } else if (parsed.activeTarget === 'runtime' || parsed.activeTarget === 'runtime-production') {
        activeSection = 'runtime';
        runtimeEnv = 'production';
      } else if (parsed.activeTarget === 'runtime-preview') {
        activeSection = 'runtime';
        runtimeEnv = 'preview';
      }

      if (parsed.buildEnv === 'production' || parsed.buildEnv === 'preview') {
        buildEnv = parsed.buildEnv;
      }
      if (parsed.runtimeEnv === 'production' || parsed.runtimeEnv === 'preview') {
        runtimeEnv = parsed.runtimeEnv;
      }

      const restoredRun = sanitizeRunState(parsed.lastRunState);
      if (restoredRun && !feedback) {
        applyRunState(restoredRun, false);
      }

      if (parsed.lists && typeof parsed.lists === 'object') {
        lists = {
          'build-production': sanitizeRows(
            parsed.lists['build-production'] ?? parsed.lists.build,
          ),
          'build-preview': sanitizeRows(parsed.lists['build-preview']),
          'runtime-production': sanitizeRows(
            parsed.lists['runtime-production'] ?? parsed.lists.runtime,
          ),
          'runtime-preview': sanitizeRows(parsed.lists['runtime-preview']),
        };
        return;
      }
    }

    if (Array.isArray(legacyRows) && legacyRows.length > 0) {
      lists = {
        'build-production': sanitizeRows(legacyRows),
        'build-preview': [blankRow()],
        'runtime-production': [blankRow()],
        'runtime-preview': [blankRow()],
      };
    }
  }

  $effect(() => {
    if (hasExtensionRuntime) {
      browser.storage.local
        .get([STORAGE_KEY, LEGACY_STORAGE_KEY])
        .then((data) => {
          storageReady = true;
          applyStoredState(data[STORAGE_KEY], data[LEGACY_STORAGE_KEY]);
          void restoreScroll(activeTarget);
        })
        .catch(() => {
          storageReady = true;
        });
    } else {
      storageReady = true;
      try {
        const params = new URLSearchParams(window.location.search);
        if (params.has('demo')) {
          lists = {
            'build-production': [
              { var_name: 'VITE_API_URL', value: 'https://api.example.workers.dev', is_secret: false },
              { var_name: 'PUBLIC_STAGE', value: 'production', is_secret: false },
              { var_name: 'SENTRY_AUTH_TOKEN', value: 'sntrys_demo_token_9876', is_secret: true },
              blankRow(),
            ],
            'build-preview': [
              { var_name: 'VITE_API_URL', value: 'https://preview.example.workers.dev', is_secret: false },
              { var_name: 'PUBLIC_STAGE', value: 'preview', is_secret: false },
              blankRow(),
            ],
            'runtime-production': [
              { var_name: 'DATABASE_URL', value: 'postgres://worker:prod@db.example.internal/app', is_secret: true },
              { var_name: 'BETTER_AUTH_SECRET', value: 'ba_live_51N9xExampleSecretKey', is_secret: true },
              { var_name: 'RESEND_API', value: 're_demo_1234567890', is_secret: true },
              { var_name: 'APP_ENV', value: 'production', is_secret: false },
              blankRow(),
            ],
            'runtime-preview': [
              { var_name: 'DATABASE_URL', value: 'postgres://worker:preview@db.staging.internal/app', is_secret: true },
              { var_name: 'APP_ENV', value: 'preview', is_secret: false },
              blankRow(),
            ],
          };
          const demo = params.get('demo');
          demoMode = true;
          hasCloudflareTab = true;
          targetsStatus = {
            'build-production': { found: true, tabFound: demo !== 'no-tabs', rows: 3 },
            'build-preview': {
              found: demo !== 'no-preview' && demo !== 'no-tabs',
              tabFound: demo !== 'no-preview' && demo !== 'no-tabs',
              rows: demo !== 'no-preview' && demo !== 'no-tabs' ? 2 : 0,
            },
            'runtime-production': { found: true, tabFound: demo !== 'no-tabs', rows: 4 },
            'runtime-preview': {
              found: demo === 'preview',
              tabFound: demo === 'preview',
              rows: demo === 'preview' ? 2 : 0,
            },
          };
          if (demo === 'build-preview') {
            activeSection = 'build';
            buildEnv = 'preview';
          } else if (demo === 'runtime' || demo === 'production') {
            activeSection = 'runtime';
            runtimeEnv = 'production';
          } else if (demo === 'preview') {
            activeSection = 'runtime';
            runtimeEnv = 'preview';
          }
          return;
        }
        const saved = localStorage.getItem(PREVIEW_STORAGE_KEY);
        const legacy = localStorage.getItem(LEGACY_PREVIEW_STORAGE_KEY);
        applyStoredState(
          saved ? JSON.parse(saved) : null,
          legacy ? JSON.parse(legacy) : undefined,
        );
        void restoreScroll(activeTarget);
      } catch {
        // Ignore preview storage failures
      }
    }
  });

  $effect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushScroll();
    };
    window.addEventListener('pagehide', flushScroll);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushScroll);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (scrollTimer) clearTimeout(scrollTimer);
    };
  });

  async function restoreScroll(target: EnvTarget) {
    restoringScroll = true;
    await tick();
    if (gridEl && activeTarget === target) {
      gridEl.scrollTop = scrollByTarget[target] ?? 0;
    }
    requestAnimationFrame(() => {
      if (gridEl && activeTarget === target) {
        gridEl.scrollTop = scrollByTarget[target] ?? 0;
      }
      restoringScroll = false;
    });
  }

  function onGridScroll() {
    if (!storageReady || restoringScroll || !gridEl) return;
    scrollByTarget[activeTarget] = gridEl.scrollTop;
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      persist();
    }, 120);
  }

  function flushScroll() {
    if (!storageReady || restoringScroll || !gridEl) return;
    scrollByTarget[activeTarget] = gridEl.scrollTop;
    if (scrollTimer) {
      clearTimeout(scrollTimer);
      scrollTimer = null;
    }
    persist();
  }

  function persist() {
    if (!storageReady) return;
    const compact = (list: EnvVar[]) =>
      list.filter((r) => r.var_name.trim() !== '' || r.value !== '');
    const payloadToSave = {
      activeSection,
      buildEnv,
      runtimeEnv,
      lists: {
        'build-production': compact(lists['build-production']),
        'build-preview': compact(lists['build-preview']),
        'runtime-production': compact(lists['runtime-production']),
        'runtime-preview': compact(lists['runtime-preview']),
      },
      lastRunState,
      scrollByTarget: { ...scrollByTarget },
    };
    if (hasExtensionRuntime) {
      browser.storage.local.set({ [STORAGE_KEY]: payloadToSave }).catch(() => {
        feedback = {
          text: 'Could not save staged variables to browser storage (quota exceeded).',
          tone: 'error',
        };
      });
    } else {
      try {
        localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(payloadToSave));
      } catch {
        // Ignore preview storage failures
      }
    }
  }

  async function dismissBanner() {
    feedback = null;
    runLog = [];
    logOpen = false;
    lastRunState = null;
    persist();
    if (hasExtensionRuntime) {
      try {
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) {
          await browser.tabs.sendMessage(tab.id, { type: 'cf-clear-status' });
        }
      } catch {
        // Ignore if tab is unavailable
      }
    }
  }

  // ── Target & Row management ────────────────────────────────────────────────

  function switchSection(section: SectionTab) {
    if (activeSection === section || busy) return;
    if (gridEl && !restoringScroll) {
      scrollByTarget[activeTarget] = gridEl.scrollTop;
    }
    activeSection = section;
    selected = [];
    const nextProdTabFound = section === 'build' ? buildProdTabFound : runtimeProdTabFound;
    const nextPreviewTabFound = section === 'build' ? buildPreviewTabFound : runtimePreviewTabFound;
    const nextRawEnv = section === 'build' ? buildEnv : runtimeEnv;
    const nextEnv = resolveEnv(nextRawEnv, nextProdTabFound, nextPreviewTabFound);
    const nextTarget = targetFor(section, nextEnv);
    persist();
    void restoreScroll(nextTarget);
  }

  function switchEnv(env: EnvKind) {
    if (activeEnv === env || busy) return;
    if (env === 'production' && !envProdTabFound) return;
    if (env === 'preview' && !envPreviewTabFound) return;
    if (gridEl && !restoringScroll) {
      scrollByTarget[activeTarget] = gridEl.scrollTop;
    }
    if (activeSection === 'build') buildEnv = env;
    else runtimeEnv = env;
    selected = [];
    const nextTarget = targetFor(activeSection, env);
    persist();
    void restoreScroll(nextTarget);
  }

  function onTablistKeydown(event: KeyboardEvent, onSelect: (dir: 'prev' | 'next' | 'first' | 'last') => void) {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      onSelect('prev');
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      onSelect('next');
    } else if (event.key === 'Home') {
      event.preventDefault();
      onSelect('first');
    } else if (event.key === 'End') {
      event.preventDefault();
      onSelect('last');
    }
  }

  function setActiveRows(next: EnvVar[]) {
    lists[activeTarget] = next;
  }

  function ensureDraft() {
    const current = lists[activeTarget];
    const last = current[current.length - 1];
    if (!last || last.var_name !== '' || last.value !== '') {
      setActiveRows([...current, blankRow()]);
    }
  }

  function onCellInput(index: number) {
    if (busy) return;
    if (index === rows.length - 1) ensureDraft();
    persist();
  }

  function onRuntimeValueKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      (event.currentTarget as HTMLTextAreaElement).blur();
    }
  }

  function removeRow(index: number) {
    if (busy) return;
    if (rows.length === 1) {
      setActiveRows([blankRow()]);
    } else {
      setActiveRows(rows.filter((_, i) => i !== index));
      ensureDraft();
    }
    selected = selected.filter((i) => i !== index).map((i) => (i > index ? i - 1 : i));
    persist();
  }

  function selectRow(index: number) {
    if (busy) return;
    selected = selected.includes(index)
      ? selected.filter((i) => i !== index)
      : [...selected, index];
  }

  function toggleAll() {
    if (busy) return;
    selected = allSelected ? [] : [...selectableIndices];
  }

  function deleteSelected() {
    if (busy) return;
    const keep = new Set(selected);
    setActiveRows(rows.filter((_, i) => !keep.has(i)));
    ensureDraft();
    selected = [];
    persist();
  }

  function toggleSecret(indices: number[]) {
    if (busy) return;
    const allSecret = indices.every((i) => rows[i]?.is_secret);
    setActiveRows(
      rows.map((row, i) => (indices.includes(i) ? { ...row, is_secret: !allSecret } : row)),
    );
    persist();
  }

  function varWord(count: number): string {
    return count === 1 ? 'variable' : 'variables';
  }

  function commitCopy(
    target: EnvTarget,
    nextEnv: EnvKind,
    nextVars: EnvVar[],
    noticeText: string,
  ) {
    if (gridEl && !restoringScroll) {
      scrollByTarget[activeTarget] = gridEl.scrollTop;
    }
    lists[target] = nextVars.length > 0 ? [...nextVars, blankRow()] : [blankRow()];
    if (activeSection === 'build') buildEnv = nextEnv;
    else runtimeEnv = nextEnv;
    selected = [];
    confirmAction = null;
    runLog = [];
    logOpen = false;
    lastRunState = null;
    feedback = { text: noticeText, tone: 'ok' };
    scrollByTarget[target] = 0;
    persist();
    void restoreScroll(target);
    if (triggerEl) {
      setTimeout(() => triggerEl?.focus(), 0);
      triggerEl = null;
    }
  }

  function requestCopy(kind: CopyKind) {
    if (busy) return;
    const spec = getCopySpec(kind);
    if (spec.diff.total === 0) {
      feedback = {
        text: `No staged ${spec.sourceLabel} variables to copy.`,
        tone: 'neutral',
      };
      return;
    }
    if (spec.diff.identical) {
      feedback = {
        text: `${spec.destLabel} already matches ${spec.sourceLabel} (${spec.diff.total}).`,
        tone: 'neutral',
      };
      return;
    }
    if (spec.destCount === 0) {
      applyCopy(kind, 'replace');
      return;
    }
    openConfirm(kind);
  }

  function applyCopy(kind: CopyKind, mode: 'replace' | 'add-missing') {
    if (busy) return;
    const spec = getCopySpec(kind);
    const sourceCount = spec.diff.total;
    const addedCount = spec.diff.missing;
    const nextVars = copyEnvVars(lists[spec.sourceTarget], lists[spec.destTarget], mode);
    const noticeText =
      mode === 'add-missing'
        ? `Added ${addedCount} new ${spec.sourceLabel} ${varWord(addedCount)} to ${spec.destLabel}.`
        : spec.destCount === 0
          ? `Copied ${sourceCount} ${spec.sourceLabel} ${varWord(sourceCount)} to ${spec.destLabel}.`
          : `Replaced ${spec.destLabel} with ${sourceCount} ${varWord(sourceCount)} from ${spec.sourceLabel}.`;
    commitCopy(spec.destTarget, spec.destEnv, nextVars, noticeText);
  }

  function copySelectedToPreview() {
    if (busy || activeEnv !== 'production' || !envPreviewTabFound || selected.length === 0) return;
    const chosen = toPayload(
      selected.map((i) => rows[i]).filter((r): r is EnvVar => Boolean(r)),
    );
    if (chosen.length === 0) {
      feedback = {
        text: 'Selected rows must have variable names to copy.',
        tone: 'error',
      };
      return;
    }
    const nextVars = copyEnvVars(chosen, lists[envPreviewTarget], 'upsert');
    commitCopy(
      envPreviewTarget,
      'preview',
      nextVars,
      `Copied ${chosen.length} selected ${varWord(chosen.length)} to ${sectionLabel} Previews Base.`,
    );
  }

  function applyParsedEnv(parsed: EnvVar[], replaceIndex?: number) {
    if (replaceIndex !== undefined) {
      const before = rows.slice(0, replaceIndex);
      const after = rows.slice(replaceIndex + 1);
      setActiveRows(mergeEnv([...before, ...after], parsed));
    } else {
      setActiveRows(mergeEnv(rows, parsed));
    }
    ensureDraft();
    selected = [];
    runLog = [];
    logOpen = false;
    lastRunState = null;
    feedback = {
      text: `Staged ${parsed.length} ${parsed.length === 1 ? 'variable' : 'variables'} in ${hasEnvTabs ? targetShortLabel : sectionLabel}.`,
      tone: 'ok',
    };
    persist();
  }

  function handlePaste(event: ClipboardEvent, index: number) {
    if (busy) return;
    const text = event.clipboardData?.getData('text') ?? '';
    const parsed = parsePaste(text);
    if (!parsed) return;
    event.preventDefault();
    applyParsedEnv(parsed, index);
  }

  function handleGridPaste(event: ClipboardEvent) {
    if (busy) return;
    const tag = (event.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    const text = event.clipboardData?.getData('text') ?? '';
    const parsed = parsePaste(text);
    if (!parsed) return;
    event.preventDefault();
    applyParsedEnv(parsed);
  }

  async function pasteFromClipboard() {
    if (busy) return;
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
    if (event.key === 'Escape') {
      if (confirmAction) {
        event.preventDefault();
        cancelConfirm();
        return;
      }
      if (busy && !stopping) {
        event.preventDefault();
        void stopProcess();
        return;
      }
    }

    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (confirmAction === 'copy-prod' || confirmAction === 'copy-build') {
        applyCopy(confirmAction, 'replace');
      } else if (confirmAction) {
        void confirm();
      } else if (canSync) {
        openConfirm('sync');
      }
    }
  }

  // ── Confirm dialog ─────────────────────────────────────────────────────────

  function openConfirm(action: 'sync' | 'clear' | CopyKind) {
    triggerEl = document.activeElement as HTMLElement | null;
    confirmAction = action;
  }

  function cancelConfirm() {
    confirmAction = null;
    setTimeout(() => triggerEl?.focus(), 0);
  }

  function trapFocus(event: KeyboardEvent) {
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

  async function stopProcess() {
    if (!busy || stopping) return;
    stopping = true;
    feedback = { text: 'Stopping…', tone: 'neutral' };

    try {
      if (!hasExtensionRuntime) return;
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return;

      const response: StopResponse = await browser.tabs.sendMessage(tab.id, { type: 'cf-stop' });
      if (!response.stopped && !syncing) {
        remoteRunning = null;
        stopping = false;
        void ping();
      } else if (!syncing) {
        setTimeout(() => void ping(), 200);
      }
    } catch {
      if (!syncing) {
        remoteRunning = null;
        stopping = false;
      }
    }
  }

  async function confirm() {
    if ((confirmAction !== 'sync' && confirmAction !== 'clear') || busy) return;
    const action = confirmAction;
    const target = activeTarget;
    const label = targetFullLabel;
    const isSyncClear = action === 'sync' && payload.length === 0;
    confirmAction = null;
    syncing = true;
    stopping = false;
    runLog = [];
    feedback = { text: `Syncing ${label} variables with Cloudflare…`, tone: 'neutral' };

    try {
      if (!hasExtensionRuntime) throw new Error('Open inside the extension on dash.cloudflare.com.');
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('No active Cloudflare tab found.');

      const request =
        action === 'clear' || isSyncClear
          ? { type: 'cf-clear' as const, target }
          : { type: 'cf-sync' as const, target, vars: payload };

      const response: ActionResponse = await browser.tabs.sendMessage(tab.id, request);

      if (response.log.length > 0) {
        runLog = response.log;
      }

      if (response.stopped) {
        const msg = response.error ?? `Stopped ${label} sync (${response.rows} on page).`;
        applyRunState({ status: 'stopped', target, message: msg, log: response.log });
        targetsStatus = {
          ...targetsStatus,
          [target]: { ...targetsStatus[target], found: response.found, rows: response.rows },
        };
      } else if (!response.ok) {
        const msg = response.error ?? 'Something went wrong. Try again.';
        applyRunState({ status: 'error', target, message: msg, log: response.log });
      } else if (response.warning) {
        applyRunState({ status: 'error', target, message: response.warning, log: response.log });
      } else {
        const n = payload.length;
        const saveReminder =
          activeSection === 'build'
            ? 'review and save in Cloudflare.'
            : 'review changes in Cloudflare.';
        const msg =
          action === 'clear' || isSyncClear
            ? `Cleared ${label} variables. ${saveReminder}`
            : `Synced ${n} ${label} ${n === 1 ? 'variable' : 'variables'}. ${saveReminder}`;
        applyRunState({ status: 'done', target, message: msg, log: response.log });
        targetsStatus = {
          ...targetsStatus,
          [target]: { ...targetsStatus[target], found: response.found, rows: response.rows },
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Operation failed.';
      applyRunState({ status: 'error', target, message: msg, log: runLog });
    } finally {
      syncing = false;
      stopping = false;
      remoteRunning = null;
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
      <h1>Workers env</h1>
    </div>

    <div class="bar-right">
      <div class="status" class:is-connected={connected} aria-live="polite">
        <span class="dot" aria-hidden="true"></span>
        <span class="status-text">{cfStatusText}</span>
      </div>

      <button class="btn secondary sm" type="button" disabled={busy} onclick={pasteFromClipboard}>
        Paste .env
      </button>
    </div>
  </header>

  <nav class="tabs" aria-label="Variable scope">
    <div class="scope-actions">
      {#if hasEnvTabs}
        <!-- svelte-ignore a11y_interactive_supports_focus -->
        <div
          class="env-switch"
          role="tablist"
          aria-label={`${sectionLabel} environment`}
          onkeydown={(e) => {
            if (!envProdTabFound || !envPreviewTabFound) return;
            onTablistKeydown(e, (dir) => {
              const next = dir === 'first' ? 'production' : dir === 'last' ? 'preview' : activeEnv === 'production' ? 'preview' : 'production';
              switchEnv(next);
              document.getElementById(next === 'production' ? 'tab-env-prod' : 'tab-env-preview')?.focus();
            });
          }}
        >
          {#if envProdTabFound}
            <button
              type="button"
              role="tab"
              id="tab-env-prod"
              class="env-pill"
              class:is-active={activeEnv === 'production'}
              aria-selected={activeEnv === 'production'}
              tabindex={activeEnv === 'production' ? 0 : -1}
              onclick={() => switchEnv('production')}
            >
              <span class="tab-dot" aria-hidden="true"></span>
              <span>Production</span>
              <span class="tab-count">{envProdCount}</span>
            </button>
          {/if}
          {#if envPreviewTabFound}
            <button
              type="button"
              role="tab"
              id="tab-env-preview"
              class="env-pill"
              class:is-active={activeEnv === 'preview'}
              aria-selected={activeEnv === 'preview'}
              tabindex={activeEnv === 'preview' ? 0 : -1}
              onclick={() => switchEnv('preview')}
            >
              <span class="tab-dot" aria-hidden="true"></span>
              <span>Previews Base</span>
              <span class="tab-count">{envPreviewCount}</span>
            </button>
          {/if}
        </div>
      {/if}

      {#if activeEnv === 'preview'}
        <button
          id="copy-prod-preview-btn"
          type="button"
          class="copy-env-btn"
          disabled={busy || envProdCount === 0}
          onclick={() => requestCopy('copy-prod')}
          aria-label={`Copy ${sectionLabel} Production variables to Previews Base`}
          title={envProdCount === 0
            ? `Stage ${sectionLabel} Production variables first`
            : prodPreviewDiff.identical
              ? `${sectionLabel} Previews Base already matches Production`
              : `Copy ${envProdCount} staged ${sectionLabel} Production ${varWord(envProdCount)} to Previews Base`}
        >
          <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true">
            <rect x="1.75" y="4.25" width="7" height="8" rx="1.2" stroke="currentColor" stroke-width="1.25" />
            <path d="M5 4.25V2.75A1 1 0 0 1 6 1.75h5.25a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H8.75" stroke="currentColor" stroke-width="1.25" />
          </svg>
          <span>Copy from Prod</span>
        </button>
      {:else if activeSection === 'runtime'}
        <button
          id="copy-build-runtime-btn"
          type="button"
          class="copy-env-btn"
          disabled={busy || buildProdCount === 0}
          onclick={() => requestCopy('copy-build')}
          aria-label="Copy Build Production variables to Runtime Production"
          title={buildProdCount === 0
            ? 'Stage Build Production variables first'
            : buildRuntimeDiff.identical
              ? 'Runtime Production already matches Build Production'
              : `Copy ${buildProdCount} staged Build Production ${varWord(buildProdCount)} to Runtime Production`}
        >
          <svg viewBox="0 0 14 14" width="13" height="13" fill="none" aria-hidden="true">
            <rect x="1.75" y="4.25" width="7" height="8" rx="1.2" stroke="currentColor" stroke-width="1.25" />
            <path d="M5 4.25V2.75A1 1 0 0 1 6 1.75h5.25a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H8.75" stroke="currentColor" stroke-width="1.25" />
          </svg>
          <span>Copy from Build</span>
        </button>
      {/if}
    </div>

    <!-- svelte-ignore a11y_interactive_supports_focus -->
    <div
      class="tab-list"
      role="tablist"
      aria-label="Cloudflare variable sections"
      onkeydown={(e) =>
        onTablistKeydown(e, (dir) => {
          const next = dir === 'first' ? 'build' : dir === 'last' ? 'runtime' : activeSection === 'build' ? 'runtime' : 'build';
          switchSection(next);
          document.getElementById(next === 'build' ? 'tab-build' : 'tab-runtime')?.focus();
        })}
    >
      <button
        type="button"
        role="tab"
        id="tab-build"
        class="tab"
        class:is-active={activeSection === 'build'}
        aria-selected={activeSection === 'build'}
        tabindex={activeSection === 'build' ? 0 : -1}
        aria-controls="panel-vars"
        onclick={() => switchSection('build')}
      >
        {#if buildFound}
          <span class="tab-dot" aria-hidden="true"></span>
        {/if}
        <span>Build</span>
        <span class="tab-count">{buildTotalCount}</span>
      </button>
      <button
        type="button"
        role="tab"
        id="tab-runtime"
        class="tab"
        class:is-active={activeSection === 'runtime'}
        aria-selected={activeSection === 'runtime'}
        tabindex={activeSection === 'runtime' ? 0 : -1}
        aria-controls="panel-vars"
        onclick={() => switchSection('runtime')}
      >
        {#if runtimeFound}
          <span class="tab-dot" aria-hidden="true"></span>
        {/if}
        <span>Runtime</span>
        <span class="tab-count">{runtimeTotalCount}</span>
      </button>
    </div>
  </nav>

  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    id="panel-vars"
    class="grid"
    bind:this={gridEl}
    aria-labelledby={activeSection === 'build' ? 'tab-build' : 'tab-runtime'}
    role="tabpanel"
    tabindex="0"
    onscroll={onGridScroll}
    onpaste={handleGridPaste}
  >
    <table aria-label={`${targetFullLabel} environment variables`}>
      <thead>
        <tr>
          <th scope="col" class="col-check">
            <input
              type="checkbox"
              checked={allSelected}
              indeterminate={selected.length > 0 && !allSelected}
              onchange={toggleAll}
              disabled={busy || selectableIndices.length === 0}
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
        {#each rows as row, index (`${activeTarget}-${index}`)}
          {@const trimmed = row.var_name.trim()}
          {@const invalid = trimmed !== '' && !NAME_RE.test(trimmed)}
          {@const duplicate = trimmed !== '' && (nameCounts.get(trimmed) ?? 0) > 1}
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
                  disabled={busy}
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
                dir="ltr"
                bind:value={row.var_name}
                disabled={busy}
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
                  Duplicate name: each variable name must be unique.
                </span>
              {/if}
            </td>
            <td class="col-value">
              {#if activeSection === 'runtime'}
                <textarea
                  class="cell cell-value cell-textarea"
                  class:masked={row.is_secret}
                  rows="1"
                  bind:value={row.value}
                  disabled={busy}
                  oninput={() => onCellInput(index)}
                  onkeydown={onRuntimeValueKeydown}
                  onpaste={(event) => handlePaste(event, index)}
                  placeholder={isDraft ? 'Value' : 'Empty'}
                  aria-label={`Value, row ${index + 1}`}
                  autocomplete="off"
                  spellcheck="false"
                  maxlength={100000}
                ></textarea>
              {:else}
                <input
                  class="cell cell-value"
                  class:masked={row.is_secret}
                  bind:value={row.value}
                  disabled={busy}
                  oninput={() => onCellInput(index)}
                  onpaste={(event) => handlePaste(event, index)}
                  placeholder={isDraft ? 'Value' : 'Empty'}
                  aria-label={`Value, row ${index + 1}`}
                  autocomplete="off"
                  spellcheck="false"
                  maxlength={100000}
                />
              {/if}
            </td>
            <td class="col-type">
              {#if !isDraft}
                <button
                  type="button"
                  class="type-chip"
                  class:is-secret={row.is_secret}
                  disabled={busy}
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
                  disabled={busy}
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
        <p>
          Paste a <code>.env</code> file or spreadsheet columns anywhere to stage
          {targetFullLabel} variables, or type above.
        </p>
        <p class="empty-sub">
          Public prefixes (<code>VITE_</code>, <code>NEXT_PUBLIC_</code>, <code>PUBLIC_</code>) default to Variable; all others default to Secret.
          {#if connected && cfRowCount > 0}
            Leave empty and click <strong>Sync · Remove all</strong> to clear Cloudflare.
          {/if}
        </p>
        {#if activeEnv === 'preview' && envProdCount > 0}
          <div class="empty-actions">
            <button
              type="button"
              class="btn secondary sm"
              disabled={busy}
              onclick={() => requestCopy('copy-prod')}
            >
              Copy {envProdCount} {varWord(envProdCount)} from {sectionLabel} Production
            </button>
          </div>
        {:else if activeSection === 'runtime' && activeEnv === 'production' && buildProdCount > 0}
          <div class="empty-actions">
            <button
              type="button"
              class="btn secondary sm"
              disabled={busy}
              onclick={() => requestCopy('copy-build')}
            >
              Copy {buildProdCount} {varWord(buildProdCount)} from Build Production
            </button>
          </div>
        {/if}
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
    <div class="banner-wrap">
      <div
        class="banner"
        class:is-ok={feedback.tone === 'ok'}
        class:is-error={feedback.tone === 'error'}
        aria-live="polite"
      >
        <span class="banner-text">{feedback.text}</span>
        <div class="banner-actions">
          {#if runLog.length > 0}
            <button
              type="button"
              class="banner-log-toggle"
              onclick={() => (logOpen = !logOpen)}
              aria-expanded={logOpen}
            >
              {logOpen ? 'Hide log' : `Log (${runLog.length})`}
            </button>
          {/if}
          {#if !busy}
            <button
              type="button"
              class="banner-dismiss"
              onclick={dismissBanner}
              aria-label="Dismiss notice"
            >
              ×
            </button>
          {/if}
        </div>
      </div>
      {#if logOpen && runLog.length > 0}
        <ol class="log-drawer" aria-label="Progress report">
          {#each runLog as entry, idx (idx)}
            <li>{entry}</li>
          {/each}
        </ol>
      {/if}
    </div>
  {/if}

  <footer class="footer">
    {#if busy}
      <div class="footer-left">
        <p class="summary" aria-live="polite" aria-atomic="true">
          {stopping ? 'Stopping process…' : 'Running on Cloudflare…'}
        </p>
      </div>

      <div class="footer-right">
        <button
          id="stop-btn"
          class="btn danger"
          type="button"
          disabled={stopping}
          onclick={stopProcess}
          aria-label="Stop ongoing Cloudflare sync process (Escape)"
          title="Stop ongoing process (Escape)"
        >
          {stopping ? 'Stopping…' : 'Stop'}
        </button>
      </div>
    {:else if selected.length > 0}
      <div class="footer-left">
        <span class="summary"><strong>{selected.length}</strong> selected</span>
        <button class="btn ghost sm" type="button" onclick={() => (selected = [])}>
          Deselect
        </button>
      </div>

      <div class="footer-right">
        {#if activeEnv === 'production' && envPreviewTabFound}
          <button
            class="btn secondary"
            type="button"
            disabled={busy}
            onclick={copySelectedToPreview}
            aria-label={`Copy ${selected.length} selected ${selected.length === 1 ? 'row' : 'rows'} to ${sectionLabel} Previews Base`}
          >
            Copy to Preview
          </button>
        {/if}
        <button
          class="btn secondary"
          type="button"
          disabled={busy}
          onclick={() => toggleSecret(selected)}
        >
          {selected.some((i) => rows[i]?.is_secret) ? 'Set variable' : 'Set secret'}
        </button>
        <button
          class="btn danger-text"
          type="button"
          disabled={busy}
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
          disabled={!connected || busy}
          onclick={() => openConfirm('clear')}
          aria-label={`Clear all ${targetFullLabel} variables from Cloudflare`}
          title={!connected
            ? `Open Cloudflare Workers → Settings (${hasEnvTabs ? targetShortLabel : sectionLabel}) first`
            : `Delete all ${targetFullLabel} variables from Cloudflare`}
        >
          Clear Cloudflare
        </button>
        <button
          id="sync-btn"
          class="btn"
          class:primary={!willClearViaSync}
          class:danger={willClearViaSync}
          type="button"
          disabled={!canSync}
          onclick={() => openConfirm('sync')}
          aria-label={issues.length > 0
            ? firstIssue ?? 'Fix errors before syncing'
            : willClearViaSync
              ? `Remove all ${cfRowCount} ${targetFullLabel} variables from Cloudflare (Ctrl+Enter)`
              : `Sync ${payload.length} ${targetFullLabel} variable${payload.length === 1 ? '' : 's'} to Cloudflare (Ctrl+Enter)`}
          title={!connected
            ? `Open Cloudflare Workers → Settings (${hasEnvTabs ? targetShortLabel : sectionLabel}) first`
            : issues.length > 0
              ? (firstIssue ?? 'Fix errors first')
              : willClearViaSync
                ? `Remove all ${cfRowCount} ${targetFullLabel} variables from Cloudflare (Ctrl+Enter)`
                : payload.length === 0
                  ? 'Add variables or clear existing ones on Cloudflare'
                  : `Sync to Cloudflare (Ctrl+Enter)`}
        >
          {#if payload.length > 0}
            Sync {payload.length}
          {:else if cfRowCount > 0}
            Sync · Remove all
          {:else}
            Sync
          {/if}
        </button>
      </div>
    {/if}
  </footer>

  {#if confirmAction}
    {@const removingAll = confirmAction === 'clear' || (confirmAction === 'sync' && willClearViaSync)}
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
        {#if activeCopySpec}
          <h2 id="confirm-title">
            Copy {activeCopySpec.diff.total} {activeCopySpec.sourceLabel} {varWord(activeCopySpec.diff.total)} to {activeCopySpec.destLabel}?
          </h2>
          <p id="confirm-desc">
            {#if activeCopySpec.diff.missing > 0}
              {activeCopySpec.destLabel} already has {activeCopySpec.destCount} staged {varWord(activeCopySpec.destCount)}. Add the {activeCopySpec.diff.missing} missing {varWord(activeCopySpec.diff.missing)} to {activeCopySpec.existingNote}, or replace the whole list.
            {:else}
              {activeCopySpec.destLabel} already has {activeCopySpec.destCount} staged {varWord(activeCopySpec.destCount)} with matching names, including different values or secret flags.
            {/if}
          </p>
          <div class="dialog-actions">
            <button class="btn secondary" type="button" onclick={cancelConfirm}>Cancel</button>
            {#if activeCopySpec.diff.missing > 0}
              <button
                class="btn secondary"
                type="button"
                onclick={() => applyCopy(activeCopySpec.kind, 'add-missing')}
              >
                Add {activeCopySpec.diff.missing} new
              </button>
            {/if}
            <button
              class="btn primary"
              type="button"
              onclick={() => applyCopy(activeCopySpec.kind, 'replace')}
            >
              Replace all
            </button>
          </div>
        {:else}
          <h2 id="confirm-title">
            {#if confirmAction === 'clear'}
              Clear all {targetFullLabel} variables?
            {:else if willClearViaSync}
              Remove all {cfRowCount} {targetFullLabel} {cfRowCount === 1 ? 'variable' : 'variables'}?
            {:else}
              Sync {payload.length} {targetFullLabel} {payload.length === 1 ? 'variable' : 'variables'}?
            {/if}
          </h2>
          <p id="confirm-desc">
            {#if confirmAction === 'clear'}
              This deletes every {targetFullLabel} variable and secret from Cloudflare while keeping your staged list here.
              {activeSection === 'build' ? 'Remember to click Save in the dashboard afterward.' : 'Review or deploy changes in Cloudflare if prompted.'}
            {:else if willClearViaSync}
              Your staged {targetFullLabel} list is empty. Syncing will delete all {cfRowCount} existing {targetFullLabel} variables and secrets from Cloudflare.
            {:else}
              This replaces existing {targetFullLabel} variables on Cloudflare with your {payload.length} staged {payload.length === 1 ? 'variable' : 'variables'}.
              {activeSection === 'build' ? 'Remember to click Save in the dashboard afterward.' : 'Review or deploy changes in Cloudflare if prompted.'}
            {/if}
          </p>
          <div class="dialog-actions">
            <button class="btn secondary" type="button" onclick={cancelConfirm}>Cancel</button>
            <button
              class="btn {removingAll ? 'danger' : 'primary'}"
              type="button"
              onclick={confirm}
            >
              {#if confirmAction === 'clear'}
                Clear all
              {:else if willClearViaSync}
                Remove all
              {:else}
                Sync to Cloudflare
              {/if}
            </button>
          </div>
        {/if}
      </div>
    </div>
  {/if}
</main>
