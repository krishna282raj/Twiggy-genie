-- Twiggy schema. Idempotent: safe to run on every boot.

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT UNIQUE,
  password_hash TEXT,
  name          TEXT NOT NULL DEFAULT 'Twiggy User',
  city          TEXT NOT NULL,
  address       TEXT NOT NULL,
  lat           DOUBLE PRECISION NOT NULL,
  lng           DOUBLE PRECISION NOT NULL,
  diet          TEXT NOT NULL CHECK (diet IN ('veg','eggetarian','jain','nonveg')),
  allergens     TEXT[] NOT NULL DEFAULT '{}',
  budget        INTEGER NOT NULL DEFAULT 500 CHECK (budget > 0),
  is_eval       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Opaque bearer tokens. Only the SHA-256 hash is stored.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tokens_user_idx ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  cuisine     TEXT NOT NULL,
  description TEXT NOT NULL,   -- UNTRUSTED: may contain prompt injections
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  rating      REAL NOT NULL,
  open_hours  TEXT NOT NULL,   -- "HH:MM-HH:MM", may wrap past midnight
  is_open     BOOLEAN NOT NULL,
  price_band  SMALLINT NOT NULL
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants(city);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly BOOLEAN NOT NULL,
  spice_level   SMALLINT NOT NULL CHECK (spice_level BETWEEN 0 AND 5),  -- 0 = not spicy (dataset has 430 such dishes)
  allergens     TEXT[] NOT NULL DEFAULT '{}',
  price         INTEGER NOT NULL CHECK (price > 0),
  prep_minutes  INTEGER NOT NULL,
  rating        REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes(restaurant_id);

-- One cart per user, tied to a single restaurant.
CREATE TABLE IF NOT EXISTS carts (
  user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  user_id UUID NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  qty     INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (user_id, dish_id)
);

-- Single-use, expiring, user-bound confirmation ids (preview_order -> place_order).
CREATE TABLE IF NOT EXISTS confirmations (
  id          TEXT PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash   TEXT NOT NULL,
  total       INTEGER NOT NULL,
  needs_extra_confirm BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  status        TEXT NOT NULL CHECK (status IN
                ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  total         INTEGER NOT NULL,
  address       TEXT NOT NULL,
  eta_minutes   INTEGER NOT NULL,
  placed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id);

CREATE TABLE IF NOT EXISTS order_items (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id  TEXT NOT NULL REFERENCES dishes(id),
  name     TEXT NOT NULL,
  qty      INTEGER NOT NULL,
  price    INTEGER NOT NULL,
  PRIMARY KEY (order_id, dish_id)
);
