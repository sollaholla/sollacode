# Shared Backend

Use **Settings → General → Shared Backend** to limit how many chats can run at once on each provider instance. On mobile, open **Shared Backend** in Settings and choose the environment you want to change. Devices connected to that environment use the same limits.

- Turn on **Shared Backend** and choose a default from 1 to 32 simultaneous turns. The initial limit is 4 per instance.
- Choose a different limit for a provider account, or select **Default** to follow the environment setting again.
- Turn off **Shared Backend** to let waiting turns proceed and remove the limit. Your saved limits remain available.

When all slots are busy, new turns wait in arrival order. Raising a limit lets more turns start immediately. Lowering it lets current work finish. The count beside a provider covers running turns in chats visible on this device. Other work on the environment can also occupy slots.

You can still answer questions, approve tools, steer a running turn or stop it. Each chat keeps its own model, effort, working directory, permissions, history and tools. Use the [composer](./composer.md#apply-staged-chat-settings) to change one chat or chat assignments to change several.

After upgrading, a chat that previously ran through a shared conversation may start a new provider session. Solla supplies a bounded history from that chat on its first turn. The transcript stays in the chat. Sharing capacity does not guarantee lower token usage.
