<p align="center">
  <img src="docs/assets/shiel-banner.svg" alt="Shiel: private AI for your people, on hardware you own." width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-1D4AF2?style=flat-square&labelColor=0A0A0B"></a>
  <a href="https://github.com/shiel-app/shiel-app/releases"><img alt="Release" src="https://img.shields.io/github/v/release/shiel-app/shiel-app?include_prereleases&style=flat-square&labelColor=0A0A0B&color=1D4AF2"></a>
  <img alt="Runs on macOS and Linux" src="https://img.shields.io/badge/runs%20on-macOS%20%C2%B7%20Linux-1D4AF2?style=flat-square&labelColor=0A0A0B">
  <img alt="GPU: Apple Silicon, NVIDIA, AMD or none" src="https://img.shields.io/badge/GPU-Apple%20%C2%B7%20NVIDIA%20%C2%B7%20AMD%20%C2%B7%20none-1D4AF2?style=flat-square&labelColor=0A0A0B">
</p>

<p align="center">
  <a href="https://shiel.app">Website</a> ·
  <a href="https://docs.shiel.app">Docs</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**Private AI for your people.** One computer runs it, and your family, team or friends use it from their
phones, each with their own account. The conversations stay on hardware you own.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-chat-dark.png">
  <img alt="Shiel's chat screen: the sidebar on the left, the doorway mark and the heading &quot;What are you working on?&quot; in the middle, and the message box below." src="docs/assets/screenshot-chat-light.png">
</picture>

## At a glance

| | |
|---|---|
| **Private by default** | The model, your chats and your files stay on your machine. Only the web searches and connectors you use go out. |
| **Any hardware, any engine** | Apple Silicon, NVIDIA, AMD or just a CPU, on macOS or Linux, with Windows coming in 0.1.x. Setup benchmarks the engines and keeps the fastest. |
| **Open models, your choice** | Qwen, Gemma or any GGUF you already have, plus Ollama or LM Studio. Several models load and swap as needed. |
| **One click to set up** | The desktop app or a one-line installer downloads everything it needs, with no CUDA or ROCm toolkit to install and no `sudo`. |
| **Built for your phone** | Install it to the Home Screen. Replies keep running when the phone sleeps, and push notifications say when they're done. |
| **Bring your tools** | MCP servers, skills and Claude plugins per account, with OAuth sign-in and per-tool approval. |
| **For a small group** | Separate accounts, chats, memories and API keys. Sign in with a password, GitHub or Discord. |
| **Bring your history** | Import from Open WebUI or Hermes Agent. Memories live as Markdown in an Obsidian vault you can edit. |

## Runs on what you have

<p align="center">
  <img src="docs/assets/runs-anywhere.png" alt="Runs on what you have. Your hardware: Apple Silicon (Metal), NVIDIA (CUDA 12 and 13, Blackwell, DGX Spark), AMD (ROCm and Vulkan, RDNA 3/4, Strix Halo) or no GPU, on macOS, Linux or Windows. The fastest engine: llama.cpp, Strata, Basalt, Radiance, or your own Ollama, LM Studio or llama-server. The model that fits: Qwen4 35B-A3B, Qwen3 30B-A3B, 8B and 4B, Gemma 3 27B, or any GGUF." width="100%">
</p>

Shiel isn't tied to one model or one kind of GPU. Setup reads your memory and graphics card, offers
**Faster**, **Balanced** or **Smarter**, and picks the model, quantization and context length to match, from an
8 GB laptop up. The **Model Broker** keeps several models on hand and swaps them in as each chat, image job or
coding session needs them, and other coding agents can use them through OpenAI- and Anthropic-compatible APIs,
with a key per account.

## Supported platforms

**Supported** means we test it and fix what breaks. **Experimental** means it usually works, but expect rough edges.
Version 0.1.0 ships for Mac and Linux; Windows 11 (x64) is coming in 0.1.x.

