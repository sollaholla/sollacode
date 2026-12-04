# Paused threads

Solla Code runs the model you picked. It never moves a thread to another model or provider on its own, and it never slows your work down to save usage. An agent you run can move a chat to another model when you ask it to, and that chat then says which chat moved it and why; see [provider usage](./provider-usage.md#agents-can-read-usage-and-move-chats).

When a provider stops a turn, the thread pauses instead of showing an error. That covers running out of usage or credits, a refused request such as a 403, a model that is gone, and an outage. A short outage is retried quietly for about two minutes first. Requests that cannot work, such as a usage limit, pause straight away.

The pause card sits above the composer and says what stopped, in one line. Nothing is lost. Choose one:

- **Resume** carries on with the same model. If your last message never reached the provider, Resume sends it.
- **Switch model** resumes on another model. On web and desktop each one shows how much usage is known to be left, with the most room first, and a model known to be spent is not offered.
- **Switch account** resumes on another signed-in account of the same provider, or signs this provider in to a different account. On the phone app this opens Settings. For Claude it opens the same account list as the composer's account button, with each login's usage, so you can pick one, sign one in, or add one. The **Switch account** button on the Claude usage card shows that list too.

Antigravity reports included model quota and paid AI credits separately. Its usage pill shows how much of the included quota has been used. When Antigravity refuses a turn because quota or credits ran out, Solla Code pauses the chat and offers a model switch. **Switch user** signs out of Antigravity on the computer hosting the chat and opens Google sign-in. Antigravity uses one local login shared by its app and CLI. Switching users there replaces that login.

Antigravity's third-party model quota warning also pauses the chat. **Details** shows the
reset countdown the provider reported.

## Other chats that stopped too

When other chats stopped on the same model, **Resume** brings them all back, on a computer and on a phone, the same way switching account does. Before 0.1.842 it asked which ones first.

**Switch account** moves every other chat stopped on that same exhausted account automatically, without asking: a new account fixes all of them, so they shouldn't each wait for you. Signing the provider in to a different account works the same way. If other chats are paused on a usage limit on different providers or connected computers, Solla offers to switch them too.

Chats come back one at a time, each once the last has actually replied. That reply is the proof there's room, so if the provider refuses again the run stops and the rest stay paused instead of all failing together. You can stop a run from the notice it shows, or by stopping any chat in it.

When you switch models — from **Switch model** on the pause card, or by picking another model in the composer and resuming, applying, or sending — and any other chats are paused on a usage or credit limit (including chats that paused hours earlier or on other connected computers that support the target model), Solla asks whether to switch and resume those usage-locked chats too. Every listed chat starts selected so moving all of them takes one click, or you can uncheck any you want to leave paused. This works on web, desktop, and mobile.

**Details** shows the provider's own words and offers **Reset session**. Sending a new message also clears the pause.

Paused threads show **Paused** in the sidebar and thread list.

A provider that needs you to sign in again keeps its own sign-in prompt instead of this card.
