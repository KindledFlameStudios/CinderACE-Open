// Background service worker for Chrome extension
importScripts('media-fetch.js', 'perplexity-scroll-guard.js', 'kindroid-audio-bridge.js');

// Shared host retained solely for optional cloud OAuth.
const OAUTH_RELAY = 'https://payments.kindledflamestudios.com';

// === Side Panel Mode ===
// Restore user's panel preference on startup
chrome.storage.local.get(['sidePanelMode'], (result) => {
  applySidePanelMode(result.sidePanelMode || false);
});

let sidePanelModeActive = false;

function applySidePanelMode(enabled) {
  sidePanelModeActive = enabled;
  // IMPORTANT: We NEVER use openPanelOnActionClick because it persists at the browser
  // level and targets the wrong window in multi-monitor setups. Instead we handle
  // clicks manually via action.onClicked to control which windowId gets the panel.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  if (enabled) {
    chrome.action.setPopup({ popup: '' }); // Remove popup so onClicked fires
  } else {
    chrome.action.setPopup({ popup: 'popup.html' });
  }
}

// Track side panel open state via port connection
let sidePanelPort = null;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'sidepanel') {
    sidePanelPort = port;
    port.onDisconnect.addListener(() => {
      sidePanelPort = null;
    });
  }
});

// Handle icon click — toggles side panel open/closed on the EXACT window
// This fixes multi-monitor issues where openPanelOnActionClick targets the wrong window
// NOTE: Must NOT be async — Chrome requires synchronous user gesture for sidePanel.open()
chrome.action.onClicked.addListener((tab) => {
  if (!sidePanelModeActive || !tab.windowId) return;

  if (sidePanelPort) {
    // Panel is open — close it
    chrome.sidePanel.close({ windowId: tab.windowId }).catch(() => {});
  } else {
    // Panel is closed — open it
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
});

// === Tab Change Detection (for side panel auto-refresh) ===
// When the user switches tabs or navigates, notify the side panel to re-detect platform
function notifyTabChanged(tabId, windowId) {
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab?.url) return;
    // Send to any listening popup/sidepanel — if nobody's listening, this is a no-op
    chrome.runtime.sendMessage({
      command: 'TAB_CHANGED',
      url: tab.url,
      tabId: tab.id
    }).catch(() => {}); // Silently ignore if no listener (popup closed)
  });
}

// User switched to a different tab
chrome.tabs.onActivated.addListener((activeInfo) => {
  notifyTabChanged(activeInfo.tabId, activeInfo.windowId);
});

// User navigated within a tab (full navigation or SPA pushState)
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab.active) return;
  // Fire on full page load completion OR SPA URL change (pushState/replaceState)
  if (changeInfo.status === 'complete' || changeInfo.url) {
    notifyTabChanged(tabId, tab.windowId);
  }
});

