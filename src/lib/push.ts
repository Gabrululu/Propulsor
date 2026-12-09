/**
 * Push notifications on this device: "Llegaron 100 USDC y ya los separamos".
 *
 * The browser's push subscription is saved in push_subscriptions; the
 * agent-webhook Edge Function sends to it when the agent splits a payment.
 * VAPID_PUBLIC_KEY pairs with the VAPID_PRIVATE_KEY secret of that function.
 */
import { supabase } from "@/integrations/supabase/client";
import { getServiceWorker, isIOS, isStandalone } from "./pwa";

export const VAPID_PUBLIC_KEY =
  "BIjWJJbu8zin7l_odjPeBBotUAw9T9A87ozXZfbRDA_fzTIO330V6_RZwg45qR15MYth-mEHJWT8rjRv0hf5jjA";

/**
 * - unsupported: this browser can't receive push, or the app isn't the published one
 * - needs-install: iPhone and iPad only allow push for apps added to the home screen
 * - denied: the user blocked notifications for the site
 * - off / on: whether this device is subscribed
 */
export type PushState = "unsupported" | "needs-install" | "denied" | "off" | "on";

function browserSupportsPush(): boolean {
  return typeof window !== "undefined" && "PushManager" in window && "Notification" in window;
}

export async function getPushState(): Promise<PushState> {
  if (isIOS() && !isStandalone()) return "needs-install";
  if (!browserSupportsPush()) return "unsupported";
  const worker = await getServiceWorker();
  if (!worker) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const subscription = await worker.pushManager.getSubscription();
  return subscription && Notification.permission === "granted" ? "on" : "off";
}

function urlBase64ToUint8Array(value: string): Uint8Array<ArrayBuffer> {
  const padded = (value + "=".repeat((4 - (value.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/** Asks for permission, subscribes this device and saves it. Returns the new state. */
export async function enablePush(userId: string): Promise<PushState> {
  const worker = await getServiceWorker();
  if (!worker || !browserSupportsPush()) return "unsupported";

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";

  const subscription =
    (await worker.pushManager.getSubscription()) ??
    (await worker.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
    }));
  const { endpoint, keys } = subscription.toJSON() as {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };

  const { error } = await supabase
    .from("push_subscriptions")
    .upsert({ user_id: userId, endpoint, p256dh: keys.p256dh, auth: keys.auth }, { onConflict: "endpoint" });
  if (error) {
    await subscription.unsubscribe();
    throw new Error("PUSH_SAVE_FAILED");
  }
  return "on";
}

/** Stops notifications on this device. */
export async function disablePush(): Promise<PushState> {
  const worker = await getServiceWorker();
  const subscription = await worker?.pushManager.getSubscription();
  if (subscription) {
    await supabase.from("push_subscriptions").delete().eq("endpoint", subscription.endpoint);
    await subscription.unsubscribe();
  }
  return "off";
}
