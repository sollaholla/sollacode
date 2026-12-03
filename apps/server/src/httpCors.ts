export const browserApiCorsAllowedMethods = ["GET", "HEAD", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "dpop",
  "range",
  "if-range",
  "if-none-match",
  "if-modified-since",
] as const;
export const browserApiCorsExposedHeaders = [
  "accept-ranges",
  "content-length",
  "content-range",
  "etag",
] as const;
