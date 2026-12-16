/**
 * Google Drive Export for CinderACE
 * Handles folder search and file upload to Google Drive
 */
const GDriveExport = {

  /**
   * Search for folders in the user's Drive
   * @param {string} token - OAuth access token
   * @param {string} query - Search query (empty = list recent folders)
   * @returns {Array} folders with id, name
   */
  async searchFolders(token, query) {
    let q = "mimeType='application/vnd.google-apps.folder' and trashed=false";
    if (query) {
      // Search by name across all folders
      q += ` and name contains '${query.replace(/'/g, "\\'")}'`;
    } else {
      // Default: only show top-level folders in My Drive root
      q += " and 'root' in parents";
    }

    const params = new URLSearchParams({
      q: q,
      fields: 'files(id,name,modifiedTime)',
      orderBy: query ? 'modifiedTime desc' : 'name',
      pageSize: '50'
    });

    const url = `https://www.googleapis.com/drive/v3/files?${params}`;

    const resp = await fetch(url, {
      headers: { 'Authorization': `Bearer ${token}` }
    });


    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      console.error(`[GDrive] Search request failed (HTTP ${resp.status}).`);
      throw new Error(err.error?.message || `Drive API error: ${resp.status}`);
    }

    const data = await resp.json();
    return (data.files || []).map(f => ({
      id: f.id,
      name: f.name
    }));
  },

  /**
   * Upload a file to Google Drive
   * @param {string} token - OAuth access token  
   * @param {string} folderId - Target folder ID (null = root)
   * @param {string} fileName - Name for the file
   * @param {string} content - File content
   * @param {string} mimeType - MIME type of the content
   * @returns {object} { id, name, webViewLink }
   */
  async uploadFile(token, folderId, fileName, content, mimeType, convertToDoc) {
    // Use multipart upload for metadata + content in one request
    const metadata = {
      name: fileName,
      mimeType: convertToDoc ? 'application/vnd.google-apps.document' : mimeType
    };
    if (folderId) {
      metadata.parents = [folderId];
    }

    const boundary = 'cinderace_upload_boundary';
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify(metadata),
      `--${boundary}`,
      `Content-Type: ${mimeType}`,
      '',
      content,
      `--${boundary}--`
    ].join('\r\n');

    const resp = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`
        },
        body: body
      }
    );

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `Upload failed: ${resp.status}`);
    }

    const file = await resp.json();
    return file;
  },

  /**
   * Get MIME type and extension for export format
   */
  getFileInfo(format) {
    const map = {
      'markdown': { mime: 'text/markdown', ext: '.md', convertToDoc: false },
      'html': { mime: 'text/html', ext: '.html', convertToDoc: true },
      'txt': { mime: 'text/plain', ext: '.txt', convertToDoc: false },
      'json': { mime: 'application/json', ext: '.json', convertToDoc: false },
      'jsonl': { mime: 'application/jsonl', ext: '.jsonl', convertToDoc: false },
      'jsonl-clean': { mime: 'application/jsonl', ext: '.jsonl', convertToDoc: false },
      'pdf': { mime: 'application/pdf', ext: '.pdf', convertToDoc: false }
    };
    return map[format] || { mime: 'text/plain', ext: '.txt', convertToDoc: false };
  },

  /**
   * Export conversation to Google Drive
   * @param {string} token - Access token
   * @param {string} folderId - Target folder (null = root)
   * @param {string} fileName - File name without extension
   * @param {string} content - Formatted content
   * @param {string} format - Export format key
   */
  async exportConversation(token, folderId, fileName, content, format) {
    const { mime, ext, convertToDoc } = this.getFileInfo(format);
    const fullName = convertToDoc ? fileName : (fileName.endsWith(ext) ? fileName : `${fileName}${ext}`);
    return await this.uploadFile(token, folderId, fullName, content, mime, convertToDoc);
  },

  /**
   * Upload a Blob to Google Drive (for ZIP, PDF, binary files)
   * @param {string} token - Access token
   * @param {string} folderId - Target folder (null = root)
   * @param {string} fileName - Full file name with extension
   * @param {Blob} blob - Binary content
   * @param {string} mimeType - MIME type
   * @returns {object} { id, name, webViewLink }
   */
  async uploadBlob(token, folderId, fileName, blob, mimeType) {
    const metadata = { name: fileName, mimeType: mimeType };
    if (folderId) metadata.parents = [folderId];

    // Use FormData for proper multipart binary upload
    const form = new FormData();
    form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
    form.append('file', blob);

    const resp = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
      {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}` },
        body: form
      }
    );

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error?.message || `Drive upload error: ${resp.status}`);
    }
    return await resp.json();
  }
};
