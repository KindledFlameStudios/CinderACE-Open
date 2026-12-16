// popup.js
"use strict";

// ACE-01: shared HTML safety helpers. html-safe.js must load before this file
// (see popup.html) and is the single source of truth for escape semantics and
// emitted media-URL allowlisting in generated views.
function escapeHtml(value) {
  return CinderACESafe.escapeHtml(value);
}

function safeMediaUrl(url) {
  return CinderACESafe.safeMediaUrl(url);
}

// DOM Elements
const elements = {
  platformButtons: document.querySelectorAll('.platform-btn'),
  formatRadios: document.querySelectorAll('input[name="format"]'),
  userNameInput: document.getElementById('user-name'),
  aiNameInput: document.getElementById('ai-name'),
  threadNameInput: document.getElementById('thread-name'),
  savePresetCheckbox: document.getElementById('save-preset'),
  themeToggle: document.getElementById('theme-toggle'),
  exportButton: document.getElementById('export-btn'),
  statusMessage: document.getElementById('status-message'),
  includeImagesCheckbox: document.getElementById('include-images'),
  includeImagesLabel: document.getElementById('include-images-label'),
  diaryModeCheckbox: document.getElementById('diary-mode'),
  diaryModeLabel: document.getElementById('diary-mode-label'),
  includeAudioCheckbox: document.getElementById('include-audio'),
  includeAudioLabel: document.getElementById('include-audio-label'),
  exportSelfiesButton: document.getElementById('export-selfies-btn'),
  exportVideosButton: document.getElementById('export-videos-btn'),
  exportVoiceCallsButton: document.getElementById('export-voice-calls-btn'),
  exportThemeSelect: document.getElementById('export-theme'),
  themeSection: document.getElementById('theme-section'),
  // ACE-03: bundled capability-catalog status region (separate from
  // #status-message — catalog health never overwrites a job result).
  platformCatalogLine: document.getElementById('platform-catalog-line'),
  platformCatalogDetails: document.getElementById('platform-catalog-details'),
  platformCatalogNotes: document.getElementById('platform-catalog-notes'),
  // Notion elements (export view)
  notionSection: document.getElementById('notion-section'),
  notionNotConnected: document.getElementById('notion-not-connected'),
  notionPagePicker: document.getElementById('notion-page-picker'),
  notionPageSearch: document.getElementById('notion-page-search'),
  notionPageSelect: document.getElementById('notion-page-select'),
  notionGotoSettings: document.getElementById('notion-goto-settings'),
  // Google Drive elements (export view)
  gdriveSection: document.getElementById('gdrive-section'),
  gdriveNotConnected: document.getElementById('gdrive-not-connected'),
  gdriveFolderPicker: document.getElementById('gdrive-folder-picker'),
  gdriveFolderSearch: document.getElementById('gdrive-folder-search'),
  gdriveFolderSelect: document.getElementById('gdrive-folder-select'),
  gdriveGotoSettings: document.getElementById('gdrive-goto-settings'),
  // Settings view elements
  viewExport: document.getElementById('view-export'),
  viewSettings: document.getElementById('view-settings'),
  settingsToggle: document.getElementById('settings-toggle'),
  settingsBack: document.getElementById('settings-back'),
  settingsNotionStatus: document.getElementById('settings-notion-status'),
  settingsNotionConnect: document.getElementById('settings-notion-connect'),
  settingsNotionDisconnect: document.getElementById('settings-notion-disconnect'),
  settingsNotionConnected: document.getElementById('settings-notion-connected'),
  settingsNotionDisconnected: document.getElementById('settings-notion-disconnected'),
  settingsNotionWorkspace: document.getElementById('settings-notion-workspace'),
  // Google Drive settings elements
  settingsGdriveStatus: document.getElementById('settings-gdrive-status'),
  settingsGdriveConnect: document.getElementById('settings-gdrive-connect'),
  settingsGdriveDisconnect: document.getElementById('settings-gdrive-disconnect'),
  settingsGdriveConnected: document.getElementById('settings-gdrive-connected'),
  settingsGdriveDisconnected: document.getElementById('settings-gdrive-disconnected'),
  settingsGdriveEmail: document.getElementById('settings-gdrive-email'),
  // Dropbox elements (export view)
  dropboxSection: document.getElementById('dropbox-section'),
  dropboxNotConnected: document.getElementById('dropbox-not-connected'),
  dropboxFolderPicker: document.getElementById('dropbox-folder-picker'),
  dropboxFolderSearch: document.getElementById('dropbox-folder-search'),
  dropboxFolderSelect: document.getElementById('dropbox-folder-select'),
  dropboxGotoSettings: document.getElementById('dropbox-goto-settings'),
  // Dropbox settings elements
  settingsDropboxStatus: document.getElementById('settings-dropbox-status'),
  settingsDropboxConnect: document.getElementById('settings-dropbox-connect'),
  settingsDropboxDisconnect: document.getElementById('settings-dropbox-disconnect'),
  settingsDropboxConnected: document.getElementById('settings-dropbox-connected'),
  settingsDropboxDisconnected: document.getElementById('settings-dropbox-disconnected'),
  settingsDropboxEmail: document.getElementById('settings-dropbox-email'),
  sidePanelBtn: document.getElementById('sidepanel-btn'),
  body: document.body
};

// Current State
let currentState = {
  platform: null,
  format: 'markdown',
  destination: 'download',
  user: 'User',
  ai: 'Assistant',
  threadName: '',
  savePreset: false,
  theme: window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  exportTheme: 'default',
  tabUrl: '',
  kindroidV2View: 'unknown',
  kindroidV2ViewSignature: ''
};
let kindroidViewRefreshRevision = 0;

// ACE-02 (RUNTIME-03): re-entry guard — exactly one export may own extraction
// at a time. Set synchronously in handleExport before its first await and
// released in its finally block on every path (success, early return, error).
let exportInFlight = false;

// PDF generation and Unicode font parsing are substantial bundles. Keep them
// out of the popup's initial parse and load them only for callers that need
// PDF generation or the shared PDF media validator. Script promises are
// shared across overlapping exports and cleared on failure so a later attempt
// can retry a transient extension-resource load error.
const extensionScriptLoads = new Map();
let pdfRuntimeLoad = null;

