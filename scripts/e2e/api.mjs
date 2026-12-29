/**
 * End-to-end checks of /api/v1 against the throwaway e2e database: the real
 * route modules, controllers and cancellation job, with only Shopify's GraphQL
 * client replaced. Run through `npm run test:e2e`.
 */
import { spawnSync } from "node:child_process";
import { suite, check, checkEqual, report } from "../test/lib/assert.js";

const url = process.env.DATABASE_URL ?? "";
if (!/localhost|127\.0\.0\.1/.test(url) || !/e2e$/.test(url.split("?")[0])) { console.error("Refusing: needs the e2e database."); process.exit(1); }

// Capture every log line of the whole run, to check what the app writes to its logs.
process.env.LOG_LEVEL = "debug";
const logs = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const level of Object.keys(realConsole)) {
    console[level] = (...args) => logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
}

const { default: prisma } = await import("../../app/db.server.js");
const { ALL_SCOPES, apiKeyRecord, generateApiKey } = await import("../../app/controller/api/apiKeys.js");
const { runSubscriptionCancelledJob } = await import("../../server/jobs/subscriptionCancelledJob.js");
const { updateSubscriptionCancelResetSettings } = await import("../../app/controller/appSettings/subscriptionCancelResetSettings.js");
const route = async (name) => import(`../../app/api-routes/v1/${name}.jsx`);
const routes = {
    customer: await route("customer"), transactions: await route("customer-transactions"), rewards: await route("customer-rewards"),
    referrals: await route("customer-referrals"), events: await route("customer-subscription-events"),
    lookup: await route("customer-lookup"), leaderboard: await route("leaderboard"), catalogue: await route("catalogue"),
};

const SHOP = "api-e2e.myshopify.com";
const OTHER = "api-e2e-other.myshopify.com";
const gid = (id, type = "Customer") => `gid://shopify/${type}/${id}`;

// ── Fake Shopify ───────────────────────────────────────────────────────────
const shopify = { down: false, calls: 0, tags: {}, emails: {} };
globalThis.__fakeAdmin = {
    graphql: async (query, { variables: v = {} } = {}) => {
        shopify.calls++;
        if (shopify.down) throw new Error("fetch failed for secret@example.com");
        const reply = (data) => ({ json: async () => ({ data }) });
        if (/ApiCustomerTags/.test(query)) return reply({ customer: shopify.tags[v.id] ? { tags: shopify.tags[v.id] } : null });
        if (/ApiCustomerByEmail/.test(query)) return reply({ customerByIdentifier: shopify.emails[v.email] ? { id: shopify.emails[v.email] } : null });
        return reply({ shop: { currencyCode: "AUD", name: "x", myshopifyDomain: SHOP, primaryDomain: { url: "https://x" }, enabledPresentmentCurrencies: ["AUD"] } });
    },
};

// ── Data ───────────────────────────────────────────────────────────────────
await prisma.customer.deleteMany({ where: { session: { shop: { in: [SHOP, OTHER] } } } });
await prisma.session.deleteMany({ where: { shop: { in: [SHOP, OTHER] } } });
const mkSession = (shop) => prisma.session.create({ data: { id: `offline_${shop}`, shop, state: "x", accessToken: "x" } });
const session = await mkSession(SHOP);
const other = await mkSession(OTHER);
const mkCustomer = (id, firstName, lastName, points, extra = {}) => prisma.customer.create({
    data: { shopifyId: gid(id), firstName, lastName, email: `c${id}@example.com`, points, lifetimePoints: points * 2, referralCode: `API${id}`, sessionId: session.id, ...extra },
});
const sam = await mkCustomer(9001, "Sam", "Lee", 5180, { orders: 7 });
const alex = await mkCustomer(9002, "Alex", "Park", 300);
const jo = await mkCustomer(9003, "Jo", "Kim", 900);
await mkCustomer(9004, "Blocked", "One", 99999, { isBlocked: true });
await mkCustomer(9005, "Staff", "Demo", 88888);
const stranger = await mkCustomer(9006, "Other", "Shop", 77777, { sessionId: other.id });
await prisma.appSettings.create({ data: { shop: SHOP, sessionId: session.id, settings: { leaderboardExcludedCustomerIds: [gid(9005)] } } });

