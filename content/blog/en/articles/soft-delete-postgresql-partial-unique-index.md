---
title: Soft delete in PostgreSQL — a partial unique index and no global query filter
description: Part 29 of the series about building a Telegram task tracker in a tiny team. Why deleting a task also removed every record about it from the history, how we introduced soft delete for organizations, spaces, boards, statuses, tasks and comments, why a unique index needed a condition, and which bugs we fixed afterwards.
seoTitle: Soft Delete in PostgreSQL with a Partial Unique Index
seoDescription: Part 29: soft delete in PostgreSQL and EF Core — a deleted_at column, a partial unique index, no HasQueryFilter, and the bugs we found after the release.
type: article
series: architecture-first
part: 29
createdAt: 2026-12-24 15:15
updatedAt: 2026-12-25 14:12
projects: [boards]
tags: [devlog, dotnet, database, architecture]
---

> **Architecture First: Building a Jira Alternative in a Tiny Team, AI-Assisted** — Part 29.
> In the [previous article](account-linking-google-telegram-sign-in) we linked Google and Telegram accounts and marked the empty user left over as deleted. By then soft delete already worked for tasks, spaces and the other content of Boards. This article is about how it appeared.

## The short version

How soft delete works in Boards:

1. It started with a bug: once a task was deleted, every record about it disappeared from the organization history, including the record of the deletion itself.
2. A delete no longer erases the row. It fills in `DeletedAt` and `DeletedByUserId`. When a space is deleted, its boards, statuses and tasks are marked the same way.
3. The unique index on the space key got the condition `deleted_at IS NULL`, so the key of a deleted space can be used again.
4. We have no EF Core global query filter: we want to see the condition in the query itself.
5. The condition was forgotten in several queries, and we fixed those bugs after the release.

## Why the history disappeared together with the task

We built the [change history](audit-log-change-history-one-transaction) to show what happened to a task. For deleted tasks it did not.

The organization history is shared, but a member sees only the records from the spaces they can read. A record stores only the task id, and the space is found through the task itself:

```csharp
var query = context.OrganizationLogs
    .Where(x => x.OrganizationId == request.AuthData.OrganizationId)
    .Where(x =>
        (x.EntityType == LogEntityType.Issue
         && context.Issues.Any(i => i.Id == x.EntityId
             && readableSpaceIds.Contains(i.Status!.Epic!.SpaceId)))
        || (x.EntityType == LogEntityType.Comment
            && context.IssueComments.Any(c => c.Id == x.EntityId
                && readableSpaceIds.Contains(c.Issue!.Status!.Epic!.SpaceId))));
```

A delete erased the task row, and the `context.Issues.Any(...)` condition no longer matched. The history records stayed in the database, but nobody could see them. Once a space was deleted, the records about all of its tasks disappeared the same way.

Our first fix was different: we saved the space id and the task key in the history record. It worked and all the tests passed, but we rolled it back. It fixed only the history, and every later feature that needed data about deleted tasks would have had to solve the same problem again. The cause was that a delete destroyed data, so we decided to change the delete itself.

## Soft delete: `DeletedAt` instead of removing the row

Soft delete was added to the six entities that make up the content of Boards: organization, space, board, status, task and comment. Each of them got two fields:

```csharp
/// UTC timestamp the space was soft-deleted at, or null if it is active.
public DateTime? DeletedAt { get; set; }

/// The user who soft-deleted the space, if any.
public Guid? DeletedByUserId { get; set; }
public User? DeletedByUser { get; set; }
```

The foreign key to the user is configured with `OnDelete(DeleteBehavior.SetNull)`: if the user row is ever removed from the database, the task stays and only the name of the person who deleted it is lost.

Permissions, attachments, retrospective votes and links to Telegram chats are still hard-deleted. The history does not show them on their own, and the rules for soft-deleting them would have to be worked out for each entity.

Task numbers did not have to change. They come from the [space counter](issue-numbers-postgres-insert-on-conflict-counter) and are not calculated from existing tasks, so a new task never gets the number of a deleted one.

## Cascade soft delete: a space with everything in it

Before, the database removed most of the related rows itself, through cascading foreign keys. That cascade does not apply to an `UPDATE`, so now the service marks everything inside the space:

```csharp
await using var transaction = await context.Database.BeginTransactionAsync(cancellationToken);

var deletedAt = dateTimeProvider.UtcNow;

var epicIds = context.Epics
    .Where(x => x.SpaceId == id)
    .Select(x => (long?)x.Id);

var statusIds = context.Statuses
    .Where(x => epicIds.Contains(x.EpicId))
    .Select(x => (long?)x.Id);

await context.Issues
    .Where(x => statusIds.Contains(x.StatusId))
    .ExecuteUpdateAsync(u => u
        .SetProperty(p => p.DeletedAt, deletedAt)
        .SetProperty(p => p.DeletedByUserId, deleterId),
        cancellationToken);

// the same update for statuses, epics and the space itself

await transaction.CommitAsync(cancellationToken);
```

`epicIds` and `statusIds` are subqueries, not loaded lists, so each table takes one `UPDATE` no matter how many tasks the space has. Comments are not marked: they are opened only through their task. Deleting a board or an organization works the same way.

Deleting a status changed too. Its tasks used to move to the first of the board's remaining statuses. Now they are deleted together with it.