function loadExtensionScript(resource) {
  if (extensionScriptLoads.has(resource)) return extensionScriptLoads.get(resource);

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL(resource);
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Could not load ${resource}`));
    (document.head || document.documentElement).appendChild(script);
  }).catch((error) => {
    extensionScriptLoads.delete(resource);
    throw error;
  });

  extensionScriptLoads.set(resource, promise);
  return promise;
}

function ensurePdfExportRuntime(includeGenerationLibraries) {
  const pdfExportLoaded = typeof CinderACEPdfExport !== 'undefined';
  const generationLibrariesLoaded =
    typeof PDFLib !== 'undefined' && PDFLib &&
    typeof fontkit !== 'undefined' && fontkit;
  if (pdfExportLoaded && (!includeGenerationLibraries || generationLibrariesLoaded)) {
    return Promise.resolve();
  }

  if (includeGenerationLibraries) {
    if (!pdfRuntimeLoad) {
      pdfRuntimeLoad = Promise.all([
        loadExtensionScript('pdf-lib.min.js'),
        loadExtensionScript('fontkit.min.js')
      ]).then(() => loadExtensionScript('pdf-export.js')).catch((error) => {
        pdfRuntimeLoad = null;
        throw error;
      });
    }
    return pdfRuntimeLoad;
  }
  return loadExtensionScript('pdf-export.js');
}

// CSS Theme Variables — locked to Kindled Flame
const themes = {
  light: {
    '--bg-primary': '#141414',
    '--text-primary': '#f0f0f0',
    '--accent-color': '#e8720c',
    '--border-color': '#333'
  },
  dark: {
    '--bg-primary': '#141414',
    '--text-primary': '#f0f0f0',
    '--accent-color': '#e8720c',
    '--border-color': '#333'
  }
};

// Initialize the popup
async function initPopup() {
  try {
    // These independent reads used to run one after another. Start them
    // together so no single extension API call adds to the popup's startup
    // delay. Catalog data is presentation-only, so it must not hold first
    // render or event registration hostage.
    const catalogPromise = loadPlatformCatalog();
    const [stored, { settings: savedSettings, platformPresets }, detectedSource] = await Promise.all([
      new Promise(r => chrome.storage.local.get(['sidePanelMode'], r)),
      loadSettings(),
      detectPlatform().then(() => ({
        platform: currentState.platform,
        tabUrl: currentState.tabUrl
      }))
    ]);

    // Detect side panel mode and apply CSS class
    if (stored.sidePanelMode) {
      document.body.classList.add('sidepanel-mode');
      // Establish port so background.js can track open/close state for toggle
      chrome.runtime.connect({ name: 'sidepanel' });
    }

    // Load saved settings (global + platform presets)
    Object.assign(currentState, savedSettings);
    // The active tab is authoritative over any previously saved platform.
    // Detection ran concurrently with the settings read, so reapply its
    // captured result after those settings settle before selecting a preset.
    currentState.platform = detectedSource.platform;
    currentState.tabUrl = detectedSource.tabUrl;
    currentState._platformPresets = platformPresets;
    
    // Apply per-platform preset if one exists for the detected platform
    applyPlatformPreset(currentState.platform);
    
    // Apply current state to UI
    updateUI();

    // The redesigned Kindroid panes share /v2/chat/ URLs. Fetch the current
    // owned DOM view after first paint so media buttons can follow pane state
    // without delaying the popup's initial render.
    refreshKindroidV2ViewContext().then(() => updateUI()).catch(() => {});
    
    enforceFormatDestinationCompatibility();
    
    // Set up event listeners
    setupEventListeners();
    // The Settings entry point does not depend on an auth connection. Bind it
    // before any connector state reads so Settings works on the first click.
    setupSettingsHandlers();
    
    // Listen for tab changes (enables side panel auto-refresh)
    setupTabChangeListener();
    
    // Apply theme
    applyTheme(currentState.theme);

    // Catalog health affects only its own status region. Resolve it after the
    // first render, and do not re-run updateUI (which would overwrite edits or
    // a newer tab detection made while the popup was open).
    catalogPromise.then((catalogState) => {
      currentState._catalog = catalogState;
      renderCatalogStatus();
    });

    // Connection reads are independent and only update their own provider UI.
    // Start them together after the popup is already usable.
    await Promise.all([
      initNotionState(),
      initGDriveState(),
      initDropboxState()
    ]);
  } catch (error) {
    showStatus(`Initialization error: ${error.message}`, 'error');
  }
}

// ACE-04 (DEST-01 / UX-02): reconcile format+destination compatibility in
// the UI BEFORE any export. The direct PDF download cannot upload to a cloud
// destination and the bulk ZIP cannot go to Notion — those combinations are
// made unavailable here instead of failing (or promising an upload) later.
function enforceFormatDestinationCompatibility() {
  const dest = currentState.destination || 'download';
  const pdfRadio = document.querySelector('input[name="format"][value="pdf"]');
  const bulkRadio = document.querySelector('input[name="format"][value="bulk"]');

  if (pdfRadio) {
    if (dest !== 'download') {
      pdfRadio.disabled = true;
      pdfRadio.closest('label')?.classList.toggle('disabled', true);
    } else {
      pdfRadio.disabled = false;
      pdfRadio.closest('label')?.classList.toggle('disabled', false);
    }
  }
  if (bulkRadio) {
    if (dest === 'notion') {
      bulkRadio.disabled = true;
      bulkRadio.closest('label')?.classList.toggle('disabled', true);
    } else {
      bulkRadio.disabled = false;
      bulkRadio.closest('label')?.classList.toggle('disabled', false);
    }
  }

  const conflict = CinderACEExportCore.getFormatDestinationError(currentState.format, dest);
  if (!conflict) {
    syncExportThemeVisibility();
    return null;
  }

  // Never leave state holding an undeliverable pair: switch to the
  // always-deliverable Markdown and say why, honestly. The state switch must
  // not depend on the radio element existing — stale/programmatic state is
  // exactly what this guards against.
  if (currentState.format === 'pdf' || currentState.format === 'bulk') {
    const mdRadio = document.querySelector('input[name="format"][value="markdown"]');
    if (mdRadio) mdRadio.checked = true;
    currentState.format = 'markdown';
    showStatus(`${conflict} Switched to Markdown.`, 'info');
  }
  syncExportThemeVisibility();
  return conflict;
}

// Load settings from storage
async function loadSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(['settings', 'platformPresets'], (result) => {
      resolve({
        settings: result.settings || {},
        platformPresets: result.platformPresets || {}
      });
    });
  });
}

// Save settings to storage — per-platform when preset enabled, always global for UI prefs
async function saveSettings() {
  const globalSettings = {
    platform: currentState.platform,
    format: currentState.format,
    destination: currentState.destination,
    user: currentState.user,
    ai: currentState.ai,
    theme: currentState.theme,
    exportTheme: currentState.exportTheme,
    savePreset: currentState.savePreset
  };

  // Always save global as fallback
  const toStore = { settings: globalSettings };

  // If preset saving is enabled, also save per-platform slot
  if (currentState.savePreset && currentState.platform) {
    const presets = currentState._platformPresets || {};
    presets[currentState.platform] = {
      user: currentState.user,
      ai: currentState.ai,
      format: currentState.format,
      destination: currentState.destination,
      exportTheme: currentState.exportTheme
    };
    currentState._platformPresets = presets;
    toStore.platformPresets = presets;
  }

  return new Promise((resolve) => {
    chrome.storage.sync.set(toStore, () => resolve());
  });
}

// Apply a platform preset if one exists, otherwise reset to defaults
function applyPlatformPreset(platform) {
  const presets = currentState._platformPresets || {};
  const preset = presets[platform];
  if (preset) {
    if (preset.user) currentState.user = preset.user;
    if (preset.ai) currentState.ai = preset.ai;
    if (preset.format) currentState.format = preset.format;
    if (preset.destination) currentState.destination = preset.destination;
    if (preset.exportTheme) currentState.exportTheme = preset.exportTheme;
  } else {
    // No preset for this platform — reset names to defaults
    currentState.user = 'User';
    currentState.ai = 'Assistant';
  }
  // Always clear thread name on platform switch — it's per-export, not per-platform
  currentState.threadName = '';
  if (elements.threadNameInput) elements.threadNameInput.value = '';
}

// Detect platform from the active tab URL.
// ACE-03 (RUNTIME-05): detection CLEARS before it matches. A stale prior
// platform (saved preset or the previous tab's detection) must never survive
// an unsupported, missing or unreadable active URL — otherwise the popup
// would present an unsupported page as a supported source and allow an
// export against it. Every path (unsupported host, no tab URL, query or URL
// parse failure) ends with platform/tabUrl cleared and the dependent
// selected UI state refreshed by the callers.
async function detectPlatform() {
  let detected = null;
  let detectedUrl = '';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url) {
      const url = new URL(tab.url); // throws on unreadable URLs
      detectedUrl = tab.url;
      const hostname = url.hostname;

      if (hostname.includes('claude')) detected = 'claude';
      else if (hostname.includes('chat.openai') || hostname.includes('chatgpt.com')) detected = 'chatgpt';
      else if (hostname.includes('gemini.google')) detected = 'gemini';
      else if (hostname.includes('grok') || (hostname.includes('x.com') && url.pathname.includes('/grok'))) detected = 'grok';
      else if (hostname.includes('deepseek')) detected = 'deepseek';
      else if (hostname.includes('perplexity')) detected = 'perplexity';
      else if (hostname.includes('qwen')) detected = 'qwen';
      else if (hostname.includes('copilot.microsoft') || hostname.includes('m365.cloud.microsoft')) detected = 'copilot';
      else if (hostname.includes('kindroid.ai')) detected = 'kindroid';
      else if (hostname.includes('nomi.ai')) detected = 'nomi';
      else if (hostname.includes('character.ai')) detected = 'characterai';
      else if (hostname.includes('chat.mistral.ai')) detected = 'mistral';
      else if (hostname.includes('pi.ai')) detected = 'pi';
    }
  } catch (error) {
    // Unreadable URL or query failure: keep the defaults (null/'') — never
    // the previous platform. This is page detection, not a global verdict.
    console.error('Platform detection error:', error);
    detected = null;
    detectedUrl = '';
  }
  currentState.platform = detected;
  currentState.tabUrl = detectedUrl;
}

// ACE-03: load the bundled capability catalog as local extension data
// (fetch of chrome.runtime.getURL — no remote fetch, no remote code).
// Any failure (helper absent, missing/malformed/invalid/stale file) resolves
// to an unhealthy catalog state: the UI must then advertise NO platform as
// fully supported. Export behavior itself does not depend on catalog health.
async function loadPlatformCatalog() {
  const failSafe = { catalog: null, health: { healthy: false, reason: 'missing' } };
  try {
    if (typeof CinderACECatalog === 'undefined') return failSafe;
    const response = await fetch(chrome.runtime.getURL('platform-catalog.json'));
    if (!response || !response.ok) return failSafe;
    const text = await response.text();
    const loaded = CinderACECatalog.parseAndValidate(text, new Date());
    return { catalog: loaded.catalog, health: loaded.health };
  } catch (err) {
    console.warn('Capability catalog failed to load:', err && err.message);
    return failSafe;
  }
}

// ACE-03 (UX-01): one concise, accessible catalog status line plus a
// progressive-disclosure details block for the detected/selected platform.
// Rendered into its OWN region (#platform-catalog-status) — it must never
// touch #status-message: catalog health (lifecycle/access/capability
// evidence) and THIS JOB's result stay independent dimensions, and a catalog
// limitation can never overwrite an export success/error message.
function renderCatalogStatus() {
  const lineEl = elements.platformCatalogLine;
  if (!lineEl) return; // region absent (e.g. older page markup) — silent no-op
  if (typeof CinderACECatalog === 'undefined') {
    // Fail safe: without the seam, no coverage claim can be advertised.
    lineEl.textContent = 'Capability catalog helper unavailable — support claims are hidden.';
    return;
  }
  const catalogState = currentState._catalog ||
    { catalog: null, health: { healthy: false, reason: 'missing' } };

  lineEl.textContent = CinderACECatalog.catalogStatusLine(
    catalogState.catalog, catalogState.health, currentState.platform
  );

  const detailsEl = elements.platformCatalogDetails;
  const notesEl = elements.platformCatalogNotes;
  if (detailsEl && notesEl) {
    const notes = (currentState.platform && catalogState.health.healthy)
      ? CinderACECatalog.formatPlatformNotes(catalogState.catalog, currentState.platform)
      : [];
    notesEl.textContent = notes.join('\n');
    detailsEl.style.display = notes.length ? 'block' : 'none';
  }
}

// Listen for tab changes from background.js (enables side panel auto-refresh)
function setupTabChangeListener() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.command === 'TAB_CHANGED' || message.command === 'KINDROID_V2_VIEW_CHANGED') {
      handleTabChanged();
    }
  });
}

async function refreshKindroidV2ViewContext() {
  const revision = ++kindroidViewRefreshRevision;
  currentState.kindroidV2View = 'unknown';
  currentState.kindroidV2ViewSignature = '';
  if (currentState.platform !== 'kindroid' || !/\/v2\/chat\//i.test(currentState.tabUrl || '')) return null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !Number.isInteger(tab.id) || tab.url !== currentState.tabUrl) return null;
    const context = await chrome.tabs.sendMessage(tab.id, { command: 'GET_KINDROID_V2_CONTEXT' });
    if (revision !== kindroidViewRefreshRevision || currentState.platform !== 'kindroid' || tab.url !== currentState.tabUrl ||
        context?.isV2 !== true) return null;
    currentState.kindroidV2View = context.view || 'unknown';
    currentState.kindroidV2ViewSignature = context.stateSignature || '';
    return context;
  } catch (error) {
    return null;
  }
}

async function assertKindroidGalleryStillBound(snapshot, expectedSignature, expectedView) {
  await assertSourceStillBound(snapshot);
  const context = await chrome.tabs.sendMessage(snapshot.tab.id, { command: 'GET_KINDROID_V2_CONTEXT' });
  if (context?.isV2 !== true || context.view !== expectedView ||
      !expectedSignature || context.stateSignature !== expectedSignature) throw sourceDriftError();
}

// ACE-03 (RUNTIME-05): tab-change re-detection. With the clearing semantics
// in detectPlatform, "cleared to null" IS a platform change (previous
// supported → now unsupported), so the dependent selected UI state is
// refreshed and a stale preset can never survive an unsupported page.
function handleTabChanged() {
  const previousPlatform = currentState.platform;
  // Re-detect platform from the new active tab
  detectPlatform().then(async () => {
    const platformChanged = currentState.platform !== previousPlatform;
    if (platformChanged) {
      // Platform changed (including supported → unsupported) — apply preset
      // and full UI refresh
      applyPlatformPreset(currentState.platform);
    }
    await refreshKindroidV2ViewContext();
    // Refresh even when URL stays the same: Kindroid's Images/Videos panes are
    // rendered as same-route DOM state changes.
    updateUI();
    if (platformChanged) enforceFormatDestinationCompatibility();
  });
}

// Update UI based on current state
function updateUI() {
  // Platform selection
  elements.platformButtons.forEach(btn => {
    btn.classList.toggle('active', btn.dataset.platform === currentState.platform);
  });

  // Format selection
  elements.formatRadios.forEach(radio => {
    if (radio.value === currentState.format) radio.checked = true;
  });

  // Name inputs
  elements.userNameInput.value = currentState.user;
  elements.aiNameInput.value = currentState.ai;

  // Preset checkbox
  elements.savePresetCheckbox.checked = currentState.savePreset;

  // Image checkbox visibility
  const imageCapablePlatforms = ['grok', 'chatgpt', 'gemini', 'qwen', 'copilot', 'kindroid', 'nomi', 'mistral'];
  elements.includeImagesLabel.style.display =
    imageCapablePlatforms.includes(currentState.platform) ? 'flex' : 'none';

  // No active web adapter currently exposes diary-mode capture. Retain the
  // legacy Replika diary/memory formatters and PDF paths without advertising
  // web capture or claiming a live import flow.
  elements.diaryModeLabel.style.display = 'none';

  // Audio download checkbox — Kindroid only
  elements.includeAudioLabel.style.display =
    currentState.platform === 'kindroid' ? 'flex' : 'none';

  // Selfies/Photos export button — Kindroid selfies page or Nomi photo-album page
  if (elements.exportSelfiesButton) {
    const isKindroidV2Images = currentState.platform === 'kindroid' &&
      /\/v2\/chat\//i.test(currentState.tabUrl) && currentState.kindroidV2View === 'images';
    const isOnSelfiesPage = (currentState.platform === 'kindroid' && currentState.tabUrl.includes('/selfies')) ||
      isKindroidV2Images ||
      (currentState.platform === 'nomi' &&
      currentState.tabUrl.includes('/photo-album'));
    elements.exportSelfiesButton.style.display = isOnSelfiesPage ? 'block' : 'none';
    // Update button text based on platform
    if (isOnSelfiesPage) {
      elements.exportSelfiesButton.textContent = currentState.platform === 'nomi'
        ? '📸 Export Photo Album' : isKindroidV2Images ? '📸 Export Images' : '📸 Export Selfies';
    }
  }

  // Nomi's observed album page exposes photos, but no video source or handler.
  // Kindroid V2 has a same-URL Videos gallery and a current-video detail pane.
  if (elements.exportVideosButton) {
    const isKindroidV2Videos = currentState.platform === 'kindroid' &&
      /\/v2\/chat\//i.test(currentState.tabUrl || '') &&
      ['videos', 'video-detail'].includes(currentState.kindroidV2View);
    const isOnMediaPage = currentState.platform === 'kindroid' && !/\/v2\/chat\//i.test(currentState.tabUrl) &&
      currentState.tabUrl.includes('/selfies');
    elements.exportVideosButton.style.display = (isOnMediaPage || isKindroidV2Videos) ? 'block' : 'none';
    if (isKindroidV2Videos) {
      elements.exportVideosButton.textContent = currentState.kindroidV2View === 'video-detail'
        ? 'Export Current Video' : 'Export Videos';
    }
  }

  // Voice calls export button — Kindroid chat page only
  if (elements.exportVoiceCallsButton) {
    const isKindroidV2 = currentState.platform === 'kindroid' &&
      /\/v2\/chat\//i.test(currentState.tabUrl || '');
    const isKindroidV2Transcript = isKindroidV2 && currentState.kindroidV2View === 'transcript';
    const isKindroidV2Chat = isKindroidV2 && currentState.kindroidV2View === 'chat';
    const isOnKindroidChat = currentState.platform === 'kindroid' &&
      !currentState.tabUrl.includes('/selfies') &&
      (!isKindroidV2 || isKindroidV2Chat || isKindroidV2Transcript);
    elements.exportVoiceCallsButton.style.display = isOnKindroidChat ? 'block' : 'none';
    elements.exportVoiceCallsButton.textContent = isKindroidV2Transcript
      ? 'Export This Transcript' : 'Export Voice Calls';
  }

  // Shared export theme selector — HTML, PDF, and bulk all use the frozen
  // snapshot theme selected at export start.
  syncExportThemeVisibility();
  if (elements.exportThemeSelect) {
    elements.exportThemeSelect.value = currentState.exportTheme || 'default';
  }

  // Destination sections — show based on selected destination
  const dest = currentState.destination || 'download';

  if (elements.notionSection) {
    elements.notionSection.style.display = dest === 'notion' ? 'block' : 'none';
    if (dest === 'notion') {
      NotionAuth.getConnection().then(conn => updateNotionUI(conn));
    }
  }

  if (elements.gdriveSection) {
    elements.gdriveSection.style.display = dest === 'gdrive' ? 'block' : 'none';
    if (dest === 'gdrive') {
      GDriveAuth.getConnection().then(conn => updateGDriveUI(conn));
    }
  }

  if (elements.dropboxSection) {
    elements.dropboxSection.style.display = dest === 'dropbox' ? 'block' : 'none';
    if (dest === 'dropbox') {
      DropboxAuth.getConnection().then(conn => updateDropboxUI(conn));
    }
  }

  // Update export button text based on destination
  if (elements.exportButton) {
    if (dest === 'notion') {
      elements.exportButton.textContent = '📓 Send to Notion';
    } else if (dest === 'gdrive') {
      elements.exportButton.textContent = '📁 Save to Drive';
    } else if (dest === 'dropbox') {
      elements.exportButton.textContent = '📦 Save to Dropbox';
    } else {
      elements.exportButton.textContent = 'Export Conversation';
    }
  }

  // Set destination radio
  const destRadio = document.querySelector(`input[name="destination"][value="${dest}"]`);
  if (destRadio) destRadio.checked = true;

  // Theme toggle
  elements.themeToggle.textContent = currentState.theme === 'light' ? '🌙' : '☀️';

  // ACE-03: refresh the catalog status region (its own element; it never
  // overwrites the export status message).
  renderCatalogStatus();
}

// Format and destination compatibility reconciliation can change the format without
// dispatching a format-radio event. Always derive selector visibility from the
// current state so a Markdown reset cannot leave stale theme controls visible.
function syncExportThemeVisibility() {
  if (elements.themeSection) {
    elements.themeSection.style.display =
      ['html', 'pdf', 'bulk'].includes(currentState.format) ? 'block' : 'none';
  }
}

// Setup event listeners
function setupEventListeners() {
  // Platform selection
  elements.platformButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      currentState.platform = btn.dataset.platform;
      // Apply per-platform preset (names, format, destination, theme)
      applyPlatformPreset(currentState.platform);
      // Refresh entire UI to reflect preset values
      updateUI();
      enforceFormatDestinationCompatibility();
      if (currentState.savePreset) saveSettings();
    });
  });

  // Format selection
  elements.formatRadios.forEach(radio => {
    radio.addEventListener('change', () => {
      currentState.format = radio.value;
      // ACE-04 (DEST-01): a format picked while a cloud destination is
      // already selected must not create an undeliverable pair (this also
      // covers programmatic/stale state that bypassed the radio's disabled
      // attribute).
      enforceFormatDestinationCompatibility();
      syncExportThemeVisibility();
      if (currentState.savePreset) saveSettings();
    });
  });

  // Destination selection
  document.querySelectorAll('input[name="destination"]').forEach(radio => {
    radio.addEventListener('change', () => {
      currentState.destination = radio.value;

      // Show/hide destination-specific sections
      if (elements.notionSection) {
        elements.notionSection.style.display = radio.value === 'notion' ? 'block' : 'none';
        if (radio.value === 'notion') {
          NotionAuth.getConnection().then(conn => updateNotionUI(conn));
        }
      }
      if (elements.gdriveSection) {
        elements.gdriveSection.style.display = radio.value === 'gdrive' ? 'block' : 'none';
        if (radio.value === 'gdrive') {
          GDriveAuth.getConnection().then(conn => updateGDriveUI(conn));
        }
      }
      if (elements.dropboxSection) {
        elements.dropboxSection.style.display = radio.value === 'dropbox' ? 'block' : 'none';
        if (radio.value === 'dropbox') {
          DropboxAuth.getConnection().then(conn => updateDropboxUI(conn));
        }
      }

      // Update button text
      if (elements.exportButton) {
        if (radio.value === 'notion') {
          elements.exportButton.textContent = '📓 Send to Notion';
        } else if (radio.value === 'gdrive') {
          elements.exportButton.textContent = '📁 Save to Drive';
        } else if (radio.value === 'dropbox') {
          elements.exportButton.textContent = '📦 Save to Dropbox';
        } else {
          elements.exportButton.textContent = 'Export Conversation';
        }
      }

      // Notion creates native blocks, not files, and the PDF download
      // cannot upload to any cloud destination — ACE-04 (DEST-01): make
      // unsupported combinations unavailable now, before any export, instead
      // of failing (or promising an upload) afterwards.
      enforceFormatDestinationCompatibility();

      if (currentState.savePreset) saveSettings();
    });
  });

  // Export theme selection
  if (elements.exportThemeSelect) {
    elements.exportThemeSelect.addEventListener('change', () => {
      currentState.exportTheme = elements.exportThemeSelect.value;
      if (currentState.savePreset) saveSettings();
    });
  }

  // Name inputs
  elements.userNameInput.addEventListener('input', debounce(() => {
    currentState.user = elements.userNameInput.value.trim() || 'User';
    if (currentState.savePreset) saveSettings();
  }, 300));

  elements.aiNameInput.addEventListener('input', debounce(() => {
    currentState.ai = elements.aiNameInput.value.trim() || 'Assistant';
    if (currentState.savePreset) saveSettings();
  }, 300));

  // Thread name input (not saved in presets — unique per export)
  elements.threadNameInput.addEventListener('input', debounce(() => {
    currentState.threadName = elements.threadNameInput.value.trim();
  }, 300));

  // Preset checkbox
  elements.savePresetCheckbox.addEventListener('change', () => {
    currentState.savePreset = elements.savePresetCheckbox.checked;
    if (currentState.savePreset) saveSettings();
  });

  // Theme toggle
  elements.themeToggle.addEventListener('click', () => {
    currentState.theme = currentState.theme === 'light' ? 'dark' : 'light';
    applyTheme(currentState.theme);
    elements.themeToggle.textContent = currentState.theme === 'light' ? '🌙' : '☀️';
    if (currentState.savePreset) saveSettings();
  });

  // Export button
  elements.exportButton.addEventListener('click', handleExport);
  
  // Selfies export button
  if (elements.exportSelfiesButton) {
    elements.exportSelfiesButton.addEventListener('click', handleSelfiesExport);
  }

  // Videos export button
  if (elements.exportVideosButton) {
    elements.exportVideosButton.addEventListener('click', handleVideosExport);
  }
  if (elements.exportVoiceCallsButton) {
    elements.exportVoiceCallsButton.addEventListener('click', handleVoiceCallsExport);
  }
}

// === Notion Integration ===

/**
 * Initialize Notion UI state on popup load
 */
async function initNotionState() {
  if (typeof NotionAuth === 'undefined') return;

  // Check for OAuth error from background (popup was closed during auth)
  const stored = await new Promise(r => chrome.storage.local.get(['notion_oauth_error'], r));
  if (stored.notion_oauth_error) {
    showStatus(`Notion: ${stored.notion_oauth_error}`, 'error');
    chrome.storage.local.remove('notion_oauth_error');
  }

  // Check connection (background may have stored it while popup was closed)
  const conn = await NotionAuth.getConnection();
  updateNotionUI(conn);
}

/**
 * Update Notion UI in both settings view and export view
 */
function updateNotionUI(connection) {
  const isConnected = connection && connection.accessToken;

  // Settings view
  if (elements.settingsNotionConnected) {
    elements.settingsNotionConnected.style.display = isConnected ? 'block' : 'none';
    elements.settingsNotionDisconnected.style.display = isConnected ? 'none' : 'block';
    if (isConnected) {
      elements.settingsNotionWorkspace.textContent = connection.workspaceName || 'Connected';
      elements.settingsNotionStatus.textContent = '✓ Connected';
      elements.settingsNotionStatus.style.background = '#1a3a1a';
      elements.settingsNotionStatus.style.color = '#4ade80';
    } else {
      elements.settingsNotionStatus.textContent = 'Not connected';
      elements.settingsNotionStatus.style.background = '#333';
      elements.settingsNotionStatus.style.color = '#888';
    }
  }

  // Export view — show page picker or "go to settings"
  if (elements.notionNotConnected) {
    elements.notionNotConnected.style.display = isConnected ? 'none' : 'block';
  }
  if (elements.notionPagePicker) {
    elements.notionPagePicker.style.display = isConnected ? 'block' : 'none';
    if (isConnected && currentState.destination === 'notion') loadNotionPages();
  }
}

/**
 * Load pages from Notion workspace into the dropdown
 */
async function loadNotionPages(query) {
  const conn = await NotionAuth.getConnection();
  if (!conn) {
    return;
  }

  const select = elements.notionPageSelect;
  if (!select) {
    return;
  }
  select.innerHTML = '<option value="">Loading pages...</option>';

  try {
    const pages = await NotionExport.searchPages(conn.accessToken, query || '');
    select.innerHTML = '<option value="">Select a page...</option>';

    if (pages.length === 0) {
      select.innerHTML = '<option value="">No pages found</option>';
      return;
    }

    for (const page of pages) {
      const opt = document.createElement('option');
      opt.value = page.id;
      opt.textContent = `${page.icon} ${page.title}`;
      select.appendChild(opt);
    }

    // Auto-select: last used page, or single result, or first result
    const lastPage = await NotionAuth.getLastPage();
    if (lastPage && [...select.options].some(o => o.value === lastPage.id)) {
      select.value = lastPage.id;
    } else if (pages.length === 1) {
      select.value = pages[0].id;
    }
  } catch (err) {
    select.innerHTML = '<option value="">Error loading pages</option>';
    console.error('Notion page load error:', err);
  }
}

/**
 * Initialize Google Drive UI state on popup load
 */
async function initGDriveState() {
  if (typeof GDriveAuth === 'undefined') return;

  // Check for OAuth error from background (popup was closed during auth)
  const stored = await new Promise(r => chrome.storage.local.get(['gdrive_oauth_error'], r));
  if (stored.gdrive_oauth_error) {
    showStatus(`Drive: ${stored.gdrive_oauth_error}`, 'error');
    chrome.storage.local.remove('gdrive_oauth_error');
  }

  const conn = await GDriveAuth.getConnection();
  updateGDriveUI(conn);
}

/**
 * Update Google Drive UI in both settings view and export view
 */
function updateGDriveUI(connection) {
  const isConnected = connection && connection.accessToken;

  // Settings view
  if (elements.settingsGdriveConnected) {
    elements.settingsGdriveConnected.style.display = isConnected ? 'block' : 'none';
    elements.settingsGdriveDisconnected.style.display = isConnected ? 'none' : 'block';
    if (isConnected) {
      elements.settingsGdriveEmail.textContent = connection.email || 'Connected';
    }
    elements.settingsGdriveStatus.textContent = isConnected ? '✓ Connected' : 'Not connected';
    elements.settingsGdriveStatus.style.background = isConnected ? '#1a3a1a' : '#1a1a2e';
    elements.settingsGdriveStatus.style.color = isConnected ? '#4ade80' : 'var(--text-secondary)';
  }

  // Export view — show folder picker or "go to settings"
  if (elements.gdriveNotConnected) {
    elements.gdriveNotConnected.style.display = isConnected ? 'none' : 'block';
  }
  if (elements.gdriveFolderPicker) {
    elements.gdriveFolderPicker.style.display = isConnected ? 'block' : 'none';
    if (isConnected && currentState.destination === 'gdrive') loadGDriveFolders();
  }
}

/**
 * Load folders from Google Drive into the dropdown
 */
async function loadGDriveFolders(query) {
  let token;
  try {
    token = await GDriveAuth.getFreshToken();
  } catch (e) {
    const conn = await GDriveAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) return;

  const select = elements.gdriveFolderSelect;
  if (!select) return;
  select.innerHTML = '<option value="">Loading folders...</option>';

  try {
    const folders = await GDriveExport.searchFolders(token, query || '');
    select.innerHTML = '<option value="">📂 Root (My Drive)</option>';

    for (const folder of folders) {
      const opt = document.createElement('option');
      opt.value = folder.id;
      opt.textContent = `📁 ${folder.name}`;
      select.appendChild(opt);
    }

    // Auto-select: last used folder or single result
    const lastFolder = await GDriveAuth.getLastFolder();
    if (lastFolder && [...select.options].some(o => o.value === lastFolder.id)) {
      select.value = lastFolder.id;
    } else if (folders.length === 1) {
      select.value = folders[0].id;
    }
  } catch (err) {
    select.innerHTML = '<option value="">Error loading folders</option>';
    console.error('[GDrive] Folder load error:', err);
  }
}

// ========== DROPBOX FUNCTIONS ==========

/**
 * Initialize Dropbox connection state on popup load
 */
async function initDropboxState() {
  if (typeof DropboxAuth === 'undefined') return;

  const stored = await new Promise(r => chrome.storage.local.get(['dropbox_oauth_error'], r));
  if (stored.dropbox_oauth_error) {
    showStatus(`Dropbox: ${stored.dropbox_oauth_error}`, 'error');
    chrome.storage.local.remove('dropbox_oauth_error');
  }

  const conn = await DropboxAuth.getConnection();
  updateDropboxUI(conn);
}

/**
 * Update Dropbox UI in both settings view and export view
 */
function updateDropboxUI(connection) {
  const isConnected = connection && connection.accessToken;

  // Settings view
  if (elements.settingsDropboxConnected) {
    elements.settingsDropboxConnected.style.display = isConnected ? 'block' : 'none';
    elements.settingsDropboxDisconnected.style.display = isConnected ? 'none' : 'block';
    if (isConnected) {
      elements.settingsDropboxEmail.textContent = connection.email || 'Connected';
    }
    elements.settingsDropboxStatus.textContent = isConnected ? '✓ Connected' : 'Not connected';
    elements.settingsDropboxStatus.style.background = isConnected ? '#1a3a1a' : '#1a1a2e';
    elements.settingsDropboxStatus.style.color = isConnected ? '#4ade80' : 'var(--text-secondary)';
  }

  // Export view — show folder picker or "go to settings"
  if (elements.dropboxNotConnected) {
    elements.dropboxNotConnected.style.display = isConnected ? 'none' : 'block';
  }
  if (elements.dropboxFolderPicker) {
    elements.dropboxFolderPicker.style.display = isConnected ? 'block' : 'none';
    if (isConnected && currentState.destination === 'dropbox') loadDropboxFolders();
  }
}

/**
 * Load folders from Dropbox into the dropdown
 */
async function loadDropboxFolders(query) {
  let token;
  try {
    token = await DropboxAuth.getFreshToken();
  } catch (e) {
    const conn = await DropboxAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) return;

  const select = elements.dropboxFolderSelect;
  if (!select) return;
  select.innerHTML = '<option value="">Loading folders...</option>';

  try {
    const folders = await DropboxExport.searchFolders(token, query || '');
    select.innerHTML = '<option value="">📂 Root (Dropbox)</option>';

    for (const folder of folders) {
      const opt = document.createElement('option');
      opt.value = folder.path;
      opt.textContent = `📁 ${folder.name}`;
      select.appendChild(opt);
    }

    // Auto-select last used folder
    const lastFolder = await DropboxAuth.getLastFolder();
    if (lastFolder && [...select.options].some(o => o.value === lastFolder.path)) {
      select.value = lastFolder.path;
    } else if (folders.length === 1) {
      select.value = folders[0].path;
    }
  } catch (err) {
    select.innerHTML = '<option value="">Error loading folders</option>';
    console.error('[Dropbox] Folder load error:', err);
  }
}

/**
 * Set up Settings view and Notion handlers
 */
function setupSettingsHandlers() {
  // Tab switching: gear button → toggle settings/export view
  if (elements.settingsToggle) {
    elements.settingsToggle.addEventListener('click', () => {
      const isSettingsVisible = elements.viewSettings.style.display !== 'none';
      if (isSettingsVisible) {
        elements.viewSettings.style.display = 'none';
        elements.viewExport.style.display = 'block';
      } else {
        elements.viewExport.style.display = 'none';
        elements.viewSettings.style.display = 'block';
      }
    });
  }

  // Tab switching: back button → export view
  if (elements.settingsBack) {
    elements.settingsBack.addEventListener('click', () => {
      elements.viewSettings.style.display = 'none';
      elements.viewExport.style.display = 'block';
    });
  }

  // "Go to settings" link in Notion export section
  if (elements.notionGotoSettings) {
    elements.notionGotoSettings.addEventListener('click', (e) => {
      e.preventDefault();
      elements.viewExport.style.display = 'none';
      elements.viewSettings.style.display = 'block';
    });
  }

  // Notion Connect button (in settings)
  if (elements.settingsNotionConnect) {
    elements.settingsNotionConnect.addEventListener('click', async () => {
      elements.settingsNotionConnect.textContent = '⏳ Connecting...';
      elements.settingsNotionConnect.disabled = true;

      try {
        const conn = await NotionAuth.connect();
        if (conn) {
          // Popup stayed open — update UI directly
          updateNotionUI(conn);
          showStatus(`Connected to ${conn.workspaceName}!`, 'success');
        }
        // If null, popup was closing during auth — background handles storage.
        // Next popup open will pick up the connection from initNotionState.
      } catch (err) {
        showStatus(`Notion: ${err.message}`, 'error');
      } finally {
        elements.settingsNotionConnect.textContent = 'Connect Workspace';
        elements.settingsNotionConnect.disabled = false;
      }
    });
  }

  // Notion Disconnect button (in settings)
  if (elements.settingsNotionDisconnect) {
    elements.settingsNotionDisconnect.addEventListener('click', async () => {
      await NotionAuth.disconnect();
      updateNotionUI(null);
      showStatus('Notion disconnected', 'info');
    });
  }

  // Page search (debounced) — still in export view
  if (elements.notionPageSearch) {
    let searchTimeout;
    elements.notionPageSearch.addEventListener('input', (e) => {
      clearTimeout(searchTimeout);
      searchTimeout = setTimeout(() => loadNotionPages(e.target.value), 400);
    });
  }

  // === Google Drive Handlers ===

  // GDrive Connect button (in settings)
  if (elements.settingsGdriveConnect) {
    elements.settingsGdriveConnect.addEventListener('click', async () => {
      elements.settingsGdriveConnect.textContent = 'Connecting...';
      elements.settingsGdriveConnect.disabled = true;
      try {
        const conn = await GDriveAuth.connect();
        updateGDriveUI(conn);
        showStatus('✓ Google Drive connected!', 'success');
      } catch (err) {
        showStatus(`Drive: ${err.message}`, 'error');
      } finally {
        elements.settingsGdriveConnect.textContent = 'Connect Google Drive';
        elements.settingsGdriveConnect.disabled = false;
      }
    });
  }

  // GDrive Disconnect button (in settings)
  if (elements.settingsGdriveDisconnect) {
    elements.settingsGdriveDisconnect.addEventListener('click', async () => {
      await GDriveAuth.disconnect();
      updateGDriveUI(null);
      showStatus('Google Drive disconnected', 'info');
    });
  }

  // GDrive "Go to settings" link (in export view)
  if (elements.gdriveGotoSettings) {
    elements.gdriveGotoSettings.addEventListener('click', (e) => {
      e.preventDefault();
      elements.viewExport.style.display = 'none';
      elements.viewSettings.style.display = 'block';
    });
  }

  // GDrive folder search (debounced)
  if (elements.gdriveFolderSearch) {
    let gdriveSearchTimeout;
    elements.gdriveFolderSearch.addEventListener('input', (e) => {
      clearTimeout(gdriveSearchTimeout);
      gdriveSearchTimeout = setTimeout(() => loadGDriveFolders(e.target.value), 400);
    });
  }

  // === Dropbox Handlers ===

  // Dropbox Connect button (in settings)
  if (elements.settingsDropboxConnect) {
    elements.settingsDropboxConnect.addEventListener('click', async () => {
      elements.settingsDropboxConnect.textContent = 'Connecting...';
      elements.settingsDropboxConnect.disabled = true;
      try {
        const conn = await DropboxAuth.connect();
        updateDropboxUI(conn);
        showStatus('✓ Dropbox connected!', 'success');
      } catch (err) {
        showStatus(`Dropbox: ${err.message}`, 'error');
      } finally {
        elements.settingsDropboxConnect.textContent = 'Connect Dropbox';
        elements.settingsDropboxConnect.disabled = false;
      }
    });
  }

  // Dropbox Disconnect button (in settings)
  if (elements.settingsDropboxDisconnect) {
    elements.settingsDropboxDisconnect.addEventListener('click', async () => {
      await DropboxAuth.disconnect();
      updateDropboxUI(null);
      showStatus('Dropbox disconnected', 'info');
    });
  }

  // Dropbox "Go to settings" link (in export view)
  if (elements.dropboxGotoSettings) {
    elements.dropboxGotoSettings.addEventListener('click', (e) => {
      e.preventDefault();
      elements.viewExport.style.display = 'none';
      elements.viewSettings.style.display = 'block';
    });
  }

  // Dropbox folder search (debounced)
  if (elements.dropboxFolderSearch) {
    let dropboxSearchTimeout;
    elements.dropboxFolderSearch.addEventListener('input', (e) => {
      clearTimeout(dropboxSearchTimeout);
      dropboxSearchTimeout = setTimeout(() => loadDropboxFolders(e.target.value), 400);
    });
  }

  // Side Panel button — simple toggle, applies on next open
  if (elements.sidePanelBtn) {
    // Show active state if currently in side panel mode
    chrome.storage.local.get(['sidePanelMode'], (result) => {
      const enabled = result.sidePanelMode || false;
      elements.sidePanelBtn.style.borderColor = enabled ? 'var(--accent-color, #f97316)' : 'var(--border-color)';
      elements.sidePanelBtn.style.color = enabled ? 'var(--accent-color, #f97316)' : 'var(--text-secondary)';
      elements.sidePanelBtn.title = enabled ? 'Side panel mode ON — click to switch to popup' : 'Click to enable side panel mode';
    });

    elements.sidePanelBtn.addEventListener('click', () => {
      chrome.storage.local.get(['sidePanelMode'], (result) => {
        const newMode = !(result.sidePanelMode || false);
        chrome.runtime.sendMessage({ command: 'SET_SIDE_PANEL_MODE', enabled: newMode }, (resp) => {
          if (resp?.success && newMode) {
            // Side panel opening — close this popup
            window.close();
            return;
          } else if (resp?.success) {
            // Update button visual
            elements.sidePanelBtn.style.borderColor = 'var(--border-color)';
            elements.sidePanelBtn.style.color = 'var(--text-secondary)';
            elements.sidePanelBtn.title = 'Click to enable side panel mode';
            showStatus('📌 Popup mode restored', 'success');
          }
        });
      });
    });
  }
}

/**
 * Handle Notion export — called from handleExport when format is 'notion'
 */
async function handleNotionExport(conversation, snapshot, partialWarnings) {
  const conn = await NotionAuth.getConnection();
  if (!conn) {
    showStatus('Please connect your Notion workspace first', 'error');
    return;
  }

  // ACE-02: destination page is read from the frozen snapshot, not the live
  // select — a mid-flight change cannot redirect the delivery.
  const parentId = snapshot.cloud.notionPageId;
  if (!parentId) {
    showStatus('Please select a destination page', 'error');
    return;
  }

  // ACE-02 (RUNTIME-04): verify the source binding before the cloud write.
  if (!(await sourceStillBound(snapshot))) {
    showStatus('Export stopped: the source page changed during export. Nothing was delivered.', 'error');
    return;
  }

  showStatus('Sending to Notion...');

  try {
    const page = await NotionExport.createPage(
      {
        title: resolveConversationTitle(conversation, { threadName: snapshot.threadName, platform: snapshot.platform, ai: snapshot.names.ai }, 'CinderACE Export'),
        platform: snapshot.platform,
        model: conversation.metadata?.model || '',
        exportDate: new Date().toISOString().split('T')[0],
        url: conversation.metadata?.url || '',
        customNames: {
          user: snapshot.names.user || 'User',
          ai: snapshot.names.ai || 'Assistant'
        },
        messages: conversation.messages.map(msg => ({
          role: msg.role,
          content: msg.content,
          thinking: msg.thinking || msg.thinkingContent || '',
          research: msg.research || msg.webSearch || '',
          model: msg.model || '',
          timestamp: msg.timestamp || ''
        }))
      },
      parentId,
      conn.accessToken,
      (progress) => {
        if (progress.stage === 'creating') {
          showStatus(`Creating page (${progress.totalBlocks} blocks)...`);
        } else if (progress.stage === 'appending') {
          showStatus(`Sending blocks: ${progress.sent}/${progress.totalBlocks}`);
        } else if (progress.stage === 'complete') {
          showStatus('✓ Sent to Notion!', 'success');
        }
      }
    );

    // Remember this page for next time — label frozen at export start
    if (snapshot.cloud.notionPageLabel) {
      await NotionAuth.setLastPage(parentId, snapshot.cloud.notionPageLabel);
    }

    showStatus(`✓ Sent to Notion! Opening page...${partialNoticeSuffix(partialWarnings)}`, 'success');

    // Open the created page in a new tab
    if (page.url) {
      chrome.tabs.create({ url: page.url });
    }
  } catch (err) {
    showStatus(`Notion export failed: ${err.message}`, 'error');
    console.error('Notion export error:', err);
  }
}

/**
 * Handle Google Drive export — called when destination is 'gdrive'
 */
async function handleGDriveExport(conversation, snapshot, partialWarnings) {
  let token;
  try {
    token = await GDriveAuth.getFreshToken();
  } catch (e) {
    const conn = await GDriveAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) {
    showStatus('Please connect Google Drive first', 'error');
    return;
  }

  // ACE-02: folder is read from the frozen snapshot, not the live select.
  const folderId = snapshot.cloud.gdriveFolderId || null;

  // Build file name
  const rawTitle = resolveConversationTitle(conversation, { threadName: snapshot.threadName, platform: snapshot.platform, ai: snapshot.names.ai }, 'conversation');
  const title = rawTitle.replace(/[^a-zA-Z0-9 _-]/g, '_').substring(0, 80);
  const date = new Date().toISOString().split('T')[0];
  const platform = snapshot.platform || 'unknown';
  const fileName = `${title}_${platform}_${date}`;

  // Use whatever format was frozen at export start
  const format = snapshot.format || 'markdown';

  // ACE-04: PDF has no cloud upload path — the combination is already
  // rejected by handleExport's preflight guard before extraction. Kept as
  // defense in depth; the message must not promise any upload.
  if (format === 'pdf') {
    showStatus('PDF export saves a .pdf file to your downloads — it cannot upload to Google Drive. Pick a file format for Google Drive, or keep PDF and export to Download.', 'error');
    return;
  }
  // Bulk ZIP is handled via handleExport's zip flow → uploadZipToCloud()

  // ACE-02 (RUNTIME-04): verify the source binding before formatting/upload.
  if (!(await sourceStillBound(snapshot))) {
    showStatus('Export stopped: the source page changed during export. Nothing was delivered.', 'error');
    return;
  }

  showStatus(`Formatting for Drive (${format})...`);

  const formatted = formatConversation(conversation, format, {
    user: snapshot.names.user,
    ai: snapshot.names.ai,
    exportTheme: snapshot.exportTheme || 'default'
  }, {
    threadName: snapshot.threadName,
    platform: snapshot.platform,
    user: snapshot.names.user,
    ai: snapshot.names.ai,
    exportTheme: snapshot.exportTheme || 'default',
    diaryMode: snapshot.toggles.diaryMode
  });

  if (!formatted) {
    showStatus('Failed to format conversation', 'error');
    return;
  }

  showStatus('Uploading to Google Drive...');

  try {
    const file = await GDriveExport.exportConversation(token, folderId, fileName, formatted, format);

    // Remember this folder for next time — label frozen at export start
    if (snapshot.cloud.gdriveFolderLabel && folderId) {
      await GDriveAuth.setLastFolder({ id: folderId, name: snapshot.cloud.gdriveFolderLabel });
    }

    showStatus(`✓ Saved to Google Drive!${partialNoticeSuffix(partialWarnings)}`, 'success');

    // Open the file in Drive
    if (file.webViewLink) {
      chrome.tabs.create({ url: file.webViewLink });
    }
  } catch (err) {
    showStatus(`Drive export failed: ${err.message}`, 'error');
    console.error('GDrive export error:', err);
  }
}

/**
 * Handle Dropbox export — called when destination is 'dropbox'
 */
async function handleDropboxExport(conversation, snapshot, partialWarnings) {
  let token;
  try {
    token = await DropboxAuth.getFreshToken();
  } catch (e) {
    const conn = await DropboxAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) {
    showStatus('Please connect Dropbox first', 'error');
    return;
  }

  // ACE-02: folder is read from the frozen snapshot, not the live select.
  const folderPath = snapshot.cloud.dropboxFolderPath || '';

  // Build file name
  const rawTitle = resolveConversationTitle(conversation, { threadName: snapshot.threadName, platform: snapshot.platform, ai: snapshot.names.ai }, 'conversation');
  const title = rawTitle.replace(/[^a-zA-Z0-9 _-]/g, '_').substring(0, 80);
  const date = new Date().toISOString().split('T')[0];
  const platform = snapshot.platform || 'unknown';
  const fileName = `${title}_${platform}_${date}`;

  const format = snapshot.format || 'markdown';

  // ACE-04: PDF cannot be uploaded to a cloud destination — that combination
  // is unsupported and is rejected by handleExport's preflight guard BEFORE
  // any extraction request. Kept as defense in depth: this branch routes
  // nowhere and uploads nothing.
  if (format === 'pdf') {
    showStatus('PDF export saves a .pdf file to your downloads — it cannot upload to Dropbox. Pick a file format for Dropbox, or keep PDF and export to Download.', 'error');
    return;
  }
  // Bulk ZIP is handled via handleExport's zip flow → uploadZipToCloud()

  // ACE-02 (RUNTIME-04): verify the source binding before formatting/upload.
  if (!(await sourceStillBound(snapshot))) {
    showStatus('Export stopped: the source page changed during export. Nothing was delivered.', 'error');
    return;
  }

  showStatus(`Formatting for Dropbox (${format})...`);

  const formatted = formatConversation(conversation, format, {
    user: snapshot.names.user,
    ai: snapshot.names.ai,
    exportTheme: snapshot.exportTheme || 'default'
  }, {
    threadName: snapshot.threadName,
    platform: snapshot.platform,
    user: snapshot.names.user,
    ai: snapshot.names.ai,
    exportTheme: snapshot.exportTheme || 'default',
    diaryMode: snapshot.toggles.diaryMode
  });

  if (!formatted) {
    showStatus('Failed to format conversation', 'error');
    return;
  }

  showStatus('Uploading to Dropbox...');

  try {
    const file = await DropboxExport.exportConversation(token, folderPath, fileName, formatted, format);

    // Remember this folder for next time — label frozen at export start
    if (folderPath) {
      await DropboxAuth.setLastFolder({ path: folderPath, name: snapshot.cloud.dropboxFolderLabel || folderPath });
    }

    const savedAs = file.path_display || file.name;
    showStatus('✓ Saved to Dropbox' + (savedAs ? ': ' + savedAs : '!') + partialNoticeSuffix(partialWarnings), 'success');
  } catch (err) {
    showStatus(`Dropbox export failed: ${err.message}`, 'error');
    console.error('Dropbox export error:', err);
  }
}

/**
 * Upload a ZIP blob to Google Drive
 */
async function uploadZipToGDrive(blob, filename, folderId) {
  let token;
  try { token = await GDriveAuth.getFreshToken(); } catch(e) {
    const conn = await GDriveAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) throw new Error('Not connected to Google Drive');

  // ACE-02: folder comes from the frozen snapshot via the caller.
  showStatus('Uploading ZIP to Google Drive...');
  const file = await GDriveExport.uploadBlob(token, folderId, filename, blob, 'application/zip');
  if (file.webViewLink) chrome.tabs.create({ url: file.webViewLink });
  return file;
}

/**
 * Upload a ZIP blob to Dropbox
 */
async function uploadZipToDropbox(blob, filename, folderPath) {
  let token;
  try { token = await DropboxAuth.getFreshToken(); } catch(e) {
    const conn = await DropboxAuth.getConnection();
    token = conn?.accessToken;
  }
  if (!token) throw new Error('Not connected to Dropbox');

  // ACE-02: folder comes from the frozen snapshot via the caller.
  showStatus('Uploading ZIP to Dropbox...');
  return await DropboxExport.uploadBlob(token, folderPath, filename, blob);
}

// ACE-02 (RUNTIME-02 / RUNTIME-04): verify the frozen source tab is still the
// bound source. Reads the ORIGINAL tab by its frozen id — the active tab is
// never re-queried, so switching tabs/windows mid-export cannot redirect
// capture or delivery. An unreadable/gone tab counts as drifted (fail closed).
async function sourceStillBound(snapshot) {
  try {
    const live = await chrome.tabs.get(snapshot.tab.id);
    return !CinderACEExportCore.hasSourceDrifted(snapshot, live);
  } catch (e) {
    return false;
  }
}

// ACE-05 (RUNTIME-04): a source drift is terminal for direct PDF delivery.
// This error is thrown only after a source-bound await (for example
// FETCH_IMAGES) or by the explicit checks immediately before generation and
// browser delivery. Captured data is never turned into a PDF after drift.
function sourceDriftError() {
  const error = new Error('Export stopped: the source page changed during export. Nothing was delivered.');
  error.code = 'SOURCE_DRIFT';
  return error;
}

async function assertSourceStillBound(snapshot) {
  if (!(await sourceStillBound(snapshot))) throw sourceDriftError();
}

const PERPLEXITY_READER_PROTOCOL = 1;
const PERPLEXITY_READER_ORIGIN = 'https://www.perplexity.ai';

function isExactPerplexitySnapshot(snapshot) {
  if (!snapshot || snapshot.platform !== 'perplexity' || !snapshot.tab?.url) return false;
  try {
    return new URL(snapshot.tab.url).origin === PERPLEXITY_READER_ORIGIN;
  } catch (error) {
    return false;
  }
}

function isPerplexityReaderReady(response, snapshot) {
  const responseSource = CinderACEExportCore.normalizeSourceKey(response?.href);
  const expectedSource = CinderACEExportCore.normalizeSourceKey(snapshot?.tab?.url);
  return response?.success === true &&
    response.reader === 'cinderace-perplexity' &&
    response.protocol === PERPLEXITY_READER_PROTOCOL &&
    response.origin === PERPLEXITY_READER_ORIGIN &&
    response.isTopFrame === true &&
    expectedSource !== null && responseSource === expectedSource;
}

function isMissingMessageReceiver(error) {
  return /receiving end does not exist/i.test(String(error?.message || error || ''));
}

function safeBrowserReason(error) {
  const raw = String(error?.message || error || 'unknown browser error');
  const safe = raw.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
    try { return new URL(value).origin; } catch (parseError) { return '[web address]'; }
  });
  return safe.slice(0, 240);
}

function isExtensionsSettingsPolicyDenial(error) {
  return /ExtensionsSettings policy/i.test(String(error?.message || error || ''));
}

function perplexityInjectionFailure(stage, error, siteAccessHint) {
  const browserReason = safeBrowserReason(error);
  if (isExtensionsSettingsPolicyDenial(error)) {
    return perplexityRecoveryError(
      `Your browser's extension policy blocks CinderACE from reading this Perplexity page. Try opening the same conversation in Chrome or Edge with CinderACE installed. Browser reason: ${browserReason}`
    );
  }

  const stageMessage = stage === 'probe'
    ? 'CinderACE could not check access to the Perplexity page.'
    : 'CinderACE could not restore Perplexity support.';
  return perplexityRecoveryError(`${stageMessage} ${siteAccessHint} Browser reason: ${browserReason}`);
}

