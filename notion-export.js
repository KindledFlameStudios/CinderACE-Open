// notion-export.js — Convert CinderACE conversation data to Notion blocks
// Creates a beautifully formatted Notion page from exported AI conversations
"use strict";

const NotionExport = {
  MAX_CHILD_BLOCKS: 100,
  MAX_BLOCKS_PER_REQUEST: 1000,
  MAX_REQUEST_BYTES: 500000,
  MAX_CHILD_DEPTH: 2,

  // === Rich Text Helpers ===

  /**
   * Create a basic rich text object
   */
  text(content, annotations = {}) {
    if (!content) return [];
    // Notion rich_text content max is 2000 chars per object
    const chunks = [];
    for (let i = 0; i < content.length; i += 2000) {
      chunks.push({
        type: 'text',
        text: { content: content.slice(i, i + 2000) },
        annotations: {
          bold: annotations.bold || false,
          italic: annotations.italic || false,
          strikethrough: annotations.strikethrough || false,
          underline: annotations.underline || false,
          code: annotations.code || false,
          color: annotations.color || 'default'
        }
      });
    }
    return chunks;
  },

  /**
   * Parse simple markdown content into rich_text array
   * Handles: **bold**, *italic*, `code`, [links](url)
   */
  parseMarkdownToRichText(text) {
    if (!text) return [];
    const results = [];
    // Regex to match markdown patterns in order of priority
    const pattern = /(\*\*(.+?)\*\*|\*(.+?)\*|`(.+?)`|\[(.+?)\]\((.+?)\))/g;
    let lastIndex = 0;
    let match;

    while ((match = pattern.exec(text)) !== null) {
      // Add plain text before this match
      if (match.index > lastIndex) {
        const plain = text.slice(lastIndex, match.index);
        if (plain) results.push(...this.text(plain));
      }

      if (match[2]) {
        // **bold**
        results.push(...this.text(match[2], { bold: true }));
      } else if (match[3]) {
        // *italic*
        results.push(...this.text(match[3], { italic: true }));
      } else if (match[4]) {
        // `code`
        results.push(...this.text(match[4], { code: true }));
      } else if (match[5] && match[6]) {
        // [link text](url)
        results.push({
          type: 'text',
          text: { content: match[5], link: { url: match[6] } },
          annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' }
        });
      }
      lastIndex = match.index + match[0].length;
    }

    // Remaining text after last match
    if (lastIndex < text.length) {
      results.push(...this.text(text.slice(lastIndex)));
    }

    return results.length > 0 ? results : this.text(text);
  },

  // === Block Builders ===

  heading(level, content, color = 'default') {
    const type = `heading_${Math.min(Math.max(level, 1), 3)}`;
    return {
      object: 'block',
      type,
      [type]: {
        rich_text: this.text(content, { bold: true }),
        color,
        is_toggleable: false
      }
    };
  },

  paragraph(content, annotations = {}) {
    return {
      object: 'block',
      type: 'paragraph',
      paragraph: {
        rich_text: typeof content === 'string'
          ? this.parseMarkdownToRichText(content)
          : content
      }
    };
  },

  code(content, language = 'plain text') {
    // Notion supported languages (subset — fallback to 'plain text')
    const supported = [
      'abap','arduino','bash','basic','c','clojure','coffeescript','c++','c#','css',
      'dart','diff','docker','elixir','elm','erlang','flow','fortran','f#','gherkin',
      'glsl','go','graphql','groovy','haskell','html','java','javascript','json',
      'julia','kotlin','latex','less','lisp','livescript','lua','makefile','markdown',
      'markup','matlab','mermaid','nix','objective-c','ocaml','pascal','perl','php',
      'plain text','powershell','prolog','protobuf','python','r','reason','ruby',
      'rust','sass','scala','scheme','scss','shell','sql','swift','typescript',
      'vb.net','verilog','vhdl','visual basic','webassembly','xml','yaml','java/c/c++/c#'
    ];
    const lang = supported.includes(language.toLowerCase()) ? language.toLowerCase() : 'plain text';
    return {
      object: 'block',
      type: 'code',
      code: {
        rich_text: this.text(content),
        language: lang
      }
    };
  },

  toggle(label, childBlocks, color = 'default') {
    return {
      object: 'block',
      type: 'toggle',
      toggle: {
        rich_text: this.text(label, { bold: true }),
        color,
        children: childBlocks
      }
    };
  },

  validateBlockTree(blocks, path = 'children', depth = 0, isRoot = true) {
    if (!Array.isArray(blocks)) throw new Error('Notion export contains an invalid block tree. Nothing was sent. Choose Download to save the export locally.');
    if (!isRoot && blocks.length > this.MAX_CHILD_BLOCKS) {
      throw new Error(`This conversation exceeds Notion’s ${this.MAX_CHILD_BLOCKS}-child nested content limit. Nothing was sent. Choose Download to save the complete export locally.`);
    }
    const visit = (value, valuePath, childDepth) => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) visit(value[index], `${valuePath}[${index}]`, childDepth);
        return;
      }
      if (value.object === 'block' && typeof value.type !== 'string') {
        throw new Error('Notion export contains an invalid block. Nothing was sent. Choose Download to save the export locally.');
      }
      for (const key of Object.keys(value)) {
        const child = value[key];
        if (Array.isArray(child) && (key === 'children' || key === 'rich_text') && child.length > this.MAX_CHILD_BLOCKS) {
          const limitLabel = key === 'children' ? `${this.MAX_CHILD_BLOCKS}-child nested content` : `${this.MAX_CHILD_BLOCKS}-item rich-text`;
          throw new Error(`This conversation exceeds Notion’s ${limitLabel} limit. Nothing was sent. Choose Download to save the complete export locally.`);
        }
        if (key === 'children' && Array.isArray(child)) {
          const nextDepth = childDepth + 1;
          if (nextDepth > this.MAX_CHILD_DEPTH) {
            throw new Error(`This conversation exceeds Notion’s ${this.MAX_CHILD_DEPTH}-level nested block limit. Nothing was sent. Choose Download to save the complete export locally.`);
          }
          visit(child, `${valuePath}.${key}`, nextDepth);
        } else {
          visit(child, `${valuePath}.${key}`, childDepth);
        }
      }
    };
    blocks.forEach((block, index) => visit(block, `${path}[${index}]`, depth));
    return true;
  },

  validateRequestPayload(payload, label) {
    // Recheck each exact request body, including title rich-text arrays and
    // its children depth, after the complete tree passed pre-slicing checks.
    this.validateBlockTree([payload], `${label} payload`);
    let blockCount = 0;
    const countBlocks = value => {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value)) { value.forEach(countBlocks); return; }
      if (value.object === 'block') blockCount++;
      Object.values(value).forEach(countBlocks);
    };
    countBlocks(payload);
    if (blockCount > this.MAX_BLOCKS_PER_REQUEST) {
      throw new Error(`This conversation exceeds Notion’s ${this.MAX_BLOCKS_PER_REQUEST}-block request limit. Nothing was sent. Choose Download to save the complete export locally.`);
    }
    const serialized = JSON.stringify(payload);
    const bytes = new TextEncoder().encode(serialized).byteLength;
    if (bytes > this.MAX_REQUEST_BYTES) {
      throw new Error(`This conversation exceeds Notion’s 500 KB request-size limit. Nothing was sent. Choose Download to save the complete export locally.`);
    }
    return true;
  },

  callout(content, emoji = '🔥', color = 'gray_background') {
    return {
      object: 'block',
      type: 'callout',
      callout: {
        rich_text: typeof content === 'string'
          ? this.parseMarkdownToRichText(content)
          : content,
        icon: { type: 'emoji', emoji },
        color
      }
    };
  },

  divider() {
    return { object: 'block', type: 'divider', divider: {} };
  },

  quote(content) {
    return {
      object: 'block',
      type: 'quote',
      quote: {
        rich_text: typeof content === 'string'
          ? this.parseMarkdownToRichText(content)
          : content
      }
    };
  },

  bulletedList(content) {
    return {
      object: 'block',
      type: 'bulleted_list_item',
      bulleted_list_item: {
        rich_text: typeof content === 'string'
          ? this.parseMarkdownToRichText(content)
          : content
      }
    };
  },

  // === Content Parsing ===

  /**
   * Parse markdown content string into an array of Notion blocks.
   * Handles: headings, code blocks, lists, blockquotes, paragraphs
   */
  parseContentToBlocks(content) {
    if (!content) return [];
    const blocks = [];
    const lines = content.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Skip empty lines
      if (!line.trim()) { i++; continue; }

      // Code block (fenced)
      if (line.trim().startsWith('```')) {
        const lang = line.trim().slice(3).trim() || 'plain text';
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // skip closing ```
        blocks.push(this.code(codeLines.join('\n'), lang));
        continue;
      }

      // Headings
      const headingMatch = line.match(/^(#{1,3})\s+(.+)/);
      if (headingMatch) {
        blocks.push(this.heading(headingMatch[1].length, headingMatch[2].trim()));
        i++;
        continue;
      }

      // Blockquote
      if (line.trim().startsWith('> ')) {
        const quoteLines = [];
        while (i < lines.length && lines[i].trim().startsWith('> ')) {
          quoteLines.push(lines[i].trim().slice(2));
          i++;
        }
        blocks.push(this.quote(quoteLines.join('\n')));
        continue;
      }

      // Bulleted list
      if (line.match(/^\s*[-*]\s+/)) {
        blocks.push(this.bulletedList(line.replace(/^\s*[-*]\s+/, '')));
        i++;
        continue;
      }

      // Numbered list
      if (line.match(/^\s*\d+\.\s+/)) {
        const itemText = line.replace(/^\s*\d+\.\s+/, '');
        blocks.push({
          object: 'block',
          type: 'numbered_list_item',
          numbered_list_item: {
            rich_text: this.parseMarkdownToRichText(itemText)
          }
        });
        i++;
        continue;
      }

      // Regular paragraph — collect consecutive non-empty lines
      const paraLines = [];
      while (i < lines.length && lines[i].trim() &&
             !lines[i].trim().startsWith('```') &&
             !lines[i].match(/^#{1,3}\s/) &&
             !lines[i].trim().startsWith('> ') &&
             !lines[i].match(/^\s*[-*]\s+/) &&
             !lines[i].match(/^\s*\d+\.\s+/)) {
        paraLines.push(lines[i]);
        i++;
      }
      if (paraLines.length > 0) {
        blocks.push(this.paragraph(paraLines.join('\n')));
      }
    }

    return blocks;
  },

  // === Message Conversion ===

  /**
   * Get role display config
   * @param {string} role - Raw role string (user/assistant/system/human)
   * @param {Object} [customNames] - Optional custom display names
   * @param {string} [customNames.user] - Custom name for user role
   * @param {string} [customNames.ai] - Custom name for assistant/AI role
   */
  getRoleConfig(role, customNames = {}) {
    const userName = customNames.user || 'User';
    const aiName = customNames.ai || 'Assistant';
    const configs = {
      user:      { label: `👤 ${userName}`,  emoji: '👤', color: 'blue_background' },
      assistant: { label: `🤖 ${aiName}`,    emoji: '🤖', color: 'purple_background' },
      system:    { label: '⚙️ System',       emoji: '⚙️', color: 'gray_background' },
      human:     { label: `👤 ${userName}`,   emoji: '👤', color: 'blue_background' },
    };
    return configs[role?.toLowerCase()] || { label: `💬 ${role || 'Unknown'}`, emoji: '💬', color: 'default' };
  },

  /**
   * Convert a single message object into an array of Notion blocks
   * Message shape: { role, content, thinking, research, model, timestamp }
   * @param {Object} msg - Message object
   * @param {Object} [customNames] - Custom display names { user, ai }
   */
  messageToBlocks(msg, customNames = {}) {
    const blocks = [];
    const roleConfig = this.getRoleConfig(msg.role, customNames);

    // Role header as a colored callout
    const headerParts = [roleConfig.label];
    if (msg.model) headerParts.push(`  ·  ${msg.model}`);
    if (msg.timestamp) headerParts.push(`  ·  ${msg.timestamp}`);
    blocks.push(this.callout(headerParts.join(''), roleConfig.emoji, roleConfig.color));

    // Thinking block → collapsible toggle
    if (msg.thinking) {
      const thinkingBlocks = this.parseContentToBlocks(msg.thinking);
      if (thinkingBlocks.length > 0) {
        blocks.push(this.toggle('💭 Thinking', thinkingBlocks, 'yellow_background'));
      }
    }

    // Research/web search block → collapsible toggle
    if (msg.research) {
      const researchBlocks = this.parseContentToBlocks(msg.research);
      if (researchBlocks.length > 0) {
        blocks.push(this.toggle('🔍 Research', researchBlocks, 'green_background'));
      }
    }

    // Main content
    if (msg.content) {
      const contentBlocks = this.parseContentToBlocks(msg.content);
      blocks.push(...contentBlocks);
    }

    // Divider after each message
    blocks.push(this.divider());

    return blocks;
  },

  // === Main Conversion ===

  /**
   * Convert a full conversation to Notion page creation payload.
   * Returns { properties, children } ready for POST /v1/pages
   *
   * @param {Object} conversation - { title, platform, messages, model, exportDate, url, customNames }
   * @param {string} parentId - Notion page or database ID to create under
   */
  conversationToPage(conversation, parentId) {
    const { title, platform, messages, model, exportDate, url, customNames } = conversation;

    // Build metadata callout at top of page
    const metaParts = [];
    if (platform) metaParts.push(`Platform: ${platform}`);
    if (model) metaParts.push(`Model: ${model}`);
    if (messages?.length) metaParts.push(`Messages: ${messages.length}`);
    if (exportDate) metaParts.push(`Exported: ${exportDate}`);
    if (url) metaParts.push(`Source: ${url}`);

    const allBlocks = [];

    // Metadata header
    allBlocks.push(this.callout(metaParts.join('  ·  '), '🔥', 'orange_background'));
    allBlocks.push(this.divider());

    // Convert each message
    if (messages && messages.length > 0) {
      for (const msg of messages) {
        const msgBlocks = this.messageToBlocks(msg, customNames || {});
        allBlocks.push(...msgBlocks);
      }
    }

    // Footer
    allBlocks.push(this.divider());
    allBlocks.push(this.callout(
      `Exported by CinderACE — kindledflamestudios.com`,
      '🔥',
      'gray_background'
    ));

    // Inspect the complete prospective tree before the top-level create-page
    // batch is sliced. Nested children are never silently shortened.
    this.validateBlockTree(allBlocks);

    // Build page payload — Notion caps create_page at 100 children
    const pagePayload = {
      parent: parentId.includes('-')
        ? { page_id: parentId }
        : { page_id: parentId },
      properties: {
        title: {
          title: this.text(title || 'CinderACE Export')
        }
      },
      children: allBlocks.slice(0, 100)
    };

    // Return remaining blocks for batch append if > 100
    const remainingBlocks = allBlocks.slice(100);
    const appendBatches = [];
    for (let i = 0; i < remainingBlocks.length; i += 100) {
      appendBatches.push(remainingBlocks.slice(i, i + 100));
    }
    this.validateRequestPayload(pagePayload, 'create page');
    for (const batch of appendBatches) this.validateRequestPayload({ children: batch }, 'append children');

    return {
      pagePayload,
      remainingBlocks, // Caller must PATCH these in batches of 100
      appendBatches,
      totalBlocks: allBlocks.length
    };
  },

  // === Notion API Interaction ===

  NOTION_API_VERSION: '2022-06-28',
  NOTION_API_BASE: 'https://api.notion.com/v1',

  /**
   * Make an authenticated Notion API request
   */
  async apiRequest(endpoint, method, body, accessToken) {
    const response = await fetch(`${this.NOTION_API_BASE}${endpoint}`, {
      method,
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Notion-Version': this.NOTION_API_VERSION
      },
      body: body ? JSON.stringify(body) : undefined
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(`Notion API ${response.status}: ${error.message || response.statusText}`);
    }

    return response.json();
  },

  /**
   * Create a Notion page and append all blocks (handling 100-block limit)
   * Returns the created page object
   */
  async createPage(conversation, parentId, accessToken, onProgress) {
    const { pagePayload, appendBatches, totalBlocks } = this.conversationToPage(conversation, parentId);

    if (onProgress) onProgress({ stage: 'creating', totalBlocks, sent: 0 });

    // Step 1: Create the page with first 100 blocks
    const page = await this.apiRequest('/pages', 'POST', pagePayload, accessToken);
    let sent = Math.min(100, totalBlocks);

    if (onProgress) onProgress({ stage: 'appending', totalBlocks, sent });

    // Step 2: Append remaining blocks in batches of 100
    if (appendBatches.length > 0) {
      for (const batch of appendBatches) {
        // Respect rate limit — 3 req/sec max
        await new Promise(r => setTimeout(r, 350));
        await this.apiRequest(
          `/blocks/${page.id}/children`,
          'PATCH',
          { children: batch },
          accessToken
        );
        sent += batch.length;
        if (onProgress) onProgress({ stage: 'appending', totalBlocks, sent });
      }
    }

    if (onProgress) onProgress({ stage: 'complete', totalBlocks, sent, pageUrl: page.url });

    return page;
  },

  /**
   * Search user's Notion workspace for pages to export into
   * Returns array of { id, title, icon, lastEdited }
   */
  async searchPages(accessToken, query = '') {
    const body = {
      filter: { property: 'object', value: 'page' },
      sort: { direction: 'descending', timestamp: 'last_edited_time' },
      page_size: 20
    };
    if (query) body.query = query;

    const result = await this.apiRequest('/search', 'POST', body, accessToken);

    return (result.results || []).map(page => {
      // Extract title from properties
      let title = 'Untitled';
      const titleProp = page.properties?.title || page.properties?.Name;
      if (titleProp?.title?.[0]?.plain_text) {
        title = titleProp.title[0].plain_text;
      }

      return {
        id: page.id,
        title,
        icon: page.icon?.emoji || page.icon?.external?.url || '📄',
        lastEdited: page.last_edited_time,
        url: page.url
      };
    });
  },

  // === OAuth ===
  // OAuth is handled by notion-auth.js via chrome.identity.launchWebAuthFlow
  // No external redirects. No data passes through any server we control.
  // See notion-auth.js for the full auth flow.

};

// Make available in different contexts
if (typeof module !== 'undefined' && module.exports) {
  module.exports = NotionExport;
}
