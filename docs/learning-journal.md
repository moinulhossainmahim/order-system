# Event-Driven Learning Journal — Order System

A step-by-step record of what we built, **why** each step was needed, and
what it taught. Each lesson follows the same pattern:

> **Problem → What we did → Result → What we learned → Interview questions**

**Stack:** NestJS 12 · TypeScript 6 · Node 24 · PostgreSQL 18 · TypeORM 1.1 ·
RabbitMQ 4.4 · amqplib 2.2

**Project layout:**

| Part | Role |
|---|---|
| `apps/api` | HTTP API: customers place orders (the **producer**) |
| `apps/notification-worker` | Background program that sends emails (the **consumer**) |
| `libs/database` | Order entity, DB config, migrations |
| `libs/messaging` | `MessagingService`: RabbitMQ connect / publish / consume |
| `libs/contracts` | Message shapes shared by both apps (`OrderCreatedEvent`) |

Companion doc: **RabbitMQ Connections, Nest Boot Order & Providers**
(`docs/rabbitmq-connections-and-nest-boot.md`).

---

## The big picture (where we are going)

**Before** (Lesson 3): the API did everything inside the request.

```
Customer → POST /orders → API: 1. save order to DB    (fast)
                               2. send email           (3 s, fails 30%)
                             → reply to customer
```

**Now** (Lesson 5): a queue sits in the middle.

```
Customer → API: 1. save order to DB
                2. publish "order.created" to RabbitMQ   (~1 ms)
              → reply "order placed"                      (fast)

RabbitMQ:  holds the message in queue "order.created"

Worker:    receives the message → sends the email (3 s, may fail)
```

The API and the worker **never talk to each other**. Each one talks only to RabbitMQ.

---

## Lesson 0 — Upgrade the project

**Problem:** the monorepo was on Nest 11. We wanted the latest versions
before learning: Nest 12, TypeScript 6, Node 24, with no `--force` or
`--legacy-peer-deps`.

**What we did**

- Upgraded `@nestjs/*` to 12, `typescript` to `~6.0.3` (typescript-eslint
  supports `<6.1`), `@types/node` to 24.
- TypeScript 6 changed some defaults, so `tsconfig.json` needed:
  - `"types": ["node", "jest"]` (TS 6 defaults `types` to `[]`)
  - `"rootDir": "./"`
  - paths written as `./libs/...` (`baseUrl` is deprecated)
  - `"strictPropertyInitialization": false` (TS 6 turns `strict` on by
    default; TypeORM entities have properties without initial values)
- Nest 12 packages are ESM-only, so Jest runs with
  `node --experimental-vm-modules` (same as the official Nest 12 template).
- Node 24 as the default: `nvm alias default 24`, plus `.nvmrc`.

**Learned:** `EBADENGINE` warnings mean your terminal runs an older Node than
the packages require. Check with `node -v`.

---

## Lesson 1 — Database with real migrations

**Problem:** many tutorials use `synchronize: true` / `autoLoadEntities: true`.
TypeORM then changes the DB schema by itself on every start. That's dangerous
in production (it can drop columns and data) and leaves no history of changes.

**What we did**

- `docker-compose.yml` runs PostgreSQL 18 (and later RabbitMQ).
- `libs/database/src/entities/order.entity.ts`: the `orders` table
  (`id` uuid, `customer_email`, `product_name`, `quantity`,
  `status` default `PENDING`, `created_at` timestamptz).
- `libs/database/src/database.config.ts`: **one shared config**, with
  `entities: [Order]` listed explicitly and `synchronize: false`.
- `libs/database/src/data-source.ts`: a DataSource **only for the TypeORM
  CLI**, which adds the `migrations` glob.
- `package.json` scripts:

```bash
npm run migration:generate -- libs/database/src/migrations/CreateOrders
npm run migration:run
npm run migration:show
npm run migration:revert
```

**Why is the migrations glob only in the CLI DataSource?** The apps are
bundled by webpack into one file, so a file pattern like
`migrations/*.ts` doesn't exist at runtime. The CLI runs on the source files,
where the glob works.

**Why must you pass the path to `migration:generate`?** TypeORM needs to know
where to write the file and what to name it. It doesn't choose a location for you.

**Result:** `1792749861809-CreateOrders.ts` created the `orders` table, and
every future schema change gets its own migration file.

**Learned**

| Concept | Meaning |
|---|---|
| Migration | A versioned file that changes the schema (`up`) and can undo it (`down`) |
| `synchronize: false` | The app never changes the schema by itself |
| Explicit entities | The app and the CLI share one list: one source of truth |

