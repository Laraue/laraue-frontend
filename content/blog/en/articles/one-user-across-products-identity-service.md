---
title: One User Across Several Products — How Our .NET Identity Service Works
description: How we see the total number of Laraue users and which products each of them uses. A simple internal gRPC service in .NET, a global user id, moving the users we already had, and two bugs we had to fix.
seoTitle: One User Across Several Products: a .NET Identity Service
seoDescription: A global user id for several products: an internal gRPC service in .NET, get-or-create without duplicates, moving existing users, and HTTP_1_1_REQUIRED.
type: article
createdAt: 2026-12-24 17:04
updatedAt: 2026-12-24 17:04
projects: [boards, learn-language]
tags: [dotnet, architecture, database, authentication]
---

Laraue has several products, and the same person can use two of them at once. Each product has its own database and its own users table. This article is about Identity, the service that brings the users of several products together.

## The short version

1. We wanted to see how the total number of Laraue users grows and which products they use, and later to have one account for all products.
2. For that we wrote a simple internal service. It gives a person a global id and records the products they have appeared in.
3. Sign-in methods are stored separately from the user. So when Google sign-in was added, the users table did not have to change.
4. Users of the first product got their global ids right in a migration, while for the second one we had to ask Identity about every user.
5. Two bugs, one with the gRPC port and one with exception handling, were not found by the tests.

## Why we built our own service

While users were stored only in the databases of the products, we had no overall picture. We wanted to see how the number of Laraue users grows as a whole and which products they use. We will also need such a database to have one Laraue account for all products later.

At that moment we did not understand yet what a shared account would require, so we decided to build something simple for one task: bring the users together in one place. People signed in to both products through Telegram, and the first version of the service had a single method:

```protobuf
service UserIdentityService {
  rpc CreateUserIfNotExists (CreateUserIfNotExistsRequest) returns (CreateUserIfNotExistsResponse);
}

message CreateUserIfNotExistsRequest {
  int64 telegram_id = 1;
  optional string telegram_username = 3;
  optional string telegram_first_name = 4;
  optional string telegram_last_name = 5;
  optional string telegram_language_code = 6;
}

message CreateUserIfNotExistsResponse {
  string user_id = 1;
}
```

If the Telegram account is already known, the method returns its owner; if not, it creates a new user. The `x-laraue-service-id` header tells which product is calling: the client is configured once when the product starts and adds the header to every call.