function perplexityRecoveryError(message) {
  return new Error(message);
}

async function bootstrapPerplexityReader(snapshot) {
  const siteAccessHint = 'Check that CinderACE has site access to www.perplexity.ai, then reload that page.';
  if (!chrome.scripting || typeof chrome.scripting.executeScript !== 'function') {
    throw perplexityRecoveryError(
      `This browser cannot restore Perplexity support automatically. ${siteAccessHint}`
    );
  }

  await assertSourceStillBound(snapshot);
  let probeResults;
  try {
    probeResults = await chrome.scripting.executeScript({
      target: { tabId: snapshot.tab.id, frameIds: [0] },
      func: () => ({
        origin: location.origin,
        href: location.href,
        isTopFrame: window.top === window
      })
    });
  } catch (error) {
    throw perplexityInjectionFailure('probe', error, siteAccessHint);
  }
  await assertSourceStillBound(snapshot);

  const probe = Array.isArray(probeResults) ? probeResults[0] : null;
  const documentId = probe?.documentId;
  const expectedSource = CinderACEExportCore.normalizeSourceKey(snapshot.tab.url);
  const observedSource = CinderACEExportCore.normalizeSourceKey(probe?.result?.href);
  if (probe?.result?.origin !== PERPLEXITY_READER_ORIGIN ||
      probe?.result?.isTopFrame !== true ||
      expectedSource === null || observedSource !== expectedSource) {
    throw perplexityRecoveryError(
      `The Perplexity page changed before CinderACE could restore its reader. ${siteAccessHint}`
    );
  }
  if (typeof documentId !== 'string' || documentId.length === 0) {
    throw perplexityRecoveryError(
      `This browser did not identify the Perplexity page document, so CinderACE could not safely restore its reader. Update the browser and try again.`
    );
  }

  await assertSourceStillBound(snapshot);
  try {
    await chrome.scripting.executeScript({
      target: { tabId: snapshot.tab.id, documentIds: [documentId] },
      files: ['media-fetch.js', 'perplexity-scraper.js']
    });
  } catch (error) {
    throw perplexityInjectionFailure('injection', error, siteAccessHint);
  }
  await assertSourceStillBound(snapshot);
  return documentId;
}

// Only Perplexity uses this handshake/bootstrap path. A failed extraction is
// never retried: recovery is allowed solely after the readiness request has a
// definite missing-receiver rejection.
async function extractPerplexityConversation(snapshot) {
  await assertSourceStillBound(snapshot);

  const sendHandshake = (documentId) => chrome.tabs.sendMessage(
    snapshot.tab.id,
    { command: 'CINDERACE_PERPLEXITY_READY' },
    documentId ? { documentId } : { frameId: 0 }
  );

  let readyResponse;
  let documentId = null;
  try {
    readyResponse = await sendHandshake(null);
  } catch (error) {
    if (!isMissingMessageReceiver(error)) throw error;
    documentId = await bootstrapPerplexityReader(snapshot);
    try {
      readyResponse = await sendHandshake(documentId);
    } catch (bootstrapError) {
      throw perplexityRecoveryError(
        `CinderACE restored Perplexity support but could not confirm its reader. ${safeBrowserReason(bootstrapError)}`
      );
    }
  }

  if (!isPerplexityReaderReady(readyResponse, snapshot)) {
    throw perplexityRecoveryError(
      'A Perplexity page responded without the CinderACE reader handshake. Check that the current CinderACE extension is enabled for www.perplexity.ai, then reload the page.'
    );
  }
  await assertSourceStillBound(snapshot);
  return chrome.tabs.sendMessage(
    snapshot.tab.id,
    {
      command: 'EXTRACT_CONVERSATION',
      format: snapshot.format,
      names: { user: snapshot.names.user, ai: snapshot.names.ai }
    },
    documentId ? { documentId } : { frameId: 0 }
  );
}

