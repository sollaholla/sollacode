# Spark

Spark is a small iPhone app for talking to your agents without the rest of Solla Code. Each agent
is a channel you text, `#team` shows everything said between your agents and you, and agents can
ring you. It connects straight to the computer running your agents; there is no Spark service in
between.

## Connect a phone

1. On the computer, open **Settings › Spark** and choose **Show pairing code**.
2. In Spark, tap **Scan code** and point the camera at it. The iPhone camera app works too: the
   code opens Spark.

The code works once, for five minutes. Spark reaches the computer at its Tailscale HTTPS address,
so the phone needs Tailscale to connect away from home. Pair Spark with each computer whose agents
you want; with more than one, the computers appear down the left edge, and the agents of the
selected one are listed beside them.

A pairing lets Spark read and write in your chats and place calls. It can't open terminals or edit
reviews.

**Settings › Spark › Phones** lists every phone Spark is on. **Remove** signs that phone out of
the computer, the same as revoking it in Settings › Connections. Removing a computer in Spark's
own settings does the same from the phone, and closes its live connection at once; if the computer
can't be reached, Spark says so: revoke the phone there in Settings › Connections.

## Channels

- **An agent's channel** shows the agent's replies and what you sent from Spark, as text bubbles:
  yours on the right, the agent's on the left. Messages you typed in Solla Code, texts relayed
  from Messages, other chats' messages and the app's own prompts stay out of it (`#team` shows
  chats talking to each other). Tool work shows as one line of status ("Running commands",
  "Editing files") while the agent works, with **Stop** beside it.
- **`#team`** gathers your posts there, your pings, and every message one chat sent another, each
  with the reply it got. A post there needs at least one `@agent`; it goes to each agent you
  mention. It shows a dot when agents have talked to each other since you last looked.
- **Ping**: type `@` in any channel and pick an agent. The message also goes to that agent's own
  chat and shows in `#team`.

A question or an approval an agent is waiting on shows above the composer with its options; your
answer goes back to the agent the same as answering it in Solla Code.

**Waiting on you**, at the top of the home list, gathers every question and approval waiting
anywhere on the computer: agents' chats and ordinary chats alike, including action approvals and
contact suggestions. Its badge counts them. Open it to step through them one at a time ("1 of 4"):
each card says who is asking and from which chat. An approval takes one tap, **Approve** or
**Deny** (denying an action approval tells the agent not to do it); a question has its options and a
box to answer. For a contact add or update suggestion, only the contact's name appears in previews
and the card header, while all personal details (phone, email, date of birth, age, address, notes)
stay blurred until you tap and confirm **Reveal**. **Skip** leaves an item for later. Agent chats
have **Open chat**; ordinary chats are answered right there. Tapping a question or approval
notification opens it here. In Agent mode a question shows its countdown to the recommended answer;
touching the card pauses it (contact suggestions always wait for you and never auto-approve).

Sending clears the box and puts the keyboard away. A message that couldn't be sent stays in the
channel with **Retry**; retrying never sends it twice. Whatever you typed and didn't send waits in
that channel's message box.

**Press and hold** a message for **Reply** (quotes it into the box), **Copy**, and, on a summarized
update, **Show full message** or **Show summary**.

**Clear chat** (on the agent's card, tap its name at the top) hides everything said so far in that
channel; **Settings › Clear all chats** does it for every channel and `#team`. Clearing only
affects this phone: nothing is deleted, and Solla Code on your computer still shows it all.

### Reading agents' messages

- Messages show inline Markdown: **bold**, _italics_, `code`, links (written out or as Markdown),
  and checkboxes. Headings and lists read as bold lines and bullets, code blocks and tables keep
  their columns in a monospaced block, and the `AGENT_STOP` signoff Agent mode ends a reply with
  never appears.
- **Referenced attachments**: when an agent's reply points at images (including animated GIFs),
  PDFs, or web URLs, Spark attaches them directly beneath the message like Messages. Images and
  animated GIFs open full screen with pinch zoom; PDFs show a page-one preview card and open inside
  Spark's built-in PDF viewer; web URLs collapse to compact rounded link cards showing the site's
  hero image when available and open inside Spark.
- **Summaries**: a long agent update that was not a reply to you (an Agent mode follow-up, a
  scheduled task, a message from another chat) shows as a short text written by a fast model.
  Press and hold it for **Show full message**. Replies to your own texts always show in full. Each
  update is summarized once, within a few seconds to a minute of the agent finishing it, and only
  while a phone is connected.
- Turn summaries off and set their length with the slider in Spark's **Settings › Summaries** or
  Solla Code's **Settings › Spark › Summaries** (the same setting); a new length applies to new
  updates. Pick the model that writes them in Solla Code. **Automatic** uses a fast model from the
  agent's own provider: your Utility AI model when it comes from that provider, otherwise Claude
  Haiku for Claude agents, OpenAI's fast model for Codex agents, and Gemini 3.8 Flash (Low) for
  Antigravity agents. Agents on other providers use the Utility AI model when it is Claude, OpenAI,
  or Antigravity, otherwise Claude Haiku.

## Calls

Tap the phone icon in an agent's channel to call it, the same call as in Solla Code: the agent
hears you and answers out loud while it works in its chat. When an agent calls you, Spark rings
with the whole reason for the call and **Decline**, **Reply** and **Answer**; the ring follows the
silent switch and the phone vibrates either way. **Reply** stops the ring and lets you tap a ready
answer or write your own, which arrives in the agent's chat as your message. Calls need the OpenAI key (or, for a Grok voice, the xAI key) in the computer's
**Settings › Orchestrator**. Each call signs its screen in afresh, and removing the phone signs it
out.

## Notifications

Push notifications are not supported for Spark yet. While Spark is open, it receives live updates
and incoming calls over its direct connection to your computer.
