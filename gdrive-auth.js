/**
 * Google Drive Auth for CinderACE
 * Uses launchWebAuthFlow via background worker for cross-browser support
 * Works on Brave, Edge, Opera — not just Chrome
 * 
 * Client ID is public (visible in OAuth). Client secret stays server-side.
 * Token exchange and refresh go through the OAuth relay.
 */
const GDriveAuth = {
  CLIENT_ID: '171011822591-5nrhuiqj9e23tfgpsfbgktdappmjihrd.apps.googleusercontent.com',

  // Worker endpoints for server-side token operations (secret never touches the browser)
  TOKEN_EXCHANGE_URL: 'https://payments.kindledflamestudios.com/google-token-exchange',
  TOKEN_REFRESH_URL: 'https://payments.kindledflamestudios.com/google-token-refresh',

  /**
   * Connect to Google Drive via background worker OAuth
   * Returns connection object or null (if popup closed during auth)
   */
  async connect() {
    // Clear previous error
    await new Promise(r => chrome.storage.local.remove('gdrive_oauth_error', r));

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          command: 'GDRIVE_OAUTH_CONNECT',
          clientId: this.CLIENT_ID
        },
        (response) => {
          if (chrome.runtime.lastError) return resolve(null);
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
   * Disconnect from Google Drive
   */
  async disconnect() {
    const conn = await this.getConnection();
    if (conn?.accessToken) {
      // Revoke server-side
      await fetch(`https://oauth2.googleapis.com/revoke?token=${conn.accessToken}`, {
        method: 'POST'
      }).catch(() => {});
    }
    await new Promise(r => chrome.storage.local.remove(['gdrive_connection', 'gdrive_last_folder'], r));
  },

  /**
   * Get stored connection (or null)
   */
  async getConnection() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['gdrive_connection'], (result) => {
        resolve(result.gdrive_connection || null);
      });
    });
  },

  /**
   * Get fresh token — attempts refresh via server-side proxy, falls back to stored
   */
  async getFreshToken() {
    const conn = await this.getConnection();
    if (!conn) throw new Error('Not connected');

    // Try to refresh if we have a refresh token
    if (conn.refreshToken) {
      try {
        const resp = await fetch(this.TOKEN_REFRESH_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: conn.refreshToken })
        });
        const data = await resp.json();
        if (data.access_token) {
          conn.accessToken = data.access_token;
          await new Promise(r => chrome.storage.local.set({ gdrive_connection: conn }, r));
          return data.access_token;
        }
      } catch (e) {
        console.warn('[GDrive] Refresh failed:', e);
      }
    }
    return conn.accessToken;
  },

  /**
   * Store last used folder for auto-selection
   */
  async setLastFolder(folder) {
    return new Promise(r => chrome.storage.local.set({ gdrive_last_folder: folder }, r));
  },

  async getLastFolder() {
    return new Promise(r => {
      chrome.storage.local.get(['gdrive_last_folder'], (result) => {
        r(result.gdrive_last_folder || null);
      });
    });
  }
};
