# Chat provider assignments

Find **Chat assignments** at the bottom of **Settings → Providers** on web and desktop. Choose a connected computer if you have more than one, then find a chat by title. The table loads more chats as you scroll, and its headers sort by chat, status, provider, account, model, or effort. Hover or focus a truncated title to reveal it. Select the title to open its chat menu.

Use the controls on a row to change that chat. The header checkbox selects all matching chats, including those farther down the list. The bulk controls let you choose a provider, account, specific model, and effort together. Leave any field at its default to use the current assignment where compatible. **Apply** saves the selected settings for each compatible chat and shows how many it will update when only some qualify.

A chat that is working when you apply a new assignment moves to it right away: its running turn stops and the chat carries on with the new provider, model, and effort, the same as changing the model in the chat and pressing **Apply**. If that chat has background work running, the move waits for it to finish. Open the chat to send it now or cancel it.

A chat that is paused on a usage limit or stopped on a resumable provider failure resumes automatically with the updated provider, account, model, and effort—one at a time, stopping if the provider refuses again. Use **Stop resuming** next to the status line to cancel the remaining queue; chats already updated keep their new assignment.

A chat that is cleanly stopped or idle is only changed. It is never started, and uses the new assignment the next time it runs.

The line under the table says how many chats were updated, how many working chats are switching, and how many paused chats are resuming. A connected computer running an older version of Solla Code only saves the assignment for working chats; they pick it up on their next turn.
