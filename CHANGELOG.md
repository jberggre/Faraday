# Changelog

## Unreleased

### Plans shared between providers

- Off until a test with real helpers passes; `FARADAY_PLANS=1` turns it on. One task is split into parts; parts that don't need each other run at the same time,
  shared between Claude Code and Antigravity, and each build is checked by the other.
- A build part counts as done only when its changes are in the folder. A stopped plan can retry the unfinished parts.
Security, from an outside review: a server started by a command can no longer take a port that Faraday or a model engine uses. A plugin now sees only system folders, its own package and what its command names, not other disks. The key is read from an address only by the event stream, is compared in constant time, and the page allows no inline script. Damaged copies of the keys file are hidden from sandboxes and removed after 30 days.

Faraday reads PDF, Word and Excel files in a project, in parts when they are long, and finds words inside them. It makes and changes Word and Excel files after the usual approval, with undo. It never runs macros or follows what a file points to, and it writes no formula that reaches outside the file.

Security: private chats and projects no longer reach online models through a remote or cloud Ollama model, a later turn, an outer project, a subagent, a Library document or a remembered fact. Passwords are refused in more wordings and in reminders. The data folder is closed to other accounts. A yes to a shell command is kept for one chat, not the project. Approval cards strip hidden text-direction characters and say when a preview is cut.

