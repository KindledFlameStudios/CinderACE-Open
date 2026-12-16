/**
 * Dropbox Export for CinderACE
 * Handles folder listing and file upload to Dropbox
 */
const DropboxExport = {

  /**
   * List folders in Dropbox
   * @param {string} token - OAuth access token
   * @param {string} path - Folder path ("" = root)
   * @returns {Array} folders with path, name
   */
  async listFolders(token, path) {

    const resp = await fetch('https://api.dropboxapi.com/2/files/list_folder', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        path: path || '',
        include_non_downloadable_files: false
      })
    });


    if (!resp.ok) {
      const errText = await resp.text();
      console.error(`[Dropbox] List request failed (HTTP ${resp.status}).`);
      let errMsg;
      try { errMsg = JSON.parse(errText)?.error_summary; } catch(e) {}
      throw new Error(errMsg || `Dropbox API error ${resp.status}: ${errText.substring(0, 200)}`);
    }

    const data = await resp.json();
    const folders = (data.entries || [])
      .filter(e => e['.tag'] === 'folder')
      .map(f => ({
        path: f.path_lower,
        name: f.name
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return folders;
  },

  /**
   * Search for folders by name
   * @param {string} token - OAuth access token
   * @param {string} query - Search query
   * @returns {Array} folders with path, name
   */
  async searchFolders(token, query) {
    if (!query) return this.listFolders(token, '');


    const resp = await fetch('https://api.dropboxapi.com/2/files/search_v2', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        query: query,
        options: {
          file_categories: [{ '.tag': 'folder' }],
          max_results: 20
        }
      })
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error_summary || `Search failed: ${resp.status}`);
    }

    const data = await resp.json();
    const folders = (data.matches || [])
      .filter(m => m.metadata?.metadata?.['.tag'] === 'folder')
      .map(m => ({
        path: m.metadata.metadata.path_lower,
        name: m.metadata.metadata.name
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return folders;
  },

  /**
   * Upload a file to Dropbox
   * @param {string} token - OAuth access token
   * @param {string} folderPath - Target folder path ("" = root)
   * @param {string} fileName - File name with extension
   * @param {string} content - File content
   * @returns {object} { name, path_display, id }
   */
  async uploadFile(token, folderPath, fileName, content) {
    const fullPath = folderPath
      ? `${folderPath}/${fileName}`
      : `/${fileName}`;


    const resp = await fetch('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({
          path: fullPath,
          mode: 'add',
          autorename: true,
          mute: false
        })
      },
      body: content
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      console.error(`[Dropbox] Upload request failed (HTTP ${resp.status}).`);
      throw new Error(err.error_summary || `Upload failed: ${resp.status}`);
    }

    const file = await resp.json();
    return file;
  },

  /**
   * Get file extension for export format
   */
  getFileExt(format) {
    const map = {
      'markdown': '.md',
      'html': '.html',
      'txt': '.txt',
      'json': '.json',
      'jsonl': '.jsonl',
      'jsonl-clean': '.jsonl',
      'pdf': '.pdf'
    };
    return map[format] || '.txt';
  },

  /**
   * Export conversation to Dropbox
   */
  async exportConversation(token, folderPath, fileName, content, format) {
    const ext = this.getFileExt(format);
    const fullName = fileName.endsWith(ext) ? fileName : `${fileName}${ext}`;
    return await this.uploadFile(token, folderPath, fullName, content);
  },

  /**
   * Upload a Blob to Dropbox (for ZIP, PDF, binary files)
   * @param {string} token - Access token
   * @param {string} folderPath - Target folder path ("" = root)
   * @param {string} fileName - Full file name with extension
   * @param {Blob} blob - Binary content
   * @returns {object} { name, path_display, id }
   */
  async uploadBlob(token, folderPath, fileName, blob) {
    const fullPath = folderPath ? `${folderPath}/${fileName}` : `/${fileName}`;


    const resp = await fetch('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': JSON.stringify({
          path: fullPath,
          mode: 'add',
          autorename: true,
          mute: false
        })
      },
      body: blob
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error_summary || `Upload failed: ${resp.status}`);
    }

    const file = await resp.json();
    return file;
  }
};
