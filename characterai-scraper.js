/**
 * CinderACE — Character.ai Chat Scraper
 * Platform #12: character.ai
 * Extracts: text messages, character avatar, username
 *
 * DOM Architecture (Next.js + React, Tailwind utility classes):
 *   #chat-messages → flex-col-reverse container (newest first in DOM!)
 *     → div.group.relative.max-w-3xl (message wrappers)
 *       → swiper container (every message has swiper for alt responses)
 *         → .swiper-slide-active → actual message content
 *
 *   Character (AI) messages:
 *     - Layout: flex-row (left-aligned, ml-0 md:ml-6)
 *     - Avatar: <img alt="CharacterName"> inside <span title="CharacterName">
 *     - Bubble: .bg-secondary
 *     - Text: .prose inside .swiper-slide-active
 *
 *   User messages:
 *     - Layout: flex-row-reverse (right-aligned, mr-0 md:mr-6)
 *     - Avatar: <span title="Username" class="character-gradient-*">
 *     - Bubble: bg-surface-elevation-3 or [data-testid="completed-message"]
 *     - Text: .prose inside .swiper-slide-active
 *
 *   No timestamps in DOM — Character.ai does not expose message times
 *   Pagination: scroll-based (scroll up to load older messages)
 */

class CharacterAIScraper {
    constructor() {
        this.platformId = 'characterai';
    }

    /**
     * Main entry point — extract all messages from current chat
     */
    async extractConversation() {
        const chatContainer = document.getElementById('chat-messages');
        if (!chatContainer) {
            return { error: 'No chat container found. Make sure a Character.ai chat is open.' };
        }

        const children = [...chatContainer.children];
        if (children.length === 0) {
            return { error: 'No messages found in chat.' };
        }

        // Container is flex-col-reverse — DOM order is newest first
        // Reverse to get chronological order
        const chronological = children.reverse();

        // Extract character name and username
        const detectedCharacterName = this.getCharacterName(chatContainer);
        // Keep the legacy top-level character fallback, but never promote the
        // generic label to a conversation title.
        const characterName = detectedCharacterName || 'Character';
        const userName = this.getUserName(chatContainer);

        const messages = [];

        for (const wrapper of chronological) {
            const msg = this.parseMessage(wrapper, characterName, userName);
            if (msg) {
                messages.push(msg);
            }
        }

        // Get character avatar URL
        const avatarImg = chatContainer.querySelector('img[alt]');
        const avatarUrl = avatarImg?.src || null;

        const exportedAt = new Date().toISOString();
        const metadata = {
            platform: 'characterai',
            date: exportedAt,
            capturedTitle: detectedCharacterName || null,
            capturedTitleSource: detectedCharacterName ? 'derived-character-name' : null
        };
        if (detectedCharacterName) metadata.title = detectedCharacterName;

        return {
            platform: 'character.ai',
            character: characterName,
            user: userName,
            avatarUrl,
            url: window.location.href,
            chatId: window.location.pathname.split('/').pop(),
            messages,
            exportedAt,
            messageCount: messages.length,
            metadata,
            note: 'Character.ai does not expose message timestamps in the DOM'
        };
    }

    /**
     * Parse a single message wrapper into structured data
     */
    parseMessage(wrapper, characterName, userName) {
        // Skip non-message elements (ads, system notices, etc.)
        if (!wrapper.classList.contains('group')) return null;

        // Determine role: user messages have flex-row-reverse layout
        const layoutDiv = wrapper.querySelector('[class*="flex-row-reverse"]');
        const isUser = !!layoutDiv;

        // Get text from the active swiper slide's prose element
        const activeSlide = wrapper.querySelector('.swiper-slide-active');
        const proseEl = activeSlide
            ? activeSlide.querySelector('[class*="prose"]')
            : wrapper.querySelector('[class*="prose"]');

        if (!proseEl) return null;

        // Extract text content preserving basic structure
        const text = this.extractText(proseEl);
        if (!text.trim()) return null;

        // Get author name
        let author;
        if (isUser) {
            // User: span with character-gradient class has title="Username"
            const userSpan = wrapper.querySelector('span[class*="character-gradient"]');
            author = userSpan?.getAttribute('title') || userName || 'User';
        } else {
            // Character: img[alt] has the character name
            const charImg = wrapper.querySelector('img[alt]');
            author = charImg?.alt || characterName || 'Character';
        }

        return {
            role: isUser ? 'user' : 'assistant',
            author,
            text
        };
    }

