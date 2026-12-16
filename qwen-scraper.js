// qwen-scraper.js — Production Qwen Conversation Extractor
// Handles chat.qwen.ai
// Structure: .qwen-chat-message containers with user/assistant variants
// Thinking extracted from React fiber state (content_list[].phase='thinking_summary')
// Web search data from content_list[].phase='web_search' → research field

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

                // Remove generated image containers (prevent alt text leaking)
                clone.querySelectorAll(
                    '.qwen-markdown-image, .qwen-markdown-image-content, .ant-image'
                ).forEach(el => el.remove());

                // Remove UI chrome, buttons, icons
                clone.querySelectorAll(
                    'button, svg, [class*="icon"], [class*="copy"], [class*="action"]'
                ).forEach(el => el.remove());

                // Remove citation/reference badges
                clone.querySelectorAll(
                    'sup, [class*="citation"], [class*="reference"]'
                ).forEach(el => el.remove());
                clone.querySelectorAll('span, a').forEach(el => {
                    const txt = el.textContent?.trim() || '';
                    if (txt.length <= 3 && /^[\d①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]+$/.test(txt)) {
                        el.remove();
                    }
                });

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

                // Add newlines after block elements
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

                text = text.replace(/\n{3,}/g, '\n\n').trim();
                return text;
            } catch (err) {
                this.log(`extractTextContent error: ${err.message}`);
                return container.textContent?.trim() || '';
            }
        },

        /**
         * Inject a script into the page context to extract React fiber data.
         * Content scripts can't access __reactFiber — must run in main world.
         * Uses external file (web_accessible_resource) to bypass CSP.
         * Stashes results as a data attribute on each assistant message element.
         */
        async injectFiberExtractor() {
            return new Promise((resolve) => {
                const script = document.createElement('script');
                script.src = chrome.runtime.getURL('qwen-fiber-extract.js');
                document.addEventListener('cinderace-fiber-done', () => {
                    script.remove();
                    resolve();
                }, { once: true });
                document.documentElement.appendChild(script);
            });
        },

        /**
         * Read thinking data stashed by the injected page-context script.
         */
        readFiberData(msgEl) {
            const raw = msgEl.getAttribute('data-cinderace-fiber');
            if (!raw) return { thinking: null, research: null, model: null };
            try {
                return JSON.parse(raw);
            } catch(e) {
                return { thinking: null, research: null, model: null };
            }
        },

        /**
         * Main extraction — iterate .qwen-chat-message elements
         */
        async extract() {
            this.log('Starting extraction...');

            // Inject page-context script to extract React fiber data
            this.log('Injecting fiber extractor into page context...');
            await this.injectFiberExtractor();

            const messages = [];
            let thinkingCount = 0;
            let detectedModel = 'Qwen';

            const allMessages = document.querySelectorAll(
                '.qwen-chat-message-user, .qwen-chat-message-assistant'
            );
            this.log(`Found ${allMessages.length} message elements`);

            if (allMessages.length === 0) {
                throw new Error('No messages found. Is a chat open?');
            }

            for (let i = 0; i < allMessages.length; i++) {
                const msgEl = allMessages[i];
                const isUser = msgEl.classList.contains('qwen-chat-message-user');
                const role = isUser ? 'user' : 'assistant';

                let content;
                if (isUser) {
                    // User message — extract from the wrapper
                    const wrapper = msgEl.querySelector('.chat-user-message-container-wrapper') || msgEl;
                    content = this.extractTextContent(wrapper);
                } else {
                    // Assistant message — find the main content area
                    // Skip the thinking panel and status cards, get the actual response
                    const clone = msgEl.cloneNode(true);
                    clone.querySelectorAll('.qwen-chat-thinking-and-sources, .qwen-chat-status-card, .qwen-chat-search-card').forEach(el => el.remove());
                    content = this.extractTextContent(clone);
                    // Strip any leftover status text
                    if (content) {
                        content = content
                            .replace(/Thinking and Searching Completed\s*/gi, '')
                            .replace(/Thinking completed\s*/gi, '')
                            .replace(/Searching completed\s*/gi, '')
                            .trim();
                    }
                }

                // Image extraction (assistant only) — generated images from cdn.qwenlm.ai
                let images = [];
                if (!isUser) {
                    const seen = new Set();
                    msgEl.querySelectorAll('.qwen-markdown-image-content img, .ant-image img').forEach(img => {
                        const src = img.src || '';
                        // Only CDN-hosted generated images with JWT auth
                        if (!src.includes('cdn.qwenlm.ai')) return;
                        // Normalize URL (strip trailing &)
                        const normalized = src.replace(/&$/, '');
                        if (seen.has(normalized)) return;
                        seen.add(normalized);
                        images.push({
                            url: normalized,
                            width: img.naturalWidth || img.width || 0,
                            height: img.naturalHeight || img.height || 0
                        });
                    });
                    if (images.length > 0) {
                        this.log(`  turn[${i}] +${images.length} images`);
                    }
                }

                if ((!content || content.length < 2) && images.length === 0) {
                    this.log(`  msg[${i}] ${role}: empty, skipping`);
                    continue;
                }

                const msg = { role, content: content || '' };
                if (images.length > 0) msg.images = images;

                // Thinking extraction from injected fiber data (assistant only)
                if (!isUser) {
                    const fiberData = this.readFiberData(msgEl);
                    if (fiberData.thinking) {
                        msg.thinking = fiberData.thinking;
                        thinkingCount++;
                    }
                    if (fiberData.research) {
                        msg.research = fiberData.research;
                    }
                    if (fiberData.model) {
                        detectedModel = fiberData.model;
                    }
                }

                messages.push(msg);
                this.log(`  msg[${i}] ${role}: ${content.length} chars` +
                    (msg.thinking ? ` (+thinking ${msg.thinking.length} chars)` : '') +
                    (msg.research ? ` (+research)` : ''));
            }

            const title = document.title?.replace(/\s*[-|]\s*Qwen.*$/i, '').trim()
                || 'Untitled';

            const metadata = {
                title,
                platform: 'qwen',
                model: detectedModel,
                exportDate: new Date().toISOString(),
                messageCount: messages.length,
                thinkingExtracted: thinkingCount
            };

            this.log(`Extraction complete: ${messages.length} messages, ${thinkingCount} with thinking`);

            // Clean up injected data attributes
            document.querySelectorAll('[data-cinderace-fiber]').forEach(el => {
                el.removeAttribute('data-cinderace-fiber');
            });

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

        // Image fetch — JWT auth is in the URL, direct fetch works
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
            }).then(images => {
                SCRAPER.log(`Fetched: ${images.filter(i => !i.error).length}/${images.length} ok`);
                sendResponse({ images });
            }).catch(err => sendResponse({ error: err.message }));
            return true;
        }
    });

    SCRAPER.log('Ready');
})();
