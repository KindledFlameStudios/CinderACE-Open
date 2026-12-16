// notion-auth.js — Notion OAuth via chrome.identity + server-side token exchange
// Client ID is public (visible in OAuth manifest). Client secret stays server-side.
// The extension sends the auth code to the worker, which exchanges it for a token.
"use strict";

const NotionAuth = {

  // Public client ID (meant to be visible in OAuth — not a secret)
  CLIENT_ID: '30cd872b-594c-8119-99cf-0037374874e1',

  // Worker endpoint for server-side token exchange (secret never touches the browser)
  TOKEN_EXCHANGE_URL: 'https://payments.kindledflamestudios.com/notion-token-exchange',

  /**
   * Get the Chrome-internal redirect URI.
   * Format: https://<extension-id>.chromiumapp.org/notion
   * This URL NEVER hits any real server — Chrome intercepts it internally.
   * Register this exact URL in Notion integration dashboard > OAuth Domain & URIs > Redirect URIs
   */
  getRedirectUri() {
    return chrome.identity.getRedirectURL('notion');
  },

  /**
   * Build the Notion OAuth authorization URL
   */
  _buildAuthUrl() {
    const params = new URLSearchParams({
      client_id: this.CLIENT_ID,
      redirect_uri: this.getRedirectUri(),
      response_type: 'code',
      owner: 'user'
    });
    return `https://api.notion.com/v1/oauth/authorize?${params.toString()}`;
  },

  /**
   * Launch the full OAuth flow via background service worker.
   * 
   * The popup may close when Chrome's auth window opens, so the background
   * handles the entire flow and stores the result in chrome.storage.
   * If the popup is still open when it completes, we get the response directly.
   * If not, the next popup open will read the stored connection.
   *
   * Returns: { accessToken, workspaceName, workspaceIcon, workspaceId }
   * Throws: Error on user cancel or API failure
   */
  async connect() {
    // Clear any previous OAuth error
    await new Promise(r => chrome.storage.local.remove('notion_oauth_error', r));

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          command: 'NOTION_OAUTH_CONNECT',
          clientId: this.CLIENT_ID
        },
        (response) => {
          // If popup closed during auth, this callback never fires.
          // That's fine — background stores result in chrome.storage anyway.
          if (chrome.runtime.lastError) {
            // Popup may have closed — not an error, background continues
            return resolve(null);
          }
          if (response?.success) {
            resolve(response.connection);
          } else {
            reject(new Error(response?.error || 'OAuth flow failed'));
          }
        }
      );
    });
  },

  /**
   * Exchange authorization code for access token via server-side proxy.
   * The client secret lives in the worker's env vars — never in the extension.
   */
  async _exchangeCode(code) {
    const response = await fetch(this.TOKEN_EXCHANGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: code,
        redirect_uri: this.getRedirectUri()
      })
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      throw new Error(`Token exchange failed: ${err.error || response.statusText}`);
    }

    return response.json();
  },

  // === Storage Helpers ===

  /**
   * Store connection data in chrome.storage.local
   */
  _store(connection) {
    return new Promise((resolve) => {
      chrome.storage.local.set({ notion_connection: connection }, resolve);
    });
  },

  /**
   * Get stored Notion connection (null if not connected)
   */
  async getConnection() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['notion_connection'], (result) => {
        resolve(result.notion_connection || null);
      });
    });
  },

  /**
   * Check if we have an active Notion connection
   */
  async isConnected() {
    const conn = await this.getConnection();
    return conn !== null && !!conn.accessToken;
  },

  /**
   * Disconnect — removes stored token. Does NOT revoke on Notion's side
   * (Notion doesn't have a token revocation endpoint for public integrations).
   * User can remove the integration from their Notion settings independently.
   */
  async disconnect() {
    return new Promise((resolve) => {
      chrome.storage.local.remove(['notion_connection', 'notion_last_page'], resolve);
    });
  },

  /**
   * Store the last-used parent page (for convenience on repeat exports)
   */
  async setLastPage(pageId, pageTitle) {
    return new Promise((resolve) => {
      chrome.storage.local.set({
        notion_last_page: { id: pageId, title: pageTitle }
      }, resolve);
    });
  },

  /**
   * Get the last-used parent page
   */
  async getLastPage() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['notion_last_page'], (result) => {
        resolve(result.notion_last_page || null);
      });
    });
  },

  // === Initialization ===

  /**
   * Initialize with client ID.
   * Client secret is no longer accepted — token exchange goes through the worker.
   */
  init(clientId) {
    this.CLIENT_ID = clientId;
    return this;
  },

  /**
   * Validate that a stored connection still works by making a test API call.
   * Useful on extension startup to check if the token is still valid.
   */
  async validateConnection() {
    const conn = await this.getConnection();
    if (!conn?.accessToken) return false;

    try {
      const response = await fetch('https://api.notion.com/v1/users/me', {
        headers: {
          'Authorization': `Bearer ${conn.accessToken}`,
          'Notion-Version': '2022-06-28'
        }
      });
      return response.ok;
    } catch {
      return false;
    }
  }

};

// Make available in different contexts
if (typeof module !== 'undefined' && module.exports) {
  module.exports = NotionAuth;
}