const event = await prisma.event.create({ data: { shop: SHOP, sessionId: session.id, type: "ORDER", name: "Direct Purchase" } });
await prisma.pointsRule.create({ data: { sessionId: session.id, eventId: event.id, conditions: { order: { type: "incremental", rate: { amount: 10, points: 1 } } } } });
await prisma.rewardRule.create({ data: { sessionId: session.id, title: "Voucher {{currency_value}}", pointsCost: 4000, discountType: "fixed", rewardType: "orderDiscount", rewardValue: 20 } });
await prisma.rewardRule.create({ data: { sessionId: session.id, title: "Hidden", pointsCost: 1, discountType: "fixed", rewardType: "orderDiscount", isActive: false } });
const prize = await prisma.physicalPrize.create({ data: { sessionId: session.id, title: "Lens cloth", pointsCost: 3000 } });

for (let i = 1; i <= 30; i++) {
    await prisma.transaction.create({ data: { customerId: sam.id, type: "EARN", points: i, balanceAfter: i, status: "COMPLETED", eventId: event.id, reason: "PRIVATE NOTE", activity: `Order ${i}`, metadata: { orderId: gid(i, "Order"), note: "PRIVATE NOTE" }, createdAt: new Date(Date.UTC(2026, 10, i)) } });
}
await prisma.reward.create({ data: { customerId: sam.id, title: "A$20 off", code: "NBL-1", pointsCost: 4000, status: "ACTIVE", discountNodeId: "PRIVATE NOTE" } });
await prisma.reward.create({ data: { customerId: sam.id, title: "Loox review", status: "COMPLETED" } });
await prisma.physicalPrizeClaim.create({ data: { customerId: sam.id, physicalPrizeId: prize.id, pointsCost: 3000, status: "FULFILLED", fulfilledAt: new Date(), adminNote: "PRIVATE NOTE", trackingInfo: "AP1" } });

const mkReferral = (referrerId, referredId, status, extra = {}) => prisma.referral.create({ data: { referrerId, referredId, status, discountCode: `REF${referredId}`, ...extra } });
const used = await mkReferral(sam.id, alex.id, "USED", { rewardGiven: true });
await mkReferral(sam.id, jo.id, "HELD");
const joined = await mkReferral(jo.id, sam.id, "USED");
await prisma.transaction.create({ data: { customerId: sam.id, type: "EARN", points: 2500, balanceAfter: 0, referralId: used.id } });
await prisma.transaction.create({ data: { customerId: sam.id, type: "EARN", points: 50, balanceAfter: 0, referralId: joined.id } });

const mkClient = async (slug, scopes = ALL_SCOPES, { env = "test", sessionId = session.id } = {}) => {
    const key = generateApiKey(env);
    const client = await prisma.apiClient.create({ data: { slug, name: slug, scopes, sessionId, keys: { create: apiKeyRecord(key) } } });
    return { key, client };
};
const main = await mkClient("main");

// ── Request helper ─────────────────────────────────────────────────────────
const call = async (name, { id, query = "", key = main.key, method = "GET", body, headers = {} } = {}) => {
    const request = new Request(`http://localhost/api/v1/x${query}`, {
        method, body, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
    });
    const handler = method === "GET" || method === "HEAD" ? "loader" : "action";
    const response = await routes[name][handler]({ request, params: { customerId: id } });
    return { status: response.status, headers: response.headers, body: await response.json() };
};
const lookup = (email, options) => call("lookup", { method: "POST", body: JSON.stringify({ email }), ...options });
const codeOf = ({ status, body }) => [status, body.error?.code];

