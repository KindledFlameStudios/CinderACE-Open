// grok-fiber-extract.js — Runs in PAGE context (main world)
// Injected by grok-scraper.js to access React fiber data
// Walks DOWN from each .message-bubble to find the response prop
// Stashes structured data as data-cinderace-fiber attributes
//
// v2.0 — Multi-agent thinking support (Grok 4.2+)
//   - Extracts rolloutId per traceStep (Agent 1, Agent 2, Agent 3, Grok Leader)
//   - Parses chatroom_send messages as agent deliberation content
//   - Groups thinking output by agent for structured export
//   - Extracts additional metadata: suggestions, timing, memory references
(function() {
    const bubbles = document.querySelectorAll('.message-bubble');
    let extracted = 0;
    let skipped = 0;

    for (const bubble of bubbles) {
        // Skip SVG elements (Grok injects SVGs with message-bubble class)
        if (bubble.tagName === 'svg' || bubble.tagName === 'SVG') {
            skipped++;
            continue;
        }

        // Find the React fiber key on this element
        const fKey = Object.keys(bubble).find(k => k.startsWith('__reactFiber'));
        if (!fKey) { skipped++; continue; }

        // Walk DOWN through fiber children to find response prop
        let response = null;
        const walkDown = (node, depth, maxDepth) => {
            if (!node || depth > maxDepth || response) return;
            const p = node.memoizedProps;
            if (p && p.response && p.response.message !== undefined) {
                response = p.response;
                return;
            }
            walkDown(node.child, depth + 1, maxDepth);
            if (!response) walkDown(node.sibling, depth, maxDepth);
        };
        walkDown(bubble[fKey], 0, 5);

        if (!response) { skipped++; continue; }

        // Build structured data payload
        const data = {
            sender: response.sender || 'unknown',
            message: (response.message || '')
                .replace(/<grok:render[^>]*>[\s\S]*?<\/grok:render>/g, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim(),
            model: response.model || '',
            responseId: response.responseId || '',
            createTime: response.createTime || '',
            conversationId: response.conversationId || '',
            thinking: null,
            agentThinking: null,
            webSearchResults: null,
            xposts: null
        };

        // ============================================
        // THINKING EXTRACTION (with multi-agent support)
        // ============================================
        if (response.traceSteps && response.traceSteps.length > 0) {
            // Check if this is a multi-agent response (multiple DISTINCT rolloutIds)
            // Single-agent responses can have rolloutId: "Grok" on every step — that's not multi-agent
            const uniqueAgents = new Set(response.traceSteps.map(s => s.rolloutId).filter(Boolean));
            const hasAgents = uniqueAgents.size > 1;

            if (hasAgents) {
                // --- MULTI-AGENT MODE (Grok 4.2+) ---
                // Group steps by agent, preserving order of first appearance
                const agentOrder = [];
                const agentSteps = {};

                for (const step of response.traceSteps) {
                    const agent = step.rolloutId || 'Unknown';
                    if (!agentSteps[agent]) {
                        agentSteps[agent] = [];
                        agentOrder.push(agent);
                    }

                    const toolName = step.text?.match(/<xai:tool_name>([^<]+)/)?.[1] || '';
                    const argsRaw = step.text?.match(/CDATA\[({[^]*?})\]/)?.[1];
                    let args = {};
                    try { if (argsRaw) args = JSON.parse(argsRaw); } catch(e) {}

                    if (toolName === 'chatroom_send') {
                        // This IS the agent's deliberation — extract the message
                        agentSteps[agent].push({
                            type: 'deliberation',
                            to: args.to || '',
                            message: args.message || ''
                        });
                    } else if (toolName === 'browse_page') {
                        agentSteps[agent].push({
                            type: 'tool',
                            tool: 'browse_page',
                            url: args.url || '',
                            instructions: args.instructions || ''
                        });
                    } else if (toolName === 'web_search') {
                        agentSteps[agent].push({
                            type: 'tool',
                            tool: 'web_search',
                            query: args.query || ''
                        });
                    } else if (toolName === 'x_user_search') {
                        agentSteps[agent].push({
                            type: 'tool',
                            tool: 'x_user_search',
                            query: args.screen_name || args.query || ''
                        });
                    } else if (toolName === 'x_keyword_search') {
                        agentSteps[agent].push({
                            type: 'tool',
                            tool: 'x_keyword_search',
                            query: args.query || ''
                        });
                    } else if (toolName) {
                        // Catch-all for any other tools
                        agentSteps[agent].push({
                            type: 'tool',
                            tool: toolName,
                            query: args.query || args.message || ''
                        });
                    } else if (step.type === 'header' || step.type === 'summary') {
                        // Plain text thinking steps (no XML tool calls)
                        agentSteps[agent].push({
                            type: step.type,
                            message: step.text || ''
                        });
                    }
                }

                // Store structured agent data
                data.agentThinking = agentOrder.map(agent => ({
                    agent,
                    steps: agentSteps[agent]
                }));

                // Also build flat thinking string for backward compatibility
                const flatParts = [];
                for (const agent of agentOrder) {
                    flatParts.push(`### ${agent}`);
                    for (const s of agentSteps[agent]) {
                        if (s.type === 'deliberation') {
                            flatParts.push(`💬 "${s.message}"`);
                        } else if (s.type === 'header') {
                            flatParts.push(`**${s.message}**`);
                        } else if (s.type === 'summary') {
                            flatParts.push(s.message);
                        } else if (s.tool === 'browse_page') {
                            flatParts.push(`🔍 browse_page: ${s.url}`);
                        } else if (s.tool === 'web_search') {
                            flatParts.push(`🔍 web_search: ${s.query}`);
                        } else if (s.tool === 'x_user_search' || s.tool === 'x_keyword_search') {
                            flatParts.push(`🔍 ${s.tool}: ${s.query}`);
                        } else {
                            flatParts.push(`🔍 ${s.tool}${s.query ? ': ' + s.query : ''}`);
                        }
                    }
                    flatParts.push(''); // blank line between agents
                }
                data.thinking = flatParts.join('\n').trim();

            } else {
                // --- SINGLE-AGENT MODE (legacy / non-4.2) ---
                const parts = [];
                for (const step of response.traceSteps) {
                    if (step.type === 'header') {
                        parts.push('## ' + (step.text || ''));
                    } else if (step.type === 'summary') {
                        parts.push(step.text || '');
                    } else if (step.type === 'tool') {
                        const toolName = step.text?.match(/<xai:tool_name>([^<]+)/)?.[1] || '';
                        // Skip empty/canceled tool steps (no XML = no real tool invocation)
                        if (!toolName) continue;
                        const query = step.text?.match(/CDATA\[({[^]*?})/)?.[1];
                        let queryText = '';
                        try {
                            if (query) queryText = JSON.parse(query).query || '';
                        } catch(e) { queryText = ''; }
                        parts.push(`🔍 ${toolName}${queryText ? ': ' + queryText : ''}`);
                    }
                }
                const thinking = parts.join('\n').trim();
                if (thinking) data.thinking = thinking;
            }

            // Thinking timing — prefer liveThinking times, fall back to regular
            const thinkStart = response.liveThinkingStartTime || response.thinkingStartTime;
            const thinkEnd = response.liveThinkingEndTime || response.thinkingEndTime;
            if (thinkStart && thinkEnd) {
                const start = new Date(thinkStart);
                const end = new Date(thinkEnd);
                const seconds = Math.round((end - start) / 1000);
                data.thinkingDuration = seconds;
            }

            // If we have timing but no actual thinking content, note the canceled reasoning
            if (data.thinkingDuration && !data.thinking) {
                data.thinking = `[Thought for ${data.thinkingDuration}s — reasoning not available]`;
            }
        }

        // ============================================
        // WEB SEARCH RESULTS
        // ============================================
        if (response.webSearchResults && response.webSearchResults.length > 0) {
            data.webSearchResults = response.webSearchResults.map(r => ({
                url: r.url || '',
                title: r.title || '',
                preview: r.preview || ''
            }));
        }

        // ============================================
        // X/TWITTER POSTS
        // ============================================
        if (response.xposts && response.xposts.length > 0) {
            data.xposts = response.xposts.map(p => ({
                username: p.username || '',
                text: p.text || '',
                postId: p.postId || ''
            }));
        }

        // ============================================
        // GENERATED IMAGES
        // ============================================
        if (response.generatedImageUrls && response.generatedImageUrls.length > 0) {
            data.generatedImages = response.generatedImageUrls.map(url => ({
                url: url.startsWith('http') ? url : 'https://assets.grok.com/' + url,
                width: response.generatedImageWidth || null,
                height: response.generatedImageHeight || null
            }));
        }

        // ============================================
        // USER IMAGE ATTACHMENTS
        // ============================================
        if (response.imageEditUris && response.imageEditUris.length > 0) {
            data.imageAttachments = response.imageEditUris.map(url => ({
                url: url.startsWith('http') ? url : 'https://assets.grok.com/' + url
            }));
        }

        // ============================================
        // ADDITIONAL METADATA (new in v2.0)
        // ============================================

        // Suggestions (follow-up prompts Grok offers)
        if (response.suggestions && response.suggestions.length > 0) {
            data.suggestions = response.suggestions;
        }

        // Generation timing
        if (response.generationTimeMs) {
            data.generationTimeMs = response.generationTimeMs;
        }

        // Search timing
        if (response.searchingStartTime && response.searchingEndTime) {
            data.searchTimingMs = new Date(response.searchingEndTime) - new Date(response.searchingStartTime);
        }

        // Whether custom instructions (workspace) were used
        if (response.usedCustomInstructions) {
            data.usedCustomInstructions = true;
        }

        // Stash on element
        bubble.setAttribute('data-cinderace-fiber', JSON.stringify(data));
        extracted++;
    }

    document.dispatchEvent(new CustomEvent('cinderace-fiber-done', {
        detail: { extracted, skipped }
    }));
})();