function pdfMediaUrl(value, forced) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const candidate = value.previewUrl || value.imageUrl || value.url || value.src || '';
  if (!forced && candidate && !/^data:image\/(?:png|jpeg);base64,/i.test(candidate) &&
      !/\.(?:png|jpe?g)(?:[?#]|$)/i.test(candidate)) return '';
  return typeof candidate === 'string' ? candidate : '';
}

// Collects explicit media occurrences. Records are deliberately not globally
// URL-deduplicated: the same URL can appear in different messages or
// attachments and must retain each occurrence's placement. Fetching may reuse
// an identical URL, but the occurrence records remain distinct end to end.
function collectPdfMediaRecords(conversation) {
  const records = [];
  let occurrence = 0;
  const firstCaption = (value) => {
    if (!value || typeof value !== 'object') return '';
    for (const field of ['alt', 'description', 'prompt', 'name']) {
      if (typeof value[field] === 'string' && value[field].trim() !== '') return value[field];
    }
    return '';
  };
  const captionCarrier = (field, url, value) => {
    const carrier = { [field]: url };
    if (value && typeof value === 'object') {
      for (const captionField of ['alt', 'description', 'prompt', 'name']) {
        if (Object.prototype.hasOwnProperty.call(value, captionField)) carrier[captionField] = value[captionField];
      }
    }
    return carrier;
  };
  const add = (value, details, forced) => {
    const url = pdfMediaUrl(value, forced === true);
    const messagePart = details.messageIndex === null || details.messageIndex === undefined
      ? 'meta' : String(details.messageIndex);
    const attachmentPart = details.attachmentIndex === null || details.attachmentIndex === undefined
      ? 'x' : String(details.attachmentIndex);
    const ordinal = occurrence + 1;
    const displayLabel = details.messageIndex === null || details.messageIndex === undefined
      ? `Conversation image ${ordinal}` : `Message image ${ordinal}`;
    const record = {
      messageIndex: details.messageIndex === undefined ? null : details.messageIndex,
      attachmentIndex: details.attachmentIndex === undefined ? null : details.attachmentIndex,
      kind: details.kind,
      url,
      occurrenceId: 'm' + messagePart + ':' + details.kind + ':' + attachmentPart + ':' + occurrence,
      ordinal,
      occurrenceOrdinal: ordinal,
      displayLabel,
      caption: firstCaption(value) || (typeof details.caption === 'string' ? details.caption : '')
    };
    occurrence++;
    if (!url) {
      record.url = '';
      record.error = 'media occurrence has no usable URL; fetch was not attempted';
    } else {
      record.url = url;
    }
    records.push(record);
  };

  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  messages.forEach((msg, messageIndex) => {
    const item = msg || {};
    if (Array.isArray(item.images)) item.images.forEach((image, attachmentIndex) =>
      add(image, { messageIndex, attachmentIndex, kind: 'msg.images' }, true));
    if (item.imageUrl) add(captionCarrier('imageUrl', item.imageUrl, item),
      { messageIndex, attachmentIndex: null, kind: 'msg.imageUrl', caption: firstCaption(item) }, true);
    if (Array.isArray(item.attachments)) item.attachments.forEach((attachment, attachmentIndex) => {
      const att = attachment || {};
      if (att.previewUrl) add(captionCarrier('previewUrl', att.previewUrl, att), { messageIndex, attachmentIndex, kind: 'attachment.previewUrl' }, true);
      if (att.imageUrl) add(captionCarrier('imageUrl', att.imageUrl, att), { messageIndex, attachmentIndex, kind: 'attachment.imageUrl' }, true);
      const type = String(att.type || att.mimeType || '').toLowerCase();
      if (type === 'image' || type.indexOf('image/') === 0) {
        add(captionCarrier('url', att.url || att.src, att), { messageIndex, attachmentIndex, kind: 'attachment.url' }, true);
      }
    });
  });

  const metadata = conversation?.metadata || {};
  const metadataImages = [];
  if (Array.isArray(metadata.imageUrls)) metadataImages.push(...metadata.imageUrls);
  if (Array.isArray(metadata.images)) metadataImages.push(...metadata.images);
  metadataImages.forEach((image, attachmentIndex) =>
    add(image, { messageIndex: null, attachmentIndex, kind: 'metadata.image' }, true));
  if (metadata.avatarUrl) add(metadata.avatarUrl, { messageIndex: null, attachmentIndex: null, kind: 'metadata.avatarUrl' }, true);
  return records;
}

// A source drift is a local-partial exception for standard and Bulk exports,
// but it must never turn captured media occurrences into guessed companion
// files. Preserve every collected occurrence as an explicit, occurrence-local
// skip receipt so formatters and the Bulk PDF retain source order and honesty.
function sourceDriftMediaRecords(records) {
  if (!Array.isArray(records)) return [];
  return records.map((record) => Object.assign({}, record, {
    error: 'source page changed during export; media fetch was not attempted'
  }));
}

function mediaBytesConsumed(image, totalLimit) {
  if (image && typeof image === 'object' && Object.prototype.hasOwnProperty.call(image, 'bytesConsumed')) {
    const exact = image.bytesConsumed;
    // An invalid explicit counter must fail closed: do not undercount by
    // falling back to normalized output size for a converted WebP occurrence.
    return Number.isFinite(exact) && exact >= 0 ? exact : totalLimit;
  }

  // Compatibility with older media bridge results. New bridge responses
  // report actual source+conversion bytes in `bytesConsumed`.
  const legacy = Number(image?.size) || Number(image?.bytesRead) || 0;
  return Number.isFinite(legacy) && legacy >= 0 ? legacy : totalLimit;
}

// Fetch bounded media occurrences through the original source tab. Each
// occurrence is dispatched as its own record so message/attachment placement
// and occurrenceId survive every bridge, including duplicate URLs.
async function fetchPdfMediaRecords(snapshot, records) {
  const limits = CinderACEPdfExport.limits;
  const maxUrls = limits.MAX_PDF_MEDIA_URLS;
  const concurrency = limits.MAX_MEDIA_FETCH_CONCURRENCY;
  const sourceRecords = Array.isArray(records) ? records : [];
  const dispatchable = sourceRecords.filter((record) => record && typeof record.url === 'string' && record.url !== '');
  const bounded = dispatchable.slice(0, maxUrls);
  const fetched = sourceRecords.filter((record) => !record || typeof record.url !== 'string' || record.url === '')
    .map((record) => Object.assign({}, record, {
    error: record && record.error ? record.error : 'media occurrence has no usable URL; fetch was not attempted'
  })).concat(dispatchable.slice(maxUrls).map((record) => Object.assign({}, record, {
    error: 'PDF media URL limit (' + maxUrls + ') reached before dispatch'
  })));
  let consumedBytes = 0;

  for (let start = 0; start < bounded.length; start += concurrency) {
    await assertSourceStillBound(snapshot);
    const batch = bounded.slice(start, start + concurrency);
    if (consumedBytes >= limits.MAX_TOTAL_MEDIA_BYTES) {
      batch.forEach((record) => fetched.push(Object.assign({}, record, {
        error: 'total media byte budget exhausted before dispatch'
      })));
      continue;
    }
    let response;
    try {
      response = await chrome.tabs.sendMessage(snapshot.tab.id, {
        command: 'FETCH_IMAGES',
        urls: batch.map((record) => record.url),
        records: batch,
        maxBytes: limits.MAX_IMAGE_BYTES,
        maxTotalBytes: limits.MAX_TOTAL_MEDIA_BYTES - consumedBytes,
        maxUrls: maxUrls,
        maxConcurrency: concurrency,
        maxWidth: limits.MAX_IMAGE_WIDTH,
        maxHeight: limits.MAX_IMAGE_HEIGHT,
        maxPixels: limits.MAX_IMAGE_PIXELS
      });
    } catch (error) {
      await assertSourceStillBound(snapshot);
      batch.forEach((record) => {
        fetched.push(Object.assign({}, record, {
          error: error.message || 'image fetch failed'
        }));
      });
      continue;
    }
    // Mandatory post-await source check: a navigation race during a pending
    // FETCH_IMAGES batch aborts the whole PDF before generation/download.
    await assertSourceStillBound(snapshot);
    const images = Array.isArray(response?.images) ? response.images : [];
    const batchBytesConsumed = images.reduce((total, image) =>
      total + mediaBytesConsumed(image, limits.MAX_TOTAL_MEDIA_BYTES), 0);
    consumedBytes = Math.min(limits.MAX_TOTAL_MEDIA_BYTES, consumedBytes + batchBytesConsumed);
    batch.forEach((record, batchIndex) => {
      const image = images[batchIndex];
      if (!image) {
        fetched.push(Object.assign({}, record, { error: 'image fetch returned no data' }));
      } else {
        fetched.push(Object.assign({}, image, record, { record }));
      }
    });
  }
  return fetched.sort((first, second) => (Number(first.ordinal) || 0) - (Number(second.ordinal) || 0));
}

function normalizeKindroidV2AudioUrl(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 8192 || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  let url;
  try {
    if (/^https:\/\//i.test(value)) {
      const rawPath = value.match(/^https:\/\/[^/?#]*([^?#]*)/i)?.[1] || '';
      if (!rawPath || rawPath.split('/').slice(1).some(segment => {
        let decoded;
        try { decoded = decodeURIComponent(segment); } catch { return true; }
        return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
      })) return null;
      url = new URL(value);
    }
    else {
      if (/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(value) || value.includes('#')) return null;
      const path = value.replace(/^\/+/, '');
      if (!path || path.split('/').some(segment => {
        let decoded;
        try { decoded = decodeURIComponent(segment); } catch { return true; }
        return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
      })) return null;
      url = new URL('https://storage.kindroid.ai/' + path);
    }
  } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'storage.kindroid.ai' || url.port ||
      url.username || url.password || url.hash) return null;
  const segments = url.pathname.split('/').slice(1);
  if (!segments.length || segments[segments.length - 1] === '' || segments.some(segment => {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { return true; }
    return decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\');
  })) return null;
  return url.href;
}

function isMpegLayer3Frame(bytes, offset) {
  if (!bytes || offset < 0 || offset + 4 > bytes.length) return null;
  const header = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
    (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  if ((header >>> 21) !== 0x7ff) return null;
  const version = (header >>> 19) & 3;
  const layer = (header >>> 17) & 3;
  const bitrateIndex = (header >>> 12) & 15;
  const sampleRateIndex = (header >>> 10) & 3;
  if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) return null;
  const mpeg1Layer3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const mpeg2Layer3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const sampleRates = version === 3 ? [44100, 48000, 32000] : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
  const bitrate = (version === 3 ? mpeg1Layer3 : mpeg2Layer3)[bitrateIndex] * 1000;
  const sampleRate = sampleRates[sampleRateIndex];
  const padding = (header >>> 9) & 1;
  const frameLength = Math.floor((version === 3 ? 144 : 72) * bitrate / sampleRate) + padding;
  return frameLength >= 24 && offset + frameLength <= bytes.length
    ? { version, sampleRate, frameLength } : null;
}

function hasMpegLayer3Frames(bytes) {
  if (Object.prototype.toString.call(bytes) !== '[object Uint8Array]' || bytes.length < 4) return false;
  let offset = 0;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    if (bytes[3] === 0xff || bytes[4] === 0xff || (bytes[6] | bytes[7] | bytes[8] | bytes[9]) >= 0x80) return false;
    const tagSize = (bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9];
    offset = 10 + tagSize + ((bytes[5] & 0x10) ? 10 : 0);
  }
  const first = isMpegLayer3Frame(bytes, offset);
  if (!first) return false;
  const second = isMpegLayer3Frame(bytes, offset + first.frameLength);
  return !!second && second.version === first.version && second.sampleRate === first.sampleRate;
}

async function readKindroidAudioBytes(response, byteLimit, onChunkRead) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > byteLimit) throw new Error('audio exceeded its byte limit');
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('audio response streaming unavailable');
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (Object.prototype.toString.call(part.value) !== '[object Uint8Array]') throw new Error('audio response stream was invalid');
      total += part.value.length;
      try { onChunkRead?.(part.value.length); } catch { /* counter is local and bounded */ }
      if (total > byteLimit) throw new Error('audio exceeded its byte limit');
      chunks.push(part.value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* bounded abort */ }
    throw error;
  } finally {
    try { reader.releaseLock?.(); } catch { /* stream may already be closed */ }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}

function audioBytesToDataUrl(bytes) {
  let binary = '';
  const sliceSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += sliceSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + sliceSize));
  }
  return 'data:audio/mpeg;base64,' + btoa(binary);
}

async function verifyKindroidAudioBindings(snapshot, bindings) {
  const expected = Array.isArray(bindings) ? bindings : [];
  if (!expected.length || expected.length > 256) return { success: false, status: 'bindings-invalid', records: [] };
  await assertSourceStillBound(snapshot);
  const sourceDocumentId = expected[0]?.sourceDocumentId;
  if (typeof sourceDocumentId !== 'string' || expected.some(binding =>
    binding.sourceDocumentId !== sourceDocumentId || !/^v2-msg-[A-Za-z0-9_-]{1,200}$/.test(binding.id) ||
    normalizeKindroidV2AudioUrl(binding.url) !== binding.url)) return { success: false, status: 'bindings-invalid', records: [] };
  let verifyTimer;
  let response;
  try {
    response = await Promise.race([
      chrome.tabs.sendMessage(snapshot.tab.id, {
        command: 'VERIFY_KINDROID_V2_AUDIO_SOURCES',
        frozenHref: snapshot.tab.url,
        sourceDocumentId,
        expected: expected.map(binding => ({ id: binding.id, url: binding.url }))
      }, { documentId: sourceDocumentId }),
      new Promise((_, reject) => { verifyTimer = setTimeout(() => reject(new Error('audio source verification timed out')), 10000); })
    ]);
  } finally {
    if (verifyTimer !== undefined) clearTimeout(verifyTimer);
  }
  await assertSourceStillBound(snapshot);
  if (response?.success !== true || response.sourceDocumentId !== sourceDocumentId || !Array.isArray(response.records)) {
    return { success: false, status: response?.status || 'verification-unavailable', records: [] };
  }
  const byId = new Map(response.records.map(record => [record.id, record]));
  return byId.size === expected.length && expected.every(binding => byId.get(binding.id)?.status === 'ready')
    ? { success: true, status: 'verified', records: response.records }
    : { success: false, status: 'source-changed', records: response.records };
}

async function fetchKindroidV2AudioRecords(snapshot, audioFiles, bindings, sourceFailures = []) {
  const files = Array.isArray(audioFiles) ? audioFiles : [];
  const privateBindings = Array.isArray(bindings) ? bindings : [];
  const MAX_FILES = 256;
  const MAX_FILE_BYTES = 32 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
  const MAX_TOTAL_MS = 90000;
  const started = Date.now();
  let consumed = 0;
  const bindingByOrdinal = new Map(privateBindings.map(binding => [binding.ordinal, binding]));
  const output = [];
  if (files.length > MAX_FILES) {
    files.forEach((file, index) => output.push({ index, error: 'audio file-count limit exceeded' }));
    return output;
  }
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    const url = normalizeKindroidV2AudioUrl(file?.src);
    if (!url) { output.push({ index, error: 'audio source was not a supported Kindroid MP3 URL' }); continue; }
    if (Date.now() - started >= MAX_TOTAL_MS) { output.push({ index, error: 'audio time limit exceeded' }); continue; }
    const binding = bindingByOrdinal.get(index);
    try {
      if (binding && binding.url !== url) throw new Error('audio source binding did not match');
      if (binding) {
        const before = await verifyKindroidAudioBindings(snapshot, [binding]);
        if (!before.success) throw new Error('voice-note source changed before fetch');
      } else {
        await assertSourceStillBound(snapshot);
      }
      const remaining = MAX_TOTAL_BYTES - consumed;
      if (remaining <= 0) throw new Error('audio total byte limit exceeded');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(30000, Math.max(1, MAX_TOTAL_MS - (Date.now() - started))));
      let bytes;
      let response = null;
      let networkError = null;
      let fetchAttempted = false;
      try {
        fetchAttempted = true;
        response = await fetch(url, { credentials: 'omit', redirect: 'follow', signal: controller.signal });
        let finalUrl;
        try { finalUrl = new URL(response.url); } catch { throw new Error('audio response URL was invalid'); }
        if (!response.ok) throw new Error(`audio HTTP ${response.status}`);
        if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== 'storage.kindroid.ai' || finalUrl.port ||
            finalUrl.username || finalUrl.password || finalUrl.href !== url) throw new Error('audio response changed host or URL');
        const contentType = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!['audio/mpeg', 'application/octet-stream'].includes(contentType)) throw new Error('audio response MIME type was unsupported');
        bytes = await readKindroidAudioBytes(response, Math.min(MAX_FILE_BYTES, remaining), length => { consumed += length; });
      } catch (error) {
        networkError = error;
        try { controller.abort(); } catch { /* reject cleanup */ }
        try { await response?.body?.cancel?.(); } catch { /* response may already be closed */ }
      } finally { clearTimeout(timer); }
      if (fetchAttempted && binding) {
        const after = await verifyKindroidAudioBindings(snapshot, [binding]);
        if (!after.success) throw new Error('voice-note source changed during fetch');
      } else if (fetchAttempted) {
        await assertSourceStillBound(snapshot);
      }
      if (networkError) throw networkError;
      if (!hasMpegLayer3Frames(bytes)) throw new Error('audio bytes were not a valid MPEG Layer III stream');
      output.push({ index, base64: audioBytesToDataUrl(bytes), type: 'audio/mpeg', size: bytes.length });
    } catch (error) {
      const message = String(error?.message || '');
      const safe = /^audio HTTP \d{3}$/.test(message) || [
        'audio source was not a supported Kindroid MP3 URL', 'audio exceeded its byte limit',
        'audio total byte limit exceeded', 'audio file-count limit exceeded', 'audio time limit exceeded',
        'audio source binding did not match', 'voice-note source changed before fetch',
        'voice-note source changed during fetch', 'audio response URL was invalid',
        'audio response changed host or URL', 'audio response MIME type was unsupported',
        'audio bytes were not a valid MPEG Layer III stream', 'audio response stream was invalid',
        'audio response streaming unavailable'
      ].includes(message) ? message : `audio fetch or source verification failed (${String(error?.name || 'Error').slice(0, 32)})`;
      output.push({ index, error: safe });
    }
  }
  const failureText = {
    'source-unavailable': 'no verified audio source was exposed',
    'source-unverified': 'the stored audio source could not be verified',
    'source-unsupported': 'the stored audio source path or format was unsupported',
    'source-changed': 'the stored audio source changed during capture'
  };
  for (const [failureIndex, failure] of (Array.isArray(sourceFailures) ? sourceFailures : []).entries()) {
    if (!Number.isSafeInteger(failure?.voiceOrdinal) || failure.voiceOrdinal < 0) continue;
    output.push({
      index: files.length + failureIndex,
      voiceOrdinal: failure.voiceOrdinal,
      sourceFailure: true,
      error: failureText[failure.status] || 'the stored audio source could not be verified'
    });
  }
  return output;
}

function addKindroidAudioWarnings(normalized, conversation, records) {
  const failures = (Array.isArray(records) ? records : []).filter(record => record?.error && !record.sourceFailure).length;
  if (!failures) return;
  const warning = `Kindroid V2 audio: ${failures} of ${records.length} captured audio files could not be verified or fetched.`;
  normalized.partial = true;
  if (!normalized.warnings.includes(warning)) normalized.warnings.push(warning);
  if (!Array.isArray(conversation.metadata?.warnings)) conversation.metadata.warnings = [];
  if (!conversation.metadata.warnings.includes(warning)) conversation.metadata.warnings.push(warning);
}

function kindroidAudioReceipt(records) {
  const rows = ['Kindroid V2 audio export receipt', ''];
  for (const record of Array.isArray(records) ? records : []) {
    const name = record?.sourceFailure
      ? `voice-note-${String((Number(record.voiceOrdinal) || 0) + 1).padStart(3, '0')}`
      : `audio_${String((Number(record?.index) || 0) + 1).padStart(3, '0')}.mp3`;
    rows.push(record?.error ? `${name}: skipped (${record.error})` : `${name}: included`);
  }
  return rows.join('\n') + '\n';
}

// HTML rendering historically consumes a positional msg.images array. Keep
// that formatter-only view derived from explicit occurrence records; PDF and
// ZIP paths retain the full record list and never infer placement from index.
function formatterImageOccurrences(records, fetchedImages) {
  if (!Array.isArray(records) || !Array.isArray(fetchedImages)) return fetchedImages;
  const byOccurrence = new Map(fetchedImages.map((image) => [
    image.record?.occurrenceId || image.occurrenceId, image
  ]));
  return records.filter((record) => record.kind === 'msg.images').map((record) =>
    byOccurrence.get(record.occurrenceId) ||
    Object.assign({}, record, { error: 'image occurrence was not returned by the bridge' }));
}

function attachCompanionMediaNames(mediaCheck, formatImages) {
  if (!mediaCheck || !Array.isArray(mediaCheck.images) || !Array.isArray(formatImages)) return formatImages;
  const names = new Map();
  let counter = 0;
  mediaCheck.images.forEach((image) => {
    counter++;
    const ext = image.type === 'image/png' ? 'png' : 'jpg';
    names.set(image.occurrenceId, `images/image_${String(counter).padStart(3, '0')}.${ext}`);
  });
  return formatImages.map((image) => {
    const occurrenceId = image.record?.occurrenceId || image.occurrenceId;
    const companionName = names.get(occurrenceId);
    if (companionName) return Object.assign({}, image, { companionName });

    // preflightMedia keeps human-readable skip receipts separate from its
    // admitted image bytes. Strip any rejected base64/bytes before formatting
    // so a corrupt occurrence cannot leak into HTML/Markdown as an unclaimed
    // embedded image or be mistaken for another occurrence's file.
    const skipReason = image.error || mediaCheck.skips.find((reason) =>
      String(reason).indexOf(String(occurrenceId) + ':') === 0) ||
      'media was not validated for this occurrence';
    const skipped = Object.assign({}, image, { error: skipReason });
    delete skipped.base64;
    delete skipped.bytes;
    delete skipped.companionName;
    return skipped;
  });
}

// Resolve each conversation image through its explicit source occurrence. A
// skipped occurrence must remain a skipped occurrence; consuming the next
// local filename by array position would bind valid C to skipped B's slot.
function formatterImageForOccurrence(fetchedImages, messageIndex, attachmentIndex) {
  if (!Array.isArray(fetchedImages)) return null;
  for (const image of fetchedImages) {
    const record = image && image.record && typeof image.record === 'object'
      ? image.record : image;
    if (record && record.kind === 'msg.images' &&
        record.messageIndex === messageIndex && record.attachmentIndex === attachmentIndex) {
      return image;
    }
  }
  return null;
}

function pdfMediaSkippedNotice(mediaCheck) {
  if (!mediaCheck || !mediaCheck.skips || mediaCheck.skips.length === 0) return '';
  const shown = mediaCheck.skips.slice(0, 3).join('; ');
  const remainder = mediaCheck.skips.length > 3 ? ' (+' + (mediaCheck.skips.length - 3) + ' more)' : '';
  return ' — media skipped: ' + shown + remainder;
}

// Direct download lifecycle. The callback only confirms that Chrome accepted
// the download request, so the first receipt says "started". onChanged
// reports complete/interrupted and owns object-URL revocation when available;
// a bounded timeout remains as a leak-safe fallback.
function dispatchPdfDownload(blob, filename, deliveryNotice) {
  const pdfUrl = URL.createObjectURL(blob);
  let revoked = false;
  let settled = false;
  let downloadId = null;
  let fallbackTimer = null;
  const downloads = chrome.downloads;
  const hasChanged = !!(downloads && downloads.onChanged &&
    typeof downloads.onChanged.addListener === 'function');
  const revoke = () => {
    if (revoked) return;
    revoked = true;
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    try { URL.revokeObjectURL(pdfUrl); } catch (e) { /* best effort cleanup */ }
  };
  const removeChanged = (listener) => {
    if (hasChanged && typeof downloads.onChanged.removeListener === 'function') {
      downloads.onChanged.removeListener(listener);
    }
  };

  return new Promise((resolve, reject) => {
    const fail = (error) => {
      if (settled) return;
      settled = true;
      removeChanged(onChanged);
      revoke();
      reject(error instanceof Error ? error : new Error(String(error || 'PDF download failed')));
    };
    const onChanged = (delta) => {
      if (delta?.id !== downloadId) return;
      const state = delta.state?.current;
      const interrupted = state === 'interrupted' || !!delta.error?.current;
      if (state !== 'complete' && !interrupted) return;
      removeChanged(onChanged);
      revoke();
      showStatus(interrupted
        ? 'PDF download interrupted — no completed file was confirmed.'
        : 'PDF download complete.' + (deliveryNotice || ''), interrupted ? 'error' : 'success');
    };
    const started = (id) => {
      if (settled) return;
      const runtimeError = chrome.runtime && chrome.runtime.lastError;
      if (runtimeError) {
        fail(new Error(runtimeError.message || 'The browser rejected the PDF download.'));
        return;
      }
      if (id === undefined || id === null) {
        fail(new Error('The browser did not start the PDF download.'));
        return;
      }
      downloadId = id;
      settled = true;
      fallbackTimer = setTimeout(() => {
        if (!revoked) {
          removeChanged(onChanged);
          revoke();
          showStatus('PDF download still pending — cleanup ran; completion could not be confirmed.', 'info');
        }
      }, CinderACEPdfExport.limits.DOWNLOAD_FALLBACK_TIMEOUT_MS);
      const startNotice = deliveryNotice || '';
      showStatus((hasChanged
        ? 'PDF download started — waiting for Chrome to report completion.'
        : 'PDF download started — completion events unavailable; cleanup scheduled.') + startNotice, 'info');
      resolve(id);
    };
    if (hasChanged) downloads.onChanged.addListener(onChanged);
    try {
      const result = downloads.download({
        url: pdfUrl,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      }, started);
      if (result && typeof result.then === 'function') result.then(started, fail);
    } catch (error) {
      fail(error);
    }
  });
}

// ACE-02 (RUNTIME-01, ARCH-14): honest end-of-run receipt. A partial
// (warnings present) or drift-preserved export must never read as a clean
// full success — the note rides on the final status message.
function showExportResult(baseMessage, normalized, sourceDrifted) {
  if (sourceDrifted) {
    showStatus('Source changed during export — saved captured data WITHOUT media (partial).', 'error');
    return;
  }
  if (normalized && normalized.partial) {
    showStatus(`${baseMessage} — partial capture: ${CinderACEExportCore.summarizeCaptureWarnings(normalized.warnings)}`, 'info');
    return;
  }
  showStatus(baseMessage, 'success');
}

// ACE-02 (ARCH-14): partial state survives into a delivered receipt (cloud
// success statuses) instead of being silently flattened into full success.
function partialNoticeSuffix(partialWarnings) {
  if (partialWarnings && partialWarnings.length > 0) {
    return ` — partial capture: ${CinderACEExportCore.summarizeCaptureWarnings(partialWarnings)}`;
  }
  return '';
}