await suite("API v1: keys and scopes", async () => {
    await checkEqual("no key", codeOf(await call("customer", { id: "9001", key: null })), [401, "UNAUTHORIZED"]);
    await checkEqual("unknown key", codeOf(await call("customer", { id: "9001", key: generateApiKey("test") })), [401, "UNAUTHORIZED"]);
    await checkEqual("a key in the query string is not accepted", codeOf(await call("customer", { id: "9001", key: null, query: `?api_key=${main.key}` })), [401, "UNAUTHORIZED"]);

    const live = await mkClient("live", ALL_SCOPES, { env: "live" });
    await checkEqual("a live key does not work on a test deployment", codeOf(await call("customer", { id: "9001", key: live.key })), [401, "UNAUTHORIZED"]);
    process.env.API_KEY_ENVIRONMENT = "live";
    await checkEqual("a test key can't read a live deployment", codeOf(await call("customer", { id: "9001" })), [401, "UNAUTHORIZED"]);
    await checkEqual("a live key can", (await call("customer", { id: "9001", key: live.key })).status, 200);
    delete process.env.API_KEY_ENVIRONMENT;

    const narrow = await mkClient("narrow", ["catalogue:read"]);
    for (const name of ["customer", "transactions", "rewards", "referrals", "events", "leaderboard"]) {
        await checkEqual(`${name} needs its scope`, codeOf(await call(name, { id: "9001", key: narrow.key })), [403, "FORBIDDEN"]);
    }
    await checkEqual("lookup needs its scope", codeOf(await lookup("a@b.co", { key: narrow.key })), [403, "FORBIDDEN"]);
    await checkEqual("the scope it has works", (await call("catalogue", { key: narrow.key })).status, 200);

    await prisma.apiKey.updateMany({ where: { apiClientId: narrow.client.id }, data: { revokedAt: new Date() } });
    await checkEqual("a revoked key stops working at once", codeOf(await call("catalogue", { key: narrow.key })), [401, "UNAUTHORIZED"]);
    await prisma.apiClient.update({ where: { id: live.client.id }, data: { isActive: false } });

    await call("customer", { id: "9001" });
    await new Promise((r) => setTimeout(r, 100));
    const stamp = async () => (await prisma.apiKey.findFirst({ where: { apiClientId: main.client.id } })).lastUsedAt;
    const first = await stamp();
    await call("customer", { id: "9001" });
    await new Promise((r) => setTimeout(r, 100));
    await check("lastUsedAt is recorded, at most once a minute", async () => first && (await stamp()).getTime() === first.getTime());
});

await suite("API v1: every response", async () => {
    const ok = await call("customer", { id: "9001", headers: { "X-Request-Id": "req_mine" } });
    await checkEqual("carries the caller's request ID", ok.headers.get("X-Request-Id"), "req_mine");
    await checkEqual("is not cacheable and sends no CORS header", [ok.headers.get("Cache-Control"), ok.headers.get("Access-Control-Allow-Origin")], ["no-store", null]);
    const wrong = await call("customer", { id: "9001", method: "DELETE" });
    await checkEqual("wrong method", [...codeOf(wrong), wrong.headers.get("Allow")], [405, "METHOD_NOT_ALLOWED", "GET"]);
    await checkEqual("GET on lookup", codeOf(await call("lookup")), [405, "METHOD_NOT_ALLOWED"]);
    for (const name of ["customer", "transactions", "rewards", "referrals", "events"]) {
        await checkEqual(`${name}: unknown customer`, codeOf(await call(name, { id: "123" })), [404, "CUSTOMER_NOT_FOUND"]);
        await checkEqual(`${name}: another shop's customer`, codeOf(await call(name, { id: stranger.shopifyId })), [404, "CUSTOMER_NOT_FOUND"]);
        await checkEqual(`${name}: malformed ID`, codeOf(await call(name, { id: "abc" })), [400, "INVALID_REQUEST"]);
        await check(`${name}: no staff-only text`, async () => !JSON.stringify((await call(name, { id: "9001" })).body).includes("PRIVATE"));
    }
});