The code of the service is [on GitHub](https://github.com/Laraue/Laraue.Apps.Identity), and we publish the contract together with the client as a NuGet package.

## How many users we have and what they use

When this method is called, Identity checks whether the product is already recorded for the user, and adds a row if it is not:

```csharp
public class UserService
{
    public Guid UserId { get; set; }

    public ServiceId ServiceId { get; set; }

    public DateTimeOffset FirstSeenAt { get; set; }
}
```

There is one row per user and product, with the date of the first call. At first the data was only collected, and a month later we added metrics: every 30 seconds Identity counts the users in the database and exposes the numbers to Prometheus. This is how the users of each product are counted:

```csharp
var byService = await context.UserServices
    .Where(x => x.User!.MergedIntoUserId == null)
    .GroupBy(x => x.ServiceId)
    .Select(x => new { ServiceId = x.Key, Count = x.LongCount() })
    .ToListAsync(cancellationToken);
```

A person who uses both [Laraue Boards](https://boards.laraue.com) and the [Telegram bot for learning words](language-bot-history) counts in both products, but only once in the total. Users who were merged into others when linking accounts are not counted.

A Grafana dashboard shows the total number of users, the users of each product and new sign-ups. A separate chart shows how many existing users started using one more product. The data of a single product cannot tell that.

## The user and the sign-in methods are separate

In the first version a global user had only an id and a creation date. The Telegram account is stored in a separate table:

```csharp
public class User
{
    public Guid Id { get; set; }

    public DateTimeOffset CreatedAt { get; set; }
}

public class TelegramAccount
{
    public long TelegramId { get; set; }

    public Guid UserId { get; set; }

    // Name, username and language from Telegram
}
```

The primary key of the table is the Telegram id itself. The value comes from outside, so the EF Core model marks it with `ValueGeneratedNever()`: by default EF Core expects the database to generate a numeric key.

When Boards needed Google sign-in, a `GoogleAccount` table appeared next to it. The Telegram method stayed the same, and the bot, connected after that, sends a Telegram id and gets a `Guid`. How a second sign-in method is connected to the same user is described [in the article about account linking](account-linking-google-telegram-sign-in).

Later the profile moved to Identity too: the name other people see and the initials. Before that, Boards built them itself from the Telegram fields.

## What Identity does not do

Identity does not verify Telegram and Google sign-ins and does not issue tokens. The Boards backend checks the Telegram signature and the Google token and issues the JWT, and Identity receives data that is already verified.

There is no single account for all products and no single sign-on yet either. Only Boards has a web sign-in today. When a second product needs one, we plan to move the sign-in to Identity and make it an OIDC provider. By then every user will already have a global id.

## Create if missing: two requests at once

Two requests about a new user can arrive at the same time, and both see that the account does not exist yet. The primary key prevents a duplicate, and the request that lost returns the user created by the other one:

```csharp
try
{
    await context.SaveChangesAsync(cancellationToken);
    return newUser.Id;
}
catch (DbUpdateException)
{
    context.Entry(newUser).State = EntityState.Detached;
    context.Entry(newAccount).State = EntityState.Detached;

    return await context.TelegramAccounts
        .Where(x => x.TelegramId == telegramId)
        .Select(x => x.UserId)
        .SingleAsync(cancellationToken);
}
```

This code has a bug, described below.

## When Identity is unavailable

On sign-up a product calls Identity first and only then creates a record in its own database. If Identity does not respond, the sign-up fails. We chose this order so that no product has users Identity does not know about.

A user who is already registered is found in the product's own database, so an Identity outage does not stop them from signing in.

## Moving the users we already had

By the time Identity appeared, both products already had users, and each of them needed a global id.

**Boards was the first product.** Identity had no users yet, so the ids could simply be generated in a migration:

```sql
UPDATE users SET global_user_id = gen_random_uuid() WHERE global_user_id IS NULL;
```

Then we moved these users to Identity by hand, with the same ids.

**That would not have worked for the bot.** Some of its users could already be in Identity because of Boards, and a random id would have turned one person into two. So the bot asked for the id of every user, and we split the schema change into two migrations: the first added a column that allows `NULL`, the second made it required and created a unique index. The backfill ran between them when the application started:

```csharp
var migrator = db.GetService<IMigrator>();
await migrator.MigrateAsync(DatabaseContext.AddGlobalUserIdMigration);
await scope.ServiceProvider.GetRequiredService<GlobalUserIdBackfill>().RunAsync(CancellationToken.None);
await db.Database.MigrateAsync();
```

The backfill took only users without an id, so it could be started again after a failure. Users were processed in batches of 100, with a 50 ms pause between calls so as not to overload Identity. Once everyone had an id, we removed this code and went back to a plain `MigrateAsync()`.

## gRPC without TLS: the HTTP_1_1_REQUIRED error

Identity is reachable only inside the internal network, so it works without TLS. Besides gRPC, it needs ordinary HTTP endpoints for the health check and metrics. At first all of them shared one port:

```csharp
builder.WebHost.ConfigureKestrel(options =>
    options.ConfigureEndpointDefaults(listen => listen.Protocols = HttpProtocols.Http1AndHttp2));
```

The integration tests passed, but every call to the running service failed with `HTTP_1_1_REQUIRED`. The client and the server agree on the protocol version while setting up a TLS connection, through the ALPN extension. Without TLS they cannot do that, and Kestrel uses only HTTP/1.1 on such a port, while gRPC needs HTTP/2. The tests did not show it because `WebApplicationFactory` runs in memory and does not use Kestrel's port settings.

We split the ports:

```csharp
builder.WebHost.ConfigureKestrel(options =>
{
    options.ListenAnyIP(grpcPort, listen => listen.Protocols = HttpProtocols.Http2);
    options.ListenAnyIP(healthPort, listen => listen.Protocols = HttpProtocols.Http1);
});
```

## The language code that broke sign-up

We reserved two characters for the language code from Telegram: `en`, `ru`. But Telegram also sends longer values, such as `pt-br` or `zh-hans`. Users with such a code could not sign up.

The logs had another error as well: `Sequence contains no elements`. It came from the code in the section about simultaneous requests, which took any `DbUpdateException` as a sign that another request had already created the user. PostgreSQL rejected the value that was too long, and the code looked for an existing user and did not find one. The request ended with this second error.

We widened the column to 35 characters and added a condition to the `catch`:

```csharp
catch (DbUpdateException e) when (IsUniqueViolation(e))

private static bool IsUniqueViolation(DbUpdateException exception)
{
    return exception.InnerException is PostgresException { SqlState: PostgresErrorCodes.UniqueViolation };
}
```

Now only a uniqueness violation is handled this way, and other errors reach the product that made the call.

## Results

- **We see the growth as a whole.** We know the total number of users, the number of users of each product, and how many people started using a second one.
- **Sign-up depends on Identity.** If it is unavailable, a new user cannot sign up in any product.
- **One account for all products is still ahead.** For now Identity stores the users, and each product is responsible for signing them in.
- **One person can still end up as two users.** For example, if they signed in to Boards with Google and use the bot through Telegram. They cannot connect that Telegram account in Boards: Identity does not give away an account whose owner is already known to another product. We cannot merge such users yet, and they count twice in the total.
