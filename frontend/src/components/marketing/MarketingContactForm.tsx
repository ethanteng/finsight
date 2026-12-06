"use client";

import { useEffect, useRef, useState } from "react";

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3000";

/*
 * The server discards a submission sent less than 3 seconds after the form
 * appeared (`CONTACT_MIN_FILL_MS`), answering as though it were sent. The
 * button stays disabled a little longer than that, so a person who autofills
 * and pastes can never be the one discarded; a bot that submits the form
 * directly still is.
 */
const FORM_READY_MS = 3_500;

type ContactFormData = {
  firstName: string;
  email: string;
  topic: string;
  message: string;
  /** Honeypot: hidden from people, so only a bot fills it. The server discards a submission that has it. */
  website: string;
};

const initialFormData: ContactFormData = {
  firstName: "",
  email: "",
  topic: "Product question",
  message: "",
  website: "",
};

export function MarketingContactForm() {
  const [formData, setFormData] = useState(initialFormData);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [error, setError] = useState("");
  const [isReady, setIsReady] = useState(false);
  // When the form appeared. The server discards a submission sent faster than
  // a person could fill it in, which is how form-filling bots submit.
  const formShownAt = useRef<number | null>(null);

  useEffect(() => {
    if (isSubmitted) return undefined;
    formShownAt.current = Date.now();
    setIsReady(false);
    const timer = window.setTimeout(() => setIsReady(true), FORM_READY_MS);
    return () => window.clearTimeout(timer);
  }, [isSubmitted]);

  const updateField = (field: keyof ContactFormData, value: string) => {
    setFormData((current) => ({ ...current, [field]: value }));
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsSubmitting(true);
    setError("");

    const elapsedMs = Date.now() - (formShownAt.current ?? Date.now());

    try {
      const response = await fetch(`${API_URL}/auth/contact`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: formData.email.trim(),
          name: formData.firstName.trim(),
          topic: formData.topic,
          message: formData.message.trim(),
          website: formData.website,
          elapsedMs,
        }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error || "Failed to send message. Please try again.");
      }

      setFormData(initialFormData);
      setIsSubmitted(true);
    } catch (submissionError) {
      setError(submissionError instanceof Error
        ? submissionError.message
        : "Network error. Please check your connection and try again.");
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isSubmitted) {
    return (
      <div className="contact-form contact-form-success" role="status" aria-live="polite">
        <span className="contact-success-mark" aria-hidden="true">✓</span>
        <p className="section-kicker">MESSAGE SENT</p>
        <h2>Thanks for reaching out.</h2>
        <p>Your message is on its way. You can expect a reply within one business day.</p>
        <button
          className="button button-dark"
          type="button"
          onClick={() => setIsSubmitted(false)}
        >
          Send another message
        </button>
      </div>
    );
  }

  return (
    <form className="contact-form" onSubmit={handleSubmit} aria-busy={isSubmitting}>
      <div className="field-row">
        <label htmlFor="contact-first-name">
          FIRST NAME
          <input
            id="contact-first-name"
            name="firstName"
            autoComplete="given-name"
            maxLength={100}
            placeholder="Ethan"
            value={formData.firstName}
            onChange={(event) => updateField("firstName", event.target.value)}
          />
        </label>
        <label htmlFor="contact-email">
          EMAIL
          <input
            id="contact-email"
            name="email"
            type="email"
            autoComplete="email"
            maxLength={254}
            placeholder="you@example.com"
            required
            value={formData.email}
            onChange={(event) => updateField("email", event.target.value)}
          />
        </label>
      </div>
      <label htmlFor="contact-topic">
        WHAT CAN WE HELP WITH?
        <select
          id="contact-topic"
          name="topic"
          value={formData.topic}
          onChange={(event) => updateField("topic", event.target.value)}
        >
          <option>Product question</option>
          <option>Privacy or data request</option>
          <option>Technical support</option>
          <option>Press or partnership</option>
          <option>Something else</option>
        </select>
      </label>
      <label htmlFor="contact-message">
        MESSAGE
        <textarea
          id="contact-message"
          name="message"
          rows={7}
          minLength={10}
          maxLength={1800}
          placeholder="Tell us what’s on your mind…"
          required
          value={formData.message}
          onChange={(event) => updateField("message", event.target.value)}
        />
      </label>
      {/* Honeypot. No label text and the password-manager opt-outs, so nothing
          fills it for a person; the name stays, because bots fill URL fields. */}
      <div className="contact-form-trap" aria-hidden="true">
        <input
          name="website"
          type="text"
          tabIndex={-1}
          autoComplete="off"
          data-1p-ignore="true"
          data-lpignore="true"
          data-bwignore="true"
          data-form-type="other"
          value={formData.website}
          onChange={(event) => updateField("website", event.target.value)}
        />
      </div>
      {error && <p className="contact-form-error" role="alert">{error}</p>}
      <button className="button button-primary" type="submit" data-cs-override-id="form-submit-contact" disabled={isSubmitting || !isReady}>
        {isSubmitting ? <><span className="button-spinner" aria-hidden="true" />Sending…</> : <>Send message <span aria-hidden="true">→</span></>}
      </button>
      <small>By sending this form, you agree that Ask Linc may reply to your email.</small>
    </form>
  );
}