await suite("API v1: customer", async () => {
    shopify.tags[gid(9002)] = ["member:tier_one", "monthly_sub"];
    const before = shopify.calls;
    const { body } = await call("customer", { id: "9002" });
    await checkEqual("membership comes from the live tags", body.membership, { active: true, tier: "tier_one", plan: "monthly", source: "shopify_tags" });
    await call("customer", { id: gid(9002) });
    await checkEqual("tags are read once a minute per customer", shopify.calls - before, 1);

    shopify.down = true;
    const down = await call("customer", { id: "9003" });
    shopify.down = false;
    await checkEqual("Shopify down: still answers, membership unknown", [down.status, down.body.membership, down.body.points], [200, null, { balance: 900, lifetime: 1800 }]);
    shopify.tags[gid(9003)] = ["member:none"];
    await checkEqual("the failure was not cached", (await call("customer", { id: "9003" })).body.membership?.active, false);
    await checkEqual("blocked customer", (await call("customer", { id: "9004" })).body.status, "BLOCKED");
    await checkEqual("unknown order count stays null", [(await call("customer", { id: "9001" })).body.ordersCount, body.ordersCount], [7, null]);
});

await suite("API v1: transactions", async () => {
    const seen = [];
    let cursor = "";
    let pages = 0;
    do {
        const { body } = await call("transactions", { id: "9001", query: `?limit=10${cursor && `&cursor=${cursor}`}` });
        seen.push(...body.data.map((t) => Number(t.id)));
        cursor = body.nextCursor;
        pages++;
    } while (cursor && pages < 10);
    await checkEqual("paging returns every row once, newest first", [pages, seen.length, new Set(seen).size, seen.every((id, i) => !i || id < seen[i - 1])], [4, 32, 32, true]);
    await checkEqual("the default page is 25", (await call("transactions", { id: "9001" })).body.data.length, 25);
    await checkEqual("exactly one full page has no next page", (await call("transactions", { id: "9001", query: "?limit=32" })).body.nextCursor, null);
    const since = (await call("transactions", { id: "9001", query: "?since=2026-11-29T00:00:00Z&limit=100" })).body.data;
    await checkEqual("since includes the boundary", since.filter((t) => t.event === "ORDER").length, 2);
    await checkEqual("event and order ID", [since.at(-1).event, since.at(-1).orderId], ["ORDER", gid(29, "Order")]);
    await checkEqual("limit over 100", codeOf(await call("transactions", { id: "9001", query: "?limit=101" })), [400, "INVALID_REQUEST"]);
    await checkEqual("bad cursor", codeOf(await call("transactions", { id: "9001", query: "?cursor=zzz" })), [400, "INVALID_REQUEST"]);
});

await suite("API v1: rewards and referrals", async () => {
    const rewards = (await call("rewards", { id: "9001" })).body;
    await checkEqual("only rewards with a code are vouchers", rewards.vouchers.map((v) => v.code), ["NBL-1"]);
    await checkEqual("prize claim", [rewards.prizeClaims[0].title, rewards.prizeClaims[0].status, rewards.prizeClaims[0].trackingInfo], ["Lens cloth", "FULFILLED", "AP1"]);
    const referrals = (await call("referrals", { id: "9001" })).body;
    await checkEqual("points earned exclude the customer's own joining bonus", referrals.summary, { sent: 2, completed: 1, pointsEarned: 2500 });
    await checkEqual("a held reward is only PENDING", referrals.referrals.map((r) => [r.friendName, r.status]), [["Jo K.", "PENDING"], ["Alex P.", "COMPLETED"]]);
    await checkEqual("who referred them", referrals.referredBy, { status: "COMPLETED", discountCode: `REF${sam.id}` });
    await checkEqual("not referred", (await call("referrals", { id: "9004" })).body.referredBy, null);
});