### 🎤 Interview questions

1. **Why not use `synchronize: true` in production?**
   TypeORM changes the live schema by itself on every start. A renamed field can
   become "drop column + add column", and the data in it is lost. There's no
   review, no history and no rollback.
2. **What does the `migrations` table in the database do?**
   TypeORM records which migration files have already run there. `migration:run`
   only runs the ones that aren't listed yet, so each migration runs exactly once
   per database.
3. **What's the difference between `up()` and `down()`, and when does `down()` run?**
   `up()` applies the change (e.g. `CREATE TABLE`), and `down()` undoes it
   (`DROP TABLE`). `down()` runs only when you call `migration:revert`, which
   undoes the most recent migration.
4. **You renamed an entity field. What could go wrong if you don't read the generated migration?**
   The generator may write `DROP COLUMN old` + `ADD COLUMN new` instead of
   `RENAME COLUMN`, and that deletes the existing data. Always read generated
   migrations before running them.

---

## Lesson 2 — Orders API + validation + Swagger

**Problem:** we need an endpoint to place orders, and we must not trust
whatever JSON the client sends.

**What we did**

- `POST /orders` and `GET /orders` (`orders.controller.ts`, `orders.service.ts`).
- `CreateOrderDto` with `class-validator`: `@IsEmail`, `@IsString`,
  `@IsNotEmpty`, `@IsInt`, `@Min(1)`.
- Global `ValidationPipe` in `apps/api/src/main.ts`:

```ts
new ValidationPipe({
  whitelist: true,            // strip fields not in the DTO
  forbidNonWhitelisted: true, // ...or reject the request if they're sent
  transform: true,            // turn the JSON body into a real CreateOrderDto
})
```

- `OrdersModule` imports `TypeOrmModule.forFeature([Order])`. That gives this
  module the `Order` repository to inject.
- Swagger UI at `http://localhost:3003/docs`.

**Learned**

| Concept | Meaning |
|---|---|
| DTO | The shape of the incoming request, with validation rules |
| `whitelist` | Protects against **mass assignment**: a client sending `"status":"PAID"` can't set fields we didn't allow |
| `forFeature([Order])` | "This module needs the `Order` repository" |

**Mass assignment, step by step.** `ordersRepository.create(dto)` copies
whatever is in `dto` into the entity. A client could send:

```json
{ "customerEmail": "hacker@example.com", "productName": "iPhone", "quantity": 1, "status": "CONFIRMED" }
```

- **No protection:** `status: "CONFIRMED"` is saved. The order skips payment.
- **`whitelist: true`:** `status` is silently removed, and the order is saved as `PENDING`.
- **`+ forbidNonWhitelisted: true`:** the request is rejected with
  `400 "property status should not exist"`, so the client learns it sent something wrong.

Real-world example: in 2012, mass assignment on GitHub (a Rails app) let
someone give themselves admin rights on the Rails repository.

### 🎤 Interview questions

1. **Why keep a DTO separate from the entity?**
   The DTO is what the **client may send** (with validation rules). The entity is
   what the **database stores**, including fields only the server controls
   (`id`, `status`, `createdAt`). Keeping them separate stops clients from setting
   server-only fields, and lets the API and the DB change independently.
2. **What do `whitelist` and `forbidNonWhitelisted` protect against?**
   Mass assignment. `whitelist` strips properties not defined in the DTO, and
   `forbidNonWhitelisted` rejects the request instead, so a client can't set
   `status` or `id`.
3. **What's the difference between `TypeOrmModule.forRoot` and `forFeature`?**
   `forRoot` sets up the **database connection** once, for the whole app.
   `forFeature([Order])` gives **one module** the repositories it needs to inject.
4. **When does the client get its response: before or after the database save?**
   After. The service `await`s the save, then returns. So anything else we
   `await` in the request (like an email) also makes the client wait. That's
   Lesson 3.

---

## Lesson 3 — Feel the pain (no queue)

**Problem:** after saving the order, we send a confirmation email. The email
provider is slow and unreliable. We simulated it in `EmailService`:
`DELAY_MS = 3000` and `FAILURE_RATE = 0.3` (3 s, fails 30% of the time).

**What we did:** called the email **inside the request**:

```ts
const saved = await this.ordersRepository.save(order);
await this.emailService.sendOrderConfirmation(saved.customerEmail, saved.id);
return saved;
```

**What went wrong**

