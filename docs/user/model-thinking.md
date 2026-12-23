# Model thinking in the chat

Some models show their thinking as they work. Solla draws it in two ways.

- **Folded thoughts.** A model's raw working, such as Gemini's thinking through Antigravity,
  DeepSeek's reasoning in Deep Code, or Muse's reasoning, is drawn as one line, marked with a brain
  icon, that previews its first sentence. Click or tap it to read the whole thought in place, and again to
  fold it. When a thought is short enough that the whole line is already shown, it renders inline
  without an expand arrow. Raw thinking can run to thousands of words a turn, so leaving it open would bury the
  replies it leads to.
- **Open thoughts.** Anything else the model writes between tool calls reads like any other reply
  text.

The web app, on a computer or a phone, and the desktop app fold thinking the same way. A thought you open
stays open while you scroll; reloading the chat folds it again.

Antigravity's thoughts arrive as each step of the turn finishes, a second or so after the model
stops thinking, and take their place above the reply or tool calls they led to. Chats that ran
before 0.1.923 have none: Antigravity keeps its thinking in a file of its own, and Solla was not
reading it yet.

Each provider decides which of its reasoning counts as raw thinking. Providers that report no
thinking, or keep it to themselves, show none.
