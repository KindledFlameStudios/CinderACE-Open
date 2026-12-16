// mistral-scraper.js — Extracts conversations from Mistral Le Chat (chat.mistral.ai)
// Platform #13 for CinderACE
"use strict";

const MISTRAL_SCROLL_MAX_ATTEMPTS = 50;

function captureInlineStyle(style, property) {
  return {
    value: style.getPropertyValue(property),
    priority: style.getPropertyPriority(property)
  };
}

function captureVisibleMessage(scrollContainer) {
  if (typeof scrollContainer.getBoundingClientRect !== 'function') return null;

  const viewport = scrollContainer.getBoundingClientRect();
  const messages = scrollContainer.querySelectorAll('[data-message-author-role]');
  for (const message of messages) {
    if (typeof message.getBoundingClientRect !== 'function') continue;
    const rect = message.getBoundingClientRect();
    if (rect.bottom > viewport.top && rect.top < viewport.bottom) {
      return { element: message, offset: rect.top - viewport.top };
    }
  }
  return null;
}

function getScrollOverflowY(element) {
  try {
    const computed = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(element)
      : (typeof getComputedStyle === 'function' ? getComputedStyle(element) : null);
    return computed?.overflowY || '';
  } catch (_) {
    return '';
  }
}

function findConversationScroller(messages) {
  if (!messages?.length) return null;

  // Walk from an actual message, nearest ancestor first. A class match alone
  // is not evidence of a scrollport: Mistral can leave a similarly styled
  // rounded wrapper outside the message tree.
  for (let candidate = messages[0].parentElement; candidate; candidate = candidate.parentElement) {
    if (!messages.every(message => candidate === message || candidate.contains?.(message))) continue;

    const overflowY = getScrollOverflowY(candidate);
    const scrollRange = candidate.scrollHeight - candidate.clientHeight;
    if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && scrollRange > 1) {
      return candidate;
    }
  }

  // In case the conversation is mounted under the document's native scroll
  // element but not under an ordinary HTMLElement ancestor in this DOM.
  const documentScroller = document.scrollingElement;
  if (documentScroller && messages.every(message => documentScroller === message || documentScroller.contains?.(message))) {
    const overflowY = getScrollOverflowY(documentScroller);
    if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        documentScroller.scrollHeight - documentScroller.clientHeight > 1) {
      return documentScroller;
    }
  }

  return null;
}

function beginScrollCapture() {
  const messages = Array.from(document.querySelectorAll('[data-message-author-role]'));
  const scrollContainer = findConversationScroller(messages);
  if (!scrollContainer) return null;
  const originalStyle = scrollContainer.style;
  const context = {
    container: scrollContainer,
    originalTop: scrollContainer.scrollTop,
    bottomDistance: scrollContainer.scrollHeight - scrollContainer.scrollTop,
    visibleMessage: captureVisibleMessage(scrollContainer),
    style: originalStyle && typeof originalStyle.setProperty === 'function' ? {
      scrollBehavior: captureInlineStyle(originalStyle, 'scroll-behavior'),
      overflowAnchor: captureInlineStyle(originalStyle, 'overflow-anchor')
    } : null
  };

  // Keep browser-driven movement on this scroller immediate and predictable
  // while history and reasoning content are inserted. Restore the exact inline
  // values and priorities after extraction.
  if (context.style) {
    originalStyle.setProperty('scroll-behavior', 'auto', 'important');
    originalStyle.setProperty('overflow-anchor', 'none', 'important');
  }
  return context;
}

/**
 * Scroll to load all messages (scroll UP to load older messages) without
 * repeatedly issuing the same top write or forcing the reader to the bottom.
 */
