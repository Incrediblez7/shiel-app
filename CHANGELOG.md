# Changelog

Shiel follows [Semantic Versioning](https://semver.org). The version lives in [`VERSION`](VERSION);
`python3 scripts/set_version.py <version>` copies it into the desktop app, and pushing a tag
`v<version>` builds Shiel Desktop for macOS, Windows and Linux and publishes it as a GitHub Release
(`.github/workflows/release.yml`). Versions with `-alpha.N`, `-beta.N` or `-rc.N` are published as
pre-releases.

## [Unreleased]

- The model proxy can record every model exchange (request messages, reply text, reasoning, tool calls, token usage, time to first token, Context Guard changes) to a daily JSON Lines file when `SHIEL_TRACE_DIR` is set; it is off by default and never records API keys
- Admin > System > Providers: paste an OpenAI, Anthropic, Google Gemini, OpenRouter or other OpenAI-compatible API key, pick the models to offer, and they appear in Chat, Code and the API as models that go outside; the key stays on this computer and the model proxy adds it (`providers.json`)
- The privacy indicator moved from the composer to the top bar as an icon button (a lock, a globe, or a question mark), and the Details panel now has a Privacy section listing what stays on this computer and what goes outside.
- Gemma 4 models use a full-size (f16) KV cache, which decodes 20-30% faster on Apple GPUs for about 0.5 GiB more memory at 32K context; new entries get it from the catalog's `kv_type`, and an existing `models.json` entry opts in with `"kv_type": "f16"`
- The model server's K and V cache types are never mixed (5-9x slower on Apple GPUs): a lone `-ctk` or `-ctv` in `extra_args` sets both sides, and if they differ, K wins with a warning
- The model server's prompt cache is now sized to the machine's memory (512 MB on 8 GB, 2 GB on 16 GB, 4 GB on 32 GB) instead of 8 GB, so models stay within their memory budget; `cache_ram_mib` in `models.json` overrides it.
- Chat tells the model its own name, so a chat on Gemma no longer says it runs on Qwen4.
- Gemma 4 no longer ends Chat replies with a "Strongest objection" section. The accuracy rules now ask the model to deal with a serious objection from its thinking inside the part of the answer it bears on, never as its own section or heading, and to leave objections out when there are none.
- On phones, sending the first message of a new chat now hides the greeting; it used to stay on top of the conversation when the message box lost focus.
- Setup shows progress while a Draw Things image model downloads, by measuring how much the models folder has grown against the download size; the step used to sit at 0% for the whole 12-16 GB download.
- Day and month names (the home greeting, Archive, Admin charts, routines, and dates in lists and notes) now follow the app's language instead of the browser's, so a Chinese browser no longer shows "Happy 星期五" in English text; numbers still follow the browser.
- Without systemd or launchd, `shiel start` now waits until the web app answers and fails with the end of the log when a part dies (for example a port already in use) instead of always reporting success, and it refuses to start when another process already holds the port. `shiel stop` waits for the old processes to exit, so `shiel restart` no longer races the old server.
- `shiel status` with a hand-written `webui.json` (no `stack.json`) checks the configured `upstream` instead of port 8080, shows the model name, reports a port held by another process as stopped, and shows the API port when it runs. `shiel start` starts the API proxy for a hand-written config when `api-proxy.json` exists.

### Setup model lineup
- Setup now offers Qwen3.5 4B, Gemma 4 E4B, Qwen3.5 9B, Gemma 4 12B, Gemma 4 26B-A4B and Qwen4 35B-A3B (small to large), picked from Shiel's own overnight benchmark. Express recommends Qwen3.5 4B on 8 GB graphics cards, Macs and laptops (Gemma 4 E4B and its image reader no longer fit 8 GB with an f16 KV cache), Qwen3.5 9B on 16 GB, Gemma 4 26B-A4B on 32 GB and Qwen4 35B-A3B on 64 GB or more, still stepping down the quantization and context to fit; the model list marks the pick and tags the other one for the size ("Better answers, slower" for Gemma 4 12B next to Qwen3.5 9B).
- On a Mac with fast enough memory (about 154 GB/s or more: M1, M2 and M4 Pro and every Max and Ultra chip; M3 Pro and the base chips stay below it), the 16 GB pick is Gemma 4 12B instead of Qwen3.5 9B. All Gemma 4 models run with an f16 KV cache, since q8_0 slows them by 20 to 30%, and decodes about 26 tokens a second at 400 GB/s but only about 8 on a base M4, so setup reads the chip name and keeps Qwen3.5 9B when the speed is lower or unknown.
- Express on a small Linux or Windows computer without a graphics card no longer picks a Q3_K_M model with no memory to spare; it takes the next smaller IQ2_M quant of the same model, which keeps at least 0.4 GB free.
- Qwen3 30B-A3B, Gemma 3 27B, Qwen3 8B and Qwen3 4B left the list. They stay in `catalog.json` as `"legacy": true`, so installs that already use them, and Radiance, which runs only those and Qwen4, keep working. The catalog entries carry the file sizes of every quantization and the image reader size, so the memory estimate uses the real files.

### Default model
- Admin > Models has a Make default button on each model, and the default is marked in the table. Chat and its header follow the Model Broker's default instead of always showing the model from the web UI config, so loading another model no longer gets replaced by Qwen4 on the next message.

### Sign out
- Settings now ends its menu with a Sign out button that shows the signed-in account, on the sidebar on wide screens and at the bottom of the menu on phones. It appears for built-in accounts and Cloudflare Access, signs out the same way as the button under Account, and clears unsent drafts on this device.

### First-run onboarding
- The first visit after sign-in or install now opens a full-screen, five-step setup over an animated doorway scene: your name and detail level, appearance with a live sample, answer, web search and memory defaults, notifications and time zone, then a workspace step for importing from another app and adding Code project folders. Each choice saves as you go, and Skip setup (or Esc) closes it at any point. It adapts to the account: server installs say "this server", and Code folders, host notes and setup hints appear only where the account can use them.

### Memory graph
- Pointing at a node in the Memory graph now only lights it and its links; the page no longer jumps when a long memory is under the pointer. Clicking a node opens its memory as formatted text in a bubble beside it (Esc or a click elsewhere closes it), and on a phone tapping one opens a bottom sheet with a Close button.

### KV cache memory
- The model's context memory (KV cache) now defaults to 8-bit (`q8_0`), roughly half the size of before with little quality loss, so setup fits more context on smaller computers. In `models.json`, `"kv_type"` sets it per model and `"f16"` keeps the old size; a `-ctk`/`-ctv` in `extra_args` still wins. Changing it discards a model's saved conversation slots.

### Engines already on this computer
- Setup looks for llama.cpp and Radiance already installed (on `PATH`, `~/llama.cpp/build*/bin`, `/opt/...`), checks each one starts, sees the graphics card and is new enough (llama.cpp build 12977 or newer), and uses it in place of a download; where setup benchmarks engines, it competes with the downloads. Simple mode says which one it uses; Technical mode lists them under Engines on this computer, with Let setup decide, Use this one and Don't use.
- Shiel never changes an engine it didn't install. One that is too old or doesn't work is left alone and Shiel uses its own copy. Shiel's own llama.cpp and Radiance can be updated in place, keeping the previous copy until the new one passes its check.
- Radiance runs without Docker: setup downloads the published image from Docker Hub, checks every layer's digest, unpacks it into Shiel's folder and runs it with the libraries it ships. No Docker, no administrator password.

### AMD graphics on a fresh Linux install
- Setup finds an AMD card from the kernel alone, with no ROCm installed, and picks the right gfx target even when the processor has a built-in GPU as well. Ryzen APUs with a small dedicated memory carve-out run from shared memory on Vulkan.
- Setup tells you when you are not in the `render` group (the boot-time services can't open the GPU without it), with the exact `sudo usermod -aG render,video $USER` command and a restart reminder, and when Mesa's Vulkan driver is missing.
- A llama.cpp Vulkan or ROCm engine that starts but finds no GPU is now reported with the fix instead of quietly running on the processor. The ROCm build is only tried on cards its kernels cover, with the bundled ROCm 7 libraries (a system ROCm older than 7 is not used), and Vulkan is used when the bundle can't be installed.
- The Radiance Docker container gets the host's own `video` and `render` group ids.
- Radiance starts with the configuration Shiel writes: LoRA adapters use the `NAME=PATH` form Radiance 2.9 expects, the Vulkan setting it rejects is gone, and Radiance is offered only for the cards its build supports (RDNA3, RDNA4 and Strix Halo).

### Tool calling on Gemma 3 and Phi-4-mini
- Gemma 3 and Phi-4-mini can use Chat's and Code's tools (files, web search, memory, commands, edits), including multi-step Code tasks. Their own chat templates never show the model the tools, so Shiel now starts them with a template of its own in each model's own call format, and llama.cpp turns their calls into real tool calls, streamed as usual. Shiel picks it from the model file; `chat_template` in models.json sets it per model (`auto`, `none`, `gemma3`, `phi4-mini` or a template file). Models that already handle tools, such as Qwen, gpt-oss, Mistral Small and Inkling, are unchanged.
- When Phi-4-mini writes a tool call as plain JSON instead of its call token (it often does after a tool result), Shiel still runs it as a call instead of showing the JSON.
- Gemma 3 and Phi-4-mini replies no longer end with a copy of the "[Sent …]" time note.
- With Gemma 3, a conversation that contains a tool call or a tool result no longer fails with "Conversation roles must alternate".
- A reply that stops because the app or agent gave up (Shiel Code's 5-minute model timeout, Stop, a closed tab) now stops the model at once, even while the model is producing nothing visible. Before, such a reply kept the model busy until it ended by itself, up to the whole context, and every request after it waited.

### Two-step sign-in and remote Code
- Two-step sign-in with an authenticator app and ten single-use recovery codes, under Settings → Data. Admins and Code users must turn it on to use Code and admin settings from another device. Without it they keep a chat-only session until they do.
- From outside the computer running Shiel, Code, Admin, model changes and connectors that run commands ask you to confirm it's you with a fresh code: after 15 minutes idle, and at least every 12 hours. Turning the Code sandbox off from another device asks too.
- Code shows every user whether it is sandboxed, including "No sandbox on this computer". The password form has a rate limit, and Shiel sends HSTS over https.
- A reset link no longer signs you in by itself when two-step sign-in is on. `python -m shiel.accounts.auth reset-2fa EMAIL` turns it off for an account that lost its phone.
- `SECURITY.md`: report vulnerabilities privately through GitHub.

### Privacy at a glance
- A privacy pill in the Chat and Code composers shows what stays on this computer and what goes outside: the model, web search, connectors, and for Code the agent and the sandbox. On a phone it shows as an icon and opens a sheet.

### Updates (Shiel Desktop)
- Shiel Desktop checks for signed updates in the background and offers Update and restart, Later or Skip this version. It never installs without a click. If an update doesn't start cleanly, it offers a download of the previous version. In-app updates begin with the first signed stable release.

### Linux
- Setup on Linux keeps the library links inside the AI engine, CUDA runtime and Node.js downloads. Without them the engine couldn't start (`libllama-common.so.1` missing) and the bundled `npm` and `npx` were missing. Try again after a failed engine check now downloads the engine again.
- First run on Linux: arm64 computers get a CPU build of the AI engine, and a missing `python3-venv`, `curl` or engine library stops setup with the exact `sudo apt install` line to run.
- Setup never plans a chat context below 8K tokens (Shiel's own instructions and tools take about 3.6K), stepping down the quantization or model first. On a Linux desktop it keeps 3 GB for the system and Shiel Desktop, so an 8 GB laptop gets Qwen3 4B Q3_K_M instead of a model the system runs out of memory for, and a 6 GB desktop is reported as too small. Computers without a graphics card get K-quants, which read prompts about twice as fast on a processor as I-quants.
- Setup's systemd user services work without a desktop login trick: no `network-online.target`, logs go to Shiel's log folder, and when there is no user session setup says to run `loginctl enable-linger` and starts Shiel directly instead.
- Shiel Desktop on Linux: no blank window on NVIDIA or in a virtual machine (WebKitGTK workarounds, turned off with `SHIEL_WEBKIT_NO_WORKAROUNDS=1`), a native title bar, the `.deb` pulls in Python, `curl` and `tar`, an arm64 build, and the app connects as soon as the new server answers after setup.

### Other model servers
- Chat, Shiel Code and Context Guard work better with model servers other than llama.cpp, such as vLLM, SGLang, Ollama, LM Studio or mlx-lm, whether connected as your own server or as an external model. Shiel checks what the server is. On a server that isn't llama.cpp, Fast mode and summaries turn thinking off with `enable_thinking`, llama.cpp-only fields are left out, and streamed replies report token counts.
- Context Guard and Chat read the context size from the server's model list (vLLM, SGLang, LM Studio) when there is no `/props`, so compaction starts before the prompt overflows. Ollama doesn't report one: set the guard's `window` for it.
- Chat shows thinking from servers that send it as `reasoning`.
- On such a server, a model name that needs a LoRA adapter is refused with an explanation instead of quietly answering without it. Claude Code gets a clear error when the server has no Anthropic Messages API.

### Setup and Settings
- The setup wizard in Shiel Desktop no longer opens empty on a new install (a script error stopped it before it loaded).
- Choose options myself starts from the plan setup recommends, so it fits: on an 8 GB computer it opens on Qwen3 4B Q3_K_M with an 8K context instead of a setup that doesn't fit with Continue turned off. Read images and video is off for models that read text only, the recommended quantization matches setup's own, Where it runs offers an engine already on the computer, and the first step's download size and memory estimate are right.
- Admin dashboard opens from Settings in Shiel Desktop. It opens in the same window, and its back arrow returns to Settings.
- Setup picks the next free port when 8090 (web) or 8080 (model server) is busy, and says which one it used.
- Windows with an NVIDIA GPU: setup downloads the CUDA runtime with the llama.cpp CUDA build. If it can't, setup falls back to the build that works on any graphics card and says so.
- Settings has a Simple | Technical switch, shared with setup and the welcome screen. Simple opens on Appearance and puts Image, Code, Coding agents and Obsidian Vault under Advanced.
- Technical mode in setup shows each model's license and whether commercial use is allowed. A model whose terms aren't recorded says so.
- Supported and Experimental tiers: macOS on Apple Silicon, Windows 11 x64 and Ubuntu/Debian; llama.cpp; Draw Things on Mac and ComfyUI on Linux; Shiel Code and Claude Code are supported. Everything else is labeled Experimental, in setup, in the Code agent picker and in Settings.
- The Shiel Desktop tray hides Sync Now when Shiel runs on the same computer.

### Code composer
- Half-written Code messages are kept per session, across session switches and reloads, and sessions with one show a Draft tag. Queued Code messages survive a reload too (those with attached files say they won't), can be moved up or down, and Arrow Up in an empty composer takes the last one back to edit.
- Type `@` in the Code composer to pick a project file by name and insert its path.
- On phones, the Code composer keeps Repository and Permission mode in view and folds Branch, Agent, Thinking, Model and Unfiltered into one Options sheet.

### Code approvals
- Allow for session: approve a test or read-only command (such as `pytest`, `npm test` or `git diff`), a file, a fetch or a tool once and let the same request through for the rest of the session. Chained, redirected and risky commands always ask.
- Approve with ⌘/Ctrl+Enter and reject with ⌘/Ctrl+Backspace, and step through several waiting requests with ‹ ›.

### Code diffs and worktrees
- Review all changes: every changed file in the side panel opens a diff drawer, including files changed by commands or subagents, with Unified and Split views and Revert file.
- Worktree sessions can commit their changes and merge into their base branch from the side panel, and remove the worktree after a clean merge. A merge that would conflict or touch uncommitted work stops and leaves both folders as they were.
- Long diffs expand past 160 lines, and diff lines are syntax highlighted.

### Keyboard and navigation
- ⌘/Ctrl+K opens a command palette for actions, recent chats, Code sessions and repositories; `?` lists the keyboard shortcuts.
- Esc stops a running Code turn, and ⌘/Ctrl+Shift+O starts a new Code session while in Code mode.
- A Jump to latest button appears in Chat and Code when you scroll up, with a dot when new output arrives.
- The command palette also searches inside messages, in a Messages group (Shiel Desktop uses its offline index). Settings has a Keyboard shortcuts button.
- Shortcuts no longer reach past an open dialog, fire with extra modifier keys, or take keys from the terminal: Esc and Ctrl chords inside it belong to the shell.
- Shiel Desktop: ⌘/Ctrl+F finds text in the open chat or Code session.

### Shiel Desktop
- ⌘/Ctrl+K opens one search, the command palette, instead of two stacked dialogs.
- Launching Shiel again brings the open window forward instead of starting a second copy, and the window keeps its size and position across launches.
- macOS menu bar with Edit, View (zoom, full screen) and Window menus. Tray New Chat and Search work from any page.
- The terminal echoes typing without delay, has a right-click menu with Copy, Paste, Select All and Clear, and asks before closing while a program is still running.
- Right-click Copy works on selected text in Code diffs, file previews and Vault notes. The status popover closes with Esc and opens under its button, and the server dialog says Cancel when online.

### Search and export
- The sidebar search in Chat and Code also finds words inside messages and opens the chat at the matching message.
- Export a chat or Code session as Markdown or JSON from its menu.

### Side panel
- The side panel is titled Overview in Chat and Code mode.
- In the desktop app, an Overview | Terminal switch sits in its own rounded bar under the side panel, as wide as the panel. The Terminal view opens the panel at its widest and fills it with the terminal, with tabs for several terminals (close with the x, add with +). New terminals start in the session's folder, and the command box and terminal buttons are gone.

### Code sidebar and header
- The Code session header shows the chat's name instead of the repository name.
- Repositories in the Code sidebar no longer show their branch or a lock icon.

### Code location in the desktop app
- Choose where Code runs from a **Run on** switch at the top of the project menu in the composer, instead of a field in the Code sidebar.

### Bring your own Code folders
- Code mode no longer creates or adds a `~/Qwen Code` folder: add your own work folders or GitHub repos, and you can now remove the last one.
- Adding a local folder in Shiel Desktop no longer fails with "Local Code is unavailable", and no longer restarts this computer's own Code service.
- Chatting in Code on a local folder in Shiel Desktop no longer stops with "Connection error" when the model is on a remote server: the sandboxed agent now reaches it through a relay on this computer.
- In Shiel Desktop, the local Code service now keeps each account's chats, data and jobs in that account's own folder instead of the app's shared store.

### Desktop installer
- Open the macOS disk image on a designed window: the Shiel mark on white, with the app and Applications side by side and a drag arrow between them.

## [0.1.0-beta.3] - 2026-12-09

### Character interactions in images
- Keep the shared scene separate from character details when placing SDXL characters, and use Attention Couple when its ComfyUI node is available.

### Image queue
- Image jobs show when they are waiting for the engine, and canceling one waiting in ComfyUI no longer blocks the queue.

### Character prompts in chat images
- Chat image generation can now give each character a separate prompt and position, using regional conditioning when the model supports it.

### Faster web search
- SearXNG searches stop waiting sooner for slow engines when results are already available, and retry with the normal deadline when the first search finds nothing.

### Code workspace accounts
- Keep desktop Code sessions and GitHub clone jobs separate for each signed-in account.

### Copy code in Code mode
- The Copy button on code and command blocks in Code replies now copies their contents.

### Coding agents on a local model get stuck less
- Claude Code no longer stops with a server error after it looks up one of its deferred tools: the model proxy turns the tool references it sends into text the local model accepts.
- A sandboxed coding agent is told what the sandbox blocks (sockets, local servers, hidden folders) and that its own bypass options don't lift it, so it skips what can't run instead of debugging the sandbox. Temporary files work inside the sandbox: `mktemp` and shell here-documents use the session's own temp folder.
- When an agent reruns the same command (for example the whole test suite) with only a different filter on its output and no edit in between, the context guard reminds it on the third run to read the output it already has.
- Shiel Code's built-in agent is told to check its work with a small script file instead of `python -c` or heredocs, to switch approach after a denial, and to say plainly when a check could not run. A declined command now says why (inline code and multi-line commands are not auto-approved) instead of "Denied by user".
- Shiel Code's built-in agent gets 120 tool steps per turn instead of 50, is asked to wrap up three steps before the limit, and on reaching it writes a final answer saying what it changed and what is left, shown with "Stopped: step limit".
- Before its final answer, Shiel Code's built-in agent is told to re-read the request, test end to end as a user would, test the edge cases the request implies, reproduce each reported bug and confirm the output the report expects, apply the request's restrictions exactly as written, follow the code's conventions for errors and exit codes, and never edit a failing test just to make it pass. When a turn that changed files is about to end, the agent is shown the request once more and asked to check each requirement and edge case before answering.
- The advice to check work with a script file in the project now applies only in Auto mode; in other modes the agent may run inline checks and makes throwaway files with shell commands in its temp folder. A request with several parts is worked part by part, small independent parts first. If a turn leaves scratch-looking files it created (such as `check_*.py`), the agent is reminded once to delete them or say why they stay. Nothing is deleted automatically.

### Web search in Code mode
- Coding agents can now search the web and read pages, with nothing to set up. Claude Code and Qwen Code get Shiel's own **Search the web** and **Read a web page** tools, the same ones Chat uses, and they work inside the sandbox. Searches and page reads show and ask for your OK like the agents' other web tools; pages on private or local addresses can't be read.

### Mark everything as read
- Settings → Notifications now has a **Mark everything as read** button. One press clears the unread dots and marks on finished chats, Code sessions and images, on every device. Work that is still running or waiting for your OK keeps its mark until it is answered.

### Context guard for coding agents
- Claude Code, Qwen Code and other agents running on a local model now go through a context guard in the model proxy. Text that imitates the model's control tokens (for example `<|im_end|>` in a file the agent reads) can no longer end a turn and fake a new instruction: on Qwen4 such an attack worked 8 times out of 8 before and 0 out of 8 after, and edits to files that contain those strings still work.
- Tool output that tries to give the model instructions gets a warning and a reminder of your request. Claude Code's billing header line and reminders that pull small models off task are removed, and the harness's notes come before your own words.
- Long agent runs get a short task reminder every so often (the task, your latest request, the plan, files changed and read, the last error), notes when the agent repeats the same failing call, and a stop when a reply starts repeating itself.
- One huge tool output keeps its beginning and end. When a session grows past what the model handles well, old tool output is cleared in one batch, and later the middle of the session is summarized while the reply waits; if it still can't fit, the agent is told to compact. Each change happens once, so replies stay fast afterwards.
- A short status line after each tool round shows the agent its turn, how much context it is using and how long it has been working.
- A **freehand** profile, after Microsoft's FreeHand study, leaves planning and memory to the model: no task reminders or loop notes, and in Code mode the agent can trim its own context by editing a `context.json` file. The default **guided** profile keeps the reminders, which the study found help smaller models; pick a profile per model in `api-proxy.json`.
- Admins can tune or turn it off with `"context_guard"` in `api-proxy.json`; see docs/reference.md.

### Drafts stay with their chat
- A half-written message, attachments included, now stays with the chat you typed it in and comes back when you open that chat again, after a reload or closing the app too. Switching chats no longer carries the text into the next one. Chats with a draft show a **Draft** label in the sidebar. Drafts are kept on this device for 30 days after you last edit them, and signing out clears them.

### Archive
- Replying in an archived chat now moves it back to the sidebar with your other chats, instead of leaving it in the Archive.

### Keyboard on phones
- The on-screen keyboard now closes when you tap anywhere outside the message box and its menus, when you toggle the sidebar, and when you send. Tapping the box's own buttons and menus leaves it open. This replaces reaching for the keyboard's Done bar, which iOS draws itself and a web page can't hide.

### Button groups slide
- Every button group in the app now slides its selection pill to the chosen option, the way the Chat / Image / Code switch in the top bar does: the Image section tabs, Prompt / Negative, the shape picker, Gallery and Connectors tabs, Settings and Admin options, and the rest. One shared script draws them all.

### Image mode motion
- The Settings, Characters, Model and LoRAs groups in Image mode now expand and collapse with the same short height animation as the rest of the app, and the arrow turns back at once.
- On phones, the Image settings card now keeps rounded bottom corners above the Generate row while you scroll, not only at the end of the settings.

### Notices on phones
- On a phone, the floating notice card ("Chat archived · Undo") now sits at the top of the chat window, right under the top bar, with the window's own width and rounded corners, instead of overlapping its top edge. The card is dark gray rather than black, so it stands out from the background in both themes.

### Smoother animations on phones
- Menus, dialogs, panels and expanding sections animate more smoothly on iPhone and in the Home Screen app, including while a reply is streaming. Springs now run on the graphics layer in Safari instead of the busy main thread.
- Expanding sections use a short height animation, and a section taller than the screen just fades. Pages load about 200 KB less script.
- The sidebar and side panel open and close in 280 ms instead of a 700 ms spring, which roughly halves the layout work of each toggle. The fade at the end of a video result row no longer repaints on every scroll frame.

### Deleting and archiving stop the reply
- Deleting or archiving a chat while it is answering now stops the reply and its tool calls. Before, the model kept running in the background.
- Deleting or archiving a chat now also clears its unread dot. Before, a chat that had finished a reply you hadn't opened left the dot on the Chat tab and the menu button for up to three days after the chat was gone.

### Model loading
- While the model starts, a small **Loading model…** indicator shows under the greeting on a new chat, or under the last reply in an open one. The "Shiel is getting ready" line above the message box is gone.

### One kind of notice
- Short messages such as "Link copied", "Chat archived · Undo" and errors now use the same card as finished-work and approval notices, instead of a separate pill above the message box. On a wide screen they sit at the bottom of the sidebar; on a phone and in Image mode, under the top bar, where a swipe up hides them. A new message replaces the last one, errors get a red mark and show in full, and a message stays while the pointer is over it.

### Everything moves with springs
- Menus, popovers, dialogs, lightboxes, toasts, notices, tooltips and panels open and close with a soft spring instead of appearing and vanishing. You can reverse any of them part-way: reopening something that is still closing carries on from where it is, with no jump.
- Menus grow from the button that opened them, and the right-click menu grows from the pointer. A dismissed notice slides off and the ones below close the gap.
- Sections expand and collapse smoothly (thinking, steps, plans, subagents, the importer, setup help), and their arrows turn at once.
- Side panels, settings pages and setup steps slide in from the side. Phone sheets rise from the bottom edge and drop all the way off it.
- New messages and Code updates rise into place.
- Animations stay smooth while a reply streams.
- Closing never waits for the animation: a picked item runs, and a dialog's answer is used, at once.
- Sheets open and close faster and start moving at once. On phones they always slide up from the bottom of the screen, and you can swipe one down to close it: it follows your finger, the dimming fades with it, and a flick keeps its speed.
- With **Reduce motion** turned on in the system settings, things fade in and out briefly instead of moving.

### Touch and the installed app
- Tapping the message box on iPhone no longer makes the top bar (or the page) jump up and slide back: the app is cut to the space above the keyboard first, in the same tap that focuses the box, so iOS has nothing to scroll, while the box and the thread's tail still glide up with the keyboard.
- Scrolling the **/** menu with a finger scrolls the list instead of picking the skill under the finger. A tap still picks, and the keyboard stays up.
- A drag on anything that can't scroll (the top bar, an empty thread, a menu at its end) no longer moves the whole app, so it can't rubber-band or slide away under the keyboard on iPhone.
- Tapping the dimmed area behind a dialog or a phone menu card closes it without also pressing whatever was under it. The backdrop now closes on release, and dragging out of the card onto the backdrop no longer closes it.
- Composer, model and snippet menus stay open while a reply streams or the keyboard opens, follow their button, never get taller than the space above or below it, and close when the phone turns. Chat and session menus stay open during a reply too, and long ones scroll.
- Tapping a composer button or menu item (Search, Answers, Thinking, Profile, Model, Attach, Send) while typing no longer drops the keyboard: the message box keeps focus, so the page stays in keyboard mode and an open menu stays attached to its button.
- On iPhone and iPad, a long press on a chat, session or archived item opens its menu instead of the link preview.
- Text in a reply can be selected on a phone again: pressing and holding on text, then dragging to extend the selection, no longer opens the sidebar or cancels the drag.
- Scrolling up a little during a reply (Chat or Code) now stays where you put it; scroll back to the end to follow again.
- Dialogs, the phone side panel and toasts move above the iPhone keyboard instead of sitting behind it, and every text field is at least 16px on touch screens, so iOS no longer zooms in when one gets focus.
- Code on phones: a waiting card leaves room for the session (also with the keyboard up), the checklist no longer squeezes the Mode/Thinking/Model row, the **/** menu stays on screen above a card, an approval card no longer jumps back to its top every second, diffs scroll with the session, **Compact now** and changed files close the panel first, and long paths keep the file name.
- Settings on phones: Back (Android, or a browser's) goes up from a section to the menu, a link to a section opens that section on a fresh start, and the × on a memory asks before forgetting it.
- The sidebar scrolls as a whole on a phone held sideways, and opens with the current chat in view. A chat photo only changes on a clear sideways swipe, not on a vertical drag or a pinch. A picture opened from a chat closes back to that chat. The Image queue hands the scroll to the page at its end. Small controls (Undo in toasts, switches, segmented buttons, archive actions, subagent Stop, panel sections) take a 40px tap.
- Image on phones: the queue sits below the settings, so **Generate** is right after the prompt. In the picture viewer, pinch zooms around your fingers, a double-tap switches between fit and 2.5×, and a **Share** button (where the browser can share files) opens the share sheet, so **Save Image** puts a picture in Photos from the Home Screen app. Gallery pictures show a one-line prompt on touch screens, closing the viewer no longer leaves the iPhone status bar black, and Image's small controls take a 40px tap.
- On phones a notice card sits below the chat or Code session title bar instead of over it, so renaming and Session details stay tappable. The welcome card's controls are 40px tall. A failed repository clone in Code shows its reason under the repository's name instead of only in a tooltip.
- Admin on phones: sort headers, range buttons, **Show as table**, **Download as CSV**, **All sessions** and the back arrow take a 40px tap. In the installed app, Settings → **Admin dashboard** opens in the same window instead of a separate Safari sheet.
- When the computer running Shiel can't be reached, the installed app shows **Can't reach Shiel** with **Try again** instead of a browser error, and opens by itself once the server answers. The app's icon menu offers **New chat**, **Image** and **Code**.

### Code on phones
- Every composer menu (repository, branch, permissions, thinking, model and the rest) opens as a bottom sheet that slides up over a dimmed background, like the details card; tap outside to close. Chat and Image get it too.
- Opening the branch menu no longer focuses its search box, so the keyboard stays down until you tap Search.
- Thinking is the first control in the composer row, as in Chat.

### Phone greeting
- On phones, the greeting for a new chat or Code session sits low in the tile, just above the message box, where a thumb reaches it. Short screens get a smaller doorway and headline, and the greeting scrolls rather than clipping.
- Starters sit in one row that scrolls sideways, edge to edge. The first one follows the time of day: **Plan my day** in the morning, **Summarize something** in the afternoon, **Plan tomorrow** in the evening and **Sort out my thoughts** late at night.
- A **Recent** list under the starters shows the three chats or sessions used last, with how long ago and the same running, waiting and unread marks as the sidebar. **All chats** or **All sessions** opens the full list.
- Code's phone greeting shows the repository and branch a new session starts in; tap it to pick another. It has its own starters too: **Explain this project**, **Fix a bug**, **Review my changes** (git projects only), **Write tests** and **Plan a feature**. With no project yet, it offers **Add GitHub repo** and **Add local folder** instead.
- Code's greeting no longer has a line naming the coding agent and describing it; the agent pill in the message box still shows which one is picked.
- The doorway's light now falls to the right of the door, on every screen size, and fades out at the greeting's padding instead of running into the tile's edge.
- In the light theme the doorway stands on a glossy floor: its reflection fades out beneath it with a slight ripple, and a soft glass sheen crosses the opening now and then. The door keeps its place and size, the dark theme is unchanged, and switching themes fades from one to the other.
- On phones the greeting now fades out with a small upward drift when you tap the message box and fades back in when you leave it empty, in Chat and Code, and follows reduced motion. Stopping and starting mid-fade carries on from where it is.
- Wider screens keep the same greeting as before, apart from the time-of-day starter and the doorway's light.

### Slash menu
- A `/skill`, command or app at the start of a message becomes one chip in the message box (and in the sent message) instead of plain text. Pick it from the menu or type its name and a space; Backspace at the start removes it. The chip's ends are concentric with the box's corners.
- Built-in skills such as `/create-image` now sit in the slash menu's **Built-in** group with `/new` and `/compact`, instead of a lone **Skills** group.
- Built-in skills show **Built in** in Connectors, with no on/off switch or Remove button: they ship with Shiel and are always on.
- On phones the slash menu now stops below the chat's title bar (Chat's thread title, Code's session header) instead of running under it, so with the keyboard up the first rows can be scrolled into view and tapped.

### Image characters and snippets
- Image settings have a **Characters** section above Model: add up to 4 characters with **Add character** (pick Girl, Boy or Other), give each its own prompt and negative, and switch each on or off. Works with WAI-Illustrious, FLUX.2 klein and Krea 2: tag models get count tags (`1girl, 1boy`) and each character's tags, plain-language models get a numbered description of each character.
- A **Position** switch under the characters: Auto, or **Custom** to put C1–C4 on a 3×3 grid. Where the model's ComfyUI files are installed, each character is drawn in its own region of the picture, with no nodes to wire; elsewhere the positions go into the prompt ("on the left"). Image settings say which one the current model does. Regional images take longer: one extra pass per character.
- Characters are compact flat rows, like LoRAs: the character's name, icon buttons to add a negative or remove it, an on/off switch and a prompt that grows as you type. Gender is picked once, in **Add character**. The negative field only shows once it has text. On phones each character is a one-line strip with the start of its prompt; tap it to edit.
- Image mode's button groups (the section switch on phones, Prompt / Negative, Position, Shape) share one look: a slim track with the selected option as a solid pill. On phones they are all the same 40px tall.
- A new **Snippets** tab keeps reusable prompt pieces (quality tags, artist styles, character tags, negatives) by category, with search. The snippet button on every prompt field inserts one, or saves the field's text as a new snippet. With a mouse, it shows while you hover over or type in the field.

### Setup anyone can finish
- Setup opens on one card, **Set up Shiel for me**, with the download size and a time estimate in plain words. Hardware details, other ways to set up and the step list stay out of the way until you choose **Choose options myself**.
- Pick **Faster**, **Balanced** or **Smarter** instead of a model, quantization and context. Balanced is the old Express pick.
- A **Simple | Technical** switch in setup, the desktop Welcome and the chat Welcome card shows model names, sizes, paths and raw errors when you want them. It is remembered and can be flipped any time.
- 8 GB Macs and PCs get a working one-click setup (Qwen3 4B with a shorter context) instead of "not enough memory". Express no longer downloads more than it needs: at most Q4_K_M (Q5_K_M under 5 GB), 16K context on 16 GB machines, and small models on computers without a graphics card. A small graphics card falls back to running on the processor.
- If Shiel can't read how much memory a computer has, setup assumes 8 GB and says so, instead of assuming 16 GB. Windows reads memory without PowerShell.
- Installing shows a percentage, time left and a tip while you wait, and says it's safe to close the window. When it finishes, Shiel opens on its own after a short finish screen.
- Downloads retry by themselves up to six times when the connection drops, keep what was already downloaded, and check free space first. A download cut short is resumed instead of being kept or thrown away.
- Failed steps explain what happened in plain words (internet, disk full, another app in the way, the AI engine didn't start) with one **Try again** button; the technical text is under **Show details**, and **Copy details** appears after two tries.
- Setup checks that the model server answers, not only the web app, and that the ports it needs are free. If Shiel can't be set to start with the computer, setup says so and starts it anyway.
- The pinned llama.cpp release downloads without GitHub's API, so shared networks don't hit its rate limit.

### Desktop first launch
- The Welcome dialog leads with **Get started**, says it needs an internet connection, and can't be dismissed with Esc before Shiel is set up.
- Preparing Shiel shows "Getting Shiel ready (step 1 of 3)" instead of script output. A failure says what to do, the button becomes **Try again**, and the log is under **Details**.
- Clicking the Dock icon brings the window back after it was closed (macOS). If Shiel can't start, the window says so instead of staying hidden. The startup screen shows progress and "Still starting…" after 20 seconds.
- After setup the app waits up to 30 seconds for Shiel to answer and says "Shiel is still starting" instead of showing a connection error. A local Shiel that can't be reached reads "Can't reach Shiel" instead of "Offline mode".
- The bootstrap scripts retry downloads, and on macOS no longer run the system Python unless the Command Line Tools are installed, which avoided a surprise install prompt.

### First chat
- Until the model answers, the top bar says **Starting…**, a note above the message box says Shiel is getting ready, and status checks every 3 seconds instead of every minute.
- Chat errors are plain sentences with **Try again**: the assistant isn't running yet, is still getting ready, ran out of memory, or stopped mid-answer. The model server's own text is under **Details**. Memory errors that mention "exceeds" are no longer reported as "conversation too long".
- A first chat suggests three things to try (plan dinners, explain something simply, write a birthday card), and the Welcome card keeps feature tours behind **What else can Shiel do?**.

### Routines, reminders and to-dos
- Ask "remind me at 5 to call Mum" or "every weekday at 7:30, tell me what's on today" and Shiel shows a card to confirm. Nothing is set until you tap **Set reminder** or **Start routine**, and you can change the words, the time and Fast or Balanced on the card first.
- A **reminder** sends its text to your phone at the time, even while you're using Shiel, and never needs the model. A **routine** writes a new reply in its own chat each time and sends it as a notification. A routine with nothing to report says "Nothing needs you today" and sends nothing.
- Routines run on the computer running Shiel, while it's on. If it was asleep or off, a routine runs once when it's back and says it was late, or is skipped if it's too late to matter. Reminders always arrive, late if need be.
- Routines wait for anyone's reply in progress (up to 15 minutes), run one at a time, retry once after an error and pause themselves after 3 failed runs.
- Times follow your time zone, like phone alarms: travel and a 7:30 routine runs at 7:30 where you are.
- A **to-do list**: ask Shiel to add, check off or read items. The chat panel's **Up next** shows today's reminders and open to-dos. Shiel can't delete items; checked ones go after 30 days.
- **Settings → Routines** lists routines, reminders and to-dos, with on/off, **Run now**, edit and delete. A new **Reminders** switch in Notifications.
- Hermes scheduled jobs now come in as routine suggestions waiting for your OK, switched off. Scheduled scripts and commands are still never imported.

### Fast, Balanced and Quality answers
- Chat's message box offers **Answers**: Fast (no thinking), Balanced (thinks briefly) and Quality (thinks it through). Shiel picks the model and thinking level for each.
- New accounts, and accounts that never changed Thinking, now start on **Balanced** instead of High thinking, so replies start sooner. Choose Quality for hard questions.
- The Thinking and Model pills move behind **Show model and thinking controls** in Settings → Replies. Accounts that chose Off, Low or Max thinking keep them.
- Admins can name a model for Quality with the `shiel:quality` alias in `models.json`. Fast uses the `shiel:fast` model only while it is already loaded.
- Models that can't think (Gemma 3 27B) show no Answers choice.
- The Thinking menu (advanced controls) lists only the levels the chosen model honors: Off, Low, High and Max on Qwen4, and Off and On on Qwen3, where Low, High and Max were the same.
- Fixed: a Quality reply could fail with `reasoning_effort "medium" is not supported` when another model was loaded at the time. Shiel now reads thinking levels only from the model that will answer, and if a model still refuses a level, retries once with the nearest one it supports.

### Checked Quality answers
- Every chat now tells the model to quote people only from sources it has opened, give figures with their units and assumptions, keep its numbers the same as in its thinking, and answer its own strongest objection. With web search on, it checks quotes, figures and dates it depends on.
- In Quality, Shiel reviews each answer before showing it. It compares the draft with its own thinking and looks for made-up quotes, wrong or unexplained figures, numbers that changed, and conclusions that contradict themselves. If it finds problems, it rewrites the answer with them fixed. A **Checked the answer** step lists what it found.
- The check adds about 20–40 seconds to a Quality answer on Qwen4 35B. Turn it off with **Check Quality answers** in Settings → Replies.

### Everyday starts
- A new chat shows ways to start under the greeting, such as Draft an email and Explain a bill or letter. A tap fills the message box; nothing is sent.
- After you paste text, or write a long draft, Fix spelling, Shorter, Friendlier and More formal rewrite it in one tap.
- The last reply has a **Rewrite** menu: Shorter, Friendlier or More formal.

### Model switching
- Size the macOS GPU budget from the Metal device's real working-set limit instead of a 72% guess, so models up to that limit can load.
- Image jobs follow the `yield_policy` in `models.json` instead of always asking for `auto`, so `"never"` keeps the chat model loaded while images render. `yield_policy` in `imagegen.json` still overrides it when set.
- Model paths in `models.json` may start with `~`.
- New `models.json` policy keys `llama_bin`, `api_key_file` and `engine_log_dir` set the llama-server binary, its API key file and a log folder for the model servers the broker starts.
- Chat titles and other helper calls use the model that is already loaded instead of swapping the default model back in.
- `models.json` policy `metal_headroom_fraction` sets how much of the macOS GPU budget models may use (default 0.85), and `evict_settle_s` how long a load waits for an unloaded model's memory to come back (default 15 s). Loading a model from Admin no longer fails because the previous model's memory was still being released.
- Admin shows the loaded model in the title bar on every tab, with a green, yellow, red or gray dot for loaded, loading or sleeping, failed and none; select it to open the model list.
- Admin's Memory card splits memory into LLM, image models, backend and other processes, and charts the first three over time. The model list shows each model's name and engine.
- Two chats on models that can't be loaded together no longer swap models on every web search or tool step. A reply keeps its model until it finishes, then the other chat's model loads, so each reply swaps at most once. A reply can hold its model for up to 3 minutes while another chat waits (`models.json` policy `job_hold_max_s`, default 180), and up to `job_gap_s` (default 20 s) between its steps.
- A chat waiting for a model says why, by model name: for example "Waiting for another reply on Qwen4 35B to finish, then switching to Qwen3.8 27B", then "Loading Qwen3.8 27B". The line also shows between a reply's steps, not only before its first word.
- A model can load several LoRA adapters (`lora.adapters` in `models.json`, each with a `strength`), and Admin's model list switches which one the *Unfiltered* profile uses. The switch applies from the next message without reloading the model; an adapter added later needs the model unloaded and loaded again.

### Code projects
- Clarify that GitHub repositories cloned by the server are stored in cache folders, not isolated computers.
- **Fix:** the line under Code mode's greeting always comes from the Normal profile and its memories, even when Chat is set to Unfiltered.

### Desktop-local Code
- Run Code agents on folders on the desktop computer: choose **This computer** under **Run Code on** in the Code sidebar. Local sessions, projects and archive stay on that computer and never fall back to the server; model replies still come from the signed-in Shiel server.

### Desktop terminal
- Open a local terminal in the Code side panel and review shell code blocks before running them on this computer.

### Chat files
- Create downloadable text files in Chat, with an inline card and text preview.

### Desktop downloads
- Include an app description and MIT license information in the Linux package.
- Sign and notarize macOS release builds when the Apple release credentials are configured.

### Archive
- The Archive opens in grid view. Your choice of grid or list is still remembered.
- Chat and Code tags on archived items are colored (Chat violet, Code blue) so you can tell them apart at a glance.
- With more than one profile, buttons next to the grid/list switch show the archived chats of one profile.

### Mobile image gallery
- Show images in chronological order across each row of the two-column gallery.
- Keep image details collapsed on phones, swipe between images, and pinch to zoom in the viewer. Trackpad pinch also zooms the image.

### Compact LoRAs in Image mode
- The LoRA picker sits at the top of the LoRAs section, and each LoRA in use is shorter: name, weight and remove on one line with the slider under it.
- On phones each LoRA in use is a single bar that works as its own slider: drag it sideways to set the weight (it catches at 0 and at the LoRA's default), scroll past it as usual, and tap it for fine steps, **Reset** and trigger words. A **×** beside each bar removes that LoRA.

### Step previews are back in Image mode
- Images rendered by Draw Things show the picture taking shape again instead of only a progress bar. The previews need the tiny decoders that come with the Draw Things app; without them images render as before, with no preview.

### Queue the next message while Shiel is working
- In Code mode the send button now turns into **queue** while a reply is running, with Stop beside it, so your next message is no longer blocked. It is held in a strip above the message box and goes on its own when the turn ends; each queued message can be edited or removed.

### Profiles live in Obsidian
- Each profile's About, Instructions, knowledge notes and memories are now Markdown files in an Obsidian vault, under `Shiel/Profiles/<profile>/`. Every account gets a private vault on first use; text already in Settings moves into it once.
- Shiel reads those files on every reply, so a change made in Obsidian or in Settings applies to the next answer.
- **Settings → Profiles** lists the notes. Selecting one opens it in a panel on the right: read it rendered, switch to **Edit** to change the Markdown, and save with **Save** or Cmd/Ctrl+S. If the note changed in Obsidian meanwhile, Shiel asks before replacing it.
- **New note** adds a knowledge note; **Move to trash** puts one in the vault's `.trash` folder, where Obsidian can restore it. `[[Wikilinks]]` to the profile's notes open in the panel.
- **Settings → Obsidian Vault** can swap the private vault for one you already keep; the profile notes are copied across.

### Memory graph
- **Memory graph** in the sidebar shows what your profiles remember as a slowly turning cloud of connected dots,
  colored by profile, with titles on the closest ones. Drag to turn it and scroll or pinch to zoom; point at or
  tap a dot to read the whole memory.

### Lit doorway greeting
- A new chat or Code session opens on the lit doorway from the Shiel website: its dawn light slowly flows, throws light on the floor and leans toward the pointer. It holds still with reduced motion, pauses when it is off screen, and falls back to a plain doorway without WebGL.

### Mobile session details
- Keep the info button in the chat or Code title bar when a warning appears.

### Code session loading
- Show a loading placeholder immediately when opening a session, then display its history once it is ready.
- Close the sidebar and switch sessions immediately when a session is selected.

### Mobile navigation
- Swipe across the main view to open the sidebar, with a gentle settling motion.
- Push the page aside and dim it as the mobile sidebar opens, including during edge swipes.
- Keep edge swipes in the installed app from navigating back, and keep the sidebar above the Settings header.

### Claude Code permissions
- Turn the sandbox and restricted tool scope on or off with switches in the permissions menu.

### Add a local Code folder from the browser
- **Add local folder…** in the Code mode where-menu no longer needs Shiel Desktop: on a browser on the Shiel computer it opens the same OS folder chooser as the Browse… buttons.

### Animation and interaction feedback
- Eased selection, status, progress, drawer and lightbox changes across Chat, Code, Image, Settings, Admin and desktop UI. Reduced-motion preferences remain respected.

### Calmer approval prompts
- Approval cards, memory and routine suggestions, and anything else waiting for your answer now use a calm blue from the logo instead of warning orange. Orange is kept for real warnings.
- The note on a suggestion card that says where it came from is plain text on a light fill, not a warning.

### Interactive questions for Qwen Code and OpenCode
- Qwen Code's `ask_user_question` tool now opens the same question card as Claude Code, and its answers are returned to the tool by question index.
- ACP sessions advertise form elicitation and route forms and sign-in links through the existing Code cards. OpenCode can now ask its built-in questions in Code mode.

### Rename a Code project
- A project's row in the sidebar has a **⋯** menu (also on right-click) with *Rename* and *Share*. The new name is only how Shiel shows it; the folder and the GitHub repo keep theirs, and a blank name restores the original. Owners and admins can rename.
- **Fix:** with Code mode offline, the sidebar lists your projects instead of saying there are none.

### Claude Code's own screens in Code mode
- **Plan approval:** the plan is shown in a card with *Approve*, *Approve with Auto* and *Keep planning* (with what to change). The permission mode now follows Claude Code in and out of plan mode.
- **Task checklist** pinned above the message box, and **review findings** as their own block.
- **Apps can ask for input:** MCP forms and sign-in links are shown instead of being refused.
- **Approval cards say what will happen:** schedules, app tools and other tools show their details; `Monitor` and `PowerShell` show the command and are judged as commands.
- **Background work:** scheduled prompts and background tasks are listed in the side panel (with *Stop*), are no longer cut off by the idle cleanup, and the turns they start show as working.
- **Claude Code's `/` commands** are in the slash menu; `/model`, `/effort`, `/permissions`, `/plan`, `/rename`, `/rewind`, `/tasks`, `/resume` and `/mcp` open Shiel's own controls, and command output is shown as output.
- Retries, compaction, `/clear`, model fallbacks and limits are said in the thread.
- **Fixes:** pressing Stop no longer reports an error, and an instant command no longer leaves the session looking busy.

### Agent actions on one line
- **A run of agent actions is one collapsed line** in Chat and Code ("Ran 3 commands, edited 2 files"). In Code, the "Thought" rows between steps no longer split a run, and several subagents fold into the same line instead of stacking cards. In Chat, the thinking row joins the steps it led to. A pending Code approval no longer opens the whole run: the line says "needs approval" and the card above the message box asks.

### Claude Code questions
- **Fix: Claude Code's questions are shown instead of skipped.** `AskUserQuestion` was handled as an ordinary tool approval: Full access approved it unseen, and Allow in other modes sent no answers, so Claude was told nobody answered. Every permission mode now shows the questions in a card above the message box (pick one or several, or type your own), with Send and Skip.

### Memory Changes card
- **One card for many memory decisions:** two or more suggestions (under a reply, or in Settings → Memory) now share a card with Keep / Forget per note and a single Save. Chat models can open it with the new `review_memories` tool (up to 48 notes), for example when asked to clean up what they remember.

### Dynamic multi-model switching & memory coordination
- **Model Broker (`shiel/runtime/`):** Added a central multi-model registry (`models.json` with automatic single-model fallback and local GGUF/Ollama discovery), heterogeneous engine adapters (`llama-server` Router Mode with `--no-models-autoload`, plus standalone `llama`, `Strata`, `Basalt`, `Radiance`, and external endpoints), and a turn-level lease scheduler with anti-thrashing batching, pinned small-model co-residency, and task aliases (`shiel:default`, `shiel:fast`, `shiel:code`, `shiel:vision`).
- **Cross-platform memory & swap hot-swapping (`shiel/runtime/memctl.py`):** Enforces `--load-mode mmap` (disallowing `mlock` on switchable models) so weights stay warm in OS file caches; adds macOS Metal wired-memory pressure guards, Linux cgroup v2 `memory.reclaim` / anonymous-only `process_madvise(MADV_PAGEOUT)` / `zram` detection / NVIDIA R570+ `cuda-checkpoint` suspend-resume, and strict dedicated-VRAM admission on Windows to avoid WDDM spillover. Automatically gates off disk KV slot restore on hybrid SSM/recurrent models while enabling LRU slot caching on full-attention models.
- **LLM ↔ Image Generation GPU yielding (`shiel/image/imagegen.py`):** Image jobs acquire batched GPU leases from the Model Broker, running co-resident when memory fits or cleanly pausing/yielding the LLM when contended, immediately freeing ComfyUI/MLX when an LLM turn is queued, and supporting on-demand idle reclamation via `/api/internal/image/reclaim`.
- **Multi-model Chat, Code & Admin UI:** Added per-chat model selection (`#modelPill` composer menu when multiple models exist, live swap status in `#chatTitleBusy`), model-aware context windows and fast-model helper routing, authenticated `probe_slots()` and optional per-role `role_models` for Code subagents, live `AcpAdapter.set_model()` without restarting sandboxes, and a *Loaded models & hot-swap* panel in Admin → System.
- **Fix: an outside model server no longer fails every request.** A model served by a server Shiel didn't start (launchd/systemd `llama-server`, Ollama) was charged an estimated size, so memory admission could answer each turn with `503 … cannot fit in memory`. It now counts as zero unless `models.json` sets an estimate.
- **Fix: loaded models are no longer counted twice.** Admission added loaded models' estimates on top of measured memory that already included them, so models and image jobs that fit side by side were refused or swapped out.

## [0.1.0-beta.2] - 2026-12-07

The Unfiltered adapter downloads, Linux setup bundles its own runtimes and picks the fastest engine, and
the macOS desktop app's top bar can be dragged.

### Downloads

| Platform | File |
|---|---|
| macOS (Apple Silicon) | `Shiel_0.1.0-beta.2_aarch64.dmg` |
| Windows (64-bit) | `Shiel_0.1.0-beta.2_x64-setup.exe` (or the `.msi`) |
| Linux (Debian, Ubuntu) | `Shiel_0.1.0-beta.2_amd64.deb` |
| Command line (macOS, Linux) | `curl -fsSL https://github.com/shiel-app/shiel-app/releases/download/v0.1.0-beta.2/install.sh \| bash` |
| Command line (Windows) | `irm https://github.com/shiel-app/shiel-app/releases/download/v0.1.0-beta.2/install.ps1 \| iex` |

The install notes for beta.1 below still apply: the macOS build is not notarized (open it once, then
**System Settings → Privacy & Security → Open Anyway**), and Windows SmartScreen needs **More info → Run
anyway**. `SHA256SUMS.txt` lists the checksum of every file.

### Setup wizard

- **The Unfiltered adapter now downloads.** Qwen4 35B uses OpenUncensored's
  [Qwen4-35B-A3B-Uncensored-LoRA](https://huggingface.co/OpenUncensored/Qwen4-35B-A3B-Uncensored-LoRA)
  (138 MB, Apache 2.0). It is published as a PEFT adapter, which llama.cpp can't load, so setup converts it
  to GGUF after downloading (`lora_gguf.py`, no extra packages).

### Linux

- **Setup needs no system Node, CUDA Toolkit or `/opt/rocm`:** it bundles Node.js 22 LTS (checksum
  verified), the CUDA 12/13 runtimes and ROCm user-space libraries, without `sudo`.
- **Setup benchmarks the engines that fit your GPU** and keeps the fastest: llama.cpp (CUDA, ROCm or
  Vulkan), Strata, Basalt on NVIDIA Blackwell and Radiance on AMD, each with its own model format.
  `shiel bench` runs it again.
- Fixed finding llama.cpp's Linux CUDA, ROCm and Vulkan downloads.

### Desktop

- macOS: drag the window by its top bar.

### Changed

- The server's library modules now live in a `shiel/` package, grouped into `accounts`, `chat`, `code`,
  `image`, `importers`, `mcp` and `ops`. The entry points and the files the desktop wizard bundles
  (`server.py`, `api_proxy.py`, `setup_*.py`, `shielctl.py`, `hostos.py`, ...) stay at the repo root, so
  installs, service units and the desktop app are unchanged. `auth.py` and `api_keys.py` command lines are
  now `python -m shiel.accounts.auth` and `python -m shiel.accounts.api_keys`.
- `LINUX_FIXES.md` moved to `docs/linux-fixes.md`.

## [0.1.0-beta.1] - 2026-12-07

The first public beta of Shiel (previously developed under the name Frith): a private, self-hosted AI
workspace for a local model, with Chat, Image and Code in one app.

### Downloads

| Platform | File |
|---|---|
| macOS (Apple Silicon) | `Shiel_0.1.0-beta.1_aarch64.dmg` |
| Windows (64-bit) | `Shiel_0.1.0-beta.1_x64-setup.exe` (or the `.msi`) |
| Linux (Debian, Ubuntu) | `Shiel_0.1.0-beta.1_amd64.deb` |
| Command line (macOS, Linux) | `curl -fsSL https://github.com/shiel-app/shiel-app/releases/download/v0.1.0-beta.1/install.sh \| bash` |
| Command line (Windows) | `irm https://github.com/shiel-app/shiel-app/releases/download/v0.1.0-beta.1/install.ps1 \| iex` |

The desktop app and the installers attached here install this release's server code (`v0.1.0-beta.1`),
not the latest `main`.

`SHA256SUMS.txt` lists the checksum of every file.

### Before you install

- **macOS:** this beta is not notarized by Apple, so macOS says it can't verify Shiel. Drag Shiel to
  Applications and open it once, then go to **System Settings → Privacy & Security** and click
  **Open Anyway**. Or run `xattr -dr com.apple.quarantine /Applications/Shiel.app` once.
- **Windows:** the installer is not code-signed, so SmartScreen may warn. Choose **More info → Run anyway**.
- **Linux:** `sudo apt install ./Shiel_0.1.0-beta.1_amd64.deb`.
- **Intel Macs** are not supported by the desktop build; use the command line install.

### What's in it

- **Chat** with a local model through llama.cpp's `llama-server`: replies run as server-side jobs that
  survive closed tabs, web search and page reading, uploads, profiles with their own instructions and
  memories, long-chat compaction (older turns folded into a summary), an Archive, and push notifications.
- **Image** generation through Draw Things, ComfyUI or MLX, with a gallery and Civitai LoRAs.
- **Code**: a coding agent (Qwen Code and other agent-protocol agents) on your own project folders, with
  per-tool approval, subagents, rewind, a branch picker and a sandbox on Linux.
- **Connectors**: remote MCP servers, skills and Claude plugins per account, with OAuth sign-in.
- **Accounts** with built-in sign-in (or Cloudflare Access), per-account API keys and an admin dashboard.
- **Shiel Desktop** (Tauri): a small native app with a first-run setup wizard that checks your computer,
  picks a model that fits your memory and installs everything, plus offline reading and search of your
  chats and Code history.
- The app reports its version: Settings → Data, `/api/config`, `shiel --version` and the server's
  start-up line.

### Setup wizard

- **Express picks a model by quality.** It walks the models from best to smallest and takes the first that
  fits at Q4_K_M or better, shrinking context before stepping down: 16–24 GB get Qwen3 8B, 32–36 GB get
  Qwen3 30B, 48 GB+ get Qwen4 35B. A computer too small for any local model (8 GB Macs) gets a clear
  message pointing to Ollama or another server instead of a plan that fails.
- **ComfyUI installs download the image models** (WAI-Illustrious, FLUX.2 klein and their VAE / text
  encoders) into `~/ComfyUI-Shared/models`, with checksums where published. Gated FLUX weights need a
  Hugging Face token and the licence accepted on the `FLUX.2-klein-9b-fp8` page; the step says so.
- **Code mode configures Qwen Code**: `~/.config/qwen-code/settings.json` gets a provider for your model
  (merged into an existing file), and the subagent roles.
- **A custom SearXNG address is saved** (`searxng_url` in `webui.json`) and used by web search.
- A custom ComfyUI address is saved where Image mode reads it; choosing Tailscale turns on built-in
  sign-in with your tailnet address; Linux services keep running after you log out.
- Qwen4 35B downloads from a mirror of the same model when the official repository isn't available.
- The "Unfiltered adapter" step only appears for models with a downloadable adapter (none yet), and new
  accounts get the Unfiltered profile only while llama-server has an adapter loaded.

### Updating and uninstalling

- Re-running `install.sh` / `install.ps1` updates an existing install, git or archive, to
  `SHIEL_REPO_BRANCH` (a branch or tag), keeping `venv/`, `models/`, `data/` and other runtime folders.
- `shiel update [--check] [--beta] [--version vX]` installs a newer release; `shiel uninstall
  [--dry-run] [--keep-config] [--yes]` removes services, the `shiel` command and the app (Qwen Code and
  ComfyUI only when Shiel installed them).
- Settings → Data has a **Check for updates** link (asks GitHub only when you click it).

### Hardened for the beta

- With no sign-in configured, the server answers only this computer: requests with a foreign `Host`
  (DNS rebinding) or proxy/tunnel forwarding headers are refused. Turn on built-in sign-in to reach it
  from elsewhere, or list extra names in `"allowed_hosts"`.
- The model is not offered image tools on a computer with no image model, and Image mode explains how to
  add one instead of showing an error.
- Shiel does not write Qwen Code's subagent files on a computer without Qwen Code.
- The setup wizard shows a clear message when its service can't be reached, instead of a preview with
  sample data.
- **Windows:** the server starts (an import that only exists on macOS and Linux was loaded at start-up).
- `shiel status` and `shiel open` see a running app when sign-in is on, and use the port from
  `webui.json`; `shiel open` does not start a second copy. `shiel start` (without system services, as on
  Windows) also restarts the model API proxy.

### Known limitations

- Beta software: back up `~/.config/shiel` and the app's `data/` folder before upgrading.
- The desktop builds are not notarized or code-signed (see above).
