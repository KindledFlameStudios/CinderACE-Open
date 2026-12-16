// qwen-fiber-extract.js — Runs in PAGE context (main world)
// Injected by qwen-scraper.js to access React fiber data
// Stashes thinking/research/model as data attributes on assistant message elements
(function() {
    const assistants = document.querySelectorAll('.qwen-chat-message-assistant');
    assistants.forEach((el) => {
        const fKey = Object.keys(el).find(k => k.startsWith('__reactFiber'));
        if (!fKey) return;
        let current = el[fKey];
        for (let d = 0; d < 5; d++) {
            if (!current) break;
            const msg = current.memoizedProps?.message;
            if (msg && msg.role === 'assistant') {
                let thinkingParts = [];
                let research = null;
                let model = msg.modelName || msg.model || '';
                if (msg.content_list) {
                    for (const item of msg.content_list) {
                        if (item.phase === 'thinking_summary') {
                            const titles = item.extra?.summary_title?.content;
                            const thoughts = item.extra?.summary_thought?.content;
                            if (Array.isArray(thoughts)) {
                                thoughts.forEach((thought, idx) => {
                                    const title = Array.isArray(titles) ? titles[idx] : null;
                                    let block = title ? '## ' + title + '\n' + thought : thought;
                                    thinkingParts.push(block.trim());
                                });
                            }
                        }
                        if (item.phase === 'web_search' && item.extra?.web_search_info) {
                            const sources = item.extra.web_search_info
                                .map(s => s.title ? s.title + ' — ' + (s.url || '') : s.url)
                                .filter(Boolean);
                            if (sources.length) research = sources.join('\n');
                        }
                    }
                }
                const data = {
                    thinking: thinkingParts.join('\n\n').trim() || null,
                    research: research,
                    model: model
                };
                el.setAttribute('data-cinderace-fiber', JSON.stringify(data));
                break;
            }
            current = current.return;
        }
    });
    document.dispatchEvent(new CustomEvent('cinderace-fiber-done'));
})();
