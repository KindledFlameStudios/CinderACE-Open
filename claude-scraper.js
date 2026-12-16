/**
 * Claude.ai Chat Scraper — v2 (API-first approach)
 * 
 * PRIMARY: Fetches conversation data from Claude's internal API.
 *   → Returns structured content blocks with thinking/text cleanly separated.
 *   → Uses existing session cookies (no API key needed).
 *
 * FALLBACK: DOM scraping if API fetch fails.
 *   → Uses font-claude-response-body for response text.
 *   → Thinking captured as remaining non-UI text (best-effort).
 *
 * Content scripts run at document_idle — DOM is already ready.
 */

// ── Message Listener (async-capable) ──────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.command === 'EXTRACT_CONVERSATION') {
        extractConversation()
            .then(data => sendResponse({ success: true, data }))
            .catch(error => {
                console.error('[Claude Scraper] Fatal error:', error);
                sendResponse({ success: false, error: error.message });
            });
        return true; // keep message channel open for async
    }
});

// ══════════════════════════════════════════════════════════════════
// MAIN EXTRACTION — tries API first, then DOM fallback
// ══════════════════════════════════════════════════════════════════
async function extractConversation() {
    const metadata = extractMetadata();

    // ── Try API-based extraction first ──
    try {
        const apiResult = await extractViaAPI();
        if (apiResult && apiResult.messages.length > 0) {
            return { messages: apiResult.messages, metadata: { ...metadata, ...apiResult.metadata } };
        }
    } catch (e) {
    }

    // ── Fallback: DOM-based extraction ──
    const domResult = extractViaDOM();
    return { messages: domResult, metadata };
}

