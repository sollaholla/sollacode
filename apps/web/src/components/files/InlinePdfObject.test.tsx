// @vitest-environment happy-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { InlinePdfObject, isSameOriginOrBlobPdfUrl } from "./InlinePdfObject";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("InlinePdfObject", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("identifies same-origin and blob URLs vs cross-origin URLs", () => {
    expect(isSameOriginOrBlobPdfUrl("/api/assets/tok/doc.pdf", "http://localhost:5733")).toBe(true);
    expect(
      isSameOriginOrBlobPdfUrl(
        "http://localhost:5733/api/assets/tok/doc.pdf",
        "http://localhost:5733",
      ),
    ).toBe(true);
    expect(
      isSameOriginOrBlobPdfUrl("blob:http://localhost:5733/123", "http://localhost:5733"),
    ).toBe(true);
    expect(
      isSameOriginOrBlobPdfUrl(
        "https://remote.example/api/assets/tok/doc.pdf",
        "http://localhost:5733",
      ),
    ).toBe(false);
  });

  it("passes same-origin PDFs directly to <object> without fetching", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <InlinePdfObject url="/api/assets/tok/report.pdf" ariaLabel="report.pdf">
          <span>fallback</span>
        </InlinePdfObject>,
      );
    });

    const obj = container.querySelector("object");
    expect(obj?.getAttribute("data")).toBe("/api/assets/tok/report.pdf");
    expect(obj?.getAttribute("type")).toBe("application/pdf");
    expect(fetchSpy).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
  });

  it("fetches cross-origin PDFs into a revocable blob URL to satisfy object-src 'self' blob:", async () => {
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:http://localhost/pdf-1");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Blob(["%PDF-1.4"], { type: "application/pdf" }), { status: 200 }),
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <InlinePdfObject
          url="https://remote.example/api/assets/tok/report.pdf"
          ariaLabel="report.pdf"
        >
          <span>fallback</span>
        </InlinePdfObject>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const obj = container.querySelector("object");
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(obj?.getAttribute("data")).toBe("blob:http://localhost/pdf-1");

    act(() => {
      root.unmount();
    });

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:http://localhost/pdf-1");
  });
});
