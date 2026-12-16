/* CinderACE bounded image media bridge.
 * Shared by content scripts and the MV3 service worker. It accepts validated
 * PNG/JPEG directly and normalizes bounded, static WebP through native browser
 * decoding before returning PDF/HTML-safe PNG bytes.
 */
(function (root) {
  'use strict';

  var DEFAULTS = {
    maxUrls: 60,
    maxConcurrency: 3,
    maxBytes: 5 * 1024 * 1024,
    maxTotalBytes: 25 * 1024 * 1024,
    maxWidth: 4096,
    maxHeight: 4096,
    maxPixels: 16777216,
    decodeTimeoutMs: 10000
  };
  var activeWebpNativeWork = 0;
  var webpNativeWaiters = [];
  var timedOutWebpNativeWork = 0;

  function numberOption(options, name) {
    var value = Number(options && options[name]);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULTS[name];
  }

  function normalizeOptions(suppliedOptions) {
    var options = Object.assign({}, DEFAULTS, suppliedOptions || {});
    options.maxUrls = numberOption(options, 'maxUrls');
    options.maxConcurrency = Math.max(1, numberOption(options, 'maxConcurrency'));
    options.maxBytes = numberOption(options, 'maxBytes');
    options.maxTotalBytes = numberOption(options, 'maxTotalBytes');
    options.maxWidth = numberOption(options, 'maxWidth');
    options.maxHeight = numberOption(options, 'maxHeight');
    options.maxPixels = numberOption(options, 'maxPixels');
    options.decodeTimeoutMs = Math.min(DEFAULTS.decodeTimeoutMs,
      numberOption(options, 'decodeTimeoutMs'));
    return options;
  }

  function copyRecord(record, index, fallbackUrl) {
    var source = record && typeof record === 'object' ? record : {};
    var url = typeof source.url === 'string' ? source.url : fallbackUrl;
    var result = Object.assign({}, source);
    result.index = index;
    result.url = typeof url === 'string' ? url : '';
    return result;
  }

  function errorFor(record, message) {
    return Object.assign({}, record, { error: String(message), bytesConsumed: 0 });
  }

  function mimeFromType(value) {
    return String(value || '').split(';')[0].trim().toLowerCase();
  }

  function readUint32(bytes, offset) {
    return ((bytes[offset] * 0x1000000) +
      (bytes[offset + 1] << 16) +
      (bytes[offset + 2] << 8) +
      bytes[offset + 3]) >>> 0;
  }

  function readUint32LE(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) | (bytes[offset + 3] * 0x1000000)) >>> 0;
  }

  function readUint24LE(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
  }

  function fourCC(bytes, offset) {
    return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  }

  // WebP dimensions are read from the RIFF/VP8 container before native decode
  // allocates a bitmap. This accepts static VP8/VP8L images, rejects animation,
  // verifies every RIFF chunk boundary/pad byte, and applies the same pixel
  // bounds used by the PNG/JPEG path.
  function webpDimensions(bytes, suppliedOptions) {
    var options = normalizeOptions(suppliedOptions);
    if (!bytes || bytes.length < 20 || fourCC(bytes, 0) !== 'RIFF' || fourCC(bytes, 8) !== 'WEBP') {
      throw new Error('corrupt WebP RIFF signature');
    }
    var riffSize = readUint32LE(bytes, 4);
    if (riffSize !== bytes.length - 8) throw new Error('corrupt WebP RIFF size');

    var offset = 12;
    var extended = false;
    var extendedDimensions = null;
    var bitstreamDimensions = null;
    var imageChunks = 0;
    var animated = false;
    var sawAlpha = false;
    while (offset < bytes.length) {
      if (bytes.length - offset < 8) throw new Error('truncated WebP chunk header');
      var kind = fourCC(bytes, offset);
      var length = readUint32LE(bytes, offset + 4);
      var dataOffset = offset + 8;
      var paddedLength = length + (length & 1);
      if (!Number.isSafeInteger(paddedLength) || paddedLength > bytes.length - dataOffset) {
        throw new Error('truncated WebP chunk data');
      }
      if ((length & 1) && bytes[dataOffset + length] !== 0) {
        throw new Error('invalid WebP chunk padding');
      }

      if (kind === 'VP8X') {
        if (extended || offset !== 12 || length !== 10) throw new Error('invalid WebP extended header');
        extended = true;
        var flags = bytes[dataOffset];
        if ((flags & 0xc1) !== 0 || bytes[dataOffset + 1] !== 0 ||
            bytes[dataOffset + 2] !== 0 || bytes[dataOffset + 3] !== 0) {
          throw new Error('invalid WebP extended header flags');
        }
        animated = (flags & 0x02) !== 0;
        extendedDimensions = {
          width: readUint24LE(bytes, dataOffset + 4) + 1,
          height: readUint24LE(bytes, dataOffset + 7) + 1
        };
      } else if (kind === 'VP8 ') {
        if (bitstreamDimensions || length < 10) throw new Error('invalid WebP VP8 frame');
        if ((bytes[dataOffset] & 0x01) !== 0 || bytes[dataOffset + 3] !== 0x9d ||
            bytes[dataOffset + 4] !== 0x01 || bytes[dataOffset + 5] !== 0x2a) {
          throw new Error('invalid WebP VP8 frame header');
        }
        bitstreamDimensions = {
          width: ((bytes[dataOffset + 7] << 8) | bytes[dataOffset + 6]) & 0x3fff,
          height: ((bytes[dataOffset + 9] << 8) | bytes[dataOffset + 8]) & 0x3fff
        };
        imageChunks++;
      } else if (kind === 'VP8L') {
        if (bitstreamDimensions || length < 5 || bytes[dataOffset] !== 0x2f) {
          throw new Error('invalid WebP VP8L frame header');
        }
        var packed = (bytes[dataOffset + 1] | (bytes[dataOffset + 2] << 8) |
          (bytes[dataOffset + 3] << 16) | (bytes[dataOffset + 4] << 24)) >>> 0;
        if ((packed >>> 29) !== 0) throw new Error('unsupported WebP VP8L version');
        bitstreamDimensions = {
          width: (packed & 0x3fff) + 1,
          height: ((packed >>> 14) & 0x3fff) + 1
        };
        imageChunks++;
      } else if (kind === 'ALPH') {
        if (sawAlpha) throw new Error('duplicate WebP alpha chunk');
        sawAlpha = true;
      } else if (kind === 'ANIM' || kind === 'ANMF') {
        animated = true;
      }

      offset = dataOffset + paddedLength;
    }
    if (animated) throw new Error('animated WebP images are not supported');
    if (offset !== bytes.length || imageChunks !== 1 || !bitstreamDimensions) {
      throw new Error('incomplete or unsupported WebP image container');
    }
    var dimensions = extendedDimensions || bitstreamDimensions;
    if (extendedDimensions && (extendedDimensions.width !== bitstreamDimensions.width ||
        extendedDimensions.height !== bitstreamDimensions.height)) {
      throw new Error('WebP canvas dimensions do not match the image frame');
    }
    if (!dimensions.width || !dimensions.height) throw new Error('WebP dimensions are missing or invalid');
    if (dimensions.width > options.maxWidth || dimensions.height > options.maxHeight ||
        dimensions.width * dimensions.height > options.maxPixels) {
      throw new Error('image pixel dimensions exceed the safety bound');
    }
    return { width: dimensions.width, height: dimensions.height };
  }

  var PNG_CRC_TABLE = null;

  function pngCrcTable() {
    if (PNG_CRC_TABLE) return PNG_CRC_TABLE;
    PNG_CRC_TABLE = new Array(256);
    for (var i = 0; i < 256; i++) {
      var value = i;
      for (var bit = 0; bit < 8; bit++) {
        value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
      }
      PNG_CRC_TABLE[i] = value >>> 0;
    }
    return PNG_CRC_TABLE;
  }

  function pngCrc32(bytes, typeOffset, dataOffset, length) {
    var table = pngCrcTable();
    var crc = 0xffffffff;
    for (var typeIndex = 0; typeIndex < 4; typeIndex++) {
      crc = (table[(crc ^ bytes[typeOffset + typeIndex]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    for (var dataIndex = 0; dataIndex < length; dataIndex++) {
      crc = (table[(crc ^ bytes[dataOffset + dataIndex]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function isPngChunkType(bytes, offset) {
    for (var i = 0; i < 4; i++) {
      var value = bytes[offset + i];
      if (!((value >= 0x41 && value <= 0x5a) || (value >= 0x61 && value <= 0x7a))) {
        return false;
      }
    }
    // The reserved third type bit must be zero (the third letter is uppercase).
    return (bytes[offset + 2] & 0x20) === 0;
  }

  // Parse the complete PNG container before any caller can treat its bytes as
  // validated media. This is intentionally structural rather than a PNG
  // decoder: it catches truncated/header-only streams, impossible chunk
  // framing, invalid IHDR combinations, missing/late required chunks, and
  // corrupt chunk CRCs without allocating an unbounded intermediate buffer.
  function pngDimensions(bytes) {
    var signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!bytes || bytes.length < signature.length) return null;
    for (var signatureIndex = 0; signatureIndex < signature.length; signatureIndex++) {
      if (bytes[signatureIndex] !== signature[signatureIndex]) return null;
    }

    var offset = 8;
    var sawIHDR = false;
    var sawPLTE = false;
    var sawIDAT = false;
    var sawIEND = false;
    var idatEnded = false;
    var width = 0;
    var height = 0;
    var colorType = -1;
    var bitDepth = 0;

    while (offset < bytes.length) {
      // length + type + data + CRC must all be present in this chunk.
      if (bytes.length - offset < 12) return null;
      var length = readUint32(bytes, offset);
      if (length > bytes.length - offset - 12) return null;
      var typeOffset = offset + 4;
      var dataOffset = offset + 8;
      var crcOffset = dataOffset + length;
      if (!isPngChunkType(bytes, typeOffset)) return null;
      if (pngCrc32(bytes, typeOffset, dataOffset, length) !== readUint32(bytes, crcOffset)) {
        return null;
      }

      var type = String.fromCharCode(
        bytes[typeOffset], bytes[typeOffset + 1], bytes[typeOffset + 2], bytes[typeOffset + 3]);
      var isCritical = (bytes[typeOffset] & 0x20) === 0;
      if (isCritical && type !== 'IHDR' && type !== 'PLTE' && type !== 'IDAT' && type !== 'IEND') {
        return null;
      }

      if (type === 'IHDR') {
        if (sawIHDR || offset !== 8 || length !== 13) return null;
        sawIHDR = true;
        width = readUint32(bytes, dataOffset);
        height = readUint32(bytes, dataOffset + 4);
        bitDepth = bytes[dataOffset + 8];
        colorType = bytes[dataOffset + 9];
        var compressionMethod = bytes[dataOffset + 10];
        var filterMethod = bytes[dataOffset + 11];
        var interlaceMethod = bytes[dataOffset + 12];
        if (!width || !height || compressionMethod !== 0 || filterMethod !== 0 ||
            (interlaceMethod !== 0 && interlaceMethod !== 1)) return null;
        var validDepth = (colorType === 0 && [1, 2, 4, 8, 16].indexOf(bitDepth) >= 0) ||
          (colorType === 2 && [8, 16].indexOf(bitDepth) >= 0) ||
          (colorType === 3 && [1, 2, 4, 8].indexOf(bitDepth) >= 0) ||
          (colorType === 4 && [8, 16].indexOf(bitDepth) >= 0) ||
          (colorType === 6 && [8, 16].indexOf(bitDepth) >= 0);
        if (!validDepth) return null;
      } else if (!sawIHDR) {
        return null;
      } else if (type === 'PLTE') {
        if (sawPLTE || sawIDAT || length < 3 || length > 768 || length % 3 !== 0 ||
            colorType === 0 || colorType === 4) return null;
        if (colorType === 3 && length / 3 > (1 << bitDepth)) return null;
        sawPLTE = true;
      } else if (type === 'IDAT') {
        if (idatEnded || !length) return null;
        sawIDAT = true;
      } else if (type === 'IEND') {
        if (sawIEND || !sawIDAT || length !== 0 || crcOffset + 4 !== bytes.length) return null;
        sawIEND = true;
        offset = crcOffset + 4;
        break;
      } else if (sawIDAT) {
        // PNG IDAT chunks must be consecutive; no later IDAT may be accepted.
        idatEnded = true;
      }

      offset = crcOffset + 4;
    }

    if (!sawIHDR || !sawIDAT || !sawIEND || (colorType === 3 && !sawPLTE)) return null;
    return { width: width, height: height };
  }

  function jpegDimensions(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null;
    var offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      var marker = bytes[offset++];
      if (marker === 0xd8 || marker === 0xd9) continue;
      if (marker >= 0xd0 && marker <= 0xd7) continue;
      if (offset + 1 >= bytes.length) break;
      var segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      var isSof = (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segmentLength >= 7) {
        return {
          height: (bytes[offset + 3] << 8) | bytes[offset + 4],
          width: (bytes[offset + 5] << 8) | bytes[offset + 6]
        };
      }
      offset += segmentLength;
    }
    return null;
  }

  function jpegStructureValid(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
    var offset = 2;
    var sawSof = false;
    var sawSos = false;
    var sofComponentIds = [];
    while (offset < bytes.length) {
      if (bytes[offset++] !== 0xff) return false;
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) return false;
      var marker = bytes[offset++];
      if (marker === 0xd9) return sawSof && sawSos && offset === bytes.length;
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) return false;
      if (offset + 1 >= bytes.length) return false;
      var segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
      if (segmentLength < 2 || offset + segmentLength > bytes.length) return false;
      if (marker === 0xda) {
        if (!sawSof) return false;
        var scanComponents = bytes[offset + 2];
        if ((scanComponents !== 1 && scanComponents !== 3 && scanComponents !== 4) ||
            segmentLength !== 6 + scanComponents * 2 || scanComponents > sofComponentIds.length) return false;
        var scanIds = [];
        for (var scanIndex = 0; scanIndex < scanComponents; scanIndex++) {
          var scanId = bytes[offset + 3 + scanIndex * 2];
          if (sofComponentIds.indexOf(scanId) < 0 || scanIds.indexOf(scanId) >= 0) return false;
          scanIds.push(scanId);
        }
        sawSos = true;
        offset += segmentLength;
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xff) { offset++; continue; }
          var markerStart = offset;
          while (offset < bytes.length && bytes[offset] === 0xff) offset++;
          if (offset >= bytes.length) return false;
          var scanMarker = bytes[offset++];
          if (scanMarker === 0x00 || (scanMarker >= 0xd0 && scanMarker <= 0xd7)) continue;
          if (scanMarker === 0xd9) return sawSof && sawSos && offset === bytes.length;
          // Continue at the next structural marker for progressive JPEGs;
          // each subsequent SOS is validated independently.
          offset = markerStart;
          break;
        }
        continue;
      }
      var isSof = (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (sawSof || sawSos) return false;
        var components = bytes[offset + 7];
        if ((components !== 1 && components !== 3 && components !== 4) ||
            segmentLength !== 8 + components * 3) return false;
        sofComponentIds = [];
        for (var componentIndex = 0; componentIndex < components; componentIndex++) {
          var componentId = bytes[offset + 8 + componentIndex * 3];
          if (!componentId || sofComponentIds.indexOf(componentId) >= 0) return false;
          sofComponentIds.push(componentId);
        }
        sawSof = true;
      }
      offset += segmentLength;
    }
    return false;
  }

  function jpegSignature(bytes) {
    return !!bytes && bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
  }

  function webpSignature(bytes) {
    return !!bytes && bytes.length >= 12 && fourCC(bytes, 0) === 'RIFF' && fourCC(bytes, 8) === 'WEBP';
  }

  function detectType(bytes) {
    return pngDimensions(bytes) ? 'image/png' : (jpegSignature(bytes) ? 'image/jpeg' :
      (webpSignature(bytes) ? 'image/webp' : ''));
  }

  function makeWebpNativeLease() {
    var pending = 0;
    var releaseRequested = false;
    var released = false;
    function maybeRelease() {
      if (releaseRequested && pending === 0 && !released) {
        released = true;
        releaseWebpNativeWork();
      }
    }
    return {
      track: function (promise, settledCallback) {
        pending++;
        function settled() {
          pending--;
          if (typeof settledCallback === 'function') {
            try { settledCallback(); } catch (_) {}
          }
          maybeRelease();
        }
        Promise.resolve(promise).then(settled, settled);
      },
      release: function () { releaseRequested = true; maybeRelease(); }
    };
  }

  function releaseWebpNativeWork() {
    activeWebpNativeWork = Math.max(0, activeWebpNativeWork - 1);
    wakeWebpNativeWaiters();
  }

  function wakeWebpNativeWaiters() {
    if (timedOutWebpNativeWork > 0) return;
    while (webpNativeWaiters.length > 0) {
      if (activeWebpNativeWork >= DEFAULTS.maxConcurrency) return;
      var waiter = webpNativeWaiters.shift();
      if (waiter.timer !== null && typeof root.clearTimeout === 'function') root.clearTimeout(waiter.timer);
      if (waiter.state.aborted) {
        waiter.reject(new Error(waiter.state.abortReason || 'WebP media batch was aborted'));
        continue;
      }
      activeWebpNativeWork++;
      waiter.resolve(makeWebpNativeLease());
    }
  }

  function cancelWebpNativeWaiters(state, reason) {
    for (var index = webpNativeWaiters.length - 1; index >= 0; index--) {
      var waiter = webpNativeWaiters[index];
      if (waiter.state !== state) continue;
      webpNativeWaiters.splice(index, 1);
      if (waiter.timer !== null && typeof root.clearTimeout === 'function') root.clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
  }

  function acquireWebpNativeWork(state, timeoutMs) {
    if (state.aborted) return Promise.reject(new Error(state.abortReason || 'WebP media batch was aborted'));
    if (timedOutWebpNativeWork > 0) {
      return Promise.reject(new Error('WebP native processing paused until timed-out work settles'));
    }
    if (activeWebpNativeWork < DEFAULTS.maxConcurrency && webpNativeWaiters.length === 0) {
      activeWebpNativeWork++;
      return Promise.resolve(makeWebpNativeLease());
    }
    if (webpNativeWaiters.length >= DEFAULTS.maxUrls) {
      return Promise.reject(new Error('WebP native processing queue is at its bound'));
    }
    return new Promise(function (resolve, reject) {
      var waiter = { state: state, resolve: resolve, reject: reject, timer: null };
      waiter.timer = root.setTimeout(function () {
        var position = webpNativeWaiters.indexOf(waiter);
        if (position < 0) return;
        webpNativeWaiters.splice(position, 1);
        waiter.timer = null;
        reject(new Error('WebP native processing capacity timed out'));
      }, timeoutMs);
      webpNativeWaiters.push(waiter);
    });
  }

  function runWebpNativeStage(lease, operation, timeoutMs, timeoutMessage, state, lateCleanup) {
    if (state.aborted) return Promise.reject(new Error(state.abortReason || 'WebP media batch was aborted'));
    var pending = Promise.resolve().then(operation);
    var nativeTimedOut = false;
    var observed = pending.then(function (value) {
      if (nativeTimedOut) {
        if (typeof lateCleanup === 'function') {
          try { lateCleanup(value); } catch (_) {}
        }
        timedOutWebpNativeWork = Math.max(0, timedOutWebpNativeWork - 1);
        wakeWebpNativeWaiters();
      }
      return value;
    }, function (error) {
      if (nativeTimedOut) {
        timedOutWebpNativeWork = Math.max(0, timedOutWebpNativeWork - 1);
        wakeWebpNativeWaiters();
      }
      throw error;
    });
    lease.track(observed);
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = root.setTimeout(function () {
        if (settled) return;
        settled = true;
        nativeTimedOut = true;
        timedOutWebpNativeWork++;
        abortControllers(state, 'WebP native operation timed out');
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      observed.then(function (value) {
        if (settled) return;
        settled = true;
        if (typeof root.clearTimeout === 'function') root.clearTimeout(timer);
        resolve(value);
      }, function (error) {
        if (settled) return;
        settled = true;
        if (typeof root.clearTimeout === 'function') root.clearTimeout(timer);
        reject(error);
      });
    });
  }

  function canvasToPngBlob(canvas, lease, timeoutMs, state) {
    if (canvas && typeof canvas.convertToBlob === 'function') {
      return runWebpNativeStage(lease, function () { return canvas.convertToBlob({ type: 'image/png' }); },
        timeoutMs, 'WebP normalization exceeded the safety time bound', state);
    }
    if (canvas && typeof canvas.toBlob === 'function') {
      return runWebpNativeStage(lease, function () {
        return new Promise(function (resolve, reject) {
          try {
            canvas.toBlob(function (blob) {
              if (blob) resolve(blob);
              else reject(new Error('browser could not encode normalized PNG'));
            }, 'image/png');
          } catch (error) { reject(error); }
        });
      }, timeoutMs, 'WebP normalization exceeded the safety time bound', state);
    }
    return Promise.reject(new Error('browser PNG encoder unavailable'));
  }

  function validateNormalizedByteBudget(size, options, state) {
    state.totalBytes += size;
    if (state.totalBytes > options.maxTotalBytes) {
      abortControllers(state, 'total media budget exhausted by normalized PNG output');
      throw new Error('normalized PNG exceeds the total media byte budget');
    }
    if (size > options.maxBytes) throw new Error('normalized PNG exceeds the per-image byte bound');
  }

  async function normalizeWebpToPng(bytes, dimensions, options, state) {
    if (typeof root.createImageBitmap !== 'function' || typeof root.Blob !== 'function') {
      throw new Error('browser WebP decoder unavailable');
    }
    var deadline = Date.now() + options.decodeTimeoutMs;
    var lease = await acquireWebpNativeWork(state, options.decodeTimeoutMs);
    var bitmap = null;
    var canvas = null;
    var outputSize = 0;
    try {
      var remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error('WebP native processing capacity timed out');
      bitmap = await runWebpNativeStage(lease, function () {
        return root.createImageBitmap(new root.Blob([bytes], { type: 'image/webp' }));
      }, remainingMs, 'WebP decoding exceeded the safety time bound', state, function (lateBitmap) {
        if (lateBitmap && typeof lateBitmap.close === 'function') lateBitmap.close();
      });
      if (state.aborted) throw new Error(state.abortReason || 'WebP media batch was aborted');
      if (bitmap.width !== dimensions.width || bitmap.height !== dimensions.height) {
        throw new Error('decoded WebP dimensions do not match the container');
      }
      if (typeof root.OffscreenCanvas === 'function') {
        canvas = new root.OffscreenCanvas(dimensions.width, dimensions.height);
      } else if (root.document && typeof root.document.createElement === 'function') {
        canvas = root.document.createElement('canvas');
        canvas.width = dimensions.width;
        canvas.height = dimensions.height;
      }
      if (!canvas || typeof canvas.getContext !== 'function') {
        throw new Error('browser canvas unavailable for WebP normalization');
      }
      var context = canvas.getContext('2d', { alpha: true });
      if (!context || typeof context.drawImage !== 'function') {
        throw new Error('browser 2D canvas unavailable for WebP normalization');
      }
      context.drawImage(bitmap, 0, 0, dimensions.width, dimensions.height);
      remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error('WebP normalization exceeded the safety time bound');
      var blob = await canvasToPngBlob(canvas, lease, remainingMs, state);
      if (!blob || mimeFromType(blob.type) !== 'image/png') {
        throw new Error('browser did not return normalized PNG bytes');
      }
      outputSize = blob.size;
      validateNormalizedByteBudget(blob.size, options, state);
      if (typeof blob.arrayBuffer !== 'function') throw new Error('normalized PNG byte reader unavailable');
      remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new Error('WebP normalization exceeded the safety time bound');
      var arrayBuffer = await runWebpNativeStage(lease, function () { return blob.arrayBuffer(); },
        remainingMs, 'WebP normalization exceeded the safety time bound', state);
      var normalized = new Uint8Array(arrayBuffer);
      if (normalized.length !== blob.size) throw new Error('normalized PNG size did not match its Blob');
      if (state.aborted) throw new Error(state.abortReason || 'WebP media batch was aborted');
      var info = validateBytes(normalized, 'image/png', options);
      if (info.width !== dimensions.width || info.height !== dimensions.height) {
        throw new Error('normalized PNG dimensions do not match the decoded image');
      }
      return { bytes: normalized, info: info, bytesConsumed: bytes.length + normalized.length };
    } catch (error) {
      if (error && !Number.isFinite(error.bytesConsumed)) error.bytesConsumed = bytes.length + outputSize;
      throw error;
    } finally {
      if (bitmap && typeof bitmap.close === 'function') {
        try { bitmap.close(); } catch (_) {}
      }
      if (canvas) {
        try { canvas.width = 0; canvas.height = 0; } catch (_) {}
      }
      lease.release();
    }
  }

  async function validateAndNormalizeBytes(bytes, declaredType, record, options, state) {
    var declared = mimeFromType(declaredType);
    if (declared === 'image/webp' || webpSignature(bytes)) {
      if (declared && declared !== 'image/webp') {
        throw new Error('image MIME does not match its WebP signature');
      }
      var dimensions = webpDimensions(bytes, options);
      var normalized;
      try { normalized = await normalizeWebpToPng(bytes, dimensions, options, state); }
      catch (error) {
        if (error && !Number.isFinite(error.bytesConsumed)) error.bytesConsumed = bytes.length;
        throw error;
      }
      return Object.assign({}, record, {
        base64: 'data:image/png;base64,' + bytesToBase64(normalized.bytes),
        type: 'image/png',
        sourceType: 'image/webp',
        sourceSize: bytes.length,
        bytesConsumed: normalized.bytesConsumed,
        size: normalized.bytes.length,
        width: normalized.info.width,
        height: normalized.info.height
      });
    }
    var info;
    try { info = validateBytes(bytes, declaredType, options); }
    catch (error) {
      if (error && !Number.isFinite(error.bytesConsumed)) error.bytesConsumed = bytes.length;
      throw error;
    }
    return Object.assign({}, record, {
      base64: 'data:' + info.type + ';base64,' + bytesToBase64(bytes),
      type: info.type,
      bytesConsumed: bytes.length,
      size: bytes.length,
      width: info.width,
      height: info.height
    });
  }

  function validateBytes(bytes, declaredType, options) {
    var detectedType = detectType(bytes);
    if (!detectedType) throw new Error('unsupported or corrupt PNG/JPEG signature');
    var type = mimeFromType(declaredType) || detectedType;
    if (type !== detectedType) throw new Error('image MIME does not match its PNG/JPEG signature');
    if (detectedType === 'image/jpeg' && !jpegStructureValid(bytes)) {
      throw new Error('JPEG scan structure or component count is unsupported or malformed');
    }
    var dimensions = detectedType === 'image/png' ? pngDimensions(bytes) : jpegDimensions(bytes);
    if (!dimensions || dimensions.width < 1 || dimensions.height < 1) {
      throw new Error('image dimensions are missing or invalid');
    }
    if (dimensions.width > options.maxWidth || dimensions.height > options.maxHeight ||
        dimensions.width * dimensions.height > options.maxPixels) {
      throw new Error('image pixel dimensions exceed the safety bound');
    }
    return { type: detectedType, width: dimensions.width, height: dimensions.height };
  }

  function bytesToBase64(bytes) {
    if (typeof root.btoa !== 'function') throw new Error('base64 encoder unavailable');
    var binary = '';
    var chunkSize = 0x8000;
    for (var offset = 0; offset < bytes.length; offset += chunkSize) {
      var end = Math.min(offset + chunkSize, bytes.length);
      var chars = [];
      for (var i = offset; i < end; i++) chars.push(String.fromCharCode(bytes[i]));
      binary += chars.join('');
    }
    return root.btoa(binary);
  }

  function decodeBase64(value) {
    if (typeof root.atob !== 'function') throw new Error('base64 decoder unavailable');
    var binary = root.atob(value);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function dataUrlBytes(url, record, options, state) {
    var match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]*)$/i.exec(url);
    if (!match) throw new Error('unsupported image URL or data URL encoding');
    var estimated = Math.ceil(match[2].length * 3 / 4);
    if (estimated > options.maxBytes || state.totalBytes + estimated > options.maxTotalBytes) {
      throw new Error('image exceeds the bounded media byte budget');
    }
    var bytes = decodeBase64(match[2]);
    if (bytes.length > options.maxBytes || state.totalBytes + bytes.length > options.maxTotalBytes) {
      throw new Error('image exceeds the bounded media byte budget');
    }
    state.totalBytes += bytes.length;
    try { return await validateAndNormalizeBytes(bytes, match[1], record, options, state); }
    catch (error) {
      if (error && !Number.isFinite(error.bytesConsumed)) error.bytesConsumed = bytes.length;
      throw error;
    }
  }

  function validateImageBytes(bytes, declaredType, suppliedOptions) {
    return validateBytes(bytes, declaredType, normalizeOptions(suppliedOptions));
  }

  function headerValue(response, name) {
    return response && response.headers && typeof response.headers.get === 'function'
      ? response.headers.get(name)
      : null;
  }

  function cancelReader(reader) {
    try {
      if (reader && typeof reader.cancel === 'function') {
        var result = reader.cancel();
        if (result && typeof result.catch === 'function') result.catch(function () {});
      }
    } catch (_) {}
  }

  function abortControllers(state, reason) {
    state.aborted = true;
    if (!state.abortReason && reason) state.abortReason = reason;
    cancelWebpNativeWaiters(state, state.abortReason || 'media batch aborted');
    state.controllers.forEach(function (controller) {
      try { controller.abort(); } catch (_) {}
    });
  }

  async function fetchOne(record, options, state) {
    var url = record.url;
    var bytesRead = 0;
    if (!/^https?:\/\//i.test(url)) {
      if (/^data:/i.test(url)) {
        try {
          return await dataUrlBytes(url, record, options, state);
        } catch (err) {
          var dataFailure = errorFor(record, err.message);
          if (Number.isFinite(err.bytesConsumed)) dataFailure.bytesConsumed = err.bytesConsumed;
          return dataFailure;
        }
      }
      return errorFor(record, 'unsupported image URL scheme');
    }

    var controller = typeof root.AbortController === 'function' ? new root.AbortController() : null;
    if (controller) state.controllers.push(controller);
    try {
      // Page-provided URLs are untrusted. Never attach cookies or other
      // credentials while fetching archival media; same-origin opt-in is not
      // implemented by this bridge, so omission is the fail-closed policy.
      var request = { credentials: 'omit', redirect: 'follow' };
      if (controller) request.signal = controller.signal;
      var response = await root.fetch(url, request);
      if (!response || !response.ok) throw new Error('HTTP ' + (response && response.status || 0));
      var headerType = mimeFromType(headerValue(response, 'content-type'));
      if (headerType && headerType !== 'image/png' && headerType !== 'image/jpeg' && headerType !== 'image/webp') {
        if (controller) controller.abort();
        throw new Error('unsupported image MIME type: ' + headerType);
      }
      var contentLengthText = headerValue(response, 'content-length');
      var contentLength = contentLengthText == null || contentLengthText === ''
        ? NaN : Number(contentLengthText);
      if (Number.isFinite(contentLength) &&
          (contentLength > options.maxBytes ||
           state.totalBytes + contentLength > options.maxTotalBytes)) {
        if (controller) controller.abort();
        throw new Error('image exceeds the bounded media byte budget');
      }

      var body = response.body;
      if (!body || typeof body.getReader !== 'function') {
        if (controller) controller.abort();
        throw new Error('readable response streams unavailable; image skipped safely');
      }

      var reader = body.getReader();
      var chunks = [];
      var size = 0;
      try {
        while (true) {
          var part = await reader.read();
          if (!part || part.done) break;
          var value = part.value;
          if (!value || typeof value.byteLength !== 'number') {
            throw new Error('invalid readable image chunk');
          }
          var chunk = value instanceof Uint8Array
            ? value
            : new Uint8Array(value.buffer || value, value.byteOffset || 0, value.byteLength);
          var nextSize = size + chunk.byteLength;
          var nextTotal = state.totalBytes + chunk.byteLength;
          // Count bytes as soon as a reader hands them to us. A chunk may
          // overshoot a limit, but it is never copied into a completed image
          // or converted to base64 after that point.
          bytesRead = nextSize;
          state.totalBytes = nextTotal;
          if (nextSize > options.maxBytes) {
            cancelReader(reader);
            if (controller) controller.abort();
            throw new Error('image exceeded the per-image byte bound before allocation');
          }
          if (nextTotal > options.maxTotalBytes) {
            cancelReader(reader);
            abortControllers(state);
            throw new Error('image batch exceeded the total media byte budget');
          }
          chunks.push(chunk);
          size = nextSize;
        }
      } finally {
        try { reader.releaseLock(); } catch (_) {}
      }

      var bytes = new Uint8Array(size);
      var cursor = 0;
      chunks.forEach(function (chunk) {
        bytes.set(chunk, cursor);
        cursor += chunk.byteLength;
      });
      return await validateAndNormalizeBytes(bytes, headerType, record, options, state);
    } catch (err) {
      var failure = errorFor(record, err && err.message ? err.message : 'image fetch failed');
      if (bytesRead > 0) failure.bytesRead = bytesRead;
      if (Number.isFinite(err && err.bytesConsumed)) failure.bytesConsumed = err.bytesConsumed;
      else if (bytesRead > 0) failure.bytesConsumed = bytesRead;
      return failure;
    } finally {
      if (controller) {
        var position = state.controllers.indexOf(controller);
        if (position >= 0) state.controllers.splice(position, 1);
      }
    }
  }

  async function fetchImageRecordsBounded(records, suppliedOptions) {
    var source = Array.isArray(records) ? records : [];
    var options = normalizeOptions(suppliedOptions);

    var normalized = source.map(function (record, index) {
      var fallback = typeof record === 'string' ? record : '';
      return copyRecord(record, index, fallback);
    });
    var bounded = normalized.slice(0, options.maxUrls);
    var results = new Array(normalized.length);
    for (var skipped = bounded.length; skipped < normalized.length; skipped++) {
      results[skipped] = errorFor(normalized[skipped], 'image occurrence skipped: URL count bound exceeded');
    }

    var state = { totalBytes: 0, controllers: [], aborted: false, abortReason: null };
    var next = 0;
    async function worker() {
      while (true) {
        var index = next++;
        if (index >= bounded.length) return;
        if (state.aborted || state.totalBytes >= options.maxTotalBytes) {
          results[index] = errorFor(bounded[index], 'image occurrence skipped: ' +
            (state.abortReason || 'total media budget exhausted'));
          continue;
        }
        results[index] = await fetchOne(bounded[index], options, state);
      }
    }
    var workers = [];
    var workerCount = Math.min(options.maxConcurrency, bounded.length);
    for (var workerIndex = 0; workerIndex < workerCount; workerIndex++) {
      workers.push(worker());
    }
    await Promise.all(workers);
    return results;
  }

  root.CinderACEMediaFetch = {
    defaults: Object.assign({}, DEFAULTS),
    validateImageBytes: validateImageBytes,
    validateWebpContainer: webpDimensions,
    fetchImageRecordsBounded: fetchImageRecordsBounded
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