// Handle export conversation
async function handleExport(exportOptions = {}) {
  const voiceCallsOnly = exportOptions?.voiceCallsOnly === true;
  // ACE-02 (RUNTIME-03): a second click while an export is in flight is a
  // no-op with honest status — no second extraction request is sent.
  if (exportInFlight) {
    showStatus('Export already in progress — please wait for it to finish.', 'info');
    return;
  }

  if (!currentState.platform) {
    showStatus('Please select a platform', 'error');
    return;
  }
  
  // ACE-04 (DEST-01): preflight compatibility guard. An unsupported
  // format/destination pair (e.g. PDF headed for a cloud destination) fails
  // BEFORE any extraction request, so stale or programmatic state cannot
  // bypass the UI reconciliation and start a job that cannot be delivered.
  const destinationConflict =
    CinderACEExportCore.getFormatDestinationError(currentState.format, currentState.destination || 'download');
  if (destinationConflict) {
    showStatus(destinationConflict, 'error');
    return;
  }

  showStatus('Extracting conversation...');

  exportInFlight = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined || tab.id === null) {
      showStatus('No active tab found to export from.', 'error');
      return;
    }

    // ACE-02 (RUNTIME-02): freeze the complete request snapshot NOW — original
    // tab id/window id/url/title, platform, format, destination, names, thread
    // name, export theme, include/toggle values and selected cloud target/
    // folder/page values. Every later async stage reads this immutable object;
    // mutable currentState/elements must not redirect an in-flight export.
    const snapshot = CinderACEExportCore.freezeExportSnapshot({
      tab: { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' },
      settings: {
        platform: currentState.platform,
        format: currentState.format,
        destination: currentState.destination || 'download',
        names: { user: currentState.user, ai: currentState.ai },
        threadName: currentState.threadName,
        exportTheme: currentState.exportTheme || 'default'
      },
      toggles: {
        includeImages: elements.includeImagesCheckbox?.checked === true,
        includeAudio: elements.includeAudioCheckbox?.checked === true,
        diaryMode: elements.diaryModeCheckbox?.checked === true
      },
      cloud: {
        notionPageId: elements.notionPageSelect?.value || null,
        notionPageLabel: elements.notionPageSelect?.selectedOptions?.[0]?.textContent || '',
        gdriveFolderId: elements.gdriveFolderSelect?.value || null,
        gdriveFolderLabel: elements.gdriveFolderSelect?.selectedOptions?.[0]?.textContent || '',
        dropboxFolderPath: elements.dropboxFolderSelect?.value || '',
        dropboxFolderLabel: elements.dropboxFolderSelect?.selectedOptions?.[0]?.textContent || ''
      }
    });
    const includeVoiceCallsInChatExport = !voiceCallsOnly && snapshot.platform === 'kindroid' &&
      /\/v2\/chat\//i.test(snapshot.tab.url || '') && currentState.kindroidV2View === 'chat';

    const needsPdfGeneration = snapshot.format === 'pdf' || snapshot.format === 'bulk';
    if (needsPdfGeneration || snapshot.toggles.includeImages) {
      showStatus(needsPdfGeneration ? 'Preparing PDF export...' : 'Preparing image handling...');
      await ensurePdfExportRuntime(needsPdfGeneration);
      if (!isExactPerplexitySnapshot(snapshot) && !(await sourceStillBound(snapshot))) {
        showStatus('Export stopped: the source page changed while preparing export support. Nothing was extracted.', 'error');
        return;
      }
      showStatus('Extracting conversation...');
    }

    // Snapshot-derived formatter overrides so every later formatting/delivery
    // decision binds to the frozen settings instead of live UI state.
    const snapshotOverrides = {
      threadName: snapshot.threadName,
      platform: snapshot.platform,
      user: snapshot.names.user,
      ai: snapshot.names.ai,
      exportTheme: snapshot.exportTheme || 'default',
      diaryMode: snapshot.toggles.diaryMode
    };

    const rawResponse = isExactPerplexitySnapshot(snapshot)
      ? await extractPerplexityConversation(snapshot)
      : await chrome.tabs.sendMessage(snapshot.tab.id, {
        command: voiceCallsOnly ? 'EXTRACT_VOICE_CALLS' : 'EXTRACT_CONVERSATION',
        format: snapshot.format,
        names: { user: snapshot.names.user, ai: snapshot.names.ai },
        includeAudio: voiceCallsOnly ? false : snapshot.toggles.includeAudio,
        includeVoiceCalls: includeVoiceCallsInChatExport
      });
    const response = voiceCallsOnly ? voiceCallsResultToConversation(rawResponse, snapshot) : rawResponse;

    // ACE-02 (RUNTIME-01, ARCH-14): one normalization seam for every legacy
    // envelope. Top-level and nested {error} propagate; missing/null/non-array
    // messages and an empty message list are rejected as "no usable
    // conversation" — never flattened into a success.
    const normalized = CinderACEExportCore.normalizeExportResult(response);
    if (!normalized.ok) {
      showStatus(`Export failed: ${normalized.error}`, 'error');
      return;
    }
    const conversation = normalized.data;
    const kindroidV2 = conversation.metadata?.captureRevision === 'kindroid-v2-dom-reader-v1';
    const rawKindroidAudioBindings = conversation.kindroidV2AudioBindings ||
      response?.kindroidV2AudioBindings || response?.data?.kindroidV2AudioBindings;
    const rawKindroidAudioFailures = conversation.kindroidV2AudioFailures ||
      response?.kindroidV2AudioFailures || response?.data?.kindroidV2AudioFailures;
    const kindroidAudioBindings = kindroidV2 && Array.isArray(rawKindroidAudioBindings)
      ? rawKindroidAudioBindings.map(binding => ({ ...binding })) : [];
    const kindroidAudioFailures = kindroidV2 && Array.isArray(rawKindroidAudioFailures)
      ? rawKindroidAudioFailures.map(failure => ({ ...failure })) : [];
    // These native row bindings exist only between extraction and media
    // verification. Never pass them into a formatter, cloud upload, or file.
    if (Object.prototype.hasOwnProperty.call(conversation, 'kindroidV2AudioBindings')) {
      delete conversation.kindroidV2AudioBindings;
    }
    if (Object.prototype.hasOwnProperty.call(conversation, 'kindroidV2AudioFailures')) {
      delete conversation.kindroidV2AudioFailures;
    }

    if (normalized.partial) {
      showStatus(`Partial capture — ${normalized.warnings.length} warning(s). Preserving the captured messages.`, 'info');
    }

    // ACE-02 (RUNTIME-04): the page may have navigated during the extraction
    // await. Verify the original tab's binding before any further action.
    // Only pure-local download paths may preserve the already-captured
    // non-empty data (without media); cloud/PDF stop honestly instead.
    let sourceDrifted = false;
    if (!(await sourceStillBound(snapshot))) {
      if (CinderACEExportCore.exportCanPreservePartial(snapshot)) {
        sourceDrifted = true;
        showStatus('Source page changed during export — media will be skipped to avoid mixing pages.', 'info');
      } else {
        showStatus('Export stopped: the source page changed during export. Nothing was delivered.', 'error');
        return;
      }
    }

    // === NOTION EXPORT — Send to Notion API ===
    if (snapshot.destination === 'notion') {
      if (snapshot.format === 'bulk') {
        showStatus('ZIP export to Notion is not supported — use Download, Drive, or Dropbox', 'error');
        return;
      }
      await handleNotionExport(conversation, snapshot, normalized.warnings);
      return;
    }

    // === GOOGLE DRIVE EXPORT — Upload to Drive ===
    // (bulk/ZIP and PDF handled below in their own sections)
    if (snapshot.destination === 'gdrive' && snapshot.format !== 'bulk' && snapshot.format !== 'pdf') {
      await handleGDriveExport(conversation, snapshot, normalized.warnings);
      return;
    }

    // === DROPBOX EXPORT — Upload to Dropbox ===
    // (bulk/ZIP and PDF handled below in their own sections)
    if (snapshot.destination === 'dropbox' && snapshot.format !== 'bulk' && snapshot.format !== 'pdf') {
      await handleDropboxExport(conversation, snapshot, normalized.warnings);
      return;
    }

    // Format the raw conversation data based on selected format
    // PDF (ACE-05): real direct PDF generation — bytes are produced here in
    // the popup with the vendored pdf-lib bundle and handed to
    // chrome.downloads.download as a Blob URL. No preview tab, no native
    // print API, no print dialog, and nothing parked in chrome.storage.
    if (snapshot.format === 'pdf') {
      const pdfData = {
        metadata: Object.assign({}, conversation.metadata || {}),
        messages: conversation.messages,
        names: { user: snapshot.names.user, ai: snapshot.names.ai },
        platform: snapshot.platform || 'unknown'
      };
      // The frozen snapshot platform is authoritative for both PDF metadata
      // and theme resolution; never trust mismatched captured metadata.
      pdfData.metadata.platform = snapshot.platform || 'unknown';
      // Custom thread name overrides auto-detected title
      pdfData.metadata.title = resolveConversationTitle(conversation, snapshotOverrides, 'conversation');

      // Diarized diary exports keep the same structure — the generator
      // renders entries in message order either way.
      try {
        // Images (opt-in): collect explicit occurrence records, cap before
        // dispatch, fetch in bounded batches, and fail closed if the source
        // navigates while any FETCH_IMAGES await is pending.
        let fetchedImages = null;
        let mediaRecords = [];
        if (snapshot.toggles.includeImages) {
          mediaRecords = collectPdfMediaRecords(conversation);
          if (mediaRecords.length > 0) {
            showStatus(`Fetching up to ${Math.min(mediaRecords.length, CinderACEPdfExport.limits.MAX_PDF_MEDIA_URLS)} image occurrence(s)...`);
            fetchedImages = await fetchPdfMediaRecords(snapshot, mediaRecords);
            await assertSourceStillBound(snapshot);
          }
        }

        // Mandatory final pre-generation source check, including the no-image
        // path. A source drift means zero direct-PDF delivery.
        await assertSourceStillBound(snapshot);
        showStatus('Generating PDF...');
        const pdfBytes = await CinderACEPdfExport.generateConversationPdf(pdfData, {
          includeImages: snapshot.toggles.includeImages,
          fetchedImages: fetchedImages,
          mediaRecords: mediaRecords,
          capturePartial: normalized.partial,
          exportTheme: snapshot.exportTheme || 'default',
          platform: snapshot.platform || 'unknown'
        });

        // Mandatory immediately-before-delivery source check after generation.
        await assertSourceStillBound(snapshot);
        const mediaCheck = CinderACEPdfExport.preflightMedia(fetchedImages);
        const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
        const pdfFilename = CinderACEPdfExport.buildPdfFilename(pdfData.metadata, {
          threadName: snapshot.threadName
        });
        // No await between this final check and dispatchPdfDownload's
        // synchronous chrome.downloads.download call.
        const captureNotice = normalized.partial
          ? ' — partial capture; see the PDF receipt for details' : '';
        await dispatchPdfDownload(pdfBlob, pdfFilename,
          pdfMediaSkippedNotice(mediaCheck) + captureNotice);
      } catch (err) {
        showStatus(err.code === 'SOURCE_DRIFT'
          ? err.message
          : `PDF error: ${err.message}`, 'error');
      }
      return;
    }

    // === BULK EXPORT — All formats in one ZIP ===
    if (snapshot.format === 'bulk') {
      showStatus('Preparing bulk export...');

      const rawTitle = resolveConversationTitle(conversation, snapshotOverrides, 'conversation');
      const title = rawTitle
        .replace(/[^a-zA-Z0-9]/g, '_').substring(0, 50);
      const date = new Date().toISOString().split('T')[0];

      // Bulk is the full archival bundle: include every captured image
      // occurrence regardless of the single-format Include Images toggle.
      // The same bounded source-tab pipeline feeds PDF, HTML/Markdown refs,
      // and companion image files; its limits and skip receipts still apply.
      const includeImages = true;
      const mediaRecords = collectPdfMediaRecords(conversation);

      // Collect audio URLs (Kindroid)
      const includeAudio = snapshot.toggles.includeAudio;
      const audioUrls = [];
      if (includeAudio && conversation.metadata?.audioFiles) {
        for (const audio of conversation.metadata.audioFiles) {
          if (audio.src) audioUrls.push(audio.src);
        }
      }

      // Fetch images once — bounded before dispatch and through the FROZEN
      // source tab. A post-await source check makes a navigation race
      // terminal for bulk as well: it cannot produce a ZIP containing a PDF
      // from a source that changed during media capture.
      let fetchedImages = sourceDrifted ? sourceDriftMediaRecords(mediaRecords) : null;
      if (!sourceDrifted && mediaRecords.length > 0) {
        showStatus(`Fetching up to ${Math.min(mediaRecords.length, CinderACEPdfExport.limits.MAX_PDF_MEDIA_URLS)} image occurrence(s)...`);
        fetchedImages = await fetchPdfMediaRecords(snapshot, mediaRecords);
        await assertSourceStillBound(snapshot);
      }

      // Fetch audio once
      let fetchedAudio = null;
      if (!sourceDrifted && (audioUrls.length > 0 || (kindroidV2 && includeAudio && kindroidAudioFailures.length > 0))) {
        showStatus(`Fetching ${audioUrls.length} audio file(s)...`);
        if (kindroidV2) {
          fetchedAudio = await fetchKindroidV2AudioRecords(snapshot, conversation.metadata?.audioFiles,
            kindroidAudioBindings, kindroidAudioFailures);
          addKindroidAudioWarnings(normalized, conversation, fetchedAudio);
        } else try {
          fetchedAudio = await Promise.all(audioUrls.map(async (url, index) => {
            try {
              const response = await fetch(url, { credentials: 'omit' });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const blob = await response.blob();
              return await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve({
                  index,
                  base64: reader.result,
                  type: blob.type || 'audio/mpeg',
                  size: blob.size
                });
                reader.readAsDataURL(blob);
              });
            } catch (err) {
              return { index, error: err.message };
            }
          }));
        } catch (e) {
          console.warn('Bulk audio fetch failed:', e);
        }
        await assertSourceStillBound(snapshot);
      }

      // Preflight before formatting as well as before PDF generation. Bulk's
      // HTML/Markdown entries must not embed a rejected response while the
      // later PDF preflight is still pending.
      let pdfMediaCheck = CinderACEPdfExport.preflightMedia(fetchedImages);
      const formatImages = attachCompanionMediaNames(pdfMediaCheck,
        formatterImageOccurrences(mediaRecords, fetchedImages));

      // Generate all formats from same data. A pre-generation drift already
      // recorded by ACE-02 may still preserve a local captured bulk archive
      // without media; a drift during the bounded media await throws above and
      // aborts before this point. For an unchanged source this is the final
      // pre-generation binding check.
      if (!sourceDrifted) await assertSourceStillBound(snapshot);
      showStatus('Generating all formats...');
      const formats = {
        md: formatConversation(conversation, 'markdown', formatImages, snapshotOverrides),
        html: formatConversation(conversation, 'html', formatImages, snapshotOverrides),
        json: formatConversation(conversation, 'json', formatImages, snapshotOverrides),
        jsonl: formatConversation(conversation, 'jsonl', formatImages, snapshotOverrides),
        'jsonl-clean': formatConversation(conversation, 'jsonl-clean', formatImages, snapshotOverrides),
        txt: formatConversation(conversation, 'txt', formatImages, snapshotOverrides)
      };

      // ACE-05: PDF is generated as REAL bytes and inserted into the ZIP —
      // the same direct generator the single-file PDF flow uses, awaited
      // before the ZIP is packaged (no placeholder, no print-preview stub).
      // Unicode/media preflight failures fail the whole bulk job honestly
      // (the ZIP is not built with a silently degraded PDF), matching the
      // single-file behavior.
      let pdfZipError = null;
      try {
        const pdfMetadata = Object.assign({}, conversation.metadata || {});
        // The frozen snapshot platform is authoritative; captured metadata can
        // belong to a stale/mismatched source envelope.
        pdfMetadata.platform = snapshot.platform || 'unknown';
        pdfMetadata.title = resolveConversationTitle(conversation, snapshotOverrides, 'conversation');
        const pdfData = {
          metadata: pdfMetadata,
          messages: conversation.messages,
          names: { user: snapshot.names.user, ai: snapshot.names.ai },
          platform: snapshot.platform || 'unknown',
          mediaRecords: mediaRecords
        };
        if (!sourceDrifted) await assertSourceStillBound(snapshot);
        formats.pdf = await CinderACEPdfExport.generateConversationPdf(pdfData, {
          includeImages: includeImages,
          fetchedImages: fetchedImages,
          mediaRecords: mediaRecords,
          capturePartial: normalized.partial,
          exportTheme: snapshot.exportTheme || 'default',
          platform: snapshot.platform || 'unknown'
        });
        pdfMediaCheck = CinderACEPdfExport.preflightMedia(fetchedImages);
      } catch (pdfErr) {
        pdfZipError = pdfErr;
      }

      // Source may navigate during PDF generation even though generation is
      // local. Do not package or download bytes after that final check fails.
      // A drift that was already observed immediately after extraction is the
      // existing local-partial exception; media-await drift never reaches it.
      if (!pdfZipError && !sourceDrifted) await assertSourceStillBound(snapshot);

      // Build ZIP
      showStatus('Packaging bulk ZIP...');
      try {
        if (pdfZipError) {
          throw new Error('The PDF could not be generated for this bulk export: ' +
            pdfZipError.message);
        }
        const zip = new JSZip();

        // Add all format files
        const bulkExtMap = { 'jsonl-clean': 'no_thinking.jsonl', pdf: 'pdf' };
        // ACE-04/ACE-05 (UX-02): the label count is derived from the files
        // actually added below — never a hardcoded number that can drift
        // from the inventory again.
        let formatFileCount = 0;
        for (const [fmt, content] of Object.entries(formats)) {
          const ext = bulkExtMap[fmt] || fmt;
          // The PDF entry is real bytes; copy into a host ArrayBuffer so
          // JSZip receives a portable binary type even across classic-script
          // realms. Every other entry is text.
          const entry = fmt === 'pdf'
            ? new Uint8Array(Array.from(content)).buffer
            : content;
          zip.file(`${title}_${date}.${ext}`, entry);
          formatFileCount++;
        }

        // Add only bytes that passed the PDF media preflight. The filename
        // counter is monotonic for this ZIP and never trusts batch-local or
        // duplicate source indices.
        let addedImages = 0;
        let mediaFileCounter = 0;
        if (pdfMediaCheck && pdfMediaCheck.images) {
          for (const img of pdfMediaCheck.images) {
            mediaFileCounter++;
            const ext = img.type === 'image/png' ? 'png' : 'jpg';
            const imgName = `image_${String(mediaFileCounter).padStart(3, '0')}.${ext}`;
            zip.file(`images/${imgName}`, img.bytes);
            addedImages++;
          }
        }

        // Add audio
        let addedAudio = 0;
        if (fetchedAudio) {
          const companionName = conversation.metadata?.companionName || 'AI';
          for (const aud of fetchedAudio) {
            if (aud.error) continue;
            const audName = kindroidV2
              ? `audio_${String(aud.index + 1).padStart(3, '0')}.mp3`
              : `${companionName}_audio_${String(aud.index + 1).padStart(3, '0')}.mp3`;
            const base64Data = aud.base64.split(',')[1];
            if (base64Data) {
              zip.file(`audio/${audName}`, base64Data, { base64: true });
              addedAudio++;
            }
          }
          if (kindroidV2) zip.file('audio/receipt.txt', kindroidAudioReceipt(fetchedAudio));
        }

        const zipBlob = await zip.generateAsync({ type: 'blob' });
        // Packaging is local, but it is still an awaited stage before either
        // cloud upload or local delivery. Keep the ZIP bound to the original
        // source unless the pre-extraction partial-capture exception applies.
        if (!sourceDrifted) await assertSourceStillBound(snapshot);
        const zipFilename = `${title}_${date}_bulk_export.zip`;

        // Summary derives from the ACTUAL zip inventory just built.
        const parts = [`${formatFileCount} format${formatFileCount === 1 ? '' : 's'}`];
        if (addedImages > 0) parts.push(`${addedImages} image(s)`);
        if (addedAudio > 0) parts.push(`${addedAudio} audio file(s)`);
        else if (kindroidV2 && fetchedAudio) parts.push('audio receipt');
        if (pdfMediaCheck && pdfMediaCheck.skips.length > 0) {
          parts.push(`${pdfMediaCheck.skips.length} media skipped`);
        }
        const summary = parts.join(' + ');

        // Cloud upload or local download
        if (snapshot.destination === 'gdrive') {
          await uploadZipToGDrive(zipBlob, zipFilename, snapshot.cloud.gdriveFolderId);
          showExportResult(`✓ ZIP saved to Google Drive — ${summary}!`, normalized, sourceDrifted);
        } else if (snapshot.destination === 'dropbox') {
          await uploadZipToDropbox(zipBlob, zipFilename, snapshot.cloud.dropboxFolderPath);
          showExportResult(`✓ ZIP saved to Dropbox — ${summary}!`, normalized, sourceDrifted);
        } else {
          // Standard download
          const zipUrl = URL.createObjectURL(zipBlob);
          const a = document.createElement('a');
          a.href = zipUrl;
          a.download = zipFilename;
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          setTimeout(() => {
            document.body.removeChild(a);
            URL.revokeObjectURL(zipUrl);
          }, 1000);
          showExportResult(`Bulk ZIP downloaded — ${summary}!`, normalized, sourceDrifted);
        }
      } catch (err) {
        console.error('Bulk export error:', err);
        showStatus(`Bulk export failed: ${err.message}`, 'error');
      }
      return;
    }

    const filename = generateFilename(conversation, snapshot.format,
      { threadName: snapshot.threadName, diaryMode: snapshot.toggles.diaryMode });

    // Use the same explicit occurrence records and bounded validation pipeline
    // as direct/bulk PDF. This keeps standard HTML/Markdown media scoped and
    // preserves a truthful partial receipt for skipped media.
    const includeImages = snapshot.toggles.includeImages;
    const mediaRecords = includeImages ? collectPdfMediaRecords(conversation) : [];
    let mediaCheck = null;

    // Check for audio to bundle (Kindroid only, opt-in)
    const includeAudio = snapshot.toggles.includeAudio;
    const audioUrls = [];
    if (includeAudio && conversation.metadata?.audioFiles) {
      for (const audio of conversation.metadata.audioFiles) {
        if (audio.src) audioUrls.push(audio.src);
      }
    }

    // Fetch images BEFORE formatting (HTML needs base64 for embedding).
    // Bound to the FROZEN source tab (RUNTIME-02): the active tab is never
    // re-queried here. On drift the captured messages stay usable and media
    // is skipped instead of being pulled from a different page (RUNTIME-04).
    let fetchedImages = sourceDrifted ? sourceDriftMediaRecords(mediaRecords) : null;
    if (!sourceDrifted && mediaRecords.length > 0) {
      fetchedImages = await fetchPdfMediaRecords(snapshot, mediaRecords);
      await assertSourceStillBound(snapshot);
      mediaCheck = CinderACEPdfExport.preflightMedia(fetchedImages);
    }
    if (sourceDrifted && mediaRecords.length > 0) {
      mediaCheck = CinderACEPdfExport.preflightMedia(fetchedImages);
    }

    const formatImages = attachCompanionMediaNames(mediaCheck,
      formatterImageOccurrences(mediaRecords, fetchedImages));

    // Fetch audio directly from popup (extension has host_permissions, bypasses CORS)
    let fetchedAudio = null;
    if (!sourceDrifted && includeAudio && (audioUrls.length > 0 || (kindroidV2 && kindroidAudioFailures.length > 0))) {
      showStatus(`Fetching ${audioUrls.length} audio file(s)...`);
      if (kindroidV2) {
        fetchedAudio = await fetchKindroidV2AudioRecords(snapshot, conversation.metadata?.audioFiles,
          kindroidAudioBindings, kindroidAudioFailures);
        addKindroidAudioWarnings(normalized, conversation, fetchedAudio);
      } else try {
        fetchedAudio = await Promise.all(audioUrls.map(async (url, index) => {
          try {
            const response = await fetch(url, { credentials: 'omit' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            return await new Promise((resolve) => {
              const reader = new FileReader();
              reader.onloadend = () => resolve({
                index,
                base64: reader.result,
                type: blob.type || 'audio/mpeg',
                size: blob.size
              });
              reader.readAsDataURL(blob);
            });
          } catch (err) {
            return { index, error: err.message };
          }
        }));
      } catch (e) {
        console.warn('Audio fetch failed:', e);
      }
      await assertSourceStillBound(snapshot);
    }

    // Format conversation (pass fetched images for HTML embedding)
    const formatted = formatConversation(conversation, snapshot.format, formatImages, snapshotOverrides);

    if ((mediaCheck && mediaCheck.images.length > 0) || (fetchedAudio && fetchedAudio.length > 0)) {
      // ZIP bundle: conversation file + images + audio
      showStatus('Packaging ZIP...');

      try {
        const zip = new JSZip();
        zip.file(filename, formatted);

        let addedImages = 0;
        let mediaFileCounter = 0;
        // Only add media that passed the exact same PDF MIME, signature,
        // encoded-size, byte-size, and pixel-dimension preflight. Never put
        // an unchecked response into the ZIP as a claimed image.
        if (mediaCheck && mediaCheck.images) {
          for (const img of mediaCheck.images) {
            mediaFileCounter++;
            const ext = img.type === 'image/png' ? 'png' : 'jpg';
            const imgName = `image_${String(mediaFileCounter).padStart(3, '0')}.${ext}`;
            zip.file(`images/${imgName}`, img.bytes);
            addedImages++;
          }
        }
        let addedAudio = 0;
        if (fetchedAudio) {
          const companionName = conversation.metadata?.companionName || 'AI';
          for (const aud of fetchedAudio) {
            if (aud.error) continue;
          const audName = kindroidV2
            ? `audio_${String(aud.index + 1).padStart(3, '0')}.mp3`
            : `${companionName}_audio_${String(aud.index + 1).padStart(3, '0')}.mp3`;
            const base64Data = aud.base64.split(',')[1];
            if (base64Data) {
              zip.file(`audio/${audName}`, base64Data, { base64: true });
              addedAudio++;
            }
          }
          if (kindroidV2) zip.file('audio/receipt.txt', kindroidAudioReceipt(fetchedAudio));
        }

        const zipBlob = await zip.generateAsync({ type: 'blob' });
        if (!sourceDrifted) await assertSourceStillBound(snapshot);
        const zipSuffix = kindroidV2 ? '_with_audio' :
                          addedImages > 0 && addedAudio > 0 ? '_with_media' :
                          addedAudio > 0 ? '_with_audio' : '_with_images';
        const zipFilename = filename.replace(/\.[^.]+$/, '') + zipSuffix + '.zip';
        const zipUrl = URL.createObjectURL(zipBlob);

        const a = document.createElement('a');
        a.href = zipUrl;
        a.download = zipFilename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          document.body.removeChild(a);
          URL.revokeObjectURL(zipUrl);
        }, 1000);

        const parts = [];
        if (addedImages > 0) parts.push(`${addedImages} image(s)`);
        if (addedAudio > 0) parts.push(`${addedAudio} audio file(s)`);
        else if (kindroidV2 && fetchedAudio) parts.push('audio receipt');
        showExportResult(`ZIP downloaded with ${parts.join(' + ')}${pdfMediaSkippedNotice(mediaCheck)}!`, normalized, sourceDrifted);
      } catch (imgErr) {
        console.error('Image bundling error:', imgErr);
        showStatus('Media bundling failed; no export was delivered: ' + imgErr.message, 'error');
      }
    } else {
      downloadFile(formatted, filename);
      showExportResult('Conversation downloaded!' + pdfMediaSkippedNotice(mediaCheck), normalized, sourceDrifted);
    }
  } catch (error) {
    console.error('Export error:', error);
    showStatus(`Error: ${error.message}`, 'error');
  } finally {
    // ACE-02 (RUNTIME-03): the guard is released on every path — success,
    // early return or error.
    exportInFlight = false;
  }
}