async function scrollToLoadAll(context) {
  const scrollContainer = context?.container;
  if (!scrollContainer || scrollContainer.scrollHeight <= scrollContainer.clientHeight + 100) {
    return { partial: false };
  }

  let lastHeight = scrollContainer.scrollHeight;
  let stableAttempts = 0;
  let totalAttempts = 0;

  while (totalAttempts < MISTRAL_SCROLL_MAX_ATTEMPTS) {
    if (scrollContainer.scrollTop !== 0) {
      scrollContainer.scrollTop = 0; // Scroll to top to trigger lazy load
    }
    await new Promise(r => setTimeout(r, 800));
    totalAttempts++;

    const newHeight = scrollContainer.scrollHeight;
    if (newHeight === lastHeight) {
      stableAttempts++;
      if (stableAttempts >= 3) break; // 3 consecutive no-change = done
    } else {
      stableAttempts = 0;
      lastHeight = newHeight;
    }
  }

  return {
    partial: stableAttempts < 3 && totalAttempts >= MISTRAL_SCROLL_MAX_ATTEMPTS
  };
}

function restoreCapturedScroll(context) {
  if (!context) return;

  const { container, style } = context;
  try {
    const anchor = context.visibleMessage;
    let targetTop = context.originalTop;
    if (anchor && (!container.contains || container.contains(anchor.element)) &&
        typeof anchor.element.getBoundingClientRect === 'function' &&
        typeof container.getBoundingClientRect === 'function') {
      const viewport = container.getBoundingClientRect();
      const rect = anchor.element.getBoundingClientRect();
      targetTop = container.scrollTop + (rect.top - viewport.top - anchor.offset);
    } else if (Number.isFinite(context.bottomDistance)) {
      targetTop = container.scrollHeight - context.bottomDistance;
    }

    const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = Math.max(0, Math.min(maxTop, targetTop));
  } catch (_) {
    // Scroll restoration is best-effort; preserve the extracted conversation.
  } finally {
    if (style && container.style) {
      try {
        if (style.scrollBehavior.value) {
          container.style.setProperty('scroll-behavior', style.scrollBehavior.value, style.scrollBehavior.priority);
        } else {
          container.style.removeProperty('scroll-behavior');
        }
        if (style.overflowAnchor.value) {
          container.style.setProperty('overflow-anchor', style.overflowAnchor.value, style.overflowAnchor.priority);
        } else {
          container.style.removeProperty('overflow-anchor');
        }
      } catch (_) {
        // Preserve export delivery even if the page changes the style target.
      }
    }
  }
}

