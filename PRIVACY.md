# Privacy

Effective date: 15 December 2026

VoiceAssistants is an open-source desktop app — a fork of jarvis, itself a modified version of
Roamies by Ken Kai. This page says, in plain words, what data VoiceAssistants handles and where it goes.

## The short version

- The developer runs no servers and collects nothing from you.
- There is no analytics or telemetry.
- Data leaves your computer only to services you choose to use, listed below.

## What leaves your computer, and where it goes

**The Hermes agent** — the app's backend — receives your messages and the conversation so far.
Hermes runs on your machine through the `hermes` CLI you installed, and it reaches whatever model
provider it is configured with; that provider's own privacy policy applies to what it is sent. The
console reads your local Hermes profiles and sessions through that same CLI — that data never
leaves your computer by itself. The LAN server is local-network only: it is never exposed to the
internet, and the pairing token stays on your devices.

**Fish Audio**, **Google** (Gemini) or **VoiceStudio**, whichever you pick as the voice: Fish
Audio and Google receive the text of each reply to speak it, only if spoken replies are on, using
your own key for that service. VoiceStudio speaks on your computer and needs no key, so nothing
leaves for it. Cloning a reply voice uploads your audio sample to Fish Audio.

**Hugging Face** is used once, on Windows and Linux, to download the speech model.

**Wikipedia** is used to fetch photos for photo cards, and websites' `favicon.ico` is fetched for source cards.

**Websites** that you or the agent open or fetch (for example with its `web_fetch` tool) receive the usual
request a browser would send.

**Search engines**: when the agent searches the web, the search words go to the engines doing the
lookup — DuckDuckGo and, if it doesn't answer, to Brave, Bing or Google.

**Connected apps and services (MCP servers)**: only the ones you ask the agent to connect, and only after you say yes.
When the agent uses one, it receives what that call needs (for example the text of an issue to create, or the
words to search for), plus any key you gave it. A remote server is run by that service; one that runs on your
computer can reach the internet like any program. The app itself never sends your conversation, memory or files
to them on its own.

Each provider's own privacy policy applies to what is sent to it.

## Speech, microphone and screen

- **macOS:** speech is turned into text on your Mac by Apple's on-device recognizer. On Macs where on-device
  recognition isn't available, Apple's recognizer may use Apple's servers, under Apple's terms.
- **Windows and Linux:** speech is turned into text on your computer (Parakeet).
- The microphone is used only while you hold the talk keys (or, on Linux with Wayland, from your talk shortcut
  until you press it again or pause).
- **Wake word (macOS, off by default):** when you turn it on, the microphone stays open so the assistant can hear
  its wake phrase, and macOS shows its microphone dot the whole time. That audio is turned into text only on your Mac
  (it never starts on a Mac that would need Apple's servers). Nothing is kept or sent anywhere until you say the phrase;
  the log notes only when it heard speech and how close that came to the phrase, never what was said.
- **Memory sync (off by default):** if you choose a sync folder, the app writes your reminders, commitments and
  remembered facts to an encrypted JSON file in it, so your other computer can read them. Everything in that
  folder is encrypted (AES-256-GCM) with a key made from a passphrase you type on each computer; the key is kept in
  your Keychain (macOS), with DPAPI (Windows) or in your keyring (Linux), and the passphrase itself isn't stored. Your
  sync service sees only encrypted files and random file names. Conversations, sign-ins and keys are never written
  there. Stop syncing in the panel to remove the key from this computer; the folder copy stays until you delete it.
- The screen is captured only when the assistant answers something about your screen, or when you mark an area. On Linux
  with Wayland it's taken through your desktop's screenshot portal; the copy the portal saves is deleted right away.

## What's stored on your computer

Everything lives in one **VoiceAssistants** folder in your home folder (`~/VoiceAssistants`, on Windows
`%USERPROFILE%\VoiceAssistants`) and stays on your computer:

| File or folder           | What's in it                                                                        |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `Data/settings.json`     | your settings                                                                       |
| `Data/memory.json`       | facts the assistant learned and your commitments                                    |
| `Data/sessions/`         | conversations (the newest 60 are kept)                                              |
| `Data/logs/`             | activity logs: tool names, timings, errors and short snippets of tool results (such as a line of window or page text); text you type into apps or files is reduced to its length; kept 7 days. The app's own logs (`sidekick.log`, `sidekick-voice.log`, `sidekick-guide.log`) are here too |
| `Data/usage.jsonl`       | token counts and timings only, never content                                       |
| `Data/jobs.json`         | your scheduled jobs (never synced to another computer)                             |
| `Data/mcp.json`          | your connections; their keys and tokens are kept with your other keys, not here   |
| `Data/models/`           | the speech model, on Linux (on Windows it's in `%LOCALAPPDATA%\VoiceAssistants\models`) |
| `Skills/`                | the skills folder, one folder each with its `SKILL.md`                             |
| `Agents/`                | what background agents made                                                         |

Enabling the phone connection writes the LAN pairing token (`lan-token.json`) into the app's data
folder; it is only ever sent from your own phone to your own desktop as a Bearer credential.

Older versions kept the data in `~/.gg/sidekick` and `~/.gg/sidekick.json`, and in home folders named
`~/Roamies` and `~/Jarvis` before that. The first launch after updating copies or renames it across into
`~/VoiceAssistants/Data` and leaves the old copy where it was, with a `MOVED.txt` note. You can
delete the old copy once you're happy everything came across.

**Save Diagnostics** (the panel's General page under Help, or the tray icon's menu) writes one diagnostics log file to
your Downloads folder, only when you ask. It holds the logs above, your system and screen details, your microphones and
permission states, and your settings. Keys, tokens, email addresses, names, your home folder and user name are removed
first. Nothing is uploaded: it stays on your computer unless you choose to send it (for example by attaching it to a
GitHub issue).

Your Fish Audio key, your Gemini voice key and the keys for your connections are kept in the macOS Keychain, encrypted with DPAPI on Windows, or in your desktop's keyring
(through the Secret Service) on Linux.

You can see what the assistant remembers on the panel's **Memory** page, and remove it with **Forget** or
**Forget Everything**.

## Deleting everything

Follow the [Uninstall](README.md#uninstall) steps in the README.

## Children

VoiceAssistants isn't made for children under 13 (or the minimum age in their country), and it doesn't ask about age.
Parents should supervise any use by children.

## Changes

Changes to this notice are made in this file on GitHub, so its history shows what changed and when.

## Questions

[Open an issue](https://github.com/apoman123/VoiceAssistants/issues).