Soft delete has a downside too: deleted data still takes up space in the database. There is no automatic cleanup yet: under the [privacy policy](https://laraue.com/privacy), such rows are erased for good only together with the account, at the user's request. We plan to change this for organizations: after an organization is deleted, a background worker will erase all of its data.

## A partial unique index in PostgreSQL for the space key

A space key such as `BRD` is unique within an organization, and a unique index enforces that. With soft delete the row of a deleted space stays in the table, and an ordinary index would not allow a new space with the same key. The user would not be able to tell why the key was taken.

PostgreSQL lets an index have a condition. Such an index is called partial: it contains only the rows that match the condition. A `UNIQUE` constraint in PostgreSQL cannot have a `WHERE` condition, so a unique constraint would not work here, only a unique index. In EF Core the condition is set with `HasFilter`:

```csharp
entity
    .HasIndex(x => new { x.OrganizationId, x.Key })
    .IsUnique()
    .HasFilter("deleted_at IS NULL");
```

In the database it looks like this:

```sql
CREATE UNIQUE INDEX ix_spaces_organization_id_key
    ON spaces (organization_id, key)
    WHERE deleted_at IS NULL;
```

There can be any number of deleted spaces with the same key. A test creates the space `REU`, deletes it, creates a new one with the same key, and checks that the table has two rows and only one of them is not deleted.

The code needed the same condition. For example, when a space moves to another organization, we check in advance whether its key is free there, and that check now looks only at spaces that are not deleted.

## Why there is no EF Core global query filter

EF Core has `HasQueryFilter` for soft delete: the condition is set once in the model and added to every query for the entity. We decided against it because we prefer explicit to implicit. We want code opened on GitHub to show right away how it works. A global filter is not visible in the query, and we would have to remember that it exists.

There was a technical reason too. Some queries in Boards run through linq2db on top of the EF Core model, and we had not verified whether it honors `HasQueryFilter`. An ordinary condition in the query works the same way in both libraries.

Instead of the filter, we added extension methods for ordinary reads:

```csharp
public static class DatabaseContextActiveEntityExtensions
{
    public static IQueryable<Issue> ActiveIssues(this DatabaseContext context) =>
        context.Issues.Where(x => x.DeletedAt == null);

    public static IQueryable<Space> ActiveSpaces(this DatabaseContext context) =>
        context.Spaces.Where(x => x.DeletedAt == null);

    // the same for epics, statuses, organizations and comments
}
```

The history uses `context.Issues` directly, and its query did not have to change.

Both ordinary queries and the history need access checks, so the methods that perform them got an `includeDeleted` parameter:

```csharp
Task<AccessLevels?> GetAccessLevelsByIssueId(
    OrganizationAuthData authData,
    long issueId,
    bool includeDeleted,
    CancellationToken cancellationToken);
```

It has no default value, so every call has to choose. When soft delete was introduced, only the history passed `true`: the history of a deleted task is available to anyone who can read its space.

## What we had to fix after the release

The compiler does not report a condition missing from a query. All three bugs below came from that.

**Search returned a 500.** To show the spaces of the tasks it found, search built a dictionary of spaces by key and read them from `context.Spaces`. One organization had a deleted space and a live one with the same key, and `ToDictionary` threw an exception about a duplicate key. The partial index allows such a pair, but the code still treated the key as unique across the whole table. Switching to `ActiveSpaces()` was enough to fix it.

**Deleted statuses came back in the board settings.** The query started from boards that were not deleted, but took the statuses from the `x.Statuses` navigation property, which `ActiveStatuses()` does not affect. The settings showed a deleted status and sent its id back on save, and the backend rejected the request, so the settings of such a board could not be saved. The condition was added to the query itself:

```csharp
Statuses = x.Statuses!
    .Where(s => s.DeletedAt == null)
    .Select(s => new EpicColumnDto { /* ... */ })
    .ToArray(),
```

**Deleting a space lost the data about earlier deletions.** The code shown above takes tasks from `context.Issues`, so it also updated the ones deleted before: their deletion date and author were replaced with new ones. Besides, deleting a board or a space wrote nothing to the history of its tasks. Now deleting a board, a space or a status calls a shared method that marks only tasks not deleted yet and adds a history record for each one.

## A key that is already taken: 400 instead of 500

Along with the search bug we found another one in the logs: if a space key was already taken by a live space, the index rejected the insert and the user got a 500. Soft delete had nothing to do with it, but we fixed both bugs together.

Checking the key in advance would not help with two simultaneous requests: both would see that the key is free. So we handle the violation of the index itself:

```csharp
// The unique index is the only race-free check, so a duplicate key is detected by the violation itself.
private static bool IsSpaceKeyViolation(Exception ex)
{
    var pgException = ex as PostgresException ?? ex.InnerException as PostgresException;

    return pgException is
    {
        SqlState: PostgresErrorCodes.UniqueViolation,
        ConstraintName: Constraints.SpaceKeyIndexName,
    };
}
```

The exception is checked in two forms because `SaveChangesAsync` wraps the PostgreSQL error in a `DbUpdateException`, while `ExecuteUpdateAsync`, which renames a space, does not. The index name is a constant, and the same constant sets it in the model through `HasDatabaseName`. Now the API returns a 400 with a message that a space with this key already exists.

## Results

- **The history of deleted tasks is kept.** The downside is that deleted rows take up space in the database.
- **Only the content is soft-deleted.** Permissions, attachments, votes and chat links are hard-deleted.
- **The service marks nested entities.** One `UPDATE` per table, all in one transaction.
- **The key of a deleted space can be used again.** A partial unique index makes it possible.
- **There is no global filter.** The condition is visible in every query, but we have to make sure ourselves that it is not forgotten.
- **Deleted data cannot be restored in the app yet.** The data for it is there, but we have not built the feature.

## What comes next

The profile of a Boards user lives in Identity, a separate service shared by the Laraue products. How we unify the users of different products is covered in a [separate article](one-user-across-products-identity-service).
