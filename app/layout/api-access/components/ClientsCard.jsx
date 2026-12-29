import { Fragment } from "react";
import { formatTime, permissionLabel } from "../_data.js";

function KeysTable({ client, busy, onRevoke }) {
    return (
        <s-table>
            <s-table-header-row>
                <s-table-header>Key</s-table-header>
                <s-table-header>Created</s-table-header>
                <s-table-header>Last used</s-table-header>
                <s-table-header>Status</s-table-header>
                <s-table-header>Action</s-table-header>
            </s-table-header-row>
            <s-table-body>
                {client.keys.map((key) => (
                    <s-table-row key={key.id}>
                        <s-table-cell>{key.keyPrefix}…</s-table-cell>
                        <s-table-cell>{formatTime(key.createdAt)}</s-table-cell>
                        <s-table-cell>{formatTime(key.lastUsedAt)}</s-table-cell>
                        <s-table-cell>
                            {key.revokedAt ? <s-badge>Revoked</s-badge> : <s-badge tone="success">Active</s-badge>}
                        </s-table-cell>
                        <s-table-cell>
                            {key.revokedAt ? "—" : (
                                <s-button variant="tertiary" tone="critical" disabled={busy} onClick={() => onRevoke(client, key)}>Revoke</s-button>
                            )}
                        </s-table-cell>
                    </s-table-row>
                ))}
            </s-table-body>
        </s-table>
    );
}

/** Every app with access, its permissions and its keys. */
export function ClientsCard({ clients, maxKeys, busy, onSend, onAsk }) {
    const revoke = (client, key) => onAsk({
        heading: "Revoke key",
        text: `${client.name} will stop working with the key ${key.keyPrefix}… immediately. This can't be undone.`,
        button: "Revoke key",
        fields: { submitType: "revokeKey", clientId: client.id, keyId: key.id },
    });
    const turnOff = (client) => onAsk({
        heading: "Turn off access",
        text: `None of ${client.name}'s keys will work until you turn access on again.`,
        button: "Turn off",
        fields: { submitType: "setActive", clientId: client.id, isActive: false },
    });
    const remove = (client) => onAsk({
        heading: "Delete app",
        text: `${client.name} and its keys will be removed from this list. Customers and their points don't change. This can't be undone.`,
        button: "Delete app",
        fields: { submitType: "deleteClient", clientId: client.id },
    });

    return (
        <s-section heading="Apps with access">
            {clients.length === 0 && <s-paragraph>No app has access yet. Create one above.</s-paragraph>}
            <s-stack direction="block" gap="large">
                {clients.map((client, index) => {
                    const activeKeys = client.keys.filter((key) => !key.revokedAt).length;
                    return (
                        <Fragment key={client.id}>
                            {index > 0 && <s-divider />}
                            <s-stack direction="block" gap="base">
                                <s-stack direction="inline" gap="small" alignItems="center">
                                    <s-heading>{client.name}</s-heading>
                                    <s-badge tone={client.isActive ? "success" : "warning"}>{client.isActive ? "On" : "Off"}</s-badge>
                                </s-stack>
                                <s-text color="subdued">Can read: {client.scopes.map(permissionLabel).join(", ")}</s-text>
                                {client.keys.length > 0 && <KeysTable client={client} busy={busy} onRevoke={revoke} />}
                                <s-stack direction="inline" gap="small">
                                    <s-button
                                        variant="secondary"
                                        disabled={busy || activeKeys >= maxKeys}
                                        onClick={() => onSend({ submitType: "addKey", clientId: client.id })}
                                    >
                                        New key
                                    </s-button>
                                    {client.isActive
                                        ? <s-button variant="secondary" tone="critical" disabled={busy} onClick={() => turnOff(client)}>Turn off access</s-button>
                                        : <s-button variant="secondary" disabled={busy} onClick={() => onSend({ submitType: "setActive", clientId: client.id, isActive: true })}>Turn on access</s-button>}
                                    {!client.isActive && <s-button variant="tertiary" tone="critical" disabled={busy} onClick={() => remove(client)}>Delete app</s-button>}
                                </s-stack>
                                {activeKeys >= maxKeys && <s-text color="subdued">An app can have {maxKeys} active keys. Revoke one to create another.</s-text>}
                            </s-stack>
                        </Fragment>
                    );
                })}
            </s-stack>
        </s-section>
    );
}