// Handle selfies/photos export (Kindroid + Nomi)
async function handleSelfiesExport() {
  const isNomi = currentState.platform === 'nomi';
  const isKindroidV2 = currentState.platform === 'kindroid' && /\/v2\/chat\//i.test(currentState.tabUrl || '');
  const label = isNomi ? 'photo' : isKindroidV2 ? 'image' : 'selfie';
  showStatus(`Scanning ${label}s page...`);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined || tab.id === null) {
      showStatus('No active tab found to export from.', 'error');
      return;
    }

    let sourceSnapshot = null;
    let kindroidGallerySignature = '';
    if (isNomi) {
      sourceSnapshot = CinderACEExportCore.freezeExportSnapshot({
        tab: { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' },
        settings: {
          platform: currentState.platform,
          format: 'photo-album-zip',
          names: { user: currentState.user, ai: currentState.ai }
        }
      });
      if (!sourceSnapshot.tab.url || !/\/photo-album(?:[/?#]|$)/i.test(sourceSnapshot.tab.url)) {
        showStatus('Open a Nomi photo album page before exporting photos.', 'error');
        return;
      }
      await assertSourceStillBound(sourceSnapshot);
    } else if (isKindroidV2) {
      const context = await chrome.tabs.sendMessage(tab.id, { command: 'GET_KINDROID_V2_CONTEXT' });
      if (tab.url !== currentState.tabUrl || context?.view !== 'images' || !context.stateSignature) {
        showStatus('Select the Images category in the visible Kindroid gallery before exporting.', 'error');
        return;
      }
      sourceSnapshot = CinderACEExportCore.freezeExportSnapshot({
        tab: { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' },
        settings: {
          platform: 'kindroid', format: 'photo-album-zip',
          names: { user: currentState.user, ai: currentState.ai }
        }
      });
      kindroidGallerySignature = context.stateSignature;
      await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');
    } else if (currentState.platform === 'kindroid' && !tab.url?.includes('/selfies')) {
      showStatus('Open the Kindroid Images gallery or legacy selfies page before exporting.', 'error');
      return;
    }

    // Send platform-appropriate extraction command
    const command = isNomi ? 'EXTRACT_PHOTOS' : 'EXTRACT_SELFIES';
    const response = await chrome.tabs.sendMessage(tab.id, { command });
    if (sourceSnapshot) await assertSourceStillBound(sourceSnapshot);
    if (isKindroidV2) await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');
    const result = response?.data || response;

    if (result?.error) {
      showStatus(result.error, 'error');
      return;
    }

    // Normalize — Kindroid returns .selfies, Nomi returns .photos
    const items = result.selfies || result.photos || [];
    if (items.length === 0) {
      showStatus(`No ${label}s found on this page`, 'error');
      return;
    }

    const totalImages = items.length;
    showStatus(`Found ${totalImages} ${label}(s). Fetching images...`);

    // Fetch images — Nomi needs authenticated fetch via content script,
    // Kindroid can fetch directly from popup
    let fetchedImages;
    if (isNomi || isKindroidV2) {
      const mediaLimits = CinderACEMediaFetch.defaults;
      const records = items.map((item, index) => ({
        ...item,
        index: Number.isInteger(item.index) ? item.index : index,
        occurrenceId: typeof item.occurrenceId === 'string' && item.occurrenceId
          ? item.occurrenceId : `${isNomi ? 'nomi-album' : 'kindroid-gallery'}-${index}`
      }));
      if (sourceSnapshot) await assertSourceStillBound(sourceSnapshot);
      if (isKindroidV2) await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');
      const imgResponse = await chrome.tabs.sendMessage(tab.id, {
        command: 'FETCH_IMAGES',
        records: records.slice(0, mediaLimits.maxUrls),
        maxUrls: mediaLimits.maxUrls,
        maxConcurrency: mediaLimits.maxConcurrency,
        maxBytes: mediaLimits.maxBytes,
        maxTotalBytes: mediaLimits.maxTotalBytes,
        maxWidth: mediaLimits.maxWidth,
        maxHeight: mediaLimits.maxHeight,
        maxPixels: mediaLimits.maxPixels
      });
      if (sourceSnapshot) await assertSourceStillBound(sourceSnapshot);
      if (isKindroidV2) await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');
      if (imgResponse?.error) throw new Error(`Photo media fetch failed: ${imgResponse.error}`);
      const responseImages = Array.isArray(imgResponse?.images) ? imgResponse.images : [];
      const byOccurrence = new Map(responseImages
        .filter(img => img && typeof img.occurrenceId === 'string')
        .map(img => [img.occurrenceId, img]));
      fetchedImages = records.map((record, recordIndex) => {
        if (recordIndex >= mediaLimits.maxUrls) {
          return {
            ...record,
            photoType: record.type || 'photo',
            error: 'Photo occurrence skipped: media URL limit exceeded.'
          };
        }
        const img = byOccurrence.get(record.occurrenceId);
        const fetched = img ? { ...record, ...img } : {
          ...record,
          error: 'The image bridge returned no result for this photo occurrence.'
        };
        const dataUrl = typeof fetched.base64 === 'string' ? fetched.base64 : '';
        const dataMatch = dataUrl.match(/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]*={0,2})$/i);
        if (!fetched.error && !dataMatch) {
          fetched.error = 'The photo occurrence did not return PNG or JPEG data.';
        } else if (!fetched.error) {
          try {
            const mimeType = dataMatch[1].toLowerCase();
            const responseType = String(fetched.type || '').toLowerCase().split(';')[0];
            if (responseType && responseType !== mimeType) {
              throw new Error('image MIME does not match returned data');
            }
            const bytes = Uint8Array.from(atob(dataMatch[2]), character => character.charCodeAt(0));
            CinderACEMediaFetch.validateImageBytes(bytes, mimeType, mediaLimits);
          } catch (error) {
            fetched.error = `Photo occurrence validation failed: ${error.message}`;
          }
        }
        fetched.index = record.index;
        fetched.occurrenceId = record.occurrenceId;
        fetched.alt = record.alt || '';
        fetched.photoType = record.type || 'photo';
        fetched.url = record.url || '';
        return fetched;
      });
    } else {
      fetchedImages = await Promise.all(items.map(async (selfie, index) => {
        try {
          const resp = await fetch(selfie.url, { credentials: 'omit' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve({
              index,
              base64: reader.result,
              type: blob.type || 'image/jpeg',
              size: blob.size,
              prompt: selfie.prompt,
              timestamp: selfie.timestamp,
              url: selfie.url
            });
            reader.readAsDataURL(blob);
          });
        } catch (err) {
          return { index, error: err.message, prompt: selfie.prompt, url: selfie.url };
        }
      }));
    }

    if (isKindroidV2) await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');

    // Build ZIP
    showStatus('Packaging ZIP...');
    const zip = new JSZip();
    const companionName = sourceSnapshot
      ? (sourceSnapshot.names.ai || (isNomi ? 'Nomi' : 'Kindroid'))
      : (currentState.ai || 'Kindroid');
    let addedCount = 0;

    for (const img of fetchedImages) {
      if (img.error) continue;
      const ext = img.type === 'image/png' ? 'png' :
                  img.type === 'image/webp' ? 'webp' : 'jpg';
      const imgName = `${companionName}_${label}_${String((img.index ?? addedCount) + 1).padStart(3, '0')}.${ext}`;
      const base64Data = img.base64.split(',')[1];
      if (base64Data) {
        zip.file(`images/${imgName}`, base64Data, { base64: true });
        addedCount++;
      }
    }

    const skippedCount = fetchedImages.filter(img => img.error).length;
    if (addedCount === 0) {
      showStatus(`No ${label} files could be added. ${skippedCount} occurrence(s) failed or were skipped; no ZIP was created.`, 'error');
      return;
    }

    // Build manifest.json
    const manifest = {
      companion: companionName,
      exportedAt: new Date().toISOString(),
      platform: sourceSnapshot?.platform || currentState.platform,
      totalImages: addedCount,
      galleryCoverage: result.metadata?.galleryCoverage || null,
      warnings: Array.isArray(result.metadata?.warnings) ? result.metadata.warnings : [],
      images: fetchedImages.map((img, i) => {
        const ext = img.type === 'image/png' ? 'png' :
                    img.type === 'image/webp' ? 'webp' : 'jpg';
        const photoIndex = Number.isInteger(img.index) ? img.index + 1 : i + 1;
        return {
          index: photoIndex,
          occurrenceId: (isNomi || isKindroidV2) ? img.occurrenceId : undefined,
          filename: img.error ? null : `images/${companionName}_${label}_${String(photoIndex).padStart(3, '0')}.${ext}`,
          alt: img.alt || img.prompt || '',
          photoType: img.photoType || 'selfie',
          timestamp: img.timestamp || '',
          originalUrl: img.url || '',
          error: img.error || null
        };
      })
    };
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    // Build gallery.md
    const galleryTitle = isNomi ? 'Photo Album' : isKindroidV2 ? 'Images Gallery' : 'Selfie Gallery';
    let gallery = `# ${companionName}'s ${galleryTitle}\n\n`;
    gallery += `**Total:** ${addedCount} ${label}(s)  \n`;
    gallery += `**Exported:** ${new Date().toISOString()}  \n`;
    gallery += `**Platform:** ${isNomi ? 'Nomi' : 'Kindroid'}  \n\n`;
    gallery += `---\n\n`;

    for (const img of fetchedImages) {
      if (img.error) continue;
      const num = (img.index ?? fetchedImages.indexOf(img)) + 1;
      const ext = img.type === 'image/png' ? 'png' :
                  img.type === 'image/webp' ? 'webp' : 'jpg';
      const filename = `${companionName}_${label}_${String(num).padStart(3, '0')}.${ext}`;
      gallery += `## ${label.charAt(0).toUpperCase() + label.slice(1)} ${num}\n\n`;
      gallery += `![${companionName} ${label} ${num}](images/${filename})\n\n`;
      if (img.alt || img.prompt) {
        gallery += `**Description:** ${img.alt || img.prompt}\n\n`;
      }
      if (img.photoType && img.photoType !== 'photo') {
        gallery += `**Type:** ${img.photoType}\n\n`;
      }
      if (img.timestamp) {
        gallery += `**Date:** ${img.timestamp}\n\n`;
      }
      gallery += `---\n\n`;
    }
    zip.file('gallery.md', gallery);

    // Download ZIP
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    if (sourceSnapshot) await assertSourceStillBound(sourceSnapshot);
    if (isKindroidV2) await assertKindroidGalleryStillBound(sourceSnapshot, kindroidGallerySignature, 'images');
    const date = new Date().toISOString().split('T')[0];
    const zipFilename = `${companionName}_${label}s_${date}.zip`;
    const zipUrl = URL.createObjectURL(zipBlob);

    const a = document.createElement('a');
    a.href = zipUrl;
    a.download = zipFilename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(zipUrl);
    }, 1000);

    showStatus(
      `Downloaded ${addedCount} ${label}(s) with gallery!` +
      (skippedCount ? ` Warning: ${skippedCount} item(s) were skipped; see manifest.json.` : '') +
      (isKindroidV2 ? ' This ZIP includes currently rendered gallery cards only; full gallery coverage is unverified.' : ''),
      skippedCount || isKindroidV2 ? 'info' : 'success'
    );
  } catch (error) {
    console.error(`${label}s export error:`, error);
    showStatus(`Error: ${error.message}`, 'error');
  }
}

// Handle videos export (Kindroid)
async function handleVideosExport() {
  if (currentState.platform === 'nomi') {
    showStatus('Nomi video export is not currently supported.', 'error');
    return;
  }
  showStatus('Scanning for videos...');

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const isKindroidV2 = currentState.platform === 'kindroid' && /\/v2\/chat\//i.test(tab?.url || '');
    let sourceSnapshot = null;
    let galleryRootIdentity = '';
    let galleryStateSignature = '';
    let expectedV2View = '';
    if (isKindroidV2) {
      const context = await chrome.tabs.sendMessage(tab.id, { command: 'GET_KINDROID_V2_CONTEXT' });
      if (tab.url !== currentState.tabUrl || !['videos', 'video-detail'].includes(context?.view) || !context.galleryRootIdentity) {
        showStatus('Select Videos or open one video in the visible Kindroid gallery before exporting.', 'error');
        return;
      }
      expectedV2View = context.view;
      galleryRootIdentity = context.galleryRootIdentity;
      galleryStateSignature = context.stateSignature || '';
      sourceSnapshot = CinderACEExportCore.freezeExportSnapshot({
        tab: { id: tab.id, windowId: tab.windowId, url: tab.url || '', title: tab.title || '' },
        settings: { platform: 'kindroid', format: 'video-gallery-zip', names: { user: currentState.user, ai: currentState.ai } }
      });
      await assertSourceStillBound(sourceSnapshot);
    }

    const response = await chrome.tabs.sendMessage(tab.id, {
      command: 'EXTRACT_VIDEOS'
    });
    const result = response?.data || response;
    if (result?.error) {
      showStatus(result.error, 'error');
      return;
    }
    if (isKindroidV2 && result.metadata?.warnings?.some(warning => /trusted user input/.test(warning))) {
      showStatus('Video export stopped after page interaction; no files were packaged.', 'error');
      return;
    }

    const assertV2VideoGalleryStillBound = async () => {
      await assertSourceStillBound(sourceSnapshot);
      const context = await chrome.tabs.sendMessage(tab.id, { command: 'GET_KINDROID_V2_CONTEXT' });
      const expectedView = expectedV2View === 'video-detail' ? 'video-detail' : 'videos';
      if (context?.isV2 !== true || context.galleryRootIdentity !== galleryRootIdentity || context.view !== expectedView ||
          !galleryStateSignature || context.stateSignature !== galleryStateSignature) {
        throw sourceDriftError();
      }
    };
    if (isKindroidV2) await assertV2VideoGalleryStillBound();

    const videos = result.videos || [];
    if (videos.length === 0) {
      if (isKindroidV2 && result.metadata?.warnings?.some(warning => /trusted user input/.test(warning))) {
        showStatus('Video export stopped after page interaction; no files were packaged.', 'error');
        return;
      }
      showStatus('No videos found. Make sure the Videos tab is active.', 'error');
      return;
    }

    showStatus(`Found ${videos.length} video(s). Fetching...`);

    // Fetch videos directly from popup (extension has host_permissions, bypasses CORS)
    // Do NOT use content script — storage.kindroid.ai returns Access-Control-Allow-Origin: *
    // which conflicts with credentials: include
    const allowedV2AssetUrl = rawUrl => {
      try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' && (parsed.hostname === 'kindroid.ai' || parsed.hostname.endsWith('.kindroid.ai'));
      } catch (error) { return false; }
    };
    const fetchedVideos = await Promise.all(videos.map(async (vid, index) => {
      if (vid.captureError || !vid.url) return { index, error: vid.captureError || 'No video source was exposed.', url: vid.url || '' };
      if (isKindroidV2 && !allowedV2AssetUrl(vid.url)) return { index, error: 'Unsupported Kindroid video source.', url: '' };
      try {
        const resp = await fetch(vid.url, { credentials: 'omit' });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        return await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve({
            index,
            base64: reader.result,
            type: blob.type || 'video/mp4',
            size: blob.size,
            url: vid.url
          });
          reader.readAsDataURL(blob);
        });
      } catch (err) {
        return { index, error: err.message, url: vid.url };
      }
    }));

    // Also fetch poster thumbnails directly
    const posterRecords = videos.map((video, index) => ({ index, url: video.poster || '' })).filter(record => record.url);
    let fetchedPosters = [];
    if (posterRecords.length > 0) {
      fetchedPosters = await Promise.all(posterRecords.map(async record => {
        if (isKindroidV2 && !allowedV2AssetUrl(record.url)) return { index: record.index, error: 'Unsupported Kindroid poster source.' };
        try {
          const resp = await fetch(record.url, { credentials: 'omit' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve({
              index: record.index,
              base64: reader.result,
              type: blob.type || 'image/jpeg',
              size: blob.size,
              url: record.url
            });
            reader.readAsDataURL(blob);
          });
        } catch (err) {
          return { index: record.index, error: err.message, url: record.url };
        }
      }));
    }

    if (isKindroidV2) await assertV2VideoGalleryStillBound();

    // Build ZIP
    showStatus('Packaging ZIP...');
    const zip = new JSZip();
    const companionName = sourceSnapshot
      ? (sourceSnapshot.names.ai || 'Kindroid')
      : (currentState.ai || 'Kindroid');
    let addedCount = 0;

    for (const vid of fetchedVideos) {
      if (vid.error) continue;
      const origVid = videos[vid.index] || {};
      const ext = origVid.ext || 'mp4';
      const typeLabel = origVid.type === 'video_selfie' ? 'videoselfie' : 'video';
      const vidName = `${companionName}_${typeLabel}_${String((vid.index ?? addedCount) + 1).padStart(3, '0')}.${ext}`;
      const base64Data = vid.base64.split(',')[1];
      if (base64Data) {
        zip.file(`videos/${vidName}`, base64Data, { base64: true });
        addedCount++;
      }
    }

    // Add poster thumbnails
    let posterCount = 0;
    for (const poster of fetchedPosters) {
      if (poster.error) continue;
      const ext = poster.type === 'image/png' ? 'png' :
                  poster.type === 'image/webp' ? 'webp' : 'jpg';
      const posterName = `${companionName}_video_${String((poster.index ?? posterCount) + 1).padStart(3, '0')}_thumb.${ext}`;
      const base64Data = poster.base64.split(',')[1];
      if (base64Data) {
        zip.file(`thumbnails/${posterName}`, base64Data, { base64: true });
        posterCount++;
      }
    }
    const skippedVideoCount = fetchedVideos.filter(video => video.error).length;
    if (isKindroidV2 && addedCount === 0) {
      showStatus(`No Kindroid video file could be added. ${skippedVideoCount} video(s) failed or were skipped; no ZIP was created.`, 'error');
      return;
    }

    // Build manifest
    const fetchedVideoByIndex = new Map(fetchedVideos.map(item => [item.index, item]));
    const fetchedPosterByIndex = new Map(fetchedPosters.map(item => [item.index, item]));
    const manifest = {
      companion: companionName,
      exportedAt: new Date().toISOString(),
      platform: sourceSnapshot?.platform || currentState.platform,
      totalVideos: addedCount,
      totalThumbnails: posterCount,
      scope: result.metadata?.scope || 'legacy-gallery',
      galleryCoverage: result.metadata?.galleryCoverage || null,
      warnings: Array.isArray(result.metadata?.warnings) ? result.metadata.warnings : [],
      videos: videos.map((vid, i) => {
        const ext = vid.ext || 'mp4';
        const typeLabel = vid.type === 'video_selfie' ? 'videoselfie' : 'video';
        const fetchedVideo = fetchedVideoByIndex.get(i);
        const fetchedPoster = fetchedPosterByIndex.get(i);
        const posterExt = fetchedPoster?.type === 'image/png' ? 'png' : fetchedPoster?.type === 'image/webp' ? 'webp' : 'jpg';
        return {
          index: i + 1,
          filename: fetchedVideo?.error ? null : `videos/${companionName}_${typeLabel}_${String(i + 1).padStart(3, '0')}.${ext}`,
          contentType: vid.type || 'video',
          occurrenceId: vid.occurrenceId || undefined,
          thumbnail: !fetchedPoster || fetchedPoster.error ? null : `thumbnails/${companionName}_video_${String(i + 1).padStart(3, '0')}_thumb.${posterExt}`,
          timestamp: vid.timestamp || '',
          duration: vid.duration || 0,
          dimensions: `${vid.width}x${vid.height}`,
          originalUrl: vid.url || '',
          error: fetchedVideo?.error || null
        };
      })
    };
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));

    // Download ZIP
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    if (isKindroidV2) await assertV2VideoGalleryStillBound();
    const date = new Date().toISOString().split('T')[0];
    const zipFilename = `${companionName}_videos_${date}.zip`;
    const zipUrl = URL.createObjectURL(zipBlob);

    const a = document.createElement('a');
    a.href = zipUrl;
    a.download = zipFilename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(zipUrl);
    }, 1000);

    showStatus(`Downloaded ${addedCount} video(s)${posterCount ? ` with ${posterCount} thumbnail(s)` : ''}!` +
      (skippedVideoCount ? ` Warning: ${skippedVideoCount} video(s) were skipped; see manifest.json.` : '') +
      (isKindroidV2 ? ' Only loaded gallery cards were scanned; full gallery coverage is unverified.' : ''),
      skippedVideoCount || isKindroidV2 ? 'info' : 'success');
  } catch (error) {
    console.error('Videos export error:', error);
    showStatus(`Error: ${error.message}`, 'error');
  }
}