await suite("API v1: subscription events, written by the real job", async () => {
    await updateSubscriptionCancelResetSettings({ shop: SHOP, sessionId: session.id, enabled: true, resetTiming: "period_end" });
    const dueAt = new Date(Date.now() + 20 * 86400000);
    dueAt.setMilliseconds(0);
    const cancel = async (svixId, nextBillingDate) => {
        await prisma.job.create({ data: { type: "SUBSCRIPTION_CANCELLED", shop: SHOP, status: "PENDING", idempotencyKey: svixId, payload: { svixId, raw: { data: { id: gid(1, "SubscriptionContract"), status: "CANCELLED", updatedAt: "2026-12-05T10:00:00Z", nextBillingDate, customer: { id: sam.shopifyId } } } } } });
        await runSubscriptionCancelledJob();
    };
    const latest = async () => (await call("events", { id: "9001" })).body.data[0];
    const iso = dueAt.toISOString().replace(".000Z", "Z");

    await cancel("api-1", dueAt.toISOString());
    const waiting = await latest();
    await checkEqual("a deferred reset is SCHEDULED with both dates", [waiting.paidThroughAt, waiting.pointsReset], [iso, { status: "SCHEDULED", scheduledFor: iso, appliedAt: null, pointsRemoved: null, pointsRestored: 0 }]);
    await prisma.subscriptionCancelEvent.updateMany({ where: { svixId: "api-1" }, data: { resetDueAt: null, paidThroughAt: null } });
    await checkEqual("one from before the new columns takes its date from the job", [(await latest()).pointsReset.scheduledFor, (await latest()).paidThroughAt], [iso, null]);

    await cancel("api-2", "not a date");
    const applied = await latest();
    await checkEqual("an unreadable date doesn't break the job: reset now, date null", [applied.paidThroughAt, applied.pointsReset.status, applied.pointsReset.pointsRemoved, applied.pointsReset.scheduledFor], [null, "APPLIED", 5180, null]);
    await check("appliedAt is set", () => Boolean(applied.pointsReset.appliedAt));
    await cancel("api-3", null);
    await checkEqual("nothing left to reset is SKIPPED", (await latest()).pointsReset.status, "SKIPPED");
    await prisma.customer.update({ where: { id: sam.id }, data: { points: 5180 } });
});

await suite("API v1: leaderboard and catalogue", async () => {
    const board = (await call("leaderboard", { query: "?by=points" })).body;
    await checkEqual("blocked, excluded and other shops' customers are left out", board.data.map((r) => [r.rank, r.displayName, r.points]), [[1, "Sam L.", 5180], [2, "Jo K.", 900], [3, "Alex P.", 300]]);
    await checkEqual("limit", (await call("leaderboard", { query: "?limit=1" })).body.data.length, 1);
    await checkEqual("lifetime", (await call("leaderboard", { query: "?by=lifetime" })).body.data[0].points, 10360);
    await checkEqual("bad by", codeOf(await call("leaderboard", { query: "?by=email" })), [400, "INVALID_REQUEST"]);
    const catalogue = (await call("catalogue")).body;
    await checkEqual("active items only, with real values", [catalogue.earningRules[0].pointsValue, catalogue.earningRules[0].perAmount, catalogue.vouchers.map((v) => v.title), catalogue.prizes.length], [1, 10, ["Voucher A$20"], 1]);
});

await suite("API v1: email lookup", async () => {
    shopify.emails = { "sam@example.com": sam.shopifyId, "new@example.com": gid(555) };
    await checkEqual("found and enrolled", (await lookup(" SAM@example.com ")).body, { customerId: sam.shopifyId, enrolled: true });
    await checkEqual("in Shopify only", (await lookup("new@example.com")).body, { customerId: gid(555), enrolled: false });
    await checkEqual("not found", codeOf(await lookup("nobody@example.com")), [404, "CUSTOMER_NOT_FOUND"]);
    await checkEqual("bad body", codeOf(await lookup(5)), [400, "INVALID_REQUEST"]);

    shopify.down = true;
    const down = await lookup("secret@example.com");
    shopify.down = false;
    await checkEqual("Shopify down", codeOf(down), [503, "UNAVAILABLE"]);

    let last;
    for (let i = 0; i < 31; i++) last = await lookup("sam@example.com");
    await checkEqual("rate limited", [...codeOf(last), Number(last.headers.get("Retry-After")) > 0], [429, "RATE_LIMITED", true]);
    await checkEqual("other endpoints still answer", (await call("customer", { id: "9001" })).status, 200);
});

