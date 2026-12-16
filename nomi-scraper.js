/**
 * CinderACE — Nomi.ai Chat Scraper
 * Platform #11: nomi.ai (beta.nomi.ai)
 * Extracts: text messages, selfie/art images, avatar, timestamps
 *
 * DOM Architecture (Next.js + React + Mantine UI, CSS Modules):
 *   div[role="log"] → date group containers (Flex-root)
 *     → div.e1rfoea80 (date header: "Thu Feb 12 2026")
 *     → div.NomiChatContainer_messageWrapper__ (text messages)
 *     → div (standalone image containers — NOT inside message wrappers!)
 *       → div[aria-label*="Photo"][role="button"]
 *         → div.eq46c0z2 (id = image hash, rendered via CSS background)
 *
 *   Role detection: NomiChatContainer_user__ class = user, absent = nomi
 *   Companion name: img[alt^="Picture of"] or page title
 *   Avatar URLs: beta.nomi.ai/api/nomis/{id}/images/{hash}.webp
 *   Selfie URLs: beta.nomi.ai/api/selfie-requests/{reqId}/images/{hash}.webp
 *   Images are NOT <img> tags — they're CSS background divs, URL extracted from computed style
 */

class NomiScraper {
    constructor() {
        this.platformId = 'nomi';
    }

    /**
     * Main entry point — extract all messages from current chat
     */
    async extractConversation() {
        const chatLog = document.querySelector('[role="log"]');
        if (!chatLog) {
            return { error: 'No chat container found. Make sure a Nomi chat is open.' };
        }

        const companionName = this.getCompanionName();
        const userName = this.getUserName();
        const nomiId = this.getNomiId();

        const messages = [];
        const imageUrls = [];
        let currentDate = '';

        // Get avatar/profile image
        const avatarImg = document.querySelector('img[alt^="Picture of"]');
        if (avatarImg && avatarImg.src) {
            imageUrls.push({
                url: avatarImg.src,
                alt: avatarImg.alt || '',
                type: 'avatar',
                sender: companionName,
            });
        }

        // Iterate date groups (direct children of log container)
        for (const dateGroup of chatLog.children) {
            // Extract date from the header div within this group
            const dateHeader = dateGroup.querySelector('[class*="e1rfoea80"]');
            if (dateHeader) {
                const dateText = (dateHeader.textContent || '').trim();
                const dateMatch = dateText.match(
                    /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+\d{4}/
                );
                if (dateMatch) currentDate = dateMatch[0];
            }

            // Walk ALL direct children of this date group
            // Children can be: date headers, message wrappers, OR standalone image containers
            for (const child of dateGroup.children) {
                const classes = typeof child.className === 'string' ? child.className : '';

                // Skip date headers
                if (classes.includes('e1rfoea80')) continue;

                // Message wrapper — extract text message
                if (classes.includes('NomiChatContainer_messageWrapper__')) {
                    const result = this.parseMessage(child, currentDate, userName, companionName);
                    if (result) {
                        messages.push(result.message);
                        if (result.images) imageUrls.push(...result.images);
                    }
                    continue;
                }

                // Standalone image container — selfies/art between messages
                const imageResult = this.parseStandaloneImage(child, nomiId, companionName);
                if (imageResult) {
                    // Attach image to the preceding nomi message if possible
                    const lastNomi = this.findLastNomiMessage(messages);
                    if (lastNomi) {
                        if (!lastNomi.images) lastNomi.images = [];
                        lastNomi.images.push({ url: imageResult.url, alt: imageResult.alt });
                    }
                    imageUrls.push(imageResult);
                }
            }
        }

        return {
            platform: this.platformId,
            metadata: {
                extractedAt: new Date().toISOString(),
                url: window.location.href,
                messageCount: messages.length,
                companionName: companionName || '',
                userName: userName || '',
                nomiId: nomiId || '',
                imageCount: imageUrls.length,
                imageUrls
            },
            messages
        };
    }

