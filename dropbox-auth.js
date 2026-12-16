/**
 * Dropbox Auth for CinderACE
 * Uses launchWebAuthFlow via background worker for cross-browser support
 * 
 * App key is public (visible in OAuth). App secret stays server-side.
 * Token exchange and refresh go through the OAuth relay.
 */
const DropboxAuth = {
  APP_KEY: '6s2bbnl33vrzrdq',

  // Worker endpoints for server-side token operations (secret never touches the browser)
  TOKEN_EXCHANGE_URL: 'https://payments.kindledflamestudios.com/dropbox-token-exchange',
  TOKEN_REFRESH_URL: 'https://payments.kindledflamestudios.com/dropbox-token-refresh',

  /**
   * Connect to Dropbox via background worker OAuth
   */
  async connect() {
    await new Promise(r => chrome.storage.local.remove('dropbox_oauth_error', r));

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          command: 'DROPBOX_OAUTH_CONNECT',
          appKey: this.APP_KEY
        },
        (response) => {
          if (chrome.runtime.lastError) return resolve(null);
          if (response?.success) {
            resolve(response.connection);
          } else {
            reject(new Error(response?.error || 'Dropbox OAuth failed'));
          }
        }
      );
    });
  },

  /**
   * Disconnect from Dropbox
   */
  async disconnect() {
    const conn = await this.getConnection();
    if (conn?.accessToken) {
      // Revoke token server-side
      await fetch('https://api.dropboxapi.com/2/auth/token/revoke', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${conn.accessToken}` }
      }).catch(() => {});
    }
    await new Promise(r => chrome.storage.local.remove(['dropbox_connection', 'dropbox_last_folder'], r));
  },

  /**
   * Get stored connection (or null)
   */
  async getConnection() {
    return new Promise((resolve) => {
      chrome.storage.local.get(['dropbox_connection'], (result) => {
        resolve(result.dropbox_connection || null);
      });
    });
  },

  /**
   * Get fresh token — attempts refresh via server-side proxy, falls back to stored
   */
  async getFreshToken() {
    const conn = await this.getConnection();
    if (!conn) throw new Error('Not connected to Dropbox');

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
          await new Promise(r => chrome.storage.local.set({ dropbox_connection: conn }, r));
          return data.access_token;
        }
      } catch (e) {
        console.warn('[Dropbox] Refresh failed:', e);
      }
    }
    return conn.accessToken;
  },

  /**
   * Store last used folder path
   */
  async setLastFolder(folder) {
    return new Promise(r => chrome.storage.local.set({ dropbox_last_folder: folder }, r));
  },

  async getLastFolder() {
    return new Promise(r => {
      chrome.storage.local.get(['dropbox_last_folder'], (result) => {
        r(result.dropbox_last_folder || null);
      });
    });
  }
};