| # | Problem | What the customer or business felt |
|---|---|---|
| 1 | **Slow** | Every order took 3 s, just because of the email |
| 2 | **Wrong error** | The email failed, so the API returned **500**, but the order **was already saved**. The customer thinks it failed and orders again |
| 3 | **Email outage = checkout outage** | If the provider is down, nobody can order |
| 4 | **Lost work** | The API crashes or restarts during those 3 s, and the email job (only in memory) is gone |

**"Just don't await it" (fire-and-forget)?** It's fast, but problem 4 gets
worse, and failures are silent: nobody retries.

**Learned**

| Concept | Meaning |
|---|---|
| **Temporal coupling** | Both steps must happen **at the same time**: the order waits for the email |
| **Availability coupling** | Both systems must be **up at the same time**: the email being down breaks ordering |
| The fix idea | Hand the slow, unreliable work to someone else and **don't wait**, but **don't lose it** either |

**Gotcha we hit:** curl showed 0.06 s instead of 3 s because an **old API
process** from an earlier build was still running. Always make sure the
process you test is the one you just changed (`--watch`, or kill old processes).

**"Why not just wrap the email in try/catch?"** It stops the email error from
failing the order (fixes problem 2), but the request is still slow, the work
is still lost if the process crashes, and failures are only logged, never retried.

> Interview version: "Wrapping a side effect in try/catch keeps it from failing
> the main request, but the work is still synchronous, still lost if the
> process crashes, and failures are only logged, not retried. A queue makes the
> work durable and retryable, and moves it out of the request."

### 🎤 Interview questions

1. **What's the difference between temporal coupling and availability coupling? Give an example.**
   Temporal: two steps must happen **at the same time**, e.g. the order request
   waits 3 s for the email. Availability: both systems must be **up at the same
   time**, e.g. the email provider is down, so nobody can place an order.
2. **Why is "just don't `await` it" (fire-and-forget) not a reliable fix?**
   The job lives only in process memory: a crash or restart loses it. Errors
   become unhandled or silent, and nothing retries.
3. **The order was saved but the API returned 500. Why is that dangerous for an online shop?**
   The customer believes the order failed and orders again, which can mean
   duplicate orders and double charges. Support sees orders the customer
   "didn't place".
4. **Which tasks in an order flow must happen during the request, and which can happen later?**
   Now: validating and saving the order (the customer needs that answer).
   Later: the confirmation email, invoice PDF, analytics, recommendations.
   That's anything the customer doesn't need in order to see "order placed".
5. **Why put a message queue between services?**
   To remove temporal and availability coupling. The producer stays fast and up
   even when the consumer is slow or down, and the work waits safely in the queue.

---

## Lesson 4 — First publish to RabbitMQ

**Problem:** we need somewhere safe to drop the "send an email" job so the API
can reply immediately.

**What we did**

- RabbitMQ 4.4 in docker-compose: port `5672` (apps), `15672` (UI, admin/admin).
- `npm install amqplib` (it includes its own types).
- `libs/messaging/src/queues.ts`: `QUEUES = { ORDER_CREATED: 'order.created' }`.
- `libs/contracts`: `OrderCreatedEvent { eventId, orderId, customerEmail, createdAt }`.
- `MessagingService`:

```ts
async onModuleInit() {
  this.connection = await connect(RABBITMQ_URL);          // 1 TCP connection
  this.channel = await this.connection.createChannel();   // a lane inside it
  await this.channel.assertQueue(QUEUES.ORDER_CREATED, { durable: true });
}

publish(queue: string, payload: object): void {
  const body = Buffer.from(JSON.stringify(payload));      // object → JSON → bytes
  this.channel.sendToQueue(queue, body);
}
```

- `OrdersService` saves the order, then publishes `order.created`.
  The email call was removed from the API.

**Experiments and results**

- Orders were fast again.
- UI → Queues → `order.created`: **Ready = 5** after 5 orders. Nobody was
  consuming yet, so the messages waited.
- "Get messages" showed the oldest first (**FIFO**). With "requeue" on, they
  stayed, marked `redelivered`.
- **Power cut / RabbitMQ restart:** the queue survived (`D` = durable), but the
  **messages were gone**. A durable queue ≠ persistent messages (Lesson 7).

### Experiment: durable queue, but messages are lost

How to reproduce it on purpose:

1. Stop the **worker** (Ctrl+C) so messages wait. Keep the API running.
2. Send 3 orders:

```bash
for i in 1 2 3; do
  curl -s -o /dev/null -X POST localhost:3003/orders \
    -H 'Content-Type: application/json' \
    -d "{\"customerEmail\":\"durable$i@example.com\",\"productName\":\"Mouse\",\"quantity\":1}"
done
```

   UI → Queues: `order.created` shows **Ready = 3**.
