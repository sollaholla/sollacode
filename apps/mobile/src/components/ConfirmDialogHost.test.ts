import { describe, expect, it, vi } from "vite-plus/test";

import { createConfirmDialogController, type ConfirmDialogRequest } from "./confirmDialogState";

describe("createConfirmDialogController", () => {
  it("cancels immediately when no ConfirmDialogHost is mounted", () => {
    const controller = createConfirmDialogController();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    controller.show({
      title: "Delete thread?",
      confirmText: "Delete",
      onConfirm,
      onCancel,
    });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(controller.current()).toBeNull();
  });

  it("cancels a displaced active request before replacing it and never double-fires on confirm", () => {
    const controller = createConfirmDialogController();
    const states: Array<ConfirmDialogRequest | null> = [];
    const unregister = controller.register((next) => states.push(next));

    const firstCancel = vi.fn();
    const firstConfirm = vi.fn();
    const secondCancel = vi.fn();
    const secondConfirm = vi.fn();

    controller.show({
      title: "First",
      confirmText: "OK",
      onConfirm: firstConfirm,
      onCancel: firstCancel,
    });
    controller.show({
      title: "Second",
      confirmText: "Continue",
      onConfirm: secondConfirm,
      onCancel: secondCancel,
    });

    expect(firstCancel).toHaveBeenCalledTimes(1);
    expect(firstConfirm).not.toHaveBeenCalled();
    expect(controller.current()?.title).toBe("Second");

    controller.confirm();
    controller.confirm();
    expect(secondConfirm).toHaveBeenCalledTimes(1);
    expect(secondCancel).not.toHaveBeenCalled();
    expect(states.map((entry) => entry?.title ?? null)).toEqual(["First", "Second", null]);

    unregister();
  });

  it("cancels an open request when the host unmounts", () => {
    const controller = createConfirmDialogController();
    const unregister = controller.register(() => undefined);
    const onCancel = vi.fn();

    controller.show({
      title: "Pending",
      confirmText: "Confirm",
      onConfirm: vi.fn(),
      onCancel,
    });

    unregister();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(controller.current()).toBeNull();
  });
});
