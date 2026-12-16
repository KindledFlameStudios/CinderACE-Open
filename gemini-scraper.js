// gemini-scraper.js - Content script for gemini.google.com
// Production scraper based on confirmed DOM diagnostics (Feb 2026)
//
// DOM Structure (Gemini with Angular):
//   div.conversation-container          = one turn (user query + model response)
//   span.user-query-bubble-with-background = user message text
//   structured-content-container.model-response-text = model response content
//   div.model-thoughts                  = thinking container
//   button.thoughts-header-button       = "Show thinking" toggle
//   infinite-scroller.chat-history      = conversation scroll container

class GeminiScraper {
    constructor() {
        this.debug = false;
    }

    log(...args) {
        if (this.debug) console.log('[GeminiScraper]', ...args);
    }

    /**
     * Extract formatted text content from an element, preserving markdown
     */
    extractTextContent(element) {
        if (!element) return '';
        const clone = element.cloneNode(true);

        // Remove UI chrome
        clone.querySelectorAll(
            'button, svg, [role="button"], .model-thoughts, ' +
            '[class*="action"], [class*="copy"], [class*="thumb"], ' +
            '[class*="feedback"], [class*="share"]'
        ).forEach(el => el.remove());

        // Remove generated image elements so alt text doesn't leak into content
        clone.querySelectorAll('generated-image, .image-container').forEach(el => el.remove());

        // Tables → markdown
        clone.querySelectorAll('table').forEach(table => {
            let md = '\n';
            const rows = table.querySelectorAll('tr');
            if (rows.length === 0) {
                const fallback = table.textContent?.trim() || '';
                if (fallback) {
                    table.parentNode?.replaceChild(
                        document.createTextNode('\n' + fallback + '\n'), table
                    );
                } else { table.remove(); }
                return;
            }
            rows.forEach((row, rowIdx) => {
                const cells = row.querySelectorAll('th, td');
                if (cells.length === 0) return;
                const cellTexts = Array.from(cells).map(c =>
                    c.textContent?.trim() || ''
                );
                md += '| ' + cellTexts.join(' | ') + ' |\n';
                if (rowIdx === 0) {
                    md += '| ' + cellTexts.map(() => '---').join(' | ') + ' |\n';
                }
            });
            md += '\n';
            table.parentNode?.replaceChild(document.createTextNode(md), table);
        });

        // Code blocks
        clone.querySelectorAll('pre code, pre').forEach(block => {
            const lang = block.className?.match(/language-(\w+)/)?.[1] || '';
            block.textContent = '\n```' + lang + '\n' + block.textContent + '\n```\n';
        });

        // Inline formatting
        clone.querySelectorAll('code:not(pre code)').forEach(c => {
            c.textContent = '`' + c.textContent + '`';
        });
        clone.querySelectorAll('strong, b').forEach(el => {
            el.textContent = '**' + el.textContent + '**';
        });
        clone.querySelectorAll('em, i:not(svg i)').forEach(el => {
            el.textContent = '*' + el.textContent + '*';
        });
        clone.querySelectorAll('a[href]').forEach(a => {
            const href = a.getAttribute('href') || '';
            if (href && !href.startsWith('javascript:')) {
                a.textContent = '[' + a.textContent + '](' + href + ')';
            }
        });

        // Lists
        clone.querySelectorAll('ol > li').forEach((li, idx) => {
            li.textContent = (idx + 1) + '. ' + li.textContent.trim() + '\n';
        });
        clone.querySelectorAll('ul > li').forEach(li => {
            li.textContent = '- ' + li.textContent.trim() + '\n';
        });

        // Headings
        clone.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(h => {
            const level = parseInt(h.tagName[1]);
            h.textContent = '\n' + '#'.repeat(level) + ' ' + h.textContent.trim() + '\n';
        });

        // Blockquotes
        clone.querySelectorAll('blockquote').forEach(bq => {
            bq.textContent = bq.textContent.split('\n')
                .map(l => '> ' + l).join('\n') + '\n';
        });

        return (clone.textContent?.trim() || '').replace(/\n{3,}/g, '\n\n');
    }

    /**
     * Extract thinking content from a model-thoughts container.
     * Angular lazy-renders content only when expanded.
     * Click to expand → wait for render → scrape → collapse back.
     */
    async extractThinking(thoughtsDiv) {
        if (!thoughtsDiv) return null;

        const btn = thoughtsDiv.querySelector('.thoughts-header-button, button');
        if (!btn) return null;

        // Check if content is already rendered (expanded state)
        // Clone and strip UI chrome to measure actual text
        let clone = thoughtsDiv.cloneNode(true);
        clone.querySelectorAll('button, svg, [class*="header"]').forEach(el => el.remove());
        let preText = (clone.textContent?.trim() || '').replace(/\n{3,}/g, '\n\n');

        let needsExpand = preText.length < 50; // Only button label text = collapsed
        this.log(`  thinking: ${preText.length} chars pre-click, needsExpand=${needsExpand}`);

        if (needsExpand) {
            // Content is collapsed — click to expand
            btn.click();
            await new Promise(r => setTimeout(r, 600));

            // Re-scrape after expansion
            clone = thoughtsDiv.cloneNode(true);
            clone.querySelectorAll('button, svg, [class*="header"]').forEach(el => el.remove());
        }

        // Add newlines after block-level children so headings don't mash into body text
        clone.querySelectorAll('div, p, h1, h2, h3, h4, h5, h6, span[class]').forEach(el => {
            el.insertAdjacentText('afterend', '\n');
        });
        const text = (clone.textContent?.trim() || '').replace(/\n{3,}/g, '\n\n');

        // If we expanded, collapse back to leave UI clean
        if (needsExpand) {
            const collapseBtn = thoughtsDiv.querySelector('.thoughts-header-button, button');
            if (collapseBtn) collapseBtn.click();
        }

        return text || null;
    }

