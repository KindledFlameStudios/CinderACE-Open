// settings.js - Chrome Extension Settings Page Logic

// Initialize on DOM load
document.addEventListener('DOMContentLoaded', initSettings);

// Global references to UI elements
const elements = {
  presetsList: document.getElementById('presets-list'),
  addPresetBtn: document.getElementById('add-preset'),
  exportFormat: document.querySelectorAll('input[name="export-format"]'),
  includeTimestamps: document.getElementById('include-timestamps'),
  includeMetadata: document.getElementById('include-metadata'),
  templateEditor: document.getElementById('template-editor'),
  templatePreview: document.getElementById('template-preview'),
  themeSelector: document.getElementById('theme-selector'),
  saveBtn: document.getElementById('save-btn'),
  resetBtn: document.getElementById('reset-btn'),
  exportBtn: document.getElementById('export-btn'),
  importInput: document.getElementById('import-input'),
  storageIndicator: document.getElementById('storage-indicator')
};

// Main initialization function
async function initSettings() {
  await loadSettings();
  setupEventListeners();
  updateStorageIndicator();
}

// Load all settings from storage
async function loadSettings() {
  const data = await chrome.storage.sync.get([
    'namePresets', 
    'defaultPresetId',
    'exportFormat',
    'includeTimestamps',
    'includeMetadata',
    'customTemplate',
    'themePreference'
  ]);

  // Initialize with defaults if empty
  const settings = {
    namePresets: data.namePresets || [],
    defaultPresetId: data.defaultPresetId || null,
    exportFormat: data.exportFormat || 'markdown',
    includeTimestamps: data.includeTimestamps ?? true,
    includeMetadata: data.includeMetadata ?? true,
    customTemplate: data.customTemplate || DEFAULT_TEMPLATE,
    themePreference: data.themePreference || 'auto'
  };

  // Render UI components
  renderPresetsList(settings.namePresets, settings.defaultPresetId);
  updateExportSettingsUI(settings);
  updateThemeUI(settings.themePreference);
  updateTemplateEditor(settings.customTemplate);
  generateTemplatePreview(settings.customTemplate);
}

// Event listener setup
function setupEventListeners() {
  // Preset management
  elements.addPresetBtn.addEventListener('click', showPresetModal);
  elements.presetsList.addEventListener('click', handlePresetActions);
  
  // Export settings
  elements.exportFormat.forEach(radio => 
    radio.addEventListener('change', handleExportFormatChange));
  elements.includeTimestamps.addEventListener('change', saveExportSettings);
  elements.includeMetadata.addEventListener('change', saveExportSettings);
  
  // Template editor
  elements.templateEditor.addEventListener('input', debounce(handleTemplateChange, 300));
  
  // Theme selector
  elements.themeSelector.addEventListener('change', saveThemePreference);
  
  // Buttons
  elements.saveBtn.addEventListener('click', handleSaveAll);
  elements.resetBtn.addEventListener('click', confirmResetDefaults);
  elements.exportBtn.addEventListener('click', exportSettings);
  elements.importInput.addEventListener('change', importSettings);
}

// Name Presets Management
function renderPresetsList(presets, defaultId) {
  elements.presetsList.innerHTML = presets.map(preset => `
    <li class="preset-item ${preset.id === defaultId ? 'default-preset' : ''}" data-id="${preset.id}">
      <div class="preset-info">
        <strong>${escapeHTML(preset.name)}</strong>
        <div>User: ${escapeHTML(preset.userName)} | AI: ${escapeHTML(preset.aiName)}</div>
      </div>
      <div class="preset-actions">
        <button class="btn-set-default" title="Set as Default">★</button>
        <button class="btn-edit" title="Edit">✎</button>
        <button class="btn-delete" title="Delete">🗑</button>
      </div>
    </li>
  `).join('');
}

function handlePresetActions(event) {
  const presetItem = event.target.closest('.preset-item');
  if (!presetItem) return;
  
  const presetId = presetItem.dataset.id;
  if (event.target.classList.contains('btn-delete')) {
    deletePreset(presetId);
  } else if (event.target.classList.contains('btn-edit')) {
    editPreset(presetId);
  } else if (event.target.classList.contains('btn-set-default')) {
    setDefaultPreset(presetId);
  }
}

async function addPreset(name, userName, aiName) {
  if (!name || !userName || !aiName) {
    showAlert('All fields are required', 'error');
    return;
  }

  const { namePresets = [] } = await chrome.storage.sync.get('namePresets');
  
  if (namePresets.some(p => p.name === name)) {
    showAlert('Preset name must be unique', 'error');
    return;
  }

  if (namePresets.length >= 10) {
    showAlert('Maximum of 10 presets allowed', 'error');
    return;
  }

  const newPreset = {
    id: Date.now().toString(),
    name,
    userName,
    aiName,
    createdAt: new Date().toISOString()
  };

  await chrome.storage.sync.set({
    namePresets: [...namePresets, newPreset]
  });

  renderPresetsList([...namePresets, newPreset]);
  showAlert('Preset added successfully', 'success');
  updateStorageIndicator();
}

async function updatePreset(id, newData) {
  const { namePresets = [] } = await chrome.storage.sync.get('namePresets');
  const updated = namePresets.map(p => 
    p.id === id ? { ...p, ...newData } : p
  );
  
  await chrome.storage.sync.set({ namePresets: updated });
  renderPresetsList(updated);
  showAlert('Preset updated', 'success');
  updateStorageIndicator();
}

async function deletePreset(id) {
  const { namePresets = [], defaultPresetId } = await chrome.storage.sync.get(['namePresets', 'defaultPresetId']);
  const updated = namePresets.filter(p => p.id !== id);
  
  await chrome.storage.sync.set({ 
    namePresets: updated,
    defaultPresetId: defaultPresetId === id ? null : defaultPresetId
  });
  
  renderPresetsList(updated);
  showAlert('Preset deleted', 'success');
  updateStorageIndicator();
}