await suite("API v1: client and key scripts", async () => {
    const script = (file, ...args) => {
        const r = spawnSync(process.execPath, [`scripts/api-clients/${file}.js`, ...args, "--shop", SHOP, "--slug", "scripted"], { env: process.env, encoding: "utf8" });
        return { ok: r.status === 0, out: r.stdout + r.stderr, key: r.stdout.match(/nbl_test_[\w-]{43}/)?.[0] };
    };
    await check("a live key is refused for a local database", () => !script("create", "--name", "Scripted", "--env", "live").ok);
    const made = script("create", "--name", "Scripted", "--env", "test", "--scopes", "catalogue:read");
    await checkEqual("the created key works", (await call("catalogue", { key: made.key })).status, 200);
    await check("the same slug is refused", () => !script("create", "--name", "Scripted", "--env", "test").ok);
    const second = script("keys", "add", "--env", "test");
    await checkEqual("a second key works beside the first", [(await call("catalogue", { key: second.key })).status, (await call("catalogue", { key: made.key })).status], [200, 200]);
    await check("a third is refused", () => !script("keys", "add", "--env", "test").ok);
    const { id } = await prisma.apiKey.findFirst({ where: { apiClient: { slug: "scripted" } }, orderBy: { id: "asc" } });
    await check("revoke succeeds", () => script("keys", "revoke", "--id", String(id)).ok);
    await checkEqual("only the revoked key stops", [(await call("catalogue", { key: made.key })).status, (await call("catalogue", { key: second.key })).status], [401, 200]);
    const list = script("keys", "list").out;
    await check("the list never shows a full key", () => list.includes("nbl_test_") && !/nbl_(test|live)_[\w-]{43}/.test(list));
});

