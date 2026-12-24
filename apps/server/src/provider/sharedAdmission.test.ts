import { MessageId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  admissionOrder,
  countPeopleInARow,
  isBackgroundTurn,
  nextTurn,
  type WaitingTurn,
} from "./sharedAdmission.ts";

interface Named extends WaitingTurn {
  readonly name: string;
}
const turn = (name: string, options: Partial<WaitingTurn> = {}): Named => ({
  name,
  background: name.startsWith("build"),
  urgent: false,
  paced: false,
  ...options,
});
const names = (turns: ReadonlyArray<Named>) => turns.map(({ name }) => name);
const limits = { active: 6, background: 1 };

describe("shared mode admission", () => {
  it("tells work Solla starts from a person's message, by the message and not the chat", () => {
    const background = (id?: string) =>
      isBackgroundTurn(id === undefined ? {} : { messageId: MessageId.make(id) });
    assert.isTrue(background("vibe:item-1:build"));
    assert.isTrue(background("vm-task:nightly"));
    assert.isTrue(background("agent-auto-resume-message:1"));
    assert.isTrue(background("startup-auto-resume-message:1"));
    // A person steering a Vibe chat, answering a question, or clearing a blocker.
    assert.isFalse(background("vibe-steer:item-1"));
    assert.isFalse(background("user-question-response:1"));
    assert.isFalse(background("blocker-resolved:1"));
    assert.isFalse(background("0b0e7f3c-8f5e-4c4c-9a6f-1f7a3f0c2d11"));
    assert.isFalse(background());
  });

  it("puts Send now first, then people, then background work, then paced work", () => {
    const waiting = [
      turn("build-paced", { paced: true }),
      turn("build-1"),
      turn("person-1"),
      turn("build-asked", { urgent: true }),
      turn("person-2"),
      turn("build-2"),
    ];
    assert.deepStrictEqual(names(admissionOrder(waiting, 0)), [
      "build-asked",
      "person-1",
      "person-2",
      "build-1",
      "build-2",
      "build-paced",
    ]);
  });

  it("gives background work a turn after three people in a row", () => {
    const waiting = [turn("person-4"), turn("person-5"), turn("build-1")];
    let inARow = 0;
    for (const name of ["person-1", "person-2", "person-3"]) {
      assert.strictEqual(admissionOrder(waiting, inARow)[0]!.name, "person-4");
      inARow = countPeopleInARow(inARow, turn(name), waiting);
    }
    assert.deepStrictEqual(names(admissionOrder(waiting, inARow)), [
      "build-1",
      "person-4",
      "person-5",
    ]);
    assert.strictEqual(countPeopleInARow(inARow, turn("build-1"), waiting), 0);
    // Work that is waiting for usage isn't owed a turn.
    assert.strictEqual(
      countPeopleInARow(2, turn("person-1"), [turn("build-1", { paced: true })]),
      0,
    );
  });

  it("never lets a turn that can't start hold up the ones behind it", () => {
    const pick = (
      waiting: ReadonlyArray<Named>,
      state: Partial<Parameters<typeof nextTurn<Named>>[0]> = {},
    ) =>
      nextTurn({ waiting, peopleInARow: 0, active: 1, activeBackground: 1, limits, ...state })
        ?.name;
    assert.strictEqual(pick([turn("build-2"), turn("person-1")]), "person-1");
    assert.isUndefined(pick([turn("build-2")]));
    assert.strictEqual(pick([turn("build-2")], { activeBackground: 0 }), "build-2");
    assert.strictEqual(
      pick([turn("build-2", { paced: true }), turn("build-3")], { activeBackground: 0 }),
      "build-3",
    );
    assert.strictEqual(pick([turn("build-2", { urgent: true })]), "build-2");
    assert.isUndefined(pick([turn("person-1")], { active: 6 }));
    // Owed a turn, but another one runs: people go on.
    assert.strictEqual(pick([turn("build-2"), turn("person-1")], { peopleInARow: 3 }), "person-1");
    assert.strictEqual(
      pick([turn("person-1"), turn("person-2")], { canStart: ({ name }) => name === "person-2" }),
      "person-2",
    );
  });
});