3. Restart only RabbitMQ (a "power cut" for the broker):

```bash
docker restart order-system-rabbitmq
```

4. Wait about 15 s, refresh the UI and log in again (admin/admin).

| Thing | After restart | Why |
|---|---|---|
| Queue `order.created` | ✅ **Still there** (`D` badge) | Declared `durable: true`: the queue **definition** is saved to disk |
| Ready | ❌ **0** | The messages were **not persistent**: they lived only in memory |
| Overview → Uptime | A few seconds | Proves RabbitMQ really restarted |

**Analogy:** the post box (queue) is bolted to the wall, so it survives. The
letters (messages) were written on a whiteboard inside it, and the restart wiped them.

**Side effect you'll see:** the API (and worker) terminal shows an error such
as `Connection closed`, or the app crashes. Its connection to RabbitMQ broke,
and our code has **no reconnection logic** yet (Lesson 13). Restart the apps
after RabbitMQ is back, and check for `Connected to RabbitMQ`.
**Real lesson:** apps must survive the broker restarting.

**Fix preview (Lesson 7):**

```ts
this.channel.sendToQueue(queue, body, { persistent: true }); // write message to disk
```

You need **both**: a **durable queue** (the box survives) **and** **persistent
messages** (the letters survive).

**Learned**

| Concept | Meaning |
|---|---|
| Broker | The server that stores and delivers messages (RabbitMQ) |
| Producer | The app that publishes (the API) |
| Queue | A waiting line of messages, first in, first out |
| Connection / channel | One network line to RabbitMQ / lightweight lanes inside it |
| `assertQueue` | "Create the queue if it doesn't exist" (idempotent, safe every time) |
| Message = bytes | Object → JSON → Buffer when sending |
| `sendToQueue` | Publishes via the **default exchange** straight to the named queue |
| Ready | Messages waiting for a consumer |
| Durable queue | The queue definition survives a broker restart; messages don't (yet) |

### 🎤 Interview questions

1. **What are a producer, a queue and a broker?**
   The producer publishes messages (our API). The queue is a named waiting line
   that holds them, first in first out. The broker is the server that hosts
   queues and delivers messages (RabbitMQ).
2. **What's the difference between a connection and a channel, and why not open a new connection per message?**
   A connection is one TCP connection per app: slow to open (TCP + AMQP
   handshake + login) and expensive for the broker. Channels are cheap virtual
   lanes inside it, and all publishing and consuming happens on channels. You
   open one connection at boot and reuse it.
3. **Why do both producer and consumer call `assertQueue`?**
   Either may start first. `assertQueue` is idempotent (it creates the queue if
   missing, otherwise does nothing), so whoever starts first makes sure the queue
   exists.
4. **Why should the message contract be shared, and why shouldn't it contain RabbitMQ-specific fields?**
   Shared (`libs/contracts`) so producer and consumer agree on one shape, and the
   compiler catches mismatches. It describes **the business event** (`orderId`,
   `customerEmail`), not transport details, so it could move to Kafka unchanged.
5. **How did adding a queue fix the slowness and the false "order failed" errors from Lesson 3?**
   The API now only saves the order and publishes (about 1 ms). It no longer runs
   or waits for the email, so it's fast, and an email failure can't turn into an
   API error.
6. **"My queue is durable, so why did I lose messages after a broker restart?"**
   Durability is set in two places. The **queue** must be durable (its definition
   survives), and each **message** must be published as **persistent** (written to
   disk). Durable queue + persistent message = survives a restart.

---

## Lesson 5 — The worker consumes messages

**Problem:** messages pile up in the queue, and nobody sends the emails.

**What we did**

1. **Fixed the contract:** `createdAt: string`, and the API sends
   `saved.createdAt.toISOString()`. **JSON has no Date type**:
   `JSON.parse` gives back a string, so the type must say string.
2. Exported events from `libs/contracts/src/index.ts`.
3. **Moved** `email.service.ts` from the API to the worker.
4. Removed the worker's HTTP controller. A worker serves no web requests.
5. Added `consume()` to `MessagingService`:

```ts
async consume<T>(queue: string, handler: (payload: T) => Promise<void>) {
  await this.channel.consume(
    queue,
    (msg) => {
      if (!msg) return;                         // consumer was cancelled
      void this.handleMessage(queue, msg, handler);
    },
    { noAck: true },                            // auto-ack (Lesson 6 changes this)
  );
}

private async handleMessage<T>(queue, msg: ConsumeMessage, handler) {
  try {
    const payload = JSON.parse(msg.content.toString()) as T; // bytes → JSON → object
    await handler(payload);
  } catch (err) {
    this.logger.error(`Handler failed on "${queue}": ${(err as Error).message}`);
  }
}
```