- A job that changed code without testing it, or whose last test failed, now says so under the answer. Listing or reading files no longer counts as a test.
- The model is told today's date, so it no longer guesses it.
- A job that runs out of steps has a Continue button, and replies and code blocks have copy buttons.
- The Library page says that matching documents can go to online models after the privacy checks.
- A chat that must stay on this computer says why nothing can answer when the chosen model runs elsewhere.
- Security: private and "This computer only" text can no longer reach online models, a password is refused before it is kept, and an approval for a command lasts only for that chat.
- Linking Claude Code and Antigravity: a harmless warning no longer fails the check, the waiting card says where to paste a code, and a closed sign-in window is noticed.
- Security: a paired device can no longer get past its limits with an unusual address, such as a doubled slash.
- A model on your computer can search your earlier chats when you refer to one. Private chats, chats that read your files, mail or calendar, and deleted chats are left out, and online models, scheduled jobs and helpers never get the search.
- Faraday itself now warns when a reply draft goes to a different address from the sender.
- A calendar address on the internet can no longer redirect Faraday to a service on this computer.
- A sender name written to look like an address can no longer choose where a reply draft goes.
- A crafted calendar can no longer freeze Faraday while it is read.
- A crafted HTML mail can no longer freeze Faraday while it is read.
- A mission or loop no longer keeps the words of a turn that read mail in its own record, which disconnecting does not erase.
- A chat that carried on from a mail chat stays limited to reading and drafting after the first chat is deleted.
- The helper no longer makes ideas from a chat that has read mail or calendar entries.
- The helper no longer offers a reminder for a date that a newer saved fact replaced.
- Going back to an older version with its copy of chats and settings no longer lets a removed phone in again, or turns phone access back on.
- README and the Connect page now say that undo covers files a run writes or edits, not what commands change.
- A chat that is already working refuses a second request until it ends or is stopped.
- Faraday now keeps its data folder and database readable by your account only, and says so plainly when it cannot write there.
- Unknown access or route values and a title that is not text are refused, and a refused path says whether it is a protected path or a place where keys are kept.
- The command line refuses a bad --port and an unknown option, says what a job needs, and a refused work run leaves no empty chat.
- Escape closes dialogs, and New session opens the empty chat that is already there.
- The page no longer shows work as running after Faraday stops, and a step waiting for approval says so.
- Stop at the first project-rules question now ends the run instead of bringing up a second question.
- faraday stop and status find a running Faraday even when control.json is damaged.
- Very long command output says how many lines were not kept and counts lines from the true start.
- A job or loop schedule with a bad time, kind or number is refused with the reason instead of running at a made-up time.
- Asking for something every week or day no longer also makes a one-off task, and the same task is not set up twice in one run.
- A scheduled job that comes due during a model benchmark now runs when the benchmark ends instead of being dropped.
- Turning on Full access no longer saves it for other tabs, and a tab whose saved default is Full says so and offers the phrase box.
- A setting or model changed from the command line is picked up by the running app instead of being undone by its next save.
- A model reply can take as long as the time limit you set, past 300 seconds, and a reply that runs out of time says it timed out.
- A finished answer given near the step limit is kept, marked as not tested, instead of being lost to the request to run a check.
- File search and the file list now say when they skipped files or stopped early, so "No matches" is not read as "not there".
- A damaged settings file is kept aside instead of being replaced, and Faraday says so. After a damaged faraday.json every project stays on this computer until you save your privacy settings again.
- "Remember my password is..." is refused before the approval card, and the refused text is not written to events, approvals or the activity log. What you typed stays in the chat.
- Deleting a private chat now also removes its activity-log lines, and rewrites the database, its log, the safety copies and backups made by hand so its text is not left in them.
- A correct answer that mentions images is no longer replaced by "No new picture was made". The note is only added under a claim of a made picture, and only when picture making is on.
- Security: every tool that reads files now skips sign-in, key and token files, and a paired device can no longer pair or remove other devices.
- The helper now finishes some work itself: reminders from dates it finds, tidying Downloads (can be undone), one list of what is open in your files, and short messages checked against the file. Downloads is off until you turn it on. Two "No thanks" in a row stop that kind for a month.
- A read of a data file (CSV, TSV, JSON, log) says that the line numbers are not in the file. A small model took them for data and wrote scripts that failed.
- A command that succeeds without any output now says that it printed nothing, so a small model changes something instead of running it again.
- The model check has a harder set of 14 jobs: `--set hard`.
- Security: helper sign-ins stay out of reach of tools, commands and helpers in a project that holds your home folder, and sign-in addresses are not kept in saved text.
- Mail and calendar, read only: connect them on the Connect page (app password and calendar address), then ask what is on tomorrow or what needs a reply. Only local models see them. Reply drafts wait in the outbox for you to send. A chat that has read them does not run, change, send, remember or schedule anything.
- Your phone: pair it by scanning a code under Connect, then chat, watch, stop and approve from it over your own Tailscale network. Off until turned on. A paired device's key now reaches only the phone screens, and this computer's own key is refused from any other name.
- `faraday update` installs a newer published release after you say yes, and `faraday update back` returns to the one before. Settings shows when one is ready.
- Setup, "What to try": a built-in list of models from known makers with sizes, licenses and one recommendation. The Hugging Face search behind it now offers only models from known makers.
- Allowances: a share left is shown only when use was counted or the service reported it. Services that are not connected are listed apart, with no bar.
- Today names the model that answers instead of counting routes, and Paired devices no longer says Tailscale is ready.
- Menus stay inside the window at every width and zoom.
- Writing a letter or a single page no longer makes the model talk about tests, and its first answer is kept.
- A full answer is no longer replaced when it merely sounds like a promise to act.
- A web search that the search site blocks now says so and what to do, instead of reporting no results. A tool called by a wrong name is answered with the closest one the chat may use. The card for typing on a website says whether Enter is pressed.
- Desktop notices for a waiting approval or question, a new suggestion or draft, and a long or scheduled job that ends.
- The first start on Linux offers to start Faraday when you log in (`faraday autostart add` or `remove`).
- A safety copy of chats and settings is kept for each of the last five days.
- In a chat you can say "remember that...", "remind me..." or "every Monday...". Faraday asks before it keeps anything, shows due reminders at the top of the page, and you can delete them on the Library and Automate pages. Memory search now matches word by word. What a chat with a local model remembers stays with local models until you share it on the Library page.
- Security: a data folder moved under a system folder such as /opt stays hidden from commands.
- A new install starts in its own folder, `~/Faraday`, with examples for everyday jobs. Someone already using Faraday keeps their workspaces.
- Setup offers Claude Code and Antigravity only, and lists of outside apps show what is on this computer.
- Claude Code and Antigravity each have one button that installs (from the maker's own installer, shown first), signs you in through the maker's own window and checks it. The check stops in seconds when a sign-in is needed, can be cancelled, and no sign-in address or code is kept.
- AMD graphics memory is read on Linux, and Intel and Apple graphics are named instead of "no graphics card".
- Security: the project idea scan, and "Use it" on a code draft, no longer run programs that a command planted in git settings. Commands cannot rewrite git settings through a link to the project or move Faraday's data folder, and merging a lane never writes through a link.
- Security: when a project folder holds Faraday's data folder (such as your home folder), Faraday's key, records and settings stay out of reach of its tools, commands and helpers.
- The Pictures card can take your own ComfyUI workflow, shows any added nodes for your yes, and makes a test picture.
- An empty folder is now listed as empty, and a repeated identical call is told what to do before the run is stopped.
- Faraday can use websites in its own browser, and make pictures with ComfyUI on this computer. Both are off until turned on in Connect, under Websites and pictures.
- Faraday waits for ComfyUI renders before calling a local model.
- `npm run model-check -- --model NAME` scores a local model on 24 made-up jobs with automatic checks (docs/model-check.md).


- A file written without a name is asked for again, then given a new name that you approve. A command that fails for want of network says how to run it with network.
- Commands run only in a working sandbox. A command or plugin with network access reaches public HTTPS addresses only. `.faraday/rules.md` is asked about before use. Files that are not UTF-8 are left unchanged.
- Privacy checks are on for new installs again. An owner whose checks an earlier update switched off gets them back, with a note on the Today page.
- The first start on Linux offers an "Open Faraday" entry for the apps menu.
- web_fetch can read a long page in parts and find a word in it. A command that names a sign-in or key file is refused.
- Security: the page checker (browser_check) lets a page load only from this computer, never from Faraday's or a model engine's port, and says what it blocked.
- Security: nothing Faraday starts can be given the key that controls Faraday. Claude Code and Antigravity run with no network of their own, only a way out to public HTTPS addresses. Other helpers, and any helper where the sandbox does not work, are not run.
- A run that is too big for the local model can be handed to Claude Code or Antigravity, after a yes.
- web_fetch follows redirects, reads PDFs, and refuses this computer and the local network at the moment it connects. A project's AGENTS.md or CLAUDE.md can be used as working notes, after a yes.
- What a plugin (MCP server) returns now stays on this computer. The owner can mark a plugin public in Connect. Chats that used a plugin earlier are treated as private.
- Files can be attached to a chat: text, PDF, Word and, for models that can see, PNG and JPEG pictures. Drop, paste or pick them in the message box. They stay on this computer and only go to local models.

## 2.0.0-beta.1

A new program, written in TypeScript. It replaces the Python version (0.1 and 0.2), which is kept in the `python-version` branch. Settings and data of the old version are not used.