    /**
     * Parse a standalone image container (selfie/art between messages)
     * These sit outside message wrappers as siblings in the date group.
     * Image is rendered via CSS background-image on a descendant div.
     * URL pattern: /api/selfie-requests/{requestId}/images/{hash}.webp
     * (NOT the same as avatar URL pattern!)
     */
    parseStandaloneImage(container, nomiId, companionName) {
        // Detection: look for the photo button with aria-label
        const photoButton = container.querySelector('[aria-label*="Photo"], [aria-haspopup="dialog"]');
        if (!photoButton) return null;

        // Extract the actual image URL from CSS background-image
        // The image is on a div with class eq46c0z2 (or similar)
        let imageUrl = '';

        // Check all descendant divs for background-image
        const allDivs = container.querySelectorAll('div');
        for (const div of allDivs) {
            const bg = getComputedStyle(div).backgroundImage;
            if (bg && bg !== 'none' && bg.includes('nomi.ai')) {
                // Extract URL from: url("https://...")
                const urlMatch = bg.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/);
                if (urlMatch) {
                    imageUrl = urlMatch[1];
                    break;
                }
            }
        }

        if (!imageUrl) return null;

        const alt = photoButton.getAttribute('aria-label') || 'Nomi image';
        return { url: imageUrl, alt, type: 'chat_image', sender: companionName || 'Nomi' };
    }

    /**
     * Find the last nomi/assistant message to attach an image to
     */
    findLastNomiMessage(messages) {
        for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === 'assistant') return messages[i];
        }
        return null;
    }

    /**
     * Parse a single message wrapper into structured data
     */
    parseMessage(wrapper, currentDate, userName, companionName) {
        const isUser = wrapper.className.includes('user__');
        const role = isUser ? 'user' : 'assistant';
        // Nomi's current user layout puts a timestamp leaf before a nested
        // message-body leaf. The userText marker scopes this structural
        // fallback to that known layout; content is selected by ownership,
        // never by its text resembling (or not resembling) a clock.
        const hasCurrentUserTextLayout = isUser &&
            wrapper.className.includes('NomiChatContainer_userText__');

        // Get the bubble container (try current hash, then previous, then structural fallback)
        let bubble = wrapper.querySelector('[class*="e2sb8gt0"]') ||
                     wrapper.querySelector('[class*="e1mjkuud0"]');
        if (!bubble && hasCurrentUserTextLayout) {
            const directDivs = Array.from(wrapper.children || []).filter(child =>
                String(child.tagName || '').toUpperCase() === 'DIV');
            // This layout has one bubble directly owned by the user wrapper.
            if (directDivs.length === 1) bubble = directDivs[0];
        }
        if (!bubble) {
            // Structural fallback: first significant child div that isn't a date header
            const children = wrapper.querySelectorAll(':scope > div');
            for (const child of children) {
                if (!child.className.includes('e1rfoea8') && child.textContent.trim()) {
                    bubble = child;
                    break;
                }
            }
        }
        if (!bubble) return null;

        // Extract message text from content div (try current hash, then previous, then structural)
        let contentDiv = bubble.querySelector('[class*="e2sb8gt1"]') ||
                         bubble.querySelector('[class*="e1mjkuud1"]');
        if (!contentDiv && hasCurrentUserTextLayout) {
            const directDivs = Array.from(bubble.children || []).filter(child =>
                String(child.tagName || '').toUpperCase() === 'DIV');
            // The timestamp is a direct leaf. The body is the uniquely owned
            // direct container with its own nested text leaf.
            const bodyContainers = directDivs.filter(child =>
                Array.from(child.children || []).some(nested =>
                    String(nested.tagName || '').toUpperCase() === 'DIV' &&
                    String(nested.textContent || '').trim().length > 0));
            if (bodyContainers.length === 1) contentDiv = bodyContainers[0];
        }
        if (!contentDiv) {
            // Do not let the generic first-text fallback mislabel the
            // timestamp sibling as a user's message if the known layout
            // changes in a way we cannot identify unambiguously.
            if (hasCurrentUserTextLayout) return null;
            // Structural fallback: first child div with text content
            const divs = bubble.querySelectorAll(':scope > div');
            for (const div of divs) {
                if (div.textContent.trim().length > 0) { contentDiv = div; break; }
            }
        }
        if (!contentDiv) return null;

        // Clone and strip non-text children (buttons, timestamps, reactions)
        const clone = contentDiv.cloneNode(true);
        clone.querySelectorAll(
            'button, svg, ' +
            '[class*="e2sb8gt5"], [class*="e2sb8gt6"], ' +  // current timestamp/meta hashes
            '[class*="e1mjkuud3"], [class*="e1mjkuud4"], ' + // previous timestamp hashes
            '[class*="e7d50oh"], ' +                          // previous reaction hash
            '[class*="epq9yw"]'                               // current reaction/meta hash
        ).forEach(n => n.remove());
        const text = (clone.textContent || '').trim();
        if (!text) return null;

        // Extract timestamp (try current hashes, then previous, then pattern match)
        let timestamp = '';
        const timeDiv = bubble.querySelector(
            '[class*="e2sb8gt5"], [class*="e2sb8gt6"], ' +
            '[class*="e1mjkuud4"], [class*="e1mjkuud3"]'
        );
        if (timeDiv) {
            const timeMatch = (timeDiv.textContent || '').match(/\d{1,2}:\d{2}\s*[APM]{2}/i);
            if (timeMatch) timestamp = timeMatch[0];
        }
        if (!timestamp && hasCurrentUserTextLayout) {
            const timestampLeaves = Array.from(bubble.children || []).filter(child =>
                child !== contentDiv && String(child.tagName || '').toUpperCase() === 'DIV' &&
                !(child.children || []).length);
            for (const leaf of timestampLeaves) {
                const timeMatch = (leaf.textContent || '').match(/\d{1,2}:\d{2}\s*[APM]{2}/i);
                if (timeMatch) {
                    timestamp = timeMatch[0];
                    break;
                }
            }
        }

        const fullTimestamp = currentDate && timestamp
            ? `${currentDate} ${timestamp}`
            : timestamp || currentDate || '';

        const message = {
            role,
            content: text,
            sender: isUser ? (userName || 'User') : (companionName || 'Nomi'),
            timestamp: fullTimestamp,
        };

        return { message, images: null };
    }

    /**
     * Get companion name from avatar alt text or page title
     */
    getCompanionName() {
        // Strategy 1: Avatar alt text — "Picture of Robin"
        const avatar = document.querySelector('img[alt^="Picture of"]');
        if (avatar) return avatar.alt.replace('Picture of ', '').trim();

        // Strategy 2: Page title — "Robin | Nomi.ai"
        const titleMatch = (document.title || '').match(/^(.+?)\s*\|/);
        if (titleMatch) return titleMatch[1].trim();

        // Strategy 3: Nav link
        const navLink = document.querySelector('nav a[href*="/nomis/"]');
        if (navLink) {
            const text = (navLink.textContent || '').trim();
            if (text && text !== 'Home') return text;
        }
        return '';
    }

    /**
     * Get user name from __NEXT_DATA__ or profile link
     */
    getUserName() {
        try {
            const nextData = document.getElementById('__NEXT_DATA__');
            if (nextData) {
                const data = JSON.parse(nextData.textContent);
                if (data?.props?.pageProps?.user?.name) {
                    return data.props.pageProps.user.name;
                }
            }
        } catch (e) { /* ignore */ }

        const profileLink = document.querySelector('a[href*="/profile"]');
        if (profileLink) {
            const text = (profileLink.textContent || '').trim();
            if (text && text !== 'Profile') return text;
        }
        return '';
    }

    /**
     * Get Nomi ID from URL
     */
    /**
     * Extract all photos from the photo album page
     * URL: beta.nomi.ai/nomis/{id}/photo-album
     * Images are CSS backgrounds on eq46c0z2 divs inside the grid
     */
    async extractPhotoAlbum() {
        // The current album uses a renamed semantic grid inside the main
        // content region. Keep the previous class as a compatibility path;
        // do not scan unrelated page containers for arbitrary image URLs.
        const currentGrid = document.querySelector('main [class*="MediaAlbumPage_grid__"]');
        const legacyGrid = currentGrid ? null : document.querySelector('[class*="PhotoAlbumPage_grid__"]');
        const grid = currentGrid || legacyGrid;
        if (!grid) {
            return { error: 'No photo album grid found. Make sure you are on the photo-album page.' };
        }

        const companionName = this.getCompanionName();
        const nomiId = this.getNomiId();
        const photos = [];

        // Current cards are direct buttons. Legacy cards retain the old
        // descendant role-button traversal.
        const items = currentGrid
            ? Array.from(grid.children || []).filter(item =>
                String(item.tagName || '').toUpperCase() === 'BUTTON' &&
                item.getAttribute('role') === 'button')
            : Array.from(grid.querySelectorAll('[role="button"]'));
        for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
            const item = items[itemIndex];
            const ariaLabel = item.getAttribute('aria-label') || '';

            const imageUrls = [];
            let previewNodes;
            if (currentGrid) {
                // The current card owns one semantic selfie preview. Read only
                // that element's CSS background; never fall back to a global
                // or unrelated descendant image scan.
                const preview = item.querySelector('[class*="MediaItemCardButton_selfie__"]');
                previewNodes = preview ? [preview] : [];
            } else {
                // Preserve the previously supported album layout and its
                // hashed preview selector, with its existing owned-card scan
                // as fallback.
                previewNodes = Array.from(item.querySelectorAll('[class*="eq46c0z2"]'));
                if (previewNodes.length === 0) previewNodes = Array.from(item.querySelectorAll('div'));
            }
            for (const preview of previewNodes) {
                const background = getComputedStyle(preview).backgroundImage;
                if (!background || background === 'none') continue;
                const urlMatch = background.match(/url\(["']?(https?:\/\/[^"')]+)["']?\)/);
                if (!urlMatch) continue;
                try {
                    const parsedUrl = new URL(urlMatch[1]);
                    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') continue;
                    imageUrls.push(parsedUrl.href);
                } catch (e) { /* malformed preview URL is omitted */ }
            }

            const recordUrls = imageUrls.length ? imageUrls : [''];
            for (const imageUrl of recordUrls) {
                let type = 'photo';
                if (ariaLabel.includes('Profile Picture')) type = 'profile';
                else if (ariaLabel.includes('Base Image')) type = 'base';
                else if (imageUrl.includes('selfie-requests')) type = 'selfie';

                // Preserve one source record per owned preview, even if its
                // image is absent, so the manifest can report the skipped
                // occurrence. Legacy cards with multiple owned background
                // images retain their previous one-record-per-image behavior.
                const occurrenceIndex = photos.length;
                photos.push({
                    url: imageUrl,
                    alt: ariaLabel,
                    type,
                    sender: companionName || 'Nomi',
                    index: occurrenceIndex,
                    occurrenceId: `nomi-album-${occurrenceIndex}`,
                    captureError: imageUrl ? '' : 'No image URL was exposed by this album card.'
                });
            }
        }

        return {
            platform: this.platformId,
            photos,
            metadata: {
                extractedAt: new Date().toISOString(),
                url: window.location.href,
                companionName: companionName || '',
                nomiId: nomiId || '',
                totalPhotos: photos.length,
                photosWithUrl: photos.filter(photo => Boolean(photo.url)).length,
            }
        };
    }

    getNomiId() {
        const match = window.location.pathname.match(/nomis\/(\d+)/);
        return match ? match[1] : '';
    }
}

// === Message Handler ===
const nomiScraper = new NomiScraper();

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.command === 'EXTRACT_CONVERSATION') {
        nomiScraper.extractConversation().then(result => {
            sendResponse({ data: result });
        }).catch(e => {
            sendResponse({ data: { error: `Nomi extraction failed: ${e.message}` } });
        });
        return true;
    }

    if (request.command === 'EXTRACT_PHOTOS') {
        nomiScraper.extractPhotoAlbum().then(result => {
            sendResponse({ data: result });
        }).catch(e => {
            sendResponse({ data: { error: `Nomi photo album extraction failed: ${e.message}` } });
        });
        return true;
    }

    if (request.command === 'EXTRACT_VIDEOS') {
        sendResponse({ data: { error: 'Nomi video export is not currently supported.' } });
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
});
