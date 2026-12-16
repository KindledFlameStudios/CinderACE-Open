// grok-scraper.js — Fiber-based Grok Conversation Extractor
// Uses React fiber injection for direct data access — no click/panel hacks
// Handles grok.com, x.com/i/grok
//
// Architecture:
//   1. Inject grok-fiber-extract.js into page context (MAIN world)
//   2. Fiber script walks .message-bubble elements, finds response props
//   3. Structured data stashed as data-cinderace-fiber attributes
//   4. This content script reads attributes and builds export payload

(function() {
    const SCRAPER = {
        log(msg) { /* production: silent */ },

        /**
         * Inject the fiber extractor script into page context.
         * Returns a promise that resolves when extraction is complete.
         */
        injectFiberExtractor() {
            return new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    reject(new Error('Fiber extraction timed out after 5s'));
                }, 5000);

                document.addEventListener('cinderace-fiber-done', (e) => {
                    clearTimeout(timeout);
                    resolve(e.detail || {});
                }, { once: true });

                const script = document.createElement('script');
                script.src = chrome.runtime.getURL('grok-fiber-extract.js') + '?v=' + Date.now();
                script.onload = () => script.remove();
                script.onerror = () => {
                    clearTimeout(timeout);
                    reject(new Error('Failed to inject fiber extractor'));
                };
                (document.head || document.documentElement).appendChild(script);
            });
        },

        /**
         * Read fiber data stashed on a message bubble element.
         */
        readFiberData(el) {
            const raw = el.getAttribute('data-cinderace-fiber');
            if (!raw) return null;
            try { return JSON.parse(raw); }
            catch(e) { return null; }
        },

        /**
         * Format web search results for export
         */
        formatWebSearchResults(results) {
            if (!results || results.length === 0) return null;
            const lines = results
                .filter(r => r.url)
                .map(r => r.title ? `- [${r.title}](${r.url})` : `- ${r.url}`);
            return lines.length > 0 ? lines.join('\n') : null;
        },

        /**
         * Format X/Twitter posts for export
         */
        formatXPosts(posts) {
            if (!posts || posts.length === 0) return null;
            const lines = posts
                .filter(p => p.text)
                .map(p => `- @${p.username}: ${p.text.substring(0, 200)}${p.text.length > 200 ? '...' : ''}`);
            return lines.length > 0 ? lines.join('\n') : null;
        },

        /**
         * Main extraction — inject fiber, read data, build payload
         */
        async extractConversation() {
            this.log('Starting fiber-based extraction...');

            // Step 1: Inject fiber extractor
            let fiberResult;
            try {
                fiberResult = await this.injectFiberExtractor();
                this.log(`Fiber extraction complete: ${fiberResult.extracted || 0} extracted, ${fiberResult.skipped || 0} skipped`);
            } catch(e) {
                this.log(`Fiber injection failed: ${e.message}`);
                return { messages: [], metadata: { platform: 'grok', error: e.message } };
            }

            // Step 2: Read fiber data from all message bubbles
            const bubbles = document.querySelectorAll('.message-bubble');
            const messages = [];
            let thinkingCount = 0;
            let detectedModel = '';
            let conversationId = '';

            for (const bubble of bubbles) {
                if (bubble.tagName === 'svg' || bubble.tagName === 'SVG') continue;

                const data = this.readFiberData(bubble);
                if (!data || !data.message) continue;

                // Track model and conversation ID from first response
                if (data.model && !detectedModel) detectedModel = data.model;
                if (data.conversationId && !conversationId) conversationId = data.conversationId;

                const msg = {
                    role: data.sender === 'human' ? 'user' : 'assistant',
                    content: data.message.trim(),
                    timestamp: data.createTime || new Date().toISOString()
                };

                // Attach thinking (assistant only)
                if (msg.role === 'assistant' && data.thinking) {
                    let thinking = data.thinking;
                    if (data.thinkingDuration) {
                        thinking = `💭 Thought for ${data.thinkingDuration}s\n\n${thinking}`;
                    }
                    msg.thinking = thinking;
                    thinkingCount++;

                    // Attach structured multi-agent thinking (Grok 4.2+)
                    if (data.agentThinking && data.agentThinking.length > 0) {
                        msg.agentThinking = data.agentThinking;
                    }
                }

                // Attach additional metadata
                if (data.suggestions) msg.suggestions = data.suggestions;
                if (data.generationTimeMs) msg.generationTimeMs = data.generationTimeMs;
                if (data.searchTimingMs) msg.searchTimingMs = data.searchTimingMs;
                if (data.usedCustomInstructions) msg.usedCustomInstructions = true;

                // Attach research (web search results + X posts)
                const researchParts = [];
                const webResults = this.formatWebSearchResults(data.webSearchResults);
                if (webResults) researchParts.push('### Web Sources\n' + webResults);
                const xPosts = this.formatXPosts(data.xposts);
                if (xPosts) researchParts.push('### X Posts\n' + xPosts);
                if (researchParts.length > 0) {
                    msg.research = researchParts.join('\n\n');
                }

                // Attach generated images (assistant) or image attachments (user)
                if (data.generatedImages && data.generatedImages.length > 0) {
                    msg.images = data.generatedImages;
                }
                if (data.imageAttachments && data.imageAttachments.length > 0) {
                    msg.images = (msg.images || []).concat(data.imageAttachments);
                }

                messages.push(msg);
                this.log(`  msg[${messages.length - 1}]: ${msg.role} (${msg.content.length} chars)${msg.thinking ? ' +thinking' : ''}${msg.agentThinking ? ` +${msg.agentThinking.length} agents` : ''}${msg.research ? ' +research' : ''}${msg.images ? ` +${msg.images.length} images` : ''}`);
            }

            // Step 3: Clean up injected data attributes
            document.querySelectorAll('[data-cinderace-fiber]').forEach(el => {
                el.removeAttribute('data-cinderace-fiber');
            });

            // Step 4: Build metadata
            let title = document.title || 'Grok Conversation';
            title = title.replace(/\s*[-|]\s*Grok\s*$/i, '').trim() || 'Grok Conversation';

            const metadata = {
                title,
                model: detectedModel || 'Grok',
                conversationId: conversationId || window.location.pathname.split('/').pop() || '',
                date: new Date().toISOString(),
                platform: 'grok',
                url: window.location.href,
                messageCount: messages.length,
                thinkingExtracted: thinkingCount,
                extractionMethod: 'fiber'
            };

            this.log(`Extraction complete: ${messages.length} messages, ${thinkingCount} with thinking`);
            return { messages, metadata };
        }
    };

    // Message handler
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (sender.id !== chrome.runtime.id) return false;
        if (request.command === 'EXTRACT_CONVERSATION') {
            SCRAPER.extractConversation()
                .then(result => sendResponse(result))
                .catch(error => sendResponse({
                    error: error.message,
                    metadata: { platform: 'grok' }
                }));
            return true;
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
        return false;
    });


})();