// Handle voice calls export — Kindroid only
async function handleVoiceCallsExport() {
  if (currentState.platform !== 'kindroid') {
    showStatus('Voice call export is only available for Kindroid', 'error');
    return;
  }
  return handleExport({ voiceCallsOnly: true });
}

// Format raw conversation data into the selected output format
function resolveConversationTitle(conversation, overrides = {}, fallbackTitle = 'Untitled Conversation') {
  const metadata = conversation?.metadata || {};
  const customTitle = overrides.threadName !== undefined ? overrides.threadName : currentState.threadName;
  if (typeof customTitle === 'string' && customTitle.trim()) return customTitle.trim();
  const capturedTitle = typeof metadata.title === 'string' ? metadata.title.trim() : '';
  const genericUntitled = !capturedTitle || /^untitled(?:\s+conversation)?$/i.test(capturedTitle);
  if (!genericUntitled) return capturedTitle;
  const platform = overrides.platform !== undefined ? overrides.platform : metadata.platform;
  if (platform === 'kindroid') {
    const candidates = [metadata.companionName,
      conversation?.messages?.find(message => message?.role === 'assistant' && message.senderName)?.senderName,
      overrides.ai];
    const genericNames = new Set(['ai', 'assistant', 'kindroid', 'unknown']);
    const kinName = candidates.find(name => typeof name === 'string' && name.trim() &&
      !genericNames.has(name.trim().toLowerCase()));
    if (kinName) return kinName.trim();
  }
  return capturedTitle || fallbackTitle;
}

function voiceCallsResultToConversation(response, snapshot) {
  const result = response?.data || response;
  if (result?.error) return { error: result.error };
  const voiceCalls = Array.isArray(result?.voiceCalls) ? result.voiceCalls : [];
  if (voiceCalls.length === 0) {
    return { error: result?.metadata?.warnings?.some(warning => /trusted user input/.test(warning))
      ? 'Voice-call export stopped after page interaction; no transcript file was created.'
      : 'No readable full voice-call transcripts were captured from this view.' };
  }
  const metadata = Object.assign({}, result.metadata || {}, {
    platform: 'kindroid',
    companionName: result.metadata?.companionName || snapshot.names.ai || 'Kindroid',
    userName: result.metadata?.userName || snapshot.names.user || 'User'
  });
  delete metadata.scope;
  delete metadata.recapSequenceVerified;
  delete metadata.totalVoiceCalls;
  delete metadata.transcriptsCaptured;
  delete metadata.loadedRecapCards;
  delete metadata.contentType;
  const messages = voiceCalls.map(call => {
    const { recapIdentity, recapIndex, ...publicCall } = call;
    return publicCall;
  });
  return { platform: 'kindroid', metadata, messages };
}

function formatConversation(conversation, format, fetchedImages, overrides) {
  // ACE-02: `overrides` carries the frozen export snapshot's settings so
  // formatting decisions bind to what was frozen at export start. When absent
  // (legacy callers) the live currentState/elements are used as before.
  const o = overrides || {};
  const { metadata = {}, messages = [] } = conversation;
  const title = resolveConversationTitle(conversation, o);
  // A frozen export override is authoritative. Metadata may come from a
  // stale envelope and must never select a theme for a different platform.
  const platform = (o.platform !== undefined ? o.platform : metadata.platform) || currentState.platform || 'unknown';
  const date = metadata.date || new Date().toISOString();
  const isDiaryMode = (o.diaryMode !== undefined ? o.diaryMode : elements.diaryModeCheckbox?.checked) && metadata.contentType === 'diary';

  if (isDiaryMode) {
    switch (format) {
      case 'json':
        return formatDiaryAsJSON(messages, metadata, o);
      case 'html':
        return formatDiaryAsHTML(messages, metadata, o);
      case 'txt':
        return formatDiaryAsText(messages, metadata, o);
      case 'markdown':
      default:
        return formatDiaryAsMarkdown(messages, metadata, o);
    }
  }

  // Memory content always uses structured format
  if (metadata.contentType === 'memory') {
    switch (format) {
      case 'json':
        return formatMemoryAsJSON(messages, metadata, o);
      case 'html':
        return formatMemoryAsHTML(messages, metadata, o);
      case 'txt':
        return formatMemoryAsText(messages, metadata, o);
      case 'markdown':
      default:
        return formatMemoryAsMarkdown(messages, metadata, o);
    }
  }

  switch (format) {
    case 'markdown':
      return formatAsMarkdown(messages, metadata, title, date, platform, o, fetchedImages);
    case 'json':
      return formatAsJSON(messages, metadata, title, date, platform, o);
    case 'jsonl':
      return formatAsJSONL(messages, metadata, title, date, platform, o);
    case 'jsonl-clean':
      return formatAsJSONL(messages, metadata, title, date, platform, Object.assign({}, o, { noThinking: true }));
    case 'html':
      return formatAsHTML(messages, metadata, title, date, platform, fetchedImages, o);
    case 'txt':
    default:
      return formatAsText(messages, title, date, platform, o);
  }
}

function formatAsMarkdown(messages, metadata, title, date, platform, overrides, fetchedImages) {
  const userName = (overrides && overrides.user) || currentState.user || 'User';
  const aiName = (overrides && overrides.ai) || currentState.ai || 'Assistant';

  let md = `# ${title}\n\n`;
  md += `**Platform:** ${platform}  \n`;
  md += `**Date:** ${date}  \n`;
  if (metadata.model) md += `**Model:** ${metadata.model}  \n`;
  md += `\n---\n\n`;

  let imgCounter = 0;
  for (const [messageIndex, msg] of messages.entries()) {
    const rawRole = (msg.role || msg.sender || 'unknown').toLowerCase();
    const displayName = rawRole === 'user' ? userName : aiName;
    md += `## ${displayName}\n\n`;

    // Render thinking block if present
    if (msg.thinking) {
      md += `<details>\n<summary>💭 Thinking</summary>\n\n${msg.thinking}\n\n</details>\n\n`;
    }

    // Render research block if present (Perplexity search agent logs, Grok web/X results)
    if (msg.research) {
      md += `<details>\n<summary>🔍 Research</summary>\n\n${msg.research}\n\n</details>\n\n`;
    }

    // Render user attachments if present
    if (msg.attachments && msg.attachments.length > 0) {
      md += `**Attachments:**\n`;
      for (const att of msg.attachments) {
        if (att.type === 'image') {
          md += `- 🖼️ Image: \`${att.name || 'image'}\`\n`;
        } else if (att.extractedContent) {
          md += `<details>\n<summary>📎 ${att.name || att.type || 'file'} (${att.size ? (att.size / 1024).toFixed(1) + 'KB' : 'text'})</summary>\n\n\`\`\`\n${att.extractedContent}\n\`\`\`\n\n</details>\n`;
        } else {
          md += `- 📎 ${att.name || att.type || 'file'}\n`;
        }
      }
      md += `\n`;
    }

    // Render images (generated or user-uploaded)
    if (msg.images && msg.images.length > 0) {
      for (let attachmentIndex = 0; attachmentIndex < msg.images.length; attachmentIndex++) {
        const img = msg.images[attachmentIndex];
        imgCounter++;
        const fetched = formatterImageForOccurrence(fetchedImages, messageIndex, attachmentIndex) ||
          (fetchedImages && fetchedImages[imgCounter - 1]);
        if (fetchedImages && (!fetched || fetched.error)) {
          md += `- 🖼️ Image skipped: ${fetched?.error || 'media was not validated'}\n`;
          continue;
        }
        const isUpload = img.type === 'uploaded';
        const label = isUpload
          ? (img.name || `Uploaded Image ${imgCounter}`)
          : `Generated Image ${imgCounter}`;
        // Detect extension from URL, name, or MIME type
        let ext = 'png';
        const src = img.url || img.name || img.type || '';
        if (/\.jpe?g|image\/jpeg/i.test(src)) ext = 'jpg';
        else if (/\.gif|image\/gif/i.test(src)) ext = 'gif';
        else if (/\.webp|image\/webp/i.test(src)) ext = 'webp';
        md += `![${label}](${fetched?.companionName || `images/image_${String(imgCounter).padStart(3, '0')}.${ext}`})\n\n`;
      }
    }

    md += `${msg.content || msg.text || ''}\n\n`;
  }

  return md;
}

function formatAsText(messages, title, date, platform, overrides) {
  const userName = (overrides && overrides.user) || currentState.user || 'User';
  const aiName = (overrides && overrides.ai) || currentState.ai || 'Assistant';

  let txt = `${title}\nPlatform: ${platform}\nDate: ${date}\n`;
  txt += '='.repeat(50) + '\n\n';

  for (const msg of messages) {
    const rawRole = (msg.role || msg.sender || 'unknown').toLowerCase();
    const displayName = rawRole === 'user' ? userName : aiName;
    txt += `[${displayName}]\n`;

    if (msg.thinking) {
      txt += `--- Thinking ---\n${msg.thinking}\n--- End Thinking ---\n\n`;
    }

    if (msg.research) {
      txt += `--- Research ---\n${msg.research}\n--- End Research ---\n\n`;
    }

    // Render user attachments
    if (msg.attachments && msg.attachments.length > 0) {
      txt += `--- Attachments ---\n`;
      for (const att of msg.attachments) {
        if (att.type === 'image') {
          txt += `[Image: ${att.name || 'image'}]\n`;
        } else if (att.extractedContent) {
          txt += `[File: ${att.name || att.type || 'file'}]\n${att.extractedContent}\n`;
        } else {
          txt += `[File: ${att.name || att.type || 'file'}]\n`;
        }
      }
      txt += `--- End Attachments ---\n\n`;
    }

    // Render images (generated or uploaded)
    if (msg.images && msg.images.length > 0) {
      txt += `--- Images ---\n`;
      for (const img of msg.images) {
        const label = img.type === 'uploaded'
          ? (img.name || img.url || 'uploaded image')
          : (img.url || 'generated image');
        txt += `[${img.type === 'uploaded' ? 'Upload' : 'Image'}: ${label}]\n`;
      }
      txt += `--- End Images ---\n\n`;
    }

    txt += `${msg.content || msg.text || ''}\n\n`;
  }

  return txt;
}

// === Diary Formatters — companion platform journal/diary exports ===

function formatDiaryAsHTML(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const dayTitle = metadata.dayTitle || metadata.month || 'Unknown Date';
  const exportDate = metadata.extractedAt || new Date().toISOString();
  const platform = overrides && overrides.platform !== undefined
    ? overrides.platform : metadata.platform || currentState.platform || 'unknown';
  const themeName = overrides && overrides.exportTheme !== undefined
    ? overrides.exportTheme : currentState.exportTheme;
  const t = CinderACEExportThemes.resolveExportTheme(themeName, platform);
  const textAccentOn = (surface) => CinderACEExportThemes.getTextAccent(t, surface);
  const textColorOn = (surface, preferred) => CinderACEExportThemes.getTextColor(t, surface, preferred);

  let html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8">\n`;
  html += `<title>${escapeHtml(name)}'s Diary — ${escapeHtml(dayTitle)}</title>\n`;
  html += `<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:${t.page};color:${t.ink};font-family:Georgia,serif;min-height:100vh;padding:40px 20px}
  .diary-container{max-width:720px;margin:0 auto;background:${t.surface};padding:0 28px 28px}
  .diary-header{text-align:center;padding:40px 20px 30px;margin-bottom:32px;background:${t.header};border-bottom:1px solid ${t.accent}}
  .diary-header h1{font-family:system-ui,sans-serif;font-size:28px;font-weight:600;color:${textAccentOn(t.header)};margin-bottom:8px;letter-spacing:0.5px}
  .diary-header .subtitle{font-size:16px;color:${t.muted};font-style:italic}
  .diary-header .export-meta{font-family:system-ui,sans-serif;font-size:11px;color:${t.muted};margin-top:12px}
  .entry{background:${t.assistantSurface};border:1px solid ${t.codeBorder};border-radius:12px;padding:28px 32px;margin-bottom:20px;position:relative}
  .entry:hover{border-color:${t.accent}}
  .entry-header{font-family:system-ui,sans-serif;font-size:12px;color:${textAccentOn(t.assistantSurface)};text-transform:uppercase;letter-spacing:1.5px;margin-bottom:16px}
  .entry-content{font-size:16px;line-height:1.8;color:${textColorOn(t.assistantSurface, t.ink)};white-space:pre-wrap;word-wrap:break-word}
  .entry-content p{margin-bottom:12px}
  .entry-divider{width:40px;height:1px;background:${t.accent};margin:0 auto;padding:0}
  .diary-footer{text-align:center;padding:30px 20px;margin-top:20px;border-top:1px solid ${t.accent};font-family:system-ui,sans-serif;font-size:11px;color:${textColorOn(t.surface, t.footer)}}
  .diary-footer a{color:${textAccentOn(t.surface)};text-decoration:none}
  </style>\n`;
  html += `</head><body>\n<div class="diary-container">\n`;

  // Header
  html += `<div class="diary-header">\n`;
  html += `<h1>🕯️ ${escapeHtml(name)}'s Diary</h1>\n`;
  html += `<div class="subtitle">${escapeHtml(dayTitle)}</div>\n`;
  html += `<div class="export-meta">Exported ${new Date(exportDate).toLocaleDateString('en-US', {year:'numeric',month:'long',day:'numeric'})}</div>\n`;
  html += `</div>\n`;

  // Entries
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const num = String(msg.entryNumber || i + 1).padStart(3, '0');
    const escaped = escapeHtml(msg.content || '').replace(/\n/g, '<br>');

    html += `<div class="entry">\n`;
    html += `<div class="entry-header">Entry ${num}</div>\n`;
    html += `<div class="entry-content">${escaped}</div>\n`;
    html += `</div>\n`;
  }

  // Footer
  html += `<div class="diary-footer">Preserved with <a href="#">CinderACE</a> — your conversations, your memories, your data</div>\n`;
  html += `</div>\n</body></html>`;

  return html;
}

function formatDiaryAsMarkdown(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const dayTitle = metadata.dayTitle || metadata.month || 'Unknown Date';

  let md = `# ${name}'s Diary\n\n`;
  md += `**Date:** ${dayTitle}  \n`;
  md += `**Exported:** ${metadata.extractedAt || new Date().toISOString()}  \n`;
  md += `\n---\n\n`;

  for (const msg of messages) {
    const num = String(msg.entryNumber || 1).padStart(3, '0');
    md += `## ${name}'s Diary Entry — ${dayTitle} — ${num}\n\n`;
    md += `${msg.content || ''}\n\n`;
    md += `---\n\n`;
  }

  return md;
}

function formatDiaryAsText(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const dayTitle = metadata.dayTitle || metadata.month || 'Unknown Date';

  let txt = `${name}'s Diary\n`;
  txt += `Date: ${dayTitle}\n`;
  txt += '='.repeat(50) + '\n\n';

  for (const msg of messages) {
    const num = String(msg.entryNumber || 1).padStart(3, '0');
    txt += `--- ${name}'s Diary Entry — ${dayTitle} — ${num} ---\n\n`;
    txt += `${msg.content || ''}\n\n`;
  }

  return txt;
}

function formatDiaryAsJSON(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const dayTitle = metadata.dayTitle || metadata.month || 'Unknown Date';

  const diaryData = {
    companion: name,
    date: dayTitle,
    exportedAt: metadata.extractedAt || new Date().toISOString(),
    platform: metadata.platform || 'replika',
    entryCount: messages.length,
    entries: messages.map(msg => ({
      entryNumber: msg.entryNumber || 1,
      date: dayTitle,
      content: msg.content || ''
    }))
  };

  return JSON.stringify(diaryData, null, 2);
}

// === Memory Formatters — companion platform knowledge base exports ===

function formatMemoryAsHTML(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const totalFacts = metadata.totalFacts || messages.reduce((sum, m) => sum + (m.factCount || 0), 0);
  const exportDate = metadata.extractedAt || new Date().toISOString();
  const platform = overrides && overrides.platform !== undefined
    ? overrides.platform : metadata.platform || currentState.platform || 'unknown';
  const themeName = overrides && overrides.exportTheme !== undefined
    ? overrides.exportTheme : currentState.exportTheme;
  const t = CinderACEExportThemes.resolveExportTheme(themeName, platform);
  const textAccentOn = (surface) => CinderACEExportThemes.getTextAccent(t, surface);
  const textColorOn = (surface, preferred) => CinderACEExportThemes.getTextColor(t, surface, preferred);

  let html = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="UTF-8">\n`;
  html += `<title>${escapeHtml(name)}'s Memory</title>\n`;
  html += `<style>
  *{margin:0;padding:0;box-sizing:border-box}
  body{background:${t.page};color:${t.ink};font-family:Georgia,serif;min-height:100vh;padding:40px 20px}
  .memory-container{max-width:720px;margin:0 auto;background:${t.surface};padding:0 28px 28px}
  .memory-header{text-align:center;padding:40px 20px 30px;margin-bottom:32px;background:${t.header};border-bottom:1px solid ${t.accent}}
  .memory-header h1{font-family:system-ui,sans-serif;font-size:28px;font-weight:600;color:${textAccentOn(t.header)};margin-bottom:8px;letter-spacing:0.5px}
  .memory-header .subtitle{font-size:16px;color:${t.muted};font-style:italic}
  .memory-header .export-meta{font-family:system-ui,sans-serif;font-size:11px;color:${t.muted};margin-top:12px}
  .category{background:${t.assistantSurface};border:1px solid ${t.codeBorder};border-radius:12px;padding:28px 32px;margin-bottom:20px}
  .category:hover{border-color:${t.accent}}
  .category-title{font-family:system-ui,sans-serif;font-size:14px;font-weight:600;color:${textAccentOn(t.assistantSurface)};text-transform:uppercase;letter-spacing:1.5px;margin-bottom:16px;padding-bottom:8px;border-bottom:1px solid ${t.accent}}
  .category-count{font-weight:400;font-size:11px;color:${t.muted};text-transform:none;letter-spacing:normal;margin-left:8px}
  .fact{font-size:15px;line-height:1.7;color:${textColorOn(t.assistantSurface, t.attachmentText)};padding:6px 0 6px 16px;border-left:2px solid ${t.accent};margin-bottom:8px}
  .memory-footer{text-align:center;padding:30px 20px;margin-top:20px;border-top:1px solid ${t.accent};font-family:system-ui,sans-serif;font-size:11px;color:${textColorOn(t.surface, t.footer)}}
  .memory-footer a{color:${textAccentOn(t.surface)};text-decoration:none}
  </style>\n`;
  html += `</head><body>\n<div class="memory-container">\n`;

  html += `<div class="memory-header">\n`;
  html += `<h1>🧠 ${escapeHtml(name)}'s Memory</h1>\n`;
  html += `<div class="subtitle">${escapeHtml(totalFacts)} facts across ${messages.length} categories</div>\n`;
  html += `<div class="export-meta">Exported ${new Date(exportDate).toLocaleDateString('en-US', {year:'numeric',month:'long',day:'numeric'})}</div>\n`;
  html += `</div>\n`;

  for (const msg of messages) {
    const catName = msg.category || 'Unknown';
    const facts = msg.facts || [msg.content];
    html += `<div class="category">\n`;
    html += `<div class="category-title">${escapeHtml(catName)}<span class="category-count">${facts.length} fact${facts.length !== 1 ? 's' : ''}</span></div>\n`;
    for (const fact of facts) {
      const escaped = escapeHtml(fact);
      html += `<div class="fact">${escaped}</div>\n`;
    }
    html += `</div>\n`;
  }

  html += `<div class="memory-footer">Preserved with <a href="#">CinderACE</a> — your conversations, your memories, your data</div>\n`;
  html += `</div>\n</body></html>`;

  return html;
}

