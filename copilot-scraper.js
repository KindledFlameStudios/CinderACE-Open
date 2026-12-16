// copilot-scraper.js — Production Microsoft Copilot Conversation Extractor
// Handles copilot.microsoft.com and m365.cloud.microsoft
// Structure: Vue + Tailwind. data-content="ai-message" / "user-message" with role="article" wrappers
// Images: DALL-E generated, hosted same-origin at copilot.microsoft.com/th/id/BCO.{uuid}.png
// Thinking: Not retained in DOM after completion — future enhancement

(function() {
    const SCRAPER = {
        log(msg) { /* production: silent */ },

        /**
         * Extract text content with markdown preservation.
         * Strips screen-reader prefixes ("Copilot said", "You said").
         */
        extractTextContent(container, role) {
            if (!container) return '';

            try {
                const clone = container.cloneNode(true);

                // Remove UI chrome: buttons, reactions, copy controls, SVGs
                clone.querySelectorAll(
                    'button, svg, [data-testid*="reaction"], [data-testid*="thumbs"],' +
                    '[class*="opacity-0"], [data-copy="false"]'
                ).forEach(el => el.remove());

                // Remove image elements from text extraction (handle separately)
                clone.querySelectorAll('picture, img').forEach(el => el.remove());

                // Remove citation/reference badges
                clone.querySelectorAll(
                    'sup, [class*="citation"], [class*="reference"]'
                ).forEach(el => el.remove());

                // Remove small numeric badges (footnote markers)
                clone.querySelectorAll('span, a').forEach(el => {
                    const txt = el.textContent?.trim() || '';
                    if (txt.length <= 3 && /^[\d①②③④⑤⑥⑦⑧⑨⑩]+$/.test(txt)) {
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

                // Strip screen-reader prefixes
                if (role === 'assistant') {
                    text = text.replace(/^Copilot\s+said\s*/i, '');
                } else {
                    text = text.replace(/^You\s+said\s*/i, '');
                }

                text = text.replace(/\n{3,}/g, '\n\n').trim();
                return text;
            } catch (err) {
                this.log(`extractTextContent error: ${err.message}`);
                return container.textContent?.trim() || '';
            }
        },

        /**
         * Extract file attachment info from user messages.
         */
        extractAttachments(msgEl) {
            const attachments = [];
            msgEl.querySelectorAll('[class*="file"], [class*="attachment"], [class*="chip"]').forEach(el => {
                const name = el.textContent?.trim();
                if (name && name.length > 2 && name.length < 200) {
                    attachments.push({ name });
                }
            });
            return attachments;
        },

        /**
         * Extract DALL-E generated images from AI messages.
         * Images hosted same-origin: copilot.microsoft.com/th/id/BCO.{uuid}.png?w=384
         * Inside <picture> > <img> elements.
         * We request full resolution by replacing ?w=384 with ?w=1024.
         */
        extractImages(msgEl) {
            const images = [];
            const seen = new Set();

            msgEl.querySelectorAll('picture img, img').forEach(img => {
                const src = img.src || '';
                // Only Copilot-hosted generated images (BCO = Bing Copilot Output)
                if (!src.includes('/th/id/BCO.')) return;

                // Get full-res URL: replace thumbnail ?w=384 with ?w=1024
                const fullRes = src.replace(/\?w=\d+/, '?w=1024');
                if (seen.has(fullRes)) return;
                seen.add(fullRes);

                images.push({
                    url: fullRes,
                    alt: (img.alt || '').substring(0, 500),
                    width: img.naturalWidth || img.width || 0,
                    height: img.naturalHeight || img.height || 0
                });
            });

            return images;
        },

        /**
         * Main extraction — iterate conversation turns in DOM order.
         */
        async extract() {
            this.log('Starting extraction...');

            const messages = [];

            // Find the conversation container
            const convoContainer = document.querySelector('[data-content="conversation"]');
            if (!convoContainer) {
                throw new Error('No conversation found. Is a chat open?');
            }

            // Gather all message turns in DOM order
            const aiMsgs = convoContainer.querySelectorAll('[data-content="ai-message"]');
            const userWrappers = convoContainer.querySelectorAll('[class*="group/user-message"]');

            const turns = [];
            aiMsgs.forEach(el => turns.push({ el, role: 'assistant' }));
            userWrappers.forEach(el => turns.push({ el, role: 'user' }));

            // Sort by DOM position
            turns.sort((a, b) => {
                const pos = a.el.compareDocumentPosition(b.el);
                if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
                if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
                return 0;
            });

            this.log(`Found ${turns.length} turns (${aiMsgs.length} AI, ${userWrappers.length} user)`);

            if (turns.length === 0) {
                throw new Error('No messages found. Is a chat open?');
            }

            let imageCount = 0;

            for (let i = 0; i < turns.length; i++) {
                const { el: msgEl, role } = turns[i];
                let content = '';
                let attachments = [];
                let images = [];

                if (role === 'user') {
                    const textBubble = msgEl.querySelector('[data-content="user-message"]') || msgEl;
                    content = this.extractTextContent(textBubble, 'user');
                    attachments = this.extractAttachments(msgEl);
                } else {
                    // AI message — extract text and images
                    const contentBody = msgEl.querySelector('[class*="group/ai-message-item"]') || msgEl;
                    content = this.extractTextContent(contentBody, 'assistant');
                    images = this.extractImages(msgEl);
                    if (images.length > 0) {
                        imageCount += images.length;
                        this.log(`  turn[${i}] +${images.length} images`);
                    }
                }

                // Skip truly empty messages (no text AND no images)
                if ((!content || content.length < 2) && images.length === 0) {
                    this.log(`  turn[${i}] ${role}: empty, skipping`);
                    continue;
                }

                const msg = { role, content: content || '' };
                if (attachments.length > 0) msg.attachments = attachments;
                if (images.length > 0) msg.images = images;

                messages.push(msg);
                this.log(`  turn[${i}] ${role}: ${(content || '').length} chars` +
                    (images.length ? ` (+${images.length} imgs)` : '') +
                    (attachments.length ? ` (+${attachments.length} files)` : ''));
            }

            // Extract title from page
            const title = document.title
                ?.replace(/\s*[-–|]\s*Microsoft\s+Copilot.*$/i, '')
                ?.replace(/\s*[-–|]\s*Copilot.*$/i, '')
                .trim() || 'Untitled';

            const metadata = {
                title,
                platform: 'copilot',
                model: 'Copilot',
                exportDate: new Date().toISOString(),
                messageCount: messages.length,
                imagesFound: imageCount,
                url: window.location.href
            };

            this.log(`Extraction complete: ${messages.length} messages, ${imageCount} images`);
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

        // Image fetch — same-origin, content script fetch with credentials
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