/**
 * Extract text content from a markdown container, preserving structure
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

    // Inline — recurse
    for (const child of node.childNodes) walk(child);
  }

  walk(el);
  return lines.join('').replace(/\n{3,}/g, '\n\n').trim();
}

function getReasoningParts(root) {
  const parts = Array.from(root?.querySelectorAll?.('[data-message-part-type="reasoning"]') || []);
  if (root?.matches?.('[data-message-part-type="reasoning"]')) parts.unshift(root);
  return parts;
}

function getReasoningText(root) {
  return getReasoningParts(root).map(extractTextContent).filter(Boolean).join('\n\n');
}

function getControlledElements(button) {
  const ids = (button.getAttribute('aria-controls') || '').trim().split(/\s+/).filter(Boolean);
  return ids.map(id => document.getElementById?.(id)).filter(Boolean);
}

function getThinkingButtonState(button) {
  const expanded = button.getAttribute('aria-expanded');
  if (expanded === 'true') return 'open';
  if (expanded === 'false') return 'closed';

  const state = (button.getAttribute('data-state') || '').toLowerCase();
  if (state === 'open') return 'open';
  if (state === 'closed') return 'closed';
  return 'unknown';
}

/** Expand only known-closed controls whose reasoning text is not already readable. */
async function expandThinkingBlocks() {
  const assistantMsgs = document.querySelectorAll('[data-message-author-role="assistant"]');
  let expanded = 0;
  let partial = false;

  for (const msg of assistantMsgs) {
    // Count thinking toggle buttons in this message
    const thinkButtons = [];
    const buttons = msg.querySelectorAll('button');
    for (const btn of buttons) {
      const childDiv = btn.querySelector('div');
      const text = (childDiv?.textContent || btn.textContent || '').replace(/\u00a0/g, ' ').trim();
      if (text.includes('Thought for')) {
        thinkButtons.push(btn);
      }
    }

    if (thinkButtons.length === 0) continue;

    const attemptedTargets = new Set();
    for (const btn of thinkButtons) {
      const state = getThinkingButtonState(btn);
      if (state === 'open') continue;

      const controls = getControlledElements(btn);
      const controlIds = (btn.getAttribute('aria-controls') || '').trim().split(/\s+/).filter(Boolean);
      const targetKey = controlIds.length ? controlIds.join(' ') : null;
      if (targetKey && attemptedTargets.has(targetKey)) continue;

      const partsByTarget = controls.map(getReasoningParts);
      const controlledTargetsComplete = controlIds.length > 0 &&
        controls.length === controlIds.length &&
        partsByTarget.every(parts => parts.length > 0 && parts.every(part => !!extractTextContent(part)));
      const messageText = getReasoningText(msg);

      // Hidden mounted textContent is still extractable. If this control's
      // declared targets all have readable reasoning, clicking would only
      // collapse useful data. Missing IDs and targets without reasoning parts
      // remain incomplete even when another target already contains text.
      if (controlledTargetsComplete) continue;

      // Unknown legacy state may hydrate only when no reasoning text is
      // readable anywhere in the message: a state-less control could already
      // be open and collapse mounted content if clicked. Known-closed controls
      // may also hydrate explicitly identified missing or empty targets.
      if (!controlIds.length && messageText) continue;
      if (state === 'unknown' && messageText) {
        if (controlIds.length > 0 && !controlledTargetsComplete) partial = true;
        continue;
      }

      if (targetKey) attemptedTargets.add(targetKey);
      const beforeText = messageText;
      try {
        btn.click();
      } catch (_) {
        if (!messageText || controlIds.length > 0) partial = true;
        continue;
      }
      await new Promise(r => setTimeout(r, 400));
      const afterText = getReasoningText(msg);
      if (afterText && afterText !== beforeText) {
        expanded++;
      } else if (!messageText || controlIds.length > 0) {
        partial = true;
      }
    }
  }

  if (expanded > 0) {
    await new Promise(r => setTimeout(r, 500));
  }

  return { expanded, partial };
}

/**
 * Extract all messages from the current Mistral Le Chat conversation
 */
function extractMessages() {
  const messageEls = document.querySelectorAll('[data-message-author-role]');
  const messages = [];

  messageEls.forEach(msgEl => {
    const role = msgEl.getAttribute('data-message-author-role'); // 'user' or 'assistant'
    const messageId = msgEl.getAttribute('data-message-id') || '';

    // --- Extract thinking/reasoning ---
    let thinking = '';
    const reasoningParts = msgEl.querySelectorAll('[data-message-part-type="reasoning"]');
    if (reasoningParts.length > 0) {
      const reasoningTexts = [];
      reasoningParts.forEach(part => {
        const text = extractTextContent(part);
        if (text) reasoningTexts.push(text);
      });
      thinking = reasoningTexts.join('\n\n');
    }

    // --- Extract answer content ---
    let content = '';
    const answerParts = msgEl.querySelectorAll('[data-message-part-type="answer"]');
    if (answerParts.length > 0) {
      // Assistant messages with typed parts
      const answerTexts = [];
      answerParts.forEach(part => {
        const text = extractTextContent(part);
        if (text) answerTexts.push(text);
      });
      content = answerTexts.join('\n\n');
    } else {
      // User messages — no part-type attributes, get text directly
      // Find the text container (skip images, buttons, etc.)
      const textContainers = msgEl.querySelectorAll('.markdown-container-style, [data-testid="text-message-part"]');
      if (textContainers.length > 0) {
        const texts = [];
        textContainers.forEach(tc => {
          const text = extractTextContent(tc);
          if (text) texts.push(text);
        });
        content = texts.join('\n\n');
      } else {
        // Fallback for user messages without part-type or markdown containers
        // Use extractTextContent which skips style/script/svg elements
        const contentWrapper = msgEl.querySelector('div > div > div');
        if (contentWrapper) {
          content = extractTextContent(contentWrapper);
        }
      }
    }

    // --- Extract images ---
    const images = [];
    const imgEls = msgEl.querySelectorAll('img');
    imgEls.forEach(img => {
      const src = img.src || '';
      if (!src || src.includes('avatar') || src.includes('icon')) return;
      // Get full-res URL: strip CDN resize proxy if present
      let fullSrc = src;
      const cdnMatch = src.match(/cdn-cgi\/image\/[^/]+\/(https:\/\/.+)/);
      if (cdnMatch) fullSrc = cdnMatch[1];
      images.push({
        url: fullSrc,
        alt: img.alt || '',
        type: role === 'assistant' ? 'generated' : 'uploaded'
      });
    });

    // Build message object
    const msg = {
      role: role,
      content: content
    };
    if (thinking) msg.thinking = thinking;
    if (images.length > 0) msg.images = images;
    if (messageId) msg.messageId = messageId;

    messages.push(msg);
  });

  return messages;
}

