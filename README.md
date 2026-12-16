# CinderACE — Universal AI Chat Exporter

Save a conversation you can open in your browser. All seven formats, themes,
the All Formats ZIP and optional cloud connectors are free. No CinderACE
account, subscription, activation or export quota. This is the original
[Chrome extension](https://chromewebstore.google.com/detail/cinderace-universal-ai-ch/pjdgfjdngpecpmljhiocoekckhacfnbi), not Sessions.

The free version starts at **1.0.7**. If the Store still shows 1.0.6 or you
see an upgrade prompt, don’t pay. Wait for the update or [run this version
from source](#run-from-source).

**Maintenance only.** We’ll fix bugs and compatibility issues as time allows.
No new features are planned. All exports are free for everyone.

## Save a conversation

1. Open the chat in the browser and let the messages load. For a long chat,
   open the side panel so you can keep it visible while exporting.
2. Choose a format and **Download**. Use **Markdown** for a readable,
   editable copy, **HTML** or **PDF** for layout, or **All Formats (ZIP)**
   to get Markdown, plain text, HTML, cleaned JSON, JSONL, JSONL without
   thinking, and PDF in one file.
3. Click **Export Conversation**. Check any warnings, then open the file and
   compare the first and last turns before you rely on it.

This exports the open conversation, not an account history. It cannot unlock
a chat, retrieve deleted messages or bypass a site's access rules. Older turns,
alternate branches, reasoning and media may be unavailable. Cleaned JSON drops
URLs, search artifacts, attachment payloads and research logs. Use another
format alongside it if those matter. If a font cannot represent a character,
try HTML instead of PDF or ZIP. See [dated adapter notes](platform-catalog.json)
for tested scenarios and limitations across the 13 adapters.

## Privacy and cloud connections

Local files are generated in your browser. Retrieving media may contact the
source site. Preferences and presets use Chrome sync storage; provider
connections are saved in extension-local storage. Existing installs may have
old account data in local storage, which this version neither reads nor sends.

Optional Google Drive, Dropbox and Notion destinations need authorization with
the chosen provider. A Kindled Flame Studios OAuth relay handles authorization
code exchange and, for Drive and Dropbox, token refresh. Its legacy hostname
starts with `payments`; the extension makes no billing or license requests.
Selected cloud exports go to the chosen provider, not through that relay.
Direct PDF is local only. ZIP works with Download, Drive and Dropbox, not Notion.

## Run from source

Use Chrome's **Extensions → Developer mode → Load unpacked** and select the
folder containing `manifest.json`. Reload an already open chat before testing.
No build or account is needed for local exports. An unpacked install is separate
from the Store version; avoid enabling both on the same page.

Cloud OAuth redirects are tied to the extension ID. Forks must register their
own provider applications and redirects (`chrome.identity.getRedirectURL`
with `gdrive`, `dropbox`, or `notion`), configure the public IDs in the
three `*-auth.js` files, and supply a compatible server-side OAuth relay.
Change the relay origin in those files, `background.js` and `manifest.json`.
Do not put client secrets in an extension. The shared hosted service and billing
infrastructure are not part of this extension repository.

## Development

With Node.js 24, run `npm test` (no npm install needed). See
[testing and packaging](TEST_INSTRUCTIONS.md). The extension uses bundled
libraries and fonts; [third-party notices](THIRD-PARTY.txt) apply.

## License and maintenance

[MIT](LICENSE) for the studio's code. Third-party marks belong to their owners.
Provided as-is, without a guaranteed support schedule. Forks are welcome.
Please use synthetic conversations in bug reports and remove account identifiers
and credentials.