6. `NotificationWorkerService` subscribes in `onApplicationBootstrap()` and
   calls `EmailService.sendOrderConfirmation(...)` for each event.
7. Worker `main.ts` uses `NestFactory.createApplicationContext(...)`: no HTTP
   server and no port.

**Experiments and results**

| Experiment | What we saw |
|---|---|
| Worker started with 3 waiting messages | All 3 delivered at once; Ready went to 0 |
| Live order with both apps running | curl answered in ~0.05 s; email logged ~3 s later |
| Worker stopped, 3 orders sent | Orders still fast; Ready = 3; worker restart drained them |
| Backlog of 3 | All 3 emails ran **at the same time** (3 s total, not 9 s) |
| Email failed (30%) | `Handler failed` logged, and the message was **gone** (Total = 0) |

**Learned**

| Concept | Meaning |
|---|---|
| Consumer | The app that receives messages (the worker) |
| `consume` = push | Subscribe once; RabbitMQ pushes each message to your callback (no polling) |
| `msg` | The delivery from RabbitMQ: `content` (bytes), `fields` (`deliveryTag`, `redelivered`), `properties` |
| Backlog | Worker stopped → messages wait (Ready goes up); worker starts → they're delivered |
| Contract | The shape of the message, shared in `libs/contracts`; it must describe what JSON really gives you |
| `createApplicationContext` | DI + lifecycle hooks, no HTTP; the open RabbitMQ connection keeps the process alive |
| `onApplicationBootstrap` | Runs after **all** `onModuleInit` hooks, so the connection is ready before consuming |
| `as T` | Only tells TypeScript the type; it doesn't check anything at runtime |

### How the fake email service decides slow vs fail

`apps/notification-worker/src/email.service.ts`:

```ts
async sendOrderConfirmation(email, orderId) {
  this.logger.log(`Sending confirmation ...`);                  // 1. logs right away
  await new Promise((resolve) => setTimeout(resolve, DELAY_MS)); // 2. waits 3 s, EVERY time
  if (Math.random() < FAILURE_RATE) {                            // 3. 30% chance
    throw new Error('Email provider timeout');                   //    → fake failure
  }
  this.logger.log(`Email sent ...`);                             // 4. 70% → success
}
```

| Line | Pretends the provider is... | Happens for |
|---|---|---|
| `setTimeout` 3 s | **slow** | **All** emails, successful ones too |
| `Math.random() < 0.3` | **unreliable** | A random 30% of emails |

The failure is **not** caused by `setTimeout`. The wait only adds slowness. The
error text says "timeout" just to look realistic; the real cause is the dice
roll in step 3.

**Example log, worker restarted with 3 waiting orders:**

```
Received ×3, Sending ×3    ← all 3 start at once (pushed together)
... 3 s wait for each, in parallel ...
Email sent ×2              ← dice: success
Handler failed ×1          ← dice: fail (the 30%)
```

Then UI → **Total = 0**. The failed message is gone, because `noAck: true`
deleted it on delivery. That's the problem Lesson 6 fixes.

**Side lessons**

- **ESLint `no-misused-promises`:** `channel.consume` ignores the callback's
  return value. An `async` callback that rejects causes an **unhandled
  rejection, which crashes the worker**. Fix: a plain callback that calls
  `void this.handleMessage(...)`, with every error caught inside (including
  bad JSON).
- **Why `Consuming from "order.created"` printed after the first messages:**
  RabbitMQ's "subscribe OK" and the waiting messages arrived in the same
  packet. amqplib called the callback for each message before JavaScript
  resumed the code after `await`. So handlers must be ready **before**
  `consume()` is called.
- **"API crash lost emails" is fixed:** once published, the job lives in
  RabbitMQ, not in API memory. Still open: a crash **between** the DB save and
  the publish (→ Lesson 12, outbox), and a broker restart (→ Lesson 7).

### 🎤 Interview questions

1. **What's the difference between a producer and a consumer? Do they know about each other?**
   The producer publishes messages, and the consumer receives and processes
   them. They don't know about each other: each knows only the broker and the
   queue name. That's why you can stop, replace or scale one without touching the
   other.