async function setDefaultPreset(id) {
  await chrome.storage.sync.set({ defaultPresetId: id });
  renderPresetsList(
    (await chrome.storage.sync.get('namePresets')).namePresets,
    id
  );
  showAlert('Default preset updated', 'success');
}

// Export Settings Management
function handleExportFormatChange() {
  const selectedFormat = Array.from(elements.exportFormat)
    .find(radio => radio.checked)?.value;
  saveExportSettings(selectedFormat);
}

async function saveExportSettings(format) {
  const settings = {
    exportFormat: format || document.querySelector('input[name="export-format"]:checked').value,
    includeTimestamps: elements.includeTimestamps.checked,
    includeMetadata: elements.includeMetadata.checked
  };

  await chrome.storage.sync.set(settings);
  showAlert('Export settings saved', 'success');
  updateStorageIndicator();
}

// Template Management
const DEFAULT_TEMPLATE = `---
conversation:
  timestamp: {{timestamp}}
  participants:
    - {{userName}}
    - {{aiName}}
---

{{#each messages}}
**{{author}}** ({{timestamp}}):
{{content}}
{{/each}}`;

function handleTemplateChange() {
  const template = elements.templateEditor.value;
  if (template.length > 5000) {
    showAlert('Template exceeds 5000 character limit', 'error');
    return;
  }
  generateTemplatePreview(template);
  chrome.storage.sync.set({ customTemplate: template });
  updateStorageIndicator();
}

function generateTemplatePreview(template) {
  // Sample data for preview
  const sampleData = {
    timestamp: new Date().toISOString(),
    userName: "User",
    aiName: "Assistant",
    messages: [
      {
        author: "User",
        timestamp: new Date().toISOString(),
        content: "Hello, how are you?"
      },
      {
        author: "Assistant",
        timestamp: new Date().toISOString(),
        content: "I'm doing well, thanks for asking!"
      }
    ]
  };

  // Simple template rendering
  let preview = template
    .replace(/{{timestamp}}/g, sampleData.timestamp)
    .replace(/{{userName}}/g, sampleData.userName)
    .replace(/{{aiName}}/g, sampleData.aiName)
    .replace(/{{#each messages}}([\s\S]*?){{\/each}}/g, (match, content) => {
      return sampleData.messages.map(msg => 
        content
          .replace(/{{author}}/g, msg.author)
          .replace(/{{timestamp}}/g, msg.timestamp)
          .replace(/{{content}}/g, msg.content)
      ).join('\n');
    });

  elements.templatePreview.textContent = preview;
}

// Theme Management
async function saveThemePreference() {
  const theme = elements.themeSelector.value;
  await chrome.storage.sync.set({ themePreference: theme });
  document.documentElement.setAttribute('data-theme', theme);
  showAlert('Theme preference saved', 'success');
}

// Settings Backup/Restore
async function exportSettings() {
  const settings = await chrome.storage.sync.get(null);
  const blob = new Blob([JSON.stringify(settings, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  
  const a = document.createElement('a');
  a.href = url;
  a.download = `extension-settings-${new Date().toISOString().slice(0,10)}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function importSettings(event) {
  const file = event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const settings = JSON.parse(e.target.result);
      await chrome.storage.sync.set(settings);
      await loadSettings();
      showAlert('Settings imported successfully', 'success');
      event.target.value = ''; // Reset input
    } catch (error) {
      showAlert('Invalid settings file', 'error');
    }
  };
  reader.readAsText(file);
}

// Reset Functionality
async function confirmResetDefaults() {
  if (confirm('Are you sure you want to reset all settings to default values?')) {
    await chrome.storage.sync.clear();
    await loadSettings();
    showAlert('All settings reset to defaults', 'success');
  }
}

// Storage Management
async function updateStorageIndicator() {
  const { QUOTA_BYTES_PER_ITEM } = chrome.storage.sync;
  const used = await chrome.storage.sync.getBytesInUse();
  const percent = Math.round((used / QUOTA_BYTES_PER_ITEM) * 100);
  elements.storageIndicator.textContent = `Storage: ${percent}% used`;
  elements.storageIndicator.style.color = percent > 90 ? '#ff4444' : '#44ff44';
}

// UI Helpers
function showAlert(message, type = 'info') {
  const alert = document.createElement('div');
  alert.className = `alert alert-${type}`;
  alert.textContent = message;
  document.body.appendChild(alert);
  
  setTimeout(() => {
    alert.classList.add('fade-out');
    setTimeout(() => alert.remove(), 300);
  }, 3000);
}

function escapeHTML(str) {
  return str.replace(/[&<>"']/g, 
    tag => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[tag]));
}

function debounce(func, wait) {
  let timeout;
  return (...args) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(this, args), wait);
  };
}

// Initialize theme on load
function updateThemeUI(theme) {
  elements.themeSelector.value = theme;
  document.documentElement.setAttribute('data-theme', theme);
}

function updateExportSettingsUI(settings) {
  document.querySelector(`input[value="${settings.exportFormat}"]`).checked = true;
  elements.includeTimestamps.checked = settings.includeTimestamps;
  elements.includeMetadata.checked = settings.includeMetadata;
}

function updateTemplateEditor(template) {
  elements.templateEditor.value = template;
}

// Modal handling for preset editing
function showPresetModal(editData = null) {
  // Modal implementation would go here
  // This would involve creating/dialog elements and form handling
}

// Handle final save
async function handleSaveAll() {
  await saveExportSettings();
  await saveThemePreference();
  showAlert('All settings saved successfully', 'success');
}
