// Everything about getting a notification onto this particular device.
//
// The capability test is what decides, never a user-agent string: in an iOS Safari tab
// window.PushManager is not restricted, it is *absent*, and it appears once the app is
// launched from the Home Screen. So the same test that rules out a browser too old to help
// also rules out a browser that would work if it were installed, and it will keep being
// right on whatever ships next without anybody editing a regex.

import { getDevices, postDevices } from "@app/api/actions/devices";
import { getPushKey } from "@app/api/actions/push";

export type PushState =
  | "unsupported" // this browser cannot do it at all
  | "needs-install" // it could, once btw is on the Home Screen
  | "denied" // asked and refused; only the browser's own settings can undo it
  | "ready" // permission granted and a subscription is registered
  | "off"; // supported, not yet asked

export function pushSupported(): boolean {
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Whether this document is running as an installed web app rather than in a tab. */
export function installed(): boolean {
  if (window.matchMedia("(display-mode: standalone)").matches) return true;
  // iOS reports its Home Screen apps through a property of its own, which predates the
  // display-mode media query and is still the signal there.
  return (window.navigator as { standalone?: boolean }).standalone === true;
}

/**
 * Whether this is an iOS browser, used *only* to choose which instructions to draw.
 *
 * iPadOS 13 and later report a Mac user agent, so the touch points are what separate an
 * iPad from a laptop.
 */
export function isIOS(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
}

export function pushState(): PushState {
  if (!pushSupported()) {
    // On iOS the same absence means two different things, and only one of them is a dead
    // end. Offering an Enable button that cannot work is how somebody taps it, sees
    // nothing, and never comes back.
    return isIOS() && !installed() ? "needs-install" : "unsupported";
  }
  if (Notification.permission === "denied") return "denied";
  if (Notification.permission === "granted") return "ready";
  return "off";
}

/**
 * A stable name for *this browser*, kept in localStorage.
 *
 * A push endpoint identifies a subscription, not a browser, and browsers replace
 * subscriptions on their own. Without something stable underneath, a rotated subscription
 * arrived at the server as a new device beside the old one — both live at the push service,
 * so one nudge went out twice and one browser showed two notifications.
 *
 * localStorage rather than a cookie: it is per browser profile, which is exactly the grain
 * a push subscription has. Losing it is harmless — the next registration mints another and
 * the stale row is left to be deleted when its endpoint finally answers 410.
 */
export function clientID(): string {
  const key = "btw.client";
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const minted = crypto.randomUUID();
    localStorage.setItem(key, minted);
    return minted;
  } catch {
    // Private mode, or storage refused. An empty id collapses nothing on the server, which
    // is the safe direction: a duplicate row is worse than no deduplication, but an id
    // shared by two browsers would delete a device somebody is still using.
    return "";
  }
}

/** A name for this device that somebody will recognise in a list. */
function label(): string {
  const ua = navigator.userAgent;
  const browser = /Firefox\//.test(ua)
    ? "Firefox"
    : /Edg\//.test(ua)
      ? "Edge"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "Browser";
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : "this device";
  return `${browser} on ${platform}`;
}

// Backed by an explicit ArrayBuffer, so the type is Uint8Array<ArrayBuffer> rather than
// the ArrayBufferLike that Uint8Array.from infers — applicationServerKey will not take a
// view that might be over a SharedArrayBuffer.
function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(buffer: ArrayBuffer | null): string {
  if (!buffer) return "";
  const bytes = new Uint8Array(buffer);
  let raw = "";
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function registerWorker(): Promise<ServiceWorkerRegistration> {
  // Scope "/" so the worker covers both shells. sw.js is served from the root for exactly
  // this reason — a worker under /assets could not claim the pages it exists for.
  return navigator.serviceWorker.register("/sw.js", { scope: "/" });
}

/** Hands the current subscription to the server. Idempotent on the endpoint. */
async function send(subscription: PushSubscription): Promise<void> {
  await postDevices({
    endpoint: subscription.endpoint,
    p256dh: bytesToBase64Url(subscription.getKey("p256dh")),
    auth: bytesToBase64Url(subscription.getKey("auth")),
    label: label(),
    client_id: clientID(),
  });
}

/**
 * The id if this browser has one, without minting one.
 *
 * The settings screen needs it only to recognise its own row in a list, and a read that
 * quietly writes is a surprise: looking at a page would give an unregistered browser an
 * identity it has not earned. Empty simply matches nothing, which is the right answer for a
 * browser that has never registered.
 */
export function storedClientID(): string {
  try {
    return localStorage.getItem("btw.client") ?? "";
  } catch {
    return "";
  }
}

/**
 * Answers the worker when it asks who this browser is.
 *
 * A worker has no localStorage, and the one place the id lives is here. It only ever asks
 * during pushsubscriptionchange, where getting it wrong means the re-subscription lands as
 * a second device and every nudge starts arriving twice.
 */
export function answerClientIdRequests(): void {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    if ((event.data as { ask?: string } | null)?.ask === "client-id") {
      event.ports[0]?.postMessage(clientID());
    }
  });
}

/**
 * Replaces whatever subscription this browser holds with a new one.
 *
 * subscribe() on its own hands back the held subscription without asking the push service,
 * so one the service has already answered 410 for would be registered again, forever.
 */
async function renew(
  registration: ServiceWorkerRegistration,
): Promise<PushSubscription> {
  const { key } = await getPushKey();
  const held = await registration.pushManager.getSubscription();
  await held?.unsubscribe();
  return registration.pushManager.subscribe({
    // Required by every browser: a push that shows nothing is a silent channel, and
    // browsers will not hand one out.
    userVisibleOnly: true,
    applicationServerKey: base64UrlToBytes(key),
  });
}

/**
 * Asks for permission and subscribes. Must be called from a user gesture — on iOS
 * strictly, and it is good manners everywhere.
 */
export async function enable(): Promise<PushState> {
  if (!pushSupported()) return pushState();

  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    return permission === "denied" ? "denied" : "off";

  await send(await renew(await registerWorker()));
  return "ready";
}

/**
 * Gives up this browser's subscription. Without this a forgotten device came back on its
 * next load, since refresh() registers whatever is still held.
 */
export async function disable(): Promise<void> {
  if (!pushSupported()) return;
  const registration = await registerWorker();
  const held = await registration.pushManager.getSubscription();
  await held?.unsubscribe();
}

/**
 * Re-registers whatever subscription this browser currently holds.
 *
 * Called on every load, and this is the mechanism rather than the optimisation. Browsers
 * rotate an endpoint without asking, and support for the pushsubscriptionchange event is
 * uneven — so the reliable way to keep a device alive is to look every time the app is
 * opened, which costs one request and repairs the case that otherwise ends in somebody
 * quietly never being nudged again.
 *
 * A browser that has registered before and is missing from the list was dropped by the
 * server, which it does when the push service answers 410. Sending the same subscription
 * again would list a device that can never receive, so that one is renewed instead.
 */
export async function refresh(): Promise<void> {
  if (!pushSupported() || Notification.permission !== "granted") return;
  try {
    const registration = await registerWorker();
    const subscription = await registration.pushManager.getSubscription();
    if (!subscription) return;

    const mine = storedClientID();
    const { devices } = await getDevices();
    const dropped = mine !== "" && !devices.some((d) => d.client_id === mine);
    await send(dropped ? await renew(registration) : subscription);
  } catch {
    // Never fatal. A browser that refuses to re-register is a browser that will stop
    // receiving nudges, which the interface already says when the device list is empty.
  }
}