/**
 * Extract conversation metadata
 */
function extractMetadata() {
  // Title: Mistral doesn't show it in the DOM, try sidebar active item
  let title = '';
  const activeChat = document.querySelector('[data-sidebar="menu-item"][data-active="true"]');
  if (activeChat) {
    title = activeChat.textContent?.trim() || '';
  }
  if (!title) {
    // Fallback: first user message as title
    const firstUser = document.querySelector('[data-message-author-role="user"]');
    if (firstUser) {
      title = (firstUser.textContent?.trim() || '').substring(0, 80);
      if (firstUser.textContent?.trim().length > 80) title += '...';
    }
  }

  // Model: not visible in DOM, check for any model indicators
  let model = '';
  // Sometimes shown in a dropdown or header
  const modelBtn = document.querySelector('[data-testid*="model"], [class*="model-select"]');
  if (modelBtn) model = modelBtn.textContent?.trim() || '';

  return {
    platform: 'Mistral Le Chat',
    title: title || 'Untitled Conversation',
    date: new Date().toISOString(),
    model: model || '',
    url: window.location.href
  };
}

// --- Message handler for extension communication ---

let mistralExtractionFlight = null;

async function extractMistralConversation() {
  let response;
  let scrollContext;
  try {
    scrollContext = beginScrollCapture();
    const historyLoad = await scrollToLoadAll(scrollContext);
    await new Promise(r => setTimeout(r, 500));

    // Expand only thinking that is confirmed closed and not already readable.
    const thinkingLoad = await expandThinkingBlocks();

    const messages = extractMessages();
    const metadata = extractMetadata();

    const warnings = [];
    if (historyLoad.partial) {
      warnings.push('History loading reached its attempt limit before the conversation stopped growing; captured history may be partial.');
    }
    if (thinkingLoad.partial) {
      warnings.push('Some explicitly associated Mistral thinking targets were missing or empty and could not be safely toggled; thinking capture may be partial.');
    }
    if (warnings.length > 0) {
      metadata.warnings = warnings;
      metadata.coverage = { complete: false, partial: true };
    }

    response = {
      success: true,
      data: {
        metadata: metadata,
        messages: messages
      }
    };
  } catch (err) {
    response = { success: false, error: err.message };
  } finally {
    restoreCapturedScroll(scrollContext);
  }
  return response;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.command === 'EXTRACT_CONVERSATION') {
    // Extraction requests carry no differing options, so callers arriving
    // during one capture can share its snapshot without starting another
    // scroll/style transaction on the same page.
    const flight = mistralExtractionFlight || (mistralExtractionFlight = extractMistralConversation());
    flight.then(response => {
      try {
        sendResponse(response);
      } catch (_) {
        // The popup may have closed; capture cleanup and single-flight release
        // must not depend on whether this response channel is still available.
      }
    }, error => {
      try {
        sendResponse({ success: false, error: error?.message || String(error) });
      } catch (_) {
        // See the success path above.
      }
    }).finally(() => {
      if (mistralExtractionFlight === flight) mistralExtractionFlight = null;
    });

    return true; // Keep message channel open for async response
  }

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
