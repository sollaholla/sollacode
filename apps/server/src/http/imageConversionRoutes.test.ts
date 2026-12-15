import {
  AuthSessionId,
  AuthStandardClientScopes,
  IMAGE_CONVERT_MAX_INPUT_BYTES,
  IMAGE_CONVERT_ROUTE_PATH,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/unstable/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { HEIC_FIXTURE_BASE64 } from "../modelImageCompatibility.test-fixture.ts";
import { isCrossOriginRemoteApiPath } from "./corsAndCompression.ts";
import { imageConversionRouteLayer } from "./imageConversionRoutes.ts";

const bearerAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.succeed({
      sessionId: AuthSessionId.make("test-session"),
      subject: "studio-mac",
      method: "bearer-access-token" as const,
      scopes: [...AuthStandardClientScopes],
    }),
});

const cookieAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.succeed({
      sessionId: AuthSessionId.make("cookie-session"),
      subject: "studio-mac",
      method: "browser-session-cookie" as const,
      scopes: [...AuthStandardClientScopes],
    }),
});

const unauthenticatedAuthLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
  authenticateHttpRequest: () =>
    Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError()),
});

describe("imageConversionRouteLayer", () => {
  it("is allowlisted for cross-origin remote API access", () => {
    expect(isCrossOriginRemoteApiPath(IMAGE_CONVERT_ROUTE_PATH)).toBe(true);
  });

  it("converts valid HEIC and HEIF uploads into model-compatible JPEG responses", async () => {
    const app = HttpRouter.toWebHandler(
      imageConversionRouteLayer.pipe(HttpRouter.provideRequest(bearerAuthLayer)),
      { disableLogger: true },
    );
    const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    try {
      const response = await app.handler(
        new Request(
          `http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=IMG_1024.heic&maxDimension=1568`,
          {
            method: "POST",
            headers: {
              "content-type": "image/heic",
              authorization: "Bearer test",
            },
            body: heicBytes,
          },
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/jpeg");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      const output = new Uint8Array(await response.arrayBuffer());
      expect(Array.from(output.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);

      // Octet-stream with .heif filename also succeeds.
      const heifResponse = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=export.HEIF`, {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            authorization: "Bearer test",
          },
          body: heicBytes,
        }),
      );
      expect(heifResponse.status).toBe(200);
      const heifOutput = new Uint8Array(await heifResponse.arrayBuffer());
      expect(Array.from(heifOutput.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);

      // Vendor-prefixed image/x-heic and image/x-heif MIME types also succeed.
      for (const mimeType of ["image/x-heic", "image/x-heif"]) {
        const xResponse = await app.handler(
          new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=legacy.heic`, {
            method: "POST",
            headers: {
              "content-type": mimeType,
              authorization: "Bearer test",
            },
            body: heicBytes,
          }),
        );
        expect(xResponse.status, mimeType).toBe(200);
        const xOutput = new Uint8Array(await xResponse.arrayBuffer());
        expect(Array.from(xOutput.slice(0, 3))).toEqual([0xff, 0xd8, 0xff]);
      }
    } finally {
      await app.dispose();
    }
  });

  it("returns 422 on corrupt HEIC payloads, 400 on empty bodies, and 415 on non-HEIC types", async () => {
    const app = HttpRouter.toWebHandler(
      imageConversionRouteLayer.pipe(HttpRouter.provideRequest(bearerAuthLayer)),
      { disableLogger: true },
    );
    try {
      const corrupt = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=broken.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            authorization: "Bearer test",
          },
          body: Buffer.from("corrupt-heic-bytes"),
        }),
      );
      expect(corrupt.status).toBe(422);
      expect(await corrupt.text()).toContain("broken.heic");

      // A PDF document disguised as image/heic must be rejected before native sips/PDFKit runs.
      const minimalPdf = Buffer.from(
        "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF\n",
        "utf8",
      );
      const disguisedPdf = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=disguised.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            authorization: "Bearer test",
          },
          body: minimalPdf,
        }),
      );
      expect(disguisedPdf.status).toBe(422);
      expect(disguisedPdf.headers.get("cache-control")).toBe("no-store");
      expect(disguisedPdf.headers.get("x-content-type-options")).toBe("nosniff");

      const empty = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=empty.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            authorization: "Bearer test",
          },
          body: new Uint8Array(0),
        }),
      );
      expect(empty.status).toBe(400);

      const nonHeic = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=photo.png`, {
          method: "POST",
          headers: {
            "content-type": "image/png",
            authorization: "Bearer test",
          },
          body: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        }),
      );
      expect(nonHeic.status).toBe(415);
    } finally {
      await app.dispose();
    }
  });

  it("returns 413 for oversized Content-Length and oversized streaming bodies without reading everything", async () => {
    const app = HttpRouter.toWebHandler(
      imageConversionRouteLayer.pipe(HttpRouter.provideRequest(bearerAuthLayer)),
      { disableLogger: true },
    );
    try {
      const declaredOversized = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=huge.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            "content-length": String(IMAGE_CONVERT_MAX_INPUT_BYTES + 1),
            authorization: "Bearer test",
          },
          body: new Uint8Array(16),
        }),
      );
      expect(declaredOversized.status).toBe(413);

      let chunksPulled = 0;
      const oversizedStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          if (chunksPulled > 200) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(1024 * 1024).fill(1));
        },
      });
      const streamOversized = await app.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=stream.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            authorization: "Bearer test",
          },
          body: oversizedStream,
          duplex: "half",
        }),
      );
      expect(streamOversized.status).toBe(413);
      expect(chunksPulled).toBeLessThanOrEqual(30);
    } finally {
      await app.dispose();
    }
  });

  it("enforces authentication and cookie CSRF checks", async () => {
    const unauthApp = HttpRouter.toWebHandler(
      imageConversionRouteLayer.pipe(HttpRouter.provideRequest(unauthenticatedAuthLayer)),
      { disableLogger: true },
    );
    const cookieApp = HttpRouter.toWebHandler(
      imageConversionRouteLayer.pipe(HttpRouter.provideRequest(cookieAuthLayer)),
      { disableLogger: true },
    );
    const heicBytes = Buffer.from(HEIC_FIXTURE_BASE64, "base64");
    try {
      const unauth = await unauthApp.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=photo.heic`, {
          method: "POST",
          headers: { "content-type": "image/heic" },
          body: heicBytes,
        }),
      );
      expect(unauth.status).toBe(401);

      const crossOrigin = await cookieApp.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=photo.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            origin: "https://evil.example",
          },
          body: heicBytes,
        }),
      );
      expect(crossOrigin.status).toBe(403);

      const simpleContentType = await cookieApp.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=photo.heic`, {
          method: "POST",
          headers: {
            "content-type": "text/plain",
            origin: "http://studio.test",
          },
          body: heicBytes,
        }),
      );
      expect(simpleContentType.status).toBe(415);

      const sameOriginCookie = await cookieApp.handler(
        new Request(`http://studio.test${IMAGE_CONVERT_ROUTE_PATH}?name=photo.heic`, {
          method: "POST",
          headers: {
            "content-type": "image/heic",
            origin: "http://studio.test",
          },
          body: heicBytes,
        }),
      );
      expect(sameOriginCookie.status).toBe(200);
    } finally {
      await Promise.all([unauthApp.dispose(), cookieApp.dispose()]);
    }
  });
});
