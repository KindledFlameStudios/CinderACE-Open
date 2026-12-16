/**
 * CinderACE — Kindroid Chat Scraper
 * Platform #10: kindroid.ai
 * Extracts: text messages, voice call transcripts, audio message URLs, images
 *
 * DOM Architecture (Next.js + Chakra UI, hashed CSS classes):
 *   .chatScrollParent → first child = message list (21+ children)
 *   Each message child contains author-typed inner wrapper
 *   Author detection: text-based (name prefix on every message)
 *   Audio: <audio> elements with direct storage.kindroid.ai mp3 URLs
 *   Voice calls: inline transcript blocks with speaker labels
 *   Images: storage.kindroid.ai/images/ URLs (separate tab, also inline)
 *
 * Virtualization: Kindroid only keeps ~28-30 messages in the DOM.
 * Programmatic scrollTop/scrollIntoView do NOT trigger its scroll handler.
 * We use WheelEvent dispatch + MutationObserver to coax messages into view.
 * Voice calls require modal clicks — they get a stub inline and a separate
 * EXTRACT_VOICE_CALLS command for full extraction.
 */

function isGenericKindroidName(value) {
    return typeof value !== 'string' || !value.trim() ||
        /^(?:ai|assistant|kindroid|unknown)$/i.test(value.trim());
}

class KindroidScraper {
    constructor() {
        this.platformId = 'kindroid';
        this.v2NodeKeys = new WeakMap();
        this.nextV2NodeKey = 1;
    }

