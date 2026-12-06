// A small multi-repo system (owner "acme") where every cross-repo link kind has at least one real instance.
// Used by test/links.test.ts and scripts/link-fixture.ts (which builds it under data/fixtures for the UI and screenshots).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type FixtureFiles = Record<string, Record<string, string>>;

const MONEY_TS = `export function formatMoney(cents: number, currency: string, locale: string): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  const grouped = whole.toString().replace(/\\B(?=(\\d{3})+(?!\\d))/g, locale === 'de' ? '.' : ',');
  const symbol = currency === 'EUR' ? 'EUR ' : currency === 'GBP' ? 'GBP ' : '$';
  if (locale === 'de') return sign + grouped + ',' + frac + ' ' + symbol.trim();
  return sign + symbol + grouped + '.' + frac;
}
`;

export const FIXTURE: FixtureFiles = {
  'acme-contracts': {
    'package.json': JSON.stringify({ name: '@acme/contracts', version: '1.0.0' }, null, 2),
    'proto/cart.proto': 'syntax = "proto3";\npackage acme.cart;\n\nservice CartService {\n  rpc AddItem(AddItemRequest) returns (Empty);\n  rpc GetCart(GetCartRequest) returns (Cart);\n}\n',
    'schema/order.schema.json': JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'https://schemas.acme.dev/order.schema.json', type: 'object', properties: { id: { type: 'string' } } }, null, 2),
    'graphql/schema.graphql': 'type Order { id: ID! total: Int! }\n\ntype Query {\n  orders(limit: Int): [Order!]!\n  order(id: ID!): Order\n}\n\ntype Mutation {\n  placeOrder(cartId: ID!): Order\n}\n',
    'openapi.yaml': 'openapi: 3.0.0\ninfo:\n  title: Shop API\n  version: "1"\nservers:\n  - url: https://api.acme.dev/api\npaths:\n  /orders:\n    get:\n      operationId: listOrders\n    post:\n      operationId: createOrder\n  /orders/{orderId}:\n    get:\n      operationId: getOrder\n',
  },
  'shop-api': {
    'package.json': JSON.stringify({ name: '@acme/shop-api', private: true, dependencies: { '@acme/contracts': 'github:acme/acme-contracts', express: '^4.19.0', kafkajs: '^2.2.0' } }, null, 2),
    'src/routes.ts': `import express from 'express';
import { listOrders, getOrder, createOrder } from './orders';
const app = express();
app.get('/api/orders', listOrders);
app.get('/api/orders/:id', getOrder);
app.post('/api/orders', createOrder);
export default app;
`,
    'src/orders.ts': `import { db } from './db';
import { producer } from './events';
export async function listOrders(req, res) {
  res.json(await db.query('SELECT id, total_cents, status FROM orders ORDER BY id DESC'));
}
export async function getOrder(req, res) {
  res.json(await db.query('SELECT * FROM orders WHERE id = $1', [req.params.id]));
}
export async function createOrder(req, res) {
  const row = await db.query('INSERT INTO orders (user_id, total_cents) VALUES ($1, $2) RETURNING id', [req.user.id, req.body.total]);
  await producer.send({ topic: 'order.created', messages: [{ value: JSON.stringify(row) }] });
  await redis.publish('cache.invalidate', 'orders');
  res.status(201).json(row);
}
`,
    'src/db.ts': `import pg from 'pg';\nexport const db = new pg.Pool({ connectionString: process.env.ORDERS_DB_URL });\nexport const stripeKey = process.env.STRIPE_SECRET_KEY;\n`,
    'src/receipts.ts': `import { SQSClient, ReceiveMessageCommand } from '@aws-sdk/client-sqs';
const sqs = new SQSClient({});
export async function poll() {
  return sqs.send(new ReceiveMessageCommand({ QueueUrl: process.env.RECEIPTS_QUEUE_URL, MaxNumberOfMessages: 10 }));
}
`,
    'src/cart.ts': `import * as grpc from '@grpc/grpc-js';\nimport { proto } from './proto';\nexport const cart = new proto.CartService('grpc://cartservice:7070', grpc.credentials.createInsecure());\n`,
    'src/money.ts': MONEY_TS,
    'migrations/001_init.sql': 'CREATE TABLE orders (\n  id SERIAL PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  total_cents INTEGER NOT NULL,\n  status TEXT\n);\n',
  },
  'shop-web': {
    'package.json': JSON.stringify({ name: 'shop-web', private: true, dependencies: { '@acme/contracts': '^1.0.0', react: '^18.0.0', axios: '^1.7.0' } }, null, 2),
    'src/api.ts': `import axios from 'axios';
import { gql } from '@apollo/client';
const API_URL = process.env.ORDERS_API_URL;
export const getOrder = (id: string) => fetch(\`\${API_URL}/orders/\${id}\`).then((r) => r.json());
export const placeOrder = (body: unknown) => axios.post('/api/orders', body);
export const invoice = (id: string) => fetch('/invoices/' + id);
export const ORDERS = gql\`query Orders { orders(limit: 20) { id total } }\`;
`,
    'src/pages/Checkout.tsx': `import { placeOrder, getOrder } from '../api';
export default function Checkout({ cart, user }) {
  return <form onSubmit={() => placeOrder(cart)}>
    <input name="email" required disabled={!user} />
    {cart.items.length > 0 && <button type="submit">Place order</button>}
  </form>;
}
`,
  },
  'order-worker': {
    'requirements.txt': 'requests==2.32.0\nkafka-python==2.0.2\nredis==5.0.0\ngit+https://github.com/acme/acme-contracts.git#egg=acme-contracts\n',
    'worker.py': `import os
import requests
from kafka import KafkaConsumer
import boto3

API = os.environ["ORDERS_API_URL"]
SCHEMA = "https://schemas.acme.dev/order.schema.json"
consumer = KafkaConsumer("order.created", bootstrap_servers="kafka:9092")
sqs = boto3.client("sqs")
pubsub = r.pubsub()
pubsub.subscribe("cache.invalidate")

def handle(order_id, cursor):
    order = requests.get(f"{API}/api/orders/{order_id}").json()
    cursor.execute("UPDATE orders SET status = %s WHERE id = %s", ("billed", order_id))
    sqs.send_message(QueueUrl=os.environ["RECEIPTS_QUEUE_URL"], MessageBody=str(order_id))
    return order
`,
    'scripts/money.js': MONEY_TS.replace('(cents: number, currency: string, locale: string): string', '(cents, currency, locale)'), // copied from shop-api, types stripped
  },
  'cartservice': {
    'Cart.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <ItemGroup>\n    <PackageReference Include="Grpc.AspNetCore" Version="2.62.0" />\n  </ItemGroup>\n</Project>\n',
    'Services/CartServiceImpl.cs': `using Grpc.Core;
namespace Cart.Services;
public class CartServiceImpl : CartService.CartServiceBase
{
    private readonly CartDb _db;
    public CartServiceImpl(CartDb db) { _db = db; }
}
public class CartDb : DbContext
{
    public DbSet<CartItem> CartItems { get; set; }
}
`,
  },
  'billing': {
    'pom.xml': '<project>\n  <groupId>com.acme</groupId>\n  <artifactId>billing</artifactId>\n  <dependencies>\n    <dependency>\n      <groupId>org.springframework.kafka</groupId>\n      <artifactId>spring-kafka</artifactId>\n    </dependency>\n  </dependencies>\n</project>\n',
    'src/main/java/com/acme/billing/InvoiceController.java': `package com.acme.billing;
import org.springframework.web.bind.annotation.*;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.web.client.RestTemplate;

@RestController
public class InvoiceController {
    private final RestTemplate restTemplate = new RestTemplate();

    @GetMapping("/invoices/{id}")
    public Invoice get(@PathVariable String id) { return new Invoice(id); }

    @KafkaListener(topics = "order.created")
    public void onOrder(String orderId) {
        Order o = restTemplate.getForObject("http://shop-api/api/orders/" + orderId, Order.class);
    }
}
`,
  },
  'admin': {
    'Gemfile': "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\ngem 'faraday'\ngem 'acme-contracts', github: 'acme/acme-contracts'\n",
    'app/services/orders_client.rb': `class OrdersClient
  def initialize
    @conn = Faraday.new(url: ENV.fetch("ORDERS_API_URL"))
  end

  def recent
    @conn.get("/api/orders")
  end
end
`,
  },
  'infra': {
    '.gitmodules': '[submodule "shop-api"]\n\tpath = shop-api\n\turl = https://github.com/acme/shop-api.git\n',
    'docker-compose.yml': `services:
  shop-api:
    build: ../shop-api
    environment:
      ORDERS_DB_URL: postgres://db:5432/orders
      STRIPE_SECRET_KEY: \${STRIPE_SECRET_KEY}
  shop-web:
    build: ../shop-web
    environment:
      ORDERS_API_URL: http://shop-api:3000
    depends_on:
      - shop-api
  order-worker:
    build: ../order-worker
    environment:
      ORDERS_API_URL: http://shop-api:3000
      RECEIPTS_QUEUE_URL: https://sqs.us-west-2.amazonaws.com/123/receipts
`,
    'k8s/cart.yaml': 'apiVersion: v1\nkind: Service\nmetadata:\n  name: cartservice\nspec:\n  ports:\n    - port: 7070\n',
    '.env.example': 'STRIPE_SECRET_KEY=sk_test_replace_me\nORDERS_API_URL=http://localhost:3000\n',
  },
};

/** Write each repo as a git repo with one commit under `<root>/acme/<name>`. Returns name → dir. */
export function buildLinkFixture(root: string, files: FixtureFiles = FIXTURE): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, tree] of Object.entries(files)) {
    const dir = path.join(root, 'acme', name);
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [p, s] of Object.entries(tree)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); }
    const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'initial');
    out[name] = dir;
  }
  return out;
}

export function commitChange(dir: string, p: string, s: string | null): void {
  const full = path.join(dir, p);
  if (s === null) fs.rmSync(full); else { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, s); }
  const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', `change ${p}`);
}
