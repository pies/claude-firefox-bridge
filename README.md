# Browser Bridge for Claude Code

Lets [Claude Code](https://claude.com/claude-code) use your Firefox. Claude can open pages, read them, click, type, fill forms and take screenshots, in your real browser, with your sign-ins.

This is an independent project. It is not made by Anthropic or Mozilla.

## How it works

```
Claude Code ──MCP (stdio)──▶ bridge.js mcp ──local socket──▶ bridge.js native-host ──native messaging──▶ Firefox extension ──▶ your tabs
```

- The **Firefox extension** does the work in your tabs.
- The **bridge** (`host/bridge.js`) is a small Node.js program with no dependencies. Firefox starts it when the extension starts. Claude Code starts a second copy as an MCP server. The two copies talk over a socket in `~/.claude-firefox-bridge/` that only your user account can open.

## Safety

The extension can act as you on any site where you are signed in. These limits keep that under your control:

- **Claude only uses its own tabs.** It can use tabs it opened, which go in an orange "Claude" tab group, and tabs you share from the toolbar button. A badge on the toolbar button shows when the current tab is shared. You can allow all tabs in the popup, but this is not recommended.
- **No network port.** The bridge opens no HTTP or WebSocket port, so web pages cannot reach it. The socket is in a folder that only your user can open.
- **No code execution.** There is no "run JavaScript" tool. Claude can only use the fixed actions listed below.
- **No messages from other extensions.** The extension does not accept messages from other add-ons or from web pages.
- **Only http and https.** Claude cannot open `about:`, `file:`, `javascript:` or `data:` URLs. You can share a `file:` tab that you opened yourself.
- **Hidden values.** Page reading shows form values, but not passwords, card details or one-time codes.
- **Password values are never read.** `read_page` shows only that a password field has a value.
- **Only files you allow.** `set_file` can only upload files from the folders you list (see [Uploading files](#uploading-files)).
- **You can switch it off.** Untick "Let Claude Code connect" in the popup to stop the bridge at once.

Claude Code also tells Claude to treat page content as untrusted, and to ask you before it buys something, sends messages, deletes data or enters credentials. A web page can still try to trick an AI agent (prompt injection), so watch what Claude does on sites that matter.

## Install

You need Firefox 140 or later, Node.js 20 or later, and Claude Code. Linux and macOS are tested. Windows should work, but is not tested yet.

1. Install the extension from [addons.mozilla.org](https://addons.mozilla.org/firefox/addon/browser-bridge-for-claude-code/).
   If the listing is not there, load the extension yourself: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and choose `extension/manifest.json` from the folder you clone in step 2. Firefox removes a temporary add-on when it closes.
2. Install the bridge:

   ```sh
   git clone https://github.com/pies/claude-firefox-bridge.git
   cd claude-firefox-bridge
   node host/install.js
   ```

   This registers the bridge with Firefox, and adds an MCP server called `firefox` to Claude Code for your user. If the `claude` command is not on your PATH, the script prints the command to run instead.
3. Restart Firefox and Claude Code. The toolbar button should show **Connected to Claude Code**.

On Linux, Firefox from Snap or Flatpak asks once for permission to start the bridge. Choose **Allow**.

If you move the folder or change your Node.js install, run `node host/install.js` again.

To remove the bridge, run `node host/install.js --uninstall`.

## Tools

| Tool | What it does |
|---|---|
| `tabs_list` | Lists the tabs Claude can use |
| `tab_open` | Opens a tab in the "Claude" group and waits for it to load |
| `tab_close` | Closes a tab |
| `navigate` | Opens a URL in a tab, or goes back, forward or reloads |
| `read_page` | Returns headings, text and interactive elements with refs such as `[e12]`, or only the visible text |
| `click` | Clicks an element by ref, CSS selector or coordinates |
| `type` | Types into an input, textarea or editable element, and can submit the form |
| `press_key` | Presses a key such as Enter, Escape, Tab or ArrowDown |
| `select_option` | Picks an option in a `<select>` |
| `scroll` | Scrolls the page or an element, or scrolls an element into view |
| `wait_for` | Waits until text or an element appears or disappears |
| `set_file` | Attaches a local file to a file upload field, only from folders you allow |
| `screenshot` | Takes a screenshot of the visible part of a tab |

### Uploading files

`set_file` can only use files in folders that you list in `~/.claude-firefox-bridge/allowed-paths`, one file or folder per line (`~` means your home folder, lines that start with `#` are comments). With no list, Claude cannot attach any file. For example:

```
~/Downloads/for-upload
```

The bridge follows symlinks before it checks the path, so a link inside an allowed folder cannot point to a file outside it. Files can be up to 700 KB.

Ask Claude something like: *"Open the Firefox tab with my Jira board and list the tickets in To Do"*. Share the tab from the toolbar button first.

## Limits

- Clicks and key presses are simulated events. Most sites accept them. A few sites ignore events that were not made by a real person.
- Content inside iframes cannot be read or used.
- Only one Firefox profile can be connected at a time.
- Firefox does not let extensions use `about:` pages, `addons.mozilla.org` and some other protected pages.

## Development

```sh
npm test                 # tests the bridge with a simulated extension
npm run lint             # Mozilla's add-on linter
npm run start:firefox    # runs Firefox with the extension loaded temporarily
npm run build            # builds the .zip for addons.mozilla.org
```

Run `node host/install.js` once first, so Firefox can find the bridge.

If you publish your own copy of the extension, give it a new ID in `extension/manifest.json` (`browser_specific_settings.gecko.id`) and in `EXTENSION_ID` in `host/install.js`. Firefox starts the bridge only for the ID that `install.js` registers.

## Privacy

See [PRIVACY.md](PRIVACY.md).

## License

MIT
