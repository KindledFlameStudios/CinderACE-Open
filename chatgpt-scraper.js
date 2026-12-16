// chatgpt-scraper.js — Production ChatGPT Conversation Extractor
// Handles chatgpt.com and chat.openai.com
// Structure: section[data-testid="conversation-turn-N"] with nested content divs
// Note: OpenAI changed article→section circa March 2026. Selectors are now tag-agnostic.

(function() {
    const MAX_IDENTIFIER_BYTES = 8 * 1024;
    const COLLECTION_LIMITS = Object.freeze({
        maxIterations: 4000,
        // Long threads may keep loading beyond 90 seconds. Bound inactivity
        // separately from total work so successful traversal can continue.
        maxDurationMs: 15 * 60 * 1000,
        maxProgressIdleMs: 90000,
        settleMs: 100,
        hydrationPollMs: 40,
        hydrationMinSettleMs: 160,
        hydrationStablePasses: 2,
        maxHydrationRetries: 12,
        maxHydrationSettleMs: 1000,
        boundaryStablePasses: 2,
        boundaryQuietMs: 1500,
        // Older history loaded after five quiet seconds in the live Comet
        // trace. Allow eight at that edge; normal movement stays fast.
        oldestBoundaryQuietMs: 8000,
        maxMountedTurnsPerWindow: 1200,
        maxWindowRecords: 1200,
        maxRecords: 1200,
        maxIdentityMatches: 64,
        maxTopologyNodes: 1200,
        maxTopologyEdges: 6000,
        maxScrollStepPx: 20000,
        maxHydrationObservations: 32,
        maxImagesPerRecord: 32,
        maxConflictSnapshots: 32,
        maxDomScanNodes: 16384,
        maxDomScanDepth: 48,
        maxDomCandidates: 1200,
        maxDomPanels: 64,
        maxDomControls: 64,
        maxDomContentNodes: 512,
        maxDomTokenInputChars: 8192,
        maxDomTokens: 128,
        maxDomTokenChars: 1024,
        maxTextCharsPerRecord: 65536,
        maxDomAttributeChars: 8192,
        domYieldEvery: 32
    });

    // COLLECTION_LIMITS is also the hard ceiling for every caller-provided
    // collection override. Keep these values explicit so the effective limits
    // reported in coverage are auditable rather than inherited from a caller.
    const COLLECTION_MINIMUMS = Object.freeze({
        maxIterations: 0,
        maxDurationMs: 0,
        maxProgressIdleMs: 0,
        settleMs: 0,
        hydrationPollMs: 0,
        hydrationMinSettleMs: 0,
        hydrationStablePasses: 0,
        maxHydrationRetries: 0,
        maxHydrationSettleMs: 0,
        boundaryStablePasses: 1,
        boundaryQuietMs: 0,
        oldestBoundaryQuietMs: 0,
        maxMountedTurnsPerWindow: 1,
        maxWindowRecords: 1,
        maxRecords: 0,
        maxIdentityMatches: 1,
        maxTopologyNodes: 1,
        maxTopologyEdges: 0,
        maxScrollStepPx: 1,
        maxHydrationObservations: 1,
        maxImagesPerRecord: 1,
        maxConflictSnapshots: 1,
        maxDomScanNodes: 1,
        maxDomScanDepth: 1,
        maxDomCandidates: 1,
        maxDomPanels: 1,
        maxDomControls: 1,
        maxDomContentNodes: 1,
        maxDomTokenInputChars: 1,
        maxDomTokens: 1,
        maxDomTokenChars: 1,
        maxTextCharsPerRecord: 1,
        maxDomAttributeChars: 1,
        domYieldEvery: 1
    });

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function utf8ByteLength(value, maxBytes) {
        let bytes = 0;
        const bounded = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : Infinity;
        for (let index = 0; index < value.length; index++) {
            const code = value.charCodeAt(index);
            if (code >= 0xD800 && code <= 0xDBFF && index + 1 < value.length) {
                const next = value.charCodeAt(index + 1);
                if (next >= 0xDC00 && next <= 0xDFFF) {
                    bytes += 4;
                    index++;
                    if (bytes > bounded) return bounded + 1;
                    continue;
                }
            }
            if (code <= 0x7F) bytes += 1;
            else if (code <= 0x7FF) bytes += 2;
            else bytes += 3;
            if (bytes > bounded) return bounded + 1;
        }
        return bytes;
    }

    function identifierSource(value) {
        if (value === null || value === undefined) return null;
        if (typeof value === 'string') return value;
        if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
            return String(value);
        }
        if (typeof value === 'object') {
            try {
                if (value.value !== undefined) return identifierSource(value.value);
                if (value.id !== undefined) return identifierSource(value.id);
            } catch (error) {
                return null;
            }
        }
        return null;
    }

    function boundIdentifier(value) {
        const raw = identifierSource(value);
        if (raw === null) return { value: null, state: value === null || value === undefined ? 'missing' : 'invalid', bytes: 0 };
        const bytes = utf8ByteLength(raw, MAX_IDENTIFIER_BYTES);
        if (bytes > MAX_IDENTIFIER_BYTES) {
            // Do not scan or expose the remainder of an untrusted identifier.
            return { value: null, state: 'overlong', bytes: MAX_IDENTIFIER_BYTES + 1 };
        }
        let hasNonWhitespace = false;
        for (let index = 0; index < raw.length; index++) {
            if (!/\s/.test(raw[index])) {
                hasNonWhitespace = true;
                break;
            }
        }
        if (!hasNonWhitespace) return { value: null, state: 'missing', bytes: 0 };
        return { value: raw, state: 'valid', bytes };
    }

    function boundPrefixedIdentifier(prefix, value) {
        const bounded = boundIdentifier(value);
        if (bounded.state !== 'valid') return bounded;
        return boundIdentifier(String(prefix) + bounded.value);
    }

    function boundedTextValue(value, maximum) {
        const cap = Math.max(0, Math.floor(Number.isFinite(maximum) ? maximum : 0));
        let raw = '';
        try {
            raw = value === null || value === undefined ? '' : String(value);
        } catch (error) {
            return { value: '', truncated: true, inputLength: 0 };
        }
        if (raw.length <= cap) return { value: raw, truncated: false, inputLength: raw.length };
        return {
            value: raw.slice(0, cap),
            truncated: true,
            inputLength: raw.length,
            truncatedCount: raw.length - cap
        };
    }

    function normalizeCollectionLimits(overrides) {
        const requested = overrides && typeof overrides === 'object' ? overrides : {};
        const effective = {};
        for (const key of Object.keys(COLLECTION_LIMITS)) {
            const fallback = COLLECTION_LIMITS[key];
            const minimum = COLLECTION_MINIMUMS[key] ?? 0;
            const candidate = Number(requested[key]);
            const value = Number.isFinite(candidate) ? candidate : fallback;
            effective[key] = Math.min(fallback, Math.max(minimum, Math.floor(value)));
        }
        return Object.freeze(effective);
    }

    function parseTurnOrder(testId) {
        const bounded = boundIdentifier(testId);
        const match = (bounded.state === 'valid' ? bounded.value : '').match(/^conversation-turn-(\d+)$/);
        if (!match) return null;
        const order = Number(match[1]);
        return Number.isSafeInteger(order) ? order : null;
    }

    function normalizeOrder(value) {
        if (Number.isSafeInteger(value)) return value;
        if (typeof value === 'string') {
            const bounded = boundIdentifier(value);
            if (bounded.state !== 'valid') return null;
            const boundedValue = bounded.value;
            const parsedConversationOrder = parseTurnOrder(boundedValue);
            if (parsedConversationOrder !== null) return parsedConversationOrder;
            if (/^\d+$/.test(boundedValue)) {
                const parsed = Number(boundedValue);
                return Number.isSafeInteger(parsed) ? parsed : null;
            }
        }
        return null;
    }

    function addWarning(warnings, message) {
        if (!warnings) return;
        if (typeof warnings.add === 'function') warnings.add(message);
        else if (Array.isArray(warnings) && !warnings.includes(message)) warnings.push(message);
    }

    function isPlainObject(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const prototype = Object.getPrototypeOf(value);
        return prototype === Object.prototype || prototype === null;
    }

    function cloneMetadata(value) {
        if (Array.isArray(value)) return value.map(cloneMetadata);
        if (isPlainObject(value)) {
            const clone = {};
            for (const key of Object.keys(value)) clone[key] = cloneMetadata(value[key]);
            return clone;
        }
        return value;
    }

    function boundedArrayTail(values, maximum) {
        const source = Array.isArray(values) ? values : [];
        const cap = Math.max(1, Math.floor(Number.isFinite(maximum) ? maximum : 1));
        const start = Math.max(0, source.length - cap);
        return {
            values: source.slice(start),
            truncated: start > 0,
            truncatedCount: start
        };
    }

    const IMAGE_FILE_ID_FIELDS = Object.freeze(['fileId', 'file_id', 'fileName', 'id']);
    const IMAGE_URL_FIELDS = Object.freeze(['url', 'src', 'href']);

    function normalizeImageMetadata(input, discriminator) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            const bounded = boundIdentifier(input);
            if (bounded.state === 'overlong') {
                return {
                    value: {
                        imageIdentityState: 'indeterminate',
                        imageIdentityOverflow: true,
                        imageIdentityOccurrence: String(discriminator ?? 'observation')
                    },
                    overlong: true
                };
            }
            return { value: null, overlong: false };
        }
        const normalized = {};
        let overlong = false;
        for (const key of Object.keys(input)) {
            const isIdentityField = IMAGE_FILE_ID_FIELDS.includes(key) || IMAGE_URL_FIELDS.includes(key);
            if (!isIdentityField) {
                normalized[key] = cloneMetadata(input[key]);
                continue;
            }
            const bounded = boundIdentifier(input[key]);
            if (bounded.state === 'valid') {
                normalized[key] = bounded.value;
            } else {
                if (bounded.state === 'overlong') overlong = true;
            }
        }
        if (overlong) {
            normalized.imageIdentityState = 'indeterminate';
            normalized.imageIdentityOverflow = true;
            if (discriminator !== null && discriminator !== undefined) {
                normalized.imageIdentityOccurrence = String(discriminator);
            }
        }
        return { value: normalized, overlong };
    }

    function normalizeImageList(images, discriminator, maximum) {
        const normalized = [];
        let overlong = false;
        const source = Array.isArray(images) ? images : [];
        const maxImages = Math.min(
            COLLECTION_LIMITS.maxImagesPerRecord,
            Math.max(1, Math.floor(Number.isFinite(maximum) ? maximum : COLLECTION_LIMITS.maxImagesPerRecord))
        );
        const count = Math.min(source.length, maxImages);
        for (let index = 0; index < count; index++) {
            const result = normalizeImageMetadata(source[index],
                `${Number.isSafeInteger(discriminator) ? discriminator : 'observation'}:${index}`);
            if (result.value === null || result.value === undefined) continue;
            normalized.push(result.value);
            overlong = overlong || result.overlong || result.value.imageIdentityOverflow === true;
        }
        return {
            images: normalized,
            overlong,
            truncated: source.length > count,
            truncatedCount: Math.max(0, source.length - count),
            inputCount: source.length
        };
    }

    function sameIdentity(left, right) {
        const leftBounded = boundIdentifier(left);
        const rightBounded = boundIdentifier(right);
        if (leftBounded.state !== 'valid' || rightBounded.state !== 'valid') return false;
        return leftBounded.value === rightBounded.value;
    }

    function identityToken(value) {
        if (value === null || value === undefined || value === '') return null;
        const bounded = boundIdentifier(value);
        return bounded.state === 'valid' ? bounded.value : null;
    }

    function nodeIdentitiesConflict(left, right) {
        const leftNode = identityToken(nodeIdentityForRecord(left));
        const rightNode = identityToken(nodeIdentityForRecord(right));
        return Boolean(leftNode && rightNode && leftNode !== rightNode);
    }

    function hasOverlongStableIdentity(record) {
        return Boolean(record && record.identityState === 'overlong' && !stableKeyForRecord(record));
    }

    function nodeIdentityForRecord(record) {
        if (!record) return null;
        if (record.nodeIdentity !== undefined) return record.nodeIdentity;
        if (record.nodeId !== undefined) return record.nodeId;
        if (record.nodeKey !== undefined) return record.nodeKey;
        if (record.sourceNodeId !== undefined) return record.sourceNodeId;
        const source = record.source;
        if (source && typeof source === 'object') {
            if (source.nodeIdentity !== undefined) return source.nodeIdentity;
            if (source.nodeId !== undefined) return source.nodeId;
        }
        return null;
    }

    function imageIdentityKeys(image) {
        const identities = [];
        if (!image || typeof image !== 'object') return null;
        for (const field of IMAGE_FILE_ID_FIELDS) {
            const boundedFile = boundIdentifier(image[field]);
            if (boundedFile.state === 'valid') {
                identities.push(`file:${boundedFile.value}`);
                break;
            }
        }
        for (const field of IMAGE_URL_FIELDS) {
            const boundedUrl = boundIdentifier(image[field]);
            if (boundedUrl.state === 'valid') {
                identities.push(`url:${boundedUrl.value}`);
                break;
            }
        }
        return identities;
    }

    function imageIdentity(image) {
        const identities = imageIdentityKeys(image);
        return identities && identities.length > 0 ? identities[0] : null;
    }

    function metadataItemIdentity(item) {
        const imageKeys = imageIdentityKeys(item);
        if (imageKeys && imageKeys.length > 0) return imageKeys.join('|');
        return isPlainObject(item) ? JSON.stringify(item) : String(item);
    }

    function mergeMetadata(left, right, warnings, path) {
        if (!isPlainObject(left) || !isPlainObject(right)) {
            if (left === null || left === undefined || left === '') return cloneMetadata(right);
            if (right === null || right === undefined || right === '') return cloneMetadata(left);
            if (left === right || String(left) === String(right)) return cloneMetadata(left);
            if (typeof left === 'string' && typeof right === 'string' &&
                (left.includes(right) || right.includes(left))) {
                return left.length >= right.length ? left : right;
            }
            addWarning(warnings, `Conflicting ChatGPT source metadata at ${path || 'value'}; capture may be partial.`);
            return cloneMetadata(left);
        }
        const result = cloneMetadata(left);
        for (const key of Object.keys(right)) {
            const nextPath = path ? `${path}.${key}` : key;
            if (!(key in result)) {
                result[key] = cloneMetadata(right[key]);
                continue;
            }
            const current = result[key];
            const candidate = right[key];
            if (isPlainObject(current) && isPlainObject(candidate)) {
                result[key] = mergeMetadata(current, candidate, warnings, nextPath);
            } else if (Array.isArray(current) && Array.isArray(candidate)) {
                const values = current.map(cloneMetadata);
                for (const item of candidate) {
                    const itemKey = metadataItemIdentity(item);
                    if (!values.some(existing => metadataItemIdentity(existing) === itemKey)) {
                        values.push(cloneMetadata(item));
                    }
                }
                result[key] = values;
            } else if (current === candidate || String(current) === String(candidate)) {
                // Keep the first observed value, but do not lose an equal later field.
            } else if (current === null || current === undefined || current === '') {
                result[key] = cloneMetadata(candidate);
            } else if (candidate !== null && candidate !== undefined && candidate !== '' &&
                       typeof current === 'string' && typeof candidate === 'string' &&
                       (current.includes(candidate) || candidate.includes(current))) {
                result[key] = candidate.length > current.length ? candidate : current;
            } else {
                addWarning(warnings, `Conflicting ChatGPT source metadata at ${nextPath}; capture may be partial.`);
            }
        }
        return result;
    }

    function mergeImages(existing, candidate, warnings, options) {
        const settings = options || {};
        const maxImages = Math.min(
            COLLECTION_LIMITS.maxImagesPerRecord,
            Math.max(1, Math.floor(Number.isFinite(settings.maxImagesPerRecord)
                ? settings.maxImagesPerRecord
                : COLLECTION_LIMITS.maxImagesPerRecord))
        );
        const merged = [];
        const positions = new Map();
        let imageSequence = 0;
        let truncatedCount = 0;
        const add = image => {
            if (!image || typeof image !== 'object') return;
            if (merged.length >= maxImages) return false;
            const normalizedImage = normalizeImageMetadata(image, `merge:${imageSequence++}`);
            if (!normalizedImage.value || typeof normalizedImage.value !== 'object') return;
            if (normalizedImage.overlong || normalizedImage.value.imageIdentityOverflow === true) {
                addWarning(warnings,
                    'A ChatGPT image URL/file identifier exceeded the bounded limit (>8 KiB); the over-limit field was omitted. Capture is partial.');
            }
            const safeImage = normalizedImage.value;
            const identities = imageIdentityKeys(safeImage) || [];
            const position = identities.map(identity => positions.get(identity)).find(value => value !== undefined);
            if (position !== undefined) {
                const previous = merged[position];
                const combined = mergeMetadata(previous, safeImage, warnings, 'image');
                // Identity fields are not "richer" merely because one string
                // contains the other. Preserve the first stable URL/file id
                // while still merging dimensions/type and other metadata.
                for (const identityField of [...IMAGE_FILE_ID_FIELDS, ...IMAGE_URL_FIELDS]) {
                    if (previous[identityField] !== null && previous[identityField] !== undefined && previous[identityField] !== '') {
                        combined[identityField] = previous[identityField];
                    }
                }
                merged[position] = combined;
                return true;
            }
            for (const identity of identities) positions.set(identity, merged.length);
            merged.push(cloneMetadata(safeImage));
            return true;
        };
        for (const source of [existing, candidate]) {
            const values = Array.isArray(source) ? source : [];
            let processed = 0;
            for (const image of values) {
                if (processed >= maxImages || merged.length >= maxImages) break;
                processed++;
                add(image);
            }
            if (processed < values.length) truncatedCount += values.length - processed;
        }
        if (truncatedCount > 0) {
            if (settings.limitState) {
                settings.limitState.imageLimitReached = true;
                settings.limitState.imageTruncatedCount =
                    (settings.limitState.imageTruncatedCount || 0) + truncatedCount;
            }
            addWarning(warnings,
                `ChatGPT image retention limit reached (${maxImages}); ${truncatedCount} additional image observations were not processed. Capture is partial.`);
        }
        Object.defineProperty(merged, '__imageLimitReached', {
            configurable: true,
            enumerable: false,
            value: truncatedCount > 0
        });
        Object.defineProperty(merged, '__imageTruncatedCount', {
            configurable: true,
            enumerable: false,
            value: truncatedCount
        });
        return merged;
    }

    function mergeText(existing, candidate) {
        const left = existing === null || existing === undefined ? '' : String(existing);
        const right = candidate === null || candidate === undefined ? '' : String(candidate);
        if (!left) return right;
        if (!right) return left;
        if (left === right) return left;
        if (left.includes(right)) return left;
        if (right.includes(left)) return right;
        return right.length > left.length ? right : left;
    }

    // ChatGPT can remount the same code as <pre><code> or standalone <code>.
    // Our formatter adds exactly eight extra characters for the former.
    // Compare only that generated, unlabelled fence form; preserve every byte
    // inside the code and all other text. Labelled/nested fences stay distinct.
    function comparableCodeFormatting(text) {
        return text.replace(/(^|\n)```\n([\s\S]*?)\n```(\n|$)/g,
            (match, before, code) => code.includes('```') ? match : '`' + code + '`');
    }

    function middleSectionEnrichment(left, right) {
        const shorter = left.length < right.length ? left : right;
        const longer = left.length < right.length ? right : left;
        if (!shorter || shorter.length === longer.length) return false;
        let prefix = 0;
        while (prefix < shorter.length && shorter[prefix] === longer[prefix]) prefix++;
        const addedLength = longer.length - shorter.length;
        if (prefix === 0 || prefix === shorter.length ||
            shorter.slice(prefix) !== longer.slice(prefix + addedLength)) return false;
        const inserted = longer.slice(prefix, prefix + addedLength);
        // Live remounts omitted whole multiline sections. Do not generalize
        // this evidence to single-word edits or whitespace/indentation changes.
        return inserted.includes('\n') && /\S/.test(inserted);
    }

    function textCompatible(left, right) {
        const a = left === null || left === undefined ? '' : String(left);
        const b = right === null || right === undefined ? '' : String(right);
        return !a || !b || a === b || a.includes(b) || b.includes(a) ||
            comparableCodeFormatting(a) === comparableCodeFormatting(b) ||
            middleSectionEnrichment(a, b);
    }

    function pendingObservation(record) {
        if (!record || typeof record !== 'object') return { known: false, pending: false };
        const fields = [
            record.hydrationPending,
            record.ariaBusy,
            record['aria-busy'],
            record.pending,
            record.loading,
            record.dataState,
            record['data-state'],
            record.hydrationStatus
        ];
        let known = false;
        for (const value of fields) {
            if (value === undefined || value === null || value === '') continue;
            if (value === true) return { known: true, pending: true };
            if (value === false) {
                known = true;
                continue;
            }
            const bounded = boundedTextValue(value, COLLECTION_LIMITS.maxDomAttributeChars);
            if (bounded.truncated) return { known: true, pending: true };
            const normalized = bounded.value.trim().toLowerCase();
            if (['true', 'pending', 'loading', 'busy', 'unhydrated', 'hydrating'].includes(normalized)) {
                return { known: true, pending: true };
            }
            if (['false', 'ready', 'complete', 'settled', 'captured'].includes(normalized)) {
                known = true;
            }
        }
        const stateValue = boundedTextValue(record.hydrationState || '', COLLECTION_LIMITS.maxDomAttributeChars);
        if (stateValue.truncated) return { known: true, pending: true };
        const state = stateValue.value.trim().toLowerCase();
        if (['pending', 'loading', 'hydrating', 'unhydrated'].includes(state)) {
            return { known: true, pending: true };
        }
        if (['ready', 'complete', 'settled', 'captured'].includes(state)) {
            return { known: true, pending: false };
        }
        return { known, pending: false };
    }

    function hydrationPendingState(record) {
        return pendingObservation(record).pending;
    }

    function hasReadableEvidence(record) {
        return Boolean(record && (
            String(record.content || '').trim() ||
            (Array.isArray(record.images) && record.images.length > 0) ||
            String(record.thinking || '').trim()
        ));
    }

    function hasUsableEvidence(record) {
        return Boolean(record && !record.hydrationUnstable && !hydrationPendingState(record) &&
            hasReadableEvidence(record));
    }

    function normalizeRecord(input, fallbackSequence, options) {
        if (!input || typeof input !== 'object') return null;
        const settings = options || {};
        const maxImagesPerRecord = Math.min(
            COLLECTION_LIMITS.maxImagesPerRecord,
            Math.max(1, Math.floor(Number.isFinite(settings.maxImagesPerRecord)
                ? settings.maxImagesPerRecord
                : COLLECTION_LIMITS.maxImagesPerRecord))
        );
        const maxHydrationObservations = Math.min(
            COLLECTION_LIMITS.maxHydrationObservations,
            Math.max(1, Math.floor(Number.isFinite(settings.maxHydrationObservations)
                ? settings.maxHydrationObservations
                : COLLECTION_LIMITS.maxHydrationObservations))
        );
        const maxConflictSnapshots = Math.min(
            COLLECTION_LIMITS.maxConflictSnapshots,
            Math.max(1, Math.floor(Number.isFinite(settings.maxConflictSnapshots)
                ? settings.maxConflictSnapshots
                : COLLECTION_LIMITS.maxConflictSnapshots))
        );
        const maxTextCharsPerRecord = Math.min(
            COLLECTION_LIMITS.maxTextCharsPerRecord,
            Math.max(1, Math.floor(Number.isFinite(settings.maxTextCharsPerRecord)
                ? settings.maxTextCharsPerRecord
                : COLLECTION_LIMITS.maxTextCharsPerRecord))
        );
        const maxDomAttributeChars = Math.min(
            COLLECTION_LIMITS.maxDomAttributeChars,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomAttributeChars)
                ? settings.maxDomAttributeChars
                : COLLECTION_LIMITS.maxDomAttributeChars))
        );
        const record = Object.assign({}, input);
        let domAttributeLimitReached = false;
        let domAttributeTruncatedCount = 0;
        for (const field of [
            'class', 'className', 'style',
            'dataState', 'data-state', 'dataStatus', 'data-status',
            'dataActive', 'data-active', 'dataCurrent', 'data-current',
            'dataOpen', 'data-open', 'ariaHidden', 'aria-hidden',
            'ariaExpanded', 'aria-expanded', 'ariaCurrent', 'aria-current',
            'hydrationState', 'captureStatus'
        ]) {
            if (!(field in record) || record[field] === null || record[field] === undefined) continue;
            const boundedAttribute = boundedTextValue(record[field], maxDomAttributeChars);
            if (boundedAttribute.truncated) {
                delete record[field];
                domAttributeLimitReached = true;
                domAttributeTruncatedCount++;
            } else {
                record[field] = boundedAttribute.value;
            }
        }
        let identityOverflow = input.identityOverflow === true || input.identityState === 'overlong';
        const identityOverflowFields = identityOverflow ? ['identity'] : [];
        const noteIdentityOverflow = (field, bounded) => {
            if (bounded.state !== 'overlong') return;
            identityOverflow = true;
            if (!identityOverflowFields.includes(field)) identityOverflowFields.push(field);
        };
        let keyCandidate = input.stableKey;
        let boundedKey = null;
        if (keyCandidate !== null && keyCandidate !== undefined && keyCandidate !== '') {
            boundedKey = boundIdentifier(keyCandidate);
            noteIdentityOverflow('stableKey', boundedKey);
        }
        if (!boundedKey && input.key !== null && input.key !== undefined && input.key !== '') {
            boundedKey = boundIdentifier(input.key);
            noteIdentityOverflow('key', boundedKey);
        }
        if (!boundedKey && input.messageId !== null && input.messageId !== undefined && input.messageId !== '') {
            boundedKey = boundPrefixedIdentifier('message:', input.messageId);
            noteIdentityOverflow('messageId/final stableKey', boundedKey);
        }
        if (!boundedKey && input.identifier !== null && input.identifier !== undefined && input.identifier !== '') {
            boundedKey = boundIdentifier(input.identifier);
            noteIdentityOverflow('identifier', boundedKey);
        }
        if (!boundedKey && input.id !== null && input.id !== undefined && input.id !== '') {
            boundedKey = boundPrefixedIdentifier('message:', input.id);
            noteIdentityOverflow('id/final stableKey', boundedKey);
        }
        // Check every supplied identity source, not only the source selected
        // for the stable key. A discarded overlong alias is still untrusted
        // input and must make the capture partial.
        for (const [field, value, prefix] of [
            ['stableKey', input.stableKey, null],
            ['key', input.key, null],
            ['messageId/final stableKey', input.messageId, 'message:'],
            ['identifier', input.identifier, null],
            ['id/final stableKey', input.id, 'message:']
        ]) {
            if (value === null || value === undefined || value === '') continue;
            noteIdentityOverflow(field, prefix ? boundPrefixedIdentifier(prefix, value) : boundIdentifier(value));
        }
        if (!boundedKey) boundedKey = { value: null, state: 'missing', bytes: 0 };
        if (boundedKey.state === 'valid') {
            record.stableKey = boundedKey.value;
            record.key = boundedKey.value;
        } else {
            record.stableKey = null;
            record.key = null;
            record.identityState = boundedKey.state === 'overlong'
                ? 'overlong'
                : (input.identityState || boundedKey.state);
            record.identityLength = boundedKey.bytes;
        }
        // Never carry raw identity fields into the collected result. Stable
        // keys and bounded node/occurrence identities are the only identity
        // values that may survive normalization.
        delete record.messageId;
        delete record.identifier;
        delete record.id;
        const boundedOccurrence = boundIdentifier(input.occurrenceId);
        noteIdentityOverflow('occurrenceId', boundedOccurrence);
        if (boundedOccurrence.state === 'valid') record.occurrenceId = boundedOccurrence.value;
        else delete record.occurrenceId;
        if (boundedOccurrence.state === 'valid') {
            const prefixedOccurrence = boundPrefixedIdentifier('occurrence:', boundedOccurrence.value);
            noteIdentityOverflow('occurrenceId/final occurrence identity', prefixedOccurrence);
        }
        record.order = normalizeOrder(record.order ?? record.ordinal ?? record.turnOrder ?? record.stableOrder);
        const boundedRole = boundedTextValue(record.role, maxDomAttributeChars);
        record.role = boundedRole.value;
        let remainingTextChars = maxTextCharsPerRecord;
        let textLimitReached = boundedRole.truncated;
        let textTruncatedCount = boundedRole.truncated ? boundedRole.truncatedCount || 0 : 0;
        domAttributeLimitReached = domAttributeLimitReached || boundedRole.truncated;
        if (boundedRole.truncated) domAttributeTruncatedCount++;
        const boundedRecordText = (value, allowNull) => {
            if (allowNull && (value === null || value === undefined)) return null;
            const bounded = boundedTextValue(value, remainingTextChars);
            remainingTextChars = Math.max(0, remainingTextChars - bounded.value.length);
            if (bounded.truncated) {
                textLimitReached = true;
                textTruncatedCount += bounded.truncatedCount || 0;
            }
            return bounded.value;
        };
        record.content = boundedRecordText(record.content, false);
        record.thinking = boundedRecordText(record.thinking, true);
        if (textLimitReached) {
            record.textLimitReached = true;
            record.textTruncatedCount = textTruncatedCount;
        }
        if (domAttributeLimitReached) {
            record.domAttributeLimitReached = true;
            record.domAttributeTruncatedCount = domAttributeTruncatedCount;
        }
        const normalizedImages = normalizeImageList(input.images,
            Number.isFinite(input.discoverySequence) ? input.discoverySequence : fallbackSequence,
            maxImagesPerRecord);
        record.images = normalizedImages.images;
        if (normalizedImages.overlong) {
            record.imageIdentifierOverflow = true;
            record.imageIdentityOverflow = true;
        }
        if (normalizedImages.truncated) {
            record.imageLimitReached = true;
            record.imageTruncatedCount = normalizedImages.truncatedCount;
        }
        const hydrationInput = boundedArrayTail(
            input.hydrationObservations,
            maxHydrationObservations
        );
        if (Array.isArray(input.hydrationObservations)) {
            record.hydrationObservations = hydrationInput.values;
            record.hydrationObservationCount = Math.max(
                hydrationInput.values.length,
                Number.isFinite(input.hydrationObservationCount) ? input.hydrationObservationCount : 0,
                Number.isFinite(input.historyCount) ? input.historyCount : 0,
                input.hydrationObservations.length
            );
            record.historyCount = record.hydrationObservationCount;
            if (hydrationInput.truncated) {
                record.hydrationHistoryTruncated = true;
                record.hydrationObservationInputTruncated = true;
                record.hydrationObservationTruncatedCount = hydrationInput.truncatedCount;
            }
        }
        const conflictInput = boundedArrayTail(
            input.conflictSnapshots,
            maxConflictSnapshots
        );
        if (Array.isArray(input.conflictSnapshots)) {
            record.conflictSnapshots = conflictInput.values.map(cloneMetadata);
            if (conflictInput.truncated) {
                record.conflictSnapshotLimitReached = true;
                record.conflictSnapshotTruncatedCount = conflictInput.truncatedCount;
            }
        }
        const nodeIdentity = nodeIdentityForRecord(input);
        const boundedNodeIdentity = boundIdentifier(nodeIdentity);
        noteIdentityOverflow('nodeIdentity', boundedNodeIdentity);
        for (const field of ['nodeIdentity', 'nodeId', 'nodeKey', 'sourceNodeId']) {
            noteIdentityOverflow(field, boundIdentifier(input[field]));
        }
        if (boundedNodeIdentity.state === 'valid') {
            record.nodeIdentity = boundedNodeIdentity.value;
            noteIdentityOverflow('nodeIdentity/final occurrence identity',
                boundPrefixedIdentifier('node:', boundedNodeIdentity.value));
        }
        else delete record.nodeIdentity;
        delete record.nodeId;
        delete record.nodeKey;
        delete record.sourceNodeId;
        if (isPlainObject(record.source)) {
            const source = cloneMetadata(record.source);
            for (const field of ['selector', 'messageId', 'nodeIdentity', 'nodeId', 'turnId']) {
                if (!(field in source)) continue;
                const bounded = boundIdentifier(source[field]);
                noteIdentityOverflow(`source.${field}`, bounded);
                if (bounded.state === 'valid') source[field] = bounded.value;
                else delete source[field];
            }
            record.source = source;
        }
        if (!Number.isFinite(record.discoverySequence)) record.discoverySequence = fallbackSequence;
        if (identityOverflow) {
            record.identityOverflow = true;
            record.identityOverflowFields = identityOverflowFields.slice(0, 16);
        } else {
            delete record.identityOverflow;
            delete record.identityOverflowFields;
        }
        return record;
    }

    function occurrenceIdentity(record) {
        const explicit = boundIdentifier(record && record.occurrenceId);
        if (explicit.state === 'valid') {
            const bounded = boundPrefixedIdentifier('occurrence:', explicit.value);
            if (bounded.state === 'valid') return bounded.value;
        }
        const node = identityToken(nodeIdentityForRecord(record));
        if (node) {
            const bounded = boundPrefixedIdentifier('node:', node);
            if (bounded.state === 'valid') return bounded.value;
        }
        if (record && Number.isFinite(record.order)) return `order:${record.order}`;
        return null;
    }

    function stableKeyForRecord(record) {
        if (!record) return null;
        const bounded = boundIdentifier(record.stableKey);
        return bounded.state === 'valid' ? bounded.value : null;
    }

    function snapshotConflicts(existing, candidate) {
        const conflicts = [];
        if (existing.role && candidate.role && existing.role !== candidate.role) conflicts.push('role');
        if (Number.isFinite(existing.order) && Number.isFinite(candidate.order) && existing.order !== candidate.order) conflicts.push('order');
        const existingNodeIdentity = nodeIdentityForRecord(existing);
        const candidateNodeIdentity = nodeIdentityForRecord(candidate);
        if (existingNodeIdentity !== null && existingNodeIdentity !== undefined &&
            candidateNodeIdentity !== null && candidateNodeIdentity !== undefined &&
            !sameIdentity(existingNodeIdentity, candidateNodeIdentity)) conflicts.push('node identity');
        if (!textCompatible(existing.content, candidate.content)) conflicts.push('content');
        if (!textCompatible(existing.thinking, candidate.thinking)) conflicts.push('thinking');
        return conflicts;
    }

    function evidenceScore(record) {
        return String(record?.content || '').length +
            String(record?.thinking || '').length +
            ((record?.images || []).length * 1000) +
            (record?.source ? Object.keys(record.source).length : 0);
    }

    function conflictSummary(record, options) {
        return {
            key: stableKeyForRecord(record),
            nodeIdentity: identityToken(nodeIdentityForRecord(record)),
            order: Number.isFinite(record?.order) ? record.order : null,
            role: record?.role || null,
            content: record?.content || '',
            thinking: record?.thinking || null,
            images: mergeImages(record?.images, [], null, options)
        };
    }

    // Summarize retained alternatives without logging message text or stable IDs.
    // These comparisons are diagnostic only: whitespace can matter in code,
    // so even whitespace-only differences must not clear a conflict warning.
    function buildConflictReport(records) {
        const report = { conflictingMessages: 0, omittedMessages: 0, messages: [] };
        const compare = (selected, alternate) => {
            const a = String(selected || '');
            const b = String(alternate || '');
            let prefix = 0;
            while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
            let suffix = 0;
            while (suffix < Math.min(a.length, b.length) - prefix &&
                a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
            return {
                selectedChars: a.length,
                alternateChars: b.length,
                equal: a === b,
                sameNonWhitespaceText: a.replace(/\s/g, '') === b.replace(/\s/g, ''),
                codeFormattingOnly: a !== b && comparableCodeFormatting(a) === comparableCodeFormatting(b),
                middleSectionEnrichment: middleSectionEnrichment(a, b),
                commonPrefixChars: prefix,
                commonSuffixChars: suffix,
                selectedDifferenceChars: a.length - prefix - suffix,
                alternateDifferenceChars: b.length - prefix - suffix
            };
        };
        for (let index = 0; index < records.length; index++) {
            const record = records[index];
            if (!record.conflictSnapshots?.length) continue;
            report.conflictingMessages++;
            if (report.messages.length >= 20) {
                report.omittedMessages++;
                continue;
            }
            const alternatives = record.conflictSnapshots.slice(-4);
            report.messages.push({
                messageNumber: index + 1,
                omittedAlternatives: record.conflictSnapshots.length - alternatives.length,
                comparisons: alternatives.map(alternate => ({
                    sameStableKey: stableKeyForRecord(record) && alternate.key
                        ? stableKeyForRecord(record) === alternate.key : null,
                    sameNodeIdentity: identityToken(nodeIdentityForRecord(record)) && alternate.nodeIdentity
                        ? sameIdentity(nodeIdentityForRecord(record), alternate.nodeIdentity) : null,
                    roleChanged: record.role !== alternate.role,
                    content: compare(record.content, alternate.content),
                    thinking: compare(record.thinking, alternate.thinking)
                }))
            });
        }
        return report;
    }

    function mergeConflictSnapshots(existing, candidate, warnings, options) {
        const settings = options || {};
        const maxSnapshots = Math.min(
            COLLECTION_LIMITS.maxConflictSnapshots,
            Math.max(1, Math.floor(Number.isFinite(settings.maxConflictSnapshots)
                ? settings.maxConflictSnapshots
                : COLLECTION_LIMITS.maxConflictSnapshots))
        );
        const snapshots = [];
        const seen = new Set();
        let truncatedCount = 0;
        const addSource = source => {
            const values = Array.isArray(source) ? source : [];
            const start = Math.max(0, values.length - maxSnapshots);
            let index = values.length - 1;
            for (; index >= start; index--) {
                const snapshot = cloneMetadata(values[index]);
                const signature = JSON.stringify(snapshot);
                if (seen.has(signature)) continue;
                seen.add(signature);
                if (snapshots.length >= maxSnapshots) truncatedCount++;
                else snapshots.push(snapshot);
            }
            truncatedCount += start;
        };
        addSource(settings.additionalConflictSnapshots);
        addSource(candidate);
        addSource(existing);
        if (truncatedCount > 0) {
            if (settings.limitState) {
                settings.limitState.conflictSnapshotLimitReached = true;
                settings.limitState.conflictSnapshotTruncatedCount =
                    (settings.limitState.conflictSnapshotTruncatedCount || 0) + truncatedCount;
            }
            addWarning(warnings,
                `ChatGPT conflict snapshot limit reached (${maxSnapshots}); ${truncatedCount} older conflict snapshots were not processed. Capture is partial.`);
        }
        return {
            snapshots: snapshots.reverse(),
            truncated: truncatedCount > 0,
            truncatedCount
        };
    }

    function hydrationObservation(record, options) {
        const settings = options || {};
        return {
            discoverySequence: Number.isFinite(record?.discoverySequence) ? record.discoverySequence : null,
            content: record?.content || '',
            thinking: record?.thinking || null,
            pending: pendingObservation(record),
            images: mergeImages(record?.images, [], settings.warnings, settings),
            source: cloneMetadata(record?.source || null),
            sourceMetadata: cloneMetadata(record?.sourceMetadata || null),
            metadata: cloneMetadata(record?.metadata || null)
        };
    }

    function mergeHydrationObservations(existing, candidate, warnings, options) {
        const settings = options || {};
        const maxObservations = Math.min(
            COLLECTION_LIMITS.maxHydrationObservations,
            Math.max(1, Math.floor(Number.isFinite(settings.maxHydrationObservations)
                ? settings.maxHydrationObservations
                : COLLECTION_LIMITS.maxHydrationObservations))
        );
        const observations = [];
        const observationKeys = new Set();
        let observationSequence = 0;
        const add = (observation, alreadyNormalized) => {
            if (!observation || typeof observation !== 'object') return;
            const safeObservation = alreadyNormalized
                ? cloneMetadata(observation)
                : hydrationObservation(observation, Object.assign({}, settings, { warnings }));
            const key = JSON.stringify({
                content: safeObservation.content || '',
                thinking: safeObservation.thinking || null,
                pending: safeObservation.pending || null,
                images: safeObservation.images || [],
                source: safeObservation.source || null,
                sourceMetadata: safeObservation.sourceMetadata || null,
                metadata: safeObservation.metadata || null
            });
            if (observationKeys.has(key)) return false;
            observationKeys.add(key);
            observations.push({
                observation: cloneMetadata(safeObservation),
                sequence: Number.isFinite(safeObservation.discoverySequence)
                    ? safeObservation.discoverySequence
                    : null,
                insertion: observationSequence++
            });
            return true;
        };
        const processHistory = values => {
            const source = Array.isArray(values) ? values : [];
            for (const observation of source) {
                const alreadyNormalized = observation && isPlainObject(observation) &&
                    isPlainObject(observation.pending) &&
                    Object.prototype.hasOwnProperty.call(observation.pending, 'known');
                add(observation, alreadyNormalized);
            }
        };
        processHistory(existing?.hydrationObservations);
        processHistory(candidate?.hydrationObservations);
        const currentAdded = add(
            hydrationObservation(candidate, Object.assign({}, settings, { warnings })),
            true
        );
        observations.sort((left, right) => {
            if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) {
                return left.sequence - right.sequence;
            }
            if (left.sequence !== null && right.sequence === null) return -1;
            if (left.sequence === null && right.sequence !== null) return 1;
            return left.insertion - right.insertion;
        });
        const distinctObservations = observations.map(entry => entry.observation);
        const previousCount = Math.max(
            Number.isFinite(existing?.hydrationObservationCount) ? existing.hydrationObservationCount : 0,
            Number.isFinite(existing?.historyCount) ? existing.historyCount : 0,
            Array.isArray(existing?.hydrationObservations) ? existing.hydrationObservations.length : 0
        );
        const candidateCount = Math.max(
            Number.isFinite(candidate?.hydrationObservationCount) ? candidate.hydrationObservationCount : 0,
            Number.isFinite(candidate?.historyCount) ? candidate.historyCount : 0,
            Array.isArray(candidate?.hydrationObservations) ? candidate.hydrationObservations.length : 0
        );
        const observationCount = Math.max(
            previousCount + (currentAdded ? 1 : 0),
            candidateCount,
            distinctObservations.length
        );
        const inputCount = (Array.isArray(existing?.hydrationObservations) ? existing.hydrationObservations.length : 0) +
            (Array.isArray(candidate?.hydrationObservations) ? candidate.hydrationObservations.length : 0) + 1;
        const retained = boundedArrayTail(distinctObservations, maxObservations);
        const truncatedCount = Math.max(
            Number.isFinite(existing?.hydrationObservationTruncatedCount) ? existing.hydrationObservationTruncatedCount : 0,
            Number.isFinite(candidate?.hydrationObservationTruncatedCount) ? candidate.hydrationObservationTruncatedCount : 0,
            retained.truncatedCount,
            observationCount - retained.values.length
        );
        const historyTruncated = Boolean(existing?.hydrationHistoryTruncated || candidate?.hydrationHistoryTruncated) ||
            truncatedCount > 0 || observationCount > maxObservations;
        if (historyTruncated) {
            if (settings.limitState) {
                settings.limitState.hydrationHistoryTruncated = true;
                settings.limitState.hydrationHistoryTruncatedCount =
                    (settings.limitState.hydrationHistoryTruncatedCount || 0) + Math.max(1, truncatedCount);
            }
            addWarning(warnings,
                `ChatGPT hydration observation history exceeded its retained limit (${maxObservations}); ${Math.max(1, truncatedCount)} older observations were not processed. Capture is partial.`);
        }
        return {
            // Retain the bounded latest window, but always expose it in
            // oldest-to-newest chronological order.
            observations: retained.values,
            count: observationCount,
            inputCount,
            truncated: historyTruncated,
            truncatedCount
        };
    }

    function mergeRecordFields(existing, candidate, warnings, options) {
        const settings = options || {};
        const preferCandidate = settings.preferCandidate === true;
        const winner = preferCandidate ? candidate : existing;
        const merged = Object.assign({}, winner);
        merged.stableKey = preferredStableKey(existing, candidate);
        merged.key = settings.mapKey || winner.key || existing.key || candidate.key || null;
        merged.content = settings.preserveContent
            ? String(winner.content || '')
            : mergeText(existing.content, candidate.content);
        merged.thinking = mergeText(existing.thinking, candidate.thinking) || null;
        merged.images = mergeImages(existing.images, candidate.images, warnings, settings);
        merged.imageLimitReached = Boolean(
            existing.imageLimitReached || candidate.imageLimitReached || merged.images.__imageLimitReached
        );
        merged.imageTruncatedCount = Math.max(
            existing.imageTruncatedCount || 0,
            candidate.imageTruncatedCount || 0,
            merged.images.__imageTruncatedCount || 0
        );
        merged.role = winner.role || existing.role || candidate.role || '';
        merged.order = Number.isFinite(winner.order)
            ? winner.order
            : (Number.isFinite(existing.order) ? existing.order : candidate.order);
        merged.discoverySequence = Math.min(
            Number.isFinite(existing.discoverySequence) ? existing.discoverySequence : Number.MAX_SAFE_INTEGER,
            Number.isFinite(candidate.discoverySequence) ? candidate.discoverySequence : Number.MAX_SAFE_INTEGER
        );
        const hydrationHistory = mergeHydrationObservations(existing, candidate, warnings, settings);
        merged.hydrationObservations = hydrationHistory.observations;
        merged.hydrationObservationCount = hydrationHistory.count;
        merged.historyCount = hydrationHistory.count;
        merged.hydrationHistoryTruncated = hydrationHistory.truncated;
        merged.historyTruncated = hydrationHistory.truncated;
        merged.hydrationObservationInputCount = hydrationHistory.inputCount;
        merged.hydrationObservationTruncatedCount = hydrationHistory.truncatedCount;
        merged.hydrationUnstable = Boolean(existing.hydrationUnstable || candidate.hydrationUnstable);
        merged.domScanTruncated = Boolean(existing.domScanTruncated || candidate.domScanTruncated);
        merged.domScanTimedOut = Boolean(existing.domScanTimedOut || candidate.domScanTimedOut);
        merged.domScanDepthCapped = Boolean(existing.domScanDepthCapped || candidate.domScanDepthCapped);
        merged.domScanNodeCapped = Boolean(existing.domScanNodeCapped || candidate.domScanNodeCapped);
        merged.domScanCandidateCapped = Boolean(existing.domScanCandidateCapped || candidate.domScanCandidateCapped);
        merged.domScannedNodes = Math.max(existing.domScannedNodes || 0, candidate.domScannedNodes || 0);
        if (nodeIdentityForRecord(existing) !== null || nodeIdentityForRecord(candidate) !== null) {
            merged.nodeIdentity = nodeIdentityForRecord(winner) !== null ? nodeIdentityForRecord(winner) :
                (nodeIdentityForRecord(existing) !== null ? nodeIdentityForRecord(existing) : nodeIdentityForRecord(candidate));
        }
        if (existing.source || candidate.source) {
            merged.source = mergeMetadata(existing.source, candidate.source, warnings, 'source');
        }
        if (existing.sourceMetadata || candidate.sourceMetadata) {
            merged.sourceMetadata = mergeMetadata(existing.sourceMetadata, candidate.sourceMetadata, warnings, 'sourceMetadata');
        }
        if (existing.metadata || candidate.metadata) {
            merged.metadata = mergeMetadata(existing.metadata, candidate.metadata, warnings, 'metadata');
        }
        if (existing.identityOverflow || candidate.identityOverflow) {
            merged.identityOverflow = true;
            merged.identityOverflowFields = Array.from(new Set([
                ...(existing.identityOverflowFields || []),
                ...(candidate.identityOverflowFields || [])
            ])).slice(0, 16);
        }
        if (existing.imageIdentifierOverflow || candidate.imageIdentifierOverflow ||
            existing.imageIdentityOverflow || candidate.imageIdentityOverflow) {
            merged.imageIdentifierOverflow = true;
            merged.imageIdentityOverflow = true;
        }
        merged.hydrationAttempts = Math.max(existing.hydrationAttempts || 0, candidate.hydrationAttempts || 0);
        // A failed settling window is provisional. Clear it only when a later
        // settled, ready snapshot confirms ALL retained rich evidence. Merely
        // observing some usable text, or a stable but shorter remount, is not
        // sufficient. Genuine conflicting snapshots remain unresolved.
        if (candidate.hydrationSettled === true && hasUsableEvidence(candidate) &&
            !settings.preserveContent &&
            observableSignature([merged], { evidenceOnly: true }) ===
                observableSignature([candidate], { evidenceOnly: true })) {
            merged.hydrationUnstable = false;
        }
        const existingPending = pendingObservation(existing);
        const candidatePending = pendingObservation(candidate);
        if (candidatePending.known) {
            merged.hydrationPending = candidatePending.pending;
        } else if (existingPending.known) {
            merged.hydrationPending = existingPending.pending;
        }
        if (hydrationPendingState(merged)) {
            merged.hydrationState = 'pending';
            merged.captureStatus = 'unresolved';
        } else {
            merged.hydrationState = hasUsableEvidence(merged) ? 'ready' : 'unresolved';
            merged.captureStatus = hasUsableEvidence(merged) ? 'captured' : 'unresolved';
        }
        if (existing.conflictSnapshots || candidate.conflictSnapshots) {
            const conflictHistory = mergeConflictSnapshots(
                existing.conflictSnapshots,
                candidate.conflictSnapshots,
                warnings,
                settings
            );
            merged.conflictSnapshots = conflictHistory.snapshots;
            merged.conflictSnapshotLimitReached = Boolean(
                existing.conflictSnapshotLimitReached ||
                candidate.conflictSnapshotLimitReached ||
                conflictHistory.truncated
            );
            merged.conflictSnapshotTruncatedCount = Math.max(
                existing.conflictSnapshotTruncatedCount || 0,
                candidate.conflictSnapshotTruncatedCount || 0,
                conflictHistory.truncatedCount
            );
        }
        return merged;
    }

    function createOrderState(limits) {
        const source = limits || COLLECTION_LIMITS;
        return {
            nodes: new Set(),
            edges: new Map(),
            indeterminate: false,
            topologyLimitReached: false,
            edgeCount: 0,
            recordLimitReached: false,
            maxRecords: Number.isFinite(source.maxRecords)
                ? Math.min(COLLECTION_LIMITS.maxRecords, Math.max(0, Math.floor(source.maxRecords)))
                : COLLECTION_LIMITS.maxRecords,
            maxTopologyNodes: Number.isFinite(source.maxTopologyNodes)
                ? Math.min(COLLECTION_LIMITS.maxTopologyNodes, Math.max(1, Math.floor(source.maxTopologyNodes)))
                : COLLECTION_LIMITS.maxTopologyNodes,
            maxTopologyEdges: Number.isFinite(source.maxTopologyEdges)
                ? Math.min(COLLECTION_LIMITS.maxTopologyEdges, Math.max(0, Math.floor(source.maxTopologyEdges)))
                : COLLECTION_LIMITS.maxTopologyEdges
        };
    }

    function addOrderNode(state, key) {
        if (!state || !key || state.nodes.has(key)) return true;
        if (state.nodes.size >= state.maxTopologyNodes) {
            state.topologyLimitReached = true;
            state.indeterminate = true;
            return false;
        }
        state.nodes.add(key);
        return true;
    }

    function addOrderEdge(state, before, after) {
        if (!state || !before || !after || before === after) {
            if (state && before === after && before) state.indeterminate = true;
            return;
        }
        if (!addOrderNode(state, before) || !addOrderNode(state, after)) return;
        if (!state.edges.has(before)) state.edges.set(before, new Set());
        if (state.edges.get(before).has(after)) return;
        if (state.edgeCount >= state.maxTopologyEdges) {
            state.topologyLimitReached = true;
            state.indeterminate = true;
            return;
        }
        state.edges.get(before).add(after);
        state.edgeCount++;
    }

    function setCollectionKey(record, key) {
        Object.defineProperty(record, '__collectionKey', {
            configurable: true,
            enumerable: false,
            value: key,
            writable: true
        });
        return record;
    }

    function createRecordIndex() {
        return {
            stable: new Map(),
            alias: new Map()
        };
    }

    function addIndexValue(indexMap, value, mapKey) {
        if (!value) return;
        let keys = indexMap.get(value);
        if (!keys) {
            keys = new Set();
            indexMap.set(value, keys);
        }
        keys.add(mapKey);
    }

    function removeIndexValue(indexMap, value, mapKey) {
        if (!indexMap || !value) return;
        const keys = indexMap.get(value);
        if (!keys) return;
        keys.delete(mapKey);
        if (keys.size === 0) indexMap.delete(value);
    }

    function recordIdentityAliases(record) {
        const aliases = [];
        const occurrence = boundIdentifier(record && record.occurrenceId);
        if (occurrence.state === 'valid') {
            const bounded = boundPrefixedIdentifier('occurrence:', occurrence.value);
            if (bounded.state === 'valid') aliases.push(bounded.value);
        }
        const node = boundIdentifier(identityToken(nodeIdentityForRecord(record)));
        if (node.state === 'valid') {
            const bounded = boundPrefixedIdentifier('node:', node.value);
            if (bounded.state === 'valid') aliases.push(bounded.value);
        }
        if (record && Number.isFinite(record.order)) aliases.push(`order:${record.order}`);
        return aliases;
    }

    function indexRecord(index, mapKey, record) {
        if (!index || !record || !mapKey) return;
        const stableKey = stableKeyForRecord(record);
        if (stableKey) addIndexValue(index.stable, stableKey, mapKey);
        for (const alias of recordIdentityAliases(record)) addIndexValue(index.alias, alias, mapKey);
    }

    function unindexRecord(index, mapKey, record) {
        if (!index || !record || !mapKey) return;
        const stableKey = stableKeyForRecord(record);
        if (stableKey) removeIndexValue(index.stable, stableKey, mapKey);
        for (const alias of recordIdentityAliases(record)) removeIndexValue(index.alias, alias, mapKey);
    }

    function buildRecordIndex(collected) {
        const index = createRecordIndex();
        for (const [mapKey, record] of collected.entries()) indexRecord(index, mapKey, record);
        return index;
    }

    function mapKeyForNewRecord(collected, record) {
        const stableKey = stableKeyForRecord(record);
        let base = stableKey;
        if (!base) {
            const occurrence = occurrenceIdentity(record);
            const occurrenceKey = occurrence ? boundPrefixedIdentifier('indeterminate:', occurrence) : null;
            base = occurrenceKey?.state === 'valid'
                ? occurrenceKey.value
                : `indeterminate:observation-${record.discoverySequence}`;
        }
        if (boundIdentifier(base).state !== 'valid') base = `indeterminate:observation-${record.discoverySequence}`;
        let key = base;
        let suffix = 1;
        while (collected.has(key)) {
            const candidate = boundIdentifier(`${base}#occurrence-${suffix++}`);
            key = candidate.state === 'valid'
                ? candidate.value
                : `indeterminate:observation-${record.discoverySequence}-occurrence-${suffix}`;
        }
        return key;
    }

    function isTurnBasedKey(key) {
        return typeof key === 'string' && key.startsWith('turn:');
    }

    function isIndeterminateKey(key) {
        return typeof key === 'string' && (
            key.startsWith('indeterminate:') ||
            key.startsWith('occurrence:') ||
            key.startsWith('node:')
        );
    }

    function identityKeyStrength(key) {
        const bounded = boundIdentifier(key);
        if (bounded.state !== 'valid') return 0;
        if (bounded.value.startsWith('message:')) return 3;
        if (bounded.value.startsWith('turn:')) return 2;
        if (isIndeterminateKey(bounded.value)) return 1;
        return 0;
    }

    function identityStrengthForRecord(record) {
        const stable = stableKeyForRecord(record);
        if (stable) return identityKeyStrength(stable);
        return occurrenceIdentity(record) ? 1 : 0;
    }

    function isIdentityUpgrade(existing, candidate) {
        const existingKey = stableKeyForRecord(existing);
        const candidateKey = stableKeyForRecord(candidate);
        if (existingKey && candidateKey && existingKey === candidateKey) return false;
        const existingStrength = identityStrengthForRecord(existing);
        const candidateStrength = identityStrengthForRecord(candidate);
        // Identity strength is directional. A later observation may improve a
        // turn/occurrence key to a message key, but it may never downgrade an
        // already-established stronger identity.
        if (candidateStrength <= existingStrength) return false;
        if (candidateKey && existingKey &&
            isTurnBasedKey(existingKey) === isTurnBasedKey(candidateKey) &&
            identityKeyStrength(existingKey) === identityKeyStrength(candidateKey)) return false;
        const existingNode = nodeIdentityForRecord(existing);
        const candidateNode = nodeIdentityForRecord(candidate);
        if (existingNode !== null && existingNode !== undefined &&
            candidateNode !== null && candidateNode !== undefined) {
            return sameIdentity(existingNode, candidateNode);
        }
        if (existing.occurrenceId !== undefined && candidate.occurrenceId !== undefined) {
            return sameIdentity(existing.occurrenceId, candidate.occurrenceId);
        }
        return Number.isFinite(existing.order) && Number.isFinite(candidate.order) &&
            existing.order === candidate.order;
    }

    function identityAliasProvesSame(existing, candidate) {
        const existingKey = stableKeyForRecord(existing);
        const candidateKey = stableKeyForRecord(candidate);
        const existingNode = identityToken(nodeIdentityForRecord(existing));
        const candidateNode = identityToken(nodeIdentityForRecord(candidate));
        // Two concrete node identities are stronger than an equal ordinal.
        // When they disagree, do not fall through to the order-based alias
        // below: that would silently merge distinct mounted occurrences.
        if (existingNode && candidateNode) return existingNode === candidateNode;
        if (existing.occurrenceId !== undefined && candidate.occurrenceId !== undefined &&
            sameIdentity(existing.occurrenceId, candidate.occurrenceId)) return true;
        if (hasOverlongStableIdentity(existing) && hasOverlongStableIdentity(candidate)) return false;
        const oneIndeterminate = !existingKey || !candidateKey;
        const oneTurnBased = isTurnBasedKey(existingKey) || isTurnBasedKey(candidateKey);
        return (oneIndeterminate || oneTurnBased) &&
            Number.isFinite(existing.order) && Number.isFinite(candidate.order) &&
            existing.order === candidate.order;
    }

    function findMatchingRecords(collected, candidate, index, maxMatches) {
        const stableKey = stableKeyForRecord(candidate);
        const possibleKeys = new Set();
        const matchLimit = Number.isFinite(maxMatches)
            ? Math.min(COLLECTION_LIMITS.maxIdentityMatches, Math.max(1, Math.floor(maxMatches)))
            : COLLECTION_LIMITS.maxIdentityMatches;
        let truncated = false;
        const addPossible = mapKey => {
            if (possibleKeys.has(mapKey)) return;
            if (possibleKeys.size >= matchLimit) {
                truncated = true;
                return;
            }
            possibleKeys.add(mapKey);
        };
        if (stableKey && index && index.stable.has(stableKey)) {
            for (const mapKey of index.stable.get(stableKey)) addPossible(mapKey);
        }
        if (index) {
            for (const alias of recordIdentityAliases(candidate)) {
                for (const mapKey of index.alias.get(alias) || []) addPossible(mapKey);
            }
        } else {
            for (const [mapKey, existing] of collected.entries()) {
                const sameStable = stableKey && stableKeyForRecord(existing) === stableKey;
                const sameIndeterminate = !stableKey && !stableKeyForRecord(existing) &&
                    occurrenceIdentity(candidate) && occurrenceIdentity(existing) === occurrenceIdentity(candidate) &&
                    !(hasOverlongStableIdentity(existing) && hasOverlongStableIdentity(candidate));
                const upgrade = isIdentityUpgrade(existing, candidate);
                const aliasMatch = identityAliasProvesSame(existing, candidate);
                if (sameStable || sameIndeterminate || upgrade || aliasMatch) possibleKeys.add(mapKey);
            }
        }
        const matches = [];
        for (const mapKey of possibleKeys) {
            const existing = collected.get(mapKey);
            if (!existing) continue;
            const sameStable = stableKey && stableKeyForRecord(existing) === stableKey;
            const sameIndeterminate = !stableKey && !stableKeyForRecord(existing) &&
                occurrenceIdentity(candidate) && occurrenceIdentity(existing) === occurrenceIdentity(candidate) &&
                !(hasOverlongStableIdentity(existing) && hasOverlongStableIdentity(candidate));
            const upgrade = isIdentityUpgrade(existing, candidate);
            const aliasMatch = identityAliasProvesSame(existing, candidate);
            if (sameStable || sameIndeterminate || upgrade || aliasMatch) {
                matches.push({ mapKey, existing, upgrade: upgrade || aliasMatch });
            }
        }
        if (truncated) matches.truncated = true;
        return matches;
    }

    function orderProvesDistinct(existing, candidate) {
        return Number.isFinite(existing?.order) && Number.isFinite(candidate?.order) && existing.order !== candidate.order;
    }

    function findNodeIdentityConflict(collected, candidate) {
        if (!collected || !candidate) return null;
        for (const existing of collected.values()) {
            if (!nodeIdentitiesConflict(existing, candidate)) continue;
            const sameStable = stableKeyForRecord(existing) && stableKeyForRecord(candidate) &&
                stableKeyForRecord(existing) === stableKeyForRecord(candidate);
            const sameOrder = Number.isFinite(existing.order) && Number.isFinite(candidate.order) &&
                existing.order === candidate.order;
            if (sameStable || sameOrder) return existing;
        }
        return null;
    }

    function addConflictWarning(warnings, key, conflicts, action) {
        addWarning(warnings,
            `Conflicting ChatGPT turn identity/snapshot for ${key || 'indeterminate occurrence'} (${conflicts.join(', ')}); ${action}. Capture is partial.`);
    }

    function replaceOrderKey(orderState, previousKey, nextKey) {
        if (!orderState || !previousKey || !nextKey || previousKey === nextKey) return;
        if (orderState.nodes && orderState.nodes.delete(previousKey)) orderState.nodes.add(nextKey);
        if (orderState.edges && orderState.edges.has(previousKey)) {
            const outgoing = orderState.edges.get(previousKey);
            orderState.edges.delete(previousKey);
            if (!orderState.edges.has(nextKey)) orderState.edges.set(nextKey, new Set());
            for (const after of outgoing) orderState.edges.get(nextKey).add(after === previousKey ? nextKey : after);
        }
        if (orderState.edges) {
            for (const [before, afters] of orderState.edges.entries()) {
                if (afters.delete(previousKey)) afters.add(nextKey);
                if (before === previousKey) orderState.edges.set(nextKey, afters);
            }
        }
    }

    function preferredCollectionKey(mapKey, existing, candidate) {
        const existingStable = stableKeyForRecord(existing);
        const candidateStable = stableKeyForRecord(candidate);
        if (candidateStable && (!existingStable || isIdentityUpgrade(existing, candidate))) return candidateStable;
        return mapKey;
    }

    function preferredStableKey(existing, candidate) {
        const existingStable = stableKeyForRecord(existing);
        const candidateStable = stableKeyForRecord(candidate);
        return candidateStable && (!existingStable || isIdentityUpgrade(existing, candidate))
            ? candidateStable
            : (existingStable || candidateStable || null);
    }

    function collisionSafeTargetKey(collected, sourceKey, targetKey, candidate, warnings, orderState, limitState) {
        if (!targetKey || targetKey === sourceKey) return targetKey;
        const source = sourceKey ? collected.get(sourceKey) : null;
        let owner = collected.get(targetKey);
        if (!owner) {
            for (const [mapKey, record] of collected.entries()) {
                if (mapKey === sourceKey || record === source) continue;
                if (stableKeyForRecord(record) === targetKey) {
                    owner = record;
                    break;
                }
            }
        }
        // Resolve ownership before any rekey. A candidate's stronger key is
        // not permission to steal a key already held by another occurrence.
        if (!owner || owner === source) return targetKey;
        if (limitState) limitState.ambiguousIdentity = true;
        if (orderState) orderState.indeterminate = true;
        addConflictWarning(
            warnings,
            stableKeyForRecord(candidate) || targetKey,
            ['stronger stable key already owned by a distinct record'],
            'the upgrade was retained under a unique internal key so the existing owner survives'
        );
        return mapKeyForNewRecord(collected, candidate);
    }

    function noteRecordRetentionLimits(record, warnings, limitState, limits) {
        if (!record || !limitState) return;
        const effective = limits || COLLECTION_LIMITS;
        if (record.imageLimitReached) {
            limitState.imageLimitReached = true;
            limitState.imageTruncatedCount = Math.max(
                limitState.imageTruncatedCount || 0,
                record.imageTruncatedCount || 0
            );
            addWarning(warnings,
                `ChatGPT image retention limit reached (${effective.maxImagesPerRecord}); additional image observations were not retained. Capture is partial.`);
        }
        if (record.hydrationObservationInputTruncated) {
            limitState.hydrationHistoryTruncated = true;
            limitState.hydrationHistoryTruncatedCount = Math.max(
                limitState.hydrationHistoryTruncatedCount || 0,
                record.hydrationObservationTruncatedCount || 0
            );
            addWarning(warnings,
                `ChatGPT hydration observation input exceeded its retained limit (${effective.maxHydrationObservations}); older observations were not processed. Capture is partial.`);
        }
        if (record.conflictSnapshotLimitReached) {
            limitState.conflictSnapshotLimitReached = true;
            limitState.conflictSnapshotTruncatedCount = Math.max(
                limitState.conflictSnapshotTruncatedCount || 0,
                record.conflictSnapshotTruncatedCount || 0
            );
            addWarning(warnings,
                `ChatGPT conflict snapshot limit reached (${effective.maxConflictSnapshots}); older conflict snapshots were not retained. Capture is partial.`);
        }
        if (record.textLimitReached) {
            limitState.textLimitReached = true;
            limitState.textTruncatedCount = Math.max(
                limitState.textTruncatedCount || 0,
                record.textTruncatedCount || 0
            );
            addWarning(warnings,
                `ChatGPT text retention limit reached (${effective.maxTextCharsPerRecord} characters per record); over-limit text was truncated. Capture is partial.`);
        }
        if (record.domAttributeLimitReached) {
            limitState.domAttributeLimitReached = true;
            limitState.domAttributeTruncatedCount = Math.max(
                limitState.domAttributeTruncatedCount || 0,
                record.domAttributeTruncatedCount || 0
            );
            addWarning(warnings,
                `ChatGPT page-controlled DOM attributes exceeded ${effective.maxDomAttributeChars} characters; over-limit attributes were omitted. Capture is partial.`);
        }
    }

    function mergeMountedWindow(collected, records, warnings, orderState, options) {
        const settings = options || {};
        const recordIndex = settings.index || buildRecordIndex(collected);
        const limitState = settings.limitState || {};
        const maxRecords = Number.isFinite(settings.maxRecords)
            ? Math.min(COLLECTION_LIMITS.maxRecords, Math.max(0, Math.floor(settings.maxRecords)))
            : COLLECTION_LIMITS.maxRecords;
        const maxWindowRecords = Number.isFinite(settings.maxWindowRecords)
            ? Math.min(COLLECTION_LIMITS.maxWindowRecords, Math.max(1, Math.floor(settings.maxWindowRecords)))
            : COLLECTION_LIMITS.maxWindowRecords;
        const maxIdentityMatches = Number.isFinite(settings.maxIdentityMatches)
            ? Math.min(COLLECTION_LIMITS.maxIdentityMatches, Math.max(1, Math.floor(settings.maxIdentityMatches)))
            : COLLECTION_LIMITS.maxIdentityMatches;
        const maxHydrationObservations = Number.isFinite(settings.maxHydrationObservations)
            ? Math.min(COLLECTION_LIMITS.maxHydrationObservations, Math.max(1, Math.floor(settings.maxHydrationObservations)))
            : COLLECTION_LIMITS.maxHydrationObservations;
        const maxImagesPerRecord = Number.isFinite(settings.maxImagesPerRecord)
            ? Math.min(COLLECTION_LIMITS.maxImagesPerRecord, Math.max(1, Math.floor(settings.maxImagesPerRecord)))
            : COLLECTION_LIMITS.maxImagesPerRecord;
        const maxConflictSnapshots = Number.isFinite(settings.maxConflictSnapshots)
            ? Math.min(COLLECTION_LIMITS.maxConflictSnapshots, Math.max(1, Math.floor(settings.maxConflictSnapshots)))
            : COLLECTION_LIMITS.maxConflictSnapshots;
        const maxTextCharsPerRecord = Number.isFinite(settings.maxTextCharsPerRecord)
            ? Math.min(COLLECTION_LIMITS.maxTextCharsPerRecord, Math.max(1, Math.floor(settings.maxTextCharsPerRecord)))
            : COLLECTION_LIMITS.maxTextCharsPerRecord;
        const maxDomAttributeChars = Number.isFinite(settings.maxDomAttributeChars)
            ? Math.min(COLLECTION_LIMITS.maxDomAttributeChars, Math.max(1, Math.floor(settings.maxDomAttributeChars)))
            : COLLECTION_LIMITS.maxDomAttributeChars;
        let added = 0;
        const resolvedKeys = [];
        const allInputRecords = Array.isArray(records) ? records : [];
        const inputRecords = allInputRecords.slice(0, maxWindowRecords);
        if (allInputRecords.length > maxWindowRecords) {
            limitState.windowRecordLimitReached = true;
            addWarning(warnings, `ChatGPT window record limit reached (${maxWindowRecords}); additional observations were not normalized. Capture is partial.`);
        }
        if (maxRecords === 0) {
            const hadRecords = collected.size > 0 || allInputRecords.length > 0;
            if (collected.size > 0) collected.clear();
            if (hadRecords) {
                limitState.recordLimitReached = true;
                addWarning(warnings,
                    'ChatGPT record limit reached (0); no turns were retained. Capture is partial.');
            }
            return 0;
        }
        for (let index = 0; index < inputRecords.length; index++) {
            if (typeof settings.shouldContinue === 'function' && !settings.shouldContinue()) {
                limitState.workLimitReached = true;
                addWarning(warnings, 'ChatGPT capture work reached its time bound during record merging; capture is partial.');
                break;
            }
            const normalized = normalizeRecord(inputRecords[index], collected.size + index, {
                maxImagesPerRecord,
                maxHydrationObservations,
                maxConflictSnapshots,
                maxTextCharsPerRecord,
                maxDomAttributeChars
            });
            if (!normalized) {
                addWarning(warnings, 'A mounted ChatGPT turn could not be read; capture may be partial.');
                continue;
            }
            noteRecordRetentionLimits(normalized, warnings, limitState, {
                maxImagesPerRecord,
                maxHydrationObservations,
                maxConflictSnapshots,
                maxTextCharsPerRecord,
                maxDomAttributeChars
            });
            if (normalized.identityOverflow) {
                limitState.identityOverflow = true;
                addWarning(warnings,
                    'A ChatGPT turn had an overlong identifier (>8 KiB), including a possible prefixed final stable key; the bounded identity was omitted or retained indeterminately. Capture is partial.');
            }
            if (normalized.imageIdentifierOverflow || normalized.imageIdentityOverflow) {
                limitState.imageIdentifierOverflow = true;
                addWarning(warnings,
                    'A ChatGPT image URL/file identifier exceeded the bounded limit (>8 KiB); the over-limit field was omitted. Capture is partial.');
            }
            const matches = findMatchingRecords(collected, normalized, recordIndex, maxIdentityMatches);
            if (matches.truncated) {
                limitState.identityMatchLimitReached = true;
                addWarning(warnings, `ChatGPT identity matching limit reached (${maxIdentityMatches}); evidence was kept separate conservatively. Capture is partial.`);
            }
            if (matches.length > 1) {
                addWarning(warnings, 'Multiple ChatGPT records matched one identity upgrade; evidence was merged conservatively. Capture is partial.');
                if (limitState) limitState.ambiguousIdentity = true;
            }
            const upgradeMatch = matches.find(match => match.upgrade);
            const compatibleUpgrade = matches.find(match => match.upgrade &&
                snapshotConflicts(match.existing, normalized).length === 0);
            const compatible = compatibleUpgrade || (!upgradeMatch
                ? matches.find(match => snapshotConflicts(match.existing, normalized).length === 0)
                : null);
            if (compatible) {
                const preferredKey = preferredCollectionKey(compatible.mapKey, compatible.existing, normalized);
                const targetKey = collisionSafeTargetKey(
                    collected,
                    compatible.mapKey,
                    preferredKey,
                    normalized,
                    warnings,
                    orderState,
                    limitState
                );
                const merged = mergeRecordFields(compatible.existing, normalized, warnings, {
                    mapKey: targetKey,
                    maxHydrationObservations,
                    maxImagesPerRecord,
                    maxConflictSnapshots,
                    limitState
                });
                unindexRecord(recordIndex, compatible.mapKey, compatible.existing);
                if (targetKey !== compatible.mapKey) {
                    collected.delete(compatible.mapKey);
                    replaceOrderKey(orderState, compatible.mapKey, targetKey);
                }
                setCollectionKey(merged, targetKey);
                collected.set(targetKey, merged);
                indexRecord(recordIndex, targetKey, merged);
                resolvedKeys.push(targetKey);
                continue;
            }

            if (matches.length === 0) {
                const nodeConflict = findNodeIdentityConflict(collected, normalized);
                if (nodeConflict) {
                    limitState.ambiguousIdentity = true;
                    if (orderState) orderState.indeterminate = true;
                    addConflictWarning(warnings,
                        stableKeyForRecord(nodeConflict) || stableKeyForRecord(normalized),
                        ['node identity'],
                        'distinct node identities were retained conservatively');
                }
                if (collected.size >= maxRecords) {
                    limitState.recordLimitReached = true;
                    addWarning(warnings, `ChatGPT record limit reached (${maxRecords}); additional turns were not retained. Capture is partial.`);
                    continue;
                }
                const mapKey = mapKeyForNewRecord(collected, normalized);
                const hydrationHistory = mergeHydrationObservations(null, normalized, warnings, {
                    maxHydrationObservations,
                    maxImagesPerRecord,
                    maxConflictSnapshots,
                    limitState
                });
                normalized.hydrationObservations = hydrationHistory.observations;
                normalized.hydrationObservationCount = hydrationHistory.count;
                normalized.historyCount = hydrationHistory.count;
                normalized.hydrationHistoryTruncated = hydrationHistory.truncated;
                normalized.historyTruncated = hydrationHistory.truncated;
                normalized.hydrationObservationInputCount = hydrationHistory.inputCount;
                normalized.hydrationObservationTruncatedCount = hydrationHistory.truncatedCount;
                setCollectionKey(normalized, mapKey);
                collected.set(mapKey, normalized);
                indexRecord(recordIndex, mapKey, normalized);
                resolvedKeys.push(mapKey);
                added++;
                if (!stableKeyForRecord(normalized)) {
                    addWarning(warnings,
                        normalized.identityState === 'overlong'
                            ? 'A mounted ChatGPT turn had an overlong identifier (>8 KiB); it was retained as an indeterminate occurrence without truncation.'
                            : 'A mounted ChatGPT turn had no stable identity; it was retained as an indeterminate occurrence. Capture is partial.');
                }
                continue;
            }

            const reference = upgradeMatch || matches[0];
            const conflicts = snapshotConflicts(reference.existing, normalized);
            if (orderProvesDistinct(reference.existing, normalized)) {
                if (collected.size >= maxRecords) {
                    limitState.recordLimitReached = true;
                    addWarning(warnings, `ChatGPT record limit reached (${maxRecords}); conflicting ordered turns were not retained. Capture is partial.`);
                    continue;
                }
                const mapKey = mapKeyForNewRecord(collected, normalized);
                normalized.stableKey = stableKeyForRecord(normalized) || stableKeyForRecord(reference.existing);
                normalized.key = mapKey;
                normalized.occurrenceId = normalized.occurrenceId || `ordered-${normalized.order}`;
                const hydrationHistory = mergeHydrationObservations(null, normalized, warnings, {
                    maxHydrationObservations,
                    maxImagesPerRecord,
                    maxConflictSnapshots,
                    limitState
                });
                normalized.hydrationObservations = hydrationHistory.observations;
                normalized.hydrationObservationCount = hydrationHistory.count;
                normalized.historyCount = hydrationHistory.count;
                normalized.hydrationHistoryTruncated = hydrationHistory.truncated;
                normalized.historyTruncated = hydrationHistory.truncated;
                normalized.hydrationObservationInputCount = hydrationHistory.inputCount;
                normalized.hydrationObservationTruncatedCount = hydrationHistory.truncatedCount;
                setCollectionKey(normalized, mapKey);
                collected.set(mapKey, normalized);
                indexRecord(recordIndex, mapKey, normalized);
                resolvedKeys.push(mapKey);
                added++;
                addConflictWarning(warnings, stableKeyForRecord(reference.existing), conflicts,
                    'distinct ordered occurrences were retained');
                continue;
            }

            const preferCandidate = evidenceScore(normalized) > evidenceScore(reference.existing);
            const winner = preferCandidate ? normalized : reference.existing;
            const loser = preferCandidate ? reference.existing : normalized;
            const preferredKey = preferredCollectionKey(reference.mapKey, reference.existing, normalized);
            const targetKey = collisionSafeTargetKey(
                collected,
                reference.mapKey,
                preferredKey,
                normalized,
                warnings,
                orderState,
                limitState
            );
            const merged = mergeRecordFields(reference.existing, normalized, warnings, {
                mapKey: targetKey,
                preferCandidate,
                preserveContent: true,
                maxHydrationObservations,
                maxImagesPerRecord,
                maxConflictSnapshots,
                limitState
            });
            const conflictHistory = mergeConflictSnapshots(
                reference.existing.conflictSnapshots,
                normalized.conflictSnapshots,
                warnings,
                Object.assign({}, settings, {
                    maxConflictSnapshots,
                    maxImagesPerRecord,
                    limitState,
                    additionalConflictSnapshots: [conflictSummary(loser, {
                        maxImagesPerRecord,
                        limitState
                    })]
                })
            );
            merged.conflictSnapshots = conflictHistory.snapshots;
            merged.conflictSnapshotLimitReached = Boolean(
                reference.existing.conflictSnapshotLimitReached ||
                normalized.conflictSnapshotLimitReached ||
                conflictHistory.truncated
            );
            merged.conflictSnapshotTruncatedCount = Math.max(
                reference.existing.conflictSnapshotTruncatedCount || 0,
                normalized.conflictSnapshotTruncatedCount || 0,
                conflictHistory.truncatedCount
            );
            merged.key = targetKey;
            merged.stableKey = preferredStableKey(reference.existing, normalized);
            unindexRecord(recordIndex, reference.mapKey, reference.existing);
            if (targetKey !== reference.mapKey) {
                collected.delete(reference.mapKey);
                replaceOrderKey(orderState, reference.mapKey, targetKey);
            }
            setCollectionKey(merged, targetKey);
            collected.set(targetKey, merged);
            indexRecord(recordIndex, targetKey, merged);
            resolvedKeys.push(targetKey);
            addConflictWarning(warnings, stableKeyForRecord(reference.existing), conflicts,
                `the higher-scoring snapshot (${winner === normalized ? 'later' : 'earlier'} evidence) was retained with conflict evidence`);
        }

        if (orderState) {
            for (const key of resolvedKeys) addOrderNode(orderState, key);
            for (let index = 1; index < resolvedKeys.length; index++) {
                addOrderEdge(orderState, resolvedKeys[index - 1], resolvedKeys[index]);
            }
        }
        return added;
    }

    function fallbackRecordComparator(a, b) {
        const aOrder = Number.isFinite(a.order) ? a.order : null;
        const bOrder = Number.isFinite(b.order) ? b.order : null;
        if (aOrder !== null && bOrder !== null && aOrder !== bOrder) return aOrder - bOrder;
        if (aOrder !== null && bOrder === null) return -1;
        if (aOrder === null && bOrder !== null) return 1;
        const aDiscovery = Number.isFinite(a.discoverySequence) ? a.discoverySequence : Number.MAX_SAFE_INTEGER;
        const bDiscovery = Number.isFinite(b.discoverySequence) ? b.discoverySequence : Number.MAX_SAFE_INTEGER;
        if (aDiscovery !== bDiscovery) return aDiscovery - bDiscovery;
        return String(a.key || a.stableKey || '').localeCompare(String(b.key || b.stableKey || ''));
    }

    function sortCollectedTurns(records, orderState, options) {
        const state = orderState || createOrderState(options || COLLECTION_LIMITS);
        const requestedMaxRecords = Number.isFinite(options?.maxRecords)
            ? options.maxRecords
            : (Number.isFinite(state.maxRecords) ? state.maxRecords : COLLECTION_LIMITS.maxRecords);
        const maxRecords = Math.min(
            COLLECTION_LIMITS.maxRecords,
            Math.max(0, Math.floor(requestedMaxRecords))
        );
        const input = Array.isArray(records) ? records : [];
        const source = input.slice(0, maxRecords);
        if (input.length > maxRecords || requestedMaxRecords > COLLECTION_LIMITS.maxRecords) {
            state.recordLimitReached = true;
            state.indeterminate = true;
        }
        state.maxRecords = maxRecords;
        if (maxRecords === 0) return [];
        if (source.length < 2) return source;
        const byKey = new Map();
        const keyForIndex = [];
        for (let index = 0; index < source.length; index++) {
            const record = source[index];
            const base = record.__collectionKey || record.key || record.stableKey || `record-${index}`;
            let key = base;
            let suffix = 1;
            while (byKey.has(key)) key = `${base}#sort-${suffix++}`;
            keyForIndex[index] = key;
            byKey.set(key, record);
        }
        const edges = new Map();
        const indegree = new Map();
        for (const key of byKey.keys()) {
            edges.set(key, new Set());
            indegree.set(key, 0);
        }
        let edgeCount = 0;
        const maxEdges = Number.isFinite(state.maxTopologyEdges)
            ? state.maxTopologyEdges
            : COLLECTION_LIMITS.maxTopologyEdges;
        const addEdge = (before, after) => {
            if (!byKey.has(before) || !byKey.has(after) || before === after) return;
            if (edges.get(before).has(after)) return;
            if (edgeCount >= maxEdges) {
                state.topologyLimitReached = true;
                state.indeterminate = true;
                return;
            }
            edges.get(before).add(after);
            indegree.set(after, indegree.get(after) + 1);
            edgeCount++;
        };
        if (state.edges) {
            for (const [before, afters] of state.edges.entries()) {
                for (const after of afters) addEdge(before, after);
            }
        }

        // Parsed turn ordinals provide direct chronological constraints without
        // comparing every pair of records. Equal ordinals remain ambiguous.
        const orderGroups = new Map();
        for (let index = 0; index < source.length; index++) {
            const order = source[index].order;
            if (!Number.isFinite(order)) continue;
            if (!orderGroups.has(order)) orderGroups.set(order, []);
            orderGroups.get(order).push(keyForIndex[index]);
        }
        const orderedGroups = Array.from(orderGroups.entries()).sort((a, b) => a[0] - b[0]);
        let previousGroup = null;
        for (const [, group] of orderedGroups) {
            if (group.length > 1) state.indeterminate = true;
            if (previousGroup) {
                for (const before of previousGroup) {
                    if (state.topologyLimitReached) break;
                    for (const after of group) {
                        if (state.topologyLimitReached) break;
                        addEdge(before, after);
                    }
                }
            }
            previousGroup = group;
        }

        const recordKey = new Map();
        for (let index = 0; index < source.length; index++) recordKey.set(source[index], keyForIndex[index]);
        const compareReady = (left, right) => {
            const result = fallbackRecordComparator(left, right);
            if (result !== 0) return result;
            return String(recordKey.get(left)).localeCompare(String(recordKey.get(right)));
        };
        const ready = [];
        const heapPush = record => {
            ready.push(record);
            let index = ready.length - 1;
            while (index > 0) {
                const parent = Math.floor((index - 1) / 2);
                if (compareReady(ready[parent], ready[index]) <= 0) break;
                [ready[parent], ready[index]] = [ready[index], ready[parent]];
                index = parent;
            }
        };
        const heapPop = () => {
            if (ready.length === 0) return null;
            const result = ready[0];
            const last = ready.pop();
            if (ready.length > 0) {
                ready[0] = last;
                let index = 0;
                while (true) {
                    const left = index * 2 + 1;
                    const right = left + 1;
                    let smallest = index;
                    if (left < ready.length && compareReady(ready[left], ready[smallest]) < 0) smallest = left;
                    if (right < ready.length && compareReady(ready[right], ready[smallest]) < 0) smallest = right;
                    if (smallest === index) break;
                    [ready[index], ready[smallest]] = [ready[smallest], ready[index]];
                    index = smallest;
                }
            }
            return result;
        };
        for (const [key, degree] of indegree.entries()) {
            if (degree === 0) heapPush(byKey.get(key));
        }
        const sorted = [];
        while (ready.length) {
            if (ready.length > 1) state.indeterminate = true;
            const next = heapPop();
            const nextKey = recordKey.get(next);
            sorted.push(next);
            for (const after of edges.get(nextKey) || []) {
                indegree.set(after, indegree.get(after) - 1);
                if (indegree.get(after) === 0) heapPush(byKey.get(after));
            }
        }
        if (sorted.length !== source.length) {
            state.indeterminate = true;
            return source.slice().sort(fallbackRecordComparator);
        }
        return sorted;
    }

    function safeSignatureIdentity(record, fallbackIndex) {
        const discriminator = Number.isSafeInteger(record?.discoverySequence)
            ? record.discoverySequence
            : fallbackIndex;
        const overlongSignature = () => `overlong-identifier:${discriminator}`;
        if (record?.identityState === 'overlong') return overlongSignature();
        for (const candidate of [record?.stableKey, record?.key, record?.occurrenceId]) {
            const bounded = boundIdentifier(candidate);
            if (bounded.state === 'valid') return bounded.value;
            if (bounded.state === 'overlong') return overlongSignature();
        }
        return null;
    }

    function observableSignature(records, options) {
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const boundSignatureText = (value, maximum) => {
            const bounded = boundedTextValue(value, Number.isFinite(maximum)
                ? maximum
                : limits.maxTextCharsPerRecord);
            if (bounded.truncated && settings.limitState) {
                settings.limitState.textLimitReached = true;
                settings.limitState.textTruncatedCount = Math.max(
                    settings.limitState.textTruncatedCount || 0,
                    bounded.truncatedCount || 1
                );
            }
            return bounded.value;
        };
        return JSON.stringify((records || []).map((record, recordIndex) => ({
            key: safeSignatureIdentity(record, recordIndex),
            order: Number.isFinite(record.order) ? record.order : null,
            role: boundSignatureText(record.role || '', limits.maxDomAttributeChars),
            content: comparableCodeFormatting(boundSignatureText(record.content || '', limits.maxTextCharsPerRecord)),
            thinking: record.thinking === null || record.thinking === undefined
                ? null
                : comparableCodeFormatting(boundSignatureText(record.thinking, limits.maxTextCharsPerRecord)),
            pending: settings.evidenceOnly ? undefined : pendingObservation(record),
            hydrationState: settings.evidenceOnly ? undefined : boundSignatureText(record.hydrationState || '', limits.maxDomAttributeChars) || null,
            captureStatus: settings.evidenceOnly ? undefined : boundSignatureText(record.captureStatus || '', limits.maxDomAttributeChars) || null,
            images: (record.images || []).map((image, imageIndex) => {
                const normalized = normalizeImageMetadata(image, `${recordIndex}:${imageIndex}`);
                return {
                    identity: imageIdentity(normalized.value),
                    value: normalized.value
                };
            }),
            source: cloneMetadata(record.source || null),
            sourceMetadata: cloneMetadata(record.sourceMetadata || null),
            metadata: cloneMetadata(record.metadata || null)
        })));
    }

    /**
     * Pure orchestration seam for a moving virtualized window. The adapter owns
     * DOM reads/writes; the collector owns bounds, direction, merging, and the
     * truthful completeness contract.
     */
    function normalizeRestorationResult(result, originalState, captureSucceeded) {
        const normalized = result && typeof result === 'object'
            ? Object.assign({}, result)
            : { restored: false, reason: 'restoration-result-unavailable' };
        if (!captureSucceeded || !originalState) {
            return Object.assign(normalized, {
                restored: false,
                verified: false,
                reason: 'original-state-unavailable'
            });
        }
        if (originalState.atBottom) {
            if (normalized.restored !== true || normalized.method !== 'bottom-anchor' || normalized.verified !== true) {
                return Object.assign(normalized, {
                    restored: false,
                    verified: false,
                    method: normalized.method || 'bottom-anchor',
                    reason: normalized.reason || 'bottom-anchor-not-verified'
                });
            }
            return Object.assign(normalized, { restored: true, verified: true, method: 'bottom-anchor' });
        }
        if (!originalState.anchorKey || normalized.restored !== true || normalized.method !== 'turn-anchor' || normalized.verified !== true) {
            return Object.assign(normalized, {
                restored: false,
                verified: false,
                reason: normalized.reason || 'anchor-restoration-not-verified'
            });
        }
        return Object.assign(normalized, { restored: true, verified: true, method: 'turn-anchor' });
    }

    async function collectVirtualizedTurns(adapter, overrides) {
        const limits = normalizeCollectionLimits(overrides);
        const requestedBoundaryStablePasses = Number(overrides?.boundaryStablePasses);
        const boundaryStablePassesInvalid = Number.isFinite(requestedBoundaryStablePasses) &&
            requestedBoundaryStablePasses <= 0;
        const collected = new Map();
        const warnings = new Set();
        const orderState = createOrderState(limits);
        const recordIndex = createRecordIndex();
        let unstableEmptyWindowObserved = false;
        const traversalRows = [];
        let traversalRowsOmitted = 0;
        const limitState = {
            recordLimitReached: false,
            windowRecordLimitReached: false,
            ambiguousIdentity: false,
            identityMatchLimitReached: false,
            workLimitReached: false,
            hydrationHistoryTruncated: false,
            hydrationHistoryTruncatedCount: 0,
            hydrationUnstable: false,
            emptyWindowGapDetected: false,
            identityOverflow: false,
            imageIdentifierOverflow: false,
            imageLimitReached: false,
            imageTruncatedCount: 0,
            textLimitReached: false,
            textTruncatedCount: 0,
            domAttributeLimitReached: false,
            domAttributeTruncatedCount: 0,
            conflictSnapshotLimitReached: false,
            conflictSnapshotTruncatedCount: 0,
            boundaryProofInvalidated: false,
            activeContainerMembershipUnverified: false,
            activeSurfaceAmbiguous: false,
            currentSurfaceChanged: false,
            rootChanged: false,
            domScanLimitReached: false,
            scanIncomplete: false,
            domDepthLimitReached: false,
            domCandidateLimitReached: false,
            domDeadlineReached: false,
            domTokenLimitReached: false,
            domTokenInputLimitReached: false,
            domTokenCountLimitReached: false,
            domTokenLengthLimitReached: false,
            domTokenWorkLimitReached: false,
            domScannedNodes: 0
        };
        const now = () => {
            const value = typeof adapter.now === 'function' ? Number(adapter.now()) : Date.now();
            return Number.isFinite(value) ? value : Date.now();
        };
        const wait = ms => typeof adapter.wait === 'function' ? adapter.wait(ms) : sleep(ms);
        const startedAt = Number.isFinite(Number(overrides?.startedAt))
            ? Number(overrides.startedAt)
            : now();
        const wallStartedAt = Number.isFinite(Number(overrides?.wallStartedAt))
            ? Number(overrides.wallStartedAt)
            : Date.now();
        let originalState = null;
        let captureSucceeded = false;
        let discoverySequence = 0;
        let iterations = 0;
        let timedOut = false;
        let nonIdleTimeoutObserved = false;
        let iterationBoundReached = false;
        let topReached = false;
        let bottomReached = false;
        let safeUnverifiedUpwardExit = false;
        let restoration = { restored: false, reason: 'not-attempted', verified: false };
        let scrollContainerReplaced = false;
        let nonemptyWindowObserved = false;

        function inspectAdapterState() {
            if (!adapter || typeof adapter.getScrollContainerStatus !== 'function') return;
            let status;
            try {
                status = adapter.getScrollContainerStatus();
            } catch (error) {
                return;
            }
            if (!status) return;
            if (status.replaced) {
                if (!scrollContainerReplaced) {
                    collected.clear();
                    nonemptyWindowObserved = false;
                }
                scrollContainerReplaced = true;
            }
            if (status.currentSurfaceChanged) {
                if (!limitState.currentSurfaceChanged) {
                    collected.clear();
                    nonemptyWindowObserved = false;
                }
                limitState.currentSurfaceChanged = true;
            }
            if (status.rootChanged) {
                if (!limitState.rootChanged) {
                    collected.clear();
                    nonemptyWindowObserved = false;
                }
                limitState.rootChanged = true;
                limitState.currentSurfaceChanged = true;
            }
            if (status.activeSurfaceAmbiguous || status.scopeAmbiguous) {
                limitState.activeSurfaceAmbiguous = true;
            }
            if (status.activeContainerMembershipUnverified) {
                limitState.activeContainerMembershipUnverified = true;
            }
            if (status.domDeadlineReached || status.scopeTimedOut) {
                limitState.domDeadlineReached = true;
                limitState.workLimitReached = true;
                timedOut = true;
                nonIdleTimeoutObserved = true;
            }
            if (status.domScanLimitReached) limitState.domScanLimitReached = true;
            if (status.scanIncomplete || status.scopeScanTruncated) limitState.scanIncomplete = true;
            if (status.domDepthLimitReached || status.scopeDepthCapped) limitState.domDepthLimitReached = true;
            if (status.domCandidateLimitReached || status.scopeCandidateCapped) limitState.domCandidateLimitReached = true;
            if (status.domTokenLimitReached) limitState.domTokenLimitReached = true;
            if (status.domTokenInputLimitReached) limitState.domTokenInputLimitReached = true;
            if (status.domTokenCountLimitReached) limitState.domTokenCountLimitReached = true;
            if (status.domTokenLengthLimitReached) limitState.domTokenLengthLimitReached = true;
            if (status.domTokenWorkLimitReached) limitState.domTokenWorkLimitReached = true;
            if (status.domAttributeLimitReached) limitState.domAttributeLimitReached = true;
            if (Number.isFinite(status.domAttributeTruncatedCount)) {
                limitState.domAttributeTruncatedCount = Math.max(
                    limitState.domAttributeTruncatedCount,
                    status.domAttributeTruncatedCount
                );
            }
            if (status.textLimitReached) limitState.textLimitReached = true;
            if (Number.isFinite(status.textTruncatedCount)) {
                limitState.textTruncatedCount = Math.max(
                    limitState.textTruncatedCount,
                    status.textTruncatedCount
                );
            }
            if (Number.isFinite(status.domScannedNodes)) {
                limitState.domScannedNodes = Math.max(limitState.domScannedNodes, status.domScannedNodes);
            }
        }

        function inspectDomSummary(summary) {
            if (!summary) return;
            if (summary.nodeCapped) limitState.domScanLimitReached = true;
            if (summary.candidateCapped) limitState.domCandidateLimitReached = true;
            if (summary.truncated) limitState.scanIncomplete = true;
            if (summary.depthCapped) limitState.domDepthLimitReached = true;
            if (summary.timedOut) {
                limitState.domDeadlineReached = true;
                limitState.workLimitReached = true;
                timedOut = true;
                nonIdleTimeoutObserved = true;
            }
            if (summary.tokenLimitReached) limitState.domTokenLimitReached = true;
            if (summary.tokenInputCapped) limitState.domTokenInputLimitReached = true;
            if (summary.tokenCountCapped) limitState.domTokenCountLimitReached = true;
            if (summary.tokenLengthCapped) limitState.domTokenLengthLimitReached = true;
            if (summary.tokenWorkCapped) limitState.domTokenWorkLimitReached = true;
            if (summary.attributeLimitReached) limitState.domAttributeLimitReached = true;
            if (Number.isFinite(summary.attributeTruncatedCount)) {
                limitState.domAttributeTruncatedCount = Math.max(
                    limitState.domAttributeTruncatedCount,
                    summary.attributeTruncatedCount
                );
            }
            if (summary.textLimitReached) limitState.textLimitReached = true;
            if (Number.isFinite(summary.textTruncatedCount)) {
                limitState.textTruncatedCount = Math.max(
                    limitState.textTruncatedCount,
                    summary.textTruncatedCount
                );
            }
            if (Number.isFinite(summary.scannedNodes)) {
                limitState.domScannedNodes = Math.max(limitState.domScannedNodes, summary.scannedNodes);
            }
        }

        function elapsed() {
            return Math.max(0, now() - startedAt, Date.now() - wallStartedAt);
        }

        function markTimedOut(message, cause) {
            timedOut = true;
            limitState.workLimitReached = true;
            if (cause !== 'progress-idle') nonIdleTimeoutObserved = true;
            addWarning(warnings, message || 'ChatGPT capture reached its total time bound; capture is partial.');
        }

        let lastProgressElapsed = 0;
        let progressIdleExceeded = false;
        function noteProgress() {
            lastProgressElapsed = elapsed();
        }

        function remainingBudget() {
            const elapsedMs = elapsed();
            const remaining = limits.maxDurationMs - elapsedMs;
            if (!(remaining > 0)) {
                markTimedOut('ChatGPT capture reached its total time bound; capture is partial.');
                return 0;
            }
            const idleRemaining = limits.maxProgressIdleMs - (elapsedMs - lastProgressElapsed);
            if (!(idleRemaining > 0)) {
                progressIdleExceeded = true;
                markTimedOut('ChatGPT capture stopped because no new messages or further directional traversal were observed within the progress timeout; capture is partial.', 'progress-idle');
                return 0;
            }
            return Math.min(remaining, idleRemaining);
        }

        const deadlineAt = Number.isFinite(Number(overrides?.deadlineAt))
            ? Number(overrides.deadlineAt)
            : startedAt + limits.maxDurationMs;
        const operationOptions = () => ({
            limits,
            shouldContinue: () => remainingBudget() > 0,
            getRemainingMs: remainingBudget,
            deadlineAt,
            now,
            maxDomScanNodes: limits.maxDomScanNodes,
            maxDomScanDepth: limits.maxDomScanDepth,
            maxDomCandidates: limits.maxDomCandidates,
            maxDomPanels: limits.maxDomPanels,
            maxDomControls: limits.maxDomControls,
            maxDomContentNodes: limits.maxDomContentNodes,
            maxDomTokenInputChars: limits.maxDomTokenInputChars,
            maxDomTokens: limits.maxDomTokens,
            maxDomTokenChars: limits.maxDomTokenChars,
            maxTextCharsPerRecord: limits.maxTextCharsPerRecord,
            maxDomAttributeChars: limits.maxDomAttributeChars
        });

        const BOUNDED_TIMEOUT = {};
        async function runBounded(operation, label, options) {
            const settings = options || {};
            const allowExpired = settings.allowExpired === true;
            const remaining = allowExpired
                ? Math.max(0, Number(settings.timeoutMs) || 0)
                : remainingBudget();
            if (!allowExpired && remaining <= 0) return { timedOut: true, value: null };
            let timer = null;
            const timeout = new Promise(resolve => {
                // The timer is armed before invoking the operation. A
                // synchronous callback can still block the event loop, but we
                // never imply that Promise.race can interrupt that callback;
                // the post-operation elapsed check below reports the truth.
                timer = setTimeout(() => resolve(BOUNDED_TIMEOUT), Math.max(0, remaining));
            });
            let pending;
            try {
                pending = operation();
                const value = await Promise.race([Promise.resolve(pending), timeout]);
                if (value === BOUNDED_TIMEOUT) {
                    remainingBudget();
                    const idleExpired = !allowExpired && progressIdleExceeded && elapsed() < limits.maxDurationMs;
                    markTimedOut(`ChatGPT ${label || 'asynchronous work'} reached its time allowance; capture is partial.`,
                        idleExpired ? 'progress-idle' : undefined);
                    return { timedOut: true, value: null };
                }
                if (!allowExpired && remainingBudget() <= 0) {
                    const idleExpired = progressIdleExceeded && elapsed() < limits.maxDurationMs;
                    markTimedOut(`ChatGPT ${label || 'asynchronous work'} completed after its time allowance; capture is partial.`,
                        idleExpired ? 'progress-idle' : undefined);
                    return { timedOut: true, value: null };
                }
                return { timedOut: false, value };
            } finally {
                if (timer !== null) clearTimeout(timer);
            }
        }

        async function waitBounded(requestedMs, label) {
            const remaining = remainingBudget();
            if (remaining <= 0) return false;
            const requested = Math.max(0, Number(requestedMs) || 0);
            const bounded = Math.min(requested, remaining);
            if (bounded <= 0) return true;
            const result = await runBounded(() => wait(bounded), label || 'wait');
            return !result.timedOut;
        }

        function withinBounds() {
            inspectAdapterState();
            if (scrollContainerReplaced) {
                addWarning(warnings, 'The active ChatGPT conversation scroll container was replaced; traversal stopped fail-closed.');
                return false;
            }
            if (iterations >= limits.maxIterations) {
                iterationBoundReached = true;
                return false;
            }
            return remainingBudget() > 0;
        }

        async function readWindow() {
            const maxWindowRecords = Math.min(
                limits.maxWindowRecords,
                limits.maxMountedTurnsPerWindow
            );
            if (remainingBudget() <= 0) {
                return { records: [], truncated: false, timedOut: true, membershipEstablished: false };
            }
            const snapshotResult = await runBounded(
                () => (typeof adapter.snapshotWindowAsync === 'function'
                    ? adapter.snapshotWindowAsync(maxWindowRecords, operationOptions())
                    : adapter.snapshotWindow(maxWindowRecords, operationOptions())),
                'snapshot'
            );
            if (snapshotResult.timedOut) {
                return { records: [], truncated: false, timedOut: true, membershipEstablished: false };
            }
            const value = snapshotResult.value;
            inspectAdapterState();
            const windowResult = value && typeof value === 'object' ? value : { records: [] };
            inspectDomSummary(windowResult.scanStats);
            if (windowResult.scopeAmbiguous) {
                limitState.activeSurfaceAmbiguous = true;
                addWarning(warnings,
                    'The active ChatGPT conversation surface was ambiguous; no cross-surface export was allowed. Capture is partial.');
            }
            if (windowResult.scopeScanTruncated || windowResult.scanStats?.truncated) {
                limitState.scanIncomplete = true;
            }
            if (windowResult.scopeNodeCapped || windowResult.scanStats?.nodeCapped) {
                limitState.domScanLimitReached = true;
            }
            if (windowResult.scopeDepthCapped || windowResult.scanStats?.depthCapped) {
                limitState.domDepthLimitReached = true;
            }
            if (windowResult.scopeTimedOut || windowResult.scanStats?.timedOut) {
                limitState.domDeadlineReached = true;
                limitState.workLimitReached = true;
                addWarning(warnings,
                    'ChatGPT conversation-surface DOM scanning reached the deadline; capture is partial.');
            }
            if (windowResult.scopeWorkLimitReached) limitState.workLimitReached = true;
            if (windowResult.scopeAttributeLimitReached || windowResult.scanStats?.attributeLimitReached) {
                limitState.domAttributeLimitReached = true;
            }
            if (Number.isFinite(windowResult.scopeAttributeTruncatedCount)) {
                limitState.domAttributeTruncatedCount = Math.max(
                    limitState.domAttributeTruncatedCount,
                    windowResult.scopeAttributeTruncatedCount
                );
            }
            if (windowResult.scopeTextLimitReached || windowResult.scanStats?.textLimitReached) {
                limitState.textLimitReached = true;
            }
            if (Number.isFinite(windowResult.scopeTextTruncatedCount)) {
                limitState.textTruncatedCount = Math.max(
                    limitState.textTruncatedCount,
                    windowResult.scopeTextTruncatedCount
                );
            }
            if (windowResult.scopeCandidateCapped || windowResult.scanStats?.candidateCapped) {
                limitState.domCandidateLimitReached = true;
            }
            if (Number.isFinite(windowResult.scanStats?.scannedNodes)) {
                limitState.domScannedNodes = Math.max(limitState.domScannedNodes, windowResult.scanStats.scannedNodes);
            }
            if (windowResult.timedOut) {
                markTimedOut('ChatGPT snapshot production reached its time bound; capture is partial.');
                return {
                    records: [],
                    truncated: Boolean(windowResult.truncated),
                    timedOut: true,
                    membershipEstablished: windowResult.membershipEstablished !== false
                };
            }
            if (windowResult.membershipEstablished === false) {
                limitState.activeContainerMembershipUnverified = true;
                addWarning(warnings,
                    'The active ChatGPT conversation container could not establish connected, visible turn membership; capture is partial.');
            }
            const rawRecords = Array.isArray(windowResult.records) ? windowResult.records : [];
            if (windowResult.truncated || rawRecords.length > maxWindowRecords) {
                limitState.windowRecordLimitReached = true;
                addWarning(warnings, 'A mounted ChatGPT window exceeded the per-window safety limit.');
            }
            if (limits.maxRecords === 0) {
                if (rawRecords.length > 0) {
                    limitState.recordLimitReached = true;
                    addWarning(warnings,
                        'ChatGPT record limit reached (0); no turns were normalized or retained. Capture is partial.');
                }
                return {
                    records: [],
                    truncated: Boolean(windowResult.truncated),
                    timedOut: Boolean(windowResult.timedOut),
                    membershipEstablished: windowResult.membershipEstablished !== false
                };
            }
            const records = [];
            for (const record of rawRecords.slice(0, maxWindowRecords)) {
                if (remainingBudget() <= 0) {
                    limitState.workLimitReached = true;
                    addWarning(warnings, 'ChatGPT capture work reached its time bound during snapshot normalization; capture is partial.');
                    break;
                }
                const copy = Object.assign({}, record);
                inspectDomSummary({
                    truncated: copy.domScanTruncated,
                    timedOut: copy.domScanTimedOut,
                    depthCapped: copy.domScanDepthCapped,
                    nodeCapped: copy.domScanNodeCapped,
                    candidateCapped: copy.domScanCandidateCapped,
                    tokenLimitReached: copy.domTokenLimitReached,
                    tokenInputCapped: copy.domTokenInputLimitReached,
                    tokenCountCapped: copy.domTokenCountLimitReached,
                    tokenLengthCapped: copy.domTokenLengthLimitReached,
                    tokenWorkCapped: copy.domTokenWorkLimitReached,
                    attributeLimitReached: copy.domAttributeLimitReached,
                    attributeTruncatedCount: copy.domAttributeTruncatedCount,
                    textLimitReached: copy.textLimitReached,
                    textTruncatedCount: copy.textTruncatedCount,
                    scannedNodes: copy.domScannedNodes
                });
                if (copy.domScanTruncated || copy.domScanDepthCapped || copy.domScanNodeCapped ||
                    copy.domScanCandidateCapped || copy.domScanTimedOut) {
                    limitState.scanIncomplete = limitState.scanIncomplete || copy.domScanTruncated === true;
                    limitState.domScanLimitReached = limitState.domScanLimitReached || copy.domScanNodeCapped === true;
                    limitState.domDepthLimitReached = limitState.domDepthLimitReached || copy.domScanDepthCapped === true;
                    limitState.domCandidateLimitReached = limitState.domCandidateLimitReached || copy.domScanCandidateCapped === true;
                    limitState.domDeadlineReached = limitState.domDeadlineReached || copy.domScanTimedOut === true;
                    limitState.workLimitReached = limitState.workLimitReached || copy.domScanTimedOut === true;
                    const recordHasSpecificScanLimit = copy.domScanNodeCapped || copy.domScanDepthCapped ||
                        copy.domScanCandidateCapped || copy.domScanTimedOut || copy.textLimitReached ||
                        copy.domAttributeLimitReached || copy.domTokenLimitReached || copy.imageLimitReached ||
                        copy.imageIdentifierOverflow;
                    if (copy.domScanTruncated && !recordHasSpecificScanLimit) addWarning(warnings,
                        'Per-record ChatGPT DOM enrichment reached a bounded scan limit; capture is partial.');
                }
                if (Number.isFinite(copy.domScannedNodes)) {
                    limitState.domScannedNodes = Math.max(limitState.domScannedNodes, copy.domScannedNodes);
                }
                // This is a global observation sequence. A local window index is
                // deliberately ignored so it can never become global ordering.
                copy.discoverySequence = discoverySequence++;
                records.push(copy);
            }
            return {
                records,
                truncated: Boolean(windowResult.truncated),
                timedOut: Boolean(windowResult.timedOut),
                membershipEstablished: windowResult.membershipEstablished !== false
            };
        }

        function markHydrationObservation(records, attempts) {
            return records.map(record => {
                const copy = Object.assign({}, record);
                copy.hydrationAttempts = Math.max(copy.hydrationAttempts || 0, attempts || 0);
                const pending = pendingObservation(copy);
                if (pending.known) {
                    copy.hydrationState = pending.pending ? 'pending' :
                        (hasUsableEvidence(copy) ? 'ready' : 'unresolved');
                    copy.captureStatus = hasUsableEvidence(copy) ? 'captured' : 'unresolved';
                }
                return copy;
            });
        }

        async function snapshot(phase, stationaryEvidence) {
            const snapshotStartedAt = now();
            let current = await readWindow();
            if (current.timedOut) {
                markTimedOut('ChatGPT snapshot production reached its time bound; capture is partial.');
                return {
                    phase,
                    added: 0,
                    truncated: false,
                    count: 0,
                    emptyWindowGapObserved: false,
                    timedOut: true
                };
            }
            let emptyWindowGapObserved = false;
            const observeWindow = records => {
                if (records.length === 0 && nonemptyWindowObserved) {
                    emptyWindowGapObserved = true;
                    limitState.emptyWindowGapDetected = true;
                    addWarning(warnings,
                        'ChatGPT mounted window became empty after nonempty evidence was observed during hydration or traversal; a later gap or disappearance is uncertain. Capture is partial.');
                }
                if (records.length > 0) nonemptyWindowObserved = true;
            };
            observeWindow(current.records);
            let records = markHydrationObservation(current.records, 0);
            let signature = observableSignature(records, { limits, limitState });
            // At a stationary endpoint, consecutive raw observations remain
            // evidence even when expensive reads span separate settling calls.
            // The caller supplies this only when it has issued no scroll write.
            // Compare the full rich signature; a change resets the streak.
            let stablePasses = stationaryEvidence && !stationaryEvidence.truncated &&
                !current.truncated && current.membershipEstablished &&
                stationaryEvidence.signature === signature
                ? Math.min(limits.hydrationStablePasses,
                    (stationaryEvidence.hydrationStablePasses || 0) + 1) : 0;
            let signatureChanges = 0;
            let attempts = 0;
            const hydrationStartedAt = now();
            const minSettleMs = limits.hydrationMinSettleMs;
            const maxSettleMs = Math.max(minSettleMs, limits.maxHydrationSettleMs);
            // Fully populated mounted windows still get repeated stability
            // observations, but need not re-extract the same DOM every 40 ms.
            // Empty or explicitly pending turns retain the shorter polling
            // interval so late hydration remains observable.
            const readyWindow = records.length > 0 && records.every(record =>
                !record.hydrationPending && hasUsableEvidence(record));
            const hydrationPollMs = readyWindow && limits.hydrationStablePasses > 0
                ? Math.max(limits.hydrationPollMs,
                    Math.ceil(minSettleMs / limits.hydrationStablePasses))
                : limits.hydrationPollMs;
            let stabilityReached = stablePasses >= limits.hydrationStablePasses;

            let added = mergeMountedWindow(collected, records, warnings, orderState, {
                index: recordIndex,
                maxRecords: limits.maxRecords,
                maxWindowRecords: Math.min(limits.maxWindowRecords, limits.maxMountedTurnsPerWindow),
                maxIdentityMatches: limits.maxIdentityMatches,
                maxHydrationObservations: limits.maxHydrationObservations,
                maxImagesPerRecord: limits.maxImagesPerRecord,
                maxConflictSnapshots: limits.maxConflictSnapshots,
                shouldContinue: () => remainingBudget() > 0,
                limitState
            });
            while (attempts < limits.maxHydrationRetries &&
                   (!stabilityReached || now() - hydrationStartedAt < minSettleMs)) {
                const hydrationElapsed = now() - hydrationStartedAt;
                if (hydrationElapsed >= maxSettleMs || remainingBudget() <= 0) {
                    break;
                }
                const remaining = Math.min(
                    Math.max(1, Number(hydrationPollMs) || 1),
                    Math.max(1, maxSettleMs - hydrationElapsed),
                    remainingBudget()
                );
                try {
                    if (!await waitBounded(remaining, 'hydration wait')) break;
                } catch (error) {
                    addWarning(warnings, 'ChatGPT hydration wait failed: ' + (error && error.message ? error.message : 'unknown error'));
                    break;
                }
                attempts++;
                if (remainingBudget() <= 0) break;
                let next;
                try {
                    next = await readWindow();
                } catch (error) {
                    inspectAdapterState();
                    addWarning(warnings, 'ChatGPT hydration snapshot failed: ' + (error && error.message ? error.message : 'unknown error'));
                    break;
                }
                if (next.timedOut) break;
                const nextRecords = markHydrationObservation(next.records, attempts);
                observeWindow(next.records);
                added += mergeMountedWindow(collected, nextRecords, warnings, orderState, {
                    index: recordIndex,
                    maxRecords: limits.maxRecords,
                    maxWindowRecords: Math.min(limits.maxWindowRecords, limits.maxMountedTurnsPerWindow),
                    maxIdentityMatches: limits.maxIdentityMatches,
                    maxHydrationObservations: limits.maxHydrationObservations,
                    maxImagesPerRecord: limits.maxImagesPerRecord,
                    maxConflictSnapshots: limits.maxConflictSnapshots,
                    shouldContinue: () => remainingBudget() > 0,
                    limitState
                });
                const nextSignature = observableSignature(nextRecords, { limits, limitState });
                if (nextSignature !== signature) signatureChanges++;
                stablePasses = nextSignature === signature
                    ? Math.min(limits.hydrationStablePasses, stablePasses + 1) : 0;
                stabilityReached = stablePasses >= limits.hydrationStablePasses;
                records = nextRecords;
                current = next;
                signature = nextSignature;
            }

            const hydrationUnstable = !stabilityReached;
            if (hydrationUnstable) {
                limitState.hydrationUnstable = true;
                if (records.length === 0) unstableEmptyWindowObserved = true;
            }

            const settledRecords = markHydrationObservation(records, attempts).map(record => {
                const copy = Object.assign({}, record);
                copy.hydrationSettled = stabilityReached && !current.truncated && hasUsableEvidence(copy);
                copy.hydrationAttempts = Math.max(copy.hydrationAttempts || 0, attempts);
                const pending = pendingObservation(copy);
                if (pending.known) {
                    copy.hydrationState = pending.pending ? 'pending' :
                        (hasUsableEvidence(copy) ? 'ready' : 'unresolved');
                    copy.captureStatus = hasUsableEvidence(copy) ? 'captured' : 'unresolved';
                }
                if (hydrationUnstable) {
                    copy.hydrationUnstable = true;
                    copy.hydrationState = 'unresolved';
                    copy.captureStatus = 'unresolved';
                }
                return copy;
            });
            observeWindow(settledRecords);
            added += mergeMountedWindow(collected, settledRecords, warnings, orderState, {
                index: recordIndex,
                maxRecords: limits.maxRecords,
                maxWindowRecords: Math.min(limits.maxWindowRecords, limits.maxMountedTurnsPerWindow),
                maxIdentityMatches: limits.maxIdentityMatches,
                maxHydrationObservations: limits.maxHydrationObservations,
                maxImagesPerRecord: limits.maxImagesPerRecord,
                maxConflictSnapshots: limits.maxConflictSnapshots,
                shouldContinue: () => remainingBudget() > 0,
                limitState
            });
            const capturedTurnKeys = new Set(settledRecords.map(record => {
                const wrapper = boundIdentifier(record.captureTurnKey);
                if (wrapper.state === 'valid') return wrapper.value;
                return typeof record.key === 'string'
                    ? record.key.replace(/#(?:user|assistant):\d+$/, '') : null;
            }).filter(key => key && key.startsWith('turn:')));
            if (added > 0) noteProgress();
            return {
                phase,
                added,
                truncated: current.truncated,
                membershipEstablished: current.membershipEstablished,
                count: settledRecords.length,
                pendingCount: settledRecords.filter(hydrationPendingState).length,
                settled: !hydrationUnstable,
                hydrationReads: attempts + 1,
                hydrationStablePasses: stablePasses,
                hydrationSignatureChanges: signatureChanges,
                snapshotMs: Math.round(now() - snapshotStartedAt),
                emptyWindowGapObserved,
                timedOut,
                jumpReady: current.membershipEstablished && !current.truncated && !hydrationUnstable &&
                    settledRecords.length > 0 && settledRecords.every(record =>
                        hasUsableEvidence(record) && !hydrationPendingState(record)),
                capturedTurnKeys,
                signature
            };
        }

        async function readScrollStateBounded(label) {
            const result = await runBounded(
                () => adapter.readScrollState(operationOptions()),
                label || 'scroll-state read'
            );
            inspectAdapterState();
            if (result.timedOut) return null;
            return result.value;
        }

        async function writeScrollStateBounded(top, label) {
            const result = await runBounded(
                () => adapter.writeScrollTop(top, operationOptions()),
                label || 'scroll-state write'
            );
            inspectAdapterState();
            return !result.timedOut;
        }

        let priorWindowEvidence = null;
        async function traverse(direction) {
            if (boundaryStablePassesInvalid) {
                addWarning(warnings,
                    'ChatGPT boundaryStablePasses must be at least 1; boundary verification was not attempted. Capture is partial.');
                return false;
            }
            let stableBoundaryPasses = 0;
            let boundaryStableSince = null;
            let boundarySignature = null;
            let boundaryReprobeRequired = false;
            let anchoredGrowthPending = false;
            let oldestContractionRetreatUsed = false;
            let oldestContractionRetreatPending = false;
            let oldestContractionRetreatRange = null;
            let oldestContractionNewRecordsObserved = false;
            let furthestPosition = null;
            const requiredQuietMs = direction === 'upward'
                ? Math.max(limits.boundaryQuietMs, limits.oldestBoundaryQuietMs)
                : limits.boundaryQuietMs;
            while (withinBounds()) {
                const before = await readScrollStateBounded('scroll-state read');
                if (!before || !Number.isFinite(before.top) || !Number.isFinite(before.maxTop)) {
                    addWarning(warnings, 'ChatGPT scroll state became unobservable.');
                    return false;
                }
                if (furthestPosition === null) {
                    furthestPosition = direction === 'upward' ? before.maxTop - before.top : before.top;
                }
                const beforeStatus = typeof adapter.getScrollContainerStatus === 'function'
                    ? adapter.getScrollContainerStatus()
                    : null;

                const regularStep = Math.min(
                    limits.maxScrollStepPx,
                    Math.max(400, Math.floor((before.clientHeight || 800) * 0.8))
                );
                const verifiedStep = priorWindowEvidence?.jumpReady &&
                    typeof adapter.suggestVerifiedScrollStep === 'function'
                    ? adapter.suggestVerifiedScrollStep(direction,
                        priorWindowEvidence.capturedTurnKeys, operationOptions()) : 0;
                const step = Math.min(limits.maxScrollStepPx,
                    Math.max(regularStep, Number.isFinite(verifiedStep) ? verifiedStep : 0));
                const atBoundary = direction === 'upward'
                    ? before.top <= 1
                    : before.top >= before.maxTop - 1;
                const requestedTop = direction === 'upward'
                    ? Math.max(0, before.top - step)
                    : Math.min(before.maxTop, before.top + step);

                if (!atBoundary && !await writeScrollStateBounded(requestedTop, 'scroll-state write')) return false;
                iterations++;
                const settleMs = atBoundary
                    ? Math.max(limits.settleMs, Math.min(250, requiredQuietMs))
                    : limits.settleMs;
                if (!await waitBounded(settleMs, 'scroll settle wait')) return false;

                const previousEvidence = priorWindowEvidence;
                const evidence = await snapshot(direction, atBoundary ? previousEvidence : null);
                priorWindowEvidence = evidence;
                if (evidence.timedOut) return false;
                const after = await readScrollStateBounded('scroll-state read after movement');
                traversalRows.push({
                    seconds: Math.round(elapsed() / 1000),
                    direction,
                    beforeTop: before.top, beforeRange: before.maxTop,
                    beforeRawTop: Number.isFinite(before.rawTop) ? before.rawTop : null,
                    requestedTop: atBoundary ? null : requestedTop,
                    afterTop: Number.isFinite(after?.top) ? after.top : null,
                    afterRange: Number.isFinite(after?.maxTop) ? after.maxTop : null,
                    afterRawTop: Number.isFinite(after?.rawTop) ? after.rawTop : null,
                    mounted: evidence.count, added: evidence.added, retained: collected.size,
                    pending: evidence.pendingCount, settled: evidence.settled,
                    jumpReady: evidence.jumpReady,
                    sameWindowAsBefore: previousEvidence?.signature === evidence.signature,
                    hydrationReads: evidence.hydrationReads,
                    hydrationStablePasses: evidence.hydrationStablePasses,
                    hydrationSignatureChanges: evidence.hydrationSignatureChanges,
                    snapshotMs: evidence.snapshotMs
                });
                if (traversalRows.length > 32) {
                    traversalRows.shift();
                    traversalRowsOmitted++;
                }
                if (!after || !Number.isFinite(after.top) || !Number.isFinite(after.maxTop)) {
                    addWarning(warnings, 'ChatGPT scroll state became unobservable after movement.');
                    return false;
                }
                if (evidence.emptyWindowGapObserved) {
                    addWarning(warnings,
                        'ChatGPT traversal stopped after a later empty mounted window; boundary exhaustion is not trusted.');
                    return false;
                }

                const movedInDirection = direction === 'upward'
                    ? after.top < before.top - 1
                    : after.top > before.top + 1;
                const rangeChanged = Math.abs(after.maxTop - before.maxTop) > 1;
                const position = direction === 'upward' ? after.maxTop - after.top : after.top;
                // A changing range or oscillation alone must not keep a
                // stalled capture alive. Returning through already captured
                // messages does count when it advances beyond this pass's
                // previous furthest position on a stable range.
                if (movedInDirection && !rangeChanged && position > furthestPosition + 1) {
                    furthestPosition = position;
                    noteProgress();
                }
                const boundaryAfter = direction === 'upward'
                    ? after.top <= 1
                    : after.top >= after.maxTop - 1;
                const afterStatus = typeof adapter.getScrollContainerStatus === 'function'
                    ? adapter.getScrollContainerStatus()
                    : null;
                const topologyChanged = Boolean(
                    afterStatus && afterStatus.replaced
                ) || Boolean(
                    beforeStatus && afterStatus &&
                    Number.isFinite(beforeStatus.replacementCount) &&
                    Number.isFinite(afterStatus.replacementCount) &&
                    beforeStatus.replacementCount !== afterStatus.replacementCount
                );
                traversalRows[traversalRows.length - 1].containerChanged = topologyChanged;

                // ChatGPT can keep raw scrollTop pinned to -maxTop while it
                // prepends a settled history batch. Normalized top then stays
                // zero despite genuine progress. A later layout adjustment can
                // also grow the range without changing any mounted evidence.
                // Require the same settled window for that case, and never use
                // it to recover proof lost during an earlier unexplained change.
                // This permits further waiting/loading, not boundary completion:
                // rangeChanged/added below restart the full quiet period.
                const expandingOldestEdge = direction === 'upward' && atBoundary && boundaryAfter &&
                    after.maxTop > before.maxTop + 1 && !topologyChanged;
                const proofAlreadyRequiredBeforeThisObservation = boundaryReprobeRequired;
                if (!oldestContractionRetreatPending && anchoredGrowthPending &&
                    (!atBoundary || !boundaryAfter || topologyChanged ||
                    after.maxTop < before.maxTop - 1 || !evidence.membershipEstablished || evidence.truncated)) {
                    anchoredGrowthPending = false;
                }
                // A new batch can expand the pinned oldest edge before its
                // rich content settles. Keep proof invalid while observing it;
                // an unchanged, ready window must precede the quiet period.
                const unsettledHistoryGrowth = expandingOldestEdge && !boundaryReprobeRequired &&
                    evidence.added > 0 && evidence.membershipEstablished && !evidence.truncated &&
                    !evidence.jumpReady;
                const pendingGrowthSettled = anchoredGrowthPending && !rangeChanged &&
                    evidence.jumpReady && previousEvidence?.signature === evidence.signature;
                // A requested upward move can reach its exact target while
                // already-captured content increases the scroll range. That
                // is directional progress when the same rich window stayed
                // ready in the same container, even without a fixed range.
                const verifiedUpwardGrowthMove = direction === 'upward' && !atBoundary &&
                    movedInDirection && after.maxTop > before.maxTop + 1 && !topologyChanged &&
                    Math.abs(after.top - requestedTop) <= 1 && evidence.jumpReady &&
                    previousEvidence?.jumpReady && previousEvidence.signature === evidence.signature;
                traversalRows[traversalRows.length - 1].layoutGrowthMoveVerified = verifiedUpwardGrowthMove;
                if (evidence.added > 0) {
                    if (oldestContractionRetreatPending) oldestContractionNewRecordsObserved = true;
                    else oldestContractionRetreatUsed = false;
                }
                const anchoredHistoryGrowth = expandingOldestEdge &&
                    evidence.jumpReady && (evidence.added > 0 ||
                        (!boundaryReprobeRequired && previousEvidence?.jumpReady &&
                            previousEvidence.signature === evidence.signature));
                const returnedAcrossVerifiedOldestContraction = oldestContractionRetreatPending &&
                    direction === 'upward' && movedInDirection && after.top <= 1 &&
                    !rangeChanged && !topologyChanged &&
                    Math.abs(after.maxTop - oldestContractionRetreatRange) <= 1 &&
                    !limitState.currentSurfaceChanged && !limitState.rootChanged &&
                    !limitState.activeSurfaceAmbiguous && !limitState.activeContainerMembershipUnverified &&
                    evidence.membershipEstablished && evidence.jumpReady && !evidence.truncated &&
                    !evidence.emptyWindowGapObserved;
                // Once this special probe starts, no generic growth or
                // directional recovery can clear its proof requirement.
                if (oldestContractionRetreatPending) {
                    if (returnedAcrossVerifiedOldestContraction) {
                        boundaryReprobeRequired = false;
                        anchoredGrowthPending = false;
                        limitState.boundaryProofInvalidated = false;
                        oldestContractionRetreatPending = false;
                        oldestContractionRetreatRange = null;
                        if (oldestContractionNewRecordsObserved) oldestContractionRetreatUsed = false;
                        oldestContractionNewRecordsObserved = false;
                        stableBoundaryPasses = 0;
                    } else {
                        boundaryReprobeRequired = true;
                        limitState.boundaryProofInvalidated = true;
                        stableBoundaryPasses = 0;
                    }
                } else if (anchoredHistoryGrowth || pendingGrowthSettled || verifiedUpwardGrowthMove) {
                    anchoredGrowthPending = false;
                    boundaryReprobeRequired = false;
                    limitState.boundaryProofInvalidated = false;
                    stableBoundaryPasses = 0;
                } else if (unsettledHistoryGrowth || rangeChanged || topologyChanged) {
                    if (unsettledHistoryGrowth) anchoredGrowthPending = true;
                    boundaryReprobeRequired = true;
                    limitState.boundaryProofInvalidated = true;
                    stableBoundaryPasses = 0;
                } else if (boundaryReprobeRequired && movedInDirection) {
                    // A stable-range directional move after a topology/range
                    // change is the explicit re-probe that restores boundary
                    // proof. A collapsed maxTop alone is never proof.
                    boundaryReprobeRequired = false;
                    anchoredGrowthPending = false;
                    limitState.boundaryProofInvalidated = false;
                }
                traversalRows[traversalRows.length - 1].waitingForHistoryHydration = anchoredGrowthPending;

                const boundaryProof = !boundaryReprobeRequired && (atBoundary || movedInDirection);
                if (atBoundary && boundaryAfter && evidence.added === 0 && !rangeChanged &&
                    evidence.settled && !evidence.truncated &&
                    !evidence.emptyWindowGapObserved && boundaryProof) {
                    // Stable mounted content can precede a delayed history
                    // load. Require time at the endpoint, not just two fast
                    // snapshots, and restart when its content changes.
                    if (boundaryStableSince === null || boundarySignature !== evidence.signature) {
                        boundaryStableSince = now();
                        boundarySignature = evidence.signature;
                        stableBoundaryPasses = 0;
                    }
                    stableBoundaryPasses++;
                } else {
                    stableBoundaryPasses = 0;
                    boundaryStableSince = null;
                    boundarySignature = null;
                }

                // A temporarily unresponsive scroll write can coincide with
                // history loading. The progress timeout bounds repeated
                // attempts without treating a single such write as the end.
                if (stableBoundaryPasses >= limits.boundaryStablePasses &&
                    boundaryStableSince !== null &&
                    now() - boundaryStableSince >= requiredQuietMs) return true;
                if (boundaryAfter && boundaryReprobeRequired && !movedInDirection) {
                    if (anchoredGrowthPending) continue;
                    const unchangedReadyOldestContraction = direction === 'upward' && atBoundary &&
                        after.top <= 1 && after.maxTop > 1 && after.maxTop < before.maxTop - 1 &&
                        !proofAlreadyRequiredBeforeThisObservation &&
                        !topologyChanged && !limitState.currentSurfaceChanged && !limitState.rootChanged &&
                        !limitState.activeSurfaceAmbiguous && !limitState.activeContainerMembershipUnverified &&
                        evidence.membershipEstablished && !evidence.truncated && evidence.jumpReady &&
                        !evidence.emptyWindowGapObserved && evidence.added === 0 &&
                        previousEvidence?.jumpReady && previousEvidence.signature === evidence.signature;
                    if (unchangedReadyOldestContraction && !oldestContractionRetreatUsed &&
                        iterations < limits.maxIterations) {
                        oldestContractionRetreatUsed = true;
                        const retreatStep = Math.min(limits.maxScrollStepPx,
                            Math.max(400, Math.floor((after.clientHeight || 800) * 0.8)));
                        const retreatTop = Math.min(after.maxTop, Math.max(2, retreatStep));
                        if (retreatTop > after.top + 1 &&
                            await writeScrollStateBounded(retreatTop, 'oldest-boundary re-probe retreat')) {
                            iterations++;
                            if (!await waitBounded(limits.settleMs, 'oldest-boundary re-probe settle wait')) return false;
                            const retreatEvidence = await snapshot('oldest-boundary re-probe retreat');
                            priorWindowEvidence = retreatEvidence;
                            if (retreatEvidence.timedOut) return false;
                            const retreatState = await readScrollStateBounded(
                                'scroll-state read after oldest-boundary re-probe retreat');
                            const retreatStatus = typeof adapter.getScrollContainerStatus === 'function'
                                ? adapter.getScrollContainerStatus() : null;
                            const retreatSurfaceChanged = Boolean(retreatStatus?.replaced) ||
                                Boolean(retreatStatus?.rootChanged || retreatStatus?.currentSurfaceChanged ||
                                    retreatStatus?.activeSurfaceAmbiguous || retreatStatus?.activeContainerMembershipUnverified) ||
                                limitState.rootChanged || limitState.currentSurfaceChanged ||
                                limitState.activeSurfaceAmbiguous || limitState.activeContainerMembershipUnverified ||
                                Boolean(beforeStatus && retreatStatus &&
                                    Number.isFinite(beforeStatus.replacementCount) &&
                                    Number.isFinite(retreatStatus.replacementCount) &&
                                    beforeStatus.replacementCount !== retreatStatus.replacementCount);
                            const retreatGeometryValid = retreatState && Number.isFinite(retreatState.top) &&
                                Number.isFinite(retreatState.maxTop) && retreatState.top > after.top + 1 &&
                                retreatState.maxTop > 1 && Math.abs(retreatState.maxTop - after.maxTop) <= 1;
                            let retreatFailureReason = retreatSurfaceChanged ? 'ownership-unverified' :
                                !retreatGeometryValid ? (retreatState && Number.isFinite(retreatState.maxTop) &&
                                    Math.abs(retreatState.maxTop - after.maxTop) > 1 ? 'layout-changed' : 'movement-not-observed') :
                                !retreatEvidence.membershipEstablished ? 'ownership-unverified' :
                                retreatEvidence.truncated ? 'snapshot-truncated' :
                                retreatEvidence.emptyWindowGapObserved ? 'empty-window-gap' :
                                retreatEvidence.timedOut ? 'snapshot-timeout' :
                                !retreatEvidence.jumpReady ? 'content-pending' : null;
                            const retreatIsOwnedAndStable = Boolean(retreatGeometryValid && !retreatSurfaceChanged &&
                                !limitState.currentSurfaceChanged && !limitState.rootChanged &&
                                !limitState.activeSurfaceAmbiguous && !limitState.activeContainerMembershipUnverified &&
                                retreatEvidence.membershipEstablished && !retreatEvidence.truncated &&
                                !retreatEvidence.emptyWindowGapObserved && !retreatEvidence.timedOut);
                            if (retreatFailureReason === 'content-pending' && retreatIsOwnedAndStable) {
                                // A positive, same-surface retreat can arrive before its mounted
                                // content is ready. Observe only this stationary location under
                                // existing bounds; repeated reads do not renew the idle watchdog.
                                let readyRetreatEvidence = null;
                                let stableRetreatState = retreatState;
                                const settlePassLimit = Math.min(limits.boundaryStablePasses,
                                    Math.max(0, limits.maxIterations - iterations));
                                for (let settlePass = 0; settlePass < settlePassLimit; settlePass++) {
                                    if (!withinBounds()) break;
                                    if (!await waitBounded(limits.settleMs,
                                        'oldest-boundary re-probe content settle')) return false;
                                    iterations++;
                                    const settledEvidence = await snapshot('oldest-boundary re-probe content settle');
                                    priorWindowEvidence = settledEvidence;
                                    if (settledEvidence.timedOut) return false;
                                    const observedState = await readScrollStateBounded(
                                        'scroll-state read during oldest-boundary re-probe settle');
                                    const observedStatus = typeof adapter.getScrollContainerStatus === 'function'
                                        ? adapter.getScrollContainerStatus() : null;
                                    const observedSurfaceChanged = Boolean(observedStatus?.replaced) ||
                                        Boolean(observedStatus?.rootChanged || observedStatus?.currentSurfaceChanged ||
                                            observedStatus?.activeSurfaceAmbiguous ||
                                            observedStatus?.activeContainerMembershipUnverified) ||
                                        limitState.rootChanged || limitState.currentSurfaceChanged ||
                                        limitState.activeSurfaceAmbiguous ||
                                        limitState.activeContainerMembershipUnverified ||
                                        Boolean(retreatStatus && observedStatus &&
                                            Number.isFinite(retreatStatus.replacementCount) &&
                                            Number.isFinite(observedStatus.replacementCount) &&
                                            retreatStatus.replacementCount !== observedStatus.replacementCount);
                                    if (!observedState || !Number.isFinite(observedState.top) ||
                                        !Number.isFinite(observedState.maxTop) ||
                                        Math.abs(observedState.top - retreatState.top) > 1 ||
                                        observedState.maxTop <= 1 ||
                                        Math.abs(observedState.maxTop - stableRetreatState.maxTop) > 1 ||
                                        observedSurfaceChanged || !settledEvidence.membershipEstablished ||
                                        settledEvidence.truncated || settledEvidence.emptyWindowGapObserved) {
                                        retreatFailureReason = observedSurfaceChanged ||
                                            !settledEvidence.membershipEstablished ? 'ownership-unverified' :
                                            settledEvidence.truncated ? 'snapshot-truncated' :
                                            settledEvidence.emptyWindowGapObserved ? 'empty-window-gap' :
                                            observedState && Number.isFinite(observedState.maxTop) &&
                                                Math.abs(observedState.maxTop - stableRetreatState.maxTop) > 1
                                                ? 'layout-changed' : 'movement-not-observed';
                                        break;
                                    }
                                    stableRetreatState = observedState;
                                    if (settledEvidence.jumpReady) {
                                        readyRetreatEvidence = settledEvidence;
                                        break;
                                    }
                                }
                                if (readyRetreatEvidence) {
                                    oldestContractionRetreatPending = true;
                                    oldestContractionRetreatRange = after.maxTop;
                                    oldestContractionNewRecordsObserved = readyRetreatEvidence.added > 0;
                                    continue;
                                }
                                if (retreatFailureReason === 'content-pending' && withinBounds()) {
                                    addWarning(warnings,
                                        'ChatGPT oldest-boundary re-probe could not settle content (content-pending); boundary proof remains partial.');
                                    safeUnverifiedUpwardExit = true;
                                    return false;
                                }
                            }
                            if (retreatFailureReason) {
                                addWarning(warnings,
                                    `ChatGPT oldest-boundary re-probe failed safely (${retreatFailureReason}); boundary proof remains partial.`);
                                return false;
                            }
                            oldestContractionRetreatPending = true;
                            oldestContractionRetreatRange = after.maxTop;
                            oldestContractionNewRecordsObserved = retreatEvidence.added > 0;
                            continue;
                        }
                    }
                    const startingNewestTurnPresent = direction === 'downward' &&
                        originalState?.atBottom && evidence.jumpReady && !topologyChanged &&
                        typeof originalState.anchorKey === 'string' &&
                        evidence.capturedTurnKeys?.has(originalState.anchorKey);
                    if (startingNewestTurnPresent) {
                        // A column-reverse virtualizer may shrink its range
                        // while returning to raw scrollTop 0. The original
                        // visible turn, observed again at a stable endpoint,
                        // proves this is the same newest conversation window.
                        if (!rangeChanged) {
                            boundaryReprobeRequired = false;
                            limitState.boundaryProofInvalidated = false;
                            stableBoundaryPasses = 1;
                        }
                        continue;
                    }
                    addWarning(warnings,
                        `ChatGPT ${direction} traversal encountered a scroll-range collapse or topology change without verified directional progress; boundary proof is inconclusive.`);
                    return false;
                }
            }
            return false;
        }

        try {
            // State capture is deliberately inside this try/finally envelope so
            // a capture failure still invokes the adapter cleanup hook.
            const captureResult = await runBounded(
                () => adapter.captureOriginalState(operationOptions()),
                'original-state capture'
            );
            if (captureResult.timedOut) throw new Error('original-state capture reached its time bound');
            originalState = captureResult.value;
            captureSucceeded = Boolean(originalState);
            if (!captureSucceeded) addWarning(warnings, 'The original ChatGPT viewport state could not be captured.');
            const initialEvidence = await snapshot('initial');
            if (initialEvidence.timedOut) throw new Error('initial snapshot reached its time bound');
            priorWindowEvidence = initialEvidence;
            topReached = await traverse('upward');
            if (topReached || safeUnverifiedUpwardExit) {
                bottomReached = await traverse('downward');
                if (safeUnverifiedUpwardExit) limitState.boundaryProofInvalidated = true;
            }
        } catch (error) {
            const message = error && error.message ? error.message : 'unknown error';
            if (/scroll container/i.test(message) && /replac|detach/i.test(message)) {
                scrollContainerReplaced = true;
                collected.clear();
                nonemptyWindowObserved = false;
            }
            if (/current.?surface|active conversation (?:surface|root)|conversation root/i.test(message) && /chang|replac|ambiguous/i.test(message)) {
                limitState.currentSurfaceChanged = limitState.currentSurfaceChanged || /chang|replac/i.test(message);
                limitState.rootChanged = limitState.rootChanged || /root/i.test(message);
                limitState.activeSurfaceAmbiguous = limitState.activeSurfaceAmbiguous || /ambiguous/i.test(message);
                collected.clear();
                nonemptyWindowObserved = false;
            }
            if (/deadline|time bound/i.test(message)) {
                limitState.domDeadlineReached = true;
                timedOut = true;
                nonIdleTimeoutObserved = true;
            }
            if (/active conversation surface was ambiguous/i.test(message)) {
                limitState.activeSurfaceAmbiguous = true;
            }
            addWarning(warnings, 'ChatGPT traversal failed before full coverage: ' + message);
        } finally {
            try {
                // Traversal may consume its entire budget. Give viewport
                // cleanup a separate short bound so a timed-out export does
                // not strand the user at the oldest mounted window.
                const restorationStartedAt = Date.now();
                const restorationGraceMs = 3000;
                const restorationRemainingMs = () => Math.max(
                    0, restorationGraceMs - (Date.now() - restorationStartedAt)
                );
                const rawRestoration = await runBounded(
                    () => adapter.restoreOriginalState(originalState, {
                        getRemainingMs: restorationRemainingMs,
                        wait: async requestedMs => {
                            const bounded = Math.min(Math.max(0, Number(requestedMs) || 0),
                                restorationRemainingMs());
                            if (bounded <= 0) return false;
                            await sleep(bounded);
                            return restorationRemainingMs() > 0;
                        },
                        shouldContinue: () => restorationRemainingMs() > 0,
                        deadlineAt: now() + restorationGraceMs,
                        limits,
                        maxDomScanNodes: limits.maxDomScanNodes,
                        maxDomScanDepth: limits.maxDomScanDepth,
                        maxDomCandidates: limits.maxDomCandidates,
                        maxDomPanels: limits.maxDomPanels,
                        maxDomControls: limits.maxDomControls,
                        maxDomContentNodes: limits.maxDomContentNodes,
                        maxDomTokenInputChars: limits.maxDomTokenInputChars,
                        maxDomTokens: limits.maxDomTokens,
                        maxDomTokenChars: limits.maxDomTokenChars
                    }),
                    'viewport restoration',
                    { allowExpired: true, timeoutMs: restorationGraceMs }
                );
                if (rawRestoration.timedOut) {
                    restoration = {
                        restored: false,
                        verified: false,
                        reason: 'restoration-time-bound'
                    };
                } else {
                    restoration = normalizeRestorationResult(rawRestoration.value, originalState, captureSucceeded);
                }
            } catch (error) {
                const message = error && error.message ? error.message : 'restoration-failed';
                if (/scroll container/i.test(message) && /replac|detach/i.test(message)) {
                    scrollContainerReplaced = true;
                    collected.clear();
                    nonemptyWindowObserved = false;
                }
                if (/current.?surface|active conversation (?:surface|root)|conversation root/i.test(message) && /chang|replac|ambiguous/i.test(message)) {
                    limitState.currentSurfaceChanged = limitState.currentSurfaceChanged || /chang|replac/i.test(message);
                    limitState.rootChanged = limitState.rootChanged || /root/i.test(message);
                    limitState.activeSurfaceAmbiguous = limitState.activeSurfaceAmbiguous || /ambiguous/i.test(message);
                    collected.clear();
                    nonemptyWindowObserved = false;
                }
                if (/deadline|time bound/i.test(message)) {
                    limitState.domDeadlineReached = true;
                    timedOut = true;
                    nonIdleTimeoutObserved = true;
                }
                restoration = {
                    restored: false,
                    verified: false,
                    reason: message
                };
            }
            inspectAdapterState();
        }

        // A route/root switch can be observed immediately after restoration
        // begins. Revalidate before exposing any collected records and never
        // report a viewport verification against the stale root.
        inspectAdapterState();
        if (limitState.currentSurfaceChanged || limitState.rootChanged) {
            restoration = {
                restored: false,
                verified: false,
                reason: 'current-surface-changed-root-unverified'
            };
            collected.clear();
        }

        const records = Array.from(collected.values());
        const unresolvedRecords = records.filter(record => !hasUsableEvidence(record));
        const emptyUnhydratedRecords = unresolvedRecords.filter(record =>
            !hasReadableEvidence(record) && !hydrationPendingState(record) && !record.hydrationUnstable);
        const pendingRecords = records.filter(record => hydrationPendingState(record));
        const unstableRecords = records.filter(record => record.hydrationUnstable);
        limitState.hydrationUnstable = unstableRecords.length > 0 || unstableEmptyWindowObserved;
        const historyTruncatedRecords = records.filter(record => record.hydrationHistoryTruncated || record.historyTruncated);
        const usableRecords = records.length - unresolvedRecords.length;
        if (emptyUnhydratedRecords.length > 0) {
            addWarning(warnings, 'One or more mounted ChatGPT turns remained empty or unhydrated after bounded settling; capture is partial.');
        }
        if (pendingRecords.length > 0) {
            addWarning(warnings, 'One or more mounted ChatGPT turns remained hydration-pending after bounded settling; capture is partial.');
        }
        let sortedRecords;
        // Inactivity ends traversal, but does not prevent ordering retained
        // messages while the overall work budget still has time available.
        if (elapsed() >= limits.maxDurationMs) {
            orderState.indeterminate = true;
            addWarning(warnings, 'ChatGPT sorting stopped at the total time bound; capture is partial.');
            sortedRecords = records.slice(0, limits.maxRecords);
        } else {
            sortedRecords = sortCollectedTurns(records, orderState, { maxRecords: limits.maxRecords });
        }
        if (orderState.indeterminate) {
            addWarning(warnings, 'ChatGPT turn order remained indeterminate for one or more turns; capture is partial.');
        }
        if (limitState.recordLimitReached) {
            addWarning(warnings, `ChatGPT record limit reached (${limits.maxRecords}); capture is partial.`);
        }
        if (limitState.windowRecordLimitReached) {
            addWarning(warnings, `ChatGPT window record limit reached (${limits.maxWindowRecords}); capture is partial.`);
        }
        if (limitState.identityMatchLimitReached) {
            addWarning(warnings, 'ChatGPT identity matching work was bounded; capture is partial.');
        }
        if (limitState.workLimitReached) {
            addWarning(warnings, 'ChatGPT capture work was bounded before all observations were processed; capture is partial.');
        }
        if (limitState.hydrationHistoryTruncated) {
            addWarning(warnings, `ChatGPT hydration observation history was truncated at ${limits.maxHydrationObservations} retained observations (${limitState.hydrationHistoryTruncatedCount || historyTruncatedRecords.length} observations not retained); capture is partial.`);
        }
        if (limitState.imageLimitReached) {
            addWarning(warnings, `ChatGPT image retention was truncated at ${limits.maxImagesPerRecord} images per record (${limitState.imageTruncatedCount || 0} observations not retained); capture is partial.`);
        }
        if (limitState.conflictSnapshotLimitReached) {
            addWarning(warnings, `ChatGPT conflict snapshot retention was truncated at ${limits.maxConflictSnapshots} snapshots per record (${limitState.conflictSnapshotTruncatedCount || 0} snapshots not retained); capture is partial.`);
        }
        if (limitState.textLimitReached) {
            addWarning(warnings, `ChatGPT text retention was truncated at ${limits.maxTextCharsPerRecord} characters per record (${limitState.textTruncatedCount || 0} characters not retained); capture is partial.`);
        }
        if (limitState.domAttributeLimitReached) {
            addWarning(warnings, `ChatGPT page-controlled DOM attributes exceeded ${limits.maxDomAttributeChars} characters; over-limit attributes were omitted. Capture is partial.`);
        }
        if (limitState.hydrationUnstable) {
            addWarning(warnings,
                'ChatGPT hydration did not stabilize within the configured retry/time bounds; capture is partial.');
        }
        if (limitState.emptyWindowGapDetected) {
            addWarning(warnings, 'A later empty ChatGPT mounted window created an unverified coverage gap; capture is partial.');
        }
        if (limitState.boundaryProofInvalidated) {
            addWarning(warnings, 'A scroll-range collapse or topology change invalidated boundary proof before a safe directional re-probe; capture is partial.');
        }
        if (orderState.topologyLimitReached) {
            addWarning(warnings, 'ChatGPT ordering topology limit reached; capture is partial.');
        }
        if (scrollContainerReplaced) {
            addWarning(warnings, 'The active ChatGPT conversation scroll container was replaced; capture and restoration are partial.');
        }
        if (limitState.currentSurfaceChanged) {
            addWarning(warnings, 'The active ChatGPT conversation surface changed while the prior container remained connected; capture and restoration are partial.');
        }
        if (limitState.rootChanged) {
            addWarning(warnings, 'The active ChatGPT conversation root changed while the scroll container remained connected; prior-root records were discarded and restoration is unverified.');
        }
        if (limitState.activeContainerMembershipUnverified) {
            addWarning(warnings, 'The active ChatGPT conversation container membership was not verified; capture is partial.');
        }
        if (limitState.activeSurfaceAmbiguous) {
            addWarning(warnings, 'The active ChatGPT conversation surface was ambiguous; capture is partial.');
        }
        if (limitState.domScanLimitReached) {
            addWarning(warnings, 'ChatGPT DOM discovery or enrichment reached its node bound; capture is partial.');
        }
        const hasSpecificDomLimit = limitState.domScanLimitReached || limitState.domDepthLimitReached ||
            limitState.domCandidateLimitReached || limitState.domDeadlineReached || limitState.domTokenLimitReached ||
            limitState.domAttributeLimitReached || limitState.textLimitReached || limitState.imageLimitReached ||
            limitState.imageIdentifierOverflow;
        if (limitState.scanIncomplete && !hasSpecificDomLimit) {
            addWarning(warnings, 'ChatGPT inspection did not finish; some mounted-turn metadata may be incomplete. Capture is partial.');
        }
        if (limitState.domDepthLimitReached) {
            addWarning(warnings, 'ChatGPT DOM discovery or enrichment reached its depth bound; capture is partial.');
        }
        if (limitState.domCandidateLimitReached) {
            addWarning(warnings, 'ChatGPT DOM candidate retention reached its bound; capture is partial.');
        }
        if (limitState.domDeadlineReached) {
            addWarning(warnings, 'ChatGPT DOM discovery or enrichment reached its deadline; capture is partial.');
        }
        if (limitState.domTokenLimitReached) {
            addWarning(warnings, 'ChatGPT DOM identity/control tokenization reached a bounded input, token, or work limit; capture is partial.');
        }
        if (boundaryStablePassesInvalid) {
            addWarning(warnings, 'ChatGPT boundaryStablePasses was below the hard minimum of 1; capture is partial.');
        }
        if (nonIdleTimeoutObserved) {
            addWarning(warnings, 'ChatGPT traversal reached its time bound.');
        }
        if (iterationBoundReached) addWarning(warnings, 'ChatGPT traversal reached its iteration bound.');
        if (!topReached) addWarning(warnings, 'The oldest ChatGPT boundary was not verified.');
        if (!bottomReached) addWarning(warnings, 'The newest ChatGPT boundary was not verified.');
        if (!restoration.restored) addWarning(warnings, 'The original ChatGPT viewport could not be restored exactly.');
        const elapsedMs = elapsed();
        if (elapsedMs >= limits.maxDurationMs) {
            timedOut = true;
            nonIdleTimeoutObserved = true;
            addWarning(warnings, 'ChatGPT traversal reached its time bound.');
        }
        // The idle watchdog also stops traversal, but it is a distinct
        // partial-coverage reason from exhausting the overall capture budget.
        // Keep workLimitReached/progressIdleExceeded as the fail-closed signal
        // for an idle stop while reserving this field for actual time bounds.
        const timeBoundExceeded = elapsedMs >= limits.maxDurationMs || nonIdleTimeoutObserved;

        const complete = topReached && bottomReached && !timeBoundExceeded && !iterationBoundReached &&
            restoration.restored && unresolvedRecords.length === 0 && !orderState.indeterminate &&
            !limitState.hydrationHistoryTruncated && !limitState.hydrationUnstable &&
            !limitState.emptyWindowGapDetected && !limitState.identityOverflow &&
            !limitState.imageIdentifierOverflow && !limitState.imageLimitReached &&
            !limitState.conflictSnapshotLimitReached && !limitState.boundaryProofInvalidated &&
            !limitState.activeContainerMembershipUnverified &&
            !limitState.activeSurfaceAmbiguous && !limitState.domScanLimitReached && !limitState.scanIncomplete &&
            !limitState.domDepthLimitReached && !limitState.domCandidateLimitReached &&
            !limitState.domDeadlineReached && !limitState.domTokenLimitReached &&
            !boundaryStablePassesInvalid && !limitState.currentSurfaceChanged &&
            !limitState.rootChanged && !limitState.recordLimitReached &&
            !limitState.textLimitReached && !limitState.domAttributeLimitReached &&
            !scrollContainerReplaced && warnings.size === 0;

        return {
            records: sortedRecords,
            traversalReport: {
                records: sortedRecords.length, elapsedMs,
                oldestVerified: topReached, newestVerified: bottomReached,
                timeBoundExceeded, progressIdleExceeded, iterationBoundReached,
                boundaryProofInvalidated: limitState.boundaryProofInvalidated,
                emptyWindowGapDetected: limitState.emptyWindowGapDetected,
                pendingRecords: pendingRecords.length, unresolvedRecords: unresolvedRecords.length,
                rowsOmitted: traversalRowsOmitted, rows: traversalRows
            },
            coverage: buildCoverageContract(limits, {
                covered: usableRecords,
                total: records.length,
                usable: usableRecords,
                unresolved: unresolvedRecords.length,
                complete,
                partial: !complete,
                topReached,
                bottomReached,
                iterations,
                elapsedMs,
                timeBoundExceeded,
                progressIdleExceeded,
                iterationBoundReached,
                orderIndeterminate: orderState.indeterminate,
                ambiguousIdentity: limitState.ambiguousIdentity,
                recordLimitReached: limitState.recordLimitReached,
                windowRecordLimitReached: limitState.windowRecordLimitReached,
                identityMatchLimitReached: limitState.identityMatchLimitReached,
                workLimitReached: limitState.workLimitReached,
                activeContainerMembershipUnverified: limitState.activeContainerMembershipUnverified,
                activeSurfaceAmbiguous: limitState.activeSurfaceAmbiguous,
                currentSurfaceChanged: limitState.currentSurfaceChanged,
                rootChanged: limitState.rootChanged,
                domScanLimitReached: limitState.domScanLimitReached,
                scanIncomplete: limitState.scanIncomplete,
                domDepthLimitReached: limitState.domDepthLimitReached,
                domCandidateLimitReached: limitState.domCandidateLimitReached,
                domDeadlineReached: limitState.domDeadlineReached,
                domTokenLimitReached: limitState.domTokenLimitReached,
                domTokenInputLimitReached: limitState.domTokenInputLimitReached,
                domTokenCountLimitReached: limitState.domTokenCountLimitReached,
                domTokenLengthLimitReached: limitState.domTokenLengthLimitReached,
                domTokenWorkLimitReached: limitState.domTokenWorkLimitReached,
                domAttributeLimitReached: limitState.domAttributeLimitReached,
                domAttributeTruncatedCount: limitState.domAttributeTruncatedCount,
                textLimitReached: limitState.textLimitReached,
                textTruncatedCount: limitState.textTruncatedCount,
                domScannedNodes: limitState.domScannedNodes,
                hydrationHistoryTruncated: limitState.hydrationHistoryTruncated,
                hydrationHistoryTruncatedCount: historyTruncatedRecords.length,
                hydrationObservationTruncatedCount: limitState.hydrationHistoryTruncatedCount || 0,
                historyTruncated: limitState.hydrationHistoryTruncated,
                historyTruncatedCount: historyTruncatedRecords.length,
                hydrationObservationCount: records.reduce((maximum, record) => Math.max(
                    maximum,
                    Number.isFinite(record.hydrationObservationCount) ? record.hydrationObservationCount : 0
                ), 0),
                hydrationUnstable: limitState.hydrationUnstable,
                hydrationUnstableCount: unstableRecords.length,
                emptyWindowGapDetected: limitState.emptyWindowGapDetected,
                identityOverflow: limitState.identityOverflow,
                imageIdentifierOverflow: limitState.imageIdentifierOverflow,
                imageLimitReached: limitState.imageLimitReached,
                imageTruncatedCount: limitState.imageTruncatedCount || 0,
                conflictSnapshotLimitReached: limitState.conflictSnapshotLimitReached,
                conflictSnapshotTruncatedCount: limitState.conflictSnapshotTruncatedCount || 0,
                boundaryProofInvalidated: limitState.boundaryProofInvalidated,
                scrollContainerReplaced,
                topologyLimitReached: orderState.topologyLimitReached,
                maxIterations: limits.maxIterations,
                maxDurationMs: limits.maxDurationMs,
                maxProgressIdleMs: limits.maxProgressIdleMs,
                settleMs: limits.settleMs,
                hydrationPollMs: limits.hydrationPollMs,
                hydrationMinSettleMs: limits.hydrationMinSettleMs,
                hydrationStablePasses: limits.hydrationStablePasses,
                maxHydrationRetries: limits.maxHydrationRetries,
                maxHydrationSettleMs: limits.maxHydrationSettleMs,
                maxHydrationObservations: limits.maxHydrationObservations,
                maxImagesPerRecord: limits.maxImagesPerRecord,
                maxConflictSnapshots: limits.maxConflictSnapshots,
                boundaryStablePasses: limits.boundaryStablePasses,
                boundaryQuietMs: limits.boundaryQuietMs,
                oldestBoundaryQuietMs: limits.oldestBoundaryQuietMs,
                maxIdentityMatches: limits.maxIdentityMatches,
                maxRecords: limits.maxRecords,
                maxWindowRecords: limits.maxWindowRecords,
                maxMountedTurnsPerWindow: limits.maxMountedTurnsPerWindow,
                maxTopologyNodes: limits.maxTopologyNodes,
                maxTopologyEdges: limits.maxTopologyEdges,
                maxDomScanNodes: limits.maxDomScanNodes,
                maxDomScanDepth: limits.maxDomScanDepth,
                maxDomCandidates: limits.maxDomCandidates,
                maxDomPanels: limits.maxDomPanels,
                maxDomControls: limits.maxDomControls,
                maxDomContentNodes: limits.maxDomContentNodes,
                maxTextCharsPerRecord: limits.maxTextCharsPerRecord,
                maxDomAttributeChars: limits.maxDomAttributeChars,
                domYieldEvery: limits.domYieldEvery,
                effectiveLimits: Object.assign({}, limits),
                limits: Object.assign({}, limits),
                restoration
            }),
            warnings: Array.from(warnings)
        };
    }

    function domAttributeRead(node, name, options) {
        if (!node || typeof node.getAttribute !== 'function') {
            return { value: null, truncated: false };
        }
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const maxChars = Math.min(
            COLLECTION_LIMITS.maxDomAttributeChars,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomAttributeChars)
                ? settings.maxDomAttributeChars
                : limits.maxDomAttributeChars || COLLECTION_LIMITS.maxDomAttributeChars))
        );
        let value = null;
        try {
            value = node.getAttribute(name);
        } catch (error) {
            return { value: null, truncated: false };
        }
        if (value === null || value === undefined) return { value: null, truncated: false };
        const bounded = boundedTextValue(value, maxChars);
        if (bounded.truncated && typeof settings.budget?.noteAttribute === 'function') {
            settings.budget.noteAttribute({ truncated: true });
        }
        return {
            value: bounded.truncated ? null : bounded.value,
            truncated: bounded.truncated,
            inputLength: bounded.inputLength
        };
    }

    function boundedDomProperty(node, property, options) {
        if (!node) return { value: null, truncated: false };
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const maxChars = Math.min(
            COLLECTION_LIMITS.maxDomAttributeChars,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomAttributeChars)
                ? settings.maxDomAttributeChars
                : limits.maxDomAttributeChars || COLLECTION_LIMITS.maxDomAttributeChars))
        );
        let value = null;
        try {
            value = node[property];
        } catch (error) {
            return { value: null, truncated: false };
        }
        if (typeof value !== 'string') return { value, truncated: false };
        const bounded = boundedTextValue(value, maxChars);
        if (bounded.truncated && typeof settings.budget?.noteAttribute === 'function') {
            settings.budget.noteAttribute({ truncated: true });
        }
        return {
            value: bounded.truncated ? null : bounded.value,
            truncated: bounded.truncated,
            inputLength: bounded.inputLength
        };
    }

    function domAttribute(node, name, options) {
        return domAttributeRead(node, name, options).value;
    }

    function domChildCount(node) {
        if (!node) return 0;
        const children = node.childNodes || node.children;
        if (!children || !Number.isFinite(Number(children.length))) return 0;
        return Math.max(0, Math.floor(Number(children.length)));
    }

    function domChildAt(node, index) {
        if (!node) return null;
        const children = node.childNodes || node.children;
        if (!children || index < 0 || index >= Number(children.length)) return null;
        try {
            return children[index] || null;
        } catch (error) {
            return null;
        }
    }

    function domDocumentRoot(doc) {
        if (!doc) return null;
        return doc.body || doc.documentElement || null;
    }

    function domOwnState(node, options) {
        if (!node) return { hidden: true, inactive: true, active: false };
        const settings = options || {};
        const read = name => domAttributeRead(node, name, settings);
        const hiddenAttribute = read('hidden');
        const inertAttribute = read('inert');
        const ariaHidden = String(read('aria-hidden').value || '').trim().toLowerCase();
        const dataState = String(read('data-state').value || '').trim().toLowerCase();
        const dataStatus = String(read('data-status').value || '').trim().toLowerCase();
        const dataActive = String(read('data-active').value || '').trim().toLowerCase();
        const dataCurrent = String(read('data-current').value || '').trim().toLowerCase();
        const dataOpen = String(read('data-open').value || '').trim().toLowerCase();
        const ariaExpanded = String(read('aria-expanded').value || '').trim().toLowerCase();
        const ariaCurrent = String(read('aria-current').value || '').trim().toLowerCase();
        const styleAttribute = read('style');
        const styleValue = styleAttribute.value || '';
        const classResult = boundedDomProperty(node, 'className', settings);
        const classAttribute = typeof classResult.value === 'string'
            ? { value: classResult.value, truncated: false }
            : read('class');
        const className = typeof classResult.value === 'string'
            ? classResult.value
            : (classAttribute.value || '');
        const attributeCapped = [hiddenAttribute, inertAttribute, styleAttribute, classResult,
            read('aria-hidden'), read('data-state'), read('data-status'), read('data-active'),
            read('data-current'), read('data-open'), read('aria-expanded'), read('aria-current'),
            classAttribute].some(attribute => attribute.truncated);
        const explicitInactive = [dataState, dataStatus, dataActive, dataCurrent, dataOpen, ariaExpanded, ariaCurrent]
            .some(value => ['false', 'closed', 'hidden', 'inactive', 'dismissed', 'none'].includes(value));
        const explicitActive = [dataState, dataStatus, dataActive, dataCurrent, dataOpen, ariaExpanded, ariaCurrent]
            .some(value => ['true', 'open', 'active', 'current', 'visible', 'expanded', 'step'].includes(value));
        const hidden = attributeCapped || node.hidden === true || hiddenAttribute.value !== null ||
            node.inert === true || inertAttribute.value !== null || ariaHidden === 'true' ||
            explicitInactive || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(styleValue) ||
            /(?:^|\s)(?:hidden|invisible|pointer-events-none)(?:\s|$)/i.test(className);
        return {
            hidden,
            inactive: explicitInactive,
            active: explicitActive,
            explicit: explicitActive || explicitInactive,
            attributeCapped
        };
    }

    function createDomTraversalBudget(options, limits) {
        const settings = options || {};
        const effectiveLimits = limits || COLLECTION_LIMITS;
        const maxNodes = Math.min(
            effectiveLimits.maxDomScanNodes,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomScanNodes)
                ? settings.maxDomScanNodes
                : effectiveLimits.maxDomScanNodes))
        );
        const maxDepth = Math.min(
            effectiveLimits.maxDomScanDepth,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomScanDepth)
                ? settings.maxDomScanDepth
                : effectiveLimits.maxDomScanDepth))
        );
        const clock = typeof settings.now === 'function'
            ? settings.now
            : () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now() : Date.now());
        const deadlineAt = Number.isFinite(Number(settings.deadlineAt))
            ? Number(settings.deadlineAt)
            : null;
        const shouldContinue = typeof settings.shouldContinue === 'function'
            ? settings.shouldContinue
            : (typeof settings.getRemainingMs === 'function'
                ? () => Number(settings.getRemainingMs()) > 0
                : (deadlineAt === null ? () => true : () => clock() < deadlineAt));
        const state = {
            maxNodes,
            maxDepth,
            scannedNodes: 0,
            depthCapped: false,
            nodeCapped: false,
            candidateCapped: false,
            timedOut: false,
            truncated: false,
            tokenInputCapped: false,
            tokenCountCapped: false,
            tokenLengthCapped: false,
            tokenWorkCapped: false,
            tokenCount: 0,
            attributeLimitReached: false,
            attributeTruncatedCount: 0,
            textLimitReached: false,
            textTruncatedCount: 0,
            lastCheckAt: 0,
            canContinue() {
                let allowed = true;
                try {
                    allowed = shouldContinue() !== false;
                } catch (error) {
                    allowed = false;
                }
                if (!allowed) {
                    state.timedOut = true;
                    state.truncated = true;
                }
                return allowed;
            },
            visit(depth) {
                if (!state.canContinue()) return false;
                const safeDepth = Number.isFinite(depth) ? Math.floor(depth) : 0;
                if (safeDepth > state.maxDepth) {
                    state.depthCapped = true;
                    state.truncated = true;
                    return false;
                }
                if (state.scannedNodes >= state.maxNodes) {
                    state.nodeCapped = true;
                    state.truncated = true;
                    return false;
                }
                state.scannedNodes++;
                state.lastCheckAt = state.scannedNodes;
                return state.canContinue();
            },
            capDepth() {
                state.depthCapped = true;
                state.truncated = true;
            },
            capNodes() {
                state.nodeCapped = true;
                state.truncated = true;
            },
            capCandidates() {
                state.candidateCapped = true;
                state.truncated = true;
            },
            noteTokenization(metadata) {
                const details = metadata || {};
                state.tokenInputCapped = state.tokenInputCapped || details.inputCapped === true;
                state.tokenCountCapped = state.tokenCountCapped || details.countCapped === true;
                state.tokenLengthCapped = state.tokenLengthCapped || details.lengthCapped === true;
                state.tokenWorkCapped = state.tokenWorkCapped || details.workCapped === true;
                if (Number.isFinite(details.tokenCount)) {
                    state.tokenCount = Math.max(state.tokenCount, Math.max(0, Math.floor(details.tokenCount)));
                }
                if (details.inputCapped || details.countCapped || details.lengthCapped || details.workCapped) {
                    state.truncated = true;
                }
            },
            noteAttribute(metadata) {
                if (!metadata?.truncated) return;
                state.attributeLimitReached = true;
                state.attributeTruncatedCount++;
                state.truncated = true;
            },
            noteText(metadata) {
                if (!metadata?.truncated) return;
                state.textLimitReached = true;
                state.textTruncatedCount = Math.max(
                    state.textTruncatedCount,
                    Number.isFinite(metadata.truncatedCount) ? metadata.truncatedCount : 1
                );
                state.truncated = true;
            },
            summary() {
                return {
                    scannedNodes: state.scannedNodes,
                    maxScannedNodes: state.maxNodes,
                    maxScanDepth: state.maxDepth,
                    depthCapped: state.depthCapped,
                    nodeCapped: state.nodeCapped,
                    candidateCapped: state.candidateCapped,
                    timedOut: state.timedOut,
                    truncated: state.truncated,
                    tokenInputCapped: state.tokenInputCapped,
                    tokenCountCapped: state.tokenCountCapped,
                    tokenLengthCapped: state.tokenLengthCapped,
                    tokenWorkCapped: state.tokenWorkCapped,
                    tokenLimitReached: state.tokenInputCapped || state.tokenCountCapped ||
                        state.tokenLengthCapped || state.tokenWorkCapped,
                    tokenCount: state.tokenCount,
                    attributeLimitReached: state.attributeLimitReached,
                    attributeTruncatedCount: state.attributeTruncatedCount,
                    textLimitReached: state.textLimitReached,
                    textTruncatedCount: state.textTruncatedCount
                };
            }
        };
        return state;
    }

    function boundedDomWalk(root, visitor, options) {
        const settings = options || {};
        const budget = settings.budget || createDomTraversalBudget(settings, settings.limits || COLLECTION_LIMITS);
        const includeRoot = settings.includeRoot !== false;
        const stack = [];
        if (root && includeRoot) stack.push({ node: root, depth: 0 });
        else if (root) {
            const childCount = domChildCount(root);
            const room = Math.max(0, budget.maxNodes - budget.scannedNodes);
            if (childCount > room) budget.capNodes();
            for (let index = Math.min(childCount, room) - 1; index >= 0; index--) {
                const child = domChildAt(root, index);
                if (child) stack.push({ node: child, depth: 1 });
            }
        }
        let stopped = false;
        while (stack.length > 0 && !stopped) {
            const entry = stack.pop();
            if (!entry || !entry.node) continue;
            if (!budget.visit(entry.depth)) break;
            let action = null;
            try {
                action = visitor(entry.node, entry.depth, budget) || null;
            } catch (error) {
                budget.truncated = true;
                action = { stop: true, error };
            }
            if (action && action.stop) {
                stopped = true;
                break;
            }
            if (action && action.skipChildren) continue;
            const childCount = domChildCount(entry.node);
            if (childCount === 0) continue;
            if (entry.depth >= budget.maxDepth) {
                budget.capDepth();
                continue;
            }
            const room = Math.max(0, budget.maxNodes - budget.scannedNodes - stack.length);
            const acceptedChildren = Math.min(childCount, room);
            if (acceptedChildren < childCount) budget.capNodes();
            for (let index = acceptedChildren - 1; index >= 0; index--) {
                const child = domChildAt(entry.node, index);
                if (child) stack.push({ node: child, depth: entry.depth + 1 });
            }
        }
        const summary = budget.summary();
        return Object.assign(summary, { stopped });
    }

    function boundedMatches(node, selector) {
        if (!node || typeof node.matches !== 'function') return false;
        try {
            return node.matches(selector);
        } catch (error) {
            return false;
        }
    }

    function boundedQueryNodes(root, selector, options) {
        const settings = options || {};
        const budget = settings.budget || createDomTraversalBudget(settings, settings.limits || COLLECTION_LIMITS);
        const maxResults = Math.min(
            Number.isFinite(settings.maxResults) ? Math.max(1, Math.floor(settings.maxResults)) : COLLECTION_LIMITS.maxDomCandidates,
            settings.limits?.maxDomCandidates || COLLECTION_LIMITS.maxDomCandidates
        );
        const nodes = [];
        let resultCapped = false;
        const includeRoot = settings.includeRoot !== false;
        const walkResult = boundedDomWalk(root, (node, depth) => {
            if (includeRoot || node !== root) {
                if (boundedMatches(node, selector)) {
                    if (nodes.length >= maxResults) {
                        resultCapped = maxResults > 1;
                        if (resultCapped && typeof budget.capCandidates === 'function') budget.capCandidates();
                        return { stop: true };
                    }
                    nodes.push(node);
                    if (nodes.length >= maxResults) {
                        resultCapped = maxResults > 1;
                        if (resultCapped && typeof budget.capCandidates === 'function') budget.capCandidates();
                        return { stop: true };
                    }
                }
            }
            return null;
        }, Object.assign({}, settings, { budget, includeRoot }));
        return {
            nodes,
            truncated: Boolean(resultCapped || walkResult.truncated),
            resultCapped,
            timedOut: walkResult.timedOut,
            depthCapped: walkResult.depthCapped,
            nodeCapped: walkResult.nodeCapped,
            scannedNodes: walkResult.scannedNodes
        };
    }

    function boundedFirstNode(root, selector, options) {
        const result = boundedQueryNodes(root, selector, Object.assign({}, options || {}, { maxResults: 1 }));
        return result.nodes[0] || null;
    }

    function boundedCloneSubtree(root, options) {
        const settings = options || {};
        const budget = settings.budget || createDomTraversalBudget(settings, settings.limits || COLLECTION_LIMITS);
        const limits = settings.limits || COLLECTION_LIMITS;
        if (!root || domNodeIsHidden(root, {
            budget,
            limits,
            maxDepth: budget.maxDepth,
            shouldContinue: budget.canContinue
        })) return Object.assign({ clone: null }, budget.summary());
        const cloneNode = (source, depth) => {
            if (!source || !budget.visit(depth)) return null;
            // The root's ancestors were checked once above. Recursion visits
            // only children of visible parents, so each child needs only its
            // own hidden state checked instead of rescanning every ancestor.
            if (depth > 0 && domOwnState(source, { budget, limits }).hidden) return null;
            let clone = null;
            try {
                clone = typeof source.cloneNode === 'function' ? source.cloneNode(false) : null;
            } catch (error) {
                clone = null;
            }
            if (!clone) return null;
            const childCount = domChildCount(source);
            if (childCount === 0) return clone;
            if (depth >= budget.maxDepth) {
                budget.capDepth();
                return clone;
            }
            for (let index = 0; index < childCount; index++) {
                if (!budget.canContinue()) break;
                const childClone = cloneNode(domChildAt(source, index), depth + 1);
                if (childClone && typeof clone.appendChild === 'function') clone.appendChild(childClone);
                if (budget.nodeCapped || budget.timedOut) break;
            }
            return clone;
        };
        const clone = cloneNode(root, 0);
        return Object.assign({ clone }, budget.summary());
    }

    function boundedNodeText(root, options) {
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const budget = settings.budget || createDomTraversalBudget(settings, limits);
        const maxChars = Math.min(
            COLLECTION_LIMITS.maxTextCharsPerRecord,
            Math.max(0, Math.floor(Number.isFinite(settings.maxTextChars)
                ? settings.maxTextChars
                : limits.maxTextCharsPerRecord || COLLECTION_LIMITS.maxTextCharsPerRecord))
        );
        let text = '';
        let truncated = false;
        let truncatedCount = 0;
        let textLimitReached = false;
        const append = value => {
            if (value === null || value === undefined) return;
            const bounded = boundedTextValue(value, Math.max(0, maxChars - text.length));
            text += bounded.value;
            if (bounded.truncated) {
                truncated = true;
                textLimitReached = true;
                truncatedCount += bounded.truncatedCount || 0;
            }
        };
        const visit = (node, depth) => {
            if (!node || text.length >= maxChars) {
                if (node && text.length >= maxChars) {
                    truncated = true;
                    textLimitReached = true;
                }
                return;
            }
            if (!budget.visit(depth)) {
                truncated = true;
                return;
            }
            if (!settings.assumeVisible && domNodeIsHidden(node, {
                budget,
                limits,
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            })) return;
            const nodeType = Number(node.nodeType);
            if (nodeType === 3 || nodeType === 4) {
                let value = null;
                try {
                    value = node.nodeValue !== undefined ? node.nodeValue : node.data;
                } catch (error) {
                    value = null;
                }
                append(value);
                return;
            }
            // Fixture and DOM-compatible test nodes may expose direct text in
            // a private slot instead of a text-node child. This read is still
            // bounded before it can enter the export.
            const hasFixtureText = typeof node._text === 'string';
            if (hasFixtureText) append(node._text);
            const childCount = domChildCount(node);
            for (let index = 0; index < childCount; index++) {
                if (!budget.canContinue()) {
                    truncated = true;
                    break;
                }
                visit(domChildAt(node, index), depth + 1);
                if (text.length >= maxChars) {
                    if (index + 1 < childCount) {
                        truncated = true;
                        textLimitReached = true;
                    }
                    break;
                }
            }
            if (typeof node._insertedText === 'string') append(node._insertedText);
        };
        visit(root, 0);
        if (textLimitReached && typeof budget.noteText === 'function') {
            budget.noteText({ truncated: true, truncatedCount: truncatedCount || 1 });
        }
        return { text, truncated, truncatedCount, textLimitReached };
    }

    function replaceDomNode(node, value) {
        if (!node) return;
        if (typeof node.replaceWith === 'function') {
            node.replaceWith(value);
            return;
        }
        if (typeof node.insertAdjacentText === 'function') node.insertAdjacentText('afterend', String(value || ''));
        if (typeof node.remove === 'function') node.remove();
    }

    function boundedClosest(node, predicate, maxDepth, shouldContinue) {
        let current = node;
        let depth = 0;
        const limit = Math.max(1, Math.floor(Number.isFinite(maxDepth) ? maxDepth : COLLECTION_LIMITS.maxDomScanDepth));
        while (current && depth++ <= limit) {
            if (typeof shouldContinue === 'function' && !shouldContinue()) break;
            if (predicate(current)) return current;
            current = current.parentElement || null;
        }
        return null;
    }

    function domTokens(value, options) {
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const budget = settings.budget;
        const maxInput = Math.min(
            COLLECTION_LIMITS.maxDomTokenInputChars,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomTokenInputChars)
                ? settings.maxDomTokenInputChars
                : limits.maxDomTokenInputChars || COLLECTION_LIMITS.maxDomTokenInputChars))
        );
        const maxTokens = Math.min(
            COLLECTION_LIMITS.maxDomTokens,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomTokens)
                ? settings.maxDomTokens
                : limits.maxDomTokens || COLLECTION_LIMITS.maxDomTokens))
        );
        const maxTokenChars = Math.min(
            COLLECTION_LIMITS.maxDomTokenChars,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomTokenChars)
                ? settings.maxDomTokenChars
                : limits.maxDomTokenChars || COLLECTION_LIMITS.maxDomTokenChars))
        );
        let raw = '';
        try {
            raw = typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value));
        } catch (error) {
            raw = '';
        }
        const inputCapped = raw.length > maxInput;
        const scanLength = Math.min(raw.length, maxInput);
        const tokens = [];
        let tokenStart = -1;
        let countCapped = false;
        let lengthCapped = false;
        let workCapped = false;
        const checkEvery = Math.max(1, Math.floor(Number.isFinite(limits.domYieldEvery)
            ? limits.domYieldEvery : COLLECTION_LIMITS.domYieldEvery));
        const canWork = index => {
            if (typeof budget?.canContinue !== 'function' || index % checkEvery !== 0) return true;
            if (budget.canContinue()) return true;
            workCapped = true;
            return false;
        };
        const finishToken = end => {
            if (tokenStart < 0) return true;
            const length = Math.max(0, end - tokenStart);
            if (length > maxTokenChars) {
                lengthCapped = true;
                return true;
            }
            if (tokens.length >= maxTokens) {
                countCapped = true;
                return false;
            }
            tokens.push(raw.slice(tokenStart, end));
            return true;
        };
        for (let index = 0; index < scanLength; index++) {
            if (!canWork(index)) break;
            if (/\s/.test(raw[index])) {
                if (!finishToken(index)) break;
                tokenStart = -1;
            } else if (tokenStart < 0) {
                tokenStart = index;
            }
        }
        if (!workCapped && !countCapped && tokenStart >= 0 && !inputCapped) finishToken(scanLength);
        const truncated = inputCapped || countCapped || lengthCapped || workCapped;
        const metadata = {
            inputCapped,
            countCapped,
            lengthCapped,
            workCapped,
            truncated,
            tokenCount: tokens.length
        };
        Object.defineProperties(tokens, {
            truncated: { configurable: true, enumerable: false, value: truncated },
            tokenInputCapped: { configurable: true, enumerable: false, value: inputCapped },
            tokenCountCapped: { configurable: true, enumerable: false, value: countCapped },
            tokenLengthCapped: { configurable: true, enumerable: false, value: lengthCapped },
            tokenWorkCapped: { configurable: true, enumerable: false, value: workCapped },
            tokenCount: { configurable: true, enumerable: false, value: tokens.length }
        });
        if (typeof budget?.noteTokenization === 'function') budget.noteTokenization(metadata);
        return tokens;
    }

    function inspectDomAncestors(node, options) {
        const settings = options || {};
        const maxDepth = Math.min(
            COLLECTION_LIMITS.maxDomScanDepth,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDepth)
                ? settings.maxDepth
                : COLLECTION_LIMITS.maxDomScanDepth))
        );
        const shouldContinue = typeof settings.shouldContinue === 'function'
            ? settings.shouldContinue
            : (settings.budget && typeof settings.budget.canContinue === 'function'
                ? settings.budget.canContinue
                : () => true);
        let current = node;
        let depth = 0;
        while (current) {
            if (depth > maxDepth) {
                if (settings.budget && typeof settings.budget.capDepth === 'function') settings.budget.capDepth();
                return { hidden: true, capped: true, timedOut: false };
            }
            if (!shouldContinue()) return { hidden: true, capped: true, timedOut: true };
            const state = domOwnState(current, settings);
            if (state.hidden) return { hidden: true, capped: false, timedOut: false };
            current = current.parentElement || null;
            depth++;
        }
        return { hidden: false, capped: false, timedOut: false };
    }

    function domNodeIsHidden(node, options) {
        if (!node) return true;
        return inspectDomAncestors(node, options).hidden;
    }

    function domNodeIsConnected(node) {
        if (!node || node.isConnected === false) return false;
        if (typeof document !== 'undefined' && node.ownerDocument && node.ownerDocument !== document) return false;
        return true;
    }

    function domNodeIsWithin(container, node, options) {
        if (!container || !node) return false;
        if (container === node) return true;
        const settings = options || {};
        const maxDepth = Math.min(
            COLLECTION_LIMITS.maxDomScanDepth,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDepth)
                ? settings.maxDepth
                : COLLECTION_LIMITS.maxDomScanDepth))
        );
        let current = node.parentElement || null;
        let depth = 0;
        while (current && depth++ <= maxDepth) {
            if (typeof settings.shouldContinue === 'function' && !settings.shouldContinue()) return false;
            if (current === container) return true;
            current = current.parentElement || null;
        }
        return false;
    }

    function domNodeHasVisibleMembership(node, options) {
        if (!domNodeIsConnected(node) || domNodeIsHidden(node, options)) return false;
        try {
            const rect = typeof node.getBoundingClientRect === 'function'
                ? node.getBoundingClientRect()
                : null;
            if (rect && Number.isFinite(rect.width) && rect.width === 0) return false;
            if (rect && Number.isFinite(rect.height) && rect.height === 0) return false;
        } catch (error) {
            return false;
        }
        return true;
    }

    function domNodeIsVisible(node, options) {
        if (domNodeIsHidden(node, options)) return false;
        let rect = null;
        try {
            rect = typeof node.getBoundingClientRect === 'function'
                ? node.getBoundingClientRect()
                : null;
        } catch (error) {
            return false;
        }
        if (rect) {
            if (Number.isFinite(rect.width) && rect.width === 0) return false;
            if (Number.isFinite(rect.height) && rect.height === 0) return false;
            if (typeof window !== 'undefined' && Number.isFinite(window.innerHeight) &&
                Number.isFinite(rect.top) && Number.isFinite(rect.bottom) &&
                (rect.bottom <= 0 || rect.top >= window.innerHeight)) return false;
        }
        return true;
    }

    function domNodeActiveState(node, options) {
        for (const attribute of [
            'data-state', 'data-status', 'data-active', 'data-current', 'data-open',
            'aria-expanded', 'aria-current', 'aria-hidden'
        ]) {
            const value = String(domAttribute(node, attribute, options) || '').trim().toLowerCase();
            if (!value) continue;
            if (attribute === 'aria-hidden') {
                if (value === 'true') return false;
                if (value === 'false') return true;
                continue;
            }
            if (['false', 'closed', 'hidden', 'inactive', 'dismissed', 'none'].includes(value)) return false;
            if (['true', 'open', 'active', 'current', 'visible', 'expanded', 'step'].includes(value)) return true;
        }
        return null;
    }

    function namespacedPortalIdentity(value, namespace) {
        const bounded = boundIdentifier(value);
        if (bounded.state !== 'valid') return { value: null, conflict: false };
        const explicit = bounded.value.match(/^([a-z][a-z0-9_-]*):(.*)$/i);
        if (explicit && explicit[1].toLowerCase() !== namespace) {
            return { value: null, conflict: true };
        }
        const rawValue = explicit ? explicit[2] : bounded.value;
        const boundedRaw = boundIdentifier(rawValue);
        if (boundedRaw.state !== 'valid') return { value: null, conflict: true };
        return { value: `${namespace}:${boundedRaw.value}`, conflict: false };
    }

    function portalTurnIdentityDimensions(turn, identity) {
        const dimensions = { message: null, turn: null, node: null };
        const key = boundIdentifier(identity?.key);
        if (key.state === 'valid') {
            const keyPrefix = key.value.match(/^([a-z][a-z0-9_-]*):/i)?.[1]?.toLowerCase();
            if (keyPrefix === 'message' || keyPrefix === 'turn') dimensions[keyPrefix] = key.value;
        }
        const turnIdentityAttributes = [
            ['message', 'data-message-id'],
            ['message', 'data-message-key'],
            ['turn', 'data-turn-id'],
            ['turn', 'data-conversation-turn-id'],
            ['node', 'data-node-id'],
            ['node', 'data-message-node-id']
        ];
        for (const [namespace, attribute] of turnIdentityAttributes) {
            const parsed = namespacedPortalIdentity(domAttribute(turn, attribute), namespace);
            if (parsed.value && !dimensions[namespace]) dimensions[namespace] = parsed.value;
        }
        const node = namespacedPortalIdentity(identity?.nodeIdentity, 'node');
        if (node.value) dimensions.node = dimensions.node || node.value;
        return dimensions;
    }

    function portalPanelIdentityEvidence(panel, turn, identity, options) {
        const settings = options || {};
        const target = portalTurnIdentityDimensions(turn, identity);
        const attributes = [
            ['message', 'data-message-id'],
            ['message', 'data-owner-message-id'],
            ['message', 'data-for-message-id'],
            ['message', 'data-message-key'],
            ['turn', 'data-turn-id'],
            ['turn', 'data-conversation-turn-id'],
            ['turn', 'data-for-turn-id'],
            ['turn', 'data-turn-key'],
            ['node', 'data-node-id'],
            ['node', 'data-message-node-id']
        ];
        let present = false;
        let matched = false;
        for (const [namespace, attribute] of attributes) {
            const attributeRead = domAttributeRead(panel, attribute, settings);
            if (attributeRead.truncated) {
                settings.budget?.noteTokenization?.({ inputCapped: true });
                return { present: true, matched: false, conflict: false, uncertain: true };
            }
            const values = domTokens(attributeRead.value, settings);
            if (values.length === 0) continue;
            if (values.truncated) {
                return { present: true, matched: false, conflict: false, uncertain: true };
            }
            present = true;
            for (const value of values) {
                const parsed = namespacedPortalIdentity(value, namespace);
                if (parsed.conflict || !parsed.value || !target[namespace] ||
                    target[namespace] !== parsed.value) {
                    return { present: true, matched: false, conflict: true };
                }
                matched = true;
            }
        }
        return { present, matched, conflict: false };
    }

    function portalPanelBelongsToTurn(panel, turn, identity, controls, options) {
        if (!panel || !turn) return false;
        const settings = options || {};
        const identityEvidence = portalPanelIdentityEvidence(panel, turn, identity, settings);
        if (identityEvidence.conflict || identityEvidence.uncertain) return false;
        const contained = domNodeIsWithin(turn, panel, {
            maxDepth: settings.budget?.maxDepth || COLLECTION_LIMITS.maxDomScanDepth,
            shouldContinue: settings.budget?.canContinue
        });
        const panelId = domAttribute(panel, 'id');
        const panelControlReferences = [];
        for (const attribute of [
            'aria-labelledby', 'aria-controls', 'data-owner-control-id', 'data-trigger-id'
        ]) {
            const values = domTokens(domAttribute(panel, attribute), settings);
            if (values.truncated) return false;
            panelControlReferences.push(...values);
        }
        for (const control of controls) {
            const controlId = domAttribute(control, 'id');
            const controlReferences = domTokens(domAttribute(control, 'aria-controls'), settings);
            if (controlReferences.truncated) return false;
            const controlsPanel = panelId && controlReferences.includes(panelId);
            const panelLabelsControl = controlId && panelControlReferences.includes(controlId);
            if (controlsPanel || panelLabelsControl) {
                if (identityEvidence.present && !identityEvidence.matched) return false;
                return true;
            }
        }
        if (identityEvidence.matched) return true;
        const turnRelations = [];
        for (const attribute of ['aria-controls', 'aria-owns']) {
            const values = domTokens(domAttribute(turn, attribute), settings);
            if (values.truncated) return false;
            turnRelations.push(...values);
        }
        if (panelId && turnRelations.includes(panelId)) return true;
        return contained;
    }

    function portalPanelIsCurrent(panel, controls, options) {
        const settings = options || {};
        const visibilityOptions = {
            maxDepth: settings.budget?.maxDepth || COLLECTION_LIMITS.maxDomScanDepth,
            shouldContinue: settings.budget?.canContinue,
            budget: settings.budget,
            limits: settings.limits || COLLECTION_LIMITS
        };
        if (!domNodeIsVisible(panel, visibilityOptions)) return false;
        const panelState = domNodeActiveState(panel, settings);
        // Ownership alone is insufficient for a portal. Both sides of the
        // relation must explicitly prove that they are the current/open
        // surface; unknown state is stale/pending evidence.
        if (panelState !== true) return false;
        let activeControl = false;
        for (const control of controls) {
            if (!domNodeIsVisible(control, visibilityOptions)) continue;
            if (domNodeActiveState(control, settings) === true) activeControl = true;
        }
        return activeControl;
    }

    function isConversationTurnNode(node, options) {
        const testId = domAttribute(node, 'data-testid', options);
        return (typeof testId === 'string' && testId.startsWith('conversation-turn-')) ||
            domAttribute(node, 'data-turn-key', options) !== null;
    }

    function indexedConversationTurns(root) {
        if (!root || typeof root.querySelectorAll !== 'function') return null;
        try {
            // ChatGPT mounts only a small window of turns. Native selector
            // lookup avoids spending the DOM walk budget on message content,
            // navigation, and other unrelated page nodes.
            const legacyTurns = root.querySelectorAll('[data-testid^="conversation-turn-"]');
            // The current ChatGPT page mounts exchange wrappers under
            // data-turn-key and no longer supplies conversation-turn test IDs.
            return legacyTurns.length > 0 ? legacyTurns : root.querySelectorAll('[data-turn-key]');
        } catch (error) {
            return null;
        }
    }

    function hasConversationTurnAncestor(node, root, budget, limits) {
        let ancestor = node?.parentElement || null;
        let depth = 0;
        while (ancestor && ancestor !== root) {
            if (!budget.canContinue()) return true;
            if (depth++ >= budget.maxDepth) {
                budget.capDepth();
                return true;
            }
            if (isConversationTurnNode(ancestor, { budget, limits })) return true;
            ancestor = ancestor.parentElement || null;
        }
        return false;
    }

    function domNodeCurrentEvidence(node, doc, options) {
        if (!node) return false;
        if (doc && doc.scrollingElement === node) return true;
        return domNodeActiveState(node, options) === true;
    }

    function findConversationRootCandidate(turn, turnCandidates, options) {
        const settings = options || {};
        const doc = settings.document || (typeof document !== 'undefined' ? document : null);
        const budget = settings.budget || createDomTraversalBudget(settings, settings.limits || COLLECTION_LIMITS);
        const candidates = Array.isArray(turnCandidates) && turnCandidates.length > 0
            ? turnCandidates
            : [turn];
        const ancestors = [];
        let node = turn?.parentElement || null;
        let depth = 0;
        let highest = null;
        let explicit = null;
        while (node) {
            if (!budget.canContinue()) return { root: null, timedOut: true };
            if (depth > budget.maxDepth) {
                budget.capDepth();
                return { root: null, depthCapped: true, timedOut: false };
            }
            if (doc && (node === doc.body || node === doc.documentElement)) break;
            const state = domOwnState(node, {
                budget,
                limits: settings.limits || COLLECTION_LIMITS,
                shouldContinue: budget.canContinue
            });
            if (state.hidden) return { root: null, inactive: true, timedOut: false };
            ancestors.push(node);
            highest = node;
            if (state.active && !explicit) explicit = node;
            node = node.parentElement || null;
            depth++;
        }
        if (explicit) return { root: explicit, timedOut: false };

        // Find the first ancestor boundary whose parent has more than one
        // turn-bearing branch. If those branches are turns themselves, the
        // parent is the conversation root; otherwise the current branch is
        // the root. This keeps multiple turns in one wrapper together while
        // separating sibling wrappers before either can collapse into body.
        for (const ancestor of ancestors) {
            if (!budget.canContinue()) return { root: null, timedOut: true };
            const parent = ancestor.parentElement || null;
            if (!parent) continue;
            const branches = new Set([ancestor]);
            let timedOut = false;
            for (const other of candidates) {
                if (!other || other === turn) continue;
                let branch = other;
                let branchDepth = 0;
                while (branch && branch.parentElement && branch.parentElement !== parent &&
                       branchDepth++ <= budget.maxDepth) {
                    if (!budget.canContinue()) {
                        timedOut = true;
                        break;
                    }
                    branch = branch.parentElement;
                }
                if (timedOut) break;
                if (branch && branch.parentElement === parent) branches.add(branch);
            }
            if (timedOut) return { root: null, timedOut: true };
            if (branches.size > 1) {
                const turnBranches = Array.from(branches).some(branch =>
                    isConversationTurnNode(branch, { budget, limits: settings.limits || COLLECTION_LIMITS }));
                return { root: turnBranches ? parent : ancestor, timedOut: false };
            }
        }
        return { root: highest, timedOut: false };
    }

    function findConversationScrollContainerForTurn(turn, options) {
        const settings = options || {};
        const doc = settings.document || (typeof document !== 'undefined' ? document : null);
        const budget = settings.budget || createDomTraversalBudget(settings, settings.limits || COLLECTION_LIMITS);
        const rootCandidateResult = settings.rootCandidate !== undefined
            ? { root: settings.rootCandidate, timedOut: false }
            : findConversationRootCandidate(turn, settings.turnCandidates, {
                document: doc,
                budget,
                limits: settings.limits || COLLECTION_LIMITS,
                shouldContinue: settings.shouldContinue,
                getRemainingMs: settings.getRemainingMs,
                maxDomScanDepth: settings.maxDomScanDepth
            });
        if (rootCandidateResult.timedOut || rootCandidateResult.depthCapped) {
            return {
                container: null,
                rootCandidate: rootCandidateResult.root || null,
                ambiguous: true,
                timedOut: rootCandidateResult.timedOut,
                depthCapped: rootCandidateResult.depthCapped
            };
        }
        let node = turn?.parentElement || null;
        let depth = 0;
        let fallback = null;
        let firstScrollable = null;
        let explicitSurface = null;
        let sawExplicitActive = false;
        while (node) {
            if (!budget.canContinue()) return { container: null, ambiguous: true, timedOut: true };
            if (depth > budget.maxDepth) {
                budget.capDepth();
                return { container: null, ambiguous: true, depthCapped: true, timedOut: false };
            }
            const state = domOwnState(node, { budget, limits: settings.limits || COLLECTION_LIMITS, shouldContinue: budget.canContinue });
            if (state.hidden) return { container: null, ambiguous: false, inactive: true };
            if (state.active) sawExplicitActive = true;
            if (!explicitSurface && state.active) explicitSurface = node;
            if (!fallback) fallback = node;
            const range = Math.max(0,
                Number(node.scrollHeight || 0) - Number(node.clientHeight || 0));
            if (!firstScrollable && range > 1) firstScrollable = node;
            if (doc && (node === doc.body || node === doc.documentElement)) break;
            node = node.parentElement || null;
            depth++;
        }
        // In Chromium the page may measure its range on <body> while scrollTop
        // is controlled by document.scrollingElement (<html>). The ancestor
        // walk stops at body, so map that document-level range to the actual
        // scrolling target. Keep a nearer conversation scroller when present.
        const documentScroller = doc && doc.scrollingElement;
        const scrollTarget = firstScrollable && doc &&
            (firstScrollable === doc.body || firstScrollable === doc.documentElement)
            ? (documentScroller || firstScrollable)
            : firstScrollable;
        const container = explicitSurface || scrollTarget || fallback;
        if (!container || !domNodeIsConnected(container) || domNodeIsHidden(container, {
            budget,
            limits: settings.limits || COLLECTION_LIMITS,
            maxDepth: budget.maxDepth,
            shouldContinue: budget.canContinue
        })) {
            return { container: null, ambiguous: true, activeEvidence: false };
        }
        return {
            container,
            rootCandidate: rootCandidateResult.root || null,
            activeEvidence: domNodeCurrentEvidence(container, doc, {
                budget,
                limits: settings.limits || COLLECTION_LIMITS
            }) ||
                (sawExplicitActive && explicitSurface === container),
            explicitActiveEvidence: Boolean(sawExplicitActive && explicitSurface === container)
        };
    }

    function discoverActiveConversationSurface(options) {
        const settings = options || {};
        const doc = settings.document || (typeof document !== 'undefined' ? document : null);
        const limits = settings.limits || COLLECTION_LIMITS;
        const budget = settings.budget || createDomTraversalBudget(settings, limits);
        const root = settings.root || domDocumentRoot(doc);
        const result = {
            turns: [],
            container: null,
            groups: [],
            ambiguous: false,
            reason: null,
            candidateCount: 0,
            excludedCount: 0,
            scopeScanTruncated: false,
            scopeDepthCapped: false,
            scopeNodeCapped: false,
            scopeCandidateCapped: false,
            scopeTimedOut: false,
            domDeadlineReached: false,
            workLimitReached: false,
            scannedNodes: 0,
            domTokenLimitReached: false,
            domTokenInputLimitReached: false,
            domTokenCountLimitReached: false,
            domTokenLengthLimitReached: false,
            domTokenWorkLimitReached: false,
            domAttributeLimitReached: false,
            domAttributeTruncatedCount: 0,
            textLimitReached: false,
            textTruncatedCount: 0,
            maxScannedNodes: budget.maxNodes,
            maxScanDepth: budget.maxDepth
        };
        const finishDiscovery = () => {
            const summary = budget.summary();
            result.scannedNodes = Math.max(result.scannedNodes || 0, summary.scannedNodes || 0);
            result.scopeScanTruncated = Boolean(result.scopeScanTruncated || summary.truncated);
            result.scopeDepthCapped = Boolean(result.scopeDepthCapped || summary.depthCapped);
            result.scopeNodeCapped = Boolean(result.scopeNodeCapped || summary.nodeCapped);
            result.scopeCandidateCapped = Boolean(result.scopeCandidateCapped || summary.candidateCapped);
            result.scopeTimedOut = Boolean(result.scopeTimedOut || summary.timedOut);
            result.domDeadlineReached = Boolean(result.domDeadlineReached || summary.timedOut);
            result.workLimitReached = Boolean(
                result.workLimitReached || summary.timedOut || summary.truncated
            );
            result.domTokenLimitReached = Boolean(result.domTokenLimitReached || summary.tokenLimitReached);
            result.domTokenInputLimitReached = Boolean(result.domTokenInputLimitReached || summary.tokenInputCapped);
            result.domTokenCountLimitReached = Boolean(result.domTokenCountLimitReached || summary.tokenCountCapped);
            result.domTokenLengthLimitReached = Boolean(result.domTokenLengthLimitReached || summary.tokenLengthCapped);
            result.domTokenWorkLimitReached = Boolean(result.domTokenWorkLimitReached || summary.tokenWorkCapped);
            result.domAttributeLimitReached = Boolean(result.domAttributeLimitReached || summary.attributeLimitReached);
            result.domAttributeTruncatedCount = Math.max(
                result.domAttributeTruncatedCount || 0,
                summary.attributeTruncatedCount || 0
            );
            result.textLimitReached = Boolean(result.textLimitReached || summary.textLimitReached);
            result.textTruncatedCount = Math.max(
                result.textTruncatedCount || 0,
                summary.textTruncatedCount || 0
            );
            if (result.scopeTimedOut) {
                result.ambiguous = true;
                result.reason = result.reason || 'conversation-surface-scan-deadline';
            }
            return result;
        };
        // Check the deadline before validating the root. This preserves a
        // bounded scan failure instead of allowing an expired discovery to
        // look like an ordinary empty chat.
        if (!budget.canContinue()) {
            result.ambiguous = true;
            result.reason = 'conversation-surface-scan-deadline';
            return finishDiscovery();
        }
        if (!root || !domNodeIsConnected(root) || domNodeIsHidden(root, {
            budget,
            limits,
            maxDepth: budget.maxDepth,
            shouldContinue: budget.canContinue
        })) {
            result.reason = 'document-surface-unavailable';
            result.ambiguous = true;
            return finishDiscovery();
        }
        const groups = new Map();
        const turnCandidates = [];
        const maxCandidates = Math.min(
            limits.maxDomCandidates,
            Math.max(1, Math.floor(Number.isFinite(settings.maxDomCandidates)
                ? settings.maxDomCandidates : limits.maxDomCandidates))
        );
        const considerTurn = node => {
            if (result.candidateCount >= maxCandidates) {
                result.scopeScanTruncated = true;
                result.reason = 'conversation-turn-candidate-limit';
                result.ambiguous = true;
                budget.capCandidates();
                return false;
            }
            result.candidateCount++;
            if (!domNodeIsConnected(node) || !domNodeHasVisibleMembership(node, {
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            })) {
                result.excludedCount++;
                return true;
            }
            turnCandidates.push(node);
            return true;
        };
        // Query the document when available: React may mount a conversation
        // portal beside <body>, and document.querySelectorAll is the same
        // view an operator sees in DevTools. Explicit test roots stay scoped.
        const selectorRoot = !settings.root && doc && typeof doc.querySelectorAll === 'function'
            ? doc : root;
        let indexedTurns = indexedConversationTurns(selectorRoot);
        if (indexedTurns === null && selectorRoot !== root) indexedTurns = indexedConversationTurns(root);
        if (indexedTurns !== null) {
            if (isConversationTurnNode(root, { budget, limits }) && budget.visit(0)) {
                considerTurn(root);
            }
            for (let index = 0; index < indexedTurns.length; index++) {
                if (!budget.visit(0)) break;
                const node = indexedTurns[index];
                if (!isConversationTurnNode(node, { budget, limits }) ||
                    hasConversationTurnAncestor(node, root, budget, limits)) continue;
                if (!considerTurn(node)) break;
            }
        } else {
            boundedDomWalk(root, node => {
                const ownState = domOwnState(node, { budget, limits, shouldContinue: budget.canContinue });
                if (ownState.hidden) return { skipChildren: true };
                if (!isConversationTurnNode(node, { budget, limits })) return null;
                return considerTurn(node) ? { skipChildren: true } : { stop: true };
            }, { budget, limits, includeRoot: true });
        }
        for (const node of turnCandidates) {
            if (!budget.canContinue()) {
                result.ambiguous = true;
                result.reason = result.reason || 'conversation-surface-scan-deadline';
                break;
            }
            const rootCandidate = findConversationRootCandidate(node, turnCandidates, {
                document: doc,
                budget,
                limits,
                shouldContinue: settings.shouldContinue,
                getRemainingMs: settings.getRemainingMs,
                maxDomScanDepth: settings.maxDomScanDepth
            });
            const membership = findConversationScrollContainerForTurn(node, {
                document: doc,
                budget,
                limits,
                rootCandidate: rootCandidate.root,
                shouldContinue: settings.shouldContinue,
                getRemainingMs: settings.getRemainingMs,
                maxDomScanDepth: settings.maxDomScanDepth
            });
            if (!membership.container) {
                result.ambiguous = true;
                result.reason = result.reason || 'conversation-turn-membership-ambiguous';
                continue;
            }
            const range = Math.max(0,
                Number(membership.container.scrollHeight || 0) - Number(membership.container.clientHeight || 0));
            // A virtualized conversation can wrap every turn separately.
            // Those wrappers are not separate conversations when they share
            // the same inner scroll surface. Use that stable surface as the
            // group/root identity; a document-level scroller still retains
            // distinct roots so visible sibling conversations remain
            // ambiguous rather than being mixed.
            const innerScroller = range > 1 && doc &&
                membership.container !== doc.scrollingElement &&
                membership.container !== doc.body &&
                membership.container !== doc.documentElement;
            const groupKey = innerScroller
                ? membership.container
                : (membership.rootCandidate || membership.container);
            const groupRoot = innerScroller
                ? membership.container
                : (membership.rootCandidate || null);
            let group = groups.get(groupKey);
            if (!group) {
                group = {
                    container: membership.container,
                    rootCandidate: groupRoot,
                    containerRange: range,
                    turns: [],
                    activeEvidence: false,
                    explicitActiveEvidence: false,
                    inactive: false,
                    ambiguous: false
                };
                groups.set(groupKey, group);
            } else if ((doc && membership.container === doc.scrollingElement &&
                        group.container !== doc.scrollingElement) ||
                       (membership.activeEvidence && !group.activeEvidence) ||
                       range > group.containerRange) {
                group.container = membership.container;
                group.containerRange = range;
            }
            group.turns.push(node);
            group.activeEvidence = group.activeEvidence || membership.activeEvidence ||
                domNodeCurrentEvidence(membership.container, doc, { budget, limits });
            group.explicitActiveEvidence = group.explicitActiveEvidence || membership.explicitActiveEvidence === true;
            group.inactive = group.inactive || membership.inactive === true;
            group.ambiguous = group.ambiguous || membership.ambiguous === true ||
                membership.depthCapped === true || membership.timedOut === true ||
                rootCandidate.depthCapped === true || rootCandidate.timedOut === true;
        }
        const summary = budget.summary();
        result.groups = Array.from(groups.values());
        result.scannedNodes = summary.scannedNodes;
        result.scopeScanTruncated = result.scopeScanTruncated || summary.truncated;
        result.scopeDepthCapped = summary.depthCapped;
        result.scopeNodeCapped = summary.nodeCapped;
        result.scopeCandidateCapped = summary.candidateCapped;
        result.scopeTimedOut = summary.timedOut;
        result.domTokenLimitReached = Boolean(summary.tokenLimitReached);
        result.domTokenInputLimitReached = Boolean(summary.tokenInputCapped);
        result.domTokenCountLimitReached = Boolean(summary.tokenCountCapped);
        result.domTokenLengthLimitReached = Boolean(summary.tokenLengthCapped);
        result.domTokenWorkLimitReached = Boolean(summary.tokenWorkCapped);
        if (Number.isFinite(Number(settings.startedAt))) {
            result.elapsedMs = Math.max(0, Number((typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now() : Date.now())) - Number(settings.startedAt));
        }
        const plausible = result.groups.filter(group => !group.inactive && !group.ambiguous);
        const explicitActive = plausible.filter(group => group.explicitActiveEvidence);
        const currentEvidence = doc && doc.scrollingElement
            ? plausible.filter(group => group.container === doc.scrollingElement)
            : [];
        // A single visible, connected conversation surface is sufficient
        // evidence of the current chat. ChatGPT does not consistently put an
        // active marker on its scroller, and an inner scroller is usually not
        // document.scrollingElement. Preserve the stricter disambiguation
        // below when more than one plausible surface exists.
        const active = currentEvidence.length > 0
            ? currentEvidence
            : (explicitActive.length > 0 ? explicitActive
                : (plausible.length === 1 ? plausible : plausible.filter(group => group.activeEvidence)));
        const plausibleContainers = new Set(plausible.map(group => group.container));
        let activeScopeContainsOtherRoot = false;
        if (active.length === 1) {
            const activeGroup = active[0];
            for (const other of plausible) {
                if (other === activeGroup || !other.rootCandidate) continue;
                if (domNodeIsWithin(activeGroup.container, other.rootCandidate, {
                    maxDepth: budget.maxDepth,
                    shouldContinue: budget.canContinue
                })) {
                    activeScopeContainsOtherRoot = true;
                    break;
                }
            }
        }
        const currentSurfaceDisambiguates = plausible.length > 1 && active.length === 1 &&
            doc && active[0].container === doc.scrollingElement &&
            plausibleContainers.size === plausible.length && !activeScopeContainsOtherRoot;
        if (result.scopeScanTruncated || result.scopeDepthCapped || result.scopeNodeCapped || result.scopeTimedOut) {
            result.ambiguous = true;
            result.reason = result.reason || (result.scopeTimedOut
                ? 'conversation-surface-scan-deadline'
                : result.scopeNodeCapped
                    ? 'conversation-surface-node-limit'
                    : result.scopeDepthCapped
                        ? 'conversation-surface-depth-limit'
                        : result.scopeCandidateCapped
                            ? 'conversation-turn-candidate-limit'
                            : result.domAttributeLimitReached
                                ? 'conversation-surface-attribute-limit'
                                : result.domTokenLimitReached
                                    ? 'conversation-surface-token-limit'
                                    : result.textLimitReached
                                        ? 'conversation-surface-text-limit'
                                        : 'conversation-surface-scan-bounded');
        }
        if (result.groups.some(group => group.ambiguous)) {
            result.ambiguous = true;
            result.reason = result.reason || 'conversation-turn-membership-ambiguous';
        }
        if (explicitActive.length > 1 ||
            ((plausible.length !== 1 || active.length !== 1) && !currentSurfaceDisambiguates)) {
            result.ambiguous = true;
            result.reason = result.reason || (plausible.length > 1
                ? 'multiple-plausible-active-conversation-surfaces'
                : 'active-conversation-surface-current-evidence-missing');
        }
        if (!result.ambiguous && active.length === 1) {
            result.container = active[0].container;
            result.turns = active[0].turns.slice(0, limits.maxWindowRecords);
            result.surfaceRoot = active[0].rootCandidate || active[0].container || null;
            result.rootIdentity = result.surfaceRoot;
        }
        return finishDiscovery();
    }

    function visibleDocumentTurns(options) {
        const discovery = discoverActiveConversationSurface(options);
        return discovery.ambiguous ? [] : discovery.turns;
    }

    function buildCoverageContract(limits, values) {
        const safeLimits = limits || COLLECTION_LIMITS;
        const source = values || {};
        const complete = source.complete === true;
        const numberOr = (key, fallback) => Number.isFinite(Number(source[key]))
            ? Number(source[key]) : fallback;
        const boolOr = (key, fallback) => source[key] === undefined
            ? fallback : source[key] === true;
        const restoration = source.restoration && typeof source.restoration === 'object'
            ? source.restoration
            : { restored: false, verified: false, reason: 'restoration-result-unavailable' };
        return {
            covered: numberOr('covered', 0),
            total: numberOr('total', 0),
            usable: numberOr('usable', 0),
            unresolved: numberOr('unresolved', 0),
            complete,
            partial: source.partial === undefined ? !complete : source.partial === true,
            topReached: boolOr('topReached', false),
            bottomReached: boolOr('bottomReached', false),
            iterations: numberOr('iterations', 0),
            elapsedMs: numberOr('elapsedMs', 0),
            timeBoundExceeded: boolOr('timeBoundExceeded', false),
            progressIdleExceeded: boolOr('progressIdleExceeded', false),
            iterationBoundReached: boolOr('iterationBoundReached', false),
            orderIndeterminate: boolOr('orderIndeterminate', false),
            ambiguousIdentity: boolOr('ambiguousIdentity', false),
            recordLimitReached: boolOr('recordLimitReached', false),
            windowRecordLimitReached: boolOr('windowRecordLimitReached', false),
            identityMatchLimitReached: boolOr('identityMatchLimitReached', false),
            workLimitReached: boolOr('workLimitReached', false),
            activeContainerMembershipUnverified: boolOr('activeContainerMembershipUnverified', false),
            activeSurfaceAmbiguous: boolOr('activeSurfaceAmbiguous', false),
            domScanLimitReached: boolOr('domScanLimitReached', false),
            scanIncomplete: boolOr('scanIncomplete', false),
            domDepthLimitReached: boolOr('domDepthLimitReached', false),
            domCandidateLimitReached: boolOr('domCandidateLimitReached', false),
            domDeadlineReached: boolOr('domDeadlineReached', false),
            domTokenLimitReached: boolOr('domTokenLimitReached', false),
            domTokenInputLimitReached: boolOr('domTokenInputLimitReached', false),
            domTokenCountLimitReached: boolOr('domTokenCountLimitReached', false),
            domTokenLengthLimitReached: boolOr('domTokenLengthLimitReached', false),
            domTokenWorkLimitReached: boolOr('domTokenWorkLimitReached', false),
            domAttributeLimitReached: boolOr('domAttributeLimitReached', false),
            domAttributeTruncatedCount: numberOr('domAttributeTruncatedCount', 0),
            textLimitReached: boolOr('textLimitReached', false),
            textTruncatedCount: numberOr('textTruncatedCount', 0),
            domScannedNodes: numberOr('domScannedNodes', 0),
            hydrationHistoryTruncated: boolOr('hydrationHistoryTruncated', false),
            hydrationHistoryTruncatedCount: numberOr('hydrationHistoryTruncatedCount', 0),
            hydrationObservationTruncatedCount: numberOr('hydrationObservationTruncatedCount', 0),
            historyTruncated: boolOr('historyTruncated', false),
            historyTruncatedCount: numberOr('historyTruncatedCount', 0),
            hydrationObservationCount: numberOr('hydrationObservationCount', 0),
            hydrationUnstable: boolOr('hydrationUnstable', false),
            hydrationUnstableCount: numberOr('hydrationUnstableCount', 0),
            emptyWindowGapDetected: boolOr('emptyWindowGapDetected', false),
            identityOverflow: boolOr('identityOverflow', false),
            imageIdentifierOverflow: boolOr('imageIdentifierOverflow', false),
            imageLimitReached: boolOr('imageLimitReached', false),
            imageTruncatedCount: numberOr('imageTruncatedCount', 0),
            conflictSnapshotLimitReached: boolOr('conflictSnapshotLimitReached', false),
            conflictSnapshotTruncatedCount: numberOr('conflictSnapshotTruncatedCount', 0),
            boundaryProofInvalidated: boolOr('boundaryProofInvalidated', false),
            scrollContainerReplaced: boolOr('scrollContainerReplaced', false),
            currentSurfaceChanged: boolOr('currentSurfaceChanged', false),
            rootChanged: boolOr('rootChanged', false),
            topologyLimitReached: boolOr('topologyLimitReached', false),
            maxIterations: safeLimits.maxIterations,
            maxDurationMs: safeLimits.maxDurationMs,
            maxProgressIdleMs: safeLimits.maxProgressIdleMs,
            settleMs: safeLimits.settleMs,
            hydrationPollMs: safeLimits.hydrationPollMs,
            hydrationMinSettleMs: safeLimits.hydrationMinSettleMs,
            hydrationStablePasses: safeLimits.hydrationStablePasses,
            maxHydrationRetries: safeLimits.maxHydrationRetries,
            maxHydrationSettleMs: safeLimits.maxHydrationSettleMs,
            maxHydrationObservations: safeLimits.maxHydrationObservations,
            maxImagesPerRecord: safeLimits.maxImagesPerRecord,
            maxConflictSnapshots: safeLimits.maxConflictSnapshots,
            boundaryStablePasses: safeLimits.boundaryStablePasses,
            boundaryQuietMs: safeLimits.boundaryQuietMs,
            oldestBoundaryQuietMs: safeLimits.oldestBoundaryQuietMs,
            maxIdentityMatches: safeLimits.maxIdentityMatches,
            maxScrollStepPx: safeLimits.maxScrollStepPx,
            maxRecords: safeLimits.maxRecords,
            maxWindowRecords: safeLimits.maxWindowRecords,
            maxMountedTurnsPerWindow: safeLimits.maxMountedTurnsPerWindow,
            maxTopologyNodes: safeLimits.maxTopologyNodes,
            maxTopologyEdges: safeLimits.maxTopologyEdges,
            maxDomScanNodes: safeLimits.maxDomScanNodes,
            maxDomScanDepth: safeLimits.maxDomScanDepth,
            maxDomCandidates: safeLimits.maxDomCandidates,
            maxDomPanels: safeLimits.maxDomPanels,
            maxDomControls: safeLimits.maxDomControls,
            maxDomContentNodes: safeLimits.maxDomContentNodes,
            maxDomTokenInputChars: safeLimits.maxDomTokenInputChars,
            maxDomTokens: safeLimits.maxDomTokens,
            maxDomTokenChars: safeLimits.maxDomTokenChars,
            maxTextCharsPerRecord: safeLimits.maxTextCharsPerRecord,
            maxDomAttributeChars: safeLimits.maxDomAttributeChars,
            domYieldEvery: safeLimits.domYieldEvery,
            effectiveLimits: Object.assign({}, safeLimits),
            limits: Object.assign({}, safeLimits),
            restoration
        };
    }

    function createScopeFailureCollection(discovery, limits) {
        const safeLimits = limits || COLLECTION_LIMITS;
        const warnings = [];
        const reason = discovery?.reason || 'active-conversation-surface-unavailable';
        warnings.push(`ChatGPT active conversation surface was ambiguous and not selected (${reason}); no cross-surface export was allowed. Capture is partial.`);
        if (discovery?.scopeNodeCapped) {
            warnings.push('ChatGPT conversation-surface discovery reached its bounded node limit; capture is partial.');
        }
        if (discovery?.scopeCandidateCapped) {
            warnings.push('ChatGPT conversation-surface discovery reached its candidate limit; capture is partial.');
        }
        if (discovery?.scopeDepthCapped) {
            warnings.push('ChatGPT conversation-surface discovery reached its bounded depth limit; capture is partial.');
        }
        if (discovery?.scopeTimedOut || discovery?.domDeadlineReached) {
            warnings.push('ChatGPT conversation-surface discovery reached the total deadline; capture is partial.');
        }
        if (discovery?.domTokenLimitReached) {
            warnings.push('ChatGPT DOM identity/control tokenization reached a bounded limit; capture is partial.');
        }
        if (discovery?.domAttributeLimitReached) {
            warnings.push('ChatGPT page-controlled DOM attributes exceeded the bounded limit; affected evidence was omitted. Capture is partial.');
        }
        if (discovery?.textLimitReached) {
            warnings.push('ChatGPT text exceeded the bounded per-record limit; over-limit text was truncated. Capture is partial.');
        }
        const hasSpecificScanLimit = discovery?.scopeNodeCapped || discovery?.scopeCandidateCapped ||
            discovery?.scopeDepthCapped || discovery?.scopeTimedOut || discovery?.domDeadlineReached ||
            discovery?.domTokenLimitReached || discovery?.domAttributeLimitReached || discovery?.textLimitReached;
        if (discovery?.scopeScanTruncated && !hasSpecificScanLimit) {
            warnings.push('ChatGPT conversation-surface discovery did not finish; some mounted-turn metadata may be incomplete. Capture is partial.');
        }
        const elapsedMs = Number.isFinite(discovery?.elapsedMs) ? discovery.elapsedMs : 0;
        const coverage = buildCoverageContract(safeLimits, {
            elapsedMs,
            timeBoundExceeded: Boolean(discovery?.scopeTimedOut || discovery?.domDeadlineReached),
            orderIndeterminate: true,
            workLimitReached: Boolean(discovery?.workLimitReached || discovery?.scopeTimedOut || discovery?.domDeadlineReached),
            activeContainerMembershipUnverified: true,
            activeSurfaceAmbiguous: true,
            domScanLimitReached: Boolean(discovery?.scopeNodeCapped),
            scanIncomplete: Boolean(discovery?.scopeScanTruncated),
            domDepthLimitReached: Boolean(discovery?.scopeDepthCapped),
            domCandidateLimitReached: Boolean(discovery?.scopeCandidateCapped),
            domDeadlineReached: Boolean(discovery?.scopeTimedOut || discovery?.domDeadlineReached),
            domTokenLimitReached: Boolean(discovery?.domTokenLimitReached),
            domTokenInputLimitReached: Boolean(discovery?.domTokenInputLimitReached),
            domTokenCountLimitReached: Boolean(discovery?.domTokenCountLimitReached),
            domTokenLengthLimitReached: Boolean(discovery?.domTokenLengthLimitReached),
            domTokenWorkLimitReached: Boolean(discovery?.domTokenWorkLimitReached),
            domAttributeLimitReached: Boolean(discovery?.domAttributeLimitReached),
            domAttributeTruncatedCount: discovery?.domAttributeTruncatedCount || 0,
            textLimitReached: Boolean(discovery?.textLimitReached),
            textTruncatedCount: discovery?.textTruncatedCount || 0,
            domScannedNodes: discovery?.scannedNodes || 0,
            restoration: { restored: false, verified: false, reason: 'scope-not-selected' }
        });
        return { records: [], coverage, warnings };
    }

    function scopedMountedTurns(container, safeLimit, options) {
        const settings = typeof options === 'function' ? { shouldContinue: options } : (options || {});
        const limits = settings.limits || COLLECTION_LIMITS;
        const budget = settings.budget || createDomTraversalBudget(settings, limits);
        const result = {
            turns: [],
            truncated: false,
            timedOut: false,
            membershipEstablished: false,
            excludedCount: 0,
            depthCapped: false,
            nodeCapped: false,
            scannedNodes: 0,
            maxScannedNodes: budget.maxNodes,
            maxScanDepth: budget.maxDepth
        };
        result.membershipEstablished = true;
        if (!container || !domNodeIsConnected(container) || domNodeIsHidden(container, {
            maxDepth: budget.maxDepth,
            shouldContinue: budget.canContinue
        })) {
            result.membershipEstablished = false;
            return result;
        }
        const limit = Math.min(limits.maxWindowRecords, Math.max(1, Math.floor(safeLimit)));
        const considerTurn = node => {
            if (result.turns.length >= limit) {
                result.truncated = true;
                return false;
            }
            if (!domNodeIsConnected(node) || !domNodeHasVisibleMembership(node, {
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            })) {
                result.excludedCount++;
                return true;
            }
            result.turns.push(node);
            return true;
        };
        const indexedTurns = indexedConversationTurns(container);
        if (indexedTurns !== null) {
            for (let index = 0; index < indexedTurns.length; index++) {
                if (!budget.visit(0)) break;
                const node = indexedTurns[index];
                if (!isConversationTurnNode(node, { budget, limits }) ||
                    hasConversationTurnAncestor(node, container, budget, limits)) continue;
                if (!considerTurn(node)) break;
            }
        } else {
            boundedDomWalk(container, node => {
                if (domOwnState(node, { budget, limits, shouldContinue: budget.canContinue }).hidden) return { skipChildren: true };
                if (!isConversationTurnNode(node, { budget, limits })) return null;
                return considerTurn(node) ? { skipChildren: true } : { stop: true };
            }, { budget, limits, includeRoot: false });
        }
        const summary = budget.summary();
        result.timedOut = summary.timedOut;
        result.depthCapped = summary.depthCapped;
        result.nodeCapped = summary.nodeCapped;
        result.scannedNodes = summary.scannedNodes;
        result.truncated = result.truncated || summary.truncated;
        return result;
    }

    async function snapshotMountedWindowCooperative(scraper, limit, activeContainer, options) {
        const settings = options || {};
        const limits = settings.limits || COLLECTION_LIMITS;
        const budget = settings.budget || createDomTraversalBudget(settings, limits);
        const context = {};
        const safeLimit = Math.min(
            Number.isFinite(limit) ? Math.max(1, limit) : limits.maxWindowRecords,
            limits.maxWindowRecords
        );
        const discovery = activeContainer ? null : discoverActiveConversationSurface({
            budget,
            limits,
            shouldContinue: settings.shouldContinue,
            getRemainingMs: settings.getRemainingMs
        });
        const resolvedContainer = activeContainer || discovery?.container || null;
        const scoped = scopedMountedTurns(resolvedContainer, safeLimit, {
            budget,
            limits,
            shouldContinue: settings.shouldContinue
        });
        const initialBudgetSummary = budget.summary();
        const scopeSummary = {
            scopeAmbiguous: Boolean(discovery?.ambiguous),
            scopeReason: discovery?.reason || null,
            scopeScanTruncated: Boolean(discovery?.scopeScanTruncated || scoped.truncated || initialBudgetSummary.truncated),
            scopeDepthCapped: Boolean(discovery?.scopeDepthCapped || scoped.depthCapped),
            scopeNodeCapped: Boolean(discovery?.scopeNodeCapped || scoped.nodeCapped),
            scopeCandidateCapped: Boolean(discovery?.scopeCandidateCapped),
            scopeTimedOut: Boolean(discovery?.scopeTimedOut || scoped.timedOut),
            scopeWorkLimitReached: Boolean(discovery?.workLimitReached || discovery?.scopeTimedOut || scoped.timedOut || initialBudgetSummary.timedOut),
            scanStats: {
                scannedNodes: Math.max(scoped.scannedNodes || 0, discovery?.scannedNodes || 0),
                maxScannedNodes: budget.maxNodes,
                maxScanDepth: budget.maxDepth,
                depthCapped: Boolean(scoped.depthCapped || discovery?.scopeDepthCapped),
                nodeCapped: Boolean(scoped.nodeCapped || discovery?.scopeNodeCapped),
                timedOut: Boolean(scoped.timedOut || discovery?.scopeTimedOut),
                tokenLimitReached: Boolean(initialBudgetSummary.tokenLimitReached || discovery?.domTokenLimitReached),
                tokenInputCapped: Boolean(initialBudgetSummary.tokenInputCapped || discovery?.domTokenInputLimitReached),
                tokenCountCapped: Boolean(initialBudgetSummary.tokenCountCapped || discovery?.domTokenCountLimitReached),
                tokenLengthCapped: Boolean(initialBudgetSummary.tokenLengthCapped || discovery?.domTokenLengthLimitReached),
                tokenWorkCapped: Boolean(initialBudgetSummary.tokenWorkCapped || discovery?.domTokenWorkLimitReached),
                attributeLimitReached: Boolean(initialBudgetSummary.attributeLimitReached || discovery?.domAttributeLimitReached),
                attributeTruncatedCount: Math.max(initialBudgetSummary.attributeTruncatedCount || 0, discovery?.domAttributeTruncatedCount || 0),
                textLimitReached: Boolean(initialBudgetSummary.textLimitReached || discovery?.textLimitReached),
                textTruncatedCount: Math.max(initialBudgetSummary.textTruncatedCount || 0, discovery?.textTruncatedCount || 0)
            }
        };
        if (!scoped.membershipEstablished) {
            return Object.assign({
                records: [],
                truncated: Boolean(scoped.truncated || discovery?.ambiguous),
                membershipEstablished: false,
                timedOut: scoped.timedOut,
                excludedCount: scoped.excludedCount
            }, scopeSummary);
        }
        const records = [];
        const yieldEvery = Math.max(1, Math.floor(Number.isFinite(limits.domYieldEvery)
            ? limits.domYieldEvery : COLLECTION_LIMITS.domYieldEvery));
        if (scoped.turns.length > 0 && scoped.scannedNodes >= yieldEvery) {
            await new Promise(resolve => setTimeout(resolve, 0));
        }
        for (let index = 0; index < Math.min(scoped.turns.length, safeLimit); index++) {
            if (index > 0 && index % yieldEvery === 0) {
                // A macrotask yield lets deadline supervision run between
                // bounded DOM enrichment chunks. The synchronous API remains
                // available for direct callers and small test seams.
                await new Promise(resolve => setTimeout(resolve, 0));
            }
            if (!budget.canContinue()) {
                scoped.timedOut = true;
                break;
            }
            const turn = scoped.turns[index];
            if (!domNodeIsConnected(turn) || !domNodeIsWithin(resolvedContainer, turn, {
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            }) || !domNodeHasVisibleMembership(turn, {
                budget,
                limits,
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            })) {
                scoped.excludedCount++;
                scoped.truncated = true;
                continue;
            }
            const parts = scraper.snapshotConversationTurn(turn, { budget, limits, context });
            if (parts.length === 0) scoped.truncated = true;
            for (const part of parts) {
                if (records.length >= safeLimit) {
                    scoped.truncated = true;
                    break;
                }
                records.push(part);
            }
        }
        const finalBudgetSummary = budget.summary();
        scopeSummary.scopeScanTruncated = scopeSummary.scopeScanTruncated || finalBudgetSummary.tokenLimitReached;
        scopeSummary.scopeTimedOut = scopeSummary.scopeTimedOut || finalBudgetSummary.timedOut;
        scopeSummary.scanStats.tokenLimitReached = Boolean(scopeSummary.scanStats.tokenLimitReached || finalBudgetSummary.tokenLimitReached);
        scopeSummary.scanStats.tokenInputCapped = Boolean(scopeSummary.scanStats.tokenInputCapped || finalBudgetSummary.tokenInputCapped);
        scopeSummary.scanStats.tokenCountCapped = Boolean(scopeSummary.scanStats.tokenCountCapped || finalBudgetSummary.tokenCountCapped);
        scopeSummary.scanStats.tokenLengthCapped = Boolean(scopeSummary.scanStats.tokenLengthCapped || finalBudgetSummary.tokenLengthCapped);
        scopeSummary.scanStats.tokenWorkCapped = Boolean(scopeSummary.scanStats.tokenWorkCapped || finalBudgetSummary.tokenWorkCapped);
        scopeSummary.scopeScanTruncated = scopeSummary.scopeScanTruncated || finalBudgetSummary.truncated;
        scopeSummary.scanStats.attributeLimitReached = Boolean(scopeSummary.scanStats.attributeLimitReached || finalBudgetSummary.attributeLimitReached);
        scopeSummary.scanStats.attributeTruncatedCount = Math.max(scopeSummary.scanStats.attributeTruncatedCount || 0, finalBudgetSummary.attributeTruncatedCount || 0);
        scopeSummary.scanStats.textLimitReached = Boolean(scopeSummary.scanStats.textLimitReached || finalBudgetSummary.textLimitReached);
        scopeSummary.scanStats.textTruncatedCount = Math.max(scopeSummary.scanStats.textTruncatedCount || 0, finalBudgetSummary.textTruncatedCount || 0);
        scopeSummary.scanStats.timedOut = Boolean(scopeSummary.scanStats.timedOut || finalBudgetSummary.timedOut);
        return Object.assign({
            records,
            truncated: scoped.truncated || scoped.turns.length > safeLimit,
            membershipEstablished: true,
            timedOut: scoped.timedOut,
            excludedCount: scoped.excludedCount
        }, scopeSummary);
    }

    const SCRAPER = {
        log(msg) { /* production: silent */ },

        /**
         * Extract text content with markdown preservation.
         * Same proven approach from Claude/Gemini/Grok scrapers.
         */
        extractTextContent(container, options) {
            if (!container) return '';
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const textState = settings.textState || {};
            const readText = (node, maximum) => {
                const result = boundedNodeText(node, {
                    budget,
                    limits,
                    assumeVisible: true,
                    maxTextChars: Number.isFinite(maximum)
                        ? maximum
                        : limits.maxTextCharsPerRecord
                });
                if (result.textLimitReached) {
                    textState.limitReached = true;
                    textState.truncatedCount = Math.max(
                        textState.truncatedCount || 0,
                        result.truncatedCount || 1
                    );
                }
                return result.text;
            };
            const cloned = boundedCloneSubtree(container, {
                budget,
                limits,
                maxDomScanDepth: limits.maxDomScanDepth
            });
            const clone = cloned.clone;
            if (!clone) return '';
            const query = (root, selector, maxResults) => {
                const cap = Math.min(limits.maxDomCandidates,
                    Math.max(1, Number.isFinite(maxResults) ? Math.floor(maxResults) : limits.maxDomCandidates));
                // The clone has already been bounded by node count and depth.
                // Native selector lookup avoids walking those same nodes once
                // for every formatting rule and depleting the record budget.
                if (root && typeof root.querySelectorAll === 'function') {
                    try {
                        const found = root.querySelectorAll(selector);
                        if (found.length > cap) budget.capCandidates();
                        return Array.from(found).slice(0, cap);
                    } catch (error) {
                        // Nonstandard DOM fixtures retain the bounded walker.
                    }
                }
                return boundedQueryNodes(root, selector, {
                    budget, limits, maxResults: cap, includeRoot: false
                }).nodes;
            };
            const remove = element => {
                if (element && typeof element.remove === 'function') element.remove();
            };

            // Remove UI chrome
            query(clone,
                'button, svg, .sr-only, [class*="copy"], [class*="action"], ' +
                '[class*="feedback"], [class*="thumb"], [class*="share"]',
                limits.maxDomContentNodes
            ).forEach(remove);

            // Remove image elements so alt text doesn't leak into content
            query(clone, 'img[alt="Generated image"], img[alt="Uploaded image"]', limits.maxImagesPerRecord + 1).forEach(el => {
                // Remove the image and its container
                const imageContainer = boundedClosest(el, candidate =>
                    boundedMatches(candidate, '[class*="cursor-pointer"], [class*="overflow-hidden"]'),
                    limits.maxDomScanDepth,
                    budget.canContinue);
                if (imageContainer) remove(imageContainer);
                else remove(el);
            });

            // Remove citation bubbles (search result badges like "Wikipedia", "Reddit")
            // These are <a href="...?utm_source=chatgpt.com"> inside <span class="ms-1 inline-flex...">
            query(clone, 'a[href*="utm_source=chatgpt"]', limits.maxDomContentNodes).forEach(el => {
                // Remove the parent span wrapper too if it's the citation container
                const parent = el.parentElement;
                const parentClass = boundedDomProperty(parent, 'className', { budget, limits }).value || '';
                if (parent?.tagName === 'SPAN' && parentClass.includes('inline-flex')) remove(parent);
                else remove(el);
            });

            // Tables → markdown
            query(clone, 'table', limits.maxDomContentNodes).forEach(table => {
                const rows = query(table, 'tr', limits.maxDomContentNodes);
                let md = '\n';
                rows.forEach((row, i) => {
                    const cells = query(row, 'th, td', limits.maxDomContentNodes)
                        .map(c => readText(c).trim());
                    md += '| ' + cells.join(' | ') + ' |\n';
                    if (i === 0) md += '| ' + cells.map(() => '---').join(' | ') + ' |\n';
                });
                replaceDomNode(table, md + '\n');
            });

            // Code blocks → markdown fenced
            query(clone, 'pre', limits.maxDomContentNodes).forEach(pre => {
                const code = boundedFirstNode(pre, 'code', { budget, limits, includeRoot: false });
                const codeClass = code ? domAttribute(code, 'class') : '';
                const lang = code ? (
                    domTokens(codeClass, { budget, limits }).find(c => c.startsWith('language-') || c.startsWith('hljs'))
                    ?.replace('language-', '').replace('hljs', '') || ''
                ) : '';
                const text = readText(code || pre);
                replaceDomNode(pre, `\n\`\`\`${lang}\n${text}\n\`\`\`\n`);
            });

            // Inline code
            query(clone, 'code', limits.maxDomContentNodes).forEach(el => {
                replaceDomNode(el, '`' + readText(el) + '`');
            });

            // Formatting
            query(clone, 'b, strong', limits.maxDomContentNodes).forEach(el =>
                replaceDomNode(el, `**${readText(el)}**`));
            query(clone, 'i, em', limits.maxDomContentNodes).forEach(el =>
                replaceDomNode(el, `*${readText(el)}*`));
            query(clone, 'a[href]', limits.maxDomContentNodes).forEach(el => {
                const href = domAttribute(el, 'href');
                if (href && !href.startsWith('javascript:')) {
                    replaceDomNode(el, `[${readText(el)}](${href})`);
                }
            });

            // Headings
            query(clone, 'h1,h2,h3,h4,h5,h6', limits.maxDomContentNodes).forEach(el => {
                // Skip sr-only headers like "You said:" / "ChatGPT said:"
                if (domTokens(domAttribute(el, 'class'), { budget, limits }).includes('sr-only')) { remove(el); return; }
                const level = parseInt(String(el.tagName || '').slice(1), 10) || 1;
                replaceDomNode(el, `\n${'#'.repeat(level)} ${readText(el).trim()}\n`);
            });

            // Lists
            query(clone, 'ol', limits.maxDomContentNodes).forEach(ol => {
                const items = query(ol, 'li', limits.maxDomContentNodes)
                    .filter(li => li.parentElement === ol);
                const md = items.map((li, i) => `${i + 1}. ${readText(li).trim()}`).join('\n');
                replaceDomNode(ol, '\n' + md + '\n');
            });
            query(clone, 'ul', limits.maxDomContentNodes).forEach(ul => {
                const items = query(ul, 'li', limits.maxDomContentNodes)
                    .filter(li => li.parentElement === ul);
                const md = items.map(li => `- ${readText(li).trim()}`).join('\n');
                replaceDomNode(ul, '\n' + md + '\n');
            });

            // Blockquotes
            query(clone, 'blockquote', limits.maxDomContentNodes).forEach(bq => {
                const lines = readText(bq).trim().split('\n')
                    .map(l => `> ${l}`).join('\n');
                replaceDomNode(bq, '\n' + lines + '\n');
            });

            const extracted = boundedNodeText(clone, {
                budget,
                limits,
                assumeVisible: true,
                maxTextChars: limits.maxTextCharsPerRecord
            });
            if (extracted.textLimitReached) {
                textState.limitReached = true;
                textState.truncatedCount = Math.max(
                    textState.truncatedCount || 0,
                    extracted.truncatedCount || 1
                );
            }
            return extracted.text.trim().replace(/\n{3,}/g, '\n\n');
        },

        /**
         * Read already-rendered thinking content without opening controls.
         * Snapshotting must remain synchronous and side-effect free so opening
         * an Activity panel cannot invalidate the virtualized turn window.
         */
        extractRenderedThinkingText(root, options) {
            if (!root || typeof root.cloneNode !== 'function') return null;
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const textState = settings.textState || {};
            const cloned = boundedCloneSubtree(root, { budget, limits });
            const clone = cloned.clone;
            if (!clone) return null;
            const remove = element => {
                if (element && typeof element.remove === 'function') element.remove();
            };
            for (const element of boundedQueryNodes(clone,
                'button, svg, [class*="header"], [class*="bar"], [aria-hidden="true"]', {
                    budget, limits, maxResults: limits.maxDomContentNodes, includeRoot: false
                }).nodes) remove(element);
            for (const element of boundedQueryNodes(clone,
                'div, p, li, h1, h2, h3, h4, h5, h6', {
                    budget, limits, maxResults: limits.maxDomContentNodes, includeRoot: false
                }).nodes) {
                if (typeof element.insertAdjacentText === 'function') element.insertAdjacentText('afterend', '\n');
            }
            const extracted = boundedNodeText(clone, {
                budget,
                limits,
                assumeVisible: true,
                maxTextChars: limits.maxTextCharsPerRecord
            });
            if (extracted.textLimitReached) {
                textState.limitReached = true;
                textState.truncatedCount = Math.max(
                    textState.truncatedCount || 0,
                    extracted.truncatedCount || 1
                );
            }
            const text = extracted.text.trim().replace(/\n{3,}/g, '\n\n');
            const lines = text.split(/\n+/)
                .map(line => line.trim())
                .filter(Boolean)
                .filter(line => !/^(thinking|done|reading documents?|searching(?: the web)?|thought for\s+\S+)$/i.test(line));
            const substantive = lines.join('\n').trim();
            return substantive.length > 20 ? substantive : null;
        },

        findRenderedThinkingText(turn, options) {
            if (!turn) return null;
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const textState = settings.textState || {};
            const roots = [];
            const addRoot = root => {
                if (root && !roots.includes(root)) roots.push(root);
            };
            const localRoots = boundedQueryNodes(turn,
                '[data-testid="screen-threadFlyOut"], [slot="content"], ' +
                '[data-thinking-content], [data-testid*="thinking"], ' +
                '[class*="reasoning"], [class*="thinking"]', {
                    budget, limits, maxResults: limits.maxDomCandidates, includeRoot: false
                });
            for (const root of localRoots.nodes) addRoot(root);

            // ChatGPT may portal the open panel outside the turn. A portal is
            // usable only when a direct relation to this turn is present and
            // the panel/control is visible and current. A global panel plus a
            // coincidental single control is not ownership evidence.
            let portalPanelCount = 0;
            if (typeof document !== 'undefined') {
                const turnControls = boundedQueryNodes(turn, 'button', {
                    budget, limits, maxResults: limits.maxDomControls, includeRoot: false
                }).nodes
                    .filter(button => /Thought for/i.test(boundedNodeText(button, {
                        budget,
                        limits,
                        maxTextChars: Math.min(limits.maxDomAttributeChars, 4096)
                    }).text));
                // A portaled panel requires a directly related control in
                // this turn. Most turns have none, so avoid a whole-document
                // scan for each of them; it exhausted the shared DOM budget
                // before later messages in long conversations were read.
                if (turnControls.length > 0) {
                    const context = settings.context || null;
                    let panels = context && context.portalPanelDocument === document
                        ? { nodes: context.portalPanels || [] }
                        : null;
                    if (!panels) {
                        if (typeof document.querySelectorAll === 'function') {
                            try {
                                const found = document.querySelectorAll('[data-testid="screen-threadFlyOut"]');
                                if (found.length > limits.maxDomPanels) budget.capCandidates();
                                panels = { nodes: Array.from(found).slice(0, limits.maxDomPanels) };
                            } catch (error) {
                                panels = null;
                            }
                        }
                        if (!panels) {
                            const documentRoot = domDocumentRoot(document);
                            panels = documentRoot
                                ? boundedQueryNodes(documentRoot, '[data-testid="screen-threadFlyOut"]', {
                                    budget, limits, maxResults: limits.maxDomPanels, includeRoot: true
                                })
                                : { nodes: [], truncated: false, timedOut: false };
                        }
                        if (context) {
                            context.portalPanelDocument = document;
                            context.portalPanels = panels.nodes;
                        }
                    }
                    portalPanelCount = panels.nodes.length;
                    const identity = this.getTurnIdentity(turn, { budget, limits });
                    for (const panel of panels.nodes) {
                        if (portalPanelBelongsToTurn(panel, turn, identity, turnControls, { budget, limits }) &&
                            portalPanelIsCurrent(panel, turnControls, { budget, limits })) {
                            addRoot(boundedFirstNode(panel, '[slot="content"]', {
                                budget, limits, includeRoot: false
                            }) || boundedFirstNode(panel, '.overflow-y-auto', {
                                budget, limits, includeRoot: false
                            }) || panel);
                        }
                    }
                }
            }

            for (const root of roots) {
                if (!domNodeIsVisible(root, { maxDepth: budget.maxDepth, shouldContinue: budget.canContinue })) continue;
                const text = this.extractRenderedThinkingText(root, { budget, limits, textState });
                if (text) return text;
            }
            if (settings.context) settings.context.portalPanelCount = portalPanelCount;
            return null;
        },

        /**
         * Return real rendered thinking when available, otherwise retain the
         * truthful activity placeholder exposed by the control.
         */
        extractThinking(turn) {
            return this.snapshotThinking(turn, 'assistant');
        },

        /**
         * Find the content container within a conversation turn.
         * User messages: text in nested divs (no markdown wrapper)
         * Assistant messages: typically has div.markdown or prose wrapper
         */
        getContentContainer(turn, role, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const visibleCandidates = (selector, root) => boundedQueryNodes(root || turn, selector, {
                budget,
                limits,
                maxResults: limits.maxDomContentNodes,
                includeRoot: false
            }).nodes.filter(node => domNodeIsConnected(node) && domNodeIsVisible(node, {
                budget,
                limits,
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            }));
            // Current ChatGPT markdown uses a generated class name and this
            // stable content attribute, rather than a lowercase .markdown.
            const styledMarkdown = visibleCandidates('[data-markdown-text-style]')[0] || null;
            if (styledMarkdown) return styledMarkdown;
            // Try markdown container first (assistant responses)
            const markdown = visibleCandidates('div[class*="markdown"]')[0] || null;
            if (markdown) return markdown;

            // Try data-message-author-role container (stable OpenAI data attribute)
            const msgDiv = visibleCandidates('[data-message-author-role]')[0] || null;
            if (msgDiv) {
                // Look for prose/markdown content within
                const prose = visibleCandidates('div[class*="markdown"], div[class*="prose"]', msgDiv)[0] || null;
                if (prose) return prose;
                return msgDiv;
            }

            // Get the main content area (skip sr-only headers)
            const firstDiv = visibleCandidates('div')[0] || null;
            const outerDiv = firstDiv
                ? visibleCandidates('div', firstDiv)[0] || null
                : null;
            if (outerDiv && domNodeIsVisible(outerDiv, {
                budget,
                limits,
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            })) return outerDiv;

            // Last resort
            return domNodeIsVisible(turn, {
                budget,
                limits,
                maxDepth: budget.maxDepth,
                shouldContinue: budget.canContinue
            }) ? turn : null;
        },

        getTurnIdentity(turn, options) {
            if (!turn) return { key: null, order: null, identityState: 'missing' };
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const boundedAttributeIdentity = name => {
                const read = domAttributeRead(turn, name, { budget, limits });
                return read.truncated
                    ? { value: null, state: 'overlong', bytes: MAX_IDENTIFIER_BYTES + 1 }
                    : boundIdentifier(read.value);
            };
            const boundedTestId = boundedAttributeIdentity('data-testid');
            const boundedTurnKey = boundedAttributeIdentity('data-turn-key');
            const messageNode = boundedMatches(turn, '[data-message-id]')
                ? turn
                : boundedFirstNode(turn, '[data-message-id]', {
                    budget,
                    limits,
                    includeRoot: false
                });
            const messageRead = messageNode
                ? domAttributeRead(messageNode, 'data-message-id', { budget, limits })
                : { value: null, truncated: false };
            const boundedMessageId = messageRead.truncated
                ? { value: null, state: 'overlong', bytes: MAX_IDENTIFIER_BYTES + 1 }
                : boundIdentifier(messageRead.value);
            const nodeAttributes = ['data-node-id', 'data-message-node-id', 'data-turn-id', 'data-conversation-turn-id'];
            let nodeIdentity = null;
            let identityOverflow = boundedMessageId.state === 'overlong' ||
                boundedTestId.state === 'overlong' || boundedTurnKey.state === 'overlong';
            for (const attribute of nodeAttributes) {
                const boundedNode = boundedAttributeIdentity(attribute);
                if (boundedNode.state === 'overlong') identityOverflow = true;
                if (boundedNode.state === 'valid' && !nodeIdentity) {
                    nodeIdentity = boundedNode.value;
                }
            }
            let key = null;
            let identityState = 'missing';
            if (boundedMessageId.state === 'valid') {
                const prefixed = boundPrefixedIdentifier('message:', boundedMessageId.value);
                if (prefixed.state === 'valid') {
                    key = prefixed.value;
                    identityState = 'message-id';
                } else {
                    identityState = 'overlong';
                    identityOverflow = true;
                }
            } else if (boundedMessageId.state === 'overlong') {
                // Do not fall back to a different identifier after an overlong
                // primary id: that could collapse distinct turns.
                identityState = 'overlong';
            } else if (boundedTestId.state === 'valid') {
                const prefixed = boundPrefixedIdentifier('turn:', boundedTestId.value);
                if (prefixed.state === 'valid') {
                    key = prefixed.value;
                    identityState = 'test-id';
                } else {
                    identityState = 'overlong';
                    identityOverflow = true;
                }
            } else if (boundedTestId.state === 'overlong') {
                identityState = 'overlong';
            } else if (boundedTurnKey.state === 'valid') {
                const prefixed = boundPrefixedIdentifier('turn:', boundedTurnKey.value);
                if (prefixed.state === 'valid') {
                    key = prefixed.value;
                    identityState = 'turn-key';
                } else {
                    identityState = 'overlong';
                    identityOverflow = true;
                }
            } else if (boundedTurnKey.state === 'overlong') {
                identityState = 'overlong';
            }
            if (nodeIdentity && boundPrefixedIdentifier('node:', nodeIdentity).state === 'overlong') {
                identityOverflow = true;
            }
            return {
                key,
                order: boundedTestId.state === 'valid' ? parseTurnOrder(boundedTestId.value) : null,
                nodeIdentity,
                identityState,
                identityOverflow,
                identifierBytes: Math.max(boundedMessageId.bytes, boundedTestId.bytes, boundedTurnKey.bytes)
            };
        },

        getTurnRole(turn, order, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            let role = domAttribute(turn, 'data-turn', { budget, limits }) || '';
            if (!role) {
                const roleEl = boundedFirstNode(turn, '[data-message-author-role]', {
                    budget, limits, includeRoot: false
                });
                role = roleEl ? domAttribute(roleEl, 'data-message-author-role', { budget, limits }) || '' : '';
            }
            if (!role) {
                const hasMarkdown = boundedFirstNode(turn, '[class*="markdown"], [class*="prose"]', {
                    budget, limits, includeRoot: false
                });
                const hasThoughtBtn = boundedQueryNodes(turn, 'button', {
                    budget, limits, maxResults: limits.maxDomControls, includeRoot: false
                }).nodes
                    .some(btn => boundedNodeText(btn, {
                        budget,
                        limits,
                        maxTextChars: Math.min(limits.maxDomAttributeChars, 4096)
                    }).text.includes('Thought for'));
                if (hasMarkdown || hasThoughtBtn) role = 'assistant';
                else role = Number.isFinite(order) && order % 2 === 1 ? 'assistant' : 'user';
            }
            return role;
        },

        snapshotThinking(turn, role, options) {
            if (role !== 'assistant') return null;
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const context = settings.context || {};
            const textState = settings.textState || {};
            const rendered = this.findRenderedThinkingText(turn, { budget, limits, context, textState });
            if (rendered) return rendered;
            const hasPortalPanel = context.portalPanelCount > 0;
            // A local activity label is not enough to hydrate a turn while a
            // portal is present but unassociated; otherwise a stale global
            // panel could be treated as current reasoning evidence.
            if (hasPortalPanel) return null;
            const buttons = boundedQueryNodes(turn, 'button', {
                budget, limits, maxResults: limits.maxDomControls, includeRoot: false
            }).nodes;
            for (const button of buttons) {
                const text = boundedNodeText(button, {
                    budget,
                    limits,
                    maxTextChars: Math.min(limits.maxDomAttributeChars, 4096)
                }).text.trim();
                const match = text.match(/Thought for\s+(.+)/i);
                if (match) return '[Thought for ' + match[1].trim() + ' — reasoning hidden by ChatGPT]';
            }
            return null;
        },

        snapshotImages(turn, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const imageResult = boundedQueryNodes(turn, 'img[alt="Generated image"], img[alt="Uploaded image"]', {
                budget,
                limits,
                maxResults: limits.maxImagesPerRecord + 1,
                includeRoot: false
            });
            const imgEls = imageResult.nodes;
            const seen = new Set();
            const images = [];
            const maxImages = limits.maxImagesPerRecord;
            const count = Math.min(imgEls.length, maxImages);
            for (let imageIndex = 0; imageIndex < count; imageIndex++) {
                const img = imgEls[imageIndex];
                let src = '';
                let srcOverlong = false;
                try {
                    const srcProperty = boundedDomProperty(img, 'src', { budget, limits });
                    const srcAttribute = domAttributeRead(img, 'src', { budget, limits });
                    srcOverlong = srcProperty.truncated || srcAttribute.truncated;
                    src = srcProperty.value || srcAttribute.value || '';
                } catch (error) {
                    const srcAttribute = domAttributeRead(img, 'src', { budget, limits });
                    srcOverlong = srcAttribute.truncated;
                    src = srcAttribute.value || '';
                }
                const boundedSrc = srcOverlong
                    ? { value: null, state: 'overlong', bytes: MAX_IDENTIFIER_BYTES + 1 }
                    : boundIdentifier(src);
                let overlong = boundedSrc.state === 'overlong';
                let boundedFile = { value: null, state: 'missing', bytes: 0 };
                if (boundedSrc.state === 'valid') {
                    const idMatch = boundedSrc.value.match(/[?&]id=([^&]+)/);
                    if (idMatch) {
                        boundedFile = boundIdentifier(idMatch[1]);
                        overlong = overlong || boundedFile.state === 'overlong';
                    }
                }
                const explicitFileRead = domAttributeRead(img, 'data-file-id', { budget, limits });
                const alternateFileRead = domAttributeRead(img, 'data-file_id', { budget, limits });
                const explicitFileReadValue = explicitFileRead.value || alternateFileRead.value;
                const explicitFileOverlong = explicitFileRead.truncated || alternateFileRead.truncated;
                const boundedExplicitFile = explicitFileOverlong
                    ? { value: null, state: 'overlong', bytes: MAX_IDENTIFIER_BYTES + 1 }
                    : boundIdentifier(explicitFileReadValue);
                overlong = overlong || boundedExplicitFile.state === 'overlong';
                if (boundedFile.state !== 'valid' && boundedExplicitFile.state === 'valid') {
                    boundedFile = boundedExplicitFile;
                }
                const safeImage = {};
                if (boundedSrc.state === 'valid') safeImage.url = boundedSrc.value;
                if (boundedFile.state === 'valid') safeImage.fileId = boundedFile.value;
                else if (boundedSrc.state === 'valid' && !overlong) safeImage.fileId = null;
                if (overlong) {
                    safeImage.imageIdentityState = 'indeterminate';
                    safeImage.imageIdentityOverflow = true;
                    safeImage.imageIdentityOccurrence = `snapshot:${imageIndex}`;
                }
                if (Object.keys(safeImage).length === 0) continue;
                const identity = imageIdentity(safeImage);
                const seenKey = identity || `observation:${imageIndex}`;
                if (seen.has(seenKey)) continue;
                seen.add(seenKey);
                const alt = boundedDomProperty(img, 'alt', { budget, limits }).value ||
                    domAttribute(img, 'alt', { budget, limits }) || '';
                safeImage.type = alt === 'Generated image' ? 'generated' : 'uploaded';
                safeImage.width = img.naturalWidth || null;
                safeImage.height = img.naturalHeight || null;
                images.push(safeImage);
            }
            Object.defineProperty(images, '__imageLimitReached', {
                configurable: true,
                enumerable: false,
                value: imgEls.length > count
            });
            Object.defineProperty(images, '__imageTruncatedCount', {
                configurable: true,
                enumerable: false,
                value: Math.max(0, imgEls.length - count)
            });
            Object.defineProperty(images, '__domScanTruncated', {
                configurable: true,
                enumerable: false,
                value: Boolean(imageResult.resultCapped || imageResult.timedOut ||
                    imageResult.depthCapped || imageResult.nodeCapped)
            });
            return images;
        },

        snapshotTurn(turn, discoverySequence, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const context = settings.context || {};
            const textState = {};
            const identity = settings.identity || this.getTurnIdentity(turn, { budget, limits });
            const role = settings.role || this.getTurnRole(turn, identity.order, { budget, limits });
            const contentEl = settings.contentRoot || this.getContentContainer(turn, role, { budget, limits });
            const content = this.extractTextContent(contentEl, { budget, limits, textState });
            const images = this.snapshotImages(turn, { budget, limits });
            const thinking = this.snapshotThinking(turn, role, { budget, limits, context, textState });
            const selectorRead = domAttributeRead(turn, 'data-testid', { budget, limits });
            const boundedSelector = selectorRead.truncated
                ? { value: null, state: 'overlong' }
                : boundIdentifier(selectorRead.value);
            const loading = domAttribute(turn, 'aria-busy', { budget, limits }) === 'true' ||
                domAttribute(turn, 'data-hydration-pending', { budget, limits }) === 'true' ||
                domAttribute(turn, 'data-loading', { budget, limits }) === 'true' ||
                Boolean(boundedFirstNode(turn,
                    '[aria-busy="true"], [data-state="loading"], [data-hydration-pending="true"], [data-loading="true"], [class*="skeleton"]', {
                        budget, limits, includeRoot: false
                    }));
            const domSummary = budget.summary();
            return {
                key: identity.key,
                stableKey: identity.key,
                order: identity.order,
                discoverySequence,
                role,
                content,
                thinking,
                images,
                imageLimitReached: Boolean(images.__imageLimitReached),
                imageTruncatedCount: images.__imageTruncatedCount || 0,
                textLimitReached: Boolean(textState.limitReached || domSummary.textLimitReached),
                textTruncatedCount: Math.max(textState.truncatedCount || 0, domSummary.textTruncatedCount || 0),
                domAttributeLimitReached: Boolean(domSummary.attributeLimitReached),
                domAttributeTruncatedCount: domSummary.attributeTruncatedCount || 0,
                domScanTruncated: Boolean(domSummary.nodeCapped || domSummary.depthCapped ||
                    domSummary.candidateCapped || domSummary.timedOut || images.__domScanTruncated),
                domScanTimedOut: Boolean(domSummary.timedOut),
                domScanDepthCapped: Boolean(domSummary.depthCapped),
                domScanNodeCapped: Boolean(domSummary.nodeCapped),
                domScanCandidateCapped: Boolean(domSummary.candidateCapped),
                domTokenLimitReached: Boolean(domSummary.tokenLimitReached),
                domTokenInputLimitReached: Boolean(domSummary.tokenInputCapped),
                domTokenCountLimitReached: Boolean(domSummary.tokenCountCapped),
                domTokenLengthLimitReached: Boolean(domSummary.tokenLengthCapped),
                domTokenWorkLimitReached: Boolean(domSummary.tokenWorkCapped),
                domScannedNodes: domSummary.scannedNodes,
                nodeIdentity: identity.nodeIdentity,
                identityState: identity.identityState,
                identityOverflow: identity.identityOverflow,
                identityLength: identity.identifierBytes,
                hydrationPending: loading || (!content && images.length === 0 && !thinking),
                hydrationState: loading ? 'pending' : (content || images.length > 0 || thinking ? 'observed' : 'unresolved'),
                source: {
                    selector: settings.sourceSelector || (boundedSelector.state === 'valid' ? boundedSelector.value : null),
                    messageId: identity.key && identity.key.startsWith('message:') ? identity.key.slice(8) : null,
                    nodeIdentity: identity.nodeIdentity
                }
            };
        },

        // Current ChatGPT renders one data-turn-key wrapper around a user
        // message and an assistant message. Their sr-only role headings sit
        // in separate branches. Split at those branches so neither role nor
        // content is inferred from alternating mounted-window positions.
        snapshotConversationTurn(turn, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            // Scope discovery and each message enrichment are separate bounded
            // operations. Reusing one node counter across every formatting
            // pass made five modest mounted turns exhaust the entire window.
            const recordOptions = extras => Object.assign({}, settings, extras, {
                budget: createDomTraversalBudget({
                    shouldContinue: () => budget.canContinue(),
                    deadlineAt: settings.deadlineAt,
                    now: settings.now
                }, limits)
            });
            if (domAttribute(turn, 'data-turn-key', { budget, limits }) === null) {
                return [this.snapshotTurn(turn, null, recordOptions())];
            }
            let headingNodes;
            try {
                headingNodes = typeof turn.querySelectorAll === 'function'
                    ? turn.querySelectorAll('h4') : [];
            } catch (error) {
                return [];
            }
            if (headingNodes.length > limits.maxDomControls) return [];
            const headings = [];
            for (const heading of headingNodes) {
                if (!budget.canContinue()) return [];
                const classes = String(domAttribute(heading, 'class', { budget, limits }) || '').split(/\s+/);
                const annotatedRole = domAttribute(heading, 'data-conversation-role', { budget, limits });
                if (!classes.includes('sr-only') && !annotatedRole) continue;
                const label = boundedNodeText(heading, {
                    budget, limits, maxTextChars: 64
                }).text.trim().replace(/:\s*$/, '').toLowerCase();
                const role = annotatedRole === 'user' || annotatedRole === 'assistant'
                    ? annotatedRole
                    : label === 'you said' ? 'user'
                        : label === 'chatgpt said' ? 'assistant' : null;
                if (role) headings.push({ heading, role });
            }
            if (headings.length === 0) return [];
            const turnIdentity = this.getTurnIdentity(turn, { budget, limits });
            const roleOccurrences = { user: 0, assistant: 0 };
            const branches = new Set();
            const records = [];
            for (const item of headings) {
                if (!budget.canContinue()) break;
                let branch = item.heading;
                let depth = 0;
                while (branch.parentElement && branch.parentElement !== turn && depth++ < budget.maxDepth) {
                    const parent = branch.parentElement;
                    const containedHeadings = headings.filter(candidate =>
                        typeof parent.contains === 'function' && parent.contains(candidate.heading));
                    if (containedHeadings.length !== 1) break;
                    branch = parent;
                }
                if (branches.has(branch)) continue;
                branches.add(branch);
                const occurrence = roleOccurrences[item.role]++;
                const fullKey = turnIdentity.key
                    ? boundIdentifier(`${turnIdentity.key}#${item.role}:${occurrence}`)
                    : { state: 'missing', value: null };
                const messageNode = typeof branch.querySelector === 'function'
                    ? branch.querySelector('[data-chatgpt-selection-message-id]') : null;
                const selectedRead = messageNode
                    ? domAttributeRead(messageNode, 'data-chatgpt-selection-message-id', { budget, limits })
                    : { value: null, truncated: false };
                const selectedMessage = selectedRead.truncated
                    ? { state: 'overlong', value: null }
                    : boundIdentifier(selectedRead.value);
                // A wrapper/role can be observed with different concrete
                // message IDs. Those are distinct records, not competing
                // snapshots of one message. Keep wrapper geometry separate.
                const messageKey = selectedMessage.state === 'valid'
                    ? boundPrefixedIdentifier('message:', selectedMessage.value) : selectedMessage;
                const primaryKey = messageKey.state === 'missing' ? fullKey : messageKey;
                const identity = {
                    key: primaryKey.state === 'valid' ? primaryKey.value : null,
                    order: null,
                    nodeIdentity: selectedMessage.state === 'valid' ? selectedMessage.value : null,
                    identityState: primaryKey.state === 'overlong' ? 'overlong' :
                        messageKey.state === 'valid' ? 'message-id' :
                            fullKey.state === 'valid' ? 'turn-key-role' : turnIdentity.identityState,
                    identityOverflow: turnIdentity.identityOverflow || fullKey.state === 'overlong' ||
                        messageKey.state === 'overlong',
                    identifierBytes: turnIdentity.identifierBytes
                };
                const record = this.snapshotTurn(branch, null, recordOptions({
                    identity,
                    role: item.role,
                    contentRoot: messageNode || branch,
                    sourceSelector: '[data-turn-key] role branch'
                }));
                record.captureTurnKey = turnIdentity.key;
                if (selectedMessage.state === 'valid') record.source.messageId = selectedMessage.value;
                records.push(record);
            }
            return records;
        },

        snapshotMountedWindow(limit, activeContainer, options) {
            const settings = options || {};
            const limits = settings.limits || COLLECTION_LIMITS;
            const budget = settings.budget || createDomTraversalBudget(settings, limits);
            const context = {};
            const safeLimit = Math.min(
                Number.isFinite(limit) ? Math.max(1, limit) : COLLECTION_LIMITS.maxWindowRecords,
                limits.maxWindowRecords
            );
            const discovery = activeContainer ? null : discoverActiveConversationSurface({
                budget,
                limits,
                shouldContinue: settings.shouldContinue,
                getRemainingMs: settings.getRemainingMs
            });
            const resolvedContainer = activeContainer || discovery?.container || null;
            const scoped = scopedMountedTurns(
                resolvedContainer,
                safeLimit,
                { budget, limits, shouldContinue: settings.shouldContinue }
            );
            const initialBudgetSummary = budget.summary();
            if (!scoped.membershipEstablished) {
                return {
                    records: [],
                    truncated: Boolean(scoped.truncated || discovery?.ambiguous),
                    membershipEstablished: false,
                    timedOut: scoped.timedOut,
                    excludedCount: scoped.excludedCount,
                    scopeAmbiguous: Boolean(discovery?.ambiguous),
                    scopeReason: discovery?.reason || null,
                    scopeScanTruncated: Boolean(discovery?.scopeScanTruncated || scoped.truncated || initialBudgetSummary.truncated),
                    scopeDepthCapped: Boolean(discovery?.scopeDepthCapped || scoped.depthCapped),
                    scopeNodeCapped: Boolean(discovery?.scopeNodeCapped || scoped.nodeCapped),
                    scopeCandidateCapped: Boolean(discovery?.scopeCandidateCapped),
                    scopeTimedOut: Boolean(discovery?.scopeTimedOut || scoped.timedOut),
                    scopeWorkLimitReached: Boolean(discovery?.workLimitReached || scoped.timedOut || initialBudgetSummary.timedOut),
                    scanStats: {
                        scannedNodes: Math.max(scoped.scannedNodes || 0, discovery?.scannedNodes || 0),
                        maxScannedNodes: budget.maxNodes,
                        maxScanDepth: budget.maxDepth,
                        tokenLimitReached: Boolean(initialBudgetSummary.tokenLimitReached || discovery?.domTokenLimitReached),
                        tokenInputCapped: Boolean(initialBudgetSummary.tokenInputCapped || discovery?.domTokenInputLimitReached),
                        tokenCountCapped: Boolean(initialBudgetSummary.tokenCountCapped || discovery?.domTokenCountLimitReached),
                        tokenLengthCapped: Boolean(initialBudgetSummary.tokenLengthCapped || discovery?.domTokenLengthLimitReached),
                        tokenWorkCapped: Boolean(initialBudgetSummary.tokenWorkCapped || discovery?.domTokenWorkLimitReached),
                        attributeLimitReached: Boolean(initialBudgetSummary.attributeLimitReached || discovery?.domAttributeLimitReached),
                        attributeTruncatedCount: Math.max(initialBudgetSummary.attributeTruncatedCount || 0, discovery?.domAttributeTruncatedCount || 0),
                        textLimitReached: Boolean(initialBudgetSummary.textLimitReached || discovery?.textLimitReached),
                        textTruncatedCount: Math.max(initialBudgetSummary.textTruncatedCount || 0, discovery?.textTruncatedCount || 0)
                    }
                };
            }
            const count = Math.min(scoped.turns.length, safeLimit);
            const records = [];
            for (let i = 0; i < count; i++) {
                if (!budget.canContinue()) {
                    scoped.timedOut = true;
                    break;
                }
                const turn = scoped.turns[i];
                if (!domNodeIsConnected(turn) || !domNodeIsWithin(resolvedContainer, turn, {
                    maxDepth: budget.maxDepth,
                    shouldContinue: budget.canContinue
                }) || !domNodeHasVisibleMembership(turn, {
                    budget,
                    limits,
                    maxDepth: budget.maxDepth,
                    shouldContinue: budget.canContinue
                })) {
                    scoped.excludedCount++;
                    scoped.truncated = true;
                    continue;
                }
                const parts = this.snapshotConversationTurn(turn, { budget, limits, context });
                if (parts.length === 0) scoped.truncated = true;
                for (const part of parts) {
                    if (records.length >= safeLimit) {
                        scoped.truncated = true;
                        break;
                    }
                    records.push(part);
                }
            }
            const finalBudgetSummary = budget.summary();
            return {
                records,
                truncated: scoped.truncated || scoped.turns.length > safeLimit || finalBudgetSummary.truncated,
                membershipEstablished: true,
                timedOut: scoped.timedOut,
                excludedCount: scoped.excludedCount,
                scopeAmbiguous: Boolean(discovery?.ambiguous),
                scopeReason: discovery?.reason || null,
                scopeScanTruncated: Boolean(discovery?.scopeScanTruncated || scoped.truncated || finalBudgetSummary.truncated),
                scopeDepthCapped: Boolean(discovery?.scopeDepthCapped || scoped.depthCapped),
                scopeNodeCapped: Boolean(discovery?.scopeNodeCapped || scoped.nodeCapped),
                scopeCandidateCapped: Boolean(discovery?.scopeCandidateCapped),
                scopeTimedOut: Boolean(discovery?.scopeTimedOut || scoped.timedOut),
                scopeWorkLimitReached: Boolean(discovery?.workLimitReached || scoped.timedOut || finalBudgetSummary.timedOut),
                scanStats: {
                    scannedNodes: Math.max(scoped.scannedNodes || 0, discovery?.scannedNodes || 0),
                    maxScannedNodes: budget.maxNodes,
                    maxScanDepth: budget.maxDepth,
                    tokenLimitReached: Boolean(finalBudgetSummary.tokenLimitReached || discovery?.domTokenLimitReached),
                    tokenInputCapped: Boolean(finalBudgetSummary.tokenInputCapped || discovery?.domTokenInputLimitReached),
                    tokenCountCapped: Boolean(finalBudgetSummary.tokenCountCapped || discovery?.domTokenCountLimitReached),
                    tokenLengthCapped: Boolean(finalBudgetSummary.tokenLengthCapped || discovery?.domTokenLengthLimitReached),
                    tokenWorkCapped: Boolean(finalBudgetSummary.tokenWorkCapped || discovery?.domTokenWorkLimitReached),
                    attributeLimitReached: Boolean(finalBudgetSummary.attributeLimitReached || discovery?.domAttributeLimitReached),
                    attributeTruncatedCount: Math.max(finalBudgetSummary.attributeTruncatedCount || 0, discovery?.domAttributeTruncatedCount || 0),
                    textLimitReached: Boolean(finalBudgetSummary.textLimitReached || discovery?.textLimitReached),
                    textTruncatedCount: Math.max(finalBudgetSummary.textTruncatedCount || 0, discovery?.textTruncatedCount || 0)
                }
            };
        },

        snapshotMountedWindowAsync(limit, activeContainer, options) {
            return snapshotMountedWindowCooperative(this, limit, activeContainer, options);
        },

        findConversationScrollContainer(turns) {
            let best = null;
            const visibleTurns = Array.isArray(turns) ? turns.slice(0, COLLECTION_LIMITS.maxDomCandidates)
                .filter(turn => domNodeHasVisibleMembership(turn, { maxDepth: COLLECTION_LIMITS.maxDomScanDepth })) : [];
            let fallback = null;
            const doc = typeof document !== 'undefined' ? document : null;
            for (const turn of visibleTurns) {
                const membership = findConversationScrollContainerForTurn(turn, {
                    document: doc,
                    limits: COLLECTION_LIMITS
                });
                if (!membership.container) continue;
                if (!fallback) fallback = membership.container;
                const range = Math.max(0,
                    Number(membership.container.scrollHeight || 0) - Number(membership.container.clientHeight || 0));
                if (range > 1 && (!best || range > best.range)) {
                    best = { node: membership.container, range };
                }
            }
            const documentContainer = doc && (doc.scrollingElement || doc.documentElement);
            return best?.node || fallback ||
                (documentContainer && domNodeHasVisibleMembership(documentContainer, {
                    maxDepth: COLLECTION_LIMITS.maxDomScanDepth
                }) ? documentContainer : null);
        },

        makeVirtualizationAdapter(container) {
            const scraper = this;
            const initialContainer = container;
            let activeContainer = container;
            let replacementDetected = false;
            let replacementCount = 0;
            let scopeAmbiguousDetected = false;
            let currentSurfaceChanged = false;
            let rootChanged = false;
            let initialRoot = null;
            let activeRoot = null;
            let lastDiscovery = null;

            const routeIdentity = doc => {
                const route = doc?.location;
                return typeof route?.pathname === 'string'
                    ? route.pathname + (route.search || '') : null;
            };
            const initialRoute = routeIdentity(typeof document !== 'undefined' ? document : null);

            const isConnected = node => Boolean(node && node.isConnected !== false &&
                (!node.ownerDocument || typeof document === 'undefined' || node.ownerDocument === document));
            const resolveActiveContainer = options => {
                const settings = options || {};
                const limits = settings.limits || COLLECTION_LIMITS;
                const doc = settings.document || (typeof document !== 'undefined' ? document : null);
                const currentRoute = routeIdentity(doc);
                if (initialRoute && currentRoute && currentRoute !== initialRoute) {
                    currentSurfaceChanged = true;
                    throw new Error('ChatGPT active conversation surface changed routes during extraction; capture stopped fail-closed.');
                }
                const currentDocumentContainer = doc ? doc.scrollingElement : null;
                const documentRoot = doc ? domDocumentRoot(doc) : null;
                const legacyRootHasNoChildren = !documentRoot || domChildCount(documentRoot) === 0;
                if (legacyRootHasNoChildren && isConnected(currentDocumentContainer) &&
                    !domNodeIsHidden(currentDocumentContainer, {
                        maxDepth: settings.maxDomScanDepth || limits.maxDomScanDepth,
                        shouldContinue: settings.shouldContinue
                    })) {
                    return currentDocumentContainer;
                }
                if (!doc) return null;
                // The observed ChatGPT layout has one mounted data-turn-key
                // surface inside its reverse thread scroller. Native selectors
                // can verify that unique surface without rediscovering every
                // turn's ancestors on every scroll and hydration poll.
                if (isConnected(activeContainer) &&
                    activeContainer.classList?.contains('thread-scroll-container') &&
                    typeof doc.querySelectorAll === 'function' &&
                    typeof doc.querySelector === 'function') {
                    try {
                        const legacyTurn = doc.querySelector(
                            '[data-testid^="conversation-turn-"], [data-message-author-role]');
                        const turns = doc.querySelectorAll('[data-turn-key]');
                        if (!legacyTurn && turns.length > 0 && turns.length <= limits.maxDomCandidates &&
                            Array.from(turns).every(turn => isConnected(turn) &&
                                turn.closest?.('.thread-scroll-container') === activeContainer) &&
                            !domNodeIsHidden(activeContainer, {
                                maxDepth: settings.maxDomScanDepth || limits.maxDomScanDepth,
                                shouldContinue: settings.shouldContinue
                            })) {
                            if (!activeRoot) activeRoot = initialRoot = activeContainer;
                            lastDiscovery = null;
                            return activeContainer;
                        }
                    } catch (error) {
                        // Fall through to bounded surface discovery.
                    }
                }
                // Every resolution, including a connected active container, is
                // revalidated against the bounded current-surface discovery.
                // A connected old surface is not evidence that it remains the
                // current document surface after a UI transition.
                const discovery = discoverActiveConversationSurface({
                    document: doc,
                    limits,
                    shouldContinue: settings.shouldContinue,
                    getRemainingMs: settings.getRemainingMs,
                    deadlineAt: settings.deadlineAt,
                    now: settings.now,
                    maxDomScanNodes: settings.maxDomScanNodes,
                    maxDomScanDepth: settings.maxDomScanDepth,
                    maxDomCandidates: settings.maxDomCandidates,
                    maxDomTokenInputChars: settings.maxDomTokenInputChars,
                    maxDomTokens: settings.maxDomTokens,
                    maxDomTokenChars: settings.maxDomTokenChars
                });
                lastDiscovery = discovery;
                if (discovery.ambiguous) {
                    if (!discovery.scopeTimedOut) scopeAmbiguousDetected = true;
                    return null;
                }
                const discoveredRoot = discovery.surfaceRoot || discovery.rootIdentity || null;
                if (discoveredRoot && !activeRoot) {
                    activeRoot = discoveredRoot;
                    initialRoot = discoveredRoot;
                } else if (discoveredRoot && activeRoot && discoveredRoot !== activeRoot) {
                    rootChanged = true;
                    currentSurfaceChanged = true;
                    activeRoot = discoveredRoot;
                }
                return discovery.container;
            };
            const requireActiveContainer = (operation, allowReplacement, options) => {
                const settings = options || {};
                const resolved = resolveActiveContainer(settings);
                if (!isConnected(resolved)) {
                    const activeDisconnected = !isConnected(activeContainer);
                    if (activeDisconnected) replacementDetected = true;
                    if (lastDiscovery?.scopeTimedOut && !activeDisconnected) {
                        throw new Error(`ChatGPT active conversation surface discovery reached the deadline during ${operation}; operation stopped fail-closed.`);
                    }
                    if (scopeAmbiguousDetected) {
                        throw new Error(`ChatGPT active conversation surface was ambiguous during ${operation}; capture stopped fail-closed.`);
                    }
                    if (!activeDisconnected) {
                        scopeAmbiguousDetected = true;
                        throw new Error(`ChatGPT active conversation surface was ambiguous during ${operation}; capture stopped fail-closed.`);
                    }
                    throw new Error(`ChatGPT conversation scroll container was detached during ${operation}; operation stopped fail-closed.`);
                }
                if (resolved !== activeContainer) {
                    if (activeContainer) {
                        replacementDetected = true;
                        currentSurfaceChanged = true;
                        replacementCount++;
                    }
                    activeContainer = resolved;
                }
                if (rootChanged) {
                    throw new Error(`ChatGPT active conversation root changed during ${operation}; capture stopped fail-closed.`);
                }
                if (resolved !== initialContainer && !allowReplacement) {
                    throw new Error(`ChatGPT conversation scroll container was replaced during ${operation}; traversal stopped.`);
                }
                if (!isConnected(activeContainer)) {
                    replacementDetected = true;
                    throw new Error(`ChatGPT conversation scroll container was detached during ${operation}; operation stopped fail-closed.`);
                }
                return activeContainer;
            };
            const hasReverseScrollCoordinates = currentContainer => {
                // ChatGPT's column-reverse thread scroller has scrollTop 0 at
                // the newest end and negative values toward older turns.
                const rawTop = Number(currentContainer.scrollTop || 0);
                if (rawTop < 0) return true;
                const view = currentContainer.ownerDocument?.defaultView ||
                    (typeof window !== 'undefined' ? window : null);
                return view?.getComputedStyle?.(currentContainer)?.flexDirection === 'column-reverse';
            };
            const readContainerState = (currentContainer, options) => {
                if (typeof options?.shouldContinue === 'function' && !options.shouldContinue()) {
                    throw new Error('ChatGPT scroll-state read reached the deadline');
                }
                const rawTop = Number(currentContainer.scrollTop || 0);
                const clientHeight = Number(currentContainer.clientHeight ||
                    (typeof window !== 'undefined' ? window.innerHeight : 0) || 0);
                const maxTop = Math.max(0, Number(currentContainer.scrollHeight || 0) - clientHeight);
                const top = hasReverseScrollCoordinates(currentContainer)
                    ? rawTop + maxTop : rawTop;
                if (typeof options?.shouldContinue === 'function' && !options.shouldContinue()) {
                    throw new Error('ChatGPT scroll-state read completed after the deadline');
                }
                return { top, maxTop, clientHeight, rawTop };
            };
            const writeContainerTop = (currentContainer, top) => {
                const maxTop = Math.max(0,
                    Number(currentContainer.scrollHeight || 0) - Number(currentContainer.clientHeight || 0));
                const rawTop = hasReverseScrollCoordinates(currentContainer) ? top - maxTop : top;
                if (typeof currentContainer.scrollTo === 'function') {
                    return currentContainer.scrollTo({ top: rawTop, behavior: 'auto' });
                }
                currentContainer.scrollTop = rawTop;
                return undefined;
            };
            const readScrollState = options => {
                const settings = options || {};
                // Reading coordinates is synchronous. Validate the active
                // surface once after the read, before exposing the result.
                // Re-discovering both before and after every read multiplies
                // full-page scans across a long virtualized conversation.
                const current = activeContainer;
                if (!isConnected(current)) requireActiveContainer('scroll-state read', false, settings);
                const state = readContainerState(current, settings);
                requireActiveContainer('scroll-state read completion', false, settings);
                return state;
            };
            const writeScrollTop = (top, options) => {
                const settings = options || {};
                const currentContainer = requireActiveContainer('scroll-state write', false, settings);
                const result = writeContainerTop(currentContainer, top);
                requireActiveContainer('scroll-state write completion', false, settings);
                return result;
            };
            const suggestVerifiedScrollStep = (direction, capturedKeys, options) => {
                const settings = options || {};
                const limits = settings.limits || COLLECTION_LIMITS;
                const current = requireActiveContainer('verified scroll step', false, settings);
                if ((direction !== 'upward' && direction !== 'downward') ||
                    !current.classList?.contains('thread-scroll-container') ||
                    !(capturedKeys instanceof Set) || typeof current.querySelectorAll !== 'function') return 0;
                const turns = Array.from(current.querySelectorAll('[data-turn-key]'));
                if (turns.length === 0 || turns.length > limits.maxDomCandidates) return 0;
                const viewport = current.getBoundingClientRect?.();
                if (!viewport || !Number.isFinite(viewport.top) || !Number.isFinite(viewport.bottom) ||
                    !(viewport.bottom > viewport.top)) return 0;
                const rects = [];
                for (const turn of turns) {
                    if (turn.closest?.('.thread-scroll-container') !== current) return 0;
                    const key = boundPrefixedIdentifier('turn:', turn.getAttribute?.('data-turn-key'));
                    if (key.state !== 'valid' || !capturedKeys.has(key.value)) return 0;
                    const rect = turn.getBoundingClientRect?.();
                    if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.bottom) ||
                        !(rect.bottom > rect.top)) return 0;
                    rects.push(rect);
                }
                rects.sort((a, b) => a.top - b.top);
                if (!rects.some(rect => rect.bottom > viewport.top && rect.top < viewport.bottom)) return 0;
                const maximumGap = Math.min(96, (viewport.bottom - viewport.top) * 0.1);
                for (let index = 1; index < rects.length; index++) {
                    const gap = rects[index].top - rects[index - 1].bottom;
                    if (gap < -32 || gap > maximumGap) return 0;
                }
                // Every crossed turn was captured in the preceding snapshot.
                // Land just beyond its edge to mount the next turn, while
                // retaining a visible overlap with the captured window.
                const distance = direction === 'upward'
                    ? viewport.top - rects[0].top
                    : rects[rects.length - 1].bottom - viewport.bottom;
                const overlap = Math.min(240, (viewport.bottom - viewport.top) * 0.2);
                return Math.min(limits.maxScrollStepPx, Math.max(0, Math.floor(distance + overlap)));
            };
            const findMountedTurn = (key, options) => {
                const settings = options || {};
                const limits = settings.limits || COLLECTION_LIMITS;
                const scoped = scopedMountedTurns(activeContainer, limits.maxWindowRecords, {
                    limits,
                    budget: settings.budget,
                    shouldContinue: settings.shouldContinue,
                    getRemainingMs: settings.getRemainingMs,
                    deadlineAt: settings.deadlineAt,
                    now: settings.now
                });
                for (const turn of scoped.turns) {
                    if (scraper.getTurnIdentity(turn, settings).key === key) return turn;
                }
                return null;
            };
            const verifyLogicalAnchor = (original, currentContainer, options) => {
                if (!original || !original.anchorKey || !isConnected(currentContainer)) return null;
                const anchor = findMountedTurn(original.anchorKey, options);
                if (!anchor || anchor.isConnected === false) return null;
                if (!domNodeIsWithin(currentContainer, anchor, {
                    maxDepth: options?.maxDomScanDepth || COLLECTION_LIMITS.maxDomScanDepth,
                    shouldContinue: options?.shouldContinue
                })) return null;
                const identity = scraper.getTurnIdentity(anchor, options);
                if (identity.key !== original.anchorKey) return null;
                const sameConnectedNode = anchor === original.anchorNode && isConnected(anchor);
                const hasStrongNodeIdentity = Boolean(
                    identity.nodeIdentity && original.anchorNodeIdentity &&
                    sameIdentity(identity.nodeIdentity, original.anchorNodeIdentity)
                );
                if (!sameConnectedNode && !hasStrongNodeIdentity) return null;
                if (Number.isFinite(original.anchorOrder) && identity.order !== original.anchorOrder) return null;
                return anchor;
            };
            const resolveRestorationContainer = (original, options) => {
                let currentContainer;
                try {
                    currentContainer = requireActiveContainer('restoration', true, options);
                } catch (error) {
                    return { container: null, replaced: replacementDetected, reason: error.message };
                }
                const replaced = currentContainer !== initialContainer;
                if (currentSurfaceChanged) {
                    return {
                        container: null,
                        replaced: true,
                        reason: 'current-surface-changed-anchor-unverified'
                    };
                }
                const anchor = replaced ? verifyLogicalAnchor(original, currentContainer, options) : null;
                if (replaced && !anchor) {
                    return {
                        container: null,
                        replaced: true,
                        reason: 'original logical anchor could not be verified on the active replacement'
                    };
                }
                return { container: currentContainer, replaced, anchor };
            };
            const readRestorationState = (currentContainer, options) => {
                const resolved = requireActiveContainer('restoration read', true, options);
                if (resolved !== currentContainer || !isConnected(resolved)) {
                    replacementDetected = true;
                    throw new Error('active restoration container changed before its coordinates could be read');
                }
                const state = readContainerState(resolved, options);
                requireActiveContainer('restoration read completion', true, options);
                return state;
            };
            const writeRestorationTop = (currentContainer, top, options) => {
                const resolved = requireActiveContainer('restoration write', true, options);
                if (resolved !== currentContainer || !isConnected(resolved)) {
                    replacementDetected = true;
                    throw new Error('active restoration container changed before its coordinates could be written');
                }
                const result = writeContainerTop(resolved, top);
                requireActiveContainer('restoration write completion', true, options);
                return result;
            };
            const waitForRestoration = async (requestedMs, options) => {
                const requested = Math.max(0, Number(requestedMs) || 0);
                if (requested === 0) return true;
                const remaining = typeof options?.getRemainingMs === 'function'
                    ? Number(options.getRemainingMs())
                    : requested;
                if (Number.isFinite(remaining) && remaining <= 0) return false;
                const bounded = Number.isFinite(remaining) ? Math.min(requested, remaining) : requested;
                if (bounded <= 0) return false;
                if (typeof options?.wait === 'function') {
                    const result = await options.wait(bounded, 'restoration wait');
                    return result !== false;
                }
                await sleep(bounded);
                return true;
            };
            const captureOriginalState = options => {
                const settings = options || {};
                const currentContainer = requireActiveContainer('anchor capture', false, settings);
                const state = readScrollState(settings);
                let anchorKey = null;
                let anchorViewportTop = null;
                let anchorOrder = null;
                let anchorNode = null;
                let anchorNodeIdentity = null;
                const limits = settings.limits || COLLECTION_LIMITS;
                const scoped = scopedMountedTurns(currentContainer, limits.maxWindowRecords, {
                    limits,
                    budget: settings.budget,
                    shouldContinue: settings.shouldContinue,
                    getRemainingMs: settings.getRemainingMs,
                    deadlineAt: settings.deadlineAt,
                    now: settings.now
                });
                for (const turn of scoped.turns) {
                    if (typeof settings.shouldContinue === 'function' && !settings.shouldContinue()) {
                        throw new Error('ChatGPT anchor capture reached the deadline');
                    }
                    const rect = turn.getBoundingClientRect?.();
                    if (!rect || rect.bottom <= 0 || rect.top >= (typeof window !== 'undefined' ? window.innerHeight : Infinity)) continue;
                    const identity = scraper.getTurnIdentity(turn, settings);
                    if (!identity.key) continue;
                    anchorKey = identity.key;
                    anchorViewportTop = rect.top;
                    anchorOrder = identity.order;
                    anchorNode = turn;
                    anchorNodeIdentity = identity.nodeIdentity;
                    break;
                }
                requireActiveContainer('anchor capture completion', false, settings);
                return {
                    top: state.top,
                    atBottom: state.top >= state.maxTop - 2,
                    originalMaxTop: state.maxTop,
                    anchorKey,
                    anchorViewportTop,
                    anchorOrder,
                    anchorNode,
                    anchorNodeIdentity
                };
            };
            const restoreOriginalState = async (original, options) => {
                if (!original) {
                    return { restored: false, verified: false, reason: 'original-state-missing' };
                }
                if (original.atBottom) {
                    for (let attempt = 0; attempt < 3; attempt++) {
                        const resolved = resolveRestorationContainer(original, options);
                        if (!resolved.container) {
                            return {
                                restored: false,
                                verified: false,
                                method: 'bottom-anchor',
                                reason: resolved.reason || 'active-replacement-anchor-unverified'
                            };
                        }
                        const current = readRestorationState(resolved.container, options);
                        await writeRestorationTop(resolved.container, current.maxTop, options);
                        if (!await waitForRestoration(80, options)) {
                            return {
                                restored: false,
                                verified: false,
                                method: 'bottom-anchor',
                                reason: 'restoration-time-bound'
                            };
                        }
                        const after = resolveRestorationContainer(original, options);
                        if (!after.container) {
                            return {
                                restored: false,
                                verified: false,
                                method: 'bottom-anchor',
                                reason: after.reason || 'active-replacement-anchor-unverified'
                            };
                        }
                        const finalState = readRestorationState(after.container, options);
                        if (finalState.top >= finalState.maxTop - 2) {
                            return {
                                restored: true,
                                verified: true,
                                method: 'bottom-anchor',
                                originalTop: original.top,
                                finalTop: finalState.top,
                                finalMaxTop: finalState.maxTop,
                                containerReplaced: resolved.replaced || after.replaced
                            };
                        }
                    }
                    const resolved = resolveRestorationContainer(original, options);
                    if (!resolved.container) {
                        return {
                            restored: false,
                            verified: false,
                            method: 'bottom-anchor',
                            reason: resolved.reason || 'active-replacement-anchor-unverified'
                        };
                    }
                    const finalState = readRestorationState(resolved.container, options);
                    return {
                        restored: false,
                        verified: false,
                        method: 'bottom-anchor',
                        reason: 'bottom-anchor-not-verified',
                        originalTop: original.top,
                        finalTop: finalState.top,
                        finalMaxTop: finalState.maxTop,
                        containerReplaced: resolved.replaced
                    };
                }

                if (!original.anchorKey || !Number.isFinite(original.anchorViewportTop)) {
                    return {
                        restored: false,
                        verified: false,
                        method: 'turn-anchor',
                        reason: 'original-anchor-missing'
                    };
                }

                let anchorFound = false;
                for (let attempt = 0; attempt < 3; attempt++) {
                    const resolved = resolveRestorationContainer(original, options);
                    if (!resolved.container) {
                        return {
                            restored: false,
                            verified: false,
                            method: 'turn-anchor',
                            anchorFound,
                            reason: resolved.reason || 'active-replacement-anchor-unverified'
                        };
                    }
                    readRestorationState(resolved.container, options);
                    if (!resolved.replaced) await writeRestorationTop(resolved.container, original.top, options);
                    if (!await waitForRestoration(80, options)) {
                        return {
                            restored: false,
                            verified: false,
                            method: 'turn-anchor',
                            anchorFound,
                            reason: 'restoration-time-bound'
                        };
                    }
                    const after = resolveRestorationContainer(original, options);
                    if (!after.container) {
                        return {
                            restored: false,
                            verified: false,
                            method: 'turn-anchor',
                            anchorFound,
                            reason: after.reason || 'active-replacement-anchor-unverified'
                        };
                    }
                    const anchor = after.anchor || verifyLogicalAnchor(original, after.container, options);
                    if (!anchor) continue;
                    anchorFound = true;
                    const rect = anchor?.getBoundingClientRect?.();
                    if (!rect || !Number.isFinite(rect.top)) continue;
                    const delta = rect.top - original.anchorViewportTop;
                    if (Math.abs(delta) <= 2) {
                        const finalState = readRestorationState(after.container, options);
                        return {
                            restored: true,
                            verified: true,
                            method: 'turn-anchor',
                            anchorFound: true,
                            anchorVerified: true,
                            originalTop: original.top,
                            finalTop: finalState.top,
                            containerReplaced: resolved.replaced || after.replaced
                        };
                    }
                    // The current scrollTop may have moved while layout
                    // reflowed. Correct from the original target that was
                    // written, then apply the verified anchor delta.
                    await writeRestorationTop(after.container, original.top + delta, options);
                    if (!await waitForRestoration(80, options)) {
                        return {
                            restored: false,
                            verified: false,
                            method: 'turn-anchor',
                            anchorFound,
                            reason: 'restoration-time-bound'
                        };
                    }
                }
                const resolved = resolveRestorationContainer(original, options);
                if (!resolved.container) {
                    return {
                        restored: false,
                        verified: false,
                        method: 'turn-anchor',
                        anchorFound,
                        reason: resolved.reason || 'active-replacement-anchor-unverified'
                    };
                }
                const finalState = readRestorationState(resolved.container, options);
                return {
                    restored: false,
                    verified: false,
                    method: 'turn-anchor',
                    anchorFound,
                    reason: anchorFound ? 'anchor-relative-position-not-verified' : 'anchor-missing-or-replaced',
                    originalTop: original.top,
                    finalTop: finalState.top,
                    containerReplaced: resolved.replaced
                };
            };

            return {
                now: () => performance.now(),
                wait: sleep,
                readScrollState,
                writeScrollTop,
                suggestVerifiedScrollStep,
                captureOriginalState,
                restoreOriginalState,
                snapshotWindow: (limit, snapshotOptions) => {
                    const snapshotSettings = snapshotOptions || {};
                    // Snapshot data remains private until the following full
                    // surface check. A route/root change discards this window.
                    const currentContainer = activeContainer;
                    if (!isConnected(currentContainer)) requireActiveContainer('window snapshot', false, snapshotSettings);
                    const result = scraper.snapshotMountedWindow(limit, currentContainer, snapshotSettings);
                    requireActiveContainer('window snapshot completion', false, snapshotSettings);
                    return result;
                },
                snapshotWindowAsync: async (limit, snapshotOptions) => {
                    const snapshotSettings = snapshotOptions || {};
                    const currentContainer = activeContainer;
                    if (!isConnected(currentContainer)) requireActiveContainer('window snapshot', false, snapshotSettings);
                    const result = await scraper.snapshotMountedWindowAsync(
                        limit,
                        currentContainer,
                        snapshotSettings
                    );
                    requireActiveContainer('window snapshot completion', false, snapshotSettings);
                    return result;
                },
                getScrollContainerStatus: () => ({
                    replaced: replacementDetected,
                    replacementCount,
                    currentSurfaceChanged,
                    rootChanged,
                    scopeAmbiguous: scopeAmbiguousDetected ||
                        Boolean(lastDiscovery?.ambiguous && !lastDiscovery?.scopeTimedOut),
                    scopeTimedOut: Boolean(lastDiscovery?.scopeTimedOut),
                    scopeScanTruncated: Boolean(lastDiscovery?.scopeScanTruncated),
                    scopeDepthCapped: Boolean(lastDiscovery?.scopeDepthCapped),
                    scopeCandidateCapped: Boolean(lastDiscovery?.scopeCandidateCapped),
                    scanIncomplete: Boolean(lastDiscovery?.scopeScanTruncated),
                    domDeadlineReached: Boolean(lastDiscovery?.scopeTimedOut),
                    domScanLimitReached: Boolean(lastDiscovery?.scopeNodeCapped),
                    domDepthLimitReached: Boolean(lastDiscovery?.scopeDepthCapped),
                    domCandidateLimitReached: Boolean(lastDiscovery?.scopeCandidateCapped),
                    domTokenLimitReached: Boolean(lastDiscovery?.domTokenLimitReached),
                    domTokenInputLimitReached: Boolean(lastDiscovery?.domTokenInputLimitReached),
                    domTokenCountLimitReached: Boolean(lastDiscovery?.domTokenCountLimitReached),
                    domTokenLengthLimitReached: Boolean(lastDiscovery?.domTokenLengthLimitReached),
                    domTokenWorkLimitReached: Boolean(lastDiscovery?.domTokenWorkLimitReached),
                    domAttributeLimitReached: Boolean(lastDiscovery?.domAttributeLimitReached),
                    domAttributeTruncatedCount: lastDiscovery?.domAttributeTruncatedCount || 0,
                    textLimitReached: Boolean(lastDiscovery?.textLimitReached),
                    textTruncatedCount: lastDiscovery?.textTruncatedCount || 0,
                    domScannedNodes: lastDiscovery?.scannedNodes || 0,
                    initialConnected: isConnected(initialContainer),
                    activeConnected: isConnected(activeContainer)
                })
            };
        },

        /**
         * Main extraction — collect immutable snapshots from each fresh mounted
         * window while ChatGPT lazily loads older/newer turns.
         */
        async extract() {
            this.log('Starting virtualized extraction...');

            const extractionClock = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now() : Date.now());
            const extractionStartedAt = extractionClock();
            const extractionWallStartedAt = Date.now();
            const extractionElapsed = () => Math.max(
                0,
                extractionClock() - extractionStartedAt,
                Date.now() - extractionWallStartedAt
            );
            const extractionRemainingMs = () => Math.max(
                0,
                COLLECTION_LIMITS.maxDurationMs - extractionElapsed()
            );
            const extractionDeadlineAt = extractionStartedAt + COLLECTION_LIMITS.maxDurationMs;
            const discoverSurface = () => discoverActiveConversationSurface({
                limits: COLLECTION_LIMITS,
                startedAt: extractionStartedAt,
                deadlineAt: extractionDeadlineAt,
                now: extractionClock,
                shouldContinue: () => extractionRemainingMs() > 0,
                getRemainingMs: extractionRemainingMs,
                maxDomScanNodes: COLLECTION_LIMITS.maxDomScanNodes,
                maxDomScanDepth: COLLECTION_LIMITS.maxDomScanDepth,
                maxDomCandidates: COLLECTION_LIMITS.maxDomCandidates,
                maxDomTokenInputChars: COLLECTION_LIMITS.maxDomTokenInputChars,
                maxDomTokens: COLLECTION_LIMITS.maxDomTokens,
                maxDomTokenChars: COLLECTION_LIMITS.maxDomTokenChars
            });
            const noTurnEvidence = scan => scan.candidateCount === 0 &&
                !scan.scopeScanTruncated && !scan.scopeDepthCapped &&
                !scan.scopeTimedOut && !scan.domAttributeLimitReached &&
                !scan.textLimitReached;
            let discovery = discoverSurface();
            // On a freshly loaded or changing ChatGPT route, document_idle can
            // precede the first mounted turn. Give the app a short bounded
            // chance to render before declaring an open chat empty.
            while (noTurnEvidence(discovery) && extractionElapsed() < 5000 &&
                   extractionRemainingMs() > 0) {
                await sleep(125);
                discovery = discoverSurface();
            }
            if (noTurnEvidence(discovery)) {
                const extractionDocument = typeof document !== 'undefined' ? document : null;
                const markers = indexedConversationTurns(extractionDocument) ||
                    indexedConversationTurns(domDocumentRoot(extractionDocument));
                const markerCount = markers === null ? 'unavailable' : markers.length;
                throw new Error(`No conversation turns found after waiting for ChatGPT to render ` +
                    `(document markers: ${markerCount}). Is a chat open?`);
            }

            const collection = discovery.ambiguous
                ? createScopeFailureCollection(discovery, COLLECTION_LIMITS)
                : await collectVirtualizedTurns(
                    this.makeVirtualizationAdapter(discovery.container),
                    {
                        startedAt: extractionStartedAt,
                        wallStartedAt: extractionWallStartedAt,
                        deadlineAt: extractionDeadlineAt
                    }
                );

            const messages = [];
            let thinkingCount = 0;
            let unresolvedCount = 0;
            for (const record of collection.records) {
                const message = { role: record.role, content: record.content || '' };
                if (record.thinking) {
                    message.thinking = record.thinking;
                    thinkingCount++;
                }
                if (record.images && record.images.length > 0) message.images = record.images;
                if (!hasUsableEvidence(record)) {
                    message.captureStatus = 'unresolved';
                    unresolvedCount++;
                }
                if (record.source) message.source = cloneMetadata(record.source);
                messages.push(message);
            }

            if (messages.length === 0 && !collection.coverage?.activeSurfaceAmbiguous &&
                !collection.coverage?.recordLimitReached &&
                !collection.coverage?.currentSurfaceChanged &&
                !collection.coverage?.rootChanged &&
                !collection.coverage?.scrollContainerReplaced &&
                !collection.coverage?.domDeadlineReached) {
                throw new Error('ChatGPT turns were found, but no message evidence could be captured.');
            }

            const extractionDocument = typeof document !== 'undefined' ? document : null;
            const boundedTitle = boundedTextValue(extractionDocument?.title || '', COLLECTION_LIMITS.maxDomAttributeChars);
            const title = boundedTitle.value.replace(/\s*[-|]\s*ChatGPT\s*$/, '').trim() || 'Untitled';

            const documentRoot = domDocumentRoot(extractionDocument);
            const modelBudget = createDomTraversalBudget({
                limits: COLLECTION_LIMITS,
                shouldContinue: () => extractionRemainingMs() > 0,
                getRemainingMs: extractionRemainingMs,
                deadlineAt: extractionDeadlineAt,
                now: extractionClock,
                maxDomScanNodes: COLLECTION_LIMITS.maxDomScanNodes,
                maxDomScanDepth: COLLECTION_LIMITS.maxDomScanDepth,
                maxDomCandidates: COLLECTION_LIMITS.maxDomCandidates,
                maxDomTokenInputChars: COLLECTION_LIMITS.maxDomTokenInputChars,
                maxDomTokens: COLLECTION_LIMITS.maxDomTokens,
                maxDomTokenChars: COLLECTION_LIMITS.maxDomTokenChars
            }, COLLECTION_LIMITS);
            let nativeModelLookup = false;
            let nativeModelNode = null;
            if (extractionDocument && typeof extractionDocument.querySelector === 'function') {
                try {
                    nativeModelNode = extractionDocument.querySelector('[data-message-model-slug]');
                    nativeModelLookup = true;
                } catch (error) {
                    // A nonstandard document can use the bounded fallback.
                }
            }
            const modelSlugQuery = nativeModelLookup
                ? { nodes: nativeModelNode ? [nativeModelNode] : [] }
                : documentRoot
                    ? boundedQueryNodes(documentRoot, '[data-message-model-slug]', {
                        budget: modelBudget,
                        limits: COLLECTION_LIMITS,
                        maxResults: 1,
                        includeRoot: true
                    })
                    : { nodes: [] };
            const boundedModelValue = value => boundIdentifier(value);
            let model = 'ChatGPT';
            let modelDiscoveryUncertain = false;
            const modelSlugRead = modelSlugQuery.nodes[0]
                ? domAttributeRead(modelSlugQuery.nodes[0], 'data-message-model-slug', {
                    budget: modelBudget,
                    limits: COLLECTION_LIMITS
                })
                : { value: null, truncated: false };
            const modelSlugValue = modelSlugQuery.nodes[0]
                ? (modelSlugRead.truncated
                    ? { value: null, state: 'overlong' }
                    : boundedModelValue(modelSlugRead.value))
                : { value: null, state: 'missing' };
            if (modelSlugValue.state === 'valid') {
                model = modelSlugValue.value;
            } else if (modelSlugValue.state === 'overlong') {
                modelDiscoveryUncertain = true;
            } else if (!modelBudget.timedOut && !nativeModelLookup) {
                const modelButtonQuery = documentRoot
                    ? boundedQueryNodes(documentRoot, 'button[class*="group"]', {
                        budget: modelBudget,
                        limits: COLLECTION_LIMITS,
                        maxResults: 1,
                        includeRoot: true
                    })
                    : { nodes: [] };
                const modelTextValue = modelButtonQuery.nodes[0]
                    ? boundedModelValue(boundedNodeText(modelButtonQuery.nodes[0], {
                        budget: modelBudget,
                        limits: COLLECTION_LIMITS,
                        maxTextChars: COLLECTION_LIMITS.maxDomAttributeChars
                    }).text)
                    : { value: null, state: 'missing' };
                if (modelTextValue.state === 'valid') {
                    const modelText = modelTextValue.value.trim();
                    if (modelText.includes('GPT') || modelText.includes('o1') || modelText.includes('o3')) {
                        model = modelText;
                    }
                } else if (modelTextValue.state === 'overlong') {
                    modelDiscoveryUncertain = true;
                }
            }

            const modelSummary = modelBudget.summary();
            const modelElapsedMs = extractionElapsed();
            const addExtractionWarning = message => {
                if (!Array.isArray(collection.warnings)) collection.warnings = [];
                if (!collection.warnings.includes(message)) collection.warnings.push(message);
            };
            const lateDomLimited = Boolean(modelSummary.truncated || modelDiscoveryUncertain);
            if (boundedTitle.truncated) {
                collection.coverage.domAttributeLimitReached = true;
                collection.coverage.domAttributeTruncatedCount = Math.max(
                    Number(collection.coverage.domAttributeTruncatedCount) || 0,
                    1
                );
                addExtractionWarning('ChatGPT document title exceeded the bounded metadata limit; it was truncated.');
            }
            if (lateDomLimited) {
                collection.coverage.scanIncomplete = true;
                collection.coverage.domTokenLimitReached = collection.coverage.domTokenLimitReached ||
                    Boolean(modelSummary.tokenLimitReached);
                collection.coverage.domTokenInputLimitReached = collection.coverage.domTokenInputLimitReached ||
                    Boolean(modelSummary.tokenInputCapped);
                collection.coverage.domTokenCountLimitReached = collection.coverage.domTokenCountLimitReached ||
                    Boolean(modelSummary.tokenCountCapped);
                collection.coverage.domTokenLengthLimitReached = collection.coverage.domTokenLengthLimitReached ||
                    Boolean(modelSummary.tokenLengthCapped);
                collection.coverage.domTokenWorkLimitReached = collection.coverage.domTokenWorkLimitReached ||
                    Boolean(modelSummary.tokenWorkCapped);
                if (modelDiscoveryUncertain) {
                    collection.coverage.domTokenLimitReached = true;
                    collection.coverage.domTokenInputLimitReached = true;
                    addExtractionWarning('ChatGPT model metadata contained an overlong page-controlled value; the default model was retained and capture is partial.');
                }
                if (modelSummary.nodeCapped) collection.coverage.domScanLimitReached = true;
                if (modelSummary.candidateCapped) collection.coverage.domCandidateLimitReached = true;
                if (modelSummary.depthCapped) collection.coverage.domDepthLimitReached = true;
                if (modelSummary.attributeLimitReached) collection.coverage.domAttributeLimitReached = true;
                collection.coverage.domAttributeTruncatedCount = Math.max(
                    Number(collection.coverage.domAttributeTruncatedCount) || 0,
                    modelSummary.attributeTruncatedCount || 0
                );
                if (modelSummary.textLimitReached) collection.coverage.textLimitReached = true;
                collection.coverage.textTruncatedCount = Math.max(
                    Number(collection.coverage.textTruncatedCount) || 0,
                    modelSummary.textTruncatedCount || 0
                );
                const hasSpecificModelLimit = modelSummary.nodeCapped || modelSummary.candidateCapped ||
                    modelSummary.depthCapped || modelSummary.timedOut || modelSummary.attributeLimitReached ||
                    modelSummary.textLimitReached || modelSummary.tokenLimitReached || modelDiscoveryUncertain;
                if (modelSummary.nodeCapped) {
                    addExtractionWarning('ChatGPT model discovery reached its node bound; model metadata may be incomplete. Capture is partial.');
                }
                if (modelSummary.candidateCapped) {
                    addExtractionWarning('ChatGPT model discovery reached its candidate bound; model metadata may be incomplete. Capture is partial.');
                }
                if (modelSummary.depthCapped) {
                    addExtractionWarning('ChatGPT model discovery reached its depth bound; model metadata may be incomplete. Capture is partial.');
                }
                if (modelSummary.textLimitReached) {
                    addExtractionWarning('ChatGPT model metadata exceeded the bounded text limit; it was truncated. Capture is partial.');
                }
                if (modelSummary.attributeLimitReached) {
                    addExtractionWarning('ChatGPT model metadata exceeded the bounded attribute limit; it was truncated. Capture is partial.');
                }
                if (!hasSpecificModelLimit) {
                    addExtractionWarning('ChatGPT model discovery did not finish; model metadata may be incomplete. Capture is partial.');
                }
            }
            if (modelSummary.timedOut || modelElapsedMs >= COLLECTION_LIMITS.maxDurationMs) {
                collection.coverage.domDeadlineReached = true;
                collection.coverage.timeBoundExceeded = true;
                collection.coverage.workLimitReached = true;
                addExtractionWarning('ChatGPT model discovery reached the extraction deadline; capture is partial.');
            }
            collection.coverage.domScannedNodes = Math.max(
                Number(collection.coverage.domScannedNodes) || 0,
                modelSummary.scannedNodes || 0
            );
            collection.coverage.elapsedMs = Math.max(
                Number(collection.coverage.elapsedMs) || 0,
                modelElapsedMs
            );
            if (lateDomLimited || boundedTitle.truncated || modelSummary.timedOut || modelElapsedMs >= COLLECTION_LIMITS.maxDurationMs) {
                collection.coverage.complete = false;
                collection.coverage.partial = true;
            }

            const metadata = {
                title,
                platform: 'chatgpt',
                model,
                exportDate: new Date().toISOString(),
                messageCount: messages.length,
                usableMessageCount: collection.coverage.usable,
                unresolvedTurnCount: unresolvedCount,
                thinkingExtracted: thinkingCount,
                coverage: collection.coverage,
                warnings: collection.warnings
            };

            const conflictReport = buildConflictReport(collection.records);
            if (collection.traversalReport) {
                metadata.traversalReport = collection.traversalReport;
            }
            if (conflictReport.conflictingMessages > 0) {
                metadata.snapshotConflicts = conflictReport;
            }
            this.log(`Extraction complete: ${messages.length} messages, ${thinkingCount} with thinking`);
            return { messages, metadata };
        }
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            COLLECTION_LIMITS,
            MAX_IDENTIFIER_BYTES,
            boundIdentifier,
            buildConflictReport,
            collectVirtualizedTurns,
            hasUsableEvidence,
            imageIdentity,
            mergeMountedWindow,
            normalizeRestorationResult,
            parseTurnOrder,
            sortCollectedTurns,
            discoverActiveConversationSurface,
            SCRAPER
        };
        return;
    }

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
            }).then(images => sendResponse({ images }))
              .catch(err => sendResponse({ error: err.message }));
            return true;
        }
    });

    SCRAPER.log('Ready');
})();
