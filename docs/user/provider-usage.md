# Provider usage and resets

Enable the provider usage pill in **Settings > General** to see account-level quota information
above the composer. The same information appears on each provider in **Settings > Providers**.
On a mouse-and-keyboard desktop, hover opens the details popup and clicking away dismisses it;
it does not reopen when focus returns to the pill. Touch stays tap-to-toggle.
Refresh acts on the selected provider instance, so separate work and personal accounts keep their
own usage state.

Missing usage appears as an em dash (—) in the compact bar, including for Grok.
Usage details explain when a value is not reported.

**Activity on this device** in **Settings > Providers** shows tokens and reported costs for chats
you open here. Solla saves recent turns first. When browser storage is tight, the saved history
may be shorter, or changes may last only for this session. You can keep chatting without clearing
site data. This does not affect your provider's account limits.

Disabling Grok keeps its installation and version visible in **Settings > Providers**.
Solla checks only the CLI version while it is disabled, without starting authentication or
model discovery. The **Install** button appears only when the configured CLI cannot be found.

Solla never starts Grok's sign-in by itself. It starts the Grok CLI only when Grok has a stored
sign-in: the `~/.grok/auth.json` that `grok login` writes, or an API key such as `XAI_API_KEY`.
Without one, Settings > Providers shows **Grok CLI is not signed in. Run `grok login` and try
again.**, and Grok chats stop with the same message. Run that command in a terminal to sign in.
If Grok cannot renew a stored sign-in without you, Solla stops starting it on that sign-in until
`grok login` replaces it or Solla restarts. Earlier builds started Grok anyway, and it opened its
auth.x.ai sign-in or device-code page in your browser on every provider check.

The compact AGY chip defaults to Gemini usage. Selecting a Claude or GPT model on that AGY
instance switches its chip to the Claude and GPT pool; switching away returns it to Gemini.
Both pools remain visible in the details popup and Providers settings. A missing reading shows
as not reported rather than substituting the other pool's usage.

Claude's bars follow the limits Claude reports. Each live report lists every account-wide limit on
the account, so a limit it stops listing leaves the card and the chip right away, and one it starts
listing appears without an update to Solla Code. Accounts or older Claude versions that still have a
**Current session** limit keep that row. A usage check Claude refuses changes nothing, because it
says nothing about which limits exist.

Claude usage is one reading per account, shared by every chat and device. Solla Code reads it with
the Claude CLI's stored sign-in at most every 5 minutes, the same pace as the CLI, and a running
Claude turn updates the limits it reports in between without dropping the Fable row. **Refresh**
reads again if the last read is at least 30 seconds old. Claude limits how often usage can be read;
when it refuses, Solla Code keeps the last reading, waits 5 minutes (doubling up to 30), and says so
on the card if the reading is more than 10 minutes old.

Codex readings are stabilized before display. Account-wide quota and model-specific quota buckets
remain separate, so selecting a model with an unused quota cannot replace the account's Weekly row
with 0%. Usage within one reset cycle cannot move backward from a single report: Solla Code accepts
a scheduled reset immediately after the previous boundary passes, and accepts an earlier reset after
a second report confirms the same new boundary. A reset timestamp that keeps moving forward with the
clock is ignored. The freshness window includes scheduling headroom beyond battery-saver mode's
refresh cadence, so a healthy provider does not become stale between normal checks.

If an authenticated provider check briefly fails with a network, socket, or server error, Solla Code
keeps the last confirmed account and usage for up to two minutes and retries every 30 seconds. This
reconnect state stays out of the disruptive chat banner. A sustained outage becomes unavailable
after the grace period, while an explicit logout is shown immediately.

Codex and Grok report their scheduled quota reset time. Codex may also grant one or more earned
usage limit resets. When an earned reset is available, Solla Code shows its title and expiration
under **Usage limit resets**. Choose **Use reset**, then confirm, to redeem it for that exact Codex
account. Solla Code refreshes the provider snapshot after Codex reports the result.

Codex can also monitor a public X account (`@thsottiaux` by default) for usage reset announcements
when **Watch X feed for usage resets** is enabled under **Settings > Providers > Codex**. New
matching posts stay visible as a persistent notification across reconnects until you open the
preview lightbox or dismiss them, and the Codex settings card shows the feed's live health, last
check time, any fetch error, and a **Check now** button.