2. **Does the consumer ask RabbitMQ for messages, or does RabbitMQ push them?**
   RabbitMQ pushes. `channel.consume` (basic.consume) subscribes once over a
   long-lived connection, and the broker pushes each message as it arrives.
   `channel.get` (basic.get) is pull (one message per call). The UI's "Get
   messages" button uses it, but apps rarely do: polling wastes resources and
   adds delay.
3. **Why does a worker use `createApplicationContext` instead of `NestFactory.create`, and what keeps it running?**
   A worker serves no HTTP, so it needs only Nest's dependency injection and
   lifecycle hooks: no server and no port. The open RabbitMQ connection (a socket)
   keeps Node alive, and while idle it uses ~0 CPU.
4. **Why is `createdAt: Date` wrong in a message contract?**
   Messages travel as JSON, and JSON has no Date type. `JSON.parse` returns a
   string, so a `Date` type lies to TypeScript, and `event.createdAt.getTime()`
   would crash. Use an ISO string.
5. **The worker was stopped and 3 orders came in. What happened to them, and why is that useful?**
   They waited in the queue (Ready = 3) and were delivered as soon as the
   worker reconnected. Useful for deploys, crashes or provider outages:
   customers keep ordering, and the work catches up later.
6. **How do messages travel through RabbitMQ?**
   As bytes. The broker doesn't care about the format. The producer serializes
   (object → JSON → bytes), and the consumer deserializes (bytes → JSON →
   object). The agreement on the format is the **message contract**.
7. **What does a consumer receive besides the body?**
   `fields` (delivery info: `deliveryTag`, `redelivered`, `routingKey`,
   `exchange`) and `properties` (publisher metadata: headers, `messageId`,
   `persistent`). `deliveryTag` is what the consumer sends back to ack a specific
   message (Lesson 6).

---

## Lesson 6 — ACK / NACK: "only delete it when I say I'm done"

**Problem:** with `noAck: true`, RabbitMQ deletes a message **the moment it
hands it to the worker**, before the worker has done anything.

```
RabbitMQ: "here's message #2" → deletes it immediately
Worker:   sending email... ❌ fails or crashes
          → message #2 exists nowhere. Lost.
```

Two ways we lost messages:

| Case | How we saw it |
|---|---|
| **Email fails** | `Handler failed` logged, then UI → Total = 0. Nobody retries |
| **Worker crashes mid-email** | Ctrl+C during `Sending confirmation...` → Total = 0. Restarting the worker processes nothing |

**Real use case:** you deploy a new worker version. The old worker is stopped
while 50 emails are in progress, and all 50 are lost.

### The idea: manual acknowledgement

The worker **tells** RabbitMQ when it's finished:

| Worker says | Meaning | RabbitMQ does |
|---|---|---|
| `ack(msg)` | "Done, success" | Deletes it ✅ |
| `nack(msg, false, true)` | "Failed, give it back" | Puts it back in the queue 🔁 |
| `nack(msg, false, false)` | "Failed, and it's hopeless" | Throws it away 🗑️ (Lesson 8: dead-letter queue) |
| *(nothing; the worker died)* | — | Puts it back in the queue automatically 🔁 |

```
           deliver               ack
 [Ready] ──────────► [Unacked] ───────► deleted ✅
    ▲                    │
    ├─── nack(requeue) ──┘
    └─── worker crashed / connection closed
```

**Analogy:** a courier hands you a parcel and **waits for your signature**.
No signature means the parcel goes back to the depot and gets delivered again.

### What we did

`libs/messaging/src/messaging.service.ts`:

```ts
async consume<T>(queue: string, handler: (payload: T) => Promise<void>) {
  await this.channel.consume(
    queue,
    (msg) => {
      if (!msg) return;
      void this.handleMessage(queue, msg, handler);
    },
    { noAck: false }, // manual ack: RabbitMQ keeps the message until we answer
  );
}

private async handleMessage<T>(queue, msg: ConsumeMessage, handler) {
  // 1. Bad JSON will never succeed → discard (poison message)
  let payload: T;
  try {
    payload = JSON.parse(msg.content.toString()) as T;
  } catch {
    this.logger.error(`Invalid JSON on "${queue}" — discarding`);
    this.channel.nack(msg, false, false); // requeue = false
    return;
  }

  // 2. Success → ack. Failure → give it back for another try.
  this.logger.log(
    `Delivery #${msg.fields.deliveryTag} on "${queue}" (redelivered=${msg.fields.redelivered})`,
  );
  try {
    await handler(payload);
    this.channel.ack(msg); // only AFTER the work is really done
  } catch (err) {
    this.logger.warn(`Delivery #${msg.fields.deliveryTag} failed ... — requeueing`);
    this.channel.nack(msg, false, true); // requeue = true
  }
}
```

1. **`noAck: false`**: RabbitMQ waits for our answer instead of deleting on delivery.
2. **`ack` goes after `await handler(...)`.** This is the most important line.
   Ack before the work and you're back to losing messages.
3. **`nack(message, allUpTo, requeue)`**: `allUpTo = false` means only this
   message; `requeue = true` puts it back.
4. **Bad JSON → `requeue = false`.** It would fail forever. That's a **poison message**.
5. **Two separate try blocks**, because the answers differ: bad JSON means discard,
   a failed email means retry.
6. The worker service didn't change. It still just throws; `MessagingService`
   decides ack/nack. Business code knows nothing about RabbitMQ.

### Experiments and results

| Experiment | What we saw |
|---|---|
| A. 8 orders, 30% failures | `failed (redelivered=false) — requeueing`, then the same order ID again; in the end all 8 emails sent |
| B. Watch the queue during the 3 s | **Unacked = 3** while the emails are sending, then 0 |
| C. Ctrl+C mid-email | **Ready = 1**: the message came back by itself; restarting the worker sent it |

### Ready vs Unacked

| Column | Meaning | Analogy |
|---|---|---|
| **Ready** | In the queue, waiting for a consumer | Parcels in the depot |
| **Unacked** | Delivered to a consumer, **no answer yet** | Parcels on the courier's van, waiting for a signature |
| **Total** | Ready + Unacked | Everything RabbitMQ is still responsible for |

Timeline for 3 orders with the worker running:

```
t = 0 s   API publishes 3            → Ready = 3, Unacked = 0  (a few ms)
t ≈ 0 s   pushed to the worker       → Ready = 0, Unacked = 3  ("Sending confirmation..." ×3)
t = 3 s   success → ack              → deleted
          failure → nack(requeue)    → Ready → redelivered → Unacked again
t ≈ 3 s+  all acked                  → Ready = 0, Unacked = 0
```

- **Why 3 at once?** No limit is set yet, so RabbitMQ pushes everything. With
  10,000 messages, Unacked would be 10,000. Lesson 9 (**prefetch**) limits it.
- **Why Unacked was always 0 in Lesson 5:** with `noAck: true` there's nothing
  to wait for, because the message was deleted on delivery.
- **Tip:** the UI refreshes every 5 s, so it can miss a 3 s window. Ask RabbitMQ directly:

```bash
docker exec order-system-rabbitmq rabbitmqctl list_queues name messages_ready messages_unacknowledged
```

### The `redelivered` flag

`redelivered = true` means RabbitMQ **already delivered this exact message
before**, and it came back without an ack.

| What happened | Example | Back to Ready with |
|---|---|---|
| Worker sent `nack(msg, false, true)` | Email failed → requeue | `redelivered = true` |
| Worker's connection closed while Unacked | Ctrl+C mid-email (Experiment C) | `redelivered = true` |
| Crash, network drop, channel closed | Same, but unplanned | `redelivered = true` |
| UI **Get messages** with "Nack message requeue true" | Just viewing a message | `redelivered = true` |

It stays `false` for brand-new messages, and it can't happen with `noAck: true`
(the message is deleted on delivery).

**Get messages counts as a delivery.** The first click shows
`redelivered: false`, and the next click shows `true` for the same message.

**It's a warning, not a guarantee.** It means "**maybe** already processed".
For example, the email was sent, then the worker crashed before `ack`.
It doesn't say how many times, or whether the work really happened.

### Why the logs looked confusing at first

Our first WARN line printed the flag of the delivery that **just failed**:

```
attempt 1 (fresh)    → fails → WARN redelivered=false   ← "this attempt was the first"
nack + requeue
attempt 2 (resend)   → Received ...                      ← flag is TRUE, but wasn't printed
   ├─ succeeds → "Email sent"                            ← no flag at all
   └─ fails    → WARN redelivered=true                   ← only now do you see true
```

So **every resend has `redelivered = true`**, but we only saw it when a retry
failed again. Fix: log `Delivery #N (redelivered=...)` when the message
**arrives** (already in the code above).

### `deliveryTag` is not a message ID