// ══════════════════════════════════════════════════════════════════
// API-BASED EXTRACTION
// Fetches structured conversation data from Claude's internal API.
// The API returns content blocks: { type: "thinking", thinking: "..." }
// and { type: "text", text: "..." } — exactly the separation we need.
// ══════════════════════════════════════════════════════════════════
async function extractViaAPI() {
    // 1. Get conversation UUID from URL
    //    URL format: https://claude.ai/chat/{uuid}
    //    or project:  https://claude.ai/project/{proj_id}/chat/{uuid}
    const pathParts = window.location.pathname.split('/');
    const chatIndex = pathParts.lastIndexOf('chat');
    if (chatIndex === -1 || chatIndex >= pathParts.length - 1) {
        throw new Error('Not on a Claude conversation page (no /chat/{id} in URL)');
    }
    const conversationId = pathParts[chatIndex + 1];

    // 2. Get organization UUID
    //    Claude requires org context for API calls
    const orgId = await getOrganizationId();

    // 3. Fetch full conversation data
    const convUrl = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${conversationId}?tree=True&rendering_mode=messages`;

    const resp = await fetch(convUrl, {
        method: 'GET',
        credentials: 'include',  // sends session cookies
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json'
        }
    });

    if (!resp.ok) {
        throw new Error(`API returned ${resp.status}: ${resp.statusText}`);
    }

    const data = await resp.json();

    // 4. Parse messages from the response
    return parseAPIResponse(data);
}

// ── Get Organization ID ──────────────────────────────────────────
async function getOrganizationId() {
    // Try fetching from the organizations endpoint
    const resp = await fetch('https://claude.ai/api/organizations', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
    });

    if (!resp.ok) {
        throw new Error(`Failed to fetch organizations: ${resp.status}`);
    }

    const orgs = await resp.json();
    // Returns array of org objects — use the first one (personal account)
    if (Array.isArray(orgs) && orgs.length > 0) {
        return orgs[0].uuid;
    }
    throw new Error('No organizations found');
}

// ── Parse API Response ───────────────────────────────────────────
// Claude's API returns messages with structured content blocks.
// Each assistant message has a "content" array with typed blocks:
//   { type: "thinking", thinking: "..." }
//   { type: "text", text: "..." }
//   { type: "tool_use", ... }
//   { type: "tool_result", ... }
function parseAPIResponse(data) {
    const messages = [];
    let title = data.name || data.title || null;

    // Find the messages array — different API versions use different keys
    let rawMessages = null;

    if (data.chat_messages && Array.isArray(data.chat_messages)) {
        rawMessages = data.chat_messages;
    } else if (data.messages && Array.isArray(data.messages)) {
        rawMessages = data.messages;
    } else if (data.tree_state?.messages) {
        // Some responses nest under tree_state
        rawMessages = data.tree_state.messages;
    } else if (data.tree_state?.message_nodes) {
        // Tree format with nodes — extract messages from nodes
        rawMessages = Object.values(data.tree_state.message_nodes)
            .filter(node => node.message)
            .map(node => node.message)
            .sort((a, b) => {
                // Sort by index or created_at if available
                if (a.index !== undefined && b.index !== undefined) return a.index - b.index;
                if (a.created_at && b.created_at) return a.created_at.localeCompare(b.created_at);
                return 0;
            });
    }

    if (!rawMessages || rawMessages.length === 0) {
        return { messages: [], metadata: { title } };
    }


    // Process messages

    // Parse each message
    for (const msg of rawMessages) {
        const sender = (msg.sender || msg.role || '').toLowerCase();

        if (sender === 'human' || sender === 'user') {
            // Human messages — extract text (prefer content array over text field)
            let text = '';
            if (Array.isArray(msg.content) && msg.content.length > 0) {
                text = msg.content
                    .filter(b => b.type === 'text')
                    .map(b => b.text)
                    .join('\n');
            } else if (typeof msg.content === 'string' && msg.content.trim()) {
                text = msg.content;
            } else if (typeof msg.text === 'string') {
                text = msg.text;
            }

            // Extract user file attachments (images, documents)
            const fileAttachments = [];
            if (msg.files && msg.files.length > 0) {
                for (const f of msg.files) {
                    fileAttachments.push({
                        type: f.file_kind || 'file',
                        name: f.file_name || '',
                        uuid: f.file_uuid || '',
                        previewUrl: f.preview_url || f.thumbnail_url || ''
                    });
                }
            }
            // Extract text attachments with inline content
            if (msg.attachments && msg.attachments.length > 0) {
                for (const a of msg.attachments) {
                    fileAttachments.push({
                        type: a.file_type || 'text',
                        name: a.file_name || '',
                        extractedContent: a.extracted_content || null,
                        size: a.file_size || 0
                    });
                }
            }

            // Emit message if there's text OR attachments (screenshot-only messages)
            if (text.trim() || fileAttachments.length > 0) {
                const userMsg = { role: 'user', content: text.trim() };
                if (fileAttachments.length > 0) {
                    userMsg.attachments = fileAttachments;
                }
                messages.push(userMsg);
            }

        } else if (sender === 'assistant') {
            // Assistant messages — separate thinking from text
            // IMPORTANT: prefer content array over text field
            // (text field is often empty "" while content has the real blocks)
            let thinking = null;
            let content = '';

            if (Array.isArray(msg.content) && msg.content.length > 0) {
                // Structured content blocks — THIS IS THE GOLD
                const thinkingParts = [];
                const textParts = [];

                for (const block of msg.content) {
                    if (block.type === 'thinking' && block.thinking) {
                        thinkingParts.push(block.thinking);
                    } else if (block.type === 'redacted_thinking') {
                        thinkingParts.push('[Thinking redacted by model]');
                    } else if (block.type === 'text' && block.text) {
                        // Strip "not supported" placeholders from tool call blocks entirely
                        // These appear as fenced code blocks when Claude's API can't render tool_use/tool_result
                        // Instead of spamming a placeholder per tool call, we silently drop them
                        const cleaned = block.text
                            .replace(/```\nThis block is not supported on your current device yet\.\n```/g, '')
                            .trim();
                        if (cleaned) textParts.push(cleaned);
                    }
                }

                if (thinkingParts.length > 0) {
                    thinking = thinkingParts.join('\n\n');
                }
                content = textParts.join('\n\n');
            } else if (typeof msg.content === 'string' && msg.content.trim()) {
                content = msg.content;
            } else if (typeof msg.text === 'string') {
                content = msg.text;
            }

            if (content.trim() || thinking) {
                messages.push({
                    role: 'assistant',
                    content: content.trim(),
                    thinking: thinking || null
                });
            }
        }
        // Skip system messages
    }

    return { messages, metadata: { title } };
}

// ══════════════════════════════════════════════════════════════════
// DOM FALLBACK — used when API fetch fails
// Simplified version: extracts text, best-effort thinking separation
// ══════════════════════════════════════════════════════════════════
function extractViaDOM() {
    const messages = [];
    const container = findConversationContainer();

    if (!container) {
        return messages;
    }

    const allGroups = container.querySelectorAll('.group');
    const groups = Array.from(allGroups).filter(group => {
        const parent = group.parentElement?.closest('.group');
        return !parent || !container.contains(parent);
    });

    if (groups.length > 0) {
        groups.forEach(group => {
            const userMsg = group.querySelector('[data-testid="user-message"]');
            if (userMsg) {
                messages.push({ role: 'user', content: userMsg.textContent.trim() });
            } else {
                const result = extractAssistantDOM(group);
                if (result.content && result.content.length > 5) {
                    messages.push({
                        role: 'assistant',
                        content: result.content,
                        thinking: result.thinking || null
                    });
                }
            }
        });
    }

    return messages;
}

// ── Find Conversation Container (for DOM fallback) ───────────────
function findConversationContainer() {
    const main = document.querySelector('[role="main"]');
    if (main) return main;

    const mainEl = document.querySelector('main');
    if (mainEl) return mainEl;

    const selectors = ['.flex-1.overflow-hidden', '[class*="conversation"]', '[class*="thread"]'];
    for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.querySelectorAll('[data-testid="user-message"]').length > 0) return el;
    }

    const userMsgs = document.querySelectorAll('[data-testid="user-message"]');
    if (userMsgs.length > 0) {
        let candidate = userMsgs[0].parentElement;
        while (candidate && candidate !== document.body) {
            if (candidate.querySelectorAll('[data-testid="user-message"]').length === userMsgs.length)
                return candidate;
            candidate = candidate.parentElement;
        }
    }
    return null;
}

// ── Assistant DOM Extraction (simplified) ─────────────────────────
// Best-effort: uses font-claude-response-body for response,
// remaining text treated as thinking (may include noise)
function extractAssistantDOM(container) {
    const clone = container.cloneNode(true);

    // Get response body text
    const responseEls = clone.querySelectorAll(
        '.font-claude-response-body, [class*="font-claude-response"]'
    );
    const respParts = [];
    responseEls.forEach(el => {
        const t = el.textContent?.trim();
        if (t) respParts.push(t);
        el.remove();
    });
    const content = respParts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();

    // Remove UI noise
    ['button', '[role="toolbar"]', 'nav', '.sr-only', '[aria-hidden="true"]',
     'style', 'script', 'svg', 'img'].forEach(sel => {
        clone.querySelectorAll(sel).forEach(el => el.remove());
    });

    // Remaining = possible thinking (best effort)
    let leftover = (clone.textContent || '').trim()
        .replace(/\bDone\b/g, '').replace(/\bThinking\.{0,3}\b/g, '')
        .replace(/\bResult\b/g, '').replace(/\bShow more\b/gi, '')
        .replace(/\bShow less\b/gi, '').replace(/\bCopy\b/g, '')
        .replace(/\bRetry\b/g, '').replace(/\n{3,}/g, '\n\n').trim();

    const thinking = leftover.length > 30 ? leftover : null;

    return { thinking, content };
}

// ── Metadata Extraction ──────────────────────────────────────────
function extractMetadata() {
    const titleEl = document.querySelector(
        '[data-testid="chat-title-button"] .truncate, ' +
        'button[data-testid="chat-title-button"] div.truncate'
    );
    const title = titleEl?.textContent?.trim() || document.title || 'Untitled';

    let model = 'Unknown Model';
    const modelSelectors = [
        'button[data-testid*="model"]',
        '[class*="model-selector"]',
        '.text-xs.text-text-500'
    ];
    for (const sel of modelSelectors) {
        const el = document.querySelector(sel);
        if (el?.textContent?.includes('Claude') || el?.textContent?.includes('Opus') ||
            el?.textContent?.includes('Sonnet') || el?.textContent?.includes('Haiku')) {
            model = el.textContent.trim();
            break;
        }
    }

    return {
        title,
        platform: 'claude',
        url: window.location.href,
        exportDate: new Date().toISOString(),
        model
    };
}