An earned reset is not spent when Codex reports that there is nothing to reset. Grok's current
terminal protocol reports the next scheduled rollover but does not expose an earned-reset consume
command, so Grok reset times are informational rather than actionable.
Use **View Grok usage and resets** to open Grok's web usage page, where reset availability that the
CLI does not expose can be reviewed.

Claude may grant a bank of usage limit resets (the CLI's `/reset-limits`). Solla Code reads the
bank with the Claude CLI's stored sign-in and shows the next redeemable reset, with the number left,
under **Usage limit resets**. A reset that is marked **Usable once you reach a usage limit** is
refused by Claude until a limit is actually hit; trying before then does not spend it. Claude only lets
the next reset in the bank be used, so only that one is listed. Solla Code never refreshes the
Claude sign-in itself, and reads the bank together with usage, so a newly granted reset can take a
few minutes to appear. If Claude cannot
confirm whether a reset went through, the redemption shows as failed; trying again reuses the same
request, so it cannot spend a second reset.

Claude readings are held per limit as well. Every Claude chat reports the account's usage as its
turns run, and two chats can report the same limit a moment apart (7% from one, 10% from another).
Within one limit period the figure shown only climbs; it falls only when the period ends or a reset
is used. For two minutes after a reset, a chat that started before it can no longer push the old
figure back up.

A reset can also be used outside Solla Code: on claude.ai, in the Claude CLI, or on a computer that
is not connected to this one. Solla Code then notices it from the account's own usage. Once two reads
in a row are at least 10 points below the figure shown, that limit falls to the new value; limits
that did not fall stay as they are. Reads are about 5 minutes apart, so this usually takes about 10
minutes, and longer while Claude refuses usage reads. A smaller drop looks the same as two chats
disagreeing, so the old figure stays until usage passes it or the period ends.

When you use a Claude reset, every computer this one is connected to (Settings → Connections, with
**Share with connected devices and agents** on) re-reads usage for the same Claude account straight away instead
of at its next scheduled read. A computer that misses this, because it is offline or runs an older
version, notices the reset by itself as described above.

Reset redemption is supported over local and remote connections. The server performs the native
provider request using the selected provider instance's credential home; reset credentials or
tokens never cross to the client.

## Deep Code account credit

Deep Code appears in the composer usage pill and **Settings > Providers** when its CLI is installed.
For a direct DeepSeek account, the server reads the official balance endpoint and displays remaining
USD/CNY credit, including granted and topped-up balances. These are credit amounts, not subscription
percentages: DeepSeek supplies neither a quota denominator nor a reset date.
The composer pill still shows the reported credit balance when it is zero or negative; API access
status remains available in the usage details.

Open **Settings > Providers > Deep Code > API-key accounts**, choose **Add key**, and supply an
account name and API key. The default endpoint is DeepSeek. Save separate names such as Personal
and Work, then choose **Use this key**. **Switch account** in chat opens the same manager. You can
rename an account, replace its key, or remove it. Changing the endpoint requires supplying a new
key. Removing the selected account, or choosing **Use CLI credentials**, returns new work to the
CLI's configured credentials.

Named accounts belong to the selected provider instance on that environment. Their keys are saved
in the server's protected secret store; settings snapshots contain only names, endpoints, and a
masked suffix. Keys are never returned to the client. The selected key overrides CLI configuration
for new Deep Code turns, newly launched Deep Code terminal panes, and balance checks. Running turns
and existing terminal panes keep the key they started with.

When using CLI credentials, the check uses the instance's `~/.deepcode/settings.json` environment
and `DEEPCODE_API_KEY` / `DEEPCODE_BASE_URL` overrides, matching the CLI. The pill represents that
instance's base account; a project's `.deepcode/settings.json` can override it for that project.
Named-key management is available in the web and desktop clients, including mobile web; other
providers continue to use their native account sign-in flows.

Use **Refresh** after configuring credentials or topping up. Automatic checks follow the same
foreground/background policy as other providers. A failed check retains the last confirmed credit
and its original timestamp, visibly marked stale. Switching credentials clears the old account's
reading. Without credentials the display links the setup to Providers settings.

Deep Code Plus and custom API endpoints have separate billing. Their CLI support remains available,
but Solla labels account usage unsupported until those services provide a supported balance API.
It does not send their credentials to DeepSeek or invent a 100% reading.

## Kimi Code plan usage

The Kimi chip shows the plan limit closest to running out. Its details list
Kimi's **Weekly** limit and each rolling window it reports (such as a
**5h limit**), each with a reset time, plus any **Extra usage** booster balance
in dollars. These are the same numbers Kimi's own `/usage` command shows. A
window in a unit Solla does not recognise is left out rather than guessed.

