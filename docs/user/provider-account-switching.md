# Switching provider accounts

Use the account control by the chat composer or the usage chips above a Vibe board to switch
accounts on the environment that owns the chat or board. **Switch account** opens the provider's
account list, or the Deep Code saved-key dialog. For providers with one login, the list also shows
the [accounts used before](#providers-with-one-login), and its **Switch user** button asks for
confirmation before signing out (choose **Cancel** to keep the current login or **Sign out
and continue** to replace it). When a host reports a credential file that needs repair, **Repair
sign-in** opens a confirmation (**Repair and sign in**) to replace the saved credential and start
a fresh sign-in.

When you confirm a sign-out, Solla Code signs out in the background, starts the provider's browser
login, and shows its status in the app. The provider CLI opens the browser itself, so Solla Code does not
open a duplicate browser window. If the window is missing or was closed, choose **Don't see the
browser? Open sign-in link** to reopen it. The project and thread sidebar remains available.

The panel shows **Signing out** until the provider proves the old login is gone. For Antigravity
that proof is its own signed-out login screen, and the account card switches to signed out at the
same moment, before you finish the new sign-in. If Antigravity keeps the old login, the panel
reports it within about 30 seconds and the account stays signed in, so you can try again.

Claude Code and Antigravity may ask you to copy an authentication code from the browser. When it does, the login
overlay shows a paste field and sends the code directly to the waiting provider process. The
code is not saved in account-switch state. You can cancel while authentication is pending.
If that login has already ended or the host restarted, the stale panel clears without requiring a
page refresh. **Hide** hides the panel while sign-in continues on the host; **Cancel sign-in** cancels the login.

On a phone or another computer, a login that asks for a code (Claude Code, or Antigravity on an SSH
host) finishes
on that device: choose **Open sign-in page**, sign in, and paste the code it shows
into the panel. **Open on the host instead** opens the page in the host's browser. Codex and
Antigravity on a desktop host use the host browser. Finish the login there or over remote control.
If Google requests account verification, select **Verify your Google account**, complete the check for the account you selected, then retry sign-in. If Google supplies no verification link, the dialog links to its eligibility guide.

Antigravity verifies that a new provider process sees the account before reporting success.

Remote control opens above the login panel, so you can complete browser sign-in on the host from
your phone when remote control is available and authorized. Closing remote control returns you to
the login panel.

A sign-in keeps running on the host when you reload or reconnect. Opening **Settings → Providers**
automatically rediscovers active Claude sign-ins on the primary host; for other providers, reopen
that provider's configuration card. If you hid the panel, select **Finish signing in** on that
provider's card in Settings, or open the account chooser and select **Finish signing in**.

An active turn is not interrupted. After the provider confirms the new login, Solla Code refreshes
the account status and quota information automatically. The current conversation remains selected,
and subsequent provider work uses the newly authenticated account.

Solla Code does not store provider passwords. Claude keeps a separate credential directory when
created with **Add account** or configured with a custom account folder (`CLAUDE_CONFIG_DIR`)
(otherwise sharing the default host login), Codex isolates logins when `CODEX_HOME` is configured
per instance (otherwise sharing the default host login), and single-login providers such as
Antigravity and Muse share one host-level credential store across instances on that machine.

When a provider reaches its usage or credit limit, an amber pause icon marks the affected
thread and the agent whose chat is paused. Open the chat to see the reset time when the
provider reports one, switch models or accounts, or resume.

### Providers with one login

Codex, Cursor, Grok, Antigravity and the other providers that hold one login at a time have an
account list too. The account in use comes first, with its plan and usage, and its **Switch user**,
**Sign in** or **Repair sign-in** button where Solla Code can sign that provider in. Below it are
the **past accounts** this provider was signed in to before, the most recent first. Each shows its
plan if known, when it was last signed in, and its usage as it was last read.

Past accounts are history. **Use account** is greyed out on them; hover over it, tap it or press
Enter on it to see why. To use one again, sign in to it with **Switch user**. It then becomes the
account in use, with no second entry.

- A limit whose reset time has passed says **Reset since last reading** instead of the old
  percentage. Usage of a past account is never added to the current one's, and doesn't affect usage
  warnings, paused chats or model choice.
- **Remove** (the cross) takes a past account off the list. It only forgets the saved history and
  doesn't sign anyone out. The account is listed again only if you sign in to it later and then
  switch away.
- An account is listed only if the provider said whose it was, by its email. With an API key, or a
  provider that doesn't name the account, there is nothing to list later. Accounts used before you
  moved to an API key stay listed.
- Muse and OpenCode report what one session cost, not an account's limits, so their past accounts
  say **No usage saved**.
- In **Settings → Providers**, the list is on the provider's card while that provider is turned on.

The list is kept by the computer the provider runs on, so your phone and other devices show the same
one, and it survives restarts. It holds up to 10 past accounts for each provider entry, with their
email, plan, usage and dates, in `provider-account-history.json` in that computer's Solla Code data
folder. Passwords and keys are never saved there. Accounts your browser already had usage for are
added the first time it connects to an updated computer. A computer on an older version shows only
the account in use.

### More than one Claude login

Claude can keep several subscription logins side by side. The account control beside the composer
lists every Claude login with its plan, its email (blurred until you click it), and its own usage:
the session, weekly and Fable limits Claude reports for that login. The login this chat uses is marked **Selected**. The usage strip above the composer shows only that login, so it never repeats Claude.

- **Use account** selects a signed-in login for the chat. Apply the choice or send a message
  to continue with the same history.
- **Add account** creates another login on the current host. After you sign in, the chat or
  board stages the new login for the model you were configuring. Cancelling the first sign-in
  in the view where you added the login asks the host to remove the entry. If the host cannot
  remove it, or you reload or leave that view before cancelling, use **Remove** in the
  chooser after reconnecting. If sign-in fails, choose **Try again** or use **Sign in** from the chooser.
- **Sign in** appears for signed-out logins, including the selected login. It starts a
  login with no permission to sign out an existing account.
- **Sign in to <name> with a different login** opens a confirmation that names the provider
  instance and host before you can replace its current login.
- **Manage** opens Settings → Providers on the primary environment. On a connected environment,
  use the chooser to add, select, sign in to, or remove secondary logins there.

On a Vibe board, the header chooser targets the board role using Claude (or Builder when no role
uses Claude) and names that role and the board's host before you act. A role's own chooser names
that role; select **Apply** on the role card to save the draft, while **Auto-route** and
**Release / Deploy** inside the Release dialog save directly for the project. A Deep Code key
selection applies to new work on the provider instance and host named in its dialog. In
**Settings → Providers**, the Claude card opens the same login list. Select **Open account
settings** on another signed-in login to open its provider card.

Connected hosts must support account management to start sign-in, replace a login, or edit
provider instances. If Solla Code asks you to update the host, update it before retrying. Older
clients connected to an updated host must update before replacing a signed-in account or editing provider instances.

If two logins turn out to be the same Claude account, the second one is marked "same as" the first.

Switching is always yours to make: Solla Code does not move a chat between logins by itself.

Each login has its own folder under `~/.claude-accounts`, holding its credentials and account
state. Conversations, settings, skills, and plugins are shared with your main Claude folder, so a chat
continues with its full history on the other login. The prompt cache does not carry over, so the
first message after a switch costs more. Sonnet and Haiku 5.5 sign their thinking per account, so a
chat with that history may need to compact or restart on the new login. MCP servers you added at
Claude's user scope stay with the main login. Removing a login leaves its folder on disk. A newly added login gets its own credential folder.

Phones can pick any login from the model picker and use the same account control in the browser.

#### Shared instructions and settings files

`CLAUDE.md`, `settings.json`, `settings.local.json` and `keybindings.json` belong to your main Claude
folder (usually `~/.claude`), and every login uses them. How they get into a login's folder depends on
the system:

- **macOS and Linux:** the login's file is a link to the main one, so an edit in either place reaches
  every login. If you put a separate file there yourself, Solla Code leaves it alone.
- **Windows:** the login gets a copy, because file links need a special permission there. The copy is
  brought up to date when Solla Code starts, so edit the file in your main Claude folder. If the
  login's own copy was edited, by you, an agent, or Claude itself, Solla Code keeps it as it is and
  stops updating it.

When a login on Windows keeps its own version of a file, Solla Code tells you once on each device,
and the login's entry in the account list and in **Settings → Providers** names the file for as long
as the two differ. To share it again, copy anything you want to keep into the main file, then delete
the file from the login's folder. Solla Code puts the shared one back at its next check of that login,
or right away when you refresh the provider status in Settings.

The first start after updating to this version may name files that already differed. Nothing is
overwritten in that case. Sign-in files are never shared or copied between logins.

### Model choice across devices

Selecting a model in the composer stages it locally and shows **Apply changes**. Apply, Send, and
Resume persist that selection on the host as part of starting work with it; other connected devices
then receive the accepted settings. A picker choice alone does not change the running agent or
pretend it has already applied. Typed and voice messages use the composer's selected model.

## Refreshing Codex models

In the chat model picker, select the Codex account and use **Refresh Codex models** beside the
search field. This checks the account on the chat’s environment. A Windows chat opened on a Mac
uses the Windows catalog. Reconnecting also checks for changes.

If the check fails, choose **Retry**. The last known models may still appear during a temporary
failure. A successful check replaces discovered models with the current list from Codex and keeps
your configured custom models.