// Listen for runtime messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handle message types with async support
  if (message.command === 'KINDROID_V2_VIEW_CHANGED') {
    // Kindroid's V2 chat, Images, and Videos panes keep the same URL. Relay a
    // scoped page-state notification so an open popup/side panel re-queries
    // the content-script context instead of relying on URL changes.
    let isKindroidV2 = false;
    try {
      const source = new URL(sender?.url || '');
      isKindroidV2 = source.hostname === 'kindroid.ai' && /^\/v2\/chat\//i.test(source.pathname);
    } catch (error) { /* ignore unreadable or unrelated senders */ }
    if (isKindroidV2 && Number.isInteger(sender?.tab?.id)) {
      notifyTabChanged(sender.tab.id, sender.tab.windowId);
    }
    sendResponse({ accepted: isKindroidV2 });
    return false;
  } else if (message.command === 'CINDERACE_PERPLEXITY_SCROLL_GUARD') {
    handleCinderACEPerplexityGuardMessage(message, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false, status: 'broker-failed', suppressedWrites: 0 }));
    return true;
  } else if (message.command === 'KINDROID_V2_AUDIO_SOURCES') {
    handleCinderACEKindroidV2AudioSources(message, sender)
      .then(sendResponse)
      .catch(() => sendResponse({ success: false, status: 'broker-failed', records: [] }));
    return true;
  } else if (message.command === 'EXTRACT_CONVERSATION') {
    handleExportConversation(message, sendResponse);
    return true; // Keep message channel open for async response
  } else if (message.command === 'GET_PLATFORM') {
    handleGetPlatform(message, sendResponse);
    return true;
  } else if (message.command === 'FETCH_IMAGES_BG') {
    // Fetch through the shared bounded stream/signature/pixel validator.
    const records = Array.isArray(message.records)
      ? message.records
      : (message.urls || []).map((url, index) => ({ url, occurrenceId: `bridge-${index}` }));
    CinderACEMediaFetch.fetchImageRecordsBounded(records, {
      maxUrls: message.maxUrls,
      maxConcurrency: message.maxConcurrency,
      maxBytes: message.maxBytes,
      maxTotalBytes: message.maxTotalBytes,
      maxWidth: message.maxWidth,
      maxHeight: message.maxHeight,
      maxPixels: message.maxPixels
    }).then(images => {
      sendResponse({ images });
    }).catch(err => {
      sendResponse({ error: err.message });
    });
    return true;
  } else if (message.command === 'SET_SIDE_PANEL_MODE') {
    const enabled = message.enabled;
    chrome.storage.local.set({ sidePanelMode: enabled });
    applySidePanelMode(enabled);
    sendResponse({ success: true, enabled });
    // Immediately open or close the side panel on the correct window
    // Use sender's window if available, otherwise get the last focused window
    try {
      const openOrClose = (windowId) => {
        if (enabled) {
          chrome.sidePanel.open({ windowId }).catch(() => {});
        } else {
          chrome.sidePanel.close({ windowId }).catch(() => {});
        }
      };
      if (sender.tab?.windowId) {
        openOrClose(sender.tab.windowId);
      } else {
        chrome.windows.getLastFocused((win) => {
          if (win?.id) openOrClose(win.id);
        });
      }
    } catch(e) {}
    return false;
  } else if (message.command === 'NOTION_OAUTH_CONNECT') {
    // Run OAuth flow in background (popup closes when auth window opens)
    // Token exchange goes through the OAuth relay — client secret never touches the browser
    const { clientId } = message;
    const redirectUri = chrome.identity.getRedirectURL('notion');

    const authParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      owner: 'user'
    });
    const authUrl = `https://api.notion.com/v1/oauth/authorize?${authParams.toString()}`;

    chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, async (responseUrl) => {
      try {
        if (chrome.runtime.lastError) {
          throw new Error(chrome.runtime.lastError.message || 'Auth flow cancelled');
        }
        if (!responseUrl) throw new Error('No response from Notion auth');

        const url = new URL(responseUrl);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        if (error) throw new Error(`Notion error: ${error}`);
        if (!code) throw new Error('No authorization code received');

        // Exchange code for token via server-side proxy
        const tokenResp = await fetch(`${OAUTH_RELAY}/notion-token-exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, redirect_uri: redirectUri })
        });

        if (!tokenResp.ok) {
          const err = await tokenResp.json().catch(() => ({}));
          throw new Error(`Token exchange failed: ${err.error || tokenResp.statusText}`);
        }

        const tokenData = await tokenResp.json();
        const connection = {
          accessToken: tokenData.access_token,
          workspaceName: tokenData.workspace_name || 'My Workspace',
          workspaceIcon: tokenData.workspace_icon || '',
          workspaceId: tokenData.workspace_id,
          botId: tokenData.bot_id,
          connectedAt: new Date().toISOString()
        };

        // Store in chrome.storage — popup will read this when reopened
        chrome.storage.local.set({ notion_connection: connection });
        sendResponse({ success: true, connection });
      } catch (err) {
        console.error('Notion OAuth error:', err);
        // Store error so popup can show it when reopened
        chrome.storage.local.set({ notion_oauth_error: err.message });
        sendResponse({ success: false, error: err.message });
      }
    });
    return true; // Keep channel open for async
  } else if (message.command === 'GDRIVE_OAUTH_CONNECT') {
    // Token exchange goes through the OAuth relay — client secret never touches the browser
    const { clientId } = message;
    const redirectUri = chrome.identity.getRedirectURL('gdrive');

    const authParams = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.metadata.readonly https://www.googleapis.com/auth/userinfo.email'
    });
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`;

    chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, async (responseUrl) => {
      try {
        if (chrome.runtime.lastError) {
          throw new Error(chrome.runtime.lastError.message || 'Auth flow cancelled');
        }
        if (!responseUrl) throw new Error('No response from Google auth');

        const url = new URL(responseUrl);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        if (error) throw new Error(`Google error: ${error}`);
        if (!code) throw new Error('No authorization code received');

        // Exchange code for tokens via server-side proxy
        const tokenResp = await fetch(`${OAUTH_RELAY}/google-token-exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, redirect_uri: redirectUri })
        });

        if (!tokenResp.ok) {
          const err = await tokenResp.json().catch(() => ({}));
          throw new Error(`Token exchange failed: ${err.error_description || err.error || tokenResp.statusText}`);
        }

        const tokenData = await tokenResp.json();

        const connection = {
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token || '',
          email: tokenData.email || 'Google Drive',
          connectedAt: new Date().toISOString()
        };

        chrome.storage.local.set({ gdrive_connection: connection });
        sendResponse({ success: true, connection });
      } catch (err) {
        console.error('GDrive OAuth error:', err);
        chrome.storage.local.set({ gdrive_oauth_error: err.message });
        sendResponse({ success: false, error: err.message });
      }
    });
    return true; // Keep channel open for async
  } else if (message.command === 'DROPBOX_OAUTH_CONNECT') {
    // Token exchange goes through the OAuth relay — app secret never touches the browser
    const { appKey } = message;
    const redirectUri = chrome.identity.getRedirectURL('dropbox');

    const authParams = new URLSearchParams({
      client_id: appKey,
      redirect_uri: redirectUri,
      response_type: 'code',
      token_access_type: 'offline'
    });
    const authUrl = `https://www.dropbox.com/oauth2/authorize?${authParams.toString()}`;

    chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, async (responseUrl) => {
      try {
        if (chrome.runtime.lastError) {
          throw new Error(chrome.runtime.lastError.message || 'Auth flow cancelled');
        }
        if (!responseUrl) throw new Error('No response from Dropbox auth');

        const url = new URL(responseUrl);
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        if (error) throw new Error(`Dropbox error: ${error}`);
        if (!code) throw new Error('No authorization code received');

        // Exchange code for tokens via server-side proxy
        const tokenResp = await fetch(`${OAUTH_RELAY}/dropbox-token-exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code, redirect_uri: redirectUri })
        });

        if (!tokenResp.ok) {
          const err = await tokenResp.json().catch(() => ({}));
          throw new Error(`Token exchange failed: ${err.error_description || err.error || tokenResp.statusText}`);
        }

        const tokenData = await tokenResp.json();

        const connection = {
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token || '',
          email: tokenData.display_name || 'Dropbox',
          connectedAt: new Date().toISOString()
        };

        chrome.storage.local.set({ dropbox_connection: connection });
        sendResponse({ success: true, connection });
      } catch (err) {
        console.error('Dropbox OAuth error:', err);
        chrome.storage.local.set({ dropbox_oauth_error: err.message });
        sendResponse({ success: false, error: err.message });
      }
    });
    return true; // Keep channel open for async
  }
});

// Handle conversation export request
async function handleExportConversation(data, sendResponse) {
  try {
    // Validate required permissions
    const hasDownloadsPermission = await checkDownloadsPermission();
    if (!hasDownloadsPermission) {
      throw new Error('Missing "downloads" permission');
    }

    // Validate input data
    if (!data || !data.messages || !Array.isArray(data.messages)) {
      throw new Error('Invalid conversation data format');
    }

    // Get platform name from active tab
    const platform = await getCurrentPlatform();

    // Format content based on requested format
    const { content, mimeType, fileExt } = formatContent(
      data.messages,
      data.metadata,
      data.format,
      data.userCustomName,
      data.aiCustomName
    );

    // Generate filename with timestamp
    const filename = generateFilename(platform, fileExt);

    // Create downloadable blob
    const blob = new Blob([content], { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);

    // Initiate download
    await chrome.downloads.download({
      url: blobUrl,
      filename: filename,
      conflictAction: 'uniquify',
      saveAs: true
    });

    // Schedule blob cleanup (delayed to ensure download starts)
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);

    // Send success response
    sendResponse({ success: true, filename });
  } catch (error) {
    console.error('Export failed:', error);
    sendResponse({ 
      success: false, 
      error: error.message || 'Unknown export error' 
    });
  }
}

// Handle platform detection request
async function handleGetPlatform(sendResponse) {
  try {
    const platform = await getCurrentPlatform();
    sendResponse({ success: true, platform });
  } catch (error) {
    console.error('Platform detection failed:', error);
    sendResponse({ 
      success: false, 
      error: error.message || 'Unknown platform detection error' 
    });
  }
}

// Check if extension has downloads permission
function checkDownloadsPermission() {
  return new Promise(resolve => {
    chrome.permissions.contains({
      permissions: ['downloads']
    }, resolve);
  });
}

// Get current platform from active tab
function getCurrentPlatform() {
  return new Promise((resolve, reject) => {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      if (chrome.runtime.lastError || !tabs.length) {
        reject(new Error('No active tab found'));
        return;
      }

      try {
        const url = new URL(tabs[0].url);
        // Extract platform name from hostname (e.g., "claude" from "claude.ai")
        const platform = url.hostname.split('.')[0];
        resolve(platform || 'conversation');
      } catch {
        resolve('conversation'); // Fallback name
      }
    });
  });
}

// Format content based on requested format
function formatContent(messages, metadata, format, userCustomName, aiCustomName) {
  const replacements = {
    user: userCustomName || 'User',
    assistant: aiCustomName || 'Assistant'
  };

  switch (format) {
    case 'markdown':
      return {
        content: formatMarkdown(messages, replacements, metadata),
        mimeType: 'text/markdown',
        fileExt: 'md'
      };
    case 'json':
      return {
        content: JSON.stringify({ messages, metadata }, null, 2),
        mimeType: 'application/json',
        fileExt: 'json'
      };
    case 'jsonl':
      return {
        content: messages.map(msg => JSON.stringify(msg)).join('\n'),
        mimeType: 'application/jsonl+json',
        fileExt: 'jsonl'
      };
    default:
      throw new Error(`Unsupported format: ${format}`);
  }
}

// Format messages as Markdown
function formatMarkdown(messages, replacements, metadata) {
  let output = '';

  // Add metadata header if available
  if (metadata && Object.keys(metadata).length > 0) {
    output += '## Conversation Metadata\n';
    for (const [key, value] of Object.entries(metadata)) {
      output += `- **${key}**: ${value}\n`;
    }
    output += '\n';
  }

  // Format message history
  output += '## Conversation\n\n';
  messages.forEach(message => {
    const name = replacements[message.role] || message.role;
    output += `### ${name}\n\n${message.content}\n\n`;
  });

  return output;
}

// Generate standardized filename
function generateFilename(platform, extension) {
  const now = new Date();
  const date = now.toISOString().split('T')[0];
  const time = now.toTimeString().split(' ')[0].replace(/:/g, '-');
  return `${platform}_${date}_${time}.${extension}`;
}
