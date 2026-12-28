# Security policy

## Reporting a vulnerability

Please report it privately through GitHub: open the repository's **Security**
tab and choose **Report a vulnerability** (private vulnerability reporting).
Do not open a public issue for a security problem.

Include what you ran, what you expected, what happened, and the version
(`faraday --version`). You should get an acknowledgement within a week.

## What Faraday protects, and what it does not

Faraday runs an AI agent on your machine, so the threat model is mostly about
what that agent can do:

- By default, Faraday asks before it changes a file, runs a command or uses the
  network. You can allow more; some actions always ask.
- A command or plugin with network access reaches public HTTPS addresses only,
  plus any single address you allow a plugin.
- Commands run in a bubblewrap sandbox once it has passed a test on your computer
  (`faraday doctor` says whether it has). Without it, no command is run and no
  plugin or helper is started.
- Claude Code and Antigravity are the only coding tools Faraday runs. They work
  on a copy of the project in a sandbox that shows them the copy, installed
  programs and their own sign-in folders, and reaches only public HTTPS sites.
  They can change their own settings. The hand-off to Claude Code has been tried
  with a real account and works; the one to Antigravity has not been.
- A server that a command starts is offered to this computer on the same port,
  except on ports Faraday or a model engine is expected on. It can still take any
  other free port, so don't trust what answers on a port you didn't start.
- API keys you save are kept unencrypted in `secrets.json` in the data folder,
  readable only by your account. A damaged copy is kept for 30 days.
- A plugin can read the system's programs and settings (`/usr`, `/etc`, `/opt`),
  its own package, and the files and folders named in its command. Approval
  covers the command and its path, not the contents of the program.
- The page and API listen on loopback and need a key. Commands inside the sandbox
  can't read it. Other programs that run under your account can.
- A command in the sandbox can read the project's git history, so a secret that
  was committed once is still readable after the file is deleted. Change it.
- Writing a startup file such as `.bashrc` with Faraday's file tools is always
  asked. A command can still change one if the project is your home folder.
- Phone access is off until you turn it on. Faraday still listens on this
  computer only; `tailscale serve` passes your own network's requests to it.
  Faraday refuses Funnel, requests with no Tailscale login, and this computer's
  own key from any other device.
- What you ask from a paired phone works in that chat's project folder. Reading
  anything else needs a yes at the computer. The phone can still read your chats,
  including what they already quote from your files.
- A paired phone can chat, see what is running, stop it, and allow one waiting
  step once, or deny it. It cannot change settings, projects or permissions, or
  allow anything outside the project, anything that sends work online, or a
  task that runs later. Someone holding your unlocked phone
  can do what the phone can, until you remove it under Connect. Removing it also stops what it started.
- MCP servers you add are programs you chose to trust.
- Mail and calendar invitations are written by strangers. Faraday connects to
  read only, and a chat that has read any refuses every tool that runs,
  changes, sends, remembers or schedules. A model can still be misled in what it
  tells you or what it writes in a draft: read a draft, and its address, before
  you send it. The app password and calendar address are kept in the system
  keyring, which other programs under your account can ask for.
- Anything an agent reads from the web or a repository is untrusted input.

Give keys to Faraday in Connect or as environment variables. Don't put them in a
project's files: commands in that project can read them.
