// deepseek-scraper.js — Production DeepSeek Conversation Extractor
// Handles chat.deepseek.com
// CSS Modules with hashed classes — rely on stable ds-* classes
// Structure: .ds-message containers, .ds-markdown for assistant content

(function() {
    const SCRAPER = {
        log(msg) { /* production: silent */ },

        /**
         * Extract text content with markdown preservation.
         */
        extractTextContent(container) {
            if (!container) return '';

            try {
                const clone = container.cloneNode(true);

                // Remove UI chrome while preserving numeric content, including
                // citation markers and ordinary text in citation-related classes.
                clone.querySelectorAll(
                    'button, svg, .ds-icon, .ds-icon-button'
                ).forEach(el => el.remove());

                // Get raw text first, then do string-based markdown conversion
                // This avoids DOMException from replaceWith in cloned nodes

                // Extract code blocks before flattening
                const codeBlocks = [];
                clone.querySelectorAll('pre').forEach((pre, idx) => {
                    const code = pre.querySelector('code');
                    const lang = code ? (
                        Array.from(code.classList).find(c => c.startsWith('language-'))
                        ?.replace('language-', '') || ''
                    ) : '';
                    const text = (code || pre).textContent;
                    const placeholder = `__CODEBLOCK_${idx}__`;
                    codeBlocks.push({ placeholder, lang, text });
                    pre.textContent = placeholder;
                });

                // Add newlines after block elements for structure
                clone.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, tr, blockquote, pre').forEach(el => {
                    el.insertAdjacentText('afterend', '\n');
                });
                clone.querySelectorAll('br').forEach(el => {
                    el.insertAdjacentText('afterend', '\n');
                });

                let text = (clone.textContent || '').trim();

                // Restore code blocks
                codeBlocks.forEach(({ placeholder, lang, text: code }) => {
                    text = text.replace(placeholder, `\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
                });

                // Clean up excessive whitespace
                text = text.replace(/\n{3,}/g, '\n\n').trim();

                return text;
            } catch (err) {
                this.log(`extractTextContent error: ${err.message}, using fallback`);
                return container.textContent?.trim() || '';
            }
        },

        /**
         * Extract thinking content from assistant message.
         * Thinking is in the first child div of .ds-message, before .ds-markdown.
         * Content is already in the DOM (no clicking needed).
         */
        extractThinking(msgEl) {
            const markdown = msgEl.querySelector('.ds-markdown');
            if (!markdown) return null;

            // Find the thinking container — it's a sibling before .ds-markdown
            // Look for a div that contains "Thought for" text
            const children = Array.from(msgEl.children);
            for (const child of children) {
                if (child === markdown) break; // Stop before content
                if (child.textContent?.includes('Thought for')) {
                    const clone = child.cloneNode(true);
                    // Remove buttons, icons, SVGs
                    clone.querySelectorAll('button, svg, .ds-icon').forEach(el => el.remove());

                    // Add newlines after block elements
                    clone.querySelectorAll('div, p').forEach(el => {
                        el.insertAdjacentText('afterend', '\n');
                    });
                    let text = (clone.textContent?.trim() || '').replace(/\n{3,}/g, '\n\n');
                    // Strip the "Thought for X seconds" and "Read N web pages" labels
                    text = text.replace(/Thought for \d+ seconds?\s*/gi, '')
                              .replace(/Read \d+ web pages?\s*/gi, '')
                              .replace(/\n{3,}/g, '\n\n')
                              .trim();
                    return text || null;
                }
            }
            return null;
        },

        /**
         * Main extraction — find all .ds-message elements and classify.
         */
        async extract() {
            this.log('Starting extraction...');

            const allMessages = document.querySelectorAll('.ds-message');
            this.log(`Found ${allMessages.length} .ds-message elements`);

            if (allMessages.length === 0) {
                throw new Error('No messages found. Is a chat open?');
            }

            const messages = [];
            let thinkingCount = 0;

            for (let i = 0; i < allMessages.length; i++) {
                const msgEl = allMessages[i];
                const hasMarkdown = !!msgEl.querySelector('.ds-markdown');

                // Role detection: assistant has .ds-markdown, user doesn't
                const role = hasMarkdown ? 'assistant' : 'user';

                // Content extraction
                let content;
                if (role === 'assistant') {
                    // Find the reply .ds-markdown — must be a DIRECT child of .ds-message
                    // (the thinking container may also have .ds-markdown inside it)
                    const allMarkdowns = msgEl.querySelectorAll(':scope > .ds-markdown');
                    let markdownEl = allMarkdowns.length > 0 ? allMarkdowns[allMarkdowns.length - 1] : null;

                    // If no direct child, try any .ds-markdown not inside the thinking div
                    if (!markdownEl) {
                        const thinkingDiv = Array.from(msgEl.children).find(c =>
                            c.textContent?.includes('Thought for'));
                        const allMd = msgEl.querySelectorAll('.ds-markdown');
                        for (const md of allMd) {
                            if (!thinkingDiv || !thinkingDiv.contains(md)) {
                                markdownEl = md;
                                break;
                            }
                        }
                    }

                    if (markdownEl) {
                        content = this.extractTextContent(markdownEl);
                    }
                    // Fallback: raw text minus thinking
                    if (!content) {
                        this.log(`  msg[${i}] assistant: markdown extraction empty, using fallback`);
                        const clone = msgEl.cloneNode(true);
                        // Remove thinking container from clone
                        Array.from(clone.children).forEach(child => {
                            if (child.textContent?.includes('Thought for')) child.remove();
                        });
                        content = clone.textContent?.trim() || '';
                    }
                } else {
                    // User: text is in the first child div
                    content = this.extractTextContent(msgEl);
                }

                if (!content) {
                    this.log(`  msg[${i}] ${role}: empty, skipping`);
                    continue;
                }

                const msg = { role, content };

                // Thinking extraction (assistant only)
                if (role === 'assistant') {
                    const thinking = this.extractThinking(msgEl);
                    if (thinking) {
                        msg.thinking = thinking;
                        thinkingCount++;
                    }
                }

                messages.push(msg);
                this.log(`  msg[${i}] ${role}: ${content.length} chars` +
                    (msg.thinking ? ` (+thinking ${msg.thinking.length} chars)` : ''));
            }

            // Metadata
            const title = document.title?.replace(/\s*[-|]\s*DeepSeek.*$/, '').trim()
                || 'Untitled';

            const metadata = {
                title,
                platform: 'deepseek',
                model: 'DeepSeek',
                exportDate: new Date().toISOString(),
                messageCount: messages.length,
                thinkingExtracted: thinkingCount
            };

            this.log(`Extraction complete: ${messages.length} messages, ${thinkingCount} with thinking`);
            return { messages, metadata };
        }
    };

    // Message listener for popup
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.command === 'EXTRACT_CONVERSATION') {
            SCRAPER.extract()
                .then(data => sendResponse(data))
                .catch(err => {
                    SCRAPER.log(`Error: ${err.message}`);
                    sendResponse({ error: err.message });
                });
            return true;
        }
    });

    SCRAPER.log('Ready');
})();
