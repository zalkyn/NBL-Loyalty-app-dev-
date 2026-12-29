/**
 * @file controller/api/manageClients.js
 * @description Creating and changing API clients and keys. The only place that
 * writes them: used by the API Access admin page and scripts/api-clients/.
 * Everything is limited to one shop (sessionId).
 */
import prisma from "../../db.server.js";
import { ALL_SCOPES, MAX_ACTIVE_KEYS, apiKeyRecord, generateApiKey } from "./apiKeys.js";

/** A refusal whose message is safe and useful to show to the person asking. */
export class ManageClientError extends Error {}

const SLUG = /^[a-z0-9][a-z0-9-]{1,39}$/;

export const slugFromName = (name) =>
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

/** @returns {Promise<{ client: Object, key: string }>} `key` is shown once and never stored. */
export const createClient = async ({ sessionId, name, slug = slugFromName(name ?? ""), scopes, environment }) => {
    const cleanName = name?.trim() ?? "";
    if (!cleanName || cleanName.length > 80) throw new ManageClientError("Enter a name of up to 80 characters.");
    if (!SLUG.test(slug)) throw new ManageClientError("Use at least 2 English letters or digits in the name.");
    const wanted = [...new Set(scopes)];
    if (!wanted.length) throw new ManageClientError("Choose at least one permission.");
    const unknown = wanted.filter((scope) => !ALL_SCOPES.includes(scope));
    if (unknown.length) throw new ManageClientError(`Unknown permission: ${unknown.join(", ")}`);

    const key = generateApiKey(environment);
    try {
        const client = await prisma.apiClient.create({
            data: { sessionId, name: cleanName, slug, scopes: wanted, keys: { create: apiKeyRecord(key) } },
        });
        return { client, key };
    } catch (error) {
        if (error?.code === "P2002") throw new ManageClientError(`An app called "${slug}" already exists. Choose another name, or add a key to that one.`);
        throw error;
    }
};

const requireClient = async (sessionId, where) => {
    const client = await prisma.apiClient.findFirst({ where: { ...where, sessionId }, include: { keys: { orderBy: { id: "asc" } } } });
    if (!client) throw new ManageClientError("That app was not found. Refresh the page.");
    return client;
};

export const findClientBySlug = (sessionId, slug) => requireClient(sessionId, { slug });

export const addKey = async ({ sessionId, clientId, environment }) => {
    const client = await requireClient(sessionId, { id: clientId });
    if (client.keys.filter((key) => !key.revokedAt).length >= MAX_ACTIVE_KEYS) {
        throw new ManageClientError(`This app already has ${MAX_ACTIVE_KEYS} active keys. Revoke one first.`);
    }
    const key = generateApiKey(environment);
    await prisma.apiKey.create({ data: { ...apiKeyRecord(key), apiClientId: client.id } });
    return { client, key };
};

export const revokeKey = async ({ sessionId, clientId, keyId }) => {
    const { count } = await prisma.apiKey.updateMany({
        where: { id: keyId, revokedAt: null, apiClient: { id: clientId, sessionId } },
        data: { revokedAt: new Date() },
    });
    if (!count) throw new ManageClientError("That key was not found or is already revoked.");
};

export const setClientActive = async ({ sessionId, clientId, isActive }) => {
    const { count } = await prisma.apiClient.updateMany({ where: { id: clientId, sessionId }, data: { isActive } });
    if (!count) throw new ManageClientError("That app was not found. Refresh the page.");
};

/**
 * Deletes an app and its keys (by cascade); loyalty data is never touched.
 * Only an app that is turned off, checked in the same statement, so a working
 * app can't be deleted by one click.
 */
export const deleteClient = async ({ sessionId, clientId }) => {
    const { count } = await prisma.apiClient.deleteMany({ where: { id: clientId, sessionId, isActive: false } });
    if (!count) throw new ManageClientError("Turn off this app's access before deleting it. If it is already off, refresh the page.");
};
