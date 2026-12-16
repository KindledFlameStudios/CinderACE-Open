// pi-scraper.js — Extracts conversations from Pi.ai (pi.ai)
// Platform #14 for CinderACE
"use strict";

/**
 * Scroll to load all messages (scroll UP for lazy-loaded older messages)
 */
async function scrollToLoadAll() {
  const scrollContainer = document.querySelector(
    'div.scrollbar-gutter-both-edges'
  );
  if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 100) {
    return;
  }

  let lastHeight = scrollContainer.scrollHeight;
  let attempts = 0;
  const maxAttempts = 50;

  while (attempts < maxAttempts) {
    scrollContainer.scrollTop = 0;
    await new Promise(r => setTimeout(r, 800));

    const newHeight = scrollContainer.scrollHeight;
    if (newHeight === lastHeight) {
      attempts++;
      if (attempts >= 3) break;
    } else {
      attempts = 0;
      lastHeight = newHeight;
    }
  }

  // Scroll back to bottom
  scrollContainer.scrollTop = scrollContainer.scrollHeight;
  await new Promise(r => setTimeout(r, 300));
}

/**
 * Extract text content from a message element, preserving structure
 */
function extractTextContent(el) {
  if (!el) return '';
  const lines = [];

  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent;
      if (text.trim()) lines.push(text);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const tag = node.tagName.toLowerCase();

    // Skip non-content elements
    if (tag === 'button' || tag === 'style' || tag === 'script' || tag === 'svg') return;

    // Code blocks — preserve as fenced blocks
    if (tag === 'pre') {
      const codeEl = node.querySelector('code');
      if (codeEl) {
        const langClass = codeEl.className || '';
        const langMatch = langClass.match(/language-(\w+)/);
        const lang = langMatch ? langMatch[1] : '';
        lines.push('\n```' + lang + '\n' + codeEl.textContent.trim() + '\n```\n');
      } else {
        lines.push('\n```\n' + node.textContent.trim() + '\n```\n');
      }
      return;
    }

    // Block elements — add line breaks
    if (['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'br', 'hr'].includes(tag)) {
      if (tag === 'br') { lines.push('\n'); return; }
      if (tag === 'hr') { lines.push('\n---\n'); return; }
      for (const child of node.childNodes) walk(child);
      lines.push('\n');
      return;
    }

    // Inline elements — recurse
    for (const child of node.childNodes) walk(child);
  }

  walk(el);
  return lines.join('').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extract all messages from the current Pi.ai conversation
 *
 * Pi.ai DOM structure (from probe):
 *   div.scrollbar-gutter-both-edges (scroll container)
 *     div.t-body-chat (chat body)
 *       div.space-y-6 (message list)
 *         div.break-anywhere.flex.flex-col.gap-2.5 → AI message
 *         div.group.flex.items-center.justify-end.gap-3.break-anywhere → User message
 *
 * AI text lives in:   div.whitespace-pre-wrap.mb-4
 * User text lives in: div.rounded-10.bg-neutral-200
 *
 * No thinking blocks, no images, no audio — pure text platform.
 *
 * IMPORTANT: Pi splits messages across multiple div.space-y-6 containers:
 *   - t-body-chat > div.space-y-6 (older messages)
 *   - t-body-chat > div.pb-6 > div.relative.space-y-6 > div.space-y-6 (newer messages)
 * So we query ALL break-anywhere elements within chatBody instead of one container.
 */
function extractMessages() {
  const chatBody = document.querySelector('div.t-body-chat');
  if (!chatBody) return [];

  // Grab ALL message elements across all space-y-6 containers
  // Each message is a direct child of some space-y-6 with class 'break-anywhere'
  const allMessages = chatBody.querySelectorAll(':scope div.space-y-6 > div.break-anywhere');
  if (!allMessages.length) return [];

  const messages = [];

  for (const child of allMessages) {
    const classList = child.className || '';

    // Determine role: user messages have 'justify-end' (right-aligned)
    const isUser = classList.includes('justify-end');
    const role = isUser ? 'user' : 'assistant';

    let content = '';

    if (isUser) {
      // User message: text inside the rounded bubble
      const bubble = child.querySelector('div[class*="rounded-10"][class*="bg-neutral"]') ||
                     child.querySelector('div[class*="rounded"][class*="bg-neutral"]');
      if (bubble) {
        content = extractTextContent(bubble);
      } else {
        // Fallback: get whitespace-pre-wrap content
        const preWrap = child.querySelector('div[class*="whitespace-pre-wrap"]');
        if (preWrap) content = extractTextContent(preWrap);
      }
    } else {
      // AI message: text inside whitespace-pre-wrap paragraphs
      const textBlocks = child.querySelectorAll('div[class*="whitespace-pre-wrap"]');
      if (textBlocks.length > 0) {
        const texts = [];
        textBlocks.forEach(block => {
          const text = extractTextContent(block);
          if (text) texts.push(text);
        });
        content = texts.join('\n\n');
      } else {
        // Fallback: extract from the flex-1 content wrapper
        const wrapper = child.querySelector('div.flex-1');
        if (wrapper) content = extractTextContent(wrapper);
      }
    }

    // Skip empty messages and action-only elements (Copy, Good response, etc.)
    if (!content || content.length < 2) continue;

    // Filter out UI artifact text that might leak through
    if (content === 'Copy' || content === 'Good response' ||
        content === 'Bad response' || content === 'More options') continue;

    messages.push({
      role: role,
      content: content
    });
  }

  return messages;
}

/**
 * Extract conversation metadata
 */
function extractMetadata() {
  let title = '';

  // Try sidebar: active chat item
  // Pi sidebar shows chat history with truncated previews
  const activeChat = document.querySelector(
    'div[class*="cursor-pointer"][class*="bg-neutral-150"], ' +
    'div[class*="cursor-pointer"][class*="font-semibold"]'
  );
  if (activeChat) {
    const truncEl = activeChat.querySelector('div.truncate');
    if (truncEl) title = truncEl.textContent?.trim() || '';
  }

  if (!title) {
    // Fallback: use first user message as title
    const chatBody = document.querySelector('div.t-body-chat');
    if (chatBody) {
      const userMsgs = chatBody.querySelectorAll(':scope div.space-y-6 > div.break-anywhere');
      for (const child of userMsgs) {
        if ((child.className || '').includes('justify-end')) {
          const bubble = child.querySelector('div[class*="rounded-10"]') ||
                         child.querySelector('div[class*="whitespace-pre-wrap"]');
          if (bubble) {
            const text = bubble.textContent?.trim() || '';
            title = text.substring(0, 80);
            if (text.length > 80) title += '...';
            break;
          }
        }
      }
    }
  }

  return {
    platform: 'Pi',
    title: title || 'Untitled Conversation',
    date: new Date().toISOString(),
    model: 'Pi (Inflection AI)',
    url: window.location.href
  };
}

// --- Message handler for extension communication ---

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.command === 'EXTRACT_CONVERSATION') {
    (async () => {
      try {
        await scrollToLoadAll();
        await new Promise(r => setTimeout(r, 500));

        const messages = extractMessages();
        const metadata = extractMetadata();

        sendResponse({
          success: true,
          data: {
            metadata: metadata,
            messages: messages
          }
        });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();

    return true; // Keep message channel open for async response
  }

  // Pi has no images to fetch, but handle the command gracefully
  if (request.command === 'FETCH_IMAGES') {
    const records = Array.isArray(request.records)
      ? request.records
      : (request.urls || []).map((url, index) => ({ url, occurrenceId: `bridge-${index}` }));
    CinderACEMediaFetch.fetchImageRecordsBounded(records, {
      maxUrls: request.maxUrls,
      maxConcurrency: request.maxConcurrency,
      maxBytes: request.maxBytes,
      maxTotalBytes: request.maxTotalBytes,
      maxWidth: request.maxWidth,
      maxHeight: request.maxHeight,
      maxPixels: request.maxPixels
    }).then(results => sendResponse({ images: results }))
      .catch(err => sendResponse({ error: err.message }));
    return true;
  }
});
