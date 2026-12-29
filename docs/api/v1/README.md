# Loyalty API v1: build notes, decisions and examples

Status: **live in production since 29 December 2026 (PR #31). Not deployed to a sandbox.** Last updated 29 December 2026.

Client developers need only [GUIDE.md](GUIDE.md) and the contract, [openapi.yaml](openapi.yaml). This document sits beside the client's "Loyalty app API build spec" (27 December 2026). This file records where the spec and the current code differ, what we assume until the client decides, and a worked example for every endpoint. All IDs, names, codes and keys below are made up.

## 1. What v1 is

- A read-only, server-to-server API under `/api/v1`, for other apps owned by the same business.
- Nothing in v1 changes loyalty data. The only write is `ApiKey.lastUsedAt`.
- The spec's due date is 31 December 2026.
- [GUIDE.md](GUIDE.md#what-the-api-can-and-cant-do) lists everything a client app can and can't do.
- Not in v1: writing points, outgoing webhooks, order history, renewal dates, XP or levels, and any change to `widget-data/*` or `webhooks/*`.

## 2. Open questions and what we assume for now

These are still open. v1 follows the "For now" column, and each answer can be changed later without redesigning the API.

| # | Question for the client | For now | If the answer differs |
| --- | --- | --- | --- |
| Q1 | How will the app learn about cancellations made in NB Memberships? | Return the cancellations the app already stores, which come from Appstle only | Add an NB Memberships cancellation source. This is separate work, outside v1. |
| Q2 | Who maintains the `member:*` and `*_sub` customer tags, and are they right for every member? | Trust the tags, as the spec says | Change `membershipFromTags.js` only |
| Q3 | Is the leaderboard for all customers, or only those a client app has linked? | All customers, minus blocked and excluded ones | Add a filter to the leaderboard query |
| Q4 | Which staff and demo accounts are excluded from the leaderboard? | Empty list. The spec mentions two accounts that received points for video recordings, but gives no customer IDs. | Add the IDs to `leaderboardExcludedCustomerIds`. No code change. |
| Q5 | Should the customer endpoint return `email`? | Yes, as the spec says | Remove it before the first client goes live. Removing it later needs `/api/v2`. |
| Q6 | Does 31 December mean live in production, or working in the sandbox? | Sandbox first, production after the client has tested | Bring the production release forward |

## 3. Where the spec and the code differ

### 3.1 NB Memberships cancellations are not recorded

Cancellations reach the app only through the Appstle webhook, `webhooks/appstle/subscription_cancelled`. No handler for an NB Memberships cancellation was found. The app does read NB Memberships' order data for renewals.

**Example.** Sam cancels in Appstle: the event is stored and the API returns it. Alex cancels in NB Memberships: nothing is stored, the API returns an empty list, and Alex's points are not reset.

The second effect is not limited to the API. It applies to the points reset feature itself.

### 3.2 A scheduled reset would be reported as skipped

The spec maps "`skipReason` set" to `SKIPPED`. The code also sets `skipReason = "WAITING_PERIOD_END"` while a reset is waiting. Check in this order, first match wins:

| Order | Stored values | API `status` |
| --- | --- | --- |
| 1 | `restoredAmount > 0` | `RESTORED` |
| 2 | `resetApplied = true` | `APPLIED` |
| 3 | `skipReason = "WAITING_PERIOD_END"` | `SCHEDULED` |
| 4 | Any other `skipReason` (for example `RESUBSCRIBED`, `ALREADY_ZERO`) | `SKIPPED` |
| 5 | No `skipReason` yet (event still being processed) | `SCHEDULED`, with `scheduledFor: null` |

`RESTORED` also covers a partial restore, so clients should read `pointsRestored` for the amount.

Resets already waiting when the new column is added have no `resetDueAt`. For those, read `runAt` from the job whose key is `SUBSCRIPTION_RESET_DUE:<svixId>`.

### 3.3 One referral status is missing from the spec's table

`PENDING` is the database default for `Referral.status`. New referrals are created as `ACTIVE` or `PENDING_APPROVAL`, but a `PENDING` row is possible. Return it as `PENDING`. Return any status we don't recognise as `PENDING` too, and log a warning.

### 3.4 Smaller points

| Topic | What the code does | What we do in the API |
| --- | --- | --- |
| Vouchers | A referred friend's first-order discount is also a `Reward` with a code, and has no `pointsCost` | Include it, with `pointsCost: null` |
| `points.lifetime` | A negative manual adjustment lowers it. Spending, refunds and resets don't. | Return as stored and say so in `openapi.yaml` |
| Transaction `status` | The database default is `APPROVED`; `PENDING` and `COMPLETED` are also used | Return as stored. Clients must accept unknown values. |
| Adjustments | A negative adjustment stops at a balance of 0, so `points` can be larger than the real change | Clients use `balanceAfter` and don't add up `points` |
| `pointsEarned` on referrals | Both sides of a referral can earn points | Count only `EARN` rows belonging to this customer on referrals they sent |
| Email | The stored email can be out of date | Return the stored email. The customer ID is the identifier to rely on. |
| Test and live keys | The app had no setting that says which environment it is | `API_KEY_ENVIRONMENT` (see section 7). A key with the wrong prefix is rejected. |
| Earning rules | `pointsType` and `pointsValue` are never filled in (always `FIXED` and 0). The real values are in the rule's `conditions`. | Read them from `conditions`, and add `perAmount`, `hasOverrides`, `referredPoints` and `reviewPoints` |
| Voucher titles in the catalogue | Stored as `Voucher {{currency_value}}` | Fill in the amount, for example `Voucher A$20` |
| Members with both tier tags | Nothing prevents it | Return `tier_two` |
| Voucher start and end dates | The app doesn't enforce them | Return them, and list every voucher that is switched on |

## 4. Calling the API

Every request needs a key in the `Authorization` header. Keys must stay on a server, never in a browser or app bundle.

```bash
curl "$BASE_URL/api/v1/customers/7012345678901" \
  -H "Authorization: Bearer $LOYALTY_API_KEY" \
  -H "X-Request-Id: req_8f2c1d"
```

- The customer ID can be the number or the full GID. A GID in a path must be URL-encoded: `gid%3A%2F%2Fshopify%2FCustomer%2F7012345678901`.
- Limits are 600 requests a minute per client, and 30 a minute for email lookup.

| Scope | Allows |
| --- | --- |
| `customers:lookup` | Email lookup |
| `customers:read` | The five customer endpoints |
| `leaderboard:read` | Leaderboard |
| `catalogue:read` | Catalogue |

## 5. Endpoint examples

### 5.1 Find a customer by email

The calling app must first confirm that the member owns the email address.

```bash
curl -X POST "$BASE_URL/api/v1/customers/lookup" \
  -H "Authorization: Bearer $LOYALTY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "email": "member@example.com" }'
```

```json
{ "customerId": "gid://shopify/Customer/7012345678901", "enrolled": true }
```

`enrolled: false` means the customer is in Shopify but has no loyalty record. Save the ID and use it from then on.

### 5.2 Customer

`GET /api/v1/customers/7012345678901`

```json
{
  "customerId": "gid://shopify/Customer/7012345678901",
  "status": "ACTIVE",
  "firstName": "Sam",
  "lastName": "Lee",
  "email": "sam@example.com",
  "enrolledAt": "2026-07-18T03:22:10Z",
  "points": { "balance": 5180, "lifetime": 9200 },
  "membership": { "active": true, "tier": "tier_one", "plan": "monthly", "source": "shopify_tags" },
  "referralCode": "SAMLEE42",
  "ordersCount": 7,
  "asOf": "2026-12-20T09:15:00Z"
}
```

| Customer's Shopify tags | `membership` |
| --- | --- |
| `member:tier_one`, `monthly_sub` | `active: true`, `tier: "tier_one"`, `plan: "monthly"` |
| `member:tier_two`, `yearly_sub` | `active: true`, `tier: "tier_two"`, `plan: "yearly"` |
| `member:none`, or no tags | `active: false`, `tier: null`, `plan: null` |
| Shopify could not be reached | `membership: null`, which means unknown, not "not a member" |

`balance` can be negative after a refund of points already spent. `ordersCount: null` means unknown, not 0.

### 5.3 Points history

`GET /api/v1/customers/7012345678901/transactions?limit=2`

```json
{
  "data": [
    {
      "id": "48211", "type": "EARN", "points": 1180, "balanceAfter": 5180,
      "activity": "Earned 1,180 pts for order #10452", "status": "COMPLETED", "event": "ORDER",
      "orderId": "gid://shopify/Order/6123456789012", "rewardId": null,
      "createdAt": "2026-12-19T22:04:51Z"
    },
    {
      "id": "47950", "type": "REDEEM", "points": -4000, "balanceAfter": 4000,
      "activity": "Redeemed A$20 voucher", "status": "COMPLETED", "event": null,
      "orderId": null, "rewardId": "912",
      "createdAt": "2026-12-10T08:12:30Z"
    }
  ],
  "nextCursor": "eyJpZCI6NDc5NTB9"
}
```

For the next page, send the cursor back unchanged: `?limit=2&cursor=eyJpZCI6NDc5NTB9`. `nextCursor: null` means there are no more. Add `since=2026-12-01T00:00:00Z` to get only newer rows.

### 5.4 Vouchers and prizes

`GET /api/v1/customers/7012345678901/rewards`

```json
{
  "vouchers": [
    {
      "id": "912", "title": "A$20 off", "code": "NBL-7Q2K-9XPA", "pointsCost": 4000,
      "status": "ACTIVE", "createdAt": "2026-12-10T08:12:30Z", "usedAt": null, "expiresAt": null
    },
    {
      "id": "640", "title": "Referral discount voucher", "code": "NBL_A3K9XZT_REFERRAL", "pointsCost": null,
      "status": "USED", "createdAt": "2026-07-18T03:25:00Z", "usedAt": "2026-07-20T01:10:00Z", "expiresAt": null
    }
  ],
  "prizeClaims": [
    {
      "id": "55", "title": "Lens cloth", "imageUrl": "https://cdn.shopify.com/example/lens-cloth.jpg",
      "pointsCost": 3000, "status": "FULFILLED", "createdAt": "2026-11-02T01:00:00Z",
      "fulfilledAt": "2026-11-04T05:30:00Z", "completedAt": null, "trackingInfo": "AP123456789AU"
    }
  ]
}
```

### 5.5 Referrals

`GET /api/v1/customers/7012345678901/referrals`

```json
{
  "referralCode": "SAMLEE42",
  "summary": { "sent": 2, "completed": 1, "pointsEarned": 2500 },
  "referrals": [
    { "id": "322", "friendName": "Jo K.", "status": "AWAITING_FULL_PRICE", "rewardGiven": false, "createdAt": "2026-12-02T07:45:00Z" },
    { "id": "301", "friendName": "Alex P.", "status": "COMPLETED", "rewardGiven": true, "createdAt": "2026-10-01T04:00:00Z" }
  ],
  "referredBy": { "status": "COMPLETED", "discountCode": "NBL_A3K9XZT_REFERRAL" }
}
```

`referredBy` is `null` when the customer did not join through a referral. A reward held for a fraud check shows only as `PENDING`.

### 5.6 Subscription cancellations

`GET /api/v1/customers/7012345678901/subscription-events`

A reset that is waiting for the paid period to end:

```json
{
  "data": [
    {
      "id": "1702",
      "contractId": "gid://shopify/SubscriptionContract/28765432101",
      "cancellationRequestedAt": "2026-12-05T10:00:00Z",
      "paidThroughAt": "2027-01-04T10:00:00Z",
      "pointsReset": {
        "status": "SCHEDULED", "scheduledFor": "2027-01-04T10:00:00Z",
        "appliedAt": null, "pointsRemoved": null, "pointsRestored": 0
      }
    }
  ]
}
```

The same `pointsReset` after the reset runs:

```json
{
  "status": "APPLIED", "scheduledFor": "2027-01-04T10:00:00Z",
  "appliedAt": "2027-01-04T10:00:12Z", "pointsRemoved": 5180, "pointsRestored": 0
}
```

An empty `data` list does not prove that the customer never cancelled. See 3.1.

### 5.7 Leaderboard

`GET /api/v1/leaderboard?by=lifetime&limit=2`

```json
{
  "by": "lifetime",
  "data": [
    { "rank": 1, "customerId": "gid://shopify/Customer/7012345678901", "displayName": "Sam L.", "points": 48210 },
    { "rank": 2, "customerId": "gid://shopify/Customer/7012345678955", "displayName": "Alex P.", "points": 41975 }
  ],
  "asOf": "2026-12-20T09:15:00Z"
}
```

`by` is `points` (current balance) or `lifetime`. Results can be up to 5 minutes old.

### 5.8 Catalogue

`GET /api/v1/catalogue`

```json
{
  "earningRules": [
    { "event": "ORDER", "name": "Direct Purchase", "pointsType": "PER_AMOUNT", "pointsValue": 1, "perAmount": 10, "hasOverrides": false, "description": "Customer places an order" },
    { "event": "REFERRAL", "name": "Refer a Friend", "pointsType": "FIXED", "pointsValue": 100, "referredPoints": 50, "description": "Customer refers a friend" },
    { "event": "REVIEW", "name": "Loox Review Written", "pointsType": "FIXED", "pointsValue": null, "reviewPoints": { "text": 10, "photo": 20, "video": 30 }, "description": "Customer writes a review" }
  ],
  "vouchers": [
    { "id": "12", "title": "A$20 off", "pointsCost": 4000, "discountType": "fixed", "rewardValue": 20, "minOrderAmount": null, "startDate": null, "endDate": null }
  ],
  "prizes": [
    { "id": "3", "title": "Lens cloth", "description": "Microfibre cloth", "imageUrl": "https://cdn.shopify.com/example/lens-cloth.jpg", "pointsCost": 3000 }
  ]
}
```

- `PER_AMOUNT` above means 1 point for every A$10 spent. `hasOverrides: true` means some products or billing intervals earn a different rate.
- `pointsValue: null` on reviews means the review types earn different amounts. Read `reviewPoints`, where `null` means that type earns nothing.

## 6. Errors

Every error has the same shape. Quote `requestId` when reporting a problem.

```json
{
  "error": {
    "code": "CUSTOMER_NOT_FOUND",
    "message": "No loyalty record for this customer.",
    "requestId": "req_8f2c1d"
  }
}
```

| HTTP | Code | Example cause | What the caller should do |
| --- | --- | --- | --- |
| 400 | `INVALID_REQUEST` | `limit=500` | Fix the request |
| 401 | `UNAUTHORIZED` | Key missing, unknown or revoked | Check the key |
| 403 | `FORBIDDEN` | Calling the leaderboard without `leaderboard:read` | Ask for the scope |
| 404 | `CUSTOMER_NOT_FOUND` | Customer has no loyalty record | Treat as not enrolled |
| 405 | `METHOD_NOT_ALLOWED` | `POST` to a `GET` endpoint | Fix the method |
| 429 | `RATE_LIMITED` | 31st email lookup in a minute | Wait for `Retry-After` seconds |
| 500 | `INTERNAL_ERROR` | Unexpected fault | Report it with the request ID |
| 503 | `UNAVAILABLE` | Database or Shopify unavailable | Retry after a short wait |

## 7. Running it

### Settings

| Variable | Production | Sandbox |
| --- | --- | --- |
| `API_KEY_ENVIRONMENT` | Not needed; `live` is the default when `NODE_ENV=production` | **Must be `test`** |
| `LOG_LEVEL` | The default, `warn`, logs only refused and failed API calls. Set `info` to log every call. It applies to the whole app, so expect more logs. | `info` |

### Clients and keys

The simplest way is the **API Access** page in the app's menu. It creates apps and keys, revokes them, deletes apps that are turned off, shows when each key was last used, manages leaderboard exclusions, and has downloads of the guide and contract for the developer. The spec has no admin screen in v1; this page is an addition. Anyone who can open the app in Shopify admin can use it, and each change is logged without the key.

The scripts below do the same from a terminal.

Run these where `DATABASE_URL` points at the right database. Each prints the database host first. A key is shown once and can't be recovered.

```bash
# New client and its first key
node scripts/api-clients/create.js --shop example.myshopify.com --slug member-app --name "Member app" --env test --scopes customers:read,catalogue:read

# Replace a key without downtime: add a second, move the app to it, revoke the first
node scripts/api-clients/keys.js add    --shop example.myshopify.com --slug member-app --env test
node scripts/api-clients/keys.js list   --shop example.myshopify.com --slug member-app
node scripts/api-clients/keys.js revoke --shop example.myshopify.com --slug member-app --id 1
```

In production, open a shell in the running app service, where `DATABASE_URL` is already set, and use `--env live`. Until a client is created there, every API call is refused with 401.

### Leaderboard exclusions

Use the API Access page, or add customer GIDs to `leaderboardExcludedCustomerIds` in `AppSettings.settings`. Changes show within 5 minutes.

```json
{ "leaderboardExcludedCustomerIds": ["gid://shopify/Customer/7012345678901"] }
```

### Where the code is

| Path | Contents |
| --- | --- |
| `app/api-routes/v1/` | One thin route per endpoint |
| `app/controller/api/handleApiRequest.js` | The steps every endpoint shares |
| `app/controller/api/serializers/` | The only place that decides which fields leave the app |
| `app/controller/api/manageClients.js` | Creates and changes clients and keys, for both the page and the scripts |
| `app/layout/api-access/` | The API Access page |
| `scripts/test/api*.test.js` | Unit tests, `npm run test:unit` |
| `scripts/e2e/api.mjs` | Full checks against a throwaway database, `npm run test:e2e` |

## 8. Before production

- [x] Every endpoint matches `openapi.yaml`, checked over HTTP on the development store
- [x] Unit and end-to-end tests cover keys, scopes, revoked keys, rate limits, paging and the status mappings
- [x] A `test` key can't read live data
- [x] Logs carry request IDs and contain no keys or emails
- [ ] Q1 to Q6 are answered, or the client has accepted the "For now" column
- [ ] The migration has run cleanly on a copy of production data
- [ ] The sandbox runs this code, with its own database and `API_KEY_ENVIRONMENT=test`. Not checked yet: `nbl-dev.app-handler.com` responds, but we don't know which code or database it runs.
- [ ] The sandbox has the three test customers from the spec. The seed script refuses any database that isn't local.
- [ ] A client developer has called every endpoint in the sandbox
