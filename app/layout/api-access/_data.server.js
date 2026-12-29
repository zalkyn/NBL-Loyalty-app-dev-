import prisma from "../../db.server.js";
import { currentKeyEnvironment } from "../../controller/api/apiKeys.js";
import { clearLeaderboardCache } from "../../controller/api/leaderboard.js";
import { ManageClientError, addKey, createClient, deleteClient, revokeKey, setClientActive } from "../../controller/api/manageClients.js";
import { getLeaderboardExclusions, saveLeaderboardExclusions } from "../../controller/appSettings/leaderboardExclusions.js";
import { logger } from "../../utils/logger.js";

const MODULE = "layout/api-access/_data.server.js";

export async function loadApiAccess(session) {
    const [clients, excludedGids] = await Promise.all([
        prisma.apiClient.findMany({
            where: { sessionId: session.id },
            orderBy: { id: "asc" },
            select: {
                id: true, name: true, scopes: true, isActive: true, createdAt: true,
                // never keyHash: nothing on this page needs it
                keys: { orderBy: { id: "desc" }, select: { id: true, keyPrefix: true, environment: true, lastUsedAt: true, revokedAt: true, createdAt: true } },
            },
        }),
        getLeaderboardExclusions(session.shop),
    ]);
    const known = await prisma.customer.findMany({
        where: { sessionId: session.id, shopifyId: { in: excludedGids } },
        select: { shopifyId: true, firstName: true, lastName: true, email: true },
    });
    const byGid = new Map(known.map((c) => [c.shopifyId, c]));

    return {
        clients,
        environment: currentKeyEnvironment(),
        baseUrl: (process.env.SHOPIFY_APP_URL || "").replace(/\/$/, ""),
        excluded: excludedGids.map((gid) => {
            const customer = byGid.get(gid);
            return {
                gid,
                name: [customer?.firstName, customer?.lastName].filter(Boolean).join(" ") || "Name not known",
                email: customer?.email ?? null,
            };
        }),
    };
}

/** Finds an enrolled customer in this shop by email, numeric ID or GID. */
async function findCustomer(session, input) {
    const text = String(input ?? "").trim();
    const id = text.match(/^(?:gid:\/\/shopify\/Customer\/)?(\d{1,20})$/)?.[1];
    if (!id && !text.includes("@")) throw new ManageClientError("Enter an email address or a Shopify customer ID.");
    const customer = await prisma.customer.findFirst({
        where: {
            sessionId: session.id,
            ...(id ? { shopifyId: `gid://shopify/Customer/${id}` } : { email: { equals: text, mode: "insensitive" } }),
        },
        select: { shopifyId: true },
    });
    if (!customer) throw new ManageClientError("No loyalty customer with that email or ID.");
    return customer.shopifyId;
}

const ACTIONS = {
    async createClient(session, form) {
        const { client, key } = await createClient({
            sessionId: session.id,
            name: String(form.get("name") ?? ""),
            scopes: form.getAll("scopes").map(String),
            environment: currentKeyEnvironment(),
        });
        return { message: `${client.name} was created. Copy its key now.`, newKey: { clientName: client.name, key } };
    },
    async addKey(session, form) {
        const { client, key } = await addKey({ sessionId: session.id, clientId: Number(form.get("clientId")) || 0, environment: currentKeyEnvironment() });
        return { message: "New key created. Copy it now.", newKey: { clientName: client.name, key } };
    },
    async revokeKey(session, form) {
        await revokeKey({ sessionId: session.id, clientId: Number(form.get("clientId")) || 0, keyId: Number(form.get("keyId")) || 0 });
        return { message: "Key revoked. It no longer works." };
    },
    async setActive(session, form) {
        const isActive = form.get("isActive") === "true";
        await setClientActive({ sessionId: session.id, clientId: Number(form.get("clientId")) || 0, isActive });
        return { message: isActive ? "Access turned on." : "Access turned off. Its keys no longer work." };
    },
    async deleteClient(session, form) {
        await deleteClient({ sessionId: session.id, clientId: Number(form.get("clientId")) || 0 });
        return { message: "App deleted." };
    },
    async excludeCustomer(session, form) {
        const gid = await findCustomer(session, form.get("customer"));
        await saveLeaderboardExclusions({ shop: session.shop, sessionId: session.id, customerGids: [...await getLeaderboardExclusions(session.shop), gid] });
        clearLeaderboardCache();
        return { message: "Left out of the leaderboard." };
    },
    async includeCustomer(session, form) {
        const listed = await getLeaderboardExclusions(session.shop);
        await saveLeaderboardExclusions({ shop: session.shop, sessionId: session.id, customerGids: listed.filter((gid) => gid !== form.get("gid")) });
        clearLeaderboardCache();
        return { message: "Back on the leaderboard." };
    },
};

export async function handleApiAccess(session, form) {
    const submitType = String(form.get("submitType") ?? "");
    if (!Object.hasOwn(ACTIONS, submitType)) return { status: "error", submitType, message: "Invalid action." };
    try {
        const result = await ACTIONS[submitType](session, form);
        // An audit line for every change. Never the key, a name or an email.
        logger.warn(MODULE, `API access changed: ${submitType}`, {
            shop: session.shop, clientId: form.get("clientId") ?? undefined, keyId: form.get("keyId") ?? undefined,
        });
        return { status: "success", submitType, ...result };
    } catch (error) {
        if (error instanceof ManageClientError) return { status: "error", submitType, message: error.message };
        logger.error(MODULE, "API access change failed", { shop: session.shop, submitType, code: error?.code ?? error?.name });
        return { status: "error", submitType, message: "Something went wrong. Refresh the page to see what was saved." };
    }
}