Solla reads the sign-in token Kimi stores in `~/.kimi-code/credentials/`
(or `KIMI_CODE_HOME`) but never refreshes it, because refreshing would race
Kimi for its single-use refresh token. Kimi's tokens last 15 minutes and Kimi
renews them while it works, so readings arrive after each Kimi turn and on
health checks soon after one. After Kimi has been idle a while, **Refresh**
keeps the last reading, marked stale, until the next Kimi turn. Signed out, or
on an API-key setup, there is no plan to read.

Available on web and desktop, and on a phone.

## Muse progress and session spend

Muse's dollar meter reports estimated session spend from model prices and token counts. It does not report the account's remaining credit balance.

If Muse's live notifications stop arriving, Solla checks the same running host's recorded events after one minute of silence and restores missing tool activity, thoughts, and assistant text. Replayed events do not charge usage twice. A failed refresh appears as a warning. New Muse turns retain a display checkpoint for restart recovery; recovered message snapshots replace their earlier partial text.

Some saved Muse sessions cannot attach a live activity stream. Solla refreshes their recorded activity every five seconds through a separate read-only connection. This routine fallback runs silently; previously saved fallback notices are also hidden from the work log. Actual provider and delivery failures remain visible. This avoids stale views in the process that owns the saved session; it does not start another model or take over the work. A completion notification must wait for missing messages to be recovered, so the final report appears before the turn settles. Final delivery has a one-minute recovery budget. If it cannot be verified, Solla finishes any bounded read already in progress and shows an explicit delivery error with a manual retry; it does not silently show success.

Solla allows up to 15 minutes without model progress, or 30 minutes while a tool is open, before stopping the owned Muse runtime after a final recovery attempt. Repeated retry notices have a five-minute budget. Waiting for an approval does not count toward these limits. A stopped turn retains its error and requires a deliberate retry instead of automatically looping.

When a provider recovers the same message into another native turn, startup resume follows the latest attempt. Follow-ups already delivered into that attempt do not cancel its recovery; newer unhandled user messages still supersede it.

Account reveal confirmation stays inside the usage popup so opening a separate dialog cannot dismiss it before the address appears. Cancel keeps it hidden; select the revealed address again to hide it.

## OpenCode session cost

The OpenCode chip shows **Cost**. Open it for the **Session cost** estimate that
OpenCode reports for the current thread. Free-model sessions can show **$0.00**
without signing in; positive costs below one cent show **$<0.01**. Missing usage
shows **—** in the chip and **not reported** in its details. Another thread's cost is never substituted.

The estimate is restored when a session resumes and updates automatically while
OpenCode runs. It is based on model pricing, so your provider's bill may differ.
OpenCode does not expose an account balance, quota percentage, or reset time through
its server API. Check your model provider for those details. In Settings, OpenCode
usage points you to the current thread's bar instead of offering an account refresh.

Available on web and desktop, and on a phone.

## Simultaneous turns

[Shared Backend](./shared-backend-mode.md) routes chats for each provider through one conversation on its selected account. Your account quota still applies.

## Agents can read usage and move chats

Agents see the same readings. Any chat can call `workspace_orchestration` with `provider_usage` to
list every provider account on this computer: whether it is `ok`, `near_limit` (75% or more used,
where the bar turns red), `exhausted` (out of credits or rate-limited, with the time it becomes
usable again), `unknown` (no reading, such as Grok's unreported figure), or `session_scoped` (Muse
and OpenCode, which report one session's spend rather than an account quota). It also gives the
percentages from the bar with their reset times, which limits apply only to some models (Claude's
Fable, Antigravity's model pools), and the models each account serves with their effort levels.

An agent can then move a chat, including a custom agent's chat, onto another account with
`set_thread_model`, naming the provider instance, model, and effort. The chat shows a line in its
timeline saying which chat moved it, to what, and why. The switch changes only the model and
effort, applies from that chat's next turn, and never stops a turn in progress; access mode and
Plan/Build/Agent mode stay as they were. The composer in that chat on web and desktop picks up the
new model too, so your next message does not send the old one back. A chat paused on a usage limit
stays paused until you resume it or send a message. The switch respects Model restrictions. To undo
it, pick the previous model in that chat, or have an agent switch it back. Chats on other connected
computers cannot be switched this way.

Agents rechecking usage trigger a fresh reading only when the last one is more than 20 minutes old,
the same age at which the bar says **Stale**.
