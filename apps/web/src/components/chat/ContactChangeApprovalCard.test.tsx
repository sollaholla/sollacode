// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  CONTACT_CHANGE_APPROVE_CHOICE,
  CONTACT_CHANGE_DENY_CHOICE,
  CONTACT_CHANGE_QUESTION_ID,
  type ContactChangeRequest,
} from "@t3tools/shared/contactChangeRequest";
import { ContactChangeApprovalCard } from "./ContactChangeApprovalCard";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let activeRoot: Root | null = null;
let activeContainer: HTMLElement | null = null;

function mountCard(props: {
  request: ContactChangeRequest;
  onRespond: (answers: Record<string, string>) => void;
}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <ContactChangeApprovalCard
        request={props.request}
        questionId={CONTACT_CHANGE_QUESTION_ID}
        isResponding={false}
        onRespond={props.onRespond}
      />,
    );
  });
  activeRoot = root;
  activeContainer = container;
  return container;
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeContainer?.remove();
  activeContainer = null;
});

function clickButtonByText(container: HTMLElement, text: string) {
  const button = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === text,
  );
  if (!button) {
    throw new Error(`Button with text "${text}" not found`);
  }
  act(() => {
    button.click();
  });
}

const sampleRequest: ContactChangeRequest = {
  action: "update",
  displayName: "Alex Rivera",
  reason: "Alex shared their updated phone number and email (alex@example.com) in chat.",
  matchedContactName: "Alex Rivera",
  fields: {
    firstName: "Alex",
    lastName: "Rivera",
    phones: [{ value: "+15550101234", label: "mobile" }],
    birthday: "1990-05-14",
    address: { street: "742 Evergreen Terrace", city: "Springfield" },
    note: "Prefers morning meetings",
  },
  existingFields: {
    firstName: "Alex",
    lastName: "Rivera",
    phones: [{ value: "+15550109999", label: "mobile" }],
  },
};

describe("ContactChangeApprovalCard", () => {
  it("shows contact name unblurred and blurs personal info until confirmed via Reveal", () => {
    const onRespond = vi.fn();
    const container = mountCard({ request: sampleRequest, onRespond });

    expect(container.textContent).toContain("Alex Rivera");
    expect(container.textContent).toContain("Alex shared their updated phone number and email");
    // Raw personal values and emails in reason must NOT exist in the DOM before confirmation.
    for (const secret of [
      "+15550101234",
      "+15550109999",
      "1990-05-14",
      "742 Evergreen Terrace",
      "Prefers morning meetings",
      "alex@example.com",
    ]) {
      expect(container.textContent).not.toContain(secret);
    }

    // Personal fields start blurred and hidden behind reveal buttons meeting SC 2.5.8 (>= 24px).
    const blurredPhone = container.querySelector<HTMLButtonElement>(
      '[data-testid="contact-field-blurred-phones"]',
    );
    expect(blurredPhone).not.toBeNull();
    expect(blurredPhone?.className).toContain("min-h-6");
    expect(container.querySelector('[data-testid="contact-field-value-phones"]')).toBeNull();
    expect(container.innerHTML).not.toContain("text-muted-foreground/75");

    // Single click prompts Reveal / Cancel confirmation.
    act(() => {
      blurredPhone?.click();
    });
    expect(container.querySelector('[data-testid="contact-change-reveal-confirm"]')).not.toBeNull();
    expect(container.textContent).toContain("Reveal personal details for Alex Rivera?");

    // Clicking Cancel keeps everything blurred.
    clickButtonByText(container, "Cancel");
    expect(container.querySelector('[data-testid="contact-change-reveal-confirm"]')).toBeNull();
    expect(container.querySelector('[data-testid="contact-field-value-phones"]')).toBeNull();

    // Clicking Reveal unblurs fields including diff previous values at full muted contrast.
    clickButtonByText(container, "Reveal details");
    clickButtonByText(container, "Reveal");
    const revealedPhone = container.querySelector('[data-testid="contact-field-value-phones"]');
    expect(revealedPhone?.textContent).toContain("+15550101234");
    expect(revealedPhone?.textContent).toContain("+15550109999");
    expect(container.innerHTML).not.toContain("text-muted-foreground/70");
    expect(
      container.querySelector('[data-testid="contact-field-value-address"]')?.textContent,
    ).toContain("742 Evergreen Terrace");

    // Hide re-blurs immediately and removes raw PII from the DOM again.
    clickButtonByText(container, "Hide");
    expect(container.querySelector('[data-testid="contact-field-value-phones"]')).toBeNull();
    expect(container.querySelector('[data-testid="contact-field-blurred-phones"]')).not.toBeNull();
    expect(container.textContent).not.toContain("+15550101234");
    expect(container.textContent).not.toContain("742 Evergreen Terrace");
  });

  it("submits Approve or Decline answers cleanly", () => {
    const onRespond = vi.fn();
    const container = mountCard({ request: sampleRequest, onRespond });

    clickButtonByText(container, "Approve & Update");
    expect(onRespond).toHaveBeenCalledWith({
      [CONTACT_CHANGE_QUESTION_ID]: CONTACT_CHANGE_APPROVE_CHOICE,
    });

    clickButtonByText(container, "Decline");
    expect(onRespond).toHaveBeenCalledWith({
      [CONTACT_CHANGE_QUESTION_ID]: CONTACT_CHANGE_DENY_CHOICE,
    });
  });
});
