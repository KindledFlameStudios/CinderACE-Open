# CinderACE — Chrome Web Store listing

Short description: Free AI chat exports from 13 platform adapters. Dated coverage; 7 formats including PDF, plus ZIP. No CinderACE account.

## Full Store Description

Your conversations, in files you can keep. All seven formats, themes, ZIP
and supported cloud destinations are free. No CinderACE account, subscription
or export quota. Open a chat, choose a format, and click Export Conversation.
For one copy you can edit, try Markdown. For all seven, choose All Formats (ZIP).

CinderACE is open source under the MIT license. We focus on maintenance
as time allows, with no new features planned.

CinderACE helps save AI conversations from browser pages. It captures content
the source page makes available; the available conversation history and
features differ by platform and page state. The bundled capability catalog
records dated observations and their scope. It is not a promise that every
platform, model, or feature is fully certified.

Examples from the represented adapters:

• ChatGPT — one full/max-length thread export was inspected; this does not
  guarantee every host, account, model, branch, or conversation.
• Kindroid — one-to-one V2 Brave conversation and call-transcript workflows
  were tested. Media remains source-dependent; one unverified voice-note source
  was skipped with a receipt in a tested bulk recovery.
• Pi — text export was observed working in a tested scenario.
• Claude and Grok — represented adapters; consult the dated catalog for
  evidence scope rather than assuming every feature or mode works everywhere.

The catalog covers 13 platform adapters. Capability and access
status vary. The catalog records deferred or browser-limited scenarios without
treating them as global platform bans. See
https://kindledflamestudios.com/cinderace and the bundled catalog for detail.

### Export formats

CinderACE offers Markdown, plain text, HTML, cleaned JSON, JSONL, JSONL without
thinking, and directly generated PDF. Bulk ZIP packages the generated formats,
including PDF. PDF has bundled font coverage for common text, tested emoji,
math, and box-drawing symbols; characters without a supported glyph stop with
an actionable error. This is not universal Unicode coverage.

The JSON option removes URLs and search artifacts, expands voice-call
transcripts into speaker turns, and omits attachment payloads and research logs.
It is a cleaned conversation export, not a complete archive or a sole
authoritative source for future memory ingestion.

### Additional features

• Thinking or reasoning content is included when the source page exposes it.
• HTML and PDF offer Light, Dark, Platform, and CinderACE Ember themes.
• Custom speaker names and saved per-platform presets are available.
• Companion media can be exported where the source page provides it; an
  unavailable or unsupported item may be skipped and reported.
• Optional Google Drive, Dropbox, and Notion destinations require the user to
  choose a destination and authorize its connection. PDF remains a local
  download.
• A side panel provides access alongside supported pages.

ZIP works with Download, Drive and Dropbox, not Notion. Local files are
generated in the browser. Media retrieval can contact source sites. Optional
cloud sign-in uses a Kindled Flame Studios OAuth relay. Cloud exports go to
the provider you choose. CinderACE exports an open chat, not an account
history, and cannot recover inaccessible chats.

---

## Chrome Web Store Metadata

**Tags/Keywords:**
ai chat backup, conversation archive, thinking capture, reasoning traces, chat backup tool, training data format, companion chat preserve, local browser export, cloud export, multi-platform conversation tool

**Single-purpose justification:** Export the current conversation to a local file or a user-selected destination.

**Permission Justifications (for Google review):**

*API Permissions:*
| Permission | Justification |
|------------|---------------|
| `storage` | Saves user preferences (selected platform, format, export theme, custom speaker names) and cloud service OAuth tokens locally. Cloud use requires a user-selected destination. |
| `downloads` | Triggers file downloads when user exports conversations to local disk (Markdown, HTML, PDF, JSON, JSONL, ZIP files). Core functionality. |
| `activeTab` | Reads the current AI platform page to extract conversation content when user clicks Export. Only activates on user action, never in the background. |
| `scripting` | Used only during a user-started export on supported pages: a narrowly scoped Perplexity guard prevents the site's scroll resets from disrupting capture, Perplexity's bundled reader is restored only in the verified page when its readiness check finds it missing, and Kindroid V2 reads existing voice-note source data only from the verified current chat and message rows. These paths recheck the active tab/document and expected page or row identity; they do not run as background page scans. |
| `identity` | Starts user-selected Drive, Dropbox or Notion authorization. |
| `sidePanel` | Enables CinderACE to dock as a side panel alongside AI platforms, allowing users to export without closing or switching tabs. Optional mode toggled by the user. |

*Host Permissions — AI Platforms (content script injection for conversation extraction):*
| Domain(s) | Platform |
|-----------|----------|
| `claude.ai` | Claude |
| `chat.openai.com`, `chatgpt.com` | ChatGPT |
| `gemini.google.com` | Gemini |
| `grok.x.ai`, `grok.com`, `grok.x.com` | Grok |
| `assets.grok.com` | Grok media assets (profile images, attachments) |
| `lh3.googleusercontent.com`, `lh3.google.com` | Google-hosted profile/avatar images (used by Gemini) |
| `chat.deepseek.com` | DeepSeek |
| `www.perplexity.ai` | Perplexity |
| `chat.qwen.ai`, `cdn.qwenlm.ai` | Qwen — chat + CDN assets |
| `copilot.microsoft.com`, `m365.cloud.microsoft` | Copilot |
| `kindroid.ai`, `storage.kindroid.ai` | Kindroid — chat + media storage (voice, selfies) |
| `beta.nomi.ai`, `nomi.ai` | Nomi |
| `character.ai`, `characterai.io` | Character.ai |
| `chat.mistral.ai` | Mistral |
| `mistralaichatupprodswe.blob.core.windows.net` | Mistral Azure CDN — hosts uploaded images |
| `pi.ai` | Pi |

*Host Permissions — Cloud Export Destinations (user-initiated OAuth + file upload):*
| Domain(s) | Purpose |
|-----------|---------|
| `api.notion.com` | Notion API — export conversations to user's Notion workspace |
| `www.googleapis.com`, `oauth2.googleapis.com` | Google Drive API + OAuth — export files to user's Drive |
| `api.dropboxapi.com`, `content.dropboxapi.com`, `www.dropbox.com` | Dropbox API + OAuth — export files to user's Dropbox |

**OAuth host:** `payments.kindledflamestudios.com` handles provider authorization code exchange and token refresh only. There are no license checks or purchases in this extension.

**Privacy policy URL:** https://kindledflamestudios.com/privacy
