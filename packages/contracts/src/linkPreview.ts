import * as Schema from "effect/Schema";

/** Open Graph / HTML preview metadata for a referenced URL card. */
export const LinkPreview = Schema.Struct({
  url: Schema.String,
  host: Schema.String,
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  siteName: Schema.NullOr(Schema.String),
  hasImage: Schema.Boolean,
});
export type LinkPreview = typeof LinkPreview.Type;