    /**
     * Extract clean text from a prose element, preserving paragraphs and line breaks
     */
    extractText(proseEl) {
        let text = '';
        const walk = (node) => {
            if (node.nodeType === Node.TEXT_NODE) {
                text += node.textContent;
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                const tag = node.tagName.toLowerCase();
                // Add line breaks for block elements
                if (['p', 'br', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(tag)) {
                    if (text && !text.endsWith('\n')) text += '\n';
                }
                if (tag === 'li') {
                    text += '- ';
                }
                for (const child of node.childNodes) {
                    walk(child);
                }
                if (['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol'].includes(tag)) {
                    if (!text.endsWith('\n')) text += '\n';
                }
            }
        };
        walk(proseEl);
        return text.trim();
    }

    /**
     * Get a specific character name from role-aware, known DOM sources.
     * The generic "Character" label is only a legacy fallback, not a title.
     */
    getCharacterName(container) {
        const specificName = (value) => {
            const name = typeof value === 'string' ? value.trim() : '';
            return name || null;
        };

        // 1. Character.ai's established assistant message wrapper. Exclude
        // right-aligned user wrappers before reading their avatar alt text.
        for (const wrapper of Array.from(container.children || [])) {
            if (!wrapper.classList?.contains('group')) continue;
            if (wrapper.querySelector('[class*="flex-row-reverse"]')) continue;
            const assistantAvatar = wrapper.querySelector('img[alt]');
            const name = specificName(assistantAvatar?.alt || assistantAvatar?.getAttribute('alt'));
            if (name) return name;
        }

        // 2. From textarea placeholder ("Message CharacterName...")
        const textarea = document.querySelector('textarea[placeholder^="Message "]');
        if (textarea) {
            const match = textarea.placeholder.match(/^Message (.+?)\.\.\.$/);
            const name = specificName(match?.[1]);
            if (name) return name;
        }

        // 3. From page title
        const titleMatch = document.title.match(/^Chat with (.+?) \|/);
        const name = specificName(titleMatch?.[1]);
        if (name) return name;

        return null;
    }

    /**
     * Get username from available DOM sources
     */
    getUserName(container) {
        // From user message avatar span with character-gradient class
        const userSpan = container.querySelector('span[class*="character-gradient"][title]');
        if (userSpan) return userSpan.getAttribute('title');

        // From user message name text
        const userMsgLayout = container.querySelector('[class*="flex-row-reverse"]');
        if (userMsgLayout) {
            const nameDiv = userMsgLayout.querySelector('.text-sm');
            if (nameDiv?.textContent?.trim()) return nameDiv.textContent.trim();
        }

        return 'User';
    }
}

// --- Scroll pagination: load all messages before extracting ---

async function scrollToLoadAll(container) {
    const scrollEl = container;
    let previousHeight = 0;
    let attempts = 0;
    const maxAttempts = 50; // Safety limit

    // Since it's flex-col-reverse, scroll UP means going to scrollTop = 0
    // Actually in reverse flex, scrolling "up" to get older messages means
    // we need to scroll towards the bottom of the scroll container
    while (attempts < maxAttempts) {
        const currentHeight = scrollEl.scrollHeight;

        if (currentHeight === previousHeight) {
            // No new content loaded, try one more time after a longer wait
            await new Promise(r => setTimeout(r, 1000));
            if (scrollEl.scrollHeight === currentHeight) break;
        }

        previousHeight = currentHeight;

        // In flex-col-reverse, older messages load when scrolling down
        scrollEl.scrollTop = scrollEl.scrollHeight;
        await new Promise(r => setTimeout(r, 500));
        attempts++;
    }

    return attempts;
}

// --- Message handler for extension communication ---

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.command === 'EXTRACT_CONVERSATION') {
        const scraper = new CharacterAIScraper();

        (async () => {
            try {
                // Optionally load all messages first
                if (request.loadAll) {
                    const container = document.getElementById('chat-messages');
                    if (container) {
                        await scrollToLoadAll(container);
                    }
                }

                const data = await scraper.extractConversation();
                sendResponse({ success: true, data });
            } catch (err) {
                sendResponse({ success: false, error: err.message });
            }
        })();

        return true; // Keep message channel open for async response
    }
});