    /**
     * Main entry point — uses MutationObserver + WheelEvent to defeat virtualization.
     *
     * Kindroid keeps ~28-30 messages in the DOM. Programmatic scrollTop and
     * scrollIntoView don't trigger its scroll handler. We dispatch WheelEvent
     * on the scroll container to simulate real scrolling, and use a
     * MutationObserver to detect when new messages actually appear.
     *
     * Voice calls get a stub inline (no modal clicks during scroll extraction).
     * Full voice call extraction is a separate EXTRACT_VOICE_CALLS command.
     */
    async extractConversation(request = {}) {
        if (/^\/v2\/chat\//i.test(window.location?.pathname || '')) {
            const names = Object.assign({}, request?.names || {}, {
                includeAudio: request?.includeAudio === true,
                includeVoiceCalls: request?.includeVoiceCalls === true
            });
            return request?.includeVoiceCalls === true
                ? this.extractV2ConversationWithCalls(names)
                : this.extractV2Conversation(names);
        }

        const container = document.querySelector('.chatScrollParent');
        if (!container) {
            return { error: 'No chat container found. Make sure a Kindroid chat is open.' };
        }

        const msgList = container.children[0];
        if (!msgList || msgList.children.length === 0) {
            return { error: 'No messages found in chat.' };
        }

        // Get username and companion name before we start scrolling
        const userName = this.getUserName(container);
        const companionName = this.getCompanionName(msgList, userName);

        // Find the actual scroll root — usually the container itself for wheel events
        const scrollRoot = this.findScrollRoot(container);

        // === Phase 1: Scroll to top, collecting messages as they appear ===
        // We use MutationObserver to detect when Kindroid's virtualizer adds
        // new DOM children. WheelEvent dispatch simulates real scrolling.
        const collected = new Map(); // fingerprint → parsed message
        const audioFiles = [];

        // Observer: watch for new children added to msgList
        const observer = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type !== 'childList') continue;
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue; // skip text nodes
                    // Parse the newly appeared message immediately
                    this.parseAndCollect(node, userName, companionName, collected, audioFiles);
                }
            }
        });
        observer.observe(msgList, { childList: true });

        // Also parse any messages already in the DOM
        for (const child of msgList.children) {
            this.parseAndCollect(child, userName, companionName, collected, audioFiles);
        }

        // Dispatch wheel events to scroll toward the top of the conversation.
        // We send repeated scroll-up wheel events and collect newly appeared
        // messages via the MutationObserver.
        const SCROLL_WAIT_MS = 120;     // wait between wheel events
        const STABLE_THRESHOLD = 6;     // consecutive wheel events with no new messages = done
        const MAX_WHEEL_EVENTS = 300;    // safety limit

        let lastSize = collected.size;
        let stableCount = 0;
        let wheelCount = 0;

        while (wheelCount < MAX_WHEEL_EVENTS && stableCount < STABLE_THRESHOLD) {
            // Dispatch a scroll-up wheel event on the scroll container
            scrollRoot.dispatchEvent(new WheelEvent('wheel', {
                deltaY: -400,     // scroll up (negative = toward top)
                deltaX: 0,
                bubbles: true,
                cancelable: true
            }));

            // Brief pause for virtualizer to react
            await new Promise(r => setTimeout(r, SCROLL_WAIT_MS));
            wheelCount++;

            // Also try scrollIntoView on the first visible message to anchor
            // toward the top (helps the virtualizer understand where we are)
            if (wheelCount % 5 === 0 && msgList.children.length > 0) {
                msgList.children[0].scrollIntoView({ behavior: 'instant', block: 'start' });
                await new Promise(r => setTimeout(r, 50));
            }

            if (collected.size > lastSize) {
                lastSize = collected.size;
                stableCount = 0;
            } else {
                stableCount++;
            }
        }

        observer.disconnect();

        // === Phase 2: Final pass — scroll back down and collect any remaining messages ===
        // Some messages near the bottom may not have been in the DOM during Phase 1.
        // Scroll back down collecting what appears.
        const observer2 = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type !== 'childList') continue;
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    this.parseAndCollect(node, userName, companionName, collected, audioFiles);
                }
            }
        });
        observer2.observe(msgList, { childList: true });

        let downStable = 0;
        let downWheels = 0;
        let prevDownSize = collected.size;

        while (downWheels < MAX_WHEEL_EVENTS && downStable < STABLE_THRESHOLD) {
            // Scroll down
            scrollRoot.dispatchEvent(new WheelEvent('wheel', {
                deltaY: 400,
                deltaX: 0,
                bubbles: true,
                cancelable: true
            }));
            await new Promise(r => setTimeout(r, SCROLL_WAIT_MS));
            downWheels++;

            // Periodically anchor to bottom
            if (downWheels % 5 === 0 && msgList.children.length > 0) {
                msgList.children[msgList.children.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
                await new Promise(r => setTimeout(r, 50));
            }

            if (collected.size > prevDownSize) {
                prevDownSize = collected.size;
                downStable = 0;
            } else {
                downStable++;
            }
        }

        observer2.disconnect();

        // === Phase 3: Also try scrollTop/scrollIntoView as fallback ===
        // Some users reported the wheel approach alone doesn't always trigger loading.
        // Do a final pass with the classic approach but collect via observer.
        const observer3 = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type !== 'childList') continue;
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    this.parseAndCollect(node, userName, companionName, collected, audioFiles);
                }
            }
        });
        observer3.observe(msgList, { childList: true });

        // Try scrollTo top — sometimes this triggers IntersectionObserver
        let fallbackPrevSize = collected.size;
        for (let attempt = 0; attempt < 10; attempt++) {
            scrollRoot.scrollTop = 0;
            await new Promise(r => setTimeout(r, 300));
            if (msgList.children.length > 0) {
                msgList.children[0].scrollIntoView({ behavior: 'instant', block: 'start' });
            }
            await new Promise(r => setTimeout(r, 300));
            if (collected.size > fallbackPrevSize) {
                fallbackPrevSize = collected.size;
            }
        }

        // Then scroll back to bottom in steps
        for (let attempt = 0; attempt < 20; attempt++) {
            scrollRoot.scrollTop = scrollRoot.scrollHeight;
            await new Promise(r => setTimeout(r, 200));
            if (collected.size > fallbackPrevSize) {
                fallbackPrevSize = collected.size;
            }
        }

        // One more parse pass for anything currently visible that we missed
        for (const child of msgList.children) {
            this.parseAndCollect(child, userName, companionName, collected, audioFiles);
        }

        observer3.disconnect();

        // Collect any audio URLs that were missed
        msgList.querySelectorAll('audio[src*="storage.kindroid.ai"]').forEach(audioEl => {
            if (audioEl.src && !audioFiles.some(a => a.src === audioEl.src)) {
                audioFiles.push({
                    src: audioEl.src,
                    sender: companionName || 'AI',
                    duration: ''
                });
            }
        });

        // === Phase 4: Reorder by true conversation position ===
        // The Map's insertion order follows our scroll pattern (top→bottom→top→bottom),
        // not the actual conversation order. We need to scan through the conversation
        // top-to-bottom and record each message's real position.
        //
        // We scroll slowly from top to bottom. At each scroll position,
        // msgList.children is in correct conversation order. We record the order
        // we encounter each fingerprint, then sort the output to match.
        const orderMap = new Map(); // fingerprint → position number
        let position = 0;
        const orderObserver = new MutationObserver(mutations => {
            for (const mutation of mutations) {
                if (mutation.type !== 'childList') continue;
                for (const node of mutation.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    const text = (node.textContent || '').trim().slice(0, 100);
                    const audioEl = node.querySelector('audio');
                    const audioKey = audioEl?.src || '';
                    const fp = `${text}·${audioKey}`;
                    if (collected.has(fp) && !orderMap.has(fp)) {
                        orderMap.set(fp, position++);
                    }
                }
            }
        });
        orderObserver.observe(msgList, { childList: true });

        // Scroll to top first
        scrollRoot.scrollTop = 0;
        await new Promise(r => setTimeout(r, 400));
        if (msgList.children.length > 0) {
            msgList.children[0].scrollIntoView({ behavior: 'instant', block: 'start' });
            await new Promise(r => setTimeout(r, 300));
        }

        // Record order of currently visible messages
        for (const child of msgList.children) {
            const text = (child.textContent || '').trim().slice(0, 100);
            const audioEl = child.querySelector('audio');
            const audioKey = audioEl?.src || '';
            const fp = `${text}·${audioKey}`;
            if (collected.has(fp) && !orderMap.has(fp)) {
                orderMap.set(fp, position++);
            }
        }

        // Scroll down slowly, recording order
        let orderStable = 0;
        let orderWheels = 0;
        while (orderWheels < 300 && orderStable < 8) {
            scrollRoot.dispatchEvent(new WheelEvent('wheel', {
                deltaY: 400, deltaX: 0, bubbles: true, cancelable: true
            }));
            await new Promise(r => setTimeout(r, 100));
            orderWheels++;

            // Record order of any new or repositioned messages
            for (const child of msgList.children) {
                const text = (child.textContent || '').trim().slice(0, 100);
                const audioEl = child.querySelector('audio');
                const audioKey = audioEl?.src || '';
                const fp = `${text}·${audioKey}`;
                if (collected.has(fp) && !orderMap.has(fp)) {
                    orderMap.set(fp, position++);
                    orderStable = 0;
                }
            }

            if (orderMap.size < collected.size) {
                orderStable = 0;
            } else {
                orderStable++;
            }
        }

        orderObserver.disconnect();

        // Sort messages by their recorded position
        const messages = Array.from(collected.entries())
            .sort((a, b) => (orderMap.get(a[0]) ?? 9999) - (orderMap.get(b[0]) ?? 9999))
            .map(entry => entry[1]);

        // Any messages we couldn't position (shouldn't happen) go at the end

        return {
            platform: this.platformId,
            metadata: {
                extractedAt: new Date().toISOString(),
                url: window.location.href,
                messageCount: messages.length,
                companionName: companionName || '',
                userName: userName || '',
                audioCount: audioFiles.length,
                audioFiles
            },
            messages
        };
    }

    // V2 uses a different chat surface from the legacy `.chatScrollParent`
    // route. These helpers compare complete CSS-module property tokens so a
    // name such as `chat-bubble-v2_panel-list` never matches `..._panel`.
    hasV2Class(element, base) {
        const value = typeof element?.className === 'string'
            ? element.className
            : Array.from(element?.classList || []).join(' ');
        return value.split(/\s+/).some(token => token === base || token.startsWith(base + '__'));
    }

    findV2ClassElements(root, base, includeRoot = false) {
        if (!root) return [];
        const descendants = Array.from(root.querySelectorAll('[class]'))
            .filter(element => this.hasV2Class(element, base));
        if (includeRoot && this.hasV2Class(root, base)) descendants.unshift(root);
        return descendants;
    }

    getV2OwnedChatCompanionName() {
        const mains = Array.from(document.querySelectorAll('[role="main"]'))
            .filter(main => this.hasV2Class(main, 'chat-shell_main'));
        if (mains.length !== 1) return '';
        const scrollers = this.findV2ClassElements(mains[0], 'v2-chat-screen_scroller');
        if (scrollers.length !== 1) return '';
        const lists = this.findV2ClassElements(scrollers[0], 'v2-chat-screen_scroll-content');
        if (lists.length !== 1) return '';
        const names = [];
        for (const row of this.findV2ClassElements(lists[0], 'v2-chat-screen_item-wrap')) {
            const articles = Array.from(row.querySelectorAll('article[data-chat-message]'));
            if (articles.length !== 1 || !this.hasV2Class(articles[0], 'chat-bubble-v2_align-other')) continue;
            const sender = this.findV2ClassElements(articles[0], 'chat-bubble-v2_sender-name')[0];
            const name = sender ? this.readV2Text(sender).trim() : '';
            if (!isGenericKindroidName(name)) names.push(name);
        }
        const uniqueNames = Array.from(new Set(names));
        return uniqueNames.length === 1 ? uniqueNames[0] : '';
    }

    isV2Visible(element, stopAt) {
        for (let node = element; node; node = node.parentElement) {
            const style = window.getComputedStyle(node);
            if (node.hidden || style.display === 'none' || style.visibility === 'hidden' ||
                (Number.isFinite(Number(style.opacity)) && Number(style.opacity) <= 0.01)) return false;
            if (node === stopAt) break;
        }
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    isV2EffectivelyVisible(element, stopAt) {
        for (let node = element; node; node = node.parentElement) {
            const style = window.getComputedStyle(node);
            if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.inert ||
                style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) <= 0.01) return false;
            if (node === stopAt) break;
        }
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && element.getClientRects().length > 0;
    }

    getV2NodeKey(node, prefix) {
        if (!node) return `${prefix}:missing`;
        let value = this.v2NodeKeys.get(node);
        if (!value) {
            value = `${prefix}:${this.nextV2NodeKey++}`;
            this.v2NodeKeys.set(node, value);
        }
        return value;
    }

    createV2UserInterferenceGuard() {
        let interrupted = false;
        const eventTypes = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
        const listener = event => {
            if (event?.isTrusted === true) interrupted = true;
        };
        for (const type of eventTypes) document.addEventListener?.(type, listener, { capture: true, passive: true });
        return {
            get interrupted() { return interrupted; },
            dispose() {
                for (const type of eventTypes) document.removeEventListener?.(type, listener, true);
            }
        };
    }

    getV2GalleryContext() {
        const v2Chat = /^\/v2\/chat\//i.test(window.location?.pathname || '');
        if (!v2Chat) return { platform: this.platformId, isV2: false, view: 'legacy', stateSignature: 'legacy' };

        const roots = this.findV2ClassElements(document, 'gallery-sheet-v2_page-root', true);
        const visibleRoots = roots.filter(root => this.isV2EffectivelyVisible(root));
        const galleryRootIdentity = roots.length === 1 && visibleRoots.length === 1
            ? this.getV2NodeKey(visibleRoots[0], 'gallery-root') : '';
        const transcriptRoots = this.findV2ClassElements(document, 'call-transcript-sheet-v2_content', true)
            .filter(root => this.isV2EffectivelyVisible(root));
        if (transcriptRoots.length === 1) {
            return {
                platform: this.platformId, isV2: true, view: 'transcript',
                galleryRootCount: roots.length, visibleGalleryRootCount: visibleRoots.length,
                stateSignature: `v2:${this.getV2NodeKey(transcriptRoots[0], 'transcript-sheet')}:${visibleRoots.length}:${transcriptRoots.length}`
            };
        }

        const detailRoots = this.findV2ClassElements(document, 'gallery-detail-sheet-v2_root', true)
            .filter(root => this.isV2EffectivelyVisible(root));
        if (roots.length === 1 && visibleRoots.length === 1 && detailRoots.length === 1 &&
            visibleRoots[0].contains?.(detailRoots[0]) !== false) {
            const visibleVideos = Array.from(detailRoots[0].querySelectorAll('video'))
                .filter(video => this.hasV2Class(video, 'gallery-detail-sheet-v2_image') &&
                    this.isV2EffectivelyVisible(video, detailRoots[0]));
            if (visibleVideos.length === 1) {
                const mediaUrl = visibleVideos[0].currentSrc || visibleVideos[0].getAttribute('src') || '';
                return {
                    platform: this.platformId, isV2: true, view: 'video-detail', selectedCategory: 'videos',
                    galleryRootCount: roots.length, visibleGalleryRootCount: visibleRoots.length,
                    galleryRootIdentity, visibleCardCount: 0, visibleVideoCount: 1,
                    stateSignature: `v2:video-detail:${galleryRootIdentity}:${this.getV2NodeKey(detailRoots[0], 'video-detail')}:${this.hashV2Text(mediaUrl)}`
                };
            }
        }

        let galleryView = 'none';
        let selectedCategory = '';
        let stateParts = [];
        let cardCount = 0;
        if (roots.length === 1 && visibleRoots.length === 1) {
            const root = roots[0];
            const tabContainers = this.findV2ClassElements(root, 'gallery-sheet-v2_category-tabs');
            const candidateControls = Array.from(root.querySelectorAll('button,[role="tab"],[role="button"]'))
                .filter(control => tabContainers.length === 0 || tabContainers.some(container => container.contains(control)));
            const selected = [];
            for (const control of candidateControls) {
                const classBases = Array.from(control.classList || []).map(token => token.split('__')[0]);
                const words = `${control.textContent || ''} ${control.getAttribute('aria-label') || ''} ${control.getAttribute('title') || ''} ${classBases.join(' ')}`.toLowerCase();
                const category = /\b(images?|photos?)\b/.test(words) ? 'images' : /\bvideos?\b/.test(words) ? 'videos' : '';
                const parseState = value => {
                    const normalized = String(value || '').trim().toLowerCase();
                    if (['true', '1', 'selected', 'active', 'current', 'checked', 'on'].includes(normalized)) return true;
                    if (['false', '0', 'none', 'inactive', 'off'].includes(normalized)) return false;
                    return null;
                };
                const attributes = ['aria-selected', 'aria-checked', 'aria-pressed', 'aria-current', 'data-selected', 'data-state', 'data-active'];
                const observedStates = attributes.filter(name => control.hasAttribute(name))
                    .map(name => parseState(control.getAttribute(name))).filter(value => value !== null);
                const classSelected = classBases.some(name => /(?:^|[-_])(active|selected|current|checked)(?:$|[-_])/.test(name));
                const isSelected = observedStates.includes(true) || classSelected;
                const isExplicitlyUnselected = observedStates.length > 0 && !observedStates.includes(true);
                if (isSelected && !isExplicitlyUnselected && category) selected.push({ control, category });
                stateParts.push(`${category || 'other'}:${isSelected ? '1' : isExplicitlyUnselected ? '0' : '?'}`);
            }
            const selectedCategories = Array.from(new Set(selected.map(item => item.category)));
            if (selected.length === 1 && selectedCategories.length === 1) {
                galleryView = selectedCategories[0];
                selectedCategory = selectedCategories[0];
            } else {
                galleryView = 'unknown';
            }
            const grids = this.findV2ClassElements(root, 'gallery-sheet-v2_cards-grid');
            const cards = grids.length === 1
                ? this.findV2ClassElements(grids[0], 'gallery-sheet-v2_card')
                : [];
            cardCount = cards.length;
            const sourceIdentity = cards.flatMap(card => this.findV2ClassElements(card, 'staggered-image_image')
                .filter(image => image.tagName === 'IMG')
                .map(image => image.getAttribute('src') || '')).join('\u001f');
            stateParts.unshift(this.getV2NodeKey(root, 'gallery-root'), `roots:${roots.length}`, `visible:${visibleRoots.length}`, `grid:${grids.length}`,
                `cards:${cardCount}`, `sources:${this.hashV2Text(sourceIdentity)}`);
        } else if (roots.length > 0) {
            galleryView = 'unknown';
            stateParts = [`roots:${roots.length}`, `visible:${visibleRoots.length}`];
        }

        const view = galleryView === 'none' ? 'chat' : galleryView;
        return {
            platform: this.platformId, isV2: true, view, selectedCategory,
            galleryRootCount: roots.length, visibleGalleryRootCount: visibleRoots.length,
            galleryRootIdentity,
            visibleCardCount: cardCount,
            transcriptRootCount: transcriptRoots.length,
            stateSignature: `v2:${view}:${stateParts.join('|')}`
        };
    }

    extractV2GalleryPhotos() {
        const context = this.getV2GalleryContext();
        if (context.view !== 'images' || context.galleryRootCount !== 1 || context.visibleGalleryRootCount !== 1) {
            return { error: 'Select the Images category in the visible Kindroid gallery before exporting photos.' };
        }
        const galleryRoot = this.findV2ClassElements(document, 'gallery-sheet-v2_page-root', true)
            .filter(root => this.isV2EffectivelyVisible(root))[0];
        const grids = this.findV2ClassElements(galleryRoot, 'gallery-sheet-v2_cards-grid')
            .filter(grid => this.isV2EffectivelyVisible(grid, galleryRoot));
        if (grids.length !== 1) return { error: 'The visible Kindroid Images gallery did not expose one unambiguous card grid.' };

        const cards = this.findV2ClassElements(grids[0], 'gallery-sheet-v2_card');
        if (cards.length === 0) return { error: 'No loaded photo cards were found in the visible Kindroid Images gallery.' };
        const seenSources = new Set();
        const photos = cards.map((card, index) => {
            const images = this.findV2ClassElements(card, 'staggered-image_image')
                .filter(image => image.tagName === 'IMG' && this.isV2EffectivelyVisible(image, card));
            const photo = {
                index, occurrenceId: `kindroid-v2-photo-${index + 1}`, type: 'photo',
                url: '', prompt: '', timestamp: '', width: 0, height: 0
            };
            if (images.length !== 1) {
                photo.captureError = images.length === 0
                    ? 'This visible gallery card did not expose its owned photo image.'
                    : 'This visible gallery card exposed multiple image candidates.';
                return photo;
            }
            const image = images[0];
            const rawUrl = image.currentSrc || image.getAttribute('src') || '';
            try {
                const source = new URL(rawUrl, window.location.href);
                const hostAllowed = source.hostname === 'kindroid.ai' || source.hostname.endsWith('.kindroid.ai');
                if (source.protocol !== 'https:' || !hostAllowed) {
                    photo.captureError = 'The owned gallery image did not expose a supported HTTPS Kindroid source.';
                    return photo;
                }
                photo.url = source.href;
                photo.prompt = image.alt || '';
                const timestampMatch = source.pathname.match(/\/images\/(\d{13})_/);
                if (timestampMatch) photo.timestamp = new Date(Number(timestampMatch[1])).toISOString();
                photo.width = image.naturalWidth || image.width || 0;
                photo.height = image.naturalHeight || image.height || 0;
                if (seenSources.has(source.href)) photo.captureWarning = 'This card reused an image source already present in another gallery occurrence.';
                seenSources.add(source.href);
            } catch (error) {
                photo.captureError = 'The owned gallery image exposed an invalid source address.';
            }
            return photo;
        });
        const warnings = ['Only photo cards currently rendered in the visible gallery were scanned; gallery completion could not be verified.'];
        if (photos.some(photo => photo.captureError)) warnings.push('One or more visible photo cards did not expose one safe image source.');
        return {
            platform: this.platformId,
            contentType: 'selfies',
            metadata: {
                extractedAt: new Date().toISOString(), url: window.location.href,
                totalSelfies: photos.length, loadedCards: cards.length,
                galleryView: 'images', galleryCoverage: { partial: true, complete: false, oldestVerified: false, newestVerified: false },
                warnings
            },
            selfies: photos
        };
    }

    async extractV2GalleryVideos() {
        const guard = this.createV2UserInterferenceGuard();
        try { return await this.extractV2GalleryVideosGuarded(guard); }
        finally { guard.dispose(); }
    }

    async extractV2GalleryVideosGuarded(guard) {
        const originalSource = window.location.href;
        const initialContext = this.getV2GalleryContext();
        const roots = this.findV2ClassElements(document, 'gallery-sheet-v2_page-root', true)
            .filter(root => this.isV2EffectivelyVisible(root));
        if (roots.length !== 1 || initialContext.galleryRootCount !== 1 || initialContext.visibleGalleryRootCount !== 1) {
            return { error: 'Open one visible Kindroid Videos gallery before exporting videos.' };
        }
        const galleryRoot = roots[0];
        const rootIdentity = initialContext.galleryRootIdentity;
        if (!rootIdentity) return { error: 'The visible Kindroid video gallery did not have a stable owner.' };
        const contextStillOwned = (expectedView, expectedSignature) => {
            const current = this.getV2GalleryContext();
            return window.location.href === originalSource && current.galleryRootIdentity === rootIdentity &&
                current.galleryRootCount === 1 && current.visibleGalleryRootCount === 1 &&
                (!expectedView || current.view === expectedView) &&
                (!expectedSignature || current.stateSignature === expectedSignature);
        };
        const getVisibleDetails = () => this.findV2ClassElements(galleryRoot, 'gallery-detail-sheet-v2_root')
            .filter(detail => this.isV2EffectivelyVisible(detail, galleryRoot));
        const readCurrentVideo = (detail, index, occurrenceId) => {
            const candidates = Array.from(detail.querySelectorAll('video'))
                .filter(video => this.hasV2Class(video, 'gallery-detail-sheet-v2_image') &&
                    this.isV2EffectivelyVisible(video, detail));
            const record = { index, occurrenceId, url: '', poster: '', type: 'video', ext: 'mp4', duration: 0, width: 0, height: 0, prompt: '' };
            if (candidates.length !== 1) {
                record.captureError = candidates.length === 0
                    ? 'The visible Kindroid video detail did not expose its current playable video.'
                    : 'The visible Kindroid video detail exposed multiple current playable videos.';
                return record;
            }
            const video = candidates[0];
            const sourceNode = video.querySelector('source[src]');
            const rawUrl = video.currentSrc || video.getAttribute('src') || sourceNode?.getAttribute('src') || '';
            try {
                const source = new URL(rawUrl, window.location.href);
                const hostAllowed = source.hostname === 'kindroid.ai' || source.hostname.endsWith('.kindroid.ai');
                const extension = source.pathname.match(/\.(mp4|webm|mov|m4v)$/i)?.[1]?.toLowerCase();
                if (source.protocol !== 'https:' || !hostAllowed || !extension) {
                    record.captureError = 'The visible video did not expose a supported HTTPS Kindroid video source.';
                    return record;
                }
                record.url = source.href;
                record.ext = extension;
            } catch (error) {
                record.captureError = 'The visible video exposed an invalid source address.';
                return record;
            }
            const rawPoster = video.getAttribute('poster') || '';
            if (rawPoster) {
                try {
                    const poster = new URL(rawPoster, window.location.href);
                    const hostAllowed = poster.hostname === 'kindroid.ai' || poster.hostname.endsWith('.kindroid.ai');
                    if (poster.protocol === 'https:' && hostAllowed) record.poster = poster.href;
                } catch (error) { /* unsupported poster remains omitted */ }
            }
            record.duration = Number.isFinite(video.duration) ? video.duration : 0;
            record.width = Number(video.videoWidth) || 0;
            record.height = Number(video.videoHeight) || 0;
            return record;
        };
        const visibleVideoDetails = getVisibleDetails();
        const videos = [];
        const warnings = [];
        let scope = 'loaded-video-cards';

        if (initialContext.view === 'video-detail') {
            if (visibleVideoDetails.length !== 1) return { error: 'The open Kindroid video viewer was ambiguous; no media was exported.' };
            videos.push(readCurrentVideo(visibleVideoDetails[0], 0, 'kindroid-v2-video-current'));
            scope = 'currently-open-video-only';
            warnings.push('Only the video already open in the Kindroid viewer was captured; other gallery videos were not opened.');
            warnings.push('Video gallery boundaries and completeness could not be verified.');
        } else {
            if (initialContext.view !== 'videos') return { error: 'Select the Videos category in the visible Kindroid gallery before exporting.' };
            if (visibleVideoDetails.length !== 0) return { error: 'A Kindroid video viewer is already open; close it before starting a gallery batch.' };
            const grids = this.findV2ClassElements(galleryRoot, 'gallery-sheet-v2_cards-grid')
                .filter(grid => this.isV2EffectivelyVisible(grid, galleryRoot));
            if (grids.length !== 1) return { error: 'The visible Kindroid Videos gallery did not expose one unambiguous card grid.' };
            const cards = this.findV2ClassElements(grids[0], 'gallery-sheet-v2_card');
            if (cards.length === 0) return { error: 'No loaded video cards were found in the visible Kindroid Videos gallery.' };
            const MAX_VIDEOS = 50;
            const deadline = Date.now() + 60000;
            if (cards.length > MAX_VIDEOS) warnings.push(`Video card count exceeded the safety limit of ${MAX_VIDEOS}; remaining cards were not opened.`);
            warnings.push('Only video cards currently rendered in the visible gallery were processed; gallery completion could not be verified.');

            for (let index = 0; index < Math.min(cards.length, MAX_VIDEOS); index++) {
                if (guard.interrupted) {
                    warnings.push('Video gallery export stopped after trusted user input; the active viewer was left open.');
                    break;
                }
                if (Date.now() >= deadline || !contextStillOwned('videos', initialContext.stateSignature)) {
                    warnings.push('Video gallery export stopped because its source, pane, or time bound changed.');
                    break;
                }
                const currentGrids = this.findV2ClassElements(galleryRoot, 'gallery-sheet-v2_cards-grid')
                    .filter(grid => this.isV2EffectivelyVisible(grid, galleryRoot));
                const currentCards = currentGrids.length === 1
                    ? this.findV2ClassElements(currentGrids[0], 'gallery-sheet-v2_card') : [];
                const card = currentCards[index];
                if (!card || (card.tagName !== 'BUTTON' && card.getAttribute('role') !== 'button') || card.disabled) {
                    videos.push({ index, occurrenceId: `kindroid-v2-video-${index + 1}`, url: '', captureError: 'The gallery card did not expose one safe video-open button.' });
                    continue;
                }
                let jobOpenedDetail = false;
                let detail = null;
                let detailStateSignature = '';
                let ownedDetailValidated = false;
                let stopBatch = false;
                try {
                    card.click();
                    for (let poll = 0; poll < 40 && Date.now() < deadline; poll++) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        if (guard.interrupted) {
                            warnings.push('Video gallery export stopped after trusted user input; no ambiguous detail viewer was read or closed.');
                            stopBatch = true;
                            break;
                        }
                        if (window.location.href !== originalSource || this.getV2GalleryContext().galleryRootIdentity !== rootIdentity) break;
                        const details = getVisibleDetails();
                        if (details.length === 1) {
                            detail = details[0];
                            jobOpenedDetail = true;
                            break;
                        }
                        if (details.length > 1) {
                            warnings.push('Opening a video card produced multiple detail viewers; the batch stopped without guessing.');
                            stopBatch = true;
                            break;
                        }
                    }
                    const detailContext = detail ? this.getV2GalleryContext() : null;
                    if (guard.interrupted) {
                        stopBatch = true;
                        break;
                    }
                    if (window.location.href !== originalSource ||
                        this.getV2GalleryContext().galleryRootIdentity !== rootIdentity) {
                        warnings.push('Video gallery export stopped because the active gallery changed while opening a card.');
                        break;
                    }
                    if (!detail) {
                        videos.push({ index, occurrenceId: `kindroid-v2-video-${index + 1}`, url: '', captureError: 'The selected video card did not open one owned detail viewer.' });
                        warnings.push(`Video card ${index + 1} did not open an unambiguous detail viewer.`);
                        if (stopBatch) break;
                        continue;
                    }
                    if (detailContext?.view !== 'video-detail' || detailContext.galleryRootIdentity !== rootIdentity ||
                        !contextStillOwned('video-detail', detailContext.stateSignature)) {
                        warnings.push('Video gallery export stopped because its current detail viewer changed before reading.');
                        stopBatch = true;
                        break;
                    }
                    detailStateSignature = detailContext.stateSignature;
                    ownedDetailValidated = true;
                    const record = readCurrentVideo(detail, index, `kindroid-v2-video-${index + 1}`);
                    videos.push(record);
                    if (record.captureError) warnings.push(`Video card ${index + 1} did not expose a usable video source.`);
                } finally {
                    if (jobOpenedDetail && ownedDetailValidated && detail && !guard.interrupted &&
                        contextStillOwned('video-detail', detailStateSignature) &&
                        this.isV2EffectivelyVisible(detail, galleryRoot)) {
                        const backButtons = this.findV2ClassElements(detail, 'gallery-detail-sheet-v2_page-back-btn')
                            .filter(button => (button.tagName === 'BUTTON' || button.getAttribute('role') === 'button') &&
                                this.isV2EffectivelyVisible(button, detail) && !button.disabled);
                        if (backButtons.length === 1) {
                            backButtons[0].click();
                            for (let poll = 0; poll < 30 && Date.now() < deadline; poll++) {
                                await new Promise(resolve => setTimeout(resolve, 100));
                                if (guard.interrupted || window.location.href !== originalSource ||
                                    this.getV2GalleryContext().galleryRootIdentity !== rootIdentity || getVisibleDetails().length === 0) break;
                            }
                        }
                        if (!guard.interrupted && (!contextStillOwned('videos', initialContext.stateSignature) || getVisibleDetails().length !== 0)) {
                            warnings.push('Video gallery batch stopped because its owned detail viewer did not return safely to the Videos grid.');
                            break;
                        }
                    } else if (jobOpenedDetail && guard.interrupted) {
                        warnings.push('A video detail viewer was left open after trusted user input changed ownership.');
                    }
                }
                if (stopBatch) break;
                if (Date.now() >= deadline) break;
            }
        }

        return {
            platform: this.platformId, contentType: 'videos',
            metadata: {
                extractedAt: new Date().toISOString(), url: originalSource,
                totalVideos: videos.length, galleryView: 'videos', scope,
                galleryCoverage: { partial: true, complete: false, oldestVerified: false, newestVerified: false },
                warnings
            },
            videos
        };
    }

    parseV2TranscriptSheet(sheet, names = {}, recapRow = null) {
        const warnings = [];
        const lists = this.findV2ClassElements(sheet, 'call-transcript-sheet-v2_list');
        if (lists.length !== 1) {
            return { turns: [], warnings: ['The open Kindroid transcript did not expose one unambiguous owned turn list.'], rowCount: 0 };
        }
        const list = lists[0];
        const articles = Array.from(list.querySelectorAll('article[data-chat-message]'));
        const turns = [];
        const ownedAssistantNames = [];
        for (const article of articles) {
            if (!this.hasV2Class(article, 'chat-bubble-v2_align-other')) continue;
            const senderNode = this.findV2ClassElements(article, 'chat-bubble-v2_sender-name')[0];
            const senderName = senderNode ? this.readV2Text(senderNode).trim() : '';
            if (!isGenericKindroidName(senderName)) ownedAssistantNames.push(senderName);
        }
        const uniqueAssistantNames = Array.from(new Set(ownedAssistantNames));
        const companionName = !isGenericKindroidName(names.ai) ? names.ai.trim()
            : uniqueAssistantNames.length === 1 ? uniqueAssistantNames[0] : '';
        for (const [index, article] of articles.entries()) {
            const isUser = this.hasV2Class(article, 'chat-bubble-v2_align-self');
            const isAssistant = this.hasV2Class(article, 'chat-bubble-v2_align-other');
            const role = isUser ? 'user' : isAssistant ? 'assistant' : 'unknown';
            const surfaces = Array.from(article.querySelectorAll('[data-chat-message-surface]'));
            const bodies = (surfaces.length ? surfaces : [article]).flatMap(surface =>
                this.findV2ClassElements(surface, 'chat-bubble-v2_bubble-text'));
            const content = Array.from(new Set(bodies)).map(node => this.readV2Text(node)).filter(Boolean).join('\n').trim();
            if (!content) {
                warnings.push(`Kindroid transcript row ${index + 1} had no readable owned message body.`);
                continue;
            }
            if (role === 'unknown') warnings.push(`Kindroid transcript row ${index + 1} had no recognized user/assistant alignment.`);
            const senderNode = role === 'assistant'
                ? this.findV2ClassElements(article, 'chat-bubble-v2_sender-name')[0]
                : role === 'user' ? this.findV2ClassElements(article, 'chat-bubble-v2_persona-name')[0] : null;
            const ownedSenderName = senderNode ? this.readV2Text(senderNode).trim() : '';
            turns.push({
                role,
                speaker: role === 'user' ? (names.user || ownedSenderName || 'User')
                    : role === 'assistant' ? (ownedSenderName || companionName || names.ai || 'Kindroid') : 'Unknown speaker',
                content
            });
        }
        if (articles.length === 0) warnings.push('The open Kindroid transcript list contained no message rows.');
        if (turns.length === 0 && articles.length > 0) warnings.push('No readable transcript text was available in the open Kindroid sheet.');
        const timestampElement = recapRow && [recapRow, ...Array.from(recapRow.querySelectorAll('[data-chat-timestamp]'))]
            .find(node => node.getAttribute('data-chat-timestamp'));
        const rawTimestamp = timestampElement?.getAttribute('data-chat-timestamp') || '';
        const timestampMs = /^\d{13}$/.test(rawTimestamp) ? Number(rawTimestamp) : NaN;
        const callDate = Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : '';
        const recapRoots = recapRow ? this.findV2ClassElements(recapRow, 'chat-bubble-v2_recap-wrap') : [];
        const durationNodes = recapRoots.length === 1
            ? this.findV2ClassElements(recapRoots[0], 'chat-bubble-v2_duration') : [];
        const callDuration = durationNodes.length === 1 ? this.readV2Text(durationNodes[0]).trim() : '';
        if (durationNodes.length > 1) warnings.push('The recap exposed multiple duration labels; duration was omitted.');
        return { turns, warnings, rowCount: articles.length, list, callDate, callDuration, companionName };
    }

    async settleV2TranscriptSheet(sheet, names = {}, recapRow = null, overallStartedAt = Date.now(), guard = null) {
        const lists = this.findV2ClassElements(sheet, 'call-transcript-sheet-v2_list');
        if (lists.length !== 1) return this.parseV2TranscriptSheet(sheet, names, recapRow);
        const list = lists[0];
        const sourceUrl = window.location.href;
        const originalTop = Number(list.scrollTop) || 0;
        const localDeadline = Math.min(overallStartedAt + 120000, Date.now() + 12000);
        let lastSignature = '';
        let lastChangeAt = Date.now();
        let stablePasses = 0;
        let final = this.parseV2TranscriptSheet(sheet, names, recapRow);
        let stoppedForOwnershipChange = false;
        const ownedSheetIsCurrent = () => {
            const visible = this.findV2ClassElements(document, 'call-transcript-sheet-v2_content', true)
                .filter(candidate => this.isV2EffectivelyVisible(candidate));
            return !guard?.interrupted && window.location.href === sourceUrl && sheet.isConnected !== false && list.isConnected !== false &&
                sheet.contains?.(list) !== false && this.isV2EffectivelyVisible(sheet) &&
                visible.length === 1 && visible[0] === sheet;
        };
        const requestMoreFromBottom = async () => {
            if (!ownedSheetIsCurrent()) return false;
            const maxTop = Math.max(0, (Number(list.scrollHeight) || 0) - (Number(list.clientHeight) || 0));
            const currentTop = Number(list.scrollTop) || 0;
            if (currentTop >= maxTop - 1) {
                // A same-value scrollTop assignment emits no native scroll
                // event. Re-probe a small distance upward, then return to the
                // renderer's documented <80px bottom trigger zone.
                list.scrollTop = Math.max(0, maxTop - 16);
                await new Promise(resolve => setTimeout(resolve, 60));
                if (!ownedSheetIsCurrent()) return false;
            }
            list.scrollTop = maxTop;
            return ownedSheetIsCurrent();
        };
        try {
            // Public renderer evidence: the list requests the next page when it
            // is within 80px of its bottom and hasMore is true. The DOM exposes
            // loading spinners, but no hasMore=false/end marker.
            if (!await requestMoreFromBottom()) {
                stoppedForOwnershipChange = true;
                final.sourceChanged = true;
                final.warnings.push('Transcript pagination stopped because its owned sheet or source changed.');
            }
            for (let poll = 0; poll < 120 && Date.now() < localDeadline; poll++) {
                if (stoppedForOwnershipChange) break;
                await new Promise(resolve => setTimeout(resolve, 100));
                if (!ownedSheetIsCurrent()) {
                    stoppedForOwnershipChange = true;
                    final.sourceChanged = true;
                    final.warnings.push(window.location.href !== sourceUrl
                        ? 'Transcript pagination stopped because the source chat changed.'
                        : 'Transcript pagination stopped because its owned sheet or list changed.');
                    break;
                }
                final = this.parseV2TranscriptSheet(sheet, names, recapRow);
                const signature = `${final.rowCount}:${this.hashV2Text(final.turns.map(turn => `${turn.role}:${turn.content}`).join('\u001f'))}`;
                const loadingInitial = this.findV2ClassElements(sheet, 'call-transcript-sheet-v2_loading-state')
                    .some(node => this.isV2EffectivelyVisible(node, sheet));
                const loadingMore = this.findV2ClassElements(sheet, 'call-transcript-sheet-v2_loading-more')
                    .some(node => this.isV2EffectivelyVisible(node, sheet));
                if (signature !== lastSignature) {
                    lastSignature = signature;
                    lastChangeAt = Date.now();
                    stablePasses = 0;
                    // The renderer keeps the list pinned when it was already
                    // near bottom; repeat the bounded bottom request after a
                    // page append so an exposed next page can load as well.
                    if (!await requestMoreFromBottom()) {
                        stoppedForOwnershipChange = true;
                        final.sourceChanged = true;
                        final.warnings.push('Transcript pagination stopped because its owned sheet or source changed.');
                        break;
                    }
                } else if (loadingInitial || loadingMore) {
                    stablePasses = 0;
                } else {
                    stablePasses++;
                }
                if (stablePasses >= 8 && Date.now() - lastChangeAt >= 1000) break;
            }
            if (!stoppedForOwnershipChange && Date.now() >= localDeadline) final.warnings.push('Transcript pagination did not settle within its bounded wait.');
            final.warnings.push('Kindroid does not expose a transcript end marker in the page; additional turns may remain beyond the currently loaded rows.');
            return final;
        } finally {
                if (!guard?.interrupted && window.location.href === sourceUrl && sheet.isConnected !== false && list.isConnected !== false) list.scrollTop = originalTop;
        }
    }

    createV2RecapIdentitySequence(recapRows) {
        const rows = Array.isArray(recapRows) ? recapRows : [];
        const candidates = rows.map(row => {
            const articles = Array.from(row.querySelectorAll('article'))
                .filter(article => article.hasAttribute('data-chat-message'));
            const article = articles.length === 1 ? articles[0] : null;
            const ids = [row.getAttribute('id'), article?.getAttribute('id')]
                .filter(value => typeof value === 'string' && /^v2-msg-[A-Za-z0-9_-]+$/.test(value));
            const timestamp = row.getAttribute('data-chat-timestamp') || '';
            const role = article && this.hasV2Class(article, 'chat-bubble-v2_align-self') ? 'user'
                : article && this.hasV2Class(article, 'chat-bubble-v2_align-other') ? 'assistant' : 'unknown';
            return { row, article, candidateId: ids[0] || '', timestamp, role };
        });
        const idCounts = new Map();
        candidates.forEach(item => { if (item.candidateId) idCounts.set(item.candidateId, (idCounts.get(item.candidateId) || 0) + 1); });
        const bucketCounts = new Map();
        return candidates.map((item, index) => {
            const nativeId = item.candidateId && idCounts.get(item.candidateId) === 1 ? item.candidateId : '';
            const bucket = `${item.timestamp || 'no-timestamp'}|${item.role}|recap`;
            const occurrence = bucketCounts.get(bucket) || 0;
            bucketCounts.set(bucket, occurrence + 1);
            return {
                row: item.row,
                article: item.article,
                recapIndex: index + 1,
                timestamp: item.timestamp,
                role: item.role,
                identity: nativeId ? `dom:${nativeId}` : `fallback:${bucket}|occurrence:${occurrence}`
            };
        });
    }

    async extractV2ConversationWithCalls(names = {}) {
        const guard = this.createV2UserInterferenceGuard();
        try {
            const conversation = await this.extractV2Conversation(names, guard);
            if (conversation?.error || guard.interrupted) {
                if (conversation) delete conversation.kindroidV2RecapBindings;
                return conversation;
            }
            if (this.getV2GalleryContext().view !== 'chat') {
                delete conversation.kindroidV2RecapBindings;
                conversation.metadata.warnings.push('Full call transcripts were not added because the Kindroid chat view was not active.');
                return conversation;
            }
            try {
                const calls = await this.extractV2VoiceCallsGuarded(names, guard, conversation);
                return this.mergeV2VoiceCallsIntoConversation(conversation, calls);
            } catch {
                delete conversation.kindroidV2RecapBindings;
                conversation.metadata.warnings.push('Full call transcripts could not be added; visible recap previews were preserved.');
                return conversation;
            }
        } finally {
            guard.dispose();
        }
    }

    mergeV2VoiceCallsIntoConversation(conversation, callResult) {
        const bindings = Array.isArray(conversation?.kindroidV2RecapBindings)
            ? conversation.kindroidV2RecapBindings : [];
        if (conversation && Object.prototype.hasOwnProperty.call(conversation, 'kindroidV2RecapBindings')) {
            delete conversation.kindroidV2RecapBindings;
        }
        if (!conversation?.metadata || !Array.isArray(conversation.messages)) return conversation;
        const warnings = conversation.metadata.warnings instanceof Array ? conversation.metadata.warnings : [];
        const addWarning = warning => { if (!warnings.includes(warning)) warnings.push(warning); };
        if (callResult?.metadata?.warnings) callResult.metadata.warnings.forEach(addWarning);
        if (callResult?.error) {
            addWarning('Full voice-call transcripts could not be added; visible recap previews were preserved.');
            conversation.metadata.warnings = warnings;
            return conversation;
        }
        if (callResult?.metadata?.scope !== 'loaded-recap-cards' || callResult.metadata.recapSequenceVerified !== true) {
            if (bindings.length) addWarning('Full call transcripts were not joined because recap identity/order could not be verified; visible previews were preserved.');
            conversation.metadata.warnings = warnings;
            return conversation;
        }
        const bindingByIdentity = new Map();
        for (const binding of bindings) {
            if (!binding?.identity || bindingByIdentity.has(binding.identity)) {
                addWarning('A retained recap identity was ambiguous; its visible preview was preserved.');
                continue;
            }
            bindingByIdentity.set(binding.identity, binding.recapIndex);
        }
        const recapMessagesByIndex = conversation.messages.filter(message => message?.isVoiceCallRecap);
        const callsByIdentity = new Map();
        for (const call of Array.isArray(callResult.voiceCalls) ? callResult.voiceCalls : []) {
            if (!call?.recapIdentity || callsByIdentity.has(call.recapIdentity)) {
                addWarning('A full transcript could not be uniquely matched to its recap; the preview was preserved.');
                continue;
            }
            callsByIdentity.set(call.recapIdentity, call);
        }
        const replaced = new Set();
        for (const [identity, call] of callsByIdentity) {
            const binding = bindings.find(item => item.identity === identity);
            const recapIndex = bindingByIdentity.get(identity);
            const preview = recapMessagesByIndex[Math.max(0, (Number(recapIndex) || 1) - 1)];
            if (!binding || !preview || replaced.has(preview)) {
                addWarning('A full transcript no longer matched one unique retained recap; the preview was preserved.');
                continue;
            }
            const { recapIdentity, recapIndex: privateRecapIndex, ...publicCall } = call;
            const messageIndex = conversation.messages.indexOf(preview);
            conversation.messages[messageIndex] = Object.assign({}, preview, publicCall, {
                isVoiceCallRecap: undefined,
                recapScope: undefined,
                isVoiceCall: true,
                kind: 'voice-call'
            });
            delete conversation.messages[messageIndex].recapTurns;
            delete conversation.messages[messageIndex].isVoiceCallRecap;
            delete conversation.messages[messageIndex].recapScope;
            replaced.add(preview);
        }
        if (replaced.size) {
            conversation.metadata.voiceCallTranscriptsMerged = replaced.size;
            addWarning(`${replaced.size} full call transcript(s) replaced their recap previews in the conversation export.`);
        }
        if (callsByIdentity.size > replaced.size) {
            addWarning('Some full call transcripts were retained only when their recap identity/order could be verified.');
        }
        conversation.metadata.warnings = warnings;
        return conversation;
    }

    async extractV2VoiceCalls(names = {}) {
        const guard = this.createV2UserInterferenceGuard();
        try { return await this.extractV2VoiceCallsGuarded(names, guard, null); }
        finally { guard.dispose(); }
    }

    async extractV2VoiceCallsGuarded(names = {}, guard, retainedHistory = null) {
        const startedAt = Date.now();
        const MAX_CALLS = 100;
        const MAX_ELAPSED_MS = 120000;
        const warnings = new Set();
        const originalSource = window.location.href;
        const visibleSheets = this.findV2ClassElements(document, 'call-transcript-sheet-v2_content', true)
            .filter(sheet => this.isV2EffectivelyVisible(sheet));
        const voiceCalls = [];
        // Freeze a name from the one owned V2 chat before any async sheet work.
        // In an already-open transcript, the named sender remains in the chat
        // behind the sheet; document/dialog titles are not conversation names.
        let companionName = !isGenericKindroidName(names.ai) ? names.ai.trim() : this.getV2OwnedChatCompanionName();
        let callNames = Object.assign({}, names, { ai: companionName || names.ai || 'Kindroid' });
        let scope = 'loaded-recap-cards';
        let preexistingSheet = null;
        let loadedRecapCardCount = 0;
        let recapSequenceVerified = false;
        let recapSequenceSnapshot = [];

        const addSheetCall = (sheet, recapRow, itemIndex, parsedOverride = null, recapIdentity = '') => {
            const parsed = parsedOverride || this.parseV2TranscriptSheet(sheet, callNames, recapRow);
            parsed.warnings.forEach(warning => warnings.add(warning));
            if (parsed.turns.length === 0) {
                warnings.add(`Transcript sheet for call ${itemIndex || 1} had no readable message bodies and was not counted as captured.`);
                return false;
            }
            if (isGenericKindroidName(companionName) && !isGenericKindroidName(parsed.companionName)) {
                companionName = parsed.companionName;
            }
            const content = parsed.turns.map(turn => `${turn.speaker}: ${turn.content}`).join('\n');
            const callDuration = parsed.callDuration || '';
            const callDate = parsed.callDate || '';
            const header = `[Voice Call${callDuration ? ` — ${callDuration}` : ''}${callDate ? ` — ${callDate}` : ''}]`;
            voiceCalls.push({
                role: 'system', content: content ? `${header}\n${content}` : header,
                senderName: 'Voice Call', isVoiceCall: true, callDuration, callDate,
                voiceCallTurns: parsed.turns.map(turn => ({ speaker: turn.speaker, role: turn.role, content: turn.content })),
                captureStatus: 'partial',
                transcriptRowsObserved: parsed.rowCount, recapIndex: itemIndex,
                ...(recapIdentity ? { recapIdentity } : {})
            });
            return true;
        };

        if (visibleSheets.length > 1) {
            return { error: 'Multiple Kindroid transcript sheets are open; close extra sheets before exporting calls.' };
        }
        if (visibleSheets.length === 1) {
            preexistingSheet = visibleSheets[0];
            scope = 'currently-open-transcript-only';
            const parsed = await this.settleV2TranscriptSheet(preexistingSheet, callNames, null, startedAt, guard);
            if (parsed.sourceChanged) return { error: guard.interrupted
                ? 'Voice-call export stopped after trusted page interaction; the open transcript was left in place.'
                : 'The open Kindroid transcript or page changed during export; no transcript file was created.' };
            if (!addSheetCall(preexistingSheet, null, 0, parsed)) {
                return { error: 'The open Kindroid transcript sheet did not contain readable message bodies.' };
            }
            warnings.add('Only the transcript sheet that was already open was exported; other call recaps were not opened.');
            warnings.add('The full turn history inside the already-open transcript could not be verified.');
        } else {
            if (this.getV2GalleryContext().view !== 'chat') {
                return { error: 'Return to the Kindroid conversation before exporting all loaded voice-call recaps.' };
            }
            const historyCapture = retainedHistory || await this.extractV2Conversation(
                Object.assign({}, names, { includeVoiceCalls: true }), guard);
            if (guard.interrupted) return { error: 'Voice-call export stopped after trusted user input; the chat viewport was left at its current position.' };
            if (window.location.href !== originalSource) {
                return { error: 'Kindroid source chat changed while loading its voice-call recaps.' };
            }
            if (this.getV2GalleryContext().view !== 'chat') {
                return { error: 'Kindroid visible pane changed while loading voice-call recaps.' };
            }
            if (!historyCapture?.error && historyCapture?.metadata?.coverage?.oldestVerified !== true) {
                warnings.add('The V2 chat history traversal could not verify its oldest boundary; additional call recaps may remain unseen.');
            } else if (historyCapture?.error) {
                warnings.add('The V2 chat history traversal could not complete before the call scan; some older recap cards may remain unseen.');
            }
            const retainedCompanionName = historyCapture?.metadata?.companionName;
            if (isGenericKindroidName(companionName) && !isGenericKindroidName(retainedCompanionName)) {
                companionName = retainedCompanionName.trim();
                callNames = Object.assign({}, names, { ai: companionName });
            }
            const mains = Array.from(document.querySelectorAll('[role="main"]'))
                .filter(main => this.hasV2Class(main, 'chat-shell_main'));
            const scrollers = mains.length === 1 ? this.findV2ClassElements(mains[0], 'v2-chat-screen_scroller') : [];
            const rows = scrollers.length === 1
                ? this.findV2ClassElements(scrollers[0], 'v2-chat-screen_item-wrap')
                : [];
            if (mains.length !== 1 || scrollers.length !== 1) {
                return { error: 'No unique Kindroid V2 chat was available for call transcript export.' };
            }
            const initialScrollTop = Number(scrollers[0].scrollTop) || 0;
            const recapRows = rows.filter(row => this.findV2ClassElements(row, 'chat-bubble-v2_recap-wrap').length > 0);
            loadedRecapCardCount = recapRows.length;
            if (recapRows.length === 0) return { error: 'No loaded Kindroid V2 voice-call recap cards were found.' };
            const recapDescriptors = this.createV2RecapIdentitySequence(recapRows);
            recapSequenceSnapshot = recapDescriptors.map(descriptor => descriptor.identity);
            const expectedRecaps = Array.isArray(historyCapture?.kindroidV2RecapBindings)
                ? historyCapture.kindroidV2RecapBindings : [];
            recapSequenceVerified = expectedRecaps.length === recapSequenceSnapshot.length &&
                expectedRecaps.every((binding, index) => binding?.identity === recapSequenceSnapshot[index]);
            if (!recapSequenceVerified) {
                warnings.add('The loaded recap sequence did not match the retained conversation capture; full transcripts were not joined.');
            }
            if (recapRows.length > MAX_CALLS) warnings.add(`Call recap count exceeded the safety limit of ${MAX_CALLS}; remaining cards were not opened.`);
            warnings.add('Only voice-call recap cards currently loaded in the chat DOM were processed; unseen call cards may remain.');

            const sameRecapSequence = () => {
                if (!recapSequenceVerified || guard.interrupted || window.location.href !== originalSource || scrollers[0]?.isConnected === false) return false;
                const currentMains = Array.from(document.querySelectorAll('[role="main"]'))
                    .filter(main => this.hasV2Class(main, 'chat-shell_main'));
                const currentScrollers = currentMains.length === 1
                    ? this.findV2ClassElements(currentMains[0], 'v2-chat-screen_scroller') : [];
                if (currentScrollers.length !== 1 || currentScrollers[0] !== scrollers[0]) return false;
                const currentRows = this.findV2ClassElements(currentScrollers[0], 'v2-chat-screen_item-wrap')
                    .filter(row => this.findV2ClassElements(row, 'chat-bubble-v2_recap-wrap').length > 0);
                const currentSequence = this.createV2RecapIdentitySequence(currentRows).map(descriptor => descriptor.identity);
                return currentSequence.length === recapSequenceSnapshot.length &&
                    currentSequence.every((identity, index) => identity === recapSequenceSnapshot[index]);
            };

            for (const [index, row] of (recapSequenceVerified ? recapRows.slice(0, MAX_CALLS) : []).entries()) {
                if (guard.interrupted) {
                    warnings.add('Voice-call export stopped after trusted user input; the active transcript sheet was left open.');
                    break;
                }
                if (Date.now() - startedAt >= MAX_ELAPSED_MS || window.location.href !== originalSource) {
                    warnings.add(window.location.href !== originalSource
                        ? 'Voice-call export stopped because the source chat changed.'
                        : 'Voice-call export reached its time bound.');
                    break;
                }
                if (this.getV2GalleryContext().view !== 'chat') {
                    warnings.add('Voice-call export stopped because the user changed the visible Kindroid V2 pane.');
                    break;
                }
                const viewButtons = this.findV2ClassElements(row, 'chat-bubble-v2_view-strip')
                    .filter(button => (button.tagName === 'BUTTON' || button.getAttribute('role') === 'button') &&
                        this.isV2EffectivelyVisible(button, row));
                if (viewButtons.length !== 1 || viewButtons[0].disabled) {
                    warnings.add(`Loaded voice-call recap ${index + 1} did not expose one safe View control.`);
                    continue;
                }
                const button = viewButtons[0];
                let jobOpenedSheet = false;
                let sheet = null;
                let stopBatch = false;
                try {
                    button.click();
                    for (let poll = 0; poll < 40 && Date.now() - startedAt < MAX_ELAPSED_MS; poll++) {
                        await new Promise(resolve => setTimeout(resolve, 100));
                        if (guard.interrupted) {
                            recapSequenceVerified = false;
                            warnings.add('Voice-call export stopped after trusted user input; no newly visible sheet was read or closed.');
                            stopBatch = true;
                            break;
                        }
                        if (!sameRecapSequence()) {
                            recapSequenceVerified = false;
                            warnings.add('Recap identity/order changed during transcript opening; the call was not joined.');
                            stopBatch = true;
                            break;
                        }
                        if (window.location.href !== originalSource) break;
                        const openSheets = this.findV2ClassElements(document, 'call-transcript-sheet-v2_content', true)
                            .filter(candidate => this.isV2EffectivelyVisible(candidate));
                        if (openSheets.length === 1) {
                            sheet = openSheets[0];
                            jobOpenedSheet = true;
                            break;
                        }
                        if (openSheets.length > 1) {
                            warnings.add('Opening a call recap produced multiple transcript sheets; batch export stopped without closing user-owned sheets.');
                            stopBatch = true;
                            break;
                        }
                    }
                    if (!sheet) {
                        if (stopBatch) break;
                        warnings.add(`Full transcript sheet did not become visible for loaded recap ${index + 1}.`);
                        continue;
                    }
                    const parsed = await this.settleV2TranscriptSheet(sheet, callNames, row, startedAt, guard);
                    if (parsed.sourceChanged || !sameRecapSequence()) {
                        recapSequenceVerified = false;
                        warnings.add(guard.interrupted
                            ? 'Voice-call export stopped after trusted user input; the active transcript sheet was left open.'
                            : 'Voice-call export stopped because the active transcript sheet, recap identity/order, or source changed.');
                        stopBatch = true;
                        break;
                    }
                    addSheetCall(sheet, row, index + 1, parsed, recapDescriptors[index]?.identity);
                    warnings.add(`Call ${index + 1} transcript completeness could not be verified from the visible sheet.`);
                } catch (error) {
                    warnings.add(`Call ${index + 1} transcript could not be read safely.`);
                } finally {
                    if (jobOpenedSheet && sheet && window.location.href === originalSource && !guard.interrupted) {
                        const closeButtons = Array.from(sheet.querySelectorAll('button[data-v2-sheet-close]'))
                            .filter(button => this.isV2EffectivelyVisible(button, sheet) && !button.disabled);
                        if (closeButtons.length === 1) {
                            closeButtons[0].click();
                            for (let poll = 0; poll < 20; poll++) {
                                await new Promise(resolve => setTimeout(resolve, 50));
                                if (!sameRecapSequence()) {
                                    recapSequenceVerified = false;
                                    warnings.add(guard.interrupted
                                        ? 'Voice-call export stopped after trusted user input; the active transcript sheet was left open.'
                                        : 'Recap identity/order changed while closing a transcript sheet; the batch stopped.');
                                    stopBatch = true;
                                    break;
                                }
                                if (!this.isV2EffectivelyVisible(sheet)) break;
                            }
                            if (stopBatch) break;
                            if (this.isV2EffectivelyVisible(sheet)) {
                                warnings.add('A transcript sheet opened by this export did not close through its owned close control; batch export stopped.');
                                break;
                            }
                        } else {
                            warnings.add('A transcript sheet opened by this export had no single owned close control; batch export stopped without guessing.');
                            break;
                        }
                    } else if (jobOpenedSheet && sheet && guard.interrupted) {
                        warnings.add('A transcript sheet was left open after trusted user input changed ownership.');
                    }
                }
                if (stopBatch) break;
            }
            if (recapSequenceVerified && !sameRecapSequence()) {
                recapSequenceVerified = false;
                warnings.add('The retained recap sequence changed before full transcripts could be joined.');
            }
            if (!guard.interrupted && window.location.href === originalSource && scrollers[0]?.isConnected !== false &&
                Math.abs((Number(scrollers[0].scrollTop) || 0) - initialScrollTop) > 1) {
                scrollers[0].scrollTop = initialScrollTop;
            }
        }

        if (voiceCalls.length === 0) warnings.add('No readable full voice-call transcripts were captured from the current V2 view.');
        return {
            platform: this.platformId,
            contentType: 'voiceCalls',
            metadata: {
                extractedAt: new Date().toISOString(), url: originalSource,
                totalVoiceCalls: voiceCalls.length, companionName: companionName || '', userName: names.user || 'User',
                captureRevision: 'kindroid-v2-open-transcript-v1', scope,
                recapSequenceVerified,
                coverage: { partial: true, complete: false, oldestVerified: false, newestVerified: false,
                    loadedRecapCards: scope === 'loaded-recap-cards' ? Math.min(loadedRecapCardCount, MAX_CALLS) : 0,
                    transcriptsCaptured: voiceCalls.length, boundariesVerified: false },
                warnings: Array.from(warnings)
            },
            voiceCalls
        };
    }

    readV2Text(element) {
        if (!element) return '';
        const clone = element.cloneNode(true);
        clone.querySelectorAll('button, svg, script, style, [hidden], [aria-hidden="true"]')
            .forEach(node => node.remove());
        const output = [];
        const blockTags = new Set([
            'ADDRESS', 'ARTICLE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
            'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
            'HEADER', 'LI', 'MAIN', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TR', 'UL'
        ]);
        const visit = node => {
            if (!node) return;
            if (node.nodeType === 3) {
                output.push(node.textContent || '');
                return;
            }
            const tag = String(node.tagName || '').toUpperCase();
            if (tag === 'BR') {
                output.push('\n');
                return;
            }
            const isBlock = blockTags.has(tag);
            if (isBlock && output.length && !String(output[output.length - 1]).endsWith('\n')) output.push('\n');
            const children = node.childNodes ? Array.from(node.childNodes) : Array.from(node.children || []);
            if (children.length) children.forEach(visit);
            else if (node.nodeType !== 1) output.push(node.textContent || '');
            if (isBlock && output.length && !String(output[output.length - 1]).endsWith('\n')) output.push('\n');
        };
        visit(clone);
        return output.join('')
            .replace(/\u00a0/g, ' ')
            .replace(/[\t ]+\n/g, '\n')
            .trim();
    }

    parseV2Article(row, article, names, warnings, audioFiles, includeAudio) {
        const isUser = this.hasV2Class(article, 'chat-bubble-v2_align-self');
        const isAssistant = this.hasV2Class(article, 'chat-bubble-v2_align-other');
        const role = isUser ? 'user' : isAssistant ? 'assistant' : 'unknown';
        const recapWraps = this.findV2ClassElements(article, 'chat-bubble-v2_recap-wrap');
        const timestampValue = row.getAttribute('data-chat-timestamp') || '';
        const timestampMs = /^\d{13}$/.test(timestampValue) ? Number(timestampValue) : NaN;
        const timestamp = Number.isFinite(timestampMs) && Number.isFinite(new Date(timestampMs).getTime())
            ? new Date(timestampMs).toISOString() : '';
        const senderNode = this.findV2ClassElements(article,
            role === 'user' ? 'chat-bubble-v2_persona-name' : 'chat-bubble-v2_sender-name')[0];
        const senderName = senderNode ? this.readV2Text(senderNode) : '';

        if (role === 'unknown') warnings.add('A Kindroid V2 message row had no recognized self/other alignment class.');
        if (!timestampValue) warnings.add('A Kindroid V2 message row had no timestamp identity marker.');
        else if (!timestamp) warnings.add('A Kindroid V2 message timestamp could not be interpreted.');

        if (recapWraps.length > 0) {
            if (recapWraps.length !== 1) {
                warnings.add('A Kindroid V2 recap row had ambiguous recap containers.');
                return {
                    kind: 'recap', role, content: '', timestamp, timestampValue,
                    senderName, captureStatus: 'unresolved', bodySignature: 'ambiguous-recap'
                };
            }
            const recapWrap = recapWraps[0];
            const panelLists = this.findV2ClassElements(recapWrap, 'chat-bubble-v2_panel-list')
                .filter(panel => this.isV2Visible(panel, recapWrap));
            if (panelLists.length !== 1) {
                warnings.add('A Kindroid V2 recap did not expose one unambiguous visible transcript panel.');
                return {
                    kind: 'recap', role, content: '', timestamp, timestampValue,
                    senderName, captureStatus: 'unresolved', bodySignature: 'unresolved-recap-panel'
                };
            }
            const panelList = panelLists[0];
            const miniBubbles = Array.from(panelList.children || []).filter(node =>
                this.hasV2Class(node, 'chat-bubble-v2_mini-bubble'));
            if (miniBubbles.length === 0) {
                warnings.add('A Kindroid V2 recap panel contained no recognized transcript turns.');
                return {
                    kind: 'recap', role, content: '', timestamp, timestampValue,
                    senderName, captureStatus: 'unresolved', bodySignature: 'empty-recap-panel'
                };
            }
            const recapTurns = [];
            for (const bubble of miniBubbles) {
                const self = this.hasV2Class(bubble, 'chat-bubble-v2_mini-bubble-self');
                const kindroid = this.hasV2Class(bubble, 'chat-bubble-v2_mini-bubble-kin');
                const turnRole = self ? 'user' : kindroid ? 'assistant' : 'unknown';
                const text = this.readV2Text(bubble);
                if (!text) continue;
                if (turnRole === 'unknown') {
                    warnings.add('A Kindroid V2 recap contained a mini-turn with unknown speaker alignment.');
                }
                recapTurns.push({
                    role: turnRole,
                    speaker: turnRole === 'user'
                        ? (names.user || 'User')
                        : turnRole === 'assistant' ? (names.ai || 'Kindroid') : 'Unknown speaker',
                    content: text
                });
            }
            if (recapTurns.length === 0) {
                warnings.add('A Kindroid V2 recap panel contained no readable transcript text.');
                return {
                    kind: 'recap', role, content: '', timestamp, timestampValue,
                    senderName, captureStatus: 'unresolved', bodySignature: 'empty-recap-text'
                };
            }
            const content = `Visible voice call recap preview (${recapTurns.length} turns):\n` +
                recapTurns.map(turn => `${turn.speaker}: ${turn.content}`).join('\n');
            return {
                kind: 'recap', role, content, recapTurns, timestamp, timestampValue,
                senderName, isVoiceCallRecap: true, recapScope: 'visible-preview', bodySignature: content
            };
        }

        const surfaces = Array.from(article.querySelectorAll('[data-chat-message-surface]'));
        const bodyNodes = (surfaces.length ? surfaces : [article]).flatMap(surface =>
            this.findV2ClassElements(surface, 'chat-bubble-v2_bubble-text'));
        const uniqueBodyNodes = Array.from(new Set(bodyNodes));
        const chunks = uniqueBodyNodes.map(node => this.readV2Text(node)).filter(Boolean);
        const content = chunks.join('\n').trim();

        const markerNodes = Array.from(article.querySelectorAll('[data-voice-note]'))
            .filter(node => !['false', '0', 'off', 'none'].includes(
                String(node.getAttribute('data-voice-note') || '').trim().toLowerCase()));
        const voicePlayers = this.findV2ClassElements(article, 'chat-voice-player-v2_row');
        const mediaElements = Array.from(article.querySelectorAll('audio[src], source[src]'));
        const hasVoiceNote = markerNodes.length > 0 || voicePlayers.length > 0 || mediaElements.length > 0;
        if (content && !hasVoiceNote) {
            return { kind: 'message', role, content, timestamp, timestampValue, senderName, bodySignature: content };
        }

        if (!content && !hasVoiceNote) {
            warnings.add('A Kindroid V2 message row had no readable owned bubble-text content.');
            return {
                kind: 'message', role, content: '', timestamp, timestampValue,
                senderName, captureStatus: 'unresolved', bodySignature: 'unresolved-body'
            };
        }

        const mediaRoots = markerNodes.length ? markerNodes : voicePlayers.length ? voicePlayers : [article];
        const sourceUrls = [];
        for (const root of mediaRoots) {
            for (const media of Array.from(root.querySelectorAll('audio[src], source[src]'))) {
                const rawSrc = media.getAttribute('src') || '';
                if (!rawSrc) continue;
                try {
                    const parsed = new URL(rawSrc, window.location.href);
                    const hostAllowed = parsed.hostname === 'kindroid.ai' || parsed.hostname.endsWith('.kindroid.ai');
                    if (parsed.protocol === 'https:' && hostAllowed && !sourceUrls.includes(parsed.href)) {
                        sourceUrls.push(parsed.href);
                    }
                } catch (error) { /* malformed or unsupported media URL stays unavailable */ }
            }
        }
        const audioSrc = sourceUrls[0] || '';
        if (audioSrc && !audioFiles.some(file => file.src === audioSrc)) {
            audioFiles.push({ src: audioSrc, sender: senderName || 'Kindroid', duration: '' });
        }
        if (includeAudio && !audioSrc) {
            warnings.add('Include Audio was enabled, but no fetchable URL was exposed for a Kindroid V2 voice note.');
        }
        const voiceContent = content || (audioSrc
            ? '[Voice note — audio attachment; transcript unavailable]'
            : '[Voice note]');
        return {
            kind: 'voice-note', role, content: voiceContent, timestamp, timestampValue,
            senderName, isVoiceNote: true, hasAudio: Boolean(audioSrc), audioUrl: audioSrc,
            captureStatus: !content && includeAudio && !audioSrc ? 'partial' : undefined,
            bodySignature: voiceContent
        };
    }

    async extractV2Conversation(names = {}, userGuard = null) {
        const warnings = new Set();
        const sourceUrl = window.location.href;
        const mainNodes = Array.from(document.querySelectorAll('[role="main"]'));
        if (mainNodes.length !== 1 || !this.hasV2Class(mainNodes[0], 'chat-shell_main')) {
            return { error: 'No unique Kindroid V2 chat main region was found.' };
        }
        const main = mainNodes[0];
        const scrollers = this.findV2ClassElements(main, 'v2-chat-screen_scroller');
        if (scrollers.length !== 1) {
            return { error: 'No unique Kindroid V2 chat scroller was found.' };
        }
        const scroller = scrollers[0];
        const contentLists = Array.from(scroller.children || []).filter(element =>
            this.hasV2Class(element, 'v2-chat-screen_scroll-content'));
        if (contentLists.length !== 1) {
            return { error: 'No unique Kindroid V2 message list was found inside the chat scroller.' };
        }
        const contentList = contentLists[0];

        const MAX_ROWS = 5000;
        const MAX_STEPS = 180;
        const MAX_TOP_RETRIES = 8;
        const MAX_ELAPSED_MS = 60000;
        const SETTLE_POLL_MS = 120;
        const SETTLE_STABLE_POLLS = 2;
        const startedAt = Date.now();
        const originalScrollTop = Number(scroller.scrollTop) || 0;
        const originalInlineScrollStyles = {
            scrollBehavior: scroller.style?.scrollBehavior || '',
            scrollSnapType: scroller.style?.scrollSnapType || '',
            overflowAnchor: scroller.style?.overflowAnchor || ''
        };

        const messageByKey = new Map();
        const parsedAudioFiles = [];
        const firstSeenOrder = new Map();
        const domIdsByKey = new Map();
        const edges = new Map();
        const identitySources = new Set();
        const fallbackNodeKeys = new WeakMap();
        const ambiguousDomIds = new Set();
        let previousFallbackBases = new Set();
        let nextSeenOrder = 0;
        let snapshots = 0;
        let scrollWrites = 0;
        let noProgressSteps = 0;
        let timeBoundExceeded = false;
        let iterationBoundReached = false;
        let topPositionReached = false;
        let bottomPositionReached = false;
        let viewportRestored = false;
        let anchor = null;
        let anchorOffset = 0;
        let sourceChanged = false;
        let traversalStopped = false;

        const scrollMax = () => Math.max(0, Number(scroller.scrollHeight) - Number(scroller.clientHeight));
        const directRows = () => Array.from(contentList.children || []).filter(element =>
            this.hasV2Class(element, 'v2-chat-screen_item-wrap'));
        const getArticleForRow = row => {
            const articles = Array.from(row.querySelectorAll('article'))
                .filter(article => article.hasAttribute('data-chat-message'));
            return articles.length === 1 ? articles[0] : null;
        };
        const roleOfArticle = article => this.hasV2Class(article, 'chat-bubble-v2_align-self')
            ? 'user' : this.hasV2Class(article, 'chat-bubble-v2_align-other') ? 'assistant' : 'unknown';
        const kindOfArticle = article => {
            if (this.findV2ClassElements(article, 'chat-bubble-v2_recap-wrap').length) return 'recap';
            const enabledMarker = Array.from(article.querySelectorAll('[data-voice-note]')).some(node =>
                !['false', '0', 'off', 'none'].includes(
                    String(node.getAttribute('data-voice-note') || '').trim().toLowerCase()));
            return enabledMarker || this.findV2ClassElements(article, 'chat-voice-player-v2_row').length ||
                article.querySelector('audio[src], source[src]') ? 'voice-note' : 'message';
        };
        const getDomId = (row, article) => {
            const candidates = [row.getAttribute('id'), article.getAttribute('id')]
                .filter(value => typeof value === 'string' && /^v2-msg-[A-Za-z0-9_-]+$/.test(value));
            return candidates[0] || '';
        };

        const readWindow = () => {
            const rows = directRows();
            if (rows.length > MAX_ROWS) {
                warnings.add(`Kindroid V2 row limit reached (${MAX_ROWS}); remaining loaded rows were not scanned.`);
            }
            const events = [];
            const idCounts = new Map();
            const prepared = rows.slice(0, MAX_ROWS).map(row => {
                const article = getArticleForRow(row);
                if (!article) {
                    warnings.add('A Kindroid V2 item row did not have exactly one owned data-chat-message article.');
                    return { row, article: null, event: null, domId: '' };
                }
                const domId = getDomId(row, article);
                if (domId) idCounts.set(domId, (idCounts.get(domId) || 0) + 1);
                const rowWarnings = new Set();
                const event = this.parseV2Article(row, article, names, rowWarnings, parsedAudioFiles, names.includeAudio === true);
                event.captureWarnings = Array.from(rowWarnings);
                return { row, article, event, domId };
            });
            const bucketCounts = new Map();
            const windowKeys = [];
            const currentFallbackBases = new Set();
            idCounts.forEach((count, id) => {
                if (count > 1) ambiguousDomIds.add(id);
            });
            for (const item of prepared) {
                if (!item.event) continue;
                const { event, row, article, domId } = item;
                let identityBase;
                if (domId && idCounts.get(domId) === 1 && !ambiguousDomIds.has(domId)) {
                    identityBase = `dom:${domId}`;
                    identitySources.add('unique-v2-message-dom-id');
                } else {
                    if (domId && ambiguousDomIds.has(domId)) warnings.add('A Kindroid V2 DOM message ID was duplicated in a window; timestamp identity was used instead.');
                    const roleKey = event.role || roleOfArticle(article);
                    const timestampKey = event.timestampValue;
                    const contentKey = timestampKey ? '' : this.hashV2Text(event.bodySignature || event.content || '');
                    identityBase = `bucket:${timestampKey || `text-${contentKey}`}|${roleKey}|${event.kind}`;
                    identitySources.add(timestampKey ? 'timestamp-role-window-bucket' : 'content-role-window-bucket');
                    if (!timestampKey) warnings.add('A Kindroid V2 row lacked a timestamp and used a content bucket for window reconciliation.');
                }
                const rank = bucketCounts.get(identityBase) || 0;
                bucketCounts.set(identityBase, rank + 1);
                let key;
                if (identityBase.startsWith('dom:')) {
                    key = `${identityBase}|occurrence:${rank}`;
                } else {
                    const cachedIdentity = fallbackNodeKeys.get(row);
                    key = cachedIdentity?.identityBase === identityBase ? cachedIdentity.key : '';
                    if (!key) {
                        key = `${identityBase}|window-occurrence:${rank}|node:${nextSeenOrder}`;
                        fallbackNodeKeys.set(row, { identityBase, key });
                        if (cachedIdentity) {
                            warnings.add('A Kindroid V2 row changed its fallback identity across windows; both uncertain occurrences were preserved.');
                        }
                        if (previousFallbackBases.has(identityBase)) {
                            warnings.add('A Kindroid V2 timestamp-role identity reappeared on a different DOM row; both uncertain occurrences were preserved.');
                        }
                        if (rank > 0) {
                            warnings.add('A Kindroid V2 fallback identity occurred more than once in a window; occurrences were preserved with positional identity.');
                        }
                    }
                    currentFallbackBases.add(identityBase);
                }
                const existing = messageByKey.get(key);
                if (domId && identityBase.startsWith('dom:')) domIdsByKey.set(key, domId);
                if (existing && identityBase.startsWith('dom:')) {
                    if (!event.content && existing.content) {
                        // Keep already readable content if a later virtualized
                        // shell is temporarily empty for the same native ID.
                    } else if (existing.content !== event.content) {
                        const isEnrichment = event.content && existing.content &&
                            (event.content.startsWith(existing.content) || existing.content.startsWith(event.content));
                        if (existing.content && event.content && !isEnrichment) {
                            warnings.add('A Kindroid V2 native message ID changed content across windows; the latest owned snapshot replaced its prior event.');
                        }
                        if (!existing.content || event.content.length >= existing.content.length || !isEnrichment) {
                            messageByKey.set(key, event);
                        }
                    } else {
                        // A native ID owns one event; refresh its metadata/source
                        // fields without manufacturing another top-level variant.
                        messageByKey.set(key, event);
                    }
                } else if (existing && existing.content !== event.content) {
                    if (!existing.content && event.content) messageByKey.set(key, event);
                    else if (existing.content && event.content && existing.content !== event.content) {
                        warnings.add('A Kindroid V2 fallback identity changed content; uncertain snapshots were not merged.');
                        key = `${key}|changed:${this.hashV2Text(event.content)}`;
                        fallbackNodeKeys.set(row, { identityBase, key });
                        if (!messageByKey.has(key)) {
                            messageByKey.set(key, event);
                            firstSeenOrder.set(key, nextSeenOrder++);
                        }
                    }
                } else if (existing) {
                    // The same fallback DOM row still represents the same
                    // occurrence; refresh its final metadata and row warnings.
                    messageByKey.set(key, event);
                } else if (!existing) {
                    messageByKey.set(key, event);
                    firstSeenOrder.set(key, nextSeenOrder++);
                }
                windowKeys.push(key);
                events.push({ row, article, key, event,
                    domId: domId && idCounts.get(domId) === 1 && !ambiguousDomIds.has(domId) ? domId : '' });
            }
            previousFallbackBases = currentFallbackBases;
            for (let index = 0; index + 1 < windowKeys.length; index++) {
                const before = windowKeys[index];
                const after = windowKeys[index + 1];
                if (before === after) continue;
                if (!edges.has(before)) edges.set(before, new Set());
                edges.get(before).add(after);
            }
            snapshots++;
            return { rows, events, windowKeys };
        };

        const signatureOf = snapshot => snapshot.windowKeys.map(key => {
            const event = messageByKey.get(key);
            return `${key}:${this.hashV2Text(event?.content || '')}`;
        }).join('\u001f');
        const loadSlot = () => this.findV2ClassElements(contentList, 'v2-chat-screen_list-header')
            .flatMap(header => this.findV2ClassElements(header, 'v2-chat-screen_load-more-slot'))[0] || null;
        const isLoadingMore = () => loadSlot()?.getAttribute('aria-hidden') === 'false';
        const sourceIsCurrent = () => {
            if (userGuard?.interrupted) {
                traversalStopped = true;
                warnings.add('Kindroid V2 history traversal stopped after trusted user input.');
                return false;
            }
            const connected = node => node?.isConnected !== false;
            const valid = window.location.href === sourceUrl && connected(main) && connected(scroller) &&
                connected(contentList) && main.contains?.(scroller) !== false && scroller.contains?.(contentList) !== false;
            if (!valid) {
                sourceChanged = true;
                traversalStopped = true;
                warnings.add(window.location.href !== sourceUrl
                    ? 'Kindroid V2 source conversation changed during capture.'
                    : 'Kindroid V2 chat scroller or message list was replaced during capture.');
            }
            return valid;
        };
        const settleWindow = async () => {
            let snapshot = readWindow();
            let previous = `${signatureOf(snapshot)}|${Math.round(Number(scroller.scrollTop) || 0)}|${Math.round(scrollMax())}|${isLoadingMore()}`;
            let stable = 0;
            for (let poll = 0; Date.now() - startedAt < MAX_ELAPSED_MS; poll++) {
                if (!sourceIsCurrent()) break;
                await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
                if (!sourceIsCurrent()) break;
                snapshot = readWindow();
                const next = `${signatureOf(snapshot)}|${Math.round(Number(scroller.scrollTop) || 0)}|${Math.round(scrollMax())}|${isLoadingMore()}`;
                if (next === previous && !isLoadingMore()) stable++;
                else stable = 0;
                if (stable >= SETTLE_STABLE_POLLS) break;
                previous = next;
                // Continue bounded polling while the site is actively loading.
                // Ordinary unsettled geometry remains capped to a short window.
                if (!isLoadingMore() && poll >= 13) break;
            }
            return snapshot;
        };
        const writeScrollTop = async top => {
            if (!sourceIsCurrent()) return false;
            const target = Math.max(0, Math.min(scrollMax(), Math.round(top)));
            if (Math.abs((Number(scroller.scrollTop) || 0) - target) <= 1) return false;
            scroller.scrollTop = target;
            scrollWrites++;
            await settleWindow();
            return true;
        };

        const initialWindow = readWindow();
        const mainRect = scroller.getBoundingClientRect();
        const originalVisible = initialWindow.events.find(({ row }) => {
            const rect = row.getBoundingClientRect();
            return rect.bottom > mainRect.top && rect.top < mainRect.bottom;
        }) || initialWindow.events[0];
        if (originalVisible) {
            const timestamp = originalVisible.row.getAttribute('data-chat-timestamp') || '';
            const articleId = originalVisible.domId || '';
            const role = roleOfArticle(originalVisible.article);
            const position = initialWindow.events.indexOf(originalVisible);
            const occurrenceRank = initialWindow.events.slice(0, Math.max(0, position)).filter(item =>
                item.row.getAttribute('data-chat-timestamp') === timestamp &&
                roleOfArticle(item.article) === role && item.event.kind === originalVisible.event.kind).length;
            anchor = { timestamp, articleId, role, kind: originalVisible.event.kind, occurrenceRank };
            anchorOffset = originalVisible.row.getBoundingClientRect().top - mainRect.top;
        }

        try {
            const elapsed = () => Date.now() - startedAt;
            let stableTopAttempts = 0;
            let previousTopRowCount = messageByKey.size;
            let previousTopHeight = Number(scroller.scrollHeight) || 0;
            let topRetries = 0;
            while (topRetries < MAX_TOP_RETRIES && elapsed() < MAX_ELAPSED_MS && !traversalStopped) {
                if (!sourceIsCurrent()) break;
                if ((Number(scroller.scrollTop) || 0) > 1) {
                    await writeScrollTop(0);
                } else if (scrollMax() > 2) {
                    // A tiny native scroll change lets the site's existing
                    // scroll handler run when the user opened the chat at top.
                    await writeScrollTop(2);
                    await writeScrollTop(0);
                } else {
                    await settleWindow();
                }
                topPositionReached = (Number(scroller.scrollTop) || 0) <= 1;
                const grew = messageByKey.size > previousTopRowCount ||
                    (Number(scroller.scrollHeight) || 0) > previousTopHeight + 1;
                if (grew || isLoadingMore()) stableTopAttempts = 0;
                else { stableTopAttempts++; topRetries++; }
                previousTopRowCount = messageByKey.size;
                previousTopHeight = Number(scroller.scrollHeight) || 0;
                if (stableTopAttempts >= 3) break;
            }

            let steps = 0;
            let stuckSteps = 0;
            while (steps < MAX_STEPS && elapsed() < MAX_ELAPSED_MS && !traversalStopped) {
                if (!sourceIsCurrent()) break;
                const beforeTop = Number(scroller.scrollTop) || 0;
                const beforeCount = messageByKey.size;
                const beforeHeight = Number(scroller.scrollHeight) || 0;
                const maxTop = scrollMax();
                if (beforeTop >= maxTop - 1 && !isLoadingMore()) {
                    bottomPositionReached = true;
                    await settleWindow();
                    break;
                }
                const step = Math.max(120, Math.floor((Number(scroller.clientHeight) || 600) * 0.75));
                await writeScrollTop(Math.min(maxTop, beforeTop + step));
                steps++;
                const afterTop = Number(scroller.scrollTop) || 0;
                const progressed = afterTop > beforeTop + 1 || messageByKey.size > beforeCount ||
                    (Number(scroller.scrollHeight) || 0) > beforeHeight + 1;
                if (progressed) stuckSteps = 0;
                else stuckSteps++;
                if (stuckSteps >= 4) {
                    noProgressSteps += stuckSteps;
                    break;
                }
            }
            if (steps >= MAX_STEPS) iterationBoundReached = true;
            if (elapsed() >= MAX_ELAPSED_MS) timeBoundExceeded = true;
            const finalWindow = sourceIsCurrent()
                ? await settleWindow()
                : { rows: [], events: [], windowKeys: [] };
            if (finalWindow.rows.length > MAX_ROWS) iterationBoundReached = true;
        } finally {
            const canRestore = !sourceChanged && !userGuard?.interrupted && sourceIsCurrent();
            const restoreMax = canRestore ? scrollMax() : 0;
            if (canRestore && anchor) {
                let restored = false;
                for (let attempt = 0; attempt < 4; attempt++) {
                    const rows = directRows();
                    if (!sourceIsCurrent()) break;
                    const rowItems = rows.map(row => {
                        const article = getArticleForRow(row);
                        if (!article) return { row, article: null, id: '' };
                        return { row, article, id: getDomId(row, article) };
                    });
                    const idCounts = new Map();
                    rowItems.forEach(item => {
                        if (item.id) idCounts.set(item.id, (idCounts.get(item.id) || 0) + 1);
                    });
                    let targetRow = null;
                    if (anchor.articleId && idCounts.get(anchor.articleId) === 1) {
                        targetRow = rowItems.find(item => item.id === anchor.articleId)?.row || null;
                    } else {
                        const matches = rowItems.filter(item => item.article &&
                            item.row.getAttribute('data-chat-timestamp') === anchor.timestamp &&
                            roleOfArticle(item.article) === anchor.role &&
                            kindOfArticle(item.article) === anchor.kind);
                        targetRow = matches[anchor.occurrenceRank]?.row || null;
                    }
                    if (!targetRow) break;
                    const currentOffset = targetRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
                    const delta = currentOffset - anchorOffset;
                    if (Math.abs(delta) <= 1) { restored = true; break; }
                    if (!sourceIsCurrent()) break;
                    scroller.scrollTop = Math.max(0, Math.min(restoreMax, (Number(scroller.scrollTop) || 0) + delta));
                    scrollWrites++;
                    await new Promise(resolve => setTimeout(resolve, SETTLE_POLL_MS));
                }
                viewportRestored = restored;
            } else if (canRestore) {
                scroller.scrollTop = Math.max(0, Math.min(restoreMax, originalScrollTop));
                viewportRestored = Math.abs((Number(scroller.scrollTop) || 0) - originalScrollTop) <= 1;
            }
            if (!viewportRestored) warnings.add('The original Kindroid V2 viewport anchor could not be restored exactly.');
            if (scroller.style?.scrollBehavior !== originalInlineScrollStyles.scrollBehavior ||
                scroller.style?.scrollSnapType !== originalInlineScrollStyles.scrollSnapType ||
                scroller.style?.overflowAnchor !== originalInlineScrollStyles.overflowAnchor) {
                warnings.add('Kindroid V2 inline scroll styles differed after capture.');
            }
        }

        if (sourceChanged) warnings.add('Kindroid V2 capture stopped because its source view changed.');
        const orderedKeys = this.orderV2Events(messageByKey, edges, firstSeenOrder, warnings);
        const messageByKeyForExport = new Map();
        const messages = orderedKeys.map(key => {
            const stored = messageByKey.get(key);
            if (!stored) return null;
            const { timestampValue, bodySignature, kind, captureWarnings, ...message } = stored;
            messageByKeyForExport.set(key, message);
            return message;
        }).filter(Boolean);
        const messageKeys = orderedKeys.filter(key => messageByKey.has(key));
        const kindroidV2RecapBindings = [];
        if (names.includeVoiceCalls === true) {
            const fallbackRanks = new Map();
            for (const key of messageKeys) {
                const event = messageByKey.get(key);
                if (!event?.isVoiceCallRecap) continue;
                const recapIndex = kindroidV2RecapBindings.length + 1;
                const nativeId = domIdsByKey.get(key);
                const timestamp = event.timestampValue || '';
                const role = event.role || 'unknown';
                const base = `${timestamp || 'no-timestamp'}|${role}|recap`;
                const rank = fallbackRanks.get(base) || 0;
                fallbackRanks.set(base, rank + 1);
                const identity = nativeId && !ambiguousDomIds.has(nativeId)
                    ? `dom:${nativeId}` : `fallback:${base}|occurrence:${rank}`;
                kindroidV2RecapBindings.push({ recapIndex, identity });
            }
        }
        const privateAudioBindings = [];
        const privateAudioFailureByKey = new Map();
        if (names.includeAudio === true && typeof chrome?.runtime?.sendMessage === 'function' && !sourceChanged && !userGuard?.interrupted) {
            const retainedIds = new Map();
            for (const key of messageKeys) {
                const stored = messageByKey.get(key);
                const id = domIdsByKey.get(key);
                if (!stored?.isVoiceNote || stored.audioUrl || !id || ambiguousDomIds.has(id)) continue;
                if (!retainedIds.has(id)) retainedIds.set(id, []);
                retainedIds.get(id).push(key);
            }
            const requested = Array.from(retainedIds.entries())
                .filter(([, keys]) => keys.length === 1)
                .map(([id]) => id);
            if (requested.length && requested.length <= 256 && sourceIsCurrent()) {
                let bridgeTimer;
                try {
                    const bridge = await Promise.race([
                        chrome.runtime.sendMessage({
                            command: 'KINDROID_V2_AUDIO_SOURCES', frozenHref: sourceUrl, ids: requested
                        }),
                        new Promise((_, reject) => { bridgeTimer = setTimeout(() => reject(new Error('audio source bridge timed out')), 10000); })
                    ]);
                    if (!sourceIsCurrent()) {
                        warnings.add('Kindroid V2 audio-source collection stopped because its source changed.');
                    } else if (bridge?.success === true && bridge.sourceDocumentId && Array.isArray(bridge.records)) {
                        const resultMap = new Map(bridge.records.map(record => [record.id, record]));
                        if (resultMap.size === requested.length && requested.every(id => resultMap.has(id))) {
                            for (const id of requested) {
                                const record = resultMap.get(id);
                                const key = retainedIds.get(id)[0];
                                const event = messageByKey.get(key);
                                if (record.status !== 'ready' || typeof record.url !== 'string') {
                                    privateAudioFailureByKey.set(key, record.status === 'source-unsupported'
                                        ? 'source-unsupported' : 'source-unverified');
                                    continue;
                                }
                                const exported = messageByKeyForExport.get(key);
                                event.audioUrl = record.url;
                                event.hasAudio = true;
                                exported.audioUrl = record.url;
                                exported.hasAudio = true;
                                if (event.content === '[Voice note]') {
                                    event.content = '[Voice note — audio attachment; transcript unavailable]';
                                    event.bodySignature = event.content;
                                    exported.content = event.content;
                                }
                                if (event.captureStatus === 'partial') delete event.captureStatus;
                                if (exported.captureStatus === 'partial') delete exported.captureStatus;
                                event.captureWarnings = (event.captureWarnings || []).filter(warning =>
                                    warning !== 'Include Audio was enabled, but no fetchable URL was exposed for a Kindroid V2 voice note.');
                                privateAudioBindings.push({ id, url: record.url, sourceDocumentId: bridge.sourceDocumentId });
                            }
                        } else {
                            warnings.add('Kindroid V2 audio-source response did not match the requested voice-note rows.');
                            for (const id of requested) privateAudioFailureByKey.set(retainedIds.get(id)[0], 'source-unverified');
                        }
                    } else {
                        const status = bridge?.success === false && bridge.status === 'source-mismatch'
                            ? 'source-changed' : 'source-unverified';
                        for (const id of requested) privateAudioFailureByKey.set(retainedIds.get(id)[0], status);
                    }
                } catch {
                    warnings.add('Kindroid V2 audio-source collection could not be verified.');
                    for (const id of requested) privateAudioFailureByKey.set(retainedIds.get(id)[0], 'source-unverified');
                } finally {
                    if (bridgeTimer !== undefined) clearTimeout(bridgeTimer);
                }
            } else {
                for (const [, keys] of retainedIds) {
                    if (keys.length === 1) privateAudioFailureByKey.set(keys[0], 'source-unverified');
                }
            }
        }
        const audioFiles = [];
        const idKeys = new Map();
        for (const key of messageKeys) {
            const id = domIdsByKey.get(key);
            if (id && !ambiguousDomIds.has(id)) {
                if (!idKeys.has(id)) idKeys.set(id, []);
                idKeys.get(id).push(key);
            }
        }
        const privateById = new Map(privateAudioBindings.map(binding => [binding.id, binding]));
        for (const key of messageKeys) {
            const message = messageByKey.get(key);
            if (!message?.isVoiceNote || typeof message.audioUrl !== 'string' || !message.audioUrl) continue;
            const ordinal = audioFiles.length;
            audioFiles.push({ src: message.audioUrl, sender: message.senderName || 'Kindroid', duration: '' });
            const id = domIdsByKey.get(key);
            const binding = id && idKeys.get(id)?.length === 1 ? privateById.get(id) : null;
            if (binding) privateAudioBindings[privateAudioBindings.indexOf(binding)] = { ...binding, ordinal };
        }
        const privateAudioFailures = [];
        let voiceNoteOrdinal = 0;
        if (names.includeAudio === true) {
            for (const key of messageKeys) {
                const event = messageByKey.get(key);
                if (!event?.isVoiceNote) continue;
                if (!event.audioUrl) {
                    const status = privateAudioFailureByKey.get(key) || 'source-unavailable';
                    privateAudioFailures.push({ voiceOrdinal: voiceNoteOrdinal, status });
                    const rowWarning = status === 'source-unsupported'
                        ? 'A Kindroid V2 voice-note source path was unsupported.'
                        : status === 'source-changed'
                            ? 'A Kindroid V2 voice-note source changed during capture.'
                            : 'A Kindroid V2 voice-note source could not be verified.';
                    event.captureWarnings = Array.from(new Set([...(event.captureWarnings || []), rowWarning]));
                    const exported = messageByKeyForExport.get(key);
                    if (exported && event.captureStatus !== undefined) exported.captureStatus = event.captureStatus;
                }
                voiceNoteOrdinal++;
            }
        }
        for (const key of messageKeys) {
            for (const warning of messageByKey.get(key)?.captureWarnings || []) warnings.add(warning);
        }
        const unresolvedCount = messages.filter(message => message.captureStatus === 'unresolved').length;
        warnings.add('Kindroid V2 oldest history boundary could not be verified from the chat DOM.');
        warnings.add('Kindroid V2 newest history boundary could not be verified from the chat DOM.');
        if (!topPositionReached) warnings.add('Kindroid V2 capture did not reach the top scroll position.');
        if (!bottomPositionReached) warnings.add('Kindroid V2 capture did not reach the bottom scroll position.');
        if (timeBoundExceeded) warnings.add('Kindroid V2 capture reached its time bound.');
        if (iterationBoundReached) warnings.add('Kindroid V2 capture reached its iteration or row bound.');
        if (noProgressSteps > 0) warnings.add('Kindroid V2 traversal stopped after repeated steps without verified directional progress.');
        const warningList = Array.from(warnings);
        const companionName = !isGenericKindroidName(names.ai) ? names.ai.trim()
            : messages.find(message => message.role === 'assistant' && !isGenericKindroidName(message.senderName))?.senderName || '';

        return {
            platform: this.platformId,
            kindroidV2RecapBindings: kindroidV2RecapBindings.length ? kindroidV2RecapBindings : undefined,
            kindroidV2AudioBindings: privateAudioBindings.length ? privateAudioBindings : undefined,
            kindroidV2AudioFailures: privateAudioFailures.length ? privateAudioFailures : undefined,
            metadata: {
                extractedAt: new Date().toISOString(),
                url: sourceUrl,
                messageCount: messages.length,
                companionName: companionName || '',
                userName: names.user || 'User',
                audioCount: audioFiles.length,
                audioFiles,
                captureRevision: 'kindroid-v2-dom-reader-v1',
                warnings: warningList,
                coverage: {
                    partial: true,
                    complete: false,
                    oldestVerified: false,
                    newestVerified: false,
                    topPositionReached,
                    bottomPositionReached,
                    viewportRestored,
                    rowsObserved: messageByKey.size,
                    unresolvedRows: unresolvedCount,
                    transcriptUnavailableRows: messages.filter(message => message.isVoiceNote === true).length,
                    identitySource: Array.from(identitySources).sort().join(',') || 'unresolved',
                    snapshots,
                    scrollWrites,
                    noProgressSteps,
                    elapsedMs: Date.now() - startedAt,
                    timeBoundExceeded,
                    iterationBoundReached
                }
            },
            messages
        };
    }

    hashV2Text(value) {
        const text = String(value || '');
        let hash = 2166136261;
        for (let index = 0; index < text.length; index++) {
            hash ^= text.charCodeAt(index);
            hash = Math.imul(hash, 16777619);
        }
        return (hash >>> 0).toString(16) + ':' + text.length;
    }

    orderV2Events(messageByKey, edges, firstSeenOrder, warnings) {
        const keys = Array.from(messageByKey.keys());
        const indegree = new Map(keys.map(key => [key, 0]));
        for (const [before, afterKeys] of edges) {
            if (!indegree.has(before)) continue;
            for (const after of afterKeys) {
                if (indegree.has(after)) indegree.set(after, indegree.get(after) + 1);
            }
        }
        const ready = keys.filter(key => indegree.get(key) === 0)
            .sort((left, right) => firstSeenOrder.get(left) - firstSeenOrder.get(right));
        const ordered = [];
        while (ready.length) {
            if (ready.length > 1) warnings.add('Kindroid V2 row order was ambiguous across disconnected or overlapping DOM windows.');
            const key = ready.shift();
            ordered.push(key);
            for (const after of edges.get(key) || []) {
                if (!indegree.has(after)) continue;
                indegree.set(after, indegree.get(after) - 1);
                if (indegree.get(after) === 0) {
                    ready.push(after);
                    ready.sort((left, right) => firstSeenOrder.get(left) - firstSeenOrder.get(right));
                }
            }
        }
        if (ordered.length < keys.length) {
            warnings.add('Kindroid V2 DOM order changed across windows; conflicting order constraints were preserved with first-observed tie order.');
            const included = new Set(ordered);
            keys.filter(key => !included.has(key))
                .sort((left, right) => firstSeenOrder.get(left) - firstSeenOrder.get(right))
                .forEach(key => ordered.push(key));
        }
        if (keys.length > 1 && ordered.length === keys.length) {
            const adjacency = new Map(keys.map(key => [key, new Set()]));
            for (const [before, afterKeys] of edges) {
                if (!adjacency.has(before)) continue;
                for (const after of afterKeys) {
                    if (!adjacency.has(after)) continue;
                    adjacency.get(before).add(after);
                    adjacency.get(after).add(before);
                }
            }
            const visited = new Set();
            let components = 0;
            for (const key of keys) {
                if (visited.has(key)) continue;
                components++;
                const pending = [key];
                visited.add(key);
                while (pending.length) {
                    for (const neighbor of adjacency.get(pending.pop()) || []) {
                        if (visited.has(neighbor)) continue;
                        visited.add(neighbor);
                        pending.push(neighbor);
                    }
                }
            }
            if (components > 1) warnings.add('Kindroid V2 row order was split across DOM components without a shared overlap.');
        }
        return ordered;
    }

    /**
     * Parse a message element and add it to the collected map if not seen.
     * Uses content fingerprint for deduplication across DOM churn.
     */
    parseAndCollect(msgEl, userName, companionName, collected, audioFiles) {
        const text = (msgEl.textContent || '').trim().slice(0, 100);
        const audioEl = msgEl.querySelector('audio');
        const audioKey = audioEl?.src || '';
        const fingerprint = `${text}·${audioKey}`;

        if (collected.has(fingerprint)) return;

        const result = this.parseMessage(msgEl, userName, companionName);
        if (result) {
            collected.set(fingerprint, result.message);
            if (result.audio) audioFiles.push(result.audio);
        }
    }

    /**
     * Find the scrollable root element for wheel event dispatch.
     * The chatScrollParent itself is usually the scroll container,
     * but sometimes the actual overflow parent is nested.
     */
    findScrollRoot(container) {
        // Walk up from the message list looking for the scrollable ancestor
        let el = container;
        while (el) {
            const style = window.getComputedStyle(el);
            const overflow = style.overflowY || style.overflow;
            if (overflow === 'auto' || overflow === 'scroll') {
                return el;
            }
            el = el.parentElement;
            // Don't go past the body
            if (!el || el.tagName === 'BODY') break;
        }
        // Fallback to the container
        return container;
    }

    /**
     * Get username from "Chatting as [name]" footer element
     */
    getUserName(container) {
        // Look for the input area footer
        for (const child of container.children) {
            const text = (child.textContent || '').trim();
            const match = text.match(/Chatting as (\w+)/);
            if (match) return match[1];
        }
        // Fallback: scan broader
        const allText = container.textContent || '';
        const match = allText.match(/Chatting as (\w+)/);
        return match ? match[1] : 'User';
    }

    /**
     * Get companion name from first AI message
     */
    getCompanionName(msgList, userName) {
        for (const msg of msgList.children) {
            const text = (msg.textContent || '').trim();
            if (!text || text.startsWith(userName)) continue;

            // First non-user message starts with companion name
            // Could be "Robin" or "RobinV3" — strip model version
            const nameMatch = text.match(/^([A-Za-z][A-Za-z ]{0,30}?)(?:V\d+)?(?=[A-Z])/);
            if (nameMatch) return nameMatch[1].trim();

            // Simpler fallback: take text up to first lowercase-followed-by-uppercase boundary
            const simpleMatch = text.match(/^([A-Z][a-z]+)/);
            if (simpleMatch) return simpleMatch[1];
        }

        // Check page title
        const title = document.title || '';
        if (title && !title.toLowerCase().includes('kindroid')) return title.trim();

        return '';
    }

    /**
     * Parse a single message element (synchronous — called from MutationObserver).
     * Voice calls get a stub message; full extraction is via EXTRACT_VOICE_CALLS.
     */
    parseMessage(msgEl, userName, companionName) {
        // Clone and strip UI chrome (buttons, menus, SVGs, action areas)
        const clone = msgEl.cloneNode(true);
        clone.querySelectorAll('button, svg, [class*="menu"], [role="menu"], [role="menuitem"]').forEach(n => n.remove());

        // Also strip the action button area (•••, play, regenerate, edit)
        clone.querySelectorAll('[class*="1jby15f"], [class*="100dd8p"]').forEach(n => n.remove());

        const text = (clone.textContent || '').trim();
        if (!text) return null;

        // Detect voice call transcripts — inline stub only.
        // Full extraction (with "Show more" modal clicks) is via EXTRACT_VOICE_CALLS,
        // which is a separate command to avoid disrupting the scroll loop.
        if (text.match(/Voice Call\s*\d+\s*minutes?/i)) {
            const durationMatch = text.match(/Voice Call\s*(\d+)\s*(minutes?)/i);
            const duration = durationMatch ? `${durationMatch[1]} ${durationMatch[2]}` : '';
            const dateMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4},?\s*\d{1,2}:\d{2}(?::\d{2})?\s*[APM]*)/i);
            const callDate = dateMatch ? dateMatch[1].trim() : '';

            return {
                message: {
                    role: 'system',
                    content: `[Voice Call — ${duration}${callDate ? ' — ' + callDate : ''}]`,
                    senderName: 'Voice Call',
                    isVoiceCall: true,
                    callDuration: duration,
                    callDate
                },
                audio: null
            };
        }

        // Detect author: text starts with userName or companionName
        let role, senderName, content;
        const companionPattern = companionName
            ? new RegExp(`^${this.escapeRegex(companionName)}(?:V\\d+)?`)
            : null;

        if (text.startsWith(userName)) {
            role = 'user';
            senderName = userName;
            content = text.substring(userName.length).trim();
        } else if (companionPattern && companionPattern.test(text)) {
            role = 'assistant';
            senderName = companionName;
            content = text.replace(companionPattern, '').trim();
        } else {
            // Unknown sender — treat as assistant, use full text
            role = 'assistant';
            senderName = companionName || 'AI';
            content = text;
        }

        // Check for audio element
        const audioEl = msgEl.querySelector('audio');
        let audio = null;
        if (audioEl && audioEl.src) {
            const durationMatch = content.match(/^(\d+['′]\s*\d*["″]?)/);
            audio = {
                src: audioEl.src,
                sender: senderName,
                duration: durationMatch ? durationMatch[1] : ''
            };
            // If content is ONLY duration text, replace with descriptive marker
            const stripped = content.replace(/^(\d+['′]\s*\d*["″]?)/, '').trim();
            if (!stripped || stripped === '•••') {
                content = `[Audio message${audio.duration ? ' — ' + audio.duration : ''}]`;
            }
        }

        // Check for image
        const imgEl = msgEl.querySelector('img[src*="storage.kindroid.ai"]:not([alt="kindroid avatar"])');

        if (!content && !audio && !imgEl) return null;

        return {
            message: {
                role,
                content: content || (imgEl ? '[Image]' : ''),
                senderName,
                hasAudio: !!audio,
                audioUrl: audio ? audio.src : '',
                hasImage: !!imgEl,
                imageUrl: imgEl ? imgEl.src : ''
            },
            audio
        };
    }

    /**
     * Parse voice call transcript blocks.
     * @param {boolean} quickMode - If true, skip modal clicks (used during scroll extraction).
     *                              Captures duration and inline text only, no interactive clicks.
     */
    async parseVoiceCall(msgEl, text, userName, companionName, quickMode = false) {
        // Extract duration
        const durationMatch = text.match(/Voice Call\s*(\d+)\s*(minutes?)/i);
        const duration = durationMatch ? `${durationMatch[1]} ${durationMatch[2]}` : '';

        // Extract date/time from inline text if present
        const dateMatch = text.match(/(\d{1,2}\/\d{1,2}\/\d{4},?\s*\d{1,2}:\d{2}(?::\d{2})?\s*[APM]*)/i);
        const callDate = dateMatch ? dateMatch[1].trim() : '';

        let turns = [];

        if (!quickMode) {
            // Full mode: click "Show more" to get transcript modal
            const buttons = msgEl.querySelectorAll('button');
            let showMoreBtn = null;
            for (const btn of buttons) {
                if ((btn.textContent || '').trim().toLowerCase().includes('show more')) {
                    showMoreBtn = btn;
                    break;
                }
            }

            if (showMoreBtn) {
                showMoreBtn.click();

                let modal = null;
                for (let attempt = 0; attempt < 30; attempt++) {
                    await new Promise(r => setTimeout(r, 100));
                    const modals = document.querySelectorAll('section[class*="modal"], [role="dialog"], [class*="chakra-modal"]');
                    for (const m of modals) {
                        if ((m.textContent || '').includes('Voice Call Transcript')) {
                            modal = m;
                            break;
                        }
                    }
                    if (modal) break;
                }

                if (modal) {
                    for (let attempt = 0; attempt < 50; attempt++) {
                        await new Promise(r => setTimeout(r, 200));
                        if (!(modal.textContent || '').includes('Loading transcript')) break;
                    }

                    const modalBody = modal.querySelector('[class*="modal-body"], [class*="chakra-modal__body"]') || modal;
                    turns = this.extractModalTurns(modalBody, userName, companionName);

                    const closeBtn = modal.querySelector('button[aria-label="Close"], [class*="close"], [class*="modal__close"]');
                    if (closeBtn) closeBtn.click();
                    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
                    await new Promise(r => setTimeout(r, 300));
                }
            }
        }

        // Fallback: extract from inline DOM text (always available)
        if (turns.length === 0) {
            const clone = msgEl.cloneNode(true);
            clone.querySelectorAll('button, svg, [role="menu"], [role="menuitem"]').forEach(n => n.remove());
            clone.querySelectorAll('[class*="1jby15f"], [class*="100dd8p"]').forEach(n => {
                const t = (n.textContent || '').trim();
                if (t.length < 30) n.remove();
            });
            let fallbackText = (clone.textContent || '').trim();

            // Strip header
            fallbackText = fallbackText.replace(/^.*?Voice Call(?:\s*Transcript)?\s*\d+\s*minutes?(?:\s*•\s*[\d/,: APM]+)?/i, '').trim();
            fallbackText = fallbackText.replace(/Show (?:more|less)\s*$/i, '').trim();

            if (fallbackText) {
                turns = this.parseFlatTranscript(fallbackText, userName, companionName);
            }
        }

        // Build content
        let content = '';
        if (turns.length > 0) {
            content = turns.map(t => `${t.speaker}: ${t.text}`).join('\n');
        }

        const headerLine = `[Voice Call — ${duration}${callDate ? ' — ' + callDate : ''}]`;

        return {
            message: {
                role: 'system',
                content: content ? `${headerLine}\n${content}` : headerLine,
                senderName: 'Voice Call',
                isVoiceCall: true,
                callDuration: duration,
                callDate,
                voiceCallTurns: turns.map(t => ({
                    speaker: t.speaker,
                    role: t.speaker === userName ? 'user' : 'assistant',
                    content: t.text
                }))
            },
            audio: null
        };
    }

    /**
     * Extract structured turns from the voice call transcript modal.
     * The modal shows speaker names as separate colored elements above their message text.
     */
    extractModalTurns(modalBody, userName, companionName) {
        const turns = [];
        
        // Strategy 1: Look for elements that contain just a speaker name
        // In the modal, speaker names appear as short colored text elements
        const allElements = modalBody.querySelectorAll('*');
        const nameElements = [];
        
        for (const el of allElements) {
            // Only check leaf-ish elements (no or few children)
            if (el.children.length > 2) continue;
            const ownText = this.getOwnText(el).trim();
            if (!ownText) continue;
            
            // Check if this element's text is JUST a speaker name
            if (userName && ownText === userName) {
                nameElements.push({ el, name: userName, index: nameElements.length });
            } else if (companionName && (ownText === companionName || ownText.replace(/V\d+$/, '') === companionName)) {
                nameElements.push({ el, name: companionName, index: nameElements.length });
            }
        }

        if (nameElements.length > 0) {
            // For each speaker name element, get the next sibling or parent's next content
            for (let i = 0; i < nameElements.length; i++) {
                const { el, name } = nameElements[i];
                let messageText = '';

                // Try: next sibling element's text
                const nextSibling = el.nextElementSibling;
                if (nextSibling) {
                    messageText = (nextSibling.textContent || '').trim();
                }

                // Try: parent's text minus the name
                if (!messageText) {
                    const parent = el.parentElement;
                    if (parent) {
                        const parentText = (parent.textContent || '').trim();
                        messageText = parentText.replace(name, '').trim();
                    }
                }

                // Try: collect text from parent container until next speaker name
                if (!messageText && el.parentElement) {
                    const container = el.parentElement.parentElement || el.parentElement;
                    const containerText = (container.textContent || '').trim();
                    // Get text between this speaker and next speaker
                    if (i < nameElements.length - 1) {
                        const nextName = nameElements[i + 1].name;
                        const startIdx = containerText.indexOf(name) + name.length;
                        const endIdx = containerText.indexOf(nextName, startIdx);
                        if (endIdx > startIdx) {
                            messageText = containerText.substring(startIdx, endIdx).trim();
                        }
                    } else {
                        const startIdx = containerText.indexOf(name) + name.length;
                        messageText = containerText.substring(startIdx).trim();
                    }
                }

                if (messageText) {
                    turns.push({ speaker: name, text: messageText });
                }
            }
        }

        // Strategy 2: If DOM structure approach failed, fall back to textContent parsing
        if (turns.length === 0) {
            const fullText = (modalBody.textContent || '').trim();
            // Strip header
            const cleaned = fullText.replace(/^.*?Voice Call(?:\s*Transcript)?\s*\d+\s*minutes?(?:\s*•\s*[\d/,: APM]+)?/i, '').trim();
            if (cleaned && cleaned !== 'Loading transcript...') {
                return this.parseFlatTranscript(cleaned, userName, companionName);
            }
        }

        return turns;
    }

    /**
     * Parse flat concatenated transcript text into speaker turns.
     * Handles "NameText" (no separator) by detecting known name boundaries.
     */
    parseFlatTranscript(text, userName, companionName) {
        const turns = [];
        if (!userName && !companionName) return turns;

        // Build a pattern that splits on speaker name boundaries
        const names = [userName, companionName].filter(Boolean);
        const namePattern = new RegExp(
            `(${names.map(n => this.escapeRegex(n)).join('|')})(?:V\\d+)?`,
            'g'
        );

        // Find all speaker name positions
        const splits = [];
        let match;
        while ((match = namePattern.exec(text)) !== null) {
            splits.push({ name: match[1], index: match.index, end: match.index + match[0].length });
        }

        for (let i = 0; i < splits.length; i++) {
            const { name, end } = splits[i];
            const nextStart = i < splits.length - 1 ? splits[i + 1].index : text.length;
            let content = text.substring(end, nextStart).trim();
            // Strip leading colon if present
            content = content.replace(/^:\s*/, '');
            if (content) {
                turns.push({ speaker: name, text: content });
            }
        }

        return turns;
    }

    /**
     * Get direct text content of an element (not children's text)
     */
    getOwnText(el) {
        let text = '';
        for (const node of el.childNodes) {
            if (node.nodeType === 3) text += node.textContent;
        }
        return text;
    }

    /**
     * Escape string for use in RegExp
     */
    escapeRegex(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
}

// === Selfies Extraction ===

/**
 * Extract all selfies from the /selfies/ gallery page.
 * Clicks "Load More" repeatedly until all images are loaded,
 * then collects URLs + alt text (generation prompts).
 */
async function extractSelfies() {
    if (/^\/v2\/chat\//i.test(window.location?.pathname || '')) {
        return scraper.extractV2GalleryPhotos();
    }
    // Verify we're on the selfies page
    if (!window.location.pathname.includes('selfie')) {
        return { error: 'Not on the selfies page. Navigate to kindroid.ai/selfies/ first.' };
    }

    // Click "Load More" until exhausted
    let loadMoreClicks = 0;
    const maxClicks = 50; // Safety limit
    while (loadMoreClicks < maxClicks) {
        const buttons = Array.from(document.querySelectorAll('button'));
        const loadMoreBtn = buttons.find(b => /load more|show more|see more/i.test(b.textContent));
        if (!loadMoreBtn) break;

        loadMoreBtn.click();
        loadMoreClicks++;

        // Wait for new images to load
        const prevCount = document.querySelectorAll('img[src*="storage.kindroid.ai"]').length;
        let loaded = false;
        for (let wait = 0; wait < 30; wait++) {
            await new Promise(r => setTimeout(r, 200));
            const newCount = document.querySelectorAll('img[src*="storage.kindroid.ai"]').length;
            if (newCount > prevCount) { loaded = true; break; }
        }
        // If no new images appeared after 6 seconds, stop
        if (!loaded) break;
    }

    // Collect all selfie images
    const images = document.querySelectorAll('img[src*="storage.kindroid.ai"]');
    const selfies = [];
    const seenUrls = new Set();

    for (const img of images) {
        // Skip avatar images
        if (img.alt === 'kindroid avatar') continue;
        if (seenUrls.has(img.src)) continue;
        seenUrls.add(img.src);

        // Extract timestamp from URL pattern: /images/{timestamp}_{hash}_{uuid}.jpg
        let timestamp = '';
        const tsMatch = img.src.match(/\/images\/(\d{13})_/);
        if (tsMatch) {
            timestamp = new Date(parseInt(tsMatch[1])).toISOString();
        }

        selfies.push({
            url: img.src,
            prompt: img.alt || '',
            timestamp,
            width: img.naturalWidth || img.width || 0,
            height: img.naturalHeight || img.height || 0
        });
    }

    return {
        platform: 'kindroid',
        contentType: 'selfies',
        metadata: {
            extractedAt: new Date().toISOString(),
            url: window.location.href,
            totalSelfies: selfies.length,
            loadMoreClicks
        },
        selfies
    };
}

// === Video Extraction ===

/**
 * Extract all videos from the /selfies/ gallery page (Videos tab).
 * Kindroid has two video content types:
 *   1. Generated videos: <video> elements with .mp4 src from /generated_videos/
 *   2. Video selfie images: <img> elements from /videoselfieimg/ path (stills/source images)
 * URL pattern: /generated_videos/{timestamp}_{hash}_{uuid}.mp4
 *              /videoselfieimg/{timestamp}-{uuid}.png
 */
async function extractVideos() {
    if (/^\/v2\/chat\//i.test(window.location?.pathname || '')) {
        return scraper.extractV2GalleryVideos();
    }
    if (!window.location.pathname.includes('selfie')) {
        return { error: 'Not on the selfies page. Navigate to kindroid.ai/selfies/ first.' };
    }

    // Click "Load More" until exhausted
    let loadMoreClicks = 0;
    const maxClicks = 50;
    while (loadMoreClicks < maxClicks) {
        const buttons = Array.from(document.querySelectorAll('button'));
        const loadMoreBtn = buttons.find(b => /load more|show more|see more/i.test(b.textContent));
        if (!loadMoreBtn) break;

        loadMoreBtn.click();
        loadMoreClicks++;

        const prevCount = document.querySelectorAll('video, img[src*="videoselfieimg"]').length;
        let loaded = false;
        for (let wait = 0; wait < 30; wait++) {
            await new Promise(r => setTimeout(r, 200));
            const newCount = document.querySelectorAll('video, img[src*="videoselfieimg"]').length;
            if (newCount > prevCount) { loaded = true; break; }
        }
        if (!loaded) break;
    }

    const videos = [];
    const seenUrls = new Set();

    // First pass: collect videos already in DOM (pre-loaded <video> elements)
    for (const vid of document.querySelectorAll('video[src*="storage.kindroid.ai"]')) {
        if (seenUrls.has(vid.src)) continue;
        seenUrls.add(vid.src);

        let timestamp = '';
        const tsMatch = vid.src.match(/\/generated_videos\/(\d{13})_/);
        if (tsMatch) timestamp = new Date(parseInt(tsMatch[1])).toISOString();

        videos.push({
            url: vid.src,
            poster: vid.poster || '',
            timestamp,
            duration: vid.duration || 0,
            width: vid.videoWidth || 0,
            height: vid.videoHeight || 0,
            type: 'video',
            ext: 'mp4',
            prompt: '',
        });
    }

    // Second pass: click each card that doesn't have a <video> to open modal
    const cards = document.querySelectorAll('[class*="css-11qnvz4"]');
    for (const card of cards) {
        // Skip cards that already have a pre-loaded video we captured
        const existingVid = card.querySelector('video[src*="storage.kindroid.ai"]');
        if (existingVid && seenUrls.has(existingVid.src)) continue;

        // Click card to open Chakra modal
        card.click();

        // Wait for modal with video to appear (up to 3 seconds)
        let modalVideo = null;
        let modalBody = null;
        for (let wait = 0; wait < 30; wait++) {
            await new Promise(r => setTimeout(r, 100));
            const modal = document.querySelector('[role="dialog"], .chakra-modal__content');
            if (modal) {
                modalVideo = modal.querySelector('video');
                modalBody = modal.querySelector('.chakra-modal__body');
                if (modalVideo && modalVideo.src) break;
            }
        }

        if (modalVideo && modalVideo.src && !seenUrls.has(modalVideo.src)) {
            seenUrls.add(modalVideo.src);

            let timestamp = '';
            const tsMatch = modalVideo.src.match(/\/generated_videos\/(\d{13})_/);
            if (tsMatch) timestamp = new Date(parseInt(tsMatch[1])).toISOString();

            // Extract prompt from modal body text
            let prompt = '';
            if (modalBody) {
                prompt = (modalBody.textContent || '').trim();
                // Strip date suffix like "11 26 '25"
                prompt = prompt.replace(/\d{1,2}\s+\d{1,2}\s+'\d{2}\s*$/, '').trim();
            }

            videos.push({
                url: modalVideo.src,
                poster: modalVideo.poster || '',
                timestamp,
                duration: modalVideo.duration || 0,
                width: modalVideo.videoWidth || 0,
                height: modalVideo.videoHeight || 0,
                type: 'video',
                ext: 'mp4',
                prompt,
            });
        }

        // Close modal
        const closeBtn = document.querySelector('.chakra-modal__close-btn');
        if (closeBtn) {
            closeBtn.click();
            // Wait for modal to close
            for (let wait = 0; wait < 10; wait++) {
                await new Promise(r => setTimeout(r, 100));
                if (!document.querySelector('[role="dialog"]')) break;
            }
        }
    }

    return {
        platform: 'kindroid',
        contentType: 'videos',
        metadata: {
            extractedAt: new Date().toISOString(),
            url: window.location.href,
            totalVideos: videos.length,
            loadMoreClicks
        },
        videos
    };
}

// === Voice Call Extraction ===
// Separate from main extraction because clicking "Show more" modals and waiting
// for transcript loading would disrupt the scroll-while-observing loop.
// This does its own scroll pass to find voice calls and processes each one
// immediately (click "Show more", extract transcript, close modal) before
// scrolling on — so no voice calls are missed even with virtualization.

async function extractVoiceCalls() {
    const container = document.querySelector('.chatScrollParent');
    if (!container) {
        return { error: 'No chat container found. Make sure a Kindroid chat is open.' };
    }

    const msgList = container.children[0];
    if (!msgList || msgList.children.length === 0) {
        return { error: 'No messages found in chat.' };
    }

    const userName = scraper.getUserName(container);
    const companionName = scraper.getCompanionName(msgList, userName);

    // Scroll through the conversation, collecting voice calls as they appear.
    // We use the same MutationObserver + WheelEvent approach as extractConversation,
    // but when we find a voice call element, we process it immediately.
    const scrollRoot = scraper.findScrollRoot(container);
    const voiceCalls = [];         // collected results
    const processedFingerprints = new Set(); // dedup by content
    const pendingVoiceCallNodes = []; // DOM nodes that arrived via MutationObserver, to be processed in main loop

    const observer = new MutationObserver(mutations => {
        for (const mutation of mutations) {
            if (mutation.type !== 'childList') continue;
            for (const node of mutation.addedNodes) {
                if (node.nodeType !== 1) continue;
                const text = (node.textContent || '').trim();
                if (!text.match(/Voice Call\s*\d+\s*minutes?/i)) continue;

                const fingerprint = text.slice(0, 100);
                if (processedFingerprints.has(fingerprint)) continue;
                // Mark fingerprint immediately to prevent duplicates
                processedFingerprints.add(fingerprint);
                // Queue for async processing — can't await inside MutationObserver
                pendingVoiceCallNodes.push({ node, text, fingerprint });
            }
        }
    });
    observer.observe(msgList, { childList: true });

    // Process any voice calls already in the DOM
    for (const child of msgList.children) {
        const text = (child.textContent || '').trim();
        if (!text.match(/Voice Call\s*\d+\s*minutes?/i)) continue;

        const fingerprint = text.slice(0, 100);
        if (processedFingerprints.has(fingerprint)) continue;
        processedFingerprints.add(fingerprint);

        const result = await scraper.parseVoiceCall(child, text, userName, companionName, false);
        if (result && result.message) {
            voiceCalls.push(result.message);
        }
    }

    // Process any voice calls that arrived via MutationObserver
    for (const { node, text } of pendingVoiceCallNodes) {
        const result = await scraper.parseVoiceCall(node, text, userName, companionName, false);
        if (result && result.message) {
            voiceCalls.push(result.message);
        }
    }
    pendingVoiceCallNodes.length = 0; // clear

    // Phase 1: Scroll to top
    let stable = 0;
    let wheelCount = 0;
    while (wheelCount < 200 && stable < 6) {
        scrollRoot.dispatchEvent(new WheelEvent('wheel', {
            deltaY: -400, deltaX: 0, bubbles: true, cancelable: true
        }));
        await new Promise(r => setTimeout(r, 150));
        wheelCount++;

        if (wheelCount % 5 === 0 && msgList.children.length > 0) {
            msgList.children[0].scrollIntoView({ behavior: 'instant', block: 'start' });
            await new Promise(r => setTimeout(r, 50));
        }

        // Process any voice calls queued by MutationObserver
        for (let i = 0; i < pendingVoiceCallNodes.length; i++) {
            const { node, text } = pendingVoiceCallNodes[i];
            const result = await scraper.parseVoiceCall(node, text, userName, companionName, false);
            if (result && result.message) {
                voiceCalls.push(result.message);
                stable = 0;
            }
        }
        pendingVoiceCallNodes.length = 0;

        // Check for new voice calls among existing DOM children (not just mutations)
        for (const child of msgList.children) {
            const text = (child.textContent || '').trim();
            if (!text.match(/Voice Call\s*\d+\s*minutes?/i)) continue;
            const fingerprint = text.slice(0, 100);
            if (processedFingerprints.has(fingerprint)) continue;

            // New voice call in DOM — process it
            processedFingerprints.add(fingerprint);
            const result = await scraper.parseVoiceCall(child, text, userName, companionName, false);
            if (result && result.message) {
                voiceCalls.push(result.message);
            }
            stable = 0;
        }

        // Stability check based on new mutations processed
        const prevLen = processedFingerprints.size;
        await new Promise(r => setTimeout(r, 100));
        if (processedFingerprints.size === prevLen) stable++;
        else stable = 0;
    }

    // Phase 2: Scroll to bottom
    stable = 0;
    wheelCount = 0;
    while (wheelCount < 200 && stable < 6) {
        scrollRoot.dispatchEvent(new WheelEvent('wheel', {
            deltaY: 400, deltaX: 0, bubbles: true, cancelable: true
        }));
        await new Promise(r => setTimeout(r, 150));
        wheelCount++;

        if (wheelCount % 5 === 0 && msgList.children.length > 0) {
            msgList.children[msgList.children.length - 1].scrollIntoView({ behavior: 'instant', block: 'end' });
            await new Promise(r => setTimeout(r, 50));
        }

        // Process any voice calls queued by MutationObserver
        for (let i = 0; i < pendingVoiceCallNodes.length; i++) {
            const { node, text } = pendingVoiceCallNodes[i];
            const result = await scraper.parseVoiceCall(node, text, userName, companionName, false);
            if (result && result.message) {
                voiceCalls.push(result.message);
                stable = 0;
            }
        }
        pendingVoiceCallNodes.length = 0;

        for (const child of msgList.children) {
            const text = (child.textContent || '').trim();
            if (!text.match(/Voice Call\s*\d+\s*minutes?/i)) continue;
            const fingerprint = text.slice(0, 100);
            if (processedFingerprints.has(fingerprint)) continue;

            processedFingerprints.add(fingerprint);
            const result = await scraper.parseVoiceCall(child, text, userName, companionName, false);
            if (result && result.message) {
                voiceCalls.push(result.message);
            }
            stable = 0;
        }

        const prevLen = processedFingerprints.size;
        await new Promise(r => setTimeout(r, 100));
        if (processedFingerprints.size === prevLen) stable++;
        else stable = 0;
    }

    observer.disconnect();

    return {
        platform: 'kindroid',
        contentType: 'voiceCalls',
        metadata: {
            extractedAt: new Date().toISOString(),
            url: window.location.href,
            totalVoiceCalls: voiceCalls.length,
            companionName: companionName || '',
            userName: userName || ''
        },
        voiceCalls
    };
}

// === Message Handler ===
const scraper = new KindroidScraper();

function installKindroidV2ViewObserver() {
    if (!/^\/v2\/chat\//i.test(window.location?.pathname || '') ||
        typeof MutationObserver !== 'function' || !document.documentElement) return;
    let lastSignature = scraper.getV2GalleryContext().stateSignature;
    let timer = null;
    const hasViewClass = element => {
        if (!element || element.nodeType !== 1) return false;
        return Array.from(element.classList || []).some(token =>
            token.startsWith('gallery-sheet-v2_') || token.startsWith('call-transcript-sheet-v2_'));
    };
    const subtreeHasViewClass = node => {
        if (hasViewClass(node)) return true;
        if (node?.nodeType !== 1) return false;
        return Array.from(node.querySelectorAll('[class*="gallery-sheet-v2_"],[class*="call-transcript-sheet-v2_"]')).length > 0;
    };
    const relevantMutation = mutation => {
        if (hasViewClass(mutation.target)) return true;
        return [...mutation.addedNodes, ...mutation.removedNodes].some(subtreeHasViewClass);
    };
    const observer = new MutationObserver(records => {
        if (!records.some(relevantMutation)) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            const context = scraper.getV2GalleryContext();
            if (context.stateSignature === lastSignature) return;
            lastSignature = context.stateSignature;
            try { chrome.runtime.sendMessage({ command: 'KINDROID_V2_VIEW_CHANGED' }).catch(() => {}); }
            catch (error) { /* the popup may be closed */ }
        }, 150);
    });
    observer.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true,
        attributeFilter: ['class', 'aria-selected', 'aria-checked', 'aria-pressed', 'aria-current', 'aria-hidden', 'data-selected', 'data-state', 'data-active']
    });
}

installKindroidV2ViewObserver();

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.command === 'GET_KINDROID_V2_CONTEXT') {
        sendResponse(scraper.getV2GalleryContext());
        return false;
    }

    if (request.command === 'EXTRACT_SELFIES') {
        extractSelfies().then(result => {
            sendResponse({ data: result });
        }).catch(e => {
            sendResponse({ data: { error: `Selfie extraction failed: ${e.message}` } });
        });
        return true;
    }

    if (request.command === 'EXTRACT_VIDEOS') {
        extractVideos().then(result => {
            sendResponse({ data: result });
        }).catch(e => {
            sendResponse({ data: { error: `Video extraction failed: ${e.message}` } });
        });
        return true;
    }

    if (request.command === 'EXTRACT_VOICE_CALLS') {
        if (/^\/v2\/chat\//i.test(window.location?.pathname || '')) {
            scraper.extractV2VoiceCalls(request.names || {}).then(result => sendResponse(result))
                .catch(e => sendResponse({ error: `Voice call extraction failed: ${e.message}` }));
            return true;
        }
        extractVoiceCalls().then(result => {
            if (result.error) {
                sendResponse({ error: result.error });
            } else {
                sendResponse(result);
            }
        }).catch(e => {
            sendResponse({ error: `Voice call extraction failed: ${e.message}` });
        });
        return true;
    }

    if (request.command === 'EXTRACT_CONVERSATION') {
        scraper.extractConversation(request).then(result => {
            if (result.error) {
                sendResponse({ error: result.error });
            } else {
                sendResponse(result);
            }
        }).catch(e => sendResponse({ error: `Extraction failed: ${e.message}` }));
        return true;
    }

    if (request.command === 'VERIFY_KINDROID_V2_AUDIO_SOURCES') {
        const frozenHref = request.frozenHref;
        const expected = Array.isArray(request.expected) ? request.expected : [];
        if (!/^\/v2\/chat\//i.test(window.location?.pathname || '') ||
            window.location.href !== frozenHref || typeof request.sourceDocumentId !== 'string' ||
            !expected.length || expected.length > 256 || typeof chrome?.runtime?.sendMessage !== 'function') {
            sendResponse({ success: false, status: 'source-mismatch', records: [] });
            return false;
        }
        chrome.runtime.sendMessage({
            command: 'KINDROID_V2_AUDIO_SOURCES', frozenHref,
            ids: expected.map(record => record?.id), expected,
            expectedDocumentId: request.sourceDocumentId
        }).then(sendResponse).catch(() => sendResponse({ success: false, status: 'broker-failed', records: [] }));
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

    // Audio fetch — same pattern as FETCH_IMAGES, returns base64 blobs
    if (request.command === 'FETCH_AUDIO') {
        const urls = request.urls || [];
        Promise.all(urls.map((url, index) =>
            fetch(url, { credentials: 'omit' })
                .then(r => r.blob())
                .then(blob => {
                    return new Promise((resolve) => {
                        const reader = new FileReader();
                        reader.onloadend = () => resolve({
                            index,
                            base64: reader.result,
                            type: blob.type || 'audio/mpeg',
                            size: blob.size
                        });
                        reader.readAsDataURL(blob);
                    });
                })
                .catch(err => ({ index, error: err.message }))
        )).then(results => sendResponse({ audio: results }));
        return true;
    }

    // Audio URL collection (no fetching — just confirm URLs are accessible)
    if (request.command === 'COLLECT_AUDIO') {
        const audioEls = document.querySelectorAll('audio[src*="storage.kindroid.ai"]');
        const audioUrls = Array.from(audioEls).map(a => ({
            src: a.src,
            duration: a.duration || 0
        }));
        sendResponse({ audioUrls });
        return true;
    }
});
