-- The schema used in docs/schema-demo.gif.
CREATE TABLE customers (
  id         serial PRIMARY KEY,
  name       text NOT NULL,
  email      varchar(255) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL
);

CREATE TABLE products (
  id    serial PRIMARY KEY,
  name  text NOT NULL,
  price numeric(8,2) NOT NULL CHECK (price > 0)
);

CREATE TABLE orders (
  id          serial PRIMARY KEY,
  customer_id int NOT NULL REFERENCES customers,
  status      text NOT NULL CHECK (status IN ('open', 'paid', 'shipped')),
  created_at  timestamptz NOT NULL
);

CREATE TABLE order_items (
  order_id   int NOT NULL REFERENCES orders,
  product_id int NOT NULL REFERENCES products,
  quantity   int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  PRIMARY KEY (order_id, product_id)
);