| | Supported | Experimental |
|---|---|---|
| **Computer** | macOS on Apple Silicon, Ubuntu and Debian | Intel Macs, other Linux distributions, Linux arm64 |
| **Chat engine** | llama.cpp (Metal, CUDA, Vulkan, CPU) | Strata, Basalt, Radiance, ROCm builds, MLX |
| **Images** | Draw Things on Mac, ComfyUI on Linux | ComfyUI on Mac |
| **Code agents** | Shiel Code, Claude Code | Qwen Code, OpenCode, other ACP agents |

Setup marks experimental choices. See [docs/compatibility.md](docs/compatibility.md) for the full matrix.

## Three modes, one app

<p align="center">
  <img src="docs/assets/modes.png" alt="Chat, Image and Code in one app. Chat with web search, connectors and memory. Image with a render queue, gallery and LoRAs for FLUX.2 klein, Krea 2 and SDXL. Code with a sandboxed agent that asks before running commands, using Qwen Code, Claude Code, OpenCode or any ACP agent." width="100%">
</p>

- **Chat.** Web search and a page reader, file and image uploads, profiles with their own instructions and
  memories you approve, routines and reminders, and Fast, Balanced or Quality answers, where Quality checks
  its own work before you see it.
- **Image** *(optional)*. A render queue with live previews and a gallery per account. FLUX.2 klein, Krea 2
  and SDXL run on Draw Things or ComfyUI, and Civitai LoRAs install from the app or from chat.
- **Code** *(optional)*. Qwen Code, Claude Code, OpenCode or any agent that speaks the Agent Client
  Protocol, in a Seatbelt or bubblewrap sandbox. Edits inside the project go ahead; commands wait for you to
  tap Allow, even from your phone.

Find feature guides at [docs.shiel.app](https://docs.shiel.app).

## Quick start

> [!NOTE]
> Shiel is in public beta. Back up your data before upgrading, and please
> [report issues](https://github.com/shiel-app/shiel-app/issues).

**Shiel Desktop** (no terminal). Download it from [Releases](https://github.com/shiel-app/shiel-app/releases):
the `.dmg` for macOS or `.deb` for Debian and Ubuntu. Open it and click **Set up this computer**. The beta isn't
code-signed yet: on macOS allow it under **System Settings → Privacy & Security → Open Anyway**.

**One-line install** (opens the Setup Wizard in your browser):

```bash
curl -fsSL https://raw.githubusercontent.com/shiel-app/shiel-app/main/install.sh | bash
```

Then `shiel` opens the app, and `shiel setup`, `shiel status`, `shiel update` and `shiel uninstall` do what they
say. Installing by hand, requirements and every command are in
[the documentation](https://docs.shiel.app).

> [!WARNING]
> Until you turn on sign-in, Shiel only answers the computer it runs on. To use it from your phone or share it,
> set up [accounts and sign-in](https://docs.shiel.app) first, then reach it through a tunnel such
> as Cloudflare Tunnel or Tailscale.

## Documentation

| Read | For |
|---|---|
| [docs.shiel.app](https://docs.shiel.app) | Guides: setup, every feature, your own domain, troubleshooting |

## Contributing

Issues and pull requests are welcome. Keep it dependency-light (no build step, no front-end framework), add tests for server changes and run
`venv/bin/python -m unittest discover tests` before opening a pull request.

## Security

Report vulnerabilities privately through
[GitHub's security advisories](https://github.com/shiel-app/shiel-app/security/advisories/new), not in a public
issue.

## License

[MIT](LICENSE). Vendored libraries and fonts keep their own licenses, and image models have their own terms
(FLUX.2 klein is non-commercial; see [image generation](https://docs.shiel.app)).

Built with [llama.cpp](https://github.com/ggml-org/llama.cpp), [Qwen](https://github.com/QwenLM),
[Qwen Code](https://github.com/QwenLM/qwen-code), [ComfyUI](https://github.com/comfyanonymous/ComfyUI),
[Draw Things](https://drawthings.ai), [MLX](https://github.com/ml-explore/mlx),
[mflux](https://github.com/filipstrand/mflux) and [Tauri](https://tauri.app), and set in Inter (Rasmus
Andersson, OFL) and Uncut Sans (Kasper Nordkvist, OFL).