function formatMemoryAsMarkdown(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const totalFacts = metadata.totalFacts || messages.reduce((sum, m) => sum + (m.factCount || 0), 0);

  let md = `# ${name}'s Memory\n\n`;
  md += `**Total Facts:** ${totalFacts}  \n`;
  md += `**Categories:** ${messages.length}  \n`;
  md += `**Exported:** ${metadata.extractedAt || new Date().toISOString()}  \n`;
  md += `\n---\n\n`;

  for (const msg of messages) {
    md += `## ${msg.category}\n\n`;
    if (msg.facts && msg.facts.length > 0) {
      for (const fact of msg.facts) {
        md += `- ${fact}\n`;
      }
    } else {
      md += `${msg.content || ''}\n`;
    }
    md += `\n`;
  }

  return md;
}

function formatMemoryAsText(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';
  const totalFacts = metadata.totalFacts || 0;

  let txt = `${name}'s Memory\n`;
  txt += `Total Facts: ${totalFacts}\n`;
  txt += '='.repeat(50) + '\n\n';

  for (const msg of messages) {
    txt += `[${msg.category}]\n`;
    if (msg.facts && msg.facts.length > 0) {
      for (const fact of msg.facts) {
        txt += `  • ${fact}\n`;
      }
    } else {
      txt += `  ${msg.content || ''}\n`;
    }
    txt += '\n';
  }

  return txt;
}

function formatMemoryAsJSON(messages, metadata, overrides) {
  const name = (overrides && overrides.ai) || currentState.ai || metadata.companionName || 'Replika';

  const memoryData = {
    companion: name,
    exportedAt: metadata.extractedAt || new Date().toISOString(),
    platform: metadata.platform || 'replika',
    totalFacts: metadata.totalFacts || 0,
    categories: messages.map(msg => ({
      category: msg.category,
      factCount: msg.factCount || 0,
      facts: msg.facts || [msg.content]
    }))
  };

  return JSON.stringify(memoryData, null, 2);
}

function formatAsHTML(messages, metadata, title, date, platform, fetchedImages, overrides) {
  const userName = (overrides && overrides.user) || currentState.user || 'User';
  const aiName = (overrides && overrides.ai) || currentState.ai || 'Assistant';
  const themeName = overrides && overrides.exportTheme !== undefined
    ? overrides.exportTheme : currentState.exportTheme;
  const themePlatform = overrides && overrides.platform !== undefined
    ? overrides.platform : platform;
  const t = CinderACEExportThemes.resolveExportTheme(themeName, themePlatform);
  const renderedPlatform = String(themePlatform || 'unknown');

  let html = `<!DOCTYPE html>\n<html><head><meta charset="utf-8">\n`;
  html += `<title>${escapeHtml(title)}</title>\n`;
  html += `<style>
  *{box-sizing:border-box}
  body{font-family:system-ui,-apple-system,sans-serif;max-width:860px;margin:0 auto;padding:40px 20px;background:${t.page};color:${t.ink};line-height:1.6}
  .conv-container{background:${t.surface};padding:40px 48px;border-radius:8px}
  .conv-header{margin-bottom:28px;padding:16px 16px;border-bottom:2px solid ${t.accent};background:${t.header}}
  .conv-header h1{font-size:18pt;font-weight:700;color:${t.ink};margin:0 0 8px}
  .conv-meta{font-size:10pt;color:${t.muted}}
  .msg-user,.msg-ai{padding:16px 20px;border-radius:8px;margin:16px 0;border-left:3px solid ${t.accent}}
  .msg-user{background:${t.userSurface}}
  .msg-ai{background:${t.assistantSurface}}
  .name-user,.name-ai{font-weight:700;font-size:11pt;text-transform:uppercase;letter-spacing:0.5px;margin-bottom:8px}
  .name-user{color:${t.userName}}
  .name-ai{color:${t.assistantName}}
  .thinking,.research,.attachment{padding:8px 16px;margin-bottom:12px;border-left:3px solid ${t.accent};border-radius:4px}
  .thinking{background:${t.thinkingSurface};color:${t.thinkingText}}
  .research{background:${t.researchSurface};color:${t.researchText}}
  .attachment{background:${t.attachmentSurface};color:${t.attachmentText};font-size:0.9em}
  .thinking summary,.research summary,.attachment summary{cursor:pointer;font-weight:bold}
  .thinking pre,.research pre,.attachment pre{white-space:pre-wrap;word-wrap:break-word;overflow-wrap:break-word;margin:0;font-family:inherit;font-size:inherit;color:inherit}
  pre.msg-text{white-space:pre-wrap;margin:0;font-family:inherit;font-size:inherit;overflow-wrap:break-word;word-break:break-word;color:${t.ink}}
  .code-panel{background:${t.codePanel};color:${t.codeText};border:1px solid ${t.codeBorder};padding:10px;border-radius:4px}
  img.msg-img{max-width:100%;border-radius:8px;margin:4px 0;border:1px solid ${t.accent}}
  </style>\n`;
  html += `</head><body>\n<div class="conv-container">\n`;
  html += `<div class="conv-header"><h1>${escapeHtml(title)}</h1>\n`;
  html += `<div class="conv-meta"><strong>Platform:</strong> ${escapeHtml(renderedPlatform)} &nbsp;|&nbsp; <strong>Messages:</strong> ${messages.length}</div></div>\n`;

  let htmlImgCounter = 0;
  for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
    const msg = messages[messageIndex];
    const rawRole = (msg.role || msg.sender || 'unknown').toLowerCase();
    const isUser = rawRole === 'user';
    const displayName = isUser ? userName : aiName;
    const msgClass = isUser ? 'msg-user' : 'msg-ai';
    const nameClass = isUser ? 'name-user' : 'name-ai';
    html += `<div class="${msgClass}"><div class="${nameClass}">${escapeHtml(displayName)}</div>\n`;

    if (msg.thinking) {
      html += `<details class="thinking"><summary>💭 Thinking</summary>\n`;
      html += `<pre>${escapeHtml(msg.thinking)}</pre></details>\n`;
    }

    if (msg.research) {
      html += `<details open class="research"><summary>🔍 Research</summary>\n`;
      html += `<pre>${escapeHtml(msg.research)}</pre></details>\n`;
    }

    // Render user attachments
    if (msg.attachments && msg.attachments.length > 0) {
      html += `<div class="attachment">`;
      html += `<strong>📎 Attachments:</strong><br>\n`;
      for (const att of msg.attachments) {
        if (att.type === 'image') {
          html += `<span>🖼️ <code>${escapeHtml(att.name || 'image')}</code></span><br>\n`;
        } else if (att.extractedContent) {
          html += `<details><summary>📎 ${escapeHtml(att.name || att.type || 'file')}</summary>`;
          html += `<pre>${escapeHtml(att.extractedContent)}</pre></details>\n`;
        } else {
          html += `<span>📎 ${escapeHtml(att.name || att.type || 'file')}</span><br>\n`;
        }
      }
      html += `</div>\n`;
    }

    // Render images — generated or uploaded (embed base64 if available, otherwise file path)
    if (msg.images && msg.images.length > 0) {
      html += `<div style="margin:0.5em 0">`;
      for (let attachmentIndex = 0; attachmentIndex < msg.images.length; attachmentIndex++) {
        const img = msg.images[attachmentIndex];
        htmlImgCounter++;
        const fetched = formatterImageForOccurrence(fetchedImages, messageIndex, attachmentIndex);
        const isUpload = img.type === 'uploaded';
        const altText = isUpload ? (img.name || 'Uploaded Image') : 'Generated Image';
        if (!fetched || fetched.error) {
          const reason = fetched && fetched.error
            ? fetched.error : 'validated media was unavailable for this occurrence';
          html += `<span class="msg-img-unavailable">🖼️ ${escapeHtml(altText)} unavailable: ${escapeHtml(reason)}</span>\n`;
          continue;
        }

        // ACE-01: emitted media URLs must pass the narrow allowlist
        // (data:image/* for self-contained embeds, relative images/ paths
        // otherwise). Prefer the exact companion filename assigned from the
        // validated occurrence; a data URI is only the self-contained fallback
        // when this formatter is used outside a media ZIP.
        let srcAttr = null;
        if (fetched.companionName) srcAttr = safeMediaUrl(fetched.companionName);
        if (!srcAttr && fetched.base64) srcAttr = safeMediaUrl(fetched.base64);
        if (!srcAttr) {
          html += `<span class="msg-img-unavailable">🖼️ ${escapeHtml(altText)} unavailable: ${escapeHtml('validated media filename was not assigned')}</span>\n`;
          continue;
        }
        html += `<img src="${escapeHtml(srcAttr)}" class="msg-img" `;
        html += `alt="${escapeHtml(altText)}">\n`;
      }
      html += `</div>\n`;
    }

    html += `<pre class="msg-text">${escapeHtml(msg.content || msg.text || '')}</pre></div>\n`;
  }

  html += `</div></body></html>`;
  return html;
}

/**
 * Parse voice call transcript into user/assistant turn pairs for training-clean exports.
 * Auto-detects speaker names from transcript content rather than relying on popup fields.
 * Input: message with content like "[Voice Call — 14 minutes]\nAlex: Hey\nRobin: Hi"
 * Output: array of {role, content} objects with clean dialogue turns
 */
function parseVoiceCallTurns(msg, overrides) {
  const userName = (overrides && overrides.user) || currentState.user || 'User';
  const aiName = (overrides && overrides.ai) || currentState.ai || 'Assistant';
  let text = msg.content || '';

  // Strip the [Voice Call — Duration] header (handles em-dash, en-dash, hyphen, and ~~)
  text = text.replace(/^\[Voice Call[\s\S]*?\]\s*/i, '').trim();
  if (!text) return [];

  // Auto-detect speaker names from "Name: " patterns at line starts
  const lines = text.split('\n');
  const speakerCounts = {};
  const speakerPattern = /^([A-Z][A-Za-z ]{0,25}):\s/;

  for (const line of lines) {
    const match = line.trim().match(speakerPattern);
    if (match) {
      const name = match[1].trim();
      speakerCounts[name] = (speakerCounts[name] || 0) + 1;
    }
  }

  const detectedNames = Object.keys(speakerCounts);
  if (detectedNames.length === 0) {
    // No speaker labels found — return whole transcript as single assistant message
    return [{ role: 'assistant', content: text }];
  }

  // Map detected names to user/assistant roles
  // Strategy: match against popup names first, then by frequency/position
  let userSpeaker = null;
  let aiSpeaker = null;

  for (const name of detectedNames) {
    const nameLower = name.toLowerCase();
    if (nameLower === userName.toLowerCase()) userSpeaker = name;
    else if (nameLower === aiName.toLowerCase()) aiSpeaker = name;
  }

  // If popup names didn't match, assign by order of appearance
  if (!userSpeaker && !aiSpeaker) {
    if (detectedNames.length >= 2) {
      // First speaker in transcript is typically the user (caller)
      userSpeaker = detectedNames[0];
      aiSpeaker = detectedNames[1];
    } else {
      // Only one speaker detected — treat as assistant
      aiSpeaker = detectedNames[0];
    }
  } else if (!userSpeaker) {
    // AI matched, assign remaining to user
    userSpeaker = detectedNames.find(n => n !== aiSpeaker) || null;
  } else if (!aiSpeaker) {
    // User matched, assign remaining to AI
    aiSpeaker = detectedNames.find(n => n !== userSpeaker) || null;
  }

  // Build regex patterns for detected speakers
  const userRegex = userSpeaker ? new RegExp(`^${escapeRegexPopup(userSpeaker)}:\\s*(.*)`, 'i') : null;
  const aiRegex = aiSpeaker ? new RegExp(`^${escapeRegexPopup(aiSpeaker)}:\\s*(.*)`, 'i') : null;

  // Parse turns
  const turns = [];
  let currentRole = null;
  let currentContent = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const userMatch = userRegex && trimmed.match(userRegex);
    const aiMatch = aiRegex && trimmed.match(aiRegex);

    if (userMatch) {
      if (currentRole && currentContent.length > 0) {
        turns.push({ role: currentRole, content: currentContent.join('\n').trim() });
      }
      currentRole = 'user';
      currentContent = [userMatch[1]];
    } else if (aiMatch) {
      if (currentRole && currentContent.length > 0) {
        turns.push({ role: currentRole, content: currentContent.join('\n').trim() });
      }
      currentRole = 'assistant';
      currentContent = [aiMatch[1]];
    } else {
      currentContent.push(trimmed);
    }
  }
  if (currentRole && currentContent.length > 0) {
    turns.push({ role: currentRole, content: currentContent.join('\n').trim() });
  }

  // If parsing produced turns, return them; otherwise fallback to raw text
  return turns.length > 0 ? turns : [{ role: 'assistant', content: text }];
}

/** Escape string for RegExp use (popup-scope version) */
function escapeRegexPopup(str) {
  return (str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip URLs/links and search agent artifacts from text for training-clean exports (JSON/JSONL).
 * Removes: http(s) URLs, markdown links [text](url) → text, search/browse tool-use logs
 */
function stripUrls(text) {
  if (!text) return text;
  return text
    // Tool call placeholders (legacy safety net — scraper now strips these at source)
    .replace(/\[Tool call — content not available via export API\]/g, '')
    // "Not supported" blocks that may leak through in raw text
    .replace(/```\nThis block is not supported on your current device yet\.\n```/g, '')
    // Markdown links: [title](url) → keep title only
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
    // --- NUKE ALL URLs AND PATHS (no stale URL has training value) ---
    // Any https: or http: sequence through to next whitespace/quote/bracket
    .replace(/https?:[^\s"'`<>\]},)\\]*/g, '')
    // Escaped-quote variants in stringified JSON (https:...\" patterns)
    .replace(/https?:.*?(?=\\"|\\n|\\r|\s|$)/g, '')
    // Local filesystem paths (Linux, Mac, Windows)
    .replace(/(?:file:\/\/\/|\/home\/|\/Users\/|\/mnt\/|~\/)[^\s"'`<>\]},)]*(?:\\.[^\s"'`<>\]},)]*)?/g, '')
    .replace(/[A-Z]:\\[^\s"'`<>\]},)]+/g, '')
    // Grok search/browse agent lines (entire line including content)
    .replace(/Searched web:.*$/gm, '')
    .replace(/Browsed:.*$/gm, '')
    // Stray globe emojis from browse artifacts
    .replace(/🌐/g, '')
    // Clean up leftover artifacts
    .replace(/\(\s*\)/g, '')
    .replace(/"\s*"/g, '""')
    .replace(/^\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/  +/g, ' ')
    .trim();
}

// Normalize Q/A widget format into natural text for training data
// Converts "Q: Which task?\nA: The first one" → "The first one"
// Multiple Q/A pairs get answers joined with newlines
function normalizeQAFormat(text) {
  if (!text || !text.includes('Q:')) return text;
  const lines = text.split('\n');
  const answers = [];
  let inAnswer = false;
  let currentAnswer = [];
  for (const line of lines) {
    if (/^Q:\s/.test(line)) {
      // Flush previous answer if any
      if (currentAnswer.length > 0) {
        answers.push(currentAnswer.join('\n'));
        currentAnswer = [];
      }
      inAnswer = false;
      continue;
    }
    if (/^A:\s/.test(line)) {
      // Start collecting answer text, strip the "A: " prefix
      inAnswer = true;
      currentAnswer.push(line.replace(/^A:\s*/, ''));
      continue;
    }
    if (inAnswer) {
      // Continuation of answer text
      currentAnswer.push(line);
    } else {
      // Non-Q/A text (before any Q: or between blocks) — keep it
      answers.push(line);
    }
  }
  if (currentAnswer.length > 0) answers.push(currentAnswer.join('\n'));
  return answers.join('\n').trim();
}

// JSON is a cleaned conversation export, not a faithful master archive.
function formatAsJSON(messages, metadata, title, date, platform, overrides) {
  const userName = (overrides && overrides.user) || currentState.user || 'User';
  const aiName = (overrides && overrides.ai) || currentState.ai || 'Assistant';

  const structured = {
    metadata: {
      title,
      platform,
      date,
      model: metadata.model || null,
      exported_at: new Date().toISOString(),
      format_version: '1.0',
      custom_names: { user: userName, ai: aiName }
    },
    messages: messages.flatMap(msg => {
      const role = (msg.role || msg.sender || 'unknown').toLowerCase();

      // Voice call: expand into individual speaker turns
      if (msg.isVoiceCall || (role === 'system' && /^\[Voice Call/i.test(msg.content || ''))) {
        // Prefer pre-parsed structured turns from scraper
        const turns = (msg.voiceCallTurns && msg.voiceCallTurns.length > 0)
          ? msg.voiceCallTurns
          : parseVoiceCallTurns(msg, overrides);
        if (turns.length > 0) {
          return turns.map(turn => ({
            role: turn.role,
            content: stripUrls(turn.content)
          }));
        }
        return [];
      }

      const rawContent = stripUrls(msg.content || msg.text || '');
      const entry = {
        role: role === 'user' ? 'user' : role === 'assistant' ? 'assistant' : role,
        content: role === 'user' ? normalizeQAFormat(rawContent) : rawContent
      };
      // Include thinking as separate field if present (URLs stripped for training cleanliness)
      if (msg.thinking) {
        entry.thinking = stripUrls(msg.thinking);
      }
      // Attachments intentionally excluded from JSON/JSONL — image-only entries
      // carry no data, and text attachment content is probe/code noise.
      // Attachments are preserved in MD, HTML, TXT, and PDF formats.
      // NOTE: msg.research (Perplexity search agent logs) is intentionally
      // excluded from JSON — stale URLs provide no archival or training value.
      // Research data is preserved in MD, HTML, TXT, and PDF formats.
      return entry;
    })
  };

  return JSON.stringify(structured, null, 2);
}

// JSONL — OpenAI fine-tuning format, one conversation per line
// Each line: {"messages": [{"role": "system", ...}, {"role": "user", ...}, {"role": "assistant", ...}]}
// Groups user→assistant turn pairs into separate training examples
function formatAsJSONL(messages, metadata, title, date, platform, options = {}) {
  const lines = [];

  // Keep a voice-call transcript as one JSONL conversation so consecutive
  // turns and repeated text survive; the ordinary chat path below still emits
  // the established user→assistant training pairs.
  const expandedMessages = messages;

  // Group into user→assistant turn pairs
  for (let i = 0; i < expandedMessages.length; i++) {
    const msg = expandedMessages[i];
    const role = (msg.role || msg.sender || 'unknown').toLowerCase();

    if (msg.isVoiceCall || (role === 'system' && /^\[Voice Call/i.test(msg.content || ''))) {
      const turns = (msg.voiceCallTurns && msg.voiceCallTurns.length > 0)
        ? msg.voiceCallTurns : parseVoiceCallTurns(msg, options);
      if (turns.length > 0) {
        lines.push(JSON.stringify({ messages: turns.map(turn => ({
          role: turn.role || 'unknown', content: stripUrls(turn.content || '')
        })) }));
      }
      continue;
    }

    if (role === 'user') {
      // Look ahead for the assistant response
      const next = expandedMessages[i + 1];
      const nextRole = next ? (next.role || next.sender || '').toLowerCase() : '';

      if (next && nextRole === 'assistant') {
        // Build user content with any text attachments appended
        let userContent = normalizeQAFormat(stripUrls(msg.content || msg.text || ''));;
        if (msg.attachments && msg.attachments.length > 0) {
          // For training data: only include text content from attachments
          // Image/file metadata (auto-generated filenames, UUIDs) is noise
          let imageCount = 0;
          for (const att of msg.attachments) {
            if (att.extractedContent) {
              // Text attachment with real content — include it
              userContent += `\n\n[Attached document]\n${stripUrls(att.extractedContent)}`;
            } else if (att.type === 'image' || att.type === 'png' || att.type === 'jpeg' || att.type === 'jpg' || att.type === 'gif' || att.type === 'webp') {
              imageCount++;
            }
            // Skip other file-only attachments (no content, no training value)
          }
          if (imageCount > 0) {
            userContent += `\n\n[${imageCount} image${imageCount > 1 ? 's' : ''} attached]`;
          }
        }
        // Note any images (uploaded or generated) in context
        if (msg.images && msg.images.length > 0) {
          const uploads = msg.images.filter(i => i.type === 'uploaded').length;
          const generated = msg.images.length - uploads;
          if (uploads > 0) userContent += `\n\n[${uploads} image${uploads > 1 ? 's' : ''} uploaded]`;
          if (generated > 0) userContent += `\n\n[${generated} generated image${generated > 1 ? 's' : ''}]`;
        }

        const example = {
          messages: [
            { role: 'user', content: userContent },
            { role: 'assistant', content: stripUrls(next.content || next.text || '') }
          ]
        };

        // Add thinking as a separate field on the assistant message if present
        // (not standard OpenAI format, but preserves the data for custom training pipelines)
        if (next.thinking && !options.noThinking) {
          example.messages[1].thinking = stripUrls(next.thinking);
        }

        // NOTE: msg.research (Perplexity search agent logs) is intentionally
        // excluded from JSONL training data — stale URLs and search queries
        // provide no training value and add noise.

        lines.push(JSON.stringify(example));
        i++; // Skip the assistant message since we consumed it
      }
    }
  }

  return lines.join('\n');
}

function generateFilename(conversation, format, overrides) {
  // ACE-02: `overrides` carries frozen snapshot values (thread name, diary
  // mode); absent → legacy live-state behavior.
  const o = overrides || {};
  const isDiaryMode = (o.diaryMode !== undefined ? o.diaryMode : elements.diaryModeCheckbox?.checked) && conversation.metadata?.contentType === 'diary';
  // Custom thread name takes priority over auto-detected title
  const rawTitle = isDiaryMode
    ? ((o.threadName !== undefined ? o.threadName : currentState.threadName) || conversation.metadata?.title || 'diary')
    : resolveConversationTitle(conversation, o, 'conversation');
  const title = rawTitle
    .replace(/[^a-zA-Z0-9]/g, '_')
    .substring(0, 50);
  const date = new Date().toISOString().split('T')[0];
  const extMap = { markdown: 'md', json: 'json', jsonl: 'jsonl', 'jsonl-clean': 'no_thinking.jsonl', html: 'html', txt: 'txt' };
  const ext = extMap[format] || 'txt';
  return `${title}_${date}.${ext}`;
}

// Download helper function
function downloadFile(content, filename) {
  const mimeTypes = {
    'md': 'text/markdown',
    'json': 'application/json',
    'jsonl': 'application/jsonl',
    'html': 'text/html',
    'txt': 'text/plain'
  };
  const ext = filename.split('.').pop();
  const mimeType = mimeTypes[ext] || 'text/plain';
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 100);
}

// Show status message
function showStatus(message, type = 'info') {
  elements.statusMessage.textContent = message;
  elements.statusMessage.className = `status-message ${type}`;
  // Keep the result readable until the next action. A previous success/error
  // timer must not erase a newer export warning or its stopping reason.
}

// Apply theme variables
function applyTheme(theme) {
  const themeVars = themes[theme];
  Object.entries(themeVars).forEach(([varName, value]) => {
    elements.body.style.setProperty(varName, value);
  });
}

// Utility: Debounce function
function debounce(func, delay) {
  let timeoutId;
  return (...args) => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => func.apply(this, args), delay);
  };
}

// Initialize when DOM is loaded
document.addEventListener('DOMContentLoaded', initPopup);
