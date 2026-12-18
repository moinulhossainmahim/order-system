# RabbitMQ Connections, Nest Boot Order & Providers

How the `api` and `notification-worker` apps connect to RabbitMQ, when that
happens during NestJS startup, and why we share `MessagingService` through
`MessagingModule`.

---

## 1. Who connects to RabbitMQ?

**Both apps.** Each one opens its own connection when it boots.

| App | Imports `MessagingModule` in | Uses the connection to |
|---|---|---|
| `api` | `apps/api/src/orders/orders.module.ts` | **Publish**: `sendToQueue` on every new order |
| `notification-worker` | `apps/notification-worker/src/notification-worker.module.ts` | **Consume**: subscribe and receive pushed messages |

```
 ┌─────────┐   connection #1    ┌──────────┐   connection #2   ┌──────────────────────┐
 │   api   │ ─────────────────► │ RabbitMQ │ ◄──────────────── │ notification-worker  │
 │(producer)│  publish          └──────────┘   consume         │     (consumer)       │
 └─────────┘                                                   └──────────────────────┘
```

- The connection code is written **once** (in `libs/messaging`), but it **runs
  separately in each app**, because they are two separate programs (processes).
- The API and the worker **never talk to each other**. Each one only talks to RabbitMQ.
- The API connects **once at boot**, not on every order. Opening a connection
  is slow, so it is reused for every publish.

### Where the connection is opened

`libs/messaging/src/messaging.service.ts`:

```ts
async onModuleInit() {
  this.connection = await connect(RABBITMQ_URL);          // 1 TCP connection per app
  this.channel = await this.connection.createChannel();   // a lightweight lane inside it
  await this.channel.assertQueue(QUEUES.ORDER_CREATED, { durable: true });
  this.logger.log('Connected to RabbitMQ');
}
```

### Why `assertQueue` runs in both apps

Either app may start first:

- If the API starts first, it creates the queue, so published messages have somewhere to go.
- If the worker starts first, it creates the queue, so it has something to subscribe to.

`assertQueue` is **idempotent**: if the queue already exists, it does nothing.
That makes it safe to call from every app.

### How to see it in the RabbitMQ UI (http://localhost:15672)

| Tab | What you see |
|---|---|
| **Connections** | 2 rows, one per running app. Stop an app and its row disappears |
| **Channels** | 2 rows, one channel per connection |
| **Overview → Consumers** | `1`: only the worker consumes; the API only publishes |

Both terminals also log `[MessagingService] Connected to RabbitMQ` at startup.

---

## 2. Importing does NOT connect — booting does

`imports: [MessagingModule]` is only a **declaration**: "this module needs
`MessagingService`." Nothing runs at that line. (It's like listing ingredients
in a recipe; nothing is cooked yet.)

The connection happens while the app **boots**:

```
main.ts
  api:    NestFactory.create(ApiModule)
  worker: NestFactory.createApplicationContext(NotificationWorkerModule)
   │
   1. Nest reads all modules and their `imports`  → builds the "who needs what" map
   2. Nest creates the instances (new MessagingService, new OrdersService, ...)
      → constructors run, but there is NO connection yet
   3. Nest calls onModuleInit() on every provider
      → MessagingService.onModuleInit() → connect()  → "Connected to RabbitMQ"   ← HERE
   4. Nest calls onApplicationBootstrap() on every provider
      → worker: NotificationWorkerService calls consume() → "Consuming from ..."
   5. api only: app.listen(...) → ready for POST /orders
```

**Rule:** Nest runs **all** `onModuleInit` hooks first, **then all**
`onApplicationBootstrap` hooks. That's why the worker subscribes in
`onApplicationBootstrap`: by then, the connection opened in `onModuleInit`
is guaranteed to be ready.

### Boot order per app

**notification-worker**

```
1. onModuleInit            → MessagingService connects      → "Connected to RabbitMQ"
2. onApplicationBootstrap  → NotificationWorkerService.consume() → "Consuming from \"order.created\""
   (no listen(): there is no HTTP server)
```

**api**

```
1. onModuleInit            → MessagingService connects      → "Connected to RabbitMQ"
2. app.listen(port)        → accepts HTTP; each POST /orders calls publish()
```

### Why the worker keeps running without `listen()`

`createApplicationContext()` gives you Nest's dependency injection and
lifecycle hooks with **no HTTP server and no port**.

