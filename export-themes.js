// Shared HTML/PDF export themes. Classic-script and Node compatible.
// This file deliberately has no dependency on the platform capability catalog:
// export appearance remains deterministic even when catalog evidence is stale.
'use strict';

(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.CinderACEExportThemes = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  function deepFreeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    Object.getOwnPropertyNames(value).forEach(function (key) {
      deepFreeze(value[key]);
    });
    return Object.freeze(value);
  }

  function own(map, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);
  }

  function hexRgb(hex) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16)
    ];
  }

  function channel(value) {
    var n = value / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  }

  function contrast(first, second) {
    var a = hexRgb(first).map(channel);
    var b = hexRgb(second).map(channel);
    var l1 = 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    var l2 = 0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2];
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  // Accent remains the decorative border/rule token. Semantic text roles use
  // a deterministic candidate selected against the surface they occupy.
  function textColorForSurface(theme, surfaceHex, preferred) {
    var candidate = preferred || theme.accent;
    if (contrast(candidate, surfaceHex) >= 4.5) return candidate;
    return theme.ink;
  }

  function textAccentForSurface(theme, surfaceHex) {
    if (contrast(theme.accent, surfaceHex) >= 4.5) return theme.accent;
    if (contrast(theme.userName, surfaceHex) >= 4.5) return theme.userName;
    return theme.ink;
  }

  function tokens(id, name, values) {
    return {
      id: id,
      name: name,
      page: values.page,
      surface: values.surface,
      header: values.header,
      ink: values.ink,
      muted: values.muted,
      footer: values.footer || values.muted,
      accent: values.accent,
      textAccent: values.textAccent || textAccentForSurface({
        accent: values.accent, userName: values.userName || values.accent, ink: values.ink
      }, values.assistantSurface),
      userName: values.userName || values.accent,
      userSurface: values.userSurface,
      assistantSurface: values.assistantSurface,
      assistantName: values.assistantName,
      codePanel: values.codePanel,
      codeText: values.codeText,
      codeBorder: values.codeBorder,
      thinkingSurface: values.thinkingSurface,
      thinkingText: values.thinkingText,
      researchSurface: values.researchSurface,
      researchText: values.researchText,
      attachmentSurface: values.attachmentSurface,
      attachmentText: values.attachmentText
    };
  }

  // These are the exact platform tuples formerly held by popup.js.
  var platformTuples = {
    claude:      { accent: '#d97706', bg: '#0d0906',   container: '#15100a', userBg: '#1a1208' },
    chatgpt:     { accent: '#10a37f', bg: '#0d1210',   container: '#101a16', userBg: '#0c1a14' },
    gemini:      { accent: '#4285f4', bg: '#0a0e17',   container: '#101826', userBg: '#0e1528' },
    grok:        { accent: '#1d9bf0', bg: '#0a0f15',   container: '#0f1720', userBg: '#0c1520' },
    deepseek:    { accent: '#4f6ef7', bg: '#0a0c17',   container: '#10132a', userBg: '#0e1228' },
    perplexity:  { accent: '#20b2aa', bg: '#0a1210',   container: '#0f1a18', userBg: '#0c1815' },
    qwen:        { accent: '#6c5ce7', bg: '#0d0a17',   container: '#14102a', userBg: '#120e28' },
    copilot:     { accent: '#0078d4', bg: '#0a0e15',   container: '#0f1520', userBg: '#0c1320' },
    replika:     { accent: '#ff6b6b', bg: '#150a0a',   container: '#1f1010', userBg: '#1a0c0c' },
    kindroid:    { accent: '#a855f7', bg: '#0f0a17',   container: '#16102a', userBg: '#140e28' },
    nomi:        { accent: '#ec4899', bg: '#150a10',   container: '#1f1018', userBg: '#1a0c14' },
    characterai: { accent: '#f59e0b', bg: '#100d06',   container: '#18140a', userBg: '#16120a' },
    mistral:     { accent: '#ff7000', bg: '#100800',   container: '#1a0f05', userBg: '#1c1008' },
    pi:          { accent: '#6b8e6b', bg: '#0a0f0a',   container: '#101810', userBg: '#0e160e' }
  };

  var light = tokens('default', 'Light', {
    page: '#F3EEE6', surface: '#FFFDF8', header: '#FFFDF8', ink: '#25221E',
    muted: '#625B52', accent: '#B45309', userName: '#B45309', userSurface: '#FFF1DE',
    assistantSurface: '#F3ECE2', assistantName: '#4B5563', codePanel: '#17191D',
    codeText: '#F4F1EA', codeBorder: '#25221E', thinkingSurface: '#FFF0C2',
    thinkingText: '#4A3713', researchSurface: '#E7F0FA', researchText: '#203A56',
    attachmentSurface: '#EEE7DD', attachmentText: '#3E3831'
  });
  var dark = tokens('dark', 'Dark', {
    page: '#0D1117', surface: '#161B22', header: '#161B22', ink: '#E6EDF3',
    muted: '#AAB4C0', accent: '#58A6FF', userName: '#58A6FF', userSurface: '#1C2A3F',
    assistantSurface: '#1B2028', assistantName: '#C3CCD6', codePanel: '#090C10',
    codeText: '#F0F6FC', codeBorder: '#3B4654', thinkingSurface: '#2D240F',
    thinkingText: '#F4D58D', researchSurface: '#142538', researchText: '#B9D8F7',
    attachmentSurface: '#222832', attachmentText: '#D7DEE7'
  });
  var cinderace = tokens('cinderace', 'CinderACE Ember', {
    page: '#090807', surface: '#14100D', header: '#14100D', ink: '#F0E6D8',
    muted: '#B8A58D', accent: '#E8720C', userName: '#E8720C', userSurface: '#211409',
    assistantSurface: '#17110D', assistantName: '#F4A644', codePanel: '#080706',
    codeText: '#FFE7C4', codeBorder: '#70401A', thinkingSurface: '#2B200B',
    thinkingText: '#EBCB75', researchSurface: '#101D2A', researchText: '#BFD8EE',
    attachmentSurface: '#201712', attachmentText: '#E1CDB7'
  });

  var platformThemes = Object.create(null);
  Object.keys(platformTuples).forEach(function (platform) {
    var tuple = platformTuples[platform];
    var forcedNames = {
      deepseek: '#5776F7',
      qwen: '#7B6DEC',
      copilot: '#1686DC'
    };
    var userName = forcedNames[platform] ||
      (contrast(tuple.accent, tuple.userBg) >= 4.5 ? tuple.accent : '#E6EDF3');
    platformThemes[platform] = tokens('platform', 'Platform', {
      page: tuple.bg, surface: tuple.container, header: tuple.container,
      ink: '#E6EDF3', muted: '#AEB8C4', accent: tuple.accent, userName: userName,
      userSurface: tuple.userBg, assistantSurface: tuple.container,
      assistantName: '#D4DCE5', codePanel: '#070A0E', codeText: '#F2F6FA',
      codeBorder: tuple.accent, thinkingSurface: '#2A220E', thinkingText: '#F1D184',
      researchSurface: '#102236', researchText: '#C3DCF5',
      attachmentSurface: '#202630', attachmentText: '#DDE4EC'
    });
  });

  var themeRegistry = {
    default: light,
    dark: dark,
    platform: platformThemes,
    cinderace: cinderace
  };
  var knownThemes = ['default', 'dark', 'platform', 'cinderace'];
  var knownPlatforms = Object.keys(platformTuples);

  deepFreeze(platformTuples);
  deepFreeze(themeRegistry);
  deepFreeze(knownThemes);
  deepFreeze(knownPlatforms);

  function resolveExportTheme(themeName, platform) {
    var themeKey = typeof themeName === 'string' && own(themeRegistry, themeName)
      ? themeName : 'default';
    if (themeKey === 'platform') {
      var platformKey = typeof platform === 'string' && own(platformTuples, platform)
        ? platform : null;
      return platformKey ? platformThemes[platformKey] : cinderace;
    }
    return themeRegistry[themeKey];
  }

  var api = {
    registry: themeRegistry,
    REGISTRY: themeRegistry,
    platformTuples: platformTuples,
    PLATFORM_TUPLES: platformTuples,
    knownThemes: knownThemes,
    THEME_NAMES: knownThemes,
    knownPlatforms: knownPlatforms,
    PLATFORM_IDS: knownPlatforms,
    resolveExportTheme: resolveExportTheme,
    resolve: resolveExportTheme,
    getExportTheme: resolveExportTheme,
    contrast: contrast,
    getTextColor: textColorForSurface,
    getTextAccent: textAccentForSurface
  };
  return deepFreeze(api);
});
