import type { PreviewAccountPrompt } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { remoteSavedLogins } from "./remoteFramePageState";

it("publishes one-time choices with distinguishable masked account hints only on the matching origin", () => {
  const prompts: PreviewAccountPrompt[] = [
    {
      kind: "fill-saved",
      id: "parent",
      credentialId: "vault-id",
      origin: "https://example.com",
      username: "work@example.com",
      choices: [
        { promptId: "choice-work", credentialId: "vault-work", username: "work@example.com" },
        {
          promptId: "choice-personal",
          credentialId: "vault-personal",
          username: "person@example.com",
        },
      ],
    },
  ];
  expect(remoteSavedLogins(prompts, "https://example.com/signin")).toEqual([
    { promptId: "choice-work", accountHint: "wo…k@ex… (1)" },
    { promptId: "choice-personal", accountHint: "pe…n@ex… (2)" },
  ]);
  expect(remoteSavedLogins(prompts, "https://sub.example.com/signin")).toEqual([]);
});

it("includes safe labels and masked domain prefixes so same-prefix accounts stay distinguishable without leaking emails", () => {
  const prompts: PreviewAccountPrompt[] = [
    {
      kind: "fill-saved",
      id: "parent",
      credentialId: "vault-1",
      origin: "https://accounts.example.com",
      username: "alex.smith@gmail.test",
      choices: [
        {
          promptId: "choice-1",
          credentialId: "vault-1",
          label: "Personal",
          username: "alex.smith@gmail.test",
        },
        {
          promptId: "choice-2",
          credentialId: "vault-2",
          label: "Work",
          username: "alex.jones@acme.test",
        },
        {
          promptId: "choice-3",
          credentialId: "vault-3",
          label: "accounts.example.com",
          username: "alex@beta.test",
        },
      ],
    },
  ];
  const logins = remoteSavedLogins(prompts, "https://accounts.example.com/v3/signin");
  expect(logins).toEqual([
    { promptId: "choice-1", accountHint: "Personal · al…h@gm…" },
    { promptId: "choice-2", accountHint: "Work · al…s@ac…" },
    { promptId: "choice-3", accountHint: "al…x@be… (3)" },
  ]);
  for (const login of logins) {
    expect(login.accountHint).not.toContain("gmail.test");
    expect(login.accountHint).not.toContain("acme.test");
    expect(login.accountHint).not.toContain("beta.test");
  }
});
