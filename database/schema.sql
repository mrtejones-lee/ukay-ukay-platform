-- ============================================================================
-- UkayLoop Database Schema (PostgreSQL)
-- ============================================================================
-- Matches Drizzle ORM definitions in db/schema.ts.
-- Run these queries in your SQL editor (Netlify Database, pgAdmin, psql).
-- ============================================================================

-- 1. shops
CREATE TABLE IF NOT EXISTS shops (
  id text PRIMARY KEY,
  owner text NOT NULL UNIQUE,
  name text NOT NULL,
  location text NOT NULL,
  description text NOT NULL DEFAULT '',
  contact text NOT NULL DEFAULT '',
  social text NOT NULL DEFAULT '',
  avatar text NOT NULL DEFAULT '',
  cover text NOT NULL DEFAULT '',
  pin text NOT NULL DEFAULT '',
  published boolean NOT NULL DEFAULT false,
  suspended boolean NOT NULL DEFAULT false,
  paid_until timestamp with time zone NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT NOW(),
  tithe jsonb NOT NULL DEFAULT '{"enabled": false, "rate": 0, "basis": "net", "adjustment": 0, "summary": false}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_shops_owner ON shops(owner);
CREATE INDEX IF NOT EXISTS idx_shops_published_suspended_paid_until ON shops(published, suspended, paid_until);

ALTER TABLE shops ENABLE ROW LEVEL SECURITY;

CREATE POLICY shops_owner_read_write ON shops
  FOR ALL TO authenticated
  USING (auth.uid()::text = owner)
  WITH CHECK (auth.uid()::text = owner);

CREATE POLICY shops_public_read ON shops
  FOR SELECT TO anon, authenticated
  USING (published = true AND suspended = false AND paid_until > NOW());

-- 2. listings
CREATE TABLE IF NOT EXISTS listings (
  id text PRIMARY KEY,
  shop_id text NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name text NOT NULL,
  brand text NOT NULL,
  category text NOT NULL,
  condition text NOT NULL,
  type text NOT NULL DEFAULT 'Individual',
  kind text NOT NULL DEFAULT 'Branded',
  size text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  defects text NOT NULL DEFAULT '',
  tags text NOT NULL DEFAULT '',
  images jsonb NOT NULL DEFAULT '[]'::jsonb,
  price integer NOT NULL,
  cost integer NOT NULL DEFAULT 0,
  quantity integer NOT NULL,
  purchased integer NOT NULL,
  status text NOT NULL DEFAULT 'Active',
  created_at timestamp with time zone NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_listings_shop_id ON listings(shop_id);
CREATE INDEX IF NOT EXISTS idx_listings_status_quantity ON listings(status, quantity);
CREATE INDEX IF NOT EXISTS idx_listings_created_at ON listings(created_at DESC);

ALTER TABLE listings ENABLE ROW LEVEL SECURITY;

CREATE POLICY listings_shop_owner_read_write ON listings
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM shops WHERE shops.id = listings.shop_id AND shops.owner = auth.uid()::text)
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM shops WHERE shops.id = listings.shop_id AND shops.owner = auth.uid()::text)
  );

CREATE POLICY listings_public_read ON listings
  FOR SELECT TO anon, authenticated
  USING (
    status = 'Active'
    AND quantity > 0
    AND EXISTS (
      SELECT 1 FROM shops
      WHERE shops.id = listings.shop_id
        AND shops.published = true AND shops.suspended = false AND shops.paid_until > NOW()
    )
  );

-- 3. orders
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY,
  customer_id text NOT NULL,
  customer_name text NOT NULL,
  method text NOT NULL,
  status text NOT NULL,
  delivery jsonb NOT NULL DEFAULT '{"address": "", "phone": ""}'::jsonb,
  created_at timestamp with time zone NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders(created_at DESC);

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;

CREATE POLICY orders_customer_read ON orders
  FOR SELECT TO authenticated
  USING (auth.uid()::text = customer_id);

CREATE POLICY orders_authenticated_insert ON orders
  FOR INSERT TO authenticated
  WITH CHECK (auth.uid()::text = customer_id);

CREATE POLICY orders_admin_read_all ON orders
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM auth.users
      WHERE auth.users.id = auth.uid()
        AND (auth.users.raw_app_meta_data->>'roles')::jsonb ? 'admin'
    )
  );

-- 4. order_items
CREATE TABLE IF NOT EXISTS order_items (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  listing_id text NOT NULL,
  shop_id text NOT NULL,
  name text NOT NULL,
  brand text NOT NULL,
  type text NOT NULL,
  price integer NOT NULL,
  cost integer NOT NULL,
  quantity integer NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_shop_id ON order_items(shop_id);

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY order_items_shop_owner_read ON order_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM shops WHERE shops.id = order_items.shop_id AND shops.owner = auth.uid()::text)
  );

CREATE POLICY order_items_customer_read ON order_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (SELECT 1 FROM orders WHERE orders.id = order_items.order_id AND orders.customer_id = auth.uid()::text)
  );

CREATE POLICY order_items_authenticated_insert ON order_items
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (SELECT 1 FROM orders WHERE orders.id = order_items.order_id AND orders.customer_id = auth.uid()::text)
  );

-- 5. expenses
CREATE TABLE IF NOT EXISTS expenses (
  id text PRIMARY KEY,
  shop_id text NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name text NOT NULL,
  listing_id text REFERENCES listings(id) ON DELETE SET NULL,
  amount integer NOT NULL,
  date text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_expenses_shop_id ON expenses(shop_id);

ALTER TABLE expenses ENABLE ROW LEVEL SECURITY;

CREATE POLICY expenses_shop_owner_read_write ON expenses
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM shops WHERE shops.id = expenses.shop_id AND shops.owner = auth.uid()::text)
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM shops WHERE shops.id = expenses.shop_id AND shops.owner = auth.uid()::text)
  );

-- 6. media
CREATE TABLE IF NOT EXISTS media (
  id text PRIMARY KEY,
  owner text NOT NULL,
  type text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner);

ALTER TABLE media ENABLE ROW LEVEL SECURITY;

CREATE POLICY media_owner_read_write ON media
  FOR ALL TO authenticated
  USING (auth.uid()::text = owner)
  WITH CHECK (auth.uid()::text = owner);

CREATE POLICY media_public_read ON media
  FOR SELECT TO anon, authenticated
  USING (
    EXISTS (
      SELECT 1 FROM shops
      WHERE (
        shops.avatar = '/api/media/' || media.id
        OR shops.cover = '/api/media/' || media.id
      )
      AND shops.published = true AND shops.suspended = false AND shops.paid_until > NOW()
    )
    OR EXISTS (
      SELECT 1 FROM listings
      WHERE listings.images @> jsonb_build_array('/api/media/' || media.id::text)
        AND listings.status = 'Active' AND listings.quantity > 0
        AND EXISTS (
          SELECT 1 FROM shops
          WHERE shops.id = listings.shop_id
            AND shops.published = true AND shops.suspended = false AND shops.paid_until > NOW()
        )
    )
  );

-- ============================================================================
-- End of schema
-- ============================================================================