    /**
     * Main extraction - iterates conversation containers
     */
    async extractConversation() {
        this.log('Starting extraction...');
        const messages = [];

        // Each conversation-container is one turn (user query + model response)
        const turns = document.querySelectorAll('.conversation-container');
        this.log(`Found ${turns.length} conversation turns`);

        for (let i = 0; i < turns.length; i++) {
            const turn = turns[i];

            // Skip non-message containers (e.g., cdk-describedby)
            if (turn.classList.contains('cdk-describedby-message-container')) continue;

            // Extract user message
            const userBubble = turn.querySelector('.user-query-bubble-with-background');
            if (userBubble) {
                const userContent = userBubble.textContent?.trim() || '';
                if (userContent.length > 1) {
                    messages.push({
                        role: 'user',
                        content: userContent,
                        timestamp: new Date().toISOString()
                    });
                    this.log(`  turn[${i}] user: ${userContent.length} chars`);
                }
            }

            // Extract model response
            const modelResponse = turn.querySelector('.model-response-text');
            if (modelResponse) {
                const content = this.extractTextContent(modelResponse);
                // Check for images even if content is empty
                const hasGenImages = turn.querySelectorAll('generated-image img, .image-container img').length > 0;
                if (content.length > 1 || hasGenImages) {
                    const msg = {
                        role: 'assistant',
                        content,
                        timestamp: new Date().toISOString()
                    };

                    // Extract thinking if present
                    const thoughtsDiv = turn.querySelector('.model-thoughts');
                    if (thoughtsDiv) {
                        const thinking = await this.extractThinking(thoughtsDiv);
                        if (thinking) {
                            msg.thinking = thinking;
                            this.log(`  turn[${i}] assistant: ${content.length} chars + thinking: ${thinking.length} chars`);
                        } else {
                            this.log(`  turn[${i}] assistant: ${content.length} chars (thinking empty)`);
                        }
                    } else {
                        this.log(`  turn[${i}] assistant: ${content.length} chars`);
                    }

                    // Extract generated images
                    const genImages = turn.querySelectorAll('generated-image img, .image-container img');
                    if (genImages.length > 0) {
                        const seen = new Set();
                        const images = [];
                        for (const img of genImages) {
                            const src = img.src || '';
                            if (!src || src.includes('gstatic.com')) continue;
                            if (seen.has(src)) continue;
                            seen.add(src);
                            images.push({
                                url: src,
                                width: img.naturalWidth || null,
                                height: img.naturalHeight || null
                            });
                        }
                        if (images.length > 0) {
                            msg.images = images;
                            this.log(`  turn[${i}] +${images.length} images`);
                        }
                    }

                    messages.push(msg);
                }
            }
        }

        // Build metadata
        let title = document.title || 'Gemini Conversation';
        title = title.replace(/\s*-\s*Google Gemini\s*$/, '')
                     .replace(/\s*-\s*Gemini\s*$/, '')
                     .trim() || 'Gemini Conversation';

        // Detect model from UI (Pro badge, model picker)
        let model = 'Gemini';
        const modelPicker = document.querySelector('.model-picker-container');
        if (modelPicker) {
            const pickerText = modelPicker.textContent?.trim() || '';
            if (pickerText) model = `Gemini ${pickerText}`;
        }

        const thinkingCount = messages.filter(m => m.thinking).length;
        const metadata = {
            title,
            model,
            conversationId: window.location.pathname.split('/').pop() || '',
            date: new Date().toISOString(),
            platform: 'gemini',
            url: window.location.href,
            messageCount: messages.length,
            thinkingExtracted: thinkingCount
        };

        this.log(`Extraction complete: ${messages.length} messages, ${thinkingCount} with thinking`);
        return { messages, metadata };
    }
}

// Message handler
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (request.command === 'EXTRACT_CONVERSATION') {
        const scraper = new GeminiScraper();
        scraper.extractConversation()
            .then(result => sendResponse(result))
            .catch(error => sendResponse({
                error: error.message,
                metadata: { platform: 'gemini' }
            }));
        return true;
    }
    if (request.command === 'FETCH_IMAGES') {
        const records = Array.isArray(request.records)
            ? request.records
            : (request.urls || []).map((url, index) => ({ url, occurrenceId: `bridge-${index}` }));
        // Route through the bounded background service-worker bridge. Google CDN
        // redirects cause CORS conflicts in this content script.
        chrome.runtime.sendMessage({
            command: 'FETCH_IMAGES_BG',
            urls: records.map(record => record.url),
            records,
            maxUrls: request.maxUrls,
            maxConcurrency: request.maxConcurrency,
            maxBytes: request.maxBytes,
            maxTotalBytes: request.maxTotalBytes,
            maxWidth: request.maxWidth,
            maxHeight: request.maxHeight,
            maxPixels: request.maxPixels
        }, (response) => {
            sendResponse(response || { images: [] });
        });
        return true;
    }
    return false;
});


