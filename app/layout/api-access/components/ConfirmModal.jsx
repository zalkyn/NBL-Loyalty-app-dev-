/** One confirmation for the actions that cut off or delete an app. */
export function ConfirmModal({ modalRef, confirm, busy, onAnswer }) {
    const heading = confirm?.heading ?? "Confirm";
    return (
        <s-modal ref={modalRef} id="confirm-api-access-modal" heading={heading} accessibilityLabel={heading}>
            <s-paragraph>{confirm?.text ?? ""}</s-paragraph>
            <s-button slot="secondary-actions" variant="secondary" onClick={() => onAnswer(false)}>Cancel</s-button>
            <s-button slot="primary-action" variant="primary" tone="critical" disabled={busy} onClick={() => onAnswer(true)}>
                {confirm?.button ?? "Confirm"}
            </s-button>
        </s-modal>
    );
}
