// CinderACE - Perplexity Scraper
// Handles perplexity.ai conversation extraction

(function () {
    'use strict';

    // executeScript recovery may run this file after its static injection. Keep
    // the reader private to this isolated world and make registration idempotent.
    const READY_SENTINEL = '__cinderacePerplexityReaderReadyV1';
    if (typeof location !== 'undefined' && location.origin !== 'https://www.perplexity.ai') return;
    const previousRegistration = globalThis[READY_SENTINEL];
    const messageEvent = chrome.runtime.onMessage;
    if (previousRegistration?.listener &&
        (typeof messageEvent.hasListener === 'function'
          ? messageEvent.hasListener(previousRegistration.listener)
          : previousRegistration.event === messageEvent)) {
        return;
    }

const PerplexityScraper = {
    name: 'Perplexity',

    // Perplexity renders conversation history as a virtualized workflow list.
    // Keep these limits explicit so a slow or malformed page ends with an
    // honest partial receipt instead of an unbounded content-script walk.
    captureLimits: {
        maxIterations: 500,
        maxDurationMs: 90000,
        settleMs: 160,
        boundaryQuietMs: 1200,
        stepFraction: 0.7,
        maxBoundaryRepositions: 3,
        maxNoProgressSteps: 1,
        minScrollProgress: 16
    },

    scrollGuardLimits: { requestTimeoutMs: 1200, markerAttribute: 'data-cinderace-scroll-guard' },

    activeCapture: null,

    wait(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    },

    now() {
        return Date.now();
    },

    log(msg) {
        /* production: silent */
    },

    /**
     * Extract text content with markdown preservation from a container.
     */
    extractTextContent(container) {
        if (!container) return '';

        try {
            const clone = container.cloneNode(true);

            // Remove UI chrome
            clone.querySelectorAll(
                'button, svg, [class*="icon"], [role="button"]'
            ).forEach(el => el.remove());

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

            // Convert citation links to markdown format
            // Perplexity uses inline <a> with domain-name text
            clone.querySelectorAll('a[href]').forEach(el => {
                const href = el.getAttribute('href');
                const text = el.textContent?.trim() || '';
                if (href && !href.startsWith('javascript:') && text) {
                    // Perplexity citation links show domain names
                    const linkMd = document.createTextNode(`[${text}](${href})`);
                    el.replaceWith(linkMd);
                }
            });

            // Keep the semantic boundaries that would otherwise disappear
            // when the DOM is reduced to plain text for the export formats.
            for (const level of [1, 2, 3, 4, 5, 6]) {
                clone.querySelectorAll(`h${level}`).forEach(el => {
                    el.insertAdjacentText('afterbegin', '#'.repeat(level) + ' ');
                });
            }
            clone.querySelectorAll('li').forEach(el => {
                const list = el.parentElement;
                const siblings = Array.from(list?.children || []).filter(child => child.tagName === 'LI');
                let depth = 0;
                for (let ancestor = list; ancestor; ancestor = ancestor.parentElement) {
                    if (ancestor.tagName === 'OL' || ancestor.tagName === 'UL') depth++;
                }
                let marker = '-';
                if (list?.tagName === 'OL') {
                    const start = Number.parseInt(list.getAttribute('start'), 10);
                    let ordinal = Number.isFinite(start) ? start : 1;
                    const currentIndex = siblings.indexOf(el);
                    for (let index = 0; index < currentIndex; index++) {
                        const value = Number.parseInt(siblings[index].getAttribute('value'), 10);
                        if (Number.isFinite(value)) ordinal = value;
                        ordinal++;
                    }
                    const ownValue = Number.parseInt(el.getAttribute('value'), 10);
                    if (Number.isFinite(ownValue)) ordinal = ownValue;
                    marker = `${ordinal}.`;
                }
                el.insertAdjacentText('afterbegin', '  '.repeat(Math.max(0, depth - 1)) + marker + ' ');
            });
            clone.querySelectorAll('ul, ol').forEach(list => {
                if (list.parentElement?.tagName === 'LI') list.insertAdjacentText('afterbegin', '\n');
            });

            const escapeTablePipes = value => {
                let output = '';
                for (const character of String(value)) {
                    if (character === '|') output += '\\';
                    output += character;
                }
                return output;
            };
            const escapeTableText = value => String(value)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/\\/g, '&#92;');
            const tableRows = table => Array.from(table.querySelectorAll('tr')).filter(row => {
                for (let ancestor = row.parentElement; ancestor; ancestor = ancestor.parentElement) {
                    if (ancestor.tagName === 'TABLE') return ancestor === table;
                }
                return true;
            });
            const serializeCell = cell => {
                const blockTags = new Set(['P', 'DIV', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
                const visit = node => {
                    if (node.nodeType === 3) return escapeTableText(node.nodeValue || '');
                    const tag = String(node.tagName || '').toUpperCase();
                    if (tag === 'BR') return '<br>';
                    const children = Array.from(node.childNodes || node.children || []);
                    let contents = String(node.textContent || '');
                    if (children.length) {
                        contents = '';
                        let previousWasBlock = false;
                        children.forEach(child => {
                            const childTag = String(child.tagName || '').toUpperCase();
                            const childIsBlock = blockTags.has(childTag);
                            if (contents && (previousWasBlock || childIsBlock)) contents += '<br>';
                            contents += visit(child);
                            previousWasBlock = childIsBlock;
                        });
                    }
                    return contents;
                };
                return escapeTablePipes(visit(cell).replace(/\r\n?/g, '\n').replace(/\n+/g, '<br>').trim());
            };
            const tables = Array.from(clone.querySelectorAll('table')).reverse();
            const tableRowsByNode = new Map();
            tables.forEach(table => {
                const rows = tableRows(table);
                const serializedRows = [];
                rows.forEach(row => {
                    const cells = Array.from(row.children || []).filter(child => child.tagName === 'TD' || child.tagName === 'TH');
                    if (!cells.length) return;
                    const values = cells.map(serializeCell);
                    cells.forEach((cell, index) => { cell.textContent = (index ? ' | ' : '| ') + values[index]; });
                    row.insertAdjacentText('beforeend', ' |');
                    serializedRows.push({ row, columnCount: cells.length });
                });
                if (serializedRows.length) tableRowsByNode.set(table, serializedRows);
            });

            // Add newlines after block elements
            clone.querySelectorAll('p, div, li, h1, h2, h3, h4, h5, h6, blockquote, pre').forEach(el => {
                el.insertAdjacentText('afterend', '\n');
            });
            clone.querySelectorAll('br').forEach(el => {
                el.insertAdjacentText('afterend', '\n');
            });

            tableRowsByNode.forEach(rows => rows.forEach((entry, index) => {
                entry.row.insertAdjacentText('afterend', '\n');
                if (index === 0) {
                    const separator = '| ' + Array(entry.columnCount).fill('---').join(' | ') + ' |';
                    entry.row.insertAdjacentText('afterend', '\n' + separator);
                }
            }));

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
     * Format expanded step content into clean, structured text.
     * Clones element to freeze DOM state, then applies structured formatting.
     */
    formatStepContent(contentEl) {
        if (!contentEl) return null;

        // Clone to freeze DOM state (React may re-render live elements)
        const clone = contentEl.cloneNode(true);
        clone.querySelectorAll('button, svg, [role="button"], img').forEach(el => el.remove());

        const rawText = clone.textContent?.trim() || '';
        if (!rawText || rawText.length < 10) return null;

        // Extract links from ORIGINAL element (clone loses href bindings sometimes)
        const sourceLines = [];
        const seenHrefs = new Set();
        for (const link of contentEl.querySelectorAll('a[href]')) {
            const title = link.textContent?.trim();
            const href = link.getAttribute('href');
            if (!title || !href || seenHrefs.has(href)) continue;
            seenHrefs.add(href);
            try {
                const domain = new URL(href).hostname.replace('www.', '');
                sourceLines.push(`  • ${title} (${domain})`);
            } catch {
                sourceLines.push(`  • ${title}`);
            }
        }

        // Apply section markers
        let formatted = rawText
            .replace(/(Searching)/gi, '\n🔍 $1\n')
            .replace(/(Reviewing sources?)/gi, '\n📚 $1\n')
            .replace(/(Finished)/gi, '\n✅ $1')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        // Rebuild sources section with clean link list if available
        if (sourceLines.length > 0) {
            const reviewIdx = formatted.indexOf('📚');
            const finishedIdx = formatted.indexOf('✅');
            const beforeSources = reviewIdx > -1 ? formatted.substring(0, reviewIdx).trim() : formatted;
            
            const parts = [beforeSources];
            parts.push(`📚 Reviewing Sources\n${sourceLines.join('\n')}`);
            if (finishedIdx > -1) parts.push('✅ Finished');
            
            formatted = parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
        }

        return formatted || rawText;
    },

    /**
     * Find all step/source buttons ("X steps completed" or "Reviewed X sources"),
     * click to expand, extract step content.
     * Returns array of { steps, label, type, model } objects in DOM order.
     * Perplexity's steps are search agent logs, not model reasoning.
     */
    isStepExpanded(btn) {
        const ariaExpanded = btn?.getAttribute?.('aria-expanded');
        if (ariaExpanded === 'true') return true;
        if (ariaExpanded === 'false') return false;
        let wrapper = btn?.parentElement;
        for (let depth = 0; depth < 6 && wrapper; depth++) {
            for (const child of wrapper.children || []) {
                const classes = child.className || '';
                if (classes.includes('relative') && classes.includes('flex-col') &&
                    (child.textContent?.trim().length || 0) > 0) return true;
            }
            wrapper = wrapper.parentElement;
        }
        return false;
    },

    async findAndExpandSteps(threadContainer, sourceIsCurrent = () => true, waitFor = ms => this.wait(ms),
        waitForCleanup = waitFor, openedPanels = []) {
        const allButtons = threadContainer.querySelectorAll('button');
        const stepButtons = [];

        for (const btn of allButtons) {
            const text = btn.textContent?.trim() || '';
            // Match both old ("X steps completed") and new ("Completed X steps") formats
            const stepsMatch = text.match(/(\d+)\s+steps?\s+completed/i) ||
                               text.match(/completed\s+(\d+)\s+steps?/i);
            // Only match step buttons — source-count buttons ("15 sources") alternate with
            // step buttons in the DOM, causing index misalignment when pairing with responses.
            // Source information is already captured in the response text as citations.
            if (stepsMatch) {
                stepButtons.push({ btn, label: `${stepsMatch[1]} steps completed`, type: 'steps' });
            }
        }

        this.log(`Found ${stepButtons.length} step buttons to expand`);
        if (stepButtons.length === 0) return [];

        const results = [];

        for (let i = 0; i < stepButtons.length; i++) {
            if (!sourceIsCurrent()) break;
            const { btn, label, type } = stepButtons[i];
            const alreadyExpanded = this.isStepExpanded(btn);
            let openedByCapture = false;
            try {
                // Reserve enough productive time to read and close this panel.
                if (!alreadyExpanded) {
                    if (await waitFor(0, 500) === false || !sourceIsCurrent()) break;
                    btn.click();
                    openedByCapture = true;
                    openedPanels.push(btn);
                    this.log(`  Clicked step button ${i} (${label})`);
                    if (await waitFor(400, 100) === false || !sourceIsCurrent()) break;
                } else {
                    this.log(`  Step button ${i} already expanded (${label})`);
                }

                let stepText = null;
                let model = null;
                let wrapper = btn.parentElement;
                for (let depth = 0; depth < 6 && wrapper; depth++) {
                    for (const child of wrapper.children) {
                        const classes = child.className || '';
                        const textLen = child.textContent?.length || 0;
                        if (classes.includes('relative') && classes.includes('flex-col') && textLen > 50) {
                            stepText = this.formatStepContent(child);
                            break;
                        }
                    }
                    if (stepText) break;
                    wrapper = wrapper.parentElement;
                }

                let messageRoot = wrapper?.parentElement;
                for (let depth = 0; depth < 4 && messageRoot; depth++) {
                    for (const child of messageRoot.children) {
                        const text = child.textContent?.trim() || '';
                        const prepMatch = text.match(/Prepared using ([A-Za-z][A-Za-z0-9\s._-]*?)(?=\d+\s*source|\d+\s*step|$)/i);
                        if (prepMatch) { model = prepMatch[1].trim(); break; }
                    }
                    if (model) break;
                    messageRoot = messageRoot.parentElement;
                }

                results.push({ steps: stepText, label, type, model });
                this.log(`  Step ${i}: ${stepText ? stepText.length + ' chars' : 'no content'}${model ? ' (model: ' + model + ')' : ''}`);
            } finally {
                // Close only panels this capture opened, never a panel that the
                // user had already expanded. Route validity is independent of
                // productive budget so reserved cleanup remains usable.
                if (openedByCapture && sourceIsCurrent()) {
                    const panelIndex = openedPanels.indexOf(btn);
                    const closed = this.isStepExpanded(btn);
                    if (closed) btn.click();
                    if (panelIndex !== -1) openedPanels.splice(panelIndex, 1);
                    if (closed) await waitForCleanup(100);
                }
            }
        }

        return results;
    },

    isProseElement(element) {
        const classes = typeof element?.className === 'string' ? element.className : '';
        return classes.includes('prose') && classes.includes('prose-invert');
    },

    queryAll(root, selector) {
        return root && typeof root.querySelectorAll === 'function'
            ? Array.from(root.querySelectorAll(selector)) : [];
    },

    hasTimestampHeader(entry) {
        if (!entry) return false;
        const nodes = [entry, ...this.queryAll(entry, '[class]')];
        return nodes.some(node => {
            const classes = typeof node.className === 'string' ? node.className : '';
            return classes.includes('text-center') && classes.includes('text-xs') &&
                classes.includes('text-secondary');
        });
    },

    nearestEntry(element) {
        for (let current = element; current; current = current.parentElement) {
            if (current.hasAttribute?.('data-workflow-entry') ||
                current.attributes?.['data-workflow-entry'] !== undefined) return current;
        }
        return null;
    },

    findWorkflowScope() {
        const prose = this.queryAll(document, '.prose.dark\\:prose-invert, [class*="prose"][class*="prose-invert"]')
            .filter(node => {
                const entry = this.nearestEntry(node);
                return !!entry && this.queryAll(entry, '[data-workflow-items]')
                    .some(body => body.contains?.(node));
            });
        const promptBodies = this.queryAll(document, '[data-workflow-items]').filter(body => {
            const hasProse = this.queryAll(body, '.prose.dark\\:prose-invert, [class*="prose"][class*="prose-invert"]')
                .some(node => this.isProseElement(node));
            const entry = this.nearestEntry(body);
            return !hasProse && !!entry && this.hasTimestampHeader(entry);
        });
        const nodes = [...new Set([...prose.filter(node => this.isProseElement(node)), ...promptBodies])];
        if (nodes.length === 1) {
            // A route may initially mount only its final answer while older
            // stable row wrappers remain empty. The observed row list is a
            // flex column whose direct children are w-full wrappers.
            for (let ancestor = nodes[0].parentElement; ancestor; ancestor = ancestor.parentElement) {
                const classes = typeof ancestor.className === 'string' ? ancestor.className : '';
                if (!classes.includes('flex') || !classes.includes('flex-col') ||
                    !classes.includes('gap-2') || (ancestor.children?.length || 0) < 2) continue;
                const children = Array.from(ancestor.children);
                if (children.every(child => typeof child.className === 'string' && child.className.includes('w-full'))) {
                    return { root: ancestor, nodes, prose, promptBodies };
                }
            }
        }
        if (nodes.length < 2) return { root: null, nodes, prose, promptBodies };

        // Find the closest ancestor whose direct children contain at least two
        // workflow units. The observed Perplexity layout has stable placeholder
        // rows alongside mounted [data-workflow-entry]/[data-workflow-items].
        for (let ancestor = nodes[0].parentElement; ancestor; ancestor = ancestor.parentElement) {
            const branches = new Set(nodes.map(node => {
                let child = node;
                while (child?.parentElement && child.parentElement !== ancestor) child = child.parentElement;
                return child?.parentElement === ancestor ? child : null;
            }).filter(Boolean));
            if (branches.size >= 2 && ancestor.children?.length >= branches.size) {
                return { root: ancestor, nodes, prose, promptBodies };
            }
        }
        return { root: null, nodes, prose, promptBodies };
    },

    getRowMessages(row) {
        const messages = [];
        const assistantFragments = [];
        const bodies = this.queryAll(row, '[data-workflow-items]');
        const proseSelector = '.prose.dark\\:prose-invert, [class*="prose"][class*="prose-invert"]';
        const bodySet = new Set(bodies);

        for (const body of bodies) {
            const prose = this.queryAll(body, proseSelector).filter(node => this.isProseElement(node));
            if (prose.length) {
                assistantFragments.push(...prose.map(node => this.extractTextContent(node)).filter(Boolean));
                continue;
            }

            const entry = this.nearestEntry(body);
            // This is the observed prompt shape: a data-workflow-items body
            // under a timestamped data-workflow-entry. Reading only the body
            // excludes the timestamp header from exported text.
            if (entry && this.hasTimestampHeader(entry)) {
                const content = this.extractTextContent(body);
                if (content) messages.push({ role: 'user', content });
            }
        }

        // Preserve the older, already-supported prose markup when it appears
        // outside a data-workflow-items wrapper.
        const directProse = this.queryAll(row, proseSelector)
            .filter(node => this.isProseElement(node) && ![...bodySet].some(body => body.contains?.(node)));
        assistantFragments.push(...directProse.map(node => this.extractTextContent(node)).filter(Boolean));
        const assistantContent = assistantFragments.join('\n\n').trim();
        if (assistantContent) messages.unshift({ role: 'assistant', content: assistantContent });

        return messages;
    },

    snapshotWorkflow(root) {
        const rows = Array.from(root.children || []);
        const entries = rows.map(row => ({ row, messages: this.getRowMessages(row) }));
        return {
            rowCount: rows.length,
            entries,
            unresolvedRows: entries.filter(entry => entry.messages.length === 0).length,
            signature: entries.map(entry => entry.messages.map(message =>
                `${message.role}:${message.content}`
            ).join('\u001e')).join('\u001f')
        };
    },

    makeMessageKey(rowKey, slot) {
        return `${rowKey}:${slot}`;
    },

    mergeWorkflowWindow(orderedKeys, messageMap, entries) {
        const windowKeys = [];
        for (const entry of entries) {
            for (let slot = 0; slot < entry.messages.length; slot++) {
                const message = entry.messages[slot];
                const key = this.makeMessageKey(entry.rowKey, slot);
                const previous = messageMap.get(key);
                const merged = Object.assign({}, previous || {}, message);
                if (previous?.content && previous.content.length > (message.content || '').length) {
                    merged.content = previous.content;
                }
                if (previous?.research && !message.research) merged.research = previous.research;
                if (previous?.model && !message.model) merged.model = previous.model;
                messageMap.set(key, merged);
                windowKeys.push(key);
            }
        }
        if (!windowKeys.length) return;

        if (!windowKeys.some(key => orderedKeys.includes(key))) {
            // The walk moves from the newest edge toward older history.
            orderedKeys.unshift(...windowKeys.filter(key => !orderedKeys.includes(key)));
            return;
        }

        // Insert every newly hydrated row relative to its nearest known
        // neighbor, including rows between two already-known window anchors.
        for (let index = 0; index < windowKeys.length; index++) {
            const key = windowKeys[index];
            if (orderedKeys.includes(key)) continue;
            let nextKnown = null;
            for (let next = index + 1; next < windowKeys.length; next++) {
                if (orderedKeys.includes(windowKeys[next])) { nextKnown = windowKeys[next]; break; }
            }
            if (nextKnown) {
                orderedKeys.splice(orderedKeys.indexOf(nextKnown), 0, key);
                continue;
            }
            let previousKnown = null;
            for (let previous = index - 1; previous >= 0; previous--) {
                if (orderedKeys.includes(windowKeys[previous])) { previousKnown = windowKeys[previous]; break; }
            }
            if (previousKnown) orderedKeys.splice(orderedKeys.indexOf(previousKnown) + 1, 0, key);
            else orderedKeys.unshift(key);
        }
    },

    findScrollContainer(root) {
        for (let current = root; current; current = current.parentElement) {
            const classes = typeof current.className === 'string' ? current.className : '';
            if (classes.includes('scrollable-container')) return current;
        }
        return document.scrollingElement || document.documentElement || document.body || null;
    },

    readScrollState(container) {
        const top = Number(container?.scrollTop) || 0;
        const height = Number(container?.clientHeight) || 0;
        const scrollHeight = Number(container?.scrollHeight) || height;
        return { top, clientHeight: height, scrollHeight, maxTop: Math.max(0, scrollHeight - height) };
    },

    visiblePendingRows(root, scroller, snapshot) {
        if (typeof scroller?.getBoundingClientRect !== 'function') return [];
        const viewport = scroller.getBoundingClientRect();
        const top = Number(viewport.top) || 0;
        const bottom = Number.isFinite(viewport.bottom) ? viewport.bottom : top + (Number(scroller.clientHeight) || 0);
        return snapshot.entries.filter(entry => {
            if (entry.messages.length || typeof entry.row.getBoundingClientRect !== 'function') return false;
            const row = entry.row.getBoundingClientRect();
            return row.bottom > top && row.top < bottom;
        });
    },

    async settleVisibleRows(root, scroller, initialSnapshot, recordSnapshot, sameRoute, limits, waitFor) {
        let snapshot = initialSnapshot;
        const started = this.now();
        let lastSignature = snapshot.signature;
        let quietSince = started;
        while (this.now() - started < limits.maxHydrationSettleMs) {
            if (!sameRoute()) break;
            if (this.visiblePendingRows(root, scroller, snapshot).length === 0) break;
            if (!sameRoute() || await waitFor(limits.hydrationPollMs) === false || !sameRoute()) break;
            snapshot = await recordSnapshot();
            if (snapshot.signature !== lastSignature) {
                lastSignature = snapshot.signature;
                quietSince = this.now();
            } else if (this.now() - quietSince >= limits.hydrationQuietMs) {
                break;
            }
        }
        return snapshot;
    },

    writeScrollTop(container, top) {
        if (!container) return;
        const target = Math.max(0, top);
        // Explicitly bypass page-level smooth-scroll preferences. Read-back
        // remains authoritative because anchoring can still adjust the result.
        if (typeof container.scrollTo === 'function') {
            try {
                container.scrollTo({ top: target, behavior: 'instant' });
                return;
            } catch {}
        }
        container.scrollTop = target;
    },

    async requestScrollResetGuard(action, captureId, frozenHref, expiresAt, reserveAfterMs = 0) {
        if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return null;
        const availableMs = expiresAt - this.now() - reserveAfterMs;
        if (availableMs <= 0) return null;
        const timeoutMs = Math.max(1, Math.min(this.scrollGuardLimits?.requestTimeoutMs || 1200, availableMs));
        let timer;
        const request = Promise.resolve().then(() => chrome.runtime.sendMessage({
            command: 'CINDERACE_PERPLEXITY_SCROLL_GUARD',
            action,
            captureId,
            markerAttribute: this.scrollGuardLimits?.markerAttribute || 'data-cinderace-scroll-guard',
            frozenHref,
            expiresAt
        }));
        request.catch(() => {});
        try {
            return await Promise.race([
                request,
                new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
            ]);
        } finally {
            if (timer !== undefined) clearTimeout(timer);
        }
    },

    findLegacyMessages(threadContainer) {
        const userEls = this.queryAll(threadContainer, '[class*="whitespace-pre-line"]');
        const proseEls = this.queryAll(threadContainer, '.prose.dark\\:prose-invert, [class*="prose"][class*="prose-invert"]');
        const uniqueProse = [...new Set(proseEls)];
        const messages = [];
        const maxPairs = Math.max(userEls.length, uniqueProse.length);
        for (let i = 0; i < maxPairs; i++) {
            if (i < userEls.length) {
                const content = userEls[i].textContent?.trim() || '';
                if (content) messages.push({ role: 'user', content });
            }
            if (i < uniqueProse.length) {
                const content = this.extractTextContent(uniqueProse[i]);
                if (content) messages.push({ role: 'assistant', content });
            }
        }
        return messages;
    },

    async captureLegacy(frozenRoute, threadContainer) {
        const warnings = ['Perplexity workflow row markers were unavailable; history coverage is unknown.'];
        const messages = [];
        const sameRoute = () => typeof location === 'undefined' || location.href === frozenRoute;
        const started = this.now();
        const deadlineAt = started + ((this.captureLimits || {}).maxDurationMs || 90000);
        const hasBudget = (reserveMs = 0) => sameRoute() && this.now() + reserveMs < deadlineAt;
        const waitWithinDeadline = async (ms, reserveAfterMs = 0) => {
            if (!hasBudget(ms + reserveAfterMs)) return false;
            const duration = Math.min(ms, Math.max(0, deadlineAt - this.now() - reserveAfterMs));
            if (duration > 0) await this.wait(duration);
            return hasBudget(reserveAfterMs);
        };
        const waitForCleanup = async ms => {
            if (!sameRoute() || this.now() >= deadlineAt) return false;
            const duration = Math.min(ms, Math.max(0, deadlineAt - this.now()));
            if (duration > 0) await this.wait(duration);
            return sameRoute() && this.now() < deadlineAt;
        };
        if (!sameRoute()) {
            warnings.unshift('Conversation navigation occurred before Perplexity capture began; no page content was read.');
            return { messages, warnings, coverage: { complete: false, partial: true, routeChanged: true } };
        }
        messages.push(...this.findLegacyMessages(threadContainer));
        const openedPanels = [];
        const stepData = await this.findAndExpandSteps(threadContainer, sameRoute, waitWithinDeadline, waitForCleanup, openedPanels);
        const assistantMessages = messages.filter(message => message.role === 'assistant');
        assistantMessages.forEach((message, index) => {
            const data = stepData[index];
            if (!data) return;
            message.research = data.steps
                ? `[Perplexity Search Agent: ${data.label}]\n\n${data.steps}`
                : `[Perplexity Search Agent: ${data.label}]`;
            if (data.model) message.model = data.model;
        });
        const routeChanged = !sameRoute();
        const timedOut = sameRoute() && !hasBudget();
        if (routeChanged) warnings.push('Conversation navigation occurred during Perplexity capture; captured messages are retained and capture is partial.');
        if (timedOut) warnings.push('Perplexity history capture reached its time limit; captured messages are retained and capture is partial.');
        return {
            messages,
            warnings,
            coverage: { complete: false, partial: true, mountedRows: messages.length, unresolvedRows: null, routeChanged, timedOut, elapsedMs: this.now() - started }
        };
    },

    async expandRowResearch(row, messages, sourceIsCurrent = () => true, waitFor = ms => this.wait(ms),
        waitForCleanup = waitFor, openedPanels = []) {
        const assistantMessages = messages.filter(message => message.role === 'assistant');
        if (!assistantMessages.length) return false;
        const stepData = await this.findAndExpandSteps(row, sourceIsCurrent, waitFor, waitForCleanup, openedPanels);
        assistantMessages.forEach((message, index) => {
            const data = stepData[index];
            if (!data) return;
            message.research = data.steps
                ? `[Perplexity Search Agent: ${data.label}]\n\n${data.steps}`
                : `[Perplexity Search Agent: ${data.label}]`;
            if (data.model) message.model = data.model;
        });
        return stepData.length > 0;
    },

    async captureWorkflow(frozenRoute, scope) {
        const scroller = scope?.root ? this.findScrollContainer(scope.root) : null;
        const style = scroller?.style;
        const styleAvailable = style && typeof style.getPropertyValue === 'function' &&
            typeof style.getPropertyPriority === 'function' && typeof style.setProperty === 'function' &&
            typeof style.removeProperty === 'function';
        let restoreScrollAnchoring = () => {};
        if (styleAvailable) {
            // Suppress native anchor adjustments during capture. Restore this
            // exact declaration on every exit path.
            const originalValue = style.getPropertyValue('overflow-anchor');
            const originalPriority = style.getPropertyPriority('overflow-anchor');
            let anchorRestoreComplete = false;
            restoreScrollAnchoring = () => {
                if (anchorRestoreComplete) return;
                if (originalValue) style.setProperty('overflow-anchor', originalValue, originalPriority);
                else style.removeProperty('overflow-anchor');
                anchorRestoreComplete = true;
            };
        }
        const inputTypes = ['wheel', 'pointerdown', 'keydown', 'touchstart'];
        const captureControl = { userInput: false, routeChanged: false, releaseScrollGuard: null };
        const onInput = event => { if (event?.isTrusted) captureControl.userInput = true; };
        const onRoute = event => {
            const destination = event?.destination?.url;
            if ((typeof destination === 'string' && destination !== frozenRoute) ||
                (typeof location !== 'undefined' && location.href !== frozenRoute)) captureControl.routeChanged = true;
        };
        const inputTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null;
        const navigation = inputTarget?.navigation;
        if (inputTarget) {
            for (const type of inputTypes) inputTarget.addEventListener(type, onInput, { capture: true, passive: true });
            inputTarget.addEventListener('popstate', onRoute, true);
            inputTarget.addEventListener('hashchange', onRoute, true);
            navigation?.addEventListener?.('navigate', onRoute);
            navigation?.addEventListener?.('currententrychange', onRoute);
        }
        try {
            if (styleAvailable) style.setProperty('overflow-anchor', 'none', 'important');
            return await this.captureWorkflowCore(frozenRoute, scope, restoreScrollAnchoring, styleAvailable, captureControl);
        } finally {
            try { await captureControl.releaseScrollGuard?.(); } finally {
                try { restoreScrollAnchoring(); } finally {
                    if (inputTarget) for (const type of inputTypes) inputTarget.removeEventListener(type, onInput, true);
                    if (inputTarget) {
                        inputTarget.removeEventListener('popstate', onRoute, true);
                        inputTarget.removeEventListener('hashchange', onRoute, true);
                        navigation?.removeEventListener?.('navigate', onRoute);
                        navigation?.removeEventListener?.('currententrychange', onRoute);
                    }
                }
            }
        }
    },

    async captureWorkflowCore(frozenRoute, scope, restoreScrollAnchoring = () => {}, anchoringSuppressed = false, captureControl = {}) {
        const warnings = new Set();
        const sameRoute = () => captureControl.routeChanged !== true && (typeof location === 'undefined' || location.href === frozenRoute);
        if (!sameRoute()) {
            warnings.add('Conversation navigation occurred before Perplexity capture began; no page content was read.');
            return { messages: [], warnings, coverage: { complete: false, partial: true, routeChanged: true } };
        }
        const root = scope.root;
        const scroller = this.findScrollContainer(root);
        if (!scroller) {
            warnings.add('Perplexity scroll container could not be identified; capture is partial.');
            const messages = [];
            for (const entry of this.snapshotWorkflow(root).entries) messages.push(...entry.messages);
            return { messages, warnings, coverage: { complete: false, partial: true, routeChanged: !sameRoute() } };
        }

        const limits = this.captureLimits || {};
        const traversalLimits = Object.assign({ maxHydrationSettleMs: 2400, hydrationQuietMs: 900, hydrationPollMs: 100 }, limits);
        const started = this.now();
        const deadlineAt = started + (limits.maxDurationMs || 90000);
        const settleMs = limits.settleMs || 160;
        const guardRequestTimeoutMs = this.scrollGuardLimits?.requestTimeoutMs || 1200;
        // Stop productive traversal early enough to leave a small bounded
        // window for verified MAIN-world teardown, then viewport restoration.
        const guardCleanupReserveMs = guardRequestTimeoutMs * 2 + settleMs + 100;
        const cleanupReserveMs = Math.min(Math.max(settleMs + 100, guardCleanupReserveMs, 300),
            Math.floor((limits.maxDurationMs || 90000) / 2));
        const hasBudget = (reserveMs = 0) => sameRoute() && captureControl.userInput !== true &&
            this.now() + reserveMs + cleanupReserveMs < deadlineAt;
        const waitWithinDeadline = async (ms, reserveAfterMs = 0) => {
            if (!hasBudget(ms + reserveAfterMs)) return false;
            const duration = Math.min(ms, Math.max(0, deadlineAt - this.now() - reserveAfterMs - cleanupReserveMs));
            if (duration > 0) await this.wait(duration);
            return hasBudget(reserveAfterMs);
        };
        const waitForCleanup = async ms => {
            if (!sameRoute() || captureControl.userInput === true || this.now() >= deadlineAt) return false;
            const duration = Math.min(ms, Math.max(0, deadlineAt - this.now()));
            if (duration > 0) await this.wait(duration);
            return sameRoute() && captureControl.userInput !== true && this.now() < deadlineAt;
        };
        const classifyStoppedWork = () => {
            if (!sameRoute()) { routeChanged = true; stopReason = 'route-changed'; }
            else if (captureControl.userInput === true) { userAborted = true; stopReason = 'user-input'; }
            else { timedOut = true; stopReason = 'deadline'; }
        };
        const original = this.readScrollState(scroller);
        const originalAtBottom = original.top >= original.maxTop - 2;
        const initialRoot = root;
        const messageMap = new Map();
        const orderedKeys = [];
        let maxRows = 0;
        const observedRows = new Map();
        let iterations = 0;
        let scrollSamples = 0;
        let scrollWrites = 0;
        let bottomRepositions = 0;
        let effectiveStep = null;
        let strideReductions = 0;
        let noProgressSteps = 0;
        let directionalReprobes = 0;
        let maxConsecutiveNoProgress = 0;
        let consecutiveNoProgress = 0;
        let routeChanged = false;
        let rootChanged = false;
        let userAborted = false;
        let guardExpired = false;
        let newestStable = false;
        let oldestStable = false;
        let timedOut = false;
        let iterationLimit = false;
        let stalled = false;
        let stopReason = 'running';
        let lastScroll = { top: original.top, maxTop: original.maxTop, scrollHeight: original.scrollHeight };
        let lastRequestedTop = original.top;
        const moveTail = [];
        const markerAttribute = this.scrollGuardLimits?.markerAttribute || 'data-cinderace-scroll-guard';
        let scrollGuardId = null;
        let scrollGuardArmed = false;
        let scrollGuardMarkerSet = false;
        let scrollGuardFailure = false;
        let scrollGuardReleaseComplete = false;
        let scrollGuardArmStatus = 'not-needed';
        let scrollGuardReleaseStatus = 'not-needed';
        let scrollGuardStatus = 'not-needed';
        let scrollGuardSuppressedWrites = 0;
        const sanitizedGuardStatus = value => typeof value === 'string' && /^[a-z-]{1,40}$/.test(value) ? value : 'unavailable';
        const updateGuardReply = reply => {
            if (!reply || !Number.isSafeInteger(reply.suppressedWrites) || reply.suppressedWrites < 0) return false;
            scrollGuardSuppressedWrites = Math.max(scrollGuardSuppressedWrites, reply.suppressedWrites);
            scrollGuardStatus = sanitizedGuardStatus(reply.status);
            return true;
        };
        const clearGuardMarker = () => {
            if (!scrollGuardMarkerSet || !scroller || scroller.getAttribute?.(markerAttribute) !== scrollGuardId) return;
            try { scroller.removeAttribute(markerAttribute); } catch { /* MAIN-world expiry is the fallback */ }
            scrollGuardMarkerSet = false;
        };
        const armScrollGuard = async () => {
            const id = globalThis.crypto?.randomUUID?.();
            if (!id || typeof scroller.hasAttribute !== 'function' || typeof scroller.setAttribute !== 'function' ||
                typeof scroller.getAttribute !== 'function' || typeof scroller.removeAttribute !== 'function' ||
                scroller.hasAttribute(markerAttribute)) {
                scrollGuardFailure = true;
                scrollGuardArmStatus = 'unavailable';
                scrollGuardStatus = 'unavailable';
                return false;
            }
            scrollGuardId = id;
            try {
                scroller.setAttribute(markerAttribute, scrollGuardId);
                scrollGuardMarkerSet = true;
            } catch {
                scrollGuardFailure = true;
                scrollGuardArmStatus = 'marker-failed';
                scrollGuardStatus = 'unavailable';
                return false;
            }
            let reply = null;
            try { reply = await this.requestScrollResetGuard('arm', scrollGuardId, frozenRoute, deadlineAt, cleanupReserveMs); }
            catch { reply = null; }
            if (updateGuardReply(reply) && reply.success === true && reply.status === 'armed' && sameRoute() && !captureControl.userInput) {
                scrollGuardArmed = true;
                scrollGuardArmStatus = 'armed';
                return true;
            }
            scrollGuardFailure = true;
            scrollGuardArmStatus = sanitizedGuardStatus(reply?.status || 'unavailable');
            return false;
        };
        const checkScrollGuard = async () => {
            if (!scrollGuardArmed) return false;
            let reply = null;
            try { reply = await this.requestScrollResetGuard('check', scrollGuardId, frozenRoute, deadlineAt, cleanupReserveMs); }
            catch { reply = null; }
            const valid = updateGuardReply(reply) && reply.success === true && reply.status === 'armed' &&
                sameRoute() && !captureControl.userInput;
            if (!valid) {
                scrollGuardFailure = true;
                scrollGuardArmed = false;
                scrollGuardStatus = sanitizedGuardStatus(reply?.status || 'guard-lost');
            }
            return valid;
        };
        const classifyGuardLoss = () => {
            if (!sameRoute()) { routeChanged = true; stopReason = 'route-changed'; }
            else if (captureControl.userInput === true) { userAborted = true; stopReason = 'user-input'; }
            else { stalled = true; stopReason = 'scroll-reset-guard-lost'; }
        };
        const applyGuardTerminalCause = status => {
            if (status === 'route-changed') {
                routeChanged = true;
                captureControl.routeChanged = true;
                stopReason = 'route-changed';
            } else if (status === 'user-input') {
                userAborted = true;
                captureControl.userInput = true;
                stopReason = 'user-input';
            } else if (status === 'expired') {
                timedOut = true;
                guardExpired = true;
                stopReason = 'scroll-guard-expired';
            } else if (status === 'target-lost' || status === 'marker-lost' || status === 'descriptor-conflict') {
                scrollGuardFailure = true;
                stopReason = 'scroll-reset-guard-lost';
            }
        };
        const releaseScrollGuard = async () => {
            if (scrollGuardReleaseComplete || !scrollGuardId) return true;
            let reply = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                try { reply = await this.requestScrollResetGuard('release', scrollGuardId, frozenRoute, deadlineAt); }
                catch { reply = null; }
                if (updateGuardReply(reply) && reply.success === true &&
                    ['released', 'released-before-arm', 'expired', 'route-changed', 'user-input', 'target-lost', 'marker-lost'].includes(reply.status)) break;
                reply = null;
            }
            const verified = !!reply && reply.success === true;
            scrollGuardReleaseStatus = verified ? sanitizedGuardStatus(reply.status) : sanitizedGuardStatus(reply?.status || 'unverified');
            if (verified) applyGuardTerminalCause(reply.status);
            scrollGuardArmed = false;
            if (!verified) scrollGuardFailure = true;
            clearGuardMarker();
            scrollGuardReleaseComplete = verified;
            return verified;
        };
        captureControl.releaseScrollGuard = releaseScrollGuard;
        const sampleScroll = () => {
            const observed = this.readScrollState(scroller);
            scrollSamples++;
            lastScroll = observed;
            return observed;
        };
        const noteScroll = requestedTop => {
            lastRequestedTop = Math.max(0, requestedTop);
            const observed = sampleScroll();
            moveTail.push({ requestedTop: lastRequestedTop, observedTop: observed.top, maxTop: observed.maxTop });
            if (moveTail.length > 4) moveTail.shift();
            return observed;
        };
        const upwardWriteStillAllowed = () => {
            if (!hasBudget()) {
                classifyStoppedWork();
                return false;
            }
            if (root !== initialRoot || root.isConnected === false || this.findScrollContainer(root) !== scroller) {
                rootChanged = true;
                stopReason = 'container-changed';
                return false;
            }
            return true;
        };
        const rowIds = new WeakMap();
        const attemptedResearchRows = new WeakSet();
        const openedResearchPanels = [];
        let nextRowId = 0;
        const recordSnapshot = async () => {
            if (!sameRoute()) {
                routeChanged = true;
                stopReason = 'route-changed';
                return { rowCount: 0, entries: [], unresolvedRows: 0, signature: '' };
            }
            const snapshot = this.snapshotWorkflow(root);
            maxRows = Math.max(maxRows, snapshot.rowCount);
            for (const entry of snapshot.entries) {
                const previous = observedRows.get(entry.row) || { resolved: false, unknownContent: false };
                const hasMessage = entry.messages.length > 0;
                observedRows.set(entry.row, {
                    resolved: previous.resolved || hasMessage,
                    unknownContent: hasMessage ? false : (previous.unknownContent || Boolean(entry.row.textContent?.trim()))
                });
                let rowId = rowIds.get(entry.row);
                if (rowId === undefined) {
                    rowId = nextRowId++;
                    rowIds.set(entry.row, rowId);
                }
                entry.rowKey = `row-${rowId}`;
            }
            this.mergeWorkflowWindow(orderedKeys, messageMap, snapshot.entries);
            return snapshot;
        };
        const enrichResearch = async snapshot => {
            for (const entry of snapshot.entries) {
                if (!hasBudget()) {
                    classifyStoppedWork();
                    break;
                }
                if (entry.messages.some(message => message.role === 'assistant')) {
                    if (attemptedResearchRows.has(entry.row)) continue;
                    // Mark even an empty/unsupported row as attempted so a
                    // passive geometry read never re-scans it indefinitely.
                    attemptedResearchRows.add(entry.row);
                    if (!hasBudget(500)) {
                        classifyStoppedWork();
                        break;
                    }
                    await this.expandRowResearch(entry.row, entry.messages, sameRoute, waitWithinDeadline,
                        waitForCleanup, openedResearchPanels);
                    if (!sameRoute()) {
                        routeChanged = true;
                        stopReason = 'route-changed';
                        break;
                    }
                    if (!hasBudget()) {
                        classifyStoppedWork();
                        break;
                    }
                    this.mergeWorkflowWindow(orderedKeys, messageMap, [entry]);
                }
            }
        };
        const captureVisible = async () => {
            const snapshot = await recordSnapshot();
            await enrichResearch(snapshot);
            if (!sameRoute()) return snapshot;
            // Research expansion and scroll anchoring may both change geometry.
            // Re-read the mounted rows after enrichment before choosing motion.
            return await recordSnapshot();
        };

        if (!sameRoute()) {
            return { messages: [], warnings, coverage: { complete: false, partial: true, routeChanged: true } };
        }
        let latestState = this.readScrollState(scroller);
        if (!sameRoute()) return { messages: [], warnings, coverage: { complete: false, partial: true, routeChanged: true } };
        this.writeScrollTop(scroller, latestState.maxTop);
        scrollWrites++;
        latestState = noteScroll(latestState.maxTop);
        let newestQuietSince = null;
        let newestGeometry = '';
        while (!routeChanged && !rootChanged && !timedOut && hasBudget()) {
            if (await waitWithinDeadline(limits.settleMs || 160) === false) {
                classifyStoppedWork();
                break;
            }
            if (root !== initialRoot || root.isConnected === false || this.findScrollContainer(root) !== scroller) {
                rootChanged = true;
                stopReason = 'container-changed';
                break;
            }
            const snapshot = await captureVisible();
            if (!hasBudget()) {
                classifyStoppedWork();
                break;
            }
            latestState = sampleScroll();
            if (latestState.top < latestState.maxTop - 2) {
                if (bottomRepositions >= (limits.maxBoundaryRepositions || 3)) {
                    stalled = true;
                    stopReason = 'newest-boundary-stalled';
                    break;
                }
                const requestedTop = latestState.maxTop;
                this.writeScrollTop(scroller, requestedTop);
                scrollWrites++;
                bottomRepositions++;
                latestState = noteScroll(requestedTop);
                newestQuietSince = null;
                newestGeometry = '';
                continue;
            }
            const geometry = `${latestState.top}|${latestState.maxTop}|${latestState.scrollHeight}|${snapshot.rowCount}|${snapshot.unresolvedRows}|${snapshot.signature}`;
            if (geometry !== newestGeometry) {
                newestGeometry = geometry;
                newestQuietSince = this.now();
            } else if (newestQuietSince === null) {
                newestQuietSince = this.now();
            }
            if (newestQuietSince !== null &&
                this.now() - newestQuietSince >= (limits.boundaryQuietMs || 1200)) {
                newestStable = true;
                break;
            }
        }
        if (!newestStable && !routeChanged && !rootChanged && !timedOut && !stalled && !hasBudget()) {
            classifyStoppedWork();
        }

        // The reset writer is triggered while older workflow rows mount. Arm
        // only after the newest boundary is stable and before any upward walk.
        if (newestStable && !routeChanged && !rootChanged && !timedOut && !stalled && latestState.top > 2) {
            if (!hasBudget(guardRequestTimeoutMs)) classifyStoppedWork();
            else if (!(await armScrollGuard())) {
                stalled = true;
                stopReason = 'scroll-reset-guard-unavailable';
            }
        }

        let lastGeometry = '';
        let quietSince = null;
        while (!routeChanged && !rootChanged && !timedOut && !stalled && iterations < (limits.maxIterations || 500)) {
            if (captureControl.userInput === true) { userAborted = true; stopReason = 'user-input'; break; }
            if (!sameRoute()) { routeChanged = true; stopReason = 'route-changed'; break; }
            if (!hasBudget()) { classifyStoppedWork(); break; }
            if (root !== initialRoot || root.isConnected === false || this.findScrollContainer(root) !== scroller) {
                rootChanged = true;
                stopReason = 'container-changed';
                break;
            }

            latestState = this.readScrollState(scroller);
            if (latestState.top > 2) {
                const beforeTop = latestState.top;
                const nominalStep = Math.max(160, Math.floor(latestState.clientHeight * (limits.stepFraction || 0.7)));
                const step = effectiveStep === null ? nominalStep : Math.min(nominalStep, effectiveStep);
                const requestedTop = Math.max(0, beforeTop - step);
                if (!(await checkScrollGuard())) {
                    classifyGuardLoss();
                    break;
                }
                if (!upwardWriteStillAllowed()) break;
                this.writeScrollTop(scroller, requestedTop);
                scrollWrites++;
                noteScroll(requestedTop);
                if (await waitWithinDeadline(limits.settleMs || 160) === false) {
                    classifyStoppedWork();
                    break;
                }
                let snapshot = await captureVisible();
                if (!hasBudget()) { classifyStoppedWork(); break; }
                snapshot = await this.settleVisibleRows(root, scroller, snapshot, captureVisible, sameRoute, traversalLimits, waitWithinDeadline);
                if (!sameRoute()) { routeChanged = true; stopReason = 'route-changed'; break; }
                if (!hasBudget()) { classifyStoppedWork(); break; }
                if (this.findScrollContainer(root) !== scroller) { rootChanged = true; stopReason = 'container-changed'; break; }
                latestState = this.readScrollState(scroller);
                noteScroll(requestedTop);
                const progress = beforeTop - latestState.top;
                const madeProgress = progress >= (limits.minScrollProgress || 16) || latestState.top <= 2;
                if (!madeProgress) {
                    noProgressSteps++;
                    consecutiveNoProgress++;
                    maxConsecutiveNoProgress = Math.max(maxConsecutiveNoProgress, consecutiveNoProgress);
                    if (directionalReprobes === 0 && consecutiveNoProgress <= (limits.maxNoProgressSteps || 1) && hasBudget((limits.settleMs || 160) + 100)) {
                        // One distinct, shorter upward re-probe distinguishes a
                        // transient reset from a scroller that cannot advance.
                        directionalReprobes++;
                        const probeDistance = Math.max(64, Math.floor(step / 2));
                        const probeTop = Math.max(0, latestState.top - probeDistance);
                        if (!(await checkScrollGuard())) {
                            classifyGuardLoss();
                            break;
                        }
                        if (!upwardWriteStillAllowed()) break;
                        this.writeScrollTop(scroller, probeTop);
                        scrollWrites++;
                        noteScroll(probeTop);
                        if (await waitWithinDeadline(limits.settleMs || 160) === false) {
                            classifyStoppedWork();
                            break;
                        }
                        snapshot = await captureVisible();
                        if (!hasBudget()) { classifyStoppedWork(); break; }
                        await this.settleVisibleRows(root, scroller, snapshot, captureVisible, sameRoute, traversalLimits, waitWithinDeadline);
                        if (!sameRoute()) { routeChanged = true; stopReason = 'route-changed'; break; }
                        if (!hasBudget()) { classifyStoppedWork(); break; }
                        if (this.findScrollContainer(root) !== scroller) { rootChanged = true; stopReason = 'container-changed'; break; }
                        latestState = this.readScrollState(scroller);
                        noteScroll(probeTop);
                        if (beforeTop - latestState.top >= (limits.minScrollProgress || 16) || latestState.top <= 2) {
                            consecutiveNoProgress = 0;
                            if (effectiveStep === null || probeDistance < effectiveStep) {
                                // Keep the proven stride; resuming the larger
                                // step can repeat a deferred reset during settle.
                                effectiveStep = probeDistance;
                                strideReductions++;
                            }
                        } else {
                            stalled = true;
                            stopReason = 'scroll-stalled';
                            break;
                        }
                    } else {
                        stalled = true;
                        stopReason = 'scroll-stalled';
                        break;
                    }
                } else {
                    consecutiveNoProgress = 0;
                }
                iterations++;
                quietSince = null;
                continue;
            }

            if (await waitWithinDeadline(limits.settleMs || 160) === false) {
                classifyStoppedWork();
                break;
            }
            const snapshot = await captureVisible();
            if (!hasBudget()) { classifyStoppedWork(); break; }
            latestState = sampleScroll();
            const geometry = `${latestState.top}|${latestState.maxTop}|${latestState.scrollHeight}|${snapshot.rowCount}|${snapshot.unresolvedRows}|${snapshot.signature}`;
            if (geometry !== lastGeometry) {
                lastGeometry = geometry;
                quietSince = this.now();
            } else if (quietSince === null) {
                quietSince = this.now();
            }
            if (this.now() - quietSince >= (limits.boundaryQuietMs || 1200)) {
                oldestStable = latestState.top <= 2;
                if (oldestStable) stopReason = 'oldest-boundary-stable';
                break;
            }
            iterations++;
        }

        if (!oldestStable && !routeChanged && !rootChanged && !timedOut && !stalled && iterations >= (limits.maxIterations || 500)) {
            iterationLimit = true;
            stopReason = 'iteration-limit';
        }
        if (!newestStable) warnings.add('Perplexity newest history boundary did not stabilize; capture is partial.');
        if (!oldestStable) warnings.add('Perplexity oldest history boundary did not stabilize; capture is partial.');
        const unresolvedRows = Array.from(observedRows.values()).filter(row => !row.resolved || row.unknownContent).length;
        if (unresolvedRows > 0) warnings.add(`Perplexity has ${unresolvedRows} unresolved workflow rows; capture is partial.`);
        if (routeChanged) warnings.add('Conversation navigation occurred during Perplexity capture; captured messages are retained and capture is partial.');
        if (rootChanged) warnings.add('The Perplexity workflow container changed during capture; captured messages are retained and capture is partial.');
        if (timedOut) warnings.add('Perplexity history capture reached its time limit; captured messages are retained and capture is partial.');
        if (iterationLimit) warnings.add('Perplexity history capture reached its traversal limit; captured messages are retained and capture is partial.');
        if (stalled && !scrollGuardFailure) warnings.add('Perplexity scroll traversal stopped after repeated movement made no progress; captured messages are retained and capture is partial.');
        if (userAborted || captureControl.userInput === true) warnings.add("Perplexity history capture stopped after trusted user input; captured messages are retained and the user's viewport was left in place.");
        if (scrollGuardFailure) warnings.add('Perplexity could not keep its bounded reader scroll guard active; captured messages are retained and capture is partial.');

        // The exact page-world descriptor must be verified restored before the
        // reader restores its inline style or writes the user's viewport.
        const scrollGuardReleased = await releaseScrollGuard();
        if (captureControl.routeChanged === true) { routeChanged = true; stopReason = 'route-changed'; }
        if (captureControl.userInput === true) { userAborted = true; stopReason = 'user-input'; }

        const sameScroller = root === initialRoot && root.isConnected !== false && this.findScrollContainer(root) === scroller;
        let restored = false;
        // Return to the page's exact inline declaration before restoring and
        // verifying the user's viewport; the wrapper's finally is an idempotent
        // fallback when traversal exits above this point.
        restoreScrollAnchoring();
        if (sameRoute() && sameScroller && !userAborted && !guardExpired && captureControl.userInput !== true &&
            scrollGuardReleased && this.now() < deadlineAt) {
            const finalState = this.readScrollState(scroller);
            const restoreTarget = originalAtBottom ? finalState.maxTop : Math.min(original.top, finalState.maxTop);
            this.writeScrollTop(scroller, restoreTarget);
            scrollWrites++;
            noteScroll(restoreTarget);
            const restoreWaited = await waitForCleanup(limits.settleMs || 160);
            if (!sameRoute()) {
                routeChanged = true;
                stopReason = 'route-changed';
            } else if (captureControl.userInput === true) {
                userAborted = true;
                stopReason = 'user-input';
            } else if (restoreWaited) {
                const verified = sampleScroll();
                restored = originalAtBottom
                    ? verified.top >= verified.maxTop - 2
                    : Math.abs(verified.top - Math.min(original.top, verified.maxTop)) <= 2;
            } else {
                timedOut = true;
                stopReason = 'deadline';
            }
        } else if (sameRoute() && this.now() >= deadlineAt) {
            timedOut = true;
            stopReason = 'deadline';
        } else if (scrollGuardId && !scrollGuardReleased) {
            scrollGuardFailure = true;
        }
        if (timedOut) warnings.add('Perplexity history capture reached its time limit; captured messages are retained and capture is partial.');
        if (userAborted || captureControl.userInput === true) warnings.add("Perplexity history capture stopped after trusted user input; captured messages are retained and the user's viewport was left in place.");
        if (scrollGuardFailure && !Array.from(warnings).some(warning => warning.includes('scroll guard active'))) {
            warnings.add('Perplexity could not verify reader scroll-guard cleanup; captured messages are retained and capture is partial.');
        }
        if (!restored) warnings.add('Perplexity scroll position could not be restored and verified; capture is partial.');
        if (routeChanged && !Array.from(warnings).some(warning => warning.includes('navigation occurred during Perplexity capture'))) {
            warnings.add('Conversation navigation occurred during Perplexity capture; captured messages are retained and capture is partial.');
        }

        const messages = orderedKeys.map(key => messageMap.get(key)).filter(Boolean);
        const complete = newestStable && oldestStable && unresolvedRows === 0 &&
            !routeChanged && !rootChanged && !timedOut && !userAborted && !scrollGuardFailure && !iterationLimit && restored;
        if (complete) stopReason = 'complete';
        else if (stopReason === 'oldest-boundary-stable' && unresolvedRows > 0) stopReason = 'unresolved-rows';
        else if (stopReason === 'running') stopReason = 'partial';
        const retainedQuestionCount = messages.filter(message => message.role === 'user').length;
        const retainedAnswerCount = messages.filter(message => message.role === 'assistant').length;
        const traversalDiagnostics = {
            readerRevision: 'workflow-row-traversal-v5',
            anchoringSuppressed,
            stopReason,
            scrollGuard: {
                status: scrollGuardStatus,
                armStatus: scrollGuardArmStatus,
                releaseStatus: scrollGuardReleaseStatus,
                suppressedWrites: scrollGuardSuppressedWrites
            },
            elapsedMs: this.now() - started,
            retainedQuestionCount,
            retainedAnswerCount,
            rowsObserved: observedRows.size,
            rowsMountedPeak: maxRows,
            boundaryFlags: { newestStable, oldestStable },
            scroll: {
                writes: scrollWrites,
                samples: scrollSamples,
                bottomRepositions,
                noProgressSteps,
                directionalReprobes,
                maxConsecutiveNoProgress,
                effectiveStep,
                strideReductions,
                startTop: original.top,
                startMaxTop: original.maxTop,
                requestedTop: lastRequestedTop,
                observedTop: lastScroll.top,
                observedMaxTop: lastScroll.maxTop,
                observedScrollHeight: lastScroll.scrollHeight,
                moveTail
            }
        };
        return {
            messages,
            warnings,
            coverage: {
                complete,
                partial: !complete,
                mountedRows: maxRows,
                unresolvedRows,
                newestBoundaryStable: newestStable,
                oldestBoundaryStable: oldestStable,
                topReached: oldestStable,
                bottomReached: newestStable,
                routeChanged,
                iterations,
                elapsedMs: this.now() - started,
                scrollRestored: restored,
                timedOut,
                traversalDiagnostics
            }
        };
    },

    /**
     * Main extraction — walk stable workflow rows, hydrating virtualized history
     * and retaining document order instead of pairing separate role arrays.
     */
    extract() {
        const frozenRoute = typeof location === 'undefined' ? '' : location.href;
        if (this.activeCapture?.route === frozenRoute) return this.activeCapture.promise;

        const previous = this.activeCapture?.promise;
        const state = { route: frozenRoute, promise: null };
        state.promise = Promise.resolve(previous).catch(() => null).then(async () => {
            this.log('Starting extraction...');
            const sameRoute = () => typeof location === 'undefined' || location.href === frozenRoute;
            if (!sameRoute()) {
                const warnings = ['Conversation navigation occurred before Perplexity capture began; no page content was read.'];
                return {
                    messages: [],
                    metadata: { url: frozenRoute, warnings, coverage: { complete: false, partial: true, routeChanged: true } }
                };
            }
            const scope = this.findWorkflowScope();
            let result;
            if (!sameRoute()) {
                result = {
                    messages: [],
                    warnings: ['Conversation navigation occurred before Perplexity capture began; no page content was read.'],
                    coverage: { complete: false, partial: true, routeChanged: true }
                };
            } else if (scope.root) {
                result = await this.captureWorkflow(frozenRoute, scope);
            } else {
                const threadContainer = document.querySelector?.('.max-w-threadContentWidth') || document.querySelector?.('main');
                result = threadContainer
                    ? await this.captureLegacy(frozenRoute, threadContainer)
                    : { messages: [], warnings: ['No Perplexity conversation container was found.'], coverage: { complete: false, partial: true } };
            }

            const messages = result.messages || [];
            const warnings = Array.from(result.warnings || []);
            const coverage = result.coverage || { complete: false, partial: true };
            this.log(`Extraction complete: ${messages.length} messages; partial=${coverage.partial === true}`);
            return { messages, metadata: { url: frozenRoute, warnings, coverage } };
        });
        this.activeCapture = state;
        state.promise.then(() => {
            if (this.activeCapture === state) this.activeCapture = null;
        }, () => {
            if (this.activeCapture === state) this.activeCapture = null;
        });
        return state.promise;
    }
};

// Listen for extraction requests from popup
const perplexityMessageListener = (request, sender, sendResponse) => {
    if (request.command === 'CINDERACE_PERPLEXITY_READY') {
        sendResponse({
            success: true,
            reader: 'cinderace-perplexity',
            protocol: 1,
            origin: location.origin,
            href: location.href,
            isTopFrame: window.top === window
        });
        return false;
    }

    if (request.command === 'EXTRACT_CONVERSATION') {
        PerplexityScraper.extract()
            .then(capture => sendResponse({
                success: true,
                data: {
                    metadata: {
                        platform: 'perplexity',
                        url: capture.metadata.url,
                        timestamp: new Date().toISOString(),
                        ...capture.metadata
                    },
                    messages: capture.messages
                }
            }))
            .catch(error => sendResponse({
                success: false,
                error: error.message
            }));
        return true; // async
    }
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PerplexityScraper, perplexityMessageListener };
    return;
}

messageEvent.addListener(perplexityMessageListener);

    globalThis[READY_SENTINEL] = { event: messageEvent, listener: perplexityMessageListener };
PerplexityScraper.log('Ready');
})();
