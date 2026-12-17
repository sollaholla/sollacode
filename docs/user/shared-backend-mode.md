# Shared Backend

Turn on **Settings → General → Shared Backend** to choose how chats use each provider. On mobile, open **Shared Backend** in Settings and choose the environment. The settings apply to all devices connected to that environment.

## Choose an account, model and effort

Each provider starts on **Use chat settings**. Select an **Account** under a provider to reveal its **Model** picker. If the model supports **Effort**, choose it there too. For example, you can route Codex chats to one account and leave Claude chats on their individual settings.

The composer shows **Shared** and the choice for the next turn, including in open chats. Running turns keep their settings. You can still answer questions, approve tools, steer the current turn or stop it. Model restrictions still apply.

Choose **Use chat settings** to clear one provider's choice. Turning off Shared Backend restores all chats' own settings and keeps your shared choices for later. Each chat retains its own history, permissions, tools and working directory.

## Limit simultaneous turns

- Choose a default from 1 to 32 simultaneous turns. The initial limit is 4 per instance.
- Choose a different limit for a provider account, or select **Default** to follow the environment setting again.
- Turn off **Shared Backend** to let waiting turns proceed and remove the limit. Your saved limits remain available.

When all slots are busy, new turns wait in arrival order. Raising a limit lets more turns start immediately. Lowering it lets current work finish. The count beside a provider covers running turns in chats visible on this device. Other work on the environment can also occupy slots.

After upgrading, a chat that previously ran through a shared conversation may start a new provider session. Solla supplies a bounded history from that chat on its first turn. The transcript stays in the chat. Sharing capacity does not guarantee lower token usage.
