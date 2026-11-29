"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import SiteFooter from './SiteFooter';
import { pushBeginCheckout } from '@/lib/dataLayer';
import { isStripeCheckoutUrl, replaceLocation } from '@/lib/external-navigation';
import { EMAIL_NOT_VERIFIED_CODE, VERIFY_EMAIL_SEND_PATH } from '@/lib/email-verification';

/**
 * The landing page for a "subscribe" link in an email campaign, and for the
 * signed-in header's "Upgrade your account" button.
 *
 * Stripe Checkout has no durable URL — a session is minted per checkout and
 * expires — so an email cannot link to it directly, and neither can a button
 * that has to open a new tab on click. This page stands in for one: it mints a
 * session on mount and forwards the visitor to it.
 *
 * It deliberately does the minting in the browser rather than as a backend
 * redirect endpoint, for three reasons:
 *
 *  - Authentication. `optionalAuth` reads a Bearer header and nothing else, so
 *    a top-level navigation from a mail client carries no identity at all. A
 *    backend GET link is therefore anonymous by construction, and the server
 *    would reuse no Stripe customer and grant a fresh trial to a returning
 *    subscriber. Here the token is read from storage and sent, so a signed-in
 *    recipient gets their own customer and the correct trial decision.
 *  - Link scanners. Corporate mail filters and prefetchers fetch every URL in
 *    a message. A GET endpoint that mints on request would create a real
 *    Checkout Session per scan; a page that mints from JavaScript is inert to
 *    them, because they do not run it.
 *  - Analytics. `begin_checkout` still fires from the browser that will go on
 *    to convert.
 */

/**
 * Campaign label for the `begin_checkout` event, from `?src=` and `?channel=`.
 *
 * Allowlisted rather than passed through: both values are read from a URL that
 * anybody can edit and are then written into the analytics dataLayer, so the
 * slug is held to a short opaque token and the channel to a known set.
 * Anything else is reported as a generic email click rather than rejected —
 * the visitor still gets their checkout.
 *
 * `email` remains the default because that is what this page was built for and
 * what every existing link omits. `app` is the signed-in header's upgrade CTA,
 * which forwards through this same page so the token, the reused Stripe
 * customer and the `begin_checkout` event all work exactly as they do for a
 * mailed link.
 */
const CAMPAIGN_SLUG = /^[a-z0-9_-]{1,32}$/i;
const CAMPAIGN_CHANNELS = ['email', 'app'] as const;

export function campaignLocation(src: string | null, channel: string | null = null): string {
  const prefix = channel && (CAMPAIGN_CHANNELS as readonly string[]).includes(channel) ? channel : 'email';
  return src && CAMPAIGN_SLUG.test(src) ? `${prefix}_${src}` : prefix;
}

/**
 * Reading storage throws outright when a browser blocks it — Safari's private
 * mode is the common one. Identity is an optimization here, so a refusal
 * degrades this visitor to an anonymous checkout instead of denying them one.
 */
function storedAuthToken(): string | null {
  try {
    return localStorage.getItem('auth_token');
  } catch {
    return null;
  }
}

