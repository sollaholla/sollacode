# Shared Backend

Turn on **Settings → General → Shared Backend** to apply one set of choices per provider to all new and existing chats. In the native mobile app, open **Shared Backend** in Settings and choose the environment. The settings apply to all devices connected to that environment.

## Choose an account, model and effort

Each provider starts with its main available account, its default model and **High** effort where supported. If there’s no main account or default model, Solla uses the first available one. You can change **Account**, **Model** and **Effort** directly in the provider’s section. Models without effort controls show **Not supported**.

Tap the provider icon in a chat to see the provider, model and account for the next turn. You can switch providers here when the chat allows it. Change shared choices in Settings. For example, changing the Codex model affects all Codex chats and leaves Claude chats alone.

Changing Shared Backend moves active chats whose account, model or effort needs to change. Solla interrupts the affected turn and asks its replacement to recover the conversation, check completed work and continue. The chat keeps its own history. Idle chats use the new choice on their next message.

The provider menu shows **Shared mode active** once the server confirms the current turn. While a switch is pending, the menu identifies the choices for the next turn. The status line tells you if the chat is waiting for background work, a question or an approval. Model restrictions still apply. A disabled provider must be enabled or changed before its chats can run.

Reset a provider to use its defaults again. Turning off Shared Backend restores each chat’s own settings and keeps your shared choices for later. Each chat retains its own history, permissions, tools and working directory.

## Limit simultaneous turns

Open **Turn limits** to manage the number of turns each account can run at once.

- Choose a default from 1 to 32 simultaneous turns. The initial limit is 4 per account.
- Choose a different limit for an account, or select **Default** to follow the environment setting again.
- Turn off **Shared Backend** to restore individual choices and remove the limit. Your saved limits remain available.

When all slots are busy, new turns wait in arrival order. **Queued** means the message is still waiting. Once a provider confirms delivery, the chat can show **Received by Codex · Working** while the turn runs.

Raising a limit lets more turns start immediately. Lowering it lets current work finish. The count beside an account covers running turns in chats visible on this device. Other work on the environment can also occupy slots.

After upgrading, a chat that previously ran through a shared conversation may start a new provider session. Solla supplies a bounded history from that chat on its first turn. The transcript stays in the chat. Sharing capacity does not guarantee lower token usage.