Node.js keeps a process alive **as long as something is still open** (a
server, a timer, or a socket). The RabbitMQ connection is an open socket, so
the worker waits. While idle, it uses ~0 CPU: the OS wakes it up when bytes
arrive on the socket.

---

## 3. One connection per app: modules are singletons

Inside **one** app, `MessagingService` is created **once**, no matter how many
modules import `MessagingModule`. If 5 modules in the API imported it, the API
would still have **one** `MessagingService`, so one connection.

This works because `MessagingModule` **provides and exports** the service:

```ts
// libs/messaging/src/messaging.module.ts
@Module({
  providers: [MessagingService], // created once, inside this module
  exports: [MessagingService],   // shared with every module that imports MessagingModule
})
export class MessagingModule {}
```

### ⚠️ Trap: `imports` vs `providers`

```ts
// ✅ Correct — reuse the ONE shared instance from MessagingModule
@Module({ imports: [MessagingModule] })

// ❌ Wrong — every module that does this gets its OWN new MessagingService
@Module({ providers: [MessagingService] })
```

Listing `MessagingService` directly in `providers` of 3 modules creates 3
instances, so **3 connections from the same app** (visible as extra rows in
the Connections tab). Always import the module instead.

The same rule applies to `OrdersModule` importing
`TypeOrmModule.forFeature([Order])`: you import a module to get access to what
it exports (there, the `Order` repository).

---

## 4. How messages reach the worker (push, not polling)

`consume()` is called **once**. It **registers** a callback; it does not process messages itself.

```ts
this.channel.consume(queue, (msg) => { ... });
//   ↑ runs ONCE: "subscribe"       ↑ runs once PER MESSAGE (called by amqplib)
```

It's like `button.addEventListener('click', fn)`: you register once, and the
function runs every time the event happens.

1. The worker subscribes, so RabbitMQ records "queue `order.created` → 1 consumer".
2. Each message that enters the queue:
   - if a consumer is connected, RabbitMQ **pushes** it immediately over the open connection
   - if no consumer is connected, it **waits** in the queue (Ready count goes up)
3. amqplib receives the bytes, wraps them in a `ConsumeMessage` object, and calls your callback with it.

`msg` comes **from RabbitMQ via amqplib**. Your code never creates it. It has 3 parts:

| Part | Meaning |
|---|---|
| `msg.content` | The body: your JSON as a `Buffer` (bytes) |
| `msg.fields` | Delivery info: `deliveryTag`, `redelivered`, `routingKey`, `exchange` |
| `msg.properties` | Metadata from the publisher: headers, `messageId`, `persistent`, ... |

`msg` is `null` only when RabbitMQ **cancels** the consumer (e.g. the queue is
deleted). That's why the callback starts with `if (!msg) return;`.

### Why `Consuming from "order.created"` can appear *after* the first messages

If messages are already waiting, RabbitMQ's "subscribe OK" reply and the first
messages often arrive **in the same network packet**. amqplib processes the
whole packet (calling your callback for each message) before JavaScript resumes
the code after `await this.channel.consume(...)`.

**Takeaway:** messages can arrive before `consume()` returns, so everything the
handler needs must be ready **before** you call `consume()`.

---

## 🎤 Interview questions

1. **Do producers and consumers share a connection?**
   No. Each app process opens its own long-lived connection (usually one per
   app) and does its work on channels inside it. Apps connect only to the
   broker, never to each other.

2. **When does `onModuleInit` run, and how many instances of a provider exist?**
   Once, during bootstrap, after all providers are instantiated and before
   `onApplicationBootstrap` / `listen()`. Providers are singletons per module,
   so importing a module from many places reuses one instance. Re-declaring
   the provider in `providers` creates new instances.

3. **Why `onApplicationBootstrap` instead of `onModuleInit` for `consume()`?**
   All `onModuleInit` hooks run first, so the connection is guaranteed to be
   open by the time `onApplicationBootstrap` runs.

4. **Does a RabbitMQ consumer poll the broker?**
   No. `consume` (basic.consume) subscribes once and the broker **pushes**
   messages. `channel.get` (basic.get) pulls one message per call; the UI's
   "Get messages" button uses it, but apps rarely do (polling wastes resources
   and adds delay).

5. **Why is a connection opened once at boot instead of per request?**
   Opening a TCP + AMQP connection is slow and expensive. One long-lived
   connection per app, reused for every publish, is the standard practice.