function SubscribeRedirectInner() {
  const searchParams = useSearchParams();
  const [failed, setFailed] = useState(false);
  /*
   * The one refusal that is not a failure. The server declines to mint a
   * second subscription for an account that already has a working one, which
   * is what a stale upgrade CTA in a tab left open behind a completed checkout
   * would otherwise ask for. Telling that visitor something went wrong on our
   * side would be untrue, and "Try again" would be the wrong thing to offer.
   */
  const [alreadySubscribed, setAlreadySubscribed] = useState(false);
  // React runs effects twice in development StrictMode, and every run mints a
  // Stripe session. Without this guard a single page view creates two.
  const startedRef = useRef(false);
  // Retries share startCheckout with the mount path. A second click (or a
  // remount that races the first fetch) must not mint another session while
  // one is already in flight.
  const inFlightRef = useRef(false);
  // Footer links can navigate away while the mint is still in flight. Skip the
  // Stripe replace if this page is no longer mounted.
  const mountedRef = useRef(true);

  const startCheckout = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setFailed(false);
    setAlreadySubscribed(false);
    pushBeginCheckout(campaignLocation(searchParams.get('src'), searchParams.get('channel')));

    try {
      const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
      // Absent for the cold-list recipient, present for a trial user who is
      // still signed in. Both are supported; only the latter gets their
      // existing Stripe customer reused.
      const token = storedAuthToken();

      const response = await fetch(`${API_URL}/api/stripe/create-checkout-session`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          tier: 'premium',
          successUrl: `${window.location.origin}/payment-success?session_id={CHECKOUT_SESSION_ID}&tier=premium`,
          // Abandoning checkout lands on pricing rather than the homepage:
          // somebody who clicked a subscribe link and then backed out is still
          // deciding, and that is the page that argues the case.
          cancelUrl: `${window.location.origin}/pricing`,
        }),
      });

      if (!mountedRef.current) return;

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        if (error?.code === 'ALREADY_SUBSCRIBED') {
          setAlreadySubscribed(true);
          return;
        }
        // A signed-in signup that has not entered its code yet. Checkout waits
        // for it (the code also starts the no-card trial, which a Checkout
        // finished beside would bill against), so send it to the code page
        // rather than showing a failure it cannot fix from here.
        if (error?.code === EMAIL_NOT_VERIFIED_CODE) {
          replaceLocation(VERIFY_EMAIL_SEND_PATH);
          return;
        }
        console.error('Failed to create checkout session:', error);
        setFailed(true);
        return;
      }

      const { url } = await response.json();
      // Auto-forward pages must fail closed on a non-Stripe target: unlike a
      // Buy click, the visitor never confirmed the navigation.
      if (typeof url !== 'string' || !isStripeCheckoutUrl(url)) {
        setFailed(true);
        return;
      }

      if (!mountedRef.current) return;
      replaceLocation(url);
    } catch (error) {
      if (!mountedRef.current) return;
      console.error('Error creating checkout session:', error);
      setFailed(true);
    } finally {
      inFlightRef.current = false;
    }
  }, [searchParams]);

  useEffect(() => {
    mountedRef.current = true;

    // Guarded rather than an early return: returning before the cleanup below
    // registers none at all, and StrictMode's remount takes exactly that path.
    // The page would then be left marked mounted for good, and a real unmount
    // after it would not stop the forward.
    if (!startedRef.current) {
      startedRef.current = true;
      void startCheckout();
    }

    return () => {
      mountedRef.current = false;
    };
  }, [startCheckout]);

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col">
      <div className="flex-1 flex flex-col justify-center py-12 sm:px-6 lg:px-8">
        <div className="sm:mx-auto sm:w-full sm:max-w-md">
          <div className="bg-white py-8 px-4 shadow sm:rounded-lg sm:px-10">
            {alreadySubscribed ? (
              <div className="text-center" role="status">
                <h1 className="text-lg font-medium text-gray-900">You are already subscribed</h1>
                <p className="mt-2 text-sm text-gray-500">
                  This account has an active subscription, so there is nothing to check out.
                </p>
                <div className="mt-6 space-y-3">
                  <Link
                    className="block w-full rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                    href="/app"
                  >
                    Go to Ask Linc
                  </Link>
                  <Link className="block text-sm text-indigo-600 hover:text-indigo-500" href="/profile">
                    Manage your subscription
                  </Link>
                </div>
              </div>
            ) : failed ? (
              <div className="text-center" role="alert">
                <h1 className="text-lg font-medium text-gray-900">We could not start your checkout</h1>
                <p className="mt-2 text-sm text-gray-500">
                  Something went wrong on our side. Please try again, or start from the pricing page.
                </p>
                <div className="mt-6 space-y-3">
                  <button
                    type="button"
                    className="w-full inline-flex justify-center rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                    onClick={() => void startCheckout()}
                  >
                    Try again
                  </button>
                  <Link className="block text-sm text-indigo-600 hover:text-indigo-500" href="/pricing">
                    Go to pricing
                  </Link>
                </div>
              </div>
            ) : (
              <div className="text-center">
                <h1 className="text-lg font-medium text-gray-900">Taking you to checkout</h1>
                <p className="mt-2 text-sm text-gray-500">
                  One moment while we open a secure Stripe checkout page.
                </p>
                <div
                  className="mt-6 animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600 mx-auto"
                  role="status"
                  aria-label="Loading checkout"
                />
              </div>
            )}
          </div>
        </div>
      </div>
      <SiteFooter />
    </div>
  );
}

export default function SubscribeRedirect() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-gray-50 flex flex-col">
        <div className="flex-1 flex flex-col justify-center py-12 sm:px-6 lg:px-8">
          <div className="sm:mx-auto sm:w-full sm:max-w-md">
            <div className="bg-white py-8 px-4 shadow sm:rounded-lg sm:px-10">
              <div className="text-center">
                <h1 className="text-lg font-medium text-gray-900">Taking you to checkout</h1>
                <div
                  className="mt-6 animate-spin rounded-full h-8 w-8 border-b-2 border-indigo-600 mx-auto"
                  role="status"
                  aria-label="Loading checkout"
                />
              </div>
            </div>
          </div>
        </div>
        <SiteFooter />
      </div>
    }>
      <SubscribeRedirectInner />
    </Suspense>
  );
}
