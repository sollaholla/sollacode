import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CALL_START_UNREACHABLE, sendCallStart } from "./callStart";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** What WebKit's fetch rejects with when the answer never arrives. */
const lost = () => new TypeError("Load failed");

describe("sendCallStart", () => {
  it("tries again when the network loses the answer", async () => {
    const send = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValueOnce(lost())
      .mockResolvedValueOnce(new Response("{}"));
    const response = sendCallStart(send, () => false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await response).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("gives up after three tries with words a person can act on", async () => {
    const send = vi.fn<() => Promise<Response>>().mockRejectedValue(lost());
    const response = sendCallStart(send, () => false);
    const failure = expect(response).rejects.toThrow(CALL_START_UNREACHABLE);
    await vi.advanceTimersByTimeAsync(3_000);
    await failure;
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("never retries an answer the host gave, or a start that was cancelled", async () => {
    const refused = new Response("Answered on Office Mac", { status: 409 });
    const answered = vi.fn<() => Promise<Response>>().mockResolvedValue(refused);
    expect(await sendCallStart(answered, () => false)).toBe(refused);
    expect(answered).toHaveBeenCalledOnce();

    const aborted = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValue(new DOMException("Aborted", "AbortError"));
    await expect(sendCallStart(aborted, () => false)).rejects.toThrow("Aborted");
    expect(aborted).toHaveBeenCalledOnce();

    let cancelled = false;
    const hungUp = vi.fn<() => Promise<Response>>().mockImplementation(async () => {
      cancelled = true;
      throw lost();
    });
    await expect(sendCallStart(hungUp, () => cancelled)).rejects.toThrow("Load failed");
    expect(hungUp).toHaveBeenCalledOnce();
  });
});
