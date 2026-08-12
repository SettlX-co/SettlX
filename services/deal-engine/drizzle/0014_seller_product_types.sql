-- Sellers had no product-category concept at all — a buyer picking a seller
-- for a deal had to scan every seller in the directory regardless of what
-- they actually trade in. Mirrors controller_profiles.product_types (jsonb
-- array of the same codes used by deals.product_type, e.g. ["AGRI"]).
--
-- Default '[]' means "unspecified", not "matches nothing" — application code
-- treats an empty array as matching every category filter, so every
-- pre-existing seller stays visible until someone tags them.
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "product_types" jsonb DEFAULT '[]'::jsonb NOT NULL;