The resend of an order gets a **new** delivery number (e.g. #1, then #4).
`deliveryTag` counts **deliveries on one channel**.

- To **ack/nack**, use `deliveryTag` ("this specific delivery").
- To recognise **the same message** across retries, use an ID inside the message
  (`eventId`, order ID). That's the basis of idempotency (Lesson 11).

### Two new problems this creates

1. **Duplicates.** The email was sent, then the worker crashed **before** `ack`.
   RabbitMQ redelivers, and the customer gets **2 emails**. This is
   **at-least-once delivery**: never lost, but sometimes twice. Fix:
   **idempotency** (Lesson 11).
2. **Instant infinite retries.** The provider is down for 10 minutes, so a
   message fails, is requeued and redelivered immediately, thousands of times
   per minute. This is a **hot retry loop**. Fix: **delayed retries + DLQ** (Lesson 8).

### 🎤 Interview questions

1. **What's the difference between auto-ack and manual ack? When do you lose messages with auto-ack?**
   Auto-ack (`noAck: true`): the broker deletes the message as soon as it sends
   it. Manual ack: the broker keeps it (Unacked) until the consumer acks or
   nacks. With auto-ack, a failed handler or a consumer crash mid-processing
   loses the message.
2. **Should you `ack` before or after doing the work? Why?**
   After. Acking first is the same as auto-ack: if the work fails or the process
   dies, the message is already deleted.
3. **What happens to an Unacked message if the consumer crashes?**
   When its channel or connection closes, RabbitMQ returns every unacked message
   to the queue (Ready) with `redelivered = true` and delivers it again.
4. **`nack` with `requeue=true` vs `requeue=false`: when would you use each?**
   `true` for **temporary** failures that may succeed later (timeout, provider
   down). `false` for **permanent** failures that will never succeed (bad JSON,
   invalid data), so they're discarded or dead-lettered instead of looping.
5. **What does "at-least-once delivery" mean, and what's the downside?**
   Every message is processed at least once, never lost, but it may be
   processed **more than once** (crash after the work, before the ack). Consumers
   must be idempotent.
6. **What is a poison message, and why must you not requeue it?**
   A message that fails every time (e.g. invalid JSON). Requeued, it comes back
   immediately and fails again forever, burning CPU and blocking or slowing other
   messages. Reject it without requeue (and later, send it to a DLQ).
7. **What's the difference between Ready and Unacked?**
   Ready: waiting in the queue for a consumer. Unacked: delivered to a
   consumer, no answer yet. If that consumer goes away, Unacked messages go
   back to Ready.
8. **What does `redelivered` mean, and can you rely on it to avoid duplicates?**
   It's set when a message is delivered again after an earlier delivery wasn't
   acked. It's only a hint that the message *might* have been processed. A first
   delivery can also be a duplicate (e.g. the producer published twice), so the
   real protection is an idempotent consumer.
9. **Is `deliveryTag` a unique ID for a message?**
   No. It's a counter of deliveries on one channel, starting at 1, and a
   redelivery gets a new tag. To identify a message, put your own ID in it
   (`eventId` or the `messageId` property).

---

## Status board

| Problem | Status |
|---|---|
| Customer waits 3 s for the email | ✅ Fixed (Lesson 5) |
| Email failure looks like an order failure | ✅ Fixed (Lesson 5) |
| Email outage breaks checkout | ✅ Fixed (Lesson 5) |
| API crash after publish loses the email | ✅ Fixed (Lesson 5) |
| Failed email is never retried | ✅ Fixed (Lesson 6: nack + requeue) |
| Worker crash mid-email loses it | ✅ Fixed (Lesson 6: manual ack) |
| **RabbitMQ restart loses waiting messages** | ❌ Lesson 7 — persistent messages |
| **API can't tell whether RabbitMQ really stored the message** | ❌ Lesson 7 — publisher confirms |
| Instant infinite retries (hot loop) | ❌ Lesson 8 — delayed retries + DLQ |
| 10,000 messages pushed at once | ❌ Lesson 9 — prefetch |
| Duplicate emails (at-least-once) | ❌ Lesson 11 — idempotency |
| Crash between DB save and publish | ❌ Lesson 12 — transactional outbox |

## Roadmap

1. ✅ DB & migrations
2. ✅ Orders API + Swagger
3. ✅ Feel the pain
4. ✅ First publish
5. ✅ Worker consumes
6. ✅ ACK / NACK, crash, redelivery
7. ⏭️ **Durability: persistent messages + publisher confirms** ← next
8. Retries + dead-letter queue
9. Prefetch + scaling workers
10. Exchanges: direct, fanout, topic
11. Idempotency & duplicates
12. Transactional outbox
13. Production polish: metadata, logging, health checks, graceful shutdown, reconnection

Then: Nest RMQ transporter comparison, then **Kafka** (same project, same depth).