await suite("API Access page: every action", async () => {
    const { handleApiAccess, loadApiAccess } = await import("../../app/layout/api-access/_data.server.js");
    const act = (fields, as = session) => {
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) form.append(k, String(x));
        return handleApiAccess(as, form);
    };
    const find = async (name) => (await loadApiAccess(session)).clients.find((c) => c.name === name);
    const works = async (key) => (await call("catalogue", { key })).status;

    const made = await act({ submitType: "createClient", name: " Member App ", scopes: ["catalogue:read", "leaderboard:read"] });
    await checkEqual("create: the key works, for its permissions only", [made.status, await works(made.newKey.key), (await call("customer", { id: "9001", key: made.newKey.key })).status], ["success", 200, 403]);
    const page = await loadApiAccess(session);
    await check("the page never contains a key or its hash", () => !/nbl_test_[\w-]{20}|keyHash/.test(JSON.stringify(page)));
    await checkEqual("another shop sees none of these apps", (await loadApiAccess(other)).clients.length, 0);
    for (const [why, fields] of [["same name", { name: "member app", scopes: "catalogue:read" }], ["no name", { name: " ", scopes: "catalogue:read" }], ["no permission", { name: "Empty" }], ["unknown permission", { name: "Odd", scopes: "admin" }]]) {
        const refused = await act({ submitType: "createClient", ...fields });
        await checkEqual(`create refused: ${why}`, [refused.status, refused.newKey], ["error", undefined]);
    }

    const app = await find("Member App");
    const second = await act({ submitType: "addKey", clientId: app.id });
    await checkEqual("a second key works", await works(second.newKey.key), 200);
    await checkEqual("a third is refused", (await act({ submitType: "addKey", clientId: app.id })).status, "error");
    const keyId = (await find("Member App")).keys.at(-1).id;
    for (const [what, fields] of [["revoke", { submitType: "revokeKey", clientId: app.id, keyId }], ["turn off", { submitType: "setActive", clientId: app.id, isActive: false }], ["add a key to", { submitType: "addKey", clientId: app.id }], ["delete", { submitType: "deleteClient", clientId: app.id }]]) {
        await checkEqual(`another shop can't ${what} it`, (await act(fields, other)).status, "error");
    }
    await act({ submitType: "revokeKey", clientId: app.id, keyId });
    await checkEqual("revoke stops only that key", [await works(made.newKey.key), await works(second.newKey.key)], [401, 200]);
    await act({ submitType: "setActive", clientId: app.id, isActive: false });
    await checkEqual("turning the app off stops its keys", await works(second.newKey.key), 401);
    await act({ submitType: "setActive", clientId: app.id, isActive: true });
    await checkEqual("turning it on brings them back", await works(second.newKey.key), 200);

    const keep = await act({ submitType: "createClient", name: "Keep me", scopes: "catalogue:read" });
    const customerData = async () => JSON.stringify(await Promise.all([prisma.customer.findMany({ orderBy: { id: "asc" } }), prisma.transaction.count(), prisma.reward.count(), prisma.referral.count()]));
    const before = await customerData();
    await checkEqual("an app that is on can't be deleted", [(await act({ submitType: "deleteClient", clientId: app.id })).status, await works(second.newKey.key)], ["error", 200]);
    await act({ submitType: "setActive", clientId: app.id, isActive: false });
    await checkEqual("another shop can't delete it when it is off", [(await act({ submitType: "deleteClient", clientId: app.id }, other)).status, !!(await find("Member App"))], ["error", true]);
    await checkEqual("delete removes the app and its keys", [(await act({ submitType: "deleteClient", clientId: app.id })).status, await find("Member App"), await prisma.apiKey.count({ where: { apiClientId: app.id } }), await works(second.newKey.key)], ["success", undefined, 0, 401]);
    await checkEqual("the other app still works", await works(keep.newKey.key), 200);
    await checkEqual("customers, points, rewards and referrals are unchanged", await customerData(), before);
    await checkEqual("deleting it again is refused", (await act({ submitType: "deleteClient", clientId: app.id })).status, "error");

    const names = async () => (await call("leaderboard")).body.data.map((r) => r.displayName);
    await checkEqual("exclude by email, any case", (await act({ submitType: "excludeCustomer", customer: " C9003@Example.com " })).status, "success");
    await checkEqual("the leaderboard changes at once", (await names()).includes("Jo K."), false);
    await checkEqual("the subscription settings in the same JSON are kept", (await prisma.appSettings.findUnique({ where: { shop: SHOP } })).settings.subscriptionCancelReset?.resetTiming, "period_end");
    await act({ submitType: "includeCustomer", gid: gid(9003) });
    await checkEqual("put back", (await names()).includes("Jo K."), true);
    await checkEqual("exclude by ID", (await act({ submitType: "excludeCustomer", customer: "9002" })).status, "success");
    for (const customer of ["nobody@example.com", "hello", "9006"]) await checkEqual(`exclude refused: ${customer}`, (await act({ submitType: "excludeCustomer", customer })).status, "error");
    await checkEqual("an unknown action", (await act({ submitType: "constructor" })).status, "error");
});

await suite("API v1: logs of this whole run", async () => {
    const text = logs.join("\n");
    await checkEqual("each request logs its ID, client, status and duration",
        ["requestId", "client", "status", "durationMs"].filter((field) => !text.includes(`"${field}"`)), []);
    await check("the caller's request ID is in the log", () => text.includes("req_mine"));
    await check("a Shopify failure is logged", () => text.includes("Shopify request failed"));
    const leaked = logs.find((line) => /nbl_(test|live)_[\w-]{20}|[\w.]+@example\.com/i.test(line));
    await checkEqual("no API key and no email address, anywhere", leaked, undefined);
});

Object.assign(console, realConsole);
await prisma.$disconnect();
process.exit(report() ? 0 : 1);
